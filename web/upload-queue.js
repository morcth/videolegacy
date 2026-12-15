/**
 * The recording page's upload queue — spec §6.3, order of operations 4–5
 * and the upload-protocol block.
 *
 * MediaRecorder chunks are pushed here and leave as sequential
 * `PUT ${takeUrl}/chunk?offset=N` requests (Task 3's route): one at a
 * time, FIFO, never more than `maxBatchBytes` of body (I5), each carrying
 * the sha256 of the batch's combined bytes in the `x-sha256` header —
 * that is what the server verifies. While a POST is in flight, arriving
 * chunks accumulate in a FIFO; when the POST completes, the next batch is
 * the leading ≤ maxBatchBytes of the buffer, sent as one combined Blob.
 * A single blob larger than a batch is `Blob.slice()`d into parts on
 * push. Buffering is capped at `capBytes` (I1): the push that would put
 * bufferedBytes over the cap fires `onOverflow()` exactly once and is
 * dropped — and every push after it is dropped silently — so memory stays
 * at ~cap + one in-flight batch even if the page misbehaves, plus one
 * transient ≤ maxBatchBytes ArrayBuffer copy while a batch's digest is
 * being computed (the plan-pinned sha256Hex(buf) interface and
 * WebCrypto's non-streaming digest require materializing the combined
 * batch; peak ≤ capBytes + 2 × maxBatchBytes, GC-reclaimable once the
 * digest resolves, worst-case-only — full maxBatchBytes batches form
 * only when the network is slower than capture). The
 * queue never stops itself: the page's `onOverflow` callback (Task 6)
 * politely stops recording and finalizes; `stop()` is the page's lever.
 *
 * Response semantics (Task 3's contract): 200 → advance to `nextOffset`;
 * 409 → our bytes below the server's offset are duplicates the server
 * already holds durably, so drop them and continue from the server offset;
 * 410 → the take is finalized server-side, stop forever and resolve any
 * pending flush (a normal end, never a rejection — the page polls take
 * status for the final screen). A post that REJECTS is a network failure:
 * retry the same batch after `backoffMs(attempt)`. 429 and 5xx retry too —
 * 429 is overloaded on this route (the per-IP rate limiter, where retrying
 * with backoff is the queue's self-throttle, and the daily budget, whose
 * retries stay bounded by the cap plus the page's stop) — while any other
 * 4xx is a persistent refusal and ends the queue cleanly.
 *
 * Pure module: no DOM (Blob.slice is the only browser API), no fetch —
 * `post` is the entire server boundary, which is what makes it
 * node-testable. JSDoc-typed plain JavaScript, ES module; Node 26 (global
 * Blob, crypto.subtle) runs it unmodified in tests and in the browser.
 */

/**
 * Cadence constants (final-review fix for the shared per-IP bucket /
 * overload finding): assemble captured chunks and post at most every ~3 s
 * or ~1 MiB, whichever comes first, so one recorder sends roughly 20
 * chunk POSTs + 4 heartbeats per minute. flush()/pagehide still drain
 * everything immediately.
 */
export const BATCH_INTERVAL_MS = 3_000;
export const BATCH_BYTES = 1024 * 1024;
/** The server's distinguishable daily-byte-cap 429 marker. */
export const DAILY_LIMIT_ERROR = "daily-cap";

/**
 * @typedef {object} PostResult
 * @property {number} status     HTTP status of the chunk PUT.
 * @property {number} nextOffset The server's byte offset after the request
 *   (200: its new end; 409: its true current end; 410: ignored).
 * @property {string} [error]    Server error marker on a non-protocol
 *   status (e.g. "daily-cap" on a 429).
 */

/**
 * The server boundary — Task 3's chunk route, injected so tests observe
 * and control it. It must REJECT on network failure; a promise that never
 * settles stalls the queue (the production wrapper owns its timeout).
 *
 * @typedef {(url: string, body: Blob, headers: {"x-sha256": string}) => Promise<PostResult>} PostFn
 */

/** @typedef {(attempt: number) => number} BackoffFn */
/** @typedef {(buf: Uint8Array) => Promise<string>} Sha256HexFn */

/**
 * @typedef {object} UploadQueueOptions
 * @property {PostFn} post          The server boundary; rejects on network error.
 * @property {string} takeUrl       Base URL of the take, e.g. `/api/takes/<id>`;
 *                                  the queue PUTs `${takeUrl}/chunk?offset=<n>`.
 * @property {number} maxBatchBytes Hard per-request body ceiling (I5: 15 MB).
 * @property {number} capBytes      Buffer memory bound (I1: ~30 MB).
 * @property {() => void} onOverflow Fired exactly once, when accepting a push
 *   would put bufferedBytes over capBytes. The page stops recording and
 *   finalizes; the queue itself keeps retrying whatever it already holds.
 * @property {() => void} [onDailyLimit] Fired exactly once when the server
 *   answers 429 with the daily-cap marker; the page shows the daily-limit
 *   copy (not the "internet paused" overflow path) and the queue ends.
 * @property {number} [batchIntervalMs] Post cadence interval; default
 *   {@link BATCH_INTERVAL_MS} (0 = drain immediately, used by tests).
 * @property {number} [batchBytes] Early-send byte threshold; default
 *   {@link BATCH_BYTES}.
 * @property {BackoffFn} [backoffMs] Milliseconds to wait before retry N;
 *   default {@link defaultBackoffMs}. Tests inject () => 0.
 * @property {Sha256HexFn} [sha256Hex] Batch digest; default
 *   {@link defaultSha256Hex}.
 */

/**
 * @typedef {object} UploadQueue
 * @property {(blob: Blob) => void} push Append a recorded chunk to the FIFO.
 *   A blob larger than maxBatchBytes is sliced into ≤ maxBatchBytes parts
 *   on push (parts enter the FIFO). Zero-byte blobs, and any push after
 *   `stop()`, a server-side end, or `onOverflow`, are dropped silently —
 *   memory stays bounded no matter what the page does.
 * @property {() => Promise<void>} flush Resolve once every chunk pushed so
 *   far has been sent AND acked, or the queue ended (410/terminal/stop).
 *   Never rejects. Callable while pushes are still arriving (the recorder
 *   calls it at stop); re-entrant — concurrent calls all settle at the
 *   same drain. Covers data pushed before the drain moment; pushes that
 *   arrive after it need a fresh flush().
 * @property {() => number} bufferedBytes Bytes waiting in the FIFO,
 *   excluding the batch currently being sent (so memory held is
 *   bufferedBytes() + at most one in-flight batch ≤ capBytes +
 *   maxBatchBytes — plus a transient ≤ maxBatchBytes arrayBuffer copy
 *   while a batch is being digested: peak capBytes + 2 × maxBatchBytes).
 * @property {() => number} queued Blob entries in the FIFO (an oversized
 *   blob counts as its sliced parts), excluding the in-flight batch.
 * @property {() => void} stop The page's lever: halt sending and retrying
 *   immediately (no further POSTs ever), discard the buffer, and settle
 *   every pending flush(). A POST already on the wire is left to finish on
 *   its own; its response is discarded.
 */

/**
 * Backoff before retry N of a failed POST — the plan's 1 s → 2 s → 5 s →
 * 10 s → 30 s curve, capped at 30 s. Pure, exported for direct unit tests.
 *
 * @param {number} attempt 1-based retry attempt (1 = first retry).
 * @returns {number} Milliseconds to wait before that retry.
 */
export function defaultBackoffMs(attempt) {
  if (attempt <= 1) return 1000;
  if (attempt === 2) return 2000;
  if (attempt === 3) return 5000;
  if (attempt === 4) return 10000;
  return 30000;
}

/**
 * sha256 of a batch's bytes, lowercase hex — exactly the string the server
 * recomputes and compares (case-insensitively) on the `x-sha256` header.
 * Uses globalThis.crypto.subtle, available in Node 26 and in every secure
 * context the recording page can run in (C1; below-floor devices never
 * reach the recorder).
 *
 * @param {Uint8Array} buf
 * @returns {Promise<string>}
 */
export async function defaultSha256Hex(buf) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Map a chunk-route status to a queue action. 200/409/410 are the
 * protocol; 429 with the daily-cap marker is terminal for the day (show
 * the daily-limit copy, stop sending); other 429 and 5xx are transient
 * (retry); any other 4xx is a persistent refusal of the request as
 * constituted (end the queue) — retrying the same bytes cannot make the
 * server accept them.
 *
 * @param {number} status
 * @param {string} [error]
 * @returns {"ack" | "resync" | "gone" | "retry" | "stop" | "daily-cap"}
 */
function classifyStatus(status, error) {
  if (status === 200) return "ack";
  if (status === 409) return "resync";
  if (status === 410) return "gone";
  if (status === 429) return error === DAILY_LIMIT_ERROR ? "daily-cap" : "retry";
  if (status >= 400 && status < 500) return "stop";
  return "retry"; // 5xx, odd 3xx/2xx from proxies — transient by convention
}

/**
 * @param {UploadQueueOptions} opts
 * @returns {UploadQueue}
 */
export function createUploadQueue(opts) {
  const post = opts.post;
  const takeUrl = opts.takeUrl;
  const maxBatchBytes = opts.maxBatchBytes;
  const capBytes = opts.capBytes;
  const onOverflow = opts.onOverflow;
  const onDailyLimit = opts.onDailyLimit ?? (() => {});
  const batchIntervalMs = opts.batchIntervalMs ?? BATCH_INTERVAL_MS;
  const batchBytes = opts.batchBytes ?? BATCH_BYTES;
  const backoffMs = opts.backoffMs ?? defaultBackoffMs;
  const sha256Hex = opts.sha256Hex ?? defaultSha256Hex;

  /** @typedef {{blob: Blob, size: number}} Entry */
  /** @type {Entry[]} */
  const fifo = []; // waiting bytes, FIFO, each entry ≤ maxBatchBytes
  let buffered = 0; // bytes in the FIFO (the in-flight batch is excluded)
  /** @type {{blob: Blob, start: number, digest: string | null} | null} */
  let inFlight = null; // the one batch being sent or retried
  let offset = 0; // absolute byte offset of the next byte to send
  let attempt = 0; // failed-send count of the current batch (backoffMs input)
  let ended = false; // stop() or a server-side end — no POST ever again
  let overflowed = false;
  let pumping = false;
  /** True while a flush() request wants the cadence bypassed until drained. */
  let forceDrain = false;
  /** Timestamp when the next cadence-delayed batch becomes eligible. */
  let nextPostAt = null;
  /** Wake switch for a pump waiting out the cadence interval. */
  let waitResolve = null;
  let waitTimer = null;
  /** @type {Set<() => void>} */
  const flushers = new Set();

  function settleFlushers() {
    for (const resolve of flushers) resolve();
    flushers.clear();
  }

  /** Resolve a cadence wait early (flush/stop/byte-threshold). */
  function wakeWait() {
    if (waitResolve === null) return;
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
    const resolve = waitResolve;
    waitResolve = null;
    resolve();
  }

  /** End the queue: no further POSTs, memory freed, flushes settle. */
  function endQueue() {
    ended = true;
    fifo.length = 0;
    buffered = 0;
    inFlight = null;
    forceDrain = false;
    nextPostAt = null;
    wakeWait();
    settleFlushers();
  }

  /**
   * The page's lever — same mechanics as a server-side end. Idempotent.
   */
  function stop() {
    if (!ended) endQueue();
  }

  /**
   * Take the leading ≤ maxBatchBytes of the FIFO as the next batch
   * (slicing the straddling entry), leaving the remainder queued.
   */
  function takeBatch() {
    const parts = [];
    let total = 0;
    while (fifo.length > 0 && total < maxBatchBytes) {
      const entry = fifo[0];
      const room = maxBatchBytes - total;
      if (entry.size <= room) {
        parts.push(entry.blob);
        total += entry.size;
        fifo.shift();
      } else {
        parts.push(entry.blob.slice(0, room));
        fifo[0] = { blob: entry.blob.slice(room), size: entry.size - room };
        total += room;
      }
    }
    inFlight = { blob: parts.length === 1 ? parts[0] : new Blob(parts), start: offset, digest: null };
    buffered -= total;
    attempt = 0;
  }

  /**
   * Adopt a server offset (200 ack or 409 resync): merge the in-flight
   * batch back into the FIFO, drop every held byte below `serverOffset`
   * (the server holds those durably — ours are duplicates), and continue
   * from there. A server offset BEHIND our held start means the server
   * lost bytes we no longer hold — unrecoverable, so end cleanly rather
   * than mislabel or loop forever.
   *
   * @param {number} serverOffset
   */
  function advanceTo(serverOffset) {
    if (serverOffset < offset) {
      endQueue();
      return;
    }
    if (inFlight !== null) {
      fifo.unshift({ blob: inFlight.blob, size: inFlight.blob.size });
      buffered += inFlight.blob.size;
      inFlight = null;
    }
    let base = offset; // absolute offset of the FIFO's first byte
    while (fifo.length > 0 && base + fifo[0].size <= serverOffset) {
      base += fifo[0].size;
      buffered -= fifo[0].size;
      fifo.shift();
    }
    if (fifo.length > 0 && base < serverOffset) {
      const cut = serverOffset - base;
      const entry = fifo[0];
      fifo[0] = { blob: entry.blob.slice(cut), size: entry.size - cut };
      buffered -= cut;
    }
    offset = serverOffset;
  }

  /**
   * Wait out the backoff before the next retry of the same batch.
   * Behavior tests inject backoffMs: () => 0, so this never really sleeps.
   */
  async function retryDelay() {
    attempt += 1;
    const ms = backoffMs(attempt);
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Wait for the batch cadence interval unless a flush is forcing a drain,
   * the byte threshold is already met, or cadence is disabled (0).
   */
  function waitForCadence() {
    if (ended || forceDrain || batchIntervalMs <= 0) return Promise.resolve();
    if (buffered >= batchBytes) return Promise.resolve();
    const now = Date.now();
    if (nextPostAt === null) nextPostAt = now + batchIntervalMs;
    if (now >= nextPostAt) return Promise.resolve();
    return new Promise((resolve) => {
      waitResolve = resolve;
      waitTimer = setTimeout(() => {
        waitTimer = null;
        waitResolve = null;
        resolve();
      }, Math.max(0, nextPostAt - now));
    });
  }

  /**
   * The sequential uploader: one POST at a time, forever while there is
   * anything to send. Started by push() and re-runs to completion on its
   * own; the outer catch converts a queue-internal failure into a clean
   * end (fail-safe: the page can finalize what was uploaded).
   */
  async function pump() {
    pumping = true;
    try {
      while (!ended) {
        if (inFlight === null) {
          if (fifo.length === 0) {
            nextPostAt = null;
            forceDrain = false;
            settleFlushers(); // drained: everything pushed so far is acked
            return;
          }
          // Only actually wait when the cadence says so; the immediate
          // paths (batchIntervalMs 0, flush forcing, byte threshold) take
          // the batch synchronously before any await (existing contract).
          const now = Date.now();
          if (!ended && !forceDrain && batchIntervalMs > 0 && buffered < batchBytes) {
            if (nextPostAt === null) nextPostAt = now + batchIntervalMs;
            if (now < nextPostAt) {
              await waitForCadence();
              if (ended) return;
              if (inFlight !== null) continue;
              if (fifo.length === 0) continue;
            }
          }
          takeBatch();
          if (batchIntervalMs > 0) nextPostAt = Date.now() + batchIntervalMs;
        }
        const batch = /** @type {{blob: Blob, start: number, digest: string | null}} */ (inFlight);
        // The digest await sits OUTSIDE the inner try on purpose: a
        // rejecting sha256Hex is an internal failure, not a network one —
        // it must fall to the outer catch's clean end (endQueue), never
        // the backoff retry loop.
        if (batch.digest === null) {
          batch.digest = await sha256Hex(new Uint8Array(await batch.blob.arrayBuffer()));
        }
        if (ended) return;
        try {
          const res = await post(`${takeUrl}/chunk?offset=${batch.start}`, batch.blob, {
            "x-sha256": batch.digest,
          });
          if (ended) return; // stop() won the race; the response is discarded
          const action = classifyStatus(res.status, res.error);
          if (action === "ack" || action === "resync") {
            advanceTo(res.nextOffset);
          } else if (action === "daily-cap") {
            try {
              onDailyLimit(); // page shows the daily-limit copy, not overload
            } catch {
              // a throwing page callback must not break queue cleanup
            }
            endQueue();
            return;
          } else if (action === "gone" || action === "stop") {
            endQueue();
            return;
          } else {
            await retryDelay();
          }
        } catch {
          if (ended) return; // stop() during the await: exit without retrying
          await retryDelay();
        }
      }
    } catch {
      // Not a post failure (those are caught just above): an internal
      // one — e.g. a rejecting sha256Hex. End cleanly so the page can
      // finalize what was uploaded.
      endQueue();
    } finally {
      pumping = false;
    }
  }

  return {
    /**
     * @param {Blob} blob
     */
    push(blob) {
      if (ended || overflowed) return; // dropped silently — bounded memory
      if (blob.size === 0) return; // nothing to send; never POST an empty body
      if (buffered + blob.size > capBytes) {
        // Refuse the whole push: partial acceptance would leave a hole in
        // the byte stream, and I1's bound is the point of the cap.
        if (!overflowed) {
          overflowed = true;
          try {
            onOverflow(); // the page stops recording and finalizes (Task 6)
          } catch {
            // A throwing page callback must not break the data path.
          }
        }
        return;
      }
      if (blob.size > maxBatchBytes) {
        // Anomalous single chunk (C6): slice by size, never trust cadence.
        for (let start = 0; start < blob.size; start += maxBatchBytes) {
          const part = blob.slice(start, Math.min(start + maxBatchBytes, blob.size));
          fifo.push({ blob: part, size: part.size });
        }
      } else {
        fifo.push({ blob, size: blob.size });
      }
      buffered += blob.size;
      if (buffered >= batchBytes) wakeWait();
      if (!pumping) void pump();
    },

    flush() {
      if (ended || (inFlight === null && fifo.length === 0)) return Promise.resolve();
      forceDrain = true;
      wakeWait();
      return new Promise((resolve) => {
        flushers.add(resolve);
      });
    },

    bufferedBytes() {
      return buffered;
    },

    queued() {
      return fifo.length;
    },

    stop,
  };
}
