#!/bin/bash
# test-privacy-scan.sh — L2 (2026-12-31 review) fixture proof for
# ci/privacy-scan.sh binary-class handling.
#
# Builds a synthetic non-repo tree (the ops-pass shape) with a fake
# secrets literal and proves:
#   * notes.img.txt and files under a *.img/ directory are scanned
#     as text (exact-suffix classification, not *.img* glob);
#   * a credential in a gzipped text log (.log.gz) is found by
#     decompress-streaming;
#   * .apk/.zip/.db/non-text .gz/.xz never go through grep -a:
#     generic patterns inside them do not hit, but a secrets literal
#     is still found by the bounded chunked search
#     (file:0:secret-binary), and an allow-listed chunked hit is
#     filtered;
#   * symlinks are followed, each canonical target scanned once
#     (in-tree duplicate, outside-tree target, broken link, and a
#     directory-loop link all handled);
#   * a 2GiB sparse .img is skipped fast (the Dec 2 timeout fix:
#     a 39G disk image must not be grepped), counted in the summary;
#   * a clean tree with the same shapes scans clean.
# The fake secret and the generic-pattern email are assembled at
# runtime so this script itself carries no scannable literal.
#
# Usage: ci/test-privacy-scan.sh
# Exit 0 only when every case passes.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SCAN=$HERE/privacy-scan.sh
PASS_COUNT=0
FAIL_COUNT=0
pass() { PASS_COUNT=$((PASS_COUNT + 1)); echo "PASS: $1"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); echo "FAIL: $1"; }

T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
SECRET=$(printf 'fake%scredential%sliteral' - -)
EMAIL=$(printf '%s@%s.%s' someone example org)
printf '%s\n' "$SECRET" > "$T/secrets"
printf '# empty allowlist for fixtures\n' > "$T/allowlist"

TREE=$T/tree
mkdir -p "$TREE/x.img"
printf 'note %s\n' "$SECRET" > "$TREE/notes.img.txt"
printf 'inner %s\n' "$SECRET" > "$TREE/x.img/inner.txt"
printf 'log line\nrotated %s\n' "$SECRET" | gzip > "$TREE/rotated.log.gz"
printf 'binary\0%s\0' "$EMAIL" > "$TREE/clean.apk"
printf 'binary\0%s\0' "$SECRET" > "$TREE/dirty.apk"
printf 'binary\0%s\0' "$SECRET" > "$TREE/archive.zip"
printf 'binary\0%s\0' "$SECRET" > "$TREE/data.db"
printf 'backup %s\n' "$SECRET" | gzip > "$TREE/backup.gz"
printf 'archive %s\n' "$SECRET" | xz > "$TREE/data.xz"
printf 'target %s\n' "$SECRET" > "$TREE/real-target.txt"
ln -s real-target.txt "$TREE/link.txt"
printf 'outside %s\n' "$SECRET" > "$T/outside-target.txt"
ln -s "$T/outside-target.txt" "$TREE/link-outside.txt"
ln -s "$T/no-such-file" "$TREE/broken.txt"
ln -s . "$TREE/loop"
printf '%s' "$SECRET" > "$TREE/disk.img"
truncate -s 2G "$TREE/disk.img"

START=$SECONDS
out=""; rc=0
out=$("$SCAN" --secrets "$T/secrets" --allowlist "$T/allowlist" "$TREE" 2>"$T/stderr") || rc=$?
ELAPSED=$((SECONDS - START))
echo "$out"
[ -s "$T/stderr" ] && sed 's/^/stderr: /' "$T/stderr"

check_hit() { # label, expected-line
  if printf '%s\n' "$out" | grep -qxF "$2"; then pass "$1"; else fail "$1 (missing hit line: $2)"; fi
}
check_no_hit() { # label, path-substring
  if printf '%s\n' "$out" | grep -qF "$2"; then fail "$1 (unexpected hit mentioning: $2)"; else pass "$1"; fi
}

if [ "$rc" = 1 ]; then pass "dirty fixture tree fails the scan (rc=1)"; else fail "dirty fixture tree: expected rc=1, got rc=$rc"; fi
check_hit "notes.img.txt is scanned as text" "notes.img.txt:1:secret"
check_hit "file under a *.img/ directory is scanned as text" "x.img/inner.txt:1:secret"
check_hit "credential in gzipped text log is found (decompressed line 2)" "rotated.log.gz:2:secret"
check_no_hit "generic pattern inside .apk does not hit (no grep -a on archives)" "clean.apk"
check_hit "secrets literal inside .apk found by chunked search" "dirty.apk:0:secret-binary"
check_hit "secrets literal inside .zip found by chunked search" "archive.zip:0:secret-binary"
check_hit "secrets literal inside .db found by chunked search" "data.db:0:secret-binary"
check_hit "secrets literal inside non-text .gz found by chunked decompress search" "backup.gz:0:secret-binary"
check_hit "secrets literal inside .xz found by chunked decompress search" "data.xz:0:secret-binary"
check_no_hit "2GiB sparse .img is skipped, not grepped" "disk.img"
if [ "$ELAPSED" -lt 30 ]; then pass "scan with 2GiB sparse .img completes fast (${ELAPSED}s < 30s)"; else fail "scan with sparse .img took ${ELAPSED}s"; fi
# Symlink dedupe: real-target.txt + link.txt are one canonical
# target, so exactly one hit line mentions either name.
DUP_HITS=$(printf '%s\n' "$out" | grep -cE '^(real-target|link)\.txt:1:secret$' || true)
if [ "$DUP_HITS" = 1 ]; then pass "symlink target scanned once (deduplicated by canonical path)"; else fail "symlink dedupe: expected 1 hit for real-target/link, got $DUP_HITS"; fi
check_hit "symlink to outside-tree target is followed and scanned" "link-outside.txt:1:secret"
check_no_hit "broken symlink and directory-loop link cause no hits or hang" "broken.txt"

# Allow-list filtering applies to chunked hits (exact literal,
# file-scoped).
printf 'dirty.apk\t^%s$\n' "$SECRET" > "$T/allowlist2"
out2=""; rc2=0
out2=$("$SCAN" --secrets "$T/secrets" --allowlist "$T/allowlist2" "$TREE" 2>/dev/null) || rc2=$?
if ! printf '%s\n' "$out2" | grep -qxF "dirty.apk:0:secret-binary"; then
  pass "allow-listed chunked hit is filtered (file-scoped exact literal)"
else
  fail "allow-listed chunked hit was not filtered"
fi

# Clean tree with the same shapes scans clean, skipped img counted.
CLEAN=$T/clean-tree
mkdir -p "$CLEAN/x.img"
printf 'plain notes\n' > "$CLEAN/notes.img.txt"
printf 'inner\n' > "$CLEAN/x.img/inner.txt"
printf 'log line\n' | gzip > "$CLEAN/rotated.log.gz"
printf 'binary\0%s\0' "$EMAIL" > "$CLEAN/clean.apk"
printf 'clean target\n' > "$CLEAN/real-target.txt"
ln -s real-target.txt "$CLEAN/link.txt"
truncate -s 2G "$CLEAN/disk.img"
out3=""; rc3=0
out3=$("$SCAN" --secrets "$T/secrets" --allowlist "$T/allowlist" "$CLEAN" 2>/dev/null) || rc3=$?
echo "$out3"
if [ "$rc3" = 0 ] && printf '%s\n' "$out3" | grep -q "disk-image files skipped"; then
  pass "clean fixture tree scans clean and counts the skipped disk image"
else
  fail "clean fixture tree: rc=$rc3 out: $out3"
fi

echo "privacy-scan fixture tests: $PASS_COUNT passed, $FAIL_COUNT failed"
[ "$FAIL_COUNT" = 0 ]
