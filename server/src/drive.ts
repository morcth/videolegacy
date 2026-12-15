/**
 * Drive — the rclone wrapper, the §6.5 layout, verification, share links,
 * and the weekly mirror reconcile (Task 10).
 *
 * The local mirror is the second location of record (I6, §6.5):
 * `createDrive(cfg)` copies every file to BOTH the rclone remote and the
 * mirror tree under `<dataDir>/mirror/<same relative path as Drive>`. The
 * mirror copy is written after the rclone copy succeeds, atomically
 * (temp file + rename); a mirror write failure rejects the copy so the
 * pipeline records failed-upload, keeps every local byte, and retries —
 * never silently succeeding with only one location of record.
 *
 * `reconcileMirror` maps local ↔ remote through the DB's saved-take list
 * and `remotePathFor`'s expected paths — not by tree-diffing names — and
 * NEVER deletes anything anywhere (I6).
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Config } from "./config.js";
import { latestNormalizeDisposition, type Db, type Person, type TakeRow } from "./db.js";
import { isRemuxShaped, probe, type Probe } from "./media.js";

/** The Drive boundary the pipeline consumes (Tasks 9/10). */
export interface Drive {
  /** Copy a local file to the remote path verbatim. Rejects on failure. */
  copyToDrive(local: string, remote: string): Promise<void>;
  /** Verify the remote copy matches the local file (size + MD5). */
  verifyRemote(local: string, remote: string): Promise<boolean>;
  /** Create/retrieve the anyone-with-link reader URL for a remote path. */
  shareLink(remote: string): Promise<string>;
}

/** The dev-host user-level rclone install (scripts/e2e-env.sh); PATH wins. */
export const RCLONE_DEV_PATH = "/tmp/rclone/rclone";

/** Clear, grep-able marker for a remote that cannot create public links. */
export const LINK_NOT_SUPPORTED_MARKER = "not-supported-for-local-remote";

/** Plain-language missing-rclone message (boot event + spawn failures). */
export const NO_RCLONE_HINT =
  "rclone is not available — Drive uploads and share links cannot run without it. " +
  "Install rclone on PATH, set RCLONE_PATH, or on the dev host run scripts/e2e-env.sh " +
  "(production's Docker image ships rclone).";

export class RcloneError extends Error {
  readonly code: number | null;
  readonly stderr: string;
  constructor(message: string, code: number | null, stderr: string) {
    super(message);
    this.name = "RcloneError";
    this.code = code;
    this.stderr = stderr;
  }
}

/**
 * Resolve the rclone binary: an explicit path (cfg.rclonePath / RCLONE_PATH)
 * first, then PATH-first, then the dev host's /tmp/rclone/rclone fallback —
 * mirroring pipeline.ts's ffmpeg resolution.
 */
export function resolveRclonePath(explicit?: string): string {
  const configured = (explicit ?? process.env.RCLONE_PATH ?? "").trim();
  if (configured !== "") {
    return configured;
  }
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, "rclone");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep searching PATH
    }
  }
  if (existsSync(RCLONE_DEV_PATH)) {
    return RCLONE_DEV_PATH;
  }
  return "rclone"; // lets the spawn error surface the plain-language hint
}

/**
 * rclone binary presence check (boot + tests). Never throws: returns the
 * resolved binary on success or the plain-language missing message.
 */
export function checkRclone(explicit?: string): {
  available: boolean;
  binary: string | null;
  message?: string;
} {
  const binary = resolveRclonePath(explicit);
  const res = spawnSync(binary, ["version"], { encoding: "utf8" });
  if (res.error === undefined && res.status === 0) {
    return { available: true, binary };
  }
  return { available: false, binary: null, message: NO_RCLONE_HINT };
}

interface RcloneResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Generous default bound for any rclone child (30 minutes): matches the
 * ffmpeg watchdog's worst-case 60-minute-take scale, so a huge upload or
 * slow OAuth refresh can finish, while a stuck process is eventually
 * killed and releases the worker/backup path (final-review fix).
 */
export const RCLONE_TIMEOUT_MS = 30 * 60_000;

/** Spawn rclone with process.env passed through (RCLONE_* env included). */
function spawnRclone(
  args: string[],
  rclonePath?: string,
  timeoutMs: number = RCLONE_TIMEOUT_MS,
): Promise<RcloneResult> {
  const binary = resolveRclonePath(rclonePath);
  return new Promise<RcloneResult>((resolve, reject) => {
    const child = spawn(binary, args, {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finishResolve = (value: RcloneResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };
    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      reject(err);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finishReject(new RcloneError(`${NO_RCLONE_HINT} (rclone spawn: ${err.message})`, null, stderr));
    });
    child.on("close", (code) => {
      finishResolve({ code, stdout, stderr });
    });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        finishReject(
          new RcloneError(
            `rclone ${args[0] ?? ""} timed out after ${timeoutMs} ms`,
            null,
            stderr,
          ),
        );
      }, timeoutMs);
    }
  });
}

async function runRcloneOrThrow(
  args: string[],
  rclonePath?: string,
  timeoutMs?: number,
): Promise<string> {
  const res = await spawnRclone(args, rclonePath, timeoutMs);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim();
    throw new RcloneError(
      `rclone ${args[0] ?? ""} failed (exit ${res.code ?? "signal"}): ${detail}`,
      res.code,
      res.stderr,
    );
  }
  return res.stdout.trim();
}

/**
 * `rclone(args, {rclonePath?, timeoutMs?})` — child process, `RCLONE_*` env
 * passthrough, stderr captured on the rejected RcloneError for events.
 * Resolves trimmed stdout. Every spawn (incl. backupNightly) carries the
 * RCLONE_TIMEOUT_MS default bound.
 */
export async function rclone(
  args: string[],
  options: { rclonePath?: string; timeoutMs?: number } = {},
): Promise<string> {
  return runRcloneOrThrow(
    args,
    options.rclonePath ?? process.env.RCLONE_PATH,
    options.timeoutMs,
  );
}

// ---------------------------------------------------------------------------
// copy / verify / link
// ---------------------------------------------------------------------------

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function md5File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("md5");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

interface RemoteInfo {
  size: number;
  md5?: string;
  isDir: boolean;
}

/**
 * Remote file metadata via `rclone lsjson --stat --hash`: size + hashes in
 * one round-trip. Returns null for a missing remote file; throws on
 * transport/auth errors so they are not misreported as "not uploaded".
 */
async function remoteStat(remote: string, rclonePath?: string): Promise<RemoteInfo | null> {
  const res = await spawnRclone(["lsjson", "--stat", "--hash", remote], rclonePath);
  if (res.code !== 0) {
    const text = `${res.stderr}\n${res.stdout}`;
    if (res.code === 3 || /not found|doesn't exist|no such file|object not found/i.test(text)) {
      return null;
    }
    throw new RcloneError(
      `rclone lsjson failed (exit ${res.code ?? "signal"}): ${text.trim()}`,
      res.code,
      res.stderr,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error(`rclone lsjson produced unparseable output: ${res.stdout.slice(0, 200)}`);
  }
  if (Array.isArray(parsed)) {
    return null;
  }
  const info = parsed as { Size?: number; IsDir?: boolean; Hashes?: Record<string, string> };
  if (info === null || typeof info !== "object" || info.Size === undefined) {
    return null;
  }
  const hashes = info.Hashes ?? {};
  const md5Key = Object.keys(hashes).find((k) => k.toLowerCase() === "md5");
  const md5 = md5Key === undefined ? undefined : hashes[md5Key]?.toLowerCase();
  return {
    size: Number(info.Size),
    ...(md5 === undefined ? {} : { md5 }),
    isDir: info.IsDir === true,
  };
}

/**
 * Verify a local file against its remote copy with rclone check's
 * size + MD5 semantics. `rclone check` is directory-based and applies one
 * include pattern to both trees, which cannot pair the pipeline's local
 * `takes/<takeId>.mp4` with its Drive name `... — video.mp4`; so the same
 * size + MD5 comparison is done against the remote's own metadata
 * (Drive computes MD5 on upload) — the controller's sanctioned hashsum
 * comparison for single-file verification.
 */
async function verifyRemoteWith(local: string, remote: string, rclonePath?: string): Promise<boolean> {
  const localStat = statSync(local);
  if (!localStat.isFile()) {
    return false;
  }
  const info = await remoteStat(remote, rclonePath);
  if (info === null || info.isDir) {
    return false;
  }
  if (info.size !== localStat.size) {
    return false;
  }
  if (info.md5 === undefined) {
    return false;
  }
  const localMd5 = await md5File(local);
  return info.md5 === localMd5;
}

/**
 * Mirror temp files older than this are crash leftovers eligible for
 * reclamation; 10 minutes is far beyond any live copy→rename window
 * (seconds in practice) yet bounded, so a concurrent writer's in-flight
 * `.tmp-*` file is never swept.
 */
export const MIRROR_TMP_STALE_MS = 10 * 60_000;

/**
 * Reclaim crash-leftover mirror temp files in one destination directory:
 * only regular files whose name contains our `.tmp-` marker AND whose
 * mtime is older than `staleAfterMs` are removed (best-effort; non-tmp
 * files and fresh/live temps are never touched — the never-delete rule).
 */
function sweepStaleMirrorTemps(dir: string, staleAfterMs: number = MIRROR_TMP_STALE_MS): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - staleAfterMs;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.includes(".tmp-")) {
      continue;
    }
    const full = join(dir, entry.name);
    try {
      if (statSync(full).mtimeMs >= cutoff) {
        continue; // fresh — possibly another writer's live temp
      }
      rmSync(full, { force: true });
    } catch {
      // best-effort; a leftover temp never fails the real write
    }
  }
}

/** Atomically place the mirror copy: temp file in the same dir, then rename. */
function writeMirrorCopy(local: string, dest: string): void {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    const dir = dirname(dest);
    mkdirSync(dir, { recursive: true });
    // Sweep stale siblings before creating this write's temp file (a crash
    // mid-copy leaves `.tmp-*` files behind; the next write to the
    // directory reclaims them, so they cannot grow without bound).
    sweepStaleMirrorTemps(dir);
    copyFileSync(local, tmp);
    renameSync(tmp, dest);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best-effort temp cleanup; the error below is the signal
    }
    throw new Error(`mirror write failed for ${dest}: ${errText(err)}`, { cause: err });
  }
}

async function copyInternal(
  local: string,
  remoteSpec: string,
  mirrorFile: string | undefined,
  rclonePath?: string,
): Promise<void> {
  // copyto places the bytes at the exact remote file path (plain `copy`
  // treats the destination as a directory and would create a folder named
  // after the filename). The pinned politeness flags ride along.
  await runRcloneOrThrow(
    ["copyto", local, remoteSpec, "--transfers", "1", "--drive-chunk-size", "8M"],
    rclonePath,
  );
  if (mirrorFile !== undefined) {
    writeMirrorCopy(local, mirrorFile);
  }
}

/** Copy a local file to an rclone remote spec (`<remote>:<path>`). */
export async function copyToDrive(local: string, remote: string): Promise<void> {
  await copyInternal(local, remote, undefined, process.env.RCLONE_PATH);
}

/** Verify a local file against its remote copy (size + MD5). */
export async function verifyRemote(local: string, remote: string): Promise<boolean> {
  return verifyRemoteWith(local, remote, process.env.RCLONE_PATH);
}

async function shareLinkWith(remote: string, rclonePath?: string): Promise<string> {
  try {
    const out = await runRcloneOrThrow(["link", remote], rclonePath);
    const lines = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const url = lines.length > 0 ? lines[lines.length - 1] : "";
    if (url === "") {
      throw new Error("rclone link returned no URL");
    }
    return url;
  } catch (err) {
    const text = err instanceof RcloneError ? `${err.message}\n${err.stderr}` : errText(err);
    if (/doesn['’]?t support public links|does not support public links|not support public links/i.test(text)) {
      throw new Error(
        `${LINK_NOT_SUPPORTED_MARKER}: remote does not support public links (${text.trim()})`,
        { cause: err },
      );
    }
    throw err;
  }
}

/** Create/retrieve the anyone-with-link reader URL for a remote spec. */
export async function shareLink(remote: string): Promise<string> {
  return shareLinkWith(remote, process.env.RCLONE_PATH);
}

// ---------------------------------------------------------------------------
// createDrive — the pipeline's Drive boundary, wired to cfg + the mirror.
// ---------------------------------------------------------------------------

/** The local mirror root for a dataDir: `<dataDir>/mirror`. */
export function mirrorRootFor(dataDir: string): string {
  return join(dataDir, "mirror");
}

/**
 * Validate a person's name as a single safe path component for the Drive
 * layout and local mirror (final-review fix): no `/` or `\`, no NUL or
 * control characters, not `.`/`..`, and no leading/trailing dot. Throws on
 * unsafe input — the admin add-person route validates first with honest
 * copy; this is the defence-in-depth check for every path builder.
 */
export function assertSafePersonName(name: string): void {
  const unsafe =
    name.trim() === "" ||
    name.startsWith(".") ||
    name.endsWith(".") ||
    /[/\\\u0000-\u001f\u007f]/.test(name);
  if (unsafe) {
    throw new Error(
      `unsafe person name ${JSON.stringify(name)}: a name cannot contain slashes or control characters, or start or end with a dot`,
    );
  }
}

/** True when `name` passes the single-component path-safety rule. */
export function isSafePersonName(name: string): boolean {
  try {
    assertSafePersonName(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Contained mirror path: resolve `rel` under `mirrorRoot` and assert the
 * result stays strictly inside the mirror root (defence-in-depth for both
 * copy writes and the reconcile walk). Throws on any escape attempt.
 */
export function mirrorPathFor(mirrorRoot: string, rel: string): string {
  const root = resolve(mirrorRoot);
  const target = resolve(root, rel.replace(/^\/+/, ""));
  if (!target.startsWith(root + sep)) {
    throw new Error(`unsafe mirror path ${JSON.stringify(rel)}: escapes mirror root ${root}`);
  }
  return target;
}

/**
 * The real Drive implementation the pipeline receives (index.ts wires it).
 * The pipeline passes layout-relative paths (`Family Stories/...`);
 * `createDrive` prefixes the configured rclone remote and mirrors every
 * copied file under `<dataDir>/mirror/...` with the same relative path.
 */
export function createDrive(cfg: Config): Drive {
  const prefix = cfg.rcloneRemote.endsWith(":") ? cfg.rcloneRemote : `${cfg.rcloneRemote}:`;
  const mirrorRoot = mirrorRootFor(cfg.dataDir);
  const toSpec = (remote: string): string => `${prefix}${remote.replace(/^\/+/, "")}`;
  const toMirror = (remote: string): string => mirrorPathFor(mirrorRoot, remote);
  return {
    async copyToDrive(local, remote) {
      await copyInternal(local, toSpec(remote), toMirror(remote), cfg.rclonePath);
    },
    async verifyRemote(local, remote) {
      return verifyRemoteWith(local, toSpec(remote), cfg.rclonePath);
    },
    async shareLink(remote) {
      return shareLinkWith(toSpec(remote), cfg.rclonePath);
    },
  };
}

// ---------------------------------------------------------------------------
// The Drive layout (spec §6.5) — pure, shared with the pipeline.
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
 * take's start time in UTC (started_at is UTC).
 *
 * Collision handling (same person, same minute — plan-assigned): the
 * optional `collision` index is 0 for the spec name, 1 for `-2`, 2 for
 * `-3`, … inserted on the base name before the extension and consistent
 * across archive/original/sidecar; the pipeline derives it deterministically
 * from the DB's take list for that person+minute.
 */
export function remotePathFor(
  person: Person | string,
  take: TakeRow,
  variant: "archive" | "original" | "sidecar",
  p: Probe,
  collision = 0,
): string {
  const name = typeof person === "string" ? person : person.name;
  assertSafePersonName(name);
  const kind = take.kind === "voice" ? "voice" : "video";
  const stamp = driveStamp(take.started_at);
  const year = stamp.slice(0, 4);
  const suffix = collision > 0 ? `-${collision + 1}` : "";
  const reencoded = !isRemuxShaped(kind, p);
  if (variant === "original" && reencoded) {
    return `Family Stories/${name}/${year}/originals/${stamp} — ${kind}${suffix}.${originalExtension(p, kind)}`;
  }
  const ext = variant === "sidecar" ? "json" : kind === "voice" ? "m4a" : "mp4";
  return `Family Stories/${name}/${year}/${stamp} — ${kind}${suffix}.${ext}`;
}

// ---------------------------------------------------------------------------
// reconcileMirror — weekly DB-mapped drift check. Deletes nothing, ever.
// ---------------------------------------------------------------------------

export interface ReconcileOptions {
  db: Db;
  /** Take staging root (for probing the local original to know originals/ layout). */
  dataDir: string;
  /** The local mirror root (same relative tree as Drive). */
  mirrorRoot: string;
  /** The rclone root spec corresponding to mirrorRoot (e.g. "test:" or "gdrive:"). */
  remoteRoot: string;
  rclonePath?: string;
}

export interface ReconcileResult {
  missingRemote: string[];
  missingLocal: string[];
  drift: string[];
}

function joinRemote(root: string, rel: string): string {
  const cleanRel = rel.replace(/^\/+/, "");
  if (root.endsWith(":")) return `${root}${cleanRel}`;
  if (root.endsWith("/")) return `${root}${cleanRel}`;
  return `${root}/${cleanRel}`;
}

/**
 * Compare the local mirror with the remote for every saved take, using the
 * DB's take list and `remotePathFor`'s expected paths (never tree-diffing
 * names). Missing/drift findings are recorded as per-take events for the
 * digest (Task 11) and returned. This function only READS: it never
 * deletes, rewrites, or restores anything anywhere (I6).
 */
export async function reconcileMirror(opts: ReconcileOptions): Promise<ReconcileResult> {
  const result: ReconcileResult = { missingRemote: [], missingLocal: [], drift: [] };
  const takesDir = join(opts.dataDir, "takes");
  // Saved takes plus failed-share takes (bytes verified + mirrored, only the
  // link failed); failed-upload and other failed takes stay excluded.
  const reconcileTakes = opts.db.listMirrorReconcileTakes();

  for (const take of reconcileTakes) {
    const person = opts.db.getPerson(take.person_id);
    if (person === undefined) {
      continue;
    }
    const originalLocal = join(takesDir, take.id);
    let p: Probe;
    try {
      p = await probe(originalLocal);
    } catch (err) {
      // The local original is the probe truth; without it the expected
      // originals/ layout cannot be computed. Record the anomaly, change nothing.
      opts.db.recordEvent(take.id, "mirror-unprobeable", errText(err));
      continue;
    }
    const kind = take.kind === "voice" ? "voice" : "video";
    const collision = opts.db.driveCollisionIndex(take);
    const events = opts.db.eventsForTake(take.id);
    // Latest normalize disposition, not "ever failed": a healthy take
    // ("none"/never failed normalize or "succeeded") expects the archive.
    // Any `normalize-retry-share-failed` marker also proves a retry attempt
    // completed upload+verify before the share step, so the derived archive
    // is expected even when the disposition is failed/exhausted (including
    // exhausted-by-share-failures). A failure/exhausted disposition with NO
    // share-failure markers (first-pipeline failure, or retries that only
    // failed at normalize) keeps the archive omitted as before.
    const normalizeDisposition = latestNormalizeDisposition(events).disposition;
    const uploadedArchiveMarker = events.some(
      (e) => e.kind === "normalize-retry-share-failed",
    );
    const normalizeFailed =
      (normalizeDisposition === "failed" || normalizeDisposition === "exhausted") &&
      !uploadedArchiveMarker;
    const reencoded = !isRemuxShaped(kind, p);

    const expected = new Map<string, string>(); // relative path -> what it is
    if (reencoded) {
      expected.set(remotePathFor(person, take, "original", p, collision), "original");
      if (!normalizeFailed) {
        expected.set(remotePathFor(person, take, "archive", p, collision), "archive");
      }
    } else {
      expected.set(remotePathFor(person, take, "archive", p, collision), "archive");
    }
    expected.set(remotePathFor(person, take, "sidecar", p, collision), "sidecar");

    for (const rel of expected.keys()) {
      const localPath = mirrorPathFor(opts.mirrorRoot, rel);
      const remoteSpec = joinRemote(opts.remoteRoot, rel);
      const localExists = existsSync(localPath);
      let remoteInfo: RemoteInfo | null;
      try {
        remoteInfo = await remoteStat(remoteSpec, opts.rclonePath);
      } catch (err) {
        // Transport/auth error on one file: surface it (never silently pass)
        // and do not touch anything.
        result.drift.push(rel);
        opts.db.recordEvent(take.id, "mirror-check-failed", `${rel}: ${errText(err)}`);
        continue;
      }
      if (localExists && remoteInfo === null) {
        result.missingRemote.push(rel);
        opts.db.recordEvent(take.id, "mirror-missing-remote", rel);
        continue;
      }
      if (!localExists && remoteInfo !== null) {
        result.missingLocal.push(rel);
        opts.db.recordEvent(take.id, "mirror-missing-local", rel);
        continue;
      }
      if (!localExists && remoteInfo === null) {
        result.missingLocal.push(rel);
        result.missingRemote.push(rel);
        opts.db.recordEvent(take.id, "mirror-missing-local", rel);
        opts.db.recordEvent(take.id, "mirror-missing-remote", rel);
        continue;
      }
      // Both exist: size then MD5.
      if (remoteInfo === null || remoteInfo.isDir) {
        result.drift.push(rel);
        opts.db.recordEvent(take.id, "mirror-drift", rel);
        continue;
      }
      let localSize: number;
      let localMd5: string;
      try {
        localSize = statSync(localPath).size;
        localMd5 = await md5File(localPath);
      } catch (err) {
        // Same per-file guard as the remote branch: record and continue the
        // walk (one vanishing/unreadable mirror file never aborts the sweep).
        result.drift.push(rel);
        opts.db.recordEvent(take.id, "mirror-check-failed", `${rel}: ${errText(err)}`);
        continue;
      }
      if (remoteInfo.size !== localSize || remoteInfo.md5 === undefined || remoteInfo.md5 !== localMd5) {
        result.drift.push(rel);
        opts.db.recordEvent(take.id, "mirror-drift", rel);
      }
    }
  }
  return result;
}
