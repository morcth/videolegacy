# Family Stories (videolegacy) v1 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the approved capture funnel: per-person link → browser-recorded video/voice → chunked upload → Drive archive (with local mirror), arrival mail + digest, delete requests, admin page.

**Architecture:** One Node/TS service (HTTP, ingest, pipeline, drive, notify, admin) + a no-build vanilla-JS recording page; ffmpeg + rclone as child processes; SQLite state; Cloudflare Tunnel ingress; throwaway accounts for all build-time verification.

**Tech Stack:** Node 26 LTS (Active LTS since 2026-10-28; host image `oc-node:26`; Dockerfile pins `node:26-slim`), TypeScript (tsc → dist), `node:http` + a small router (no framework — §8 latitude), better-sqlite3, nodemailer (Brevo SMTP), Telegram via plain `fetch`, node:test + node:assert, Playwright (dev-only, Chromium fake media), Docker Compose. Dependency versions are resolved at Task 1 — current stable majors only, no pre-releases — and pinned with a committed lockfile.

**Spec:** `docs/superpowers/specs/2026-12-13-videolegacy-design.md` (approved — the plan argues from it; executors read both).

## Global Constraints

Copied verbatim from the spec; every task implicitly includes this section.

- **TDD:** failing test written and run before each implementation change; tests committed with the change.
- **Device floor:** iOS 18+ / current Android Chrome. No legacy capture, no file-upload path; below-floor devices get the plain-language page.
- **Capture:** `getUserMedia` 1280×720 ideal, `frameRate` ideal 30, `facingMode: "user"`, audio with echoCancellation+noiseSuppression; `videoBitsPerSecond: 1_500_000`, `audioBitsPerSecond: 96_000` (voice 64_000); `start(1000)`; mimeType ladder `video/mp4;codecs="avc1.42E01E,mp4a.40.2"` → `video/mp4` → `video/webm;codecs=vp8,opus` (voice: `audio/mp4;codecs=mp4a.40.2` → `audio/webm;codecs=opus`), probed at runtime, never assumed; server trusts only ffprobe.
- **Upload:** request bodies ≤ 15 MB (I5; CF hard cap 100 MB); queue cap ~30 MB (I1); heartbeat 15 s; server finalize backstop 30 min of silence; take cap 60 min, warn at 58; 409 = resync, 410 = finalized; backoff 1s→2s→5s→10s→30s cap.
- **Tokens:** `slug-tail`; slug readable, zero security value; tail = 12 chars from a 32-symbol unambiguous alphabet (no 0/O, 1/l/I) = 60 bits; sha256 at rest; one active token per person; rotation keeps the slug, mints a fresh tail; take IDs unguessable, token-grade; rate limits per token: 60 req/min, 20 takes/day, 2 GB/day; slug-match/tail-miss → "looks mistyped" hint that reveals nothing.
- **Identity ladder (v1):** first-device grace (fresh/rotated token: first device registers silently); every other device: one 6-digit email code (15-min TTL, hashed, ≤5 attempts, per-email lockout, no-enumeration), then remembered; cookie HttpOnly, Secure, SameSite=Lax, opaque 128-bit id stored hashed, ~1-year sliding renewal; `identity.device_wall` runtime flag default **on**; rotation resets the device registry (person-scoped); verification never per session, per take, or on the confirmation screen; recovery ("email me my link") rotates the tail; admin re-send = the Josh channel.
- **Pipeline:** upload original verbatim **before** any re-encode (I4); MP4/avc1/AAC → remux only `-c copy -movflags +faststart`; WebM → x264 veryfast, 1.5M, 96k AAC, `nice -n 19`, `ionice -c3`, `-threads 2`; container `--cpus 1.5`, `mem_limit 1g`; rclone `--transfers 1`, `--drive-chunk-size 8M`; I3 nothing deleted until its Drive copy is verified; I6 local mirror is the second location of record — never pruned, weekly `rclone check` reconcile with drift alert.
- **Drive layout:** `Family Stories/<Person>/<YYYY>/<YYYY-MM-DD HHmm> — video.mp4` + JSON sidecar (sha256, duration, device, take id); `originals/` only for re-encoded takes; MP4-native takes never duplicated; share link via `rclone link`; `copyRequiresWriterPermission` best-effort only (runbook verifies on the real account).
- **Notify:** Brevo free SMTP (300/day); arrival email with watch link + new-device flag; Monday digest (takes, minutes, days-silent 60+ marker, stuck staging, open delete requests, codes sent vs completed, mirror size + drift, storage, incidents, once-a-year archive-account sign-in reminder); Telegram ping for delete requests; the app never deletes takes.
- **UI rules:** big type (≥18pt), high contrast, one primary action; no error codes, no jargon, no file pickers, no share affordance, neutral `og:` metadata; "Nothing was lost" only when the queue flushed; English.
- **Builder rules:** no production credentials — throwaway accounts only; production wiring (OAuth client, domain/tunnel, bot token, Brevo, permission verification) is a runbook step with evidence; **work lands on `staging`, push `origin staging` after each task; Josh merges `staging` → `main` himself; `main`/`production`/`release*` protected; no force-push, ever.**
- **Versions (owner rule, 2026-12-13, non-negotiable):** nothing older than needed. **Node 26 LTS** everywhere — Node 22 is maintenance-only (CVE fixes, EOL 2027-04-30). At Task 1, resolve the current stable major of every dependency (better-sqlite3, nodemailer, typescript, playwright, @types/node) and pin them in package.json with the lockfile committed; state each pinned version in the commit message; **no pre-releases.**
- **Telegram scope (owner rule, 2026-12-13, non-negotiable):** Telegram is the **delete-request channel only**. Arrival notice, Monday digest, and the annual archive-account reminder are email/Brevo. Do not add Telegram notifications of any other kind unless the owner asks.
- **Ledger discipline (profile rule):** findings from each task's review are fixed in that task; widening the file list is expected; the session ledger records dispositions.
- **Scope guard:** the plan implements the spec — nothing more. Playback = link column + list view + Telegram message; anything beyond is a new decision.

## File Structure

```
web/                       # the recording page — no build step, plain JS + JSDoc
  index.html               #   three states, served at /r/:token
  recorder.js              #   state machine, capture, wake lock, UI (browser)
  upload-queue.js          #   pure ES module: batching/offsets/backoff (node-testable)
server/
  src/
    config.ts              #   env + tunables (incl. identity.device_wall)
    tokens.ts              #   slug-tail generation, hashing, take ids
    db.ts                  #   better-sqlite3: open/migrate + all queries
    router.ts              #   ~40-line node:http router
    http.ts                #   public routes + static web/, rate limits, health
    ingest.ts              #   take lifecycle, append+journal, heartbeat, backstop
    identity.ts            #   device cookie, grace, codes, recovery
    pipeline.ts            #   ffprobe, remux/transcode, single-flight worker
    drive.ts               #   rclone wrapper, verify, link, mirror reconcile
    notify.ts              #   Brevo email, digest, Telegram, schedules
    admin.ts               #   tailnet-only admin page + API, delete-request API
    index.ts               #   wiring, timers, signal handling
  test/                    #   node:test suites (compiled to dist/)
  Dockerfile               #   node:26-slim + ffmpeg + rclone
web/test/upload-queue.test.mjs
e2e/record.spec.ts         #   Playwright, fake media device
deploy/
  docker-compose.yml       #   server (limits) + cloudflared, volumes data/ + db
  cloudflared.yml
  RUNBOOK.md               #   Josh-executed production wiring + evidence checks
docs/PILOT.md              #   real-device pilot matrix + acceptance criteria
README.md
```

## Review Focus

The five input classes the spec implies that task tests must pin (each named test lives in the owning task):

1. **A retry of an already-acked chunk must not double-append** (spec §6.3 idempotency). Test: `ingest.test.ts :: "retry of an acked chunk is idempotent 200, not a second append"` (Task 3).
2. **Oversized/irregular chunks (15–50 MB single blobs) must be sliced by size, never trusted by cadence; the 30 MB queue cap must signal a polite stop** (C6, I1, I5). Tests: `upload-queue.test.mjs :: "slices a 40 MB blob into ≤15 MB batches"` and `:: "cap overflow emits stop before exceeding 30 MB"` (Task 5).
3. **An accepted chunk survives a process crash** (I2). Test: `ingest.test.ts :: "accepted chunks survive reopen after simulated crash"` (Task 4).
4. **Second device codes once; first device never codes; cookie expiry re-codes; rotation resets the registry** (§6.1a). Tests: `identity.test.ts :: grace / second-device / sliding-renewal / rotation-resets` (Task 8).
5. **Drive verification precedes retention; mirror reconcile detects drift; nothing is pruned** (I3, I6). Test: `drive.test.ts :: "reconcile flags missing mirror file and deletes nothing"` (Task 10).

Browser behaviours that no headless test can honestly pin (Android screen-lock continuation, iOS tab discard, Safari camera-pause chunks) are acceptance criteria in `docs/PILOT.md` (Task 13) — the spec says iOS is not honestly testable headless.

---

### Task 1: Scaffold, config, tokens, people store

**Files:**
- Create: `package.json`, `tsconfig.json`, `server/src/config.ts`, `server/src/tokens.ts`, `server/src/db.ts`, `server/test/tokens.test.ts`, `server/test/db.test.ts`, `.gitignore`

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv): Config` (Config per plan file-structure comment; defaults: `port 8080`, `adminPort 8081`, `identity.deviceWall true`, `limits.maxBodyBytes 15_728_640`, `limits.queueCapBytes 30_000_000`, `limits.takeCapMinutes 60`, `limits.backstopMinutes 30`); `generateTail(len?: number): string`; `slugify(name: string): string`; `hashToken(token: string): string` (sha256 hex); `generateTakeId(): string` (16 chars, token-grade alphabet); `openDb(path: string): Db`; `Db.createPerson(name: string, email?: string): Person`; `Db.issueToken(personId: number): { slug: string; url: string }`; `Db.revokeToken(personId: number): void`; `Db.lookupToken(token: string): { person: Person } | { mistyped: true } | null`; `Db.recordEmail(personId: number, email: string): void`. Person: `{ id: number; name: string; email?: string; slug: string; revoked: boolean }`.

- [ ] **Step 1: Write failing tests** — `server/test/tokens.test.ts`: `generateTail` returns 12 chars, all from the 32-symbol unambiguous alphabet, no 0/O/1/l/I; two calls differ; `generateTakeId` same properties at 16 chars. `server/test/db.test.ts`: `issueToken` stores sha256 (raw token not in file bytes), rotation keeps the slug and invalidates the old token (old `lookupToken` → null), a second person may share a slug with a distinct working token, `lookupToken` with correct slug + wrong tail → `{ mistyped: true }`, `recordEmail` round-trips.
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`. Expected: module-not-found failures.
- [ ] **Step 3: Implement** — package.json scripts `build` (tsc), `test` (`node --test dist/server/test/`); **resolve dependencies per the versions rule: current stable major of each (`npm install better-sqlite3 nodemailer`, `npm install -D typescript @types/node playwright`), rejecting pre-release dist-tags; `engines: { node: ">=26" }`; `package-lock.json` committed**; tsconfig → `dist/`, strict; config.ts reads env with spec defaults; tokens.ts (crypto.randomBytes → rejection-sampled alphabet); db.ts (better-sqlite3, migrations table, schema: `people`, `tokens` (hash, slug, active), later migrations additive).
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`. Expected: all green.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: scaffold, config, slug-tail tokens, people store (deps: <name@version for each — resolved stable majors>)" && git push origin staging`

### Task 2: HTTP server, /r/:token, person API, rate limits, health

**Files:**
- Create: `server/src/router.ts`, `server/src/http.ts`, `server/src/index.ts`, `web/index.html` (placeholder shell), `server/test/http.test.ts`
- Modify: `package.json` (start script)

**Interfaces:**
- Consumes: `loadConfig`, `Db.lookupToken` (Task 1).
- Produces: `createHttpServer(deps: { db: Db; cfg: Config; dataDir: string }): { publicServer: http.Server; adminServer: http.Server }`; routes: `GET /r/:token` → serves `web/index.html`; `GET /api/person` (token → `{ name, history: TakeSummary[] }`); `GET /api/health` → 200 `{ ok: true }`; 404 otherwise; per-token rate limit middleware (60 req/min keyed token-hash+IP, 429 with plain-language body); `start()` in index.ts binds both ports.

- [ ] **Step 1: Write failing tests** — `http.test.ts` (starts server on ephemeral port): valid token serves the page (200, `text/html`); unknown token serves the mistyped page (its copy contains "ask Josh to re-send"); `lookupToken` never appears in responses; `/api/health` returns 200; 61 rapid requests → one 429.
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — router.ts (method+pattern match, params); http.ts (token middleware, static file serve, rate limiter in-memory Map with sweep); index.ts wires db+config and starts both servers.
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: http server, /r/:token, person api, rate limits, health" && git push origin staging`

### Task 3: Ingest — take creation and chunk append journal

**Files:**
- Create: `server/src/ingest.ts`, `server/test/ingest.test.ts`
- Modify: `server/src/http.ts` (routes below), `server/src/db.ts` (takes/journal tables)

**Interfaces:**
- Consumes: `Db`, `Config` (limits), Task 2 router.
- Produces: `createTake(personId: number, kind: "video" | "voice"): Take`; `appendChunk(takeId: string, offset: number, body: Buffer, sha256: string): { status: "appended" | "resync" | "gone"; nextOffset: number }`; `getTakeStatus(takeId: string): { status: string; watchUrl?: string }`; routes: `POST /api/takes` `{token, kind}` → `{takeId, nextOffset: 0}`; `PUT /api/takes/:id/chunk?offset=N` (raw body, `X-SHA256` header) → 200/409/410 as spec §6.3; body > `limits.maxBodyBytes` → 413 with plain-language body. Journal: last 8 accepted `(offset, length, sha256)` per take; file appends via fd with `fsync` after each accepted chunk (I2).

- [ ] **Step 1: Write failing tests** — sequential appends produce a byte-identical concatenation; offset mismatch → `{status: "resync"}` (409) with the server's true offset; retry of an acked (offset, length, sha256) → 200 idempotent, file size unchanged (Review Focus #1); append after finalize → 410 `gone`; body over 15 MB → 413; take id characters pass the token-grade alphabet test.
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — ingest.ts (take file per id under `dataDir/takes/`, append-only fd, journal in SQLite, single-writer); http.ts routes with token auth from Task 2.
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: ingest — take creation, chunk append journal, 409/410, 15MB cap" && git push origin staging`

### Task 4: Ingest — heartbeat, 30-minute backstop, finish, open-take banner

**Files:**
- Modify: `server/src/ingest.ts`, `server/src/index.ts` (backstop sweep timer), `server/test/ingest.test.ts`
- Create: `server/src/timers.ts` (injectable clock)

**Interfaces:**
- Consumes: Task 3 ingest.
- Produces: `heartbeat(takeId: string): void` (route `PUT /api/takes/:id/heartbeat`); `finishTake(takeId: string, meta: { durationMs: number; mime: string }): void` (route `POST /api/takes/:id/finish` → 202; triggers pipeline hook, Task 9 wires it); `staleTakes(minutes: number): Take[]` + `autoFinalizeStale(minutes: number): number` — sweep run at boot and every 60 s; `openTakeForPerson(personId: number): Take | null` (used by `/api/person` in Task 2 for the reload banner). Timers injectable: tests pass a fake clock.

- [ ] **Step 1: Write failing tests** — heartbeat resets `lastSeenAt`; a take silent for 30 fake-minutes is auto-finalized and returns 410 to later appends; a take silent for 10 fake-minutes stays open (Android-lock/network-drop must continue — spec §6.3); `finishTake` sets status `finalizing` then `saved`-pending-pipeline; **crash durability (Review Focus #3): append two chunks, close Db and re-open from disk, reopen the take file — bytes and journal intact.**
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — timers.ts (`now(): number` injectable); sweep in index.ts; finish transitions; open-take query joins takes by person.
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: heartbeat, 30-min finalize backstop, finish, open-take banner api" && git push origin staging`

### Task 5: Upload queue (pure browser module, node-tested)

**Files:**
- Create: `web/upload-queue.js`, `web/test/upload-queue.test.mjs`

**Interfaces:**
- Produces (ES module, JSDoc-typed): `createUploadQueue(opts)` where opts = `{ post: async (url: string, body: Blob, headers: { "x-sha256": string }) => Promise<{ status: number; nextOffset: number }>; takeUrl: string; maxBatchBytes: number; capBytes: number; onOverflow: () => void; backoffMs?: (attempt: number) => number; sha256Hex?: (buf: Uint8Array) => Promise<string> }` (the queue builds `url` as `${takeUrl}/chunk?offset=${offset}` — matching Task 3's route); returns `{ push(blob: Blob): void; flush(): Promise<void>; bufferedBytes(): number; queued(): number; stop(): void }`. Semantics: ordered FIFO; batches accumulate until `maxBatchBytes` then POST one combined Blob; oversized single blob is `Blob.slice()`d into ≤ maxBatchBytes parts; 409 → drop acked prefix, resync to server offset; 410 → stop and resolve; network error → backoff and retry the same batch; bufferedBytes exceeding `capBytes` → `onOverflow()` once (Review Focus #2).

- [ ] **Step 1: Write failing tests** — slices a 40 MB blob into ≤15 MB batches (count/size assertions); N small chunks batch into one POST ≤15 MB; 409 resync drops the acked prefix and resends from the server offset; 410 stops with no further POSTs; a post that always rejects retries with 1,2,5,10,30 s fake-backoff then `onOverflow` fires when buffered > cap; order of POSTs is FIFO.
- [ ] **Step 2: Run tests to verify they fail** — `npm test` (add `node --test web/test/` to the test script).
- [ ] **Step 3: Implement** — upload-queue.js (no DOM APIs except Blob.slice; crypto.subtle injected for sha256, plain JS default in node tests).
- [ ] **Step 4: Run tests to verify they pass** — `npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: pure upload-queue module — batching, slicing, 409/410, backoff, cap" && git push origin staging`

### Task 6: Recorder page — states, capture, probe ladder, wake lock

**Files:**
- Create: `web/recorder.js`
- Modify: `web/index.html` (three-state DOM per spec §6.2, big type, no share affordance, neutral og: metadata)

**Interfaces:**
- Consumes: `createUploadQueue` (Task 5); `/api/takes*` routes (Tasks 3–4); `/api/person` (Task 2).
- Produces: `startRecording(kind: "video" | "voice"): Promise<void>`; `stopRecording(): Promise<void>`; DOM states `greeting | recording | saved` (+ interrupted variant); probe ladder function `pickMime(kind): string | null` exported for tests (the mime ladder from Global Constraints, returning null when nothing is supported → below-floor page). The delete-request control on the confirmation screen is wired in Task 12, with its endpoint.

- [ ] **Step 1: Write failing tests** — `web/test/recorder.test.mjs` unit-tests the pure parts: `pickMime` ladder order against a fake `isTypeSupported`; heartbeat cadence function; "Nothing was lost" copy rule (shown only when `flushed === true`). DOM/capture wiring is covered by Task 7 e2e.
- [ ] **Step 2: Run tests to verify they fail** — `npm test`.
- [ ] **Step 3: Implement** — recorder.js: `getUserMedia` constraints per spec; `MediaRecorder` with explicit bitrates; `start(1000)`; chunks → upload queue; wake lock acquire/release/reacquire with badge; 15 s heartbeat; `track.onended` / `onerror` / `pagehide` → flush + finish → interrupted variant with saved-minutes copy; 58-minute warning; 60-minute stop; status poll for the Watch button and delete-request control.
- [ ] **Step 4: Run tests to verify they pass** — `npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: recorder page — three states, capture ladder, wake lock, interruption UX" && git push origin staging`

### Task 7: Playwright e2e — full flow on localhost

**Files:**
- Create: `e2e/record.spec.ts`, `playwright.config.ts`
- Modify: `package.json` (devDeps, `e2e` script)

**Interfaces:**
- Consumes: everything (Tasks 1–6) on `http://localhost:<port>` (localhost is a secure context — MDN, spec C1).
- Produces: the walking-skeleton proof: fake camera+mic → recorded take → chunked POSTs → one intact file on disk.

- [ ] **Step 1: Write failing spec** — launch Chromium with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`; seed a person via `Db`; open `/r/<token>`; assert greeting copy; record ~3 s; stop; assert: POSTs to `/api/takes/:id/chunk` were ≤15 MB; take file exists under `dataDir/takes/`; `ffprobe` on it reports duration ≥2 s and a valid container; the saved screen shows "Saved". Second spec: reload the page mid-recording → banner shows the open take. Third spec (Review Focus #2 in-browser): route-abort `/api/takes/:id/chunk` for 10 s → overflow path shows the polite-stop copy.
- [ ] **Step 2: Run to verify it fails** — `npm run e2e`. Expected: selectors/flows missing.
- [ ] **Step 3: Fix gaps the spec reveals** — page/queue/server adjustments only where the e2e proves them wrong.
- [ ] **Step 4: Run to verify it passes** — `npm run e2e` green.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: e2e — record→chunk→intact file, reload banner, overflow" && git push origin staging`
- [ ] **Step 6: PILOT GATE (Josh, 20 minutes)** — the spec's build order: pilot the walking skeleton on a real family phone (iOS 26/27 Safari) + one same-vintage Android over a quick tunnel, per `docs/PILOT.md` §skeleton (task 13 drafts it; run whatever exists of the checklist). Findings land as tasks, per the ledger rule.

### Task 8: Identity ladder — device cookie, grace, email codes, recovery

**Files:**
- Create: `server/src/identity.ts`, `server/test/identity.test.ts`
- Modify: `server/src/http.ts` (cookie parse/set; `/api/recover/*` routes; the wall on `/r/:token` per `identity.device_wall`)

**Interfaces:**
- Consumes: `Db`, `Config.identity`, notify (code emails — injectable sender so tests don't send).
- Produces: `deviceGate(personId: number, cookieId?: string): "grace" | "remembered" | "code-required"`; `rememberDevice(personId: number, cookieId: string): void` (sliding last-seen); `issueCode(email: string): void` (no-enum: same response known/unknown; code 6 digits, 15-min TTL, sha256 at rest, ≤5 attempts, per-email lockout); `checkCode(email: string, code: string): { url: string } | "bad" | "locked"` (success rotates the tail, resets the device registry); cookie: `vl_dev`, HttpOnly, Secure, SameSite=Lax, opaque 128-bit, value hashed in `devices` table with `(person_id, first_seen, last_seen)`; routes: `POST /api/recover/start {email}`, `POST /api/recover/check {email, code}`.

- [ ] **Step 1: Write failing tests** (Review Focus #4) — first device on a fresh token → `grace`, no code email sent; second device (no cookie) → `code-required`; after `checkCode` success the second device is remembered (`remembered` on next visit with the cookie); cookie older than 1 year (fake clock) → `code-required` again, but a visit at month 6 slides expiry (fake-clock date math); rotation resets the registry; start responds identically for known and unknown email; 6 wrong codes → `locked`; wall off (`identity.device_wall: false`) → gate always `grace|remembered`.
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — identity.ts; http.ts wall middleware (never on `/api/takes*`, never on the confirmation-status route — spec hard rule); recovery routes with lockout.
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: identity ladder — grace, device cookie, email codes, recovery" && git push origin staging`

### Task 9: Pipeline — ffprobe, remux/transcode, single-flight worker

**Files:**
- Create: `server/src/pipeline.ts`, `server/test/pipeline.test.ts`, `server/test/fixtures/` (generated, gitignored)
- Modify: `server/src/index.ts` (worker loop), `server/src/ingest.ts` (finish → enqueue)

**Interfaces:**
- Consumes: `Db`, drive (Task 10 — injected; pipeline calls `drive.copyToDrive/verifyRemote/shareLink`), notify (Task 11 — injected arrival email).
- Produces: `probe(file: string): Promise<{ container: "mp4" | "webm" | "other"; vcodec: string; acodec: string }>`; `buildNormalizeArgs(input: string, output: string, kind: "video" | "voice", p: Probe): string[]` (pure, testable: mp4/avc1/AAC → `["-i", input, "-c", "copy", "-movflags", "+faststart", output]`; webm → `["-nice", …]` — no: nice is process-level, see step 3 — args are `["-i", input, "-c:v", "libx264", "-preset", "veryfast", "-b:v", "1500k", "-c:a", "aac", "-b:a", "96k", "-threads", "2", output]`, voice audio-only variant); `processTake(takeId: string): Promise<void>` (single-flight per take; statuses `staged → normalizing → uploading → saved | failed`; original uploads first; mirror retention; sidecar JSON write; arrival email; never deletes — I3/I6).
- Fixtures: `ffmpeg -f lavfi -i testsrc=duration=2:size=640x360:rate=30 -f lavfi -i sine=440:duration=2 -c:v libx264 -c:a aac out.mp4` and `-c:v libvpx -c:a libopus out.webm`.

- [ ] **Step 1: Write failing tests** — `buildNormalizeArgs` returns `-c copy -movflags +faststart` for the mp4 fixture probe, and for the webm probe the x264 args `["-i", input, "-c:v", "libx264", "-preset", "veryfast", "-b:v", "1500k", "-c:a", "aac", "-b:a", "96k", "-threads", "2", output]` (voice: audio-only `-c:a aac -b:a 96k`); the remux-never-reencode rule is the assertion. `processTake` on the mp4 fixture: status reaches `saved`, output ffprobe shows `faststart` (moov before mdat) and identical codecs; injected drive records `copyToDrive` called with the original **before** normalize runs (I4); second concurrent `processTake` for the same id is a no-op (single-flight); transcode failure (bad fixture) → take still `saved`-with-original, `failed-normalize` event, injected notify called with the failure email.
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — pipeline.ts spawning `ffmpeg` under `spawn("nice", ["-n", "19", "ffmpeg", …])` + `ionice -c3` (spec §6.8); worker: poll `takes` for `finalizing` every 5 s, one at a time.
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: pipeline — probe, remux/transcode, single-flight worker, invariants I3/I4/I6" && git push origin staging`

### Task 10: Drive — rclone wrapper, verify, link, mirror reconcile

**Files:**
- Create: `server/src/drive.ts`, `server/test/drive.test.ts`
- Modify: `server/src/config.ts` (`rcloneRemote`, `rclonePath` env)

**Interfaces:**
- Consumes: `Config`.
- Produces: `rclone(args: string[]): Promise<string>` (child process, `RCLONE_*` env passthrough); `remotePathFor(person: string, take: Take, variant: "archive" | "original" | "sidecar"): string` (`Family Stories/<Person>/<YYYY>/<YYYY-MM-DD HHmm> — <video|voice>.<mp4|webm|m4a|json>`, `-2` suffix on collision); `copyToDrive(local: string, remote: string): Promise<void>` (`--transfers 1 --drive-chunk-size 8M`); `verifyRemote(local: string, remote: string): Promise<boolean>` (`rclone check` size+MD5); `shareLink(remote: string): Promise<string>` (`rclone link`); `reconcileMirror(mirrorRoot: string, remoteRoot: string): Promise<{ missingRemote: string[]; missingLocal: string[]; drift: string[] }>` (weekly; logged as events for the digest).
- Tests run rclone against a **local filesystem remote** (`rclone config create test local` in a temp dir — throwaway, no credentials) — the real remote is a runbook step.

- [ ] **Step 1: Write failing tests** — `remotePathFor` produces the spec layout exactly (person/year/name, `originals/` only for re-encoded variants, `-2` on collision); `copyToDrive` + `verifyRemote` round-trip against the local remote; **`reconcileMirror` (Review Focus #5): delete a mirror file → it appears in `missingLocal`, and reconcile deletes nothing anywhere**; `rclone link` on a local remote → the wrapper surfaces a clear not-supported-for-local marker and pipeline treats link creation as retryable-failure (recorded, digest-visible) — asserting the command string is `["link", "<remote>"]`.
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — drive.ts with the arg lists above; rclone binary presence check at boot (clear plain-language event if missing).
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: drive — rclone copy/verify/link, mirror reconcile, spec layout" && git push origin staging`

### Task 11: Notify — Brevo arrival email, digest, Telegram, schedules

**Files:**
- Create: `server/src/notify.ts`, `server/test/notify.test.ts`
- Modify: `server/src/index.ts` (weekly timer), `server/src/config.ts` (smtp/telegram env)

**Interfaces:**
- Consumes: `Db` (takes, events, delete requests, codes), `Config` (Brevo SMTP; Telegram token/chat), `rclone` (Task 10, for the nightly backup).
- Produces: `sendArrivalEmail(take: Take, person: Person, deviceSeen: "new" | "known"): Promise<void>` (subject: "<Name> recorded N minutes — Family Stories/<Person>/<YYYY>/…", body includes the watch link and the new-device note when `"new"`); `sendDigest(): Promise<void>` (Monday 08:00 local; per-person: takes this week, minutes, days-since-last with 60+ marker; system: stuck staging, open delete requests, codes sent vs completed, mirror size + drift, storage used, incidents, and the once-a-year archive-account sign-in reminder when the last one sent > 350 days ago); `pingTelegram(text: string): Promise<void>` (fetch to bot API, no library); `createMailer(cfg): Mailer` (nodemailer; injectable in tests); `backupNightly(): Promise<void>` (spec §6.5/§6.9: SQLite `.backup` + event log → `Family Stories/_system/` via rclone, daily, injectable clock, idempotent re-fire).

- [ ] **Step 1: Write failing tests** — arrival subject/body carry the path, watch link, and the new-device line only when flagged; digest fixture DB renders: 60+ day marker, codes sent/completed counts, mirror size, and the annual reminder appears exactly once per 365 days (fake clock); Telegram ping URL and payload (injected fetch); digest marks itself sent (idempotent under timer re-fire); `backupNightly` writes the DB snapshot + log to the injected rclone destination exactly once per day (fake clock).
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — notify.ts (templates as plain strings; no templating dep); schedule in index.ts with injectable clock.
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: notify — Brevo arrival + digest, annual reminder, Telegram" && git push origin staging`

### Task 12: Delete requests + admin page (tailnet-only)

**Files:**
- Create: `server/src/admin.ts`, `server/test/admin.test.ts`
- Modify: `server/src/http.ts` (delete-request public route), `server/src/db.ts` (delete_requests table)

**Interfaces:**
- Consumes: `Db`, `pingTelegram` (Task 11), `Config.adminPort`, `Config.adminToken`, the saved-screen DOM from Task 6.
- Produces: public route `POST /api/takes/:id/delete-request` (records, plain-language response "Josh will take care of it. Nothing is deleted by this page.", pings Telegram — the app has no delete path) **plus the confirmation-screen "Not right? Ask Josh to delete" button wiring in `web/recorder.js`** (disabled-with-pending-copy until the endpoint exists is not needed — both land in this task); admin server on `adminPort`: token-guarded (header `x-admin-token`), serves a no-framework HTML page + JSON API: list people, add person (returns the link), revoke/reissue, re-send link (returns it for texting), record email, list takes + statuses, list staging, list recovery attempts (failed ones marked), resend digest, get/set runtime tunables (incl. `identity.device_wall`); credentials stay in env, never in the page.

- [ ] **Step 1: Write failing tests** — delete-request: row recorded, Telegram payload contains the person + take id, response copy exact, no delete function exists on any route (grep-level assertion in test: `src` exports no `deleteTake`); admin: wrong token → 404 (not 401 — don't advertise), correct token → people list; add person returns a `/r/` URL; tunables GET/PUT round-trip persists to a tunables table.
- [ ] **Step 2: Run tests to verify they fail** — `npm run build && npm test`.
- [ ] **Step 3: Implement** — admin.ts (string-built HTML table, no framework); route wiring in http.ts.
- [ ] **Step 4: Run tests to verify they pass** — `npm run build && npm test`.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: delete requests + tailnet-only admin (people, links, statuses, tunables)" && git push origin staging`

### Task 13: Deploy — Docker, compose, RUNBOOK, PILOT, README

**Files:**
- Create: `server/Dockerfile`, `deploy/docker-compose.yml`, `deploy/cloudflared.yml`, `deploy/RUNBOOK.md`, `docs/PILOT.md`, `README.md`
- Modify: `.gitignore` (fixtures, data, dist)

**Interfaces:**
- Consumes: everything.
- Produces: the runnable stack + the Josh-executed production steps, each with a verification check and the evidence to hand back.

- [ ] **Step 1: Write the failing verification** — `deploy/verify.sh`: `docker compose -f deploy/docker-compose.yml config` exits 0; `docker build` of the server image exits 0; `docker compose up` (throwaway env, local rclone remote, no tunnel) → `curl /api/health` returns `{ok:true}` within 30 s. This script is the test.
- [ ] **Step 2: Run it to verify it fails** — `bash deploy/verify.sh`.
- [ ] **Step 3: Implement** — Dockerfile (`node:26-slim` + `ffmpeg` + `rclone` from distro; Node 26 LTS per the versions rule); compose: server (`cpus: "1.5"`, `mem_limit: 1g`, volumes `data` + `db`, `restart: unless-stopped`), cloudflared service (config-only, token via env); RUNBOOK.md steps (each: action, command, expected evidence): own OAuth client (rclone's making-your-own-client_id, **publish**, drive scope, root-folder pin), authorize rclone on the throwaway account for build verification, named tunnel + DNS record for the real hostname, Brevo sender-domain verification + SPF/DKIM in Cloudflare, Telegram bot token + chat id, uptime monitor on `/api/health`, `copyRequiresWriterPermission` verification (`files.get` shows the field), Go-live checklist, VPS migration (compose up + DNS repoint), annual sign-in reminder acknowledgment. PILOT.md: matrix (iOS 26/27 Safari on an actual family phone + one same-vintage Android) and acceptance criteria per §6.7 rows: iOS lock/tab-switch ends-and-saves with honest banner; Android lock continues; reload banner; second-device code; 10-minute take memory-flat (devtools); Watch link opens anonymously. README: 10-line run + pointer to spec/plan/runbook.
- [ ] **Step 4: Run verification to confirm it passes** — `bash deploy/verify.sh` green.
- [ ] **Step 5: Commit + push** — `git add -A && git commit -m "feat: deploy — docker/compose with politeness limits, runbook, pilot matrix, readme" && git push origin staging`
- [ ] **Step 6: STOP.** No production wiring by the builder — the runbook is Josh's, with evidence back per the spec's builder rules.

---

## Execution notes

- **§8 latitude calls this plan made (surfaced for review, all within the spec's delegation):** plain `node:http` + small router instead of a framework; better-sqlite3; nodemailer over Brevo SMTP; node:test as the runner; Playwright with fake-media Chromium for e2e; admin auth = Tailscale bind + `x-admin-token`; backoff curve 1/2/5/10/30 s; fsync-per-accepted-chunk for I2; `-2` suffix for name collisions; Node 26 LTS pinned per the owner's versions rule, with Task 1 resolving every dependency's current stable major into a committed lockfile.
- **Task order is dependency-linear;** Tasks 1–7 form the walking skeleton and gate the pilot (Task 7 Step 6). Tasks 8–12 build on it; 13 wraps.
- **Pinned versions and provenance (currency sweep, 2026-12-13 + Task 13 deploy re-sweep 2026-12-14):**

| Artifact | Pin | Source checked | When |
|---|---|---|---|
| Node runtime | `26` (engines `>=26`; host runs v26.13.1; latest v26.x = v26.15.0) | local `node --version`; nodejs.org `dist/index.json` (v27 line alpha-only — 26 is the LTS line); owner (Active LTS since 2026-10-28, host image oc-node:26) | 2026-12-13 |
| Node 26 LTS status (Task 13 re-sweep) | Node 26 "Lithium", status **LTS** (Active LTS start 2026-10-28; first released 2026-05-05; last updated 2026-12-07; image ships v26.15.0) — production-ready; no release-line break | nodejs.org/en/about/previous-releases; github.com/nodejs/release; endoflife.date/nodejs; in-image `node --version` | 2026-12-14 |
| Docker base image | `node:26-slim` (floating within major 26; currently alias `26-trixie-slim` — Debian 13 trixie, Node v26.15.0, npm 11.21.3; `nice` + `ionice` present via coreutils/util-linux 2.41.5) | Docker Hub `library/node` tags API + `_/node` page (26-slim → 26-trixie-slim); pulled image `/etc/os-release`, `node --version`, `npm --version`, `which nice ionice`; `docker pull node:26-slim` digest sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 | 2026-12-13 / 2026-12-14 |
| better-sqlite3 | `^13.2.0` | npm registry `dist-tags.latest` (no pre-release) | 2026-12-13 |
| nodemailer | `^10.6.6` | npm registry `dist-tags.latest` | 2026-12-13 |
| typescript | `^7.0.2` (dev) | npm registry `dist-tags.latest` | 2026-12-13 |
| playwright | `^1.66.0` (dev) | npm registry `dist-tags.latest` | 2026-12-13 |
| @types/node | `^26.6.12` (dev) | npm registry `dist-tags.latest` | 2026-12-13 |
| @types/better-sqlite3 | `^9.6.0` (dev; added at Task 1 — better-sqlite3 ships no TS types, strict mode requires them) | npm registry (resolved at Task 1 install) | 2026-12-13 |
| SQLite | as bundled by better-sqlite3@13.2.0 (driver compiles its own) | npm registry; engine version queryable via the driver at runtime | 2026-12-13 |
| ffmpeg | Debian trixie distro package `7:7.1.6-0+deb13u1` (apt candidate via trixie-security; installed binary `ffmpeg version 7.1.6-0+deb13u1`); includes `libx264` + `aac` encoders. Breaking-change/layout check vs dev-host 5.1.9: `-c copy -movflags +faststart`, `-c:v libx264 -preset veryfast -b:v 1500k -c:a aac -b:a 96k -threads 2`, `-c:a aac -b:a 96k -threads 2`, and `ffprobe -show_entries format=format_name:stream=codec_name,codec_type -of json` are unchanged in 7.1; x264/aac present; `ffmpeg -version` ok in image | packages.debian.org/trixie/ffmpeg (7.1.5-0+deb13u1); in-image `apt-get update && apt-cache policy ffmpeg` (7.1.6-0+deb13u1 security candidate) + installed `ffmpeg -version`, `ffmpeg -encoders`; FFmpeg faststart docs | 2026-12-14 |
| rclone | Debian trixie distro package `1.60.1+dfsg-4` (installed binary reports `rclone v1.60.1-DEV`); commands used by the app (`link`, `lsjson --stat --hash`, `copyto --transfers 1 --drive-chunk-size 8M`, `check`) exist; note distro lags upstream v1.76.1 (dev-host tooling pin in `scripts/e2e-env.sh`) — real-Drive behaviour verified on the throwaway account in RUNBOOK Step 2 (md5 field, public link, exact path) | packages.debian.org/trixie/net/rclone (1.60.1+dfsg-4); in-image `apt-get update && apt-cache policy rclone` + `rclone version`, `rclone link --help`; rclone.org/commands/rclone_link + rclone.org/drive (own client_id, scopes, root_folder_id, Drive MD5/SHA hashes) | 2026-12-14 |
| curl | Debian trixie distro package `8.14.1-2+deb13u7` (installed binary `curl 8.14.1 (x86_64-pc-linux-gnu)`); runtime healthcheck + runbook/verify HTTP client | packages.debian.org/trixie/curl; in-image `apt-get install curl` + `dpkg-query -W curl` + `curl --version` | 2026-12-14 |
| cloudflared | `cloudflare/cloudflared:2026.12.0` (latest GitHub release, published 2026-12-03; binary `cloudflared version 2026.12.0`). Deployment shape per current docs: remotely-managed tunnels run with `TUNNEL_TOKEN` env (token = auth, dashboard route authoritative; cloudflared.yml is the local ingress contract, validated by `cloudflared tunnel --config … ingress validate`; ingress requires catch-all 404); locally-managed tunnels use config.yml; token env + config.yml accepted by 2026.12.0 binary; single hostname → `http://server:8080`, never 8081 | github.com/cloudflare/cloudflared/releases/latest (tag 2026.12.0, published 2026-12-03); developers.cloudflare.com/tunnel/configuration, .../get-started, .../features/locally-managed-tunnels/configuration-file, .../reference/tunnel-tokens, .../reference/run-parameters; downloaded 2026.12.0 binary `tunnel --config … ingress validate` / `ingress rule` | 2026-12-14 |

  ffmpeg, rclone, and cloudflared rows added at Task 13; a pin without a row is a finding.
  Host-only verification tooling (not shipped): Docker Compose plugin v5.8.1 installed user-level for `deploy/verify.sh` (CLI 29.10.1 daemon v29.10.1; official GitHub release binary verified against its `.sha256`).
- **Ledger:** the executing session keeps `.superpowers/sdd/<plan>/progress.md`; findings are fixed in the task that surfaced them.
