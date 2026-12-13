import { mkdirSync } from "node:fs";
import { once } from "node:events";
import type { Server } from "node:http";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createHttpServer } from "./http.js";

const cfg = loadConfig(process.env);

// openDb creates the db file but not its directory (Task 1 ruling) — and
// dataDir also roots take files and the mirror from Task 3 on.
mkdirSync(cfg.dataDir, { recursive: true });

const db = openDb(cfg.dbPath, cfg.baseUrl);
const { publicServer, adminServer, ingest } = createHttpServer({ db, cfg, dataDir: cfg.dataDir });

// The finalize backstop (spec §6.3): 30 minutes of silence ends only
// takes whose owners are truly gone. last_seen_at is persisted in
// SQLite, so the boot sweep backstops a take that went silent before a
// crash; the interval re-runs it every 60 s for everything else.
ingest.autoFinalizeStale(cfg.limits.backstopMinutes);
setInterval(() => ingest.autoFinalizeStale(cfg.limits.backstopMinutes), 60_000);

try {
  await bind(publicServer, cfg.port);
  await bind(adminServer, cfg.adminPort);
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
