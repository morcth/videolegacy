import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Router } from "./router.js";
import { hashToken } from "./tokens.js";
import { createIngest, type AppendResult, type Ingest } from "./ingest.js";
import {
  createIdentity,
  deviceCookieHeader,
  generateDeviceId,
  parseDeviceCookie,
  type Identity,
} from "./identity.js";
import type { Config } from "./config.js";
import { DailyByteLimitError, type Db, type TakeRow } from "./db.js";
import { createAdminServer } from "./admin.js";
import { createNotify, type Notify } from "./notify.js";
import { redactTokenQuery } from "./redact.js";

export { redactTokenQuery } from "./redact.js";
import { realClock, type Clock } from "./timers.js";

/** One row of the person's history: a take whose Drive copy is confirmed. */
export interface TakeSummary {
  id: string;
  /** ISO start timestamp; the page formats it for display. */
  date: string;
  /** Generated from the take's kind (spec §6.2: the label column). */
  label: string;
  /** Take length, from the finish call's durationMs; 0 when unknown. */
  minutes: number;
  watchUrl: string;
}

export interface HttpDeps {
  db: Db;
  cfg: Config;
  /** Root for take files and other runtime state (Task 3 on). */
  dataDir: string;
  /**
   * The identity ladder (Task 8). Built from db+cfg when omitted — the
   * production path; tests inject one with a fake clock and a recording
   * code-email sender.
   */
  identity?: Identity;
  /**
   * The pipeline hook (Task 9): invoked once per take as it flips
   * open → finalizing — from a client finish or the silence backstop —
   * so processing starts immediately instead of waiting for the
   * worker's 5 s poll. index.ts wraps the dispatch with the error
   * containment (a throwing or rejecting processTake must never escape
   * into the finish route's 202); the default stays Task 4's no-op.
   */
  onFinalize?: (take: TakeRow) => void;
  /**
   * The notify boundary for Task 12: the delete-request route's
   * `pingTelegram` (its ONLY caller — Telegram scope rule) and the admin's
   * self-idempotent `sendDigest`. Defaults to the real createNotify wiring
   * (unconfigured mail/Telegram is an honest no-op/rejection); tests inject
   * recorders.
   */
  notify?: Pick<Notify, "pingTelegram" | "sendDigest">;
  /** Injectable clock for Task 12's timestamps (delete requests, admin recovery view). */
  clock?: Clock;
  /** Error/log sink; defaults to console.error. Tests inject a capture. */
  log?: (line: string) => void;
}

export interface Servers {
  publicServer: Server;
  adminServer: Server;
  /**
   * The ingest instance the routes share — returned so index.ts can run
   * the finalize-backstop sweep through it (at boot and every 60 s).
   */
  ingest: Ingest;
  /** The in-memory rate limiter (exposed for diagnostics/tests). */
  limiter: RateLimiter;
}

/**
 * Static assets (index.html, recorder.js, …) live in the repo's web/
 * directory and are served at the site root: /recorder.js →
 * web/recorder.js. Resolved relative to this module so the cwd never
 * matters (dist/server/src/http.js → repo/web).
 */
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../web");

/** Spec §6.1: 60 requests per minute per token (and per IP for unknowns). */
const REQUESTS_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60_000;
const TOO_MANY_BODY = "Too many requests right now — please wait a minute.";
const NOT_FOUND_BODY = "This link isn't working — ask Josh to re-send it.";
const MISTYPED_COPY = "This link looks mistyped — ask Josh to re-send it.";

// Pinned plain-language copy for the ingest routes (spec §6.3 + Global Constraints).
/** I5/C2: a request body over limits.maxBodyBytes. */
const BODY_TOO_LARGE = "That piece was too big to send — it will be sent in smaller pieces.";
/** X-SHA256 mismatch, a missing digest, or a malformed offset/shape. */
const INTEGRITY_BODY = "That didn't send quite right — please try again.";
/** A person over 20 takes or 2 GB in the UTC day. */
const DAILY_LIMIT_BODY = "You've recorded a lot today — please continue tomorrow.";
/** A create-take request that could not be honored (bad kind, unparseable). */
const CANT_START_BODY = "We couldn't start the recording — please reload the page and try again.";
/** A finish request whose body is not {durationMs, mime} shaped. */
const CANT_FINISH_BODY = "We couldn't finish saving that recording — please try again.";
/** Task 12's pinned delete-request confirmation copy (spec §6.2/§6.6). */
export const DELETE_REQUEST_CONFIRMATION =
  "Josh will take care of it. Nothing is deleted by this page.";

/** The page served when a /r/ token does not resolve — for any reason: no state is revealed. */
const MISTYPED_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Family Stories</title>
<meta property="og:title" content="Family Stories">
</head>
<body>
<p>${MISTYPED_COPY}</p>
</body>
</html>
`;

const KIND_LABELS: Readonly<Record<string, string>> = {
  video: "Video",
  voice: "Voice",
};

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * The service's public HTTP surface: the personal link's page, the person
 * API the page consumes, the take ingest API (creation, chunk appends,
 * status), the health endpoint for the external uptime monitor, and the
 * per-token rate limit. Each call gets its own limiter, so tests (and
 * Task 12's admin replacement) start from clean state. The servers are
 * created, not bound — index.ts binds both ports.
 */
export function createHttpServer(deps: HttpDeps): Servers {
  const limiter = new RateLimiter(REQUESTS_PER_MINUTE, RATE_WINDOW_MS);
  const ingest = createIngest({ db: deps.db, dataDir: deps.dataDir, onFinalize: deps.onFinalize });
  const identity = deps.identity ?? createIdentity({ db: deps.db, cfg: deps.cfg });
  const notify = deps.notify ?? createNotify({ db: deps.db, cfg: deps.cfg });
  const clock = deps.clock ?? realClock;
  const log = deps.log ?? console.error;
  const router = new Router()
    .add("GET", "/r/:token", (req, res, params) => {
      serveTokenPage(deps, identity, req, res, params.token);
    })
    .add("GET", "/api/person", (req, res) => {
      servePersonApi(deps, identity, ingest, req, res);
    })
    .add("POST", "/api/takes", (req, res) => serveCreateTake(deps, ingest, req, res))
    .add("GET", "/api/takes/:id", (req, res, params) => {
      serveTakeStatus(ingest, res, params.id);
    })
    .add("PUT", "/api/takes/:id/chunk", (req, res, params) =>
      serveAppendChunk(deps, ingest, req, res, params.id),
    )
    .add("PUT", "/api/takes/:id/heartbeat", (req, res, params) =>
      serveHeartbeat(ingest, req, res, params.id),
    )
    .add("POST", "/api/takes/:id/finish", (req, res, params) =>
      serveFinish(deps, ingest, req, res, params.id),
    )
    .add("POST", "/api/takes/:id/delete-request", (req, res, params) =>
      serveDeleteRequest(deps, notify, clock, log, req, res, params.id),
    )
    .add("POST", "/api/recover/start", (req, res) => serveRecoverStart(deps, identity, req, res))
    .add("POST", "/api/recover/check", (req, res) => serveRecoverCheck(deps, identity, req, res));

  const publicServer = createServer((req, res) => {
    void handlePublicRequest(deps, limiter, router, log, req, res);
  });

  // Task 12's tailnet-only admin page + JSON API on adminPort.
  const adminServer = createAdminServer({
    db: deps.db,
    cfg: deps.cfg,
    notify,
    clock,
    ...(deps.log === undefined ? {} : { log: deps.log }),
  });

  return { publicServer, adminServer, ingest, limiter };
}

async function handlePublicRequest(
  deps: HttpDeps,
  limiter: RateLimiter,
  router: Router,
  log: (line: string) => void,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://videolegacy.local");

    // The uptime monitor's route: no token, and never rate-limited.
    if (req.method === "GET" && url.pathname === "/api/health") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const token = requestToken(url);
    if (!limiter.allow(rateKey(deps.db, url.pathname, token, clientIp(req)))) {
      const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
      if (isApiPath(url.pathname)) {
        headers["cache-control"] = "no-store";
      }
      res.writeHead(429, headers);
      res.end(TOO_MANY_BODY);
      return;
    }

    const route = router.lookup(req.method ?? "GET", url.pathname);
    if (route === null) {
      // GETs that match no route fall through to the statics in web/.
      if (req.method === "GET") {
        serveStatic(url.pathname, res, isApiPath(url.pathname));
      } else {
        plainNotFound(res, isApiPath(url.pathname));
      }
      return;
    }
    await route.handler(req, res, route.params);
  } catch (err) {
    // Plain language out, the details to the log — an operator debugging a
    // silent 500 has nothing to go on.
    log(`request failed: ${req.method} ${redactTokenQuery(req.url ?? "/")}: ${err instanceof Error ? err.stack : String(err)}`);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Something went wrong on our end — please try again in a minute.");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

/**
 * The bearer token as presented: API routes carry it in ?token=, page
 * links carry it in the path. Absent for statics and health.
 */
function requestToken(url: URL): string | undefined {
  const queryToken = url.searchParams.get("token");
  if (queryToken !== null) {
    return queryToken;
  }
  if (url.pathname.startsWith("/r/")) {
    return url.pathname.slice("/r/".length);
  }
  return undefined;
}

/**
 * Rate-limit key. Take-scoped routes (`/api/takes/:id` status plus
 * `/chunk|heartbeat|finish|delete-request`) key on the unguessable take
 * id — `take|<canonicalTakeId>|<ip>`, token-grade entropy — so one
 * recorder's continuous drain never consumes the shared tokenless bucket
 * for the whole family. The id segment is percent-decoded (with a raw
 * fallback for malformed encodings) and existence-checked in the DB: a
 * KNOWN take gets its canonical per-take bucket (encoding variants
 * collapse to one key); an UNKNOWN take falls back to the shared
 * `ip|<ip>` bucket, so 404/id-spam is IP-limited and never mints limiter
 * keys. A page token that resolves to a person gets its own bucket
 * (`token|<sha256>|<ip>`). The remaining tokenless surface
 * (pages/statics, POST /api/takes, /api/recover/*, unknown-token scans)
 * shares `ip|<ip>` — genuinely low rate.
 *
 * Map growth is therefore bounded by (real takes × recent IPs) + (recent
 * IPs): only existing rows and resolvable tokens can mint keys, and the
 * sweep removes zero-activity keys after the window. A max-entries belt
 * in RateLimiter additionally sweeps expired keys first, then evicts the
 * oldest-INSERTION key (even if it is still live) when still at the 10k
 * bucket cap.
 */
function rateKey(
  db: Db,
  pathname: string,
  token: string | undefined,
  ip: string,
): string {
  const takeId = takeIdForRateKey(pathname);
  if (takeId !== null) {
    if (db.getTake(takeId) !== undefined) {
      return `take|${takeId}|${ip}`;
    }
    return `ip|${ip}`;
  }
  if (token !== undefined) {
    const resolved = db.lookupToken(token);
    if (resolved !== null && "person" in resolved) {
      return `token|${hashToken(token)}|${ip}`;
    }
  }
  return `ip|${ip}`;
}

/**
 * Extract and canonicalize the take id from the take-scoped route paths
 * (null otherwise). Percent-encoding variants decode to the same id;
 * malformed encodings fall back to the raw segment (never throws — the
 * existence check then routes them to the shared IP bucket).
 */
function takeIdForRateKey(pathname: string): string | null {
  const match = /^\/api\/takes\/([^/]+)(?:\/(?:chunk|heartbeat|finish|delete-request))?$/.exec(
    pathname,
  );
  if (match === null) return null;
  const raw = match[1];
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The socket's remote address. Behind the Cloudflare tunnel this is the
 * tunnel's address rather than the visitor's — the per-IP bucket still
 * blunts scans; real client IPs become a concern only if Task 13's
 * deploy ever needs them.
 */
function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * The personal link: a live token serves the recorder page shell (the
 * page then loads /recorder.js and fetches its own data from
 * /api/person). Mistyped, rotated, revoked, and unknown tokens all serve
 * the same plain-language page — dead is dead, and no state is revealed.
 *
 * The identity ladder's one page-level gate (spec §6.1a): grace and
 * remembered visits register the device and (re)set the `vl_dev` cookie —
 * the first silently, every later one sliding its ~1-year window. A
 * code-required visit gets the same page shell but NO cookie: the page's
 * own /api/person call is what shows the wall (the verifying device is
 * remembered by /api/recover/check, never by the page itself).
 */
function serveTokenPage(
  deps: HttpDeps,
  identity: Identity,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): void {
  const resolved = deps.db.lookupToken(token);
  if (resolved !== null && "person" in resolved) {
    const cookieId = parseDeviceCookie(req.headers.cookie);
    const gate = identity.deviceGate(resolved.person.id, cookieId);
    if (gate !== "code-required") {
      const id = cookieId ?? generateDeviceId();
      identity.rememberDevice(resolved.person.id, id);
      res.setHeader("set-cookie", deviceCookieHeader(id));
    }
    serveStatic("/index.html", res);
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(MISTYPED_PAGE);
}

/**
 * `GET /api/person?token=<slug-tail>` → the name, saved-take history, and
 * open-take banner state — or a plain 404. The wall's data-side gate: a
 * live token from a non-remembered device gets 403 `{codeRequired: true}`
 * (spec §6.1a: "record and history both sit behind it"). This route never
 * writes registry state — the page load at `/r/:token` is the visit that
 * registers; this only enforces.
 */
function servePersonApi(
  deps: HttpDeps,
  identity: Identity,
  ingest: Ingest,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const url = new URL(req.url ?? "/", "http://videolegacy.local");
  const token = url.searchParams.get("token");
  const resolved = token === null ? null : deps.db.lookupToken(token);
  if (resolved === null || !("person" in resolved)) {
    plainNotFound(res, isApiPath(url.pathname));
    return;
  }
  const gate = identity.deviceGate(resolved.person.id, parseDeviceCookie(req.headers.cookie));
  if (gate === "code-required") {
    jsonReply(res, 403, { codeRequired: true });
    return;
  }
  const history = deps.db.listTakesForPerson(resolved.person.id).map(toTakeSummary);
  // the reload banner's take (Task 6): the person's most recent open take
  const open = ingest.openTakeForPerson(resolved.person.id);
  const openTake =
    open === null
      ? null
      : { id: open.id, kind: open.kind, startedAt: open.started_at, bytes: open.bytes };
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ name: resolved.person.name, history, openTake }));
}

function toTakeSummary(row: TakeRow): TakeSummary {
  return {
    id: row.id,
    date: row.started_at,
    label: KIND_LABELS[row.kind] ?? row.kind,
    // Math.round so 90 s reads as "2 min"; rows with no duration —
    // pre-duration seeds, backstopped takes awaiting the pipeline's
    // ffprobe — read 0 rather than a lie.
    minutes: row.duration === null ? 0 : Math.round(row.duration / 60_000),
    // the query guarantees watch_url IS NOT NULL; "" is unreachable
    watchUrl: row.watch_url ?? "",
  };
}

/**
 * `POST /api/takes` body `{token, kind}` → 201 `{takeId, nextOffset: 0}`.
 * The token rides in the JSON body (the recorder's path) or the query
 * string (the /api/person pattern); null/mistyped tokens get the same
 * plain 404 as every other token-gated route. Creation — not an update —
 * so the success code is 201, and the day's take cap answers 429.
 */
async function serveCreateTake(
  deps: HttpDeps,
  ingest: Ingest,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://videolegacy.local");
  const read = await readBodyCapped(req, deps.cfg.limits.maxBodyBytes, () => {
    plainReply(res, 413, BODY_TOO_LARGE);
  });
  if (!read.ok) {
    if (read.reason === "read-failed" && !res.headersSent) {
      plainReply(res, 400, CANT_START_BODY);
    }
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(read.body.toString("utf8"));
  } catch {
    plainReply(res, 400, CANT_START_BODY);
    return;
  }
  const tokenFromQuery = url.searchParams.get("token");
  const tokenFromBody = isRecord(payload) && typeof payload.token === "string" ? payload.token : null;
  const token = tokenFromQuery ?? tokenFromBody;
  const resolved = token === null ? null : deps.db.lookupToken(token);
  if (resolved === null || !("person" in resolved)) {
    plainNotFound(res, true);
    return;
  }
  const kind = isRecord(payload) ? payload.kind : undefined;
  if (kind !== "video" && kind !== "voice") {
    plainReply(res, 400, CANT_START_BODY);
    return;
  }
  const device =
    isRecord(payload) && typeof payload.device === "string" ? payload.device : null;
  const created = ingest.createTake(resolved.person.id, kind, device);
  if ("limited" in created) {
    plainReply(res, 429, DAILY_LIMIT_BODY);
    return;
  }
  jsonReply(res, 201, { takeId: created.take.id, nextOffset: 0 });
}

/**
 * `PUT /api/takes/:id/chunk?offset=N` — raw bytes, `X-SHA256` header.
 * The take id is the credential (unguessable by construction, like the
 * token): no token is presented or checked. The server recomputes the
 * digest and compares before anything reaches a file; oversized bodies
 * are refused with bounded memory; the ingest result maps to 200 / 409
 * (resync) / 410 (gone) / 429 (day budget) / 404 (unknown take).
 */
async function serveAppendChunk(
  deps: HttpDeps,
  ingest: Ingest,
  req: IncomingMessage,
  res: ServerResponse,
  takeId: string,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://videolegacy.local");
  const offsetRaw = url.searchParams.get("offset");
  const offset = offsetRaw === null ? NaN : Number(offsetRaw);
  if (offsetRaw === null || offsetRaw === "" || !Number.isInteger(offset) || offset < 0) {
    await drainRequestBody(req);
    plainReply(res, 400, INTEGRITY_BODY);
    return;
  }
  const headerRaw = req.headers["x-sha256"];
  const shaHeader = (Array.isArray(headerRaw) ? headerRaw[0] : headerRaw)?.toLowerCase();
  if (shaHeader === undefined) {
    await drainRequestBody(req);
    plainReply(res, 400, INTEGRITY_BODY);
    return;
  }
  const read = await readBodyCapped(req, deps.cfg.limits.maxBodyBytes, () => {
    plainReply(res, 413, BODY_TOO_LARGE);
  });
  if (!read.ok) {
    if (read.reason === "read-failed" && !res.headersSent) {
      plainReply(res, 400, INTEGRITY_BODY);
    }
    return;
  }
  // The server trusts only its own digest of the bytes it received.
  const actual = createHash("sha256").update(read.body).digest("hex");
  if (shaHeader !== actual) {
    plainReply(res, 400, INTEGRITY_BODY);
    return;
  }
  let result: AppendResult;
  try {
    result = await ingest.appendChunk(takeId, offset, read.body, actual);
  } catch (err) {
    if (err instanceof DailyByteLimitError) {
      // The day's budget ran out between the fast-path pre-check and the
      // commit — the same distinguishable daily-cap marker, from the
      // enforcement point.
      jsonReply(res, 429, { error: "daily-cap" });
      return;
    }
    throw err;
  }
  switch (result.status) {
    case "unknown":
      plainNotFound(res, true);
      return;
    case "appended":
      jsonReply(res, 200, { nextOffset: result.nextOffset });
      return;
    case "resync":
      jsonReply(res, 409, { nextOffset: result.nextOffset });
      return;
    case "gone":
      jsonReply(res, 410, { status: result.takeStatus, savedBytes: result.nextOffset });
      return;
    case "limited":
      // The daily byte cap is distinguishable from the overload 429 so
      // the upload queue maps it to the daily-limit copy, not "internet
      // paused" / retry-forever.
      jsonReply(res, 429, { error: "daily-cap" });
      return;
  }
}

/**
 * `GET /api/takes/:id` → `{status, watchUrl?}` — deliberately NOT
 * token-gated: after a reload the page holds the take id but not always
 * the token, and the id itself is the unguessable bearer (spec §6.1).
 */
function serveTakeStatus(ingest: Ingest, res: ServerResponse, takeId: string): void {
  const status = ingest.getTakeStatus(takeId);
  if (status === null) {
    plainNotFound(res, true);
    return;
  }
  jsonReply(res, 200, status);
}

/**
 * `PUT /api/takes/:id/heartbeat` — the recorder's 15 s liveness ping;
 * it is what keeps the 30-minute finalize backstop (spec §6.3) from
 * ending a live take. The take id is the credential (the chunk route's
 * bearer model — no token is presented or checked). No body is
 * expected; one that arrives anyway is drained, bounded, so the
 * connection stays reusable. open → 204 (nothing to say); not open →
 * 410 with the chunk route's final-state shape; unknown → the same
 * plain 404 as every unknown take.
 */
async function serveHeartbeat(
  ingest: Ingest,
  req: IncomingMessage,
  res: ServerResponse,
  takeId: string,
): Promise<void> {
  await drainRequestBody(req);
  const result = ingest.heartbeat(takeId);
  switch (result.status) {
    case "unknown":
      plainNotFound(res, true);
      return;
    case "ok":
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    case "gone":
      jsonReply(res, 410, { status: result.takeStatus, savedBytes: result.savedBytes });
      return;
  }
}

/**
 * `POST /api/takes/:id/finish` JSON `{durationMs, mime}` → 202: the take
 * flips to finalizing and the pipeline hook fires (Task 9 wires the real
 * one). The take id is the credential, as on every ingest route. The
 * body is read capped (I5) before anything else, so every early reply —
 * 400 for a malformed body (durationMs not a positive finite number,
 * mime not a non-empty string), 410 for a take that is not open, 404
 * for an unknown take — goes out on a drained connection.
 */
async function serveFinish(
  deps: HttpDeps,
  ingest: Ingest,
  req: IncomingMessage,
  res: ServerResponse,
  takeId: string,
): Promise<void> {
  const read = await readBodyCapped(req, deps.cfg.limits.maxBodyBytes, () => {
    plainReply(res, 413, BODY_TOO_LARGE);
  });
  if (!read.ok) {
    if (read.reason === "read-failed" && !res.headersSent) {
      plainReply(res, 400, CANT_FINISH_BODY);
    }
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(read.body.toString("utf8"));
  } catch {
    plainReply(res, 400, CANT_FINISH_BODY);
    return;
  }
  const durationMs = isRecord(payload) ? payload.durationMs : undefined;
  const mime = isRecord(payload) ? payload.mime : undefined;
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    typeof mime !== "string" ||
    mime === ""
  ) {
    plainReply(res, 400, CANT_FINISH_BODY);
    return;
  }
  const result = ingest.finishTake(takeId, { durationMs, mime });
  switch (result.status) {
    case "unknown":
      plainNotFound(res, true);
      return;
    case "finalizing":
      jsonReply(res, 202, { status: "finalizing" });
      return;
    case "gone":
      jsonReply(res, 410, { status: result.takeStatus, savedBytes: result.savedBytes });
      return;
  }
}

/**
 * `POST /api/takes/:id/delete-request` — the saved screen's "Not right?
 * Ask Josh to delete" control. Take-id bearer model, like the other take
 * routes: NO token is presented or checked, and an unknown take gets the
 * same plain 404 as every other unknown take. Any existing take — open,
 * finalized, failed — records a delete request (asking about a saved take
 * is the legitimate case). The row is inserted BEFORE the Telegram ping
 * (which is fire-and-await with failure contained: Josh's channel being
 * down must not cost the relative her confirmation), and the route answers
 * with the exact pinned copy. The app NEVER deletes anything: there is no
 * delete path in the codebase.
 *
 * Idempotent duplicate disposition: an already-open request for the same
 * take returns the same confirmation without inserting a second row and
 * without re-pinging Telegram (a double-tap / request storm stays one
 * ping); once Josh marks a request handled, a later tap opens a fresh one.
 * Take-scoped route, so it keys on its own per-take bucket.
 */
async function serveDeleteRequest(
  deps: HttpDeps,
  notify: Pick<Notify, "pingTelegram">,
  clock: Clock,
  log: (line: string) => void,
  req: IncomingMessage,
  res: ServerResponse,
  takeId: string,
): Promise<void> {
  await drainRequestBody(req);
  const take = deps.db.getTake(takeId);
  const person = take === undefined ? undefined : deps.db.getPerson(take.person_id);
  if (take === undefined || person === undefined) {
    plainNotFound(res, true);
    return;
  }
  const { created } = deps.db.recordDeleteRequest(
    take.id,
    take.person_id,
    new Date(clock.now()).toISOString(),
  );
  if (created) {
    // Fire-and-forget after the row is recorded: the confirmation never
    // waits on Telegram; failures are contained and logged.
    void Promise.resolve()
      .then(() => notify.pingTelegram(`Delete request: ${person.name} — take ${take.id}`))
      .catch((err) => {
        log(
          `delete request ping failed for take ${take.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }
  plainReply(res, 200, DELETE_REQUEST_CONFIRMATION);
}

/**
 * `POST /api/recover/start {email}` → 200 `{ok: true}` — byte-identical
 * for known, unknown, locked, and revoked addresses (no enumeration; the
 * response never waits on the mailer). A missing or non-string email is a
 * shape error, not an existence signal. Tokenless, so it rides the per-IP
 * rate bucket like every other tokenless route.
 */
async function serveRecoverStart(
  deps: HttpDeps,
  identity: Identity,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const read = await readBodyCapped(req, deps.cfg.limits.maxBodyBytes, () => {
    plainReply(res, 413, BODY_TOO_LARGE);
  });
  if (!read.ok) {
    if (read.reason === "read-failed" && !res.headersSent) {
      jsonReply(res, 400, { error: "malformed" });
    }
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(read.body.toString("utf8"));
  } catch {
    jsonReply(res, 400, { error: "malformed" });
    return;
  }
  const email = isRecord(payload) && typeof payload.email === "string" ? payload.email.trim() : null;
  if (email === null || email === "" || email.length > 254) {
    jsonReply(res, 400, { error: "malformed" });
    return;
  }
  identity.issueCode(email);
  jsonReply(res, 200, { ok: true });
}

/**
 * `POST /api/recover/check {email, code, token?}` → 200 `{ok:true}` (wall
 * verification on the CURRENT link) or 200 `{url}` (tokenless recovery:
 * fresh link; old one retired) / 400 `{error:"bad"}` / 429 `{error:"locked"}`.
 *
 * The two flows are split by whether the caller proves it holds a live
 * token for this person's page (spec §6.1a):
 *  - Wall verification (the walled page sends its URL's live token):
 *    verify the code, delete the one-time code, remember the verifying
 *    device, and leave the current link + device registry untouched — no
 *    issueToken, no clearDevices. The page reloads/re-renders the current
 *    `/r/:token`, which now passes the gate. A relative's second device
 *    must never kill device A's live link.
 *  - Tokenless recovery (no live token presented, or a token for another
 *    person): verify, delete the code, rotate the link and reset the
 *    device registry, and return the fresh URL.
 *
 * Both flows share the same per-email attempt/lockout account in
 * `identity.checkCode`. On success the route remembers the verifying
 * device (reusing an existing `vl_dev` cookie when present so a shared
 * iPad never stomps the other partner's cookie; fresh otherwise).
 */
async function serveRecoverCheck(
  deps: HttpDeps,
  identity: Identity,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const read = await readBodyCapped(req, deps.cfg.limits.maxBodyBytes, () => {
    plainReply(res, 413, BODY_TOO_LARGE);
  });
  if (!read.ok) {
    if (read.reason === "read-failed" && !res.headersSent) {
      jsonReply(res, 400, { error: "malformed" });
    }
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(read.body.toString("utf8"));
  } catch {
    jsonReply(res, 400, { error: "malformed" });
    return;
  }
  const email = isRecord(payload) && typeof payload.email === "string" ? payload.email.trim() : null;
  const code = isRecord(payload) && typeof payload.code === "string" ? payload.code : null;
  const presentedToken =
    isRecord(payload) && typeof payload.token === "string" && payload.token !== ""
      ? payload.token
      : null;
  if (email === null || email === "" || email.length > 254 || code === null) {
    jsonReply(res, 400, { error: "malformed" });
    return;
  }
  const emailPerson = deps.db.getPersonByEmail(email);
  const resolvedToken =
    presentedToken === null ? null : deps.db.lookupToken(presentedToken);
  const wallToken =
    resolvedToken !== null &&
    "person" in resolvedToken &&
    emailPerson !== undefined &&
    resolvedToken.person.id === emailPerson.id;
  const result = identity.checkCode(email, code, { recovery: !wallToken });
  if (result === "bad") {
    jsonReply(res, 400, { error: "bad" });
    return;
  }
  if (result === "locked") {
    jsonReply(res, 429, { error: "locked" });
    return;
  }
  const person = emailPerson ?? deps.db.getPersonByEmail(email);
  if (person === undefined) {
    // Unreachable in-process (checkCode just verified for this email), but
    // never hand out a success without a person to remember.
    jsonReply(res, 400, { error: "bad" });
    return;
  }
  const cookieId = parseDeviceCookie(req.headers.cookie) ?? generateDeviceId();
  identity.rememberDevice(person.id, cookieId);
  res.setHeader("set-cookie", deviceCookieHeader(cookieId));
  if ("url" in result) {
    jsonReply(res, 200, { url: result.url });
    return;
  }
  jsonReply(res, 200, { ok: true });
}

/** Read a request body up to `cap` bytes, then discard the rest (I5, bounded memory). */
type CappedBodyResult =
  | { ok: true; body: Buffer }
  | { ok: false; reason: "too-large" | "read-failed" };

/**
 * Reads the request body with a byte cap. The moment the cap is known to
 * be exceeded — a declared content-length already over, or the running
 * total passing it mid-stream — `onTooLarge` fires (the route answers
 * 413 at once, while the sender can still see it) and the rest of the
 * body is drained chunk-by-chunk and discarded, never buffered: memory
 * stays bounded no matter what the client sends. Draining rather than
 * destroying the socket keeps the 413 deliverable; a destroyed socket
 * can race the response and cost the client the pinned copy.
 */
async function readBodyCapped(
  req: IncomingMessage,
  cap: number,
  onTooLarge: () => void,
): Promise<CappedBodyResult> {
  const declared = contentLength(req);
  if (declared !== null && declared > cap) {
    onTooLarge();
    await discard(req);
    return { ok: false, reason: "too-large" };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let over = false;
  try {
    for await (const raw of req) {
      const chunk = raw as Buffer;
      if (over) {
        continue; // draining past the cap
      }
      total += chunk.length;
      if (total > cap) {
        over = true;
        chunks.length = 0; // release everything collected so far
        onTooLarge();
        continue;
      }
      chunks.push(chunk);
    }
  } catch {
    return over ? { ok: false, reason: "too-large" } : { ok: false, reason: "read-failed" };
  }
  if (over) {
    return { ok: false, reason: "too-large" };
  }
  return { ok: true, body: Buffer.concat(chunks) };
}

function contentLength(req: IncomingMessage): number | null {
  const raw = req.headers["content-length"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) {
    return null;
  }
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Consume the rest of a request, discarding every chunk (bounded memory). */
function discard(req: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on("data", () => {});
    req.on("end", () => resolve());
    req.on("error", () => resolve());
    req.on("close", () => resolve());
  });
}

/**
 * Early-error paths answer before reading the body; draining it (bounded,
 * discarded) first keeps the connection reusable instead of letting the
 * reply tear it down. Requests that cannot carry a body — no declared
 * content-length, no chunked transfer — skip it.
 */
async function drainRequestBody(req: IncomingMessage): Promise<void> {
  if (req.headers["transfer-encoding"] !== undefined) {
    await discard(req);
    return;
  }
  const declared = contentLength(req);
  if (declared !== null && declared > 0) {
    await discard(req);
  }
}

/** API JSON replies: application/json, no-store (the /api/ contract). */
function jsonReply(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

/** API plain-language replies: text/plain, no-store. */
function plainReply(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Serve a file from web/ at the URL's path, Content-Type by extension.
 * No cache headers: no-store is for API routes only — `noStore` is set by
 * callers whose request URL is under /api/. The resolve+startsWith check
 * keeps requests inside web/ even if a path ever survived URL
 * normalization.
 */
function serveStatic(pathname: string, res: ServerResponse, noStore = false): void {
  const target = resolve(WEB_ROOT, `.${pathname}`);
  if (!target.startsWith(WEB_ROOT + sep)) {
    plainNotFound(res, noStore);
    return;
  }
  let body: Buffer;
  try {
    body = readFileSync(target);
  } catch (err) {
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    // A missing static is routine; a broken shell — or any read failure
    // that is not ENOENT (EISDIR, permissions) — is a deploy problem the
    // operator needs on the record: valid tokens would otherwise 404
    // silently behind an unreadable index.html.
    if (pathname === "/index.html" || code !== "ENOENT") {
      console.error(`static read failed: ${target} (${code ?? "unknown"})`);
    }
    plainNotFound(res, noStore);
    return;
  }
  res.writeHead(200, { "content-type": CONTENT_TYPES[extname(target)] ?? "application/octet-stream" });
  res.end(body);
}

function plainNotFound(res: ServerResponse, noStore = false): void {
  const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
  if (noStore) {
    headers["cache-control"] = "no-store";
  }
  res.writeHead(404, headers);
  res.end(NOT_FOUND_BODY);
}

/** API routes carry `no-store` — 200s, 404s, and 429s alike; pages and statics never do. */
function isApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/");
}

/**
 * Sliding-window limiter over an in-memory Map: 60 hits per key per
 * minute. A swept interval prunes expired keys so long-tail visitors
 * don't accumulate; the interval is unref'd so it never keeps the
 * process alive. Rejected requests are not counted — the window slides
 * on allowed hits only. A max-entries belt (10k keys) sweeps expired
 * keys first and evicts the oldest insertion key if still full, so even
 * a path that mints legitimate new keys cannot grow memory without bound.
 */
export const MAX_RATE_LIMIT_KEYS = 10_000;

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys: number = MAX_RATE_LIMIT_KEYS,
  ) {
    const sweeper = setInterval(() => this.sweep(), this.windowMs);
    sweeper.unref();
  }

  /** Number of live bucket keys (diagnostics/tests). */
  size(): number {
    return this.hits.size;
  }

  /** Records a hit unless the key is over its limit; false = over. */
  allow(key: string, now = Date.now()): boolean {
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) {
      this.sweep(now);
      if (this.hits.size >= this.maxKeys) {
        const oldest = this.hits.keys().next().value;
        if (oldest !== undefined) {
          this.hits.delete(oldest);
        }
      }
    }
    const fresh = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.set(key, fresh);
    if (fresh.length >= this.limit) {
      return false;
    }
    fresh.push(now);
    return true;
  }

  private sweep(now = Date.now()): void {
    for (const [key, stamps] of this.hits) {
      const fresh = stamps.filter((t) => now - t < this.windowMs);
      if (fresh.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, fresh);
      }
    }
  }
}
