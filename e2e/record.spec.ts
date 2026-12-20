/**
 * The walking-skeleton e2e — spec §6.3 (capture and upload) and §6.7
 * (failure modes) against the REAL server, page, and queue on localhost
 * (a secure context, spec C1). Chromium's fake media provides the camera
 * and mic; MediaRecorder produces a real container, so ffprobe verifies
 * the take file the way the Task-9 pipeline will.
 *
 * Nine specs — the plan's Task 7 three, the two pilot findings, the
 * identity-ladder wall, the final-review unload/double-tap spec, the
 * admin browser smoke, and the viewport-fit reproduction:
 *
 *  1. full flow — greeting → 3 s recording → stop → chunked PUTs ≤ 15 MB
 *     (I5) → one intact file under <dataDir>/takes/ (ffprobe: valid
 *     container, duration ≥ 2 s) → the saved screen → saved terminal;
 *  2. offline context close mid-recording (finish never lands) → §6.7's
 *     tab-discard banner offering the still-open take ("We saved N minutes
 *     from earlier", bytes > 0) — NOT a literal reload;
 *  3. sustained chunk-route failure → §6.7's overflow path: the queue cap
 *     (via the page's e2e-only seam, see queueCapBytes in web/recorder.js)
 *     stops the recording politely — "Your internet paused — we saved N
 *     minutes" — and the take finalizes with what was uploaded;
 *  4. portrait viewport (the pilot's layout finding) — §6.2 "the person's
 *     own face large": in portrait the preview fills the available
 *     height, the recording state is vertically centered, and the stop
 *     button stays on-screen (no dead bottom space);
 *  5. voice-after-voice (the pilot's waveform finding) — the second voice
 *     take's waveform canvas keeps drawing: one running AudioContext for
 *     the page (the read-only __E2E_WAVEFORM probe) and live canvas
 *     snapshots that differ;
 *  6. Task 8's addition — the identity ladder's wall: a second device (a
 *     fresh context) meets the email-code wall; typing the code remembers
 *     the device and reloads the CURRENT live link (never rotating it or
 *     wiping device A);
 *  7. final-review literal reload + double-tap: two rapid Record taps make
 *     exactly one take; a literal reload mid-recording reaches terminal
 *     `saved` with an ffprobe-valid file (real closing moov when MP4);
 *  8. admin browser smoke: header-loaded admin page adds a person, toggles
 *     the device_wall tunable, and has the distinct Revoke-only control;
 *  9. viewport fit (the owner's real-phone demo): with a portrait 360×640
 *     fake camera feed, the recording view fits a 390×844 phone with no
 *     page scroll and the stop button/timer/hint on-screen — in both
 *     portrait and short landscape — while the recorded file keeps the
 *     feed's full 360×640 dimensions (the preview's cover crop is
 *     display-only).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { chromium, test, expect } from "playwright/test";
import { devHostBrowserEnv, ffprobe } from "./dev-host-env.mjs";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** `window.__E2E_QUEUE_CAP_BYTES` — the page's one e2e-only knob. */
const E2E_QUEUE_CAP_BYTES = 120_000;
/** I5: request bodies ≤ 15 MB (the server rejects anything over anyway). */
const MAX_BODY_BYTES = 15_728_640;
/** Every PUT the upload queue sends: `/api/takes/<id>/chunk?offset=N`. */
const CHUNK_URL = /\/api\/takes\/([^/]+)\/chunk/;

/** The runtime globalSetup seeded — read inside tests, never at module load. */
function runtime() {
  const raw = process.env.VIDEOLEGACY_E2E_RUNTIME;
  if (raw === undefined) {
    throw new Error("VIDEOLEGACY_E2E_RUNTIME is not set — global-setup did not run");
  }
  return JSON.parse(raw);
}

function takeIdFromChunkUrl(url) {
  return new URL(url).pathname.split("/")[3];
}

/**
 * Task 8's identity ladder, honestly: the device registry is person-scoped
 * and every spec gets a FRESH Playwright context — a cookie-less second
 * device. A spec that re-used the previous spec's registry state would be
 * walled (code-required) before its greeting. So each spec starts the way
 * the admin flow hands a link out: rotate the person's token and reset
 * the registry with it (the rotation-reset rule, spec §6.1a) — the spec's
 * first page load is then the fresh link's first device: GRACE, the
 * walking skeleton's primary path, wall on. Spec 2's re-open in the SAME
 * context keeps the vl_dev cookie and exercises the remembered path.
 *
 * @param {{dbPath: string, personId: number, baseUrl: string, adminToken: string}} rt
 * @returns {Promise<string>} the fresh slug-tail token
 */
async function freshLink(rt) {
  const { openDb } = await import(
    pathToFileURL(join(repoRoot, "dist/server/src/db.js")).href
  );
  const db = openDb(rt.dbPath, rt.baseUrl, rt.adminToken);
  try {
    db.clearDevices(rt.personId);
    const { url } = db.issueToken(rt.personId);
    return url.slice(url.lastIndexOf("/") + 1);
  } finally {
    db.close();
  }
}

/** The take row, straight from the seeded store (read-only connection). */
function takeRow(dbPath, takeId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare("SELECT id, kind, status, bytes, mime, watch_url, device FROM takes WHERE id = ?")
      .get(takeId);
  } finally {
    db.close();
  }
}

/** Top-level MP4 atom order (moov before mdat = faststart / real closing moov). */
function mp4AtomOrder(file) {
  const buf = readFileSync(file);
  const order = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    order.push(type);
    if (size < 8) break;
    off += size;
  }
  return order;
}

/** The take's pipeline event kinds, in order (read-only connection). */
function takeEventKinds(dbPath, takeId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare("SELECT kind FROM events WHERE take_id = ? ORDER BY id").all(takeId).map((e) => e.kind);
  } finally {
    db.close();
  }
}

/** Delete-request rows for a take (read-only connection). */
function deleteRequestsFor(dbPath, takeId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare("SELECT id, person_id, take_id, requested_at, status FROM delete_requests WHERE take_id = ?")
      .all(takeId);
  } finally {
    db.close();
  }
}

/** All files under a directory (recursive), for the Drive/mirror assertions. */
function walkFiles(root) {
  if (!existsSync(root)) return [];
  const out = [];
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

test("full flow: fake camera → chunks ≤ 15 MB → one intact, ffprobe-valid file → Saved", async ({ page }) => {
  const rt = runtime();
  const token = await freshLink(rt);

  const chunkSizes = [];
  let takeId = "";
  await page.route(CHUNK_URL, async (route) => {
    takeId = takeIdFromChunkUrl(route.request().url());
    const body = route.request().postDataBuffer();
    if (body !== null) {
      chunkSizes.push(body.byteLength);
    }
    await route.continue();
  });

  await page.goto(`${rt.baseUrl}/r/${token}`);
  await expect(page.locator("#state-greeting")).toBeVisible();
  await expect(page.locator("#greeting-title")).toHaveText("Hi Mom. 💜");

  await page.click("#record-video");
  await expect(page.locator("#state-recording")).toBeVisible();

  // the ~3 s of recording, gated on the page's own clock instead of a
  // wall-clock sleep: #elapsed is the recording state's huge M:SS digits,
  // re-rendered by the page's 250 ms timer from the take's start — poll
  // it until the page itself attests ≥ 3 s of capture (a dead recording
  // UI fails loudly here rather than sleeping past it). The ffprobe
  // duration ≥ 2 s assertion below stays the real backstop.
  await expect
    .poll(
      async () => {
        const text = await page.locator("#elapsed").textContent();
        const [minutes, seconds] = (text ?? "").split(":").map(Number);
        if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) {
          return 0;
        }
        return minutes * 60 + seconds;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(3);
  await page.click("#stop-button");

  // "Saved" shows the moment the take is durable server-side — and the
  // page only renders it after flush() acked every chunk, so the file on
  // disk is complete by the time this passes.
  await expect(page.locator("#state-saved")).toBeVisible();
  await expect(page.locator("#saved-title")).toHaveText("✔ Saved, Mom.");
  await expect(page.locator("#saved-line")).toHaveText("Less than a minute of story is safe.");

  // Task 12's saved-screen delete-request control: the click posts to the
  // public route, records the row (nothing is deleted) and shows the
  // exact confirmation copy.
  expect(takeId).not.toBe("");
  await page.click("#delete-request");
  await expect(page.locator("#delete-request-status")).toHaveText(
    "Josh will take care of it. Nothing is deleted by this page.",
  );
  await expect(page.locator("#delete-request")).toBeHidden();
  expect(deleteRequestsFor(rt.dbPath, takeId).length).toBe(1);
  expect(deleteRequestsFor(rt.dbPath, takeId)[0].status).toBe("open");

  // I5: chunk PUTs happened and every body was within the ceiling
  expect(chunkSizes.length).toBeGreaterThan(0);
  for (const size of chunkSizes) {
    expect(size, "chunk request body exceeds I5's 15 MB ceiling").toBeLessThanOrEqual(MAX_BODY_BYTES);
  }

  // the take file exists under <dataDir>/takes/ and is intact
  expect(takeId).not.toBe("");
  const takeFile = join(rt.dataDir, "takes", takeId);
  expect(existsSync(takeFile), `take file ${takeFile} is missing`).toBe(true);
  const fileSize = statSync(takeFile).size;
  expect(fileSize).toBeGreaterThan(0);

  // server bookkeeping matches the file: row bytes == file bytes and the
  // reported mime is the page's probed ladder rung. Status is polled
  // separately below: the Task-9 pipeline owns finalizing → saved from
  // here on.
  const row = takeRow(rt.dbPath, takeId);
  expect(row.bytes, "row.bytes must equal the file's size on disk").toBe(fileSize);
  expect(row.mime).toMatch(/^video\//);

  // The e2e rclone wrapper returns a synthetic URL for `link` while
  // delegating copy/verify to the real local alias remote (global-setup),
  // so the whole pipeline completes: archiving, sidecar, share link,
  // status `saved`, the remote + mirror files, and nothing local deleted.
  await expect
    .poll(
      async () => {
        const res = await fetch(`${rt.baseUrl}/api/takes/${takeId}`);
        return (await res.json()).status;
      },
      { timeout: 15_000 },
    )
    .toBe("saved");
  const statusBody = await (await fetch(`${rt.baseUrl}/api/takes/${takeId}`)).json();
  expect(statusBody.watchUrl).toBe("https://drive.example/e2e-link");
  const kinds = takeEventKinds(rt.dbPath, takeId);
  expect(kinds, `events: ${kinds.join(", ")}`).not.toContain("failed-upload");
  expect(kinds).not.toContain("failed-share");
  // The sidecar carries the spec's device field (the page sends its
  // compact navigator descriptor on create).
  expect(typeof takeRow(rt.dbPath, takeId).device).toBe("string");
  const remoteFiles = walkFiles(rt.driveDir);
  const mirrorFiles = walkFiles(rt.mirrorDir);
  expect(remoteFiles.length, "the Drive remote must hold the uploaded archive files").toBeGreaterThan(0);
  expect(mirrorFiles.length, "the local mirror must hold the same archive files (I6)").toBeGreaterThan(0);
  expect(
    mirrorFiles.some((f) => f.endsWith(" — video.json")),
    `mirror files: ${mirrorFiles.join(", ")}`,
  ).toBe(true);

  // I3/I6 after the pipeline ran: the local mirror is the second location
  // of record — the take file is retained untouched, never deleted.
  expect(existsSync(takeFile), `take file ${takeFile} must survive the pipeline (I3/I6)`).toBe(true);
  expect(statSync(takeFile).size).toBe(fileSize);

  // ffprobe (the server's own verifier — §6.3 order 2): a valid container
  // carrying at least 2 s of story
  const probe = ffprobe([
    "-v", "error",
    "-show_entries", "format=duration,format_name",
    "-of", "json",
    takeFile,
  ]);
  expect(probe.status, `ffprobe stderr: ${probe.stderr}`).toBe(0);
  const format = JSON.parse(probe.stdout).format;
  expect(Number(format.duration)).toBeGreaterThanOrEqual(2);
  expect(String(format.format_name)).toMatch(/mp4|mov|webm|matroska/);
});

test("offline context close mid-recording → the open-take banner offers what was saved (§6.7 tab-discard, finish never lands)", async ({ page }) => {
  const rt = runtime();
  const token = await freshLink(rt);

  await page.goto(`${rt.baseUrl}/r/${token}`);
  await expect(page.locator("#greeting-title")).toHaveText("Hi Mom. 💜");
  await page.click("#record-video");
  await expect(page.locator("#state-recording")).toBeVisible();

  // wait until the server truly holds bytes (the first chunk's 200), not
  // a wall-clock guess
  await page.waitForResponse(
    (res) => CHUNK_URL.test(res.url()) && res.status() === 200,
    { timeout: 15_000 },
  );

  // §6.7's banner serves deaths whose finish never lands. This spec is
  // NOT a literal reload (the separate "literal reload mid-recording"
  // spec covers the healthy-reload path): it deliberately makes the
  // finish fail to land by taking the context offline at the moment the
  // page closes (context-level offline emulation blocks even keepalive
  // requests), then brings the network back and re-opens the link. The
  // open take is still open server-side with durable bytes → banner.
  await page.context().setOffline(true);
  await page.close();
  await page.context().setOffline(false);
  const page2 = await page.context().newPage();
  // same context = the vl_dev cookie the first load set (grace): this
  // re-open is the REMEMBERED rung of the ladder — and the behavioral pin
  // that Chromium keeps the wall's Secure cookie on http://localhost.
  await page2.goto(`${rt.baseUrl}/r/${token}`);

  await expect(page2.locator("#open-take-banner")).toBeVisible();
  await expect(page2.locator("#banner-line")).toHaveText("We saved less than a minute from earlier.");
  // §6.2's one-primary rule: while the banner decides, no record buttons
  await expect(page2.locator("#record-video")).toBeHidden();

  // server truth: the take is still open with durable bytes. Node's fetch
  // has no cookie jar — carry the browser's vl_dev cookie by hand so this
  // stays the remembered device, not a wallable second one.
  const [vlDev] = (await page2.context().cookies(rt.baseUrl)).filter((c) => c.name === "vl_dev");
  const person = await (
    await fetch(`${rt.baseUrl}/api/person?token=${token}`, {
      headers: vlDev ? { cookie: `vl_dev=${vlDev.value}` } : {},
    })
  ).json();
  expect(person.openTake).not.toBeNull();
  expect(person.openTake.bytes).toBeGreaterThan(0);

  // "Keep it" finishes the open take now → the saved screen
  await page2.click("#banner-keep");
  await expect(page2.locator("#state-saved")).toBeVisible();
  await expect(page2.locator("#saved-title")).toHaveText("✔ Saved, Mom.");
});

test("literal reload mid-recording: double-tap makes one take, reload completes saved with an ffprobe-valid file", async ({ page }) => {
  test.setTimeout(130_000);
  const rt = runtime();
  const token = await freshLink(rt);

  let takePosts = 0;
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/takes") {
      takePosts += 1;
    }
  });

  await page.goto(`${rt.baseUrl}/r/${token}`);
  await expect(page.locator("#greeting-title")).toHaveText("Hi Mom. 💜");

  const createdPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "POST" &&
      new URL(res.url()).pathname === "/api/takes" &&
      res.status() === 201,
  );
  // Two synchronous taps before the first await settles — the in-flight
  // preparing guard must collapse them into exactly one take POST.
  await page.evaluate(() => {
    const btn = document.getElementById("record-video");
    btn.click();
    btn.click();
  });
  const created = await createdPromise;
  const { takeId } = await created.json();
  await expect(page.locator("#state-recording")).toBeVisible();

  const firstChunk = page.waitForResponse(
    (res) => CHUNK_URL.test(res.url()) && res.status() === 200,
    { timeout: 20_000 },
  );
  await expect
    .poll(
      async () => {
        const text = await page.locator("#elapsed").textContent();
        const [minutes, seconds] = (text ?? "").split(":").map(Number);
        if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return 0;
        return minutes * 60 + seconds;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(3);
  await firstChunk;
  expect(takePosts, "two rapid taps must create exactly one take").toBe(1);

  // Literal healthy reload mid-recording: no Keep click afterwards.
  await page.reload();

  // §6.3 order 6 + goal 3: the unload path stops → awaits the final chunk
  // → flushes; finish lands only after the flush resolves, otherwise the
  // take stays open and the short configured backstop finalizes the
  // intact stream from the bytes that landed. Either way terminal `saved`.
  await expect
    .poll(
      async () => {
        const res = await fetch(`${rt.baseUrl}/api/takes/${takeId}`);
        const body = await res.json();
        return body.status;
      },
      { timeout: 110_000, intervals: [2_000] },
    )
    .toBe("saved");
  const status = await (await fetch(`${rt.baseUrl}/api/takes/${takeId}`)).json();
  expect(status.watchUrl).toBe("https://drive.example/e2e-link");

  const takeFile = join(rt.dataDir, "takes", takeId);
  expect(existsSync(takeFile)).toBe(true);
  const probe = ffprobe([
    "-v", "error",
    "-show_entries", "format=duration,format_name",
    "-of", "json",
    takeFile,
  ]);
  expect(probe.status, `ffprobe stderr: ${probe.stderr}`).toBe(0);
  const format = JSON.parse(probe.stdout).format;
  expect(Number(format.duration)).toBeGreaterThanOrEqual(2);
  expect(String(format.format_name)).toMatch(/mp4|mov|webm|matroska/);
  if (/mp4|mov/.test(String(format.format_name))) {
    const order = mp4AtomOrder(takeFile);
    expect(
      order.indexOf("moov"),
      `MP4 must carry a real closing moov before mdat (order: ${order.join(",")})`,
    ).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("moov")).toBeLessThan(order.indexOf("mdat"));
  }
});

test("sustained chunk failure stops politely at the queue cap (§6.7 network down > cap)", async ({ page }) => {
  const rt = runtime();
  const token = await freshLink(rt);

  // The page's e2e-only cap seam: the real 30 MB cap needs ~12 minutes at
  // fake-media bitrates (~40–50 KB/s); 120 KB crosses it in a few seconds
  // — the REAL overflow path (onOverflow → polite stop), just sooner.
  await page.addInitScript(`window.__E2E_QUEUE_CAP_BYTES = ${E2E_QUEUE_CAP_BYTES};`);

  // The network is down for every chunk PUT, sustained: the plan's 10 s
  // window is the outage that must reach the cap; with the seam the cap
  // is reached well inside it, and the outage simply persists.
  let takeId = "";
  await page.route(CHUNK_URL, (route) => {
    takeId = takeIdFromChunkUrl(route.request().url());
    return route.abort();
  });

  await page.goto(`${rt.baseUrl}/r/${token}`);
  await page.click("#record-video");
  await expect(page.locator("#state-recording")).toBeVisible();

  // the polite stop: §6.7's overflow copy
  await expect(page.locator("#state-interrupted")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("#interrupted-title")).toHaveText("Your internet paused");
  await expect(page.locator("#interrupted-line")).toHaveText("We saved less than a minute.");
  // bytes were dropped by the cap — "Nothing was lost" must NOT appear
  await expect(page.locator("#nothing-lost")).toBeHidden();

  // §6.7's data column: "take finalized with what's uploaded" (here:
  // nothing was acked) — the page's background finish after the stop.
  // The take reaches finalizing and the Task-9 pipeline picks it up
  // immediately: every chunk PUT was aborted, and ingest creates the take
  // file only on the first successful append, so this take's file was
  // never created — the pinned missing-file disposition (`failed` + a
  // `take-file-missing` event, nothing deleted), so polling to `failed`
  // proves BOTH that the finish landed and that the worker processed
  // the take honestly.
  expect(takeId).not.toBe("");
  await expect
    .poll(
      async () => {
        const res = await fetch(`${rt.baseUrl}/api/takes/${takeId}`);
        return (await res.json()).status;
      },
      { timeout: 10_000 },
    )
    .toBe("failed");
  // self-verifying comment: the disposition above is the one that actually
  // fired — the missing-file event, not the empty-file one
  expect(takeEventKinds(rt.dbPath, takeId)).toContain("take-file-missing");
});

test("portrait: the preview dominates the recording state — centered, no dead space (pilot finding)", async ({ page }) => {
  const rt = runtime();
  const token = await freshLink(rt);

  // the pilot's phone in portrait (iPhone-class viewport)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${rt.baseUrl}/r/${token}`);
  await page.click("#record-video");
  await expect(page.locator("#state-recording")).toBeVisible();
  // let the first preview frame and layout settle
  await page.waitForTimeout(300);

  const viewportHeight = 844;
  const preview = await page.locator("#preview").boundingBox();
  expect(preview).not.toBeNull();
  // §6.2 "the person's own face large": in portrait the preview fills
  // the available height instead of a small 16:9 letterbox
  expect(preview.height / viewportHeight).toBeGreaterThanOrEqual(0.45);
  // "this should all be centered": the preview's midline sits in the
  // middle band of the screen
  const midline = (preview.y + preview.height / 2) / viewportHeight;
  expect(midline).toBeGreaterThan(0.3);
  expect(midline).toBeLessThan(0.7);
  // "a big blank space at the bottom" is gone: the stop button is on-screen
  const stop = await page.locator("#stop-button").boundingBox();
  expect(stop.y + stop.height).toBeLessThanOrEqual(viewportHeight);

  // leave the take concluded so the next spec starts from a clean greeting
  await page.click("#stop-button");
  await expect(page.locator("#state-saved")).toBeVisible();
});

test("voice after voice: the waveform stays live on the second take (pilot finding)", async ({ page }) => {
  const rt = runtime();
  const token = await freshLink(rt);

  // opt in to the page's read-only waveform probe (see wireWaveformProbe
  // in web/recorder.js — same e2e-seam pattern as __E2E_QUEUE_CAP_BYTES)
  await page.addInitScript("window.__E2E_WAVEFORM_PROBE = true;");
  await page.goto(`${rt.baseUrl}/r/${token}`);
  await expect(page.locator("#greeting-title")).toHaveText("Hi Mom. 💜");

  const canvas = page.locator("#waveform");
  const snapshot = () =>
    page.evaluate(() => document.getElementById("waveform").toDataURL());

  const startVoice = async () => {
    await page.click("#record-voice");
    await expect(page.locator("#state-recording")).toBeVisible();
    await expect(canvas).toBeVisible();
    // capture is live — the page's own clock (the existing specs' gate)
    await expect
      .poll(
        async () => {
          const text = await page.locator("#elapsed").textContent();
          const [minutes, seconds] = (text ?? "").split(":").map(Number);
          if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) {
            return 0;
          }
          return minutes * 60 + seconds;
        },
        { timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(2);
  };
  const stopToSaved = async () => {
    await page.click("#stop-button");
    await expect(page.locator("#state-saved")).toBeVisible();
  };

  // take 1 — the pilot's baseline: the FIRST voice take's wave moves
  await startVoice();
  const first = await snapshot();
  await page.waitForTimeout(400);
  expect(await snapshot(), "take 1's waveform must draw").not.toBe(first);
  // the page's one display-only AudioContext: created exactly once so far
  const probe1 = await page.evaluate(() => window.__E2E_WAVEFORM?.());
  expect(probe1).toEqual({ contextState: "running", sourceWired: true, contextCreations: expect.any(Number) });
  await stopToSaved();

  // take 2 — voice-after-voice, the pilot's dead-line case
  await page.click("#record-another");
  await expect(page.locator("#state-greeting")).toBeVisible();
  await startVoice();

  // the mechanism pin: ONE AudioContext for the page — alive and running
  // on the second take, with this take's source wired into it. The
  // contextCreations counter is the reuse invariant itself: a per-take
  // close→re-create (the Android pilot bug's trigger) bumps it between
  // takes EVEN WHEN the re-created context runs fine — which is exactly
  // what desktop Chromium does, so this assertion catches the regression
  // the suspended-state symptom cannot show here.
  const probe2 = await page.evaluate(() => window.__E2E_WAVEFORM?.());
  expect(probe2).toEqual({
    contextState: "running",
    sourceWired: true,
    contextCreations: probe1.contextCreations,
  });

  // the observable pin: the second take's wave moves too — two snapshots
  // a few hundred ms apart differ (a frozen/suspended analyser redraws
  // the identical flat line)
  const second = await snapshot();
  await page.waitForTimeout(400);
  expect(await snapshot(), "take 2's waveform must draw after a first voice take").not.toBe(second);

  await stopToSaved();
});

test("the wall: a second device codes once, then the page is its own again (§6.1a ladder)", async ({ page, context }) => {
  const rt = runtime();
  const token = await freshLink(rt);

  // device 1 (this spec's context): the fresh link's first device — grace
  await page.goto(`${rt.baseUrl}/r/${token}`);
  await expect(page.locator("#greeting-title")).toHaveText("Hi Mom. 💜");

  // device 2: a FRESH context — no vl_dev cookie — meets the wall: the
  // verify state, record and history both behind it (§6.1a "one wall")
  const device2 = await context.browser().newContext();
  const page2 = await device2.newPage();
  await page2.goto(`${rt.baseUrl}/r/${token}`);
  await expect(page2.locator("#state-verify")).toBeVisible();
  await expect(page2.locator("#record-video")).toBeHidden();
  await expect(page2.locator("#verify-cancel")).toBeHidden(); // walled: no way back but the code

  // "Email me a code" rides the real route (its sender is the no-op
  // default here); the code then "arrives" — issued through the product's
  // own identity module against the same store, a recorder standing in
  // for the mailer, so the spec knows the 6 digits without a seam.
  await page2.fill("#recover-email", "mom@example.com");
  await page2.click("#recover-send");
  await expect(page2.locator("#recover-code")).toBeVisible();
  await expect(page2.locator("#recover-sent")).toBeVisible();

  const { openDb } = await import(
    pathToFileURL(join(repoRoot, "dist/server/src/db.js")).href
  );
  const { createIdentity } = await import(
    pathToFileURL(join(repoRoot, "dist/server/src/identity.js")).href
  );
  const { loadConfig } = await import(
    pathToFileURL(join(repoRoot, "dist/server/src/config.js")).href
  );
  let code = "";
  const db = openDb(rt.dbPath, rt.baseUrl, rt.adminToken);
  try {
    const identity = createIdentity({
      db,
      cfg: loadConfig({}),
      sendCodeEmail: (_email, mailed) => {
        code = mailed;
      },
    });
    identity.issueCode("mom@example.com");
  } finally {
    db.close();
  }
  expect(code).toMatch(/^\d{6}$/);

  // typed right here, on this device (never a magic link — §6.1a)
  await page2.fill("#recover-code", code);
  await page2.click("#recover-check");

  // Wall verification keeps the CURRENT live link (spec §6.1a: rotation
  // is for recovery/suspicion only — a second device must never kill
  // device A's link/registry): the page reloads the same /r/:token, now
  // past the gate, remembered.
  await expect(page2.locator("#state-greeting")).toBeVisible({ timeout: 10_000 });
  await expect(page2.locator("#greeting-title")).toHaveText("Hi Mom. 💜");
  await expect(page2.locator("#record-video")).toBeVisible();
  expect(page2.url()).toBe(`${rt.baseUrl}/r/${token}`, "wall verification never rotates the link");

  // Device A's token + remembered cookie still work (and can still fetch
  // its page data, i.e. record/history access survives device B).
  const deviceOne = await page.evaluate(async (t) => {
    const res = await fetch(`/api/person?token=${encodeURIComponent(t)}`);
    return { status: res.status, body: await res.json() };
  }, token);
  expect(deviceOne.status).toBe(200);
  expect(deviceOne.body.name).toBe("Mom");

  await device2.close();
});

test("admin smoke: header-loaded page adds a person, toggles device_wall, and exposes revoke-only", async ({ browser }) => {
  const rt = runtime();
  const context = await browser.newContext({
    extraHTTPHeaders: { "x-admin-token": rt.adminToken },
  });
  const page = await context.newPage();
  try {
    await page.goto(`${rt.adminUrl}/`);
    await page.fill("#admin-token", rt.adminToken);
    await page.click("#load");
    await expect(page.locator("#status")).toHaveText("Loaded.");

    await page.fill("#new-name", "Smoke Person");
    await page.fill("#new-email", "smoke@example.com");
    await page.click("#add-person button[type=submit]");
    await expect(page.locator("#status")).toHaveText(/Person added/);
    const row = page.locator("#people-body tr", { hasText: "Smoke Person" });
    await expect(row).toContainText("Smoke Person");
    await expect(row.locator("[data-revoke]")).toBeVisible();
    await expect(row.locator("[data-reissue]")).toBeVisible();

    // Toggle the runtime device_wall tunable through the UI and verify the
    // server state + refreshed checkbox reflect it.
    const checkbox = page.locator("#device-wall");
    await expect(checkbox).toBeChecked();
    await checkbox.uncheck();
    await page.click("#tunables-form button[type=submit]");
    await expect(page.locator("#status")).toHaveText("Tunables saved.");
    await expect(checkbox).not.toBeChecked();
    const tunablesRes = await fetch(`${rt.adminUrl}/api/tunables`, {
      headers: { "x-admin-token": rt.adminToken },
    });
    expect((await tunablesRes.json()).tunables["identity.device_wall"]).toBe(false);

    // Restore the default wall for any later spec.
    await checkbox.check();
    await page.click("#tunables-form button[type=submit]");
    await expect(page.locator("#status")).toHaveText("Tunables saved.");
    await expect(checkbox).toBeChecked();

    // Distinct Revoke-only control hits /revoke and the refreshed row shows
    // the revoked state.
    await row.locator("[data-revoke]").click();
    await expect(page.locator("#status")).toHaveText(/revoked/i);
    await expect(
      page.locator("#people-body tr", { hasText: "Smoke Person" }),
    ).toContainText("(revoked)");
  } finally {
    await context.close();
  }
});

test("viewport fit: a portrait feed on a phone viewport records the full feed and keeps every control on-screen", async () => {
  test.setTimeout(120_000);
  const rt = runtime();
  const token = await freshLink(rt);

  // Own Chromium instance with the portrait y4m feed: the shared top-level
  // browser keeps its default landscape 640×480 fake camera so the other
  // eight specs run exactly as before.
  const browser = await chromium.launch({
    env: { ...process.env, ...devHostBrowserEnv() },
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-video-capture=${rt.portraitFeed}`,
    ],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    let takeId = "";
    await page.route(CHUNK_URL, async (route) => {
      takeId = takeIdFromChunkUrl(route.request().url());
      await route.continue();
    });

    const waitForFeedDims = async () => {
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const v = document.getElementById("preview");
              return v && v.videoWidth > 0 ? `${v.videoWidth}x${v.videoHeight}` : "";
            }),
          { timeout: 15_000 },
        )
        .toBe("360x640");
    };

    const assertFits = async (viewportHeight: number, label: string) => {
      const stop = await page.locator("#stop-button").boundingBox();
      expect(stop, `${label}: stop button rendered`).not.toBeNull();
      expect(
        stop.y + stop.height,
        `${label}: stop button extends below the viewport`,
      ).toBeLessThanOrEqual(viewportHeight + 1);
      expect(stop.y, `${label}: stop button above the viewport`).toBeGreaterThanOrEqual(-1);

      const scroll = await page.evaluate(() => ({
        scrollHeight: document.scrollingElement.scrollHeight,
        innerHeight: window.innerHeight,
      }));
      expect(scroll.innerHeight, `${label}: viewport height`).toBe(viewportHeight);
      expect(
        scroll.scrollHeight,
        `${label}: recording page must not scroll vertically`,
      ).toBeLessThanOrEqual(scroll.innerHeight + 1);

      const hint = page.locator("#state-recording p", {
        hasText: "Your story is saving as you go.",
      });
      for (const [name, locator] of [
        ["timer #elapsed", page.locator("#elapsed")],
        ["saving hint", hint],
      ]) {
        const box = await locator.boundingBox();
        expect(box, `${label}: ${name} rendered`).not.toBeNull();
        expect(box.y, `${label}: ${name} above the viewport`).toBeGreaterThanOrEqual(-1);
        expect(
          box.y + box.height,
          `${label}: ${name} extends below the viewport`,
        ).toBeLessThanOrEqual(viewportHeight + 1);
      }
    };

    await page.goto(`${rt.baseUrl}/r/${token}`);
    await page.click("#record-video");
    await expect(page.locator("#state-recording")).toBeVisible();
    await waitForFeedDims();

    await assertFits(844, "portrait");
    const frame = await page.locator("#state-recording .frame").boundingBox();
    expect(frame, "portrait: preview frame rendered").not.toBeNull();
    expect(
      frame.height / 844,
      "portrait: preview band should be about 45–65% of the viewport height",
    ).toBeGreaterThanOrEqual(0.45);
    expect(frame.height / 844).toBeLessThanOrEqual(0.65);

    // A shorter portrait phone: the clamp must leave the controls their
    // space instead of letting the frame push them off-screen.
    await page.setViewportSize({ width: 360, height: 640 });
    await assertFits(640, "portrait-short");
    await page.setViewportSize({ width: 390, height: 844 });

    // Finish the take and wait for the pipeline: the recorded stream must
    // keep the feed's full dimensions even though the preview crops it.
    await page.click("#stop-button");
    await expect(page.locator("#state-saved")).toBeVisible();
    expect(takeId).not.toBe("");
    await expect
      .poll(
        async () => {
          const res = await fetch(`${rt.baseUrl}/api/takes/${takeId}`);
          return (await res.json()).status;
        },
        { timeout: 15_000 },
      )
      .toBe("saved");
    const takeFile = join(rt.dataDir, "takes", takeId);
    expect(existsSync(takeFile), `take file ${takeFile} is missing`).toBe(true);

    const probeDims = (file: string) => {
      const probe = ffprobe([
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height",
        "-of", "json",
        file,
      ]);
      expect(probe.status, `ffprobe stderr: ${probe.stderr}`).toBe(0);
      const stream = JSON.parse(probe.stdout).streams[0];
      return { width: Number(stream.width), height: Number(stream.height) };
    };
    const feedDims = probeDims(rt.portraitFeed);
    const recordedDims = probeDims(takeFile);
    expect(feedDims).toEqual(rt.portraitFeedSize);
    expect(
      recordedDims,
      "recorded video dimensions must equal the full camera feed (preview crop is display-only)",
    ).toEqual(feedDims);

    // Landscape phone: the recording view fits there too (no scroll,
    // controls on-screen).
    await page.click("#record-another");
    await expect(page.locator("#state-greeting")).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await page.click("#record-video");
    await expect(page.locator("#state-recording")).toBeVisible();
    await waitForFeedDims();
    await assertFits(390, "landscape");

    // A shorter landscape phone (568×320 class): same fit contract.
    await page.setViewportSize({ width: 568, height: 320 });
    await assertFits(320, "landscape-short");

    // Compound conditional-banner state at 568×320: the saving note AND the
    // 58-minute cap warning both visible (headless never shows either: no
    // wake lock and no 58-minute take). The conditionals can only scroll
    // inside their own text region — they must never evict the stop button
    // or make the page itself scroll.
    //
    // The page's 250 ms onTick re-hides #saving-note from its buffered
    // bytes, so a tick landing between forcing and measuring would silently
    // weaken the pin to cap-warning-only. Force both, verify both are
    // visible before AND after the measurement, and retry up to 3 times;
    // if the forced state cannot be held, fail loudly.
    const assertCompoundStateHolds = async () => {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const forced = await page.evaluate(() => {
          const saving = document.getElementById("saving-note");
          const cap = document.getElementById("cap-warning");
          saving.hidden = false;
          cap.hidden = false;
          return {
            saving: !saving.hidden && saving.getClientRects().length > 0,
            cap: !cap.hidden && cap.getClientRects().length > 0,
          };
        });
        if (!forced.saving || !forced.cap) continue;
        await assertFits(320, "landscape-short-compound");
        const stillVisible = await page.evaluate(() => ({
          saving: !document.getElementById("saving-note").hidden,
          cap: !document.getElementById("cap-warning").hidden,
        }));
        if (stillVisible.saving && stillVisible.cap) return;
      }
      throw new Error(
        "landscape-short-compound: could not hold #saving-note and #cap-warning visible for the measurement window",
      );
    };
    await assertCompoundStateHolds();

    await page.click("#stop-button");
    await expect(page.locator("#state-saved")).toBeVisible();
  } finally {
    await browser.close();
  }
});
