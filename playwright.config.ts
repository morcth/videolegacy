/**
 * Playwright e2e — `npm run e2e` (the runner is the existing `playwright`
 * devDep: the package has shipped `playwright/test` since 1.x, so no
 * `@playwright/test` was added; version 1.66.0, the Task-1 pin).
 *
 * One worker, serial: the specs share one server (globalSetup), record
 * real seconds of fake media, and observe real files — nothing here
 * parallelizes honestly.
 *
 * Chromium launches with the fake-media flags (the controller-verified
 * recipe: fake device + auto-granted permission — getUserMedia returns a
 * 2-track stream and MediaRecorder produces a real container) and, on the
 * dev host only, the /tmp/ffapt launch env (LD_LIBRARY_PATH +
 * FONTCONFIG_FILE — without them the renderer cannot start; see
 * e2e/dev-host-env.mjs and scripts/e2e-env.sh). On a normal host that
 * helper adds nothing, so the same config runs unchanged in Task 13's
 * Docker image.
 */
import { defineConfig } from "playwright/test";
import { devHostBrowserEnv } from "./e2e/dev-host-env.mjs";

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.mjs",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  use: {
    launchOptions: {
      env: { ...process.env, ...devHostBrowserEnv() },
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
      ],
    },
  },
});
