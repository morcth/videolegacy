import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { realClock, type Clock } from "./timers.js";

/**
 * The identity ladder (spec §6.1a, the plan's recommended stop v1):
 *
 *  - the FIRST device to open a fresh or rotated link registers silently
 *    (grace — no code, recording stays one tap);
 *  - every other device gets one 6-digit email code, then is remembered;
 *  - the remembered-device cookie lives ~1 year with sliding renewal;
 *  - a recovery code's success rotates the link (fresh tail, old link
 *    retires) and resets the device registry;
 *  - verification NEVER appears per session, per take, or on the
 *    confirmation screen — the wall is a page-level concern only
 *    (enforced where it is wired: `/r/:token` and `/api/person`).
 *
 * Everything date-driven flows through the injectable `Clock` (the
 * Task-4 pattern) so tests drive time instead of sleeping.
 */

/** The remembered-device cookie's name (spec §6.1a). */
export const DEVICE_COOKIE_NAME = "vl_dev";
/**
 * The tunables-table key for the once-per-device wall (spec: a runtime
 * flag, default on). Admin writes `tunables["identity.device_wall"]`;
 * `deviceGate` consults it on every call, falling back to the boot-time
 * `DEVICE_WALL` env flag when no override is stored — so flipping the
 * wall is a configuration change that takes effect immediately, no
 * restart (Task 12's runtime-tunables mechanism).
 */
export const DEVICE_WALL_TUNABLE = "identity.device_wall";
/**
 * A remembered device goes stale after exactly this long without a visit:
 * 365 days — the spec's "~1 year with sliding renewal," NOT the 90 days
 * the owner rejected (twice-a-year recorders are the expected pattern).
 */
export const DEVICE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/** The recovery code's lifetime (spec §6.1a: 15-minute TTL). */
export const CODE_TTL_MS = 15 * 60 * 1000;
/** Wrong code attempts before the lockout (spec §6.1a: ≤5 attempts). */
export const CODE_MAX_ATTEMPTS = 5;
/**
 * How long an email stays locked out after too many wrong codes. The spec
 * names the lockout but not its duration — pinned to the code's own TTL so
 * a lockout never outlives the code it guards; by the time it lifts, the
 * person needs a fresh code anyway. (Builder latitude, surfaced in the
 * task report; cost if wrong: too short = more brute-force windows,
 * negligible at 10^6 codes + the per-IP limiter; too long = a confused
 * relative waits or uses the Josh channel.)
 */
export const LOCKOUT_MS = 15 * 60 * 1000;
/** The cookie's own Max-Age, kept in lockstep with the sliding registry window. */
export const COOKIE_MAX_AGE_S = 31_536_000;

/** The gate's verdict (spec §6.1a). */
export type GateResult = "grace" | "remembered" | "code-required";

/**
 * A successful code check has two shapes (spec §6.1a):
 *  - wall verification (the caller proved it holds a live token): `{verified:true}`,
 *    leaving the current link and every remembered device untouched;
 *  - tokenless recovery ("lost the link"): `{url}` — the fresh rotated link
 *    after the device registry is reset.
 */
export type CheckResult = { url: string } | { verified: true } | "bad" | "locked";

/**
 * The code-email transport. Task 11 wires Brevo here; the default is a
 * no-op with a log line (the raw code's only appearance outside the db is
 * this dev log). Injected in tests as a recorder.
 */
export type CodeEmailSender = (email: string, code: string) => void | Promise<void>;

const defaultCodeEmailSender: CodeEmailSender = (email, code) => {
  console.log(`[identity] recovery code for ${email}: ${code}`);
};

export interface Identity {
  /**
   * Where this request stands on the ladder:
   *  - `grace` — the first device of a fresh/rotated link: registers
   *    silently (an empty registry + no cookie presented);
   *  - `remembered` — the presented cookie matches a registry row whose
   *    last_seen is within the sliding year;
   *  - `code-required` — anything else on a non-empty registry.
   *
   * `identity.device_wall: false` (spec: the v1→v0 move) never returns
   * `code-required` — the ladder keeps remembering devices either way, so
   * flipping the wall back on does not wall everyone who visited while it
   * was off.
   */
  deviceGate(personId: number, cookieId?: string): GateResult;
  /** Register the device, or slide its last_seen (renews the year). */
  rememberDevice(personId: number, cookieId: string): void;
  /**
   * Email a 6-digit code to the person whose recorded email matches. No
   * enumeration: the caller answers identically whether the address is
   * known, unknown, locked, or revoked — only the side effect differs
   * (and even that is silent for unknown/locked/revoked).
   */
  issueCode(email: string): void;
  /**
   * Check a typed code with one per-email attempt/lockout account shared by
   * known and unknown addresses. On success:
   *  - default (wall verification): `{verified:true}` — one-time code
   *    deleted, NO rotation and NO device-registry reset (spec §6.1a: the
   *    current link keeps working and the already-remembered devices stay
   *    remembered; the route remembers the verifying device);
   *  - `{recovery:true}` (tokenless lost-link recovery): `{url}` — fresh
   *    rotated link and a reset device registry (spec §6.1a rotation rule).
   * `"bad"` (wrong, expired, unknown/revoked — indistinguishable by
   * construction) or `"locked"` (too many wrong attempts; even the correct
   * code is refused until the lockout expires).
   */
  checkCode(email: string, code: string, opts?: { recovery?: boolean }): CheckResult;
}

export interface IdentityDeps {
  db: Db;
  cfg: Config;
  /** Defaults to `realClock`; tests pass a fake for date math. */
  clock?: Clock;
  /** Defaults to the no-op/log sender; Task 11 injects Brevo. */
  sendCodeEmail?: CodeEmailSender;
}

/** sha256 hex digest — the only at-rest form of cookie ids and codes. */
function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Constant-time comparison of two sha256 hex digests (same length by construction). */
function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A fresh opaque 128-bit device id, hex-encoded (32 chars). */
export function generateDeviceId(): string {
  return randomBytes(16).toString("hex");
}

/** The pinned Set-Cookie line for the remembered-device cookie. */
export function deviceCookieHeader(id: string): string {
  return (
    `${DEVICE_COOKIE_NAME}=${id}; HttpOnly; Secure; SameSite=Lax; ` +
    `Path=/; Max-Age=${COOKIE_MAX_AGE_S}`
  );
}

/** Only this exact shape is a vl_dev id; anything else is treated as absent. */
const DEVICE_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * The `vl_dev` pair out of a Cookie header, or undefined. Strict shape
 * check: junk never reaches the registry lookup.
 */
export function parseDeviceCookie(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${DEVICE_COOKIE_NAME}=`)) {
      const value = trimmed.slice(DEVICE_COOKIE_NAME.length + 1);
      return DEVICE_ID_PATTERN.test(value) ? value : undefined;
    }
  }
  return undefined;
}

export function createIdentity(deps: IdentityDeps): Identity {
  const db = deps.db;
  const clock = deps.clock ?? realClock;
  const sender = deps.sendCodeEmail ?? defaultCodeEmailSender;

  function nowIso(): string {
    return new Date(clock.now()).toISOString();
  }

  /**
   * The live wall flag: a tunables-table override wins over the boot-time
   * env/config value, read on every gate so the admin's runtime toggle
   * takes effect without a restart. Unknown/malformed stored values keep
   * the config fallback (the same fail-closed spirit as boolOr).
   */
  function deviceWallEnabled(): boolean {
    const override = db.getTunable(DEVICE_WALL_TUNABLE);
    if (override === "true") return true;
    if (override === "false") return false;
    return deps.cfg.identity.deviceWall;
  }

  return {
    deviceGate(personId, cookieId) {
      const wall = deviceWallEnabled();
      if (cookieId === undefined) {
        // No cookie: the first device of a fresh/rotated link (empty
        // registry) registers silently; any other cookie-less visitor is
        // a second device.
        if (db.countDevices(personId) === 0) {
          return "grace";
        }
        return wall ? "code-required" : "grace";
      }
      const row = db.getDevice(personId, sha256Hex(cookieId));
      if (row !== undefined && clock.now() - Date.parse(row.last_seen) <= DEVICE_TTL_MS) {
        return "remembered";
      }
      // A cookie that matches nothing — another person's shared-iPad
      // cookie, a pre-rotation cookie, or a year-stale one: the device
      // codes once.
      return wall ? "code-required" : "grace";
    },

    rememberDevice(personId, cookieId) {
      db.rememberDevice(personId, sha256Hex(cookieId), nowIso());
    },

    issueCode(email) {
      const person = db.getPersonByEmail(email.trim());
      // Same shape of work for every email so the code path does not
      // branch observably on existence: the mint and the hash always run.
      const code = mintCode();
      const hash = sha256Hex(code);
      if (person === undefined || person.revoked) {
        return;
      }
      const now = clock.now();
      const attemptsRow = db.getRecoveryAttemptsForEmail(email);
      if (
        attemptsRow?.locked_until !== undefined &&
        attemptsRow.locked_until !== null &&
        now < Date.parse(attemptsRow.locked_until)
      ) {
        // Locked: silently withheld — no fresh code, no email, and the
        // caller still answers like a success.
        return;
      }
      if (
        attemptsRow?.locked_until !== undefined &&
        attemptsRow.locked_until !== null &&
        now >= Date.parse(attemptsRow.locked_until)
      ) {
        // Lockout expiry resets the attempt window honestly; mid-attempt
        // re-issues never do.
        db.resetRecoveryAttemptsForEmail(email);
      }
      db.upsertRecoveryCode(person.id, hash, isoAfter(CODE_TTL_MS));
      // Digest instrumentation (Task 11): count codes sent vs completed via
      // system events (a person id only — never an email, code, or hash).
      db.recordSystemEvent("code-sent", String(person.id), nowIso());
      // Fire-and-forget: the response never waits on the mailer, so the
        // send's latency cannot become an enumeration signal.
      dispatchCodeEmail(sender, person.email ?? email.trim(), code);
    },

    checkCode(email, code, opts = {}) {
      const now = clock.now();
      // Uniform attempt/lockout accounting keyed by the normalized email
      // hash — for known, unknown, and revoked addresses alike — so the
      // verdict sequence cannot reveal whether an email is on the roster.
      const attemptsRow = db.getRecoveryAttemptsForEmail(email);
      if (
        attemptsRow?.locked_until !== undefined &&
        attemptsRow.locked_until !== null
      ) {
        const lockedUntil = Date.parse(attemptsRow.locked_until);
        if (now < lockedUntil) {
          return "locked";
        }
        db.resetRecoveryAttemptsForEmail(email);
      }
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
        // Malformed input can never match; refuse it without burning an
        // attempt for known or unknown addresses alike.
        return "bad";
      }
      const person = db.getPersonByEmail(email.trim());
      if (person === undefined || person.revoked) {
        // Account the wrong attempt identically for an unknown/revoked
        // address so its verdict sequence matches a known one.
        bumpAttempt(email, now);
        return "bad";
      }
      const row = db.getRecoveryCode(person.id);
      if (
        row === undefined ||
        now > Date.parse(row.expires_at) ||
        !digestsEqual(sha256Hex(code), row.hash)
      ) {
        bumpAttempt(email, now);
        return "bad";
      }
      // Success: one-time use; the attempt/lockout account resets; the
      // route remembers the verifying device. Wall verification leaves the
      // current link and registry intact; tokenless recovery rotates the
      // tail and resets the registry (spec §6.1a).
      db.deleteRecoveryCode(person.id);
      db.resetRecoveryAttemptsForEmail(email);
      db.recordSystemEvent("code-completed", String(person.id), nowIso());
      if (opts.recovery === true) {
        const { url } = db.issueToken(person.id);
        db.clearDevices(person.id);
        return { url };
      }
      return { verified: true };
    },
  };

  function isoAfter(ms: number): string {
    return new Date(clock.now() + ms).toISOString();
  }

  /** One more wrong attempt; at the cap, lock out from this clock instant. */
  function bumpAttempt(email: string, now: number): void {
    const attempts = db.bumpRecoveryAttemptsForEmail(email);
    if (attempts >= CODE_MAX_ATTEMPTS) {
      db.setRecoveryLockoutForEmail(email, new Date(now + LOCKOUT_MS).toISOString());
    }
  }
}

/** A 6-digit code, zero-padded, from the unbiased crypto sampler. */
function mintCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** Invoke the sender without letting its failure or latency escape. */
function dispatchCodeEmail(sender: CodeEmailSender, email: string, code: string): void {
  try {
    const result = sender(email, code);
    if (result instanceof Promise) {
      result.catch((err: unknown) => {
        console.error(`code email send failed for ${email}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  } catch (err) {
    console.error(`code email send failed for ${email}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
