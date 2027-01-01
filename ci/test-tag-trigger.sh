#!/bin/bash
# test-tag-trigger.sh — Wave 6C proof harness for the tag-timing fix
# and the signed-tag verification in ci/run-pipeline.sh.
#
# Builds a scratch repo + scratch CI state dir, sources the REAL
# run-pipeline.sh with LT_CI_NO_MAIN=1 (so its main loop does not
# run), and exercises the real lt_main_loop (with a stub run_fn that
# only logs its invocation) and the real do_tag_verify against it.
# Nothing here touches the live repo, the live CI state, or the live
# pipeline lock. The GPG keys generated here are THROWAWAY test keys
# in a temp GNUPGHOME, deleted with the scratch dir on exit — they
# are never pinned as the operator key and never leave this script.
#
# Usage: ci/test-tag-trigger.sh   (run on the box, from the repo)
# Exit 0 only when every case passes; prints PASS/FAIL per case plus
# a summary count recomputed from the cases themselves.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
SHARED_LIB=$ROOT/ops/shared/ci/ci-lib.sh

PASS_COUNT=0
FAIL_COUNT=0
pass() { PASS_COUNT=$((PASS_COUNT + 1)); echo "PASS: $1"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); echo "FAIL: $1"; }

T=$(mktemp -d)
trap 'git -C "${REPO:-}" worktree remove --force "${WT:-}" >/dev/null 2>&1 || true; rm -rf "$T"' EXIT
SCRATCH_ROOT=$T/root
REPO=$SCRATCH_ROOT/code/longtable
STATE=$SCRATCH_ROOT/ops/longtable-ci
RUN_LOG=$T/runs.log
: > "$RUN_LOG"

[ -f "$SHARED_LIB" ] || { echo "test-tag-trigger: shared CI lib missing at $SHARED_LIB" >&2; exit 1; }
mkdir -p "$REPO/ci" "$STATE" "$SCRATCH_ROOT/ops/shared/ci"
cp "$HERE/run-pipeline.sh" "$REPO/ci/run-pipeline.sh"
cp "$HERE/run-pipeline.sh" "$STATE/run-pipeline.sh"
cp "$HERE/history-scan.sh" "$REPO/ci/history-scan.sh"
cp "$HERE/history-scan.sh" "$STATE/history-scan.sh"
cp "$HERE/ci-lib.sha256" "$REPO/ci/ci-lib.sha256"
cp "$SHARED_LIB" "$SCRATCH_ROOT/ops/shared/ci/ci-lib.sh"

git -C "$REPO" init -b main -q
git -C "$REPO" config user.email "w6c-test@example.invalid"
git -C "$REPO" config user.name "Wave6C Test"
git -C "$REPO" config commit.gpgsign false
echo hello > "$REPO/file.txt"
git -C "$REPO" add file.txt
git -C "$REPO" commit -qm "scratch commit one"
TARGET=$(git -C "$REPO" rev-parse HEAD)
echo "$TARGET" > "$STATE/last-processed"
# NOTE: no last-processed-tags file yet — the missing-file case is T1.

export LT_ROOT="$SCRATCH_ROOT" CI_REPO="$REPO" CI_STATE_DIR="$STATE"
export CI_BRANCH=main LT_CI_NO_MAIN=1
export LT_TAG_SIGNING_KEY="$STATE/tag-signing-key.pub"
# Source the real pipeline (drift check + lock hit the SCRATCH dirs;
# the main loop does not run because LT_CI_NO_MAIN=1).
# shellcheck disable=SC1091
. "$STATE/run-pipeline.sh"

STUB_RC=0
stub_run() {
  echo "RUN $1 tags=[$(git -C "$REPO" tag --points-at "$1" | sort | tr '\n' ' ')]" >> "$RUN_LOG"
  return "$STUB_RC"
}
run_count() { grep -c '^RUN ' "$RUN_LOG" || true; }

# --- lt_main_loop: tag timing ---------------------------------------------
# T1: HEAD processed, no tags, no last-processed-tags file -> no run.
lt_main_loop stub_run
if [ "$(run_count)" = 0 ]; then pass "T1 processed untagged HEAD does not re-run (missing tag-state file)"; else fail "T1 expected 0 runs, got $(run_count)"; fi

# T2: one tag added to the already-processed HEAD -> exactly one run,
# and the tag is recorded WITH its object hash; a second loop call does not re-run.
git -C "$REPO" tag -a w6c-t1 -m "test tag one" "$TARGET"
lt_main_loop stub_run
if [ "$(run_count)" = 1 ] && grep -qxF "w6c-t1 $(git -C "$REPO" rev-parse w6c-t1)" "$STATE/last-processed-tags"; then pass "T2 tag on processed HEAD triggers one run and records the tag + object hash"; else fail "T2 expected 1 run + recorded w6c-t1 with object hash, got $(run_count) runs, tag file: $(cat "$STATE/last-processed-tags" 2>/dev/null || echo MISSING)"; fi
lt_main_loop stub_run
if [ "$(run_count)" = 1 ]; then pass "T2b recorded tag does not re-trigger"; else fail "T2b expected still 1 run, got $(run_count)"; fi

# T3: a second tag on the same HEAD -> one more run, both recorded.
git -C "$REPO" tag -a w6c-t2 -m "test tag two" "$TARGET"
lt_main_loop stub_run
if [ "$(run_count)" = 2 ] && grep -qxF "w6c-t1 $(git -C "$REPO" rev-parse w6c-t1)" "$STATE/last-processed-tags" && grep -qxF "w6c-t2 $(git -C "$REPO" rev-parse w6c-t2)" "$STATE/last-processed-tags"; then pass "T3 second tag on same HEAD triggers one more run, both recorded with object hashes"; else fail "T3 expected 2 runs + both tags recorded, got $(run_count) runs"; fi

# T4: both tags deleted -> no run (deletion never forces a re-run).
git -C "$REPO" tag -d w6c-t1 w6c-t2 >/dev/null
lt_main_loop stub_run
if [ "$(run_count)" = 2 ]; then pass "T4 tag deletion does not re-trigger"; else fail "T4 expected still 2 runs, got $(run_count)"; fi

# T5: tag present but the run FAILS -> tag not recorded, next trigger retries.
git -C "$REPO" tag -a w6c-t3 -m "test tag three" "$TARGET"
STUB_RC=1
lt_main_loop stub_run
if [ "$(run_count)" = 3 ] && ! grep -q '^w6c-t3 ' "$STATE/last-processed-tags" 2>/dev/null; then pass "T5 failed tagged run leaves the tag unrecorded"; else fail "T5 expected 3 runs + w6c-t3 unrecorded, got $(run_count) runs"; fi
STUB_RC=0
lt_main_loop stub_run
if [ "$(run_count)" = 4 ] && grep -qxF "w6c-t3 $(git -C "$REPO" rev-parse w6c-t3)" "$STATE/last-processed-tags"; then pass "T5b retry after failure runs once and records the tag"; else fail "T5b expected 4 runs + w6c-t3 recorded, got $(run_count) runs"; fi
git -C "$REPO" tag -d w6c-t3 >/dev/null

# --- do_tag_verify ---------------------------------------------------------
# The verifier reads tags from the pristine worktree WT.
git -C "$REPO" worktree add --detach "$WT" "$TARGET" >/dev/null

# T6: tagged HEAD, NO pinned key configured -> fail closed.
git -C "$REPO" tag -a w6c-verify -m "unsigned test tag" "$TARGET"
rc=0; do_tag_verify >/dev/null 2>&1 || rc=$?
if [ "$rc" != 0 ]; then pass "T6 tagged HEAD with no pinned key fails closed"; else fail "T6 expected tag-verify failure with no pinned key, got rc=0"; fi
# T6b: same state, tag removed -> skip cleanly.
git -C "$REPO" tag -d w6c-verify >/dev/null
rc=0; do_tag_verify >/dev/null 2>&1 || rc=$?
if [ "$rc" = 0 ]; then pass "T6b untagged HEAD skips verification cleanly"; else fail "T6b expected tag-verify success on untagged HEAD, got rc=$rc"; fi

# T7: throwaway test key pinned; tag signed by it -> pass.
# NOTE: this SSH session has no TTY, so gpg-agent's pinentry fails
# ("Inappropriate ioctl for device") unless loopback mode is set in
# the throwaway homedir's gpg.conf and keygen passes an empty
# passphrase -- the key is unprotected by design (test-only).
export GNUPGHOME="$T/gnupg-test"
mkdir -p "$GNUPGHOME"; chmod 700 "$GNUPGHOME"
printf 'pinentry-mode loopback\n' > "$GNUPGHOME/gpg.conf"
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'Wave6C Test <w6c-test@example.invalid>' ed25519 sign never >/dev/null 2>&1
FPR=$(gpg --batch --with-colons --list-keys 'w6c-test@example.invalid' 2>/dev/null | awk -F: '/^fpr:/ {print $10; exit}')
[ -n "$FPR" ] || { fail "T7 could not generate throwaway test key"; exit 1; }
gpg --batch --armor --export "$FPR" > "$STATE/tag-signing-key.pub"
git -C "$REPO" -c user.signingkey="$FPR" tag -s w6c-signed -m "signed test tag" "$TARGET"
out=""; rc=0; out=$(do_tag_verify 2>&1) || rc=$?
if [ "$rc" = 0 ] && printf '%s\n' "$out" | grep -q "VALIDSIG\|signature valid for pinned key $FPR"; then pass "T7 tag signed by the pinned test key verifies (fingerprint $FPR)"; else fail "T7 expected tag-verify success for pinned-key signature, got rc=$rc out: $out"; fi
git -C "$REPO" tag -d w6c-signed >/dev/null

# T8: unsigned tag with a key pinned -> fail closed.
git -C "$REPO" tag -a w6c-unsigned -m "unsigned test tag" "$TARGET"
rc=0; do_tag_verify >/dev/null 2>&1 || rc=$?
if [ "$rc" != 0 ]; then pass "T8 unsigned tag fails closed with a key pinned"; else fail "T8 expected tag-verify failure for unsigned tag, got rc=0"; fi
git -C "$REPO" tag -d w6c-unsigned >/dev/null

# T9: tag signed by a DIFFERENT throwaway key -> fail closed.
export GNUPGHOME="$T/gnupg-test2"
mkdir -p "$GNUPGHOME"; chmod 700 "$GNUPGHOME"
printf 'pinentry-mode loopback\n' > "$GNUPGHOME/gpg.conf"
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'Wave6C Other <w6c-other@example.invalid>' ed25519 sign never >/dev/null 2>&1
FPR2=$(gpg --batch --with-colons --list-keys 'w6c-other@example.invalid' 2>/dev/null | awk -F: '/^fpr:/ {print $10; exit}')
[ -n "$FPR2" ] || { fail "T9 could not generate second throwaway test key"; exit 1; }
git -C "$REPO" -c user.signingkey="$FPR2" tag -s w6c-wrongkey -m "wrong-key test tag" "$TARGET"
rc=0; do_tag_verify >/dev/null 2>&1 || rc=$?
if [ "$rc" != 0 ]; then pass "T9 tag signed by a non-pinned key fails closed"; else fail "T9 expected tag-verify failure for wrong-key signature, got rc=0"; fi
git -C "$REPO" tag -d w6c-wrongkey >/dev/null

# T10: lightweight tag (no signature at all) -> fail closed.
git -C "$REPO" tag w6c-light "$TARGET"
rc=0; do_tag_verify >/dev/null 2>&1 || rc=$?
if [ "$rc" != 0 ]; then pass "T10 lightweight tag fails closed"; else fail "T10 expected tag-verify failure for lightweight tag, got rc=0"; fi
git -C "$REPO" tag -d w6c-light >/dev/null

# --- Wave 1: tag object hashes (L-NEW-8) -----------------------------------
# T11: same tag NAME, different tag OBJECT (deleted + re-created with a
# different message) -> the loop re-runs and records the NEW hash. This
# is the replaced-tag case: a signed tag swapped for an unsigned one of
# the same name must re-trigger verification instead of comparing equal
# on names alone. The replacement message differs from T5's on purpose:
# the tag object hash must differ by CONTENT, not just by timestamp —
# the first version of this test used the same message and the two
# creations landed in the same second, producing an identical object.
git -C "$REPO" tag -a w6c-t3 -m "test tag three, replaced" "$TARGET"
lt_main_loop stub_run
if [ "$(run_count)" = 5 ] && grep -qxF "w6c-t3 $(git -C "$REPO" rev-parse w6c-t3)" "$STATE/last-processed-tags"; then pass "T11 replaced tag object (same name, new hash) triggers a re-run and records the new hash"; else fail "T11 expected 5 runs + new w6c-t3 hash recorded, got $(run_count) runs, file: $(cat "$STATE/last-processed-tags" 2>/dev/null || echo MISSING)"; fi
git -C "$REPO" tag -d w6c-t3 >/dev/null

# --- Wave 1: multiple tags on HEAD (L10) -----------------------------------
# T12: two tags on HEAD -> do_tag_verify fails closed with the
# multiple-tags message (both tags are signed by the pinned key, so
# only the count fails them).
export GNUPGHOME="$T/gnupg-test"
git -C "$REPO" -c user.signingkey="$FPR" tag -s w6c-multi-a -m "multi a" "$TARGET"
git -C "$REPO" -c user.signingkey="$FPR" tag -s w6c-multi-b -m "multi b" "$TARGET"
out=""; rc=0; out=$(do_tag_verify 2>&1) || rc=$?
if [ "$rc" != 0 ] && printf '%s\n' "$out" | grep -q "multiple-tags"; then pass "T12 two tags on HEAD fail tag-verify with the multiple-tags message"; else fail "T12 expected tag-verify failure for two tags on HEAD, got rc=$rc out: $out"; fi
git -C "$REPO" tag -d w6c-multi-a w6c-multi-b >/dev/null

# --- Wave 1: mktemp failure paths (L-NEW-7) --------------------------------
# The tag must be present + signed (else tag-verify skips before
# touching mktemp).
git -C "$REPO" -c user.signingkey="$FPR" tag -s w6c-mktemp -m "mktemp test tag" "$TARGET"
# T13a: ambient TMPDIR unusable -> state-dir fallback rescues the run.
out=""; rc=0; out=$(TMPDIR="$T/no-such-tmpdir" do_tag_verify 2>&1) || rc=$?
if [ "$rc" = 0 ] && printf '%s\n' "$out" | grep -q "signature valid for pinned key $FPR"; then pass "T13a tag-verify succeeds via the state-dir TMPDIR fallback when the ambient TMPDIR is unusable"; else fail "T13a expected tag-verify success via fallback, got rc=$rc out: $out"; fi
# T13b: BOTH mktemp locations broken -> fail closed, never verify.
# (With the old code this returned 0: empty GNUPGHOME silently fell
# back to the operator's real ~/.gnupg and verification proceeded.)
rm -rf "$STATE/tmp" && touch "$STATE/tmp"
out=""; rc=0; out=$(TMPDIR="$T/no-such-tmpdir" do_tag_verify 2>&1) || rc=$?
rm -f "$STATE/tmp"
if [ "$rc" != 0 ] && printf '%s\n' "$out" | grep -q "mktemp failed" && ! printf '%s\n' "$out" | grep -q "signature valid"; then pass "T13b tag-verify fails closed when mktemp fails everywhere (no silent fallback to ~/.gnupg)"; else fail "T13b expected fail-closed mktemp failure, got rc=$rc out: $out"; fi
git -C "$REPO" tag -d w6c-mktemp >/dev/null

# --- Wave 1: github-release idempotent skip (H7) ---------------------------
# Stub `gh` against a local fake release store; nothing here touches
# the network or the real repo. NOTE: the origin remote is added here
# (after the lt_main_loop tests) so the earlier fetch-failure fallback
# tests are unaffected.
GH_REMOTE=$T/gh-remote
GH_UPLOAD_FAIL=0
mkdir -p "$GH_REMOTE"
gh() {
  if [ "$1" = release ] && [ "$2" = view ]; then
    [ -d "$GH_REMOTE/$3" ]
  elif [ "$1" = release ] && [ "$2" = download ]; then
    local tag=$3 dir="" f
    shift 3
    while [ $# -gt 0 ]; do
      case "$1" in
        --dir) dir=$2; shift 2 ;;
        --repo) shift 2 ;;
        *) shift ;;
      esac
    done
    [ -d "$GH_REMOTE/$tag" ] || return 1
    mkdir -p "$dir"
    # An empty (zero-asset partial) release downloads nothing, rc 0.
    for f in "$GH_REMOTE/$tag/"*; do
      [ -e "$f" ] && cp "$f" "$dir/"
    done
    return 0
  elif [ "$1" = release ] && [ "$2" = upload ]; then
    local tag=$3
    shift 3
    [ "$GH_UPLOAD_FAIL" = 1 ] && return 1
    [ -d "$GH_REMOTE/$tag" ] || return 1
    while [ $# -gt 0 ]; do
      case "$1" in
        --repo) shift 2 ;;
        *) cp "$1" "$GH_REMOTE/$tag/$(basename "$1")" || return 1; shift ;;
      esac
    done
    return 0
  else
    return 1
  fi
}
git -C "$REPO" remote add origin https://github.com/crudobi/longtable.git
mkdir -p "$(dirname "$PUBLISH_AAB")"
printf 'fake-aab-bytes-v1\n' > "$PUBLISH_AAB"
printf 'fake-apk-bytes-v1\n' > "$PUBLISH_RELEASE_APK"
(cd "$(dirname "$PUBLISH_AAB")" && sha256sum "$(basename "$PUBLISH_AAB")" > "$PUBLISH_AAB.sha256" && sha256sum "$(basename "$PUBLISH_RELEASE_APK")" > "$PUBLISH_RELEASE_APK.sha256")
git -C "$REPO" tag -a w6c-rel -m "fake release tag" "$TARGET"

# T14: existing release with MATCHING assets -> skip, exit 0,
# GITHUB_RELEASE=published. (do_github_release runs in the parent
# shell here, not a command substitution, so the variable is observable.)
mkdir -p "$GH_REMOTE/w6c-rel"
cp "$PUBLISH_AAB" "$PUBLISH_RELEASE_APK" "$PUBLISH_AAB.sha256" "$PUBLISH_RELEASE_APK.sha256" "$GH_REMOTE/w6c-rel/"
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
if [ "$rc" = 0 ] && [ "$GITHUB_RELEASE" = published ] && printf '%s\n' "$out" | grep -q "identical to this run's published artifacts"; then pass "T14 existing release with matching assets skips (exit 0, GITHUB_RELEASE=published)"; else fail "T14 expected idempotent skip, got rc=$rc github_release=$GITHUB_RELEASE out: $out"; fi

# T15: existing release with MISMATCHED assets (binary differs from its
# downloaded sidecar) -> fail closed.
printf 'tampered-apk-bytes\n' > "$GH_REMOTE/w6c-rel/longtable-release.apk"
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
if [ "$rc" != 0 ] && printf '%s\n' "$out" | grep -q "DIFFERENT assets"; then pass "T15 existing release with mismatched assets fails closed"; else fail "T15 expected failure on mismatched assets, got rc=$rc out: $out"; fi

# T15b: remote binary + remote sidecar agree with each other but differ
# from this run's published file -> fail closed (covers the
# downloaded-vs-local comparison, not just the sidecar check).
printf 'tampered-apk-bytes\n' > "$GH_REMOTE/w6c-rel/longtable-release.apk"
(cd "$GH_REMOTE/w6c-rel" && sha256sum longtable-release.apk > longtable-release.apk.sha256)
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
if [ "$rc" != 0 ] && printf '%s\n' "$out" | grep -q "DIFFERENT assets"; then pass "T15b existing release with self-consistent but different assets fails closed"; else fail "T15b expected failure on different assets, got rc=$rc out: $out"; fi

# T15c: binaries match and the remote sidecar agrees with them, but the
# LOCAL sidecar is stale -> fail closed (covers the downloaded-vs-local
# sidecar comparison).
cp "$PUBLISH_RELEASE_APK" "$GH_REMOTE/w6c-rel/longtable-release.apk"
(cd "$GH_REMOTE/w6c-rel" && sha256sum longtable-release.apk > longtable-release.apk.sha256 && sha256sum longtable-release.aab > longtable-release.aab.sha256)
printf '0000000000000000000000000000000000000000000000000000000000000000  longtable-release.apk\n' > "$PUBLISH_RELEASE_APK.sha256"
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
(cd "$(dirname "$PUBLISH_RELEASE_APK")" && sha256sum "$(basename "$PUBLISH_RELEASE_APK")" > "$PUBLISH_RELEASE_APK.sha256")
if [ "$rc" != 0 ] && printf '%s\n' "$out" | grep -q "DIFFERENT assets"; then pass "T15c stale local sidecar fails closed even when the release assets match"; else fail "T15c expected failure on stale local sidecar, got rc=$rc out: $out"; fi

# --- Wave 5: partial release completion (L5) -------------------------------
# T17: partial asset set (APK + its sidecar missing, present AAB +
# sidecar verified identical) -> missing assets uploaded, release
# completed, exit 0, GITHUB_RELEASE=published.
cp "$PUBLISH_AAB" "$PUBLISH_AAB.sha256" "$GH_REMOTE/w6c-rel/"
rm -f "$GH_REMOTE/w6c-rel/longtable-release.apk" "$GH_REMOTE/w6c-rel/longtable-release.apk.sha256"
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
if [ "$rc" = 0 ] && [ "$GITHUB_RELEASE" = published ] && printf '%s\n' "$out" | grep -q "completed partial release" && cmp -s "$PUBLISH_RELEASE_APK" "$GH_REMOTE/w6c-rel/longtable-release.apk" && cmp -s "$PUBLISH_RELEASE_APK.sha256" "$GH_REMOTE/w6c-rel/longtable-release.apk.sha256"; then pass "T17 partial release with verified present assets is completed by uploading only the missing assets"; else fail "T17 expected partial completion, got rc=$rc github_release=$GITHUB_RELEASE out: $out"; fi

# T18: partial set whose PRESENT asset mismatches -> fail closed,
# nothing uploaded (the missing APK stays missing).
printf 'tampered-aab-bytes\n' > "$GH_REMOTE/w6c-rel/longtable-release.aab"
rm -f "$GH_REMOTE/w6c-rel/longtable-release.apk" "$GH_REMOTE/w6c-rel/longtable-release.apk.sha256"
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
if [ "$rc" != 0 ] && printf '%s\n' "$out" | grep -q "DIFFERENT assets" && [ ! -e "$GH_REMOTE/w6c-rel/longtable-release.apk" ]; then pass "T18 partial release with a mismatched present asset fails closed and uploads nothing"; else fail "T18 expected failure on mismatched present asset, got rc=$rc out: $out"; fi
cp "$PUBLISH_AAB" "$GH_REMOTE/w6c-rel/longtable-release.aab"

# T19: zero-asset release (create failed before any upload) -> all
# four assets uploaded, completed.
rm -f "$GH_REMOTE/w6c-rel/"*
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
if [ "$rc" = 0 ] && [ "$GITHUB_RELEASE" = published ] && printf '%s\n' "$out" | grep -q "completed partial release" && cmp -s "$PUBLISH_AAB" "$GH_REMOTE/w6c-rel/longtable-release.aab" && cmp -s "$PUBLISH_RELEASE_APK" "$GH_REMOTE/w6c-rel/longtable-release.apk"; then pass "T19 zero-asset release is completed by uploading the full asset set"; else fail "T19 expected zero-asset completion, got rc=$rc github_release=$GITHUB_RELEASE out: $out"; fi

# T20: partial set but the upload itself fails -> fail closed, not
# claimed published.
rm -f "$GH_REMOTE/w6c-rel/longtable-release.apk"
GH_UPLOAD_FAIL=1
SIGNED_RELEASE=published; GITHUB_RELEASE=none
rc=0; do_github_release > "$T/gh-out.txt" 2>&1 || rc=$?
out=$(cat "$T/gh-out.txt")
GH_UPLOAD_FAIL=0
if [ "$rc" != 0 ] && [ "$GITHUB_RELEASE" != published ] && printf '%s\n' "$out" | grep -q "uploading missing assets"; then pass "T20 failed upload to a partial release fails closed"; else fail "T20 expected failure on upload error, got rc=$rc github_release=$GITHUB_RELEASE out: $out"; fi
git -C "$REPO" tag -d w6c-rel >/dev/null

# --- Wave 1: signing-subkey fingerprint (L12) ------------------------------
# Pinned key with a signing subkey; the tag is signed with the SUBKEY,
# so VALIDSIG carries the subkey fingerprint — the old first-fpr read
# would reject it.
export GNUPGHOME="$T/gnupg-test3"
mkdir -p "$GNUPGHOME"; chmod 700 "$GNUPGHOME"
printf 'pinentry-mode loopback\n' > "$GNUPGHOME/gpg.conf"
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'Wave1 Subkey <w1-sub@example.invalid>' ed25519 sign never >/dev/null 2>&1
PRIM3=$(gpg --batch --with-colons --list-keys 'w1-sub@example.invalid' 2>/dev/null | awk -F: '/^fpr:/ {print $10; exit}')
[ -n "$PRIM3" ] || { fail "T16 could not generate subkey test key"; exit 1; }
gpg --batch --pinentry-mode loopback --passphrase '' --quick-add-key "$PRIM3" ed25519 sign never >/dev/null 2>&1
SUB3=$(gpg --batch --with-colons --list-keys 'w1-sub@example.invalid' 2>/dev/null | awk -F: '/^sub:/ {get=1; next} get && /^fpr:/ {print $10; exit}')
[ -n "$SUB3" ] && [ "$SUB3" != "$PRIM3" ] || { fail "T16 could not derive a distinct signing subkey"; exit 1; }
gpg --batch --armor --export "$PRIM3" > "$STATE/tag-signing-key.pub"
git -C "$REPO" -c user.signingkey="$SUB3" tag -s w6c-subkey -m "subkey-signed test tag" "$TARGET"
out=""; rc=0; out=$(do_tag_verify 2>&1) || rc=$?
if [ "$rc" = 0 ] && printf '%s\n' "$out" | grep -q "signature valid for pinned key $SUB3"; then pass "T16 tag signed by a signing subkey verifies (VALIDSIG $SUB3, primary $PRIM3)"; else fail "T16 expected tag-verify success for subkey signature, got rc=$rc out: $out"; fi
git -C "$REPO" tag -d w6c-subkey >/dev/null

echo "tag-trigger tests: $PASS_COUNT passed, $FAIL_COUNT failed"
[ "$FAIL_COUNT" = 0 ]
