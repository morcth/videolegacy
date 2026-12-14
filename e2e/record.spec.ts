/**
 * The walking-skeleton e2e — spec §6.3 (capture and upload) and §6.7
 * (failure modes) against the REAL server, page, and queue on localhost
 * (a secure context, spec C1). Chromium's fake media provides the camera
 * and mic; MediaRecorder produces a real container, so ffprobe verifies
 * the take file the way the Task-9 pipeline will.
 *
 * Six specs — the plan's Task 7 three, the two pilot findings, and the
 * identity-ladder wall:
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
 *     snapshots that differ;
 *  6. Task 8's addition — the identity ladder's wall: a second device (a
 *     fresh context) meets the email-code wall, and typing the code (the
 *     mailer replaced by the product's own identity module against the
 *     same store) returns the page: the fresh link, remembered, greeting.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { test, expect } from "playwright/test";
import { ffprobe } from "./dev-host-env.mjs";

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
    return db.prepare("SELECT id, kind, status, bytes, mime FROM takes WHERE id = ?").get(takeId);
  } finally {
    db.close();
  }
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

  // Task 10's real Drive is wired into this server against a throwaway
  // local alias remote (global-setup): the pipeline probes, copies the
  // original + derived archive + sidecar to the remote AND the local
  // mirror, and verifies both. The local backend cannot create public
  // links, so the share-link step lands on the pinned retryable failure:
  // status `failed` with a `failed-share` event — never `failed-upload`.
  // This proves the take progressed past failed-upload end-to-end, the
  // remote and mirror hold the files, and nothing local was deleted.
  await expect
    .poll(
      async () => {
        const res = await fetch(`${rt.baseUrl}/api/takes/${takeId}`);
        return (await res.json()).status;
      },
      { timeout: 15_000 },
    )
    .toBe("failed");
  const kinds = takeEventKinds(rt.dbPath, takeId);
  expect(kinds, `events: ${kinds.join(", ")}`).toContain("failed-share");
  expect(kinds).not.toContain("failed-upload");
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

test("reload mid-recording → the open-take banner offers what was saved (§6.7 tab-discard)", async ({ page }) => {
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

  // the page navigates to the FRESH link the check returned and the
  // greeting renders — this device is remembered, the wall is gone
  await expect(page2.locator("#state-greeting")).toBeVisible({ timeout: 10_000 });
  await expect(page2.locator("#greeting-title")).toHaveText("Hi Mom. 💜");
  await expect(page2.locator("#record-video")).toBeVisible();
  expect(page2.url().startsWith(`${rt.baseUrl}/r/`)).toBe(true);
  expect(page2.url()).not.toBe(`${rt.baseUrl}/r/${token}`, "the fresh link replaced the old one");

  await device2.close();
});
