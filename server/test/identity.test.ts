import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { Server } from "node:http";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import type { Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { Db, Person } from "../src/db.js";
import { createHttpServer } from "../src/http.js";
import {
  createIdentity,
  generateDeviceId,
  type CodeEmailSender,
  type Identity,
} from "../src/identity.js";

/**
 * The identity ladder (spec §6.1a, plan Task 8): first-device grace, the
 * remembered-device cookie (~1-year sliding), the 6-digit email code on
 * second devices only, and recovery rotating the link + resetting the
 * registry. Every date-driven behavior runs on a fake clock (the Task-4
 * `Clock` pattern); the code email goes to an injected recorder so tests
 * assert "sent / not sent" without any mailer.
 */

const BASE_URL = "http://localhost:9999";
const EMAIL = "mom@example.com";
/** The db file name inside the fixture dir (the raw-sql seeding idiom). */
const DB_FILE = "test.db";

/** A different 6-digit code than the given one (never equal). */
function otherCode(code: string): string {
  return String((Number(code) + 1) % 1_000_000).padStart(6, "0");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

class FakeClock {
  private t = Date.parse("2026-12-13T00:00:00.000Z");
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

interface SentCode {
  email: string;
  code: string;
}

interface Fixture {
  db: Db;
  dir: string;
  person: Person;
  /** The person's live slug-tail token (pre-rotation). */
  token: string;
  identity: Identity;
  clock: FakeClock;
  sent: SentCode[];
}

/** Every test gets its own throwaway db, its own clock, its own recorder. */
function withIdentity(fn: (f: Fixture) => void, deviceWall = true): void {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-identity-"));
  const db = openDb(join(dir, DB_FILE), BASE_URL);
  try {
    const person = db.createPerson("Mom", EMAIL);
    const { url } = db.issueToken(person.id);
    const clock = new FakeClock();
    const sent: SentCode[] = [];
    const sender: CodeEmailSender = (email, code) => {
      sent.push({ email, code });
    };
    const identity = createIdentity({ db, cfg: cfgFor(deviceWall), clock, sendCodeEmail: sender });
    fn({
      db,
      dir,
      person,
      token: url.slice(url.lastIndexOf("/") + 1),
      identity,
      clock,
      sent,
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function cfgFor(deviceWall: boolean): Config {
  const cfg = loadConfig({});
  return { ...cfg, identity: { ...cfg.identity, deviceWall } };
}

/** Raw SQL against the fixture's file (the db.test.ts seeding idiom). */
function rawUpdate(dir: string, sql: string, ...params: unknown[]): void {
  const raw = new Database(join(dir, DB_FILE));
  try {
    raw.prepare(sql).run(...params);
  } finally {
    raw.close();
  }
}

// ---------------------------------------------------------------------------
// The ladder at the identity level
// ---------------------------------------------------------------------------

test("the first device on a fresh token: grace, registers silently, no code email sent", () => {
  withIdentity((f) => {
    assert.equal(f.identity.deviceGate(f.person.id), "grace", "a fresh token's first device is grace");
    // the first device registers silently — recording stays one tap
    const cookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, cookie);
    assert.equal(f.identity.deviceGate(f.person.id, cookie), "remembered");
    assert.equal(f.sent.length, 0, "the grace path never sends a code email");
  });
});

test("a second device with no cookie is code-required", () => {
  withIdentity((f) => {
    f.identity.rememberDevice(f.person.id, generateDeviceId());
    assert.equal(f.identity.deviceGate(f.person.id), "code-required");
  });
});

test("checkCode recovery success: fresh link from baseUrl, rotation, registry reset, verifying device remembered", () => {
  withIdentity((f) => {
    const oldCookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, oldCookie);
    assert.equal(f.identity.deviceGate(f.person.id), "code-required");

    f.identity.issueCode(EMAIL);
    assert.equal(f.sent.length, 1, "the walled device gets exactly one code email");
    const result = f.identity.checkCode(EMAIL, f.sent[0].code, { recovery: true });
    assert.ok(typeof result === "object" && result !== null && "url" in result, "recovery returns the fresh link");
    if (typeof result !== "object" || !("url" in result)) return;

    // the fresh link is built from the db's baseUrl (the issueToken URL construction)
    const freshToken = result.url.slice(result.url.lastIndexOf("/") + 1);
    assert.match(result.url, new RegExp(`^${BASE_URL}/r/${f.person.slug}-`));
    // rotation: the old token is dead, the fresh one resolves
    assert.equal(f.db.lookupToken(f.token), null, "the old link retired");
    const resolved = f.db.lookupToken(freshToken);
    assert.ok(resolved !== null && "person" in resolved, "the fresh link resolves to the person");

    // the registry reset: the OLD device's cookie no longer matches anything
    assert.equal(f.identity.deviceGate(f.person.id, oldCookie), "code-required");
    // …and the fresh link's first (cookie-less) device would be grace again
    assert.equal(f.identity.deviceGate(f.person.id), "grace");

    // the route's follow-up on success: the verifying device is remembered
    const newCookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, newCookie);
    assert.equal(f.identity.deviceGate(f.person.id, newCookie), "remembered");
    assert.equal(f.identity.deviceGate(f.person.id, oldCookie), "code-required", "the old device stays walled");
  });
});

test("checkCode wall success (default): verifies only — no rotation, no registry reset, one-time code", () => {
  withIdentity((f) => {
    const oldCookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, oldCookie);
    f.identity.issueCode(EMAIL);
    const code = f.sent[0].code;
    const result = f.identity.checkCode(EMAIL, code);
    assert.deepEqual(result, { verified: true }, "wall verification returns verified, not a rotated url");
    // the live link and the old device are untouched
    assert.ok(f.db.lookupToken(f.token) !== null, "wall verification never rotates the link");
    assert.equal(f.identity.deviceGate(f.person.id, oldCookie), "remembered", "device A is not cleared");
    assert.equal(f.db.countDevices(f.person.id), 1);
    // the one-time code is consumed
    assert.equal(f.identity.checkCode(EMAIL, code), "bad");
  });
});

test("a remembered cookie expires after exactly one year of silence", () => {
  withIdentity((f) => {
    const cookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, cookie);
    // exactly 365 days since last_seen: still remembered (inclusive boundary)
    f.clock.advance(365 * 24 * 60 * 60 * 1000);
    assert.equal(f.identity.deviceGate(f.person.id, cookie), "remembered", "exactly 1 year: remembered");
    // 1 year + 1 ms: the device codes again
    f.clock.advance(1);
    assert.equal(f.identity.deviceGate(f.person.id, cookie), "code-required", "1 year + 1 ms: code-required");
  });
});

test("a visit at month 6 slides the remembered window", () => {
  withIdentity((f) => {
    const cookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, cookie); // T0
    f.clock.advance(Math.floor((365 * 24 * 60 * 60 * 1000) / 2)); // ~month 6
    f.identity.rememberDevice(f.person.id, cookie); // the visit slides last_seen
    // T0 + 1 year — past the original stamp, still remembered because of the slide
    f.clock.advance(Math.ceil((365 * 24 * 60 * 60 * 1000) / 2));
    assert.equal(f.identity.deviceGate(f.person.id, cookie), "remembered", "month-6 visit slid expiry");
    // …and the slid expiry is itself 1 year from the month-6 visit:
    // month 6 + 365 days + 1 ms
    f.clock.advance(Math.ceil((365 * 24 * 60 * 60 * 1000) / 2) + 1);
    assert.equal(f.identity.deviceGate(f.person.id, cookie), "code-required");
  });
});

test("rotation resets the registry: old devices code again on the new token", () => {
  withIdentity((f) => {
    const oldCookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, oldCookie);
    // rotation (the admin suspicion path): fresh token + registry reset
    f.db.issueToken(f.person.id);
    f.db.clearDevices(f.person.id);
    // the old device arrives holding its old cookie: not silently re-registered
    assert.equal(f.identity.deviceGate(f.person.id, oldCookie), "code-required", "an old device must re-verify");
    // a cookie-less device on the fresh link: the first device, grace
    assert.equal(f.identity.deviceGate(f.person.id), "grace");
  });
});

test("identity.device_wall = false: the gate never demands a code", () => {
  withIdentity(
    (f) => {
      f.identity.rememberDevice(f.person.id, generateDeviceId());
      assert.equal(f.identity.deviceGate(f.person.id), "grace", "no cookie, wall off: grace");
      assert.equal(f.identity.deviceGate(f.person.id, generateDeviceId()), "grace", "unknown cookie, wall off: grace");
      const known = generateDeviceId();
      f.identity.rememberDevice(f.person.id, known);
      assert.equal(f.identity.deviceGate(f.person.id, known), "remembered", "the one non-wall verdict stays");
    },
    false,
  );
});

// ---------------------------------------------------------------------------
// The code: TTL, attempts, lockout, shape
// ---------------------------------------------------------------------------

test("the code is valid through its 15-minute TTL, to the boundary ms", () => {
  withIdentity((f) => {
    f.identity.issueCode(EMAIL);
    f.clock.advance(15 * 60 * 1000);
    const result = f.identity.checkCode(EMAIL, f.sent[0].code);
    assert.deepEqual(result, { verified: true }, "valid at exactly the TTL");
  });
});

test("the code expires after its 15-minute TTL", () => {
  withIdentity((f) => {
    f.identity.issueCode(EMAIL);
    f.clock.advance(15 * 60 * 1000 + 1);
    assert.equal(f.identity.checkCode(EMAIL, f.sent[0].code), "bad", "expired at TTL + 1 ms");
  });
});

test("six wrong codes lock the email; the lockout expires and a fresh code works", () => {
  withIdentity((f) => {
    f.identity.issueCode(EMAIL);
    const code = f.sent[0].code;
    // five wrong attempts are allowed (the "≤5 attempts" rule)
    for (let i = 0; i < 5; i++) {
      assert.equal(f.identity.checkCode(EMAIL, otherCode(code)), "bad", `wrong attempt ${i + 1} is "bad"`);
    }
    // the sixth wrong attempt is locked — and everything after
    assert.equal(f.identity.checkCode(EMAIL, otherCode(code)), "locked");
    // even the CORRECT code is refused while locked
    assert.equal(f.identity.checkCode(EMAIL, code), "locked");
    // while locked, a re-issued code is silently withheld: no email, no lockout bypass
    f.identity.issueCode(EMAIL);
    assert.equal(f.sent.length, 1, "a locked email is sent nothing");
    // lockout expiry (latitude: 15 min): a fresh code is sent and works
    f.clock.advance(15 * 60 * 1000 + 1);
    f.identity.issueCode(EMAIL);
    assert.equal(f.sent.length, 2);
    const fresh = f.sent[1].code;
    const postLockout = f.identity.checkCode(EMAIL, fresh);
    assert.ok(typeof postLockout === "object" && postLockout !== null, "post-lockout code succeeds");
  });
});

test("re-issuing a code mid-attempts preserves the attempt count (no lockout evasion)", () => {
  withIdentity((f) => {
    f.identity.issueCode(EMAIL);
    const firstCode = f.sent[0].code;
    for (let i = 0; i < 2; i++) {
      assert.equal(f.identity.checkCode(EMAIL, otherCode(firstCode)), "bad");
    }
    // re-issue before lockout: a fresh code is sent, but attempts stay at 2
    f.identity.issueCode(EMAIL);
    assert.equal(f.sent.length, 2);
    const secondCode = f.sent[1].code;
    for (let i = 0; i < 3; i++) {
      assert.equal(f.identity.checkCode(EMAIL, otherCode(secondCode)), "bad", `attempt ${i + 3} is bad`);
    }
    assert.equal(f.identity.checkCode(EMAIL, secondCode), "locked", "the 6th attempt locks across the re-issue");
    // lockout still expires honestly: after the window a fresh code works
    f.clock.advance(15 * 60 * 1000 + 1);
    f.identity.issueCode(EMAIL);
    assert.equal(f.sent.length, 3);
    const post = f.identity.checkCode(EMAIL, f.sent[2].code);
    assert.ok(typeof post === "object" && post !== null, "post-lockout code succeeds");
  });
});

test("enumeration parity: known and unknown emails produce the identical bad×5 → locked×1 sequence", () => {
  withIdentity((f) => {
    f.identity.issueCode(EMAIL);
    const knownCode = f.sent[0].code;
    const knownVerdicts: string[] = [];
    for (let i = 0; i < 6; i++) {
      const verdict = f.identity.checkCode(EMAIL, otherCode(knownCode));
      knownVerdicts.push(typeof verdict === "string" ? verdict : "ok");
    }
    const unknownVerdicts: string[] = [];
    for (let i = 0; i < 6; i++) {
      const guess = String((i + 1) * 111111).padStart(6, "0");
      const verdict = f.identity.checkCode("stranger@example.com", guess);
      unknownVerdicts.push(typeof verdict === "string" ? verdict : "ok");
    }
    assert.deepEqual(knownVerdicts, ["bad", "bad", "bad", "bad", "bad", "locked"]);
    assert.deepEqual(unknownVerdicts, knownVerdicts, "known and unknown verdict sequences must be identical");
    // and the unknown lockout expires honestly too
    f.clock.advance(15 * 60 * 1000 + 1);
    const after = f.identity.checkCode("stranger@example.com", "123456");
    assert.equal(after, "bad", "post-expiry starts a fresh attempt window");
  });
});

test("a malformed code is refused without burning an attempt", () => {
  withIdentity((f) => {
    f.identity.issueCode(EMAIL);
    assert.equal(f.identity.checkCode(EMAIL, "12345"), "bad");
    assert.equal(f.identity.checkCode(EMAIL, "1234567"), "bad");
    assert.equal(f.identity.checkCode(EMAIL, "abcdef"), "bad");
    // zero attempts burned: five wrong attempts still fit before any lock
    const code = f.sent[0].code;
    for (let i = 0; i < 5; i++) {
      assert.equal(f.identity.checkCode(EMAIL, otherCode(code)), "bad");
    }
    assert.equal(f.identity.checkCode(EMAIL, otherCode(code)), "locked", "lock lands on the 6th, not earlier");
  });
});

test("issueCode: unknown emails and revoked people get nothing; matching is case-insensitive", () => {
  withIdentity((f) => {
    f.identity.issueCode("stranger@example.com");
    assert.equal(f.sent.length, 0, "unknown email: no code");
    // the typed email matches case-insensitively, and the send goes to the STORED address
    f.identity.issueCode("  MOM@EXAMPLE.COM ");
    assert.deepEqual(f.sent, [{ email: EMAIL, code: f.sent[0].code }]);
    assert.match(f.sent[0].code, /^\d{6}$/);

    // a revoked person never gets a code, and checkCode is dead for them
    rawUpdate(f.dir, "UPDATE people SET revoked = 1 WHERE id = ?", f.person.id);
    f.identity.issueCode(EMAIL);
    assert.equal(f.sent.length, 1, "revoked: no new code");
    assert.equal(f.identity.checkCode(EMAIL, f.sent[0].code), "bad", "revoked: no recovery");
  });
});

test("sha256 at rest: the raw cookie id and raw code never appear in the db file", () => {
  withIdentity((f) => {
    const cookie = generateDeviceId();
    f.identity.rememberDevice(f.person.id, cookie);
    f.identity.issueCode(EMAIL);
    const code = f.sent[0].code;
    const bytes = readFileSync(join(f.dir, DB_FILE));
    assert.ok(!bytes.includes(Buffer.from(cookie)), "the raw cookie id leaked into the db");
    assert.ok(!bytes.includes(Buffer.from(code)), "the raw code leaked into the db");
    assert.ok(bytes.includes(Buffer.from(sha256Hex(cookie))), "the cookie's sha256 must be stored");
    assert.ok(bytes.includes(Buffer.from(sha256Hex(code))), "the code's sha256 must be stored");
  });
});

// ---------------------------------------------------------------------------
// The routes: cookie flags, the wall, the hard rule, recovery, no-enumeration
// ---------------------------------------------------------------------------

interface Servers {
  publicServer: Server;
  adminServer: Server;
  publicUrl: string;
}

async function withServer(fn: (f: Fixture, s: Servers) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-identity-http-"));
  const db = openDb(join(dir, DB_FILE), BASE_URL);
  let servers: Servers | undefined;
  try {
    const person = db.createPerson("Mom", EMAIL);
    const { url } = db.issueToken(person.id);
    const clock = new FakeClock();
    const sent: SentCode[] = [];
    const identity = createIdentity({
      db,
      cfg: cfgFor(true),
      clock,
      sendCodeEmail: (email, code) => {
        sent.push({ email, code });
      },
    });
    const fixture: Fixture = {
      db,
      dir,
      person,
      token: url.slice(url.lastIndexOf("/") + 1),
      identity,
      clock,
      sent,
    };
    const { publicServer, adminServer } = createHttpServer({
      db,
      cfg: cfgFor(true),
      dataDir: dir,
      identity,
    });
    try {
      publicServer.listen(0, "127.0.0.1");
      await once(publicServer, "listening");
      adminServer.listen(0, "127.0.0.1");
      await once(adminServer, "listening");
      const address = publicServer.address();
      assert.ok(address !== null && typeof address === "object");
      servers = {
        publicServer,
        adminServer,
        publicUrl: `http://127.0.0.1:${address.port}`,
      };
      await fn(fixture, servers);
    } finally {
      publicServer.close();
      publicServer.closeAllConnections();
      adminServer.close();
      adminServer.closeAllConnections();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Reply {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  setCookie: string | null;
  body: string;
}

async function postJson(publicUrl: string, path: string, payload: unknown): Promise<Reply> {
  const res = await fetch(`${publicUrl}${path}`, {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "content-type": "application/json" },
  });
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    cacheControl: res.headers.get("cache-control"),
    setCookie: res.headers.get("set-cookie"),
    body: await res.text(),
  };
}

/** The `vl_dev=<id>` pair out of a Set-Cookie header, ready for a Cookie header. */
function cookiePair(setCookie: string | null): string | null {
  if (setCookie === null) {
    return null;
  }
  return setCookie.split(";")[0];
}

const PINNED_COOKIE_SUFFIX = "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000";

test("the fresh token's first page load: grace — exact cookie flags, zero emails", async () => {
  await withServer(async (f, s) => {
    const res = await fetch(`${s.publicUrl}/r/${f.token}`);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes('src="/recorder.js"'));
    const setCookie = res.headers.get("set-cookie");
    assert.ok(setCookie !== null, "the first page load sets the device cookie");
    const pair = cookiePair(setCookie);
    assert.ok(pair !== null && /^vl_dev=[0-9a-f]{32}$/.test(pair), "opaque 128-bit hex id");
    assert.equal(setCookie, pair + PINNED_COOKIE_SUFFIX, "exact pinned cookie attributes");
    assert.equal(f.sent.length, 0, "the grace path sends no code email");
  });
});

test("the wall over HTTP: /api/person 403s and the page sets no cookie — but takes keep flowing (the hard rule)", async () => {
  await withServer(async (f, s) => {
    // device 1 registers via the page (grace) and is remembered on /api/person
    const first = await fetch(`${s.publicUrl}/r/${f.token}`);
    const cookie1 = cookiePair(first.headers.get("set-cookie"));
    assert.ok(cookie1 !== null);
    const known = await fetch(`${s.publicUrl}/api/person?token=${f.token}`, {
      headers: { cookie: cookie1 },
    });
    assert.equal(known.status, 200);
    const knownBody = (await known.json()) as { name?: string };
    assert.equal(knownBody.name, "Mom");

    // a second device (no cookie): the page serves the shell but registers nothing
    const walledPage = await fetch(`${s.publicUrl}/r/${f.token}`);
    assert.equal(walledPage.status, 200);
    assert.equal(walledPage.headers.get("set-cookie"), null, "a walled page load never sets the cookie");
    assert.ok((await walledPage.text()).includes('src="/recorder.js"'));
    // …and its data route is the wall
    const walled = await fetch(`${s.publicUrl}/api/person?token=${f.token}`);
    assert.equal(walled.status, 403);
    assert.deepEqual(JSON.parse(await walled.text()), { codeRequired: true });

    // THE HARD RULE (spec §6.1a): a mid-recording tab never meets the wall —
    // create, chunk, heartbeat, finish, and status all keep flowing while walled
    const created = await fetch(`${s.publicUrl}/api/takes`, {
      method: "POST",
      body: JSON.stringify({ token: f.token, kind: "video" }),
      headers: { "content-type": "application/json" },
    });
    assert.equal(created.status, 201, "take creation is never walled");
    const { takeId } = (await created.json()) as { takeId: string };
    const bytes = Buffer.from("story");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const put = await fetch(`${s.publicUrl}/api/takes/${takeId}/chunk?offset=0`, {
      method: "PUT",
      body: bytes,
      headers: { "x-sha256": sha },
    });
    assert.equal(put.status, 200, "chunks are never walled");
    const hb = await fetch(`${s.publicUrl}/api/takes/${takeId}/heartbeat`, { method: "PUT" });
    assert.equal(hb.status, 204, "heartbeats are never walled");
    const fin = await fetch(`${s.publicUrl}/api/takes/${takeId}/finish`, {
      method: "POST",
      body: JSON.stringify({ durationMs: 1000, mime: "video/webm" }),
      headers: { "content-type": "application/json" },
    });
    assert.equal(fin.status, 202, "finish is never walled");
    const status = await fetch(`${s.publicUrl}/api/takes/${takeId}`);
    assert.equal(status.status, 200, "the confirmation-status route is never walled");
    // health is never walled either
    const health = await fetch(`${s.publicUrl}/api/health`);
    assert.equal(health.status, 200);
  });
});

test("recover/start: byte-identical responses for known, unknown, locked, and revoked email (no enumeration)", async () => {
  await withServer(async (f, s) => {
    const known = await postJson(s.publicUrl, "/api/recover/start", { email: EMAIL });
    const unknown = await postJson(s.publicUrl, "/api/recover/start", { email: "nobody@example.com" });
    assert.equal(known.status, 200);
    assert.equal(unknown.status, known.status, "unknown");
    assert.equal(unknown.contentType, known.contentType, "unknown");
    assert.equal(unknown.cacheControl, known.cacheControl, "unknown");
    assert.equal(unknown.body, known.body, "unknown: byte-identical body");
    // the side channels agree with the fiction: exactly one send, for the known address
    assert.deepEqual(
      f.sent.map((m) => m.email),
      [EMAIL],
    );

    // locked: five wrong attempts through the product's own checkCode
    f.identity.issueCode(EMAIL);
    const outstanding = f.sent[f.sent.length - 1].code;
    for (let i = 0; i < 5; i++) {
      assert.equal(f.identity.checkCode(EMAIL, otherCode(outstanding)), "bad");
    }
    assert.equal(f.identity.checkCode(EMAIL, otherCode(outstanding)), "locked", "fixture setup: the email is locked");
    const locked = await postJson(s.publicUrl, "/api/recover/start", { email: EMAIL });
    assert.equal(locked.status, known.status, "locked");
    assert.equal(locked.contentType, known.contentType, "locked");
    assert.equal(locked.cacheControl, known.cacheControl, "locked");
    assert.equal(locked.body, known.body, "locked: byte-identical body — and silently no fresh code");
    assert.equal(f.sent.length, 2, "a locked email is sent nothing beyond the two setup sends (route + fixture)");

    // revoked: recovery is dead for the person, but the reply stays identical
    rawUpdate(f.dir, "UPDATE people SET revoked = 1 WHERE id = ?", f.person.id);
    const revoked = await postJson(s.publicUrl, "/api/recover/start", { email: EMAIL });
    assert.equal(revoked.status, known.status, "revoked");
    assert.equal(revoked.contentType, known.contentType, "revoked");
    assert.equal(revoked.cacheControl, known.cacheControl, "revoked");
    assert.equal(revoked.body, known.body, "revoked: byte-identical body");
    assert.equal(f.sent.length, 2, "a revoked person is sent nothing");
  });
});

test("recovery over HTTP: check success returns the fresh link, remembers the device, retires the old link", async () => {
  await withServer(async (f, s) => {
    // device 1 registers, so a cookie-less request is the second device
    const first = await fetch(`${s.publicUrl}/r/${f.token}`);
    const cookie1 = cookiePair(first.headers.get("set-cookie"));
    assert.ok(cookie1 !== null);

    // the second device: start → one code email
    const started = await postJson(s.publicUrl, "/api/recover/start", { email: EMAIL });
    assert.equal(started.status, 200);
    assert.equal(f.sent.length, 1);

    // typed on this device: check (NO live token → recovery) → the fresh link + this device remembered
    const checked = await postJson(s.publicUrl, "/api/recover/check", {
      email: EMAIL,
      code: f.sent[0].code,
    });
    assert.equal(checked.status, 200);
    const { url } = JSON.parse(checked.body) as { url: string };
    assert.ok(url.startsWith(`${BASE_URL}/r/${f.person.slug}-`), "built from the configured baseUrl");
    const setCookie = checked.setCookie;
    assert.ok(setCookie !== null, "the check response sets the device cookie");
    const pair = cookiePair(setCookie);
    assert.ok(pair !== null && /^vl_dev=[0-9a-f]{32}$/.test(pair));
    assert.equal(setCookie, pair + PINNED_COOKIE_SUFFIX);

    // with the fresh token + the cookie, the page is the person's again
    const freshToken = url.slice(url.lastIndexOf("/") + 1);
    const person = await fetch(`${s.publicUrl}/api/person?token=${freshToken}`, {
      headers: { cookie: pair },
    });
    assert.equal(person.status, 200);
    const personBody = (await person.json()) as { name?: string };
    assert.equal(personBody.name, "Mom");

    // tokenless recovery cleared the registry: only the verifying device is remembered, old device walls
    assert.equal(f.db.countDevices(f.person.id), 1, "recovery resets the registry");
    const oldDevice = await fetch(`${s.publicUrl}/api/person?token=${freshToken}`, {
      headers: { cookie: cookie1 },
    });
    assert.equal(oldDevice.status, 403, "the old device cookie was cleared by rotation");

    // the old link retired: the old token serves the dead-link page
    const oldPage = await fetch(`${s.publicUrl}/r/${f.token}`);
    assert.ok((await oldPage.text()).includes("This link looks mistyped"));
  });
});

test("wall verification over HTTP: live token proves the wall — no rotation, device A survives, device B remembered", async () => {
  await withServer(async (f, s) => {
    const first = await fetch(`${s.publicUrl}/r/${f.token}`);
    const cookie1 = cookiePair(first.headers.get("set-cookie"));
    assert.ok(cookie1 !== null);

    // device B asks for a code; issue it through the real identity (recorder)
    const started = await postJson(s.publicUrl, "/api/recover/start", { email: EMAIL });
    assert.equal(started.status, 200);
    assert.equal(f.sent.length, 1);

    // walled check carries the live token it is standing on
    const checked = await postJson(s.publicUrl, "/api/recover/check", {
      email: EMAIL,
      code: f.sent[0].code,
      token: f.token,
    });
    assert.equal(checked.status, 200);
    assert.deepEqual(JSON.parse(checked.body), { ok: true }, "wall success does not hand out a rotated link");
    const pair = cookiePair(checked.setCookie);
    assert.ok(pair !== null && /^vl_dev=[0-9a-f]{32}$/.test(pair));
    assert.equal(checked.setCookie, pair + PINNED_COOKIE_SUFFIX);

    // device A's token, cookie and registry row all survive
    assert.ok(f.db.lookupToken(f.token) !== null, "device A's token still resolves");
    const personA = await fetch(`${s.publicUrl}/api/person?token=${f.token}`, {
      headers: { cookie: cookie1 },
    });
    assert.equal(personA.status, 200, "device A is still remembered");
    assert.equal(f.db.countDevices(f.person.id), 2, "device B joined, device A was not wiped");
    // device A can still create/record a take on the unchanged token
    const created = await fetch(`${s.publicUrl}/api/takes`, {
      method: "POST",
      body: JSON.stringify({ token: f.token, kind: "video" }),
      headers: { "content-type": "application/json", cookie: cookie1 },
    });
    assert.equal(created.status, 201, "device A can still record");
    // device B passes the gate too
    const personB = await fetch(`${s.publicUrl}/api/person?token=${f.token}`, {
      headers: { cookie: pair },
    });
    assert.equal(personB.status, 200, "the verifying device is remembered");

    // the code was one-time
    const replay = await postJson(s.publicUrl, "/api/recover/check", {
      email: EMAIL,
      code: f.sent[0].code,
      token: f.token,
    });
    assert.equal(replay.status, 400);
    assert.equal(JSON.parse(replay.body).error, "bad");
  });
});

test("wall and recovery share one per-email attempt/lockout account", async () => {
  await withServer(async (f, s) => {
    const first = await fetch(`${s.publicUrl}/r/${f.token}`);
    assert.ok(cookiePair(first.headers.get("set-cookie")) !== null);
    f.identity.issueCode(EMAIL);
    const code = f.sent[0].code;
    // two wrong attempts via the wall (live token)
    for (let i = 0; i < 2; i++) {
      const wallBad = await postJson(s.publicUrl, "/api/recover/check", {
        email: EMAIL,
        code: otherCode(code),
        token: f.token,
      });
      assert.equal(wallBad.status, 400);
      assert.equal(JSON.parse(wallBad.body).error, "bad");
    }
    // three more wrong attempts via tokenless recovery — the same counter reaches 5
    for (let i = 0; i < 3; i++) {
      const recBad = await postJson(s.publicUrl, "/api/recover/check", {
        email: EMAIL,
        code: otherCode(code),
      });
      assert.equal(recBad.status, 400);
      assert.equal(JSON.parse(recBad.body).error, "bad");
    }
    // either route now reports locked — even with the correct code
    const wallLocked = await postJson(s.publicUrl, "/api/recover/check", {
      email: EMAIL,
      code,
      token: f.token,
    });
    assert.equal(wallLocked.status, 429);
    assert.equal(JSON.parse(wallLocked.body).error, "locked");
    const recLocked = await postJson(s.publicUrl, "/api/recover/check", { email: EMAIL, code });
    assert.equal(recLocked.status, 429);
    assert.equal(JSON.parse(recLocked.body).error, "locked");
  });
});

test("recover/check shapes: 400 bad, 429 locked, 400 malformed bodies", async () => {
  await withServer(async (f, s) => {
    f.identity.issueCode(EMAIL);
    const code = f.sent[0].code;
    // five wrong attempts, then the sixth is locked
    for (let i = 0; i < 5; i++) {
      const bad = await postJson(s.publicUrl, "/api/recover/check", { email: EMAIL, code: otherCode(code) });
      assert.equal(bad.status, 400);
      assert.equal(JSON.parse(bad.body).error, "bad");
    }
    const locked = await postJson(s.publicUrl, "/api/recover/check", { email: EMAIL, code: otherCode(code) });
    assert.equal(locked.status, 429);
    assert.equal(JSON.parse(locked.body).error, "locked");

    // an unknown email checks as "bad" — indistinguishable from a wrong code
    const unknown = await postJson(s.publicUrl, "/api/recover/check", {
      email: "nobody@example.com",
      code: "000000",
    });
    assert.equal(unknown.status, 400);
    assert.equal(JSON.parse(unknown.body).error, "bad");

    // malformed bodies are shape errors, not enumeration signals
    const noCode = await postJson(s.publicUrl, "/api/recover/check", { email: EMAIL });
    assert.equal(noCode.status, 400);
    const startMalformed = await postJson(s.publicUrl, "/api/recover/start", {});
    assert.equal(startMalformed.status, 400);
    const startNotString = await postJson(s.publicUrl, "/api/recover/start", { email: 42 });
    assert.equal(startNotString.status, 400);
  });
});
