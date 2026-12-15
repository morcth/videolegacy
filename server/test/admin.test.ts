import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import type { Server } from "node:http";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import type { Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { Db, Person } from "../src/db.js";
import { createHttpServer } from "../src/http.js";
import { createIdentity } from "../src/identity.js";
import { STUCK_PIPELINE_MS } from "../src/pipeline.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ADMIN_TOKEN = "test-admin-token";
const BASE_URL = "http://localhost:9999";
const DELETE_REQUEST_COPY =
  "Josh will take care of it. Nothing is deleted by this page.";
const TOO_MANY_BODY = "Too many requests right now — please wait a minute.";

interface FakeNotify {
  pings: string[];
  digestCalls: number;
  digestForceArgs: Array<{ force?: boolean } | undefined>;
  failPing?: boolean;
  pingTelegram(text: string): Promise<void>;
  sendDigest(opts?: { force?: boolean }): Promise<{ sent: true } | { sent: false; reason: string }>;
}

function makeNotify(): FakeNotify {
  const n: FakeNotify = {
    pings: [],
    digestCalls: 0,
    digestForceArgs: [],
    async pingTelegram(text: string) {
      n.pings.push(text);
      if (n.failPing === true) {
        throw new Error("telegram down");
      }
    },
    async sendDigest(opts?: { force?: boolean }) {
      n.digestCalls += 1;
      n.digestForceArgs.push(opts);
      return { sent: true };
    },
  };
  return n;
}

interface Fixture {
  db: Db;
  dir: string;
  dbPath: string;
  cfg: Config;
  person: Person;
  token: string;
  notify: FakeNotify;
  publicUrl: string;
  adminUrl: string;
  servers: { publicServer: Server; adminServer: Server; ingest: unknown };
}

interface StartOpts {
  adminToken?: string;
  linkKey?: string;
  /** When set, the seeded link is issued under this key, then the db is reopened with `linkKey`. */
  issueLinkKey?: string;
  notify?: FakeNotify;
  cfg?: Partial<Config>;
  log?: (line: string) => void;
}

/** Every test gets its own db, ports, limiter state and Telegram/digest recorder. */
async function withFixture(
  fn: (f: Fixture) => void | Promise<void>,
  opts: StartOpts = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-admin-"));
  const dbPath = join(dir, "test.db");
  // Optional third argument is the link-store key introduced by Task 12;
  // cast lets the RED run compile before the production signature grows.
  let db = (openDb as (...args: unknown[]) => Db)(
    dbPath,
    BASE_URL,
    ...(opts.issueLinkKey !== undefined
      ? [opts.issueLinkKey]
      : opts.linkKey === undefined
        ? []
        : [opts.linkKey]),
  );
  let person = db.createPerson("Mom", "mom@example.com");
  const issued = db.issueToken(person.id);
  if (opts.issueLinkKey !== undefined) {
    db.close();
    db = (openDb as (...args: unknown[]) => Db)(
      dbPath,
      BASE_URL,
      ...(opts.linkKey === undefined ? [] : [opts.linkKey]),
    );
    person = db.getPerson(person.id) ?? person;
  }
  const token = issued.url.slice(issued.url.lastIndexOf("/") + 1);
  const cfg: Config = {
    ...loadConfig({ ADMIN_TOKEN: opts.adminToken ?? ADMIN_TOKEN }),
    dbPath,
    dataDir: dir,
    ...(opts.cfg ?? {}),
  };
  const notify = opts.notify ?? makeNotify();
  const servers = createHttpServer({
    db,
    cfg,
    dataDir: dir,
    notify,
    ...(opts.log === undefined ? {} : { log: opts.log }),
  } as unknown as Parameters<typeof createHttpServer>[0]);
  try {
    const publicPort = await listenOnEphemeral(servers.publicServer);
    const adminPort = await listenOnEphemeral(servers.adminServer);
    await fn({
      db,
      dir,
      dbPath,
      cfg,
      person,
      token,
      notify,
      publicUrl: `http://127.0.0.1:${publicPort}`,
      adminUrl: `http://127.0.0.1:${adminPort}`,
      servers,
    });
  } finally {
    shutdownServer(servers.publicServer);
    shutdownServer(servers.adminServer);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function listenOnEphemeral(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

function shutdownServer(server: Server): void {
  server.close();
  server.closeAllConnections();
}

interface Reply {
  status: number;
  body: string;
  contentType: string | null;
  json(): unknown;
}

async function call(
  url: string,
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token !== undefined) {
    headers["x-admin-token"] = opts.token;
  }
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { method: opts.method ?? "GET", headers, body });
  const text = await res.text();
  return {
    status: res.status,
    body: text,
    contentType: res.headers.get("content-type"),
    json() {
      return JSON.parse(text) as unknown;
    },
  };
}

function seedTake(
  dir: string,
  take: {
    id: string;
    personId: number;
    kind?: string;
    status?: string;
    startedAt?: string;
    bytes?: number;
    watchUrl?: string | null;
  },
): void {
  const raw = new Database(join(dir, "test.db"));
  try {
    raw
      .prepare(
        `INSERT INTO takes (id, person_id, kind, status, started_at, bytes, mime, watch_url, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        take.id,
        take.personId,
        take.kind ?? "video",
        take.status ?? "saved",
        take.startedAt ?? "2026-12-13T10:00:00.000Z",
        take.bytes ?? 100,
        take.watchUrl ?? null,
        take.startedAt ?? "2026-12-13T10:00:00.000Z",
      );
  } finally {
    raw.close();
  }
}

function rawRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const raw = new Database(dbPath, { readonly: true });
  try {
    return raw.prepare(sql).all(...params) as T[];
  } finally {
    raw.close();
  }
}

// ---------------------------------------------------------------------------
// Public delete-request route (take-id bearer model)
// ---------------------------------------------------------------------------

test("delete request: row recorded, Telegram payload names the person + take id, exact confirmation copy", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, { id: "takeDelete000001", personId: f.person.id, status: "saved" });

    const res = await call(
      `${f.publicUrl}/api/takes/takeDelete000001/delete-request`,
      { method: "POST" },
    );

    assert.equal(res.status, 200);
    assert.equal(res.body, DELETE_REQUEST_COPY);
    assert.equal(res.contentType, "text/plain; charset=utf-8");

    const rows = rawRows<{
      person_id: number;
      take_id: string;
      requested_at: string;
      status: string;
    }>(f.dbPath, "SELECT person_id, take_id, requested_at, status FROM delete_requests");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].person_id, f.person.id);
    assert.equal(rows[0].take_id, "takeDelete000001");
    assert.equal(rows[0].status, "open");
    assert.ok(Number.isFinite(Date.parse(rows[0].requested_at)), "requested_at is an ISO timestamp");

    assert.equal(f.notify.pings.length, 1);
    assert.ok(f.notify.pings[0].includes("Mom"), `payload must include the person: ${f.notify.pings[0]}`);
    assert.ok(
      f.notify.pings[0].includes("takeDelete000001"),
      `payload must include the take id: ${f.notify.pings[0]}`,
    );
  });
});

test("delete request: unknown take gets the indistinguishable plain 404; no row and no ping", async () => {
  await withFixture(async (f) => {
    const unknownDelete = await call(
      `${f.publicUrl}/api/takes/no-such-take/delete-request`,
      { method: "POST" },
    );
    const unknownStatus = await call(`${f.publicUrl}/api/takes/no-such-take`);
    assert.equal(unknownDelete.status, 404);
    assert.equal(unknownDelete.body, unknownStatus.body);
    assert.equal(unknownDelete.contentType, unknownStatus.contentType);
    assert.equal(f.notify.pings.length, 0);
    assert.equal(
      rawRows(f.dbPath, "SELECT id FROM delete_requests").length,
      0,
      "unknown take must not record a row",
    );
  });
});

test("delete request: a finalized take still records; a second tap is idempotent (one open row, one ping)", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, {
      id: "takeFinal0000001",
      personId: f.person.id,
      status: "failed",
    });

    const first = await call(
      `${f.publicUrl}/api/takes/takeFinal0000001/delete-request`,
      { method: "POST" },
    );
    const second = await call(
      `${f.publicUrl}/api/takes/takeFinal0000001/delete-request`,
      { method: "POST" },
    );
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body, DELETE_REQUEST_COPY);
    assert.equal(second.body, DELETE_REQUEST_COPY);

    const rows = rawRows<{ status: string; take_id: string }>(
      f.dbPath,
      "SELECT status, take_id FROM delete_requests WHERE take_id = ?",
      "takeFinal0000001",
    );
    assert.equal(rows.length, 1, "a second tap must not duplicate the open request");
    assert.equal(rows[0].status, "open");
    assert.equal(f.notify.pings.length, 1, "a duplicate tap must not re-ping Telegram");
  });
});

test("recordDeleteRequest translates a unique-constraint race into the idempotent created:false path", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, { id: "takeRace00000001", personId: f.person.id, status: "saved" });
    const first = f.db.recordDeleteRequest(
      "takeRace00000001",
      f.person.id,
      "2026-12-13T00:00:00.000Z",
    );
    assert.equal(first.created, true);

    // Simulate the check-then-insert race the partial unique index exists to
    // guard: the SELECT misses the row another writer committed, so the
    // INSERT hits idx_delete_requests_one_open. The catch must re-read and
    // return the existing row with created:false instead of throwing/500ing.
    const holder = f.db as unknown as {
      stmt: { getOpenDeleteRequestByTake: { get: (...args: unknown[]) => unknown } };
    };
    const statement = holder.stmt.getOpenDeleteRequestByTake;
    const originalGet = statement.get.bind(statement);
    let calls = 0;
    statement.get = (...args: unknown[]) => {
      calls += 1;
      if (calls === 1) {
        return undefined;
      }
      return originalGet(...args);
    };
    try {
      const second = f.db.recordDeleteRequest(
        "takeRace00000001",
        f.person.id,
        "2026-12-13T00:01:00.000Z",
      );
      assert.deepEqual(second, { id: first.id, created: false });
    } finally {
      statement.get = originalGet;
    }
    const rows = rawRows<{ id: number }>(
      f.dbPath,
      "SELECT id FROM delete_requests WHERE take_id = ?",
      "takeRace00000001",
    );
    assert.equal(rows.length, 1);
  });
});

test("delete request: a handled request is reopened by a later tap (new open row, new ping)", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, { id: "takeReopen000001", personId: f.person.id, status: "saved" });
    const first = await call(
      `${f.publicUrl}/api/takes/takeReopen000001/delete-request`,
      { method: "POST" },
    );
    assert.equal(first.status, 200);
    const requests = (await call(`${f.adminUrl}/api/delete-requests`, { token: ADMIN_TOKEN })).json() as {
      requests: Array<{ id: number; status: string }>;
    };
    const handled = await call(
      `${f.adminUrl}/api/delete-requests/${requests.requests[0].id}/handled`,
      { method: "POST", token: ADMIN_TOKEN },
    );
    assert.equal(handled.status, 200);

    const second = await call(
      `${f.publicUrl}/api/takes/takeReopen000001/delete-request`,
      { method: "POST" },
    );
    assert.equal(second.status, 200);
    assert.equal(second.body, DELETE_REQUEST_COPY);
    const rows = rawRows<{ status: string }>(
      f.dbPath,
      "SELECT status FROM delete_requests WHERE take_id = ? ORDER BY id",
      "takeReopen000001",
    );
    assert.deepEqual(
      rows.map((r) => r.status),
      ["handled", "open"],
      "handled no longer satisfies WHERE status = 'open', so the later tap opens a fresh row",
    );
    assert.equal(f.notify.pings.length, 2, "a fresh request pings again");
  });
});

test("delete-request confirmation never waits on a hanging Telegram ping (fire-and-forget)", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, { id: "takePingHang0001", personId: f.person.id, status: "saved" });
    f.notify.pingTelegram = () => new Promise<void>(() => {});
    const started = Date.now();
    const res = await call(
      `${f.publicUrl}/api/takes/takePingHang0001/delete-request`,
      { method: "POST" },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body, DELETE_REQUEST_COPY);
    assert.ok(Date.now() - started < 1_000, "response must not await Telegram");
    assert.equal(
      rawRows(f.dbPath, "SELECT id FROM delete_requests WHERE take_id = ?", "takePingHang0001").length,
      1,
    );
  });
});

test("delete request: a Telegram failure still records the row and answers with the confirmation copy", async () => {
  await withFixture(async (f) => {
    f.notify.failPing = true;
    seedTake(f.dir, { id: "takePingFail0001", personId: f.person.id, status: "saved" });
    const res = await call(
      `${f.publicUrl}/api/takes/takePingFail0001/delete-request`,
      { method: "POST" },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body, DELETE_REQUEST_COPY);
    assert.equal(
      rawRows(f.dbPath, "SELECT id FROM delete_requests WHERE take_id = ?", "takePingFail0001").length,
      1,
    );
  });
});

test("delete request rides its take-scoped rate bucket (61st request → 429)", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, { id: "takeRate0000001", personId: f.person.id, status: "saved" });
    let last = null as Reply | null;
    for (let i = 0; i < 61; i++) {
      last = await call(`${f.publicUrl}/api/takes/takeRate0000001/delete-request`, {
        method: "POST",
      });
    }
    assert.ok(last !== null);
    assert.equal(last.status, 429);
    assert.equal(last.body, TOO_MANY_BODY);
  });
});

// ---------------------------------------------------------------------------
// The no-delete guarantee (grep-level pin)
// ---------------------------------------------------------------------------

test("NO-DELETE GUARANTEE: server/src exports no take-deletion function and has no DELETE FROM takes path", () => {
  const srcDir = join(repoRoot, "server/src");
  for (const file of readdirSync(srcDir)) {
    if (!file.endsWith(".ts")) continue;
    const src = readFileSync(join(srcDir, file), "utf8");
    assert.ok(
      !/(delete|remove)(Take|Takes)/i.test(src),
      `${file} mentions a take-deletion symbol`,
    );
    assert.ok(
      !/DELETE\s+FROM\s+takes\b/i.test(src),
      `${file} contains DELETE FROM takes SQL`,
    );
    assert.ok(
      !/DROP\s+TABLE\s+(IF\s+EXISTS\s+)?takes\b/i.test(src),
      `${file} contains DROP TABLE takes SQL`,
    );
    assert.ok(
      !/\.add\(\s*["']DELETE["']/.test(src),
      `${file} registers an HTTP DELETE route`,
    );
  }
  const probeDb = openDb(":memory:");
  try {
    const dbProto = Object.getOwnPropertyNames(Object.getPrototypeOf(probeDb)).filter((name) =>
      /(delete|remove).*take/i.test(name),
    );
    assert.deepEqual(dbProto, [], "Db must expose no take-deletion method");
  } finally {
    probeDb.close();
  }
});

// ---------------------------------------------------------------------------
// Admin server: auth trust model
// ---------------------------------------------------------------------------

test("admin auth: missing or wrong token → 404 (not 401) on every path, identical to an unknown route; empty ADMIN_TOKEN refuses everything", async () => {
  await withFixture(async (f) => {
    const wrong = await call(`${f.adminUrl}/api/people`, { token: "wrong-token" });
    const missing = await call(`${f.adminUrl}/api/people`);
    const unknown = await call(`${f.adminUrl}/no-such-admin-route`, { token: ADMIN_TOKEN });
    assert.equal(wrong.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(wrong.status, 404, "must not advertise with a 401");
    assert.equal(wrong.body, unknown.body);
    assert.equal(missing.body, unknown.body);
    assert.equal(wrong.contentType, unknown.contentType);

    for (const path of ["/", "/api/people", "/api/tunables"]) {
      const res = await call(`${f.adminUrl}${path}`);
      assert.equal(res.status, 404, `${path} must 404 without a token`);
      const withWrong = await call(`${f.adminUrl}${path}`, { token: "nope" });
      assert.equal(withWrong.status, 404, `${path} must 404 with a wrong token`);
      assert.equal(withWrong.body, unknown.body);
    }
  });

  await withFixture(
    async (f) => {
      const res = await call(`${f.adminUrl}/api/people`, { token: ADMIN_TOKEN });
      assert.equal(res.status, 404, "empty ADMIN_TOKEN refuses every request");
      const page = await call(`${f.adminUrl}/`, { token: ADMIN_TOKEN });
      assert.equal(page.status, 404);
    },
    { adminToken: "" },
  );
});

test("admin error logger redacts ?token= (belt for the header-auth admin server)", async () => {
  const logs: string[] = [];
  await withFixture(
    async (f) => {
      (f.db as unknown as { listPeople: () => never }).listPeople = () => {
        throw new Error("boom");
      };
      const res = await call(`${f.adminUrl}/api/people?token=raw-admin-secret`, {
        token: ADMIN_TOKEN,
      });
      assert.equal(res.status, 500);
      const joined = logs.join("\n");
      assert.ok(joined.includes("token=[redacted]"), `expected redacted admin log, got: ${joined}`);
      assert.ok(!joined.includes("raw-admin-secret"), "raw token must not appear in admin logs");
    },
    { log: (line) => logs.push(line) },
  );
});

test("admin digest-resend failure logs through the injected log sink", async () => {
  const logs: string[] = [];
  await withFixture(
    async (f) => {
      f.notify.sendDigest = async () => {
        throw new Error("smtp down");
      };
      const res = await call(`${f.adminUrl}/api/digest/resend`, {
        method: "POST",
        token: ADMIN_TOKEN,
      });
      assert.equal(res.status, 500);
      assert.ok(
        logs.some((line) => line.includes("admin digest resend failed: smtp down")),
        `expected injected log to receive the failure line, got: ${JSON.stringify(logs)}`,
      );
    },
    { log: (line) => logs.push(line) },
  );
});

test("admin page: correct token serves string-built HTML (no framework, no credential in the page)", async () => {
  await withFixture(async (f) => {
    const res = await call(`${f.adminUrl}/`, { token: ADMIN_TOKEN });
    assert.equal(res.status, 200);
    assert.match(res.contentType ?? "", /^text\/html/);
    assert.match(res.body, /Family Stories/i);
    assert.ok(!res.body.includes(ADMIN_TOKEN), "the admin token must never be embedded in the page");
    assert.ok(res.body.includes("x-admin-token"), "the page sends the header via an operator-entered token");
    for (const section of ["People", "Takes", "Staging", "Recovery", "Delete requests", "Tunables", "Digest"]) {
      assert.ok(res.body.toLowerCase().includes(section.toLowerCase()), `admin page lacks ${section}`);
    }
    // Distinct revoke-only control next to the existing Revoke & reissue
    assert.match(res.body, /data-revoke="' \+ esc\(p\.id\) \+ '">Revoke<\/button>/);
    assert.ok(res.body.includes("Revoke &amp; reissue"), "Revoke & reissue stays distinct");
    assert.ok(
      res.body.includes("Send now (bypasses today's marker)"),
      "digest button copy matches its force semantics",
    );
  });
});

// ---------------------------------------------------------------------------
// Admin API: people, links, email
// ---------------------------------------------------------------------------

test("admin people: list shows the roster; add person returns a working /r/ URL", async () => {
  await withFixture(async (f) => {
    const list = await call(`${f.adminUrl}/api/people`, { token: ADMIN_TOKEN });
    assert.equal(list.status, 200);
    const people = (list.json() as { people: Array<{ id: number; name: string; email?: string | null }> })
      .people;
    assert.ok(people.some((p) => p.id === f.person.id && p.name === "Mom"));

    const added = await call(`${f.adminUrl}/api/people`, {
      method: "POST",
      token: ADMIN_TOKEN,
      body: { name: "Grandma", email: "grandma@example.com" },
    });
    assert.equal(added.status, 201);
    const payload = added.json() as { url: string; person: { id: number; name: string } };
    assert.ok(payload.url.startsWith(`${BASE_URL}/r/`), `unexpected link: ${payload.url}`);
    const newToken = payload.url.slice(payload.url.lastIndexOf("/") + 1);
    assert.equal(payload.person.name, "Grandma");
    const stored = f.db.lookupToken(newToken);
    assert.ok(stored !== null && "person" in stored && stored.person.name === "Grandma");
    const page = await call(`${f.publicUrl}/r/${newToken}`);
    assert.equal(page.status, 200);
  });
});

test("admin add person rejects unsafe path-segment names honestly", async () => {
  await withFixture(async (f) => {
    const before = (await call(`${f.adminUrl}/api/people`, { token: ADMIN_TOKEN })).json() as {
      people: unknown[];
    };
    for (const name of [
      "../evil",
      "a/b",
      "a\\b",
      "..",
      ".",
      ".hidden",
      "trailing.",
      "bad\u0000name",
      "bad\nname",
      "bad\tname",
    ]) {
      const res = await call(`${f.adminUrl}/api/people`, {
        method: "POST",
        token: ADMIN_TOKEN,
        body: { name },
      });
      assert.equal(res.status, 400, `expected unsafe name ${JSON.stringify(name)} to be rejected`);
      const payload = res.json() as { error?: string };
      assert.match(
        payload.error ?? "",
        /name.*(slash|dot|control)|slash|dot|control/i,
        `honest error copy expected, got: ${JSON.stringify(payload)}`,
      );
    }
    const after = (await call(`${f.adminUrl}/api/people`, { token: ADMIN_TOKEN })).json() as {
      people: unknown[];
    };
    assert.equal(after.people.length, before.people.length, "no rejected person was written");
  });
});

test("admin record email updates the person row", async () => {
  await withFixture(async (f) => {
    const res = await call(`${f.adminUrl}/api/people/${f.person.id}/email`, {
      method: "PUT",
      token: ADMIN_TOKEN,
      body: { email: "new-mom@example.com" },
    });
    assert.equal(res.status, 200);
    assert.equal(f.db.getPerson(f.person.id)?.email, "new-mom@example.com");
  });
});

test("admin email validation accepts pragmatic shapes and rejects malformed ones without writing", async () => {
  await withFixture(async (f) => {
    for (const good of ["mom@example.com", "a.b+tag@sub.example.co.uk"]) {
      const res = await call(`${f.adminUrl}/api/people/${f.person.id}/email`, {
        method: "PUT",
        token: ADMIN_TOKEN,
        body: { email: good },
      });
      assert.equal(res.status, 200, `expected ${good} to be accepted`);
      assert.equal(f.db.getPerson(f.person.id)?.email, good);
    }
    const before = f.db.getPerson(f.person.id)?.email;
    for (const bad of [
      "",
      "nope",
      "@example.com",
      "mom@",
      "mom@example",
      "a@b@c.com",
      "mom @example.com",
      "mom@.example.com",
    ]) {
      const res = await call(`${f.adminUrl}/api/people/${f.person.id}/email`, {
        method: "PUT",
        token: ADMIN_TOKEN,
        body: { email: bad },
      });
      assert.equal(res.status, 400, `expected ${JSON.stringify(bad)} to be rejected`);
      assert.match(
        (res.json() as { error: string }).error,
        /valid email address is required/,
      );
      assert.equal(f.db.getPerson(f.person.id)?.email, before, "rejected input must not write");
    }
    const addBad = await call(`${f.adminUrl}/api/people`, {
      method: "POST",
      token: ADMIN_TOKEN,
      body: { name: "Bad Email", email: "nope" },
    });
    assert.equal(addBad.status, 400);
  });
});

test("admin revoke/reissue rotate the token, clear devices, and set/clear the revoked-person state", async () => {
  await withFixture(
    async (f) => {
      f.db.rememberDevice(f.person.id, "device-hash-1", "2026-12-13T00:00:00.000Z");
      f.db.rememberDevice(f.person.id, "device-hash-2", "2026-12-13T00:00:00.000Z");
      assert.equal(f.db.countDevices(f.person.id), 2);

      const revoked = await call(`${f.adminUrl}/api/people/${f.person.id}/revoke`, {
        method: "POST",
        token: ADMIN_TOKEN,
      });
      assert.equal(revoked.status, 200);
      assert.equal(f.db.lookupToken(f.token), null, "the revoked link is dead");
      assert.equal(f.db.countDevices(f.person.id), 0, "revoke resets the device registry");
      assert.equal(f.db.getPerson(f.person.id)?.revoked, true, "revoke sets people.revoked");
      const peopleAfterRevoke = (await call(`${f.adminUrl}/api/people`, { token: ADMIN_TOKEN }))
        .json() as { people: Array<{ id: number; revoked: boolean }> };
      assert.equal(
        peopleAfterRevoke.people.find((p) => p.id === f.person.id)?.revoked,
        true,
        "the admin people list shows the person as revoked",
      );
      const resendRevoked = await call(
        `${f.adminUrl}/api/people/${f.person.id}/resend-link`,
        { method: "POST", token: ADMIN_TOKEN },
      );
      assert.equal(resendRevoked.status, 409);
      assert.match((resendRevoked.json() as { error: string }).error, /revoked/i);

      f.db.rememberDevice(f.person.id, "device-hash-3", "2026-12-13T00:00:00.000Z");
      const reissued = await call(`${f.adminUrl}/api/people/${f.person.id}/reissue`, {
        method: "POST",
        token: ADMIN_TOKEN,
      });
      assert.equal(reissued.status, 200);
      const url = (reissued.json() as { url: string }).url;
      assert.ok(url.startsWith(`${BASE_URL}/r/`));
      assert.notEqual(url.slice(url.lastIndexOf("/") + 1), f.token);
      assert.equal(f.db.countDevices(f.person.id), 0, "reissue rotation resets the device registry");
      const newToken = url.slice(url.lastIndexOf("/") + 1);
      const resolved = f.db.lookupToken(newToken);
      assert.ok(resolved !== null && "person" in resolved && resolved.person.id === f.person.id);
      assert.equal(f.db.lookupToken(f.token), null);
      assert.equal(f.db.getPerson(f.person.id)?.revoked, false, "reissue clears people.revoked");
      const peopleAfterReissue = (await call(`${f.adminUrl}/api/people`, { token: ADMIN_TOKEN }))
        .json() as { people: Array<{ id: number; revoked: boolean }> };
      assert.equal(
        peopleAfterReissue.people.find((p) => p.id === f.person.id)?.revoked,
        false,
      );
      const resendAfterReissue = await call(
        `${f.adminUrl}/api/people/${f.person.id}/resend-link`,
        { method: "POST", token: ADMIN_TOKEN },
      );
      assert.equal(resendAfterReissue.status, 200);
      assert.equal((resendAfterReissue.json() as { url: string }).url, url);
    },
    { linkKey: ADMIN_TOKEN },
  );
});

test("admin re-send link returns the CURRENT token without rotating or clearing devices, and the raw token is not in the db file", async () => {
  await withFixture(
    async (f) => {
      const added = await call(`${f.adminUrl}/api/people`, {
        method: "POST",
        token: ADMIN_TOKEN,
        body: { name: "Grandpa" },
      });
      assert.equal(added.status, 201);
      const { url, person } = added.json() as { url: string; person: { id: number } };
      f.db.rememberDevice(person.id, "grandpa-device-hash", "2026-12-13T00:00:00.000Z");

      const resent = await call(`${f.adminUrl}/api/people/${person.id}/resend-link`, {
        method: "POST",
        token: ADMIN_TOKEN,
      });
      assert.equal(resent.status, 200);
      assert.equal((resent.json() as { url: string }).url, url, "re-send returns the same current link");
      assert.equal(f.db.countDevices(person.id), 1, "re-send does not reset remembered devices");
      const rawToken = url.slice(url.lastIndexOf("/") + 1);
      assert.ok(f.db.lookupToken(rawToken) !== null, "the old link is still the live link");

      // The secret is stored encrypted (never plaintext) in the database file.
      f.db.close();
      const bytes = readFileSync(f.dbPath);
      const tail = rawToken.slice(rawToken.lastIndexOf("-") + 1);
      assert.ok(!bytes.includes(rawToken), "the raw token must not appear in the db file");
      assert.ok(!bytes.includes(tail), "the raw tail must not appear in the db file");
    },
    { linkKey: ADMIN_TOKEN },
  );
});

test("admin re-send link honestly refuses when the stored link cannot be recovered (no active token or no key)", async () => {
  await withFixture(
    async (f) => {
      // This fixture opened the db without a link key: the current link was
      // never recoverable, so re-send must NOT rotate — it answers 409.
      const res = await call(`${f.adminUrl}/api/people/${f.person.id}/resend-link`, {
        method: "POST",
        token: ADMIN_TOKEN,
      });
      assert.equal(res.status, 409);
      assert.equal(f.db.lookupToken(f.token) !== null, true, "re-send must not rotate on failure");
    },
    { linkKey: undefined },
  );

  await withFixture(
    async (f) => {
      f.db.revokeToken(f.person.id);
      const res = await call(`${f.adminUrl}/api/people/${f.person.id}/resend-link`, {
        method: "POST",
        token: ADMIN_TOKEN,
      });
      assert.equal(res.status, 409, "no active token → nothing to re-send");
    },
    { linkKey: ADMIN_TOKEN },
  );
});

test("admin re-send link with a changed ADMIN_TOKEN (GCM tag failure) → 409 without rotating or clearing devices", async () => {
  await withFixture(
    async (f) => {
      f.db.rememberDevice(f.person.id, "remembered-hash", "2026-12-13T00:00:00.000Z");
      const res = await call(`${f.adminUrl}/api/people/${f.person.id}/resend-link`, {
        method: "POST",
        token: "new-admin-token",
      });
      assert.equal(res.status, 409);
      assert.match((res.json() as { error: string }).error, /can't be recovered/i);
      const still = f.db.lookupToken(f.token);
      assert.ok(still !== null && "person" in still && still.person.id === f.person.id);
      assert.equal(f.db.countDevices(f.person.id), 1, "failed decrypt must not clear remembered devices");
    },
    {
      adminToken: "new-admin-token",
      linkKey: "new-admin-token",
      issueLinkKey: "old-admin-token",
    },
  );
});

// ---------------------------------------------------------------------------
// Admin API: takes, staging, delete requests, recovery attempts, digest
// ---------------------------------------------------------------------------

test("admin lists takes with statuses and staging (only stuck pipeline takes past STUCK_PIPELINE_MS)", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, {
      id: "takeSaved0000001",
      personId: f.person.id,
      status: "saved",
      startedAt: "2026-12-12T10:00:00.000Z",
    });
    seedTake(f.dir, {
      id: "takeFailed000001",
      personId: f.person.id,
      status: "failed",
      startedAt: "2026-12-12T11:00:00.000Z",
    });
    const now = Date.now();
    const old = new Date(now - STUCK_PIPELINE_MS - 60_000).toISOString();
    const fresh = new Date(now - 60_000).toISOString();
    seedTake(f.dir, {
      id: "takeStuck0000001",
      personId: f.person.id,
      status: "uploading",
      startedAt: "2026-12-12T09:00:00.000Z",
    });
    seedTake(f.dir, {
      id: "takeFresh0000001",
      personId: f.person.id,
      status: "normalizing",
      startedAt: "2026-12-12T09:30:00.000Z",
    });
    const raw = new Database(f.dbPath);
    try {
      raw.prepare("UPDATE takes SET status_at = ? WHERE id = ?").run(old, "takeStuck0000001");
      raw.prepare("UPDATE takes SET status_at = ? WHERE id = ?").run(fresh, "takeFresh0000001");
    } finally {
      raw.close();
    }

    const takes = await call(`${f.adminUrl}/api/takes`, { token: ADMIN_TOKEN });
    assert.equal(takes.status, 200);
    const takeList = (takes.json() as {
      takes: Array<{ id: string; status: string; personName: string }>;
    }).takes;
    const byId = new Map(takeList.map((t) => [t.id, t]));
    assert.equal(byId.get("takeSaved0000001")?.status, "saved");
    assert.equal(byId.get("takeFailed000001")?.status, "failed");
    assert.equal(byId.get("takeSaved0000001")?.personName, "Mom");

    const staging = await call(`${f.adminUrl}/api/staging`, { token: ADMIN_TOKEN });
    assert.equal(staging.status, 200);
    const ids = (staging.json() as { staging: Array<{ id: string; status: string }> }).staging;
    assert.ok(ids.some((t) => t.id === "takeStuck0000001" && t.status === "uploading"));
    assert.ok(!ids.some((t) => t.id === "takeFresh0000001"), "healthy in-flight take is not stuck");
  });
});

test("admin lists delete requests and can mark one handled without deleting anything", async () => {
  await withFixture(async (f) => {
    seedTake(f.dir, { id: "takeAdmin0000001", personId: f.person.id, status: "saved" });
    const created = await call(
      `${f.publicUrl}/api/takes/takeAdmin0000001/delete-request`,
      { method: "POST" },
    );
    assert.equal(created.status, 200);

    const list = await call(`${f.adminUrl}/api/delete-requests`, { token: ADMIN_TOKEN });
    assert.equal(list.status, 200);
    const requests = (list.json() as {
      requests: Array<{ id: number; takeId: string; personName: string; status: string }>;
    }).requests;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].takeId, "takeAdmin0000001");
    assert.equal(requests[0].personName, "Mom");
    assert.equal(requests[0].status, "open");

    const handled = await call(`${f.adminUrl}/api/delete-requests/${requests[0].id}/handled`, {
      method: "POST",
      token: ADMIN_TOKEN,
    });
    assert.equal(handled.status, 200);
    const after = await call(`${f.adminUrl}/api/delete-requests`, { token: ADMIN_TOKEN });
    const updated = (after.json() as { requests: Array<{ status: string; handledAt: string | null }> })
      .requests[0];
    assert.equal(updated.status, "handled");
    assert.ok(updated.handledAt !== null);
    // The take itself is untouched — the app never deletes.
    assert.equal(f.db.getTake("takeAdmin0000001")?.status, "saved");
  });
});

test("admin lists recovery attempts with failed ones marked", async () => {
  await withFixture(async (f) => {
    const failedPerson = f.db.createPerson("Failed Recovery", "failed@example.com");
    const okPerson = f.db.createPerson("Completed Recovery", "ok@example.com");
    const pendingPerson = f.db.createPerson("Pending Recovery", "pending@example.com");
    const oldAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const nowAt = new Date().toISOString();
    f.db.recordSystemEvent("code-sent", String(failedPerson.id), oldAt);
    f.db.recordSystemEvent("code-sent", String(okPerson.id), nowAt);
    f.db.recordSystemEvent("code-completed", String(okPerson.id), nowAt);
    f.db.recordSystemEvent("code-sent", String(pendingPerson.id), nowAt);

    const res = await call(`${f.adminUrl}/api/recovery-attempts`, { token: ADMIN_TOKEN });
    assert.equal(res.status, 200);
    const attempts = (res.json() as {
      attempts: Array<{ personName: string; status: string; failed: boolean }>;
    }).attempts;
    const failed = attempts.find((a) => a.personName === "Failed Recovery");
    assert.ok(failed !== undefined);
    assert.equal(failed.failed, true);
    assert.equal(failed.status, "failed");
    const completed = attempts.find((a) => a.personName === "Completed Recovery");
    assert.ok(completed !== undefined);
    assert.equal(completed.failed, false);
    assert.equal(completed.status, "completed");
    const pending = attempts.find((a) => a.personName === "Pending Recovery");
    assert.ok(pending !== undefined);
    assert.equal(pending.failed, false);
    assert.equal(pending.status, "pending");
  });
});

test("admin resend digest: non-force reports sent:false honestly; force:true bypasses today's marker and sends", async () => {
  await withFixture(async (f) => {
    f.notify.sendDigest = async (opts) => {
      f.notify.digestForceArgs.push(opts);
      return opts?.force === true
        ? { sent: true }
        : { sent: false, reason: "already-sent-today" };
    };
    const nonForce = await call(`${f.adminUrl}/api/digest/resend`, {
      method: "POST",
      token: ADMIN_TOKEN,
    });
    assert.equal(nonForce.status, 200);
    assert.deepEqual(nonForce.json(), { sent: false, reason: "already-sent-today" });
    const forced = await call(`${f.adminUrl}/api/digest/resend`, {
      method: "POST",
      token: ADMIN_TOKEN,
      body: { force: true },
    });
    assert.equal(forced.status, 200);
    assert.deepEqual(forced.json(), { sent: true });
    assert.equal(f.notify.digestForceArgs.length, 2);
    assert.notEqual(f.notify.digestForceArgs[0]?.force, true);
    assert.equal(f.notify.digestForceArgs[1]?.force, true);
  });
});

// ---------------------------------------------------------------------------
// Admin API: runtime tunables (identity.device_wall flips the live gate)
// ---------------------------------------------------------------------------

test("tunables GET/PUT round-trip persists to the tunables table and flips identity.device_wall at gate time", async () => {
  await withFixture(async (f) => {
    assert.equal(f.cfg.identity.deviceWall, true);
    const identity = createIdentity({ db: f.db, cfg: f.cfg });
    f.db.rememberDevice(f.person.id, "some-device-hash", "2026-12-13T00:00:00.000Z");
    assert.equal(identity.deviceGate(f.person.id), "code-required");

    const initial = await call(`${f.adminUrl}/api/tunables`, { token: ADMIN_TOKEN });
    assert.equal(initial.status, 200);
    assert.equal(
      (initial.json() as { tunables: Record<string, unknown> }).tunables["identity.device_wall"],
      true,
    );

    const put = await call(`${f.adminUrl}/api/tunables`, {
      method: "PUT",
      token: ADMIN_TOKEN,
      body: { "identity.device_wall": false },
    });
    assert.equal(put.status, 200);
    assert.equal(
      (put.json() as { tunables: Record<string, unknown> }).tunables["identity.device_wall"],
      false,
    );
    const stored = rawRows<{ key: string; value: string }>(
      f.dbPath,
      "SELECT key, value FROM tunables WHERE key = ?",
      "identity.device_wall",
    );
    assert.equal(stored.length, 1);
    assert.equal(stored[0].value, "false");

    // Runtime path: the same identity instance consults the tunable per gate.
    assert.equal(identity.deviceGate(f.person.id), "grace", "wall off: no code required");

    const backOn = await call(`${f.adminUrl}/api/tunables`, {
      method: "PUT",
      token: ADMIN_TOKEN,
      body: { "identity.device_wall": true },
    });
    assert.equal(backOn.status, 200);
    assert.equal(identity.deviceGate(f.person.id), "code-required", "wall on again: code required");

    const bad = await call(`${f.adminUrl}/api/tunables`, {
      method: "PUT",
      token: ADMIN_TOKEN,
      body: { "nope.unknown": true },
    });
    assert.equal(bad.status, 400);
  });
});

test("malformed stored tunable value falls back to config in both directions", async () => {
  await withFixture(async (f) => {
    const raw = new Database(f.dbPath);
    try {
      raw
        .prepare(
          "INSERT INTO tunables (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run("identity.device_wall", "garbage");
    } finally {
      raw.close();
    }
    const identity = createIdentity({ db: f.db, cfg: f.cfg });
    f.db.rememberDevice(f.person.id, "hash-garbage", "2026-12-13T00:00:00.000Z");
    assert.equal(
      identity.deviceGate(f.person.id),
      "code-required",
      "config deviceWall=true remains the fallback",
    );
  });

  await withFixture(
    async (f) => {
      const raw = new Database(f.dbPath);
      try {
        raw
          .prepare(
            "INSERT INTO tunables (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          )
          .run("identity.device_wall", "garbage");
      } finally {
        raw.close();
      }
      const identity = createIdentity({ db: f.db, cfg: f.cfg });
      f.db.rememberDevice(f.person.id, "hash-garbage", "2026-12-13T00:00:00.000Z");
      assert.equal(
        identity.deviceGate(f.person.id),
        "grace",
        "config deviceWall=false remains the fallback",
      );
    },
    { cfg: { identity: { deviceWall: false } } },
  );
});
