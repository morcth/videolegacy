import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DAILY_LIMIT_COPY,
  MIME_LADDERS,
  bannerLine,
  captureConstraints,
  createChunkPost,
  createStatusPoller,
  deviceDescriptor,
  estimateDurationMs,
  estimateMinutes,
  formatElapsed,
  formatHistoryDate,
  heartbeatIntervalMs,
  interruptedCopy,
  parseToken,
  pickMime,
  queueCapBytes,
  recorderOptions,
  savedLine,
  statusPollDelayMs,
  takeCapPhase,
} from "../recorder.js";

// ---------------------------------------------------------------------------
// The mime probe ladder (spec §6.3 order of operations 2, Global Constraints)
// ---------------------------------------------------------------------------

test("the mime ladder is verbatim from the spec's Global Constraints", () => {
  assert.deepEqual(MIME_LADDERS.video, [
    'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
    "video/mp4",
    "video/webm;codecs=vp8,opus",
  ]);
  assert.deepEqual(MIME_LADDERS.voice, ["audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus"]);
});

test("pickMime walks the video ladder: mp4-codecs → mp4 → webm → null", () => {
  assert.equal(pickMime("video", () => true), 'video/mp4;codecs="avc1.42E01E,mp4a.40.2"');
  assert.equal(pickMime("video", (t) => t === "video/mp4"), "video/mp4");
  assert.equal(
    pickMime("video", (t) => t === "video/webm;codecs=vp8,opus"),
    "video/webm;codecs=vp8,opus",
  );
  assert.equal(pickMime("video", () => false), null);
});

test("pickMime walks the voice ladder: audio/mp4-codecs → audio/webm → null", () => {
  assert.equal(pickMime("voice", () => true), "audio/mp4;codecs=mp4a.40.2");
  assert.equal(pickMime("voice", (t) => t === "audio/webm;codecs=opus"), "audio/webm;codecs=opus");
  assert.equal(pickMime("voice", () => false), null);
});

test("pickMime is a runtime probe, never an assumption — the device is actually asked", () => {
  const asked = [];
  pickMime("video", (t) => {
    asked.push(t);
    return false;
  });
  // stops at the first supported rung; here it must have tried all three
  assert.deepEqual(asked, MIME_LADDERS.video);

  const early = [];
  pickMime("voice", (t) => {
    early.push(t);
    return true;
  });
  assert.deepEqual(early, ["audio/mp4;codecs=mp4a.40.2"]);
});

// ---------------------------------------------------------------------------
// Heartbeat cadence (spec §6.3 order of operations 7)
// ---------------------------------------------------------------------------

test("heartbeat cadence is 15 seconds", () => {
  assert.equal(heartbeatIntervalMs(), 15_000);
});

// ---------------------------------------------------------------------------
// "Nothing was lost" copy rule (spec §6.2, §6.7)
// ---------------------------------------------------------------------------

test("'Nothing was lost' appears ONLY when the queue flushed (flushed === true)", () => {
  const flushed = interruptedCopy({ reason: "interrupted", minutes: 4, flushed: true });
  assert.equal(flushed.nothingLost, true);

  const unflushed = interruptedCopy({ reason: "interrupted", minutes: 4, flushed: false });
  assert.equal(unflushed.nothingLost, false);
});

test("nothing is ever claimed on the overflow or backstop paths, even if told flushed", () => {
  assert.equal(interruptedCopy({ reason: "network", minutes: 2, flushed: true }).nothingLost, false);
  assert.equal(interruptedCopy({ reason: "gone", minutes: 2, flushed: true }).nothingLost, false);
});

test("interrupted copy names the saved minutes for each interruption path", () => {
  const stop = interruptedCopy({ reason: "interrupted", minutes: 4, flushed: false });
  assert.equal(stop.title, "Your recording stopped early");
  assert.equal(stop.detail, "But 4 minutes of story were saved.");

  const net = interruptedCopy({ reason: "network", minutes: 2, flushed: false });
  assert.equal(net.title, "Your internet paused");
  assert.equal(net.detail, "We saved 2 minutes.");

  const gone = interruptedCopy({ reason: "gone", minutes: 7, flushed: false });
  assert.equal(gone.title, "Your recording stopped early");
  assert.equal(gone.detail, "7 minutes of story were saved.");
});

test("daily-limit copy is a distinct interrupted variant, never 'Your internet paused'", () => {
  const limit = interruptedCopy({ reason: "limit", minutes: 3, flushed: false });
  assert.equal(limit.title, DAILY_LIMIT_COPY);
  assert.equal(DAILY_LIMIT_COPY, "You've recorded a lot today — please continue tomorrow.");
  assert.notEqual(limit.title, "Your internet paused");
  assert.equal(limit.nothingLost, false);
  assert.match(limit.detail, /3 minutes/);
});

test("device descriptor is a compact platform + browser family string", () => {
  assert.equal(
    deviceDescriptor({
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      platform: "Linux x86_64",
    }),
    "Linux x86_64 · Chrome",
  );
  assert.equal(
    deviceDescriptor({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) Version/27.0 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      userAgentData: { platform: "iOS" },
    }),
    "iOS · Safari",
  );
  assert.equal(
    deviceDescriptor({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/140.0",
      platform: "Win32",
    }),
    "Win32 · Firefox",
  );
  assert.equal(deviceDescriptor(null), "Unknown · Browser");
  assert.ok(
    deviceDescriptor({ platform: "x".repeat(200) + "Chrome", userAgent: "Chrome/1" }).length <= 120,
    "descriptor stays short",
  );
});

test("one minute reads as a minute; less than half a minute reads as less than a minute", () => {
  assert.equal(
    interruptedCopy({ reason: "interrupted", minutes: 1, flushed: true }).detail,
    "But 1 minute of story was saved.",
  );
  assert.equal(
    interruptedCopy({ reason: "network", minutes: 0, flushed: false }).detail,
    "We saved less than a minute.",
  );
});

test("the saved screen's minutes line agrees in number and verb", () => {
  assert.equal(savedLine(7), "7 minutes of story are safe.");
  assert.equal(savedLine(1), "1 minute of story is safe.");
  assert.equal(savedLine(0), "Less than a minute of story is safe.");
});

test("the reload banner states the minutes saved from earlier", () => {
  assert.equal(bannerLine(4), "We saved 4 minutes from earlier.");
  assert.equal(bannerLine(1), "We saved 1 minute from earlier.");
  assert.equal(bannerLine(0), "We saved less than a minute from earlier.");
});

// ---------------------------------------------------------------------------
// Take-cap thresholds (spec §6.3: warn at 58 min, stop at 60)
// ---------------------------------------------------------------------------

test("take cap: ok before 58 minutes, warn at 58, stop at 60", () => {
  assert.equal(takeCapPhase(0), "ok");
  assert.equal(takeCapPhase(57 * 60_000 + 59_999), "ok");
  assert.equal(takeCapPhase(58 * 60_000), "warn");
  assert.equal(takeCapPhase(59 * 60_000 + 59_999), "warn");
  assert.equal(takeCapPhase(60 * 60_000), "stop");
  assert.equal(takeCapPhase(61 * 60_000), "stop");
});

// ---------------------------------------------------------------------------
// Elapsed digits and history dates (spec §6.2 State 2 / State 1)
// ---------------------------------------------------------------------------

test("elapsed digits count total minutes so the 60:00 cap reads literally", () => {
  assert.equal(formatElapsed(0), "0:00");
  assert.equal(formatElapsed(7_000), "0:07");
  assert.equal(formatElapsed(65_000), "1:05");
  assert.equal(formatElapsed(600_000), "10:00");
  assert.equal(formatElapsed(3_600_000), "60:00");
});

test("history dates read as 'Mon DD' with the year only when it isn't this one", () => {
  const now = new Date("2026-12-13T12:00:00Z");
  assert.equal(formatHistoryDate("2026-12-01T12:00:00Z", now), "Dec 01");
  assert.equal(formatHistoryDate("2026-01-31T12:00:00Z", now), "Jan 31");
  assert.equal(formatHistoryDate("2025-03-05T12:00:00Z", now), "Mar 05, 2025");
  assert.equal(formatHistoryDate("not a date", now), "");
});

// ---------------------------------------------------------------------------
// Capture constraints and recorder options (spec §6.3 order 1 and 3)
// ---------------------------------------------------------------------------

test("capture constraints are exactly the spec's getUserMedia shape", () => {
  assert.deepEqual(captureConstraints("video"), {
    video: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
      facingMode: "user",
    },
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  assert.deepEqual(captureConstraints("voice"), {
    audio: { echoCancellation: true, noiseSuppression: true },
  });
});

test("MediaRecorder options carry the spec's explicit bitrates per kind", () => {
  assert.deepEqual(recorderOptions("video", "video/mp4"), {
    mimeType: "video/mp4",
    videoBitsPerSecond: 1_500_000,
    audioBitsPerSecond: 96_000,
  });
  assert.deepEqual(recorderOptions("voice", "audio/webm;codecs=opus"), {
    mimeType: "audio/webm;codecs=opus",
    audioBitsPerSecond: 64_000,
  });
});

// ---------------------------------------------------------------------------
// Saved-minutes estimation from durable bytes (reload banner, 410 paths)
// ---------------------------------------------------------------------------

test("saved minutes are estimated from durable bytes at the capture bitrate", () => {
  const videoMinute = 199_500 * 60; // 1.5 Mbps video + 96 kbps audio, one minute
  assert.equal(estimateMinutes(videoMinute, "video"), 1);
  assert.equal(estimateMinutes(30 * videoMinute, "video"), 30);
  assert.equal(estimateMinutes(0, "video"), 0);

  const voiceMinute = 8_000 * 60; // 64 kbps voice, one minute
  assert.equal(estimateMinutes(voiceMinute, "voice"), 1);
  assert.equal(estimateMinutes(0, "voice"), 0);
});

test("estimated duration maps bytes back to milliseconds for finish", () => {
  assert.equal(estimateDurationMs(199_500 * 60, "video"), 60_000);
  assert.equal(estimateDurationMs(8_000 * 90, "voice"), 90_000);
  assert.equal(estimateDurationMs(0, "video"), 0);
});

// ---------------------------------------------------------------------------
// Token resolution from the page URL (/r/:token)
// ---------------------------------------------------------------------------

test("the token comes from the /r/:token page URL", () => {
  assert.equal(parseToken("/r/mom-abcdefghjkmnp"), "mom-abcdefghjkmnp");
  assert.equal(parseToken("/r/"), null);
  assert.equal(parseToken("/"), null);
  assert.equal(parseToken("/r/a/b"), null);
  assert.equal(parseToken("/api/person"), null);
});

// ---------------------------------------------------------------------------
// Status-poll cadence for the Watch button (latitude — pinned so it stays gentle)
// ---------------------------------------------------------------------------

test("status polling starts quick, then settles to a gentle cadence", () => {
  assert.equal(statusPollDelayMs(1), 2_000);
  assert.equal(statusPollDelayMs(5), 2_000);
  assert.equal(statusPollDelayMs(6), 10_000);
  assert.equal(statusPollDelayMs(50), 10_000);
});

// ---------------------------------------------------------------------------
// The status poller for the Watch button (page-layer seam: no DOM — fetch,
// visibility, and delay are injected)
// ---------------------------------------------------------------------------

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the status poller fetches until saved, hands over the watch link, then stops", async () => {
  const calls = [];
  const poller = createStatusPoller({
    fetchStatus: async (id) => {
      calls.push(id);
      if (calls.length < 3) return { status: "finalizing" };
      return { status: "saved", watchUrl: "https://drive.example/w" };
    },
    visibilityState: () => "visible",
    delayMs: () => 5,
  });
  const saved = [];
  poller.start("take1", (url) => saved.push(url));
  await settle(80);
  assert.deepEqual(saved, ["https://drive.example/w"]);
  assert.deepEqual(calls, ["take1", "take1", "take1"]); // stopped after the saved answer
});

test("a poll completing while the tab is hidden does not re-arm — a hidden tab never polls", async () => {
  let visibility = "visible";
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  const poller = createStatusPoller({
    fetchStatus: async () => {
      calls.push(1);
      if (calls.length === 1) await gate; // the first poll straddles the hide
      return { status: "finalizing" };
    },
    visibilityState: () => visibility,
    delayMs: () => 5,
  });
  poller.start("take1", () => {});
  await settle(20);
  visibility = "hidden"; // hide while the first poll is mid-flight
  release();
  await settle(60);
  assert.equal(calls.length, 1, "the hidden tab must not re-arm the poll");

  visibility = "visible";
  poller.resume();
  await settle(80);
  assert.ok(calls.length > 1, "coming back resumes the poll");
});

test("pause cancels the armed next poll; resume re-arms it", async () => {
  const calls = [];
  const poller = createStatusPoller({
    fetchStatus: async () => {
      calls.push(1);
      return { status: "finalizing" };
    },
    visibilityState: () => "visible",
    delayMs: () => 30,
  });
  poller.start("t", () => {});
  await settle(10); // the first poll is still armed
  poller.pause(); // hidden before it fires
  await settle(80);
  assert.equal(calls.length, 0, "the armed poll was cancelled");
  poller.resume();
  await settle(120);
  assert.ok(calls.length >= 1, "resume re-arms the poll");
});

test("resume during an in-flight poll does not start a second chain", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  const poller = createStatusPoller({
    fetchStatus: async () => {
      calls.push(1);
      await gate;
      return { status: "saved", watchUrl: "u" };
    },
    visibilityState: () => "visible",
    delayMs: () => 5,
  });
  const saved = [];
  poller.start("t", (url) => saved.push(url));
  await settle(20); // first poll in flight
  poller.resume(); // visible-again while it is still in flight
  await settle(20);
  release();
  await settle(40);
  assert.equal(calls.length, 1, "one chain only");
  assert.deepEqual(saved, ["u"]);
});

test("the poll stops after its attempt cap", async () => {
  const calls = [];
  const poller = createStatusPoller({
    fetchStatus: async () => {
      calls.push(1);
      return { status: "finalizing" };
    },
    visibilityState: () => "visible",
    delayMs: () => 1,
    maxAttempts: 4,
  });
  poller.start("t", () => {});
  await settle(60);
  assert.equal(calls.length, 4);
});

test("a failed status fetch (network/404) is retried, not fatal", async () => {
  const calls = [];
  const poller = createStatusPoller({
    fetchStatus: async () => {
      calls.push(1);
      throw new Error("offline");
    },
    visibilityState: () => "visible",
    delayMs: () => 5,
    maxAttempts: 3,
  });
  poller.start("t", () => {});
  await settle(80);
  assert.equal(calls.length, 3);
});

test("a stale status answer from a previous take is never delivered to the new take's poll", async () => {
  let releaseA;
  const gateA = new Promise((resolve) => {
    releaseA = resolve;
  });
  const fetches = [];
  const poller = createStatusPoller({
    fetchStatus: async (id) => {
      fetches.push(id);
      if (id === "takeA") {
        await gateA; // A's answer straddles the restart for B
        return { status: "saved", watchUrl: "https://drive.example/A" };
      }
      return { status: "saved", watchUrl: "https://drive.example/B" };
    },
    visibilityState: () => "visible",
    delayMs: () => 5,
  });
  const savedA = [];
  const savedB = [];
  poller.start("takeA", (url) => savedA.push(url));
  await settle(20); // A's fetch is mid-flight
  poller.start("takeB", (url) => savedB.push(url)); // the reload/new-take restart
  releaseA(); // A's stale answer arrives AFTER the restart
  await settle(80);
  // the stale answer must not be delivered, must not halt B's chain
  assert.deepEqual(savedA, [], "the restarted poll owns the callback — A's answer is not delivered anywhere");
  assert.ok(savedB.includes("https://drive.example/B"), "B's own chain must poll and answer");
  assert.ok(!savedB.includes("https://drive.example/A"), "B's callback must never see A's watch link");
  assert.ok(fetches.includes("takeB"), "B was actually fetched");
});



// ---------------------------------------------------------------------------
// The chunk POST wrapper (Task 5 carry-forward: the page owns timeout/abort)
// ---------------------------------------------------------------------------

/** Minimal Response-like for the wrapper's fake fetch. */
function fakeResponse(status, body) {
  return { status, ok: status < 400, text: async () => body };
}

test("the wrapper maps 200/409/410 onto the queue's PostResult and reports the server offset", async () => {
  const calls = [];
  const offsets = [];
  const post = createChunkPost({
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return fakeResponse(200, JSON.stringify({ nextOffset: 5 }));
    },
    timeoutMs: 1_000,
    onServerOffset: (n) => offsets.push(n),
  });

  const res = await post("/api/takes/t1/chunk?offset=0", new Blob(["abc"]), { "x-sha256": "ff" });
  assert.deepEqual(res, { status: 200, nextOffset: 5 });
  assert.deepEqual(offsets, [5]);
  assert.equal(calls[0].url, "/api/takes/t1/chunk?offset=0");
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.headers["x-sha256"], "ff");

  const resync = createChunkPost({
    fetchFn: async () => fakeResponse(409, JSON.stringify({ nextOffset: 12 })),
    timeoutMs: 1_000,
  });
  assert.deepEqual(await resync("/x", new Blob(["a"]), { "x-sha256": "1" }), { status: 409, nextOffset: 12 });

  // 410's savedBytes ride along as nextOffset — the queue ignores it, the page reads it
  const gone = createChunkPost({
    fetchFn: async () => fakeResponse(410, JSON.stringify({ status: "finalizing", savedBytes: 40 })),
    timeoutMs: 1_000,
    onServerOffset: (n) => offsets.push(n),
  });
  assert.deepEqual(await gone("/x", new Blob(["a"]), { "x-sha256": "1" }), { status: 410, nextOffset: 40 });
  assert.deepEqual(offsets, [5, 40]);
});

test("other statuses (429, 413, 5xx) pass through resolved — the queue classifies them", async () => {
  const post = createChunkPost({
    fetchFn: async () => fakeResponse(429, "Too many requests right now — please wait a minute."),
    timeoutMs: 1_000,
  });
  const res = await post("/x", new Blob(["a"]), { "x-sha256": "1" });
  assert.equal(res.status, 429);
  assert.equal(res.nextOffset, 0);
  assert.equal(res.error, undefined, "plain overload has no daily-cap marker");
});

test("the daily-cap 429 marker is parsed and forwarded for the queue", async () => {
  const post = createChunkPost({
    fetchFn: async () => fakeResponse(429, JSON.stringify({ error: "daily-cap" })),
    timeoutMs: 1_000,
  });
  const res = await post("/x", new Blob(["a"]), { "x-sha256": "1" });
  assert.deepEqual(res, { status: 429, nextOffset: 0, error: "daily-cap" });
});

/**
 * A post that must reject: assert it rejects PROMPTLY rather than hanging
 * the suite when the timeout regresses.
 */
async function mustReject(promise, ms = 800) {
  const outcome = await Promise.race([
    promise.then(
      () => "resolved",
      () => "rejected",
    ),
    new Promise((resolve) => setTimeout(() => resolve("hung"), ms)),
  ]);
  assert.equal(outcome, "rejected", `the post must reject (it ${outcome})`);
}

test("a never-settling POST rejects after the wrapper's timeout — the queue can retry", async () => {
  const post = createChunkPost({ fetchFn: () => new Promise(() => {}), timeoutMs: 60 });
  await mustReject(post("/x", new Blob(["a"]), { "x-sha256": "1" }));
});

test("the timeout owns the stall even when the fetch honors the abort signal", async () => {
  const post = createChunkPost({
    fetchFn: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    timeoutMs: 60,
  });
  await mustReject(post("/x", new Blob(["a"]), { "x-sha256": "1" }));
});

test("a response arriving after the timeout is treated as a failed send", async () => {
  const post = createChunkPost({
    fetchFn: () => new Promise((resolve) => setTimeout(() => resolve(fakeResponse(200, "{}")), 300)),
    timeoutMs: 60,
  });
  await mustReject(post("/x", new Blob(["a"]), { "x-sha256": "1" }));
});

test("a plain network rejection surfaces as a rejection for the queue's retry path", async () => {
  const post = createChunkPost({
    fetchFn: async () => {
      throw new Error("offline");
    },
    timeoutMs: 1_000,
  });
  await mustReject(post("/x", new Blob(["a"]), { "x-sha256": "1" }));
});

// ---------------------------------------------------------------------------
// The e2e queue-cap seam (Task 7): window.__E2E_QUEUE_CAP_BYTES
// ---------------------------------------------------------------------------

test("the e2e queue-cap seam: a validated override, the I1 default otherwise", () => {
  const I1_CAP = 30 * 1024 * 1024; // ~30 MB — QUEUE_CAP_BYTES in recorder.js
  // the e2e suite sets a positive finite number before any page script runs
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: 120_000 }), 120_000);
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: 1 }), 1);
  // shrink-only: an override above the production cap clamps to it — the
  // seam can never widen I1's memory bound, deliberately or not
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: 500 * 1024 * 1024 }), I1_CAP);
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: I1_CAP + 1 }), I1_CAP);
  // no window / no override / unusable values: the real cap, never zeroed
  assert.equal(queueCapBytes(null), I1_CAP);
  assert.equal(queueCapBytes(undefined), I1_CAP);
  assert.equal(queueCapBytes({}), I1_CAP);
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: 0 }), I1_CAP);
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: -5 }), I1_CAP);
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: Number.POSITIVE_INFINITY }), I1_CAP);
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: Number.NaN }), I1_CAP);
  assert.equal(queueCapBytes({ __E2E_QUEUE_CAP_BYTES: "120000" }), I1_CAP);
});
