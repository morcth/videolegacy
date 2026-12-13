import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { Server } from "node:http";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import type { Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { Db, Person } from "../src/db.js";
import { createHttpServer } from "../src/http.js";
import {
  createIngest,
  DAILY_BYTES_LIMIT,
  DAILY_TAKE_LIMIT,
  type Ingest,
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
