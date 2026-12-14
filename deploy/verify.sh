#!/usr/bin/env bash
# deploy/verify.sh — the Task 13 deploy test (the task's TDD test).
#
# Proves, against the committed deploy files and a throwaway compose
# project:
#   1. `docker compose -f deploy/docker-compose.yml config` parses cleanly;
#   2. the server image builds (`server/Dockerfile`);
#   3. the stack boots with a throwaway env (an env-defined local rclone
#      alias remote — no credentials, NO cloudflared/tunnel service) and
#      `/api/health` answers exactly {"ok":true} within 30 s;
#   4. `/r/:token` serves the real web/index.html and the page's module
#      dependencies load — exercising the dist/ ↔ web/ image layout;
#   5. the image really has the politeness/runtime tools it claims
#      (ffmpeg + libx264 encoder, rclone seeing the throwaway remote);
#   6. the cloudflared ingress config only routes the public port (8080)
#      and neither the compose service nor its ingress references/routes
#      the admin port (8081).
#
# Throwaway state only: isolated compose project `videolegacy-verify`,
# dynamic loopback ports, temp env dir; `compose down -v` in the trap.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT="videolegacy-verify"
COMPOSE_FILE="deploy/docker-compose.yml"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/videolegacy-verify.XXXXXX")"
ENV_FILE="$TMP/verify.env"

COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE" --env-file "$ENV_FILE")

cleanup() {
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() {
  echo "verify: FAIL: $*" >&2
  if [ -f "$TMP/up.log" ]; then
    echo "--- compose logs ---" >&2
    "${COMPOSE[@]}" logs --no-color 2>&1 | tail -80 >&2 || true
  fi
  exit 1
}

free_port() {
  node -e 'const net=require("node:net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p));});'
}

PUBLIC_PORT="$(free_port)"
ADMIN_PORT="$(free_port)"
if [ "$PUBLIC_PORT" = "$ADMIN_PORT" ]; then
  ADMIN_PORT="$(free_port)"
fi
ADMIN_TOKEN="verify-admin-token-$(node -e 'console.log(require("node:crypto").randomBytes(12).toString("hex"))')"

cat > "$ENV_FILE" <<EOF
BASE_URL=http://127.0.0.1:8080
ADMIN_TOKEN=$ADMIN_TOKEN
PUBLIC_PORT=$PUBLIC_PORT
ADMIN_PORT=$ADMIN_PORT
ADMIN_BIND_IP=127.0.0.1
RCLONE_REMOTE=verify
RCLONE_CONFIG=/db/verify-rclone.conf
RCLONE_CONFIG_VERIFY_TYPE=alias
RCLONE_CONFIG_VERIFY_REMOTE=/data/verify-drive
EOF
export VIDEOLEGACY_ENV_FILE="$ENV_FILE"

# --- 1. compose config (the exact command the plan names) ------------------
echo "verify: docker compose config"
if ! docker compose -f "$COMPOSE_FILE" config > "$TMP/compose-default.yml" 2> "$TMP/config.err"; then
  cat "$TMP/config.err" >&2 || true
  fail "docker compose -f $COMPOSE_FILE config exited non-zero"
fi

# --- 5/6a. static ingress + compose assertions -----------------------------
echo "verify: ingress and compose shape"
"${COMPOSE[@]}" config --format json > "$TMP/compose.json"
node - "$ROOT/deploy/cloudflared.yml" "$TMP/compose.json" <<'NODE'
const fs = require("node:fs");
const [ingressPath, composePath] = process.argv.slice(2);
const ingress = fs.readFileSync(ingressPath, "utf8");
const compose = JSON.parse(fs.readFileSync(composePath, "utf8"));

const errors = [];
const lines = ingress.split(/\r?\n/);
const stripComments = (s) => s.replace(/#.*$/, "").trim();
const active = lines.map(stripComments).filter((l) => l !== "");
const services = [];
let sawCatchAll = false;
let sawHost = false;
for (const line of active) {
  const m = /^(?:-\s+)?service:\s*(\S+)\s*$/.exec(line);
  if (m) services.push(m[1]);
  if (/^(?:-\s+)?hostname:\s*\S+/.test(line)) sawHost = true;
  if (m && m[1] === "http_status:404") sawCatchAll = true;
}
if (!sawHost) errors.push("cloudflared.yml has no hostname rule");
if (!sawCatchAll) errors.push("cloudflared.yml has no catch-all http_status:404 rule");
if (services.length === 0) errors.push("cloudflared.yml has no ingress service rules");
for (const svc of services) {
  if (svc !== "http://server:8080" && svc !== "http_status:404") {
    errors.push(`cloudflared.yml routes a non-public target: ${svc}`);
  }
}
if (active.some((l) => /8081|ADMIN_PORT|admin:8081/.test(l))) {
  errors.push("cloudflared.yml active ingress references the admin port (8081)");
}
const cf = compose.services?.cloudflared;
if (!cf) {
  errors.push("compose has no cloudflared service");
} else {
  const ports = cf.ports || [];
  if (ports.length > 0) errors.push("cloudflared compose service publishes ports: " + JSON.stringify(ports));
  const cmd = Array.isArray(cf.command) ? cf.command.join(" ") : String(cf.command || "");
  if (!cmd.includes("/etc/cloudflared/config.yml")) {
    errors.push("cloudflared command does not use the mounted config file: " + cmd);
  }
  const mounts = (cf.volumes || []).map((v) => (typeof v === "string" ? v : `${v.source}:${v.target}`));
  if (!mounts.some((v) => v.includes("cloudflared.yml") && v.includes("/etc/cloudflared/config.yml"))) {
    errors.push("cloudflared service does not mount deploy/cloudflared.yml at /etc/cloudflared/config.yml");
  }
}
const server = compose.services?.server;
if (!server) {
  errors.push("compose has no server service");
} else {
  if (String(server.cpus) !== "1.5") errors.push(`server cpus is not 1.5: ${server.cpus}`);
  if (String(server.mem_limit) !== "1073741824" && String(server.mem_limit) !== "1g") {
    errors.push(`server mem_limit is not 1g: ${server.mem_limit}`);
  }
  if (server.restart !== "unless-stopped") errors.push(`server restart is not unless-stopped: ${server.restart}`);
  const vols = (server.volumes || []).map((v) => (typeof v === "string" ? v : `${v.source}:${v.target}`));
  if (!vols.some((v) => v.includes("data") && v.includes("/data"))) errors.push("server missing data volume at /data");
  if (!vols.some((v) => v.includes("db") && v.includes("/db"))) errors.push("server missing db volume at /db");
  if (/8081/.test(JSON.stringify(server.ports || []))) {
    // Admin port may be published only on the loopback/tailnet bind; the
    // tunnel ingress must not route it. This script runs with loopback.
    const published = (server.ports || []).find((p) => String(p.target) === "8081" || String(p.published) === "8081");
    if (!published || !["127.0.0.1", "::1"].includes(String(published.host_ip))) {
      errors.push("admin port is not bound to loopback in the throwaway compose config: " + JSON.stringify(published));
    }
  }
}
if (errors.length) {
  console.error("verify: compose/ingress assertions failed:\n  - " + errors.join("\n  - "));
  process.exit(1);
}
NODE

# --- 2. build the server image ---------------------------------------------
echo "verify: docker build server/Dockerfile"
if ! docker build -t videolegacy-server:local -f server/Dockerfile . > "$TMP/build.log" 2>&1; then
  cat "$TMP/build.log" >&2 || true
  fail "docker build of server/Dockerfile failed"
fi

# --- 3. compose up: server only (throwaway env, no tunnel service) ---------
echo "verify: compose up (server only, throwaway env, no tunnel)"
if ! "${COMPOSE[@]}" up -d --no-build server > "$TMP/up.log" 2>&1; then
  cat "$TMP/up.log" >&2 || true
  fail "docker compose up failed"
fi

deadline=$((SECONDS + 30))
health=""
while [ "$SECONDS" -lt "$deadline" ]; do
  if health="$("${COMPOSE[@]}" exec -T server curl -fsS --max-time 2 "http://127.0.0.1:8080/api/health" 2>/dev/null)"; then
    break
  fi
  sleep 0.25
done
if [ "$health" != '{"ok":true}' ]; then
  fail "GET /api/health did not return {\"ok\":true} within 30s (got: ${health:-<no response>})"
fi
# Also prove the compose service name + port the cloudflared ingress
# targets (http://server:8080) resolves and answers from another container
# on the stack network.
NETWORK="${PROJECT}_default"
if ! docker run --rm --network "$NETWORK" --entrypoint curl videolegacy-server:local \
  -fsS --max-time 5 http://server:8080/api/health | grep -qx '{"ok":true}'; then
  fail "http://server:8080/api/health (cloudflared ingress target) did not answer from the compose network"
fi
echo "verify: /api/health -> $health"

# --- runtime tools in the image -------------------------------------------
"${COMPOSE[@]}" exec -T server ffmpeg -version >/dev/null 2>&1 || fail "ffmpeg missing in image"
"${COMPOSE[@]}" exec -T server sh -c 'ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libx264' \
  || fail "ffmpeg in image lacks libx264 encoder"
"${COMPOSE[@]}" exec -T server rclone version >/dev/null 2>&1 || fail "rclone missing in image"
if ! "${COMPOSE[@]}" exec -T server rclone listremotes 2>/dev/null | grep -qx 'verify:'; then
  fail "throwaway local rclone remote (env-configured) is not visible in the container"
fi

# --- 4. /r/ page content through the container (dist <-> web layout) -------
person_json="$("${COMPOSE[@]}" exec -T server curl -fsS \
  -H "x-admin-token: $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Verify Person"}' "http://127.0.0.1:8081/api/people")" \
  || fail "admin POST /api/people failed (admin port / DB init)"
person_url="$(node -e 'const j=JSON.parse(process.argv[1]); if(!j.url) process.exit(2); process.stdout.write(j.url);' "$person_json")" \
  || fail "admin POST /api/people returned no url: $person_json"
page="$("${COMPOSE[@]}" exec -T server curl -fsS "$person_url")" || fail "GET $person_url failed"
if ! printf '%s' "$page" | grep -q '<title>Family Stories</title>' || ! printf '%s' "$page" | grep -q '/recorder.js'; then
  fail "GET /r/:token did not serve web/index.html (dist<->web layout broken)"
fi
headers="$("${COMPOSE[@]}" exec -T server curl -fsS -D - "http://127.0.0.1:8080/recorder.js")" \
  || fail "GET /recorder.js failed"
if ! printf '%s' "$headers" | grep -qi '^content-type: text/javascript'; then
  fail "GET /recorder.js content-type is not text/javascript"
fi
printf '%s' "$headers" | grep -q 'createUploadQueue' || fail "/recorder.js did not serve recorder.js"
"${COMPOSE[@]}" exec -T server curl -fsS "http://127.0.0.1:8080/upload-queue.js" | grep -q 'createUploadQueue' \
  || fail "GET /upload-queue.js did not serve upload-queue.js"

echo "verify: PASS (compose config, build, health, /r/ page + statics, image tools, ingress isolation)"
