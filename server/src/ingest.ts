import { mkdirSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { generateTakeId } from "./tokens.js";
import { realClock, type Clock } from "./timers.js";
import type { Db, TakeRow } from "./db.js";

/** A take as the ingest protocol sees it: one row plus the append-only file it grows. */
export type Take = TakeRow;

/** `createTake` succeeds, or refuses the day's cap (spec Global Constraints). */
export type CreateTakeResult = { take: Take; nextOffset: number } | { limited: true };

/**
 * `appendChunk`'s protocol outcomes, mapped by the routes to
 * 200 / 409 / 410 / 429 / 404:
 *  - `appended` — the bytes are durable and journaled, or (identically on
 *    the wire) the request was an acked retry that appended nothing;
 *  - `resync` — the offset disagrees with the file's end; the client
 *    drops its acked prefix and continues from `nextOffset`;
 *  - `gone` — the take is no longer open; `nextOffset` is the byte count
 *    that was saved, `takeStatus` the row's final status;
 *  - `limited` — the person's daily byte budget is exhausted;
 *  - `unknown` — no such take.
 */
export type AppendResult =
  | { status: "unknown" }
  | { status: "appended"; nextOffset: number }
  | { status: "resync"; nextOffset: number }
  | { status: "gone"; nextOffset: number; takeStatus: string }
  | { status: "limited"; nextOffset: number };

export type TakeStatusResult = { status: string; watchUrl?: string } | null;

/**
 * `heartbeat`'s protocol outcomes, mapped by the route to 204 / 410 / 404:
 *  - `ok` — the take is open and its liveness was refreshed;
 *  - `gone` — the take is no longer open; `savedBytes` is the byte count
 *    that was saved, `takeStatus` the row's final status;
 *  - `unknown` — no such take.
 */
export type HeartbeatResult =
  | { status: "ok" }
  | { status: "gone"; takeStatus: string; savedBytes: number }
  | { status: "unknown" };

/**
 * `finishTake`'s protocol outcomes, mapped by the route to 202 / 410 / 404:
 *  - `finalizing` — the open → finalizing transition happened; the
 *    pipeline (Task 9) owns finalizing → saved;
 *  - `gone` — the take is not open (already finished or backstopped);
 *  - `unknown` — no such take.
 */
export type FinishResult =
  | { status: "finalizing"; take: Take }
  | { status: "gone"; takeStatus: string; savedBytes: number }
  | { status: "unknown" };

/** Spec §6.1 Global Constraints: 20 takes per person per UTC day. */
export const DAILY_TAKE_LIMIT = 20;
/**
 * 2 GB per person per UTC day, read as 2 GiB to match the codebase's
 * binary byte-cap precedent (limits.maxBodyBytes 15_728_640 = "15 MB").
 */
export const DAILY_BYTES_LIMIT = 2 * 1024 * 1024 * 1024;

/** Spec §6.3: the journal keeps "the last few" accepted records — pinned to 8. */
const JOURNAL_KEEP = 8;

export interface Ingest {
  createTake(
    personId: number,
    kind: "video" | "voice",
    device?: string | null,
  ): CreateTakeResult;
  appendChunk(takeId: string, offset: number, body: Buffer, sha256: string): Promise<AppendResult>;
  getTakeStatus(takeId: string): TakeStatusResult;
  heartbeat(takeId: string): HeartbeatResult;
  finishTake(takeId: string, meta: { durationMs: number; mime: string }): FinishResult;
  staleTakes(minutes: number): Take[];
  autoFinalizeStale(minutes: number): number;
  openTakeForPerson(personId: number): Take | null;
}

export interface IngestDeps {
  db: Db;
  /** Root for take files: raw bytes land at `<dataDir>/takes/<takeId>`. */
  dataDir: string;
  /**
   * The file operations the append path performs. Defaults to
   * `node:fs/promises` — production behavior is byte-identical — and
   * exists so tests can observe the I2 write/fsync/journal ordering.
   */
  files?: IngestFileOps;
  /**
   * The clock liveness flows through: `last_seen_at` stamps and the
   * staleness comparison. Defaults to `realClock`; tests pass a fake so
   * time-based behavior is deterministic.
   */
  clock?: Clock;
  /**
   * Invoked once per take as it flips open → finalizing — from a client
   * finish or the silence backstop. Task 9 wires the pipeline here; the
   * default is a no-op.
   */
  onFinalize?: (take: Take) => void;
}

/** The open-with-append handle the append path writes through. */
export interface IngestFileHandle {
  write(buffer: Buffer): Promise<unknown>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface IngestFileOps {
  open(path: string, flags: "a"): Promise<IngestFileHandle>;
}

const defaultFileOps: IngestFileOps = {
  open: (path, flags) => open(path, flags),
};

/** The take lifecycle's core: creation, the append journal, status reads. */
export function createIngest(deps: IngestDeps): Ingest {
  return new IngestStore(
    deps.db,
    deps.dataDir,
    deps.files ?? defaultFileOps,
    deps.clock ?? realClock,
    deps.onFinalize ?? (() => {}),
  );
}

class IngestStore implements Ingest {
  private readonly takesDir: string;
  /** Per-take append chains: one append at a time per take, in arrival order. */
  private readonly chains = new Map<string, Promise<unknown>>();
  private dirEnsured = false;

  constructor(
    private readonly db: Db,
    dataDir: string,
    private readonly files: IngestFileOps,
    private readonly clock: Clock,
    private readonly onFinalize: (take: Take) => void,
  ) {
    this.takesDir = join(dataDir, "takes");
  }

  createTake(
    personId: number,
    kind: "video" | "voice",
    device?: string | null,
  ): CreateTakeResult {
    if (this.db.takesTodayCount(personId, utcDay()) >= DAILY_TAKE_LIMIT) {
      return { limited: true };
    }
    this.ensureTakesDir();
    const take = this.db.insertTake({
      id: generateTakeId(),
      personId,
      kind,
      status: "open",
      startedAt: new Date().toISOString(),
      // creation initializes liveness: a take that is never heartbeated
      // goes stale 30 minutes after it started, not after it was created
      lastSeenAt: this.clockIso(),
      device: compactDeviceDescriptor(device),
    });
    return { take, nextOffset: 0 };
  }

  async appendChunk(takeId: string, offset: number, body: Buffer, sha256: string): Promise<AppendResult> {
    return this.enqueue(takeId, () => this.appendSerialized(takeId, offset, body, sha256));
  }

  getTakeStatus(takeId: string): TakeStatusResult {
    const take = this.db.getTake(takeId);
    if (take === undefined) {
      return null;
    }
    const status: { status: string; watchUrl?: string } = { status: take.status };
    if (take.watch_url !== null) {
      status.watchUrl = take.watch_url;
    }
    return status;
  }

  heartbeat(takeId: string): HeartbeatResult {
    const take = this.db.getTake(takeId);
    if (take === undefined) {
      return { status: "unknown" };
    }
    if (take.status !== "open") {
      return { status: "gone", takeStatus: take.status, savedBytes: take.bytes };
    }
    this.db.touchTake(takeId, this.clockIso());
    return { status: "ok" };
  }

  finishTake(takeId: string, meta: { durationMs: number; mime: string }): FinishResult {
    // The guarded UPDATE is the whole open-check: only an open take
    // flips, so a finish racing the backstop cannot double-transition.
    const take = this.db.finalizeTake(takeId, { duration: meta.durationMs, mime: meta.mime });
    if (take === undefined) {
      const row = this.db.getTake(takeId);
      if (row === undefined) {
        return { status: "unknown" };
      }
      return { status: "gone", takeStatus: row.status, savedBytes: row.bytes };
    }
    this.onFinalize(take);
    return { status: "finalizing", take };
  }

  /**
   * Open takes whose owners are truly gone: silence longer than `minutes`
   * (spec §6.3 — the window is deliberately long, because a 10-minute
   * silence is an Android screen lock or a network drop whose queue
   * hasn't hit its cap, and both of those must be allowed to continue).
   * `last_seen_at` is persisted in SQLite, so this reads true across a
   * restart.
   */
  staleTakes(minutes: number): Take[] {
    const now = this.clock.now();
    return this.db.listOpenTakes().filter((take) => {
      // A NULL stamp — a raw-seeded row outside the app's writers — is
      // never stale: unknown liveness must not finalize anything. (The
      // NaN fail-safe ruling, typed honestly and explicit in code.)
      if (take.last_seen_at === null) {
        return false;
      }
      return now - Date.parse(take.last_seen_at) > minutes * 60_000;
    });
  }

  /**
   * The backstop sweep, as index.ts runs it (boot + every 60 s): flip
   * each stale open take to finalizing and fire the pipeline hook once
   * per take. Idempotent — a second sweep finds no open stale takes.
   */
  autoFinalizeStale(minutes: number): number {
    let finalized = 0;
    for (const take of this.staleTakes(minutes)) {
      const row = this.db.finalizeTake(take.id, { duration: null, mime: null });
      if (row !== undefined) {
        this.onFinalize(row);
        finalized++;
      }
    }
    return finalized;
  }

  openTakeForPerson(personId: number): Take | null {
    return this.db.getOpenTakeForPerson(personId) ?? null;
  }

  /**
   * Serializes appends per take: each append joins the tail of its take's
   * promise chain, so a retry racing the append it retries can never
   * double-append — the loser finds the winner's journal row instead.
   * The stored chain swallows errors so one failed append cannot poison
   * the take's chain; the caller still sees the original rejection. The
   * entry is dropped once the chain settles, so idle takes hold no state.
   */
  private enqueue<T>(takeId: string, run: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(takeId) ?? Promise.resolve();
    const result = prev.then(run);
    const guarded = result.catch(() => undefined);
    this.chains.set(takeId, guarded);
    void guarded.then(() => {
      if (this.chains.get(takeId) === guarded) {
        this.chains.delete(takeId);
      }
    });
    return result;
  }

  private async appendSerialized(
    takeId: string,
    offset: number,
    body: Buffer,
    sha256: string,
  ): Promise<AppendResult> {
    const take = this.db.getTake(takeId);
    if (take === undefined) {
      return { status: "unknown" };
    }
    if (take.status !== "open") {
      return { status: "gone", takeStatus: take.status, nextOffset: take.bytes };
    }
    // Idempotent retry of an acked chunk: no write, no journal, no charge
    // against the daily byte budget — checked before the cap so a retry
    // under an exhausted budget still acks. An acked retry is a successful
    // append (the client is alive and resending), so it refreshes
    // liveness like any other — the §6.3 rule, stated in full at the
    // commit site below.
    if (this.db.hasJournaledChunk(takeId, offset, body.length, sha256)) {
      this.db.touchTake(takeId, this.clockIso());
      return { status: "appended", nextOffset: offset + body.length };
    }
    const size = this.currentSize(takeId);
    // Fast path only — recordChunk re-enforces the cap at commit, inside
    // the transaction, so a concurrent sibling take cannot race past it.
    // Order is deliberate: the day's budget is checked before the offset,
    // so a mismatched offset under an exhausted budget is 429 (stop for
    // the day), not a 409 that would resync the client into the same wall.
    // The condition is the commit's: a take that started today has its
    // accumulated bytes replaced by the new total; a take from before
    // midnight is not in today's sum, and its appends count fully.
    const day = utcDay();
    const sumToday = this.db.sumTakeBytesToday(take.person_id, day);
    const takeBytesToday = take.started_at.slice(0, 10) === day ? take.bytes : 0;
    if (sumToday - takeBytesToday + (offset + body.length) > DAILY_BYTES_LIMIT) {
      return { status: "limited", nextOffset: size };
    }
    if (offset !== size) {
      return { status: "resync", nextOffset: size };
    }
    // I2 order of operations: the bytes are appended AND fsynced before
    // the journal commits and before the 200 can go out. A crash between
    // the fsync and the journal commit leaves the file ahead of the
    // journal by exactly this chunk; the next request's offset check then
    // resyncs the client to the file's true end — the accepted bytes are
    // never lost and never appended twice.
    this.ensureTakesDir();
    const fh = await this.files.open(this.takePath(takeId), "a");
    try {
      await fh.write(body);
      await fh.sync();
    } finally {
      await fh.close();
    }
    this.db.recordChunk(takeId, offset, body.length, sha256, JOURNAL_KEEP, {
      day: utcDay(),
      limit: DAILY_BYTES_LIMIT,
    });
    // Liveness rule (spec §6.3): last_seen_at refreshes on take creation,
    // heartbeats, and successful appends — including idempotent acked
    // retries — but deliberately NOT on resync/limited/gone: those
    // clients immediately follow with appends or heartbeats of their
    // own, and the 30-minute window is deliberately generous.
    this.db.touchTake(takeId, this.clockIso());
    return { status: "appended", nextOffset: offset + body.length };
  }

  /**
   * The file's size is the append protocol's truth (not the row's byte
   * count): a crash after fsync but before the journal commit leaves the
   * file one chunk ahead of the store, and the offset comparison must
   * see that, or a retry of the in-flight chunk would double-append.
   */
  private currentSize(takeId: string): number {
    return statSync(this.takePath(takeId), { throwIfNoEntry: false })?.size ?? 0;
  }

  /** The ingest clock's now, as the ISO string last_seen_at stores. */
  private clockIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private takePath(takeId: string): string {
    return join(this.takesDir, takeId);
  }

  private ensureTakesDir(): void {
    if (!this.dirEnsured) {
      mkdirSync(this.takesDir, { recursive: true });
      this.dirEnsured = true;
    }
  }
}

/** Optional compact device descriptor: trimmed, control-free, ≤120 chars. */
function compactDeviceDescriptor(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned === "" ? null : cleaned;
}

/** The current UTC day as `YYYY-MM-DD` — the daily limits' grouping key. */
function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}
