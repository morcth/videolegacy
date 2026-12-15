/**
 * The recording page — spec §6.2 (three states + interrupted variant),
 * §6.3 (capture and upload, order of operations 1–7), §6.7 (failure modes).
 *
 * Layout of this module:
 *
 *  - Pure functions first: the mime probe ladder (`pickMime`), heartbeat
 *    cadence, interruption copy rules (the "Nothing was lost" rule),
 *    take-cap thresholds (58/60 min), elapsed/history formatting,
 *    byte→minute estimates (durable-bytes truth for the interrupted
 *    screens), the queue-cap seam (`queueCapBytes`, e2e-only), and the
 *    chunk-POST wrapper (`createChunkPost`). None of
 *    them touches the DOM, so Node runs this file unmodified — every one
 *    is unit-tested in web/test/recorder.test.mjs.
 *
 *  - `createRecorderPage()` after that: the DOM wiring — states, capture,
 *    wake lock, heartbeat, interruption flow, status poll. Task 7's
 *    Playwright e2e (Chromium fake media) is its test; nothing here is
 *    unit-tested.
 *
 * Upload is Task 5's `createUploadQueue`: every `dataavailable` chunk is
 * pushed, POSTs are sequential/batched/offset-journaled, 409 resyncs,
 * 410 ends. This page owns the three things the queue deliberately does
 * not:
 *
 *  1. the post() wrapper's timeout + abort (Task 5 carry-forward — the
 *     PostFn interface carries no signal; a never-settling fetch would
 *     stall the queue's retry loop forever). The timeout is 120 s: the
 *     slow-batch worst case is a 15 MB request over a ~2 Mbps uplink
 *     (~60 s), so 120 s bounds a true stall without ever cutting a
 *     healthy-but-slow upload; a timeout aborts the fetch, which makes
 *     the wrapper REJECT — exactly what the queue's retry path expects.
 *  2. the polite stop on the queue's 30 MB overflow (§6.7: "your
 *     internet paused — we saved N minutes").
 *  3. the heartbeat + interruption flow that finalizes the take.
 *
 * Rate-limit note (final-review fix): the server keys take-scoped routes
 * by `take|<takeId>|<ip>` (60/min per take), and the upload queue batches
 * by cadence — at most every ~3 s or ~1 MiB via the upload-queue
 * constants BATCH_INTERVAL_MS / BATCH_BYTES — so one recorder posts ≈ 20
 * chunk requests + 4 heartbeats/min. A 429 from the daily byte cap carries
 * the distinguishable `{"error":"daily-cap"}` marker and the queue maps it
 * to the daily-limit copy; plain 429 overload still backs off and retries.
 * pagehide flushes the queue before sending its keepalive finish.
 *
 * Plain JavaScript + JSDoc, ES module, no build step. The token comes
 * from the page URL: this script is only served under `/r/:token`, and
 * `parseToken(location.pathname)` reads it back out of the path.
 */

import { createUploadQueue, defaultSha256Hex } from "./upload-queue.js";

// ---------------------------------------------------------------------------
// Constants (spec §6.3 + Global Constraints)
// ---------------------------------------------------------------------------

/** The probe ladder, verbatim from Global Constraints — never assumed, always probed. */
export const MIME_LADDERS = {
  video: [
    'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
    "video/mp4",
    "video/webm;codecs=vp8,opus",
  ],
  voice: ["audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus"],
};

const VIDEO_BITRATE = 1_500_000;
const AUDIO_BITRATE = 96_000;
const VOICE_AUDIO_BITRATE = 64_000;

/** (1.5 Mbps + 96 kbps) / 8 — video bytes per ms of capture. */
const VIDEO_BYTES_PER_MS = (VIDEO_BITRATE + AUDIO_BITRATE) / 8 / 1000;
/** 64 kbps / 8 — voice bytes per ms of capture. */
const VOICE_BYTES_PER_MS = VOICE_AUDIO_BITRATE / 8 / 1000;

/** I5: request bodies ≤ 15 MB. */
const MAX_BATCH_BYTES = 15 * 1024 * 1024;
/** I1: queue buffer memory bound (~2.5 min of video). */
const QUEUE_CAP_BYTES = 30 * 1024 * 1024;

/** See the module header: generous so slow batches live, finite so stalls die. */
const CHUNK_POST_TIMEOUT_MS = 120_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
const CONTROL_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 10_000;

/** Status-poll bound: 5 quick attempts + 55 gentle ones ≈ 9.5 min (latitude, see report). */
const MAX_POLL_ATTEMPTS = 60;

/** §6.2/§6.6's pinned delete-request confirmation copy (the server sends the same words). */
const DELETE_REQUEST_COPY = "Josh will take care of it. Nothing is deleted by this page.";

/** The still-saving line shows once this much video is waiting (≈15 s). */
const STILL_SAVING_THRESHOLD_BYTES = 3 * 1024 * 1024;

/** finish's durationMs must be a positive number; a sub-second take floors here. */
const MIN_FINISH_DURATION_MS = 1_000;

/** The server's pinned daily-limit copy (mapped from the 429 daily-cap marker). */
export const DAILY_LIMIT_COPY = "You've recorded a lot today — please continue tomorrow.";

/**
 * pagehide bounds (spec §6.3 order 6 + goal 3): wait this long for the
 * recorder's final dataavailable/stop, then this long for queue.flush().
 * Only when both resolve do we send the keepalive finish; otherwise we
 * send NO finish, leaving the take open for the reload banner / backstop.
 */
export const PAGEHIDE_STOP_TIMEOUT_MS = 2_000;
export const PAGEHIDE_FLUSH_TIMEOUT_MS = 5_000;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

/**
 * First supported mime for the kind, probing the ladder at runtime —
 * `null` when nothing is supported, which drives the below-floor page
 * (§6.7). The probe is injectable so tests pin the ladder without a
 * browser; the default probes `MediaRecorder.isTypeSupported` when it
 * exists.
 *
 * @param {"video" | "voice"} kind
 * @param {(mime: string) => boolean} [isTypeSupported]
 * @returns {string | null}
 */
export function pickMime(kind, isTypeSupported) {
  const probe =
    isTypeSupported ??
    (typeof MediaRecorder === "function" && typeof MediaRecorder.isTypeSupported === "function"
      ? (mime) => MediaRecorder.isTypeSupported(mime)
      : null);
  if (probe === null) return null;
  const ladder = MIME_LADDERS[kind];
  if (ladder === undefined) return null;
  for (const mime of ladder) {
    if (probe(mime)) return mime;
  }
  return null;
}

/** Heartbeat cadence — spec §6.3 order of operations 7: 15 s. @returns {number} */
export function heartbeatIntervalMs() {
  return 15_000;
}

/**
 * The take-cap clock (§6.3): "ok" before 58 minutes, "warn" at 58 (the
 * gentle two-minutes-left line), "stop" at 60 (the take cap — this stop,
 * not the server's 30-min silence backstop).
 *
 * @param {number} elapsedMs
 * @returns {"ok" | "warn" | "stop"}
 */
export function takeCapPhase(elapsedMs) {
  if (elapsedMs >= 60 * 60_000) return "stop";
  if (elapsedMs >= 58 * 60_000) return "warn";
  return "ok";
}

/**
 * Elapsed digits for State 2: total minutes, zero-padded seconds — so the
 * 60-minute cap reads literally as "60:00".
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * @param {number} minutes
 * @returns {string} "less than a minute" | "1 minute" | "N minutes"
 */
function savedCountText(minutes) {
  const m = Math.max(0, Math.floor(minutes));
  if (m <= 0) return "less than a minute";
  if (m === 1) return "1 minute";
  return `${m} minutes`;
}

/**
 * State 3's minutes line — verb agrees with the count.
 *
 * @param {number} minutes
 * @returns {string}
 */
export function savedLine(minutes) {
  if (minutes <= 0) return "Less than a minute of story is safe.";
  if (minutes === 1) return "1 minute of story is safe.";
  return `${minutes} minutes of story are safe.`;
}

/**
 * The reload banner's line (§6.7 tab-discard row).
 *
 * @param {number} minutes
 * @returns {string}
 */
export function bannerLine(minutes) {
  return `We saved ${savedCountText(minutes)} from earlier.`;
}

/**
 * The interrupted variant's copy (§6.2 + §6.7's failure table). The
 * "Nothing was lost" rule: the claim appears ONLY when the queue flushed
 * completely (`flushed === true`) AND the interruption is an ordinary
 * stop (track ended / pagehide) — never on the overflow path (bytes were
 * dropped) and never on the backstop/410 path, where §6.2 says "the
 * screen says how many minutes were saved, full stop, without the claim."
 *
 * @param {{reason: "interrupted" | "network" | "gone" | "limit", minutes: number, flushed: boolean}} opts
 * @returns {{title: string, detail: string, nothingLost: boolean}}
 */
export function interruptedCopy({ reason, minutes, flushed }) {
  const m = Math.max(0, Math.floor(minutes));
  let title;
  let detail;
  if (reason === "network") {
    title = "Your internet paused";
    detail = `We saved ${savedCountText(m)}.`;
  } else if (reason === "limit") {
    title = DAILY_LIMIT_COPY;
    detail = `We saved ${savedCountText(m)}.`;
  } else if (reason === "gone") {
    title = "Your recording stopped early";
    detail =
      m === 0
        ? "Less than a minute of story was saved."
        : m === 1
          ? "1 minute of story was saved."
          : `${m} minutes of story were saved.`;
  } else {
    title = "Your recording stopped early";
    detail =
      m === 0
        ? "But less than a minute of story was saved."
        : m === 1
          ? "But 1 minute of story was saved."
          : `But ${m} minutes of story were saved.`;
  }
  const nothingLost = flushed === true && reason === "interrupted";
  return { title, detail, nothingLost };
}

/**
 * A history row's date: "Dec 13" in the person's own timezone, with the
 * year appended only when it isn't the current one (a multi-year archive
 * should say so). `""` for an unparseable date (a blank cell beats a
 * wrong one).
 *
 * @param {string} iso
 * @param {Date} [now] Defaults to the current date; injectable for tests.
 * @returns {string}
 */
export function formatHistoryDate(iso, now = new Date()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const base = `${MONTHS[date.getMonth()]} ${String(date.getDate()).padStart(2, "0")}`;
  return date.getFullYear() === now.getFullYear() ? base : `${base}, ${date.getFullYear()}`;
}

/**
 * §6.3 order of operations 1: getUserMedia constraints — 1280×720 ideal,
 * 30 fps ideal, selfie camera, echo cancellation + noise suppression
 * (voice: audio only).
 *
 * @param {"video" | "voice"} kind
 * @returns {MediaStreamConstraints}
 */
export function captureConstraints(kind) {
  const audio = { echoCancellation: true, noiseSuppression: true };
  if (kind === "voice") return { audio };
  return {
    video: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
      facingMode: "user",
    },
    audio,
  };
}

/**
 * §6.3 order of operations 3: MediaRecorder options with the spec's
 * explicit bitrates (voice omits the video bitrate — it has no video
 * track).
 *
 * @param {"video" | "voice"} kind
 * @param {string} mime
 * @returns {{mimeType: string, videoBitsPerSecond?: number, audioBitsPerSecond: number}}
 */
export function recorderOptions(kind, mime) {
  if (kind === "voice") {
    return { mimeType: mime, audioBitsPerSecond: VOICE_AUDIO_BITRATE };
  }
  return { mimeType: mime, videoBitsPerSecond: VIDEO_BITRATE, audioBitsPerSecond: AUDIO_BITRATE };
}

/**
 * Durable-server-side bytes → whole minutes, at the capture bitrate — the
 * honest number for the interrupted screens (the queue may hold bytes the
 * server never saw; the server's byte count is what was actually saved).
 *
 * @param {number} bytes
 * @param {"video" | "voice"} kind
 * @returns {number}
 */
export function estimateMinutes(bytes, kind) {
  return Math.max(0, Math.round(estimateDurationMs(bytes, kind) / 60_000));
}

/**
 * Durable bytes → milliseconds of story, for finish's durationMs on the
 * paths where wall-clock elapsed overcounts (bytes were dropped).
 *
 * @param {number} bytes
 * @param {"video" | "voice"} kind
 * @returns {number}
 */
export function estimateDurationMs(bytes, kind) {
  const perMs = kind === "voice" ? VOICE_BYTES_PER_MS : VIDEO_BYTES_PER_MS;
  return Math.max(0, Math.round(bytes / perMs));
}

/**
 * The personal token out of the page URL: `/r/<slug-tail>`. Null for any
 * other shape (defensive — the server only serves this script under
 * `/r/:token`).
 *
 * @param {string} pathname
 * @returns {string | null}
 */
export function parseToken(pathname) {
  const match = /^\/r\/([^/]+)$/.exec(pathname);
  return match === null ? null : match[1];
}

/**
 * A compact device descriptor derived from the browser's navigator
 * (platform + browser family only, ≤120 chars) for the spec §6.5 sidecar's
 * `device` field. Pure/injectable so Node tests can pin it.
 *
 * @param {{userAgent?: string, platform?: string, userAgentData?: {platform?: string}} | null | undefined} nav
 * @returns {string}
 */
export function deviceDescriptor(nav) {
  const ua = typeof nav?.userAgent === "string" ? nav.userAgent : "";
  let browser = "Browser";
  if (/Edg\//.test(ua)) browser = "Edge";
  else if (/OPR\//.test(ua)) browser = "Opera";
  else if (/Firefox\//.test(ua)) browser = "Firefox";
  else if (/Chrome\//.test(ua)) browser = "Chrome";
  else if (/Safari\//.test(ua)) browser = "Safari";
  const platform =
    (typeof nav?.userAgentData?.platform === "string" && nav.userAgentData.platform.trim()) ||
    (typeof nav?.platform === "string" && nav.platform.trim()) ||
    "Unknown";
  return `${platform} · ${browser}`.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
}

/**
 * Watch-button poll cadence (latitude): 2 s for the first five attempts
 * ("a few seconds after Saved"), then a gentle 10 s. Paused entirely
 * while the tab is hidden; capped at MAX_POLL_ATTEMPTS.
 *
 * @param {number} attempt 1-based poll attempt.
 * @returns {number}
 */
export function statusPollDelayMs(attempt) {
  return attempt <= 5 ? 2_000 : 10_000;
}

/**
 * The queue cap this page runs with — I1's ~30 MB — with one narrow,
 * explicit test seam: `window.__E2E_QUEUE_CAP_BYTES`. The e2e suite (and
 * only the e2e suite — it controls page init via addInitScript, which
 * runs before any page script evaluates) can set that global to a small
 * positive number, so the REAL overflow path (§6.7 network-down-over-cap:
 * onOverflow → the polite stop) runs in seconds at fake-media bitrates
 * (~40–50 KB/s) instead of the ~12 minutes the production cap needs.
 * Nothing else is configurable through it. The seam is SHRINK-ONLY: the
 * override is validated (a positive finite number) and clamped to
 * `QUEUE_CAP_BYTES`, so it can lower the queue's memory bound for the
 * test but can never zero, skip, or WIDEN I1's cap — deliberately or
 * otherwise. Production never sets it; a hand-set value in devtools is
 * self-harm only.
 *
 * @param {Window | null} win The page's window (deps-injected in unit tests).
 * @returns {number} The capBytes to hand the upload queue.
 */
export function queueCapBytes(win) {
  const override = win === null || win === undefined ? undefined : win.__E2E_QUEUE_CAP_BYTES;
  return typeof override === "number" && Number.isFinite(override) && override > 0
    ? Math.min(override, QUEUE_CAP_BYTES)
    : QUEUE_CAP_BYTES;
}

/**
 * The Watch-button status poll, extracted from the page layer so its
 * pause/resume discipline is testable (fetch, visibility, and delay are
 * injected; no DOM). One chain of attempts at a time: after each attempt
 * it re-arms ONLY while visible — a poll completing in a hidden tab does
 * not re-arm (a hidden tab never polls); `resume()` re-arms when the tab
 * comes back, and refuses to double-chain while an attempt is in flight.
 *
 * Restart safety: `start()` bumps a generation counter; a tick captures
 * the generation when it begins and re-checks it after its await — an
 * answer that straddles a restart (a new take's poll began while the
 * old take's fetch was in flight) is abandoned silently: never
 * delivered, never halting the new chain, never re-arming. The in-flight
 * slot is generation-scoped for the same reason: a stale generation's
 * await must not block or un-block the current one's.
 *
 * @param {{fetchStatus: (id: string) => Promise<{status: string, watchUrl?: string} | null>,
 *   visibilityState?: () => string, delayMs?: (attempt: number) => number,
 *   maxAttempts?: number}} opts
 * @returns {{start: (id: string, onSaved: (watchUrl: string) => void) => void,
 *   stop: () => void, pause: () => void, resume: () => void}}
 */
export function createStatusPoller(opts) {
  const fetchStatus = opts.fetchStatus;
  const visibilityState = opts.visibilityState ?? (() => "visible");
  const delayMs = opts.delayMs ?? statusPollDelayMs;
  const maxAttempts = opts.maxAttempts ?? MAX_POLL_ATTEMPTS;
  let generation = 0; // bumped by start(): in-flight ticks of older generations are stale
  let running = false;
  let timer = null;
  /** Generation whose attempt is awaiting; 0 = none. */
  let inFlightGen = 0;
  let attempt = 0;
  let takeId = null;
  /** @type {(watchUrl: string) => void} */
  let onSaved = () => {};

  function schedule(ms) {
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, ms);
  }

  async function tick() {
    // one chain per generation — a stale generation's await doesn't block us
    if (!running || inFlightGen === generation) return;
    const gen = generation; // this tick serves this generation; a start() since makes it stale
    attempt += 1;
    if (attempt > maxAttempts) {
      running = false;
      return;
    }
    inFlightGen = gen;
    let answer = null;
    try {
      answer = await fetchStatus(takeId);
    } catch {
      answer = null; // network/404 — retried, never fatal
    }
    if (inFlightGen === gen) inFlightGen = 0; // release only our own slot
    if (gen !== generation) return; // stale: abandon silently — no delivery, no halt, no re-arm
    if (!running) return; // stop() won the race; the answer is discarded
    if (answer !== null && answer.status === "saved" && typeof answer.watchUrl === "string" && answer.watchUrl !== "") {
      onSaved(answer.watchUrl);
      running = false;
      return;
    }
    if (visibilityState() === "visible") {
      schedule(delayMs(attempt));
    }
    // hidden: deliberately no re-arm — the page's visible handler calls
    // resume() when the tab comes back.
  }

  function stop() {
    running = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function start(id, saved) {
    stop();
    generation += 1; // any in-flight attempt of the previous poll is now stale
    takeId = id;
    onSaved = saved;
    attempt = 0;
    running = true;
    schedule(delayMs(1));
  }

  /** Hide: cancel the armed next attempt (an in-flight one self-checks). */
  function pause() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  /** Show: re-arm unless the current generation's attempt is in flight (it re-arms itself). */
  function resume() {
    if (running && timer === null && inFlightGen !== generation) {
      schedule(delayMs(Math.max(1, attempt)));
    }
  }

  return { start, stop, pause, resume };
}

/**
 * The queue's `post` boundary (Task 5's carry-forward: this wrapper owns
 * timeout + abort). PUTs the batch as raw bytes with the `x-sha256`
 * header, maps the response onto the queue's PostResult — 200/409's
 * nextOffset, 410's savedBytes (the queue ignores it; the page observes
 * it via `onServerOffset`) — and REJECTS on network failure, abort, or
 * an unparseable protocol response, which is exactly the queue's retry
 * signal.
 *
 * The timeout (default 120 s, see module header) is the only thing that
 * turns a never-settling fetch into a rejection; a fetch that honors the
 * abort signal is cut off cleanly, one that ignores it is raced.
 *
 * @param {{fetchFn?: typeof fetch, timeoutMs?: number, onServerOffset?: (bytes: number) => void}} [opts]
 * @returns {import("./upload-queue.js").PostFn}
 */
export function createChunkPost(opts = {}) {
  const doFetch = opts.fetchFn ?? ((...args) => fetch(...args));
  const timeoutMs = opts.timeoutMs ?? CHUNK_POST_TIMEOUT_MS;
  const onServerOffset = opts.onServerOffset ?? (() => {});
  return async function chunkPost(url, body, headers) {
    const controller = new AbortController();
    let timer = null;
    // The timeout promise: fires the abort (real fetches release their
    // connection) AND rejects the race below — so a fetch that ignores
    // the signal is still cut off. Rejecting is the queue's retry signal.
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("upload timed out"));
      }, timeoutMs);
    });
    try {
      const res = await Promise.race([
        doFetch(url, {
          method: "PUT",
          body,
          headers: { "x-sha256": headers["x-sha256"] },
          signal: controller.signal,
          cache: "no-store",
        }),
        timeout,
      ]);
      const text = await Promise.race([res.text(), timeout]);
      if (res.status === 200 || res.status === 409 || res.status === 410) {
        let parsed = null;
        try {
          parsed = text === "" ? null : JSON.parse(text);
        } catch {
          throw new Error("chunk response was not JSON");
        }
        if (parsed === null || typeof parsed !== "object") {
          throw new Error("chunk response was not JSON");
        }
        const raw = res.status === 410 ? parsed.savedBytes : parsed.nextOffset;
        const nextOffset = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
        onServerOffset(nextOffset);
        return { status: res.status, nextOffset };
      }
      // 429 / 413 / 5xx / odd — the queue classifies; no offset to report.
      // A 429 may carry the daily-cap marker JSON so the queue can map it
      // to the daily-limit copy instead of the transient-overload path.
      if (res.status === 429) {
        try {
          const parsed = text === "" ? null : JSON.parse(text);
          if (parsed !== null && typeof parsed === "object" && typeof parsed.error === "string") {
            return { status: res.status, nextOffset: 0, error: parsed.error };
          }
        } catch {
          // plain-text overload body — no marker
        }
      }
      return { status: res.status, nextOffset: 0 };
    } finally {
      clearTimeout(timer);
    }
  };
}

// ---------------------------------------------------------------------------
// The page — DOM wiring (Task 7's e2e is its test)
// ---------------------------------------------------------------------------

const SECTION_IDS = [
  "state-greeting",
  "state-recording",
  "state-saved",
  "state-interrupted",
  "state-below-floor",
  "state-error",
  "state-verify",
];

/**
 * Builds the page controller. All browser globals are resolved at call
 * time (never at module load, so Node can import the pure parts above).
 *
 * @param {{document?: Document, window?: Window, fetch?: typeof fetch,
 *   mediaDevices?: MediaDevices, MediaRecorder?: typeof MediaRecorder,
 *   AudioContext?: typeof AudioContext}} [deps]
 */
export function createRecorderPage(deps = {}) {
  const doc = deps.document ?? (typeof document !== "undefined" ? document : null);
  const win = deps.window ?? (typeof window !== "undefined" ? window : null);
  const fetchFn = deps.fetch ?? (typeof fetch === "function" ? fetch : null);
  const mediaDevices =
    deps.mediaDevices ?? (win !== null && win.navigator ? win.navigator.mediaDevices : null);
  const MediaRecorderCtor =
    deps.MediaRecorder ?? (typeof MediaRecorder !== "undefined" ? MediaRecorder : null);
  const AudioContextCtor = deps.AudioContext ?? (win !== null ? win.AudioContext : undefined);

  /** Cached element lookup by DOM id — the only DOM access in this module. */
  const cache = new Map();
  function el(id) {
    if (!cache.has(id)) cache.set(id, doc.getElementById(id));
    return cache.get(id);
  }

  let token = null;
  let person = null;
  let bannerTake = null;
  /** In-flight guard for the recovery buttons — a double-tap must not burn attempts. */
  let recoverBusy = false;
  /** Whether the verify screen is the second-device wall (live token) or voluntary recovery. */
  let verifyWalled = false;
  /** In-flight guard for the saved screen's delete-request button. */
  let deleteRequestBusy = false;
  /** The take shown on the saved screen (the delete request's target). */
  let savedTakeId = null;

  // Per-take state (reset by beginTake).
  let kind = null;
  let mime = null;
  let stream = null;
  let recorder = null;
  let queue = null;
  let takeId = null;
  let startedAt = 0;
  let totalPushed = 0;
  let ackedBytes = 0;
  let overflowed = false;
  let concluded = false;
  let warnedAtCap = false;
  /** Set synchronously before getUserMedia so a double-tap cannot start two takes. */
  let preparing = false;

  let heartbeatTimer = null;
  let elapsedTimer = null;
  let wakeSentinel = null;
  /** The page's ONE display-only AudioContext — reused across voice takes (see startWaveform). */
  let audioCtx = null;
  /** This take's mic tap into the AudioContext; disconnected at stop. */
  let waveformSource = null;
  /**
   * The devicePixelRatio the waveform bitmap was last sized with — kept
   * in sync with the bitmap (both update together at sizing, both retain
   * their previous value when sizing is skipped) so the draw loop can
   * scale device-space constants (the stroke width) back to CSS pixels.
   * 1 until the first sizing runs, matching the HTML-default bitmap.
   */
  let waveformDpr = 1;
  /** How many AudioContexts this page has ever created — the reuse invariant's counter. */
  let audioContextCreations = 0;
  let rafId = 0;

  /** The runtime mime probe — bound to the page's MediaRecorder. */
  function probe(mimeToCheck) {
    if (MediaRecorderCtor === null || typeof MediaRecorderCtor.isTypeSupported !== "function") {
      return false;
    }
    return MediaRecorderCtor.isTypeSupported(mimeToCheck);
  }

  // -- small DOM helpers ---------------------------------------------------

  function showState(name) {
    const wanted = `state-${name}`;
    for (const id of SECTION_IDS) {
      el(id).hidden = id !== wanted;
    }
  }

  function showError(copy, opts = {}) {
    el("error-copy").textContent = copy;
    // Try again (reload) is always offered: every error screen is reached
    // with no take in flight, so a reload is always a safe way back.
    el("error-retry").hidden = opts.retry === false;
    showState("error");
  }

  function stopTracks(localStream) {
    for (const track of localStream.getTracks()) track.stop();
  }

  /**
   * fetch + bounded timeout, JSON-when-present. Never throws on HTTP
   * statuses; rejects only when the request itself fails (the callers
   * own the plain-language copy).
   *
   * @param {string} url
   * @param {{method?: string, body?: string, timeoutMs?: number, keepalive?: boolean}} [opts]
   */
  async function fetchJson(url, opts = {}) {
    const { method = "GET", body, timeoutMs = CONTROL_TIMEOUT_MS, keepalive = false } = opts;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init = { method, signal: controller.signal, cache: "no-store", keepalive };
      if (body !== undefined) {
        init.body = body;
        init.headers = { "content-type": "application/json" };
      }
      const res = await fetchFn(url, init);
      const text = await res.text();
      let json = null;
      if (text !== "") {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      return { status: res.status, text, json };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The Watch-button poll — the page seam of createStatusPoller: real
   * fetches (tolerated), the document's visibility, spec cadence + cap.
   */
  const poller = createStatusPoller({
    fetchStatus: async (id) => {
      try {
        const res = await fetchJson(`/api/takes/${id}`, { timeoutMs: POLL_TIMEOUT_MS });
        return res.json;
      } catch {
        return null;
      }
    },
    visibilityState: () => doc.visibilityState,
  });

  // -- greeting / person data ----------------------------------------------

  /**
   * §6.2 State 1 + the reload banner (§6.7 tab-discard row). An open take
   * is offered as "keep it" (finish it now — its file is durable
   * server-side) or "not now". "Not now" does NOT delete anything (v1
   * never deletes): the take simply stops being heartbeated, so the
   * server's 30-minute silence backstop finalizes it — §6.7's data
   * column. A 0-byte open take hides the banner entirely (there is no
   * story to keep, and finish rejects durationMs ≤ 0).
   */
  async function loadPerson() {
    let res;
    try {
      res = await fetchJson(`/api/person?token=${encodeURIComponent(token)}`);
    } catch {
      showError("We couldn't reach the story saver — please check your internet and reload the page.");
      return;
    }
    if (res.status === 403) {
      // §6.1a's one wall: this device isn't remembered. The page behind it
      // (record + history) waits until the email code is typed here.
      showVerify(true);
      return;
    }
    if (res.status === 404) {
      showError("This link isn't working — ask Josh to re-send it.");
      return;
    }
    if (res.status !== 200 || res.json === null || typeof res.json.name !== "string") {
      showError("Something went wrong on our end — please reload the page and try again.");
      return;
    }
    person = res.json;
    renderGreeting();
    showState("greeting");
  }

  // -- the once-per-device email code (§6.1a ladder, §6.2 recovery) --------

  /**
   * The verify state serves two entries: the wall (a second device, from
   * loadPerson's 403 — no way back until a code succeeds) and the
   * greeting's quiet "Lost your link?" line (voluntary, so "back" is
   * offered). Success navigates to the fresh link the check returns; the
   * old one retired server-side.
   *
   * @param {boolean} walled
   */
  function showVerify(walled) {
    verifyWalled = walled;
    el("verify-subtitle").textContent = walled
      ? "We haven't seen this device before."
      : "We can email you a code for this page.";
    el("verify-cancel").hidden = walled;
    showState("verify");
    el("recover-email").focus();
  }

  /** @param {string} copy */
  function showRecoverError(copy) {
    el("recover-error").textContent = copy;
    el("recover-error").hidden = false;
  }

  async function onRecoverSend() {
    if (recoverBusy) return;
    const email = el("recover-email").value.trim();
    if (email === "") {
      showRecoverError("Please type your email first.");
      return;
    }
    recoverBusy = true;
    let res;
    try {
      res = await fetchJson("/api/recover/start", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
    } catch {
      showRecoverError("We couldn't reach the email sender — please check your internet and try again.");
      return;
    } finally {
      recoverBusy = false;
    }
    // The server answers the same whether or not the address is on file —
    // the copy below is honest about that without naming it.
    if (res.status !== 200) {
      showRecoverError("We couldn't start the code email — please try again.");
      return;
    }
    el("recover-error").hidden = true;
    el("recover-sent").hidden = false;
    el("recover-code").hidden = false;
    el("recover-code-label").hidden = false;
    el("recover-check").hidden = false;
    el("recover-code").focus();
  }

  async function onRecoverCheck() {
    if (recoverBusy) return;
    const email = el("recover-email").value.trim();
    const code = el("recover-code").value.trim();
    if (!/^\d{6}$/.test(code)) {
      showRecoverError("Please type the 6-digit code from the email.");
      return;
    }
    recoverBusy = true;
    let res;
    try {
      const payload = verifyWalled && token !== null ? { email, code, token } : { email, code };
      res = await fetchJson("/api/recover/check", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    } catch {
      showRecoverError("We couldn't reach the story saver — please try again.");
      return;
    } finally {
      recoverBusy = false;
    }
    if (res.status === 200 && res.json !== null && typeof res.json.url === "string") {
      // Tokenless recovery: the page is the person's again — the fresh
      // link, on this device. replace(): the old URL is dead; the Back
      // button should not offer it.
      win.location.replace(res.json.url);
      return;
    }
    if (res.status === 200 && res.json !== null && res.json.ok === true) {
      // Wall verification: the CURRENT link is still live and this device
      // is now remembered — reload the same /r/:token, now past the gate.
      win.location.reload();
      return;
    }
    if (res.status === 429) {
      showRecoverError("Too many tries — please wait a few minutes, or ask Josh to re-send your link.");
      return;
    }
    showRecoverError("That code didn't match — please check the email and try again.");
  }

  /**
   * §6.2's one-primary-action rule while the reload banner is up: the
   * decision at hand is keep-or-not, so "Keep it" is the single primary
   * and the record buttons are hidden (choosing means deciding — "Not
   * now" dismisses and restores the greeting's normal hierarchy).
   */
  function setRecordControlsHidden(hidden) {
    el("record-video").hidden = hidden;
    el("record-voice").hidden = hidden;
  }

  function renderGreeting() {
    el("greeting-title").textContent = `Hi ${person.name}. 💜`;

    el("history-list").replaceChildren(
      ...person.history.map((take) => {
        const li = doc.createElement("li");
        const minutes = take.minutes > 0 ? `${take.minutes} min` : "a moment";
        li.append(`${formatHistoryDate(take.date, new Date())} · ${take.label} · ${minutes} · `);
        const link = doc.createElement("a");
        link.href = take.watchUrl;
        link.textContent = "▶ Watch";
        li.append(link);
        return li;
      }),
    );
    el("history").hidden = person.history.length === 0;

    const open = person.openTake;
    if (open !== null && typeof open.bytes === "number" && open.bytes > 0) {
      bannerTake = open;
      el("banner-line").textContent = bannerLine(estimateMinutes(open.bytes, open.kind));
      el("open-take-banner").hidden = false;
      setRecordControlsHidden(true);
    } else {
      bannerTake = null;
      el("open-take-banner").hidden = true;
      setRecordControlsHidden(false);
    }
  }

  /**
   * "Keep it": finish the reopened take now. durationMs is the
   * byte-estimated duration (wall-clock elapsed is unknown after a
   * reload; the pipeline's ffprobe owns the real number, Task 9); the
   * mime is re-probed on this device — the same probe that produced it
   * the first time (bottom rung as a never-null fallback).
   */
  async function keepOpenTake() {
    const open = bannerTake;
    if (open === null) return;
    const durationMs = Math.max(MIN_FINISH_DURATION_MS, estimateDurationMs(open.bytes, open.kind));
    const mimeForFinish = pickMime(open.kind, probe) ?? MIME_LADDERS[open.kind].at(-1);
    let res;
    try {
      res = await fetchJson(`/api/takes/${open.id}/finish`, {
        method: "POST",
        body: JSON.stringify({ durationMs, mime: mimeForFinish }),
      });
    } catch {
      showError("We couldn't reach the story saver — your story is still safe. Please reload and try again.");
      return;
    }
    if (res.status === 410 && res.json !== null && typeof res.json.savedBytes === "number") {
      // the backstop finalized it while the person was away — same good ending
      showSaved(estimateMinutes(res.json.savedBytes, open.kind), open.id);
      return;
    }
    if (res.status !== 202) {
      showError("We couldn't finish saving that story — please reload the page and try again.");
      return;
    }
    showSaved(estimateMinutes(open.bytes, open.kind), open.id);
  }

  // -- capture ---------------------------------------------------------------

  /**
   * §6.3's flow with one order choice surfaced in the report: probe mime
   * (no side effects) → getUserMedia (permission) → create the take — so
   * the common permission-denied failure leaves no empty open take
   * behind. `beginTake` then wires recorder → queue → wake lock →
   * heartbeat.
   *
   * @param {"video" | "voice"} k
   */
  async function startRecording(k) {
    if (preparing || recorder !== null) return; // already preparing/recording — double-tap guard
    preparing = true;
    el("record-video").disabled = true;
    el("record-voice").disabled = true;
    try {
      const chosenMime = pickMime(k, probe);
      if (chosenMime === null) {
        // §6.7: no supported mime on this device — plain-language page
        showState("below-floor");
        return;
      }
      let localStream;
      try {
        localStream = await mediaDevices.getUserMedia(captureConstraints(k));
      } catch (err) {
        showCaptureFailure(err, k);
        return;
      }
      let takeIdFromServer;
      try {
        const res = await fetchJson("/api/takes", {
          method: "POST",
          body: JSON.stringify({ token, kind: k, device: deviceDescriptor(win?.navigator) }),
        });
        if (res.status === 201 && res.json !== null && typeof res.json.takeId === "string") {
          takeIdFromServer = res.json.takeId;
        } else {
          stopTracks(localStream);
          showCreateFailure(res);
          return;
        }
      } catch {
        stopTracks(localStream);
        showCreateFailure(null);
        return;
      }
      let rec;
      try {
        rec = new MediaRecorderCtor(localStream, recorderOptions(k, chosenMime));
      } catch {
        // a device that can't construct the recorder for the probed mime:
        // nothing is recording — stop the tracks, close the orphaned take,
        // and say so plainly
        stopTracks(localStream);
        finishOrphanedTake(takeIdFromServer, chosenMime);
        showError("We couldn't start the recording — please try again, or ask Josh for help.");
        return;
      }
      beginTake(k, chosenMime, localStream, takeIdFromServer, rec);
    } finally {
      preparing = false;
      el("record-video").disabled = false;
      el("record-voice").disabled = false;
    }
  }

  /**
   * A take created server-side but never started client-side (recorder
   * construction or start threw): finish it now as an empty take — Task
   * 4's uniform empty-take path — rather than leave a 30-minute open
   * row. Best-effort and tolerated: if it fails, the backstop finalizes
   * it instead.
   *
   * @param {string} id
   * @param {string} mimeForFinish
   */
  function finishOrphanedTake(id, mimeForFinish) {
    void fetchJson(`/api/takes/${id}/finish`, {
      method: "POST",
      body: JSON.stringify({ durationMs: MIN_FINISH_DURATION_MS, mime: mimeForFinish }),
    }).catch(() => {});
  }

  /** §6.7 camera-permission row: plain-language re-allow instructions. */
  function showCaptureFailure(err, k) {
    const what = k === "voice" ? "microphone" : "camera";
    if (err instanceof Error && err.name === "NotAllowedError") {
      showError(
        `The ${what} is turned off for this page. Tap the little ${what} icon in your browser's address bar, choose "Allow", then try again.`,
      );
      return;
    }
    if (err instanceof Error && err.name === "NotFoundError") {
      const other = k === "video" ? "Just use my voice" : "Record a video";
      showError(`We couldn't find a ${what} on this device — you could try "${other}" instead.`);
      return;
    }
    showError(`We couldn't start the ${what} — please try again, or ask Josh for help.`);
  }

  /** The server's own plain-language refusal (e.g. the 429 daily-limit copy) when present. */
  function showCreateFailure(res) {
    if (res !== null && res.status === 429 && res.text !== "") {
      showError(res.text);
      return;
    }
    showError("We couldn't start the recording — please check your internet and try again.");
  }

  function beginTake(k, chosenMime, localStream, id, rec) {
    kind = k;
    mime = chosenMime;
    stream = localStream;
    takeId = id;
    totalPushed = 0;
    ackedBytes = 0;
    overflowed = false;
    concluded = false;
    warnedAtCap = false;

    stopStatusPoll();
    el("saved-watch").hidden = true;
    el("interrupted-watch").hidden = true;
    el("cap-warning").hidden = true;
    el("saving-note").hidden = true;
    el("nothing-lost").hidden = true;
    el("stop-button").disabled = false;

    queue = createUploadQueue({
      post: createChunkPost({
        fetchFn,
        timeoutMs: CHUNK_POST_TIMEOUT_MS,
        // the page's durable-bytes truth: the server's own offset, from
        // 200/409 nextOffsets and 410 savedBytes alike
        onServerOffset: (bytes) => {
          if (bytes > ackedBytes) ackedBytes = bytes;
        },
      }),
      takeUrl: `/api/takes/${takeId}`,
      maxBatchBytes: MAX_BATCH_BYTES,
      capBytes: queueCapBytes(win), // the e2e seam's one knob (see its JSDoc)
      // §6.7 network-down-over-cap: politely stop and finalize
      onOverflow: () => {
        overflowed = true;
        void conclude({ interrupted: true, reason: "network" });
      },
      onDailyLimit: () => {
        void conclude({ interrupted: true, reason: "limit" });
      },
      sha256Hex: defaultSha256Hex,
    });

    recorder = rec;
    recorder.ondataavailable = (event) => {
      if (event.data !== null && event.data.size > 0) {
        totalPushed += event.data.size;
        queue.push(event.data);
      }
    };
    recorder.onerror = () => {
      void conclude({ interrupted: true, reason: "interrupted" });
    };
    for (const track of stream.getTracks()) {
      // C3: the OS revoking camera/mic is an interruption, not an error
      track.onended = () => {
        void conclude({ interrupted: true, reason: "interrupted" });
      };
    }

    // Show the recording state BEFORE the video/waveform wiring below:
    // the waveform's canvas bitmap is sized to its rendered box inside
    // startWaveform, which needs the layout live (an element in a hidden
    // section measures 0×0). The stop button is already enabled and the
    // elapsed digits reset, so nothing half-built is ever visible.
    el("elapsed").textContent = "0:00";
    showState("recording");

    if (kind === "video") {
      el("waveform").hidden = true;
      el("preview").hidden = false;
      el("preview").srcObject = stream;
    } else {
      // §6.2: voice is State 2 with a waveform and no preview
      el("preview").hidden = true;
      el("preview").srcObject = null;
      el("waveform").hidden = false;
      startWaveform(stream);
    }

    startedAt = Date.now();
    try {
      recorder.start(1000); // 1 s timeslice (§6.3 order 3)
    } catch {
      // construction succeeded but start threw (bad state, busy device):
      // tear down the half-built take, close the orphaned server take,
      // and say so plainly — never leave a dead greeting + leaked stream
      failedToStartRecording();
      return;
    }

    void requestWakeLock();
    heartbeatTimer = setInterval(() => void sendHeartbeat(), heartbeatIntervalMs());
    elapsedTimer = setInterval(onTick, 250);
  }

  /**
   * Recorder.start() threw after beginTake wired everything — unwind it
   * all: handlers off, tracks stopped, page state reset, the server take
   * closed as empty, plain-language error screen with Try-again.
   */
  function failedToStartRecording() {
    const orphanId = takeId;
    const orphanMime = mime;
    recorder.ondataavailable = null;
    recorder.onerror = null;
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    el("preview").srcObject = null;
    stopWaveform();
    stopStatusPoll();
    recorder = null;
    stream = null;
    queue = null;
    takeId = null;
    kind = null;
    mime = null;
    concluded = false;
    finishOrphanedTake(orphanId, orphanMime);
    showError("We couldn't start the recording — please try again, or ask Josh for help.");
  }

  function clearTakeTimers() {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (elapsedTimer !== null) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function onTick() {
    const elapsed = Date.now() - startedAt;
    el("elapsed").textContent = formatElapsed(elapsed);
    // §6.7 network-drop row: bytes piling up = saving is waiting
    if (!concluded) {
      el("saving-note").hidden = queue.bufferedBytes() < STILL_SAVING_THRESHOLD_BYTES;
    }
    const phase = takeCapPhase(elapsed);
    if (phase === "warn") {
      if (!warnedAtCap) {
        warnedAtCap = true;
        el("cap-warning").hidden = false;
      }
    } else if (phase === "stop") {
      // the 60-minute take cap — a normal finish (§6.7 "second take file")
      void conclude({ interrupted: false, reason: "cap" });
    }
  }

  /**
   * §6.3 order 7: the 15 s liveness ping. 410 means the server finalized
   * under us (the backstop won a network-drop race) — stop and show the
   * honest minutes. A network failure is silence: the server's backstop
   * owns it.
   */
  async function sendHeartbeat() {
    if (takeId === null || concluded) return;
    try {
      const res = await fetchJson(`/api/takes/${takeId}/heartbeat`, {
        method: "PUT",
        timeoutMs: HEARTBEAT_TIMEOUT_MS,
      });
      if (res.status === 410 && res.json !== null && typeof res.json.savedBytes === "number") {
        void conclude({ interrupted: true, reason: "gone", savedBytes: res.json.savedBytes });
      }
    } catch {
      // offline heartbeats are exactly the silence the backstop watches
    }
  }

  // -- wake lock (§6.3 order 5, C3) -----------------------------------------

  async function requestWakeLock() {
    const wakeLock = win !== null && win.navigator ? win.navigator.wakeLock : null;
    if (wakeLock === null || wakeLock === undefined || typeof wakeLock.request !== "function") {
      return; // unsupported: degrade silently, no badge
    }
    if (wakeSentinel !== null && wakeSentinel.released !== true) {
      updateWakeBadge(); // already held — never stack sentinels
      return;
    }
    try {
      wakeSentinel = await wakeLock.request("screen");
    } catch {
      wakeSentinel = null;
    }
    updateWakeBadge();
    if (wakeSentinel !== null && typeof wakeSentinel.addEventListener === "function") {
      wakeSentinel.addEventListener("release", updateWakeBadge);
    }
  }

  function updateWakeBadge() {
    const held = wakeSentinel !== null && wakeSentinel.released !== true;
    el("wake-badge").hidden = !held;
  }

  function releaseWakeLock() {
    if (wakeSentinel === null) return;
    try {
      void wakeSentinel.release();
    } catch {
      // already gone — the badge update below is the truth
    }
    wakeSentinel = null;
    updateWakeBadge();
  }

  // -- voice waveform ---------------------------------------------------------

  /**
   * §6.2: voice is State 2 with a waveform and no preview — an
   * AnalyserNode over the mic, drawn to a canvas. The AudioContext is
   * the page's ONE, created lazily and REUSED across takes: the pilot's
   * Android finding was the voice-after-voice dead line — the second
   * voice take is the only flow that closed a context and re-created
   * one, and Android Chrome hands the re-created context back in
   * "suspended" state (a suspended context's analyser buffer freezes at
   * its initial all-128s (the midline value the draw maps to a flat line),
   * while MediaRecorder taps the raw stream and capture is unaffected:
   * the pilot's dead-line take contains clear speech). One long-lived,
   * display-only context never walks the close→re-create path, and
   * `resume()` covers a context that arrives (or returns from a
   * background suspension) suspended. The per-take source is
   * disconnected at stop; the draw loop's lifetime is THIS take's
   * wiring (captured in its closure), not the shared page state.
   *
   * @param {MediaStream} localStream
   */
  function startWaveform(localStream) {
    if (AudioContextCtor === null || AudioContextCtor === undefined) return;
    try {
      if (audioCtx === null || audioCtx.state === "closed") {
        audioCtx = new AudioContextCtor();
        audioContextCreations += 1;
      }
      // Autoplay policy can deliver a suspended context (creation happens
      // after the getUserMedia/POST awaits, detached from the click's
      // task); resume() is a no-op on a running context.
      if (audioCtx.state === "suspended") {
        void audioCtx.resume().catch(() => {});
      }
      const source = audioCtx.createMediaStreamSource(localStream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      waveformSource = source;
      const bins = new Uint8Array(analyser.fftSize);
      const canvas = el("waveform");
      // Size the bitmap to the canvas's rendered box (portrait fills the
      // tall frame — a fixed 640×140 bitmap there would be magnified and
      // mostly cropped) × devicePixelRatio for crispness. Measurable here
      // because beginTake shows the recording state BEFORE wiring the
      // waveform; a zero-sized rect (unexpected) keeps the HTML defaults.
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const dpr = (win !== null && typeof win.devicePixelRatio === "number" ? win.devicePixelRatio : 1) || 1;
        canvas.width = Math.max(1, Math.round(rect.width * dpr));
        canvas.height = Math.max(1, Math.round(rect.height * dpr));
        waveformDpr = dpr;
      }
      const ctx2d = canvas.getContext("2d");
      const draw = () => {
        // this loop serves THIS take's source: stopWaveform (or a newer
        // take) replaces it and the loop dies with its own wiring
        if (waveformSource !== source || audioCtx === null) return;
        analyser.getByteTimeDomainData(bins);
        const w = canvas.width;
        const h = canvas.height;
        ctx2d.fillStyle = "#ffffff";
        ctx2d.fillRect(0, 0, w, h);
        ctx2d.strokeStyle = "#a8001a";
        // device-space stroke: × the dpr the bitmap was sized with, so it
        // stays ~3 CSS px on every device (a fixed 3 would thin ~10× on a
        // dpr ~3 phone — the pilot-fix regression this line closes)
        ctx2d.lineWidth = 3 * waveformDpr;
        ctx2d.beginPath();
        for (let i = 0; i < bins.length; i += 1) {
          const x = (i / (bins.length - 1)) * w;
          const y = h / 2 + ((bins[i] - 128) / 128) * (h / 2 - 4);
          if (i === 0) ctx2d.moveTo(x, y);
          else ctx2d.lineTo(x, y);
        }
        ctx2d.stroke();
        rafId = requestAnimationFrame(draw);
      };
      draw();
    } catch {
      audioCtx = null; // the mic still records; the page just shows no wave
    }
  }

  /**
   * Stop the visualization: kill the draw loop and disconnect this
   * take's mic tap. The AudioContext itself STAYS (reused by the next
   * voice take — closing per take was the pilot bug's trigger; an idle
   * running context costs nothing).
   */
  function stopWaveform() {
    if (rafId !== 0) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (waveformSource !== null) {
      try {
        waveformSource.disconnect();
      } catch {
        // already disconnected
      }
      waveformSource = null;
    }
  }

  /**
   * e2e-only, READ-ONLY waveform probe — the voice-after-voice spec's
   * mechanism pin (the same seam pattern as `__E2E_QUEUE_CAP_BYTES`,
   * Task 7). The e2e suite opts in via `window.__E2E_WAVEFORM_PROBE =
   * true` (addInitScript, before any page script runs); the page then
   * publishes one getter exposing the waveform wiring's live state:
   * the shared context's AudioContextState, whether a take's source is
   * wired, and `contextCreations` — how many AudioContexts this page
   * has ever created. That counter IS the reuse invariant: a per-take
   * close→re-create bumps it even when the re-created context runs
   * fine (desktop Chromium), which a state-only probe cannot see. No
   * knobs — production never sets the flag, so nothing is published; a
   * devtools user who sets it learns only what the canvas already shows.
   */
  function wireWaveformProbe() {
    if (win === null || win.__E2E_WAVEFORM_PROBE !== true) return;
    win.__E2E_WAVEFORM = () => ({
      contextState: audioCtx === null ? "none" : audioCtx.state,
      sourceWired: waveformSource !== null,
      contextCreations: audioContextCreations,
    });
  }

  // -- concluding a take ------------------------------------------------------

  // -- concluding a take ------------------------------------------------------

  /** Resolve true if promise settles before ms, false on timeout (never rejects). */
  function withTimeout(promise, ms) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, ms);
      Promise.resolve(promise).then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(true);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(true);
        },
      );
    });
  }

  /**
   * The one funnel for every way a take ends — the stop button, the
   * 60-minute cap, track.onended, recorder.onerror, pagehide, the queue's
   * overflow, the daily cap, and the heartbeat's 410. Re-entrant-safe
   * (first caller wins); heartbeats stop here, which is what arms the
   * server's 30-min backstop as the bound on a stuck flush.
   *
   * @param {{interrupted: boolean, reason: "finished" | "cap" | "interrupted" | "network" | "gone" | "limit",
   *   savedBytes?: number, pagehide?: boolean}} opts
   */
  async function conclude(opts) {
    if (concluded) return;
    concluded = true;
    const { interrupted, reason, savedBytes, pagehide = false } = opts;
    const elapsed = Date.now() - startedAt;

    clearTakeTimers();
    el("stop-button").disabled = true;
    releaseWakeLock();
    stopWaveform();
    // detach the interruption sources first so our own stop() cannot
    // re-enter conclude; ondataavailable stays — the final chunk matters
    recorder.onerror = null;
    for (const track of stream.getTracks()) track.onended = null;

    /**
     * Stop the recorder and wait for its final chunk (dataavailable
     * precedes onstop — the closing moov atom for MP4 rides there).
     * Bounded for pagehide; the normal UI path stays unbounded (a bound
     * raced against onstop would flush a moov-less file; MediaRecorder
     * guarantees the stop event).
     */
    const stopRecorderBounded = (timeoutMs) =>
      new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          resolve(ok);
        };
        recorder.onstop = () => finish(true);
        if (recorder.state === "inactive") {
          finish(true);
          return;
        }
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timer = setTimeout(() => finish(false), timeoutMs);
        }
        try {
          recorder.stop();
        } catch {
          finish(true);
        }
      });

    if (pagehide) {
      // The page is dying; no UI (the next load's banner/history states
      // what was saved). Same order as the normal path, bounded: stop →
      // await the final chunk → flush every queued byte. Send the
      // keepalive finish ONLY after the flush resolves; if either bound
      // expires, send NO finish — the take stays open and the reload
      // banner / backstop finalizes from whatever landed intact.
      const stopped = await stopRecorderBounded(PAGEHIDE_STOP_TIMEOUT_MS);
      if (!stopped) return;
      const flushed = await withTimeout(queue.flush(), PAGEHIDE_FLUSH_TIMEOUT_MS);
      if (!flushed) return;
      void fetchJson(`/api/takes/${takeId}/finish`, {
        method: "POST",
        body: JSON.stringify({ durationMs: Math.max(MIN_FINISH_DURATION_MS, elapsed), mime }),
        keepalive: true,
      }).catch(() => {});
      return;
    }

    await stopRecorderBounded(Infinity);
    for (const track of stream.getTracks()) track.stop();
    el("preview").srcObject = null;

    if (reason === "network") {
      // §6.7: "Take finalized with what's uploaded." Show the screen at
      // once — the person is told their internet paused NOW, not after a
      // finish that may take 30 s to fail on a dead network — then
      // finalize in the background. Do NOT await the flush: the queue
      // keeps retrying its held bytes; if the network returns before the
      // backstop, they land on this still-open take; otherwise its 410
      // ends the queue quietly.
      el("saving-note").hidden = true;
      showInterrupted(reason, estimateMinutes(ackedBytes, kind), false);
      void attemptFinish(Math.max(MIN_FINISH_DURATION_MS, estimateDurationMs(ackedBytes, kind)));
      return;
    }

    if (reason === "gone") {
      // the server finalized under us (§6.3's 410) — it is already done;
      // say exactly how many minutes were saved, full stop (§6.2)
      const bytes = typeof savedBytes === "number" ? savedBytes : ackedBytes;
      showInterrupted(reason, estimateMinutes(bytes, kind), false);
      return;
    }

    // finished / cap / interrupted: drain the queue, then finalize.
    // This await is §6.7's "Your story is still saving… (it will wait)":
    // flush() resolves when everything acks, or when the take dies (the
    // backstop's 410 ends the queue) — never rejects.
    el("saving-note").textContent = "Your story is still saving… (it will wait)";
    el("saving-note").hidden = false;
    await queue.flush();
    el("saving-note").hidden = true;

    // The honest flushed flag: every recorded byte was acked by the
    // server, and nothing was dropped by the cap.
    const flushed = !overflowed && ackedBytes >= totalPushed;
    const minutes = flushed ? Math.round(elapsed / 60_000) : estimateMinutes(ackedBytes, kind);
    const durationMs = Math.max(
      MIN_FINISH_DURATION_MS,
      flushed ? elapsed : estimateDurationMs(ackedBytes, kind),
    );
    await attemptFinish(durationMs);
    if (interrupted) {
      showInterrupted(reason, minutes, flushed);
    } else {
      showSaved(minutes, takeId);
    }
  }

  /**
   * finish, tolerated: 202 = finalizing (the poll takes over); 410 = the
   * backstop already finalized it (fine — the poll finds it); a network
   * failure leaves the take open, and the backstop owns it. durationMs
   * and mime are metadata — the server's pipeline trusts only its own
   * ffprobe (§6.3 order 2), so estimates are honest enough here.
   *
   * @param {number} durationMs
   */
  async function attemptFinish(durationMs) {
    try {
      await fetchJson(`/api/takes/${takeId}/finish`, {
        method: "POST",
        body: JSON.stringify({ durationMs, mime }),
      });
    } catch {
      // the take stays open; the server's backstop finalizes it
    }
  }

  /**
   * The stop button — §6.2's one primary action in State 2.
   * @returns {Promise<void>}
   */
  async function stopRecording() {
    await conclude({ interrupted: false, reason: "finished" });
  }

  // -- final screens + the Watch poll ---------------------------------------

  /**
   * §6.2 State 3. "Saved" shows the moment the take is durable
   * server-side (finish's 202); the Watch button fades in when the poll
   * sees status saved + watchUrl.
   *
   * @param {number} minutes
   * @param {string} id
   */
  function showSaved(minutes, id) {
    el("saved-title").textContent = `✔ Saved, ${person.name}.`;
    el("saved-line").textContent = savedLine(minutes);
    el("saved-watch").hidden = true;
    savedTakeId = id;
    resetDeleteRequest();
    showState("saved");
    startStatusPoll(id, el("saved-watch"));
  }

  /**
   * §6.2/§6.6's quiet delete-request control. Records the ask server-side
   * (the app never deletes anything) and shows the server's plain
   * confirmation copy. Pending state: disabled button + "Asking Josh…";
   * failure: re-enabled with a plain retry line, never a dead end.
   */
  async function onDeleteRequest() {
    if (deleteRequestBusy || savedTakeId === null) return;
    deleteRequestBusy = true;
    const button = el("delete-request");
    const status = el("delete-request-status");
    button.disabled = true;
    button.textContent = "Asking Josh…";
    status.textContent = "Asking Josh…";
    status.hidden = false;
    let res = null;
    try {
      res = await fetchJson(`/api/takes/${encodeURIComponent(savedTakeId)}/delete-request`, {
        method: "POST",
      });
    } catch {
      res = null;
    }
    if (res !== null && res.status === 200) {
      status.textContent = res.text.trim() === "" ? DELETE_REQUEST_COPY : res.text;
      status.hidden = false;
      button.hidden = true;
      return;
    }
    deleteRequestBusy = false;
    button.disabled = false;
    button.textContent = "Not right? Ask Josh to delete";
    status.textContent = "We couldn't send that right now — please try again.";
    status.hidden = false;
  }

  /** Reset the saved screen's delete-request control for the next take. */
  function resetDeleteRequest() {
    deleteRequestBusy = false;
    const button = el("delete-request");
    button.disabled = false;
    button.hidden = false;
    button.textContent = "Not right? Ask Josh to delete";
    const status = el("delete-request-status");
    status.textContent = "";
    status.hidden = true;
  }

  /**
   * The interrupted variant of State 3 (§6.2/§6.7). "Nothing was lost" is
   * rendered only when interruptedCopy says so.
   *
   * @param {"interrupted" | "network" | "gone" | "limit"} reason
   * @param {number} minutes
   * @param {boolean} flushed
   */
  function showInterrupted(reason, minutes, flushed) {
    const copy = interruptedCopy({ reason, minutes, flushed });
    el("interrupted-title").textContent = copy.title;
    el("interrupted-line").textContent = copy.detail;
    el("nothing-lost").hidden = !copy.nothingLost;
    el("interrupted-watch").hidden = true;
    showState("interrupted");
    if (takeId !== null) startStatusPoll(takeId, el("interrupted-watch"));
  }

  /**
   * Poll take status for the Watch button (the testable poller owns the
   * cadence, the hidden-tab pause, and the attempt cap; the page owns
   * what "found" means — status saved + watchUrl → show the link).
   *
   * @param {string} id
   * @param {HTMLElement} anchor
   */
  function startStatusPoll(id, anchor) {
    poller.start(id, (watchUrl) => {
      anchor.href = watchUrl;
      anchor.hidden = false;
    });
  }

  function stopStatusPoll() {
    poller.stop();
  }

  // -- reset / navigation -----------------------------------------------------

  /**
   * "Record another" / "Done" / "That's enough for today" — back to the
   * greeting with fresh person data (new history, new banner state).
   */
  async function resetToGreeting() {
    if (recorder !== null && !concluded) {
      // unreachable through the UI (buttons live on final screens);
      // safety for a future caller
      void conclude({ interrupted: false, reason: "finished" });
    }
    recorder = null;
    stream = null;
    queue = null;
    takeId = null;
    savedTakeId = null;
    stopStatusPoll();
    await loadPerson();
  }

  // -- page lifecycle -----------------------------------------------------------

  /**
   * beforeunload fires earlier than pagehide in Chromium; starting the same
   * bounded conclude core there gives MediaRecorder's stop event and the
   * queue flush a chance to dispatch before teardown. pagehide remains the
   * fallback for browsers/events that skip beforeunload; conclude is
   * re-entrant-safe so only the first trigger runs.
   */
  function onBeforeUnload() {
    if (recorder === null || concluded) return;
    void conclude({ interrupted: true, reason: "interrupted", pagehide: true });
  }

  function onPageHide() {
    if (recorder === null || concluded) return;
    void conclude({ interrupted: true, reason: "interrupted", pagehide: true });
  }

  /**
   * bfcache restore (Minor 4): a page frozen mid-recording and restored
   * from the back/forward cache shows the recording state with dead
   * timers — its take already ended server-side (pagehide's keepalive
   * finish) or is mid-conclude with no reliable resume. Chosen remedy:
   * reload — the fresh greeting's banner/history state exactly what was
   * saved (§6.7's data column), which is honest immediately. The outcome
   * screens (saved / interrupted) are already correct and their poll
   * resumes on visible, so only the frozen recording state reloads.
   */
  function onPageShow(event) {
    if (!event.persisted) return;
    if (recorder !== null && !el("state-recording").hidden) {
      win.location.reload();
    }
  }

  function onVisibilityChange() {
    if (doc.visibilityState === "visible") {
      // §6.3 order 5: re-request the wake lock when we come back
      if (recorder !== null && !concluded) {
        void requestWakeLock();
        // A backgrounded tab can return with the wave's AudioContext
        // suspended (Android suspends contexts in the background) — the
        // wave would stay flat for the rest of the take (the pilot's
        // symptom, mid-take edition). Guard: an active, un-concluded
        // take with a wired waveform source — i.e. exactly a live voice
        // take. Fire-and-forget: a failed resume is display-only.
        if (waveformSource !== null && audioCtx !== null && audioCtx.state === "suspended") {
          void audioCtx.resume().catch(() => {});
        }
      }
      poller.resume(); // re-arms a poll paused by hiding (never double-chains)
    } else {
      // gentle: never poll from a hidden tab — cancels the armed attempt;
      // an in-flight one self-checks visibility before re-arming
      poller.pause();
    }
  }

  function wireStaticButtons() {
    el("record-video").addEventListener("click", () => void startRecording("video"));
    el("record-voice").addEventListener("click", () => void startRecording("voice"));
    el("stop-button").addEventListener("click", () => void stopRecording());
    el("record-another").addEventListener("click", () => void resetToGreeting());
    el("done-button").addEventListener("click", () => void resetToGreeting());
    el("interrupted-record-another").addEventListener("click", () => void resetToGreeting());
    el("interrupted-enough").addEventListener("click", () => void resetToGreeting());
    el("banner-keep").addEventListener("click", () => void keepOpenTake());
    el("banner-dismiss").addEventListener("click", () => {
      // not "delete" — v1 never deletes: the take stops being heartbeated,
      // and the server's 30-minute backstop finalizes it (§6.7's data column)
      el("open-take-banner").hidden = true;
      bannerTake = null;
      setRecordControlsHidden(false); // restore the greeting's hierarchy
    });
    el("error-retry").addEventListener("click", () => win.location.reload());
    // §6.2's quiet line is the recovery flow's entry point; the verify
    // state itself is shared with the wall (see showVerify).
    el("lost-link").addEventListener("click", () => showVerify(false));
    el("verify-cancel").addEventListener("click", () => showState("greeting"));
    el("recover-send").addEventListener("click", () => void onRecoverSend());
    el("recover-check").addEventListener("click", () => void onRecoverCheck());
    el("delete-request").addEventListener("click", () => void onDeleteRequest());
  }

  /** Entry point — reads the token from the URL, probes the floor, loads the person. */
  async function boot() {
    wireStaticButtons();
    wireWaveformProbe();
    win.addEventListener("beforeunload", onBeforeUnload);
    win.addEventListener("pagehide", onPageHide);
    win.addEventListener("pageshow", onPageShow);
    doc.addEventListener("visibilitychange", onVisibilityChange);

    token = parseToken(win.location.pathname);
    if (token === null) {
      showError("This link isn't working — ask Josh to re-send it.");
      return;
    }
    // §6.7's ancient-browser row: no MediaRecorder, or no supported mime
    // at all → the plain-language "please use another device" page
    if (
      MediaRecorderCtor === null ||
      (pickMime("video", probe) === null && pickMime("voice", probe) === null)
    ) {
      showState("below-floor");
      return;
    }
    await loadPerson();
  }

  return { boot, startRecording, stopRecording };
}

// The browser boot: Node imports never see a document, so this is inert
// under node --test; in the page it wires everything up.
if (typeof document !== "undefined" && typeof location !== "undefined") {
  createRecorderPage().boot();
}
