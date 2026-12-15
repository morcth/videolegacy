import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { generateTakeId } from "../src/tokens.js";
import { openDb, type Db, type EventRow, type Person, type TakeRow } from "../src/db.js";
import { LINK_NOT_SUPPORTED_MARKER } from "../src/drive.js";
import {
  MAX_NORMALIZE_RETRIES,
  MAX_SIDECAR_RETRIES,
  buildNormalizeArgs,
  createPipeline,
  createPipelineWorker,
  isRemuxShaped,
  mediaSpawnEnv,
  probe,
  remotePathFor,
  type Drive,
  type Notify,
  type Pipeline,
  type Probe,
} from "../src/pipeline.js";

/**
 * The Task-9 pipeline against REAL ffmpeg/ffprobe: probe → upload original
 * FIRST (I4) → remux-or-transcode (the branch keyed on ffprobe's CODECS,
 * never the container — the pilot's VP9-in-MP4 proof) → derived upload →
 * share link → saved. Drive and notify are injected fakes (Tasks 10/11
 * wire the real ones); the default boundaries' honesty is pinned too.
 *
 * Fixtures are generated once via lavfi into server/test/fixtures/
 * (gitignored) with the product's own ffmpeg resolution — the dev host's
 * /tmp/ffapt extraction or the system PATH (Task 13's image). A stale or
 * corrupt cached fixture fails loudly in the probe-based tests below:
 * delete the directory and re-run to regenerate.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const fixturesDir = join(repoRoot, "server/test/fixtures");

/** Deterministic started_at → the Drive-layout stamp "2026-12-13 1420". */
const STARTED_AT = "2026-12-13T14:20:33.000Z";
const STARTED_AT_LATER = "2026-12-13T14:21:07.000Z";

// The pinned arg lists (the plan's exact contract — the assertion IS the
// remux-never-reencode rule).
const remuxArgs = (i: string, o: string): string[] => ["-i", i, "-c", "copy", "-movflags", "+faststart", o];
const videoArgs = (i: string, o: string): string[] => [
  "-i", i, "-c:v", "libx264", "-preset", "veryfast", "-b:v", "1500k",
  "-c:a", "aac", "-b:a", "96k", "-threads", "2", "-movflags", "+faststart", o,
];
const voiceArgs = (i: string, o: string): string[] => [
  "-i", i, "-c:a", "aac", "-b:a", "96k", "-threads", "2", "-movflags", "+faststart", o,
];

interface DriveCall {
  method: "copyToDrive" | "verifyRemote" | "shareLink";
  local?: string;
  remote?: string;
  /** existsSync of each watched path at call time — the I4 order witness. */
  watchState: boolean[];
}

/** A test-controlled one-shot latch — holds the pipeline mid-flight. */
class Gate {
  private openNow!: () => void;
  private readonly closed: Promise<void>;
  constructor() {
    this.closed = new Promise<void>((resolve) => {
      this.openNow = resolve;
    });
  }
  wait(): Promise<void> {
    return this.closed;
  }
  open(): void {
    this.openNow();
  }
}

interface FakeDriveOpts {
  /** Paths whose existence is recorded at every drive call (order witnesses). */
  watchPaths?: string[];
  /** Blocks every copyToDrive until opened (concurrency tests). */
  gate?: Gate;
}

function makeFakeDrive(opts: FakeDriveOpts = {}): { calls: DriveCall[]; drive: Drive } {
  const calls: DriveCall[] = [];
  const watch = opts.watchPaths ?? [];
  const drive: Drive = {
    async copyToDrive(local: string, remote: string): Promise<void> {
      if (opts.gate !== undefined) {
        await opts.gate.wait();
      }
      calls.push({ method: "copyToDrive", local, remote, watchState: watch.map((p) => existsSync(p)) });
    },
    async verifyRemote(local: string, remote: string): Promise<boolean> {
      calls.push({ method: "verifyRemote", local, remote, watchState: watch.map((p) => existsSync(p)) });
      return true;
    },
    async shareLink(remote: string): Promise<string> {
      calls.push({ method: "shareLink", remote, watchState: watch.map((p) => existsSync(p)) });
      return `https://drive.example/${encodeURIComponent(remote)}`;
    },
  };
  return { calls, drive };
}

function makeFakeNotify(): {
  arrivals: Array<{ take: TakeRow; person: Person }>;
  failures: Array<{ take: TakeRow; person: Person; reason: string }>;
  notify: Notify;
} {
  const arrivals: Array<{ take: TakeRow; person: Person }> = [];
  const failures: Array<{ take: TakeRow; person: Person; reason: string }> = [];
  const notify: Notify = {
    async arrivalEmail(take, person) {
      arrivals.push({ take, person });
    },
    async failureEmail(take, person, reason) {
      failures.push({ take, person, reason });
    },
  };
  return { arrivals, failures, notify };
}

interface Env {
  dir: string;
  db: Db;
  person: Person;
  seedTake: (opts: {
    kind: "video" | "voice";
    file?: string;
    bytes?: number;
    startedAt?: string;
    status?: string;
    watchUrl?: string | null;
    device?: string | null;
  }) => string;
}

async function withEnv(fn: (env: Env) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-pipeline-"));
  const takesDir = join(dir, "takes");
  mkdirSync(takesDir, { recursive: true });
  const db = openDb(join(dir, "test.db"), "http://localhost:9999");
  const person = db.createPerson("Mom");
  const seedTake = (so: {
    kind: "video" | "voice";
    file?: string;
    bytes?: number;
    startedAt?: string;
    status?: string;
    watchUrl?: string | null;
    device?: string | null;
  }): string => {
    const id = generateTakeId();
    db.insertTake({
      id,
      personId: person.id,
      kind: so.kind,
      status: so.status ?? "finalizing",
      startedAt: so.startedAt ?? STARTED_AT,
      lastSeenAt: so.startedAt ?? STARTED_AT,
      ...(so.watchUrl === undefined ? {} : { watchUrl: so.watchUrl }),
      ...(so.device === undefined ? {} : { device: so.device }),
    });
    if (so.file !== undefined) {
      copyFileSync(so.file, join(takesDir, id));
    } else if (so.bytes !== undefined) {
      writeFileSync(join(takesDir, id), Buffer.alloc(so.bytes));
    }
    return id;
  };
  try {
    await fn({ dir, db, person, seedTake });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256Hex(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Top-level MP4 atom order (size/type pairs) — the faststart assertion's
 * method: +faststart moves `moov` ahead of `mdat`, and reading the atom
 * order directly is the honest witness (ffprobe has no flag for it).
 */
function mp4AtomOrder(file: string): string[] {
  const fd = openSync(file, "r");
  try {
    const order: string[] = [];
    const head = Buffer.alloc(8);
    let off = 0;
    for (;;) {
      const n = readSync(fd, head, 0, 8, off);
      if (n < 8) break;
      const size = head.readUInt32BE(0);
      const type = head.toString("latin1", 4, 8);
      order.push(type);
      if (size < 8) break;
      off += size;
    }
    return order;
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Fixtures — generated once, gitignored, with the product's ffmpeg resolution.
// ---------------------------------------------------------------------------

function generateFixtures(): void {
  mkdirSync(fixturesDir, { recursive: true });
  const run = (args: string[]): void => {
    const res = spawnSync("ffmpeg", ["-y", "-v", "error", ...args], {
      encoding: "utf8",
      env: mediaSpawnEnv(),
    });
    if (res.error !== undefined || res.status !== 0) {
      throw new Error(
        `fixture ffmpeg failed (exit ${res.status ?? "spawn-error"}): ${res.stderr || String(res.error)}`,
      );
    }
  };
  const fixture = (name: string): string => join(fixturesDir, name);
  const lavfiVideo = [
    "-f", "lavfi", "-i", "testsrc=duration=2:size=640x360:rate=30",
    "-f", "lavfi", "-i", "sine=440:duration=2",
  ];
  if (!existsSync(fixture("video-mp4.mp4"))) {
    run([...lavfiVideo, "-c:v", "libx264", "-c:a", "aac", fixture("video-mp4.mp4")]);
  }
  if (!existsSync(fixture("video-webm.webm"))) {
    run([...lavfiVideo, "-c:v", "libvpx", "-c:a", "libopus", fixture("video-webm.webm")]);
  }
  // The pilot's proof (desktop Chrome's fallback rung): VP9+Opus muxed in an
  // MP4 container — a remux-on-container branch would ship an unplayable file.
  if (!existsSync(fixture("video-vp9-mp4.mp4"))) {
    run([...lavfiVideo, "-c:v", "libvpx-vp9", "-c:a", "libopus", "-strict", "-2", fixture("video-vp9-mp4.mp4")]);
  }
  if (!existsSync(fixture("voice-m4a.m4a"))) {
    run(["-f", "lavfi", "-i", "sine=440:duration=2", "-c:a", "aac", fixture("voice-m4a.m4a")]);
  }
  if (!existsSync(fixture("voice-webm.webm"))) {
    run(["-f", "lavfi", "-i", "sine=440:duration=2", "-c:a", "libopus", fixture("voice-webm.webm")]);
  }
  // The bad fixture: a real take shape the pinned transcode args cannot
  // process — odd dimensions (x264 requires even width/height). ffprobe
  // reads it fine (vp8+opus webm), so the pipeline reaches normalize and
  // the REAL ffmpeg run fails with exit 1: "width not divisible by 2".
  if (!existsSync(fixture("bad-odd.webm"))) {
    run([
      "-f", "lavfi", "-i", "testsrc=duration=2:size=641x361:rate=30",
      "-f", "lavfi", "-i", "sine=440:duration=2",
      "-c:v", "libvpx", "-c:a", "libopus", fixture("bad-odd.webm"),
    ]);
  }
}

generateFixtures();

const MP4_FIXTURE = join(fixturesDir, "video-mp4.mp4");
const WEBM_FIXTURE = join(fixturesDir, "video-webm.webm");
const VP9_MP4_FIXTURE = join(fixturesDir, "video-vp9-mp4.mp4");
const VOICE_M4A_FIXTURE = join(fixturesDir, "voice-m4a.m4a");
const VOICE_WEBM_FIXTURE = join(fixturesDir, "voice-webm.webm");
const BAD_ODD_FIXTURE = join(fixturesDir, "bad-odd.webm");

// ---------------------------------------------------------------------------
// probe + buildNormalizeArgs — the pure, pinned contract.
// ---------------------------------------------------------------------------

test("probe reads the fixtures' real codecs (server truth, never the client mime)", async () => {
  const mp4 = await probe(MP4_FIXTURE);
  assert.deepEqual(mp4, { container: "mp4", vcodec: "h264", acodec: "aac" });
  const webm = await probe(WEBM_FIXTURE);
  assert.deepEqual(webm, { container: "webm", vcodec: "vp8", acodec: "opus" });
  const vp9mp4 = await probe(VP9_MP4_FIXTURE);
  assert.deepEqual(vp9mp4, { container: "mp4", vcodec: "vp9", acodec: "opus" });
  const voiceM4a = await probe(VOICE_M4A_FIXTURE);
  assert.deepEqual(voiceM4a, { container: "mp4", vcodec: "", acodec: "aac" });
  const voiceWebm = await probe(VOICE_WEBM_FIXTURE);
  assert.deepEqual(voiceWebm, { container: "webm", vcodec: "", acodec: "opus" });
});

test("buildNormalizeArgs: the mp4 fixture's probe → the exact remux args (never re-encode)", async () => {
  const p = await probe(MP4_FIXTURE);
  assert.deepEqual(buildNormalizeArgs("IN", "OUT", "video", p), remuxArgs("IN", "OUT"));
});

test("buildNormalizeArgs: the webm fixture's probe → the exact x264 transcode args", async () => {
  const p = await probe(WEBM_FIXTURE);
  assert.deepEqual(buildNormalizeArgs("IN", "OUT", "video", p), videoArgs("IN", "OUT"));
});

test("buildNormalizeArgs: the VP9-in-MP4 fixture (the pilot's proof) → transcode — the branch keys on codecs, never the container", async () => {
  const p = await probe(VP9_MP4_FIXTURE);
  assert.deepEqual(buildNormalizeArgs("IN", "OUT", "video", p), videoArgs("IN", "OUT"));
});

test("buildNormalizeArgs: voice variants — m4a/AAC remuxes, webm/Opus takes the audio-only args", async () => {
  const m4a = await probe(VOICE_M4A_FIXTURE);
  assert.deepEqual(buildNormalizeArgs("IN", "OUT", "voice", m4a), remuxArgs("IN", "OUT"));
  const webm = await probe(VOICE_WEBM_FIXTURE);
  assert.deepEqual(buildNormalizeArgs("IN", "OUT", "voice", webm), voiceArgs("IN", "OUT"));
});

test("buildNormalizeArgs: synthetic codec shapes pin the branch rule itself", () => {
  // h264+AAC in mp4 remuxes; anything else transcodes — codec, not container.
  assert.equal(isRemuxShaped("video", { container: "mp4", vcodec: "h264", acodec: "aac" }), true);
  assert.equal(isRemuxShaped("video", { container: "mp4", vcodec: "vp9", acodec: "opus" }), false);
  assert.equal(isRemuxShaped("video", { container: "mp4", vcodec: "h264", acodec: "opus" }), false);
  assert.equal(isRemuxShaped("video", { container: "webm", vcodec: "h264", acodec: "aac" }), false);
  assert.equal(isRemuxShaped("video", { container: "other", vcodec: "h264", acodec: "aac" }), false);
  // voice remuxes only as audio-only AAC in the mp4 family.
  assert.equal(isRemuxShaped("voice", { container: "mp4", vcodec: "", acodec: "aac" }), true);
  assert.equal(isRemuxShaped("voice", { container: "webm", vcodec: "", acodec: "opus" }), false);
  // a voice-labeled take that somehow carries video still gets the bounded
  // video args; a video-labeled take with no video gets the audio-only args.
  const voiceWithVideo: Probe = { container: "webm", vcodec: "h264", acodec: "opus" };
  assert.deepEqual(buildNormalizeArgs("IN", "OUT", "voice", voiceWithVideo), videoArgs("IN", "OUT"));
  const videoWithNoVideo: Probe = { container: "webm", vcodec: "", acodec: "opus" };
  assert.deepEqual(buildNormalizeArgs("IN", "OUT", "video", videoWithNoVideo), voiceArgs("IN", "OUT"));
});

// ---------------------------------------------------------------------------
// remotePathFor — the Drive layout (spec §6.5).
// ---------------------------------------------------------------------------

const layoutPerson: Person = { id: 1, name: "Mom", slug: "mom", revoked: false };

function layoutTake(kind: string, startedAt: string): TakeRow {
  return {
    id: "takeid000000000",
    person_id: 1,
    kind,
    status: "finalizing",
    started_at: startedAt,
    bytes: 1024,
    mime: null,
    watch_url: null,
    last_seen_at: startedAt,
    duration: null,
    device: null,
  };
}

const REMUX_SHAPED: Probe = { container: "mp4", vcodec: "h264", acodec: "aac" };
const TRANSCODE_SHAPED: Probe = { container: "webm", vcodec: "vp8", acodec: "opus" };
const VOICE_REMUX_SHAPED: Probe = { container: "mp4", vcodec: "", acodec: "aac" };

test("remotePathFor rejects unsafe person-name path components (path traversal defence)", () => {
  const video = layoutTake("video", STARTED_AT);
  for (const name of ["../evil", "a/b", "a\\b", "..", ".", ".hidden", "trailing.", "bad\u0000name", "bad\nname", ""]) {
    assert.throws(
      () => remotePathFor({ ...layoutPerson, name }, video, "archive", REMUX_SHAPED),
      /person name|name/i,
      `unsafe person name ${JSON.stringify(name)} must be rejected`,
    );
  }
  // ordinary names with spaces/apostrophes still work
  assert.match(
    remotePathFor({ ...layoutPerson, name: "Grandma Rose O'Neil" }, video, "archive", REMUX_SHAPED),
    /^Family Stories\/Grandma Rose O'Neil\//,
  );
});

test("remotePathFor: the spec's Drive layout — person/year/stamp — label, originals/ only for re-encodes", () => {
  const video = layoutTake("video", STARTED_AT);
  // MP4-native: the original IS the take file — one archive path, no originals/ copy.
  assert.equal(
    remotePathFor(layoutPerson, video, "archive", REMUX_SHAPED),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );
  assert.equal(
    remotePathFor(layoutPerson, video, "original", REMUX_SHAPED),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );
  assert.equal(
    remotePathFor(layoutPerson, video, "sidecar", REMUX_SHAPED),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.json",
  );
  // Re-encoded: the verbatim original lands in originals/, the derived is the archive.
  assert.equal(
    remotePathFor(layoutPerson, video, "archive", TRANSCODE_SHAPED),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );
  assert.equal(
    remotePathFor(layoutPerson, video, "original", TRANSCODE_SHAPED),
    "Family Stories/Mom/2026/originals/2026-12-13 1420 — video.webm",
  );
  // Voice: .m4a archive, .webm original when transcoded.
  const voice = layoutTake("voice", STARTED_AT);
  assert.equal(
    remotePathFor(layoutPerson, voice, "archive", VOICE_REMUX_SHAPED),
    "Family Stories/Mom/2026/2026-12-13 1420 — voice.m4a",
  );
  assert.equal(
    remotePathFor(layoutPerson, voice, "original", VOICE_REMUX_SHAPED),
    "Family Stories/Mom/2026/2026-12-13 1420 — voice.m4a",
  );
  assert.equal(
    remotePathFor(layoutPerson, voice, "sidecar", VOICE_REMUX_SHAPED),
    "Family Stories/Mom/2026/2026-12-13 1420 — voice.json",
  );
  const voiceWebm: Probe = { container: "webm", vcodec: "", acodec: "opus" };
  assert.equal(
    remotePathFor(layoutPerson, voice, "original", voiceWebm),
    "Family Stories/Mom/2026/originals/2026-12-13 1420 — voice.webm",
  );
});

// ---------------------------------------------------------------------------
// processTake — the full paths, real ffmpeg, injected drive/notify.
// ---------------------------------------------------------------------------

test("processTake on the mp4 fixture: saved, faststart remux, I4 original-first, sidecar, watch url, arrival email", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE, device: "Linux x86_64 · Chrome" });
    const originalPath = join(env.dir, "takes", id);
    const derivedPath = `${originalPath}.mp4`;
    const sidecarPath = `${originalPath}.json`;
    const { calls, drive } = makeFakeDrive({ watchPaths: [derivedPath] });
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    await pipeline.processTake(id);

    // status reaches saved and the share link is the watch url
    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "saved");
    assert.equal(
      row.watch_url,
      `https://drive.example/${encodeURIComponent("Family Stories/Mom/2026/2026-12-13 1420 — video.mp4")}`,
    );

    // the output is a real faststart remux: moov BEFORE mdat (the input had
    // mdat before moov — the remux is the whole point) and identical codecs
    const inputOrder = mp4AtomOrder(originalPath);
    assert.ok(
      inputOrder.indexOf("mdat") < inputOrder.indexOf("moov"),
      "fixture must be live-written (mdat first)",
    );
    const outputOrder = mp4AtomOrder(derivedPath);
    assert.ok(
      outputOrder.indexOf("moov") < outputOrder.indexOf("mdat"),
      "faststart: moov must precede mdat",
    );
    const inputProbe = await probe(originalPath);
    const outputProbe = await probe(derivedPath);
    assert.equal(outputProbe.vcodec, inputProbe.vcodec);
    assert.equal(outputProbe.acodec, inputProbe.acodec);

    // I4: the original reached Drive BEFORE normalize ran — the first drive
    // call is the original's copyToDrive, and at that moment the derived
    // file did not exist (no normalize output had been produced yet).
    assert.equal(calls[0].method, "copyToDrive");
    assert.equal(calls[0].local, originalPath);
    assert.equal(calls[0].remote, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4");
    assert.equal(
      calls[0].watchState[0],
      false,
      "I4: the original uploads before any normalize output exists",
    );
    // ...and the derived upload came after normalize produced it
    const derivedCopy = calls.find((c) => c.method === "copyToDrive" && c.local === derivedPath);
    assert.ok(derivedCopy !== undefined, "the derived archive copy is uploaded");
    assert.equal(
      derivedCopy.watchState[0],
      true,
      "the derived exists when it uploads (normalize ran first)",
    );
    // MP4-native: the original is the take file itself — same remote path
    assert.equal(derivedCopy.remote, calls[0].remote);
    // the share link is for the archive copy
    const share = calls.find((c) => c.method === "shareLink");
    assert.ok(share !== undefined);
    assert.equal(share.remote, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4");

    // never deletes (I3/I6): original AND derived both remain locally
    assert.ok(existsSync(originalPath));
    assert.ok(existsSync(derivedPath));

    // the sidecar lands alongside the archive copy, with pinned contents
    assert.ok(existsSync(sidecarPath));
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
    assert.equal(sidecar.takeId, id);
    assert.equal(sidecar.kind, "video");
    assert.equal(sidecar.sha256, sha256Hex(originalPath));
    assert.equal(sidecar.device, "Linux x86_64 · Chrome", "sidecar carries the spec's device field");
    assert.ok(
      typeof sidecar.duration === "number" &&
        sidecar.duration >= 1.5 && sidecar.duration <= 2.5,
      `sidecar duration out of range: ${String(sidecar.duration)}`,
    );
    assert.ok(!("durationSeconds" in sidecar), "sidecar uses the spec's duration name");
    const sidecarCopy = calls.find((c) => c.method === "copyToDrive" && c.local === sidecarPath);
    assert.ok(sidecarCopy !== undefined, "the sidecar is copied to Drive");

    // duration backfilled from ffprobe (backstopped takes have none)
    assert.ok(row.duration !== null && row.duration >= 1500 && row.duration <= 2500);

    // the arrival email fires once, with the take and the person
    assert.equal(arrivals.length, 1);
    assert.equal(arrivals[0].take.id, id);
    assert.equal(arrivals[0].person.id, env.person.id);
    assert.equal(failures.length, 0);
  });
});

test("processTake on the webm fixture: the transcode branch end-to-end — h264/aac output, original in originals/", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: WEBM_FIXTURE });
    const originalPath = join(env.dir, "takes", id);
    const derivedPath = `${originalPath}.mp4`;
    const { calls, drive } = makeFakeDrive();
    const { arrivals, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    await pipeline.processTake(id);

    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "saved");

    // the derived really was transcoded to the universal codecs
    const outputProbe = await probe(derivedPath);
    assert.equal(outputProbe.vcodec, "h264");
    assert.equal(outputProbe.acodec, "aac");
    // spec §6.5: the transcode output is faststart too (moov before mdat)
    const outputOrder = mp4AtomOrder(derivedPath);
    assert.ok(
      outputOrder.indexOf("moov") < outputOrder.indexOf("mdat"),
      `faststart transcode: moov must precede mdat (order: ${outputOrder.join(",")})`,
    );

    // re-encoded: the verbatim original went to originals/, the derived is the archive
    const originalCopy = calls.find((c) => c.method === "copyToDrive" && c.local === originalPath);
    assert.ok(originalCopy !== undefined);
    assert.equal(originalCopy.remote, "Family Stories/Mom/2026/originals/2026-12-13 1420 — video.webm");
    const derivedCopy = calls.find((c) => c.method === "copyToDrive" && c.local === derivedPath);
    assert.ok(derivedCopy !== undefined);
    assert.equal(derivedCopy.remote, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4");

    // both copies stay local (I6)
    assert.ok(existsSync(originalPath));
    assert.ok(existsSync(derivedPath));
    assert.equal(arrivals.length, 1);
  });
});

test("single-flight: a concurrent second processTake for the same id is a no-op — copyToDrive exactly once", async () => {
  await withEnv(async (env) => {
    const gate = new Gate();
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE });
    const originalPath = join(env.dir, "takes", id);
    const { calls, drive } = makeFakeDrive({ gate });
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    const first = pipeline.processTake(id);
    const second = pipeline.processTake(id); // concurrent — must be the no-op
    gate.open();
    await first;
    await second;

    const originalCopies = calls.filter((c) => c.method === "copyToDrive" && c.local === originalPath);
    assert.equal(originalCopies.length, 1, "the original must be uploaded exactly once");
    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "saved");
  });
});

test("one at a time: a second take waits while the first is in flight (§6.8 laptop politeness)", async () => {
  await withEnv(async (env) => {
    const gate = new Gate();
    const firstId = env.seedTake({ kind: "video", file: MP4_FIXTURE, startedAt: STARTED_AT });
    const secondId = env.seedTake({ kind: "video", file: MP4_FIXTURE, startedAt: STARTED_AT_LATER });
    const { calls, drive } = makeFakeDrive({ gate });
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    const p1 = pipeline.processTake(firstId);
    const p2 = pipeline.processTake(secondId);
    // while the first take's original upload is gated, the second take has
    // not even been claimed — no drive calls, still finalizing
    assert.equal(
      env.db.getTake(secondId)?.status,
      "finalizing",
      "the second take must not start while the first is in flight",
    );
    assert.equal(calls.filter((c) => c.method === "copyToDrive").length, 0);
    gate.open();
    await p1;
    await p2;
    assert.equal(env.db.getTake(firstId)?.status, "saved");
    assert.equal(env.db.getTake(secondId)?.status, "saved");
  });
});

test("transcode failure (bad fixture): saved-with-original, failed-normalize event, failure email — never arrival", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: BAD_ODD_FIXTURE });
    const originalPath = join(env.dir, "takes", id);
    const { calls, drive } = makeFakeDrive();
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    await pipeline.processTake(id);

    // the original is already archived (I4) and stands as the take's media
    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "saved");
    const originalCopy = calls.find((c) => c.method === "copyToDrive" && c.local === originalPath);
    assert.ok(originalCopy !== undefined);
    const share = calls.find((c) => c.method === "shareLink");
    assert.ok(share !== undefined);
    assert.equal(share.remote, "Family Stories/Mom/2026/originals/2026-12-13 1420 — video.webm");
    assert.equal(
      row.watch_url,
      `https://drive.example/${encodeURIComponent("Family Stories/Mom/2026/originals/2026-12-13 1420 — video.webm")}`,
    );

    // the failure is on the record and Josh is told — the arrival email is not
    const events = env.db.eventsForTake(id);
    assert.ok(events.some((e: EventRow) => e.kind === "failed-normalize"), `events: ${JSON.stringify(events)}`);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].take.id, id);
    assert.equal(arrivals.length, 0);

    // nothing deleted: the original stays
    assert.ok(existsSync(originalPath));
  });
});

test("missing take file: failed + take-file-missing event — a distinct story from an empty take", async () => {
  await withEnv(async (env) => {
    // a row exists, no file was ever written (or it was removed externally) —
    // "missing" and "empty" are different operator stories
    const id = env.seedTake({ kind: "video" });
    const { drive } = makeFakeDrive();
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    await pipeline.processTake(id);

    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "failed");
    assert.equal(row.watch_url, null);
    const events = env.db.eventsForTake(id);
    assert.ok(
      events.some((e: EventRow) => e.kind === "take-file-missing"),
      `expected a take-file-missing event: ${JSON.stringify(events)}`,
    );
    assert.ok(
      !events.some((e: EventRow) => e.kind === "empty-take"),
      `a missing file must not be conflated with an empty one: ${JSON.stringify(events)}`,
    );
    assert.equal(arrivals.length, 0);
    assert.equal(failures.length, 1, "the operator is told the take's bytes are gone");
  });
});

test("empty take: failed + empty-take event, no arrival email, failure email, nothing deleted", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", bytes: 0 });
    const originalPath = join(env.dir, "takes", id);
    const { drive } = makeFakeDrive();
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    await pipeline.processTake(id);

    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "failed");
    assert.equal(row.watch_url, null);
    const events = env.db.eventsForTake(id);
    assert.ok(events.some((e: EventRow) => e.kind === "empty-take"), `events: ${JSON.stringify(events)}`);
    assert.equal(arrivals.length, 0, "nothing to watch — no arrival email");
    assert.equal(failures.length, 1, "the operator is told a take arrived empty");
    assert.ok(existsSync(originalPath), "even a 0-byte take is never deleted");
  });
});

test("probe failure (unreadable bytes): failed + failed-probe event, failure email", async () => {
  await withEnv(async (env) => {
    // the row via the seeder, the bytes directly: fixed nonzero data that
    // is not any container — ffprobe exits nonzero on it
    const id = env.seedTake({ kind: "video" });
    writeFileSync(join(env.dir, "takes", id), Buffer.alloc(4096, 7));
    const { drive } = makeFakeDrive();
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    await pipeline.processTake(id);

    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "failed");
    const events = env.db.eventsForTake(id);
    assert.ok(events.some((e: EventRow) => e.kind === "failed-probe"), `events: ${JSON.stringify(events)}`);
    assert.equal(arrivals.length, 0);
    assert.equal(failures.length, 1);
  });
});

test("the default (unwired) drive is honest: the take fails, it does not fake success", async () => {
  await withEnv(async (env) => {
    const logs: string[] = [];
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE });
    const { arrivals, failures, notify } = makeFakeNotify();
    // no drive injected — the explicit not-wired default
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, notify, log: (m) => logs.push(m) });
    await pipeline.processTake(id);

    const row = env.db.getTake(id);
    assert.ok(row !== undefined);
    assert.equal(row.status, "failed", "no drive wired → no fake saved");
    assert.equal(row.watch_url, null);
    const events = env.db.eventsForTake(id);
    assert.ok(events.some((e: EventRow) => e.kind === "failed-upload"), `events: ${JSON.stringify(events)}`);
    assert.ok(logs.some((m) => m.includes("not wired")), `expected a not-wired log line: ${logs.join(" | ")}`);
  });
});

// ---------------------------------------------------------------------------
// The worker.
// ---------------------------------------------------------------------------

test("worker tick: a finalizing take gets processed", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE });
    const { drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });
    assert.equal(env.db.getTake(id)?.status, "finalizing");
    await worker.tick();
    assert.equal(env.db.getTake(id)?.status, "saved");
  });
});

test("a throwing processTake never kills the worker — the tick resolves and the next tick still works", async () => {
  await withEnv(async (env) => {
    const idA = env.seedTake({ kind: "video", file: MP4_FIXTURE, startedAt: STARTED_AT });
    const idB = env.seedTake({ kind: "video", file: MP4_FIXTURE, startedAt: STARTED_AT_LATER });
    const workerErrors: string[] = [];

    const boom: Pipeline = {
      processTake: async () => {
        throw new Error("boom");
      },
      retryNormalize: async () => {},
      retrySidecar: async () => {},
    };
    const brokenWorker = createPipelineWorker({ pipeline: boom, db: env.db, log: (m) => workerErrors.push(m) });
    await assert.doesNotReject(brokenWorker.tick());
    // the throws were contained and logged, takes untouched
    assert.equal(workerErrors.length, 2, `expected one log per throwing take: ${workerErrors.join(" | ")}`);
    assert.equal(env.db.getTake(idA)?.status, "finalizing");
    assert.equal(env.db.getTake(idB)?.status, "finalizing");

    // the worker that threw still processes on its next tick with a working pipeline
    const { drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: (m) => workerErrors.push(m) });
    await worker.tick();
    assert.equal(env.db.getTake(idA)?.status, "saved");
    assert.equal(env.db.getTake(idB)?.status, "saved");
  });
});

// ---------------------------------------------------------------------------
// Task 10 — retry queue, stuck-take re-poll, ffmpeg watchdog, collisions,
// and the link retryable-failure contract.
// ---------------------------------------------------------------------------

/** Backdate a take's events in the SQLite store (operator telemetry uses wall time). */
function backdateEvents(env: Env, takeId: string, iso: string): void {
  const raw = new Database(join(env.dir, "test.db"));
  try {
    raw.prepare("UPDATE events SET at = ? WHERE take_id = ?").run(iso, takeId);
  } finally {
    raw.close();
  }
}

test("failed-upload retry queue: not retried before the cadence, re-driven after silence, then saved", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE });
    let copyAttempts = 0;
    let failNextCopy = true;
    const drive: Drive = {
      async copyToDrive() {
        copyAttempts++;
        if (failNextCopy) {
          failNextCopy = false;
          throw new Error("drive quota exceeded");
        }
      },
      async verifyRemote() {
        return true;
      },
      async shareLink() {
        return "https://drive.example/retry-ok";
      },
    };
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await pipeline.processTake(id);
    assert.equal(env.db.getTake(id)?.status, "failed");
    const firstEvents = env.db.eventsForTake(id);
    assert.ok(firstEvents.some((e) => e.kind === "failed-upload"));
    assert.equal(failures.length, 1, "the first failure emails Josh");
    assert.equal(copyAttempts, 1);

    // Before the retry cadence: a tick does not touch the failed take.
    await worker.tick();
    assert.equal(env.db.getTake(id)?.status, "failed");
    assert.equal(copyAttempts, 1, "no retry before the cadence elapsed");

    // Backdate the failure well past the cadence: the next tick re-drives it.
    backdateEvents(env, id, new Date(Date.now() - 60 * 60_000).toISOString());
    await worker.tick();
    assert.equal(env.db.getTake(id)?.status, "saved");
    assert.equal(env.db.getTake(id)?.watch_url, "https://drive.example/retry-ok");
    // 1 failed original attempt + 3 successful copies on the retry
    // (original, derived archive, sidecar)
    assert.equal(copyAttempts, 4);
    assert.equal(arrivals.length, 1);
    assert.equal(failures.length, 1, "a successful retry does not re-email a failure");
    const kinds = env.db.eventsForTake(id).map((e) => e.kind);
    assert.ok(kinds.includes("requeued-retry"), `events: ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes("failed-upload"));
  });
});

test("link failure is a retryable failure: failed-share recorded digest-visibly, retry saves the take", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE });
    let shareAttempts = 0;
    let failShare = true;
    const drive: Drive = {
      async copyToDrive() {},
      async verifyRemote() {
        return true;
      },
      async shareLink() {
        shareAttempts++;
        if (failShare) {
          failShare = false;
          throw new Error(
            `${LINK_NOT_SUPPORTED_MARKER}: remote does not support public links`,
          );
        }
        return "https://drive.example/linked-after-retry";
      },
    };
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await pipeline.processTake(id);
    const failedRow = env.db.getTake(id);
    assert.equal(failedRow?.status, "failed");
    assert.equal(failedRow?.watch_url, null);
    const failedEvent = env.db.eventsForTake(id).find((e) => e.kind === "failed-share");
    assert.ok(failedEvent !== undefined, "link failure must be recorded as failed-share");
    assert.ok(failedEvent.detail?.includes(LINK_NOT_SUPPORTED_MARKER));
    assert.equal(failures.length, 1);
    assert.equal(shareAttempts, 1);
    // The spec: a take appears only once its Drive copy AND link are confirmed.
    assert.deepEqual(env.db.listTakesForPerson(env.person.id), []);

    backdateEvents(env, id, new Date(Date.now() - 60 * 60_000).toISOString());
    await worker.tick();
    assert.equal(env.db.getTake(id)?.status, "saved");
    assert.equal(env.db.getTake(id)?.watch_url, "https://drive.example/linked-after-retry");
    assert.equal(arrivals.length, 1);
    assert.equal(shareAttempts, 2);
    const kinds = env.db.eventsForTake(id).map((e) => e.kind);
    assert.ok(kinds.includes("requeued-retry"), `events: ${JSON.stringify(kinds)}`);
  });
});

test("worker re-polls a take stuck in staged/normalizing/uploading after the threshold — safe re-processing", async () => {
  await withEnv(async (env) => {
    const stuckId = env.seedTake({ kind: "video", file: MP4_FIXTURE, startedAt: STARTED_AT });
    const recentId = env.seedTake({ kind: "video", file: MP4_FIXTURE, startedAt: STARTED_AT_LATER });
    const raw = new Database(join(env.dir, "test.db"));
    try {
      const old = new Date(Date.now() - 60 * 60_000).toISOString();
      const now = new Date().toISOString();
      raw.prepare("UPDATE takes SET status = 'uploading', status_at = ? WHERE id = ?").run(old, stuckId);
      raw.prepare("UPDATE takes SET status = 'normalizing', status_at = ? WHERE id = ?").run(now, recentId);
    } finally {
      raw.close();
    }
    const { calls, drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await worker.tick();
    assert.equal(env.db.getTake(stuckId)?.status, "saved", "the stale stuck take was re-driven and saved");
    assert.equal(
      env.db.getTake(recentId)?.status,
      "normalizing",
      "a recent in-progress take below the threshold is left alone",
    );
    const stuckEventKinds = env.db.eventsForTake(stuckId).map((e) => e.kind);
    assert.ok(stuckEventKinds.includes("requeued-stuck"), `events: ${JSON.stringify(stuckEventKinds)}`);
    const original = join(env.dir, "takes", stuckId);
    assert.equal(
      calls.filter((c) => c.method === "copyToDrive" && c.local === original).length,
      1,
      "the re-driven take is processed exactly once (atomic claim + single-flight)",
    );
    assert.equal(calls.filter((c) => c.method === "shareLink").length, 1);

    // Backdating the recent take past the threshold re-drives it too.
    const raw2 = new Database(join(env.dir, "test.db"));
    try {
      raw2
        .prepare("UPDATE takes SET status_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 60 * 60_000).toISOString(), recentId);
    } finally {
      raw2.close();
    }
    await worker.tick();
    assert.equal(env.db.getTake(recentId)?.status, "saved");
  });
});

test("ffmpeg watchdog: kills a hung normalize, records stuck-normalize, saves-with-original, and releases the chain", async () => {
  await withEnv(async (env) => {
    const firstId = env.seedTake({ kind: "video", file: WEBM_FIXTURE, startedAt: STARTED_AT });
    const secondId = env.seedTake({ kind: "video", file: WEBM_FIXTURE, startedAt: STARTED_AT_LATER });
    const { calls, drive } = makeFakeDrive();
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({
      db: env.db,
      dataDir: env.dir,
      drive,
      notify,
      log: () => {},
      ffmpegWatchdogMs: 10,
    });

    const started = Date.now();
    await pipeline.processTake(firstId);
    await pipeline.processTake(secondId);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000, `the watchdog must unblock the serialization chain (took ${elapsed} ms)`);

    for (const id of [firstId, secondId]) {
      const row = env.db.getTake(id);
      assert.ok(row !== undefined);
      assert.equal(row.status, "saved", "the original is archived; spec §6.4 keeps a normalize failure saved");
      const events = env.db.eventsForTake(id);
      const kinds = events.map((e) => e.kind);
      assert.ok(kinds.includes("stuck-normalize"), `events: ${JSON.stringify(kinds)}`);
      assert.ok(!kinds.includes("failed-normalize"), "the watchdog event is its own disposition");
    }
    // Once killed, the original is the archived media, sidecar/link succeed,
    // and the failure email fires instead of the arrival email.
    assert.equal(failures.length, 2);
    assert.equal(arrivals.length, 0);
    const firstShare = calls.find((c) => c.method === "shareLink" && c.remote?.includes("originals/"));
    assert.ok(firstShare !== undefined, "the saved-with-original path links the original");
  });
});

test("normalize retry: saved failed-normalize take re-runs from the verified original; latest-terminal guard; original untouched", async () => {
  await withEnv(async (env) => {
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    const retryId = env.seedTake({
      kind: "video",
      file: WEBM_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/original",
      startedAt: STARTED_AT,
    });
    env.db.recordEvent(retryId, "failed-normalize", "earlier ffmpeg failed", oldIso);

    // latest terminal event is failed-share, not a normalize failure → ineligible
    const guardedId = env.seedTake({
      kind: "video",
      file: WEBM_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/guarded",
      startedAt: STARTED_AT_LATER,
    });
    env.db.recordEvent(guardedId, "failed-normalize", "old", oldIso);
    env.db.recordEvent(guardedId, "failed-share", "later terminal", oldIso);

    // recent normalize failure is below the retry threshold → ineligible
    const recentId = env.seedTake({
      kind: "video",
      file: WEBM_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/recent",
      startedAt: "2026-12-13T14:22:00.000Z",
    });
    env.db.recordEvent(recentId, "failed-normalize", "just now");

    const originalPath = join(env.dir, "takes", retryId);
    const originalSha = sha256Hex(originalPath);
    const { calls, drive } = makeFakeDrive();
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await worker.tick();

    const row = env.db.getTake(retryId);
    assert.equal(row?.status, "saved");
    assert.equal(
      row?.watch_url,
      `https://drive.example/${encodeURIComponent("Family Stories/Mom/2026/2026-12-13 1420 — video.mp4")}`,
      "watch link is replaced by the normalized archive's link",
    );
    const derivedPath = `${originalPath}.mp4`;
    assert.ok(existsSync(derivedPath), "the derived archive was re-encoded");
    const outputProbe = await probe(derivedPath);
    assert.equal(outputProbe.vcodec, "h264");
    assert.equal(outputProbe.acodec, "aac");
    assert.equal(sha256Hex(originalPath), originalSha, "the original is never touched (I4)");
    assert.ok(
      !calls.some((c) => c.method === "copyToDrive" && c.local === originalPath),
      "the already-verified original is not re-uploaded on retry",
    );
    assert.ok(
      calls.some((c) => c.method === "copyToDrive" && c.local === derivedPath),
      "the derived archive is uploaded to the archive path",
    );
    const share = calls.find((c) => c.method === "shareLink");
    assert.equal(share?.remote, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4");
    assert.equal(arrivals.length, 0, "normalize retry does not duplicate the arrival email");
    assert.equal(failures.length, 0);
    const kinds = env.db.eventsForTake(retryId).map((e) => e.kind);
    assert.ok(kinds.includes("normalize-retry"), `events: ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes("normalize-retry-succeeded"), `events: ${JSON.stringify(kinds)}`);

    // the guarded and recent takes were not retried
    assert.ok(!env.db.eventsForTake(guardedId).some((e) => e.kind === "normalize-retry"));
    assert.ok(!env.db.eventsForTake(recentId).some((e) => e.kind === "normalize-retry"));
    assert.equal(env.db.getTake(guardedId)?.watch_url, "https://drive.example/guarded");
    assert.equal(env.db.getTake(recentId)?.watch_url, "https://drive.example/recent");
  });
});

test("normalize retry failure records an event per attempt and keeps the saved state", async () => {
  await withEnv(async (env) => {
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    const id = env.seedTake({
      kind: "video",
      file: BAD_ODD_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/original",
    });
    const originalPath = join(env.dir, "takes", id);
    const originalSha = sha256Hex(originalPath);
    env.db.recordEvent(id, "failed-normalize", "initial failure", oldIso);
    const { calls, drive } = makeFakeDrive();
    const { arrivals, failures, notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await worker.tick();

    assert.equal(env.db.getTake(id)?.status, "saved");
    assert.equal(env.db.getTake(id)?.watch_url, "https://drive.example/original");
    const events = env.db.eventsForTake(id);
    assert.equal(events.filter((e) => e.kind === "failed-normalize").length, 2, "initial + retry failure");
    assert.ok(events.some((e) => e.kind === "normalize-retry"));
    assert.equal(calls.filter((c) => c.method === "shareLink").length, 0);
    assert.equal(sha256Hex(originalPath), originalSha);
    assert.equal(arrivals.length, 0);
    assert.equal(failures.length, 0);
  });
});

test("normalize retry cap: after MAX_NORMALIZE_RETRIES records normalize-retries-exhausted once", async () => {
  await withEnv(async (env) => {
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    const id = env.seedTake({
      kind: "video",
      file: WEBM_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/original",
    });
    env.db.recordEvent(id, "failed-normalize", "initial failure", oldIso);
    for (let i = 0; i < MAX_NORMALIZE_RETRIES; i++) {
      env.db.recordEvent(id, "normalize-retry", `attempt ${i + 1}`, oldIso);
    }
    const { calls, drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await worker.tick();
    await worker.tick();

    const events = env.db.eventsForTake(id);
    assert.equal(
      events.filter((e) => e.kind === "normalize-retries-exhausted").length,
      1,
      "the give-up event is recorded once, digest-visible",
    );
    assert.equal(env.db.getTake(id)?.status, "saved");
    assert.equal(calls.filter((c) => c.method === "copyToDrive").length, 0, "no further retry ran");
  });
});

test("normalize retry share failure stays re-candidates (next tick links and completes, no terminal failed-share)", async () => {
  await withEnv(async (env) => {
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    const id = env.seedTake({
      kind: "video",
      file: MP4_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/original",
    });
    env.db.recordEvent(id, "failed-normalize", "initial failure", oldIso);
    let shareAttempts = 0;
    let failShare = true;
    const drive: Drive = {
      async copyToDrive() {},
      async verifyRemote() {
        return true;
      },
      async shareLink() {
        shareAttempts++;
        if (failShare) {
          failShare = false;
          throw new Error("link hiccup");
        }
        return "https://drive.example/archive-link";
      },
    };
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await worker.tick();
    assert.equal(env.db.getTake(id)?.status, "saved");
    assert.equal(env.db.getTake(id)?.watch_url, "https://drive.example/original");
    assert.equal(shareAttempts, 1);
    const afterFail = env.db.eventsForTake(id);
    const kindsAfterFail = afterFail.map((e) => e.kind);
    assert.ok(kindsAfterFail.includes("normalize-retry-share-failed"), `events: ${JSON.stringify(kindsAfterFail)}`);
    assert.ok(!kindsAfterFail.includes("failed-share"), "retry share failure must not be terminal");
    assert.ok(!kindsAfterFail.includes("normalize-retry-succeeded"));
    const stillCandidate = env.db
      .listNormalizeRetryCandidates(new Date(Date.now() - 15 * 60_000).toISOString())
      .map((t) => t.id);
    assert.ok(stillCandidate.includes(id), "share-failed retry remains a normalize-retry candidate");

    await worker.tick();
    assert.equal(shareAttempts, 2);
    assert.equal(env.db.getTake(id)?.watch_url, "https://drive.example/archive-link");
    const kindsAfterSuccess = env.db.eventsForTake(id).map((e) => e.kind);
    assert.ok(kindsAfterSuccess.includes("normalize-retry-succeeded"));

    // Success marker stops further retries.
    await worker.tick();
    assert.equal(shareAttempts, 2);
  });
});

test("normalize retry cap counts repeated share failures and gives up with normalize-retries-exhausted", async () => {
  await withEnv(async (env) => {
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    const id = env.seedTake({
      kind: "video",
      file: MP4_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/original",
    });
    env.db.recordEvent(id, "failed-normalize", "initial failure", oldIso);
    let shareAttempts = 0;
    const drive: Drive = {
      async copyToDrive() {},
      async verifyRemote() {
        return true;
      },
      async shareLink() {
        shareAttempts++;
        throw new Error("share always fails");
      },
    };
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    for (let i = 0; i < MAX_NORMALIZE_RETRIES; i++) await worker.tick();
    assert.equal(shareAttempts, MAX_NORMALIZE_RETRIES);
    await worker.tick();
    const events = env.db.eventsForTake(id);
    assert.equal(
      events.filter((e) => e.kind === "normalize-retry-share-failed").length,
      MAX_NORMALIZE_RETRIES,
    );
    assert.equal(events.filter((e) => e.kind === "normalize-retries-exhausted").length, 1);
    assert.ok(!events.some((e) => e.kind === "failed-share"), "share retry failures are non-terminal");
    assert.equal(env.db.getTake(id)?.status, "saved");
    // exhausted event excludes it from further retries
    await worker.tick();
    assert.equal(shareAttempts, MAX_NORMALIZE_RETRIES);
  });
});

test("sidecar retry: saved failed-sidecar take re-copies the sidecar only (no re-transcode) and clears on repair", async () => {
  await withEnv(async (env) => {
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    const id = env.seedTake({
      kind: "video",
      file: MP4_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/watch",
      device: "TestOS · Chrome",
    });
    const originalPath = join(env.dir, "takes", id);
    const sidecarPath = `${originalPath}.json`;
    env.db.recordEvent(id, "failed-sidecar", "upload failed", oldIso);
    // pin the duration so the regenerated sidecar has an honest value
    const raw = new Database(join(env.dir, "test.db"));
    try {
      raw.prepare("UPDATE takes SET duration = ? WHERE id = ?").run(2_000, id);
    } finally {
      raw.close();
    }
    const { calls, drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await worker.tick();

    assert.ok(existsSync(sidecarPath), "the missing sidecar file was regenerated");
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
    assert.equal(sidecar.takeId, id);
    assert.equal(sidecar.device, "TestOS · Chrome");
    assert.equal(sidecar.duration, 2);
    const copies = calls.filter((c) => c.method === "copyToDrive");
    assert.equal(copies.length, 1, "only the sidecar is copied");
    assert.equal(copies[0].local, sidecarPath);
    assert.equal(copies[0].remote, "Family Stories/Mom/2026/2026-12-13 1420 — video.json");
    assert.equal(calls.filter((c) => c.method === "shareLink").length, 0);
    assert.ok(!existsSync(`${originalPath}.mp4`), "no normalize/re-transcode ran");
    const kinds = env.db.eventsForTake(id).map((e) => e.kind);
    assert.ok(kinds.includes("sidecar-retry"), `events: ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes("sidecar-repaired"), `events: ${JSON.stringify(kinds)}`);

    // repaired: another tick does not copy again
    await worker.tick();
    assert.equal(calls.filter((c) => c.method === "copyToDrive").length, 1);
  });
});

test("sidecar retry cap: after MAX_SIDECAR_RETRIES records sidecar-retries-exhausted once", async () => {
  await withEnv(async (env) => {
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    const id = env.seedTake({
      kind: "video",
      file: MP4_FIXTURE,
      status: "saved",
      watchUrl: "https://drive.example/watch",
    });
    env.db.recordEvent(id, "failed-sidecar", "never worked", oldIso);
    for (let i = 0; i < MAX_SIDECAR_RETRIES; i++) {
      env.db.recordEvent(id, "sidecar-retry", `attempt ${i + 1}`, oldIso);
    }
    const { calls, drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, log: () => {} });

    await worker.tick();
    await worker.tick();

    const events = env.db.eventsForTake(id);
    assert.equal(events.filter((e) => e.kind === "sidecar-retries-exhausted").length, 1);
    assert.equal(calls.filter((c) => c.method === "copyToDrive").length, 0);
  });
});

test("worker tick containment: throwing requeue stages never block the finalizing pass or reject", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE });
    const { drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const logs: string[] = [];
    const throwingStore = {
      requeueStuckTakes: () => {
        throw new Error("stuck requeue boom");
      },
      requeueRetryableFailedTakes: () => {
        throw new Error("retry requeue boom");
      },
      listNormalizeRetryCandidates: () => {
        throw new Error("normalize retry boom");
      },
      listSidecarRetryCandidates: () => {
        throw new Error("sidecar retry boom");
      },
      listTakesByStatus: (status: string) => env.db.listTakesByStatus(status),
      recordEvent: (takeId: string, kind: string, detail?: string) =>
        env.db.recordEvent(takeId, kind, detail),
    } as unknown as Db;
    const worker = createPipelineWorker({
      pipeline,
      db: throwingStore,
      log: (m) => logs.push(m),
    });

    await assert.doesNotReject(worker.tick(), "tick must contain requeue-stage store failures");
    assert.equal(
      env.db.getTake(id)?.status,
      "saved",
      "the finalizing pass must still run after both requeue stages throw",
    );
    assert.ok(
      logs.some((m) => m.includes("stuck-take requeue failed")),
      `expected the stuck requeue failure log: ${logs.join(" | ")}`,
    );
    assert.ok(
      logs.some((m) => m.includes("failed-take retry requeue failed")),
      `expected the retry requeue failure log: ${logs.join(" | ")}`,
    );
    assert.ok(logs.some((m) => m.includes("normalize retry stage failed")));
    assert.ok(logs.some((m) => m.includes("sidecar retry stage failed")));
  });
});

test("same-person same-minute takes get distinct remote paths via the -2 collision slot", async () => {
  await withEnv(async (env) => {
    const firstId = env.seedTake({
      kind: "video",
      file: MP4_FIXTURE,
      startedAt: "2026-12-13T14:20:33.000Z",
    });
    const secondId = env.seedTake({
      kind: "video",
      file: MP4_FIXTURE,
      startedAt: "2026-12-13T14:20:55.000Z",
    });
    const { calls, drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });

    await pipeline.processTake(firstId);
    await pipeline.processTake(secondId);

    const firstCopies = calls.filter((c) => c.method === "copyToDrive" && c.local === join(env.dir, "takes", firstId));
    const secondCopies = calls.filter((c) => c.method === "copyToDrive" && c.local === join(env.dir, "takes", secondId));
    assert.ok(firstCopies.length >= 1 && secondCopies.length >= 1);
    assert.equal(firstCopies[0].remote, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4");
    assert.equal(secondCopies[0].remote, "Family Stories/Mom/2026/2026-12-13 1420 — video-2.mp4");
    const secondSidecar = calls.find(
      (c) => c.method === "copyToDrive" && c.local === `${join(env.dir, "takes", secondId)}.json`,
    );
    assert.equal(secondSidecar?.remote, "Family Stories/Mom/2026/2026-12-13 1420 — video-2.json");
    const secondShare = calls.find((c) => c.method === "shareLink" && c.remote?.includes("video-2"));
    assert.equal(secondShare?.remote, "Family Stories/Mom/2026/2026-12-13 1420 — video-2.mp4");
  });
});

test("start/stop: the poll interval processes a finalizing take without an explicit tick", async () => {
  await withEnv(async (env) => {
    const id = env.seedTake({ kind: "video", file: MP4_FIXTURE });
    const { drive } = makeFakeDrive();
    const { notify } = makeFakeNotify();
    const pipeline = createPipeline({ db: env.db, dataDir: env.dir, drive, notify, log: () => {} });
    const worker = createPipelineWorker({ pipeline, db: env.db, intervalMs: 50, log: () => {} });
    worker.start();
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error("worker interval never processed the take")), 5_000);
        const poll = setInterval(() => {
          if (env.db.getTake(id)?.status === "saved") {
            clearTimeout(deadline);
            clearInterval(poll);
            resolve();
          }
        }, 20);
      });
    } finally {
      worker.stop();
    }
  });
});
