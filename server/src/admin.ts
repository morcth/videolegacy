import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.js";
import type { Db, Person } from "./db.js";
import { CODE_TTL_MS, DEVICE_WALL_TUNABLE } from "./identity.js";
import { isSafePersonName } from "./drive.js";
import type { Notify } from "./notify.js";
import { STUCK_PIPELINE_MS } from "./pipeline.js";
import { Router } from "./router.js";
import { redactTokenQuery } from "./redact.js";
import { realClock, type Clock } from "./timers.js";

/**
 * Task 12's tailnet-only admin surface (spec §6.6): a token-guarded,
 * framework-free HTML page + JSON API on `adminPort`. The server is bound
 * on the same interface semantics as Task 2 (index.ts binds both ports);
 * never expose it through the tunnel — Task 13 owns the final ingress /
 * trust decision.
 *
 * Auth: `x-admin-token` must equal `cfg.adminToken` (env ADMIN_TOKEN);
 * every wrong/missing token — and every request when ADMIN_TOKEN is empty
 * — answers the same plain 404 as an unknown path (never 401: do not
 * advertise the page). Credentials live only in env and are never rendered
 * into the HTML page; the page asks the operator for the token and sends
 * it back as the header.
 *
 * The app still has NO delete path for takes. Marking a delete request
 * `handled` is bookkeeping only; the take row/files/archive are untouched.
 */

export interface AdminDeps {
  db: Db;
  cfg: Config;
  /** Notify boundary the admin needs: the self-idempotent digest resend. */
  notify: Pick<Notify, "sendDigest">;
  /** Defaults to realClock; injected in tests for deterministic timestamps. */
  clock?: Clock;
  /** Error/log sink; defaults to console.error. Tests inject a capture. */
  log?: (line: string) => void;
}

export interface AdminPerson {
  id: number;
  name: string;
  email: string | null;
  slug: string;
  revoked: boolean;
  deviceCount: number;
}

export function effectiveTunables(db: Db, cfg: Config): { "identity.device_wall": boolean } {
  const stored = db.getTunable(DEVICE_WALL_TUNABLE);
  const deviceWall =
    stored === "true" ? true : stored === "false" ? false : cfg.identity.deviceWall;
  return { "identity.device_wall": deviceWall };
}

export function createAdminServer(deps: AdminDeps): Server {
  const db = deps.db;
  const cfg = deps.cfg;
  const notify = deps.notify;
  const clock = deps.clock ?? realClock;
  const log = deps.log ?? console.error;

  const nowIso = (): string => new Date(clock.now()).toISOString();

  const router = new Router()
    .add("GET", "/", (_req, res) => servePage(res))
    .add("GET", "/index.html", (_req, res) => servePage(res))
    .add("GET", "/api/people", (_req, res) => {
      jsonReply(res, 200, { people: db.listPeople().map((p) => toAdminPerson(db, p)) });
    })
    .add("POST", "/api/people", async (req, res) => {
      const body = await readJsonBody(req, res);
      if (body === undefined) return;
      if (!isRecord(body)) {
        jsonReply(res, 400, { error: "expected a JSON object" });
        return;
      }
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const emailRaw = typeof body.email === "string" ? body.email.trim() : "";
      if (name === "" || name.length > 200) {
        jsonReply(res, 400, { error: "a person needs a name" });
        return;
      }
      if (!isSafePersonName(name)) {
        jsonReply(res, 400, {
          error:
            "a name can't contain slashes or control characters, and can't start or end with a dot",
        });
        return;
      }
      if (emailRaw !== "" && !isPlausibleEmail(emailRaw)) {
        jsonReply(res, 400, { error: "a valid email address is required" });
        return;
      }
      const person = db.createPerson(name, emailRaw === "" ? undefined : emailRaw);
      const { url } = db.issueToken(person.id);
      jsonReply(res, 201, { person: toAdminPerson(db, person), url });
    })
    .add("POST", "/api/people/:id/revoke", (_req, res, params) => {
      const person = lookupPerson(db, params.id);
      if (person === undefined) {
        jsonReply(res, 404, { error: "no such person" });
        return;
      }
      db.revokeToken(person.id);
      db.setPersonRevoked(person.id, true);
      db.clearDevices(person.id);
      jsonReply(res, 200, { ok: true });
    })
    .add("POST", "/api/people/:id/reissue", (_req, res, params) => {
      const person = lookupPerson(db, params.id);
      if (person === undefined) {
        jsonReply(res, 404, { error: "no such person" });
        return;
      }
      // Task 8's watch-item: rotation = fresh tail + device-registry reset.
      // Reissue also clears the person-level revoked flag (admin re-issue
      // brings a revoked person back).
      db.setPersonRevoked(person.id, false);
      const { url } = db.issueToken(person.id);
      db.clearDevices(person.id);
      jsonReply(res, 200, { url });
    })
    .add("POST", "/api/people/:id/resend-link", (_req, res, params) => {
      const person = lookupPerson(db, params.id);
      if (person === undefined) {
        jsonReply(res, 404, { error: "no such person" });
        return;
      }
      if (person.revoked) {
        jsonReply(res, 409, { error: "this person is revoked — there is no link to re-send" });
        return;
      }
      // Zero-friction Josh channel #2: return the CURRENT link without
      // rotating or clearing the device registry. When the encrypted
      // current link cannot be recovered (no key at issue time, no active
      // token, or ADMIN_TOKEN changed), answer honestly instead of
      // silently rotating.
      const url = db.getCurrentLink(person.id);
      if (url === null) {
        jsonReply(res, 409, {
          error: "the current link can't be recovered — use reissue to send a fresh link",
        });
        return;
      }
      jsonReply(res, 200, { url });
    })
    .add("PUT", "/api/people/:id/email", async (req, res, params) => {
      const person = lookupPerson(db, params.id);
      if (person === undefined) {
        jsonReply(res, 404, { error: "no such person" });
        return;
      }
      const body = await readJsonBody(req, res);
      if (body === undefined) return;
      const email = isRecord(body) && typeof body.email === "string" ? body.email.trim() : "";
      if (!isPlausibleEmail(email)) {
        jsonReply(res, 400, { error: "a valid email address is required" });
        return;
      }
      db.recordEmail(person.id, email);
      jsonReply(res, 200, { ok: true, email });
    })
    .add("GET", "/api/takes", (_req, res) => {
      const names = new Map(db.listPeople().map((p) => [p.id, p.name]));
      jsonReply(res, 200, {
        takes: db.listAllTakes().map((take) => ({
          id: take.id,
          personId: take.person_id,
          personName: names.get(take.person_id) ?? `person ${take.person_id}`,
          kind: take.kind,
          status: take.status,
          startedAt: take.started_at,
          bytes: take.bytes,
          duration: take.duration,
          watchUrl: take.watch_url,
        })),
      });
    })
    .add("GET", "/api/staging", (_req, res) => {
      const cutoffIso = new Date(clock.now() - STUCK_PIPELINE_MS).toISOString();
      const names = new Map(db.listPeople().map((p) => [p.id, p.name]));
      const staging = db.listStuckPipelineTakes(cutoffIso).map((stuck) => {
        const take = db.getTake(stuck.id);
        return {
          id: stuck.id,
          status: stuck.status,
          personId: take?.person_id ?? null,
          personName:
            take === undefined
              ? null
              : (names.get(take.person_id) ?? `person ${take.person_id}`),
          kind: take?.kind ?? null,
          startedAt: take?.started_at ?? null,
          bytes: take?.bytes ?? null,
        };
      });
      jsonReply(res, 200, { staging });
    })
    .add("GET", "/api/delete-requests", (_req, res) => {
      jsonReply(res, 200, {
        requests: db.listDeleteRequests().map((r) => ({
          id: r.id,
          personId: r.person_id,
          personName: r.person_name,
          takeId: r.take_id,
          requestedAt: r.requested_at,
          status: r.status,
          handledAt: r.handled_at,
        })),
      });
    })
    .add("POST", "/api/delete-requests/:id/handled", (_req, res, params) => {
      const id = parseId(params.id);
      const row = id === null ? undefined : db.getDeleteRequest(id);
      if (row === undefined) {
        jsonReply(res, 404, { error: "no such delete request" });
        return;
      }
      const changed = db.markDeleteRequestHandled(row.id, nowIso());
      jsonReply(res, 200, { ok: true, changed });
    })
    .add("GET", "/api/recovery-attempts", (_req, res) => {
      jsonReply(res, 200, { attempts: recoveryAttempts(db, clock) });
    })
    .add("POST", "/api/digest/resend", async (req, res) => {
      const body = await readJsonBody(req, res);
      if (body === undefined) return;
      const url = new URL(req.url ?? "/", "http://admin.local");
      const force =
        (isRecord(body) && body.force === true) ||
        url.searchParams.get("force") === "true" ||
        url.searchParams.get("force") === "1";
      let result: Awaited<ReturnType<Notify["sendDigest"]>>;
      try {
        result = await notify.sendDigest({ force });
      } catch (err) {
        console.error(
          `admin digest resend failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        jsonReply(res, 500, { error: "the digest could not be sent right now" });
        return;
      }
      if (result && result.sent === false) {
        jsonReply(res, 200, { sent: false, reason: result.reason });
        return;
      }
      jsonReply(res, 200, { sent: true });
    })
    .add("GET", "/api/tunables", (_req, res) => {
      jsonReply(res, 200, { tunables: effectiveTunables(db, cfg) });
    })
    .add("PUT", "/api/tunables", async (req, res) => {
      const body = await readJsonBody(req, res);
      if (body === undefined) return;
      if (!isRecord(body)) {
        jsonReply(res, 400, { error: "expected a JSON object" });
        return;
      }
      const patch = isRecord(body.tunables) ? body.tunables : body;
      const updates: Array<[string, boolean]> = [];
      for (const [key, value] of Object.entries(patch)) {
        if (key !== DEVICE_WALL_TUNABLE) {
          jsonReply(res, 400, { error: `unknown tunable: ${key}` });
          return;
        }
        if (typeof value !== "boolean") {
          jsonReply(res, 400, { error: `${key} must be true or false` });
          return;
        }
        updates.push([key, value]);
      }
      for (const [key, value] of updates) {
        db.setTunable(key, String(value));
      }
      jsonReply(res, 200, { tunables: effectiveTunables(db, cfg) });
    });

  return createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!authorized(req, cfg.adminToken)) {
        adminNotFound(res);
        return;
      }
      const url = new URL(req.url ?? "/", "http://admin.local");
      const route = router.lookup(req.method ?? "GET", url.pathname);
      if (route === null) {
        adminNotFound(res);
        return;
      }
      await route.handler(req, res, route.params);
    } catch (err) {
      log(
        `admin request failed: ${req.method} ${redactTokenQuery(req.url ?? "/")}: ${
          err instanceof Error ? err.stack : String(err)
        }`,
      );
      if (!res.headersSent) {
        jsonReply(res, 500, { error: "something went wrong on the admin server" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }
}

function toAdminPerson(db: Db, person: Person): AdminPerson {
  return {
    id: person.id,
    name: person.name,
    email: person.email ?? null,
    slug: person.slug,
    revoked: person.revoked,
    deviceCount: db.countDevices(person.id),
  };
}

function lookupPerson(db: Db, rawId: string): Person | undefined {
  const id = parseId(rawId);
  return id === null ? undefined : db.getPerson(id);
}

function parseId(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** Constant-time credential comparison; empty configured token never matches. */
function authorized(req: IncomingMessage, configured: string): boolean {
  if (configured === "") return false;
  const raw = req.headers["x-admin-token"];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (provided === undefined) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(configured).digest();
  return timingSafeEqual(a, b);
}

function adminNotFound(res: ServerResponse): void {
  res.writeHead(404, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end("Not found");
}

function jsonReply(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

type JsonBodyResult = { ok: true; body: unknown } | { ok: false };

/** Read a bounded JSON body; replies 400/413 itself and returns ok:false. */
async function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<unknown | undefined> {
  const result = await readJsonBodyResult(req, res);
  return result.ok ? result.body : undefined;
}

async function readJsonBodyResult(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<JsonBodyResult> {
  const cap = 1_000_000;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const raw of req) {
      const chunk = raw as Buffer;
      total += chunk.length;
      if (total > cap) {
        jsonReply(res, 413, { error: "request body is too large" });
        return { ok: false };
      }
      chunks.push(chunk);
    }
  } catch {
    jsonReply(res, 400, { error: "malformed request body" });
    return { ok: false };
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") {
    return { ok: true, body: {} };
  }
  try {
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    jsonReply(res, 400, { error: "malformed request body" });
    return { ok: false };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pragmatic email-shape check matching the copy's claim ("a valid email
 * address is required"): total ≤254 chars, no whitespace, exactly one `@`,
 * non-empty local part, non-empty domain containing a dot and not
 * starting/ending with one or containing `..`. Deliberately not an RFC
 * gauntlet — the app only needs an address that can receive codes/mail.
 */
function isPlausibleEmail(email: string): boolean {
  if (email === "" || email.length > 254 || /\s/.test(email)) return false;
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (local === "" || domain === "") return false;
  if (!domain.includes(".")) return false;
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return false;
  return true;
}

export interface RecoveryAttemptView {
  personId: number;
  personName: string;
  at: string;
  kind: "code-sent" | "code-completed";
  status: "completed" | "failed" | "pending";
  failed: boolean;
  attempts?: number;
  lockedUntil?: string | null;
}

/**
 * Reconstruct recovery attempts from the system-event log (`code-sent` /
 * `code-completed`, detail = person id). A send followed by another send
 * for the same person without a completion is marked failed; a send that
 * completes is completed; an outstanding send is failed once expired
 * (CODE_TTL_MS), locked, or after wrong attempts, otherwise pending.
 */
function recoveryAttempts(db: Db, clock: Clock): RecoveryAttemptView[] {
  const names = new Map(db.listPeople().map((p) => [p.id, p.name]));
  const nameFor = (id: number): string => names.get(id) ?? `person ${id}`;
  const events = db
    .listSystemEvents()
    .filter((e) => e.kind === "code-sent" || e.kind === "code-completed");
  const awaiting = new Map<number, string>();
  const attempts: RecoveryAttemptView[] = [];
  for (const event of events) {
    const personId = Number(event.detail);
    if (!Number.isInteger(personId)) continue;
    if (event.kind === "code-sent") {
      const previousAt = awaiting.get(personId);
      if (previousAt !== undefined) {
        attempts.push({
          personId,
          personName: nameFor(personId),
          at: previousAt,
          kind: "code-sent",
          status: "failed",
          failed: true,
        });
      }
      awaiting.set(personId, event.at);
    } else {
      awaiting.delete(personId);
      attempts.push({
        personId,
        personName: nameFor(personId),
        at: event.at,
        kind: "code-completed",
        status: "completed",
        failed: false,
      });
    }
  }
  const now = clock.now();
  for (const [personId, sentAt] of awaiting) {
    const personEmail = db.getPerson(personId)?.email;
    const row = personEmail === undefined ? undefined : db.getRecoveryAttemptsForEmail(personEmail);
    const locked =
      row?.locked_until !== undefined &&
      row.locked_until !== null &&
      now < Date.parse(row.locked_until);
    const expired = Number.isFinite(Date.parse(sentAt)) && now > Date.parse(sentAt) + CODE_TTL_MS;
    const failed = locked || (row?.attempts ?? 0) > 0 || expired;
    attempts.push({
      personId,
      personName: nameFor(personId),
      at: sentAt,
      kind: "code-sent",
      status: failed ? "failed" : "pending",
      failed,
      attempts: row?.attempts ?? 0,
      lockedUntil: row?.locked_until ?? null,
    });
  }
  attempts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return attempts;
}

// ---------------------------------------------------------------------------
// The admin page — string-built HTML, no framework, no embedded secrets.
// ---------------------------------------------------------------------------

function servePage(res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(ADMIN_PAGE);
}

const ADMIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Family Stories — admin</title>
<style>
  body { font-family: system-ui, sans-serif; font-size: 18px; line-height: 1.45; margin: 1.5rem; max-width: 1100px; }
  h1 { margin-bottom: 0.25rem; }
  h2 { margin-top: 2rem; border-bottom: 1px solid #ccc; padding-bottom: 0.25rem; }
  table { border-collapse: collapse; width: 100%; margin-top: 0.5rem; }
  th, td { text-align: left; border-bottom: 1px solid #ddd; padding: 0.35rem 0.5rem; vertical-align: top; font-size: 15px; }
  button, input { font-size: 15px; padding: 0.25rem 0.5rem; }
  pre { background: #f5f5f5; padding: 0.5rem; white-space: pre-wrap; word-break: break-all; }
  .failed { color: #a00; font-weight: 700; }
  .muted { color: #555; font-size: 14px; }
  form.inline { display: inline-flex; gap: 0.35rem; align-items: center; flex-wrap: wrap; }
</style>
</head>
<body>
<h1>Family Stories — admin</h1>
<p class="muted">Tailnet-only operator page. The token stays in your browser and is sent as the x-admin-token header; it is never written into this page.</p>
<p><label for="admin-token">Admin token</label> <input id="admin-token" type="password" autocomplete="off" size="32"> <button id="load">Load</button></p>
<p id="status" class="muted"></p>
<pre id="link-out" hidden></pre>

<h2>People</h2>
<form id="add-person" class="inline">
  <input id="new-name" placeholder="Name" required>
  <input id="new-email" type="email" placeholder="Email (optional)">
  <button type="submit">Add person</button>
</form>
<table>
  <thead><tr><th>Name</th><th>Email</th><th>Link</th><th>Devices</th></tr></thead>
  <tbody id="people-body"></tbody>
</table>

<h2>Takes</h2>
<table>
  <thead><tr><th>Take</th><th>Person</th><th>Kind</th><th>Status</th><th>Started</th><th>Bytes</th></tr></thead>
  <tbody id="takes-body"></tbody>
</table>

<h2>Staging</h2>
<table>
  <thead><tr><th>Take</th><th>Person</th><th>Status</th><th>Started</th></tr></thead>
  <tbody id="staging-body"></tbody>
</table>

<h2>Delete requests</h2>
<table>
  <thead><tr><th>Person</th><th>Take</th><th>Requested</th><th>Status</th><th></th></tr></thead>
  <tbody id="delete-body"></tbody>
</table>

<h2>Recovery attempts</h2>
<table>
  <thead><tr><th>Person</th><th>Event</th><th>At</th><th>Status</th></tr></thead>
  <tbody id="recovery-body"></tbody>
</table>

<h2>Tunables</h2>
<form id="tunables-form" class="inline">
  <label><input id="device-wall" type="checkbox"> identity.device_wall</label>
  <button type="submit">Save tunables</button>
</form>

<h2>Digest</h2>
<button id="resend-digest">Send now (bypasses today's marker)</button>

<script>
(function () {
  var tokenInput = document.getElementById('admin-token');
  var statusLine = document.getElementById('status');
  var linkOut = document.getElementById('link-out');

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function setStatus(text) { statusLine.textContent = text; }

  async function api(path, opts) {
    var options = opts || {};
    var headers = { 'x-admin-token': tokenInput.value };
    var body;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    var res = await fetch(path, { method: options.method || 'GET', headers: headers, body: body });
    var text = await res.text();
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) {
      var msg = data && data.error ? data.error : ('Request failed (' + res.status + ')');
      throw new Error(msg);
    }
    return data;
  }

  function showLink(url) {
    linkOut.hidden = false;
    linkOut.textContent = url;
  }

  async function refresh() {
    try {
      var results = await Promise.all([
        api('/api/people'),
        api('/api/takes'),
        api('/api/staging'),
        api('/api/delete-requests'),
        api('/api/recovery-attempts'),
        api('/api/tunables')
      ]);
      renderPeople(results[0].people || []);
      renderTakes(results[1].takes || []);
      renderStaging(results[2].staging || []);
      renderDeleteRequests(results[3].requests || []);
      renderRecovery(results[4].attempts || []);
      document.getElementById('device-wall').checked = !!results[5].tunables['identity.device_wall'];
      setStatus('Loaded.');
    } catch (err) {
      setStatus(err.message || 'Could not load.');
    }
  }

  function renderPeople(people) {
    var body = document.getElementById('people-body');
    body.innerHTML = people.map(function (p) {
      return '<tr>' +
        '<td>' + esc(p.name) + (p.revoked ? ' (revoked)' : '') + '</td>' +
        '<td><input type="email" data-email-id="' + esc(p.id) + '" value="' + esc(p.email || '') + '"> ' +
          '<button data-save-email="' + esc(p.id) + '">Save email</button></td>' +
        '<td><button data-resend="' + esc(p.id) + '">Re-send link</button> ' +
          '<button data-revoke="' + esc(p.id) + '">Revoke</button> ' +
          '<button data-reissue="' + esc(p.id) + '">Revoke &amp; reissue</button></td>' +
        '<td>' + esc(p.deviceCount) + '</td>' +
        '</tr>';
    }).join('');
    body.querySelectorAll('[data-save-email]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-save-email');
        var input = body.querySelector('[data-email-id="' + id + '"]');
        try {
          await api('/api/people/' + id + '/email', { method: 'PUT', body: { email: input.value } });
          await refresh();
          setStatus('Email saved.');
        } catch (err) { setStatus(err.message); }
      });
    });
    body.querySelectorAll('[data-resend]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-resend');
        try {
          var data = await api('/api/people/' + id + '/resend-link', { method: 'POST' });
          showLink(data.url);
          setStatus('Current link (not rotated).');
        } catch (err) { setStatus(err.message); }
      });
    });
    body.querySelectorAll('[data-revoke]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-revoke');
        try {
          await api('/api/people/' + id + '/revoke', { method: 'POST' });
          await refresh();
          setStatus('Link revoked; devices reset.');
        } catch (err) { setStatus(err.message); }
      });
    });
    body.querySelectorAll('[data-reissue]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-reissue');
        try {
          var data = await api('/api/people/' + id + '/reissue', { method: 'POST' });
          showLink(data.url);
          await refresh();
          setStatus('New link issued; remembered devices reset.');
        } catch (err) { setStatus(err.message); }
      });
    });
  }

  function renderTakes(takes) {
    document.getElementById('takes-body').innerHTML = takes.map(function (t) {
      return '<tr><td>' + esc(t.id) + '</td><td>' + esc(t.personName) + '</td><td>' + esc(t.kind) +
        '</td><td>' + esc(t.status) + '</td><td>' + esc(t.startedAt) + '</td><td>' + esc(t.bytes) +
        '</td></tr>';
    }).join('');
  }

  function renderStaging(staging) {
    document.getElementById('staging-body').innerHTML = staging.map(function (t) {
      return '<tr><td>' + esc(t.id) + '</td><td>' + esc(t.personName) + '</td><td>' + esc(t.status) +
        '</td><td>' + esc(t.startedAt) + '</td></tr>';
    }).join('');
  }

  function renderDeleteRequests(requests) {
    var body = document.getElementById('delete-body');
    body.innerHTML = requests.map(function (r) {
      var action = r.status === 'open'
        ? '<button data-handled="' + esc(r.id) + '">Mark handled</button>'
        : '';
      return '<tr><td>' + esc(r.personName) + '</td><td>' + esc(r.takeId) + '</td><td>' +
        esc(r.requestedAt) + '</td><td>' + esc(r.status) + '</td><td>' + action + '</td></tr>';
    }).join('');
    body.querySelectorAll('[data-handled]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-handled');
        try {
          await api('/api/delete-requests/' + id + '/handled', { method: 'POST' });
          await refresh();
          setStatus('Marked handled (the take itself is untouched).');
        } catch (err) { setStatus(err.message); }
      });
    });
  }

  function renderRecovery(attempts) {
    document.getElementById('recovery-body').innerHTML = attempts.map(function (a) {
      var cls = a.failed ? ' class="failed"' : '';
      return '<tr><td>' + esc(a.personName) + '</td><td>' + esc(a.kind) + '</td><td>' + esc(a.at) +
        '</td><td' + cls + '>' + esc(a.status) + '</td></tr>';
    }).join('');
  }

  document.getElementById('load').addEventListener('click', function () { void refresh(); });
  document.getElementById('add-person').addEventListener('submit', async function (event) {
    event.preventDefault();
    var name = document.getElementById('new-name').value;
    var email = document.getElementById('new-email').value;
    try {
      var data = await api('/api/people', { method: 'POST', body: { name: name, email: email } });
      showLink(data.url);
      await refresh();
      setStatus('Person added. Text them the link above.');
    } catch (err) { setStatus(err.message); }
  });
  document.getElementById('tunables-form').addEventListener('submit', async function (event) {
    event.preventDefault();
    try {
      await api('/api/tunables', {
        method: 'PUT',
        body: { 'identity.device_wall': document.getElementById('device-wall').checked }
      });
      await refresh();
      setStatus('Tunables saved.');
    } catch (err) { setStatus(err.message); }
  });
  document.getElementById('resend-digest').addEventListener('click', async function () {
    try {
      var data = await api('/api/digest/resend', { method: 'POST', body: { force: true } });
      if (data && data.sent === true) {
        setStatus('Digest sent now (bypassed today\\'s marker).');
      } else {
        setStatus('Digest not sent: ' + (data && data.reason ? data.reason : 'unknown reason'));
      }
    } catch (err) { setStatus(err.message); }
  });
})();
</script>
</body>
</html>
`;
