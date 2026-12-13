import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import http, { type Server } from "node:http";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import type { Config } from "../src/config.js";
import { DailyByteLimitError, Db, openDb, type Person } from "../src/db.js";
import { createHttpServer } from "../src/http.js";
import {
  createIngest,
  DAILY_BYTES_LIMIT,
  DAILY_TAKE_LIMIT,
  type Ingest,
  type IngestFileOps,
} from "../src/ingest.js";

const ALPHABET = "023456789abcdefghjkmnpqrstuvwxyz";
const TAKE_ID_RE = new RegExp(`^[${ALPHABET}]{16}$`);

/**
 * Pinned plain-language copy, declared here so the implementation cannot
 * pass its own test with different words (the controller's exact strings).
 */
const BODY_TOO_LARGE = "That piece was too big to send — it will be sent in smaller pieces.";
const INTEGRITY_BODY = "That didn't send quite right — please try again.";
const DAILY_LIMIT_BODY = "You've recorded a lot today — please continue tomorrow.";
const CANT_START_BODY = "We couldn't start the recording — please reload the page and try again.";

interface Env {
  db: Db;
  dir: string;
  person: Person;
  /** The person's live slug-tail token. */
  token: string;
  /** A second ingest over the same store, for direct-level calls. */
  ingest: Ingest;
}

interface Servers {
  publicServer: Server;
  adminServer: Server;
  publicUrl: string;
  adminUrl: string;
}

type Fixture = Env & Servers;

/** Every test gets its own throwaway db+dataDir, its own port, fresh limit state. */
async function withServer(fn: (f: Fixture) => void | Promise<void>): Promise<void> {
  const env = makeEnv();
  try {
    const servers = await startServers(env);
    try {
      await fn({ ...env, ...servers });
    } finally {
      shutdown(servers.publicServer);
      shutdown(servers.adminServer);
    }
  } finally {
    env.db.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
}

/** Direct-level fixture: the ingest API without the HTTP surface. */
async function withIngest(fn: (f: Env) => void | Promise<void>): Promise<void> {
  const env = makeEnv();
  try {
    await fn(env);
  } finally {
    env.db.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
}

function makeEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-ingest-"));
  const db = openDb(join(dir, "test.db"), "http://localhost:9999");
  const person = db.createPerson("Ada Lovelace");
  const { url } = db.issueToken(person.id);
  return {
    db,
    dir,
    person,
    token: url.slice(url.lastIndexOf("/") + 1),
    ingest: createIngest({ db, dataDir: dir }),
  };
}

function cfgFor(dir: string): Config {
  return { ...loadConfig({}), dbPath: join(dir, "test.db"), dataDir: dir };
}

async function startServers(env: Env): Promise<Servers> {
  const { publicServer, adminServer } = createHttpServer({
    db: env.db,
    cfg: cfgFor(env.dir),
    dataDir: env.dir,
  });
  try {
    const publicPort = await listenOnEphemeral(publicServer);
    const adminPort = await listenOnEphemeral(adminServer);
    return {
      publicServer,
      adminServer,
      publicUrl: `http://127.0.0.1:${publicPort}`,
      adminUrl: `http://127.0.0.1:${adminPort}`,
    };
  } catch (err) {
    shutdown(publicServer);
    shutdown(adminServer);
    throw err;
  }
}

async function listenOnEphemeral(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object", "expected a TCP address");
  return address.port;
}

function shutdown(server: Server): void {
  server.close();
  server.closeAllConnections();
}

interface Reply {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  body: string;
  json(): unknown;
}

async function reply(res: Response): Promise<Reply> {
  const body = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    cacheControl: res.headers.get("cache-control"),
    body,
    json: () => JSON.parse(body),
  };
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

// --- raw SQL against the same file (the http.test idiom for pinning internal state) ---

function dbPath(f: Env): string {
  return join(f.dir, "test.db");
}

function withRaw<T>(f: Env, fn: (raw: Database.Database) => T): T {
  const raw = new Database(dbPath(f));
  try {
    return fn(raw);
  } finally {
    raw.close();
  }
}

interface SeedTake {
  id: string;
  personId: number;
  status: string;
  startedAt: string;
  bytes?: number;
  watchUrl?: string | null;
}

function seedTake(f: Env, take: SeedTake): void {
  withRaw(f, (raw) =>
    raw
      .prepare(
        `INSERT INTO takes (id, person_id, kind, status, started_at, bytes, mime, watch_url)
         VALUES (?, ?, 'video', ?, ?, ?, NULL, ?)`,
      )
      .run(take.id, take.personId, take.status, take.startedAt, take.bytes ?? 0, take.watchUrl ?? null),
  );
}

function setTakeStatus(f: Env, takeId: string, status: string): void {
  withRaw(f, (raw) => raw.prepare("UPDATE takes SET status = ? WHERE id = ?").run(status, takeId));
}

interface TakeDbRow {
  id: string;
  person_id: number;
  kind: string;
  status: string;
  started_at: string;
  bytes: number;
  mime: string | null;
  watch_url: string | null;
}

function takeRow(f: Env, takeId: string): TakeDbRow | undefined {
  return withRaw(f, (raw) =>
    raw
      .prepare(
        "SELECT id, person_id, kind, status, started_at, bytes, mime, watch_url FROM takes WHERE id = ?",
      )
      .get(takeId),
  ) as TakeDbRow | undefined;
}

function journalCount(f: Env, takeId: string): number {
  return withRaw(f, (raw) =>
    (raw.prepare("SELECT COUNT(*) AS n FROM chunk_journal WHERE take_id = ?").get(takeId) as { n: number }).n,
  );
}

function takeFile(f: Env, takeId: string): string {
  return join(f.dir, "takes", takeId);
}

function fileSize(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

function todayIso(): string {
  return new Date().toISOString();
}

function yesterdayIso(): string {
  // exactly 24 h back always lands on the previous UTC date
  return new Date(Date.now() - 86_400_000).toISOString();
}

function todayUtcDay(): string {
  return todayIso().slice(0, 10);
}

function takesTodayCount(f: Env, personId: number): number {
  return withRaw(f, (raw) =>
    (
      raw
        .prepare("SELECT COUNT(*) AS n FROM takes WHERE person_id = ? AND substr(started_at, 1, 10) = ?")
        .get(personId, todayUtcDay()) as { n: number }
    ).n,
  );
}

// --- HTTP helpers ---

async function postTake(f: Fixture, body: unknown, token?: string): Promise<Reply> {
  const url =
    token === undefined ? `${f.publicUrl}/api/takes` : `${f.publicUrl}/api/takes?token=${token}`;
  return reply(
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

async function createTakeHttp(f: Fixture, kind: "video" | "voice" = "video"): Promise<string> {
  const res = await postTake(f, { token: f.token, kind });
  assert.equal(res.status, 201);
  return (res.json() as { takeId: string }).takeId;
}

/**
 * PUT a chunk. `sha` undefined → the correct digest; null → no X-SHA256
 * header (the missing-header case); a string → exactly that header value.
 */
async function putChunk(
  f: Fixture,
  takeId: string,
  offset: number | string,
  body: Buffer,
  sha?: string | null,
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (sha !== null) {
    headers["x-sha256"] = sha ?? sha256(body);
  }
  return reply(
    await fetch(`${f.publicUrl}/api/takes/${takeId}/chunk?offset=${offset}`, {
      method: "PUT",
      headers,
      body,
    }),
  );
}

async function getTakeStatusHttp(f: Fixture, takeId: string): Promise<Reply> {
  return reply(await fetch(`${f.publicUrl}/api/takes/${takeId}`));
}

// --- take creation ---

test("POST /api/takes creates an open take: 201 {takeId, nextOffset: 0}, no file yet", async () => {
  await withServer(async (f) => {
    const res = await postTake(f, { token: f.token, kind: "video" });
    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${res.body}`);
    assert.match(res.contentType ?? "", /^application\/json/);
    assert.equal(res.cacheControl, "no-store");
    const data = res.json() as { takeId: string; nextOffset: number };
    assert.equal(data.nextOffset, 0);
    assert.match(data.takeId, TAKE_ID_RE, "take id must be 16 token-grade chars");

    // the takes/ directory exists (created at createTake); the file waits for the first chunk
    assert.ok(existsSync(join(f.dir, "takes")), "takes/ directory exists");
    assert.ok(!existsSync(takeFile(f, data.takeId)), "no take file before the first append");

    const row = takeRow(f, data.takeId);
    assert.ok(row !== undefined, "take row exists");
    assert.equal(row.status, "open");
    assert.equal(row.person_id, f.person.id);
    assert.equal(row.kind, "video");
    assert.equal(row.bytes, 0);
    assert.equal(row.watch_url, null);

    // the status route answers with the take id alone — no token needed
    const status = await getTakeStatusHttp(f, data.takeId);
    assert.equal(status.status, 200);
    assert.deepEqual(status.json(), { status: "open" });
    assert.equal(status.cacheControl, "no-store");
  });
});

test("take ids draw from the token-grade alphabet and start today, at offset 0", async () => {
  await withIngest((f) => {
    const ids = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const kind = i % 2 === 0 ? "video" : "voice";
      const created = f.ingest.createTake(f.person.id, kind);
      assert.ok("take" in created, `expected a take, got ${JSON.stringify(created)}`);
      assert.equal(created.nextOffset, 0);
      assert.equal(created.take.status, "open");
      assert.equal(created.take.person_id, f.person.id);
      assert.equal(created.take.kind, kind);
      assert.equal(created.take.bytes, 0);
      assert.ok(created.take.started_at.startsWith(todayUtcDay()));
      assert.match(created.take.id, TAKE_ID_RE);
      ids.add(created.take.id);
      assert.deepEqual(f.ingest.getTakeStatus(created.take.id), { status: "open" });
    }
    assert.equal(ids.size, 12, "ids are unique");
    assert.equal(f.ingest.getTakeStatus("no-such-take-000000"), null);
  });
});

test("POST /api/takes takes its token from the body or the query; anything else is a plain 404", async () => {
  await withServer(async (f) => {
    // the recorder's path: token in the JSON body
    const bodyToken = await postTake(f, { token: f.token, kind: "video" });
    assert.equal(bodyToken.status, 201);
    // the query form works too (same pattern as /api/person)
    const queryToken = await postTake(f, { kind: "voice" }, f.token);
    assert.equal(queryToken.status, 201);

    const missing = await postTake(f, { kind: "video" });
    assert.equal(missing.status, 404);
    assert.ok(missing.body.includes("ask Josh"), `plain 404 body expected: ${missing.body}`);
    assert.equal(missing.cacheControl, "no-store");

    const unknown = await postTake(f, { token: "no-such-slug-000000000000", kind: "video" });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body, missing.body, "unknown token must not be distinguishable");

    // a live slug with a wrong tail — indistinguishable as well
    const tail = f.token.slice(f.person.slug.length + 1);
    const first = ALPHABET[(ALPHABET.indexOf(tail[0]) + 1) % ALPHABET.length];
    const mistyped = await postTake(f, { token: `${f.person.slug}-${first}${tail.slice(1)}`, kind: "video" });
    assert.equal(mistyped.status, 404);
    assert.equal(mistyped.body, missing.body, "mistyped must not be distinguishable");
  });
});

test("an invalid kind or unparseable create body is a plain 400 and creates nothing", async () => {
  await withServer(async (f) => {
    for (const body of [
      { token: f.token, kind: "audio" },
      { token: f.token },
      { token: f.token, kind: 7 },
      "not json at all",
    ]) {
      const res = await postTake(f, body);
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
      assert.equal(res.body, CANT_START_BODY);
      assert.equal(res.cacheControl, "no-store");
      assert.match(res.contentType ?? "", /^text\/plain/);
    }
    assert.equal(takesTodayCount(f, f.person.id), 0, "nothing was created");
  });
});

// --- the append path ---

test("sequential appends produce a byte-identical concatenation", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const parts = [Buffer.from("hello "), Buffer.from("wörld"), Buffer.from("!")];
    let offset = 0;
    for (const part of parts) {
      const res = await putChunk(f, takeId, offset, part);
      assert.equal(res.status, 200, `append at ${offset}: ${res.body}`);
      assert.deepEqual(res.json(), { nextOffset: offset + part.length });
      offset += part.length;
    }
    assert.deepEqual(readFileSync(takeFile(f, takeId)), Buffer.concat(parts));
    assert.equal(takeRow(f, takeId)?.bytes, offset, "the row's byte count tracks the file");
  });
});

test("offset ahead of or behind the file → 409 resync carrying the server's true offset", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);

    // ahead of an empty take (a gap) → resync to 0
    const gap = await putChunk(f, takeId, 5, Buffer.from("abcde"));
    assert.equal(gap.status, 409);
    assert.deepEqual(gap.json(), { nextOffset: 0 });
    assert.equal(gap.cacheControl, "no-store");

    // a real chunk lands
    const ok = await putChunk(f, takeId, 0, Buffer.from("abcde"));
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json(), { nextOffset: 5 });

    // behind the file with a different body (not an acked retry) → resync to the end
    const behind = await putChunk(f, takeId, 2, Buffer.from("zzz"));
    assert.equal(behind.status, 409);
    assert.deepEqual(behind.json(), { nextOffset: 5 });

    // ahead again → resync
    const ahead = await putChunk(f, takeId, 9, Buffer.from("yyy"));
    assert.equal(ahead.status, 409);
    assert.deepEqual(ahead.json(), { nextOffset: 5 });

    // no 409 ever wrote a byte
    assert.deepEqual(readFileSync(takeFile(f, takeId)), Buffer.from("abcde"));
  });
});

test("a retry of an acked chunk is an idempotent 200 — the file never grows (Review Focus #1)", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const body = Buffer.from("chunk-one");

    const first = await putChunk(f, takeId, 0, body);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json(), { nextOffset: 9 });
    assert.equal(fileSize(takeFile(f, takeId)), 9);

    // the ack was lost client-side; the exact same request is resent
    const retry = await putChunk(f, takeId, 0, body);
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.json(), { nextOffset: 9 });
    assert.equal(fileSize(takeFile(f, takeId)), 9, "no double append");
    assert.equal(journalCount(f, takeId), 1, "no duplicate journal row");
    assert.equal(takeRow(f, takeId)?.bytes, 9);

    // the retry of a NOT-yet-acked older offset with the same body but a
    // stale offset still resyncs (journal matches (offset,length,sha) exactly)
    const stale = await putChunk(f, takeId, 4, Buffer.from("chunk-one"));
    assert.equal(stale.status, 409, "different offset is not the acked request");
    assert.deepEqual(stale.json(), { nextOffset: 9 });
  });
});

test("a double-send racing its own append appends once (per-take serialization)", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const body = Buffer.from("racing-body");
    const [a, b] = await Promise.all([
      putChunk(f, takeId, 0, body),
      putChunk(f, takeId, 0, body),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(a.json(), { nextOffset: 11 });
    assert.deepEqual(b.json(), { nextOffset: 11 });
    assert.equal(fileSize(takeFile(f, takeId)), 11, "exactly one copy of the body");
    assert.equal(journalCount(f, takeId), 1);
  });
});

test("the journal keeps the last 8 accepted chunks; a retry older than the window resyncs", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const parts = Array.from({ length: 9 }, (_, i) => Buffer.from(`part-${i}`));
    let offset = 0;
    const shas: string[] = [];
    for (const part of parts) {
      const res = await putChunk(f, takeId, offset, part);
      assert.equal(res.status, 200);
      shas.push(sha256(part));
      offset += part.length;
    }
    assert.equal(journalCount(f, takeId), 8, "the journal is pruned to the last 8");

    // the newest chunk is still journaled → idempotent 200
    const last = parts.length - 1;
    const retryNew = await putChunk(f, takeId, offset - parts[last].length, parts[last], shas[last]);
    assert.equal(retryNew.status, 200);
    assert.equal(fileSize(takeFile(f, takeId)), offset);

    // the first chunk's row has been pruned → 409 with the true offset
    const retryOld = await putChunk(f, takeId, 0, parts[0], shas[0]);
    assert.equal(retryOld.status, 409);
    assert.deepEqual(retryOld.json(), { nextOffset: offset });
    assert.equal(fileSize(takeFile(f, takeId)), offset, "still no double append");
  });
});

test("an append to a take that is not open → 410 gone with the take's final state", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    await putChunk(f, takeId, 0, Buffer.from("saved-bytes")); // 11 bytes
    // Task 4 lands the real finalize path; until then the row is flipped
    // directly (the http.test idiom for pinning internal state).
    setTakeStatus(f, takeId, "saved");

    const res = await putChunk(f, takeId, 11, Buffer.from("more"));
    assert.equal(res.status, 410);
    assert.deepEqual(res.json(), { status: "saved", savedBytes: 11 });
    assert.match(res.contentType ?? "", /^application\/json/);
    assert.equal(res.cacheControl, "no-store");
    assert.equal(fileSize(takeFile(f, takeId)), 11, "a finalized take never accepts bytes");

    const status = await getTakeStatusHttp(f, takeId);
    assert.equal(status.status, 200);
    assert.deepEqual(status.json(), { status: "saved" });
  });
});

test("a declared body over limits.maxBodyBytes → 413 with the pinned copy, before any write", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const cap = loadConfig({}).limits.maxBodyBytes;
    const oversized = Buffer.alloc(cap + 1, 0x61);
    const res = await putChunk(f, takeId, 0, oversized, "0".repeat(64));
    assert.equal(res.status, 413, `expected 413, got ${res.status}`);
    assert.equal(res.body, BODY_TOO_LARGE);
    assert.equal(res.cacheControl, "no-store");
    assert.match(res.contentType ?? "", /^text\/plain/);
    assert.ok(!existsSync(takeFile(f, takeId)), "an oversized body never touches the file");

    // the take still works afterwards
    const ok = await putChunk(f, takeId, 0, Buffer.from("small"));
    assert.equal(ok.status, 200);
  });
});

test("a chunked upload over the cap (no content-length) 413s the same way", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const cap = loadConfig({}).limits.maxBodyBytes;
    const piece = Buffer.alloc(1024 * 1024, 0x62);
    const pieces = Math.ceil((cap + 1) / piece.length);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= pieces) {
          controller.close();
          return;
        }
        sent++;
        controller.enqueue(piece);
      },
    });
    const res = await fetch(`${f.publicUrl}/api/takes/${takeId}/chunk?offset=0`, {
      method: "PUT",
      headers: { "x-sha256": "0".repeat(64) },
      body: stream,
      duplex: "half",
    });
    const text = await res.text();
    assert.equal(res.status, 413, `expected 413, got ${res.status}`);
    assert.equal(text, BODY_TOO_LARGE);
    assert.ok(!existsSync(takeFile(f, takeId)), "nothing reached the file");

    const ok = await putChunk(f, takeId, 0, Buffer.from("small"));
    assert.equal(ok.status, 200);
  });
});

test("X-SHA256 missing or wrong → 400 with the pinned copy; the take stays writable", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const body = Buffer.from("integrity");

    const missing = await putChunk(f, takeId, 0, body, null);
    assert.equal(missing.status, 400);
    assert.equal(missing.body, INTEGRITY_BODY);
    assert.equal(missing.cacheControl, "no-store");

    const wrong = await putChunk(f, takeId, 0, body, "0".repeat(64));
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body, INTEGRITY_BODY);

    assert.ok(!existsSync(takeFile(f, takeId)), "a rejected body never reaches the file");

    // an uppercase digest still matches — hex case is not meaningful
    const upper = await putChunk(f, takeId, 0, body, sha256(body).toUpperCase());
    assert.equal(upper.status, 200);
    assert.deepEqual(readFileSync(takeFile(f, takeId)), body);
  });
});

test("a missing or malformed offset → 400", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const body = Buffer.from("offsets");
    for (const offset of ["abc", "-1", "1.5", ""]) {
      const res = await putChunk(f, takeId, offset, body);
      assert.equal(res.status, 400, `expected 400 for offset=${JSON.stringify(offset)}`);
      assert.equal(res.body, INTEGRITY_BODY);
    }
    // no offset parameter at all
    const none = await reply(
      await fetch(`${f.publicUrl}/api/takes/${takeId}/chunk`, {
        method: "PUT",
        headers: { "x-sha256": sha256(body) },
        body,
      }),
    );
    assert.equal(none.status, 400);
    assert.equal(none.body, INTEGRITY_BODY);
    assert.ok(!existsSync(takeFile(f, takeId)));
  });
});

test("appends to an unknown take → plain 404", async () => {
  await withServer(async (f) => {
    const body = Buffer.from("nowhere");
    const put = await putChunk(f, "0000000000000000", 0, body);
    assert.equal(put.status, 404);
    assert.ok(put.body.includes("ask Josh"));
    assert.equal(put.cacheControl, "no-store");

    const status = await getTakeStatusHttp(f, "0000000000000000");
    assert.equal(status.status, 404);
  });
});

test("GET /api/takes/:id needs no token; watchUrl appears only when one exists", async () => {
  await withServer(async (f) => {
    const openId = await createTakeHttp(f);
    const open = await getTakeStatusHttp(f, openId);
    assert.equal(open.status, 200);
    assert.match(open.contentType ?? "", /^application\/json/);
    assert.equal(open.cacheControl, "no-store");
    assert.deepEqual(open.json(), { status: "open" }, "exact shape: no watchUrl key");

    seedTake(f, {
      id: "aaaaaaaaaaaaaaab",
      personId: f.person.id,
      status: "saved",
      startedAt: todayIso(),
      watchUrl: "https://drive.example/watch",
    });
    const saved = await getTakeStatusHttp(f, "aaaaaaaaaaaaaaab");
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json(), { status: "saved", watchUrl: "https://drive.example/watch" });
  });
});

// --- per-person daily limits (spec Global Constraints) ---

test("the 21st take of a UTC day is refused with the pinned copy; yesterday never counts", async () => {
  await withServer(async (f) => {
    // a yesterday take does not count against today
    seedTake(f, {
      id: "aaaaaaaaaaaaaaac",
      personId: f.person.id,
      status: "saved",
      startedAt: yesterdayIso(),
      watchUrl: null,
    });
    for (let i = 0; i < DAILY_TAKE_LIMIT; i++) {
      const res = await postTake(f, { token: f.token, kind: "video" });
      assert.equal(res.status, 201, `take ${i} should be created`);
    }
    const extra = await postTake(f, { token: f.token, kind: "video" });
    assert.equal(extra.status, 429);
    assert.equal(extra.body, DAILY_LIMIT_BODY);
    assert.equal(extra.cacheControl, "no-store");
    assert.match(extra.contentType ?? "", /^text\/plain/);

    // the store agrees, and another person is unaffected
    assert.deepEqual(f.ingest.createTake(f.person.id, "video"), { limited: true });
    const other = f.db.createPerson("Grace Hopper");
    assert.ok("take" in f.ingest.createTake(other.id, "voice"));
  });
});

test("the 2 GB/day byte cap → 429 with the plain copy; nothing is written", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    // a sibling open take today already holds all but 4 bytes of the budget
    seedTake(f, {
      id: "bbbbbbbbbbbbbbbc",
      personId: f.person.id,
      status: "open",
      startedAt: todayIso(),
      bytes: DAILY_BYTES_LIMIT - 4,
    });
    const res = await putChunk(f, takeId, 0, Buffer.from("12345"));
    assert.equal(res.status, 429, `expected 429, got ${res.status}`);
    assert.equal(res.body, DAILY_LIMIT_BODY);
    assert.equal(res.cacheControl, "no-store");
    assert.ok(!existsSync(takeFile(f, takeId)), "a refused body never reaches the file");
  });
});

test("the daily byte cap admits a chunk that lands exactly on the limit", async () => {
  await withIngest(async (f) => {
    const created = f.ingest.createTake(f.person.id, "video");
    assert.ok("take" in created);
    const body = Buffer.from("12345");
    seedTake(f, {
      id: "cccccccccccccccd",
      personId: f.person.id,
      status: "open",
      startedAt: todayIso(),
      bytes: DAILY_BYTES_LIMIT - 5,
    });
    // LIMIT - 5 + 5 == LIMIT: at the cap, not over it
    const result = await f.ingest.appendChunk(created.take.id, 0, body, sha256(body));
    assert.deepEqual(result, { status: "appended", nextOffset: 5 });
  });
});

test("a journaled retry acks even when the daily byte budget is exhausted (idempotency first)", async () => {
  await withIngest(async (f) => {
    const created = f.ingest.createTake(f.person.id, "video");
    assert.ok("take" in created);
    const takeId = created.take.id;
    const body = Buffer.from("first!");
    const first = await f.ingest.appendChunk(takeId, 0, body, sha256(body));
    assert.equal(first.status, "appended");

    // exhaust the budget with a sibling row
    seedTake(f, {
      id: "ddddddddddddddde",
      personId: f.person.id,
      status: "open",
      startedAt: todayIso(),
      bytes: DAILY_BYTES_LIMIT,
    });
    // a fresh append is refused…
    const fresh = await f.ingest.appendChunk(takeId, 6, Buffer.from("second"), sha256(Buffer.from("second")));
    assert.deepEqual(fresh, { status: "limited", nextOffset: 6 });
    // …but the acked retry still acks, and the file does not grow
    const retry = await f.ingest.appendChunk(takeId, 0, body, sha256(body));
    assert.deepEqual(retry, { status: "appended", nextOffset: 6 });
    assert.equal(fileSize(takeFile(f, takeId)), 6);
  });
});

// --- serialization and durability ---

test("concurrent appends to one take serialize: distinct offsets land in order", async () => {
  await withIngest(async (f) => {
    const created = f.ingest.createTake(f.person.id, "video");
    assert.ok("take" in created);
    const a = Buffer.from("AAAA");
    const b = Buffer.from("BBBBBB");
    const c = Buffer.from("CC");
    const results = await Promise.all([
      f.ingest.appendChunk(created.take.id, 0, a, sha256(a)),
      f.ingest.appendChunk(created.take.id, 4, b, sha256(b)),
      f.ingest.appendChunk(created.take.id, 10, c, sha256(c)),
    ]);
    for (const r of results) {
      assert.equal(r.status, "appended");
    }
    assert.deepEqual(readFileSync(takeFile(f, created.take.id)), Buffer.concat([a, b, c]));
    assert.equal(takeRow(f, created.take.id)?.bytes, 12);
    assert.equal(journalCount(f, created.take.id), 3);
  });
});

test("journal, file, and byte counts survive a close/reopen; retries stay idempotent", async () => {
  const env = makeEnv();
  try {
    const created = env.ingest.createTake(env.person.id, "video");
    assert.ok("take" in created);
    const takeId = created.take.id;
    const a = Buffer.from("aa");
    const b = Buffer.from("bb");
    assert.equal((await env.ingest.appendChunk(takeId, 0, a, sha256(a))).status, "appended");
    assert.equal((await env.ingest.appendChunk(takeId, 2, b, sha256(b))).status, "appended");
    env.db.close();

    const reopened = openDb(dbPath(env), "http://localhost:9999");
    try {
      const ingest = createIngest({ db: reopened, dataDir: env.dir });
      assert.deepEqual(readFileSync(takeFile(env, takeId)), Buffer.concat([a, b]));

      // the acked retry of the last chunk is idempotent across the restart
      const retry = await ingest.appendChunk(takeId, 2, b, sha256(b));
      assert.deepEqual(retry, { status: "appended", nextOffset: 4 });
      assert.equal(fileSize(takeFile(env, takeId)), 4);

      // and the take keeps growing
      const c = Buffer.from("cc");
      const next = await ingest.appendChunk(takeId, 4, c, sha256(c));
      assert.deepEqual(next, { status: "appended", nextOffset: 6 });
      assert.equal(takeRow(env, takeId)?.bytes, 6);
      assert.equal(journalCount(env, takeId), 3);
    } finally {
      reopened.close();
    }
  } finally {
    env.db.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

// --- review round 1: I2 ordering proof, commit-time cap, early-error drain, order pins ---

/** Records each journal commit, so the I2 test can see fsync-vs-commit ordering. */
class JournalRecorder extends Db {
  constructor(
    path: string,
    private readonly ops: string[],
  ) {
    super(path, "http://localhost:9999");
  }

  override recordChunk(
    takeId: string,
    offset: number,
    length: number,
    sha256: string,
    keep: number,
    dayCap: { day: string; limit: number },
  ): void {
    this.ops.push("journal-commit");
    super.recordChunk(takeId, offset, length, sha256, keep, dayCap);
  }
}

test("I2 order of operations: file write and fsync precede the journal commit, which precedes the response", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-i2-"));
  const ops: string[] = [];
  const db = new JournalRecorder(join(dir, "test.db"), ops);
  try {
    const person = db.createPerson("Ada Lovelace");
    // a recording fs seam: production behavior is byte-identical, but every
    // file operation is captured so the ordering can be asserted
    const files: IngestFileOps = {
      async open(_path, flags) {
        ops.push(`open ${flags}`);
        return {
          async write(buffer) {
            ops.push(`write ${buffer.length}`);
            return { bytesWritten: buffer.length };
          },
          async sync() {
            ops.push("sync");
          },
          async close() {
            ops.push("close");
          },
        };
      },
    };
    const ingest = createIngest({ db, dataDir: dir, files });
    const created = ingest.createTake(person.id, "video");
    assert.ok("take" in created);

    const body = Buffer.from("i2-order");
    const append = ingest.appendChunk(created.take.id, 0, body, sha256(body));
    void append.then(
      () => ops.push("resolve"),
      () => ops.push("reject"),
    );
    assert.deepEqual(await append, { status: "appended", nextOffset: 8 });
    // the accepted-chunk contract, end to end: append-only fd, write,
    // fsync, close, journal commit — and only then does the caller's
    // promise resolve (the 200 follows it)
    assert.deepEqual(ops, ["open a", "write 8", "sync", "close", "journal-commit", "resolve"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the daily byte cap is enforced at commit: a cross-take race cannot slip past it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-cap-"));
  const db = openDb(join(dir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Ada Lovelace");
    // the sibling take exhausts the day's budget mid-append — after the
    // fast-path pre-check, before the commit: exactly the cross-take race
    // the transactional check exists to close
    const files: IngestFileOps = {
      async open() {
        return {
          async write() {
            const raw = new Database(join(dir, "test.db"));
            try {
              raw
                .prepare(
                  `INSERT INTO takes (id, person_id, kind, status, started_at, bytes, mime, watch_url)
                   VALUES ('ggggggggggggggg0', ?, 'video', 'open', ?, ?, NULL, NULL)`,
                )
                .run(person.id, todayIso(), DAILY_BYTES_LIMIT);
            } finally {
              raw.close();
            }
            return { bytesWritten: 0 };
          },
          async sync() {},
          async close() {},
        };
      },
    };
    const ingest = createIngest({ db, dataDir: dir, files });
    const created = ingest.createTake(person.id, "video");
    assert.ok("take" in created);

    const body = Buffer.from("raced!");
    await assert.rejects(
      ingest.appendChunk(created.take.id, 0, body, sha256(body)),
      DailyByteLimitError,
    );
    // the refused append committed nothing
    assert.equal(db.getTake(created.take.id)?.bytes, 0);
    const raw = new Database(join(dir, "test.db"));
    try {
      const n = (
        raw.prepare("SELECT COUNT(*) AS n FROM chunk_journal WHERE take_id = ?").get(created.take.id) as { n: number }
      ).n;
      assert.equal(n, 0);
    } finally {
      raw.close();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the crash window's orphaned bytes count against the day's budget → 429 over HTTP", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    // crash-window state: the file holds bytes the journal never committed
    writeFileSync(takeFile(f, takeId), Buffer.alloc(8, 0x61));
    // a sibling take leaves just enough budget to pass without the
    // orphaned bytes…
    seedTake(f, {
      id: "hhhhhhhhhhhhhhh0",
      personId: f.person.id,
      status: "open",
      startedAt: todayIso(),
      bytes: DAILY_BYTES_LIMIT - 10,
    });
    // …but the 8 orphaned bytes plus this 5-byte chunk put the day's
    // budget over
    const res = await putChunk(f, takeId, 8, Buffer.from("12345"));
    assert.equal(res.status, 429, `expected 429, got ${res.status}: ${res.body}`);
    assert.equal(res.body, DAILY_LIMIT_BODY);
    assert.equal(res.cacheControl, "no-store");
    // the refused append committed nothing
    assert.equal(takeRow(f, takeId)?.bytes, 0);
    assert.equal(journalCount(f, takeId), 0);
  });
});

test("early 400s drain the request body — one connection serves the whole exchange", async () => {
  await withServer(async (f) => {
    let connections = 0;
    f.publicServer.on("connection", () => {
      connections++;
    });
    // one keep-alive socket, max 1: every request below must ride it — a
    // 400 that tears the connection down would force a second open
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const request = (
      method: string,
      path: string,
      headers: Record<string, string>,
      body?: Buffer,
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const r = http.request(`${f.publicUrl}${path}`, { method, agent, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
          );
        });
        r.on("error", reject);
        if (body !== undefined) {
          r.end(body);
        } else {
          r.end();
        }
      });
    try {
      const created = await request(
        "POST",
        "/api/takes",
        { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ token: f.token, kind: "video" })),
      );
      assert.equal(created.status, 201);
      const takeId = (JSON.parse(created.body) as { takeId: string }).takeId;
      const bulky = Buffer.alloc(1024 * 1024, 0x63);

      const badOffset = await request(
        "PUT",
        `/api/takes/${takeId}/chunk?offset=abc`,
        { "x-sha256": sha256(bulky) },
        bulky,
      );
      assert.equal(badOffset.status, 400);
      assert.equal(badOffset.body, INTEGRITY_BODY);

      const missingSha = await request("PUT", `/api/takes/${takeId}/chunk?offset=0`, {}, bulky);
      assert.equal(missingSha.status, 400);
      assert.equal(missingSha.body, INTEGRITY_BODY);

      // the take still works — on the same, never-torn-down connection
      const fine = Buffer.from("fine");
      const ok = await request(
        "PUT",
        `/api/takes/${takeId}/chunk?offset=0`,
        { "x-sha256": sha256(fine) },
        fine,
      );
      assert.equal(ok.status, 200);
      assert.deepEqual(readFileSync(takeFile(f, takeId)), fine);
      assert.equal(connections, 1, "a drained 400 must not tear down the connection");
    } finally {
      agent.destroy();
    }
  });
});

test("the byte-cap check precedes the offset check: a stale offset under an exhausted budget → 429, not 409", async () => {
  await withServer(async (f) => {
    const takeId = await createTakeHttp(f);
    const first = await putChunk(f, takeId, 0, Buffer.from("abcde"));
    assert.equal(first.status, 200);
    seedTake(f, {
      id: "jjjjjjjjjjjjjjj0",
      personId: f.person.id,
      status: "open",
      startedAt: todayIso(),
      bytes: DAILY_BYTES_LIMIT,
    });
    // offset 2 is stale (a 409 alone) — the exhausted budget wins instead
    const res = await putChunk(f, takeId, 2, Buffer.from("zz"));
    assert.equal(res.status, 429);
    assert.equal(res.body, DAILY_LIMIT_BODY);
    // and the refused request never touched the file
    assert.deepEqual(readFileSync(takeFile(f, takeId)), Buffer.from("abcde"));
  });
});

// --- fix round 2: midnight-crossing takes count their appends against today ---

test("a midnight-crossing take's appends count fully against today: over rejects, exactly-at-limit accepts", async () => {
  await withIngest(async (f) => {
    // started yesterday carrying near-limit bytes — yesterday's budget,
    // never subtracted from today's headroom
    seedTake(f, {
      id: "kkkkkkkkkkkkkkk0",
      personId: f.person.id,
      status: "open",
      startedAt: yesterdayIso(),
      bytes: DAILY_BYTES_LIMIT - 10,
    });
    // a today-take leaves exactly 5 bytes of today's headroom
    seedTake(f, {
      id: "n0n0n0n0n0n0n0n0",
      personId: f.person.id,
      status: "open",
      startedAt: todayIso(),
      bytes: DAILY_BYTES_LIMIT - 5,
    });

    // over: sumToday (LIMIT−5) + (offset 0 + length 6) = LIMIT+1
    const overBody = Buffer.alloc(6, 1);
    const over = await f.ingest.appendChunk("kkkkkkkkkkkkkkk0", 0, overBody, sha256(overBody));
    assert.deepEqual(over, { status: "limited", nextOffset: 0 });
    assert.ok(!existsSync(takeFile(f, "kkkkkkkkkkkkkkk0")), "a refused body never reaches the file");

    // under: sumToday (LIMIT−5) + (offset 0 + length 5) = exactly the limit
    const underBody = Buffer.alloc(5, 2);
    const at = await f.ingest.appendChunk("kkkkkkkkkkkkkkk0", 0, underBody, sha256(underBody));
    assert.deepEqual(at, { status: "appended", nextOffset: 5 });
    assert.deepEqual(readFileSync(takeFile(f, "kkkkkkkkkkkkkkk0")), underBody);
    assert.equal(takeRow(f, "kkkkkkkkkkkkkkk0")?.bytes, 5);
    assert.equal(journalCount(f, "kkkkkkkkkkkkkkk0"), 1);
  });
});

test("the commit-time check attributes a midnight-crossing take's appends to today (not its yesterday row bytes)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-cap2-"));
  const db = openDb(join(dir, "test.db"), "http://localhost:9999");
  try {
    const person = db.createPerson("Ada Lovelace");
    const seed = (id: string, startedAt: string, bytes: number): void => {
      const raw = new Database(join(dir, "test.db"));
      try {
        raw
          .prepare(
            `INSERT INTO takes (id, person_id, kind, status, started_at, bytes, mime, watch_url)
             VALUES (?, ?, 'video', 'open', ?, ?, NULL, NULL)`,
          )
          .run(id, person.id, startedAt, bytes);
      } finally {
        raw.close();
      }
    };
    const yesterdayTake = "qqqqqqqqqqqqqqq0";
    seed(yesterdayTake, yesterdayIso(), DAILY_BYTES_LIMIT - 10);
    // the sibling exhausts the day's budget mid-append — after the
    // fast-path pre-check (which passed: yesterday's row bytes are not in
    // today's sum, and must not be subtracted from it), before the commit:
    // exactly the race the transactional check closes
    const files: IngestFileOps = {
      async open() {
        return {
          async write() {
            seed("r0r0r0r0r0r0r0r0", todayIso(), DAILY_BYTES_LIMIT);
            return { bytesWritten: 0 };
          },
          async sync() {},
          async close() {},
        };
      },
    };
    const ingest = createIngest({ db, dataDir: dir, files });
    const body = Buffer.from("overnight");
    await assert.rejects(
      ingest.appendChunk(yesterdayTake, 0, body, sha256(body)),
      DailyByteLimitError,
    );
    // nothing committed: the yesterday row's near-limit bytes are intact
    assert.equal(db.getTake(yesterdayTake)?.bytes, DAILY_BYTES_LIMIT - 10);
    const raw = new Database(join(dir, "test.db"));
    try {
      const n = (
        raw.prepare("SELECT COUNT(*) AS n FROM chunk_journal WHERE take_id = ?").get(yesterdayTake) as { n: number }
      ).n;
      assert.equal(n, 0);
    } finally {
      raw.close();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a take that started today still has its accumulated bytes replaced, not double-counted", async () => {
  await withIngest(async (f) => {
    const created = f.ingest.createTake(f.person.id, "video");
    assert.ok("take" in created);
    const takeId = created.take.id;
    seedTake(f, {
      id: "sssssssssssssss0",
      personId: f.person.id,
      status: "open",
      startedAt: todayIso(),
      bytes: DAILY_BYTES_LIMIT - 12,
    });
    const a = Buffer.from("aaaaaa");
    const b = Buffer.from("bbbbbb");
    const first = await f.ingest.appendChunk(takeId, 0, a, sha256(a));
    assert.deepEqual(first, { status: "appended", nextOffset: 6 });
    // (LIMIT−12) + 6 is committed so far; the second append replaces the
    // take's own 6 bytes with its new total 12 → exactly the limit
    const second = await f.ingest.appendChunk(takeId, 6, b, sha256(b));
    assert.deepEqual(second, { status: "appended", nextOffset: 12 });
    assert.deepEqual(readFileSync(takeFile(f, takeId)), Buffer.concat([a, b]));
    assert.equal(journalCount(f, takeId), 2);
  });
});

