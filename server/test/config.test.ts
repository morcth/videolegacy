import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, boolOr } from "../src/config.js";

test("loadConfig returns the spec defaults for an empty env", () => {
  assert.deepEqual(loadConfig({}), {
    port: 8080,
    adminPort: 8081,
    baseUrl: "http://localhost:8080",
    dbPath: "data/videolegacy.db",
    dataDir: "data",
    rcloneRemote: "gdrive",
    rclonePath: "",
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
      BASE_URL: "https://stories.example.com",
      DB_PATH: "var/other.db",
      DATA_DIR: "var",
      RCLONE_REMOTE: "archive",
      RCLONE_PATH: "/opt/rclone/rclone",
      DEVICE_WALL: "false",
      MAX_BODY_BYTES: "1000",
      QUEUE_CAP_BYTES: "2000",
      TAKE_CAP_MINUTES: "5",
      BACKSTOP_MINUTES: "7",
    }),
    {
      port: 9100,
      adminPort: 9101,
      baseUrl: "https://stories.example.com",
      dbPath: "var/other.db",
      dataDir: "var",
      rcloneRemote: "archive",
      rclonePath: "/opt/rclone/rclone",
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
