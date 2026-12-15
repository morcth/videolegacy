import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { generateTail, hashToken, slugify } from "./tokens.js";

export interface Person {
  id: number;
  name: string;
  email?: string;
  slug: string;
  revoked: boolean;
}

interface PersonRow {
  id: number;
  name: string;
  email: string | null;
  slug: string;
  revoked: number;
}

/**
 * `openDb(path, baseUrl?, linkStoreKey?)` opens (creating if needed) the
 * SQLite store and brings its schema up to date.
 *
 * - `baseUrl` is the public origin used to build the /r/ link returned by
 *   `issueToken` (env BASE_URL at the call site; the server passes
 *   `config.baseUrl`).
 * - `linkStoreKey` is the security key material (production passes the
 *   ADMIN_TOKEN) for the encrypted-at-rest copy of the current token that
 *   powers the admin's zero-friction re-send-link. Empty/absent: tokens
 *   are stored hashed-only (no ciphertext is written), so the current
 *   link is NOT recoverable later — admin resend-link answers an honest
 *   409 and the operator must reissue. Non-empty: `issueToken` writes an
 *   AES-256-GCM ciphertext (random IV, AAD, auth tag; key derived by
 *   sha256 with domain separation) beside the sha256 hash, so a DB-file
 *   leak alone still leaks no links (the raw token/tail never appear in
 *   the file), while `getCurrentLink` can decrypt the active row without
 *   rotating it. Changing the key later makes previously stored links
 *   undecryptable (re-send 409; reissue still works).
 */
export function openDb(
  path: string,
  baseUrl = "http://localhost:8080",
  linkStoreKey = "",
): Db {
  return new Db(path, baseUrl, linkStoreKey);
}

interface Migration {
  id: number;
  name: string;
  sql: string;
}

/**
 * The pipeline failure event kinds that decide a failed take's disposition
 * (the last one on the event log wins). Shared by the retry queue and the
 * mirror reconcile's failed-share inclusion.
 */
const TERMINAL_FAILURE_EVENTS: ReadonlySet<string> = new Set([
  "failed-probe",
  "failed-normalize",
  "stuck-normalize",
  "empty-take",
  "take-file-missing",
  "failed-upload",
  "failed-share",
]);

/**
 * Additive migrations: append new entries with increasing ids — never edit
 * or reorder an entry that has shipped.
 */
const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    name: "people_and_tokens",
    sql: `
      CREATE TABLE people (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT,
        slug TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person_id INTEGER NOT NULL REFERENCES people(id),
        hash TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        issued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX idx_people_slug ON people(slug);
      CREATE INDEX idx_tokens_slug ON tokens(slug);
      CREATE INDEX idx_tokens_person ON tokens(person_id);
      -- one active token per person, enforced by the database itself
      CREATE UNIQUE INDEX idx_tokens_one_active ON tokens(person_id) WHERE active = 1;
    `,
  },
  {
    id: 2,
    name: "takes",
    sql: `
      CREATE TABLE takes (
        id TEXT PRIMARY KEY,
        person_id INTEGER NOT NULL REFERENCES people(id),
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        mime TEXT,
        watch_url TEXT
      );

      CREATE INDEX idx_takes_person ON takes(person_id);
    `,
  },
  {
    id: 3,
    name: "chunk_journal",
    sql: `
      CREATE TABLE chunk_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        take_id TEXT NOT NULL REFERENCES takes(id),
        "offset" INTEGER NOT NULL,
        length INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        accepted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX idx_chunk_journal_take ON chunk_journal(take_id, id);
    `,
  },
  {
    id: 4,
    name: "take_liveness_and_duration",
    // Task 4, additive: liveness for the 30-minute finalize backstop
    // (spec §6.3) and the finish call's duration. The backfill seeds
    // pre-migration rows with their start time, so an old open take is
    // stale only by its true age — never instantly by a NULL stamp.
    sql: `
      ALTER TABLE takes ADD COLUMN last_seen_at TEXT;
      ALTER TABLE takes ADD COLUMN duration INTEGER;
      UPDATE takes SET last_seen_at = started_at WHERE last_seen_at IS NULL;
    `,
  },
  {
    id: 5,
    name: "identity_devices_and_recovery",
    // Task 8 (spec §6.1a), additive: the remembered-device registry and
    // the recovery-code store. Both hold sha256 HEX DIGESTS ONLY — a raw
    // cookie id or code never touches disk. `devices` is person-scoped
    // (a couple sharing one iPad each get their own rows; the same
    // cookie hash may appear under several people). `recovery_codes`
    // keeps one outstanding code per person with its attempts and
    // lockout deadline (the address an email goes to is the person row's
    // stored email — nothing reads a copy of it here).
    sql: `
      CREATE TABLE devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person_id INTEGER NOT NULL REFERENCES people(id),
        hash TEXT NOT NULL,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL
      );

      CREATE UNIQUE INDEX idx_devices_person_hash ON devices(person_id, hash);
      CREATE INDEX idx_devices_person ON devices(person_id);

      CREATE TABLE recovery_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person_id INTEGER NOT NULL UNIQUE REFERENCES people(id),
        hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT
      );
    `,
  },
  {
    id: 6,
    name: "pipeline_events",
    // Task 9 (spec §6.4), additive: the per-take event log the pipeline
    // writes (failed-probe, failed-normalize, empty-take, …) — the
    // durable record the digest and admin page read. `at` uses the SQL
    // default like chunk_journal's accepted_at: events are operator
    // telemetry, not liveness the clock seam must control.
    sql: `
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        take_id TEXT NOT NULL REFERENCES takes(id),
        kind TEXT NOT NULL,
        detail TEXT,
        at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX idx_events_take ON events(take_id, id);
    `,
  },
  {
    id: 7,
    name: "take_status_timestamp",
    // Task 10, additive: when the current status was entered — the stuck-take
    // re-poll's age basis. Existing rows backfill from started_at (old
    // stuck staged/normalizing/uploading rows become recoverable).
    sql: `
      ALTER TABLE takes ADD COLUMN status_at TEXT;
      UPDATE takes SET status_at = started_at WHERE status_at IS NULL;
    `,
  },
  {
    id: 8,
    name: "system_state_and_events",
    // Task 11, additive: system-level facts that belong to no take —
    // system_state is a tiny key/value store (digest last-sent day,
    // annual-reminder last-sent, nightly-backup last day); system_events
    // is the append-only operator log for cross-take occurrences
    // (code-sent/code-completed from the identity ladder, boot-time
    // incidents like rclone-missing, schedule failures). Per-take events
    // stay in `events`; `at` is always stamped by the caller's injected
    // clock (never a SQL default) so fake-clock tests stay deterministic.
    sql: `
      CREATE TABLE system_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE system_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        detail TEXT,
        at TEXT NOT NULL
      );

      CREATE INDEX idx_system_events_at ON system_events(at);
    `,
  },
  {
    id: 9,
    name: "delete_requests_tunables_link_store",
    // Task 12, additive: delete requests (the app never deletes a take —
    // this table only records the person's ask), persisted runtime
    // tunables (incl. identity.device_wall, consulted at gate time), and
    // the encrypted-at-rest current-link column that makes the admin's
    // zero-friction re-send-link possible without storing the raw token
    // (a db leak alone still leaks no links; see Db.getCurrentLink).
    // The partial unique index makes "one open request per take" a
    // database invariant, so duplicate taps are idempotent under races.
    sql: `
      CREATE TABLE delete_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person_id INTEGER NOT NULL REFERENCES people(id),
        take_id TEXT NOT NULL REFERENCES takes(id),
        requested_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        handled_at TEXT
      );

      CREATE INDEX idx_delete_requests_take ON delete_requests(take_id);
      CREATE INDEX idx_delete_requests_status ON delete_requests(status);
      CREATE UNIQUE INDEX idx_delete_requests_one_open
        ON delete_requests(take_id) WHERE status = 'open';

      CREATE TABLE tunables (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      ALTER TABLE tokens ADD COLUMN token_encrypted TEXT;
    `,
  },
  {
    id: 10,
    name: "recovery_attempts_by_email_hash",
    // Final-review fix (no-enumeration + lockout evasion): attempts and
    // lockout live per normalized email hash for ALL addresses — known,
    // unknown, and revoked — so the verdict sequence (bad ×5 → locked) is
    // identical for an on-file and an off-roster address. Additive: the
    // old per-person recovery_codes columns stay in place, unused for
    // accounting now.
    sql: `
      CREATE TABLE recovery_attempts (
        email_hash TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT
      );
    `,
  },
  {
    id: 11,
    name: "take_device_descriptor",
    // Final-review fix (spec §6.5): the sidecar's `device` field comes from
    // a compact client descriptor sent with take creation. Additive column;
    // old rows read NULL (sidecar writes device: null).
    sql: `
      ALTER TABLE takes ADD COLUMN device TEXT;
    `,
  },
];

interface TokenRow {
  id: number;
  person_id: number;
  hash: string;
  slug: string;
  active: number;
}

/**
 * One take row. Statuses flow `open → finalizing → saved` as Tasks 3–9
 * land (plus their failure variants); a take is "confirmed" — and so
 * visible in a person's history — only once `status = 'saved'` AND a
 * Drive watch link exists.
 */
export interface TakeRow {
  id: string;
  person_id: number;
  kind: string;
  status: string;
  started_at: string;
  bytes: number;
  mime: string | null;
  watch_url: string | null;
  /**
   * Liveness: the last creation/heartbeat/append, always stamped by the
   * ingest layer's clock (never a SQL default) so staleness is
   * deterministic. Nullable like the column: the migration backfills
   * pre-migration rows and the ingest layer always writes it, but a
   * raw-seeded row can read null — consumers must treat null as "never
   * stale" (the fail-safe), not as a timestamp.
   */
  last_seen_at: string | null;
  /** Take length in ms from the finish call; null until known. */
  duration: number | null;
  /** Compact client device descriptor (e.g. "Linux x86_64 · Chrome"), or null. */
  device: string | null;
}

/**
 * One remembered device (spec §6.1a). `hash` is the sha256 hex of the raw
 * `vl_dev` cookie id — the id itself never lands in the store. Timestamps
 * are ISO strings stamped by the identity layer's clock, never SQL
 * defaults, so fake-clock tests stay deterministic.
 */
export interface DeviceRow {
  person_id: number;
  hash: string;
  first_seen: string;
  last_seen: string;
}

/**
 * The one outstanding recovery code per person (spec §6.1a): sha256 hex of
 * the 6-digit code, its expiry, the wrong-attempt count, and the lockout
 * deadline (null when not locked). Replacing the row on re-issue keeps
 * `locked_until` — a lockout survives a fresh code.
 */
export interface RecoveryRow {
  person_id: number;
  hash: string;
  expires_at: string;
  attempts: number;
  locked_until: string | null;
}

/**
 * Per-email-hash attempt/lockout accounting (migration 10): the uniform
 * sequence guard shared by known and unknown addresses. Holds only the
 * sha256 of the normalized email — never the address itself.
 */
export interface RecoveryAttemptsRow {
  email_hash: string;
  attempts: number;
  locked_until: string | null;
}

/**
 * One pipeline event (Task 9, spec §6.4's per-take event log): what the
 * pipeline did or failed to do with a take — `failed-probe`,
 * `failed-normalize`, `stuck-normalize`, `empty-take`, `failed-upload`,
 * `failed-share`, `failed-sidecar`, `notify-failed`, the retry-queue
 * `requeued-stuck` / `requeued-retry`, and the weekly reconcile's
 * `mirror-missing-local` / `mirror-missing-remote` / `mirror-drift` /
 * `mirror-check-failed` / `mirror-unprobeable`. `detail` is operator-facing
 * context (error text, byte counts), never plain-language user copy.
 */
export interface EventRow {
  id: number;
  take_id: string;
  kind: string;
  detail: string | null;
  at: string;
}

/**
 * The latest normalize-disposition event for a take (ordered by event id
 * as stored): failed-normalize/stuck-normalize → "failed",
 * normalize-retry-succeeded → "succeeded", normalize-retries-exhausted →
 * "exhausted"; none → "none". Non-normalize failures and the
 * non-terminal normalize-retry / normalize-retry-share-failed attempt
 * markers are ignored here so reconcile and retry eligibility agree on
 * the take's actual normalize state.
 */
export type NormalizeDisposition = "none" | "failed" | "succeeded" | "exhausted";

export interface NormalizeDispositionState {
  disposition: NormalizeDisposition;
  kind: string | null;
  at: string | null;
}

const NORMALIZE_DISPOSITION_KINDS: ReadonlySet<string> = new Set([
  "failed-normalize",
  "stuck-normalize",
  "normalize-retry-succeeded",
  "normalize-retries-exhausted",
]);

export function latestNormalizeDisposition(events: EventRow[]): NormalizeDispositionState {
  let latest: EventRow | undefined;
  for (const event of events) {
    if (NORMALIZE_DISPOSITION_KINDS.has(event.kind)) {
      latest = event;
    }
  }
  if (latest === undefined) {
    return { disposition: "none", kind: null, at: null };
  }
  if (latest.kind === "failed-normalize" || latest.kind === "stuck-normalize") {
    return { disposition: "failed", kind: latest.kind, at: latest.at };
  }
  if (latest.kind === "normalize-retry-succeeded") {
    return { disposition: "succeeded", kind: latest.kind, at: latest.at };
  }
  return { disposition: "exhausted", kind: latest.kind, at: latest.at };
}

/**
 * One delete request (Task 12, migration 9): the relative's ask to have a
 * take deleted. `status` is `open` or `handled` (operator bookkeeping —
 * the app itself has no delete path for takes). `person_name` is joined
 * for the admin list and the weekly digest.
 */
export interface DeleteRequestRow {
  id: number;
  person_id: number;
  person_name: string;
  take_id: string;
  requested_at: string;
  status: string;
  handled_at: string | null;
}

/**
 * One system-level event (Task 11, migration 8): the non-take-scoped part
 * of the operator log — recovery `code-sent` / `code-completed`, boot or
 * schedule incidents (`rclone-missing`, `reconcile-failed`). `detail` is
 * operator context (a person id or an error line), never a raw code.
 */
export interface SystemEventRow {
  id: number;
  kind: string;
  detail: string | null;
  at: string;
}

interface Statements {
  createPerson: Database.Statement;
  getPerson: Database.Statement;
  listPeople: Database.Statement;
  setPersonEmail: Database.Statement;
  insertToken: Database.Statement;
  deactivatePersonTokens: Database.Statement;
  getActiveTokenByHash: Database.Statement;
  getAnyTokenByHash: Database.Statement;
  getActiveTokenBySlug: Database.Statement;
  listTakesForPerson: Database.Statement;
  insertTake: Database.Statement;
  getTake: Database.Statement;
  listOpenTakes: Database.Statement;
  getOpenTakeForPerson: Database.Statement;
  touchTake: Database.Statement;
  finalizeTake: Database.Statement;
  insertJournal: Database.Statement;
  pruneJournal: Database.Statement;
  hasJournaledChunk: Database.Statement;
  setTakeBytes: Database.Statement;
  countTakesToday: Database.Statement;
  sumTakeBytesToday: Database.Statement;
  upsertDevice: Database.Statement;
  getDevice: Database.Statement;
  countDevices: Database.Statement;
  clearDevices: Database.Statement;
  getPersonByEmail: Database.Statement;
  upsertRecoveryCode: Database.Statement;
  getRecoveryCode: Database.Statement;
  getRecoveryAttempts: Database.Statement;
  bumpRecoveryAttemptsByEmail: Database.Statement;
  setRecoveryLockoutByEmail: Database.Statement;
  resetRecoveryAttempts: Database.Statement;
  deleteRecoveryCode: Database.Statement;
  claimTakeForPipeline: Database.Statement;
  setTakeStatus: Database.Statement;
  setTakeWatchUrl: Database.Statement;
  backfillTakeDuration: Database.Statement;
  listTakesByStatus: Database.Statement;
  insertEvent: Database.Statement;
  insertEventAt: Database.Statement;
  listEventsForTake: Database.Statement;
  listEventsSince: Database.Statement;
  listAllEvents: Database.Statement;
  listDevicesForPerson: Database.Statement;
  insertSystemEvent: Database.Statement;
  listSystemEvents: Database.Statement;
  listSystemEventsSince: Database.Statement;
  getSystemState: Database.Statement;
  setSystemState: Database.Statement;
  listTakesInStamp: Database.Statement;
  listStuckPipelineTakes: Database.Statement;
  setTakeFinalizingIfStatus: Database.Statement;
  setTakeFinalizingIfFailed: Database.Statement;
  getCurrentTokenLink: Database.Statement;
  insertDeleteRequest: Database.Statement;
  getDeleteRequest: Database.Statement;
  getOpenDeleteRequestByTake: Database.Statement;
  listDeleteRequests: Database.Statement;
  listOpenDeleteRequests: Database.Statement;
  markDeleteRequestHandled: Database.Statement;
  listAllTakes: Database.Statement;
  setPersonRevoked: Database.Statement;
  getTunable: Database.Statement;
  setTunable: Database.Statement;
}

/** Canonical email key for attempt accounting: trim + lowercase, sha256 hex. */
function recoveryEmailHash(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

/** SQLite unique-constraint violation from better-sqlite3. */
function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE"
  );
}

function toPerson(row: PersonRow): Person {
  const person: Person = {
    id: row.id,
    name: row.name,
    slug: row.slug,
    revoked: row.revoked !== 0,
  };
  if (row.email !== null) {
    person.email = row.email;
  }
  return person;
}

/**
 * Thrown by `recordChunk` when this commit would put the person over
 * their daily byte cap (spec Global Constraints) — the enforcement at
 * commit, behind the ingest pre-check's fast path. The route maps it to
 * the same plain-language 429 the fast path serves.
 */
export class DailyByteLimitError extends Error {
  constructor(personId: number, day: string) {
    super(`daily byte cap exceeded for person ${personId} on ${day}`);
    this.name = "DailyByteLimitError";
  }
}

export class Db {
  private readonly db: Database.Database;
  private readonly baseUrl: string;
  private readonly linkKey: Buffer | null;
  private readonly stmt: Statements;
  private closed = false;

  constructor(path: string, baseUrl: string, linkStoreKey = "") {
    this.db = new Database(path);
    this.baseUrl = baseUrl;
    this.linkKey =
      linkStoreKey === ""
        ? null
        : createHash("sha256")
            .update("videolegacy-link-store-v1\0")
            .update(linkStoreKey)
            .digest();
    this.db.pragma("foreign_keys = ON");
    this.migrate();
    this.stmt = {
      createPerson: this.db.prepare(
        "INSERT INTO people (name, email, slug) VALUES (?, ?, ?)",
      ),
      getPerson: this.db.prepare(
        "SELECT id, name, email, slug, revoked FROM people WHERE id = ?",
      ),
      listPeople: this.db.prepare(
        "SELECT id, name, email, slug, revoked FROM people ORDER BY id",
      ),
      setPersonEmail: this.db.prepare("UPDATE people SET email = ? WHERE id = ?"),
      insertToken: this.db.prepare(
        "INSERT INTO tokens (person_id, hash, slug, token_encrypted) VALUES (?, ?, ?, ?)",
      ),
      getCurrentTokenLink: this.db.prepare(
        "SELECT hash, token_encrypted FROM tokens WHERE person_id = ? AND active = 1 LIMIT 1",
      ),
      deactivatePersonTokens: this.db.prepare(
        "UPDATE tokens SET active = 0 WHERE person_id = ? AND active = 1",
      ),
      getActiveTokenByHash: this.db.prepare(
        "SELECT id, person_id, hash, slug, active FROM tokens WHERE hash = ? AND active = 1",
      ),
      getAnyTokenByHash: this.db.prepare(
        "SELECT id, person_id, hash, slug, active FROM tokens WHERE hash = ?",
      ),
      getActiveTokenBySlug: this.db.prepare(
        "SELECT 1 FROM tokens WHERE slug = ? AND active = 1 LIMIT 1",
      ),
      listTakesForPerson: this.db.prepare(`
        SELECT id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at, duration, device
        FROM takes
        WHERE person_id = ? AND status = 'saved' AND watch_url IS NOT NULL
        ORDER BY started_at DESC
      `),
      insertTake: this.db.prepare(
        `INSERT INTO takes (id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at, duration, device)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getTake: this.db.prepare(
        "SELECT id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at, duration, device FROM takes WHERE id = ?",
      ),
      listOpenTakes: this.db.prepare(`
        SELECT id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at, duration, device
        FROM takes
        WHERE status = 'open'
        ORDER BY started_at
      `),
      getOpenTakeForPerson: this.db.prepare(`
        SELECT id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at, duration, device
        FROM takes
        WHERE person_id = ? AND status = 'open'
        ORDER BY started_at DESC
        LIMIT 1
      `),
      touchTake: this.db.prepare(
        "UPDATE takes SET last_seen_at = ? WHERE id = ? AND status = 'open'",
      ),
      finalizeTake: this.db.prepare(
        "UPDATE takes SET status = 'finalizing', duration = ?, mime = ?, status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'open'",
      ),
      insertJournal: this.db.prepare(
        `INSERT INTO chunk_journal (take_id, "offset", length, sha256) VALUES (?, ?, ?, ?)`,
      ),
      pruneJournal: this.db.prepare(
        `DELETE FROM chunk_journal WHERE take_id = ? AND id NOT IN (
           SELECT id FROM chunk_journal WHERE take_id = ? ORDER BY id DESC LIMIT ?
         )`,
      ),
      hasJournaledChunk: this.db.prepare(
        `SELECT 1 FROM chunk_journal WHERE take_id = ? AND "offset" = ? AND length = ? AND sha256 = ? LIMIT 1`,
      ),
      setTakeBytes: this.db.prepare("UPDATE takes SET bytes = ? WHERE id = ?"),
      countTakesToday: this.db.prepare(
        "SELECT COUNT(*) AS n FROM takes WHERE person_id = ? AND substr(started_at, 1, 10) = ?",
      ),
      sumTakeBytesToday: this.db.prepare(
        "SELECT COALESCE(SUM(bytes), 0) AS total FROM takes WHERE person_id = ? AND substr(started_at, 1, 10) = ?",
      ),
      upsertDevice: this.db.prepare(`
        INSERT INTO devices (person_id, hash, first_seen, last_seen) VALUES (?, ?, ?, ?)
        ON CONFLICT(person_id, hash) DO UPDATE SET last_seen = excluded.last_seen
      `),
      getDevice: this.db.prepare(
        "SELECT person_id, hash, first_seen, last_seen FROM devices WHERE person_id = ? AND hash = ?",
      ),
      countDevices: this.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE person_id = ?"),
      clearDevices: this.db.prepare("DELETE FROM devices WHERE person_id = ?"),
      getPersonByEmail: this.db.prepare(
        "SELECT id, name, email, slug, revoked FROM people WHERE email IS NOT NULL AND lower(email) = lower(?) ORDER BY id LIMIT 1",
      ),
      upsertRecoveryCode: this.db.prepare(`
        INSERT INTO recovery_codes (person_id, hash, expires_at) VALUES (?, ?, ?)
        ON CONFLICT(person_id) DO UPDATE SET
          hash = excluded.hash,
          expires_at = excluded.expires_at
      `),
      getRecoveryCode: this.db.prepare(
        "SELECT person_id, hash, expires_at, attempts, locked_until FROM recovery_codes WHERE person_id = ?",
      ),
      getRecoveryAttempts: this.db.prepare(
        "SELECT email_hash, attempts, locked_until FROM recovery_attempts WHERE email_hash = ?",
      ),
      bumpRecoveryAttemptsByEmail: this.db.prepare(`
        INSERT INTO recovery_attempts (email_hash, attempts) VALUES (?, 1)
        ON CONFLICT(email_hash) DO UPDATE SET attempts = recovery_attempts.attempts + 1
      `),
      setRecoveryLockoutByEmail: this.db.prepare(
        "UPDATE recovery_attempts SET locked_until = ? WHERE email_hash = ?",
      ),
      resetRecoveryAttempts: this.db.prepare(
        "DELETE FROM recovery_attempts WHERE email_hash = ?",
      ),
      deleteRecoveryCode: this.db.prepare("DELETE FROM recovery_codes WHERE person_id = ?"),
      claimTakeForPipeline: this.db.prepare(
        "UPDATE takes SET status = 'staged', status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'finalizing'",
      ),
      setTakeStatus: this.db.prepare(
        "UPDATE takes SET status = ?, status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
      ),
      setTakeWatchUrl: this.db.prepare("UPDATE takes SET watch_url = ? WHERE id = ?"),
      backfillTakeDuration: this.db.prepare(
        "UPDATE takes SET duration = ? WHERE id = ? AND duration IS NULL",
      ),
      listTakesByStatus: this.db.prepare(`
        SELECT id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at, duration, device
        FROM takes
        WHERE status = ?
        ORDER BY started_at
      `),
      insertEvent: this.db.prepare(
        "INSERT INTO events (take_id, kind, detail) VALUES (?, ?, ?)",
      ),
      insertEventAt: this.db.prepare(
        "INSERT INTO events (take_id, kind, detail, at) VALUES (?, ?, ?, ?)",
      ),
      listEventsForTake: this.db.prepare(
        "SELECT id, take_id, kind, detail, at FROM events WHERE take_id = ? ORDER BY id",
      ),
      listEventsSince: this.db.prepare(
        "SELECT id, take_id, kind, detail, at FROM events WHERE at >= ? ORDER BY id",
      ),
      listAllEvents: this.db.prepare(
        "SELECT id, take_id, kind, detail, at FROM events ORDER BY id",
      ),
      listDevicesForPerson: this.db.prepare(
        "SELECT person_id, hash, first_seen, last_seen FROM devices WHERE person_id = ? ORDER BY first_seen, id",
      ),
      insertSystemEvent: this.db.prepare(
        "INSERT INTO system_events (kind, detail, at) VALUES (?, ?, ?)",
      ),
      listSystemEvents: this.db.prepare(
        "SELECT id, kind, detail, at FROM system_events ORDER BY id",
      ),
      listSystemEventsSince: this.db.prepare(
        "SELECT id, kind, detail, at FROM system_events WHERE at >= ? ORDER BY id",
      ),
      getSystemState: this.db.prepare("SELECT value FROM system_state WHERE key = ?"),
      setSystemState: this.db.prepare(
        "INSERT INTO system_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ),
      listTakesInStamp: this.db.prepare(`
        SELECT id FROM takes
        WHERE person_id = ? AND substr(started_at, 1, 16) = ?
        ORDER BY started_at, id
      `),
      listStuckPipelineTakes: this.db.prepare(`
        SELECT id, status FROM takes
        WHERE status IN ('staged', 'normalizing', 'uploading')
          AND status_at IS NOT NULL
          AND status_at < ?
        ORDER BY started_at
      `),
      setTakeFinalizingIfStatus: this.db.prepare(`
        UPDATE takes
        SET status = 'finalizing', status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND status = ?
      `),
      setTakeFinalizingIfFailed: this.db.prepare(`
        UPDATE takes
        SET status = 'finalizing', status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND status = 'failed'
      `),
      insertDeleteRequest: this.db.prepare(
        "INSERT INTO delete_requests (person_id, take_id, requested_at) VALUES (?, ?, ?)",
      ),
      getDeleteRequest: this.db.prepare(`
        SELECT d.id, d.person_id, p.name AS person_name, d.take_id, d.requested_at, d.status, d.handled_at
        FROM delete_requests d
        JOIN people p ON p.id = d.person_id
        WHERE d.id = ?
      `),
      getOpenDeleteRequestByTake: this.db.prepare(`
        SELECT d.id, d.person_id, p.name AS person_name, d.take_id, d.requested_at, d.status, d.handled_at
        FROM delete_requests d
        JOIN people p ON p.id = d.person_id
        WHERE d.take_id = ? AND d.status = 'open'
        LIMIT 1
      `),
      listDeleteRequests: this.db.prepare(`
        SELECT d.id, d.person_id, p.name AS person_name, d.take_id, d.requested_at, d.status, d.handled_at
        FROM delete_requests d
        JOIN people p ON p.id = d.person_id
        ORDER BY d.id DESC
      `),
      listOpenDeleteRequests: this.db.prepare(`
        SELECT d.id, d.person_id, p.name AS person_name, d.take_id, d.requested_at, d.status, d.handled_at
        FROM delete_requests d
        JOIN people p ON p.id = d.person_id
        WHERE d.status = 'open'
        ORDER BY d.id
      `),
      markDeleteRequestHandled: this.db.prepare(
        "UPDATE delete_requests SET status = 'handled', handled_at = ? WHERE id = ? AND status = 'open'",
      ),
      listAllTakes: this.db.prepare(`
        SELECT id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at, duration, device
        FROM takes
        ORDER BY started_at DESC, id DESC
      `),
      setPersonRevoked: this.db.prepare("UPDATE people SET revoked = ? WHERE id = ?"),
      getTunable: this.db.prepare("SELECT value FROM tunables WHERE key = ?"),
      setTunable: this.db.prepare(
        "INSERT INTO tunables (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ),
    };
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )
    `);
    const applied = new Set(
      (this.db.prepare("SELECT id FROM migrations").all() as { id: number }[]).map(
        (r) => r.id,
      ),
    );
    for (const m of MIGRATIONS) {
      if (applied.has(m.id)) {
        continue;
      }
      this.db.transaction(() => {
        this.db.exec(m.sql);
        this.db.prepare("INSERT INTO migrations (id, name) VALUES (?, ?)").run(
          m.id,
          m.name,
        );
      })();
    }
  }

  /** Register a person; the slug is derived from the name (collisions allowed). */
  createPerson(name: string, email?: string): Person {
    const slug = slugify(name);
    const mail = email ?? null;
    const info = this.stmt.createPerson.run(name, mail, slug);
    return toPerson({
      id: Number(info.lastInsertRowid),
      name,
      email: mail,
      slug,
      revoked: 0,
    });
  }

  /**
   * The person row by id, or undefined. The pipeline's lookup (whose
   * remote paths and emails need the person), and the admin page's.
   */
  getPerson(id: number): Person | undefined {
    const row = this.stmt.getPerson.get(id) as PersonRow | undefined;
    return row === undefined ? undefined : toPerson(row);
  }

  /** Every person row, oldest first (the weekly digest's roster). */
  listPeople(): Person[] {
    return (this.stmt.listPeople.all() as PersonRow[]).map(toPerson);
  }

  /** Every remembered-device row for one person, oldest first_seen first. */
  listDevicesForPerson(personId: number): DeviceRow[] {
    return this.stmt.listDevicesForPerson.all(personId) as DeviceRow[];
  }

  /**
   * Mint the person's one active link. Rotation: the slug is kept, a fresh
   * tail is drawn, the previous token row is deactivated, and the new full
   * token is stored only as its sha256.
   */
  issueToken(personId: number): { slug: string; url: string } {
    const row = this.stmt.getPerson.get(personId) as PersonRow | undefined;
    if (row === undefined) {
      throw new Error(`issueToken: no person ${personId}`);
    }
    const token = `${row.slug}-${generateTail()}`;
    this.db.transaction(() => {
      this.stmt.deactivatePersonTokens.run(personId);
      this.stmt.insertToken.run(personId, hashToken(token), row.slug, this.encryptToken(token));
    })();
    return { slug: row.slug, url: `${this.baseUrl}/r/${token}` };
  }

  /**
   * The current active link for the admin's re-send action — WITHOUT
   * rotating it (Task 8's watch-item: zero friction for remembered
   * devices). The raw token never lands in the database: `issueToken`
   * stores AES-256-GCM ciphertext (key derived from ADMIN_TOKEN) next to
   * the sha256 hash, and this decrypts only the active row and verifies
   * the digest before returning the URL. Returns null when there is no
   * active token, no stored ciphertext (db opened without the key), or
   * the ciphertext cannot be authenticated (e.g. ADMIN_TOKEN changed) —
   * callers must then answer honestly rather than silently rotating.
   */
  getCurrentLink(personId: number): string | null {
    const row = this.stmt.getCurrentTokenLink.get(personId) as
      | { hash: string; token_encrypted: string | null }
      | undefined;
    if (row === undefined || row.token_encrypted === null) {
      return null;
    }
    const token = this.decryptToken(row.token_encrypted);
    if (token === null || hashToken(token) !== row.hash) {
      return null;
    }
    return `${this.baseUrl}/r/${token}`;
  }

  private encryptToken(token: string): string | null {
    if (this.linkKey === null) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.linkKey, iv);
    cipher.setAAD(Buffer.from("videolegacy-token-v1"));
    const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  }

  private decryptToken(stored: string): string | null {
    if (this.linkKey === null) return null;
    try {
      const raw = Buffer.from(stored, "base64");
      if (raw.length < 28) return null;
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const ciphertext = raw.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", this.linkKey, iv);
      decipher.setAAD(Buffer.from("videolegacy-token-v1"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }

  /** Deactivate the person's active token (the link stops working immediately). */
  revokeToken(personId: number): void {
    const row = this.stmt.getPerson.get(personId);
    if (row === undefined) {
      throw new Error(`revokeToken: no person ${personId}`);
    }
    this.stmt.deactivatePersonTokens.run(personId);
  }

  /**
   * Resolve a presented `slug-tail` token:
   *  - exact hash match on an active token → the person, unless the person
   *    is revoked — dead is dead: person-revocation and token-deactivation
   *    deny indistinguishably;
   *  - the slug has an active token but the full token was never issued
   *    (or was rotated/revoked away) → `{ mistyped: true }` — the
   *    "looks mistyped" hint, shown only while a live token holds the
   *    slug, so it never reveals revocation state;
   *  - anything else → null.
   */
  lookupToken(token: string): { person: Person } | { mistyped: true } | null {
    const hash = hashToken(token);
    const active = this.stmt.getActiveTokenByHash.get(hash) as
      | TokenRow
      | undefined;
    if (active !== undefined) {
      const row = this.stmt.getPerson.get(active.person_id) as
        | PersonRow
        | undefined;
      if (row === undefined || row.revoked !== 0) {
        return null;
      }
      return { person: toPerson(row) };
    }
    // Previously issued but no longer active (rotated or revoked): the
    // token is dead, not mistyped.
    if (this.stmt.getAnyTokenByHash.get(hash) !== undefined) {
      return null;
    }
    const i = token.lastIndexOf("-");
    const slug = i === -1 ? "" : token.slice(0, i);
    if (slug !== "" && this.stmt.getActiveTokenBySlug.get(slug) !== undefined) {
      return { mistyped: true };
    }
    return null;
  }

  /**
   * The person's history list: saved takes only — a take appears once its
   * Drive copy is confirmed (`status = 'saved'` AND a watch link exists) —
   * newest first. Unsaved/open takes are nobody's business but the
   * server's, so they never leave the store.
   */
  listTakesForPerson(personId: number): TakeRow[] {
    return this.stmt.listTakesForPerson.all(personId) as TakeRow[];
  }

  /** One take row by id, or undefined — the ingest protocol's row lookup. */
  getTake(id: string): TakeRow | undefined {
    return this.stmt.getTake.get(id) as TakeRow | undefined;
  }

  /** Insert a take row and read it back as stored (Task 3's createTake). */
  insertTake(take: {
    id: string;
    personId: number;
    kind: string;
    status: string;
    startedAt: string;
    lastSeenAt: string;
    bytes?: number;
    mime?: string | null;
    watchUrl?: string | null;
    duration?: number | null;
    device?: string | null;
  }): TakeRow {
    this.stmt.insertTake.run(
      take.id,
      take.personId,
      take.kind,
      take.status,
      take.startedAt,
      take.bytes ?? 0,
      take.mime ?? null,
      take.watchUrl ?? null,
      take.lastSeenAt,
      take.duration ?? null,
      take.device ?? null,
    );
    const stored = this.getTake(take.id);
    if (stored === undefined) {
      throw new Error(`insertTake: take ${take.id} vanished after insert`);
    }
    return stored;
  }

  /**
   * Refresh an open take's liveness. The timestamp always comes from the
   * ingest layer's clock, never from SQL — so fake-clock tests stay
   * deterministic. A no-op when the take is no longer open (the sweep
   * finalized it in the window between the caller's read and this write).
   */
  touchTake(takeId: string, lastSeenAt: string): void {
    this.stmt.touchTake.run(lastSeenAt, takeId);
  }

  /**
   * The open takes, oldest first — the backstop sweep's candidates. The
   * staleness rule itself belongs to the ingest layer: it owns the clock.
   */
  listOpenTakes(): TakeRow[] {
    return this.stmt.listOpenTakes.all() as TakeRow[];
  }

  /**
   * The person's most recent open take (the /api/person reload banner,
   * Task 6) — takes alone, never another person's.
   */
  getOpenTakeForPerson(personId: number): TakeRow | undefined {
    return this.stmt.getOpenTakeForPerson.get(personId) as TakeRow | undefined;
  }

  /**
   * The one transition both finish paths share — a client finish
   * (Task 4's route) and the silence backstop — flipped atomically: the
   * guard makes "only an open take finalizes" a single statement, so
   * concurrent finishers cannot double-transition. `duration`/`mime` are
   * the finish call's metadata, or null when the backstop finalized a
   * take whose client never finished (the pipeline ffprobes the file for
   * both). Returns the updated row, or undefined when the take was not
   * open — the caller distinguishes unknown from already-final.
   */
  finalizeTake(
    takeId: string,
    meta: { duration: number | null; mime: string | null },
  ): TakeRow | undefined {
    const info = this.stmt.finalizeTake.run(meta.duration, meta.mime, takeId);
    if (info.changes === 0) {
      return undefined;
    }
    const stored = this.getTake(takeId);
    if (stored === undefined) {
      throw new Error(`finalizeTake: take ${takeId} vanished after update`);
    }
    return stored;
  }

  /**
   * The pipeline's claim (Task 9): finalizing → staged, atomically. The
   * guard is the durable single-flight — only one claimer wins, so the
   * onFinalize hook and the worker's poll can race without double
   * processing, and a completed take (saved/failed) can never re-enter.
   * Returns the claimed row, or undefined when the take was not in
   * `finalizing` (unknown, already claimed, or already terminal — all
   * honestly no-ops for the caller).
   */
  claimTakeForPipeline(takeId: string): TakeRow | undefined {
    const info = this.stmt.claimTakeForPipeline.run(takeId);
    if (info.changes === 0) {
      return undefined;
    }
    const stored = this.getTake(takeId);
    if (stored === undefined) {
      throw new Error(`claimTakeForPipeline: take ${takeId} vanished after update`);
    }
    return stored;
  }

  /**
   * A pipeline progress transition (staged → normalizing → uploading →
   * saved | failed). Unguarded by design: the claim is the serialization
   * point, and only the single-flight holder of a take reaches here.
   */
  setTakeStatus(takeId: string, status: string): void {
    this.stmt.setTakeStatus.run(status, takeId);
  }

  /** Store the take's anyone-with-link watch URL (the saved state's payload). */
  setTakeWatchUrl(takeId: string, watchUrl: string): void {
    this.stmt.setTakeWatchUrl.run(watchUrl, takeId);
  }

  /**
   * Fill a take's duration from ffprobe — only when the finish call's
   * own value is absent (a backstopped take). The client's number, when
   * it exists, is the recorder's truth and keeps precedence.
   */
  backfillTakeDuration(takeId: string, durationMs: number): void {
    this.stmt.backfillTakeDuration.run(durationMs, takeId);
  }

  /** The takes in a given status, oldest first (the worker's poll order). */
  listTakesByStatus(status: string): TakeRow[] {
    return this.stmt.listTakesByStatus.all(status) as TakeRow[];
  }

  /**
   * Record one pipeline event (spec §6.4's per-take event log). `atIso`
   * overrides the SQL default timestamp (deterministic digest fixtures);
   * production callers omit it and keep the wall-clock default.
   */
  recordEvent(takeId: string, kind: string, detail?: string, atIso?: string): void {
    if (atIso === undefined) {
      this.stmt.insertEvent.run(takeId, kind, detail ?? null);
    } else {
      this.stmt.insertEventAt.run(takeId, kind, detail ?? null, atIso);
    }
  }

  /** The take's pipeline events, oldest first. */
  eventsForTake(takeId: string): EventRow[] {
    return this.stmt.listEventsForTake.all(takeId) as EventRow[];
  }

  /** Every pipeline event at/after `sinceIso`, oldest first (the digest window). */
  listEventsSince(sinceIso: string): EventRow[] {
    return this.stmt.listEventsSince.all(sinceIso) as EventRow[];
  }

  /** Every pipeline event, oldest first (the nightly event-log export). */
  listAllEvents(): EventRow[] {
    return this.stmt.listAllEvents.all() as EventRow[];
  }

  /**
   * Append one system-level event (Task 11, migration 8). `atIso` is
   * always provided by the caller's clock — deterministic under fake clocks.
   */
  recordSystemEvent(kind: string, detail: string | null, atIso: string): void {
    this.stmt.insertSystemEvent.run(kind, detail, atIso);
  }

  /** Every system-level event, oldest first. */
  listSystemEvents(): SystemEventRow[] {
    return this.stmt.listSystemEvents.all() as SystemEventRow[];
  }

  /** System-level events at/after `sinceIso`, oldest first. */
  listSystemEventsSince(sinceIso: string): SystemEventRow[] {
    return this.stmt.listSystemEventsSince.all(sinceIso) as SystemEventRow[];
  }

  /** A system-state value (digest/reminder/backup markers), or undefined. */
  getSystemState(key: string): string | undefined {
    const row = this.stmt.getSystemState.get(key) as { value: string } | undefined;
    return row?.value;
  }

  /** Set (upsert) a system-state value. */
  setSystemState(key: string, value: string): void {
    this.stmt.setSystemState.run(key, value);
  }

  /**
   * Online SQLite `.backup` to `destinationPath` (the destination
   * directory must exist). Used by the nightly backup (Task 11).
   */
  async backupTo(destinationPath: string): Promise<void> {
    await this.db.backup(destinationPath);
  }

  /**
   * The take's collision slot among its person's takes started in the same
   * minute (UTC): 0 for the first/only take, 1 → `-2`, 2 → `-3`, ….
   * Deterministic by (started_at, id) so retries and all variants of a take
   * agree on the same suffix.
   */
  driveCollisionIndex(take: TakeRow): number {
    const rows = this.stmt.listTakesInStamp.all(
      take.person_id,
      take.started_at.slice(0, 16),
    ) as { id: string }[];
    const index = rows.findIndex((r) => r.id === take.id);
    return index < 0 ? 0 : index;
  }

  /**
   * Takes sitting in staged/normalizing/uploading whose current status is
   * older than `cutoffIso` (`status_at < cutoff`) — the weekly digest's
   * "Stuck staging" list and the worker's requeue candidates share this
   * exact query, so the digest honours Task 10's `status_at` age
   * distinction rather than reporting healthy in-flight takes as stuck.
   */
  listStuckPipelineTakes(cutoffIso: string): Array<{ id: string; status: string }> {
    return this.stmt.listStuckPipelineTakes.all(cutoffIso) as Array<{
      id: string;
      status: string;
    }>;
  }

  /**
   * Re-queue takes left mid-pipeline (staged/normalizing/uploading) past
   * the cutoff: set them back to `finalizing` so the pipeline's atomic
   * claim can re-process them. Returns the takes whose status changed.
   */
  requeueStuckTakes(cutoffIso: string): Array<{ id: string; status: string }> {
    const rows = this.stmt.listStuckPipelineTakes.all(cutoffIso) as Array<{
      id: string;
      status: string;
    }>;
    const requeued: Array<{ id: string; status: string }> = [];
    for (const row of rows) {
      const info = this.stmt.setTakeFinalizingIfStatus.run(row.id, row.status);
      if (info.changes > 0) {
        requeued.push(row);
      }
    }
    return requeued;
  }

  /**
   * The failed takes eligible for the retry queue: status `failed`, the
   * most recent terminal failure event is `failed-upload` or `failed-share`,
   * and that failure is older than the cutoff. Re-queues them to
   * `finalizing`. Non-retryable failures (probe, empty, missing file) are
   * never touched.
   */
  /**
   * Saved takes whose most recent normalize-terminal event is a normalize
   * failure (`failed-normalize`/`stuck-normalize`) older than the cutoff.
   * Scoped to normalize-relevant terminal dispositions so an unrelated
   * sidecar or share event cannot mask a failed transcode; `latest-terminal
   * guard` excludes takes whose latest disposition is another failure or a
   * successful retry.
   */
  listNormalizeRetryCandidates(cutoffIso: string): TakeRow[] {
    const terminal = new Set([
      "failed-probe",
      "failed-normalize",
      "stuck-normalize",
      "empty-take",
      "take-file-missing",
      "failed-upload",
      "failed-share",
      "normalize-retry-succeeded",
      "normalize-retries-exhausted",
    ]);
    return this.listTakesByStatus("saved").filter((take) => {
      let latest: EventRow | undefined;
      for (const event of this.eventsForTake(take.id)) {
        if (terminal.has(event.kind)) latest = event;
      }
      if (latest === undefined) return false;
      if (latest.kind !== "failed-normalize" && latest.kind !== "stuck-normalize") return false;
      return latest.at < cutoffIso;
    });
  }

  /**
   * Saved takes whose most recent sidecar-disposition event is
   * `failed-sidecar` older than the cutoff (latest-terminal guard: a
   * repaired/exhausted marker supersedes an older failure).
   */
  listSidecarRetryCandidates(cutoffIso: string): TakeRow[] {
    const terminal = new Set([
      "failed-sidecar",
      "sidecar-repaired",
      "sidecar-retries-exhausted",
    ]);
    return this.listTakesByStatus("saved").filter((take) => {
      let latest: EventRow | undefined;
      for (const event of this.eventsForTake(take.id)) {
        if (terminal.has(event.kind)) latest = event;
      }
      if (latest === undefined || latest.kind !== "failed-sidecar") return false;
      return latest.at < cutoffIso;
    });
  }

  requeueRetryableFailedTakes(cutoffIso: string): Array<{ id: string; kind: string }> {
    const failed = this.listTakesByStatus("failed");
    const requeued: Array<{ id: string; kind: string }> = [];
    for (const take of failed) {
      const events = this.eventsForTake(take.id);
      let lastFailure: EventRow | undefined;
      for (const event of events) {
        if (TERMINAL_FAILURE_EVENTS.has(event.kind)) {
          lastFailure = event;
        }
      }
      if (lastFailure === undefined) continue;
      if (lastFailure.kind !== "failed-upload" && lastFailure.kind !== "failed-share") {
        continue;
      }
      if (!(lastFailure.at < cutoffIso)) {
        continue;
      }
      const info = this.stmt.setTakeFinalizingIfFailed.run(take.id);
      if (info.changes > 0) {
        requeued.push({ id: take.id, kind: lastFailure.kind });
      }
    }
    return requeued;
  }

  /**
   * The takes the weekly mirror reconcile owns: every `saved` take, plus
   * `failed` takes whose most recent terminal failure is `failed-share` —
   * their bytes were verified and mirrored, only the link step failed, so
   * their second-location-of-record copies still belong in the drift sweep.
   * `failed-upload` (and probe/empty/missing-file failures) stay excluded:
   * nothing was archived, and the retry queue is their surface.
   */
  listMirrorReconcileTakes(): TakeRow[] {
    const saved = this.listTakesByStatus("saved");
    const failedShare = this.listTakesByStatus("failed").filter((take) => {
      const events = this.eventsForTake(take.id);
      let lastFailure: EventRow | undefined;
      for (const event of events) {
        if (TERMINAL_FAILURE_EVENTS.has(event.kind)) {
          lastFailure = event;
        }
      }
      return lastFailure?.kind === "failed-share";
    });
    return [...saved, ...failedShare].sort((a, b) => {
      if (a.started_at !== b.started_at) return a.started_at < b.started_at ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  /**
   * Commit one accepted chunk: journal row, prune to the last `keep`
   * rows for the take, and the take's new byte count — all in one
   * transaction, called only after the bytes are fsynced to the take
   * file. The journal can trail the file by at most the in-flight chunk
   * (a crash between fsync and commit), but can never claim bytes the
   * file does not hold.
   *
   * The day's byte cap is enforced HERE, at commit: the sum is re-read
   * inside the transaction, so it is serialized with every other commit
   * and an append whose fast-path pre-check raced a sibling take's
   * commit cannot slip past the cap. `sum` counts the person's takes
   * that started today, including this take's current bytes if — and
   * only if — the take itself started today; this commit then replaces
   * those with `offset + length` (which is also how the crash window's
   * orphaned file bytes come to count). A take from before midnight is
   * not in `sum` at all: nothing to replace, and its appends count
   * fully against today's budget. Over the limit → the transaction
   * rolls back and `DailyByteLimitError` propagates.
   */
  recordChunk(
    takeId: string,
    offset: number,
    length: number,
    sha256: string,
    keep: number,
    dayCap: { day: string; limit: number },
  ): void {
    this.db.transaction(() => {
      const row = this.stmt.getTake.get(takeId) as TakeRow | undefined;
      if (row === undefined) {
        throw new Error(`recordChunk: no take ${takeId}`);
      }
      const sum = (this.stmt.sumTakeBytesToday.get(row.person_id, dayCap.day) as { total: number }).total;
      const takeBytesToday = row.started_at.slice(0, 10) === dayCap.day ? row.bytes : 0;
      if (sum - takeBytesToday + (offset + length) > dayCap.limit) {
        throw new DailyByteLimitError(row.person_id, dayCap.day);
      }
      this.stmt.insertJournal.run(takeId, offset, length, sha256);
      this.stmt.pruneJournal.run(takeId, takeId, keep);
      this.stmt.setTakeBytes.run(offset + length, takeId);
    })();
  }

  /**
   * The idempotency probe: has exactly this (offset, length, sha256)
   * been accepted for this take within the retained journal window?
   */
  hasJournaledChunk(takeId: string, offset: number, length: number, sha256: string): boolean {
    return this.stmt.hasJournaledChunk.get(takeId, offset, length, sha256) !== undefined;
  }

  /** Takes the person started in the given UTC day (`YYYY-MM-DD`). */
  takesTodayCount(personId: number, day: string): number {
    return (this.stmt.countTakesToday.get(personId, day) as { n: number }).n;
  }

  /** Total bytes of the person's takes in the given UTC day (`YYYY-MM-DD`). */
  sumTakeBytesToday(personId: number, day: string): number {
    return (this.stmt.sumTakeBytesToday.get(personId, day) as { total: number }).total;
  }

  /** Record (or replace) a person's email for recovery and notifications. */
  recordEmail(personId: number, email: string): void {
    const info = this.stmt.setPersonEmail.run(email, personId);
    if (info.changes === 0) {
      throw new Error(`recordEmail: no person ${personId}`);
    }
  }

  /**
   * The person (if any) whose recorded email matches — case-insensitive,
   * the way mail works. First match by id when a roster ever repeats an
   * address (degenerate for a family, deterministic regardless). Used by
   * the identity ladder's recovery flow; `undefined` for "no such email".
   */
  getPersonByEmail(email: string): Person | undefined {
    const row = this.stmt.getPersonByEmail.get(email) as PersonRow | undefined;
    return row === undefined ? undefined : toPerson(row);
  }

  /**
   * Register a remembered device, or slide an existing one's `last_seen`
   * (spec §6.1a: every qualifying visit renews the ~1-year window). The
   * hash is the sha256 hex of the raw cookie id; timestamps come from the
   * identity layer's clock, never SQL.
   */
  rememberDevice(personId: number, hash: string, nowIso: string): void {
    this.stmt.upsertDevice.run(personId, hash, nowIso, nowIso);
  }

  /** The person's remembered device row for a cookie hash, if any. */
  getDevice(personId: number, hash: string): DeviceRow | undefined {
    return this.stmt.getDevice.get(personId, hash) as DeviceRow | undefined;
  }

  /** How many devices the person has registered — zero means a fresh/rotated registry. */
  countDevices(personId: number): number {
    return (this.stmt.countDevices.get(personId) as { n: number }).n;
  }

  /**
   * Empty the person's device registry — the reset half of rotation
   * (spec §6.1a: recovery or suspicion). Called by `checkCode`'s success
   * path; Task 12's admin revoke/reissue will call it too.
   */
  clearDevices(personId: number): void {
    this.stmt.clearDevices.run(personId);
  }

  /** Store (or replace) the person's one outstanding recovery code. Attempts/lockout live per email hash. */
  upsertRecoveryCode(personId: number, hash: string, expiresAtIso: string): void {
    this.stmt.upsertRecoveryCode.run(personId, hash, expiresAtIso);
  }

  /** The person's outstanding recovery code row, if any. */
  getRecoveryCode(personId: number): RecoveryRow | undefined {
    return this.stmt.getRecoveryCode.get(personId) as RecoveryRow | undefined;
  }

  /**
   * The per-email-hash attempt/lockout row (same key for known and unknown
   * addresses). The hash is sha256 of the trimmed, lowercased email — the
   * same normalization the case-insensitive people lookup uses.
   */
  getRecoveryAttemptsForEmail(email: string): RecoveryAttemptsRow | undefined {
    return this.stmt.getRecoveryAttempts.get(recoveryEmailHash(email)) as
      | RecoveryAttemptsRow
      | undefined;
  }

  /** Count one more wrong code attempt for this email hash; returns the new count. */
  bumpRecoveryAttemptsForEmail(email: string): number {
    const hash = recoveryEmailHash(email);
    this.stmt.bumpRecoveryAttemptsByEmail.run(hash);
    const row = this.stmt.getRecoveryAttempts.get(hash) as RecoveryAttemptsRow | undefined;
    return row?.attempts ?? 0;
  }

  /** Set (or clear, with null) this email hash's lockout deadline. */
  setRecoveryLockoutForEmail(email: string, lockedUntilIso: string | null): void {
    this.stmt.setRecoveryLockoutByEmail.run(lockedUntilIso, recoveryEmailHash(email));
  }

  /** Reset (delete) this email hash's attempt/lockout state (success or lockout expiry). */
  resetRecoveryAttemptsForEmail(email: string): void {
    this.stmt.resetRecoveryAttempts.run(recoveryEmailHash(email));
  }

  /** Drop the person's outstanding code — one-time use on success. */
  deleteRecoveryCode(personId: number): void {
    this.stmt.deleteRecoveryCode.run(personId);
  }

  /** Set or clear the person-level revoked flag (admin revoke/reissue). */
  setPersonRevoked(personId: number, revoked: boolean): void {
    const info = this.stmt.setPersonRevoked.run(revoked ? 1 : 0, personId);
    if (info.changes === 0) {
      throw new Error(`setPersonRevoked: no person ${personId}`);
    }
  }

  /** Every take with its current status, newest first (the admin table). */
  listAllTakes(): TakeRow[] {
    return this.stmt.listAllTakes.all() as TakeRow[];
  }

  /**
   * Record the person's request to have a take deleted. Idempotent against
   * an already-open request for the same take: a second tap returns the
   * existing row with `created: false`, so there is at most one open
   * request per take (also enforced by the partial unique index) and the
   * caller pings Telegram only on a fresh request. `requestedAtIso` comes
   * from the caller's clock.
   */
  recordDeleteRequest(
    takeId: string,
    personId: number,
    requestedAtIso: string,
  ): { id: number; created: boolean } {
    return this.db.transaction(() => {
      const existing = this.stmt.getOpenDeleteRequestByTake.get(takeId) as
        | DeleteRequestRow
        | undefined;
      if (existing !== undefined) {
        return { id: existing.id, created: false };
      }
      try {
        const info = this.stmt.insertDeleteRequest.run(personId, takeId, requestedAtIso);
        return { id: Number(info.lastInsertRowid), created: true };
      } catch (err) {
        // Another writer (or a stale check under a future async refactor)
        // can commit an open row between the SELECT and the INSERT; the
        // partial unique index turns that race into SQLITE_CONSTRAINT_UNIQUE.
        // Translate it to the same idempotent path instead of a 500.
        if (!isUniqueConstraintError(err)) throw err;
        const raced = this.stmt.getOpenDeleteRequestByTake.get(takeId) as
          | DeleteRequestRow
          | undefined;
        if (raced === undefined) throw err;
        return { id: raced.id, created: false };
      }
    })();
  }

  /** One delete request by id (admin actions), or undefined. */
  getDeleteRequest(id: number): DeleteRequestRow | undefined {
    return this.stmt.getDeleteRequest.get(id) as DeleteRequestRow | undefined;
  }

  /** Every delete request, newest first (admin list). */
  listDeleteRequests(): DeleteRequestRow[] {
    return this.stmt.listDeleteRequests.all() as DeleteRequestRow[];
  }

  /** Open delete requests, oldest first (the digest's real query). */
  listOpenDeleteRequests(): DeleteRequestRow[] {
    return this.stmt.listOpenDeleteRequests.all() as DeleteRequestRow[];
  }

  /** Flip an open request to handled; false when unknown or already handled. */
  markDeleteRequestHandled(id: number, handledAtIso: string): boolean {
    const info = this.stmt.markDeleteRequestHandled.run(handledAtIso, id);
    return info.changes > 0;
  }

  /** A persisted runtime tunable value, or undefined when not overridden. */
  getTunable(key: string): string | undefined {
    const row = this.stmt.getTunable.get(key) as { value: string } | undefined;
    return row?.value;
  }

  /** Persist (upsert) a runtime tunable override. */
  setTunable(key: string, value: string): void {
    this.stmt.setTunable.run(key, value);
  }

  /** Idempotent: safe to call from signal handlers and test teardown. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}
