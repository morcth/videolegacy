import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BATCH_BYTES,
  BATCH_INTERVAL_MS,
  createUploadQueue,
  defaultBackoffMs,
  defaultSha256Hex,
} from "../upload-queue.js";

const MB = 1024 * 1024;
const MAX_BATCH = 15 * MB; // I5 — request bodies ≤ 15 MB (server + Cloudflare ceiling)
const CAP = 30 * MB; // I1 — the memory bound (~2.5 min of video)
const TAKE_URL = "/api/takes/take123";

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** Byte pattern whose value at i is (i + seed) % 251 — content-verifiable. */
function pattern(n, seed = 0) {
  const a = new Uint8Array(n);
  for (let i = 0; i < n; i++) a[i] = (i + seed) % 251;
  return a;
}

/** @param {Blob} blob */
async function bytesOf(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

/** memcmp-grade comparison (Buffer.compare), view-friendly. */
function bytesEqual(a, b) {
  return a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

/** @param {Uint8Array[]} parts */
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function offsetOf(url) {
  const m = /chunk\?offset=(\d+)$/.exec(url);
  assert.ok(m, `unexpected chunk url: ${url}`);
  return Number(m[1]);
}

/**
 * Deterministic, content-dependent hex stand-in for sha256 (FNV-1a). The
 * queue must digest the BATCH's combined bytes, so the fake has to be
 * honest about content, not merely counted.
 */
function fnvHex(buf) {
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** sha256Hex fake that records every digest computed. */
function recordingSha() {
  const calls = [];
  return {
    calls,
    fn: async (buf) => {
      calls.push(buf);
      return fnvHex(buf);
    },
  };
}

/** Constant digest for the tens-of-MB tests — content is pinned by byte comparison instead. */
const fastSha = async () => "ab".repeat(32);

/** The well-behaved server (Task 3's route): ack with the new offset. */
const ok = (call) => ({ status: 200, nextOffset: call.offset + call.bytes.length });

function gate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** A slow POST so later pushes accumulate behind it. */
const gatedOk = (g) => async (call) => {
  await g.promise;
  return ok(call);
};

/**
 * The server boundary. `script` is either an array (the response for the
 * Nth POST: a static {status, nextOffset}, a {reject: reason}, or a
 * function of the call that may await a gate) or a single function applied
 * to every POST. Unscripted POSTs get the well-behaved 200.
 */
function makePost(script = []) {
  const calls = [];
  const post = async (url, body, headers) => {
    const bytes = await bytesOf(body);
    const call = { url, body, headers, bytes, offset: offsetOf(url) };
    calls.push(call);
    let step = typeof script === "function" ? script(call) : script[calls.length - 1];
    if (typeof step === "function") step = await step(call);
    const resp = step === undefined ? ok(call) : await step;
    if (resp && resp.reject) throw new Error(String(resp.reject));
    return {
      status: resp.status,
      nextOffset: resp.nextOffset,
      ...(resp.error === undefined ? {} : { error: resp.error }),
    };
  };
  return { post, calls };
}

/**
 * Queue under test. Every behavior test injects `backoffMs: () => 0` so no
 * test ever really sleeps (the controller's resolution) — the real curve is
 * unit-tested directly on defaultBackoffMs.
 */
function makeQueue({
  post,
  sha = fastSha,
  onOverflow = () => {},
  onDailyLimit = () => {},
  backoffMs = () => 0,
  capBytes = CAP,
  maxBatchBytes = MAX_BATCH,
  // Existing behavior tests opt out of the production 3 s / 1 MB cadence
  // and drain immediately; cadence tests below pass explicit values.
  batchIntervalMs = 0,
  batchBytes = BATCH_BYTES,
}) {
  return createUploadQueue({
    post,
    takeUrl: TAKE_URL,
    maxBatchBytes,
    capBytes,
    onOverflow,
    onDailyLimit,
    backoffMs,
    sha256Hex: sha,
    batchIntervalMs,
    batchBytes,
  });
}

test("defaultBackoffMs is 1, 2, 5, 10 s then capped at 30 s", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7, 1000].map(defaultBackoffMs),
    [1000, 1000, 2000, 5000, 10000, 30000, 30000, 30000, 30000],
  );
});

test("cadence constants: 3 s interval and ~1 MB batch threshold (≈20 chunk POSTs + 4 heartbeats/min)", () => {
  assert.equal(BATCH_INTERVAL_MS, 3000);
  assert.equal(BATCH_BYTES, 1024 * 1024);
});

test("batch cadence holds small chunks until the interval, then posts them together", async () => {
  const g = gate();
  const { post, calls } = makePost([gatedOk(g)]);
  const queue = makeQueue({ post, batchIntervalMs: 60, batchBytes: MB });
  const a = pattern(1024, 1);
  const b = pattern(2048, 2);
  const c = pattern(512, 3);
  queue.push(new Blob([a]));
  queue.push(new Blob([b]));
  queue.push(new Blob([c]));
  await settle(20);
  assert.equal(calls.length, 0, "nothing posts before the cadence interval or byte threshold");
  await settle(100);
  assert.equal(calls.length, 1, "one batched POST after the interval");
  g.release();
  await queue.flush();
  assert.equal(calls.length, 1);
  assert.ok(bytesEqual(calls[0].bytes, concat([a, b, c])));
});

test("batch cadence posts early when the byte threshold is reached", async () => {
  const g = gate();
  const { post, calls } = makePost([gatedOk(g)]);
  const queue = makeQueue({ post, batchIntervalMs: 10_000, batchBytes: 1024 });
  const a = pattern(600, 1);
  const b = pattern(600, 2);
  queue.push(new Blob([a]));
  await settle(20);
  assert.equal(calls.length, 0, "below the threshold: waiting for the long interval");
  queue.push(new Blob([b])); // crosses 1024 bytes → immediate send
  await settle(20);
  assert.equal(calls.length, 1, "crossing the byte threshold posts without waiting 10 s");
  g.release();
  await queue.flush();
  assert.ok(bytesEqual(calls[0].bytes, concat([a, b])));
});

test("flush() bypasses the cadence immediately", async () => {
  const { post, calls } = makePost();
  const queue = makeQueue({ post, batchIntervalMs: 10_000, batchBytes: MB });
  queue.push(new Blob([pattern(2048, 1)]));
  const started = Date.now();
  await queue.flush();
  assert.ok(Date.now() - started < 1000, "flush must not wait out the 10 s cadence");
  assert.equal(calls.length, 1);
});

test("429 daily-cap marker stops the queue and invokes onDailyLimit instead of retrying", async () => {
  let dailyLimitCalls = 0;
  let backoffCalls = 0;
  const { post, calls } = makePost([
    { status: 429, nextOffset: 0, error: "daily-cap" },
  ]);
  const queue = makeQueue({
    post,
    onDailyLimit: () => {
      dailyLimitCalls += 1;
    },
    backoffMs: (attempt) => {
      backoffCalls += 1;
      return 0;
    },
  });
  const chunk = pattern(4096, 4);
  queue.push(new Blob([chunk]));
  await queue.flush();
  assert.equal(calls.length, 1, "no retry after the daily-cap marker");
  assert.equal(backoffCalls, 0, "the daily cap is not treated as transient overload");
  assert.equal(dailyLimitCalls, 1, "page is told about the daily cap");
  assert.equal(queue.bufferedBytes(), 0);
  queue.push(new Blob([pattern(512, 5)]));
  await settle();
  assert.equal(calls.length, 1, "no further POSTs after the daily cap");
});

test("plain 429 overload still retries with backoff (daily-cap marker is distinguishable)", async () => {
  const attempts = [];
  const { post, calls } = makePost([
    { status: 429, nextOffset: 0 },
    { status: 200, nextOffset: 4096 },
  ]);
  const queue = makeQueue({
    post,
    backoffMs: (a) => {
      attempts.push(a);
      return 0;
    },
  });
  queue.push(new Blob([pattern(4096, 6)]));
  await queue.flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(attempts, [1]);
});

test("defaultSha256Hex returns the lowercase hex digest the server compares", async () => {
  const hex = await defaultSha256Hex(new TextEncoder().encode("hello"));
  assert.equal(hex, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  assert.match(hex, /^[0-9a-f]{64}$/);
});

test("slices a 40 MB blob into ≤15 MB batches", async () => {
  // Real 40 MB blob / 15 MB batch ceiling. The cap here is raised to 45 MB:
  // with the real 30 MB cap a single 40 MB blob is refused whole at the cap
  // (I1's memory bound wins — pinned in a test below), so this test
  // isolates the slicing mechanics with the production batch numbers.
  const { post, calls } = makePost();
  const queue = makeQueue({ post, capBytes: 45 * MB });

  const full = pattern(40 * MB, 7);
  queue.push(new Blob([full]));
  // The first part went in flight synchronously; two sliced parts wait.
  assert.equal(queue.queued(), 2);
  assert.equal(queue.bufferedBytes(), 25 * MB);
  await queue.flush();

  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c.bytes.length), [15 * MB, 15 * MB, 10 * MB]);
  for (const c of calls) assert.ok(c.bytes.length <= 15 * MB, "batch exceeds maxBatchBytes");
  assert.deepEqual(calls.map((c) => c.offset), [0, 15 * MB, 30 * MB]);
  assert.equal(calls[0].url, `${TAKE_URL}/chunk?offset=0`);
  for (const c of calls) {
    assert.ok(bytesEqual(c.bytes, full.subarray(c.offset, c.offset + c.bytes.length)), "batch content drifted");
    assert.equal(c.headers["x-sha256"], "ab".repeat(32));
  }
  assert.equal(queue.bufferedBytes(), 0);
  assert.equal(queue.queued(), 0);
});

test("N small chunks batch into one POST ≤15 MB", async () => {
  const sha = recordingSha();
  const g = gate();
  const { post, calls } = makePost([gatedOk(g)]);
  const queue = makeQueue({ post, sha: sha.fn });

  const a0 = pattern(4096, 1);
  const b = pattern(3072, 2);
  const c = pattern(5120, 3);
  const d = pattern(2048, 4);
  queue.push(new Blob([a0])); // goes in flight behind the gated POST
  queue.push(new Blob([b]));
  queue.push(new Blob([c]));
  queue.push(new Blob([d]));
  assert.equal(queue.queued(), 3);
  assert.equal(queue.bufferedBytes(), b.length + c.length + d.length); // the in-flight batch is excluded
  const flushing = queue.flush();
  g.release();
  await flushing;

  assert.equal(calls.length, 2);
  assert.ok(bytesEqual(calls[0].bytes, a0));
  const combined = concat([b, c, d]);
  assert.ok(bytesEqual(calls[1].bytes, combined));
  assert.ok(calls[1].bytes.length <= 15 * MB);
  assert.equal(calls[1].offset, a0.length);
  assert.equal(calls[1].headers["x-sha256"], fnvHex(combined)); // the digest is of the BATCH's combined bytes
  assert.equal(sha.calls.length, 2);
  assert.equal(queue.queued(), 0);
  assert.equal(queue.bufferedBytes(), 0);
});

test("409 resync drops the acked prefix and resends from the server offset", async () => {
  const sha = recordingSha();
  const { post, calls } = makePost([{ status: 409, nextOffset: 10 * 1024 }]);
  const queue = makeQueue({ post, sha: sha.fn });

  const full = pattern(30 * 1024, 5);
  queue.push(new Blob([full]));
  await queue.flush();

  assert.equal(calls.length, 2);
  assert.equal(calls[1].offset, 10 * 1024); // the next POST's URL offset is the server's S
  assert.ok(bytesEqual(calls[1].bytes, full.subarray(10 * 1024))); // no bytes below S are re-sent
  assert.equal(calls[1].headers["x-sha256"], fnvHex(full.subarray(10 * 1024)));
  assert.equal(calls[0].headers["x-sha256"], fnvHex(full));
  assert.equal(sha.calls.length, 2); // the re-formed batch is re-digested; the dropped prefix is not re-sent
  assert.equal(queue.bufferedBytes(), 0);
});

test("410 stops with no further POSTs", async () => {
  const { post, calls } = makePost([{ status: 410, nextOffset: 12345 }]);
  const queue = makeQueue({ post });

  queue.push(new Blob([pattern(1024, 1)]));
  queue.push(new Blob([pattern(2048, 2)]));
  await settle();
  assert.equal(calls.length, 1);
  await queue.flush(); // the spec's interrupted-saved path is a normal end — never a rejection

  queue.push(new Blob([pattern(512, 3)])); // dropped silently after the end
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(queue.queued(), 0);
  assert.equal(queue.bufferedBytes(), 0);
  await queue.flush(); // still resolves immediately
});

test("cap overflow emits stop before exceeding 30 MB", async () => {
  // Sustained offline: the post always rejects, nothing drains, and the
  // buffer climbs to the cap. This is also the brief's always-reject
  // scenario — the recorded attempts 1,2,3,… are what defaultBackoffMs
  // maps to 1,2,5,10,30,30… s (pinned by its own test).
  const { post, calls } = makePost(() => ({ reject: "network down" }));
  const attempts = [];
  const overflow = [];
  const sha = recordingSha();
  const queue = makeQueue({
    post,
    sha: sha.fn,
    onOverflow: () => overflow.push(overflow.length + 1),
    backoffMs: (attempt) => {
      attempts.push(attempt);
      return 0;
    },
  });

  const first = pattern(MB, 1);
  queue.push(new Blob([first])); // this 1 MB batch goes in flight and stays there (≤ one in-flight batch)
  for (let i = 0; i < 31; i++) queue.push(new Blob([pattern(MB, 2)])); // fills the buffer to exactly the 30 MB cap; the crossing push is refused
  assert.equal(overflow.length, 1); // fired once, on the push that would cross the cap
  queue.push(new Blob([pattern(MB, 3)])); // dropped silently — memory stays bounded even if the page misbehaves
  queue.push(new Blob([pattern(MB, 4)]));
  assert.equal(overflow.length, 1);
  assert.equal(queue.bufferedBytes(), 30 * MB); // never past the cap; memory = this + the 1 MB in-flight batch

  await settle(40);
  assert.equal(queue.bufferedBytes(), 30 * MB); // still bounded after more retry cycles
  assert.ok(attempts.length >= 7, "the queue kept retrying — it does not self-stop; the page's lever is stop()");
  assert.ok(attempts.every((a, i) => a === i + 1), "attempts are 1,2,3,… (defaultBackoffMs: 1,2,5,10,30,30… s)");
  assert.ok(calls.length >= 8);
  for (const c of calls) {
    assert.equal(c.offset, 0);
    assert.ok(bytesEqual(c.bytes, first)); // the SAME batch on every retry
  }
  assert.equal(sha.calls.length, 1); // the digest is cached across retries

  const countAtStop = calls.length;
  const flushing = queue.flush(); // pending: the batch is not acked
  queue.stop(); // what Task 6's onOverflow handler does: politely stop, then finalize
  await flushing;
  await settle(20);
  assert.equal(calls.length, countAtStop); // no POST after stop
  assert.equal(queue.bufferedBytes(), 0); // the buffer is discarded — memory freed
  assert.equal(queue.queued(), 0);
});

test("order of POSTs is FIFO", async () => {
  const g = gate();
  const { post, calls } = makePost([gatedOk(g)]);
  const queue = makeQueue({ post });

  const chunks = [pattern(MB, 1), ...Array.from({ length: 16 }, (_, i) => pattern(MB, i + 2))];
  queue.push(new Blob([chunks[0]])); // in flight, gated
  for (const c of chunks.slice(1)) queue.push(new Blob([c])); // 16 MB accumulates while the POST is slow
  assert.equal(queue.bufferedBytes(), 16 * MB); // the in-flight batch is excluded
  g.release();
  await queue.flush();

  assert.equal(calls.length, 3); // 1 MB, then a 15 MB batch, then the 1 MB remainder
  assert.deepEqual(calls.map((c) => c.offset), [0, MB, 16 * MB]);
  assert.ok(bytesEqual(calls[0].bytes, chunks[0]));
  for (let k = 1; k <= 15; k++) {
    assert.ok(bytesEqual(calls[1].bytes.subarray((k - 1) * MB, k * MB), chunks[k]), `chunk ${k} out of FIFO order`);
  }
  assert.ok(bytesEqual(calls[2].bytes, chunks[16]));
});

test("stop() halts sending and retrying, frees the buffer, and settles pending flush()", async () => {
  const { post, calls } = makePost(() => ({ reject: "offline" }));
  const queue = makeQueue({ post });

  queue.push(new Blob([pattern(4096, 1)]));
  queue.push(new Blob([pattern(2048, 2)]));
  await settle(10);
  assert.ok(calls.length >= 2);

  const flushing = queue.flush();
  queue.stop();
  await flushing;
  assert.equal(queue.bufferedBytes(), 0);
  assert.equal(queue.queued(), 0);

  const count = calls.length;
  queue.push(new Blob([pattern(1024, 3)])); // dropped after stop
  await settle(10);
  assert.equal(calls.length, count);
  await queue.flush(); // resolves immediately
});

test("429 and 5xx retry the same batch with backoff (latitude pin)", async () => {
  const attempts = [];
  const { post, calls } = makePost([
    { status: 503, nextOffset: 0 },
    { status: 429, nextOffset: 0 },
  ]);
  const queue = makeQueue({ post, backoffMs: (a) => { attempts.push(a); return 0; } });

  const chunk = pattern(8192, 9);
  queue.push(new Blob([chunk]));
  await queue.flush();

  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.offset, 0);
    assert.ok(bytesEqual(c.bytes, chunk));
  }
  assert.deepEqual(attempts, [1, 2]);
});

test("other 4xx (400/404/413) ends the queue with no further POSTs and a resolved flush (latitude pin)", async () => {
  for (const status of [400, 404, 413]) {
    const { post, calls } = makePost([{ status, nextOffset: 0 }]);
    const queue = makeQueue({ post });
    queue.push(new Blob([pattern(1024, 1)]));
    queue.push(new Blob([pattern(1024, 2)]));
    await settle();
    assert.equal(calls.length, 1, `status ${status}: exactly one POST`);
    await queue.flush();
    assert.equal(queue.bufferedBytes(), 0, `status ${status}: buffer discarded`);
    queue.push(new Blob([pattern(512, 3)]));
    await settle();
    assert.equal(calls.length, 1, `status ${status}: no further POSTs`);
  }
});

test("409 with a server offset behind the held bytes ends the queue (latitude pin)", async () => {
  const { post, calls } = makePost([ok, { status: 409, nextOffset: 0 }]);
  const queue = makeQueue({ post });
  queue.push(new Blob([pattern(5000, 1)]));
  await settle();
  queue.push(new Blob([pattern(5000, 2)])); // posts at offset 5000
  await settle();
  await queue.flush(); // the queue ended: the gap bytes are unrecoverable client-side
  const count = calls.length;
  await settle();
  assert.equal(calls.length, count);
  assert.equal(queue.bufferedBytes(), 0);
});

test("flush() is callable while pushes are still arriving, and re-entrant flushes settle together", async () => {
  const g = gate();
  const { post, calls } = makePost([gatedOk(g)]);
  const queue = makeQueue({ post });
  const a = pattern(6144, 1);
  const b = pattern(7168, 2);
  queue.push(new Blob([a]));
  const f1 = queue.flush(); // registered while the first POST is in flight…
  const f2 = queue.flush(); // …and re-entrant
  queue.push(new Blob([b])); // …and more data arrives after flush was called
  g.release();
  await Promise.all([f1, f2]); // both settle once everything pushed so far is sent and acked
  assert.equal(calls.length, 2);
  assert.ok(bytesEqual(calls[1].bytes, b));
});

test("a single blob larger than the cap is refused whole — I1's memory bound wins over slicing (latitude pin)", async () => {
  const { post, calls } = makePost();
  const overflow = [];
  const queue = makeQueue({ post, onOverflow: () => overflow.push(1) });
  queue.push(new Blob([pattern(40 * MB, 3)])); // real 30 MB cap, real oversized anomalous blob
  await settle();
  assert.equal(overflow.length, 1);
  assert.equal(calls.length, 0); // nothing was sent — the page's onOverflow stops the take
  assert.equal(queue.bufferedBytes(), 0);
});

test("a rejecting sha256Hex ends the queue cleanly (no POSTs, no retry loop, flush settles)", async () => {
  // A digest failure is an internal failure, not a network one: it must
  // reach the clean-end fail-safe (endQueue → flush settles, buffer
  // discarded) — never the backoff retry loop.
  let digestCalls = 0;
  const sha = async () => {
    digestCalls += 1;
    throw new Error("subtle unavailable");
  };
  const { post, calls } = makePost();
  const queue = makeQueue({ post, sha });
  try {
    queue.push(new Blob([pattern(4096, 1)]));
    const settled = await Promise.race([
      queue.flush().then(() => true),
      settle(100).then(() => false),
    ]);
    assert.equal(settled, true, "flush() must settle promptly when the digest fails (a retry loop never settles)");
    assert.equal(calls.length, 0, "zero POSTs — the batch never reached the wire");
    assert.equal(digestCalls, 1, "the digest is attempted exactly once — no backoff retry loop");
    assert.equal(queue.bufferedBytes(), 0, "buffer discarded");
    queue.push(new Blob([pattern(512, 2)])); // dropped after the end
    await settle();
    assert.equal(calls.length, 0);
    assert.equal(queue.queued(), 0);
  } finally {
    queue.stop(); // under the pre-fix code this halts the retry loop so the file can exit
  }
});

test("a throwing onOverflow callback is swallowed without breaking the data path", async () => {
  const g = gate();
  const { post, calls } = makePost([gatedOk(g)]);
  let overflowFired = 0;
  const queue = makeQueue({
    post,
    capBytes: 4 * 1024,
    maxBatchBytes: 2 * 1024,
    onOverflow: () => {
      overflowFired += 1;
      throw new Error("page callback bug"); // if unswallowed, this escapes push() and fails the test
    },
  });

  const c1 = pattern(1024, 1);
  queue.push(new Blob([c1])); // healthy start: this batch is in flight against the well-behaved post
  for (let i = 2; i <= 5; i++) queue.push(new Blob([pattern(1024, i)])); // fills the buffer to exactly the cap
  queue.push(new Blob([pattern(1024, 6)])); // the crossing push — onOverflow throws inside push()
  assert.equal(overflowFired, 1); // fired once; no exception escaped push()
  queue.push(new Blob([pattern(1024, 7)])); // dropped silently — memory stays bounded
  assert.equal(overflowFired, 1);
  assert.equal(queue.bufferedBytes(), 4 * 1024);

  const flushing = queue.flush();
  g.release(); // the in-flight batch acks and the queue keeps draining what it holds
  await flushing;
  assert.equal(calls.length, 3); // c1, then c2+c3, then c4+c5 — the data path survived the throw
  assert.ok(bytesEqual(calls[0].bytes, c1));
  assert.equal(queue.bufferedBytes(), 0);
  queue.push(new Blob([pattern(512, 8)])); // still dropped after the overflow
  assert.equal(queue.bufferedBytes(), 0);
});
