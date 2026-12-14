/**
 * Env-loaded runtime configuration. Every default comes from the spec
 * (docs/superpowers/specs/2026-12-13-videolegacy-design.md) — later tasks
 * consume `dbPath`/`dataDir`/`baseUrl` in addition to the tunables.
 */

export interface Config {
  port: number;
  adminPort: number;
  /**
   * Admin bearer token (env ADMIN_TOKEN), sent as `x-admin-token`. Empty
   * default = the admin API refuses every request (404, never 401). Also
   * the key material for the encrypted-at-rest current-link store used by
   * the admin's re-send-link action (Task 12).
   */
  adminToken: string;
  /** Public origin used to build /r/ links (env BASE_URL). */
  baseUrl: string;
  /** SQLite file path (env DB_PATH). */
  dbPath: string;
  /** Root for take files, mirror, and other on-disk state (env DATA_DIR). */
  dataDir: string;
  /** rclone remote name for the Drive archive (env RCLONE_REMOTE). */
  rcloneRemote: string;
  /** Explicit rclone binary path; empty = PATH-first with dev fallback (env RCLONE_PATH). */
  rclonePath: string;
  /**
   * Brevo SMTP (spec §6.9/Global Constraints): host/user/pass/from/to all
   * default empty — unconfigured mail is an honest no-op with no network
   * call (dev/e2e/tests never send). Runbook owns the real values.
   */
  smtp: {
    /** SMTP_HOST — e.g. smtp-relay.brevo.com. */
    host: string;
    /** SMTP_PORT — 587 (STARTTLS) by default; 465 switches to implicit TLS. */
    port: number;
    /** SMTP_USER. */
    user: string;
    /** SMTP_PASS. */
    pass: string;
    /** SMTP_FROM — the verified sender address. */
    from: string;
    /** SMTP_TO — Josh's operator inbox (arrival + digest). */
    to: string;
  };
  /**
   * Telegram bot — the delete-request channel ONLY (owner rule). Token and
   * chat id default empty; first real caller is Task 12's delete request.
   */
  telegram: {
    /** TELEGRAM_TOKEN. */
    token: string;
    /** TELEGRAM_CHAT_ID. */
    chatId: string;
  };
  identity: {
    /** The once-per-device email-code wall, default on (env DEVICE_WALL). */
    deviceWall: boolean;
  };
  limits: {
    /** Max accepted request body for a chunk upload (spec I5). */
    maxBodyBytes: number;
    /** Client-side queue cap before the polite stop (spec I1). */
    queueCapBytes: number;
    /** Hard cap on a single take's length, minutes. */
    takeCapMinutes: number;
    /** Finalize a take silent for this long, minutes (spec §6.3). */
    backstopMinutes: number;
  };
}

/**
 * Strict positive-integer parse for env values (ports, byte caps, minutes
 * are all positive): the whole value must be a positive integer — partial
 * parses like "8080x", negatives, zero, and fractions all fall back.
 */
export function intOr(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Strict three-way boolean parse: "true"/"false" (case-insensitive,
 * trimmed) are honored; anything else — including "0" — keeps the
 * fallback, so a flag that defaults on fails closed.
 */
export function boolOr(raw: string | undefined, fallback: boolean): boolean {
  const value = raw?.toLowerCase().trim();
  if (value === "false") {
    return false;
  }
  if (value === "true") {
    return true;
  }
  return fallback;
}

function strOr(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key];
  return raw === undefined || raw === "" ? fallback : raw;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return {
    port: intOr(env.PORT, 8080),
    adminPort: intOr(env.ADMIN_PORT, 8081),
    adminToken: strOr(env, "ADMIN_TOKEN", ""),
    baseUrl: strOr(env, "BASE_URL", "http://localhost:8080"),
    dbPath: strOr(env, "DB_PATH", "data/videolegacy.db"),
    dataDir: strOr(env, "DATA_DIR", "data"),
    rcloneRemote: strOr(env, "RCLONE_REMOTE", "gdrive"),
    rclonePath: strOr(env, "RCLONE_PATH", ""),
    smtp: {
      host: strOr(env, "SMTP_HOST", ""),
      port: intOr(env.SMTP_PORT, 587),
      user: strOr(env, "SMTP_USER", ""),
      pass: strOr(env, "SMTP_PASS", ""),
      from: strOr(env, "SMTP_FROM", ""),
      to: strOr(env, "SMTP_TO", ""),
    },
    telegram: {
      token: strOr(env, "TELEGRAM_TOKEN", ""),
      chatId: strOr(env, "TELEGRAM_CHAT_ID", ""),
    },
    identity: {
      deviceWall: boolOr(env.DEVICE_WALL, true),
    },
    limits: {
      maxBodyBytes: intOr(env.MAX_BODY_BYTES, 15_728_640),
      queueCapBytes: intOr(env.QUEUE_CAP_BYTES, 30_000_000),
      takeCapMinutes: intOr(env.TAKE_CAP_MINUTES, 60),
      backstopMinutes: intOr(env.BACKSTOP_MINUTES, 30),
    },
  };
}
