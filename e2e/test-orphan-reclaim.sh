#!/bin/bash
# test-orphan-reclaim.sh — M8 (2026-12-31 review) proof harness for
# identity-verified orphan reclaim in e2e/run-fleet.sh.
#
# Exercises the REAL reclaim_orphan_port / verify_rig_holder via
# run-fleet.sh's internal __reclaim-orphan / __verify-holder modes on
# scratch ports with dummy listeners:
#   * a NON-rig process holding a rig-shaped port is NOT killed and
#     the failure is loud (TCP and UDP/TURN shapes);
#   * a rig-shaped orphan (signaling server.mjs, AppView index.mjs
#     with an appview cwd, rig-config turnserver shape) IS reclaimed;
#   * the stateful testnet identity verifies without being killed;
#   * reclaim on a down port is a no-op success.
# Nothing here touches the live fleet ports, sessions, or services:
# listeners bind scratch ports only and LT_ROOT/FLEET_LOG_DIR point
# at the scratch dir.
#
# Usage: e2e/test-orphan-reclaim.sh
# Exit 0 only when every case passes.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
FLEET_SH=$HERE/run-fleet.sh
PASS_COUNT=0
FAIL_COUNT=0
pass() { PASS_COUNT=$((PASS_COUNT + 1)); echo "PASS: $1"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); echo "FAIL: $1"; }

T=$(mktemp -d)
PIDS=""
cleanup() {
  # shellcheck disable=SC2086
  [ -n "$PIDS" ] && kill $PIDS 2>/dev/null
  rm -rf "$T"
}
trap cleanup EXIT
mkdir -p "$T/root/ops/longtable-ci" "$T/logs"
export LT_ROOT="$T/root" FLEET_LOG_DIR="$T/logs"
export LT_RECLAIM_GRACE_TRIES=2
export LT_DEV_TURN_PASSWORD="test-only-not-a-credential"

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}
wait_tcp() { # port
  local i
  for i in $(seq 1 50); do
    python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(0.2); sys.exit(0 if s.connect_ex(("127.0.0.1",int(sys.argv[1])))==0 else 1)' "$1" && return 0
    sleep 0.2
  done
  return 1
}
alive() { kill -0 "$1" 2>/dev/null; }

# Dummy rig-shaped node listener: <dir>/<script> listens on argv port.
make_node_listener() { # path
  mkdir -p "$(dirname "$1")"
  cat > "$1" <<'EOF'
import net from 'node:net';
net.createServer(() => {}).listen(Number(process.argv[2]), '127.0.0.1');
EOF
}
# Dummy UDP listener script (identity comes from the exec -a shape).
cat > "$T/udp-listener.py" <<'EOF'
import socket, sys, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind(("127.0.0.1", int(sys.argv[1])))
while True:
    time.sleep(60)
EOF

# --- 1: non-rig TCP holder is NOT killed, failure is loud -----------
PORT=$(free_port)
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$T" > /dev/null 2>&1 &
PID=$!; PIDS="$PIDS $PID"
wait_tcp "$PORT" || fail "setup: non-rig TCP listener did not start"
out=""; rc=0; out=$("$FLEET_SH" __reclaim-orphan signaling "$PORT" tcp 2>&1) || rc=$?
if [ "$rc" != 0 ] && alive "$PID" && printf '%s\n' "$out" | grep -q "does not match the rig signaling identity"; then
  pass "non-rig TCP holder on a rig port is not killed and reclaim fails loudly"
else
  fail "non-rig TCP holder: rc=$rc alive=$(alive "$PID" && echo yes || echo no) out: $out"
fi
kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null

# --- 2: rig-shaped signaling orphan IS reclaimed --------------------
PORT=$(free_port)
make_node_listener "$T/signaling/server.mjs"
node "$T/signaling/server.mjs" "$PORT" > /dev/null 2>&1 &
PID=$!; PIDS="$PIDS $PID"
wait_tcp "$PORT" && alive "$PID" || fail "setup: rig signaling listener did not start"
out=""; rc=0; out=$("$FLEET_SH" __reclaim-orphan signaling "$PORT" tcp 2>&1) || rc=$?
sleep 0.5
if [ "$rc" = 0 ] && ! alive "$PID"; then
  pass "rig signaling orphan (server.mjs cmdline) is reclaimed"
else
  fail "rig signaling orphan: rc=$rc alive=$(alive "$PID" && echo yes || echo no) out: $out"
fi

# --- 3: rig-shaped AppView orphan (cwd identity) IS reclaimed -------
PORT=$(free_port)
make_node_listener "$T/appview/index.mjs"
(cd "$T/appview" && exec node index.mjs "$PORT") > /dev/null 2>&1 &
PID=$!; PIDS="$PIDS $PID"
wait_tcp "$PORT" && alive "$PID" || fail "setup: rig appview listener did not start"
out=""; rc=0; out=$("$FLEET_SH" __reclaim-orphan appview "$PORT" tcp 2>&1) || rc=$?
sleep 0.5
if [ "$rc" = 0 ] && ! alive "$PID"; then
  pass "rig AppView orphan (node index.mjs + appview cwd) is reclaimed"
else
  fail "rig appview orphan: rc=$rc alive=$(alive "$PID" && echo yes || echo no) out: $out"
fi

# --- 4: non-rig UDP holder (TURN shape) is NOT killed ---------------
PORT=$(free_port)
python3 "$T/udp-listener.py" "$PORT" > /dev/null 2>&1 &
PID=$!; PIDS="$PIDS $PID"
sleep 1
out=""; rc=0; out=$("$FLEET_SH" __reclaim-orphan turn "$PORT" udp 2>&1) || rc=$?
if [ "$rc" != 0 ] && alive "$PID" && printf '%s\n' "$out" | grep -q "does not match the rig turn identity"; then
  pass "non-rig UDP holder on the TURN port is not killed and reclaim fails loudly"
else
  fail "non-rig UDP holder: rc=$rc alive=$(alive "$PID" && echo yes || echo no) out: $out"
fi
kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null

# --- 5: rig-shaped TURN orphan IS reclaimed -------------------------
# Identity shape: turnserver with the rig config path in its cmdline
# (exec -a sets argv[0]; the listener itself is the UDP dummy).
PORT=$(free_port)
bash -c 'exec -a "turnserver -c /scratch/longtable-ci/turnserver.conf" python3 "$1" "$2"' _ "$T/udp-listener.py" "$PORT" > /dev/null 2>&1 &
PID=$!; PIDS="$PIDS $PID"
sleep 1
out=""; rc=0; out=$("$FLEET_SH" __reclaim-orphan turn "$PORT" udp 2>&1) || rc=$?
sleep 0.5
if [ "$rc" = 0 ] && ! alive "$PID"; then
  pass "rig TURN orphan (rig config path in cmdline) is reclaimed"
else
  fail "rig TURN orphan: rc=$rc alive=$(alive "$PID" && echo yes || echo no) out: $out"
fi

# --- 6: testnet identity verifies without killing -------------------
PORT=$(free_port)
make_node_listener "$T/services/atproto-testnet/start.mjs"
(cd "$T/services/atproto-testnet" && exec node start.mjs "$PORT") > /dev/null 2>&1 &
PID=$!; PIDS="$PIDS $PID"
wait_tcp "$PORT" && alive "$PID" || fail "setup: rig testnet listener did not start"
out=""; rc=0; out=$("$FLEET_SH" __verify-holder testnet "$PORT" tcp 2>&1) || rc=$?
if [ "$rc" = 0 ] && alive "$PID"; then
  pass "rig testnet holder verifies as rig identity and is left running"
else
  fail "rig testnet verify: rc=$rc alive=$(alive "$PID" && echo yes || echo no) out: $out"
fi
kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null

# --- 7: non-rig holder fails testnet verification, not killed -------
PORT=$(free_port)
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$T" > /dev/null 2>&1 &
PID=$!; PIDS="$PIDS $PID"
wait_tcp "$PORT" || fail "setup: non-rig testnet-port listener did not start"
out=""; rc=0; out=$("$FLEET_SH" __verify-holder testnet "$PORT" tcp 2>&1) || rc=$?
if [ "$rc" != 0 ] && alive "$PID"; then
  pass "non-rig holder fails testnet identity verification and is not killed"
else
  fail "non-rig testnet verify: rc=$rc alive=$(alive "$PID" && echo yes || echo no) out: $out"
fi
kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null

# --- 8: reclaim on a down port is a no-op success -------------------
PORT=$(free_port)
out=""; rc=0; out=$("$FLEET_SH" __reclaim-orphan signaling "$PORT" tcp 2>&1) || rc=$?
if [ "$rc" = 0 ]; then
  pass "reclaim on a down port is a no-op success"
else
  fail "reclaim on down port: rc=$rc out: $out"
fi

echo "orphan-reclaim tests: $PASS_COUNT passed, $FAIL_COUNT failed"
[ "$FAIL_COUNT" = 0 ]
