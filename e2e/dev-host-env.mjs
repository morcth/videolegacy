/**
 * The dev-host e2e environment (controller-verified 2026-12-13; the
 * re-creation recipe is scripts/e2e-env.sh).
 *
 * This host has no root, no system ffmpeg, and Chromium's system
 * libraries are absent — so both the browser process and ffprobe need a
 * user-level Debian-bookworm extraction at /tmp/ffapt (ffprobe/ffmpeg
 * 5.1.9-0+deb12u1, bookworm main + security — dev-host tooling only;
 * Task 13's Docker sweep owns the production ffmpeg pin). /tmp does not
 * survive container restarts: run scripts/e2e-env.sh to re-create it.
 *
 * On a normal host (Task 13's image: real ffmpeg in PATH, real fonts)
 * every helper here degrades to the system PATH and adds nothing.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

/** Where the extraction lives; hardcoded by the verified recipe. */
export const FFAPT_ROOT = "/tmp/ffapt";
/** ffprobe from the extraction (needs FFAPT_LD_LIBRARY_PATH to execute). */
export const FFAPT_BIN = `${FFAPT_ROOT}/extract/usr/bin/ffprobe`;
/** ffmpeg from the extraction (the y4m feed generator on the dev host). */
export const FFAPT_FFMPEG_BIN = `${FFAPT_ROOT}/extract/usr/bin/ffmpeg`;

/**
 * The shared-library path the extracted binaries (and Chromium) need —
 * exactly the controller-verified list, including the odd members
 * (pulseaudio, blas, atlas) that ffmpeg's dependency closure pulls in.
 */
export const FFAPT_LD_LIBRARY_PATH = [
  `${FFAPT_ROOT}/extract/usr/lib/x86_64-linux-gnu`,
  `${FFAPT_ROOT}/extract/usr/lib/x86_64-linux-gnu/blas`,
  `${FFAPT_ROOT}/extract/usr/lib/x86_64-linux-gnu/atlas`,
  `${FFAPT_ROOT}/extract/usr/lib/x86_64-linux-gnu/pulseaudio`,
  `${FFAPT_ROOT}/extract/usr/lib`,
  `${FFAPT_ROOT}/extract/lib/x86_64-linux-gnu`,
  `${FFAPT_ROOT}/extract/lib64`,
].join(":");

/** The fontconfig conf that keeps Chromium's renderer from FATALing in SkFontMgr. */
export const FFAPT_FONTCONFIG_FILE = `${FFAPT_ROOT}/fontconfig/fonts.conf`;

/** Task 10's dev-host rclone fallback (scripts/e2e-env.sh installs it there). */
export const RCLONE_DEV_FALLBACK = "/tmp/rclone/rclone";

/**
 * Resolve the rclone binary PATH-first (Task 13's image ships it), then the
 * dev-host /tmp/rclone/rclone fallback. Mirrors the server's resolution.
 *
 * @returns {string}
 */
export function rcloneBinary() {
  const onPath = spawnSync("rclone", ["version"], { stdio: "ignore" });
  if (onPath.error === undefined) {
    return "rclone";
  }
  if (existsSync(RCLONE_DEV_FALLBACK)) {
    return RCLONE_DEV_FALLBACK;
  }
  throw new Error(
    "no rclone: not on PATH and no /tmp/rclone/rclone — run scripts/e2e-env.sh to re-create the dev-host environment",
  );
}

/** Is the dev-host extraction present right now? */
export function ffaptPresent() {
  return existsSync(FFAPT_BIN);
}

/**
 * The browser-process env Chromium needs on this host — LD_LIBRARY_PATH
 * plus FONTCONFIG_FILE. `{}` on a normal host: a launch env with only
 * harmless entries is never worse than the default, and a host with real
 * fonts must NOT be pointed at this conf.
 *
 * @returns {Record<string, string>}
 */
export function devHostBrowserEnv() {
  if (!ffaptPresent()) {
    return {};
  }
  return {
    LD_LIBRARY_PATH: FFAPT_LD_LIBRARY_PATH,
    FONTCONFIG_FILE: FFAPT_FONTCONFIG_FILE,
  };
}

/**
 * Run ffprobe with the given args. Resolution order per the plan: the
 * system PATH first (Task 13's Docker image ships real ffmpeg), then the
 * dev-host extraction (which needs its LD_LIBRARY_PATH to execute). A
 * spawn failure on both paths throws with the recovery instruction.
 *
 * @param {string[]} args
 * @returns {{ status: number | null, stdout: string, stderr: string }}
 */
export function ffprobe(args) {
  let res = spawnSync("ffprobe", args, { encoding: "utf8" });
  if (res.error === undefined) {
    return res; // found on PATH — its exit code is the honest result
  }
  res = spawnSync(FFAPT_BIN, args, {
    encoding: "utf8",
    env: { ...process.env, LD_LIBRARY_PATH: FFAPT_LD_LIBRARY_PATH },
  });
  if (res.error !== undefined) {
    throw new Error(
      "no ffprobe: not on PATH and no /tmp/ffapt extraction — " +
        "run scripts/e2e-env.sh to re-create the dev-host environment",
    );
  }
  return res;
}

/**
 * Run ffmpeg with the same PATH-first → dev-host-extraction fallback as
 * ffprobe. Used by globalSetup to generate the portrait fake-camera y4m
 * feed; never depends on a repo artifact.
 *
 * @param {string[]} args
 * @returns {{ status: number | null, stdout: string, stderr: string }}
 */
export function ffmpeg(args) {
  let res = spawnSync("ffmpeg", args, { encoding: "utf8" });
  if (res.error === undefined) {
    return res; // found on PATH — its exit code is the honest result
  }
  res = spawnSync(FFAPT_FFMPEG_BIN, args, {
    encoding: "utf8",
    env: { ...process.env, LD_LIBRARY_PATH: FFAPT_LD_LIBRARY_PATH },
  });
  if (res.error !== undefined) {
    throw new Error(
      "no ffmpeg: not on PATH and no /tmp/ffapt extraction — " +
        "run scripts/e2e-env.sh to re-create the dev-host environment",
    );
  }
  return res;
}
