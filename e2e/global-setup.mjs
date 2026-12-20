/**
 * The e2e server fixture — runs once per `npm run e2e` (globalSetup):
 *
 *   1. build (tsc) so dist/ is never stale,
 *   2. temp DATA_DIR + DB_PATH under the OS tmpdir,
 *   3. seed one person + one active token via the real `Db`,
 *   4. boot the compiled server (`dist/server/src/index.js`) with env —
 *      the same env surface production uses (PORT/ADMIN_PORT/DATA_DIR/
 *      DB_PATH/BASE_URL/RCLONE_CONFIG/RCLONE_REMOTE + a short
 *      BACKSTOP_MINUTES for the literal-reload spec), with a throwaway
 *      rclone config pointing a local alias remote at <runDir>/drive (no
 *      credentials — Task 10's real drive path runs end-to-end). A tiny
 *      wrapper delegates every rclone subcommand except `link` (which
 *      returns a deterministic URL) so e2e takes reach terminal `saved`;
 *   5. wait for /api/health,
 *   6. hand the runtime to the specs via process.env
 *      VIDEOLEGACY_E2E_RUNTIME (the documented globalSetup→tests channel;
 *      read it inside tests, never at module load),
 *   7. teardown (returned, so it runs even when tests fail): stop the
 *      server, remove the temp tree.
 *
 * Ports are picked from the OS's free pool so a leftover server from a
 * crashed run can never collide with (or be mistaken for) this one.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer as createTcpServer } from "node:net";
import { ffmpeg, rcloneBinary } from "./dev-host-env.mjs";

const e2eDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = join(e2eDir, "..");
const serverEntry = join(repoRoot, "dist/server/src/index.js");

const HEALTH_TIMEOUT_MS = 30_000;

export default async function globalSetup() {
  build();

  const publicPort = await reservePort();
  const adminPort = await reservePort();
  const baseUrl = `http://localhost:${publicPort}`;

  const runDir = mkdtempSync(join(tmpdir(), "videolegacy-e2e-"));
  const dataDir = join(runDir, "data");
  const dbPath = join(runDir, "videolegacy.db");
  const driveDir = join(runDir, "drive");
  const portraitFeed = join(runDir, "portrait-feed.y4m");
  const rcloneConfig = join(runDir, "rclone.conf");
  const rcloneWrapper = join(runDir, "rclone-e2e");
  const adminToken = "e2e-admin-token";
  let person;
  let token;
  try {
    mkdirSync(driveDir, { recursive: true });
    // Portrait fake-camera feed for the viewport-fit spec: Chromium's
    // --use-fake-device-for-media-stream default is 640×480 landscape, which
    // never exercises the real phone's tall 9:16 preview. 360×640 is exact
    // 9:16 with even dimensions and, because its height (640) is ≤ the app's
    // ideal 720, Chromium's fake file capture delivers it natively (540×960
    // gets crop-and-scaled to 540×720 by the captureConstraints 720-height
    // ideal). Generated fresh into the run dir, never the repo.
    const feedGen = ffmpeg([
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=360x640:rate=15",
      "-t", "6", "-pix_fmt", "yuv420p", "-f", "yuv4mpegpipe", portraitFeed,
    ]);
    if (feedGen.error !== undefined || feedGen.status !== 0) {
      throw new Error(
        `e2e portrait feed generation failed: ${feedGen.stderr || String(feedGen.error)}`,
      );
    }
    const rclone = rcloneBinary();
    const rcloneSetup = spawnSync(
      rclone,
      ["config", "create", "e2e", "alias", `remote=${driveDir}`],
      { env: { ...process.env, RCLONE_CONFIG: rcloneConfig }, encoding: "utf8" },
    );
    if (rcloneSetup.error !== undefined || rcloneSetup.status !== 0) {
      throw new Error(
        `e2e rclone config create failed: ${rcloneSetup.stderr || String(rcloneSetup.error)}`,
      );
    }
    // The local alias backend cannot create public links, which would force
    // every e2e take into the failed-share terminal state. Wrap the real
    // binary so only `rclone link` gets a deterministic synthetic URL; every
    // other subcommand (version/copyto/lsjson/...) delegates to the real
    // pinned rclone. This lets the reload spec assert the terminal `saved`
    // disposition without changing production code.
    writeFileSync(
      rcloneWrapper,
      `#!/bin/sh\nif [ "$1" = "link" ]; then\n  printf '%s\\n' "https://drive.example/e2e-link"\n  exit 0\nfi\nexec '${rclone.replace(/'/g, "'\\''")}' "$@"\n`,
    );
    chmodSync(rcloneWrapper, 0o755);

    // Seed via the real store: one person, one active link. The token is
    // minted by Db.issueToken and only its sha256 is stored — the raw token
    // rides the URL this returns, exactly as the admin flow will hand it out.
    const { openDb } = await import(pathToFileURL(join(repoRoot, "dist/server/src/db.js")).href);
    const db = openDb(dbPath, baseUrl, adminToken);
    // The email exists so the identity ladder's code emails have somewhere
    // to go (Task 8's e2e spec drives the wall's email-code flow).
    person = db.createPerson("Mom", "mom@example.com");
    const { url } = db.issueToken(person.id);
    db.close();
    token = url.slice(url.lastIndexOf("/") + 1);
  } catch (err) {
    // Setup failed before the server/teardown existed: remove the temp
    // run dir (including any partial y4m) before rethrowing loudly.
    rmSync(runDir, { recursive: true, force: true });
    throw err;
  }

  const server = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(publicPort),
      ADMIN_PORT: String(adminPort),
      ADMIN_TOKEN: adminToken,
      DATA_DIR: dataDir,
      DB_PATH: dbPath,
      BASE_URL: baseUrl,
      RCLONE_CONFIG: rcloneConfig,
      RCLONE_REMOTE: "e2e",
      // The wrapper delegates everything except `link` to the resolved
      // binary (the dev-host fallback path is not on PATH).
      RCLONE_PATH: rcloneWrapper,
      // Short finalize backstop for the literal-reload spec: the unload
      // path's flush may not resolve before Chromium tears the page down,
      // so the take stays open and the backstop finalizes the intact
      // stream from what landed (the spec §6.3 contract).
      BACKSTOP_MINUTES: "1",
      // Task 11: empty SMTP/Telegram config — the e2e server constructs the
      // real notify wiring, and unconfigured mail is an honest no-op (no
      // real sends, no network, no slowdown). Real credentials are a Task 13
      // runbook step.
      SMTP_HOST: "",
      SMTP_PORT: "",
      SMTP_USER: "",
      SMTP_PASS: "",
      SMTP_FROM: "",
      SMTP_TO: "",
      TELEGRAM_TOKEN: "",
      TELEGRAM_CHAT_ID: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const serverLog = [];
  server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
  server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

  try {
    await waitForHealth(`${baseUrl}/api/health`);
  } catch (err) {
    await stopServer(server);
    rmSync(runDir, { recursive: true, force: true });
    throw new Error(
      `e2e server never became healthy at ${baseUrl}: ${err instanceof Error ? err.message : String(err)}
server output:
${serverLog.join("")}`,
    );
  }

  process.env.VIDEOLEGACY_E2E_RUNTIME = JSON.stringify({
    baseUrl,
    adminUrl: `http://127.0.0.1:${adminPort}`,
    adminToken,
    token,
    personId: person.id,
    dataDir,
    dbPath,
    driveDir,
    mirrorDir: join(dataDir, "mirror"),
    portraitFeed,
    portraitFeedSize: { width: 360, height: 640 },
  });
  console.log(`[e2e] server ${baseUrl} (admin :${adminPort}) — data ${dataDir}, person "Mom", token ${token}`);

  return async () => {
    await stopServer(server);
    rmSync(runDir, { recursive: true, force: true });
    delete process.env.VIDEOLEGACY_E2E_RUNTIME;
  };
}

/** tsc, unconditionally: a stale dist is the worst kind of false e2e result. */
function build() {
  const res = spawnSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`npm run build failed (exit ${res.status}) — fix the build before e2e`);
  }
}

/** One free TCP port from the OS (listened on and released immediately). */
function reservePort() {
  return new Promise((resolve, reject) => {
    const probe = createTcpServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      throw new Error(`no healthy response within ${HEALTH_TIMEOUT_MS} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function stopServer(server) {
  if (server.exitCode !== null) {
    return;
  }
  server.kill("SIGTERM");
  await new Promise((resolve) => {
    const escalate = setTimeout(() => server.kill("SIGKILL"), 5_000);
    server.once("exit", () => {
      clearTimeout(escalate);
      resolve();
    });
  });
}
