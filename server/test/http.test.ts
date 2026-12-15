import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request as httpRequest, type Server } from "node:http";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import type { Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { Db, Person } from "../src/db.js";
import { createHttpServer, RateLimiter } from "../src/http.js";

const ALPHABET = "023456789abcdefghjkmnpqrstuvwxyz";

/** Pinned plain-language copy, declared here so the implementation cannot pass its own test with different words. */
const TOO_MANY_BODY = "Too many requests right now — please wait a minute.";

interface Env {
  db: Db;
  dir: string;
  person: Person;
  /** The person's live slug-tail token. */
  token: string;
}

interface Servers {
  publicServer: Server;
  adminServer: Server;
  publicUrl: string;
  adminUrl: string;
  limiter: { size(): number };
}

type Fixture = Env & Servers;

/** Every test gets its own throwaway db, its own ports, and fresh rate-limit state. */
async function withServer(
  fn: (f: Fixture) => void | Promise<void>,
  opts: { log?: (line: string) => void } = {},
): Promise<void> {
  const env = makeEnv();
  try {
    const servers = await startServers(env.db, env.dir, opts.log);
    try {
      await fn({ ...env, ...servers });
    } finally {
      shutdownServer(servers.publicServer);
      shutdownServer(servers.adminServer);
    }
  } finally {
    env.db.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
}

function makeEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-http-"));
  const db = openDb(join(dir, "test.db"), "http://localhost:9999");
  const person = db.createPerson("Ada Lovelace");
  const { url } = db.issueToken(person.id);
  return { db, dir, person, token: url.slice(url.lastIndexOf("/") + 1) };
}

/** Ephemeral ports via config overrides: the db and data dir point at this test's temp dir; listen(0) picks free ports. */
function cfgFor(dir: string): Config {
  return { ...loadConfig({}), dbPath: join(dir, "test.db"), dataDir: dir };
}

async function startServers(
  db: Db,
  dir: string,
  log?: (line: string) => void,
): Promise<Servers> {
  const { publicServer, adminServer, limiter } = createHttpServer({
    db,
    cfg: cfgFor(dir),
    dataDir: dir,
    ...(log === undefined ? {} : { log }),
  });
  try {
    const publicPort = await listenOnEphemeral(publicServer);
    const adminPort = await listenOnEphemeral(adminServer);
    return {
      publicServer,
      adminServer,
      publicUrl: `http://127.0.0.1:${publicPort}`,
      adminUrl: `http://127.0.0.1:${adminPort}`,
      limiter,
    };
  } catch (err) {
    shutdownServer(publicServer);
    shutdownServer(adminServer);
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

function shutdownServer(server: Server): void {
  server.close();
  server.closeAllConnections();
}

interface Response {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  body: string;
}

/** Real HTTP against a really-started server — no mocked routers. */
async function get(url: string): Promise<Response> {
  const res = await fetch(url);
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    cacheControl: res.headers.get("cache-control"),
    body: await res.text(),
  };
}

interface SeedTake {
  id: string;
  personId: number;
  kind?: string;
  status?: string;
  startedAt: string;
  watchUrl?: string | null;
  /** Take length in ms (Task 4's duration column); undefined leaves NULL. */
  duration?: number;
}

/**
 * Tasks 3–4 write takes through the ingest API; where a test needs a row
 * the API cannot produce yet, it goes in via raw SQL against the same
 * file (the db.test.ts idiom for pinning internal state).
 */
function seedTake(dir: string, take: SeedTake): void {
  const raw = new Database(join(dir, "test.db"));
  try {
    raw
      .prepare(
        `INSERT INTO takes (id, person_id, kind, status, started_at, bytes, mime, watch_url)
         VALUES (?, ?, ?, ?, ?, 0, NULL, ?)`,
      )
      .run(
        take.id,
        take.personId,
        take.kind ?? "video",
        take.status ?? "open",
        take.startedAt,
        take.watchUrl ?? null,
      );
    if (take.duration !== undefined) {
      raw.prepare("UPDATE takes SET duration = ? WHERE id = ?").run(take.duration, take.id);
    }
  } finally {
    raw.close();
  }
}

/** Flip a seeded take's status (the ingest API owns the real transitions). */
function setTakeStatus(dir: string, takeId: string, status: string): void {
  const raw = new Database(join(dir, "test.db"));
  try {
    raw.prepare("UPDATE takes SET status = ? WHERE id = ?").run(status, takeId);
  } finally {
    raw.close();
  }
}

/** The same 12 alphabet chars with a guaranteed-different first char (db.test idiom). */
function wrongTailFor(tail: string): string {
  const first = ALPHABET[(ALPHABET.indexOf(tail[0]) + 1) % ALPHABET.length];
  return `${first}${tail.slice(1)}`;
}

test("a valid token serves the recording page shell", async () => {
  await withServer(async (f) => {
    const res = await get(`${f.publicUrl}/r/${f.token}`);
    assert.equal(res.status, 200);
    assert.match(res.contentType ?? "", /^text\/html/);
    assert.ok(res.body.includes("<title>Family Stories</title>"));
    assert.ok(res.body.includes('<meta property="og:title" content="Family Stories">'));
    assert.ok(res.body.includes('src="/recorder.js"'));
    // pages carry no cache headers — no-store is for API routes only
    assert.equal(res.cacheControl, null);
  });
});

test("mistyped, unknown, and revoked tokens serve one indistinguishable plain-language page", async () => {
  await withServer(async (f) => {
    const tail = f.token.slice(f.person.slug.length + 1);
    const mistyped = await get(`${f.publicUrl}/r/${f.person.slug}-${wrongTailFor(tail)}`);
    assert.equal(mistyped.status, 200);
    assert.match(mistyped.contentType ?? "", /^text\/html/);
    assert.ok(mistyped.body.includes("This link looks mistyped"));
    assert.ok(mistyped.body.includes("ask Josh to re-send"));

    const unknown = await get(`${f.publicUrl}/r/no-such-slug-000000000000`);
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body, mistyped.body, "unknown must not be distinguishable from mistyped");

    f.db.revokeToken(f.person.id);
    const dead = await get(`${f.publicUrl}/r/${f.token}`);
    assert.equal(dead.status, 200);
    assert.equal(dead.body, mistyped.body, "a dead token must not be distinguishable either");
  });
});

test("the person API returns the name and the saved-take history, newest first", async () => {
  await withServer(async (f) => {
    const other = f.db.createPerson("Grace Hopper");
    seedTake(f.dir, {
      id: "older",
      personId: f.person.id,
      kind: "video",
      status: "saved",
      startedAt: "2026-12-01T10:00:00.000Z",
      watchUrl: "https://drive.example/older",
      duration: 240_000, // 4 minutes
    });
    seedTake(f.dir, {
      id: "newest",
      personId: f.person.id,
      kind: "voice",
      status: "saved",
      startedAt: "2026-12-12T10:00:00.000Z",
      watchUrl: "https://drive.example/newest",
      duration: 90_000, // Math.round(1.5) → 2 minutes
    });
    // saved with no duration — minutes reads 0 (pre-duration / auto-finalized rows)
    seedTake(f.dir, {
      id: "no-duration",
      personId: f.person.id,
      status: "saved",
      startedAt: "2026-12-10T10:00:00.000Z",
      watchUrl: "https://drive.example/no-duration",
    });
    // unsaved (newest of all) — excluded from history, but the reload banner's openTake
    seedTake(f.dir, {
      id: "still-open",
      personId: f.person.id,
      status: "open",
      startedAt: "2026-12-13T10:00:00.000Z",
      watchUrl: null,
    });
    // saved but no watch link yet — excluded: the Drive copy is not confirmed
    seedTake(f.dir, {
      id: "saved-no-link",
      personId: f.person.id,
      status: "saved",
      startedAt: "2026-12-11T10:00:00.000Z",
      watchUrl: null,
    });
    // another person's take — never leaks
    seedTake(f.dir, {
      id: "someone-elses",
      personId: other.id,
      status: "saved",
      startedAt: "2026-12-13T10:00:00.000Z",
      watchUrl: "https://drive.example/other",
    });

    const res = await get(`${f.publicUrl}/api/person?token=${f.token}`);
    assert.equal(res.status, 200);
    assert.match(res.contentType ?? "", /^application\/json/);
    assert.equal(res.cacheControl, "no-store");
    const data = JSON.parse(res.body) as { name: string; history: unknown[]; openTake: unknown };
    assert.equal(data.name, "Ada Lovelace");
    assert.deepEqual(data.history, [
      {
        id: "newest",
        date: "2026-12-12T10:00:00.000Z",
        label: "Voice",
        minutes: 2,
        watchUrl: "https://drive.example/newest",
      },
      {
        id: "no-duration",
        date: "2026-12-10T10:00:00.000Z",
        label: "Video",
        minutes: 0,
        watchUrl: "https://drive.example/no-duration",
      },
      {
        id: "older",
        date: "2026-12-01T10:00:00.000Z",
        label: "Video",
        minutes: 4,
        watchUrl: "https://drive.example/older",
      },
    ]);
    // the reload banner's take (Task 6): the person's most recent open take
    assert.deepEqual(data.openTake, {
      id: "still-open",
      kind: "video",
      startedAt: "2026-12-13T10:00:00.000Z",
      bytes: 0,
    });
  });
});

test("the person API returns an empty history for a person with no takes", async () => {
  await withServer(async (f) => {
    const res = await get(`${f.publicUrl}/api/person?token=${f.token}`);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { name: "Ada Lovelace", history: [], openTake: null });
  });
});

test("the person API's openTake is the person's most recent open take, and clears once finalized", async () => {
  await withServer(async (f) => {
    seedTake(f.dir, {
      id: "open-older",
      personId: f.person.id,
      status: "open",
      startedAt: "2026-12-10T10:00:00.000Z",
    });
    seedTake(f.dir, {
      id: "open-newest",
      personId: f.person.id,
      status: "open",
      startedAt: "2026-12-10T11:00:00.000Z",
    });
    const other = f.db.createPerson("Grace Hopper");
    seedTake(f.dir, {
      id: "open-other",
      personId: other.id,
      status: "open",
      startedAt: "2026-12-10T12:00:00.000Z",
    });

    const first = await get(`${f.publicUrl}/api/person?token=${f.token}`);
    assert.equal(first.status, 200);
    assert.deepEqual(JSON.parse(first.body).openTake, {
      id: "open-newest",
      kind: "video",
      startedAt: "2026-12-10T11:00:00.000Z",
      bytes: 0,
    });

    // the newest finalized (the backstop ran): the banner falls back to the
    // person's next open take — never another person's
    setTakeStatus(f.dir, "open-newest", "finalizing");
    const second = await get(`${f.publicUrl}/api/person?token=${f.token}`);
    assert.deepEqual(JSON.parse(second.body).openTake, {
      id: "open-older",
      kind: "video",
      startedAt: "2026-12-10T10:00:00.000Z",
      bytes: 0,
    });

    setTakeStatus(f.dir, "open-older", "finalizing");
    const third = await get(`${f.publicUrl}/api/person?token=${f.token}`);
    assert.deepEqual(JSON.parse(third.body).openTake, null);
  });
});

test("the person API 404s plainly for bad, missing, empty, and mistyped tokens", async () => {
  await withServer(async (f) => {
    for (const url of [
      `${f.publicUrl}/api/person?token=no-such-token-0000000000`,
      `${f.publicUrl}/api/person`,
      `${f.publicUrl}/api/person?token=`,
    ]) {
      const res = await get(url);
      assert.equal(res.status, 404, `expected 404 for ${url}`);
      assert.ok(res.body.includes("ask Josh"), `plain-language body expected: ${res.body}`);
      // API 404s are no-store, like the API's 200s
      assert.equal(res.cacheControl, "no-store", `expected no-store for ${url}`);
    }
    // a valid slug with a wrong tail — indistinguishable from a full unknown
    const tail = f.token.slice(f.person.slug.length + 1);
    const mistyped = await get(`${f.publicUrl}/api/person?token=${f.person.slug}-${wrongTailFor(tail)}`);
    assert.equal(mistyped.status, 404);
    assert.equal(mistyped.cacheControl, "no-store");
    const unknown = await get(`${f.publicUrl}/api/person?token=no-such-token-0000000000`);
    assert.equal(
      mistyped.body,
      unknown.body,
      "mistyped must not be distinguishable from unknown at the API",
    );
    // only GET is routed; other methods are a 404, not a route match
    const post = await fetch(`${f.publicUrl}/api/person?token=${f.token}`, { method: "POST" });
    assert.equal(post.status, 404);
    assert.equal(post.headers.get("cache-control"), "no-store");
    await post.text();
  });
});

test("/api/health returns 200 {ok:true} with no token and stays up under hammering", async () => {
  await withServer(async (f) => {
    const first = await get(`${f.publicUrl}/api/health`);
    assert.equal(first.status, 200);
    assert.deepEqual(JSON.parse(first.body), { ok: true });
    assert.equal(first.cacheControl, "no-store");
    // the external uptime monitor pings it — the rate limit never applies
    for (let i = 1; i < 100; i++) {
      assert.equal((await get(`${f.publicUrl}/api/health`)).status, 200);
    }
  });
});

test("61 rapid requests with a valid token → exactly one 429 with the plain-language body", async () => {
  await withServer(async (f) => {
    let allowed = 0;
    let limited = 0;
    let limitedBody = "";
    let limitedCacheControl: string | null = "";
    for (let i = 0; i < 61; i++) {
      const res = await get(`${f.publicUrl}/api/person?token=${f.token}`);
      if (res.status === 200) {
        allowed++;
      } else if (res.status === 429) {
        limited++;
        limitedBody = res.body;
        limitedCacheControl = res.cacheControl;
      } else {
        assert.fail(`unexpected status ${res.status} on request ${i}`);
      }
    }
    assert.equal(allowed, 60);
    assert.equal(limited, 1);
    assert.equal(limitedBody, TOO_MANY_BODY);
    // the 429 came from an /api/ URL — no-store, like every API response
    assert.equal(limitedCacheControl, "no-store");
  });
});

test("a rate-limited /r/ page request 429s with no cache header — no-store is for API routes only", async () => {
  await withServer(async (f) => {
    let limited = 0;
    let cacheControl: string | null = "";
    for (let i = 0; i < 61; i++) {
      const res = await get(`${f.publicUrl}/r/${f.token}`);
      if (res.status === 200) {
        continue;
      }
      if (res.status === 429) {
        limited++;
        cacheControl = res.cacheControl;
      } else {
        assert.fail(`unexpected status ${res.status} on request ${i}`);
      }
    }
    assert.equal(limited, 1);
    assert.equal(cacheControl, null);
  });
});

test("a scan of distinct unknown tokens is limited per IP at the same 60/min", async () => {
  await withServer(async (f) => {
    let limited = 0;
    for (let i = 0; i < 61; i++) {
      const res = await get(`${f.publicUrl}/api/person?token=scan-${i.toString().padStart(2, "0")}0000000000`);
      if (res.status === 429) {
        limited++;
      } else {
        assert.equal(res.status, 404, "unknown tokens must 404, nothing else");
      }
    }
    // nothing to key a per-token bucket on — one shared IP bucket trips instead
    assert.equal(limited, 1);
  });
});

test("take-scoped routes use a per-take bucket: take A's 60/min never starves take B or token routes", async () => {
  await withServer(async (f) => {
    seedTake(f.dir, {
      id: "takeLimiterA00001",
      personId: f.person.id,
      status: "saved",
      startedAt: "2026-12-13T10:00:00.000Z",
    });
    seedTake(f.dir, {
      id: "takeLimiterB00001",
      personId: f.person.id,
      status: "saved",
      startedAt: "2026-12-13T10:01:00.000Z",
    });
    let allowedA = 0;
    let limitedA = 0;
    for (let i = 0; i < 61; i++) {
      const res = await get(`${f.publicUrl}/api/takes/takeLimiterA00001`);
      if (res.status === 200) allowedA++;
      else if (res.status === 429) limitedA++;
      else assert.fail(`unexpected status ${res.status}`);
    }
    assert.equal(allowedA, 60, "take A gets its own 60/min bucket");
    assert.equal(limitedA, 1);
    // take B has its own bucket and is unaffected
    const b = await get(`${f.publicUrl}/api/takes/takeLimiterB00001`);
    assert.equal(b.status, 200, "take B is not starved by take A's exhausted bucket");
    // token routes and the remaining tokenless surface are unaffected too
    const personRes = await get(`${f.publicUrl}/api/person?token=${f.token}`);
    assert.equal(personRes.status, 200);
    const unknownRes = await get(`${f.publicUrl}/api/person?token=no-such-token-00000000`);
    assert.equal(unknownRes.status, 404, "the shared IP bucket is not this request's bucket");
  });
});

test("error logger redacts ?token= query values (raw token never reaches the log)", async () => {
  const logs: string[] = [];
  await withServer(
    async (f) => {
      const victim = f.db as unknown as { lookupToken: () => never };
      victim.lookupToken = () => {
        throw new Error("boom");
      };
      const res = await get(`${f.publicUrl}/api/person?token=super-secret-token&x=1`);
      assert.equal(res.status, 500);
      const joined = logs.join("\n");
      assert.ok(joined.includes("token=[redacted]"), `expected redacted token, got: ${joined}`);
      assert.ok(!joined.includes("super-secret-token"), "raw token must not appear in logs");
      assert.ok(joined.includes("x=1"), "non-secret query params survive");
    },
    { log: (line) => logs.push(line) },
  );
});

test("unknown take ids fall back to the shared ip bucket (spam → 429) and never grow the limiter map", async () => {
  await withServer(async (f) => {
    let notFound = 0;
    let limited = 0;
    for (let i = 0; i < 61; i++) {
      // Include a malformed percent-encoding to prove decode fallback never throws.
      const id = i === 0 ? "bad%E0%A4%A" : `unknownTake00000${String(i).padStart(2, "0")}`;
      const res = await get(`${f.publicUrl}/api/takes/${id}`);
      if (res.status === 404) notFound++;
      else if (res.status === 429) limited++;
      else assert.fail(`unexpected status ${res.status} for ${id}`);
    }
    assert.equal(notFound, 60, "unknown takes 404 until the shared ip bucket fills");
    assert.equal(limited, 1, "unknown-take spam hits the shared ip bucket and 429s");
    assert.equal(f.limiter.size(), 1, "unknown-id spam mints no per-id limiter buckets");
  });
});

test("percent-encoded variants of a KNOWN take id share one canonical take bucket", async () => {
  await withServer(async (f) => {
    seedTake(f.dir, {
      id: "takeCanon0000001",
      personId: f.person.id,
      status: "saved",
      startedAt: "2026-12-13T10:00:00.000Z",
    });
    // Three spellings of the same id: raw + two valid percent-encoding variants.
    const paths = [
      "/api/takes/takeCanon0000001",
      "/api/takes/takeC%61non0000001",
      "/api/takes/takeCanon%30%30%30%30%30%30%31",
    ];
    let limited = 0;
    for (let i = 0; i < 61; i++) {
      const res = await get(`${f.publicUrl}${paths[i % paths.length]}`);
      if (res.status === 429) limited++;
    }
    assert.equal(limited, 1, "all encoding variants must drain ONE canonical take bucket");
    assert.equal(f.limiter.size(), 1, "encoding variants collapse into one limiter key");
  });
});

test("error logger redacts /r/<token> path tokens as well as ?token=", async () => {
  const logs: string[] = [];
  await withServer(
    async (f) => {
      const victim = f.db as unknown as { lookupToken: () => never };
      victim.lookupToken = () => {
        throw new Error("boom");
      };
      const res = await get(`${f.publicUrl}/r/${f.token}?x=1`);
      assert.equal(res.status, 500);
      const joined = logs.join("\n");
      assert.ok(joined.includes("/r/[redacted]?x=1"), `expected redacted path, got: ${joined}`);
      assert.ok(!joined.includes(f.token), "raw path token must not appear in logs");
    },
    { log: (line) => logs.push(line) },
  );
});

test("error logger redacts absolute-form /r/<token> request targets", async () => {
  const logs: string[] = [];
  await withServer(
    async (f) => {
      const victim = f.db as unknown as { lookupToken: () => never };
      victim.lookupToken = () => {
        throw new Error("boom");
      };
      const absoluteTarget = `http://example.test/r/${f.token}?x=1`;
      const status = await new Promise<number>((resolveStatus, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: Number(new URL(f.publicUrl).port),
            path: absoluteTarget,
            method: "GET",
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 500);
      const joined = logs.join("\n");
      assert.ok(
        joined.includes("http://example.test/r/[redacted]?x=1"),
        `expected absolute-form redaction, got: ${joined}`,
      );
      assert.ok(!joined.includes(f.token), "raw token must not appear in logs");
    },
    { log: (line) => logs.push(line) },
  );
});

test("statics serve from web/ with Content-Type by extension; missing files 404", async () => {
  await withServer(async (f) => {
    const page = await get(`${f.publicUrl}/index.html`);
    assert.equal(page.status, 200);
    assert.match(page.contentType ?? "", /^text\/html/);
    assert.equal(page.cacheControl, null);
    assert.ok(page.body.includes("Family Stories"));

    const missing = await get(`${f.publicUrl}/no-such-file.js`);
    assert.equal(missing.status, 404);

    // %2e%2e stays encoded — no path traversal out of web/
    const traversal = await get(`${f.publicUrl}/%2e%2e/package.json`);
    assert.equal(traversal.status, 404);
  });
});

test("the recorder page's script serves as JavaScript (Task 2's carry-forward)", async () => {
  await withServer(async (f) => {
    // the page shell actually references the script
    const page = await get(`${f.publicUrl}/r/${f.token}`);
    assert.ok(page.body.includes('src="/recorder.js"'), "the page must reference /recorder.js");

    // …and the script serves with a real Content-Type — a mis-typed .js
    // would break the page silently
    const js = await get(`${f.publicUrl}/recorder.js`);
    assert.equal(js.status, 200);
    assert.match(js.contentType ?? "", /^text\/javascript/);
    // statics never carry cache headers (the /api/ no-store contract)
    assert.equal(js.cacheControl, null);
    assert.ok(js.body.length > 0);
  });
});

test("the admin server 404s everything until Task 12 replaces it", async () => {
  await withServer(async (f) => {
    for (const path of ["/", "/api/people", "/anything/at/all"]) {
      const res = await get(`${f.adminUrl}${path}`);
      assert.equal(res.status, 404, `expected 404 for ${path}`);
    }
  });
});

test("no response ever leaks internal identifiers like lookupToken", async () => {
  await withServer(async (f) => {
    const paths = [
      `/r/${f.token}`,
      "/r/no-such-slug-000000000000",
      `/api/person?token=${f.token}`,
      "/api/person?token=bad-token-000000000",
      "/api/health",
      "/no-such.js",
    ];
    for (const path of paths) {
      const res = await get(`${f.publicUrl}${path}`);
      assert.ok(!res.body.includes("lookupToken"), `${path} leaked an internal identifier`);
    }
  });
});

test("takes survive a db close/reopen — the takes migration is additive and idempotent", async () => {
  const env = makeEnv();
  try {
    seedTake(env.dir, {
      id: "kept",
      personId: env.person.id,
      status: "saved",
      startedAt: "2026-12-05T10:00:00.000Z",
      watchUrl: "https://drive.example/kept",
    });
    env.db.close();

    const reopened = openDb(join(env.dir, "test.db"), "http://localhost:9999");
    const servers = await startServers(reopened, env.dir);
    try {
      const res = await get(`${servers.publicUrl}/api/person?token=${env.token}`);
      assert.equal(res.status, 200);
      const data = JSON.parse(res.body) as { history: { id: string }[] };
      assert.deepEqual(data.history.map((t) => t.id), ["kept"]);
    } finally {
      shutdownServer(servers.publicServer);
      shutdownServer(servers.adminServer);
      reopened.close();
    }
  } finally {
    env.db.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test("rate limiter max-entries belt evicts the oldest key instead of growing without bound", () => {
  const limiter = new RateLimiter(60, 60_000, 2);
  assert.equal(limiter.allow("a"), true);
  assert.equal(limiter.allow("b"), true);
  assert.equal(limiter.allow("c"), true);
  assert.equal(limiter.size(), 2, "the belt caps live keys at maxKeys");
  // The newest key is still usable; the newest keys are retained.
  assert.equal(limiter.allow("c"), true);
});
