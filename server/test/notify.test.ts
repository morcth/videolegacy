import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { loadConfig, type Config } from "../src/config.js";
import { openDb, type Db, type TakeRow } from "../src/db.js";
import { createIdentity } from "../src/identity.js";
import { rclone as realRclone } from "../src/drive.js";
import { STUCK_PIPELINE_MS } from "../src/pipeline.js";
import {
  ANNUAL_REMINDER_LAST_SENT_KEY,
  BACKUP_LAST_DAY_KEY,
  DIGEST_LAST_SENT_KEY,
  TELEGRAM_TIMEOUT_MS,
  createMailer,
  createNotify,
  digestSentOn,
  isDigestConfigured,
  isMondayDigestDue,
  noteDigestUnconfiguredOnce,
  recordRcloneMissingOnce,
  type FetchLike,
  type Mailer,
  type MailMessage,
} from "../src/notify.js";

/**
 * Task 11 — notify: Brevo arrival/digest/code emails through an injected
 * mailer, the Monday digest (fixture DB, fake clock), Telegram ping (URL +
 * payload only — delete-requests are its ONLY allowed caller), digest
 * idempotence, and the nightly SQLite+log backup to the rclone remote.
 * No test sends real email or calls real Telegram.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DAY_MS = 24 * 60 * 60 * 1000;
/** Local Monday 2026-12-14 08:00 (the digest schedule's exact minute). */
const MONDAY_8 = new Date(2026, 11, 14, 8, 0, 0, 0).getTime();

class FakeClock {
  private t: number;
  constructor(ms: number = MONDAY_8) {
    this.t = ms;
  }
  now(): number {
    return this.t;
  }
  set(ms: number): void {
    this.t = ms;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

interface SentMail extends MailMessage {}

function testCfg(overrides: Partial<Config> = {}): Config {
  const base = loadConfig({
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_USER: "user",
    SMTP_PASS: "pass",
    SMTP_FROM: "stories@example.test",
    SMTP_TO: "josh@example.test",
    TELEGRAM_TOKEN: "TESTTOKEN",
    TELEGRAM_CHAT_ID: "4242",
  });
  return { ...base, ...overrides };
}

interface Harness {
  dir: string;
  dbPath: string;
  cfg: Config;
  db: Db;
  clock: FakeClock;
  sent: SentMail[];
  fetchCalls: Array<{ url: string; init?: Parameters<FetchLike>[1] }>;
  logs: string[];
  notify: ReturnType<typeof createNotify>;
}

async function withNotify(
  fn: (h: Harness) => void | Promise<void>,
  opts: {
    clock?: FakeClock;
    cfg?: Partial<Config>;
    mailer?: Mailer;
    rclone?: (args: string[]) => Promise<string>;
  } = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-notify-"));
  const dbPath = join(dir, "videolegacy.db");
  const cfg = testCfg({ dataDir: dir, dbPath, rcloneRemote: "test", ...opts.cfg });
  const db = openDb(dbPath, "http://localhost:9999");
  try {
    const clock = opts.clock ?? new FakeClock();
    const sent: SentMail[] = [];
    const mailer: Mailer =
      opts.mailer ??
      {
        configured: true,
        async send(message: MailMessage): Promise<void> {
          sent.push(message);
        },
      };
    const fetchCalls: Harness["fetchCalls"] = [];
    const logs: string[] = [];
    const notify = createNotify({
      db,
      cfg,
      clock,
      mailer,
      fetch: async (url, init) => {
        fetchCalls.push({ url, ...(init === undefined ? {} : { init }) });
        return { ok: true, status: 200 };
      },
      log: (line) => logs.push(line),
      ...(opts.rclone === undefined ? {} : { rclone: opts.rclone }),
    });
    await fn({ dir, dbPath, cfg, db, clock, sent, fetchCalls, logs, notify });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedTake(
  db: Db,
  personId: number,
  opts: {
    id?: string;
    kind?: string;
    status?: string;
    startedAt: string;
    duration?: number | null;
    watchUrl?: string | null;
    bytes?: number;
  },
): TakeRow {
  const id = opts.id ?? `take${Math.random().toString(36).slice(2, 12)}`;
  db.insertTake({
    id,
    personId,
    kind: opts.kind ?? "video",
    status: opts.status ?? "saved",
    startedAt: opts.startedAt,
    lastSeenAt: opts.startedAt,
    duration: opts.duration ?? null,
    watchUrl: opts.watchUrl ?? (opts.status === undefined || opts.status === "saved" ? "https://drive.example/watch" : null),
    bytes: opts.bytes ?? 100,
  });
  const stored = db.getTake(id);
  assert.ok(stored !== undefined);
  return stored;
}

/** Raw SQL against the fixture's file (the identity/db test seeding idiom). */
function rawRun(dbPath: string, sql: string, ...params: unknown[]): void {
  const raw = new Database(dbPath);
  try {
    raw.prepare(sql).run(...params);
  } finally {
    raw.close();
  }
}

// ---------------------------------------------------------------------------
// Arrival email: subject/body, watch link, path, new-device line only "new"
// ---------------------------------------------------------------------------

test("arrival email: subject carries name/minutes/path, body carries watch link + path, no new-device line for known", async () => {
  await withNotify(async (h) => {
    const person = h.db.createPerson("Mom", "mom@example.com");
    const startedAt = "2026-12-13T14:20:33.000Z";
    const take = seedTake(h.db, person.id, {
      id: "takeArrival00001",
      startedAt,
      duration: 7 * 60_000,
      watchUrl: "https://drive.example/watch/arrival-1",
    });

    await h.notify.sendArrivalEmail(take, person, "known");

    assert.equal(h.sent.length, 1);
    const mail = h.sent[0];
    assert.equal(mail.to, "josh@example.test");
    assert.equal(
      mail.subject,
      "Mom recorded 7 minutes — Family Stories/Mom/2026/2026-12-13 1420 — video.mp4",
    );
    assert.ok(mail.text.includes("https://drive.example/watch/arrival-1"), "watch link in body");
    assert.ok(
      mail.text.includes("Family Stories/Mom/2026/2026-12-13 1420 — video.mp4"),
      "archive path in body",
    );
    assert.ok(!/new device|not seen before/i.test(mail.text), "known device: no new-device note");
    assert.equal(h.fetchCalls.length, 0, "arrival email never touches Telegram");
  });
});

test("arrival email: the new-device line appears ONLY when deviceSeen is \"new\" (both variants pinned)", async () => {
  await withNotify(async (h) => {
    const person = h.db.createPerson("Mom", "mom@example.com");
    const take = seedTake(h.db, person.id, {
      id: "takeArrival00002",
      startedAt: "2026-12-13T14:20:33.000Z",
      duration: 2 * 60_000,
      watchUrl: "https://drive.example/watch/arrival-2",
    });

    await h.notify.sendArrivalEmail(take, person, "new");
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /New device: this take came from a device not seen before for Mom\./);
    assert.ok(h.sent[0].text.includes("https://drive.example/watch/arrival-2"));
    assert.ok(h.sent[0].subject.includes("Family Stories/Mom/2026/2026-12-13 1420"));
  });
});

test("pipeline arrivalEmail adapter derives new/known from the Task 8 device registry first_seen window", async () => {
  await withNotify(async (h) => {
    const person = h.db.createPerson("Mom", "mom@example.com");
    const take = seedTake(h.db, person.id, {
      startedAt: "2026-12-13T14:20:33.000Z",
      duration: 3 * 60_000,
    });
    // No registry rows → known (no evidence of a new device)
    await h.notify.arrivalEmail(take, person);
    assert.ok(!/new device/i.test(h.sent[0].text));

    // A device first seen 30 days ago → known
    const oldFirst = Date.parse("2026-11-13T10:00:00.000Z");
    h.db.rememberDevice(person.id, "oldhash", iso(oldFirst));
    await h.notify.arrivalEmail(take, person);
    assert.ok(!/new device/i.test(h.sent[1].text));

    // A device registered moments before this take began → new
    const person2 = h.db.createPerson("Dad", "dad@example.com");
    const take2 = seedTake(h.db, person2.id, {
      startedAt: "2026-12-13T15:00:00.000Z",
      duration: 4 * 60_000,
    });
    h.db.rememberDevice(person2.id, "newhash", iso(Date.parse("2026-12-13T15:00:00.000Z") - 60_000));
    await h.notify.arrivalEmail(take2, person2);
    const last = h.sent[h.sent.length - 1];
    assert.match(last.text, /New device: this take came from a device not seen before for Dad\./);
  });
});

test("failure email routes through the injected mailer with the reason", async () => {
  await withNotify(async (h) => {
    const person = h.db.createPerson("Mom", "mom@example.com");
    const take = seedTake(h.db, person.id, {
      startedAt: "2026-12-13T14:20:33.000Z",
      status: "failed",
    });
    await h.notify.failureEmail(take, person, "failed-upload: drive quota exceeded");
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].to, "josh@example.test");
    assert.match(h.sent[0].subject, /Mom/);
    assert.match(h.sent[0].text, /failed-upload: drive quota exceeded/);
    assert.match(h.sent[0].text, new RegExp(take.id));
  });
});

// ---------------------------------------------------------------------------
// createMailer (nodemailer; injectable transport; never sends in tests)
// ---------------------------------------------------------------------------

test("createMailer: unconfigured empty SMTP returns a configured:false no-op; configured wires nodemailer transport options and sendMail", async () => {
  const empty = loadConfig({});
  let factoryCalled = 0;
  const noop = createMailer(empty, () => {
    factoryCalled += 1;
    return { async sendMail() {} };
  });
  assert.equal(noop.configured, false);
  await noop.send({ to: "josh@example.test", subject: "s", text: "t" });
  assert.equal(factoryCalled, 0, "no transport is constructed without SMTP config");

  const cfg = testCfg();
  let transportOpts: unknown;
  let sentMessage: unknown;
  const mailer = createMailer(cfg, (opts) => {
    transportOpts = opts;
    return {
      async sendMail(msg) {
        sentMessage = msg;
        return { accepted: ["josh@example.test"] };
      },
    };
  });
  assert.equal(mailer.configured, true);
  assert.deepEqual(transportOpts, {
    host: "smtp.example.test",
    port: 587,
    secure: false,
    auth: { user: "user", pass: "pass" },
    connectionTimeout: 10_000,
    socketTimeout: 30_000,
  });
  await mailer.send({ to: "josh@example.test", subject: "Subject", text: "Body" });
  assert.deepEqual(sentMessage, {
    from: "stories@example.test",
    to: "josh@example.test",
    subject: "Subject",
    text: "Body",
  });
});

// ---------------------------------------------------------------------------
// Task 8 sender swap: code emails route through the mailer; raw-code console
// default is no longer used in production wiring.
// ---------------------------------------------------------------------------

test("code emails route through the injected mailer; unconfigured mail skips WITHOUT logging the raw code", async () => {
  await withNotify(async (h) => {
    await h.notify.sendCodeEmail("mom@example.com", "654321");
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].to, "mom@example.com");
    assert.match(h.sent[0].subject, /Family Stories/i);
    assert.match(h.sent[0].text, /654321/);
    assert.ok(!/654321/.test(h.sent[0].subject), "subject does not expose the code");
  });

  // Unconfigured mailer: the skip log must not leak the code either.
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-notify-unconfigured-"));
  try {
    const cfg = loadConfig({ DATA_DIR: dir, DB_PATH: join(dir, "test.db") });
    const db = openDb(cfg.dbPath, "http://localhost:9999");
    const logs: string[] = [];
    try {
      const notify = createNotify({
        db,
        cfg,
        clock: new FakeClock(),
        mailer: createMailer(cfg),
        log: (line) => logs.push(line),
      });
      await notify.sendCodeEmail("mom@example.com", "999888");
      assert.ok(logs.length >= 1, "an honest skip line is logged");
      assert.ok(!logs.join("\n").includes("999888"), "the raw code must never reach the log");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production wiring (index.ts) injects the real code-email sender into identity and the identity into HTTP", () => {
  const indexSrc = readFileSync(join(repoRoot, "server/src/index.ts"), "utf8");
  assert.match(
    indexSrc,
    /createIdentity\(\s*\{[\s\S]*?sendCodeEmail:\s*(?:\([^)]*\)\s*=>\s*)?notify\.sendCodeEmail/,
    "index.ts must wire createIdentity's sendCodeEmail through notify (no raw-code default)",
  );
  assert.match(indexSrc, /createHttpServer\(\s*\{[\s\S]*?\bidentity\b/, "index.ts passes the wired identity to HTTP");
  assert.match(indexSrc, /createNotify\(/, "index.ts constructs the real notify");
  assert.match(indexSrc, /notify,\s*\n?\s*\}\)/s, "index.ts injects notify into the pipeline");
});

test("Task 8's identity records code-sent / code-completed events that the digest reports", async () => {
  await withNotify(async (h) => {
    h.db.createPerson("Mom", "mom@example.com");
    const codes: Array<{ email: string; code: string }> = [];
    const identity = createIdentity({
      db: h.db,
      cfg: h.cfg,
      clock: h.clock,
      sendCodeEmail: (email, code) => {
        codes.push({ email, code });
      },
    });
    identity.issueCode("mom@example.com");
    identity.issueCode("mom@example.com");
    assert.equal(codes.length, 2);
    const result = identity.checkCode("mom@example.com", codes[codes.length - 1].code);
    assert.ok(typeof result === "object" && result !== null, "code completed");

    await h.notify.sendDigest();
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /Recovery codes: sent 2, completed 1/);
  });
});

test("index.ts schedule: weekly reconcile runs BEFORE the digest with Task 10's options shape; nightly backup uses the rclone remote", () => {
  const indexSrc = readFileSync(join(repoRoot, "server/src/index.ts"), "utf8");
  assert.match(
    indexSrc,
    /reconcileMirror\(\{[^}]*\bdb,\s*dataDir:\s*cfg\.dataDir,\s*mirrorRoot:\s*mirrorRootFor\(cfg\.dataDir\),\s*remoteRoot:\s*`\$\{cfg\.rcloneRemote\}:`/s,
    "weekly reconcile uses mirrorRootFor(cfg.dataDir) and `${cfg.rcloneRemote}:`",
  );
  const reconcileAt = indexSrc.indexOf("await reconcileMirror(");
  const digestAt = indexSrc.indexOf("await notify.sendDigest()");
  assert.ok(reconcileAt > 0, "index.ts runs reconcileMirror");
  assert.ok(digestAt > reconcileAt, "reconcile runs before the digest (feeding its events)");
  assert.match(indexSrc, /isMondayDigestDue/);
  assert.match(indexSrc, /\.backupNightly\(\)/);
  assert.match(indexSrc, /schedulesTimer\.unref\(\)/);
});

// ---------------------------------------------------------------------------
// Weekly digest — fixture DB renders every required section.
// ---------------------------------------------------------------------------

test("digest fixture renders people, 60+ marker, stuck staging, open delete requests, codes, mirror size/drift, storage, incidents, new device", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      const mom = h.db.createPerson("Mom", "mom@example.com");
      const dad = h.db.createPerson("Dad", "dad@example.com");
      h.db.createPerson("Silent Sam", "sam@example.com");

      // Mom: 2 saved takes this week, 4 + 3 = 7 minutes, last take 1 day ago.
      const momTake1 = seedTake(h.db, mom.id, {
        id: "momTake000000001",
        startedAt: iso(MONDAY_8 - 2 * DAY_MS),
        duration: 4 * 60_000,
      });
      seedTake(h.db, mom.id, {
        id: "momTake000000002",
        startedAt: iso(MONDAY_8 - 1 * DAY_MS),
        duration: 3 * 60_000,
      });
      // Dad: last take 75 days ago → 60+ days marker.
      seedTake(h.db, dad.id, {
        id: "dadTake000000001",
        startedAt: iso(MONDAY_8 - 75 * DAY_MS),
        duration: 5 * 60_000,
      });
      // Stuck in-flight take (staged/normalizing/uploading surface): its
      // status was entered 20 minutes ago — past STUCK_PIPELINE_MS (15 min).
      seedTake(h.db, mom.id, {
        id: "stuckTake00000001",
        status: "uploading",
        startedAt: iso(MONDAY_8 - 60 * 60_000),
        duration: null,
      });
      rawRun(
        h.dbPath,
        "UPDATE takes SET status_at = ? WHERE id = ?",
        iso(MONDAY_8 - 20 * 60_000),
        "stuckTake00000001",
      );

      // New device for Mom within the week (digest new-device flag).
      h.db.rememberDevice(mom.id, "newDeviceHash", iso(MONDAY_8 - 2 * DAY_MS));
      // Old device for Dad (outside window).
      h.db.rememberDevice(dad.id, "oldDeviceHash", iso(MONDAY_8 - 40 * DAY_MS));

      // Pipeline / reconcile events this week (+ one out-of-window noise).
      const at = (hoursAgo: number) => iso(MONDAY_8 - hoursAgo * 60 * 60_000);
      h.db.recordEvent(momTake1.id, "failed-upload", "drive quota", at(5));
      h.db.recordEvent(momTake1.id, "failed-share", "link unsupported", at(4));
      h.db.recordEvent(momTake1.id, "failed-share", "link unsupported", at(3));
      h.db.recordEvent(momTake1.id, "requeued-stuck", "was uploading", at(2));
      h.db.recordEvent(momTake1.id, "requeued-retry", "previous failed-upload", at(2));
      h.db.recordEvent(
        momTake1.id,
        "mirror-missing-local",
        "Family Stories/Mom/2026/2026-12-12 0800 — video.json",
        at(1),
      );
      h.db.recordEvent(
        momTake1.id,
        "mirror-missing-remote",
        "Family Stories/Mom/2026/2026-12-12 0800 — video.mp4",
        at(1),
      );
      h.db.recordEvent(momTake1.id, "mirror-drift", "Family Stories/Mom/2026/sidecar", at(1));
      h.db.recordEvent(momTake1.id, "mirror-check-failed", "Family Stories/Mom/2026/x: EIO", at(1));
      // 30 days old: outside the weekly window, must not bump any count.
      h.db.recordEvent(momTake1.id, "failed-upload", "ancient", iso(MONDAY_8 - 30 * DAY_MS));

      // Recovery code instrumentation events (+ old out-of-window).
      h.db.recordSystemEvent("code-sent", String(mom.id), at(2));
      h.db.recordSystemEvent("code-sent", String(dad.id), at(1));
      h.db.recordSystemEvent("code-completed", String(dad.id), at(1));
      h.db.recordSystemEvent("code-sent", String(mom.id), iso(MONDAY_8 - 30 * DAY_MS));

      // A system-level incident (e.g. boot with rclone missing).
      h.db.recordSystemEvent("rclone-missing", "rclone is not available", at(6));

      // Delete requests: one open (surfaces), one handled (does not).
      rawRun(
        h.dbPath,
        `INSERT INTO delete_requests (person_id, take_id, requested_at, status)
         VALUES (?, ?, ?, 'open')`,
        mom.id,
        momTake1.id,
        at(3),
      );
      rawRun(
        h.dbPath,
        `INSERT INTO delete_requests (person_id, take_id, requested_at, status, handled_at)
         VALUES (?, ?, ?, 'handled', ?)`,
        mom.id,
        "momTake000000002",
        at(4),
        at(2),
      );

      // Mirror tree: 13 bytes total; takes tree: 5 bytes.
      const mirrorRoot = join(h.dir, "mirror");
      const mirrorFile = join(mirrorRoot, "Family Stories/Mom/2026/archive.mp4");
      mkdirSync(dirname(mirrorFile), { recursive: true });
      writeFileSync(mirrorFile, "0123456789"); // 10 bytes
      writeFileSync(join(dirname(mirrorFile), "sidecar.json"), "abc"); // 3 bytes
      mkdirSync(join(h.dir, "takes"), { recursive: true });
      writeFileSync(join(h.dir, "takes", "momTake000000001"), "12345"); // 5 bytes

      await h.notify.sendDigest();

      assert.equal(h.sent.length, 1);
      const mail = h.sent[0];
      assert.equal(mail.to, "josh@example.test");
      assert.match(mail.subject, /weekly digest/i);
      assert.ok(mail.subject.includes("2026-12-14"));
      const text = mail.text;

      // Per-person lines.
      assert.match(text, /Mom: 2 takes this week, 7 minutes/);
      assert.match(text, /Mom:[\s\S]*?last take 1 day ago/);
      assert.match(text, /Dad: 0 takes this week, 0 minutes/);
      assert.match(text, /Dad:[\s\S]*?last take 75 days ago \(60\+ days silent\)/);
      assert.match(text, /Silent Sam: 0 takes this week, 0 minutes/);
      assert.match(text, /Silent Sam:[\s\S]*?60\+ days/);
      assert.match(text, /new device seen 2026-12-12/);

      // System sections.
      assert.match(text, /Stuck staging: 1 — stuckTake00000001 \[uploading\]/);
      assert.match(text, /Open delete requests: 1 — Mom \/ momTake000000001/);
      assert.ok(
        !/momTake000000002/.test(text),
        "handled delete requests must not be reported as open",
      );
      assert.match(text, /Recovery codes: sent 2, completed 1/);
      assert.match(text, /Mirror size: 13 bytes/);
      assert.match(
        text,
        /Mirror drift this week: missing-local=1, missing-remote=1, drift=1, check-failed=1, unprobeable=0/,
      );
      assert.match(text, /mirror-missing-local momTake000000001: Family Stories\/Mom\/2026\/2026-12-12 0800 — video\.json/);
      assert.match(text, /Storage used: \d+ bytes local \(takes 5, mirror 13, database \d+\)/);

      // Incidents: failed-upload/failed-share/requeued counts, system event, tunnel row.
      assert.match(text, /failed-upload: 1/);
      assert.ok(!/failed-upload: 2/.test(text), "out-of-window event must not count");
      assert.match(text, /failed-share: 2/);
      assert.match(text, /requeued-stuck: 1/);
      assert.match(text, /requeued-retry: 1/);
      assert.match(text, /rclone-missing/);
      assert.match(text, /tunnel: external monitor — not recorded in-app/);

      // Annual reminder: never sent → included.
      assert.match(text, /Archive-account sign-in reminder:.*sign into the archive account/i);
      assert.equal(h.fetchCalls.length, 0, "digest never touches Telegram");
    },
    { clock },
  );
});

// ---------------------------------------------------------------------------
// Finding fixes — round 1.
// ---------------------------------------------------------------------------

test("digest renders Open delete requests: none when there are no open requests", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, /Open delete requests: none/);
    },
    { clock },
  );
});

test("digest Stuck staging uses STUCK_PIPELINE_MS (15 min) age: 5-min in-flight excluded, 20-min listed, boundary pinned", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      const mom = h.db.createPerson("Mom", "mom@example.com");
      const seed = (id: string, status: string, minutesAgo: number, statusAgeMs: number): void => {
        seedTake(h.db, mom.id, {
          id,
          status,
          startedAt: iso(MONDAY_8 - minutesAgo * 60_000),
          duration: null,
        });
        rawRun(
          h.dbPath,
          "UPDATE takes SET status_at = ? WHERE id = ?",
          iso(MONDAY_8 - statusAgeMs),
          id,
        );
      };
      // In flight only 5 minutes: NOT stuck.
      seed("freshFive0000001", "normalizing", 20, 5 * 60_000);
      // 20 minutes in the same status: STUCK.
      seed("staleTwenty00001", "uploading", 40, 20 * 60_000);
      // Boundary: exactly STUCK_PIPELINE_MS old is not older than the cutoff.
      seed("boundaryFresh001", "staged", 10, STUCK_PIPELINE_MS);
      // Boundary: 1 ms past STUCK_PIPELINE_MS is stuck.
      seed("boundaryStuck001", "staged", 30, STUCK_PIPELINE_MS + 1);

      await h.notify.sendDigest();
      assert.equal(h.sent.length, 1);
      const text = h.sent[0].text;
      assert.match(
        text,
        /Stuck staging: 2 — staleTwenty00001 \[uploading\], boundaryStuck001 \[staged\]/,
      );
      assert.ok(!text.includes("freshFive0000001"), "a 5-min in-flight take is not stuck");
      assert.ok(!text.includes("boundaryFresh001"), "exactly 15 min old is not older than the cutoff");
    },
    { clock },
  );
});

test("backupNightly failure records one backup-failed system event per local day; digest incidents include it", async () => {
  const day1 = new Date(2026, 11, 14, 23, 0, 0, 0).getTime();
  const day2 = new Date(2026, 11, 15, 23, 0, 0, 0).getTime();
  const clock = new FakeClock(day1);
  await withNotify(
    async (h) => {
      // First failure of the day records exactly one system event.
      await assert.rejects(() => h.notify.backupNightly(), /token expired/);
      const failedEvents = () => h.db.listSystemEvents().filter((e) => e.kind === "backup-failed");
      assert.equal(failedEvents().length, 1);
      assert.match(failedEvents()[0].detail ?? "", /token expired/);
      assert.equal(failedEvents()[0].at, iso(day1));

      // A 60s retry on the same local day does NOT duplicate the event.
      clock.advance(60_000);
      await assert.rejects(() => h.notify.backupNightly(), /token expired/);
      assert.equal(failedEvents().length, 1, "same-day retry dedupes backup-failed");

      // The digest's incidents section surfaces it.
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, /backup-failed/);
      assert.match(h.sent[0].text, /system backup-failed: 1/);

      // Next local day: a fresh failure records a fresh event.
      clock.set(day2);
      await assert.rejects(() => h.notify.backupNightly(), /token expired/);
      assert.equal(failedEvents().length, 2, "a new day records a new backup-failed event");
    },
    {
      clock,
      rclone: async () => {
        throw new Error("rclone failed: token expired");
      },
    },
  );
});

test("null-duration saved takes coalesce to the 1-minute floor in BOTH arrival email and digest", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      const mom = h.db.createPerson("Mom", "mom@example.com");
      const take = seedTake(h.db, mom.id, {
        id: "nullDurTake00001",
        startedAt: iso(MONDAY_8 - DAY_MS),
        duration: null,
      });

      await h.notify.sendArrivalEmail(take, mom, "known");
      assert.equal(h.sent.length, 1);
      assert.match(
        h.sent[0].subject,
        /^Mom recorded 1 minute — Family Stories\/Mom\/2026\//,
      );
      assert.match(h.sent[0].text, /1 minute/);

      await h.notify.sendDigest();
      assert.equal(h.sent.length, 2);
      assert.match(h.sent[1].text, /Mom: 1 take this week, 1 minute/);
    },
    { clock },
  );
});

test("unconfigured digest send skips before building (no subject log) and leaves digest + annual-reminder markers unset; a later configured call sends", async () => {
  const clock = new FakeClock(MONDAY_8);
  let configured = false;
  const sent: MailMessage[] = [];
  const mailer: Mailer = {
    get configured() {
      return configured;
    },
    async send(message: MailMessage): Promise<void> {
      sent.push(message);
    },
  };
  await withNotify(
    async (h) => {
      await h.notify.sendDigest();
      assert.equal(sent.length, 0);
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), undefined);
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), undefined);
      assert.ok(
        h.logs.some((line) => /digest mail not configured/.test(line)),
        `expected the digest fast-path skip line, got: ${h.logs.join(" | ")}`,
      );
      assert.ok(
        !h.logs.join("\n").includes("weekly digest — 2026-12-14"),
        "fast-path skip must happen before building/logging the digest subject",
      );

      // Same day, config fixed: markers are still unset, so it sends now.
      configured = true;
      await h.notify.sendDigest();
      assert.equal(sent.length, 1);
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), iso(MONDAY_8));
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), iso(MONDAY_8));
    },
    { clock, mailer },
  );
});

test("empty SMTP_TO also takes the digest fast-path skip and leaves markers unset", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 0);
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), undefined);
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), undefined);
      assert.ok(h.logs.some((line) => /digest mail not configured/.test(line)));
    },
    { clock, cfg: { smtp: { ...testCfg().smtp, to: "" } }, mailer: { configured: true, async send() { throw new Error("must not send"); } } },
  );
});

test("rejecting digest mailer.send leaves digest + annual-reminder markers unset", async () => {
  const clock = new FakeClock(MONDAY_8);
  let fail = true;
  const sent: MailMessage[] = [];
  const mailer: Mailer = {
    configured: true,
    async send(message: MailMessage): Promise<void> {
      if (fail) throw new Error("smtp down");
      sent.push(message);
    },
  };
  await withNotify(
    async (h) => {
      await assert.rejects(() => h.notify.sendDigest(), /smtp down/);
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), undefined);
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), undefined);

      fail = false;
      await h.notify.sendDigest();
      assert.equal(sent.length, 1);
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), iso(MONDAY_8));
    },
    { clock, mailer },
  );
});

test("sendDigest is self-idempotent under concurrency: two overlapping calls send once", async () => {
  const clock = new FakeClock(MONDAY_8);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent: MailMessage[] = [];
  const mailer: Mailer = {
    configured: true,
    async send(message: MailMessage): Promise<void> {
      sent.push(message);
      await gate;
    },
  };
  await withNotify(
    async (h) => {
      const p1 = h.notify.sendDigest();
      const p2 = h.notify.sendDigest();
      release();
      await Promise.all([p1, p2]);
      assert.equal(sent.length, 1, "a concurrent call is a no-op while one send is in flight");
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), iso(MONDAY_8));
    },
    { clock, mailer },
  );
});

test("reconcile-failed recording is day-deduped (same-day retries do not accumulate duplicate system events)", async () => {
  await withNotify(async (h) => {
    const mod = (await import("../src/notify.js")) as Record<string, unknown>;
    const record = mod.recordReconcileFailureOnce as
      | ((db: Db, day: string, detail: string, atIso: string) => void)
      | undefined;
    assert.equal(typeof record, "function", "recordReconcileFailureOnce must be exported");
    record!(h.db, "2026-12-14", "rclone auth failed", iso(MONDAY_8));
    record!(h.db, "2026-12-14", "rclone auth failed", iso(MONDAY_8 + 60_000));
    const failures = () => h.db.listSystemEvents().filter((e) => e.kind === "reconcile-failed");
    assert.equal(failures().length, 1, "same-day reconcile failures record once");
    record!(h.db, "2026-12-21", "rclone auth failed", iso(MONDAY_8 + 7 * DAY_MS));
    assert.equal(failures().length, 2, "a new day records a new failure event");
  });
});

test("index.ts uses the day-deduped reconcile-failed recorder and backup-failure path is wired", () => {
  const indexSrc = readFileSync(join(repoRoot, "server/src/index.ts"), "utf8");
  assert.match(indexSrc, /recordReconcileFailureOnce\(/);
});

test("sendDigest returns honest sent:false with a reason on same-day repeat; force bypasses the marker", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      const first = await h.notify.sendDigest();
      assert.deepEqual(first, { sent: true });
      assert.equal(h.sent.length, 1);
      const second = await h.notify.sendDigest();
      assert.deepEqual(second, { sent: false, reason: "already-sent-today" });
      assert.equal(h.sent.length, 1, "non-force same-day repeat is skipped");
      const forced = await h.notify.sendDigest({ force: true });
      assert.deepEqual(forced, { sent: true });
      assert.equal(h.sent.length, 2, "force sends despite today's marker");
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), iso(MONDAY_8));
    },
    { clock },
  );
});

test("annual reminder marker updates only when the reminder line was actually included", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      await h.notify.sendDigest();
      assert.match(h.sent[0].text, /Archive-account sign-in reminder:/);
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), iso(MONDAY_8));

      // Next day: still within 350 days, so the line is absent and the
      // marker must not be refreshed (honest once-a-year).
      clock.advance(DAY_MS);
      await h.notify.sendDigest({ force: true });
      assert.equal(h.sent.length, 2);
      assert.ok(!/Archive-account sign-in reminder:/.test(h.sent[1].text));
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), iso(MONDAY_8));
    },
    { clock },
  );
});

test("rclone-missing boot event is day-deduped via a system_state marker", async () => {
  await withNotify(async (h) => {
    recordRcloneMissingOnce(h.db, "2026-12-14", "rclone is not available", iso(MONDAY_8));
    recordRcloneMissingOnce(h.db, "2026-12-14", "rclone is not available", iso(MONDAY_8 + 60_000));
    const count = () =>
      h.db.listSystemEvents().filter((e) => e.kind === "rclone-missing").length;
    assert.equal(count(), 1, "same local day records one rclone-missing event");
    recordRcloneMissingOnce(h.db, "2026-12-15", "rclone is not available", iso(MONDAY_8 + DAY_MS));
    assert.equal(count(), 2, "a new local day records a new event");
  });
});

test("unconfigured weekly digest skip logs once per day (retry-when-configured stays open) and index wires both dedupes", async () => {
  await withNotify(async (h) => {
    const logs: string[] = [];
    noteDigestUnconfiguredOnce(h.db, "2026-12-14", (line) => logs.push(line));
    noteDigestUnconfiguredOnce(h.db, "2026-12-14", (line) => logs.push(line));
    noteDigestUnconfiguredOnce(h.db, "2026-12-14", (line) => logs.push(line));
    assert.equal(logs.length, 1, "one skip log per local day, not once per minute");
    assert.equal(digestSentOn(h.db, MONDAY_8), false, "digest marker stays unset for retry-when-configured");
    noteDigestUnconfiguredOnce(h.db, "2026-12-15", (line) => logs.push(line));
    assert.equal(logs.length, 2, "next local day logs once again");

    assert.equal(
      isDigestConfigured({ ...h.cfg, smtp: { ...h.cfg.smtp, to: "" } }),
      false,
      "no recipient = unconfigured",
    );
    assert.equal(isDigestConfigured(h.cfg), true);
  });
  const indexSrc = readFileSync(join(repoRoot, "server/src/index.ts"), "utf8");
  assert.match(indexSrc, /recordRcloneMissingOnce\(/);
  assert.match(indexSrc, /noteDigestUnconfiguredOnce\(/);
});

// ---------------------------------------------------------------------------
// Annual reminder: >350-day trigger, not re-sent before; digest idempotence.
// ---------------------------------------------------------------------------

test("annual archive-account reminder fires once per year (>350d trigger), never on every digest", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      // t0: never sent → reminder included and recorded.
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, /Archive-account sign-in reminder:/);
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), iso(MONDAY_8));

      // +7 days (next Monday): digest sends, reminder does NOT repeat.
      clock.advance(7 * DAY_MS);
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 2);
      assert.ok(!/Archive-account sign-in reminder:/.test(h.sent[1].text));

      // +350 days exactly from the first reminder: threshold is strictly >350d.
      clock.set(MONDAY_8 + 350 * DAY_MS);
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 3);
      assert.ok(!/Archive-account sign-in reminder:/.test(h.sent[2].text), "350d exactly is not >350d");

      // 351 days: trigger fires; last-sent updates to now.
      clock.set(MONDAY_8 + 351 * DAY_MS);
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 4);
      assert.match(h.sent[3].text, /Archive-account sign-in reminder:/);
      const secondSentAt = MONDAY_8 + 351 * DAY_MS;
      assert.equal(h.db.getSystemState(ANNUAL_REMINDER_LAST_SENT_KEY), iso(secondSentAt));

      // A week later the reminder does NOT re-fire (last reminder is recent).
      clock.set(secondSentAt + 7 * DAY_MS);
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 5);
      assert.ok(!/Archive-account sign-in reminder:/.test(h.sent[4].text));

      // >350 days after the second reminder: fires again — exactly once per year.
      clock.set(secondSentAt + 350 * DAY_MS + 1);
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 6);
      assert.match(h.sent[5].text, /Archive-account sign-in reminder:/);
    },
    { clock },
  );
});

test("digest marks itself sent: same-day timer re-fire is idempotent; next day sends again", async () => {
  const clock = new FakeClock(MONDAY_8);
  await withNotify(
    async (h) => {
      assert.equal(digestSentOn(h.db, clock.now()), false);
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 1);
      assert.equal(h.db.getSystemState(DIGEST_LAST_SENT_KEY), iso(MONDAY_8));
      assert.equal(digestSentOn(h.db, clock.now()), true);

      // Timer re-fires the same local day (hours later): no second send.
      clock.advance(3 * 60 * 60_000);
      await h.notify.sendDigest();
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 1, "same-day re-fires must not re-send");
      assert.equal(digestSentOn(h.db, clock.now()), true);

      // Next local day: sends again.
      clock.set(MONDAY_8 + DAY_MS);
      assert.equal(digestSentOn(h.db, clock.now()), false);
      await h.notify.sendDigest();
      assert.equal(h.sent.length, 2);
    },
    { clock },
  );
});

test("isMondayDigestDue: Monday 08:00 local is the boundary (Sunday/Tuesday/07:59 are false)", () => {
  const at = (day: number, hour: number, minute: number) =>
    new Date(2026, 11, day, hour, minute, 0, 0).getTime();
  // Dec 14 2026 is a Monday.
  assert.equal(isMondayDigestDue(at(13, 8, 0)), false, "Sunday 08:00");
  assert.equal(isMondayDigestDue(at(14, 7, 59)), false, "Monday 07:59");
  assert.equal(isMondayDigestDue(at(14, 8, 0)), true, "Monday 08:00");
  assert.equal(isMondayDigestDue(at(14, 23, 0)), true, "Monday later (catch-up window)");
  assert.equal(isMondayDigestDue(at(15, 8, 0)), false, "Tuesday 08:00");
});

// ---------------------------------------------------------------------------
// Telegram ping: URL + payload; scope rule (no other notify path uses it).
// ---------------------------------------------------------------------------

test("pingTelegram posts to the bot API sendMessage URL with chat_id + text (no library)", async () => {
  await withNotify(async (h) => {
    await h.notify.pingTelegram("Delete request: Mom / take-123");
    assert.equal(h.fetchCalls.length, 1);
    const call = h.fetchCalls[0];
    assert.equal(call.url, "https://api.telegram.org/botTESTTOKEN/sendMessage");
    assert.equal(call.init?.method, "POST");
    assert.deepEqual(call.init?.headers, { "content-type": "application/json" });
    assert.deepEqual(JSON.parse(call.init?.body ?? ""), {
      chat_id: "4242",
      text: "Delete request: Mom / take-123",
    });
  });
});

test("pingTelegram rejects clearly when telegram config is missing, and on a non-ok response", async () => {
  await withNotify(async (h) => {
    await assert.rejects(() => h.notify.pingTelegram("hello"), /telegram not configured/i);
  }, { cfg: { telegram: { token: "", chatId: "" } } });

  await withNotify(async (h) => {
    const notify = createNotify({
      db: h.db,
      cfg: h.cfg,
      clock: h.clock,
      mailer: { configured: true, async send() {} },
      fetch: async () => ({ ok: false, status: 500 }),
    });
    await assert.rejects(() => notify.pingTelegram("hello"), /500/);
  });
});

test("pingTelegram carries AbortSignal.timeout and rejects a hanging fetch within an injected short timeout", async () => {
  assert.equal(TELEGRAM_TIMEOUT_MS, 10_000);
  await withNotify(async (h) => {
    let sawSignal: unknown = null;
    const notify = createNotify({
      db: h.db,
      cfg: h.cfg,
      clock: h.clock,
      mailer: { configured: true, async send() {} },
      telegramTimeoutMs: 25,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          sawSignal = init?.signal ?? null;
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
        }),
    });
    const started = Date.now();
    await assert.rejects(() => notify.pingTelegram("hello"), /abort|timeout|signal/i);
    assert.ok(Date.now() - started < 1_000, "the hanging fetch rejects within the short timeout");
    assert.ok(sawSignal instanceof AbortSignal, "pingTelegram supplies an AbortSignal");
  });
});

test("TELEGRAM SCOPE RULE: no notify path except pingTelegram touches Telegram; the delete-request route in http.ts is pingTelegram's only caller", async () => {
  await withNotify(async (h) => {
    const person = h.db.createPerson("Mom", "mom@example.com");
    const take = seedTake(h.db, person.id, {
      startedAt: iso(MONDAY_8),
      duration: 60_000,
    });
    // Every email/backup path leaves Telegram completely alone.
    await h.notify.sendArrivalEmail(take, person, "new");
    await h.notify.sendArrivalEmail(take, person, "known");
    await h.notify.failureEmail(take, person, "failed-upload: nope");
    await h.notify.sendCodeEmail("mom@example.com", "123456");
    await h.notify.sendDigest();
    assert.equal(h.fetchCalls.length, 0, "no non-Telegram path calls fetch/Telegram");
  });

  // Grep-level pin: exactly one Telegram API URL in notify.ts; the only
  // caller of pingTelegram is Task 12's delete-request route in http.ts.
  const notifySrc = readFileSync(join(repoRoot, "server/src/notify.ts"), "utf8");
  assert.equal((notifySrc.match(/api\.telegram\.org/g) ?? []).length, 1);
  assert.match(notifySrc, /https:\/\/api\.telegram\.org\/bot\$\{token\}\/sendMessage/);
  const srcDir = join(repoRoot, "server/src");
  for (const file of readdirSync(srcDir)) {
    if (!file.endsWith(".ts") || file === "notify.ts") continue;
    const src = readFileSync(join(srcDir, file), "utf8");
    assert.ok(!/api\.telegram\.org/.test(src), `${file} must never call the Telegram API directly`);
    if (file === "http.ts") {
      const calls = src.match(/\.pingTelegram\(/g) ?? [];
      assert.equal(calls.length, 1, "http.ts calls pingTelegram exactly once — the delete-request route");
    } else {
      assert.ok(!/pingTelegram/.test(src), `${file} must not call pingTelegram`);
    }
  }
});

// ---------------------------------------------------------------------------
// backupNightly: SQLite .backup + event log → rclone remote once per day.
// ---------------------------------------------------------------------------

function rcloneTestBinary(): string {
  const onPath = spawnSync("rclone", ["version"], { stdio: "ignore" });
  if (onPath.error === undefined) return "rclone";
  const dev = "/tmp/rclone/rclone";
  if (existsSync(dev)) return dev;
  throw new Error("no rclone binary for tests — install rclone on PATH or at /tmp/rclone/rclone");
}

async function withRcloneConfig<T>(config: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.RCLONE_CONFIG;
  process.env.RCLONE_CONFIG = config;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = prev;
  }
}

test("backupNightly writes the SQLite snapshot + event log to the rclone destination exactly once per local day (fake clock, idempotent re-fire)", async () => {
  const rcloneDir = mkdtempSync(join(tmpdir(), "videolegacy-notify-rclone-"));
  try {
    const remoteRoot = join(rcloneDir, "remote");
    mkdirSync(remoteRoot, { recursive: true });
    const config = join(rcloneDir, "rclone.conf");
    const binary = rcloneTestBinary();
    const setup = spawnSync(binary, ["config", "create", "test", "alias", `remote=${remoteRoot}`], {
      env: { ...process.env, RCLONE_CONFIG: config },
      encoding: "utf8",
    });
    assert.equal(setup.status, 0, `rclone config create failed: ${setup.stderr}`);

    const day1 = new Date(2026, 11, 14, 23, 0, 0, 0).getTime();
    const clock = new FakeClock(day1);
    const calls: string[][] = [];

    await withNotify(
      async (h) => {
        const person = h.db.createPerson("Mom", "mom@example.com");
        const take = seedTake(h.db, person.id, {
          startedAt: iso(day1 - DAY_MS),
          duration: 3 * 60_000,
        });
        h.db.recordEvent(take.id, "failed-share", "link unsupported", iso(day1 - 60_000));
        h.db.recordSystemEvent("code-sent", String(person.id), iso(day1 - 60_000));

        await withRcloneConfig(config, async () => {
          await h.notify.backupNightly();
        });
        assert.equal(calls.length, 2, "DB snapshot + event log = two rclone copyto calls");
        assert.deepEqual(calls[0].slice(0, 3), [
          "copyto",
          calls[0][1],
          "test:Family Stories/_system/videolegacy-2026-12-14.db",
        ]);
        assert.deepEqual(calls[1].slice(0, 3), [
          "copyto",
          calls[1][1],
          "test:Family Stories/_system/videolegacy-2026-12-14-events.jsonl",
        ]);
        const systemDir = join(remoteRoot, "Family Stories/_system");
        const snapPath = join(systemDir, "videolegacy-2026-12-14.db");
        const logPath = join(systemDir, "videolegacy-2026-12-14-events.jsonl");
        assert.ok(existsSync(snapPath), "DB snapshot landed in Family Stories/_system/");
        assert.ok(existsSync(logPath), "event log landed in Family Stories/_system/");
        const snap = new Database(snapPath, { readonly: true });
        try {
          const ev = snap
            .prepare("SELECT kind, detail FROM events WHERE take_id = ?")
            .all(take.id) as Array<{ kind: string; detail: string | null }>;
          assert.equal(ev.length, 1);
          assert.equal(ev[0].kind, "failed-share");
          const people = snap.prepare("SELECT COUNT(*) AS n FROM people").get() as { n: number };
          assert.equal(people.n, 1);
        } finally {
          snap.close();
        }
        const logText = readFileSync(logPath, "utf8");
        assert.match(logText, /failed-share/);
        assert.match(logText, /"source":"system"/);
        assert.match(logText, /code-sent/);
        assert.equal(h.db.getSystemState(BACKUP_LAST_DAY_KEY), "2026-12-14");

        // Same day re-fire (even 30 minutes later, still Dec 14): no additional rclone calls.
        clock.advance(30 * 60_000);
        await withRcloneConfig(config, async () => {
          await h.notify.backupNightly();
        });
        assert.equal(calls.length, 2, "same-day re-fire is idempotent");

        // Next local day: a fresh dated snapshot + log (previous day kept).
        clock.set(new Date(2026, 11, 15, 2, 0, 0, 0).getTime());
        await withRcloneConfig(config, async () => {
          await h.notify.backupNightly();
        });
        assert.equal(calls.length, 4);
        assert.ok(existsSync(join(systemDir, "videolegacy-2026-12-15.db")));
        assert.ok(existsSync(join(systemDir, "videolegacy-2026-12-15-events.jsonl")));
        assert.ok(existsSync(snapPath), "the previous day's backup is never deleted");
        assert.equal(h.db.getSystemState(BACKUP_LAST_DAY_KEY), "2026-12-15");
      },
      {
        clock,
        rclone: async (args) => {
          calls.push(args);
          return realRclone(args);
        },
      },
    );
  } finally {
    rmSync(rcloneDir, { recursive: true, force: true });
  }
});

test("backupNightly failure does not mark the day done — a later retry the same day runs again", async () => {
  const clock = new FakeClock(new Date(2026, 11, 14, 23, 0, 0, 0).getTime());
  let attempts = 0;
  let failNext = true;
  await withNotify(
    async (h) => {
      await assert.rejects(() => h.notify.backupNightly(), /rclone down/);
      assert.equal(h.db.getSystemState(BACKUP_LAST_DAY_KEY), undefined);
      assert.equal(attempts, 1);

      // second attempt succeeds because the failed one did not mark the day
      await h.notify.backupNightly();
      assert.equal(attempts, 3, "snapshot + log ran on the retry (1 failed + 2 succeeded)");
      assert.equal(h.db.getSystemState(BACKUP_LAST_DAY_KEY), "2026-12-14");
    },
    {
      clock,
      rclone: async () => {
        attempts += 1;
        if (failNext) {
          failNext = false;
          throw new Error("rclone down");
        }
        return "";
      },
    },
  );
});

test("backupNightly temp-dir creation failure also records one backup-failed event per day and rethrows", async () => {
  const clock = new FakeClock(new Date(2026, 11, 14, 23, 0, 0, 0).getTime());
  const prevTmp = process.env.TMPDIR;
  await withNotify(
    async (h) => {
      const notADir = join(h.dir, "not-a-directory");
      writeFileSync(notADir, "regular file blocks mkdtempSync");
      process.env.TMPDIR = notADir;
      try {
        await assert.rejects(() => h.notify.backupNightly(), /ENOTDIR|not a directory/i);
        const failed = () => h.db.listSystemEvents().filter((e) => e.kind === "backup-failed");
        assert.equal(failed().length, 1, "mkdtempSync failure is recorded as backup-failed");
        assert.match(failed()[0].detail ?? "", /ENOTDIR|not a directory/i);
        assert.equal(h.db.getSystemState(BACKUP_LAST_DAY_KEY), undefined, "day not marked done");

        // Same-day re-fire: deduped, no duplicate event.
        await assert.rejects(() => h.notify.backupNightly(), /ENOTDIR|not a directory/i);
        assert.equal(failed().length, 1);
      } finally {
        if (prevTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmp;
      }
    },
    { clock, rclone: async () => "" },
  );
});


