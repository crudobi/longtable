#!/bin/bash
# run-fleet.sh — Longtable multi-emulator fleet test orchestrator.
#
# One entrypoint that takes the fleet from bare state to a full
# multi-device validation and back down again:
#
#   lock -> provision + boot all 3 AVDs (emu.sh/fleet.sh, idempotent,
#           includes fixture-CA trust) -> ensure support services
#           (Appium, HTTPS fixture, signaling, TURN, ATProto testnet
#           + seed, AppView, TLS proxies) -> install the APK under test
#           -> run the suite in a safe order with an app-data reset
#           before each stateful proof -> per-proof summary -> teardown
#           (all emulators stopped; shared services left running).
#
# Usage:
#   run-fleet.sh                 full suite (as above)
#   run-fleet.sh provision       provision + services + install APK only
#   run-fleet.sh run <proof>     reset + run one proof (fleet must be up;
#                                services are re-ensured cheaply)
#   run-fleet.sh teardown        stop all fleet emulators
#
# Suite order (it matters — see e2e/README.md "Fleet suite"):
#   e2e-gate, migration-proof, proof-p2p, proof-friends,
#   proof-manual-sdp, proof-public, proof-thirdparty, proof-importer,
#   proof-localapi, proof-hubfail
#   (proof-release-pairing is CI-only: it asserts a release-config
#   APK — hooks off, no dev TURN password — so it runs as its own
#   pipeline stage after release-build, never in this `all` suite,
#   which runs the proof build. `run proof-release-pairing` works
#   manually against a release-config APK.)
#   (proof-thirdparty consumes proof-public's seeded accounts + mimic
#    record; proof-hubfail runs last because it rewrites the devices'
#    hub configuration.)
#
# Env:
#   APK                APK under test (default: the published debug APK
#                      in the builds dir).
#                      CI passes the pristine-worktree build here.
#   LT_FLEET_NO_LOCK=1 the caller already holds the pipeline flock
#                      (CI stages). Standalone runs take the pipeline
#                      lock in the ops CI dir —
#                      the same lock the CI pipeline uses — so a manual
#                      run and a pipeline run can never collide on the
#                      shared emulators/Appium.
#   LT_FLEET_KEEP_UP=1 full-suite mode: skip the teardown at the end.
#   FLEET_LOG_DIR      where per-step logs + summary.txt go
#                      (default <ops>/longtable-ci/fleet-logs/<ts>)
#   LT_HOST_LAN_IP     this host's LAN address, used as the test-rig
#                      TURN relay/external address (CI sets it from the
#                      ops ci.env; default is a documentation-range IP).
#   LT_DEV_TURN_PASSWORD  test-rig TURN password; else read from the ops
#                      password file (see DEV_TURN_PASSWORD below).
#
# Teardown policy: ONLY the emulators are stopped. Appium, signaling,
# TURN, the testnet, the AppView, the TLS proxies, the HTTPS fixture and
# proof-hubfail's packaged hubs are shared box services with negligible
# idle cost; the emulators are the multi-GB RAM cost and the thing that
# must never idle forever. (In CI, teardown runs after the stage chain
# whether the chain passed or failed, and its result is recorded as a
# fleet-teardown entry in status.json; it does not retroactively block
# a publish that already passed every test stage — see run-pipeline.sh.)
#
# Failure honesty: any provisioning error (including a fixture-CA
# verify failure) or proof failure fails the run, names the step, and
# keeps its log. Nothing is ever skipped silently.
#
# Retry policy: emulator proofs are subject to infrastructure
# transients (emulator networking stalls, WebView/Appium hiccups) that
# manual sweeps always handled by re-running before believing a red.
# Each proof therefore gets up to LT_FLEET_PROOF_ATTEMPTS attempts
# (default 2): a failed attempt is followed by a guest reboot of the
# involved emulators and a full state reset. Assertions are never
# touched — a proof must pass in full on some attempt or the run
# fails. Attempts are bannered in the proof's log and a pass on a
# later attempt is noted in the summary.

set -uo pipefail

# Locations derive from this script's own path (env overrides win):
# the repo is <LT_ROOT>/code/longtable; ops/, builds/, tools/ are its
# siblings under LT_ROOT.
SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=${LT_REPO:-$(cd "$SELF_DIR/.." && pwd)}
ROOT=${LT_ROOT:-$(cd "$REPO/../.." && pwd)}
OPS_DIR=$ROOT/ops
E2E_DIR=$REPO/e2e
EMU_DIR=$ROOT/tools/android-emu
FLEET=$EMU_DIR/fleet.sh
FIXTURE_CERTS=$EMU_DIR/fixture-certs
TESTNET_DIR=$REPO/services/atproto-testnet
APPVIEW_DIR=$REPO/appview
ACCOUNTS_FILE=${ACCOUNTS_FILE:-$OPS_DIR/longtable-atproto/accounts.json}
LOCK_FILE=$OPS_DIR/longtable-ci/pipeline.lock
PKG=kitchen.longtable.app
APK="${APK:-$ROOT/builds/longtable/longtable-debug.apk}"
ADB=$ROOT/tools/android-sdk/platform-tools/adb
APPVIEW_DB=$OPS_DIR/longtable-appview/appview.db
HOST_LAN_IP="${LT_HOST_LAN_IP:-192.0.2.10}"

# Test-rig TURN state lives in the ops CI dir: the generated config
# embeds the dev TURN password, so it is never kept in the repo or /tmp.
# The password itself comes from LT_DEV_TURN_PASSWORD or the ops
# password file (single store, written out-of-band by rotation).
TURN_CONF=$OPS_DIR/longtable-ci/turnserver.conf
TURN_PID=$OPS_DIR/longtable-ci/turnserver.pid
TURN_LOG=$OPS_DIR/longtable-ci/turnserver.log
TURN_PASSWORD_FILE=$OPS_DIR/longtable-ci/dev-turn-password
DEV_TURN_PASSWORD="${LT_DEV_TURN_PASSWORD:-}"
if [ -z "$DEV_TURN_PASSWORD" ] && [ -f "$TURN_PASSWORD_FILE" ]; then
  DEV_TURN_PASSWORD=$(cat "$TURN_PASSWORD_FILE")
fi
export LT_DEV_TURN_PASSWORD="$DEV_TURN_PASSWORD"
export LT_HOST_LAN_IP="$HOST_LAN_IP"

# Absolute path to this script, for self-invocation of the internal
# __services/__install-apk/__probe-all subcommands. $0 alone is not
# enough: when the script is started by a relative path (e.g.
# `e2e/run-fleet.sh provision` from the repo root) and the main flow
# later cd's into $E2E_DIR, a relative $0 no longer resolves and the
# provision phase dies with "failed to run command 'e2e/run-fleet.sh'".
SELF=$(readlink -f "$0")

export PATH=/usr/local/bin:/usr/bin:/bin
export HOME="${HOME:-/home/$(id -un)}"
export JAVA_HOME=$ROOT/tools/jdk-21
export ANDROID_HOME=$ROOT/tools/android-sdk
export ANDROID_SDK_ROOT=$ANDROID_HOME
export APK

TS=$(date +%Y%m%d-%H%M%S)
LOGDIR="${FLEET_LOG_DIR:-$OPS_DIR/longtable-ci/fleet-logs/$TS}"
mkdir -p "$LOGDIR"

say() { echo "[fleet-run] $*"; }
RESULTS=""
FAILED=""
NOTES=""

note_for() { # proof-name -> "attempt N" if it passed on a later attempt
  local x
  for x in $NOTES; do case "$x" in "$1":*) echo "${x#*:}" | tr '-' ' ' ;; esac; done
}

record() { # name ok seconds
  if [ "$2" = "ok" ]; then RESULTS="$RESULTS$1:ok:$3,"; else RESULTS="$RESULTS$1:fail:$3,"; FAILED="$FAILED $1"; fi
}

run_step() { # name timeout_s cmd...
  local name=$1 tmo=$2; shift 2
  local t0=$SECONDS rc
  say "=== step: $name (timeout ${tmo}s)"
  timeout --kill-after=30s "${tmo}s" "$@" 2>&1 | tee "$LOGDIR/$name.log"
  rc=${PIPESTATUS[0]}
  if [ "$rc" = "0" ]; then
    record "$name" ok $((SECONDS-t0)); say "--- step $name OK ($((SECONDS-t0))s)"
    return 0
  fi
  record "$name" fail $((SECONDS-t0))
  say "--- step $name FAILED rc=$rc ($((SECONDS-t0))s) — log: $LOGDIR/$name.log"
  return 1
}

# --- locking ---------------------------------------------------------------
take_lock() {
  if [ "${LT_FLEET_NO_LOCK:-}" = "1" ]; then
    say "lock: held by caller (LT_FLEET_NO_LOCK=1)"
    return 0
  fi
  exec 9>"$LOCK_FILE"
  say "lock: acquiring $LOCK_FILE (same flock as the CI pipeline)..."
  if ! flock -w 14400 9; then
    say "ERROR: could not acquire the pipeline lock within 4h" >&2
    return 1
  fi
  say "lock: acquired"
}

# --- support services --------------------------------------------------------
# NOTE: no `grep -q` on these pipes. With pipefail, grep -q exiting on
# first match SIGPIPEs ss (exit 141) and the pipeline reports failure
# despite the match — on this box the UDP table is huge and :3478 has
# ~50 sockets, so udp_listening read as permanently down and every
# ensure_turn burned its full wait loop (seen 2026-10-13). Plain grep
# reads to EOF; its exit code is the verdict.
port_listening() { ss -ltn 2>/dev/null | grep ":$1 " > /dev/null; }

# Orphan guard (5a75d1b shape, generalized to AppView in Wave 8, to
# TURN (UDP) + TLS proxies in the orphan-reclaim generalization): a
# previous run's server can outlive its tmux session, leaving its port
# up with no session to kill. A bare "already up" (or a kill-session
# that no-ops) would then trust the orphan and skip the restart,
# leaving stale code serving. After any kill, verify the port actually
# went down; reclaim it if not; fail closed if it will not die. A
# no-op when the port is already down.
#
# M8 (2026-12-31 review): reclaim kills by IDENTITY, never by port
# alone. The old `fuser -k <port>` killed whatever same-user process
# held the port — including the user's own unrelated hub/AppView/dev
# server that happened to sit on a rig port. Now every holder pid is
# verified against the expected rig service (cmdline shape, plus cwd
# or pidfile where the cmdline alone is ambiguous) before any signal
# is sent, and only the verified pids are signalled. A holder that
# does not match the rig identity is NEVER killed: reclaim fails
# loudly naming the pid + comm (never the full cmdline, which could
# carry someone else's arguments), and the caller fails — except TURN,
# whose foreign-holder path warns and continues without rig TURN.
# A port that is up with NO visible holder is held by another user
# (fuser only sees same-user sockets): also never killed, also loud.
udp_listening()  { ss -lun 2>/dev/null | grep ":$1 " > /dev/null; }

port_holders() { # port proto -> holder pids (same-user only), space-separated
  fuser "$1/$2" 2>/dev/null || true
}
holder_cmdline() { # pid -> cmdline with NULs as spaces (empty if gone)
  tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null || true
}
holder_cwd() { # pid -> cwd, "(deleted)" suffix stripped (CI worktrees)
  local cwd
  cwd=$(readlink "/proc/$1/cwd" 2>/dev/null || true)
  printf '%s' "${cwd% (deleted)}"
}
holder_comm() { # pid -> short comm name, for loud-but-safe messages
  cat "/proc/$1/comm" 2>/dev/null || echo "?"
}
holder_unit() { # pid -> systemd unit from its cgroup, if any
  # A rig service under a systemd unit (the testnet PDS runs as a
  # user unit, not a tmux session) is MANAGED, not an orphan: its
  # session being absent is the normal state, and killing it would
  # fight the service manager (and wipe the testnet's in-memory PLC).
  grep -aoE '[A-Za-z0-9_.@-]+\.service' "/proc/$1/cgroup" 2>/dev/null | head -1 || true
}

# rig_identity_matches <identity> <pid>: 0 when the pid's cmdline/cwd/
# pidfile match the rig service shape this script starts. Patterns
# anchor on the script path + distinguishing arguments, and tolerate
# the repo being a CI worktree (paths differ, suffixes do not).
rig_identity_matches() {
  local identity=$1 pid=$2 cmd cwd
  cmd=$(holder_cmdline "$pid")
  [ -n "$cmd" ] || return 1
  case "$identity" in
    signaling)
      case "$cmd" in *"/signaling/server.mjs"*) return 0 ;; esac ;;
    turn)
      # Rig coturn only: the generated rig config path, or the pid
      # recorded in the rig pidfile. A system coturn (its own config
      # under /etc) matches neither and is foreign.
      case "$cmd" in *"turnserver"*"longtable-ci/turnserver.conf"*) return 0 ;; esac
      if [ -f "$TURN_PID" ] && [ "$(cat "$TURN_PID" 2>/dev/null)" = "$pid" ]; then
        case "$cmd" in *"turnserver"*) return 0 ;; esac
      fi ;;
    tls-pds)
      case "$cmd" in *"/tls-proxy.mjs 2584 "*) return 0 ;; esac ;;
    tls-appview)
      case "$cmd" in *"/tls-proxy.mjs 3211 "*) return 0 ;; esac ;;
    appview)
      # Started as `cd appview && node index.mjs`: the cmdline alone
      # is generic, so the cwd must be an appview dir too.
      cwd=$(holder_cwd "$pid")
      case "$cmd" in *"node index.mjs"*|*"node "*"appview/index.mjs"*)
        case "$cwd" in */appview) return 0 ;; esac ;;
      esac ;;
    appium)
      # The rig's distinguishing flags, not just any Appium a user
      # might run for another project on the default port.
      case "$cmd" in *"appium"*"--port 4723"*"--allow-insecure"*) return 0 ;; esac ;;
    fixture)
      case "$cmd" in *"/fixtures/serve-https.py"*" 18443"*) return 0 ;; esac ;;
    testnet)
      # Started as `cd services/atproto-testnet && node start.mjs`
      # (tmux) or the same shape under the user unit.
      cwd=$(holder_cwd "$pid")
      case "$cmd" in *"node start.mjs"*|*"node "*"atproto-testnet/start.mjs"*)
        case "$cwd" in */services/atproto-testnet) return 0 ;; esac ;;
      esac ;;
    *) say "ERROR: rig_identity_matches: unknown identity '$identity'" >&2; return 1 ;;
  esac
  return 1
}

# verify_rig_holder <identity> <port> [proto] [quiet]
#   0 = port down, or every visible holder matches the rig identity
#   1 = a holder does NOT match (or none is visible: another user's
#       process). Loud unless "quiet" (TURN downgrades to a warning).
# Never signals anything.
verify_rig_holder() {
  local identity=$1 port=$2 proto=${3:-tcp} quiet=${4:-} holders pid
  if [ "$proto" = "udp" ]; then udp_listening "$port" || return 0
  else port_listening "$port" || return 0; fi
  holders=$(port_holders "$port" "$proto")
  if [ -z "${holders// /}" ]; then
    [ "$quiet" = "quiet" ] || say "ERROR: :$port/$proto is up but no same-user holder is visible (another user's process?) — refusing to trust or kill it as the rig $identity" >&2
    return 1
  fi
  for pid in $holders; do
    if ! rig_identity_matches "$identity" "$pid"; then
      [ "$quiet" = "quiet" ] || say "ERROR: :$port/$proto is held by pid $pid ($(holder_comm "$pid")), which does not match the rig $identity identity — NOT killing it and NOT trusting it as already up. Free the port or stop that process, then re-run." >&2
      return 1
    fi
  done
  return 0
}

# holder_managed <identity> <port> <session>: 0 when the rig holder is
# managed (tmux session present, or running under a systemd unit) —
# i.e. "already up" is the managed service, not an orphan. Caller must
# have verified identity first.
holder_managed() {
  local identity=$1 port=$2 session=$3 pid unit
  if [ -n "$session" ] && tmux has-session -t "$session" 2>/dev/null; then return 0; fi
  for pid in $(port_holders "$port" tcp); do
    unit=$(holder_unit "$pid")
    if [ -n "$unit" ]; then
      say "$identity: holder pid $pid is managed by systemd unit $unit (no tmux session expected)"
      return 0
    fi
  done
  return 1
}

# reclaim_orphan_port <identity> <port> [tcp|udp]
# Grace-wait for the port to drop (a just-killed session's process may
# still be exiting); if it stays up, verify every holder's identity
# and signal ONLY the verified rig pids (TERM, then KILL after a
# re-verify, so a recycled pid is never signalled). A non-rig holder
# fails loudly and is never signalled. TURN binds both protocols, so
# its reclaim calls this twice, once per protocol.
# LT_RECLAIM_GRACE_TRIES overrides the grace loop (test harness).
reclaim_orphan_port() {
  local identity=$1 port="$2" proto="${3:-tcp}" j pid holders
  case "$proto" in
    tcp|udp) ;;
    *) say "ERROR: reclaim_orphan_port: bad proto '$proto'" >&2; return 1 ;;
  esac
  local up
  if [ "$proto" = "udp" ]; then up=udp_listening; else up=port_listening; fi
  for j in $(seq 1 "${LT_RECLAIM_GRACE_TRIES:-20}"); do "$up" "$port" || return 0; sleep 0.5; done
  "$up" "$port" || return 0
  verify_rig_holder "$identity" "$port" "$proto" || return 1
  holders=$(port_holders "$port" "$proto")
  say "reclaim: :$port/$proto up but its session is gone (rig $identity orphan, pid(s):$holders) — reclaiming verified holder(s) only"
  for pid in $holders; do kill "$pid" 2>/dev/null || true; done
  for j in $(seq 1 20); do "$up" "$port" || return 0; sleep 0.5; done
  # Still up: KILL, but only pids that STILL verify as the rig
  # identity (pid-reuse guard).
  for pid in $(port_holders "$port" "$proto"); do
    if rig_identity_matches "$identity" "$pid"; then kill -9 "$pid" 2>/dev/null || true; fi
  done
  for j in $(seq 1 20); do "$up" "$port" || return 0; sleep 0.5; done
  say "ERROR: rig $identity orphan on :$port/$proto would not die" >&2
  return 1
}


tmux_fresh() { # session, command-string — kill any stale session first.
  # A leftover session whose process died (e.g. a pane whose command was
  # piped through `head` and got SIGPIPEd) must never be mistaken for a
  # running service: callers probe the PORT, and on failure recreate.
  tmux kill-session -t "$1" 2>/dev/null || true
  tmux new -s "$1" -d "$2"
}

wait_http() { # url, tries — curl -sf until success
  local url=$1 tries=${2:-30} i
  for i in $(seq 1 "$tries"); do
    if curl -sf --max-time 3 "$url" > /dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}
wait_https_k() { # url, tries — same, self-signed fixture cert
  local url=$1 tries=${2:-30} i
  for i in $(seq 1 "$tries"); do
    if curl -skf --max-time 3 "$url" > /dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

ensure_appium() {
  # M8 orphan probe: "already up" used to trust whatever answered on
  # :4723. Now the holder must verify as the rig Appium; a rig orphan
  # (session gone, not systemd-managed) is reclaimed and restarted
  # managed; a non-rig holder fails loudly and is never killed.
  if port_listening 4723; then
    verify_rig_holder appium 4723 || return 1
    if curl -sf --max-time 3 http://127.0.0.1:4723/status > /dev/null 2>&1 \
       && holder_managed appium 4723 longtable-appium; then
      say "appium: already up"
      return 0
    fi
    say "appium: rig holder on :4723 is orphaned or not answering — reclaiming"
    tmux kill-session -t longtable-appium 2>/dev/null || true
    reclaim_orphan_port appium 4723 || return 1
  fi
  say "appium: starting (tmux longtable-appium)"
  tmux kill-session -t longtable-appium 2>/dev/null || true
  # NEW-L25: Appium logs to a per-run file under LOGDIR (parameterised
  # via FLEET_LOG_DIR, never a literal ops path). An already-running
  # Appium (port check above) keeps its own logging — the --log only
  # applies to a server this script starts.
  tmux new -s longtable-appium -d "env ANDROID_HOME=$ANDROID_HOME ANDROID_SDK_ROOT=$ANDROID_SDK_ROOT JAVA_HOME=$JAVA_HOME PATH=/usr/local/bin:/usr/bin:/bin appium server --address 127.0.0.1 --port 4723 --allow-insecure uiautomator2:chromedriver_autodownload --log \"$LOGDIR/appium.log\""
  wait_http http://127.0.0.1:4723/status 30 || { say "ERROR: appium did not start" >&2; return 1; }
}

ensure_fixture() {
  [ -f "$FIXTURE_CERTS/server.crt" ] || { say "ERROR: fixture certs missing: $FIXTURE_CERTS" >&2; return 1; }
  # M8 orphan probe, same shape as ensure_appium.
  if port_listening 18443; then
    verify_rig_holder fixture 18443 || return 1
    if curl -sk --max-time 3 -o /dev/null -w "%{http_code}" "https://127.0.0.1:18443/recipe.html" 2>/dev/null | grep -q 200 \
       && holder_managed fixture 18443 lt-fixture-https; then
      say "https fixture: already up"
      return 0
    fi
    say "https fixture: rig holder on :18443 is orphaned or not answering — reclaiming"
    tmux kill-session -t lt-fixture-https 2>/dev/null || true
    reclaim_orphan_port fixture 18443 || return 1
  fi
  say "https fixture: starting (tmux lt-fixture-https)"
  tmux kill-session -t lt-fixture-https 2>/dev/null || true
  tmux new -s lt-fixture-https -d "python3 $E2E_DIR/fixtures/serve-https.py $FIXTURE_CERTS 18443"
  wait_https_k https://127.0.0.1:18443/recipe.html 15 || { say "ERROR: https fixture did not start" >&2; return 1; }
}

ensure_signaling() {
  if port_listening 4444; then
    # M8: the holder must verify as the rig signaling server before
    # it is trusted OR reclaimed. A non-rig holder (the user's own
    # dev server on :4444) fails loudly and is never killed.
    verify_rig_holder signaling 4444 || return 1
    if holder_managed signaling 4444 lt-signaling; then say "signaling: already up"; return 0; fi
    # Port up but no session: a previous run's node outlived its tmux
    # session (orphaned server socket) and still holds :4444. A bare
    # "already up" here would leave the next proof with no session to
    # kill (f93743f: proof-p2p failed 4/4 at the partition kill).
    # Reclaim the verified orphan, then start a managed session.
    say "signaling: port up but session gone (orphan) — reclaiming :4444"
    reclaim_orphan_port signaling 4444 || return 1
  fi
  # The signaling server is a standalone subpackage (@longtable/signaling,
  # depends on `ws`). A cold box — or a checkout whose node_modules was
  # wiped — has no signaling/node_modules, and node then dies instantly
  # with ERR_MODULE_NOT_FOUND, which used to surface only as the opaque
  # "signaling did not start". Install the deps when missing so a cold
  # start works; skip when already installed.
  if [ ! -d "$REPO/signaling/node_modules/ws" ]; then
    say "signaling: installing deps (npm ci in signaling/)"
    (cd "$REPO/signaling" && npm ci --no-audit --no-fund) || { say "ERROR: signaling npm ci failed" >&2; return 1; }
  fi
  say "signaling: starting (tmux lt-signaling)"
  # tmux panes do not inherit LT_ROOT from the spawning shell, and
  # server.mjs derives its fixture-cert path from LT_ROOT when unset:
  # from a CI worktree the path-derived fallback points at the ops
  # dir, so the L15 fail-closed guard refuses to start. Forward it.
  tmux_fresh lt-signaling "env LT_ROOT=$ROOT node $REPO/signaling/server.mjs"
  local i
  for i in $(seq 1 15); do port_listening 4444 && return 0; sleep 2; done
  say "ERROR: signaling did not start" >&2; return 1
}

# Test-rig TURN port (named so the orphan logic is testable on a scratch
# port: TURN_PORT=3499 exercises the same ensure_turn path).
TURN_PORT="${TURN_PORT:-3478}"

ensure_turn() {
  # Probe: UDP :$TURN_PORT listening (coturn binds TCP too, so check
  # both) AND tmux session lt-turn present. M8: "orphan" means the
  # holder VERIFIES as the rig turnserver (rig config path or rig
  # pidfile) with no session. Anything else is FOREIGN, never an
  # orphan: the system coturn (its own config under /etc, default
  # :3478) holds :3478 and must never be killed — and neither must a
  # same-user non-rig process that happens to sit on the rig port
  # (the old same-user check killed exactly that). Foreign → loud
  # warning, rig TURN unavailable, continue WITHOUT trusting it as
  # "already up": the suite has passed for weeks with no rig TURN, so
  # failing closed here would manufacture a red; resolving the port
  # conflict (stop the foreign holder or move the rig port) is a
  # separate decision, recorded in PROGRESS.md.
  if udp_listening "$TURN_PORT" || port_listening "$TURN_PORT"; then
    if verify_rig_holder turn "$TURN_PORT" tcp quiet && verify_rig_holder turn "$TURN_PORT" udp quiet; then
      if holder_managed turn "$TURN_PORT" lt-turn; then say "turn: already up"; return 0; fi
      say "turn: port up but session gone (rig orphan) — reclaiming :$TURN_PORT"
      reclaim_orphan_port turn "$TURN_PORT" tcp || return 1
      reclaim_orphan_port turn "$TURN_PORT" udp || return 1
    else
      local rig_pid="none"
      [ -f "$TURN_PID" ] && rig_pid="$(cat "$TURN_PID" 2>/dev/null || echo none)"
      say "turn: WARNING: :$TURN_PORT is held by a non-rig process (rig pidfile: $rig_pid) — rig TURN unavailable, continuing without it. NOT reclaimed and NOT trusted as already up."
      return 0
    fi
  fi
  say "turn: starting (tmux lt-turn)"
  # Regenerate the config on every start so a password rotation takes
  # effect simply by restarting coturn. (Packaged hubs generate their
  # own config and credential; this one is only the local test rig.)
  if [ -z "$DEV_TURN_PASSWORD" ]; then
    say "ERROR: dev TURN password not provisioned — set LT_DEV_TURN_PASSWORD or create $TURN_PASSWORD_FILE" >&2
    return 1
  fi
  mkdir -p "$(dirname "$TURN_CONF")"
  {
    printf 'listening-port=%s\n' "$TURN_PORT"
    printf 'listening-ip=0.0.0.0\n'
    printf 'relay-ip=%s\n' "$HOST_LAN_IP"
    printf 'external-ip=%s\n' "$HOST_LAN_IP"
    printf 'realm=longtable\n'
    printf 'user=longtable:%s\n' "$DEV_TURN_PASSWORD"
    printf 'lt-cred-mech\n'
    printf 'no-stdout-log\n'
    # M17: the test-rig TURN relay had ZERO denied-peer-ip lines — the
    # same open-relay shape the shipped hub hardening (M11) closed.
    # Same ranges as the hub's deniedPeerRanges (hub/turn-config.mjs)
    # WITH the emulator-subnet carve-out enabled, plus the M10
    # quotas/caps, so the rig cannot relay toward the LAN either.
    # L4/M1 (2026-12-31 review): this rig is the one place the
    # carve-out belongs — emulator-to-emulator relay is its purpose.
    # The shipped hub now defaults the carve-out OFF
    # (turn.allowEmulatorSubnet) and only a rig hub config enables
    # it; this fleet coturn is rig-only by construction, so the
    # 10/8 split is written directly here. The comment previously
    # claimed "same ranges as hub" while denying all of 10/8 — the
    # rig relay could not proxy emulator-to-emulator at all.
    printf 'denied-peer-ip=0.0.0.0-0.255.255.255\n'
    printf 'denied-peer-ip=10.0.0.0-10.0.1.255\n'
    printf 'denied-peer-ip=10.0.3.0-10.255.255.255\n'
    printf 'denied-peer-ip=100.64.0.0-100.127.255.255\n'
    printf 'denied-peer-ip=127.0.0.0-127.255.255.255\n'
    printf 'denied-peer-ip=169.254.0.0-169.254.255.255\n'
    printf 'denied-peer-ip=172.16.0.0-172.31.255.255\n'
    printf 'denied-peer-ip=192.168.0.0-192.168.255.255\n'
    printf 'denied-peer-ip=224.0.0.0-239.255.255.255\n'
    printf 'denied-peer-ip=192.0.0.0-192.0.0.255\n'
    printf 'denied-peer-ip=198.18.0.0-198.19.255.255\n'
    printf 'denied-peer-ip=240.0.0.0-255.255.255.255\n'
    printf 'denied-peer-ip=::1\n'
    printf 'denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff\n'
    printf 'denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff\n'
    printf 'denied-peer-ip=ff00::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff\n'
    printf 'total-quota=100\n'
    printf 'user-quota=100\n'
    printf 'max-bps=1048576\n'
    printf 'bps-capacity=52428800\n'
    printf 'log-file=%s\n' "$TURN_LOG"
  } > "$TURN_CONF.tmp"
  chmod 600 "$TURN_CONF.tmp"
  mv "$TURN_CONF.tmp" "$TURN_CONF"
  # Explicit --pidfile in the ops dir: coturn's default (/var/run) hits a
  # permission error for this user and is slow to bind.
  tmux_fresh lt-turn "turnserver -c $TURN_CONF --pidfile=$TURN_PID"
  local i
  for i in $(seq 1 30); do udp_listening "$TURN_PORT" && return 0; sleep 2; done
  say "ERROR: turnserver did not start" >&2; return 1
}

TESTNET_STARTED=0
ensure_testnet() {
  # The testnet is a standalone subpackage (depends on @atproto/dev-env).
  # Install its deps whenever the dir lacks them, REGARDLESS of testnet
  # state: seed.mjs runs on every ensure (below) via `npm run seed`,
  # which needs this worktree's own node_modules even when the testnet
  # is already up (shared since Nov 13). The old code only installed
  # on cold start, so a warm testnet + a fresh worktree died in seed
  # with ERR_MODULE_NOT_FOUND. Same shape as ensure_signaling.
  if [ ! -d "$TESTNET_DIR/node_modules/@atproto/dev-env" ]; then
    say "testnet: installing deps (npm ci in services/atproto-testnet)"
    (cd "$TESTNET_DIR" && npm ci --no-audit --no-fund) || { say "ERROR: testnet npm ci failed" >&2; return 1; }
  fi
  # M8 orphan/identity probe: "already up" used to trust whatever
  # answered describeServer on :2583. The holders of :2583 (PDS) and
  # :2582 (PLC) must now verify as the rig testnet. Unlike the
  # stateless services, a verified rig testnet is NOT reclaimed when
  # its tmux session is absent: the standing testnet normally runs
  # under a systemd user unit (no session expected), and even a true
  # orphan holds the in-memory PLC whose DIDs the seed below verifies
  # — killing it would wipe the PLC against persistent pds-data and
  # manufacture the Wave 1 divergence. Identity-verified + answering
  # is trusted, with its management state logged; a non-rig holder,
  # or a rig holder that is up but not answering (wedged), fails
  # loudly and is never killed by this script.
  if port_listening 2583 || port_listening 2582; then
    verify_rig_holder testnet 2583 || return 1
    verify_rig_holder testnet 2582 || return 1
    if curl -sf --max-time 3 http://localhost:2583/xrpc/com.atproto.server.describeServer > /dev/null 2>&1; then
      if holder_managed testnet 2583 lt-atproto; then
        say "testnet: already up (identity verified)"
      else
        say "testnet: already up (identity verified; no tmux session or systemd unit — orphaned but stateful, NOT reclaimed; seed PLC check below is the guard)"
      fi
    else
      say "ERROR: rig testnet holds :2583/:2582 but describeServer does not answer (wedged) — refusing to kill a stateful testnet automatically; restart it by hand (its PLC is in-memory, so a restart needs the reseed path)" >&2
      return 1
    fi
  else
    say "testnet: starting (tmux lt-atproto)"
    tmux kill-session -t lt-atproto 2>/dev/null || true
    tmux new -s lt-atproto -d "cd $TESTNET_DIR && node start.mjs"
    if ! wait_http http://localhost:2583/xrpc/com.atproto.server.describeServer 60; then
      say "ERROR: testnet PDS did not come up" >&2; return 1
    fi
    TESTNET_STARTED=1
  fi
  # Seed (idempotent within a testnet lifetime; mandatory after a
  # restart because the PLC is in-memory and DIDs are re-minted).
  # seed.mjs also verifies the PLC actually knows the seeded DIDs:
  # a persistent pds-data dir with a wiped in-memory PLC otherwise
  # seeds "successfully" (login works) while the AppView indexes
  # nothing and proof-public fails opaquely (Wave 1 CI incident,
  # 2026-12-31). Divergence now fails HERE, naming the remedy.
  say "testnet: seeding proof accounts"
  (cd "$TESTNET_DIR" && npm run seed --silent) || { say "ERROR: testnet seed failed" >&2; return 1; }
  [ -f "$ACCOUNTS_FILE" ] || { say "ERROR: seed did not write $ACCOUNTS_FILE" >&2; return 1; }
  # TLS proxy in front of the PDS (emulator reaches it at 10.0.2.2:2584).
  # Probe: describeServer answers through :2584 AND tmux session
  # lt-tls-pds present. "Orphan" for this proxy means it answers with
  # no session (the Nov13 proxy answered fine for 16 days with no
  # session to kill) — reclaim it and start a managed one. Same shape
  # as the tls-appview block below (Wave 8).
  if port_listening 2584; then
    # M8: verify identity before trusting or reclaiming (see signaling).
    verify_rig_holder tls-pds 2584 || return 1
    if curl -skf --max-time 3 https://127.0.0.1:2584/xrpc/com.atproto.server.describeServer > /dev/null 2>&1 \
       && holder_managed tls-pds 2584 lt-tls-pds; then
      say "tls-pds proxy: already up"
    else
      say "tls-pds proxy: port up but session gone or not answering (orphan) — reclaiming :2584"
      tmux kill-session -t lt-tls-pds 2>/dev/null || true
      reclaim_orphan_port tls-pds 2584 || return 1
    fi
  fi
  if ! curl -skf --max-time 3 https://127.0.0.1:2584/xrpc/com.atproto.server.describeServer > /dev/null 2>&1; then
    say "tls-pds proxy: starting (tmux lt-tls-pds)"
    tmux kill-session -t lt-tls-pds 2>/dev/null || true
    # Same cold-start shape as signaling: tls-proxy.mjs derives its
    # default cert dir from LT_ROOT, which tmux panes do not inherit.
    tmux new -s lt-tls-pds -d "env LT_ROOT=$ROOT node $TESTNET_DIR/tls-proxy.mjs 2584 http://localhost:2583"
    wait_https_k https://127.0.0.1:2584/xrpc/com.atproto.server.describeServer 20 \
      || { say "ERROR: tls-pds proxy did not start" >&2; return 1; }
  fi
}

# OPS-1 (Wave 3 merge follow-up): the standing AppView does not track
# main — ensure_appview() only restarted it when down or the testnet
# restarted, so a merge changing appview/ silently tested against stale
# ingest. The fingerprint is the git tree hash of appview/ plus the
# TLS-proxy script (both served from this checkout); when it changes
# since the last start, the AppView AND its TLS proxy are bounced so
# the running code is the checked-out code. The file is created on
# first run without bouncing. If git cannot fingerprint (non-git copy),
# the check is skipped with a warning — never a failure.
APPVIEW_FINGERPRINT_FILE=$OPS_DIR/longtable-ci/appview.fingerprint
appview_fingerprint() {
  git -C "$REPO" rev-parse "HEAD:appview" "HEAD:services/atproto-testnet/tls-proxy.mjs" 2>/dev/null || echo "unknown"
}

ensure_appview() {
  local fingerprint=""
  fingerprint=$(appview_fingerprint)
  # M8: a holder on :3210 must verify as the rig AppView before it is
  # trusted or bounced; a non-rig holder fails loudly, never killed.
  if port_listening 3210; then verify_rig_holder appview 3210 || return 1; fi
  if curl -sf --max-time 3 http://localhost:3210/health > /dev/null 2>&1; then
    if [ "$TESTNET_STARTED" = "1" ]; then
      say "appview: testnet was restarted — bouncing appview so ingest reconnects to the fresh PDS"
      tmux kill-session -t lt-appview 2>/dev/null || true
      reclaim_orphan_port appview 3210 || return 1
    elif [ "$fingerprint" = "unknown" ]; then
      # Probe: /health answers AND tmux session lt-appview present.
      # "Orphan" for the AppView means /health answers with no session
      # (an orphan answers /health exactly like a managed one — the
      # signaling orphan proved that). Reclaim :3210 and fall through
      # to the start block below, which starts a managed session.
      if holder_managed appview 3210 lt-appview; then
        say "appview: already up (fingerprint unavailable — cannot check for appview/ changes)"
      else
        say "appview: port up but session gone (orphan) — reclaiming :3210"
        reclaim_orphan_port appview 3210 || return 1
      fi
    elif [ -f "$APPVIEW_FINGERPRINT_FILE" ] && [ "$(cat "$APPVIEW_FINGERPRINT_FILE")" != "$fingerprint" ]; then
      say "appview: appview/ changed since last start — bouncing appview + tls-appview proxy so the running code tracks main"
      tmux kill-session -t lt-appview 2>/dev/null || true
      tmux kill-session -t lt-tls-appview 2>/dev/null || true
      reclaim_orphan_port appview 3210 || return 1
    else
      if holder_managed appview 3210 lt-appview; then
        say "appview: already up"
      else
        say "appview: port up but session gone (orphan) — reclaiming :3210"
        reclaim_orphan_port appview 3210 || return 1
      fi
    fi
  fi
  if ! curl -sf --max-time 3 http://localhost:3210/health > /dev/null 2>&1; then
    # Wedged rig holder (identity verified above, health failing):
    # reclaim it so the managed start can bind. A non-rig holder
    # already failed loudly at the gate above.
    if port_listening 3210; then
      say "appview: rig holder on :3210 not answering health — reclaiming"
      tmux kill-session -t lt-appview 2>/dev/null || true
      reclaim_orphan_port appview 3210 || return 1
    fi
    say "appview: starting (tmux lt-appview)"
    # The AppView is a standalone subpackage (own package.json + lockfile).
    # Same cold-start gap as signaling/testnet: install deps when missing.
    if [ ! -d "$APPVIEW_DIR/node_modules/ws" ]; then
      say "appview: installing deps (npm ci in appview/)"
      (cd "$APPVIEW_DIR" && npm ci --no-audit --no-fund) || { say "ERROR: appview npm ci failed" >&2; return 1; }
    fi
    tmux new -s lt-appview -d "cd $APPVIEW_DIR && env APPVIEW_PORT=3210 APPVIEW_DB=$APPVIEW_DB PDS_URL=http://localhost:2583 PLC_URL=http://localhost:2582 node index.mjs"
    wait_http http://localhost:3210/health 30 || { say "ERROR: appview did not start" >&2; return 1; }
    # Record the fingerprint of the code just started (OPS-1).
    if [ -n "$fingerprint" ] && [ "$fingerprint" != "unknown" ]; then
      printf '%s\n' "$fingerprint" > "$APPVIEW_FINGERPRINT_FILE"
    fi
  fi
  if port_listening 3211; then
    # M8: verify identity before trusting or reclaiming (see signaling).
    verify_rig_holder tls-appview 3211 || return 1
    if curl -skf --max-time 3 https://127.0.0.1:3211/health > /dev/null 2>&1 \
       && holder_managed tls-appview 3211 lt-tls-appview; then
      say "tls-appview proxy: already up"
    else
      say "tls-appview proxy: port up but session gone or not answering (orphan) — reclaiming :3211"
      tmux kill-session -t lt-tls-appview 2>/dev/null || true
      reclaim_orphan_port tls-appview 3211 || return 1
    fi
  fi
  if ! curl -skf --max-time 3 https://127.0.0.1:3211/health > /dev/null 2>&1; then
    say "tls-appview proxy: starting (tmux lt-tls-appview)"
    tmux kill-session -t lt-tls-appview 2>/dev/null || true
    # Same cold-start shape as signaling (see tls-pds above).
    tmux new -s lt-tls-appview -d "env LT_ROOT=$ROOT node $TESTNET_DIR/tls-proxy.mjs 3211 http://localhost:3210"
    wait_https_k https://127.0.0.1:3211/health 20 || { say "ERROR: tls-appview proxy did not start" >&2; return 1; }
  fi
}

ensure_services() {
  ensure_appium    || return 1
  ensure_fixture   || return 1
  ensure_signaling || return 1
  ensure_turn      || return 1
  ensure_testnet   || return 1
  ensure_appview   || return 1
  if [ ! -d "$E2E_DIR/node_modules" ]; then
    say "installing e2e dependencies (first run)"
    (cd "$E2E_DIR" && npm ci --no-audit --no-fund) || return 1
  fi
  # The independent public-record verifier is a standalone subpackage too
  # (scripts/verify-public, official @atproto libs + libsodium-wrappers).
  # Same cold-start gap: without its node_modules, proof-public crashes
  # with ERR_MODULE_NOT_FOUND after the app-side checks already passed.
  if [ ! -d "$REPO/scripts/verify-public/node_modules/libsodium-wrappers" ]; then
    say "installing verify-public dependencies (first run)"
    (cd "$REPO/scripts/verify-public" && npm ci --no-audit --no-fund) || return 1
  fi
  # The example third-party client is a standalone subpackage too
  # (examples/third-party-client, official @atproto libs + libsodium).
  # Same cold-start gap: without its node_modules, proof-thirdparty
  # crashes with ERR_MODULE_NOT_FOUND after the app-side checks pass.
  if [ ! -d "$REPO/examples/third-party-client/node_modules/libsodium-wrappers" ]; then
    say "installing third-party-client dependencies (first run)"
    (cd "$REPO/examples/third-party-client" && npm ci --no-audit --no-fund) || return 1
  fi
}

# --- phases ------------------------------------------------------------------

install_apk_all() {
  [ -f "$APK" ] || { say "ERROR: APK not found: $APK" >&2; return 1; }
  local s
  for s in emulator-5554 emulator-5556 emulator-5558; do
    say "installing $APK on $s"
    "$ADB" -s "$s" install -r -g "$APK" > /dev/null || { say "ERROR: install failed on $s" >&2; return 1; }
  done
}

# Functional per-device network verification (WebSocket + HTTPS + ICE inside
# the app WebView; see e2e/probe-net.mjs). A device that fails this would
# fail every network proof downstream with far less clear logs. Each
# device is probed up to 3 times with a settle pause: in the first
# minutes after an emulator boots, its WebView networking can stall
# transiently (connects hang, STUN unanswered) and then recover on its
# own — a permanently broken device (e.g. WiFi never associated) fails
# all three probes and fails the run, as it should.
probe_all() {
  local s attempt ok rc=0
  for s in emulator-5554 emulator-5556 emulator-5558; do
    ok=0
    for attempt in 1 2 3; do
      if ( cd "$REPO" && node e2e/probe-net.mjs "$s" ); then ok=1; break; fi
      say "net-verify: $s probe attempt $attempt failed — waiting 20s and re-probing"
      sleep 20
    done
    [ "$ok" = "1" ] || rc=1
  done
  return $rc
}

do_provision_phase() {
  run_step fleet-provision 1500 "$FLEET" provision --all || return 1
  run_step services 600 "$SELF" __services || return 1
  run_step install-apk 300 "$SELF" __install-apk || return 1
  run_step net-verify 900 "$SELF" __probe-all || return 1
}

# Serial sets per proof (app-data reset + install targets).
proof_serials() {
  case "$1" in
    proof-p2p)       echo "emulator-5554 emulator-5556" ;;
    proof-friends)   echo "emulator-5554 emulator-5556 emulator-5558" ;;
    proof-hubfail)   echo "emulator-5554 emulator-5556" ;;
    proof-manual-sdp) echo "emulator-5554 emulator-5556" ;;
    proof-release-pairing) echo "emulator-5554 emulator-5556" ;;
    *)               echo "emulator-5554" ;;
  esac
}
proof_timeout() {
  case "$1" in
    proof-p2p)        echo 1500 ;;
    proof-friends)    echo 1800 ;;
    proof-manual-sdp) echo 1500 ;;
    proof-release-pairing) echo 1500 ;;
    proof-public)     echo 1500 ;;
    proof-thirdparty) echo 1200 ;;
    proof-importer)   echo 900 ;;
    proof-localapi)   echo 1200 ;;
    proof-hubfail)    echo 1800 ;;
    *)                echo 900 ;;
  esac
}

reset_app() { # serials...
  local s
  for s in "$@"; do
    "$ADB" -s "$s" shell am force-stop "$PKG" > /dev/null 2>&1 || true
    "$ADB" -s "$s" shell pm clear "$PKG" > /dev/null 2>&1 || true
  done
}

PROOF_ATTEMPTS="${LT_FLEET_PROOF_ATTEMPTS:-2}"

reboot_serials() { # serials... — guest reboot (emulator process stays up)
  # M4-rel: fail fast. The old loop polled sys.boot_completed but
  # proceeded regardless after 40 tries, so a dead guest silently ran
  # the next proof attempt against a device that never came back. Now
  # every serial must report boot_completed=1 within the window (40 x
  # 3s + settle), with per-device logging; otherwise this returns 1
  # naming the serials that never came back, and the caller aborts.
  local s i failed=""
  for s in "$@"; do "$ADB" -s "$s" reboot > /dev/null 2>&1 || true; done
  for s in "$@"; do
    local booted=0
    for i in $(seq 1 40); do
      if [ "$("$ADB" -s "$s" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; then
        booted=1
        break
      fi
      sleep 3
    done
    if [ "$booted" = "1" ]; then
      say "reboot: $s back (sys.boot_completed=1 after ${i} poll(s))"
    else
      say "ERROR: reboot: $s never reported sys.boot_completed=1 after 40 polls (120s)" >&2
      failed="$failed $s"
    fi
  done
  if [ -n "$failed" ]; then
    say "ERROR: reboot_serials failed for:${failed}" >&2
    return 1
  fi
  sleep 10 # let radios/services settle after the reboot
}

do_run_proof() { # proof-name
  local p=$1 serials tmo s attempt t0 rc log overall_t0=$SECONDS
  serials=$(proof_serials "$p")
  tmo=$(proof_timeout "$p")
  [ -f "$E2E_DIR/$p.mjs" ] || { say "ERROR: unknown proof '$p' (no $E2E_DIR/$p.mjs)" >&2; return 1; }
  log="$LOGDIR/$p.log"
  : > "$log"
  for attempt in $(seq 1 "$PROOF_ATTEMPTS"); do
    say "=== step: $p (attempt $attempt/$PROOF_ATTEMPTS, timeout ${tmo}s)"
    say "resetting app data on: $serials"
    reset_app $serials
    # Belt-and-braces: make sure the APK under test is installed on the
    # reset targets (proofs that self-install simply redo this).
    for s in $serials; do
      "$ADB" -s "$s" install -r -g "$APK" > /dev/null || { say "ERROR: install failed on $s" >&2; record "$p" fail $((SECONDS-overall_t0)); return 1; }
    done
    echo "===== attempt $attempt/$PROOF_ATTEMPTS: $p =====" >> "$log"
    t0=$SECONDS
    timeout --kill-after=30s "${tmo}s" env APK="$APK" node "$E2E_DIR/$p.mjs" 2>&1 | tee -a "$log"
    rc=${PIPESTATUS[0]}
    if [ "$rc" = "0" ]; then
      record "$p" ok $((SECONDS-overall_t0))
      [ "$attempt" -gt 1 ] && NOTES="$NOTES $p:attempt-$attempt"
      say "--- step $p OK (attempt $attempt, $((SECONDS-overall_t0))s total)"
      return 0
    fi
    say "--- attempt $attempt of $p FAILED rc=$rc ($((SECONDS-t0))s)"
    if [ "$attempt" -lt "$PROOF_ATTEMPTS" ]; then
      say "rebooting ($serials) and resetting before retry"
      # M4-rel: a guest that never comes back fails the proof now —
      # retrying against a dead device only burns the remaining
      # attempts and hides the reboot failure.
      reboot_serials $serials || { record "$p" fail $((SECONDS-overall_t0)); say "--- step $p FAILED: device(s) did not come back after reboot — log: $log"; return 1; }
    fi
  done
  record "$p" fail $((SECONDS-overall_t0))
  say "--- step $p FAILED after $PROOF_ATTEMPTS attempts — log: $log"
  return 1
}

do_teardown() {
  "$FLEET" stop --all
}

print_summary() {
  {
    echo "=== fleet suite summary ($TS)"
    echo "APK under test: $APK"
    local raw entry name ok secs rest
    raw=$(echo "$RESULTS" | sed 's/,$//')
    IFS=',' read -ra entries <<< "$raw"
    for entry in "${entries[@]}"; do
      [ -n "$entry" ] || continue
      name=${entry%%:*}; rest=${entry#*:}; ok=${rest%%:*}; secs=${rest##*:}
      local note=""; note=$(note_for "$name")
      printf '%-18s %-4s %ss%s\n' "$name" "$ok" "$secs" "${note:+ ($note)}"
    done
    if [ -n "$FAILED" ]; then echo "FAILED:$FAILED"; else echo "ALL OK"; fi
  } | tee "$LOGDIR/summary.txt"
}

# --- modes -------------------------------------------------------------------

# Proofs resolve their fixtures/helpers relative to e2e/ (the same cwd
# the CI stages and manual runs have always used).
cd "$E2E_DIR"

MODE="${1:-all}"
case "$MODE" in
  __services)    ensure_services; exit $? ;;
  # Internal test hooks (e2e/test-orphan-reclaim.sh): exercise the
  # M8 identity-verified reclaim / holder verification on scratch
  # ports without provisioning the fleet.
  __reclaim-orphan)
    [ $# -ge 3 ] || { say "usage: run-fleet.sh __reclaim-orphan <identity> <port> [tcp|udp]" >&2; exit 2; }
    reclaim_orphan_port "$2" "$3" "${4:-tcp}"; exit $? ;;
  __verify-holder)
    [ $# -ge 3 ] || { say "usage: run-fleet.sh __verify-holder <identity> <port> [tcp|udp]" >&2; exit 2; }
    verify_rig_holder "$2" "$3" "${4:-tcp}"; exit $? ;;
  __install-apk) install_apk_all; exit $? ;;
  __probe-all)   probe_all; exit $? ;;
  all)
    take_lock || exit 1
    # If we die on a signal mid-suite, still stop the fleet.
    trap 'do_teardown > /dev/null 2>&1 || true' INT TERM
    overall=0
    do_provision_phase || overall=1
    if [ "$overall" = "0" ]; then
      run_step e2e-gate 900 "$E2E_DIR/run-e2e.sh" "$APK" || overall=1
    fi
    if [ "$overall" = "0" ]; then
      run_step migration-proof 600 env APK="$APK" node proof-migration.mjs || overall=1
    fi
    if [ "$overall" = "0" ]; then
      for p in proof-p2p proof-friends proof-manual-sdp proof-public proof-thirdparty proof-importer proof-localapi proof-hubfail; do
        do_run_proof "$p" || { overall=1; break; }
      done
    fi
    if [ "${LT_FLEET_KEEP_UP:-}" != "1" ]; then
      t0=$SECONDS
      say "=== teardown: stopping fleet emulators (services stay up by policy)"
      if do_teardown; then record teardown ok $((SECONDS-t0)); else record teardown fail $((SECONDS-t0)); [ "$overall" = "0" ] && overall=1; fi
    else
      say "teardown skipped (LT_FLEET_KEEP_UP=1)"
    fi
    trap - INT TERM
    print_summary
    exit "$overall"
    ;;
  provision)
    take_lock || exit 1
    do_provision_phase
    exit $?
    ;;
  run)
    [ $# -ge 2 ] || { say "usage: run-fleet.sh run <proof-name>" >&2; exit 2; }
    take_lock || exit 1
    # Cheap services re-ensure: a service may have died (or been
    # restarted by an earlier proof) since the provision stage.
    ensure_services || exit 1
    do_run_proof "$2"
    exit $?
    ;;
  teardown)
    take_lock || exit 1
    do_teardown
    exit $?
    ;;
  *)
    say "usage: run-fleet.sh [all|provision|run <proof>|teardown]" >&2
    exit 2
    ;;
esac
