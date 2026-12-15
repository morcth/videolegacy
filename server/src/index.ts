import { mkdirSync } from "node:fs";
import { once } from "node:events";
import type { Server } from "node:http";
import { dirname } from "node:path";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createHttpServer } from "./http.js";
import { checkRclone, createDrive, mirrorRootFor, reconcileMirror } from "./drive.js";
import { createIdentity } from "./identity.js";
import {
  RECONCILE_LAST_DAY_KEY,
  createNotify,
  digestSentOn,
  isDigestConfigured,
  isMondayDigestDue,
  isNightlyBackupWindow,
  localDayKey,
  noteDigestUnconfiguredOnce,
  recordReconcileFailureOnce,
  recordRcloneMissingOnce,
} from "./notify.js";
import { createPipeline, createPipelineWorker } from "./pipeline.js";
import { realClock } from "./timers.js";

const cfg = loadConfig(process.env);

// openDb creates the db file but not its directory — create both the data
// root (take files + mirror) and DB_PATH's parent (e.g. a nested volume path).
mkdirSync(cfg.dataDir, { recursive: true });
mkdirSync(dirname(cfg.dbPath), { recursive: true });

// The admin token doubles as the key material for the encrypted-at-rest
// current-link store (Task 12's zero-friction re-send-link); when the env
// is empty the admin refuses everything and no link ciphertext is stored.
const db = openDb(cfg.dbPath, cfg.baseUrl, cfg.adminToken);

// The real Drive wiring (Task 10): rclone copy/verify/link + the local
// mirror under <dataDir>/mirror. Notify (Task 11) is the real Brevo mailer
// (an unconfigured SMTP config is an honest no-op, so dev/e2e never send)
// + the weekly digest/backup mechanisms. A missing rclone binary at boot is
// a plain-language event (the server still starts; uploads fail honestly
// and the retry queue holds them) and is recorded as a system incident the
// digest surfaces.
const rcloneStatus = checkRclone(cfg.rclonePath);
if (!rcloneStatus.available) {
  console.error(`videolegacy: ${rcloneStatus.message}`);
  try {
    recordRcloneMissingOnce(
      db,
      localDayKey(realClock.now()),
      rcloneStatus.message ?? null,
      new Date(realClock.now()).toISOString(),
    );
  } catch (err) {
    console.error(`videolegacy: could not record rclone-missing event: ${err instanceof Error ? err.message : String(err)}`);
  }
}
const notify = createNotify({ db, cfg });
// Task 11's Task-8 sender swap: recovery codes go through the real mailer,
// never the raw-code console-logging default (which remains test-only).
const identity = createIdentity({
  db,
  cfg,
  sendCodeEmail: (email, code) => notify.sendCodeEmail(email, code),
});
const pipeline = createPipeline({
  db,
  dataDir: cfg.dataDir,
  drive: createDrive(cfg),
  notify,
});
const worker = createPipelineWorker({ pipeline, db, intervalMs: 5_000 });

const { publicServer, adminServer, ingest } = createHttpServer({
  db,
  cfg,
  dataDir: cfg.dataDir,
  identity,
  notify,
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
  // The backstop sweep is idempotent; production's default 30-minute window
  // sweeps every 60 s. Scaling the interval down for a deliberately short
  // BACKSTOP_MINUTES (the e2e fixture's 1 minute) keeps its tests bounded
  // without changing the production cadence.
  const backstopSweepMs = Math.min(
    60_000,
    Math.max(1_000, Math.floor((cfg.limits.backstopMinutes * 60_000) / 4)),
  );
  setInterval(() => {
    try {
      ingest.autoFinalizeStale(cfg.limits.backstopMinutes);
    } catch (err) {
      // The sweep is idempotent — log and let the next tick retry.
      // A sweep error (a throwing pipeline hook, once Task 9 wires one)
      // must never take the process down.
      console.error(`backstop sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, backstopSweepMs);

  // Task 11 schedules — registered only after both binds succeed (Task 4's
  // discipline: a failed boot leaves no timer holding the loop), each
  // unref'd and fully contained so a failing mail/rclone call never takes
  // the process down:
  //  - weekly: Monday 08:00 local onwards (catch-up later that Monday),
  //    once per local day: weekly mirror reconcile FIRST (its events feed
  //    the digest), then the Monday digest (which marks itself sent in
  //    system_state, so timer re-fires and restarts that day are no-ops);
  //  - nightly: from 02:00 local onwards, once per local day: the SQLite
  //    .backup + event log to Family Stories/_system/ (backupNightly is
  //    itself idempotent per local day).
  // Boot behavior: both schedulers run one immediate tick after the binds
  // (a restart mid-Monday catches up the digest; a restart after 02:00
  // catches up the backup); their day markers suppress repeats.
  let weeklyRunning = false;
  const runWeekly = async (): Promise<void> => {
    try {
      const now = realClock.now();
      if (!isMondayDigestDue(now) || digestSentOn(db, now)) {
        return;
      }
      const day = localDayKey(now);
      // Reconcile once per local day, BEFORE the digest so its mirror-*
      // events feed it: a digest mail failure retries the mail next minute
      // without duplicating the reconcile events; a reconcile failure is an
      // incident the digest right after it surfaces.
      if (db.getSystemState(RECONCILE_LAST_DAY_KEY) !== day) {
        try {
          await reconcileMirror({
            db,
            dataDir: cfg.dataDir,
            mirrorRoot: mirrorRootFor(cfg.dataDir),
            remoteRoot: `${cfg.rcloneRemote}:`,
            rclonePath: cfg.rclonePath,
          });
          db.setSystemState(RECONCILE_LAST_DAY_KEY, day);
        } catch (err) {
          console.error(`weekly reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
          try {
            recordReconcileFailureOnce(
              db,
              day,
              err instanceof Error ? err.message : String(err),
              new Date(realClock.now()).toISOString(),
            );
          } catch {
            // containment: the digest still goes out below
          }
        }
      }
      if (!isDigestConfigured(cfg)) {
        // Unconfigured mail must not log a skip every minute all Monday;
        // dedupe the log per local day while leaving the digest marker unset
        // so a later configured tick still sends.
        noteDigestUnconfiguredOnce(db, day, (line) => console.log(line));
        return;
      }
      await notify.sendDigest();
    } catch (err) {
      console.error(`weekly digest tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const weeklyTick = (): void => {
    if (weeklyRunning) return;
    weeklyRunning = true;
    void runWeekly().finally(() => {
      weeklyRunning = false;
    });
  };

  let backupRunning = false;
  const backupTick = (): void => {
    if (backupRunning) return;
    if (!isNightlyBackupWindow(realClock.now())) return;
    backupRunning = true;
    void notify
      .backupNightly()
      .catch((err) => {
        console.error(`nightly backup failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        backupRunning = false;
      });
  };

  weeklyTick();
  backupTick();
  const schedulesTimer = setInterval(() => {
    weeklyTick();
    backupTick();
  }, 60_000);
  schedulesTimer.unref();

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
