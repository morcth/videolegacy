/**
 * The walking-skeleton e2e — spec §6.3 (capture and upload) and §6.7
 * (failure modes) against the REAL server, page, and queue on localhost
 * (a secure context, spec C1). Chromium's fake media provides the camera
 * and mic; MediaRecorder produces a real container, so ffprobe verifies
 * the take file the way the Task-9 pipeline will.
 *
 * Five specs — the plan's Task 7 three, plus the two pilot findings:
 *
 *  1. full flow — greeting → 3 s recording → stop → chunked PUTs ≤ 15 MB
 *     (I5) → one intact file under <dataDir>/takes/ (ffprobe: valid
 *     container, duration ≥ 2 s) → the saved screen;
 *  2. reload mid-recording → §6.7's tab-discard banner offering the
 *     still-open take ("We saved N minutes from earlier", bytes > 0);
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
 *     snapshots that differ.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { test, expect } from "playwright/test";
import { ffprobe } from "./dev-host-env.mjs";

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

/** The take row, straight from the seeded store (read-only connection). */
function takeRow(dbPath, takeId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare("SELECT id, kind, status, bytes, mime FROM takes WHERE id = ?").get(takeId);
  } finally {
    db.close();
  }
}

test("full flow: fake camera → chunks ≤ 15 MB → one intact, ffprobe-valid file → Saved", async ({ page }) => {
  const rt = runtime();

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

  await page.goto(`${rt.baseUrl}/r/${rt.token}`);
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

  // server bookkeeping matches the file: row bytes == file bytes, the
  // finish flipped the take to finalizing, the reported mime is the
  // page's probed ladder rung
  const row = takeRow(rt.dbPath, takeId);
  expect(row.bytes, "row.bytes must equal the file's size on disk").toBe(fileSize);
  expect(row.status).toBe("finalizing");
  expect(row.mime).toMatch(/^video\//);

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

test("reload mid-recording → the open-take banner offers what was saved (§6.7 tab-discard)", async ({ page }) => {
  const rt = runtime();

  await page.goto(`${rt.baseUrl}/r/${rt.token}`);
  await expect(page.locator("#greeting-title")).toHaveText("Hi Mom. 💜");
  await page.click("#record-video");
  await expect(page.locator("#state-recording")).toBeVisible();

  // wait until the server truly holds bytes (the first chunk's 200), not
  // a wall-clock guess
  await page.waitForResponse(
    (res) => CHUNK_URL.test(res.url()) && res.status() === 200,
    { timeout: 15_000 },
  );

  // §6.7's banner serves deaths whose finish never lands. A literal
  // healthy reload does NOT leave an open take: the pagehide path's
  // keepalive finish (§6.3 order 6) fires and lands — verified while
  // writing this spec: it even bypasses page-level route interception,
  // so the test cannot block it per-page. The deterministic death that
  // leaves the take open is the network-down discard (§6.7's network-
  // drop row): the context goes offline at the moment the page dies —
  // context-level offline emulation blocks the keepalive too — then the
  // network returns and the link is re-opened.
  await page.context().setOffline(true);
  await page.close();
  await page.context().setOffline(false);
  const page2 = await page.context().newPage();
  await page2.goto(`${rt.baseUrl}/r/${rt.token}`);

  await expect(page2.locator("#open-take-banner")).toBeVisible();
  await expect(page2.locator("#banner-line")).toHaveText("We saved less than a minute from earlier.");
  // §6.2's one-primary rule: while the banner decides, no record buttons
  await expect(page2.locator("#record-video")).toBeHidden();

  // server truth: the take is still open with durable bytes
  const person = await (await fetch(`${rt.baseUrl}/api/person?token=${rt.token}`)).json();
  expect(person.openTake).not.toBeNull();
  expect(person.openTake.bytes).toBeGreaterThan(0);

  // "Keep it" finishes the open take now → the saved screen
  await page2.click("#banner-keep");
  await expect(page2.locator("#state-saved")).toBeVisible();
  await expect(page2.locator("#saved-title")).toHaveText("✔ Saved, Mom.");
});

test("sustained chunk failure stops politely at the queue cap (§6.7 network down > cap)", async ({ page }) => {
  const rt = runtime();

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

  await page.goto(`${rt.baseUrl}/r/${rt.token}`);
  await page.click("#record-video");
  await expect(page.locator("#state-recording")).toBeVisible();

  // the polite stop: §6.7's overflow copy
  await expect(page.locator("#state-interrupted")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("#interrupted-title")).toHaveText("Your internet paused");
  await expect(page.locator("#interrupted-line")).toHaveText("We saved less than a minute.");
  // bytes were dropped by the cap — "Nothing was lost" must NOT appear
  await expect(page.locator("#nothing-lost")).toBeHidden();

  // §6.7's data column: "take finalized with what's uploaded" (here:
  // nothing was acked) — the page's background finish after the stop
  expect(takeId).not.toBe("");
  await expect
    .poll(
      async () => {
        const res = await fetch(`${rt.baseUrl}/api/takes/${takeId}`);
        return (await res.json()).status;
      },
      { timeout: 10_000 },
    )
    .toBe("finalizing");
});

test("portrait: the preview dominates the recording state — centered, no dead space (pilot finding)", async ({ page }) => {
  const rt = runtime();

  // the pilot's phone in portrait (iPhone-class viewport)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${rt.baseUrl}/r/${rt.token}`);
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

  // opt in to the page's read-only waveform probe (see wireWaveformProbe
  // in web/recorder.js — same e2e-seam pattern as __E2E_QUEUE_CAP_BYTES)
  await page.addInitScript("window.__E2E_WAVEFORM_PROBE = true;");
  await page.goto(`${rt.baseUrl}/r/${rt.token}`);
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
