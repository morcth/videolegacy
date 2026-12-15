/**
 * The server pipeline, per take (spec §6.4, Task 9): ffprobe → upload the
 * ORIGINAL first, verbatim (I4) → remux or transcode → upload the derived
 * archive copy + sidecar → share link → mark saved + arrival email →
 * retain every local byte forever (I3/I6 — the local mirror is the second
 * location of record; this module never deletes anything).
 *
 * The branch rule keys on ffprobe's CODECS, never the container and never
 * the client's mime string — the pilot proved an MP4 container can hold
 * VP9+Opus (desktop Chrome's fallback rung); remuxing that as-is would
 * ship an unplayable archive. Only MP4/h264/AAC (voice: audio-only AAC)
 * remuxes; everything else transcodes to x264/AAC.
 *
 * Boundaries (Tasks 10/11 wire the real ones):
 *  - `drive` — copyToDrive/verifyRemote/shareLink. The default is an
 *    explicit NOT-WIRED boundary: it logs and rejects, so a take can
 *    never fake success — without a Drive the honest terminal state is
 *    `failed` with a `failed-upload` event, and nothing is deleted.
 *  - `notify` — arrival/failure email. The default logs and succeeds
 *    (emails are side effects; there is no success to fake).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db, Person, TakeRow } from "./db.js";
import { remotePathFor, type Drive } from "./drive.js";
import {
  NO_FFMPEG_HINT,
  isRemuxShaped,
  mediaSpawnEnv,
  probe,
  probeDurationSeconds,
  type Probe,
} from "./media.js";

export { remotePathFor, type Drive } from "./drive.js";
export { isRemuxShaped, mediaSpawnEnv, probe, type Probe } from "./media.js";

/** The notify boundary (Task 11 wires the real Brevo mailer). */
export interface Notify {
  /** The arrival email — the story landed and is watchable. */
  arrivalEmail(take: TakeRow, person: Person): Promise<void>;
  /** The failure email — a take failed before or during archiving. */
  failureEmail(take: TakeRow, person: Person, reason: string): Promise<void>;
}

export interface Pipeline {
  /**
   * Process one take end-to-end. Single-flight per take: a concurrent
   * call for the same id returns the in-flight promise (a no-op), and
   * the DB claim (finalizing → staged) is the durable guard — a
   * completed take can never re-enter. Takes are processed one at a
   * time globally (§6.8: one ffmpeg at a time).
   */
  processTake(takeId: string): Promise<void>;
  /**
   * Retry normalize for a saved take whose latest normalize disposition was
   * a failure: re-encode from the verified original and replace the derived
   * archive + watch link + mirror, never touching the original.
   */
  retryNormalize(takeId: string): Promise<void>;
  /**
   * Retry the sidecar for a saved take whose upload/write failed: re-copy
   * only the sidecar (no re-encode).
   */
  retrySidecar(takeId: string): Promise<void>;
}

export interface PipelineDeps {
  db: Db;
  /** Take files live at `<dataDir>/takes/<takeId>`; outputs land alongside. */
  dataDir: string;
  /** Injected by Task 10; the honest not-wired default when omitted. */
  drive?: Drive;
  /** Injected by Task 11; the logging no-op default when omitted. */
  notify?: Notify;
  /** Pipeline log lines; defaults to console.log. Tests collect. */
  log?: (msg: string) => void;
  /** ffmpeg duration-cap watchdog override (tests use a small value); default FFMPEG_WATCHDOG_MS. */
  ffmpegWatchdogMs?: number;
}

export interface PipelineWorker {
  /** One poll: process every `finalizing` take (oldest first), one at a time. */
  tick(): Promise<void>;
  /** Register the poll interval + run one immediate backlog sweep. */
  start(): void;
  /** Clear the poll interval (idempotent). */
  stop(): void;
}

// ---------------------------------------------------------------------------
// buildNormalizeArgs — the pinned pure function (the plan's exact contract).
// ---------------------------------------------------------------------------

/**
 * The ffmpeg args that turn a take into the universal archive file:
 *  - already MP4/h264/AAC (voice: audio-only AAC) → REMUX ONLY —
 *    `-c copy -movflags +faststart`: no re-encode, just a well-formed,
 *    streamable file (seconds; a re-encode of an already-good file saves
 *    nothing and costs a generation, spec §6.4).
 *  - anything else → transcode: x264 veryfast, 1500k, 96k AAC, 2 threads
 *    (voice/audio-only inputs: the audio-only variant — no video flags,
 *    the input has no video to re-encode).
 */
export function buildNormalizeArgs(
  input: string,
  output: string,
  kind: "video" | "voice",
  p: Probe,
): string[] {
  if (isRemuxShaped(kind, p)) {
    return ["-i", input, "-c", "copy", "-movflags", "+faststart", output];
  }
  if (p.vcodec === "") {
    return [
      "-i", input,
      "-c:a", "aac", "-b:a", "96k",
      "-threads", "2",
      "-movflags", "+faststart",
      output,
    ];
  }
  return [
    "-i", input,
    "-c:v", "libx264", "-preset", "veryfast", "-b:v", "1500k",
    "-c:a", "aac", "-b:a", "96k",
    "-threads", "2",
    "-movflags", "+faststart",
    output,
  ];
}

/**
 * Bounded ffmpeg watchdog (Task 10 carry-forward: a never-settling ffmpeg
 * would block the global serialization chain forever). 30 minutes allows
 * the worst-case 60-minute WebM transcode (~20–30 min at 2 capped
 * threads) while bounding any hang; a kill is recorded as `stuck-normalize`
 * and follows spec §6.4's normalize-failure path (original already archived;
 * saved-with-original; failure email) so the chain is released.
 */
export const FFMPEG_WATCHDOG_MS = 30 * 60_000;

/** Stuck-take re-poll threshold: in-progress takes older than this are re-driven. */
export const STUCK_PIPELINE_MS = 15 * 60_000;

/** Failed-upload / failed-share retry cadence (spec §6.7 retry queue). */
export const RETRY_FAILED_AFTER_MS = 15 * 60_000;

/**
 * Bounded retry counts for saved takes with derived-work failures (spec
 * §6.4 "retry normalize later; the take is still saved"): after this many
 * attempts a digest-visible give-up event is recorded and no further
 * work is attempted. Five matches the 15-min cadence for roughly an hour
 * of transient-failure recovery without retrying forever.
 */
export const MAX_NORMALIZE_RETRIES = 5;
export const MAX_SIDECAR_RETRIES = 5;

export class FfmpegWatchdogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FfmpegWatchdogError";
  }
}

/**
 * Run ffmpeg under laptop politeness (spec §6.8): nice 19 + idle-class IO
 * + the args above own their own thread cap. stdin is ignored, so a
 * blocked output path makes ffmpeg exit ("Not overwriting") rather than
 * hang. Non-zero exit rejects with the stderr tail. The duration-cap
 * watchdog runs the child in its own process group so a timeout kills the
 * whole nice → ionice → ffmpeg tree (SIGTERM, then SIGKILL after 5 s)
 * and rejects with FfmpegWatchdogError.
 */
function runFfmpeg(args: string[], watchdogMs: number = FFMPEG_WATCHDOG_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // -y makes a retry (the §6.7 retry queue re-runs the pipeline) overwrite
    // a previous derived file safely; the verbatim original is never touched.
    const child = spawn("nice", ["-n", "19", "ionice", "-c", "3", "ffmpeg", "-y", ...args], {
      env: mediaSpawnEnv(),
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    let stderr = "";
    let settled = false;
    let watchdog: NodeJS.Timeout | undefined;
    let escalation: NodeJS.Timeout | undefined;
    const clearTimers = (): void => {
      if (watchdog !== undefined) clearTimeout(watchdog);
      if (escalation !== undefined) clearTimeout(escalation);
    };
    const killTree = (signal: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          // group already gone
        }
      }
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    };
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(new Error(`${NO_FFMPEG_HINT} (ffmpeg spawn: ${err.message})`));
    });
    child.on("close", (code) => {
      clearTimers();
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${code ?? "on signal"}: ${stderr.trim().slice(-400)}`));
        return;
      }
      resolve();
    });
    if (Number.isFinite(watchdogMs) && watchdogMs > 0) {
      watchdog = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (watchdog !== undefined) clearTimeout(watchdog);
        killTree("SIGTERM");
        escalation = setTimeout(() => {
          killTree("SIGKILL");
        }, 5_000);
        escalation.unref();
        reject(new FfmpegWatchdogError(`ffmpeg watchdog killed normalize after ${watchdogMs} ms`));
      }, watchdogMs);
    }
  });
}

// ---------------------------------------------------------------------------
// The pipeline.
// ---------------------------------------------------------------------------

/** The default drive: honest about not being wired — logs, then rejects. */
function notWiredDrive(log: (msg: string) => void): Drive {
  const refuse = (what: string): Promise<never> => {
    log(`pipeline: drive not wired — ${what} refused (Task 10 wires the real one)`);
    return Promise.reject(new Error(`drive not wired: ${what}`));
  };
  return {
    copyToDrive: (local, remote) => refuse(`copyToDrive(${local} → ${remote})`),
    verifyRemote: (local, remote) => refuse(`verifyRemote(${remote})`),
    shareLink: (remote) => refuse(`shareLink(${remote})`),
  };
}

/** The default notify: logs each email it would send (Task 11 wires the real one). */
function notWiredNotify(log: (msg: string) => void): Notify {
  return {
    async arrivalEmail(take) {
      log(`pipeline: notify not wired — arrival email for take ${take.id} skipped`);
    },
    async failureEmail(take, _person, reason) {
      log(`pipeline: notify not wired — failure email for take ${take.id} (${reason}) skipped`);
    },
  };
}

/** Streaming sha256 — a 60-minute take must never be buffered whole. */
function sha256File(path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createPipeline(deps: PipelineDeps): Pipeline {
  const db = deps.db;
  const log = deps.log ?? console.log;
  const drive = deps.drive ?? notWiredDrive(log);
  const notify = deps.notify ?? notWiredNotify(log);
  const takesDir = join(deps.dataDir, "takes");
  const ffmpegWatchdogMs = deps.ffmpegWatchdogMs ?? FFMPEG_WATCHDOG_MS;

  // Single-flight per take (the in-memory guard; the DB claim is the
  // durable one) + one global serialization chain: takes process one at
  // a time, so only one ffmpeg is ever contending for the laptop.
  const inFlight = new Map<string, Promise<void>>();
  let chain: Promise<void> = Promise.resolve();

  function enqueueTake(takeId: string, work: () => Promise<void>): Promise<void> {
    const existing = inFlight.get(takeId);
    if (existing !== undefined) {
      return existing; // the no-op: observe the in-flight run, never double it
    }
    const run = chain.then(work);
    inFlight.set(takeId, run);
    chain = run.catch(() => undefined); // a failed take never poisons the chain
    void run.then(() => {
      inFlight.delete(takeId);
    }, () => {
      inFlight.delete(takeId);
    });
    return run;
  }

  function processTake(takeId: string): Promise<void> {
    return enqueueTake(takeId, () => processOne(takeId));
  }

  function retryNormalize(takeId: string): Promise<void> {
    return enqueueTake(takeId, () => retryNormalizeOne(takeId));
  }

  function retrySidecar(takeId: string): Promise<void> {
    return enqueueTake(takeId, () => retrySidecarOne(takeId));
  }

  async function processOne(takeId: string): Promise<void> {
    const take = db.claimTakeForPipeline(takeId);
    if (take === undefined) {
      return; // not finalizing (unknown / already claimed / terminal) — no-op
    }
    const person = db.getPerson(take.person_id);
    if (person === undefined) {
      db.setTakeStatus(takeId, "failed");
      db.recordEvent(takeId, "failed-probe", "person row missing");
      return;
    }
    const kind: "video" | "voice" = take.kind === "voice" ? "voice" : "video";
    // Same-person/same-minute collision slot (plan-assigned `-2` suffix),
    // deterministic across retries and shared by archive/original/sidecar.
    const collision = db.driveCollisionIndex(take);
    const originalPath = join(takesDir, takeId);
    const originalStat = statSync(originalPath, { throwIfNoEntry: false });

    // A missing file is a different operator story from an empty one: the
    // row exists but the bytes are gone (external removal, or a crash before
    // the first append ever created the file). Same handling as empty —
    // failed, no arrival email, nothing to delete — but its own event so
    // the digest says what actually happened.
    if (originalStat === undefined) {
      await failTake(take, person, "take-file-missing", originalPath);
      return;
    }

    // Empty takes (Task 4's carry-forward latitude, pinned): a 0-byte file
    // can neither probe nor normalize, there is nothing to archive and
    // nothing to watch — failed status, empty-take event, failure email (the
    // relative saw "Saved"), NO arrival email, nothing deleted.
    if (originalStat.size === 0) {
      await failTake(take, person, "empty-take", "0 bytes");
      return;
    }

    let p: Probe;
    try {
      p = await probe(originalPath);
    } catch (err) {
      await failTake(take, person, "failed-probe", errText(err));
      return;
    }

    // I4 — the ORIGINAL reaches Drive first, verbatim and verified, before
    // any re-encode runs. For MP4-native takes the original is the take
    // file itself (the archive path); for re-encoded takes it waits in
    // originals/ while the derived becomes the archive.
    const originalRemote = remotePathFor(person, take, "original", p, collision);
    try {
      await drive.copyToDrive(originalPath, originalRemote);
      if (!(await drive.verifyRemote(originalPath, originalRemote))) {
        throw new Error(`verification failed for ${originalRemote}`);
      }
    } catch (err) {
      await failTake(take, person, "failed-upload", errText(err));
      return;
    }

    // Normalize (staged → normalizing): remux or transcode per the branch.
    db.setTakeStatus(takeId, "normalizing");
    const derivedPath = `${originalPath}.${kind === "voice" ? "m4a" : "mp4"}`;
    try {
      await runFfmpeg(buildNormalizeArgs(originalPath, derivedPath, kind, p), ffmpegWatchdogMs);
    } catch (err) {
      // Transcode failure (spec §6.4): the original is already archived —
      // the take is still "saved" WITH the original standing as its media,
      // the failure is on the record, Josh gets the failure email (never
      // the arrival one), and retrying normalize later remains possible
      // because nothing is ever deleted. A watchdog kill gets its own
      // `stuck-normalize` event (and the same saved-with-original path, so
      // the serialization chain is released and the archive is not lost).
      const eventKind = err instanceof FfmpegWatchdogError ? "stuck-normalize" : "failed-normalize";
      db.recordEvent(takeId, eventKind, errText(err));
      await completeSaved(take, person, p, originalRemote, derivedPath, collision, {
        email: "failure",
        reason: `${eventKind}: ${errText(err)}`,
      });
      return;
    }

    // Derived archive copy + share link + sidecar (normalizing → uploading).
    db.setTakeStatus(takeId, "uploading");
    const archiveRemote = remotePathFor(person, take, "archive", p, collision);
    try {
      await drive.copyToDrive(derivedPath, archiveRemote);
      if (!(await drive.verifyRemote(derivedPath, archiveRemote))) {
        throw new Error(`verification failed for ${archiveRemote}`);
      }
      await completeSaved(take, person, p, archiveRemote, derivedPath, collision, { email: "arrival" });
    } catch (err) {
      await failTake(take, person, "failed-upload", errText(err));
    }
  }

  /**
   * Write the sidecar next to the local original and copy it to Drive
   * (best-effort metadata; failures are recorded as `failed-sidecar` and
   * never fail the take). Shared by the normal saved path and the sidecar
   * retry stage (no re-transcode). Returns whether both steps succeeded.
   */
  async function writeAndUploadSidecar(
    take: TakeRow,
    person: Person,
    p: Probe,
    collision: number,
    derivedPath: string,
  ): Promise<boolean> {
    const originalPath = join(takesDir, take.id);
    const sidecarPath = `${originalPath}.json`;

    // The best-known duration: the derived file's own ffprobe when it
    // exists (post-normalize), else the verified original (whose probe
    // already succeeded); the row's finish-call value as the last fallback.
    let duration: number | null = null;
    const probeSource = existsSync(derivedPath)
      ? derivedPath
      : existsSync(originalPath)
        ? originalPath
        : null;
    if (probeSource !== null) {
      try {
        duration = await probeDurationSeconds(probeSource);
      } catch {
        duration = null;
      }
    }
    if (duration === null && take.duration !== null) {
      duration = take.duration / 1000;
    }
    if (take.duration === null && duration !== null) {
      db.backfillTakeDuration(take.id, Math.round(duration * 1000));
    }

    // Spec §6.5 sidecar shape: takeId, kind, sha256 of the ORIGINAL (the
    // recorded bytes' identity), duration, device (from take creation).
    const sidecar = {
      takeId: take.id,
      kind: take.kind,
      sha256: await sha256File(originalPath),
      duration,
      device: take.device ?? null,
    };
    let wrote = false;
    try {
      mkdirSync(takesDir, { recursive: true });
      writeFileSync(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`);
      wrote = true;
    } catch (err) {
      log(`pipeline: take ${take.id} sidecar write failed: ${errText(err)}`);
      db.recordEvent(take.id, "failed-sidecar", errText(err));
    }
    if (wrote && existsSync(sidecarPath)) {
      try {
        await drive.copyToDrive(sidecarPath, remotePathFor(person, take, "sidecar", p, collision));
      } catch (err) {
        log(`pipeline: take ${take.id} sidecar upload failed: ${errText(err)}`);
        db.recordEvent(take.id, "failed-sidecar", errText(err));
        return false;
      }
    }
    return wrote;
  }

  /**
   * The saved conclusion both success paths share: sidecar alongside the
   * archive copy (written locally, copied to Drive best-effort — it is
   * regenerable metadata, never worth failing a take over), share link
   * into `takes.watch_url`, status saved, then the arrival email (or the
   * failure email, on the saved-with-original path). Email failures are
   * contained — the Drive copy is verified; a mailer outage must not
   * un-save a take.
   */
  async function completeSaved(
    take: TakeRow,
    person: Person,
    p: Probe,
    watchRemote: string,
    derivedPath: string,
    collision: number,
    email: { email: "arrival" } | { email: "failure"; reason: string },
  ): Promise<void> {
    await writeAndUploadSidecar(take, person, p, collision, derivedPath);

    try {
      const link = await drive.shareLink(watchRemote);
      db.setTakeWatchUrl(take.id, link);
      db.setTakeStatus(take.id, "saved");
    } catch (err) {
      // No link, no saved: the take's bytes are safe in Drive and local
      // (I3/I4 held), but the Watch button's data does not exist yet.
      await failTake(take, person, "failed-share", errText(err));
      return;
    }

    try {
      const saved = db.getTake(take.id);
      if (saved !== undefined) {
        take = saved;
      }
      if (email.email === "arrival") {
        await notify.arrivalEmail(take, person);
      } else {
        await notify.failureEmail(take, person, email.reason);
      }
    } catch (err) {
      log(`pipeline: take ${take.id} email failed: ${errText(err)}`);
      db.recordEvent(take.id, "notify-failed", errText(err));
    }
  }

  /**
   * Normalize retry (spec §6.4: "retry normalize later; the take is still
   * saved"). Re-encodes from the verified original, uploads/verifies the
   * derived archive, replaces the watch link, and refreshes the sidecar —
   * NEVER touching the original (I4). A failed attempt records its failure
   * event and keeps the saved-with-original state untouched.
   */
  async function retryNormalizeOne(takeId: string): Promise<void> {
    const take = db.getTake(takeId);
    if (take === undefined || take.status !== "saved") return;
    const person = db.getPerson(take.person_id);
    if (person === undefined) return;
    const originalPath = join(takesDir, takeId);
    const originalStat = statSync(originalPath, { throwIfNoEntry: false });
    if (originalStat === undefined || originalStat.size === 0) {
      db.recordEvent(takeId, "take-file-missing", "retry normalize: original missing");
      return;
    }
    let p: Probe;
    try {
      p = await probe(originalPath);
    } catch (err) {
      db.recordEvent(takeId, "failed-probe", errText(err));
      return;
    }
    const kind: "video" | "voice" = take.kind === "voice" ? "voice" : "video";
    const collision = db.driveCollisionIndex(take);
    const derivedPath = `${originalPath}.${kind === "voice" ? "m4a" : "mp4"}`;
    try {
      await runFfmpeg(buildNormalizeArgs(originalPath, derivedPath, kind, p), ffmpegWatchdogMs);
    } catch (err) {
      const eventKind = err instanceof FfmpegWatchdogError ? "stuck-normalize" : "failed-normalize";
      db.recordEvent(takeId, eventKind, errText(err));
      return;
    }
    const archiveRemote = remotePathFor(person, take, "archive", p, collision);
    try {
      await drive.copyToDrive(derivedPath, archiveRemote);
      if (!(await drive.verifyRemote(derivedPath, archiveRemote))) {
        throw new Error(`verification failed for ${archiveRemote}`);
      }
    } catch (err) {
      db.recordEvent(takeId, "failed-normalize", `retry archive upload failed: ${errText(err)}`);
      return;
    }
    await writeAndUploadSidecar(take, person, p, collision, derivedPath);
    try {
      const link = await drive.shareLink(archiveRemote);
      db.setTakeWatchUrl(takeId, link);
    } catch (err) {
      // A share failure during a normalize retry is a FAILED ATTEMPT of
      // the retry, not the primary pipeline's terminal failed-share: record
      // a non-blocking event so the take stays a normalize-retry candidate.
      // The next tick re-runs the FULL attempt (ffmpeg normalize, upload/
      // verify, sidecar, share) — idempotent and bounded by
      // MAX_NORMALIZE_RETRIES, so share-failure attempts count toward the cap.
      db.recordEvent(takeId, "normalize-retry-share-failed", errText(err));
      return;
    }
    db.recordEvent(takeId, "normalize-retry-succeeded", archiveRemote);
  }

  /**
   * Sidecar retry: re-copy (and if needed regenerate) only the sidecar —
   * no ffmpeg, no re-upload of the original/archive, no share-link change.
   */
  async function retrySidecarOne(takeId: string): Promise<void> {
    const take = db.getTake(takeId);
    if (take === undefined || take.status !== "saved") return;
    const person = db.getPerson(take.person_id);
    if (person === undefined) return;
    const originalPath = join(takesDir, takeId);
    let p: Probe;
    try {
      p = await probe(originalPath);
    } catch (err) {
      db.recordEvent(takeId, "failed-sidecar", `sidecar retry probe failed: ${errText(err)}`);
      return;
    }
    const kind: "video" | "voice" = take.kind === "voice" ? "voice" : "video";
    const collision = db.driveCollisionIndex(take);
    const derivedPath = `${originalPath}.${kind === "voice" ? "m4a" : "mp4"}`;
    const ok = await writeAndUploadSidecar(take, person, p, collision, derivedPath);
    if (ok) {
      db.recordEvent(
        takeId,
        "sidecar-repaired",
        remotePathFor(person, take, "sidecar", p, collision),
      );
    }
  }

  /**
   * The failed conclusion: terminal failed, the event, the failure email.
   * The retry queue re-drives failed-upload/failed-share takes; a repeated
   * failure of the same kind stays on the event log (digest-visible) but
   * does not re-email Josh every retry cadence.
   */
  async function failTake(
    take: TakeRow,
    person: Person,
    eventKind: string,
    detail: string,
  ): Promise<void> {
    const alreadyReported = db.eventsForTake(take.id).some((e) => e.kind === eventKind);
    db.setTakeStatus(take.id, "failed");
    db.recordEvent(take.id, eventKind, detail);
    if (alreadyReported) {
      return;
    }
    try {
      await notify.failureEmail(take, person, `${eventKind}: ${detail}`);
    } catch (err) {
      log(`pipeline: take ${take.id} failure email failed: ${errText(err)}`);
      db.recordEvent(take.id, "notify-failed", errText(err));
    }
  }

  return { processTake, retryNormalize, retrySidecar };
}

// ---------------------------------------------------------------------------
// The worker — the 5 s poll that backstops the onFinalize hook.
// ---------------------------------------------------------------------------

export function createPipelineWorker(deps: {
  pipeline: Pipeline;
  db: Db;
  /** Poll interval, default 5 s (the plan's number). */
  intervalMs?: number;
  /** Stuck-take re-poll threshold (default STUCK_PIPELINE_MS). */
  stuckAfterMs?: number;
  /** Failed-upload/share retry cadence (default RETRY_FAILED_AFTER_MS). */
  retryFailedAfterMs?: number;
  /** Worker error log; defaults to console.error. */
  log?: (msg: string) => void;
}): PipelineWorker {
  const intervalMs = deps.intervalMs ?? 5_000;
  const stuckAfterMs = deps.stuckAfterMs ?? STUCK_PIPELINE_MS;
  const retryFailedAfterMs = deps.retryFailedAfterMs ?? RETRY_FAILED_AFTER_MS;
  const log = deps.log ?? console.error;
  let timer: NodeJS.Timeout | null = null;

  /**
   * One poll. The snapshot is deliberate: each `finalizing` take from
   * this tick's listing is processed sequentially (one at a time), and a
   * throwing processTake is caught PER TAKE — logged, and the tick moves
   * on to the next take in the same poll (pinned by the worker test:
   * both takes are attempted in one tick). The snapshot is what bounds
   * the loop: every listed take is attempted at most once per tick, and
   * a take that made no progress (still finalizing) is retried by the
   * NEXT interval, never spun on within this one. `tick` NEVER rejects:
   * per-take containment above, and even a store-level failure (the
   * listing itself throwing) is contained for the whole tick — the
   * worker must survive everything.
   */
  const tick = async (): Promise<void> => {
    const now = Date.now();
    // Task 10 carry-forwards (each contained so one store hiccup never
    // blocks the finalizing pass):
    //  1. crash-mid-pipeline: re-drive takes stuck in staged/normalizing/
    //     uploading past the threshold (atomic claim + single-flight make
    //     re-processing safe);
    //  2. §6.7 retry queue: re-drive failed-upload / failed-share takes
    //     after the cadence (repeated failures stay on the event log).
    try {
      const stuck = deps.db.requeueStuckTakes(new Date(now - stuckAfterMs).toISOString());
      for (const take of stuck) {
        try {
          deps.db.recordEvent(take.id, "requeued-stuck", `was ${take.status}`);
        } catch (err) {
          log(`pipeline worker: requeued-stuck event failed for ${take.id}: ${errText(err)}`);
        }
      }
    } catch (err) {
      log(`pipeline worker: stuck-take requeue failed: ${errText(err)}`);
    }
    try {
      const retried = deps.db.requeueRetryableFailedTakes(
        new Date(now - retryFailedAfterMs).toISOString(),
      );
      for (const take of retried) {
        try {
          deps.db.recordEvent(take.id, "requeued-retry", `previous ${take.kind}`);
        } catch (err) {
          log(`pipeline worker: requeued-retry event failed for ${take.id}: ${errText(err)}`);
        }
      }
    } catch (err) {
      log(`pipeline worker: failed-take retry requeue failed: ${errText(err)}`);
    }
    //  3. saved-take normalize retry (spec §6.4): latest normalize terminal
    //     is a failure older than the cadence, bounded by MAX_NORMALIZE_RETRIES;
    //  4. saved-take sidecar retry (Minor 19): latest sidecar disposition is
    //     failed-sidecar older than the cadence, bounded by MAX_SIDECAR_RETRIES.
    try {
      const cutoff = new Date(now - retryFailedAfterMs).toISOString();
      const normalizeCandidates = deps.db.listNormalizeRetryCandidates(cutoff);
      for (const take of normalizeCandidates) {
        try {
          const events = deps.db.eventsForTake(take.id);
          if (events.some((e) => e.kind === "normalize-retries-exhausted")) continue;
          const retries = events.filter((e) => e.kind === "normalize-retry").length;
          if (retries >= MAX_NORMALIZE_RETRIES) {
            deps.db.recordEvent(
              take.id,
              "normalize-retries-exhausted",
              `after ${retries} retries`,
            );
            continue;
          }
          deps.db.recordEvent(take.id, "normalize-retry", `attempt ${retries + 1}`);
          await deps.pipeline.retryNormalize(take.id);
        } catch (err) {
          log(`pipeline worker: normalize retry failed for ${take.id}: ${errText(err)}`);
        }
      }
    } catch (err) {
      log(`pipeline worker: normalize retry stage failed: ${errText(err)}`);
    }
    try {
      const cutoff = new Date(now - retryFailedAfterMs).toISOString();
      const sidecarCandidates = deps.db.listSidecarRetryCandidates(cutoff);
      for (const take of sidecarCandidates) {
        try {
          const events = deps.db.eventsForTake(take.id);
          if (events.some((e) => e.kind === "sidecar-retries-exhausted")) continue;
          const retries = events.filter((e) => e.kind === "sidecar-retry").length;
          if (retries >= MAX_SIDECAR_RETRIES) {
            deps.db.recordEvent(
              take.id,
              "sidecar-retries-exhausted",
              `after ${retries} retries`,
            );
            continue;
          }
          deps.db.recordEvent(take.id, "sidecar-retry", `attempt ${retries + 1}`);
          await deps.pipeline.retrySidecar(take.id);
        } catch (err) {
          log(`pipeline worker: sidecar retry failed for ${take.id}: ${errText(err)}`);
        }
      }
    } catch (err) {
      log(`pipeline worker: sidecar retry stage failed: ${errText(err)}`);
    }
    try {
      const pending = deps.db.listTakesByStatus("finalizing");
      for (const take of pending) {
        try {
          await deps.pipeline.processTake(take.id);
        } catch (err) {
          log(`pipeline worker: take ${take.id} failed: ${errText(err)}`);
        }
      }
    } catch (err) {
      log(`pipeline worker tick failed: ${errText(err)}`);
    }
  };

  return {
    tick,
    start(): void {
      if (timer !== null) {
        return;
      }
      // The boot tick processes the backlog (a restart picks up takes that
      // finalized before the crash) — registered only here, so a failed
      // boot (index.ts binds first) leaves the worker completely dormant.
      void tick();
      timer = setInterval(() => {
        void tick();
      }, intervalMs);
      timer.unref(); // the poll never holds the process open
    },
    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
