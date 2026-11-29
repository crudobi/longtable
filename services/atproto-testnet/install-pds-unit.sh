#!/bin/bash
# install-pds-unit.sh — install the Longtable PDS as a user systemd unit.
# Run as crudobi. Renders @CI_ROOT@ into the template (no literal host
# paths in the repo), installs to ~/.config/systemd/user/, reloads,
# enables linger for the user (so the unit survives logout) and enables
# the unit. It does NOT start the unit: starting is the conversion
# step — stop the tmux lt-pds FIRST (it holds ports 2582/2583), then
# `systemctl --user start longtable-pds`, then verify with
# `node smoke.mjs` from this directory.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../../.." && pwd)
USER_NAME=$(id -un)

UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$UNIT_DIR"
sed "s|@CI_ROOT@|$ROOT|g" "$HERE/longtable-pds.service" > "$UNIT_DIR/longtable-pds.service"
systemctl --user daemon-reload

# Linger: the user manager must keep running after logout, or the unit
# dies with the session.
if [ "$(loginctl show-user "$USER_NAME" -p Linger --value 2>/dev/null)" != "yes" ]; then
  loginctl enable-linger "$USER_NAME" || echo "WARN: could not enable linger — the unit will stop at logout; enable it by hand: loginctl enable-linger $USER_NAME"
fi

systemctl --user enable longtable-pds.service

echo "longtable-pds installed (not started)."
echo "  start : systemctl --user start longtable-pds   (stop the tmux lt-pds FIRST)"
echo "  status: systemctl --user status longtable-pds"
echo "  logs  : $ROOT/ops/longtable-atproto/pds.log"
echo "  smoke : cd $HERE && node smoke.mjs"
