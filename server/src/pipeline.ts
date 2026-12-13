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
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db, Person, TakeRow } from "./db.js";

/** What ffprobe says about a take file — the server's only truth (spec §6.3). */
export interface Probe {
  container: "mp4" | "webm" | "other";
  vcodec: string;
  acodec: string;
}

/** The Drive boundary (Task 10 wires the real rclone implementation). */
export interface Drive {
  /** Copy a local file to Drive verbatim. Rejects on failure. */
  copyToDrive(local: string, remote: string): Promise<void>;
  /** Verify the remote copy matches the local file (size + MD5). */
  verifyRemote(local: string, remote: string): Promise<boolean>;
  /** Create/retrieve the anyone-with-link reader URL for a remote path. */
  shareLink(remote: string): Promise<string>;
}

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
// ffmpeg/ffprobe resolution: system PATH first (Task 13's image ships real
// ffmpeg), then the dev host's user-level extraction at /tmp/ffapt (the
// e2e/dev-host-env.mjs + scripts/e2e-env.sh recipe — does not survive
// container restarts; re-run the script). On a normal host the fallback
// never engages: the PATH probe succeeds and process.env is returned as-is.
// ---------------------------------------------------------------------------

const FFAPT_BIN_DIR = "/tmp/ffapt/extract/usr/bin";
const FFAPT_LD_LIBRARY_PATH = [
  "/tmp/ffapt/extract/usr/lib/x86_64-linux-gnu",
  "/tmp/ffapt/extract/usr/lib/x86_64-linux-gnu/blas",
  "/tmp/ffapt/extract/usr/lib/x86_64-linux-gnu/atlas",
  "/tmp/ffapt/extract/usr/lib/x86_64-linux-gnu/pulseaudio",
  "/tmp/ffapt/extract/usr/lib",
  "/tmp/ffapt/extract/lib/x86_64-linux-gnu",
  "/tmp/ffapt/extract/lib64",
].join(":");

let cachedMediaEnv: NodeJS.ProcessEnv | undefined;

/**
 * The env to spawn ffmpeg/ffprobe children with: `process.env` unchanged
 * when ffmpeg is on PATH; PATH + LD_LIBRARY_PATH augmented to reach the
 * dev-host extraction when it is not. Cached after the first resolution.
 */
export function mediaSpawnEnv(): NodeJS.ProcessEnv {
  if (cachedMediaEnv === undefined) {
    cachedMediaEnv = resolveMediaEnv();
  }
  return cachedMediaEnv;
}

function resolveMediaEnv(): NodeJS.ProcessEnv {
  const probe = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  if (probe.error === undefined) {
    return process.env; // found on PATH — production's path
  }
  if (existsSync(join(FFAPT_BIN_DIR, "ffmpeg"))) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    env.PATH = `${FFAPT_BIN_DIR}:${process.env.PATH ?? ""}`;
    env.LD_LIBRARY_PATH = [FFAPT_LD_LIBRARY_PATH, process.env.LD_LIBRARY_PATH]
      .filter((p) => p !== undefined && p !== "")
      .join(":");
    return env;
  }
  return process.env; // the spawn will fail; probe surfaces the recovery hint
}

const NO_FFMPEG_HINT =
  "no ffmpeg/ffprobe: not on PATH and no /tmp/ffapt extraction — " +
  "run scripts/e2e-env.sh on the dev host, or use the Task 13 Docker image";

// ---------------------------------------------------------------------------
// probe — ffprobe is the server's only truth about a take's bytes.
// ---------------------------------------------------------------------------

interface FfprobeStream {
  codec_name?: string;
  codec_type?: string;
}

interface FfprobeJson {
  format?: { format_name?: string; duration?: string };
  streams?: FfprobeStream[];
}

/** Run ffprobe and return its JSON, or throw with the failure's stderr. */
async function runFfprobeJson(args: string[]): Promise<FfprobeJson> {
  return new Promise<FfprobeJson>((resolve, reject) => {
    const child = spawn("ffprobe", args, { env: mediaSpawnEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      reject(new Error(`${NO_FFMPEG_HINT} (ffprobe spawn: ${err.message})`));
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe exited ${code ?? "on signal"}: ${stderr.trim()}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as FfprobeJson);
      } catch {
        reject(new Error(`ffprobe produced unparseable output: ${stdout.slice(0, 200)}`));
      }
    });
  });
}

/** The take file's container and codecs, per ffprobe — the branch truth. */
export async function probe(file: string): Promise<Probe> {
  const json = await runFfprobeJson([
    "-v", "error",
    "-show_entries", "format=format_name:stream=codec_name,codec_type",
    "-of", "json",
    file,
  ]);
  const formatName = json.format?.format_name ?? "";
  let container: Probe["container"] = "other";
  if (formatName.includes("webm") || formatName.includes("matroska")) {
    container = "webm";
  } else if (formatName.includes("mp4") || formatName.includes("mov") || formatName.includes("m4a")) {
    container = "mp4";
  }
  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  return {
    container,
    vcodec: video?.codec_name ?? "",
    acodec: audio?.codec_name ?? "",
  };
}

/** The file's duration in seconds, or null when ffprobe cannot know it. */
async function probeDurationSeconds(file: string): Promise<number | null> {
  const json = await runFfprobeJson(["-v", "error", "-show_entries", "format=duration", "-of", "json", file]);
  const raw = json.format?.duration;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------------------
// buildNormalizeArgs — the pinned pure function (the plan's exact contract).
// ---------------------------------------------------------------------------

/**
 * The remux-vs-transcode branch: only a take that is ALREADY the archive
 * format remuxes — MP4-family container, AAC audio, and video that is
 * h264 (video takes) or absent (voice takes). Everything else transcodes,
 * whatever its container: the pilot's VP9+Opus-in-MP4 take must transcode
 * or the archive is unplayable on iOS Safari.
 */
export function isRemuxShaped(kind: "video" | "voice", p: Probe): boolean {
  if (p.container !== "mp4" || p.acodec !== "aac") {
    return false;
  }
  return kind === "voice" ? p.vcodec === "" : p.vcodec === "h264";
}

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
    return ["-i", input, "-c:a", "aac", "-b:a", "96k", "-threads", "2", output];
  }
  return [
    "-i", input,
    "-c:v", "libx264", "-preset", "veryfast", "-b:v", "1500k",
    "-c:a", "aac", "-b:a", "96k",
    "-threads", "2",
    output,
  ];
}

/**
 * Run ffmpeg under laptop politeness (spec §6.8): nice 19 + idle-class IO
 * + the args above own their own thread cap. stdin is ignored, so a
 * blocked output path makes ffmpeg exit ("Not overwriting") rather than
 * hang. Non-zero exit rejects with the stderr tail.
 */
function runFfmpeg(args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("nice", ["-n", "19", "ionice", "-c", "3", "ffmpeg", ...args], {
      env: mediaSpawnEnv(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      reject(new Error(`${NO_FFMPEG_HINT} (ffmpeg spawn: ${err.message})`));
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${code ?? "on signal"}: ${stderr.trim().slice(-400)}`));
        return;
      }
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// The Drive layout (spec §6.5) — pure, so Task 10's reconcile can adopt it.
// ---------------------------------------------------------------------------

function driveStamp(startedAtIso: string): string {
  // "2026-12-13T14:20:33.000Z" → "2026-12-13 1420" (the spec §6.5 name shape)
  return `${startedAtIso.slice(0, 10)} ${startedAtIso.slice(11, 13)}${startedAtIso.slice(14, 16)}`;
}

/** The original file's extension, from its probe (the take file has none). */
function originalExtension(p: Probe, kind: "video" | "voice"): string {
  if (p.container === "webm") {
    return "webm";
  }
  if (p.container === "mp4") {
    return kind === "voice" ? "m4a" : "mp4";
  }
  return "bin";
}

/**
 * The remote path for one variant of a take (spec §6.5's layout):
 * `Family Stories/<Person>/<YYYY>/<YYYY-MM-DD HHmm> — <video|voice>.<ext>`,
 * with `originals/` holding ONLY takes that actually needed a re-encode —
 * where capture already produced the archive format, the original IS the
 * take file itself (never a second identical copy). The stamp is the
 * take's start time in UTC (started_at is UTC); name-collision handling
 * (`-2` suffix) is Task 10's, per the plan.
 */
export function remotePathFor(
  person: Person,
  take: TakeRow,
  variant: "archive" | "original" | "sidecar",
  p: Probe,
): string {
  const kind = take.kind === "voice" ? "voice" : "video";
  const stamp = driveStamp(take.started_at);
  const year = stamp.slice(0, 4);
  const reencoded = !isRemuxShaped(kind, p);
  if (variant === "original" && reencoded) {
    return `Family Stories/${person.name}/${year}/originals/${stamp} — ${kind}.${originalExtension(p, kind)}`;
  }
  const ext = variant === "sidecar" ? "json" : kind === "voice" ? "m4a" : "mp4";
  return `Family Stories/${person.name}/${year}/${stamp} — ${kind}.${ext}`;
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

  // Single-flight per take (the in-memory guard; the DB claim is the
  // durable one) + one global serialization chain: takes process one at
  // a time, so only one ffmpeg is ever contending for the laptop.
  const inFlight = new Map<string, Promise<void>>();
  let chain: Promise<void> = Promise.resolve();

  function processTake(takeId: string): Promise<void> {
    const existing = inFlight.get(takeId);
    if (existing !== undefined) {
      return existing; // the no-op: observe the in-flight run, never double it
    }
    const run = chain.then(() => processOne(takeId));
    inFlight.set(takeId, run);
    chain = run.catch(() => undefined); // a failed take never poisons the chain
    void run.then(() => {
      inFlight.delete(takeId);
    }, () => {
      inFlight.delete(takeId);
    });
    return run;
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
    const originalRemote = remotePathFor(person, take, "original", p);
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
      await runFfmpeg(buildNormalizeArgs(originalPath, derivedPath, kind, p));
    } catch (err) {
      // Transcode failure (spec §6.4): the original is already archived —
      // the take is still "saved" WITH the original standing as its media,
      // the failure is on the record, Josh gets the failure email (never
      // the arrival one), and retrying normalize later remains possible
      // because nothing is ever deleted.
      db.recordEvent(takeId, "failed-normalize", errText(err));
      await completeSaved(take, person, p, originalRemote, derivedPath, {
        email: "failure",
        reason: `failed-normalize: ${errText(err)}`,
      });
      return;
    }

    // Derived archive copy + share link + sidecar (normalizing → uploading).
    db.setTakeStatus(takeId, "uploading");
    const archiveRemote = remotePathFor(person, take, "archive", p);
    try {
      await drive.copyToDrive(derivedPath, archiveRemote);
      if (!(await drive.verifyRemote(derivedPath, archiveRemote))) {
        throw new Error(`verification failed for ${archiveRemote}`);
      }
      await completeSaved(take, person, p, archiveRemote, derivedPath, { email: "arrival" });
    } catch (err) {
      await failTake(take, person, "failed-upload", errText(err));
    }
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
    email: { email: "arrival" } | { email: "failure"; reason: string },
  ): Promise<void> {
    const originalPath = join(takesDir, take.id);
    const sidecarPath = `${originalPath}.json`;

    // The best-known duration: the derived file's own ffprobe (it is
    // well-formed post-normalize); the row's value when normalize failed —
    // guarded by existence so the saved-with-original path never spawns a
    // ffprobe that is doomed to fail on a file that cannot be there.
    let durationSeconds: number | null = null;
    if (existsSync(derivedPath)) {
      try {
        durationSeconds = await probeDurationSeconds(derivedPath);
      } catch {
        durationSeconds = null;
      }
    }
    if (durationSeconds === null && take.duration !== null) {
      durationSeconds = take.duration / 1000;
    }
    if (take.duration === null && durationSeconds !== null) {
      db.backfillTakeDuration(take.id, Math.round(durationSeconds * 1000));
    }

    // The sidecar: sha256 of the ORIGINAL (the recorded bytes' identity),
    // duration, take id, kind. "device" is absent — v1 captures no
    // per-take device descriptor (the client reports only a mime).
    const sidecar = {
      takeId: take.id,
      kind: take.kind,
      sha256: await sha256File(originalPath),
      durationSeconds,
    };
    try {
      mkdirSync(takesDir, { recursive: true });
      writeFileSync(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`);
    } catch (err) {
      log(`pipeline: take ${take.id} sidecar write failed: ${errText(err)}`);
      db.recordEvent(take.id, "failed-sidecar", errText(err));
    }
    if (existsSync(sidecarPath)) {
      try {
        await drive.copyToDrive(sidecarPath, remotePathFor(person, take, "sidecar", p));
      } catch (err) {
        log(`pipeline: take ${take.id} sidecar upload failed: ${errText(err)}`);
        db.recordEvent(take.id, "failed-sidecar", errText(err));
      }
    }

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

  /** The failed conclusion: terminal failed, the event, the failure email. */
  async function failTake(
    take: TakeRow,
    person: Person,
    eventKind: string,
    detail: string,
  ): Promise<void> {
    db.setTakeStatus(take.id, "failed");
    db.recordEvent(take.id, eventKind, detail);
    try {
      await notify.failureEmail(take, person, `${eventKind}: ${detail}`);
    } catch (err) {
      log(`pipeline: take ${take.id} failure email failed: ${errText(err)}`);
      db.recordEvent(take.id, "notify-failed", errText(err));
    }
  }

  return { processTake };
}

// ---------------------------------------------------------------------------
// The worker — the 5 s poll that backstops the onFinalize hook.
// ---------------------------------------------------------------------------

export function createPipelineWorker(deps: {
  pipeline: Pipeline;
  db: Db;
  /** Poll interval, default 5 s (the plan's number). */
  intervalMs?: number;
  /** Worker error log; defaults to console.error. */
  log?: (msg: string) => void;
}): PipelineWorker {
  const intervalMs = deps.intervalMs ?? 5_000;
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
