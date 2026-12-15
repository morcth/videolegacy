# Family Stories — Deployment Runbook (Josh's steps)

This runbook is the **production wiring** half of the deploy. The builder
built and verified the stack with throwaway accounts and local/alias
remotes only (`deploy/verify.sh`); **no production credentials were ever
used or committed**. Every step below lists the **action**, the
**command**, and the **expected evidence** to hand back. Work through the
steps in order; Step 9 (Go-live) is the gate that says the whole system
works.

Spec: `docs/superpowers/specs/2026-12-13-videolegacy-design.md` (§6.5,
§6.7, §6.8, §6.9). Plan: `docs/superpowers/plans/2026-12-13-videolegacy-v1.md`.

---

## 0. How the stack is shaped

```
                Cloudflare edge (HTTPS)
                         │  named tunnel (token in deploy/.env)
                ┌────────▼────────┐
                │   cloudflared   │  deploy/cloudflared.yml ingress:
                │  (compose svc)  │  ONLY hostname -> http://server:8080
                └────────┬────────┘  (catch-all 404; no 8081 route)
                         │ compose network
                ┌────────▼────────┐        ┌──────────────────────┐
                │     server      │◄───────│ admin :8081          │
                │  :8080 public   │        │ bound to Tailscale IP│
                │  cpus 1.5       │        │ (never through tunnel)│
                │  mem_limit 1g   │        └──────────────────────┘
                │  data:/data     │  staging + local mirror (second archive)
                │  db:/db         │  SQLite + rclone.conf
                └─────────────────┘
```

- **Public listener (`server:8080`)**: `/r/:token`, `/api/*`,
  `/api/health`, and the page's statics (`/recorder.js`,
  `/upload-queue.js`). The tunnel reaches it over the compose network at
  `http://server:8080`; the host loopback publish (`127.0.0.1:8080`) is
  for local verification/debugging only.
- **Admin listener (`server:8081`)**: published on the host's Tailscale
  IP (`ADMIN_BIND_IP=$(tailscale ip -4)`), never in `cloudflared.yml` and
  never in the Cloudflare route. Admin auth is the `x-admin-token` header.
- **Volumes**: `videolegacy_data` → `/data` (take staging + the **local
  mirror**, the second archive location — never pruned) and
  `videolegacy_db` → `/db` (SQLite `videolegacy.db` + `rclone.conf`).
  Both named volumes move together in a VPS migration. The rclone config
  lives inside the `db` volume at `/db/rclone.conf` (`RCLONE_CONFIG`), so
  no extra bind mount/secret file is needed.
- **Image layout (dist ↔ web):** `server/src/http.ts` resolves its static
  root module-relatively: `dist/server/src/http.js` → `../../../web`. The
  Dockerfile preserves the repo layout inside the image (`/app/dist/server/src`
  + `/app/web/index.html`, `recorder.js`, `upload-queue.js`) so the public
  `/r/:token` page and its statics serve with the cwd never matter.
  `deploy/verify.sh` fetches `/r/:token` + both scripts to prove it.
- **Image pins** (currency sweep 2026-12-14 in the plan's provenance
  table): `node:26-slim` (Node 26 Active LTS, currently v26.15.0 on
  Debian 13 trixie), Debian `ffmpeg` 7.1.6-0+deb13u1, Debian `rclone`
  1.60.1+dfsg-4, `cloudflare/cloudflared:2026.12.0`. The distro versions
  are deliberate pins (see the plan); upgrade consciously.
- **Politeness limits** (§6.8): server container `cpus: "1.5"`,
  `mem_limit: 1g`; ffmpeg runs under `nice -n 19 ionice -c 3 … -threads
  2`; rclone uploads use `--transfers 1 --drive-chunk-size 8M`.
- **Security note — credentials/backups live OUTSIDE the repo, plus an
  ignore belt:**
  - (a) Every runbook credential and backup path is outside the repo:
    throwaway and production rclone configs live in
    `$HOME/.config/videolegacy/` (`rclone-verify.conf`, `rclone.conf`);
    volume backup tarballs live in `$HOME/backups/`
    (`videolegacy-data.tgz`, `videolegacy-db.tgz`). `deploy/.env` (the
    only credential-bearing file inside the tree) is gitignored.
  - (b) Belt-and-suspenders: both `.gitignore` and `.dockerignore` ignore
    `rclone.conf`, `rclone-verify.conf`, and `*.tgz` at the repo root AND
    anywhere (`**/rclone.conf`, `**/rclone-verify.conf`, `**/*.tgz`), so
    a manual deviation from the runbook still cannot be committed or
    shipped in a Docker build context. `.env` and `deploy/.env` are
    ignored by both as well.

### Ingress trust ruling — final disposition (v1, amended by final review)

**Decision: take-scoped routes get their own bucket; the remaining shared
per-IP bucket is accepted only for the genuinely low-rate tokenless
surface.** The limiter keys on the socket's remote address
(`server/src/http.ts` `clientIp`). Behind the compose Cloudflare tunnel
every visitor arrives from the cloudflared container's compose IP, so:

- **Take-scoped routes** (`/api/takes/:id` status and
  `/chunk|heartbeat|finish|delete-request`) are keyed
  `take|<takeId>|<tunnel-ip>` — the take id is token-grade unguessable —
  giving each recorder its own 60 req/min bucket. One relative's continuous
  drain can never consume another's or the family's shared bucket.
- A page token that resolves to a person keeps its own
  `token|<sha256(token)>|<tunnel-ip>` 60 req/min bucket.
- The **remaining tokenless surface** shares one `ip|<tunnel-ip>`
  60 req/min bucket: pages/statics (`/r/:token` HTML, `/recorder.js`,
  `/upload-queue.js`), unknown/dead-token scans, `POST /api/takes` (its
  token is in the JSON body, so the limiter sees no token), and
  `/api/recover/start` + `/api/recover/check`. That surface is genuinely
  low-rate (one page load + one create per take + recovery attempts).
- **Client cadence (final-review fix):** the upload queue now assembles
  chunks and posts at most every **~3 s or ~1 MiB**, whichever comes
  first (`web/upload-queue.js`: `BATCH_INTERVAL_MS = 3000`,
  `BATCH_BYTES = 1048576`), with `flush()`/pagehide draining everything
  immediately. One recorder therefore sends ≈ 20 chunk POSTs + 4
  heartbeats/min against its 60/min per-take bucket, with comfortable
  headroom; backpressure/backoff (1→2→5→10→30 s) is unchanged and still
  self-throttles a transient overload 429.
- **Daily-cap 429 is distinguishable:** the daily byte cap answers 429
  with `{"error":"daily-cap"}`; the queue maps that to the daily-limit
  copy (`You've recorded a lot today — please continue tomorrow.`) and
  stops, never the "Your internet paused" overflow path or a retry loop.
  Plain overload 429s keep retrying with backoff.
- **Amended ruling record:** the earlier ruling accepted one shared
  60/min per-IP bucket for take traffic on the premise that "normal
  recorder traffic is only a few requests/minute" — **that premise was
  false**: a continuously draining recorder posted ~60 chunk requests/min
  plus 4 heartbeats, exhausting the shared bucket and starving the whole
  family behind the tunnel. The per-take bucket + client cadence above
  replace that premise; the remaining shared `ip|` bucket is kept only
  for the low-rate tokenless surface.
- Why not trust `CF-Connecting-IP` / `X-Forwarded-For`: that is a server
  code change with spoofing considerations (the header is only safe when
  the server is reachable exclusively through a trusted proxy; today the
  same server also answers on loopback/tailnet), and is **not built** for
  v1. Revisit only if real usage demands it.
- **Cost if wrong:** per-take buckets remove continuous-drain starvation;
  if many tokenless bursts coincide (a dozen page loads + recoveries in
  one minute), those shared-bucket requests can briefly see 429s — the
  page load/static retries, recovery retries a minute later, and no take
  bytes are at risk (take routes have their own buckets and the queue
  retains its bytes). If that ever bites, the fix is a server change
  (trusted-proxy header parsing), not a deploy knob.

### Admin page — header-capable client note

The admin server requires `x-admin-token` on **every** path, including
`GET /` (empty/wrong token → plain 404). A plain browser address-bar
navigation cannot set a custom header, so load the page with a
header-capable client: a browser extension that injects
`x-admin-token: <ADMIN_TOKEN>` for the tailnet admin origin only
(e.g. ModHeader/Requestly), or use `curl` for the JSON API. Once the page
is open, type the token into its **Admin token** field; the page sends it
as `x-admin-token` on its API calls and never embeds it in the HTML.

`ADMIN_TOKEN` is also the **key material for the encrypted current-link
store** (re-send link). Empty token refuses all admin requests. Generate
it once and keep it in your password manager:

```sh
openssl rand -hex 32        # or: node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
```

**Rotating `ADMIN_TOKEN`:** live `/r/` links keep working, but re-send
link can no longer decrypt links issued under the old key → honest `409`
"the current link can't be recovered — use reissue to send a fresh link".
Use admin **reissue** to mint a fresh link for that person (which rotates
the tail and clears their device registry), then update `ADMIN_TOKEN` in
`deploy/.env` if you are also rotating it. Existing stored ciphertext is
useless after rotation; reissue repopulates it under the new key.

---

## 1. Env vars — `deploy/.env`

Copy `deploy/.env.example` → `deploy/.env` (gitignored; never commit it).
Docker Compose reads `deploy/.env` automatically from the compose project
directory (`deploy/`), and passes the file into the server container via
`env_file` (missing file is tolerated so `docker compose config` works on
a clean checkout). Variables:

| Variable | Purpose / default | Notes |
|---|---|---|
| `PUBLIC_PORT` | Host loopback port published for the public listener (default `8080`) | Local verify/debug only; tunnel uses `http://server:8080` on the compose network |
| `ADMIN_BIND_IP` | Host IP that publishes the admin port (default `127.0.0.1`) | Set to `tailscale ip -4` in production; admin is tailnet-only |
| `ADMIN_PORT` | Host port for admin (default `8081`) | Container listens on `8081`; never routed through tunnel |
| `ADMIN_TOKEN` | Admin bearer (`x-admin-token`) **and** link-store encryption key | Generate `openssl rand -hex 32`; empty refuses all admin; rotation strands stored links → 409 + reissue |
| `BASE_URL` | Public origin used to build `/r/` links (e.g. `https://stories.example.com`) | Must match the tunnel hostname |
| `RCLONE_REMOTE` | rclone remote name (default `gdrive`) | Must match the remote section in `/db/rclone.conf` |
| `RCLONE_PATH` | Explicit rclone binary (default empty) | Image ships `/usr/bin/rclone` on PATH; leave empty |
| `RCLONE_CONFIG` | rclone config path (compose default `/db/rclone.conf`) | Persisted inside `videolegacy_db` |
| `SMTP_HOST` | Brevo SMTP relay, e.g. `smtp-relay.brevo.com` | Unconfigured = honest no-op mail (no network, no crash) |
| `SMTP_PORT` | `587` (STARTTLS) default; `465` switches to implicit TLS | |
| `SMTP_USER` | Brevo SMTP login (from Brevo SMTP & API → SMTP settings) | |
| `SMTP_PASS` | Brevo SMTP key/password | Secret |
| `SMTP_FROM` | Verified sender address on your Brevo domain | Arrival/digest/recovery codes come from this |
| `SMTP_TO` | Josh's operator inbox (arrival + digest + annual reminder) | |
| `TELEGRAM_TOKEN` | Bot token from BotFather | **Delete-request channel only** (owner rule) |
| `TELEGRAM_CHAT_ID` | Josh's chat/group id | |
| `TUNNEL_TOKEN` | Cloudflare named-tunnel token | Secret; anyone with it can run the tunnel; rotate if leaked |
| `VIDEOLEGACY_ENV_FILE` | Optional compose-level override for the env file path (default `.env`) | Used by `deploy/verify.sh`'s throwaway env; normally unset |
| `TZ` | Timezone for schedules and day keys (`Monday 08:00 local`, nightly 02:00, digest/backup day keys) | Compose passes `TZ: ${TZ:-UTC}`; default UTC. Set your timezone (e.g. `America/New_York`) so "Monday 08:00 local" means local; dev-host behavior is unchanged (Node uses the host timezone when `TZ` is unset) |
| `DEVICE_WALL` | Identity ladder runtime default (`true`) | Runtime tunable in admin (`identity.device_wall`) overrides it |
| `MAX_BODY_BYTES` (`15728640`), `BACKSTOP_MINUTES` (`30`) | Optional limit overrides | Defaults are the spec values; usually leave unset |

Page-level constants are **not** env overrides in v1 — they live in the
browser code: upload cadence 3 s / 1 MiB (`BATCH_INTERVAL_MS`,
`BATCH_BYTES` in `web/upload-queue.js`), capture batch/request ceiling
15 MiB (`MAX_BATCH_BYTES`), queue cap 30 MiB (`QUEUE_CAP_BYTES`), and the
60-minute take cap (`web/recorder.js`, warn at 58 min). Changing them is a
code change, not a `.env` edit.

`PORT`, `ADMIN_PORT` (in-container), `DATA_DIR=/data`, `DB_PATH=/db/videolegacy.db`
are fixed by the compose `environment:` block; `deploy/.env`'s `ADMIN_PORT`
is the host bind port.

**Prerequisites / minimum Compose version:** Docker Engine with Docker
Compose **v2.24 or newer** — the optional long-syntax `env_file: {path:
..., required: false}` in `deploy/docker-compose.yml` requires Compose
≥2.24 (check with `docker compose version`). `deploy/verify.sh` also uses
Node 26 on the host for its port/JSON helpers.

**Local preflight (before anything real):**

```sh
bash deploy/verify.sh
```

Expected evidence: `verify: PASS (compose config, build, health, /r/ page +
statics, image tools, ingress isolation)`, exit 0. (The script uses an
isolated `videolegacy-verify` compose project, a throwaway env file, an
env-defined local rclone alias remote, no tunnel, and removes volumes/dirs
in its trap.)

---

## 2. Step 1 — Your own Google OAuth client (rclone `client_id`)

rclone's shared Drive `client_id` is being retired during 2026, so an
own client is required. Leave "Testing" status at your own peril: testing
grants expire weekly, which breaks an unattended uploader.

1. In <https://console.cloud.google.com/> create/select a project for
   Family Stories (a throwaway project first for Step 3 verification is
   fine; reuse the same client for production if you accept throwaway
   testing against it, or create a second project for the real archive
   account — never share credentials across unrelated apps).
2. **APIs & Services → Library** → enable **Google Drive API**.
3. **APIs & Services → OAuth consent screen**:
   - User type **External** (personal Gmail accounts).
   - App name, user support email, developer contact.
   - **Scopes**: add `https://www.googleapis.com/auth/drive` (full `drive`
     scope — **not** `drive.file`; `drive.file` ties files to the client
     id and makes them invisible if the client ever changes).
   - **Publish** the app (Publishing status → **In production**). Personal
     use under 100 users does not need Google verification; you will see
     one "Google hasn't verified this app" click-through at authorization.
   - Evidence: screenshot/record showing Publishing status **In
     production** and the Drive scope listed.
4. **APIs & Services → Credentials → Create credentials → OAuth client
   ID → Application type: Desktop app**. Copy the **client ID**
   (ends `.apps.googleusercontent.com`) and **client secret**.
5. During the rclone config in Step 2, enter those as `client_id` /
   `client_secret`, scope `drive`.

**Root-folder pin.** The app writes paths relative to the rclone remote
root and those paths begin with `Family Stories/` (§6.5:
`Family Stories/<Person>/<YYYY>/<YYYY-MM-DD HHmm> — video.mp4`). To land
that exact layout at the archive account's My Drive root, leave
`root_folder_id` **empty** (The dedicated daughter's account is the
confinement boundary; do not point it at a shared/other account or
"Computers" folder). If you deliberately want an extra wrapper folder,
create it in the archive account, set `root_folder_id` to its folder ID
via `rclone config update --config "$HOME/.config/videolegacy/rclone.conf"
gdrive root_folder_id <FOLDER_ID>`, and know that files then land at
`<wrapper>/Family Stories/...` — verify BOTH the remote root and the
actual path in Step 9. Evidence: `rclone config show --config
"$HOME/.config/videolegacy/rclone.conf" gdrive` shows `root_folder_id`
empty (or the intentional ID), and after the first take
`rclone --config "$HOME/.config/videolegacy/rclone.conf" lsd gdrive:`
lists `Family Stories` at top level.

---

## 3. Step 2 — Authorize rclone on the THROWAWAY account + build verification

Use a **throwaway Google account + throwaway Drive** for these checks
(builder rule: no production credentials in build verification). This
verifies the distro rclone in the image (`1.60.1+dfsg-4`) against real
Google Drive, including the three Task-10 assumptions: `lsjson --stat
--hash` exposes `md5`, `rclone link` returns a public URL, and `copyto`
with the pinned flags lands the exact §6.5 path.

1. Build the image and create an rclone config on your laptop. Use any
   current rclone on the laptop for the browser OAuth dance — **laptop
   rclone is host-only tooling and never ships** (the production binary
   is the image's distro rclone `1.60.1+dfsg-4`, sweep-rowed in the plan;
   the dev-host test recipe pins v1.76.1). The config file format is
   shared with the image's distro rclone, and every check below runs
   through the image's distro binary. Keep the credential **outside the
   repo** in `$HOME/.config/videolegacy/`:

   ```sh
   mkdir -p "$HOME/.config/videolegacy"
   docker compose -f deploy/docker-compose.yml build server
   # on the laptop (host-only tooling; install rclone if needed):
   rclone config --config "$HOME/.config/videolegacy/rclone-verify.conf"
   #   n) new remote → name: gdrive
   #   storage: drive
   #   client_id / client_secret: from Step 1
   #   scope: drive (option 1)
   #   root_folder_id: leave empty (exact §6.5 layout)
   #   auto config: y (browser on the laptop)
   #   shared drive: n
   ```

   The resulting file is `$HOME/.config/videolegacy/rclone-verify.conf`
   (outside the repo; `.gitignore`/`.dockerignore` also belt-and-suspenders
   ignore `rclone-verify.conf` anywhere). For the production archive
   account later, use the same out-of-repo pattern with
   `$HOME/.config/videolegacy/rclone.conf`; see Step 8.

2. Test with the **image's distro rclone** (mount the config read-only):

   ```sh
   docker run --rm -v "$HOME/.config/videolegacy/rclone-verify.conf:/tmp/rclone.conf:ro" \
     --entrypoint rclone videolegacy-server:local --config /tmp/rclone.conf version
   docker run --rm -v "$HOME/.config/videolegacy/rclone-verify.conf:/tmp/rclone.conf:ro" \
     --entrypoint rclone videolegacy-server:local --config /tmp/rclone.conf lsd gdrive:
   ```

   Expected evidence: `rclone v1.60.1-DEV` and your throwaway Drive root
   listing without auth errors.

3. **`copyto` with pinned flags lands the exact §6.5 path.** Make a tiny
   sample MP4 (or use a voice file) and copy it with the exact flags the
   pipeline uses (`--transfers 1 --drive-chunk-size 8M`):

   ```sh
   # create a 2-second sample if needed (kept outside the repo):
   docker run --rm -v "$HOME/.config/videolegacy:/work" --entrypoint ffmpeg videolegacy-server:local \
     -f lavfi -i testsrc=size=320x240:rate=15 -t 2 -f lavfi -i sine=frequency=440 \
     -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest /work/sample.mp4
   docker run --rm \
     -v "$HOME/.config/videolegacy/rclone-verify.conf:/tmp/rclone.conf:ro" \
     -v "$HOME/.config/videolegacy/sample.mp4:/tmp/sample.mp4:ro" \
     --entrypoint rclone videolegacy-server:local --config /tmp/rclone.conf \
     copyto /tmp/sample.mp4 "gdrive:Family Stories/Verify Person/2026/2026-12-14 1200 — video.mp4" \
     --transfers 1 --drive-chunk-size 8M
   docker run --rm \
     -v "$HOME/.config/videolegacy/rclone-verify.conf:/tmp/rclone.conf:ro" \
     --entrypoint rclone videolegacy-server:local --config /tmp/rclone.conf \
     lsl "gdrive:Family Stories/Verify Person/2026"
   ```

   Expected evidence: `rclone lsl` lists exactly
   `2026-12-14 1200 — video.mp4` (no directory named `... video.mp4` —
   confirms `copyto`, not `copy`), size matches `sample.mp4`; in Drive UI
   the folder tree is `Family Stories/Verify Person/2026/`.

4. **`rclone lsjson --stat --hash` exposes `md5`:**

   ```sh
   docker run --rm \
     -v "$HOME/.config/videolegacy/rclone-verify.conf:/tmp/rclone.conf:ro" \
     --entrypoint rclone videolegacy-server:local --config /tmp/rclone.conf \
     lsjson --stat --hash "gdrive:Family Stories/Verify Person/2026/2026-12-14 1200 — video.mp4"
   md5sum "$HOME/.config/videolegacy/sample.mp4"
   ```

   Expected evidence: JSON includes `"Hashes":{"md5":"<hex>"}` matching
   `md5sum "$HOME/.config/videolegacy/sample.mp4"` (and `"Size"`
   matching). **If md5 is absent**, the app's verify step fails honestly
   (retry queue holds the take) — stop and report that outcome with the
   JSON; do not assume.

5. **`rclone link` returns a public URL:**

   ```sh
   docker run --rm \
     -v "$HOME/.config/videolegacy/rclone-verify.conf:/tmp/rclone.conf:ro" \
     --entrypoint rclone videolegacy-server:local --config /tmp/rclone.conf \
     link "gdrive:Family Stories/Verify Person/2026/2026-12-14 1200 — video.mp4"
   ```

   Expected evidence: a `https://drive.google.com/...` URL on stdout;
   opening it in an incognito/logged-out browser plays the sample (subject
   to Google's player/sign-in/abuse heuristics). Revoke when done:
   `rclone --config "$HOME/.config/videolegacy/rclone-verify.conf" link --unlink gdrive:"Family Stories/..."`
   or remove the permission in Drive. Clean the throwaway test files
   afterwards.

---

## 4. Step 3 — Named tunnel + DNS record for the real hostname

> Cloudflare's current docs (checked 2026-12-14) recommend **remotely
> managed tunnels** with a tunnel token (`TUNNEL_TOKEN`); dashboard routes
> are authoritative for them. This repo also mounts `deploy/cloudflared.yml`
> as the local ingress contract and validates it, and `deploy/verify.sh`
> asserts its only target is `http://server:8080` (never 8081). For a
> token tunnel that local file is **validated-only — it cannot block a
> route added in the Cloudflare dashboard**. The enforcement checks are
> the dashboard route list (exactly one public hostname →
> `http://server:8080`, no 8081 route), public `/api/health` returning
> `{"ok":true}`, and the admin listener reachable ONLY at the host's
> tailnet/loopback bind. Whatever tunnel mode you use, the single rule
> must be **public hostname → `http://server:8080`**, catch-all 404 —
> never the admin port.

1. Cloudflare dashboard → **Networking → Tunnels → Create Tunnel**, name
   `videolegacy` (or use `cf tunnels create --name videolegacy`). Copy the
   **tunnel token** into `deploy/.env` as `TUNNEL_TOKEN=...`.
2. Edit `deploy/cloudflared.yml` and replace `stories.example.com` with
   your real hostname. Validate it with the pinned cloudflared binary:

   ```sh
   docker compose -f deploy/docker-compose.yml run --rm --entrypoint cloudflared cloudflared \
     tunnel --config /etc/cloudflared/config.yml ingress validate
   # local contract check (must print only the public target / no route to 8081):
   grep -n 'service:\|hostname:' deploy/cloudflared.yml
   ```

   Expected evidence: `Validating rules from /etc/cloudflared/config.yml` /
   `OK`, and the only active `service:` values are
   `http://server:8080` and `http_status:404`.
3. In the tunnel's dashboard (**Routes → Add route → Published
   application**) add **one** route: your hostname → service URL
   `http://server:8080`. Do not add any route for 8081. (Cloudflare
   creates the proxied `CNAME <TUNNEL_ID>.cfargotunnel.com`; if creating
   manually/CLI:
   `cf dns records create --zone <zone> --body '{"type":"CNAME","name":"<hostname>","content":"<TUNNEL_ID>.cfargotunnel.com","proxied":true}'`
   or `cloudflared tunnel route dns videolegacy <hostname>`.)
4. Set `BASE_URL=https://<hostname>` in `deploy/.env`, then:

   ```sh
   docker compose -f deploy/docker-compose.yml up -d --build
   docker compose -f deploy/docker-compose.yml ps
   docker compose -f deploy/docker-compose.yml logs --tail=40 cloudflared
   dig +short <hostname>
   curl -fsS https://<hostname>/api/health
   ```

   Expected evidence: both services up/healthy; cloudflared logs show
   registered connections to Cloudflare (no repeating register errors);
   `dig` shows Cloudflare proxy addresses; public `/api/health` returns
   exactly `{"ok":true}`; the Cloudflare dashboard **Routes** list for the
   tunnel shows exactly one published application route — your hostname →
   `http://server:8080` — and **no route to 8081**. (A tunnel does not
   proxy port 8081, and the public server's 404 for `/` is
   indistinguishable from the admin's own empty-token 404, so neither is
   used as isolation evidence. For a token tunnel the dashboard route
   list is the route enforcement; admin isolation is proven in Step 9 by
   tailnet-only reachability of the admin bind.)

---

## 5. Step 4 — Brevo sender-domain verification + SPF/DKIM in Cloudflare

1. Create a Brevo free account; **Senders, Domains & Dedicated IPs →
   Domains → Add a domain** and enter your domain (e.g. `example.com`).
   Brevo displays the DNS records to add (brevo verification code TXT,
   DKIM, DMARC suggestion).
2. In **Cloudflare DNS** add:
   - SPF TXT on the domain: `v=spf1 include:spf.brevo.com ~all`
     (if you already have an SPF record, merge the include rather than
     creating a second one).
   - The DKIM record(s) Brevo shows (selector like `mail._domainkey` /
     Brevo mail cert; set CNAME/TXT records as instructed — CNAMEs used
     only for mail verification should be **DNS only** / grey cloud).
   - DMARC TXT at `_dmarc` (Brevo's suggestion or `v=DMARC1; p=none;
     rua=mailto:<you>@<domain>` to start).
3. Click verify in Brevo and wait for propagation; check DNS:

   ```sh
   dig +short TXT <domain>
   dig +short TXT mail._domainkey.<domain>
   dig +short TXT _dmarc.<domain>
   ```

   Expected evidence: Brevo shows the domain **Verified**; `dig` returns
   the SPF include, DKIM key, and DMARC record.
4. Brevo **SMTP & API → SMTP settings**: note the SMTP server/login
   (username often looks like `xxxxxx@smtp-brevo.com`) and generate an
   **SMTP key**. Set in `deploy/.env`:
   `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587` (or `465` for
   implicit TLS), `SMTP_USER=<login>`, `SMTP_PASS=<SMTP key>`,
   `SMTP_FROM=<sender@yourdomain>`, `SMTP_TO=<your inbox>`.
5. Restart/recreate the server (`docker compose -f deploy/docker-compose.yml
   up -d`). Before the first admin curl, load `deploy/.env` into your
   shell so `$ADMIN_TOKEN` is actually populated — run from the repo
   root, and never echo it:

   ```sh
   set -a; . deploy/.env; set +a
   ```

   Then send a real digest to test (this fresh install's first digest is
   where the first-run annual archive-account sign-in reminder evidence
   lives):

   ```sh
   curl -fsS -X POST -H "x-admin-token: $ADMIN_TOKEN" \
     -H 'content-type: application/json' -d '{"force":true}' \
     http://$(tailscale ip -4):8081/api/digest/resend
   ```

   Expected evidence: JSON `{"sent":true}` (a non-forced same-day repeat
   would honestly answer `{"sent":false,"reason":"already-sent-today"}`);
   email arrives in `SMTP_TO` and **includes the archive-account sign-in
   reminder line** (fresh install → annual reminder due); in Gmail/mail
   client "Show original" shows `SPF: PASS`, `DKIM: PASS` (from your
   domain), `DMARC: PASS`. Record the reminder-line evidence here (Step 9
   only asserts the Monday digest's normal content). Note the
   one-digest-per-day invariant: a manual send (forced or not) sets
   today's marker and suppresses that day's scheduled Monday digest — by
   design; the reminder marker is set only when the reminder line was
   actually sent. (Unconfigured SMTP is an honest no-op that logs a skip
   and sends nothing.)

---

## 6. Step 5 — Telegram bot token + chat id (delete-request channel only)

1. In Telegram, message **@BotFather** → `/newbot` → follow prompts →
   copy the bot token. Start a chat with the new bot (or add it to a
   small private operator group). Send it a message so an update exists.
2. Get the chat id:

   ```sh
   curl -sS "https://api.telegram.org/bot<TOKEN>/getMe"
   curl -sS "https://api.telegram.org/bot<TOKEN>/getUpdates" | jq '.result[-1].message.chat.id'
   ```

3. Put `TELEGRAM_TOKEN=<token>` and `TELEGRAM_CHAT_ID=<chat id>` in
   `deploy/.env`, then recreate the server (`docker compose -f
   deploy/docker-compose.yml up -d`).
4. End-to-end check with a delete request on a test take (take ids are
   in the admin API). If this is a new shell, re-run
   `set -a; . deploy/.env; set +a` from the repo root first (never echo
   it):

   ```sh
   curl -sS -H "x-admin-token: $ADMIN_TOKEN" \
     "http://$(tailscale ip -4):8081/api/takes" | jq -r '.takes[0].id'
   curl -sS -X POST "https://<hostname>/api/takes/<TAKE_ID>/delete-request"
   ```

   Expected evidence: exact response
   `Josh will take care of it. Nothing is deleted by this page.`; Telegram
   receives `Delete request: <Person Name> — take <TAKE_ID>`; admin
   `/api/delete-requests` shows the open request; **nothing is deleted**
   (the app has no delete path — deletion is always Josh's). Telegram is
   used for delete requests **only** (arrival/digest/annual reminder are
   email).

---

## 7. Step 6 — Uptime monitor on `/api/health`

1. Create a free HTTP check at an uptime-monitor provider
   (healthchecks.io-style is fine — provider is builder latitude).
   - URL: `https://<hostname>/api/health`
   - Method GET; expected HTTP 200 (optionally assert body `{"ok":true}`)
   - Period 1–5 min; **alert after 2 consecutive missed pings** to your
     email (`SMTP_TO` or another reachable inbox).
2. Expected evidence: dashboard shows the check **up** (green pings)
   corresponding to cloudflared/server running; then test the alert path:
   `docker compose -f deploy/docker-compose.yml stop cloudflared`, wait
   for **two** missed checks, confirm the alert email arrives, then
   `docker compose -f deploy/docker-compose.yml start cloudflared` and
   confirm recovery email/dashboard green. Record the check name/id and
   alert-email evidence. (`/api/health` is tokenless, never rate-limited,
   and returns `{"ok":true}`.)

---

## 8. Step 7 — `copyRequiresWriterPermission` verification

Spec §6.5: viewers can download by default; Google's
`copyRequiresWriterPermission` field exists in the Drive API but its
consumer/personal-account availability is ambiguous — the security
posture **never depends on it**. The watch link is the secret; revocation
is a Drive permission removal (or the
`rclone --config "$HOME/.config/videolegacy/rclone.conf" link --unlink ...`
form in Step 9).

> Honest note: the v1 pipeline creates the public link with `rclone link`
> and does **not** call Drive `files.update` for this field. This step
> verifies the real-account behaviour so the result is recorded, not
> assumed; if `files.get` shows `false` and you want the restriction on a
> file, the PATCH below is the best-effort manual action (and a follow-up
> could wire it into the pipeline).

1. Get a linked file's Drive id (run `rclone lsjson` without `--stat`, or
   take the id from the Drive URL):

   ```sh
   docker compose -f deploy/docker-compose.yml exec server rclone lsjson \
     --config /db/rclone.conf "gdrive:Family Stories/<Person>/<YYYY>" \
     | jq -r '.[] | select(.Name=="<file>.mp4") | .ID'
   ```

2. Refresh and read the OAuth access token from the server's rclone
   config (running `rclone lsd` first makes rclone refresh an expired
   token):

   ```sh
   docker compose -f deploy/docker-compose.yml exec server rclone --config /db/rclone.conf lsd gdrive: >/dev/null
   ACCESS_TOKEN=$(docker compose -f deploy/docker-compose.yml exec -T server \
     rclone config dump --config /db/rclone.conf | jq -r '.gdrive.token' | jq -r '.access_token')
   curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
     "https://www.googleapis.com/drive/v3/files/<FILE_ID>?fields=id,name,copyRequiresWriterPermission,webViewLink" | jq .
   ```

   Expected evidence: JSON shows the `copyRequiresWriterPermission` field
   (record its value). Optionally try setting it:
   `curl -sS -X PATCH -H "Authorization: Bearer $ACCESS_TOKEN" -H
   'Content-Type: application/json' -d '{"copyRequiresWriterPermission":true}'
   "https://www.googleapis.com/drive/v3/files/<FILE_ID>"`, re-run
   `files.get`, and check in an incognito viewer whether download/print/
   copy is actually blocked. Record whether the field stuck and whether
   Drive's player honoured it; on personal accounts it may not. Either
   way the posture is best-effort only.

---

## 9. Step 8 — Production archive account + rclone config

1. On the daughter's dedicated archive Google account (the owning
   account; Josh holds credentials until she is old enough), create the
   real OAuth client per Step 1 (or reuse the published client from Step
   1 — there is no client switch later without rotating; `drive` scope
   keeps files reachable). Create the production config **outside the
   repo** with the explicit `--config` flag (same out-of-repo pattern as
   Step 2's `rclone-verify.conf`), on your laptop with that account:
   remote name `gdrive`, scope `drive`, `root_folder_id` left empty for
   the exact `Family Stories/...` layout (or the intentional wrapper
   folder per Step 1's root-folder pin note):

   ```sh
   mkdir -p "$HOME/.config/videolegacy"
   rclone config --config "$HOME/.config/videolegacy/rclone.conf"
   #   n) new remote → name: gdrive
   #   storage: drive
   #   client_id / client_secret: the published client from Step 1
   #   scope: drive (option 1)
   #   root_folder_id: leave empty (exact §6.5 layout), or the intentional wrapper ID
   #   auto config: y (browser on the laptop; sign in to the archive account)
   #   shared drive: n
   ```

   The resulting file lives at `$HOME/.config/videolegacy/rclone.conf`
   (outside the repo; `.gitignore`/`.dockerignore` also ignore
   `rclone.conf` anywhere as a belt-and-suspenders guard). Do not copy it
   into the repository or `deploy/`.
2. Write the config into the `db` volume from that out-of-repo path
   (never commit it):

   ```sh
   docker compose -f deploy/docker-compose.yml run --rm -T --entrypoint sh server \
     -c 'umask 077; cat > /db/rclone.conf' < "$HOME/.config/videolegacy/rclone.conf"
   docker compose -f deploy/docker-compose.yml run --rm --entrypoint rclone server \
     --config /db/rclone.conf listremotes
   docker compose -f deploy/docker-compose.yml run --rm --entrypoint rclone server \
     --config /db/rclone.conf lsd gdrive:
   ```

   Expected evidence: `listremotes` shows `gdrive:`; `lsd gdrive:` lists
   the archive account's My Drive (after go-live, `Family Stories` at top
   level). `RCLONE_REMOTE=gdrive` in `deploy/.env` matches.
3. **Inactive Account Manager** on the archive account: Google Account →
   **Data & privacy → Make a plan for your account → Inactive Account
   Manager**; set the inactivity period (e.g. 18 months — well inside
   Google's 2-year inactive-account deletion policy), add Josh as the
   trusted contact, save. Expected evidence: confirmation/receipt from
   Google and a note of the chosen period.

---

## 10. Step 9 — Go-live checklist

Work through every line; each has an evidence check.

- [ ] Docker Compose is **v2.24 or newer** (`docker compose version`) —
      required by the optional long-syntax `env_file` in
      `deploy/docker-compose.yml`.
- [ ] `bash deploy/verify.sh` → `verify: PASS`.
- [ ] `deploy/.env` has `BASE_URL`, `ADMIN_TOKEN` (generated), `ADMIN_BIND_IP=$(tailscale ip -4)`,
      `RCLONE_REMOTE=gdrive`, all `SMTP_*`, `TELEGRAM_TOKEN`/`TELEGRAM_CHAT_ID`,
      `TUNNEL_TOKEN`; `git status` is clean (no `.env`, rclone configs, or
      `.tgz` in the repo — credentials/backups live in
      `$HOME/.config/videolegacy/` and `$HOME/backups/` by construction,
      with the ignore belt in `.gitignore`/`.dockerignore`).
- [ ] `docker compose -f deploy/docker-compose.yml up -d --build`; `docker compose -f deploy/docker-compose.yml ps`
      shows server **healthy** and cloudflared running; `docker compose -f deploy/docker-compose.yml logs --tail=80 server`
      has no rclone-missing / boot errors.
- [ ] `deploy/cloudflared.yml` hostname edited to the real hostname; ingress
      validated; Cloudflare dashboard has **only** the public hostname →
      `http://server:8080` route; `curl https://<hostname>/api/health` → `{"ok":true}`.
- [ ] Tailnet-only admin + tunnel isolation enforcement (if this is a
      new shell, re-run `set -a; . deploy/.env; set +a` from the repo
      root first so `$ADMIN_TOKEN` is populated — never echo it):
      - from a tailnet device with header-capable client:
        `curl -fsS -H "x-admin-token: $ADMIN_TOKEN" http://$(tailscale ip -4):8081/api/people`
        → JSON `{"people":[...]}` (200);
      - from off-tailnet (phone on cellular): `curl -m 5 http://<tailscale-ip>:8081/`
        fails/times out (the admin listener is published only on the
        host's tailnet bind);
      - Cloudflare dashboard **Routes** list for the tunnel: exactly one
        route — public hostname → `http://server:8080` — and no route to
        8081 (the dashboard route list is the enforcement for a
        token/remotely-managed tunnel; `deploy/cloudflared.yml` is
        validated-only and cannot block a dashboard-added route);
      - public `curl -fsS https://<hostname>/api/health` → `{"ok":true}`.
- [ ] Add the first real person from admin (page or
      `POST http://$(tailscale ip -4):8081/api/people` with
      `x-admin-token` + JSON `{"name":"Mom","email":"..."}`); copy the
      returned `/r/` link; text it.
- [ ] **Real take end-to-end** from a family phone over `https://<hostname>/r/<token>`:
      record ~5 s video, stop, see "Saved"; admin takes list shows
      `saved`; arrival email arrives at `SMTP_TO` with the watch link and
      Drive path; Telegram is untouched for arrivals (email only).
- [ ] Drive layout exact:
      `rclone --config "$HOME/.config/videolegacy/rclone.conf" lsl "gdrive:Family Stories/<Person>/<YYYY>"`
      shows `YYYY-MM-DD HHmm — video.mp4` (and `originals/` only if it
      was a WebM re-encode) plus the `.json` sidecar; sidecar has sha256,
      duration, device, take id;
      `rclone --config "$HOME/.config/videolegacy/rclone.conf" lsjson --stat --hash "gdrive:Family Stories/<Person>/<YYYY>/<file>.mp4"`
      md5 matches; local mirror exists at
      `docker compose -f deploy/docker-compose.yml exec server ls -l "/data/mirror/Family Stories/<Person>/<YYYY>"`.
- [ ] Watch link opens in an incognito/logged-out browser and plays
      (record behavior; Google may show its own sign-in prompt/abuse
      heuristics — Drive's player is not ours). Revocation works:
      `rclone --config "$HOME/.config/videolegacy/rclone.conf" link --unlink "gdrive:Family Stories/<Person>/<YYYY>/<file>.mp4"`
      or Drive permission removal — a leaked watch link is a leaked
      recording; treat it as a secret).
- [ ] Delete request from the saved screen: Telegram receives
      `Delete request: ...`; admin shows the open request; **no take/file
      is deleted**; mark handled in admin when dealt with.
- [ ] Identity flows: a second device at the wall gets one email code
      (`POST /api/recover/start` → Brevo) and typing it verifies that
      device and reloads the CURRENT link (no rotation; device A's link
      and registry survive). Tokenless lost-link recovery (the page's
      "Lost your link?" check without a live token) rotates the tail and
      resets the device registry per §6.1a.
- [ ] Monday digest normal content renders (per-person takes/minutes/days
      since last take, stuck staging, open delete requests, recovery-codes
      counts, mirror size/drift, storage, incidents, and the tunnel line);
      the first-run archive-account sign-in reminder evidence lives in
      Step 4's test digest. `POST /api/digest/resend` with
      `{"force":true}` returns `{"sent":true}` and sends now (it bypasses
      today's marker); a manual send suppresses that day's scheduled
      Monday digest by design (one-digest-per-day invariant).
- [ ] Overnight backup: after 02:00 local,
      `rclone --config "$HOME/.config/videolegacy/rclone.conf" lsf "gdrive:Family Stories/_system/"`
      lists the SQLite backup + event-log files; failures would record
      `backup-failed` in the digest.
- [ ] Uptime monitor is up (Step 6) and its alert path was tested.
- [ ] Host auto-start: BIOS "restore power after loss" enabled; sleep
      disabled while on AC; Docker enabled on boot; compose services have
      `restart: unless-stopped`; optionally reboot the laptop and confirm
      `https://<hostname>/api/health` returns `{"ok":true}` within a few
      minutes without manual action.
- [ ] Secrets stored in password manager: `ADMIN_TOKEN`, `SMTP_PASS`,
      `TELEGRAM_TOKEN`, `TUNNEL_TOKEN`, and rclone configs (OAuth refresh
      token + client secret) at `$HOME/.config/videolegacy/rclone.conf`
      (production) / `rclone-verify.conf` (throwaway). Record where the
      next operator finds them; never in git.
- [ ] Annual sign-in reminder acknowledgment completed (Step 11).

---

## 11. Step 10 — VPS migration (designed fallback)

The stack has no home-laptop coupling beyond the two named volumes and
`deploy/.env`. An afternoon by design.

1. On the VPS (with Docker + compose **v2.24+** + Tailscale installed),
   copy the repo (or the `deploy/` + `server/` files) and `deploy/.env`,
   and copy the backup archives from the laptop's `$HOME/backups/` (they
   are kept outside the repo; `.gitignore`/`.dockerignore` also ignore
   `*.tgz` anywhere).
2. Export the two volumes from the laptop (stop the stack first for a
   consistent SQLite snapshot: `docker compose -f deploy/docker-compose.yml stop`).
   Tar work reuses the already-pinned `node:26-slim` base image (no extra
   floating tool image); the backups land in `$HOME/backups/`, outside
   the repo:

   ```sh
   mkdir -p "$HOME/backups"
   docker run --rm -v videolegacy_data:/data -v "$HOME/backups":/backup node:26-slim \
     tar czf /backup/videolegacy-data.tgz -C /data .
   docker run --rm -v videolegacy_db:/db -v "$HOME/backups":/backup node:26-slim \
     tar czf /backup/videolegacy-db.tgz -C /db .
   ```

   `videolegacy_db` includes SQLite + `rclone.conf`; `videolegacy_data`
   carries staging + the local mirror (the second archive location).
   Both files contain secrets/data — keep them outside the repo and
   delete them from `$HOME/backups/` once the VPS restore is verified.
3. Restore on the VPS from its `$HOME/backups/` (copy the two `.tgz` files
   there first), again using the pinned `node:26-slim` image for tar:

   ```sh
   mkdir -p "$HOME/backups"
   docker volume create videolegacy_data
   docker volume create videolegacy_db
   docker run --rm -v videolegacy_data:/data -v "$HOME/backups":/backup node:26-slim \
     tar xzf /backup/videolegacy-data.tgz -C /data
   docker run --rm -v videolegacy_db:/db -v "$HOME/backups":/backup node:26-slim \
     tar xzf /backup/videolegacy-db.tgz -C /db
   ```

4. Set `ADMIN_BIND_IP` to the VPS's `tailscale ip -4` in `deploy/.env`
   (admin stays tailnet-only), then `docker compose -f
   deploy/docker-compose.yml up -d --build` on the VPS.
5. Tunnel cutover: either move the tunnel token to the VPS and stop the
   laptop's cloudflared (`docker compose -f deploy/docker-compose.yml
   stop cloudflared` — don't run both connectors unless you intend a
   replica) — the same named tunnel reconnects from the VPS; or create a
   new named tunnel on the VPS and **re-point DNS**: update the proxied
   CNAME to `<NEW_TUNNEL_ID>.cfargotunnel.com` (or dashboard route), or
   use `cloudflared tunnel route dns <new-tunnel> <hostname>`. TTL/propagation
   applies; Cloudflare proxied records update quickly.
6. Expected evidence: VPS `docker compose ps` both healthy;
   `curl https://<hostname>/api/health` → `{"ok":true}`; admin reachable
   only at VPS tailnet IP:8081 with header; existing people/takes history
   intact (`GET /api/takes`);
   `rclone --config "$HOME/.config/videolegacy/rclone.conf" lsd gdrive:"Family Stories"`
   sees the archive; local mirror files present; one new test take saves
   end-to-end; new arrival email/watch link work. Rollback: start the
   laptop stack again and revert DNS/replica.

---

## 12. Step 11 — Annual sign-in-reminder acknowledgment + ongoing ops

**Why:** Google's inactive-account policy may delete an account and its
data after **2 years** of inactivity; the archive lives in the daughter's
dedicated account, so Josh signs into it yearly (and uses Drive for a few
minutes). The app carries a once-a-year reminder in the Monday digest
(`annual-reminder:last-sent` in `system_state`; fires when >350 days have
elapsed — including the first digest). The first-run occurrence is
evidenced in Step 4's test digest; the marker is set only when the
reminder line was actually included in a sent digest. This requirement
is Josh's to honor; the app makes it impossible to forget.

1. When the reminder line
   `Archive-account sign-in reminder: sign into the archive account and
   use Drive for a few minutes this week.` appears in the digest (it
   will appear in the first digest too), sign into the archive account,
   open Drive, and use it for a few minutes (e.g. view a recording).
2. **Acknowledge in writing** in the ops record (password manager note /
   calendar): date, that the sign-in was completed, and set a calendar
   reminder for the next year. Expected evidence: the digest email text
   showing the reminder line + your dated acknowledgment entry. The app
   records the send in `system_state`; the next reminder fires ~350 days
   later (the 15-day slack lands it in a Monday digest).
3. Annual hygiene: keep **Inactive Account Manager** configured on the
   archive account (Step 8), keep the OAuth client **In production**, and
   if rclone auth ever fails, re-auth with
   `rclone config reconnect --config "$HOME/.config/videolegacy/rclone.conf" gdrive:`
   (one command; the digest/email alerts surface the failure).

**Other ongoing ops:**

- **Backups**: nightly SQLite + event log to `Family Stories/_system/`
  via rclone; weekly Monday reconcile compares local mirror ↔ Drive and
  alerts on drift (never prunes). Restore drill: pull the backup from
  `_system/` and the mirror from `videolegacy_data`.
- **Reissue vs re-send**: re-send link (`POST /api/people/:id/resend-link`)
  returns the current link without rotating (requires the original
  `ADMIN_TOKEN`); reissue (`POST /api/people/:id/reissue`) rotates the
  tail and clears the device registry.
- **Delete requests are always manual**: the app never deletes takes.
  Delete the Drive file/folder + mirror copy yourself when you decide
  to, then mark the request handled in admin (bookkeeping only).
- **Upgrades**: image pins live in `server/Dockerfile` and
  `deploy/docker-compose.yml`; bump deliberately, re-run `bash
  deploy/verify.sh`, update the plan's provenance rows if a pin changes.
  **Migrations:** the SQLite schema migrations run automatically at boot
  when the new image starts; never edit a shipped migration. Before
  upgrading, stop the stack
  (`docker compose -f deploy/docker-compose.yml stop`) and back up the
  `db` volume (the SQLite DB + `rclone.conf`) per Step 10's volume-tar
  commands; the `data` volume (takes + mirror) moves with it.

---

## 13. Evidence hand-back checklist (per builder rules §8)

Collect and keep for the record:

- [ ] `bash deploy/verify.sh` output (green) + first-run image versions
      (`docker compose ... exec server ffmpeg -version | head -1`;
      `rclone version | head -1`; cloudflared version).
- [ ] OAuth client: project/client id (secret in password manager),
      consent screen **In production**, Drive scope, `root_folder_id`
      decision.
- [ ] Throwaway Drive verification JSONs: `lsjson --stat --hash` with
      `md5`, `rclone link` URL, `copyto` `lsl` path exact §6.5.
- [ ] Tunnel: dashboard route list screenshot (only public hostname →
      `http://server:8080`), `ingress validate` output, `dig` + public
      `/api/health` response, cloudflared logs connected.
- [ ] Brevo: domain verified screenshot, `dig` TXT/DKIM/DMARC outputs,
      received test digest with SPF/DKIM/DMARC pass headers.
- [ ] Telegram: delete-request test message received (and exact page
      response); no other Telegram traffic.
- [ ] Uptime monitor: up pings + one alert-after-two-misses email and
      recovery.
- [ ] `files.get` JSON showing `copyRequiresWriterPermission` (value
      recorded; incognito download observation if tested).
- [ ] Go-live take: arrival email, Drive path listing + sidecar content,
      local mirror listing, watch link incognito playback, digest
      resend with annual reminder line, overnight `_system/` backup
      listing.
- [ ] Annual sign-in reminder acknowledgment date + Inactive Account
      Manager confirmation.
- [ ] VPS migration (if/when invoked): health check, history intact,
      test take, DNS repoint/replica evidence.
