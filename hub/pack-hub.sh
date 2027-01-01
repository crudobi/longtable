#!/usr/bin/env bash
# pack-hub.sh — build the single-artifact Longtable hub tarball.
#
# Produces longtable-hub-<version>.tar.gz in the builds output dir
# (LT_BUILDS_DIR, default <LT_ROOT>/builds/longtable).
# containing everything a stranger needs: the hub supervisor, the web
# app build, signaling, AppView, the managed-PDS testnet stack, and all
# node_modules — no npm install, no repo checkout at deploy time.
#
# Run from anywhere: bash hub/pack-hub.sh
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

# L1 (2026-12-31 review): the tarball was named from package.json's
# version, which sits at 0.1.0 while releases are v0.4.0 — a
# misleading artifact name. Derive the version from git describe
# instead: an exact tag packs as that tag (longtable-hub-v0.4.0), a
# between-releases pack says so honestly (…-v0.4.0-15-g<sha>), and
# no release is invented. A dirty tree is marked -dirty. Only a
# non-git copy falls back to the package.json version.
VERSION="$(git describe --tags --always --dirty 2>/dev/null || node -p "require('./package.json').version")"
NAME="longtable-hub-$VERSION"
OUT_DIR="${LT_BUILDS_DIR:-$(cd "$REPO/../.." && pwd)/builds/longtable}"
mkdir -p "$OUT_DIR"

echo "[pack] building the web app (npm run build)…"
npm run build >/dev/null

STAGE_PARENT="$(mktemp -d)"
trap 'rm -rf "$STAGE_PARENT"' EXIT
STAGE="$STAGE_PARENT/$NAME"
mkdir -p "$STAGE"

echo "[pack] staging $NAME…"
# Hub runtime files.
cp hub/hub.mjs hub/turn-config.mjs hub/web-server.mjs hub/longtable-hub hub/hub.conf.example.json \
   hub/longtable-hub.service hub/README.md hub/TELEMETRY.md hub/pack-hub.sh hub/check-staged-deps.mjs hub/stranger-test.sh "$STAGE/"
chmod +x "$STAGE/longtable-hub"
# The built web app.
cp -r dist "$STAGE/app"
# Services (each carries its own node_modules — fully self-contained).
cp -r signaling "$STAGE/signaling"
cp -r appview "$STAGE/appview"
mkdir -p "$STAGE/services"
cp -r services/atproto-testnet "$STAGE/services/atproto-testnet"
cp -r lexicons "$STAGE/lexicons"
echo "$VERSION" > "$STAGE/VERSION"
# Never ship dev state that may have accumulated in the service dirs.
# L1: this used to remove only *.db/*.db-journal + media/test, so the
# tarball could carry appview/e2e, SQLite -wal/-shm sidecars (live
# index bytes!), firehose cursor files and their backups, and logs.
# Strip dev/test trees and every state-file shape outside
# node_modules (package fixtures inside node_modules are the
# packages' own business).
rm -rf "$STAGE/appview/media" "$STAGE/appview/test" "$STAGE/appview/e2e"
rm -f "$STAGE/signaling/server.test.mjs" "$STAGE/services/atproto-testnet/plc-check.test.mjs"
find "$STAGE" -path '*node_modules*' -prune -o -type f \( \
  -name '*.db' -o -name '*.db-journal' -o -name '*.db-wal' -o -name '*.db-shm' \
  -o -name 'firehose-cursor*' -o -name '*.bak-*' -o -name '*.log' \
  -o -name 'accounts.json' -o -name 'hub.conf.json' -o -name 'turn-password.txt' \
  \) -exec rm -f {} +
# Never ship npm .bin shims either: they are symlinks to dev CLIs the
# hub never executes, and a tarball must contain no symlinks at all
# (an absolute one once escaped the bundle — Wave 1). Nested
# dependencies carry their own .bin dirs, so strip every .bin under
# any node_modules in the stage, not just the top-level three.
find "$STAGE" -type d -name '.bin' -path '*node_modules*' -prune -exec rm -rf {} +
# L1: after the .bin strip, ANY remaining symlink fails the pack,
# named. A non-.bin symlink in the stage is either absolute (escapes
# the bundle on the stranger's machine) or a workspace link whose
# target may not be in the tarball — silently shipping or silently
# deleting it both produce a hub that breaks at import time. The
# operator fixes the tree (real npm ci install) and re-packs.
LEFTOVER_LINKS="$(find "$STAGE" -type l | head -n 20)"
if [ -n "$LEFTOVER_LINKS" ]; then
  echo "[pack] ERROR: symlinks remain in the stage after .bin strip — refusing to pack:" >&2
  echo "$LEFTOVER_LINKS" >&2
  exit 1
fi

# Verify the staged node_modules carries every service's declared
# dependencies (Wave 6: a stale appview/node_modules missing
# libsodium-wrappers packed fine and only died on import in the
# deployed hub). Fails loudly — no tarball — when a dep is missing.
echo "[pack] verifying staged dependencies…"
node hub/check-staged-deps.mjs "$STAGE"

echo "[pack] tarring…"
tar -czf "$OUT_DIR/$NAME.tar.gz" -C "$STAGE_PARENT" "$NAME"
rm -rf "$STAGE_PARENT"

ls -lh "$OUT_DIR/$NAME.tar.gz"
sha256sum "$OUT_DIR/$NAME.tar.gz"
echo "[pack] done: $OUT_DIR/$NAME.tar.gz"
