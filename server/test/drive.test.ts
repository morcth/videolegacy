import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, type Person, type TakeRow } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { createPipeline, mediaSpawnEnv, probe, type Notify } from "../src/pipeline.js";
import {
  LINK_NOT_SUPPORTED_MARKER,
  RCLONE_TIMEOUT_MS,
  checkRclone,
  copyToDrive,
  createDrive,
  mirrorPathFor,
  mirrorRootFor,
  rclone,
  reconcileMirror,
  remotePathFor,
  shareLink,
  verifyRemote,
  type ReconcileResult,
} from "../src/drive.js";

// ---------------------------------------------------------------------------
// Test environment: a throwaway rclone config pointing at a local alias
// remote. RCLONE_CONFIG always points into a temp dir — never a real config.
// ---------------------------------------------------------------------------

function rcloneTestBinary(): string {
  const onPath = spawnSync("rclone", ["version"], { stdio: "ignore" });
  if (onPath.error === undefined) {
    return "rclone";
  }
  const dev = "/tmp/rclone/rclone";
  if (existsSync(dev)) {
    return dev;
  }
  throw new Error(
    "no rclone binary for tests — install rclone on PATH or at /tmp/rclone/rclone (dev host: scripts/e2e-env.sh)",
  );
}

interface LocalRemote {
  dir: string;
  config: string;
  remoteRoot: string;
  binary: string;
}

function makeLocalRemote(): LocalRemote {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-drive-"));
  const remoteRoot = join(dir, "remote");
  mkdirSync(remoteRoot, { recursive: true });
  const config = join(dir, "rclone.conf");
  const binary = rcloneTestBinary();
  const res = spawnSync(binary, ["config", "create", "test", "alias", `remote=${remoteRoot}`], {
    env: { ...process.env, RCLONE_CONFIG: config },
    encoding: "utf8",
  });
  if (res.error !== undefined || res.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`rclone config create failed: ${res.stderr || String(res.error)}`);
  }
  return { dir, config, remoteRoot, binary };
}

async function withRcloneConfigAsync<T>(config: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.RCLONE_CONFIG;
  process.env.RCLONE_CONFIG = config;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.RCLONE_CONFIG;
    } else {
      process.env.RCLONE_CONFIG = prev;
    }
  }
}

/** A real, tiny MP4 fixture generated once for the pipeline-driven tests. */
const fixtureDir = mkdtempSync(join(tmpdir(), "videolegacy-drive-fixture-"));
const MP4_FIXTURE = join(fixtureDir, "video.mp4");
{
  const res = spawnSync(
    "ffmpeg",
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10",
      "-f", "lavfi", "-i", "sine=440:duration=1",
      "-c:v", "libx264", "-c:a", "aac",
      MP4_FIXTURE,
    ],
    { encoding: "utf8", env: mediaSpawnEnv() },
  );
  if (res.error !== undefined || res.status !== 0) {
    throw new Error(`drive fixture ffmpeg failed: ${res.stderr || String(res.error)}`);
  }
}
const WEBM_FIXTURE = join(fixtureDir, "video.webm");
{
  const res = spawnSync(
    "ffmpeg",
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10",
      "-f", "lavfi", "-i", "sine=440:duration=1",
      "-c:v", "libvpx", "-c:a", "libopus",
      WEBM_FIXTURE,
    ],
    { encoding: "utf8", env: mediaSpawnEnv() },
  );
  if (res.error !== undefined || res.status !== 0) {
    throw new Error(`drive webm fixture ffmpeg failed: ${res.stderr || String(res.error)}`);
  }
}
after(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

interface CapturedScript {
  path: string;
  log: string;
  clear: () => void;
  args: () => string[];
}

/** A fake rclone executable that records argv (NUL-separated) and can succeed. */
function makeFakeRclone(dir: string, stdout = ""): CapturedScript {
  const path = join(dir, "fake-rclone");
  const log = join(dir, "fake-rclone.log");
  const script = `#!/bin/sh
{ for a in "$@"; do printf '%s\\000' "$a"; done; } >> "$FAKE_RCLONE_LOG"
${stdout !== "" ? `printf '%s\\n' '${stdout}'` : ""}
exit 0
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return {
    path,
    log,
    clear: () => writeFileSync(log, ""),
    args: () => {
      if (!existsSync(log)) return [];
      const raw = readFileSync(log, "utf8");
      return raw.split("\0").filter((s, i, arr) => i < arr.length - 1);
    },
  };
}

function layoutTake(kind: string, startedAt: string): TakeRow {
  return {
    id: "takeid0000000001",
    person_id: 1,
    kind,
    status: "saved",
    started_at: startedAt,
    bytes: 1024,
    mime: null,
    watch_url: "https://drive.example/watch",
    last_seen_at: startedAt,
    duration: null,
    device: null,
  };
}

function walkFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// remotePathFor — the spec §6.5 layout and the -2 collision suffix.
// ---------------------------------------------------------------------------

test("remotePathFor: spec layout exactly — person/year/name, originals/ only for re-encodes, -2 on collision", () => {
  const person: Person = { id: 1, name: "Mom", slug: "mom", revoked: false };
  const video = layoutTake("video", "2026-12-13T14:20:33.000Z");
  const voice = layoutTake("voice", "2026-12-13T14:20:33.000Z");
  const remux = { container: "mp4" as const, vcodec: "h264", acodec: "aac" };
  const voiceRemux = { container: "mp4" as const, vcodec: "", acodec: "aac" };
  const webm = { container: "webm" as const, vcodec: "vp8", acodec: "opus" };
  const voiceWebm = { container: "webm" as const, vcodec: "", acodec: "opus" };

  // MP4-native: the original IS the archive file — no originals/ copy.
  assert.equal(
    remotePathFor(person, video, "archive", remux),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );
  assert.equal(
    remotePathFor(person, video, "original", remux),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );
  assert.equal(
    remotePathFor(person, video, "sidecar", remux),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.json",
  );

  // Re-encoded: the verbatim original lives in originals/.
  assert.equal(
    remotePathFor(person, video, "archive", webm),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );
  assert.equal(
    remotePathFor(person, video, "original", webm),
    "Family Stories/Mom/2026/originals/2026-12-13 1420 — video.webm",
  );

  // Voice: .m4a archive, .webm original only when transcoded.
  assert.equal(
    remotePathFor(person, voice, "archive", voiceRemux),
    "Family Stories/Mom/2026/2026-12-13 1420 — voice.m4a",
  );
  assert.equal(
    remotePathFor(person, voice, "original", voiceRemux),
    "Family Stories/Mom/2026/2026-12-13 1420 — voice.m4a",
  );
  assert.equal(
    remotePathFor(person, voice, "original", voiceWebm),
    "Family Stories/Mom/2026/originals/2026-12-13 1420 — voice.webm",
  );

  // The plan's signature accepts the person's name as a plain string too.
  assert.equal(
    remotePathFor("Mom", video, "archive", remux),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );

  // Collision slot 0 = the spec name; 1 = -2, 2 = -3, on the base name
  // before the extension, consistently for every variant of the take.
  assert.equal(
    remotePathFor(person, video, "archive", remux, 0),
    "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
  );
  assert.equal(
    remotePathFor(person, video, "archive", remux, 1),
    "Family Stories/Mom/2026/2026-12-13 1420 — video-2.mp4",
  );
  assert.equal(
    remotePathFor(person, video, "sidecar", remux, 1),
    "Family Stories/Mom/2026/2026-12-13 1420 — video-2.json",
  );
  assert.equal(
    remotePathFor(person, video, "original", webm, 1),
    "Family Stories/Mom/2026/originals/2026-12-13 1420 — video-2.webm",
  );
  assert.equal(
    remotePathFor(person, video, "original", remux, 2),
    "Family Stories/Mom/2026/2026-12-13 1420 — video-3.mp4",
  );
});

// ---------------------------------------------------------------------------
// rclone wrapper — copy/verify round-trip against the local alias remote.
// ---------------------------------------------------------------------------

test("mirror path containment: safe relative paths stay under the mirror root; escapes throw", () => {
  const mirrorRoot = "/tmp/videolegacy-mirror-root";
  const ok = mirrorPathFor(mirrorRoot, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4");
  assert.equal(
    ok,
    resolve(mirrorRoot, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4"),
  );
  assert.ok(ok.startsWith(`${resolve(mirrorRoot)}/`));
  for (const bad of [
    "../escape.mp4",
    "Family Stories/../../escape.mp4",
    "../../etc/passwd",
  ]) {
    assert.throws(
      () => mirrorPathFor(mirrorRoot, bad),
      /mirror|escape|outside|unsafe/i,
      `expected containment rejection for ${bad}`,
    );
  }
  // A sibling-prefix path (root + "-evil") is outside too.
  assert.throws(() => mirrorPathFor(mirrorRoot, "../videolegacy-mirror-root-evil/x"));
});

test("createDrive rejects a remote path that would escape the mirror before copying", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-drive-contain-"));
  const cfg = { ...loadConfig({}), dataDir: join(dir, "data"), rcloneRemote: "test" };
  const local = join(dir, "sample.bin");
  writeFileSync(local, "bytes");
  try {
    const drive = createDrive(cfg);
    await assert.rejects(
      () => drive.copyToDrive(local, "../escape.mp4"),
      /mirror|escape|outside|unsafe/i,
    );
    assert.ok(!existsSync(join(dir, "data", "escape.mp4")), "nothing escaped the mirror root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("copyToDrive + verifyRemote round-trip against a local alias remote (size + MD5)", async () => {
  const remote = makeLocalRemote();
  try {
    const localDir = mkdtempSync(join(tmpdir(), "videolegacy-drive-local-"));
    const local = join(localDir, "take.bin");
    writeFileSync(local, "hello rainbow bytes\n");
    const remotePath = "test:Family Stories/Mom/2026/2026-12-13 1420 — video.mp4";

    await withRcloneConfigAsync(remote.config, async () => {
      // RCLONE_CONFIG env passthrough: listremotes reads the temp config.
      const remotes = await rclone(["listremotes"]);
      assert.match(remotes, /^test:$/m);

      await copyToDrive(local, remotePath);
      const landed = join(remote.remoteRoot, "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4");
      assert.ok(existsSync(landed), "copyToDrive must land at the exact remote file path (not a directory)");
      assert.equal(statSync(landed).isFile(), true);
      assert.equal(readFileSync(landed, "utf8"), "hello rainbow bytes\n");

      assert.equal(await verifyRemote(local, remotePath), true);

      // same size, different bytes → MD5 differs → false
      writeFileSync(local, "HELLO RAINBOW BYTES\n");
      assert.equal(await verifyRemote(local, remotePath), false);

      // missing remote → false
      rmSync(landed);
      assert.equal(await verifyRemote(local, remotePath), false);

      rmSync(localDir, { recursive: true, force: true });
    });
  } finally {
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

test("rclone wrapper timeout option kills a hung binary; generous default constant exported", async () => {
  assert.equal(RCLONE_TIMEOUT_MS, 30 * 60_000, "default rclone timeout is 30 minutes");
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-rclone-timeout-"));
  try {
    const fake = join(dir, "rclone-hang");
    writeFileSync(fake, "#!/bin/sh\nexec sleep 10\n");
    chmodSync(fake, 0o755);
    const started = Date.now();
    await assert.rejects(
      () => rclone(["version"], { rclonePath: fake, timeoutMs: 80 }),
      /timed out|timeout/i,
    );
    assert.ok(Date.now() - started < 2_000, "the hung child was killed at the timeout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rclone arg lists: copyToDrive uses the pinned transfer flags; shareLink is exactly [link, remote]", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-drive-args-"));
  try {
    const fake = makeFakeRclone(dir, "https://drive.example/fake-link");
    const local = join(dir, "local.mp4");
    writeFileSync(local, "bytes");
    const remote = "test:Family Stories/Mom/2026/2026-12-13 1420 — video.mp4";
    await withEnvAsync({ RCLONE_PATH: fake.path, FAKE_RCLONE_LOG: fake.log }, async () => {
      fake.clear();
      await copyToDrive(local, remote);
      assert.deepEqual(fake.args(), [
        "copyto",
        local,
        remote,
        "--transfers", "1",
        "--drive-chunk-size", "8M",
      ]);

      fake.clear();
      const url = await shareLink(remote);
      assert.equal(url, "https://drive.example/fake-link");
      assert.deepEqual(fake.args(), ["link", remote]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function withEnvAsync<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// ---------------------------------------------------------------------------
// createDrive — wiring, mirror population, failure semantics, link marker.
// ---------------------------------------------------------------------------

test("createDrive writes both the remote and the mirror; mirror failure after upload rejects", async () => {
  const remote = makeLocalRemote();
  try {
    const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-drive-mirror-"));
    const localDir = mkdtempSync(join(tmpdir(), "videolegacy-drive-src-"));
    const local = join(localDir, "src.mp4");
    writeFileSync(local, "mirror me\n");
    const cfg = loadConfig({
      DATA_DIR: dataDir,
      RCLONE_REMOTE: "test",
    });
    const drive = createDrive(cfg);
    const rel = "Family Stories/Mom/2026/2026-12-13 1420 — video.mp4";

    await withRcloneConfigAsync(remote.config, async () => {
      await drive.copyToDrive(local, rel);
      assert.equal(await drive.verifyRemote(local, rel), true);

      const remoteFile = join(remote.remoteRoot, rel);
      const mirrorFile = join(mirrorRootFor(dataDir), rel);
      assert.ok(existsSync(remoteFile), "remote copy exists");
      assert.ok(existsSync(mirrorFile), "mirror copy exists");
      assert.equal(readFileSync(remoteFile, "utf8"), "mirror me\n");
      assert.equal(readFileSync(mirrorFile, "utf8"), "mirror me\n");

      // link on the local alias remote: clear not-supported marker
      await assert.rejects(
        () => drive.shareLink(rel),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes(LINK_NOT_SUPPORTED_MARKER) &&
          /not support public links|doesn't support public links/i.test(err.message),
      );
    });

    // Mirror write failure AFTER the remote upload succeeds: the copy call
    // rejects (pipeline treats it as failed-upload; mirror is not silently
    // skipped). Make mirrorRoot a regular file so mkdir/copy fails.
    rmSync(mirrorRootFor(dataDir), { recursive: true, force: true });
    mkdirSync(dirname(mirrorRootFor(dataDir)), { recursive: true });
    writeFileSync(mirrorRootFor(dataDir), "not a directory");
    const rel2 = "Family Stories/Mom/2026/2026-12-13 1421 — video.mp4";
    await withRcloneConfigAsync(remote.config, async () => {
      await assert.rejects(() => drive.copyToDrive(local, rel2));
      assert.ok(existsSync(join(remote.remoteRoot, rel2)), "the remote upload already happened");
      assert.ok(existsSync(local), "the local source is retained (I3)");
    });

    rmSync(dataDir, { recursive: true, force: true });
    rmSync(localDir, { recursive: true, force: true });
  } finally {
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// reconcileMirror — Review Focus #5 (exact-named test): DB-mapped, deletes
// nothing anywhere.
// ---------------------------------------------------------------------------

test("reconcile flags missing mirror file and deletes nothing", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-reconcile-"));
  const db = openDb(join(dataDir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Mom");
    const takeId = "takeid0000000001";
    const startedAt = "2026-12-13T14:20:33.000Z";
    db.insertTake({
      id: takeId,
      personId: person.id,
      kind: "video",
      status: "saved",
      startedAt,
      lastSeenAt: startedAt,
      watchUrl: "https://drive.example/watch",
    });
    const takesDir = join(dataDir, "takes");
    mkdirSync(takesDir, { recursive: true });
    const originalLocal = join(takesDir, takeId);
    copyFileSync(MP4_FIXTURE, originalLocal);

    const take = db.getTake(takeId);
    assert.ok(take !== undefined);
    const p = await probe(originalLocal);
    const archiveRel = remotePathFor(person, take, "archive", p);
    const sidecarRel = remotePathFor(person, take, "sidecar", p);

    const mirrorRoot = mirrorRootFor(dataDir);
    const writeBoth = (rel: string, bytes: string): void => {
      for (const root of [mirrorRoot, remote.remoteRoot]) {
        const full = join(root, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, bytes);
      }
    };
    writeBoth(archiveRel, "archive bytes");
    writeBoth(sidecarRel, "{\"takeId\":\"takeid0000000001\"}\n");
    // Unexpected extra files in both trees — reconcile must never prune them.
    const mirrorExtra = join(mirrorRoot, "keep-mirror.txt");
    const remoteExtra = join(remote.remoteRoot, "keep-remote.txt");
    writeFileSync(mirrorExtra, "keep mirror");
    writeFileSync(remoteExtra, "keep remote");

    // Delete a mirror file → missingLocal. Modify a mirror copy → drift.
    const mirrorSidecar = join(mirrorRoot, sidecarRel);
    const mirrorArchive = join(mirrorRoot, archiveRel);
    rmSync(mirrorSidecar);
    writeFileSync(mirrorArchive, "MODIFIED archive bytes");

    const beforeMirror = walkFiles(mirrorRoot).sort();
    const beforeRemote = walkFiles(remote.remoteRoot).sort();

    const result: ReconcileResult = await withRcloneConfigAsync(remote.config, () =>
      reconcileMirror({
        db,
        dataDir,
        mirrorRoot,
        remoteRoot: "test:",
      }),
    );

    assert.deepEqual(result.missingLocal, [sidecarRel]);
    assert.deepEqual(result.drift, [archiveRel]);
    assert.deepEqual(result.missingRemote, []);

    // Nothing deleted anywhere: every file that existed before still exists
    // (the two unexpected files included), and the modified file is untouched.
    const afterMirror = walkFiles(mirrorRoot).sort();
    const afterRemote = walkFiles(remote.remoteRoot).sort();
    assert.deepEqual(afterMirror, beforeMirror);
    assert.deepEqual(afterRemote, beforeRemote);
    assert.ok(existsSync(mirrorExtra));
    assert.equal(readFileSync(mirrorExtra, "utf8"), "keep mirror");
    assert.ok(existsSync(remoteExtra));
    assert.equal(readFileSync(remoteExtra, "utf8"), "keep remote");
    assert.equal(readFileSync(mirrorArchive, "utf8"), "MODIFIED archive bytes");
    assert.equal(
      readFileSync(join(remote.remoteRoot, archiveRel), "utf8"),
      "archive bytes",
    );

    // Drift/missing findings are on the event log for the digest (Task 11).
    const eventKinds = db.eventsForTake(takeId).map((e) => e.kind);
    assert.ok(eventKinds.includes("mirror-missing-local"), `events: ${JSON.stringify(eventKinds)}`);
    assert.ok(eventKinds.includes("mirror-drift"), `events: ${JSON.stringify(eventKinds)}`);
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

test("reconcile flags a missing remote file as missingRemote (and still deletes nothing)", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-reconcile-remote-"));
  const db = openDb(join(dataDir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Mom");
    const takeId = "takeid0000000002";
    const startedAt = "2026-12-13T14:25:00.000Z";
    db.insertTake({
      id: takeId,
      personId: person.id,
      kind: "video",
      status: "saved",
      startedAt,
      lastSeenAt: startedAt,
      watchUrl: "https://drive.example/watch",
    });
    const takesDir = join(dataDir, "takes");
    mkdirSync(takesDir, { recursive: true });
    const originalLocal = join(takesDir, takeId);
    copyFileSync(MP4_FIXTURE, originalLocal);
    const take = db.getTake(takeId);
    assert.ok(take !== undefined);
    const p = await probe(originalLocal);
    const archiveRel = remotePathFor(person, take, "archive", p);
    const sidecarRel = remotePathFor(person, take, "sidecar", p);

    const mirrorRoot = mirrorRootFor(dataDir);
    const writeOnlyMirror = (rel: string): void => {
      const full = join(mirrorRoot, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, "bytes");
    };
    writeOnlyMirror(archiveRel);
    writeOnlyMirror(sidecarRel);

    const result = await withRcloneConfigAsync(remote.config, () =>
      reconcileMirror({ db, dataDir, mirrorRoot, remoteRoot: "test:" }),
    );
    assert.deepEqual(result.missingRemote, [archiveRel, sidecarRel]);
    assert.deepEqual(result.missingLocal, []);
    assert.deepEqual(result.drift, []);

    // mirror bytes untouched
    assert.equal(readFileSync(join(mirrorRoot, archiveRel), "utf8"), "bytes");
    assert.equal(readFileSync(join(mirrorRoot, sidecarRel), "utf8"), "bytes");
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

test("reconcile includes failed-share archived takes and excludes failed-upload takes", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-reconcile-failedshare-"));
  const db = openDb(join(dataDir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Mom");
    const takesDir = join(dataDir, "takes");
    mkdirSync(takesDir, { recursive: true });

    // A take that uploaded + verified + mirrored, then failed at the link step.
    const shareId = "takeid0000000011";
    const shareStartedAt = "2026-12-13T14:30:00.000Z";
    db.insertTake({
      id: shareId,
      personId: person.id,
      kind: "video",
      status: "failed",
      startedAt: shareStartedAt,
      lastSeenAt: shareStartedAt,
    });
    db.recordEvent(shareId, "failed-share", `${LINK_NOT_SUPPORTED_MARKER}: local remote`);
    const shareOriginal = join(takesDir, shareId);
    copyFileSync(MP4_FIXTURE, shareOriginal);
    const shareTake = db.getTake(shareId);
    assert.ok(shareTake !== undefined);
    const shareProbe = await probe(shareOriginal);
    const shareArchiveRel = remotePathFor(person, shareTake, "archive", shareProbe);
    const shareSidecarRel = remotePathFor(person, shareTake, "sidecar", shareProbe);
    const mirrorRoot = mirrorRootFor(dataDir);
    for (const rel of [shareArchiveRel, shareSidecarRel]) {
      for (const root of [mirrorRoot, remote.remoteRoot]) {
        const full = join(root, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, "uploaded bytes");
      }
    }
    // Delete the failed-share take's mirror archive → it must be flagged.
    rmSync(join(mirrorRoot, shareArchiveRel));

    // A take that never uploaded (failed-upload) must stay out of the sweep.
    const uploadId = "takeid0000000012";
    const uploadStartedAt = "2026-12-13T14:35:00.000Z";
    db.insertTake({
      id: uploadId,
      personId: person.id,
      kind: "video",
      status: "failed",
      startedAt: uploadStartedAt,
      lastSeenAt: uploadStartedAt,
    });
    db.recordEvent(uploadId, "failed-upload", "drive quota exceeded");
    copyFileSync(MP4_FIXTURE, join(takesDir, uploadId));

    const result = await withRcloneConfigAsync(remote.config, () =>
      reconcileMirror({ db, dataDir, mirrorRoot, remoteRoot: "test:" }),
    );
    assert.deepEqual(result.missingLocal, [shareArchiveRel]);
    assert.deepEqual(result.missingRemote, []);
    assert.deepEqual(result.drift, []);
    assert.ok(
      !result.missingLocal.concat(result.missingRemote, result.drift).some((p) => p.includes("1435")),
      "the failed-upload take must not be swept",
    );
    const shareEvents = db.eventsForTake(shareId).map((e) => e.kind);
    assert.ok(shareEvents.includes("mirror-missing-local"), `events: ${JSON.stringify(shareEvents)}`);
    assert.deepEqual(
      db.eventsForTake(uploadId).map((e) => e.kind),
      ["failed-upload"],
      "a failed-upload take must produce NO reconcile events (only its original failure event remains)",
    );
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

test("reconcile uses the latest normalize disposition: retry-success expects archive; terminal failed-normalize does not", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-reconcile-retry-"));
  const db = openDb(join(dataDir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Mom");
    const takesDir = join(dataDir, "takes");
    mkdirSync(takesDir, { recursive: true });
    const mirrorRoot = mirrorRootFor(dataDir);

    const seed = async (
      id: string,
      startedAt: string,
      events: string[],
    ): Promise<{ archiveRel: string }> => {
      db.insertTake({
        id,
        personId: person.id,
        kind: "video",
        status: "saved",
        startedAt,
        lastSeenAt: startedAt,
        watchUrl: "https://drive.example/watch",
      });
      const original = join(takesDir, id);
      copyFileSync(WEBM_FIXTURE, original);
      for (const kind of events) db.recordEvent(id, kind);
      const take = db.getTake(id);
      assert.ok(take !== undefined);
      const p = await probe(original);
      const originalRel = remotePathFor(person, take, "original", p);
      const archiveRel = remotePathFor(person, take, "archive", p);
      const sidecarRel = remotePathFor(person, take, "sidecar", p);
      const writeBoth = (rel: string, bytes: string): void => {
        for (const root of [mirrorRoot, remote.remoteRoot]) {
          const full = join(root, rel);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, bytes);
        }
      };
      writeBoth(originalRel, "original bytes");
      writeBoth(sidecarRel, "{\"takeId\":\"" + id + "\"}\n");
      writeBoth(archiveRel, "archive bytes");
      return { archiveRel };
    };

    // Retried successfully: failed-normalize then later normalize-retry-succeeded.
    const retriedId = "takeid0000000021";
    const { archiveRel: retriedArchiveRel } = await seed(retriedId, "2026-12-13T14:40:00.000Z", [
      "failed-normalize",
      "normalize-retry-succeeded",
    ]);
    // Terminally failed normalize (never retried/repaired): archive must NOT be expected.
    const failedId = "takeid0000000022";
    const { archiveRel: failedArchiveRel } = await seed(failedId, "2026-12-13T14:41:00.000Z", [
      "failed-normalize",
    ]);
    // Delete the retried take's mirror archive: it must now surface missing-local.
    rmSync(join(mirrorRoot, retriedArchiveRel));

    const result = await withRcloneConfigAsync(remote.config, () =>
      reconcileMirror({ db, dataDir, mirrorRoot, remoteRoot: "test:" }),
    );
    assert.deepEqual(result.missingLocal, [retriedArchiveRel]);
    assert.deepEqual(result.missingRemote, []);
    assert.deepEqual(result.drift, []);
    assert.ok(
      !result.missingLocal.concat(result.missingRemote, result.drift).includes(failedArchiveRel),
      "a terminally failed-normalize take keeps the old behavior (no archive expected)",
    );
    const retriedEvents = db.eventsForTake(retriedId).map((e) => e.kind);
    assert.ok(
      retriedEvents.includes("mirror-missing-local"),
      `retried take must be reconciled: ${JSON.stringify(retriedEvents)}`,
    );
    const failedEvents = db.eventsForTake(failedId).map((e) => e.kind);
    assert.ok(
      !failedEvents.some((k) => k.startsWith("mirror-")),
      `failed-normalize take archive must not be expected: ${JSON.stringify(failedEvents)}`,
    );
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

test("reconcile expects archive when any normalize-retry-share-failed marker exists (incl. exhausted), not for normalize-failure-only retries", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-reconcile-sharefail-"));
  const db = openDb(join(dataDir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Mom");
    const takesDir = join(dataDir, "takes");
    mkdirSync(takesDir, { recursive: true });
    const mirrorRoot = mirrorRootFor(dataDir);

    const seed = async (
      id: string,
      startedAt: string,
      events: string[],
      opts: { deleteMirrorArchive?: boolean } = {},
    ): Promise<{ archiveRel: string }> => {
      db.insertTake({
        id,
        personId: person.id,
        kind: "video",
        status: "saved",
        startedAt,
        lastSeenAt: startedAt,
        watchUrl: "https://drive.example/watch",
      });
      const original = join(takesDir, id);
      copyFileSync(WEBM_FIXTURE, original);
      for (const kind of events) db.recordEvent(id, kind);
      const take = db.getTake(id);
      assert.ok(take !== undefined);
      const p = await probe(original);
      const originalRel = remotePathFor(person, take, "original", p);
      const archiveRel = remotePathFor(person, take, "archive", p);
      const sidecarRel = remotePathFor(person, take, "sidecar", p);
      const writeBoth = (rel: string, bytes: string): void => {
        for (const root of [mirrorRoot, remote.remoteRoot]) {
          const full = join(root, rel);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, bytes);
        }
      };
      writeBoth(originalRel, "original bytes");
      writeBoth(sidecarRel, "{\"takeId\":\"" + id + "\"}\n");
      writeBoth(archiveRel, "archive bytes");
      if (opts.deleteMirrorArchive === true) {
        rmSync(join(mirrorRoot, archiveRel));
      }
      return { archiveRel };
    };

    // (b) failed-normalize → 5× share failure → exhausted: the last attempt
    // uploaded+verified the archive, so reconcile must expect it and flag a
    // deleted mirror copy.
    const exhaustedId = "takeid0000000031";
    const { archiveRel: exhaustedArchiveRel } = await seed(
      exhaustedId,
      "2026-12-13T14:42:00.000Z",
      [
        "failed-normalize",
        "normalize-retry-share-failed",
        "normalize-retry-share-failed",
        "normalize-retry-share-failed",
        "normalize-retry-share-failed",
        "normalize-retry-share-failed",
        "normalize-retries-exhausted",
      ],
      { deleteMirrorArchive: true },
    );
    // (d) retries that fail at NORMALIZE with no share markers: archive not expected.
    const normalizeFailId = "takeid0000000032";
    const { archiveRel: normalizeFailArchiveRel } = await seed(
      normalizeFailId,
      "2026-12-13T14:43:00.000Z",
      [
        "failed-normalize",
        "normalize-retry",
        "failed-normalize",
        "normalize-retry",
        "failed-normalize",
      ],
    );
    // Hide the failed attempter's archive from the expected check by removing
    // mirror only (remote remains) so an incorrect expectation surfaces.
    rmSync(join(mirrorRoot, normalizeFailArchiveRel));

    const result = await withRcloneConfigAsync(remote.config, () =>
      reconcileMirror({ db, dataDir, mirrorRoot, remoteRoot: "test:" }),
    );
    assert.deepEqual(result.missingLocal, [exhaustedArchiveRel]);
    assert.deepEqual(result.missingRemote, []);
    assert.deepEqual(result.drift, []);
    assert.ok(
      !result.missingLocal.concat(result.missingRemote, result.drift).includes(normalizeFailArchiveRel),
      "normalize-failure-only retry markers must not make the archive expected",
    );
    const exhaustedEvents = db.eventsForTake(exhaustedId).map((e) => e.kind);
    assert.ok(
      exhaustedEvents.includes("mirror-missing-local"),
      `exhausted-by-share-failures take must be reconciled: ${JSON.stringify(exhaustedEvents)}`,
    );
    const normalizeFailEvents = db.eventsForTake(normalizeFailId).map((e) => e.kind);
    assert.ok(
      !normalizeFailEvents.some((k) => k.startsWith("mirror-")),
      `normalize-failure-only retries must not expect the archive: ${JSON.stringify(normalizeFailEvents)}`,
    );
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

test("reconcile records mirror-check-failed for a local read error and continues the walk", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-reconcile-localerr-"));
  const db = openDb(join(dataDir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Mom");
    const takesDir = join(dataDir, "takes");
    mkdirSync(takesDir, { recursive: true });
    const mirrorRoot = mirrorRootFor(dataDir);

    const setupSaved = async (
      id: string,
      startedAt: string,
    ): Promise<{ archiveRel: string; sidecarRel: string }> => {
      db.insertTake({
        id,
        personId: person.id,
        kind: "video",
        status: "saved",
        startedAt,
        lastSeenAt: startedAt,
        watchUrl: "https://drive.example/watch",
      });
      const original = join(takesDir, id);
      copyFileSync(MP4_FIXTURE, original);
      const take = db.getTake(id);
      assert.ok(take !== undefined);
      const p = await probe(original);
      return {
        archiveRel: remotePathFor(person, take, "archive", p),
        sidecarRel: remotePathFor(person, take, "sidecar", p),
      };
    };

    // First take: local mirror archive path is a directory → reading it as a
    // file fails (EISDIR), deterministically even as root.
    const firstId = "takeid0000000021";
    const first = await setupSaved(firstId, "2026-12-13T14:40:00.000Z");
    const firstMirrorArchive = join(mirrorRoot, first.archiveRel);
    mkdirSync(firstMirrorArchive, { recursive: true });
    const firstRemoteArchive = join(remote.remoteRoot, first.archiveRel);
    mkdirSync(dirname(firstRemoteArchive), { recursive: true });
    writeFileSync(firstRemoteArchive, "remote bytes");
    const firstMirrorSidecar = join(mirrorRoot, first.sidecarRel);
    mkdirSync(dirname(firstMirrorSidecar), { recursive: true });
    writeFileSync(firstMirrorSidecar, "{\"ok\":true}\n");
    const firstRemoteSidecar = join(remote.remoteRoot, first.sidecarRel);
    mkdirSync(dirname(firstRemoteSidecar), { recursive: true });
    writeFileSync(firstRemoteSidecar, "{\"ok\":true}\n");

    // Second take: mirror sidecar missing — must still be reconciled after
    // the first take's local read error.
    const secondId = "takeid0000000022";
    const second = await setupSaved(secondId, "2026-12-13T14:45:00.000Z");
    for (const root of [mirrorRoot, remote.remoteRoot]) {
      const full = join(root, second.archiveRel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, "bytes");
    }
    const secondRemoteSidecar = join(remote.remoteRoot, second.sidecarRel);
    mkdirSync(dirname(secondRemoteSidecar), { recursive: true });
    writeFileSync(secondRemoteSidecar, "{\"ok\":true}\n");

    const result = await withRcloneConfigAsync(remote.config, () =>
      reconcileMirror({ db, dataDir, mirrorRoot, remoteRoot: "test:" }),
    );
    assert.deepEqual(result.missingLocal, [second.sidecarRel]);
    assert.ok(result.drift.includes(first.archiveRel), `drift: ${JSON.stringify(result.drift)}`);
    const firstEvents = db.eventsForTake(firstId);
    const checkFailed = firstEvents.find((e) => e.kind === "mirror-check-failed");
    assert.ok(checkFailed !== undefined, `events: ${JSON.stringify(firstEvents)}`);
    assert.ok(checkFailed.detail?.includes(first.archiveRel));
    const secondEvents = db.eventsForTake(secondId).map((e) => e.kind);
    assert.ok(
      secondEvents.includes("mirror-missing-local"),
      `subsequent take must still be reconciled: ${JSON.stringify(secondEvents)}`,
    );
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

test("mirror write sweeps only stale .tmp-* siblings and leaves fresh temps and non-tmp files untouched", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-drive-tmpsweep-"));
  const localDir = mkdtempSync(join(tmpdir(), "videolegacy-drive-tmpsrc-"));
  try {
    const local = join(localDir, "src.mp4");
    writeFileSync(local, "fresh bytes\n");
    const cfg = loadConfig({ DATA_DIR: dataDir, RCLONE_REMOTE: "test" });
    const drive = createDrive(cfg);
    const rel = "Family Stories/Mom/2026/2026-12-13 1430 — video.mp4";
    const mirrorFile = join(mirrorRootFor(dataDir), rel);
    const destDir = dirname(mirrorFile);

    await withRcloneConfigAsync(remote.config, async () => {
      await drive.copyToDrive(local, rel);
      const stale = `${mirrorFile}.tmp-999999-1700000000000-deadbeef`;
      const otherStale = join(destDir, "another — video.json.tmp-1-2-abc123");
      const fresh = `${mirrorFile}.tmp-${process.pid}-${Date.now()}-livewrite`;
      const nonTmp = join(destDir, "notes.txt");
      writeFileSync(stale, "stale temp bytes");
      writeFileSync(otherStale, "stale temp bytes");
      writeFileSync(fresh, "live temp bytes");
      writeFileSync(nonTmp, "keep me");
      // Backdate the two stale temps well past the reclaim threshold; the
      // fresh temp keeps its current mtime (a live concurrent copy's window).
      const staleWhen = new Date(Date.now() - 60 * 60_000);
      utimesSync(stale, staleWhen, staleWhen);
      utimesSync(otherStale, staleWhen, staleWhen);

      await drive.copyToDrive(local, rel);
      assert.equal(existsSync(stale), false, "the stale .tmp-* sibling must be reclaimed");
      assert.equal(existsSync(otherStale), false, "all stale .tmp-* siblings are swept");
      assert.equal(existsSync(fresh), true, "a fresh .tmp-* file (live mtime) must NOT be swept");
      assert.equal(readFileSync(fresh, "utf8"), "live temp bytes");
      assert.equal(existsSync(nonTmp), true, "non-tmp files are never touched");
      assert.equal(readFileSync(nonTmp, "utf8"), "keep me");
      assert.equal(readFileSync(mirrorFile, "utf8"), "fresh bytes\n");
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(localDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The real drive wired into the pipeline — progresses past failed-upload.
// ---------------------------------------------------------------------------

test("real drive + local remote: a take progresses past failed-upload (copy/verify/mirror, then failed-share marker)", async () => {
  const remote = makeLocalRemote();
  const dataDir = mkdtempSync(join(tmpdir(), "videolegacy-drive-pipeline-"));
  const db = openDb(join(dataDir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Mom");
    const takeId = "takeid0000000003";
    const startedAt = "2026-12-13T14:20:33.000Z";
    db.insertTake({
      id: takeId,
      personId: person.id,
      kind: "video",
      status: "finalizing",
      startedAt,
      lastSeenAt: startedAt,
    });
    const takesDir = join(dataDir, "takes");
    mkdirSync(takesDir, { recursive: true });
    copyFileSync(MP4_FIXTURE, join(takesDir, takeId));

    const cfg = loadConfig({ DATA_DIR: dataDir, RCLONE_REMOTE: "test" });
    const drive = createDrive(cfg);
    const failures: string[] = [];
    const arrivals: string[] = [];
    const notify: Notify = {
      async arrivalEmail(take) {
        arrivals.push(take.id);
      },
      async failureEmail(take, _person, reason) {
        failures.push(`${take.id}:${reason}`);
      },
    };
    const pipeline = createPipeline({ db, dataDir, drive, notify, log: () => {} });

    await withRcloneConfigAsync(remote.config, () => pipeline.processTake(takeId));

    const row = db.getTake(takeId);
    assert.ok(row !== undefined);
    assert.equal(row.status, "failed");
    assert.equal(row.watch_url, null);
    const events = db.eventsForTake(takeId);
    const kinds = events.map((e) => e.kind);
    assert.ok(kinds.includes("failed-share"), `events: ${JSON.stringify(events)}`);
    assert.ok(!kinds.includes("failed-upload"), "the upload itself must succeed against the local remote");
    const shareEvent = events.find((e) => e.kind === "failed-share");
    assert.ok(shareEvent?.detail?.includes(LINK_NOT_SUPPORTED_MARKER));
    assert.equal(arrivals.length, 0);
    assert.equal(failures.length, 1);

    // The Drive copy and the mirror both hold the archive copy (and sidecar);
    // the local staging bytes are retained untouched (I3/I6).
    const remoteFiles = walkFiles(remote.remoteRoot);
    const mirrorFiles = walkFiles(mirrorRootFor(dataDir));
    assert.ok(remoteFiles.some((f) => f.endsWith(" — video.mp4")), `remote: ${remoteFiles.join(", ")}`);
    assert.ok(remoteFiles.some((f) => f.endsWith(" — video.json")), `remote: ${remoteFiles.join(", ")}`);
    assert.ok(mirrorFiles.some((f) => f.endsWith(" — video.mp4")), `mirror: ${mirrorFiles.join(", ")}`);
    assert.ok(mirrorFiles.some((f) => f.endsWith(" — video.json")), `mirror: ${mirrorFiles.join(", ")}`);
    assert.ok(existsSync(join(takesDir, takeId)));
    assert.ok(existsSync(`${join(takesDir, takeId)}.mp4`));
    assert.ok(existsSync(`${join(takesDir, takeId)}.json`));
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(remote.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// rclone binary presence check (unit + boot-time plain-language event).
// ---------------------------------------------------------------------------

test("checkRclone reports a missing binary in plain language and accepts a working one", () => {
  const missing = checkRclone("/nonexistent-dir/rclone");
  assert.equal(missing.available, false);
  assert.equal(missing.binary, null);
  assert.ok(missing.message !== undefined);
  assert.match(missing.message, /rclone/);
  assert.match(missing.message, /scripts\/e2e-env\.sh/);

  const dir = mkdtempSync(join(tmpdir(), "videolegacy-drive-check-"));
  try {
    const fake = makeFakeRclone(dir);
    const ok = checkRclone(fake.path);
    assert.equal(ok.available, true);
    assert.equal(ok.binary, fake.path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("boot without rclone emits the plain-language missing-rclone event and still serves health", async () => {
  const entry = resolve(dirname(fileURLToPath(import.meta.url)), "../src/index.js");
  // The released ephemeral port can be grabbed by a parallel test file (or
  // the OS can hand the same port to both probes) before the child binds;
  // retry on EADDRINUSE with fresh ports so the pin is not port-race flaky.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const dir = mkdtempSync(join(tmpdir(), "videolegacy-boot-rclone-"));
    const publicPort = await freePort();
    let adminPort = await freePort();
    while (adminPort === publicPort) {
      adminPort = await freePort();
    }
    const child = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        PORT: String(publicPort),
        ADMIN_PORT: String(adminPort),
        DATA_DIR: dir,
        DB_PATH: join(dir, "test.db"),
        BASE_URL: `http://localhost:${publicPort}`,
        PATH: "/nonexistent-bin",
        RCLONE_PATH: "/nonexistent-bin/rclone",
        RCLONE_REMOTE: "test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        if (child.exitCode !== null) {
          throw new Error(`server exited ${child.exitCode} before health; output:\n${output}`);
        }
        try {
          const res = await fetch(`http://127.0.0.1:${publicPort}/api/health`);
          if (res.ok) break;
        } catch {
          // not up yet
        }
        if (Date.now() > deadline) {
          throw new Error(`server never became healthy; output:\n${output}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.match(output, /rclone is not available/);
      assert.match(output, /scripts\/e2e-env\.sh/);
      return;
    } catch (err) {
      if (attempt < 3 && /EADDRINUSE/.test(output)) {
        continue;
      }
      throw err;
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolveExit) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolveExit();
          }, 3_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolveExit();
          });
        });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("boot creates a nested non-existent DB_PATH parent directory", async () => {
  const entry = resolve(dirname(fileURLToPath(import.meta.url)), "../src/index.js");
  for (let attempt = 1; attempt <= 3; attempt++) {
    const dir = mkdtempSync(join(tmpdir(), "videolegacy-boot-nesteddb-"));
    const publicPort = await freePort();
    let adminPort = await freePort();
    while (adminPort === publicPort) {
      adminPort = await freePort();
    }
    const nestedDb = join(dir, "deeply", "nested", "dbdir", "videolegacy.db");
    const child = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        PORT: String(publicPort),
        ADMIN_PORT: String(adminPort),
        DATA_DIR: join(dir, "data"),
        DB_PATH: nestedDb,
        BASE_URL: `http://localhost:${publicPort}`,
        PATH: "/nonexistent-bin",
        RCLONE_PATH: "/nonexistent-bin/rclone",
        RCLONE_REMOTE: "test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        if (child.exitCode !== null) {
          throw new Error(`server exited ${child.exitCode} before health; output:\n${output}`);
        }
        try {
          const res = await fetch(`http://127.0.0.1:${publicPort}/api/health`);
          if (res.ok) break;
        } catch {
          // not up yet
        }
        if (Date.now() > deadline) {
          throw new Error(`server never became healthy; output:\n${output}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(existsSync(nestedDb), `nested db parent was not created: ${nestedDb}`);
      return;
    } catch (err) {
      if (attempt < 3 && /EADDRINUSE/.test(output)) {
        continue;
      }
      throw err;
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolveExit) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolveExit();
          }, 3_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolveExit();
          });
        });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probeServer = createTcpServer();
    probeServer.on("error", reject);
    probeServer.listen(0, "127.0.0.1", () => {
      const address = probeServer.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      const { port } = address;
      probeServer.close(() => resolvePort(port));
    });
  });
}
