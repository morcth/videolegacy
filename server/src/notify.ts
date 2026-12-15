/**
 * Notify (Task 11, spec §6.6/§6.9, Global Constraints' Notify line):
 * Brevo SMTP email (arrival, failure, recovery code, Monday digest and
 * the annual archive-account sign-in reminder), the Telegram ping
 * mechanism (delete-request channel ONLY — no Task 11 caller), and the
 * nightly SQLite + event-log backup to `Family Stories/_system/`.
 *
 * Everything with side effects is injectable: `mailer` (nodemailer by
 * default, a recorder in tests), `fetch` (Telegram ping only), `rclone`
 * (backup), and `clock` (all date math — digest idempotence, the
 * 350-day annual-reminder trigger, the nightly backup day key). Templates
 * are plain strings; no templating dependency.
 */
import nodemailer from "nodemailer";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.js";
import type { Db, Person, TakeRow } from "./db.js";
import { mirrorRootFor, rclone } from "./drive.js";
import { STUCK_PIPELINE_MS } from "./pipeline.js";
import { realClock, type Clock } from "./timers.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rolling window for the weekly digest's "this week" counts/events. */
export const DIGEST_WINDOW_MS = 7 * DAY_MS;

/**
 * System-state keys (migration 8's `system_state` table). The digest and
 * backup store the local day / ISO timestamp of their last successful run
 * here so timer re-fires and restarts are idempotent.
 */
export const DIGEST_LAST_SENT_KEY = "digest:last-sent";
export const ANNUAL_REMINDER_LAST_SENT_KEY = "annual-reminder:last-sent";
export const BACKUP_LAST_DAY_KEY = "backup:last-day";
export const BACKUP_FAILED_LAST_DAY_KEY = "backup-failed:last-day";
export const RECONCILE_LAST_DAY_KEY = "mirror-reconcile:last-day";
export const RECONCILE_FAILED_LAST_DAY_KEY = "mirror-reconcile-failed:last-day";
/** Day marker for the boot rclone-missing system event (same pattern as backup-failed). */
export const RCLONE_MISSING_LAST_DAY_KEY = "rclone-missing:last-day";
/** Day marker for the weekly tick's unconfigured-mail skip log (once per day, not per minute). */
export const DIGEST_SKIP_LOG_DAY_KEY = "digest-skip-log:last-day";

/** Record a boot rclone-missing incident at most once per local day. */
export function recordRcloneMissingOnce(
  db: Db,
  day: string,
  detail: string | null,
  atIso: string,
): void {
  if (db.getSystemState(RCLONE_MISSING_LAST_DAY_KEY) === day) {
    return;
  }
  db.recordSystemEvent("rclone-missing", detail, atIso);
  db.setSystemState(RCLONE_MISSING_LAST_DAY_KEY, day);
}

/**
 * Log the weekly tick's unconfigured-mail skip at most once per local day
 * (the timer re-fires each minute; the skip line must not flood the log).
 * Only the log is deduped — the digest marker stays unset, so a later
 * configured tick still sends.
 */
export function noteDigestUnconfiguredOnce(
  db: Db,
  day: string,
  log: (line: string) => void,
): void {
  if (db.getSystemState(DIGEST_SKIP_LOG_DAY_KEY) === day) {
    return;
  }
  log("notify: digest mail not configured — skipped (will retry when configured)");
  db.setSystemState(DIGEST_SKIP_LOG_DAY_KEY, day);
}

/** Whether the digest has the SMTP fields it needs (host, sender, recipient). */
export function isDigestConfigured(cfg: Config): boolean {
  return (
    cfg.smtp.host.trim() !== "" &&
    cfg.smtp.from.trim() !== "" &&
    cfg.smtp.to.trim() !== ""
  );
}

/**
 * Record a reconcile failure at most once per local day (the 60 s timer
 * retries a failed reconcile every minute until it succeeds or the day's
 * digest has gone out; the incident log must not flood with duplicates).
 */
export function recordReconcileFailureOnce(
  db: Db,
  day: string,
  detail: string,
  atIso: string,
): void {
  if (db.getSystemState(RECONCILE_FAILED_LAST_DAY_KEY) === day) {
    return;
  }
  db.recordSystemEvent("reconcile-failed", detail, atIso);
  db.setSystemState(RECONCILE_FAILED_LAST_DAY_KEY, day);
}

/**
 * The annual archive-account sign-in reminder fires when its last send is
 * strictly older than 350 days (the plan's threshold; the 15-day slack
 * lets the weekly Monday digest land the reminder within a few days of
 * the anniversary rather than slipping past it).
 */
export const ANNUAL_REMINDER_THRESHOLD_MS = 350 * DAY_MS;

/**
 * Device-registry freshness window: Task 8 records a device's `first_seen`
 * at the page load that registers it; a take whose start falls within 24
 * hours after a device's first_seen is flagged "new" in the arrival email.
 */
export const NEW_DEVICE_WINDOW_MS = DAY_MS;

/** Remote directory for the nightly system backup (`Family Stories/_system/`). */
export const BACKUP_REMOTE_DIR = "Family Stories/_system";

/** Local calendar day key `YYYY-MM-DD` (local timezone, matching Monday 08:00 local). */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** The digest's Monday 08:00-local schedule semantics (catch-up allowed later that Monday). */
export function isMondayDigestDue(now: number): boolean {
  const d = new Date(now);
  if (d.getDay() !== 1) return false;
  return d.getHours() * 60 + d.getMinutes() >= 8 * 60;
}

/** Whether today's local digest has already been marked sent. */
export function digestSentOn(db: Db, now: number): boolean {
  const last = db.getSystemState(DIGEST_LAST_SENT_KEY);
  if (last === undefined) return false;
  const ms = Date.parse(last);
  return Number.isFinite(ms) && localDayKey(ms) === localDayKey(now);
}

// ---------------------------------------------------------------------------
// Mailer — nodemailer/Brevo SMTP, injectable transport factory for tests.
// ---------------------------------------------------------------------------

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  /** False when SMTP config is absent: sends are honest no-ops (no network). */
  readonly configured: boolean;
  send(message: MailMessage): Promise<void>;
}

export interface SmtpTransportOptions {
  host: string;
  port: number;
  secure: boolean;
  auth?: { user: string; pass: string };
  /** Connection establishment bound (DNS + connect + TLS) in ms. */
  connectionTimeout: number;
  /** Socket inactivity bound in ms (bounds the awaited arrival/failure mail). */
  socketTimeout: number;
}

/** Stated SMTP bounds: connection ≤10 s, socket inactivity ≤30 s. */
export const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
export const SMTP_SOCKET_TIMEOUT_MS = 30_000;

export interface MailTransport {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    text: string;
  }): Promise<unknown>;
}

export type TransportFactory = (options: SmtpTransportOptions) => MailTransport;

function defaultTransportFactory(options: SmtpTransportOptions): MailTransport {
  const transporter = nodemailer.createTransport({
    host: options.host,
    port: options.port,
    secure: options.secure,
    connectionTimeout: options.connectionTimeout,
    socketTimeout: options.socketTimeout,
    ...(options.auth === undefined ? {} : { auth: options.auth }),
  });
  return {
    async sendMail(message) {
      await transporter.sendMail(message);
    },
  };
}

/**
 * `createMailer(cfg): Mailer` — nodemailer over Brevo's SMTP relay. When
 * the required env is absent (`SMTP_HOST` or `SMTP_FROM` empty) the
 * returned mailer is `configured: false` and its `send` resolves without
 * touching the network — dev/e2e/tests never send real mail.
 */
export function createMailer(cfg: Config, makeTransport: TransportFactory = defaultTransportFactory): Mailer {
  const host = cfg.smtp.host.trim();
  const from = cfg.smtp.from.trim();
  if (host === "" || from === "") {
    return {
      configured: false,
      async send() {
        // intentional no-op — callers log an honest skip without body/code
      },
    };
  }
  const options: SmtpTransportOptions = {
    host,
    port: cfg.smtp.port,
    secure: cfg.smtp.port === 465,
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    ...(cfg.smtp.user !== "" || cfg.smtp.pass !== ""
      ? { auth: { user: cfg.smtp.user, pass: cfg.smtp.pass } }
      : {}),
  };
  const transport = makeTransport(options);
  return {
    configured: true,
    async send(message) {
      await transport.sendMail({
        from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Telegram ping — the delete-request channel ONLY (owner rule).
// ---------------------------------------------------------------------------

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** Telegram ping bound (one HTTP call; the confirmation never waits on it anyway). */
export const TELEGRAM_TIMEOUT_MS = 10_000;

export type FetchLike = (
  url: string,
  init?: FetchInit,
) => Promise<{ ok: boolean; status: number }>;

// ---------------------------------------------------------------------------
// The notify service.
// ---------------------------------------------------------------------------

export interface NotifyDeps {
  db: Db;
  cfg: Config;
  /** Injectable clock for all date math (digest/reminder/backup). */
  clock?: Clock;
  /** Injectable mailer; defaults to createMailer(cfg). */
  mailer?: Mailer;
  /** Injectable fetch for pingTelegram (the only fetch in this module). */
  fetch?: FetchLike;
  /** Telegram ping timeout override (tests use a short value); default TELEGRAM_TIMEOUT_MS. */
  telegramTimeoutMs?: number;
  /** Injectable rclone runner for backupNightly; defaults to drive.rclone. */
  rclone?: (args: string[]) => Promise<string>;
  /** Root for mirror/takes/DB measurement; defaults to cfg.dataDir. */
  dataDir?: string;
  /** Log sink; defaults to console.log. */
  log?: (line: string) => void;
}

/** Honest outcome of one digest send attempt (admin resend reports it verbatim). */
export type DigestSendResult =
  | { sent: true }
  | { sent: false; reason: "already-sent-today" | "not-configured" | "in-flight" };

/** The pipeline's Notify boundary is satisfied by this object (Tasks 9/11). */
export interface Notify {
  /** Pipeline adapter: derives deviceSeen from the Task 8 registry, then sendArrivalEmail. */
  arrivalEmail(take: TakeRow, person: Person): Promise<void>;
  /** Pipeline failure email (archiving broke; operator needs to know). */
  failureEmail(take: TakeRow, person: Person, reason: string): Promise<void>;
  /** Arrival email with the explicit new-device flag. */
  sendArrivalEmail(take: TakeRow, person: Person, deviceSeen: "new" | "known"): Promise<void>;
  /** Monday 08:00 local digest; idempotent per local day; marks itself sent. Force bypasses today's marker. */
  sendDigest(opts?: { force?: boolean }): Promise<DigestSendResult>;
  /** Telegram bot API ping — the delete-request mechanism (no Task 11 caller). */
  pingTelegram(text: string): Promise<void>;
  /** Nightly SQLite .backup + event log → Family Stories/_system/; once per local day. */
  backupNightly(): Promise<void>;
  /** Task 8's recovery-code email (replaces the raw-code console default in wiring). */
  sendCodeEmail(email: string, code: string): Promise<void>;
}

/** The §6.5 archive path for arrival/digest copy (stamp is UTC, as Drive's). */
function archivePathFor(db: Db, person: Person, take: TakeRow): string {
  const stamp = `${take.started_at.slice(0, 10)} ${take.started_at.slice(11, 13)}${take.started_at.slice(14, 16)}`;
  const year = stamp.slice(0, 4);
  const kind = take.kind === "voice" ? "voice" : "video";
  const ext = kind === "voice" ? "m4a" : "mp4";
  const collision = db.driveCollisionIndex(take);
  const suffix = collision > 0 ? `-${collision + 1}` : "";
  return `Family Stories/${person.name}/${year}/${stamp} — ${kind}${suffix}.${ext}`;
}

function minutesFor(ms: number | null): number {
  if (ms === null || !Number.isFinite(ms)) return 1;
  return Math.max(1, Math.round(ms / 60_000));
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function dirBytes(root: string): number {
  if (!existsSync(root)) return 0;
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    let st;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      let entries: string[];
      try {
        entries = readdirSync(current);
      } catch {
        continue;
      }
      for (const name of entries) stack.push(join(current, name));
    } else if (st.isFile()) {
      total += st.size;
    }
  }
  return total;
}

function fileBytes(path: string): number {
  try {
    return lstatSync(path).size;
  } catch {
    return 0;
  }
}

export function createNotify(deps: NotifyDeps): Notify {
  const db = deps.db;
  const cfg = deps.cfg;
  const clock = deps.clock ?? realClock;
  const mailer = deps.mailer ?? createMailer(cfg);
  const fetchFn: FetchLike =
    deps.fetch ??
    ((url, init) => globalThis.fetch(url, init as RequestInit | undefined));
  const runRclone = deps.rclone ?? rclone;
  const telegramTimeoutMs = deps.telegramTimeoutMs ?? TELEGRAM_TIMEOUT_MS;
  const dataDir = deps.dataDir ?? cfg.dataDir;
  const log = deps.log ?? console.log;

  /**
   * Send through the mailer, or log an honest skip when SMTP is not
   * configured. Returns whether a real send happened (so callers never
   * mark digest/reminder state on an unsent message). Never logs bodies —
   * a code email's digits never reach the log either way.
   */
  async function deliver(to: string, subject: string, text: string): Promise<boolean> {
    if (!mailer.configured || to.trim() === "") {
      log(`notify: mail not configured — skipped "${subject}"`);
      return false;
    }
    await mailer.send({ to, subject, text });
    return true;
  }

  // Self-idempotence: a concurrent sendDigest call (timer + a future admin
  // resend, etc.) returns immediately instead of double-sending; the
  // persisted same-day marker remains the cross-process/restart guard.
  let digestSending = false;

  function determineDeviceSeen(take: TakeRow, person: Person): "new" | "known" {
    const started = Date.parse(take.started_at);
    if (!Number.isFinite(started)) return "known";
    for (const device of db.listDevicesForPerson(person.id)) {
      const first = Date.parse(device.first_seen);
      if (!Number.isFinite(first)) continue;
      if (first <= started + 60_000 && started - first <= NEW_DEVICE_WINDOW_MS) {
        return "new";
      }
    }
    return "known";
  }

  async function sendArrivalEmail(
    take: TakeRow,
    person: Person,
    deviceSeen: "new" | "known",
  ): Promise<void> {
    const path = archivePathFor(db, person, take);
    const minutes = minutesFor(take.duration);
    const kind = take.kind === "voice" ? "voice" : "video";
    const subject = `${person.name} recorded ${plural(minutes, "minute")} — ${path}`;
    const lines = [
      `${person.name} just recorded a ${plural(minutes, "minute")} ${kind} story.`,
      "",
      `Watch it: ${take.watch_url ?? "(watch link not available yet)"}`,
      "",
      `Saved in Drive: ${path}`,
    ];
    if (deviceSeen === "new") {
      lines.push(
        "",
        `New device: this take came from a device not seen before for ${person.name}.`,
      );
    }
    await deliver(cfg.smtp.to, subject, lines.join("\n"));
  }

  async function failureEmail(take: TakeRow, person: Person, reason: string): Promise<void> {
    const subject = `Family Stories: ${person.name}'s take needs attention`;
    const text = [
      `A take from ${person.name} needs attention.`,
      "",
      `Take: ${take.id}`,
      `Status: ${take.status}`,
      `Reason: ${reason}`,
      `Expected path: ${archivePathFor(db, person, take)}`,
    ].join("\n");
    await deliver(cfg.smtp.to, subject, text);
  }

  async function sendCodeEmail(email: string, code: string): Promise<void> {
    const subject = "Your Family Stories sign-in code";
    const text = [
      `Your Family Stories code is: ${code}`,
      "",
      "Type it on the device where you are recording. It works for 15 minutes.",
      "If you did not ask for this, you can ignore this email.",
    ].join("\n");
    await deliver(email, subject, text);
  }

  function annualReminderDue(now: number): boolean {
    const last = db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY);
    if (last === undefined) return true;
    const lastMs = Date.parse(last);
    if (!Number.isFinite(lastMs)) return true;
    return now - lastMs > ANNUAL_REMINDER_THRESHOLD_MS;
  }

  function buildDigest(now: number, reminderDue: boolean): string {
    const weekStart = now - DIGEST_WINDOW_MS;
    const sinceIso = new Date(weekStart).toISOString();
    const lines: string[] = [`Family Stories — weekly digest — ${localDayKey(now)}`, ""];

    // Per-person section.
    lines.push("People");
    const people = db.listPeople();
    if (people.length === 0) {
      lines.push("  (no people yet)");
    }
    for (const person of people) {
      const saved = db.listTakesForPerson(person.id);
      const weekTakes = saved.filter((t) => {
        const ms = Date.parse(t.started_at);
        return Number.isFinite(ms) && ms >= weekStart && ms <= now;
      });
      // Same per-take minute convention as the arrival email: a saved take
      // is at least one minute happened (null duration coalesces to 1).
      const weekMinutes = weekTakes.reduce((sum, t) => sum + minutesFor(t.duration), 0);
      const latest = saved.length > 0 ? saved[0] : undefined;
      let line =
        `  ${person.name}: ${plural(weekTakes.length, "take")} this week, ` +
        plural(weekMinutes, "minute");
      if (latest === undefined) {
        line += "; no takes yet (60+ days silent)";
      } else {
        const lastMs = Date.parse(latest.started_at);
        const days = Number.isFinite(lastMs)
          ? Math.max(0, Math.floor((now - lastMs) / DAY_MS))
          : null;
        if (days === null) {
          line += "; last take date unknown (60+ days silent)";
        } else {
          line += `; last take ${plural(days, "day")} ago`;
          if (days >= 60) line += ` (60+ days silent)`;
        }
      }
      const newDevices = db
        .listDevicesForPerson(person.id)
        .filter((d) => {
          const ms = Date.parse(d.first_seen);
          return Number.isFinite(ms) && ms >= weekStart && ms <= now;
        });
      if (newDevices.length > 0) {
        const latestDevice = newDevices[newDevices.length - 1];
        line += `; new device seen ${localDayKey(Date.parse(latestDevice.first_seen))}`;
      }
      lines.push(line);
    }

    // System section.
    lines.push("", "System");
    // Same age distinction the worker uses (Task 10): only takes whose
    // current status is older than STUCK_PIPELINE_MS (15 min, imported —
    // no duplicated constant) count as "stuck"; healthy in-flight takes
    // mid-pipeline are not reported as stuck.
    const stuckCutoffIso = new Date(now - STUCK_PIPELINE_MS).toISOString();
    const stuck = db.listStuckPipelineTakes(stuckCutoffIso);
    if (stuck.length === 0) {
      lines.push("  Stuck staging: none");
    } else {
      lines.push(
        `  Stuck staging: ${stuck.length} — ${stuck
          .map((t) => `${t.id} [${t.status}]`)
          .join(", ")}`,
      );
    }
    // Task 12's real query: only OPEN requests surface (handled ones are
    // operator bookkeeping, not pending work).
    const openDeleteRequests = db.listOpenDeleteRequests();
    if (openDeleteRequests.length === 0) {
      lines.push("  Open delete requests: none");
    } else {
      lines.push(
        `  Open delete requests: ${openDeleteRequests.length} — ${openDeleteRequests
          .map((r) => `${r.person_name} / ${r.take_id}`)
          .join(", ")}`,
      );
    }

    const systemEvents = db.listSystemEventsSince(sinceIso);
    const codeSent = systemEvents.filter((e) => e.kind === "code-sent").length;
    const codeCompleted = systemEvents.filter((e) => e.kind === "code-completed").length;
    lines.push(`  Recovery codes: sent ${codeSent}, completed ${codeCompleted}`);

    // Mirror size + drift events from Task 10's weekly reconcile.
    const mirrorRoot = mirrorRootFor(dataDir);
    const mirrorBytes = dirBytes(mirrorRoot);
    const events = db.listEventsSince(sinceIso);
    const mirrorEvents = events.filter((e) => e.kind.startsWith("mirror-"));
    const countMirror = (kind: string) => mirrorEvents.filter((e) => e.kind === kind).length;
    lines.push(`  Mirror size: ${mirrorBytes} bytes`);
    lines.push(
      `  Mirror drift this week: missing-local=${countMirror("mirror-missing-local")}, ` +
        `missing-remote=${countMirror("mirror-missing-remote")}, ` +
        `drift=${countMirror("mirror-drift")}, ` +
        `check-failed=${countMirror("mirror-check-failed")}, ` +
        `unprobeable=${countMirror("mirror-unprobeable")}`,
    );
    for (const event of mirrorEvents) {
      lines.push(
        `    ${event.kind} ${event.take_id}${event.detail === null ? "" : `: ${event.detail}`}`,
      );
    }

    // Storage used: local data footprint (takes staging + mirror + DB).
    const takesBytes = dirBytes(join(dataDir, "takes"));
    const dbBytes = fileBytes(cfg.dbPath);
    const storageUsed = takesBytes + mirrorBytes + dbBytes;
    lines.push(
      `  Storage used: ${storageUsed} bytes local ` +
        `(takes ${takesBytes}, mirror ${mirrorBytes}, database ${dbBytes})`,
    );

    // Incidents: pipeline/retry events + system events (excluding codes).
    lines.push("  Incidents this week:");
    const incidentCounts = new Map<string, number>();
    for (const event of events) {
      if (event.kind.startsWith("mirror-")) continue;
      incidentCounts.set(event.kind, (incidentCounts.get(event.kind) ?? 0) + 1);
    }
    if (incidentCounts.size === 0) {
      lines.push("    (none)");
    } else {
      for (const [kind, count] of incidentCounts) {
        lines.push(`    ${kind}: ${count}`);
      }
    }
    const systemIncidents = systemEvents.filter(
      (e) => e.kind !== "code-sent" && e.kind !== "code-completed",
    );
    const systemIncidentCounts = new Map<string, number>();
    for (const event of systemIncidents) {
      systemIncidentCounts.set(event.kind, (systemIncidentCounts.get(event.kind) ?? 0) + 1);
    }
    for (const [kind, count] of systemIncidentCounts) {
      lines.push(`    system ${kind}: ${count}`);
    }
    // Honest relabel: no in-app event kind produces tunnel incidents — the
    // tunnel is watched by the external uptime monitor (spec §6.6/§6.9).
    lines.push("    tunnel: external monitor — not recorded in-app");

    if (reminderDue) {
      lines.push(
        "",
        "Archive-account sign-in reminder: sign into the archive account and use Drive for a few minutes this week.",
      );
    }
    return lines.join("\n");
  }

  async function sendDigest(opts: { force?: boolean } = {}): Promise<DigestSendResult> {
    if (digestSending) {
      log("notify: digest send already in flight — skipped");
      return { sent: false, reason: "in-flight" };
    }
    digestSending = true;
    try {
      const now = clock.now();
      // Fast-path: no mail configuration or no recipient -> skip BEFORE
      // building the digest (which walks takes/ and mirror/) and before
      // touching any marker, so a later configured call still sends.
      if (!mailer.configured || cfg.smtp.to.trim() === "") {
        log("notify: digest mail not configured — skipped");
        return { sent: false, reason: "not-configured" };
      }
      if (!opts.force && digestSentOn(db, now)) {
        log("notify: digest already sent today — skipped");
        return { sent: false, reason: "already-sent-today" };
      }
      // Read the reminder decision ONCE and pass it to the builder so the
      // marker is set only when the reminder line was actually included.
      const reminderIncluded = annualReminderDue(now);
      const text = buildDigest(now, reminderIncluded);
      const subject = `Family Stories — weekly digest — ${localDayKey(now)}`;
      const sent = await deliver(cfg.smtp.to, subject, text);
      if (!sent) return { sent: false, reason: "not-configured" };
      const nowIso = new Date(now).toISOString();
      db.setSystemState(DIGEST_LAST_SENT_KEY, nowIso);
      if (reminderIncluded) {
        db.setSystemState(ANNUAL_REMINDER_LAST_SENT_KEY, nowIso);
      }
      return { sent: true };
    } finally {
      digestSending = false;
    }
  }

  async function pingTelegram(text: string): Promise<void> {
    const token = cfg.telegram.token.trim();
    const chatId = cfg.telegram.chatId.trim();
    if (token === "" || chatId === "") {
      throw new Error("telegram not configured — set TELEGRAM_TOKEN and TELEGRAM_CHAT_ID");
    }
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(telegramTimeoutMs),
    });
    if (!res.ok) {
      throw new Error(`telegram sendMessage failed (${res.status})`);
    }
  }

  async function backupNightly(): Promise<void> {
    const now = clock.now();
    const day = localDayKey(now);
    if (db.getSystemState(BACKUP_LAST_DAY_KEY) === day) {
      log(`notify: nightly backup already done for ${day} — skipped`);
      return;
    }
    let tmp: string | undefined;
    try {
      // Temp-dir creation is inside the failure-covered path: an OS/tmpdir
      // failure must record the day-deduped backup-failed event and rethrow
      // like every snapshot/rclone/write failure (and finally must not try
      // to clean up a directory that never existed).
      tmp = mkdtempSync(join(tmpdir(), "videolegacy-backup-"));
      const dbName = `videolegacy-${day}.db`;
      const logName = `videolegacy-${day}-events.jsonl`;
      const dbSnapshot = join(tmp, dbName);
      const eventLog = join(tmp, logName);
      await db.backupTo(dbSnapshot);
      const lines: string[] = [];
      for (const event of db.listAllEvents()) {
        lines.push(
          JSON.stringify({
            source: "take",
            id: event.id,
            takeId: event.take_id,
            kind: event.kind,
            detail: event.detail,
            at: event.at,
          }),
        );
      }
      for (const event of db.listSystemEvents()) {
        lines.push(
          JSON.stringify({
            source: "system",
            id: event.id,
            kind: event.kind,
            detail: event.detail,
            at: event.at,
          }),
        );
      }
      writeFileSync(eventLog, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
      const prefix = cfg.rcloneRemote.endsWith(":") ? cfg.rcloneRemote : `${cfg.rcloneRemote}:`;
      const destRoot = `${prefix}${BACKUP_REMOTE_DIR}`;
      await runRclone([
        "copyto",
        dbSnapshot,
        `${destRoot}/${dbName}`,
        "--transfers",
        "1",
        "--drive-chunk-size",
        "8M",
      ]);
      await runRclone([
        "copyto",
        eventLog,
        `${destRoot}/${logName}`,
        "--transfers",
        "1",
        "--drive-chunk-size",
        "8M",
      ]);
      db.setSystemState(BACKUP_LAST_DAY_KEY, day);
    } catch (err) {
      // Surface the failure in the digest's incidents once per local day
      // (the 60 s timer retries; an expired Drive token may fail for weeks,
      // so one event per day is the honest signal without flooding).
      try {
        if (db.getSystemState(BACKUP_FAILED_LAST_DAY_KEY) !== day) {
          db.recordSystemEvent(
            "backup-failed",
            `${day}: ${err instanceof Error ? err.message : String(err)}`,
            new Date(now).toISOString(),
          );
          db.setSystemState(BACKUP_FAILED_LAST_DAY_KEY, day);
        }
      } catch {
        // reporting must never mask the original backup failure
      }
      throw err;
    } finally {
      if (tmp !== undefined) {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  return {
    async arrivalEmail(take, person) {
      await sendArrivalEmail(take, person, determineDeviceSeen(take, person));
    },
    failureEmail,
    sendArrivalEmail,
    sendDigest,
    pingTelegram,
    backupNightly,
    sendCodeEmail,
  };
}

/**
 * The nightly backup schedule's local-time window: from 02:00 local
 * onwards (a boot after 02:00 catches up the day's backup; backupNightly
 * itself is idempotent per local day).
 */
export function isNightlyBackupWindow(now: number): boolean {
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes() >= 2 * 60;
}
