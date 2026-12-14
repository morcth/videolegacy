import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, boolOr } from "../src/config.js";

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
      queueCapBytes: 30_000_000,
      takeCapMinutes: 60,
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
      QUEUE_CAP_BYTES: "2000",
      TAKE_CAP_MINUTES: "5",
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
        queueCapBytes: 2000,
        takeCapMinutes: 5,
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
  assert.equal(loadConfig({ TAKE_CAP_MINUTES: "12.5" }).limits.takeCapMinutes, 60);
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
