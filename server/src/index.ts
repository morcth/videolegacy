import { mkdirSync } from "node:fs";
import { once } from "node:events";
import type { Server } from "node:http";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createHttpServer } from "./http.js";
import { createPipeline, createPipelineWorker } from "./pipeline.js";

const cfg = loadConfig(process.env);

// openDb creates the db file but not its directory (Task 1 ruling) — and
// dataDir also roots take files and the mirror from Task 3 on.
mkdirSync(cfg.dataDir, { recursive: true });

const db = openDb(cfg.dbPath, cfg.baseUrl);

// The pipeline (Task 9): until Tasks 10/11 wire the real ones, the drive
// boundary is the honest not-wired default (takes fail, never fake saved)
// and notify logs. The worker's 5 s poll backstops the finish hook below.
const pipeline = createPipeline({ db, dataDir: cfg.dataDir });
const worker = createPipelineWorker({ pipeline, db, intervalMs: 5_000 });

const { publicServer, adminServer, ingest } = createHttpServer({
  db,
  cfg,
  dataDir: cfg.dataDir,
  // finish → enqueue (the plan's immediate trigger): the take flips to
  // finalizing and processing starts now, not at the next poll. Task 4's
  // carry-forward — a throwing or rejecting processTake must never
  // escape into finishTake's caller (the finish route's 202) — so both
  // the sync and async arms are contained here, logged, and left to the
  // poll to retry.
  onFinalize: (take) => {
    try {
      void pipeline.processTake(take.id).catch((err) => {
        console.error(`pipeline: take ${take.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    } catch (err) {
      console.error(`pipeline: dispatch for take ${take.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
});

// The finalize backstop (spec §6.3): 30 minutes of silence ends only
// takes whose owners are truly gone. last_seen_at is persisted in
// SQLite, so the boot sweep backstops a take that went silent before a
// crash. The 60 s re-sweep interval is registered only after both
// binds succeed: a failed boot must not leave a timer holding the
// event loop open — and firing the sweep against a closed db.
try {
  ingest.autoFinalizeStale(cfg.limits.backstopMinutes);
} catch (err) {
  // The sweep is idempotent — log and fall through to startup; the 60 s
  // interval retries it. A sweep error (a throwing pipeline hook, once
  // Task 9 wires one) must never take the process down.
  console.error(`boot sweep failed: ${err instanceof Error ? err.message : String(err)}`);
}

try {
  await bind(publicServer, cfg.port);
  await bind(adminServer, cfg.adminPort);
  // The worker starts only after both binds succeed (Task 4's discipline):
  // its boot tick sweeps the finalizing backlog a restart left behind, and
  // a failed boot leaves it — interval and all — completely dormant.
  worker.start();
  setInterval(() => {
    try {
      ingest.autoFinalizeStale(cfg.limits.backstopMinutes);
    } catch (err) {
      // The sweep is idempotent — log and let the next 60 s tick retry.
      // A sweep error (a throwing pipeline hook, once Task 9 wires one)
      // must never take the process down.
      console.error(`backstop sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, 60_000);
  console.log(
    `videolegacy up — public http://localhost:${cfg.port}, admin on ${cfg.adminPort}, db ${cfg.dbPath}`,
  );
} catch (err) {
  console.error(`videolegacy could not start: ${err instanceof Error ? err.message : String(err)}`);
  publicServer.close();
  adminServer.close();
  db.close();
  process.exitCode = 1;
}

function bind(server: Server, port: number): Promise<void> {
  return new Promise((resolveBind, reject) => {
    server.once("error", reject);
    server.listen(port, () => {
      server.off("error", reject);
      resolveBind();
    });
  });
}
