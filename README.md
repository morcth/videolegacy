# Family Stories (videolegacy)

Per-person video/voice capture funnel into a Google Drive archive with a
local mirror, arrival email, weekly digest, Telegram delete-request pings,
and a tailnet-only admin page.

Requires Docker Engine + **Docker Compose ≥ 2.24** (optional long-syntax
`env_file` in `deploy/docker-compose.yml`) and Node 26 for local
verification/dev.

```sh
# 1. Verify the deploy stack (compose config, build, health, /r/ page, ingress)
bash deploy/verify.sh
# 2. Local dev/tests (Node 26; e2e needs ffmpeg/rclone — scripts/e2e-env.sh on the dev host)
npm ci && npm run build && npm test && npm run e2e
# 3. Production: copy deploy/.env.example -> deploy/.env, fill it, then (after the runbook)
docker compose -f deploy/docker-compose.yml up -d --build
```

- **Deploy + production steps/evidence:** [`deploy/RUNBOOK.md`](deploy/RUNBOOK.md)
- **Real-device pilot matrix:** [`docs/PILOT.md`](docs/PILOT.md)
- **Design spec:** [`docs/superpowers/specs/2026-12-13-videolegacy-design.md`](docs/superpowers/specs/2026-12-13-videolegacy-design.md)
- **Implementation plan:** [`docs/superpowers/plans/2026-12-13-videolegacy-v1.md`](docs/superpowers/plans/2026-12-13-videolegacy-v1.md)
