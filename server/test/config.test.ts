import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, boolOr } from "../src/config.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

test("loadConfig returns the spec defaults for an empty env", () => {
  assert.deepEqual(loadConfig({}), {
    port: 8080,
    adminPort: 8081,
    adminToken: "",
    baseUrl: "http://localhost:8080",
    dbPath: "data/videolegacy.db",
    dataDir: "data",
    rcloneRemote: "gdrive",
    rclonePath: "",
    smtp: {
      host: "",
      port: 587,
      user: "",
      pass: "",
      from: "",
      to: "",
    },
    telegram: { token: "", chatId: "" },
    identity: { deviceWall: true },
    limits: {
      maxBodyBytes: 15_728_640,
      backstopMinutes: 30,
    },
  });
});

test("loadConfig reads every value from env", () => {
  assert.deepEqual(
    loadConfig({
      PORT: "9100",
      ADMIN_PORT: "9101",
      ADMIN_TOKEN: "admin-secret",
      BASE_URL: "https://stories.example.com",
      DB_PATH: "var/other.db",
      DATA_DIR: "var",
      RCLONE_REMOTE: "archive",
      RCLONE_PATH: "/opt/rclone/rclone",
      SMTP_HOST: "smtp.brevo.test",
      SMTP_PORT: "2525",
      SMTP_USER: "brevo-user",
      SMTP_PASS: "brevo-pass",
      SMTP_FROM: "stories@example.test",
      SMTP_TO: "josh@example.test",
      TELEGRAM_TOKEN: "bot-token",
      TELEGRAM_CHAT_ID: "999",
      DEVICE_WALL: "false",
      MAX_BODY_BYTES: "1000",
      BACKSTOP_MINUTES: "7",
    }),
    {
      port: 9100,
      adminPort: 9101,
      adminToken: "admin-secret",
      baseUrl: "https://stories.example.com",
      dbPath: "var/other.db",
      dataDir: "var",
      rcloneRemote: "archive",
      rclonePath: "/opt/rclone/rclone",
      smtp: {
        host: "smtp.brevo.test",
        port: 2525,
        user: "brevo-user",
        pass: "brevo-pass",
        from: "stories@example.test",
        to: "josh@example.test",
      },
      telegram: { token: "bot-token", chatId: "999" },
      identity: { deviceWall: false },
      limits: {
        maxBodyBytes: 1000,
        backstopMinutes: 7,
      },
    },
  );
});

test("loadConfig falls back to defaults on unparseable input", () => {
  assert.equal(loadConfig({ PORT: "not-a-number" }).port, 8080);
  assert.equal(loadConfig({ PORT: "8080x" }).port, 8080);
  assert.equal(loadConfig({ PORT: "9090x" }).port, 8080);
  assert.equal(loadConfig({ PORT: "-5" }).port, 8080);
  assert.equal(loadConfig({ PORT: "0" }).port, 8080);
  assert.equal(loadConfig({ MAX_BODY_BYTES: "12.5" }).limits.maxBodyBytes, 15_728_640);
  assert.equal(loadConfig({ BACKSTOP_MINUTES: "12.5" }).limits.backstopMinutes, 30);
  assert.equal(loadConfig({ SMTP_PORT: "not-a-port" }).smtp.port, 587);
  assert.equal(loadConfig({ SMTP_PORT: "465" }).smtp.port, 465);
  assert.equal(loadConfig({ DEVICE_WALL: "FALSE" }).identity.deviceWall, false);
  assert.equal(loadConfig({ DEVICE_WALL: "True" }).identity.deviceWall, true);
});

test("boolOr is a strict three-way parse that always honors its fallback", () => {
  assert.equal(boolOr("garbage", false), false);
  assert.equal(boolOr("TRUE", true), true);
  assert.equal(boolOr("FALSE", true), false);
  assert.equal(boolOr("0", true), true);
  // the rest of the three-way table: trimmed literals, empty, absent
  assert.equal(boolOr(" false ", false), false);
  assert.equal(boolOr("true", false), true);
  assert.equal(boolOr("", false), false);
  assert.equal(boolOr(undefined, true), true);
});

test("TZ wiring: compose defaults server TZ to UTC, .env.example exposes TZ, RUNBOOK explains local schedules", () => {
  const compose = readFileSync(join(repoRoot, "deploy/docker-compose.yml"), "utf8");
  const envExample = readFileSync(join(repoRoot, "deploy/.env.example"), "utf8");
  const runbook = readFileSync(join(repoRoot, "deploy/RUNBOOK.md"), "utf8");
  assert.match(compose, /TZ:\s*\$\{TZ:-UTC\}/, "compose server env must carry TZ: ${TZ:-UTC}");
  assert.match(envExample, /^TZ=/m, ".env.example must document TZ");
  assert.match(runbook, /TZ/, "RUNBOOK must note the TZ setting");
  assert.match(runbook, /Monday 08:00 local|Monday\s+08:00/, "RUNBOOK must explain local schedule semantics");
  // dev-host behavior unchanged: config.ts does not consume TZ; Node uses host timezone
  assert.equal(Object.prototype.hasOwnProperty.call(loadConfig({ TZ: "Pacific/Auckland" }), "tz"), false);
});

test("env parity: every .env.example key is consumed (config/compose/docs) and every config.ts env read is in .env.example", () => {
  // Source-scan mechanism: parse config.ts env reads (env.KEY and
  // strOr(env, "KEY")) and .env.example lines (active or commented KEY=),
  // then assert two-way parity. Keys consumed outside config.ts are an
  // explicit, justified allowlist: compose-only bindings/secret/env-file
  // path, rclone's own RCLONE_CONFIG, and Node's runtime TZ.
  const configSrc = readFileSync(join(repoRoot, "server/src/config.ts"), "utf8");
  const envExample = readFileSync(join(repoRoot, "deploy/.env.example"), "utf8");
  const configKeys = new Set<string>();
  for (const m of configSrc.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)) configKeys.add(m[1]);
  for (const m of configSrc.matchAll(/strOr\(\s*env\s*,\s*"([A-Z][A-Z0-9_]*)"/g)) configKeys.add(m[1]);
  const exampleKeys = new Set<string>();
  for (const line of envExample.split(/\r?\n/)) {
    const m = /^\s*#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (m) exampleKeys.add(m[1]);
  }
  const allowedNonConfig = new Set([
    "PUBLIC_PORT", // docker-compose host publish
    "ADMIN_BIND_IP", // docker-compose tailnet bind
    "TUNNEL_TOKEN", // cloudflared service only
    "VIDEOLEGACY_ENV_FILE", // compose env_file override
    "RCLONE_CONFIG", // consumed by the rclone process + compose wiring
    "TZ", // Node runtime timezone (schedules/day keys); passed by compose
  ]);
  for (const key of exampleKeys) {
    assert.ok(
      configKeys.has(key) || allowedNonConfig.has(key),
      `.env.example documents ${key}, which nothing consumes`,
    );
  }
  for (const key of configKeys) {
    assert.ok(exampleKeys.has(key), `config.ts reads env ${key} but .env.example omits it`);
  }
  // The dead documented-but-unconsumed overrides are gone for good.
  assert.ok(!exampleKeys.has("QUEUE_CAP_BYTES"));
  assert.ok(!exampleKeys.has("TAKE_CAP_MINUTES"));
});
