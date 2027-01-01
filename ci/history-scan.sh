#!/bin/bash
# history-scan.sh — nightly all-history privacy scan for Longtable.
#
# Fetches origin into a mirror under $STATE/work/history-scan-mirror,
# scans every rev in `git rev-list --all` with the HASH-PINNED scanner
# ($STATE/scanner/privacy-scan.sh, --rev mode — H3, never the repo's
# own ci/ copy), and compares the hit set against the recorded
# baseline ($STATE/history-scan-baseline.json). Commit and tag messages
# are scanned too (M18): every rev's message plus every tag annotation
# goes through the same pinned scanner and is compared against the
# baseline's "message_hits" key, so a secret in a subject or an
# annotation is caught even though no tree ever contained it.
#
# Why a baseline: the published history still contains pre-scrub
# residue that the Oct-15 rewrite did not remove — internal paths in
# revs before the scrub commit. Those hits are known and recorded once;
# the scan fails only on NEW hits, which is the case that matters: a
# leak introduced after the baseline, including the commit-then-revert
# case the per-commit stage cannot see (a secret committed and reverted
# before HEAD is still public on GitHub).
#
# Usage: history-scan.sh [--repo DIR] [--state DIR] [--establish-baseline]
# Status: $STATE/history-scan.json (+ a per-run log under
# $STATE/logs/). Exit 0 = clean, known-baseline-only, or baseline
# established with --establish-baseline; exit 1 = new hits (needs human
# review), missing baseline (re-run with --establish-baseline after a
# human has reviewed the current hits), baseline hits removed
# (history rewritten or baseline stale — needs human review), or a
# dirty ops-dir credential pass (see below).
#
# Ops-dir credential pass (sec D3, Wave 6): the nightly run also scans
# the ops dir itself ($STATE/..) for credential literals, because the
# D3 leak was three stale TURN logs at 0644 in the ops dir — outside
# every repo/history gate. A full --secrets scan of the ops dir
# returns 10,760 hits in 1,714 files (measured 2026-11-28), dominated
# by internal-path echoes in run logs, so a blanket generic gate over
# the ops dir cannot pass; this pass is credential-literals only
# (lines 2,3,7,8 of privacy-secrets, derived at runtime and
# length-checked so a reordered secrets file fails closed) plus a
# mode audit of the documented 0600 holders. The documented holders
# and pds-data are excluded from the scan; anything else holding a
# credential literal makes the run dirty (result ops-dirty, exit 1).
# No baseline for the ops pass: the ops dir has no known-good state.
# Lines 1,4,5,6 of privacy-secrets (hostname + internal paths) are
# NOT credentials; the repo/history gates remain the publication
# boundary for them. Testnet line updated 2026-11-28 (Wave 6 resume re-seed):
# privacy-secrets now holds the post-reseed seed password and
# OPS_CRED_LENS is 19/24/48/48, so the gate covers the current
# testnet password.
# EXCLUDED from the ops pass (2026-11-28, user decision 1a):
# longtable-history-backup-20261015.bundle (the pre-scrub git bundle,
# box-only by design) and $STATE/work/history-scan-mirror (the scan's
# own git mirror) -- the file-level ops scan must never read either.
# The mirror is still the git repo for the --rev history pass above
# (fetch + git grep, output class-only); the exclusion covers only
# the file-level ops pass.
# EXCLUDED from the ops pass (2026-11-29, user decision, L3 rotation
# cluster): $STATE/work/wt (CI build worktrees — proof-build outputs;
# the debug bundle inlines the dev TURN credential at build time, so
# a kept-after-red worktree would re-dirty the pass on every run.
# The release gates remain the boundary for shipped artifacts.)
# Binary-class files in the ops pass (2026-12-02 user decision,
# tightened L2 2026-12-31): grep -a treats a newline-less binary as
# one giant line, so the 39G sda2.img drove the scan to ~37-39G RSS
# and past the 60-min timeout on 2026-12-02. The old --exclude globs
# (*.img*, *.db, *.sqlite*, *.xz, *.gz) over- and under-shot: *.img*
# also excluded notes.img.txt and *.img/ directories, *.gz hid
# credentials in rotated text logs, and *.zip/*.tar/*.apk/*.aab still
# went through grep -a. The scanner now classifies by exact suffix
# itself (see ci/privacy-scan.sh): disk images are skipped (the
# Dec 2 fix, kept), gzipped text logs are decompress-streamed and
# scanned, archives/databases get a bounded-memory chunked secrets
# search, and symlinked files are followed with each target scanned
# once. No binary --exclude globs are passed any more.
# A missing baseline is NEVER silently re-established: deleting the
# baseline plus introducing a leak would otherwise make the leak
# "known" on the next run (S14).
set -uo pipefail

REPO=""
STATE=""
ESTABLISH_BASELINE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --repo)  [ $# -ge 2 ] || { echo "history-scan: --repo needs a value" >&2; exit 2; }; REPO=$2; shift 2 ;;
    --state) [ $# -ge 2 ] || { echo "history-scan: --state needs a value" >&2; exit 2; }; STATE=$2; shift 2 ;;
    --establish-baseline) ESTABLISH_BASELINE=1; shift ;;
    -h|--help) sed -n '2,52p' "${BASH_SOURCE[0]}"; exit 0 ;;
    --) shift; break ;;
    -*) echo "history-scan: unknown option $1" >&2; exit 2 ;;
    *) echo "history-scan: unexpected argument $1" >&2; exit 2 ;;
  esac
done

[ -n "$REPO" ] || REPO=$(git rev-parse --show-toplevel 2>/dev/null || true)
[ -n "$REPO" ] || { echo "history-scan: no repo given and not inside one" >&2; exit 2; }
[ -d "$REPO" ] || { echo "history-scan: repo not a directory: $REPO" >&2; exit 2; }
if [ -z "$STATE" ]; then
  # Default: the ops CI dir beside the repo's host root
  # (repo is <root>/code/longtable).
  STATE=$(cd "$REPO/../.." 2>/dev/null && pwd)/ops/longtable-ci
fi
[ -d "$STATE" ] || { echo "history-scan: state dir missing: $STATE" >&2; exit 2; }
# Sec L21: the installed copy must track the repo — a stale installed
# script silently runs old gates (the pre-H3 installed copy ran the
# worktree scanner and skipped the message scan entirely). Fail closed
# on drift; the operator re-runs ci/install-ci.sh after any ci/ change.
[ -f "$REPO/ci/history-scan.sh" ] || { echo "history-scan: repo copy missing: $REPO/ci/history-scan.sh" >&2; exit 2; }
cmp -s "$STATE/history-scan.sh" "$REPO/ci/history-scan.sh" || { echo "history-scan: installed copy $STATE/history-scan.sh differs from $REPO/ci/history-scan.sh — run ci/install-ci.sh" >&2; exit 2; }
# Hash-pinned scanner (H3): the scan must not judge history with a
# scanner from the history it judges. The pinned copy is verified
# against its sha256sums manifest before every run; a missing pin or
# a hash mismatch fails closed. Install/refresh it by hand with
# ci/pin-scanner.sh — never from this script.
SCANNER_DIR="$STATE/scanner"
[ -d "$SCANNER_DIR" ] || { echo "history-scan: pinned scanner dir missing: $SCANNER_DIR (run ci/pin-scanner.sh)" >&2; exit 2; }
[ -f "$SCANNER_DIR/sha256sums" ] || { echo "history-scan: pinned scanner manifest missing in $SCANNER_DIR" >&2; exit 2; }
[ -x "$SCANNER_DIR/privacy-scan.sh" ] || { echo "history-scan: pinned privacy-scan.sh missing/not executable in $SCANNER_DIR" >&2; exit 2; }
(cd "$SCANNER_DIR" && sha256sum -c sha256sums >/dev/null) || { echo "history-scan: pinned scanner hash mismatch; refusing to scan" >&2; exit 2; }
[ -f "$STATE/privacy-secrets" ] || { echo "history-scan: $STATE/privacy-secrets missing; refusing to scan without the secrets patterns" >&2; exit 2; }

MIRROR="$STATE/work/history-scan-mirror"
BASELINE="$STATE/history-scan-baseline.json"
STATUS="$STATE/history-scan.json"
STARTED=$(date -Iseconds)
LOG="$STATE/logs/history-scan-$(date +%Y%m%d-%H%M%S).log"
mkdir -p "$STATE/logs" "$STATE/work"

RESULT=""
HIT_COUNT=0
REV_COUNT=0

# Detailed output goes to the per-run log; a one-line summary goes to
# stdout (the journal) after the block — same shape as the CI pipeline.
{
echo "history-scan: started $STARTED repo=$REPO"

ORIGIN=$(git -C "$REPO" config --get remote.origin.url 2>/dev/null || true)
[ -n "$ORIGIN" ] || { echo "history-scan: no origin URL in $REPO" >&2; exit 2; }
# Prefer an unauthenticated HTTPS fetch for the public repo; convert
# an SSH-style origin URL rather than depending on agent keys.
case "$ORIGIN" in
  git@github.com:*)
    ORIGIN="https://github.com/${ORIGIN#git@github.com:}"
    ORIGIN="${ORIGIN%.git}.git" ;;
esac
if [ -d "$MIRROR" ]; then
  echo "history-scan: fetching $ORIGIN into mirror"
  git -C "$MIRROR" fetch --all --prune || { echo "history-scan: mirror fetch failed" >&2; exit 2; }
else
  echo "history-scan: cloning mirror from $ORIGIN"
  git clone --mirror "$ORIGIN" "$MIRROR" || { echo "history-scan: mirror clone failed" >&2; exit 2; }
fi

HEAD=$(git -C "$MIRROR" rev-parse HEAD)
REVS=$(git -C "$MIRROR" rev-list --all)
REV_COUNT=$(printf '%s\n' "$REVS" | wc -l)
echo "history-scan: mirror HEAD $HEAD, $REV_COUNT revs"

TMP=$(mktemp -d)
trap '[ -n "${TMP:-}" ] && rm -rf "$TMP"' EXIT
: > "$TMP/hits"
for rev in $REVS; do
  # rc 0 = clean, 1 = hits (expected path), 2 = config error: abort
  # rather than silently reporting clean on a broken scan.
  rc=0
  "$SCANNER_DIR/privacy-scan.sh" --rev "$rev" --secrets "$STATE/privacy-secrets" "$MIRROR" >> "$TMP/hits" 2>/dev/null || rc=$?
  [ "$rc" = 2 ] && { echo "history-scan: privacy-scan config error on rev $rev; aborting" >&2; exit 2; }
done
# Keep only rev-prefixed hit lines (drop the per-rev summary lines).
# The path is matched with .+ so a hit on an unusually-named path is
# never silently dropped from the baseline comparison. The
# secret-binary class (S30: a secrets literal in a binary blob, no
# line number) is a hit like any other.
grep -E '^[0-9a-f]{7,40}:.+:[0-9]+:(pattern|secret|secret-binary)$' "$TMP/hits" > "$TMP/hitlines" || true
sort -u "$TMP/hitlines" -o "$TMP/hitlines"
HIT_COUNT=$(wc -l < "$TMP/hitlines")
echo "history-scan: $HIT_COUNT distinct hits across $REV_COUNT revs"

# --- commit + tag messages (M18) -------------------------------------------
# Messages are not in any tree, so the per-rev scan above cannot see
# them. Scan them all in one file (one section per rev, then one per
# tag) with the same pinned scanner + secrets. Hits are mapped back to
# their rev/tag by the section header above them (a header line is
# only trusted when it matches ---msg <40-hex>--- exactly, or
# ---tag <name>--- with <name> a real tag, so a message line that
# merely looks like a header cannot misattribute a hit) and recorded
# as <rev-short>:<line-in-message>:<class> or
# tag:<name>:<line>:<class>. Compared against the baseline's
# "message_hits" key, same S14 rules as tree hits: never silently
# blessed, removed hits fail closed.
MSG_FILE="$TMP/messages.txt"
: > "$MSG_FILE"
for rev in $REVS; do
  {
    echo "---msg $rev---"
    git -C "$MIRROR" show -s --format=%B "$rev"
  } >> "$MSG_FILE"
done
git -C "$MIRROR" for-each-ref --format='%(refname:short)' refs/tags > "$TMP/tags.txt"
for tag in $(cat "$TMP/tags.txt"); do
  {
    echo "---tag $tag---"
    git -C "$MIRROR" for-each-ref --format='%(contents)' "refs/tags/$tag"
  } >> "$MSG_FILE"
done
msg_rc=0
"$SCANNER_DIR/privacy-scan.sh" --secrets "$STATE/privacy-secrets" "$MSG_FILE" > "$TMP/msg_scan_out" 2>&1 || msg_rc=$?
[ "$msg_rc" = 2 ] && { echo "history-scan: message scan config error; aborting" >&2; exit 2; }
grep -F "$MSG_FILE:" "$TMP/msg_scan_out" | sed "s|^$MSG_FILE:||" > "$TMP/msg_rawhits" || true
python3 - "$MSG_FILE" "$TMP/msg_rawhits" "$TMP/tags.txt" > "$TMP/msg_hitlines" <<'PYEOF'
import re, sys
msg_path, rawhits_path, tags_path = sys.argv[1:4]
tags = {l.strip() for l in open(tags_path) if l.strip()}
sections = []
with open(msg_path) as f:
    for i, line in enumerate(f, start=1):
        line = line.rstrip('\n')
        m = re.fullmatch(r'---msg ([0-9a-f]{40})---', line)
        if m:
            sections.append((i, m.group(1)[:12]))
            continue
        m = re.fullmatch(r'---tag ([^ ]+)---', line)
        if m and m.group(1) in tags:
            sections.append((i, 'tag:' + m.group(1)))
out = []
for raw in open(rawhits_path):
    raw = raw.strip()
    if not raw:
        continue
    num, _, cls = raw.rpartition(':')
    lineno = int(num)
    label, start = None, None
    for s_line, s_label in reversed(sections):
        if s_line <= lineno:
            label, start = s_label, s_line
            break
    if label is None:
        continue
    out.append(f'{label}:{lineno - start}:{cls}')
if out:
    print('\n'.join(sorted(set(out))))
PYEOF
MSG_HIT_COUNT=$(wc -l < "$TMP/msg_hitlines")
echo "history-scan: $MSG_HIT_COUNT distinct message hits"

# --- ops-dir credential pass (sec D3) --------------------------------------
# See the header comment. Credential literals only, plus a mode audit
# of the holders. Any hit outside a holder, or any holder with the
# wrong mode, makes the run dirty (ops-dirty, exit 1). A derivation
# failure is a config error (exit 2), like the other config errors
# in this script — it must never silently report clean.
OPS_RESULT="clean"
OPS_HIT_COUNT=0
OPS_HITS_JSON="[]"
OPS_MODE_BAD=""
OPS_DIR=$(cd "$STATE/.." && pwd)
[ -d "$OPS_DIR" ] || { echo "history-scan: ops dir missing: $OPS_DIR" >&2; exit 2; }
OPS_SECRETS="$TMP/ops-secrets"
sed -n '2p;3p;7p;8p' "$STATE/privacy-secrets" > "$OPS_SECRETS"
# Length guard: privacy-secrets lines 2,3,7,8 are the credentials
# (burned TURN credential, testnet password, dev TURN password,
# keystore password) and must be 19/24/48/48 chars. A reordered
# secrets file, or a rotated credential, fails closed here — update
# OPS_CRED_LENS in this script when a credential rotates, never
# silently scan the wrong lines.
OPS_CRED_LENS="19 24 48 48"
_ops_i=1
for _len in $OPS_CRED_LENS; do
  _actual=$(awk -v n="$_ops_i" 'NR==n {print length($0); exit}' "$OPS_SECRETS")
  [ "$_actual" = "$_len" ] || { echo "history-scan: ops credential derivation failed: line $_ops_i of the derived secrets file is ${_actual:-0} chars, expected $_len — privacy-secrets was reordered or a credential rotated; update OPS_CRED_LENS in ci/history-scan.sh" >&2; exit 2; }
  _ops_i=$((_ops_i + 1))
done
OPS_SCAN_OUT="$TMP/ops_scan_out"
ops_rc=0
"$SCANNER_DIR/privacy-scan.sh" --secrets "$OPS_SECRETS" --secrets-only \
  --exclude '*turnserver.conf' --exclude '*dev-turn-password' \
  --exclude '*ci.env' --exclude '*key.properties' \
  --exclude '*privacy-secrets' --exclude '*upload-keystore.jks' \
  --exclude '*accounts.json' --exclude '*pds-data/*' \
  --exclude '*longtable-history-backup-20261015.bundle' \
  --exclude '*history-scan-mirror/*' \
  --exclude '*longtable-ci/work/wt/*' \
  "$OPS_DIR" > "$OPS_SCAN_OUT" 2>&1 || ops_rc=$?
[ "$ops_rc" = 2 ] && { echo "history-scan: ops scan config error; aborting" >&2; exit 2; }
grep -E ':(secret|secret-binary)$' "$OPS_SCAN_OUT" | sort -u > "$TMP/ops_hitlines" || true
OPS_HIT_COUNT=$(wc -l < "$TMP/ops_hitlines")
if [ "$OPS_HIT_COUNT" -gt 0 ]; then
  OPS_RESULT="dirty"
  OPS_HITS_JSON=$(python3 -c 'import json,sys; print(json.dumps([l.rstrip("\n") for l in open(sys.argv[1]) if l.strip()]))' "$TMP/ops_hitlines")
  echo "history-scan: ops-dir credential pass: $OPS_HIT_COUNT hits outside holders (see $TMP/ops_hitlines, recorded in history-scan.json)"
fi
# Mode audit: every holder present must be 0600. A missing holder is
# logged and skipped (not a leak); a present holder with wider mode
# is dirty — the D3 logs were 0644.
for _holder in "$STATE/turnserver.conf" "$STATE/dev-turn-password" "$STATE/ci.env" "$STATE/key.properties" "$STATE/privacy-secrets" "$STATE/upload-keystore.jks" "$OPS_DIR/longtable-atproto/accounts.json"; do
  if [ -e "$_holder" ]; then
    _mode=$(stat -c %a "$_holder")
    [ "$_mode" = 600 ] || OPS_MODE_BAD="$OPS_MODE_BAD $_holder:$_mode"
  else
    echo "history-scan: ops holder absent, skipped: $_holder"
  fi
done
if [ -n "$OPS_MODE_BAD" ]; then
  OPS_RESULT="dirty"
  echo "history-scan: ops-dir credential pass: holders with wrong mode:$OPS_MODE_BAD"
fi
echo "history-scan: ops-dir credential pass result=$OPS_RESULT hits=$OPS_HIT_COUNT"

FINISHED=$(date -Iseconds)
NEW_HITS="[]"
NEW_MSG_HITS="[]"
# A baseline without the "message_hits" key predates the M18 message
# scan: treat it as a missing message baseline (fail closed, same as
# a missing file) so the message hits are reviewed, not silently
# blessed, by --establish-baseline.
BASELINE_HAS_MSGS=0
if [ -f "$BASELINE" ]; then
  BASELINE_HAS_MSGS=$(python3 -c 'import json,sys; print(1 if "message_hits" in json.load(open(sys.argv[1])) else 0)' "$BASELINE")
fi
if [ ! -f "$BASELINE" ] || [ "$BASELINE_HAS_MSGS" != 1 ]; then
  if [ "$ESTABLISH_BASELINE" != 1 ]; then
    # Fail closed (S14): a missing baseline is never silently
    # re-established — that would bless whatever the current history
    # contains, including a fresh leak. The operator establishes it
    # explicitly after reviewing the hits in the log.
    RESULT="missing-baseline"
    if [ ! -f "$BASELINE" ]; then
      echo "history-scan: NO BASELINE at $BASELINE — refusing to silently establish one"
    else
      echo "history-scan: baseline at $BASELINE predates the message scan (no message_hits key) — refusing to silently extend it"
    fi
    echo "history-scan: review the $HIT_COUNT tree hits + $MSG_HIT_COUNT message hits in the log, then re-run with --establish-baseline"
  else
  python3 - "$BASELINE" "$TMP/hitlines" "$TMP/msg_hitlines" "$HEAD" "$REV_COUNT" "$STARTED" <<'PYEOF'
import json, sys
baseline_path, hits_path, msg_hits_path, head, revs, started = sys.argv[1:7]
hits = [l.rstrip("\n") for l in open(hits_path) if l.strip()]
msg_hits = [l.rstrip("\n") for l in open(msg_hits_path) if l.strip()]
with open(baseline_path, "w") as f:
    json.dump({"created_at": started, "head": head, "revs": int(revs), "hits": hits, "message_hits": msg_hits}, f, indent=2)
PYEOF
  RESULT="baseline-established"
  echo "history-scan: baseline established with $HIT_COUNT known tree hits + $MSG_HIT_COUNT known message hits"
  fi
else
  python3 - "$BASELINE" "$TMP/hitlines" "$TMP/msg_hitlines" > "$TMP/newhits" <<'PYEOF'
import json, sys
baseline = json.load(open(sys.argv[1]))
known = set(baseline.get("hits", []))
current = [l.rstrip("\n") for l in open(sys.argv[2]) if l.strip()]
new = sorted(set(current) - known)
removed = sorted(known - set(current))
msg_known = set(baseline.get("message_hits", []))
msg_current = [l.rstrip("\n") for l in open(sys.argv[3]) if l.strip()]
msg_new = sorted(set(msg_current) - msg_known)
msg_removed = sorted(msg_known - set(msg_current))
print(json.dumps({"new": new, "removed": removed, "msg_new": msg_new, "msg_removed": msg_removed}))
PYEOF
  NEW_COUNT=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["new"]))' "$TMP/newhits")
  REMOVED_COUNT=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["removed"]))' "$TMP/newhits")
  NEW_HITS=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["new"]))' "$TMP/newhits")
  MSG_NEW_COUNT=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["msg_new"]))' "$TMP/newhits")
  MSG_REMOVED_COUNT=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["msg_removed"]))' "$TMP/newhits")
  NEW_MSG_HITS=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["msg_new"]))' "$TMP/newhits")
  if [ "$NEW_COUNT" -gt 0 ] || [ "$MSG_NEW_COUNT" -gt 0 ]; then
    RESULT="dirty"
    echo "history-scan: $NEW_COUNT NEW tree hits + $MSG_NEW_COUNT NEW message hits ($REMOVED_COUNT tree + $MSG_REMOVED_COUNT message baseline hits gone)"
  elif [ "$REMOVED_COUNT" -gt 0 ] || [ "$MSG_REMOVED_COUNT" -gt 0 ]; then
    # Fail closed (S14): baseline hits disappearing means history was
    # rewritten or the baseline is stale. Either way a human must
    # confirm it is a legitimate rewrite, not a baseline trimmed to
    # hide a leak — silently accepting the smaller set would do that.
    RESULT="removed-hits"
    echo "history-scan: $REMOVED_COUNT tree + $MSG_REMOVED_COUNT message baseline hits gone (history rewritten or baseline stale) — needs human review"
  else
    RESULT="known"
    echo "history-scan: no new hits ($HIT_COUNT tree + $MSG_HIT_COUNT message total, all in baseline)"
  fi
fi

# The ops pass has no baseline: a dirty ops dir fails the run even
# when the history comparison is clean (or a baseline was just
# established — never bless a dirty ops dir with a fresh baseline).
if [ "$OPS_RESULT" = "dirty" ]; then
  if [ "$RESULT" = "known" ] || [ "$RESULT" = "baseline-established" ]; then
    RESULT="ops-dirty"
  fi
  echo "history-scan: ops-dir credential pass DIRTY (hits=$OPS_HIT_COUNT mode violations:$OPS_MODE_BAD)"
fi

python3 - "$STATUS" "$STARTED" "$FINISHED" "$HEAD" "$REV_COUNT" "$HIT_COUNT" "$MSG_HIT_COUNT" "$RESULT" "$NEW_HITS" "$NEW_MSG_HITS" "$LOG" "$OPS_RESULT" "$OPS_HITS_JSON" "$OPS_HIT_COUNT" "$OPS_MODE_BAD" <<'PYEOF'
import json, sys
status_path, started, finished, head, revs, hits, msg_hits, result, new_hits_json, new_msg_hits_json, log, ops_result, ops_hits_json, ops_hit_count, ops_mode_bad = sys.argv[1:16]
rec = {
    "scanned_at": started,
    "finished_at": finished,
    "repo_head": head,
    "revs_scanned": int(revs),
    "hits": int(hits),
    "message_hits": int(msg_hits),
    "result": result,
    "new_hits": json.loads(new_hits_json),
    "new_message_hits": json.loads(new_msg_hits_json),
    "log": log,
    "ops_result": ops_result,
    "ops_hits": json.loads(ops_hits_json),
    "ops_hit_count": int(ops_hit_count),
    "ops_mode_bad": ops_mode_bad,
}
with open(status_path, "w") as f:
    json.dump(rec, f, indent=2)
PYEOF
echo "history-scan: result=$RESULT hits=$HIT_COUNT message_hits=$MSG_HIT_COUNT revs=$REV_COUNT log=$LOG"
} >"$LOG" 2>&1

echo "history-scan: result=$RESULT hits=$HIT_COUNT message_hits=$MSG_HIT_COUNT revs=$REV_COUNT log=$LOG"
if [ "$RESULT" = dirty ]; then
  echo "history-scan: NEW HITS NEED HUMAN REVIEW — see $STATUS" >&2
  exit 1
fi
if [ "$RESULT" = ops-dirty ]; then
  echo "history-scan: OPS-DIR CREDENTIAL PASS DIRTY — see $STATUS" >&2
  exit 1
fi
if [ "$RESULT" = missing-baseline ]; then
  echo "history-scan: MISSING BASELINE — review the hits, then re-run with --establish-baseline" >&2
  exit 1
fi
if [ "$RESULT" = removed-hits ]; then
  echo "history-scan: BASELINE HITS REMOVED — see $STATUS" >&2
  exit 1
fi
exit 0
