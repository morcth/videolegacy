/**
 * Media probing and ffmpeg/ffprobe binary resolution (Task 10 extraction
 * from pipeline.ts — drive.ts's reconcile needs `probe`/`isRemuxShaped` to
 * compute expected Drive paths without importing the pipeline, which would
 * be a module cycle). pipeline.ts re-exports these names unchanged.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** What ffprobe says about a take file — the server's only truth (spec §6.3). */
export interface Probe {
  container: "mp4" | "webm" | "other";
  vcodec: string;
  acodec: string;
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

export const NO_FFMPEG_HINT =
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
export async function probeDurationSeconds(file: string): Promise<number | null> {
  const json = await runFfprobeJson(["-v", "error", "-show_entries", "format=duration", "-of", "json", file]);
  const raw = json.format?.duration;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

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
