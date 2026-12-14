#!/usr/bin/env bash
# Re-creates the dev-host e2e environment (the controller-verified recipe,
# 2026-12-13). /tmp does not survive container restarts — run this script
# after a restart, then `npm run e2e` works again.
#
# Why it exists: the dev host has no root, no system ffmpeg, and
# Chromium's system libraries are absent. Everything needed is extracted
# user-level from Debian bookworm packages into /tmp/ffapt:
#
#   ffprobe/ffmpeg 5.1.9-0+deb12u1   (bookworm main + bookworm-updates +
#                                     bookworm-security — dev-host tooling
#                                     only; Task 13's Docker sweep owns the
#                                     production ffmpeg pin)
#   fonts (DejaVu etc.) + a fontconfig conf pointing at them
#
# The e2e suite auto-detects the extraction (e2e/dev-host-env.mjs,
# playwright.config.ts): ffprobe resolves from the system PATH FIRST (so
# the same specs run unchanged in Task 13's image, where ffmpeg is a real
# dependency), falling back to /tmp/ffapt; Chromium's launch env is added
# only when the extraction exists.
#
# Task 10 adds rclone to the same recipe: the official release binary from
# downloads.rclone.org lands at /tmp/rclone/rclone (dev-host tooling only;
# Task 13's Docker sweep owns the production rclone pin). The server and
# tests resolve rclone PATH-first with this /tmp fallback. The dev-host
# download is pinned to v1.76.1 (the binary all Task 10 tests ran against)
# and verified against the official SHA256SUMS published alongside it at
# https://downloads.rclone.org/v1.76.1/SHA256SUMS — the script downloads
# both, checks the zip's SHA-256 against that published entry and the
# pinned digest, and fails loudly on any mismatch.
#
# Usage:
#   scripts/e2e-env.sh            # (re-)create the extraction (needs network)
#   scripts/e2e-env.sh --check    # verify what is present right now
#
# Everything lands under ${FFAPT_ROOT:-/tmp/ffapt} and
# ${RCLONE_ROOT:-/tmp/rclone} — nothing is installed, no root is used, and
# deleting those directories removes it completely.
set -euo pipefail

ROOT="${FFAPT_ROOT:-/tmp/ffapt}"
RCLONE_ROOT="${RCLONE_ROOT:-/tmp/rclone}"
# Pinned dev-host rclone (Task 13 owns the production pin/sweep row).
RCLONE_VERSION="v1.76.1"
RCLONE_ASSET="rclone-${RCLONE_VERSION}-linux-amd64.zip"
RCLONE_DOWNLOAD_BASE="https://downloads.rclone.org/${RCLONE_VERSION}"
# SHA-256 of $RCLONE_ASSET from the official
# $RCLONE_DOWNLOAD_BASE/SHA256SUMS (published by the rclone project).
RCLONE_SHA256="76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31"

# apt, but with all writable state under $ROOT (no root, no touch on the
# system's dpkg state — it is only READ for the installed-packages view)
APT_FLAGS=(
  -o Dir::State::lists="$ROOT/lists"
  -o Dir::Cache::archives="$ROOT/cache/archives"
  -o Dir::State::status=/var/lib/dpkg/status
)

LD_LIBRARY_PATHS=(
  "$ROOT/extract/usr/lib/x86_64-linux-gnu"
  "$ROOT/extract/usr/lib/x86_64-linux-gnu/blas"
  "$ROOT/extract/usr/lib/x86_64-linux-gnu/atlas"
  "$ROOT/extract/usr/lib/x86_64-linux-gnu/pulseaudio"
  "$ROOT/extract/usr/lib"
  "$ROOT/extract/lib/x86_64-linux-gnu"
  "$ROOT/extract/lib64"
)

check() {
  local status=0
  local ld_path
  ld_path="$(IFS=:; printf '%s' "${LD_LIBRARY_PATHS[*]}")"
  if [ -x "$ROOT/extract/usr/bin/ffprobe" ]; then
    LD_LIBRARY_PATH="$ld_path" "$ROOT/extract/usr/bin/ffprobe" -version | head -1
  else
    echo "MISSING: $ROOT/extract/usr/bin/ffprobe (run: $0)"
    status=1
  fi
  if command -v ffprobe > /dev/null; then
    echo "system ffprobe also on PATH: $(command -v ffprobe) (preferred by the e2e suite)"
  fi
  if [ ! -f "$ROOT/fontconfig/fonts.conf" ]; then
    echo "MISSING: $ROOT/fontconfig/fonts.conf (run: $0)"
    status=1
  fi
  if [ -x "$RCLONE_ROOT/rclone" ]; then
    "$RCLONE_ROOT/rclone" version | head -1
  elif command -v rclone > /dev/null; then
    echo "system rclone on PATH: $(command -v rclone) ($(rclone version | head -1))"
  else
    echo "MISSING: $RCLONE_ROOT/rclone (run: $0)"
    status=1
  fi
  if command -v node > /dev/null; then
    # the registry check the e2e run itself will do (browsers live in
    # $XDG_CACHE_HOME/ms-playwright on this host — /profile/cache)
    ( cd "$(dirname "$0")/.." && node -e '
      const { chromium } = require("playwright");
      try { console.log("chromium:", chromium.executablePath()); }
      catch (e) { console.log("chromium NOT FOUND — run: npx playwright install chromium"); }
    ' )
  fi
  exit "$status"
}

[ "${1:-}" = "--check" ] && check

mkdir -p "$ROOT/lists" "$ROOT/cache/archives" "$ROOT/extract" "$ROOT/fontconfig/cache"

# 1. package indexes (bookworm main + updates + security, from the host's
#    own sources — user-level state, nothing installed)
apt-get "${APT_FLAGS[@]}" update

# 2. ffmpeg plus its full recursive dependency closure, downloaded as .debs
#    (deps.txt records the closure the controller verified: 301 packages)
deps="$(
  apt-cache "${APT_FLAGS[@]}" depends --recurse \
    --no-recommends --no-suggests --no-conflicts --no-breaks \
    --no-replaces --no-enhances ffmpeg |
    grep -E '^[a-z0-9]' | sort -u
)"
echo "$deps" > "$ROOT/deps.txt"
echo "downloading $(echo "$deps" | wc -l) packages…"
(
  cd "$ROOT"
  xargs apt-get "${APT_FLAGS[@]}" download <<< "$deps"
)

# 3. extract every deb user-level (dpkg-deb -x needs no root)
for deb in "$ROOT"/*.deb; do
  dpkg-deb -x "$deb" "$ROOT/extract"
done

# 4. the fontconfig conf Chromium needs — without it the renderer FATALs
#    in SkFontMgr (no system fonts on this host)
cat > "$ROOT/fontconfig/fonts.conf" << EOF
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>$ROOT/extract/usr/share/fonts</dir>
  <cachedir>$ROOT/fontconfig/cache</cachedir>
  <match target="pattern">
    <test qual="any" name="family"><string>sans-serif</string></test>
    <edit name="family" mode="prepend" binding="same"><string>DejaVu Sans</string></edit>
  </match>
  <match target="pattern">
    <test qual="any" name="family"><string>serif</string></test>
    <edit name="family" mode="prepend" binding="same"><string>DejaVu Serif</string></edit>
  </match>
  <match target="pattern">
    <test qual="any" name="family"><string>monospace</string></test>
    <edit name="family" mode="prepend" binding="same"><string>DejaVu Sans Mono</string></edit>
  </match>
</fontconfig>
EOF

# 5. rclone (Task 10): pinned official release binary, idempotent. The zip
#    unpacks to rclone-$RCLONE_VERSION-linux-amd64/rclone; save just the
#    binary at $RCLONE_ROOT/rclone. downloads.rclone.org is the official
#    source; SHA256SUMS is downloaded alongside and verified before unzip.
if [ ! -x "$RCLONE_ROOT/rclone" ] && ! command -v rclone > /dev/null; then
  echo "installing rclone ${RCLONE_VERSION} into $RCLONE_ROOT/rclone…"
  mkdir -p "$RCLONE_ROOT"
  rclone_tmp="$(mktemp -d)"
  curl -fsSL "${RCLONE_DOWNLOAD_BASE}/${RCLONE_ASSET}" -o "$rclone_tmp/$RCLONE_ASSET"
  curl -fsSL "${RCLONE_DOWNLOAD_BASE}/SHA256SUMS" -o "$rclone_tmp/SHA256SUMS"
  expected_line="$(grep -E "^[0-9a-f]{64}  ${RCLONE_ASSET}$" "$rclone_tmp/SHA256SUMS" || true)"
  if [ -z "$expected_line" ]; then
    echo "ERROR: no SHA256SUMS entry for $RCLONE_ASSET in ${RCLONE_DOWNLOAD_BASE}/SHA256SUMS" >&2
    rm -rf "$rclone_tmp"
    exit 1
  fi
  published_sha="$(printf '%s\n' "$expected_line" | awk '{print $1}')"
  if [ "$published_sha" != "$RCLONE_SHA256" ]; then
    echo "ERROR: published SHA256SUMS digest for $RCLONE_ASSET ($published_sha) does not match the pinned $RCLONE_SHA256" >&2
    rm -rf "$rclone_tmp"
    exit 1
  fi
  if ! ( cd "$rclone_tmp" && printf '%s  %s\n' "$published_sha" "$RCLONE_ASSET" | sha256sum -c - ); then
    echo "ERROR: checksum verification failed for $RCLONE_ASSET" >&2
    rm -rf "$rclone_tmp"
    exit 1
  fi
  unzip -q "$rclone_tmp/$RCLONE_ASSET" -d "$rclone_tmp"
  cp "$rclone_tmp/rclone-${RCLONE_VERSION}-linux-amd64/rclone" "$RCLONE_ROOT/rclone"
  chmod +x "$RCLONE_ROOT/rclone"
  rm -rf "$rclone_tmp"
fi

# 6. browsers: idempotent (cached at \$XDG_CACHE_HOME/ms-playwright)
(
  cd "$(dirname "$0")/.."
  npx playwright install chromium
)

# 7. verify
echo
check
