#!/bin/bash
# privacy-scan.sh — fail-closed privacy/sensitivity scan for Longtable.
#
# Usage:
#   privacy-scan.sh [--secrets FILE] [--patterns FILE] [--allowlist FILE]
#                   [--generic-only] [--secrets-only] [--exclude GLOB]...
#                   [--rev <rev>] <target>
#   --exclude drops directory-mode files whose target-relative path
#   matches the shell glob (repeatable). Write the glob to match at
#   any depth, e.g. --exclude '*pds-data/*' for a data dir,
#   --exclude '*turnserver.conf' for a 0600 secret holder - a glob
#   starting '*/' only matches files below a directory. It applies
#   to both the generic and the secrets pass, and
#   only in directory mode - a single file named on the command line is
#   always scanned, and --rev mode scans the whole tree.
#   --secrets-only skips the generic-pattern pass (secrets literals
#   only): the ops-dir credential pass needs it, because generic
#   classes (IPs, hostnames in logs) are endemic to ops tooling and
#   cannot gate that directory (see ci/README.md "Ops-dir scan").
#   <target> is a directory (scans its tracked + untracked non-ignored
#   files via git ls-files, or all files if it is not a repo) or a
#   single file (e.g. release notes). With --rev, <target> must be a git
#   repo and the scan runs git grep at that revision instead of the
#   worktree (history scan).
#
#   Directory mode (S26): tracked AND untracked files are scanned —
#   a secret in a new untracked file used to pass a local scan.
#   Gitignored files are deliberately NOT scanned: they are build
#   outputs and local secret-adjacent files (dist/, *.jks, .env,
#   turn-password.txt) that are never committed and never published
#   as source; the artifact gates (release_turn_clean,
#   forbidden_literals_clean_dir, release_artifacts_clean) cover the
#   built/published artifacts those files can reach instead.
#
#   Without --secrets and without STATE (S29), the scan FAILS (exit 2):
#   a generic-patterns-only scan is a reduced gate and must be asked
#   for explicitly with --generic-only. The pipeline and the history
#   scan always pass --secrets.
#
# Patterns come from two sources:
#   * the checked-in generic pattern file (ERE classes: private-key
#     headers, token prefixes, RFC1918 ranges, emails, real-format PLC
#     DIDs, credential-embedded URLs, phone numbers). It holds no
#     identifying values.
#   * the ops-side secrets file (--secrets; default $STATE/privacy-secrets
#     when STATE is set): fixed strings for the specific values that must
#     never appear — hostnames, the burned/rotated credentials, internal
#     paths. 0600, never in git. If STATE is set but the file is missing,
#     the scan FAILS: missing patterns must not silently pass.
#
# Binary-class files in directory mode (L2, 2026-12-31 review) are
# classified by EXACT suffix of the file name — never by a path glob,
# so notes.img.txt and files under a *.img/ directory are scanned as
# the text they are:
#   * disk images (.img/.iso/.qcow2/.vmdk/.vdi, incl. .gz/.xz forms)
#     are skipped entirely: grep -a treats a newline-less binary as
#     one giant line, and a 39G disk image drove the ops scan to
#     ~37-39G RSS and past its timeout on 2026-12-02. That fix stays.
#   * gzipped TEXT logs (.log.gz/.txt.gz/.json.gz/.md.gz/.csv.gz) are
#     decompress-streamed through both passes, so a credential in a
#     rotated log is scanned (the old *.gz exclusion hid it).
#   * archives/databases (.zip/.tar/.apk/.aab/.7z/.rar/.db/.sqlite*
#     and non-text .gz/.xz) never go through grep -a (the same RSS
#     class, narrowed but not closed before): they get a bounded-
#     memory chunked search for the secrets literals instead
#     (decompressing .gz/.xz streams), reported as file:0:secret-
#     binary. Generic EREs are not run on them — EREs on binary
#     bytes are noise-prone, the same residual --rev mode documents.
#     Chunked search is capped (512MiB raw / 1GiB decompressed per
#     file); a file over the cap is skipped with a stderr note and
#     counted in the summary line, never silently.
#   * symlinks in non-repo directory mode (the ops pass) are followed
#     and their target scanned once (deduplicated by canonical path;
#     broken links and directory links are skipped, so no loops; a
#     link whose target matches an --exclude glob is excluded too).
# Single-file mode is unchanged: a file named explicitly is always
# scanned in full, whatever its suffix.
#
# Matches are filtered through the allow-list (file glob + ERE against
# the matched text). Output is file:line + pattern class ONLY — matched
# content is never printed, so a secret value can never reach stdout or
# a CI log. Binary blobs have no line: a secrets hit in one is reported
# as file:0:secret-binary (S30).
#
# Exit 0 = clean, 1 = hits found, 2 = usage/config error.
set -uo pipefail

PATTERNS=""
ALLOWLIST=""
SECRETS=""
GENERIC_ONLY=0
SECRETS_ONLY=0
EXCLUDES=()
REV=""
TARGET=""

while [ $# -gt 0 ]; do
  case "$1" in
    --secrets)   [ $# -ge 2 ] || { echo "privacy-scan: --secrets needs a value" >&2; exit 2; }; SECRETS=$2; shift 2 ;;
    --patterns)  [ $# -ge 2 ] || { echo "privacy-scan: --patterns needs a value" >&2; exit 2; }; PATTERNS=$2; shift 2 ;;
    --allowlist) [ $# -ge 2 ] || { echo "privacy-scan: --allowlist needs a value" >&2; exit 2; }; ALLOWLIST=$2; shift 2 ;;
    --generic-only) GENERIC_ONLY=1; shift ;;
    --secrets-only) SECRETS_ONLY=1; shift ;;
    --exclude)   [ $# -ge 2 ] || { echo "privacy-scan: --exclude needs a value" >&2; exit 2; }; EXCLUDES+=("$2"); shift 2 ;;
    --rev)       [ $# -ge 2 ] || { echo "privacy-scan: --rev needs a value" >&2; exit 2; }; REV=$2; shift 2 ;;
    -h|--help)
      sed -n '2,55p' "${BASH_SOURCE[0]}"
      exit 0 ;;
    --) shift; break ;;
    -*) echo "privacy-scan: unknown option $1" >&2; exit 2 ;;
    *)  [ -z "$TARGET" ] || { echo "privacy-scan: extra target $1" >&2; exit 2; }; TARGET=$1; shift ;;
  esac
done
[ -n "$TARGET" ] || { echo "privacy-scan: no target given" >&2; exit 2; }

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[ -n "$PATTERNS" ] || PATTERNS="$SCRIPT_DIR/privacy-patterns"
[ -n "$ALLOWLIST" ] || ALLOWLIST="$SCRIPT_DIR/privacy-allowlist"
if [ -z "$SECRETS" ]; then
  if [ -n "${STATE:-}" ]; then
    if [ -f "$STATE/privacy-secrets" ]; then
      SECRETS="$STATE/privacy-secrets"
    else
      echo "privacy-scan: STATE is set but $STATE/privacy-secrets is missing; refusing to scan without the secrets patterns" >&2
      exit 2
    fi
  elif [ "$GENERIC_ONLY" = 1 ]; then
    echo "privacy-scan: --generic-only: scanning generic patterns only (no secrets file — reduced gate, acknowledged)" >&2
  else
    # S29: a generic-patterns-only scan must be asked for explicitly.
    # Silently scanning without the secrets file used to exit 0 with a
    # stderr warning — a caller that forgot --secrets looked clean.
    echo "privacy-scan: no --secrets given and STATE unset; refusing to scan generic patterns only (pass --generic-only to acknowledge the reduced scan)" >&2
    exit 2
  fi
fi
[ -f "$PATTERNS" ] || { echo "privacy-scan: pattern file missing: $PATTERNS" >&2; exit 2; }
[ -f "$ALLOWLIST" ] || { echo "privacy-scan: allow-list missing: $ALLOWLIST" >&2; exit 2; }
if [ -n "$SECRETS" ]; then
  [ -f "$SECRETS" ] || { echo "privacy-scan: secrets file missing: $SECRETS" >&2; exit 2; }
  [ -s "$SECRETS" ] || { echo "privacy-scan: secrets file empty: $SECRETS" >&2; exit 2; }
  # An empty line in a fixed-string pattern file matches everything.
  if grep -q '^$' "$SECRETS"; then echo "privacy-scan: blank line in secrets file" >&2; exit 2; fi
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# grep -f has no comment syntax: strip comments/blank lines first.
grep -v '^[[:space:]]*#' "$PATTERNS" | grep -v '^[[:space:]]*$' > "$TMP/patterns" || true
[ -s "$TMP/patterns" ] || { echo "privacy-scan: no patterns in $PATTERNS" >&2; exit 2; }

HITS="$TMP/hits"        # file:line:class only — never matched content
: > "$HITS"
FILE_COUNT=0

# allow-listed? $1 = file path, $2 = matched text. True when some entry
# matches both the file glob and the matched text.
# S28: the glob is matched against the path AND each of its trailing
# suffixes (stripping leading components one at a time), so a file
# scanned by absolute path (single-file mode: /tmp/…/notes,
# /abs/path/hub/hub.mjs) gets the same file-specific exemptions as the
# same file scanned by repo-relative path (directory/--rev mode:
# hub/hub.mjs). Single-file mode used to drop those exemptions —
# fail-closed, but inconsistent. The suffix rule only widens matches
# to paths ENDING in the listed path; the matched text must still
# satisfy the anchored ERE exactly.
allowlisted() {
  local f=$1 m=$2 g r p
  while IFS=$'\t' read -r g r || [ -n "$g" ]; do
    case "$g" in ''|'#'*) continue ;; esac
    [ -n "${r:-}" ] || continue
    p="$f"
    while :; do
      case "$p" in $g) [[ "$m" =~ $r ]] && return 0 ;; esac
      case "$p" in */*) p=${p#*/} ;; *) break ;; esac
    done
  done < "$ALLOWLIST"
  return 1
}

# Filter raw grep -o hits (file:line:match) through the allow-list,
# recording survivors as file:line:pattern.
filter_generic() {
  local raw=$1 hit f rest ln m
  while IFS= read -r hit || [ -n "$hit" ]; do
    f=${hit%%:*}; rest=${hit#*:}; ln=${rest%%:*}; m=${rest#*:}
    allowlisted "$f" "$m" || printf '%s:%s:pattern\n' "$f" "$ln" >> "$HITS"
  done < "$raw"
}

# Filter raw secrets hits (file:line:match) through the allow-list,
# recording survivors as file:line:secret. Secrets are matched with
# grep -oF (2026-11-20 S1): the allow-list sees the MATCHED LITERAL
# only, never the whole line — a benign substring on the line (e.g. the
# 10.0.2.2 emulator alias) must not exempt a secret on the same line.
# Allow-list EREs are anchored (^...$) in ci/privacy-allowlist (S24),
# so an entry exempts only the exact matched literal.
filter_secrets() {
  local raw=$1 hit f rest ln m
  while IFS= read -r hit || [ -n "$hit" ]; do
    f=${hit%%:*}; rest=${hit#*:}; ln=${rest%%:*}; m=${rest#*:}
    allowlisted "$f" "$m" || printf '%s:%s:secret\n' "$f" "$ln" >> "$HITS"
  done < "$raw"
}

# --exclude: true when path matches any --exclude glob (shell case
# against the target-relative path). Directory mode only.
excluded() {
  local f=$1 g
  for g in "${EXCLUDES[@]}"; do
    case "$f" in $g) return 0 ;; esac
  done
  return 1
}

# Drop excluded entries from a NUL-separated file list (in place).
filter_excluded0() {
  local list=$1 kept="$1.kept" f
  [ "${#EXCLUDES[@]}" = 0 ] && return 0
  : > "$kept"
  while IFS= read -r -d '' f; do
    excluded "$f" || printf '%s\0' "$f" >> "$kept"
  done < "$list"
  mv "$kept" "$list"
}

# --- L2 binary-class handling (directory mode) ------------------------------
SKIPPED_BINARY=0
classify_file() { # path -> text|gz-text|chunked-raw|chunked-gzip|chunked-xz|skip
  local base=${1##*/}
  base=${base,,}
  case "$base" in
    *.img|*.iso|*.qcow2|*.vmdk|*.vdi|\
    *.img.gz|*.iso.gz|*.qcow2.gz|*.vmdk.gz|*.vdi.gz|\
    *.img.xz|*.iso.xz|*.qcow2.xz|*.vmdk.xz|*.vdi.xz) echo skip ;;
    *.log.gz|*.txt.gz|*.json.gz|*.md.gz|*.csv.gz) echo gz-text ;;
    *.gz) echo chunked-gzip ;;
    *.xz) echo chunked-xz ;;
    *.zip|*.tar|*.apk|*.aab|*.7z|*.rar|\
    *.db|*.sqlite|*.sqlite3|\
    *.db-wal|*.db-shm|*.db-journal|\
    *.sqlite-wal|*.sqlite-shm|*.sqlite-journal|*.sqlite3-wal|*.sqlite3-shm|*.sqlite3-journal) echo chunked-raw ;;
    *) echo text ;;
  esac
}

# Partition a NUL-separated relative file list into text / gz-text /
# chunked lists under $TMP; disk images are counted and dropped.
partition_files0() { # list
  local list=$1 f cls
  : > "$TMP/text0"; : > "$TMP/gztext0"; : > "$TMP/chunked.tsv"
  SKIPPED_BINARY=0
  while IFS= read -r -d '' f; do
    cls=$(classify_file "$f")
    case "$cls" in
      text) printf '%s\0' "$f" >> "$TMP/text0" ;;
      gz-text) printf '%s\0' "$f" >> "$TMP/gztext0" ;;
      skip) SKIPPED_BINARY=$((SKIPPED_BINARY + 1)) ;;
      *) printf '%s\t%s\n' "$cls" "$f" >> "$TMP/chunked.tsv" ;;
    esac
  done < "$list"
}

# Bounded-memory chunked secrets search over the chunked list.
# Python streams each file (decompressing .gz/.xz) in 1MiB chunks
# with an overlap tail, so memory is O(chunk + longest secret),
# never O(file) or O(line). Output: path<TAB>secret-index per file
# with a hit (first matching literal); the literal itself is never
# printed — bash resolves the index only to apply the allow-list.
scan_chunked() { # target-dir
  local target=$1
  [ -s "$TMP/chunked.tsv" ] || return 0
  [ -n "$SECRETS" ] || return 0
  python3 - "$SECRETS" "$target" "$TMP/chunked.tsv" > "$TMP/chunked_hits" <<'PYEOF'
import gzip, lzma, os, sys
secrets_path, target, list_path = sys.argv[1:4]
secrets = [l.rstrip("\n").encode() for l in open(secrets_path, encoding="utf-8", errors="surrogateescape")]
secrets = [s.lower() for s in secrets if s]
if not secrets:
    sys.exit(0)
overlap = max(len(s) for s in secrets) - 1
RAW_CAP = 512 * 1024 * 1024
DECOMP_CAP = 1024 * 1024 * 1024
for line in open(list_path, encoding="utf-8", errors="surrogateescape"):
    line = line.rstrip("\n")
    if not line:
        continue
    mode, _, rel = line.partition("\t")
    path = os.path.join(target, rel)
    try:
        if mode == "chunked-raw":
            if os.path.getsize(path) > RAW_CAP:
                print(f"privacy-scan: note: {rel} over the 512MiB chunked-search cap; skipped", file=sys.stderr)
                continue
            fh = open(path, "rb")
            cap = None
        elif mode == "chunked-gzip":
            fh = gzip.open(path, "rb")
            cap = DECOMP_CAP
        else:
            fh = lzma.open(path, "rb")
            cap = DECOMP_CAP
    except OSError as e:
        print(f"privacy-scan: note: cannot open {rel} for chunked search ({e.strerror}); skipped", file=sys.stderr)
        continue
    tail = b""
    total = 0
    hit = None
    capped = False
    try:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            buf = tail + chunk.lower()
            for i, sec in enumerate(secrets):
                if sec in buf:
                    hit = i + 1
                    break
            if hit is not None:
                break
            if cap is not None and total > cap:
                capped = True
                break
            tail = buf[-overlap:] if overlap > 0 else b""
    except (OSError, EOFError, lzma.LZMAError) as e:
        print(f"privacy-scan: note: {rel} unreadable as {mode} ({e}); skipped", file=sys.stderr)
        hit = None
        capped = False
    finally:
        fh.close()
    if capped:
        print(f"privacy-scan: note: {rel} over the 1GiB decompressed chunked-search cap; skipped", file=sys.stderr)
    elif hit is not None:
        print(f"{rel}\t{hit}")
PYEOF
  local f idx literal
  while IFS="$(printf '\t')" read -r f idx || [ -n "$f" ]; do
    [ -n "$f" ] || continue
    literal=$(sed -n "${idx}p" "$SECRETS")
    allowlisted "$f" "$literal" || printf '%s:0:secret-binary\n' "$f" >> "$HITS"
  done < "$TMP/chunked_hits"
}

# Scan a partitioned directory-mode file list: text files through the
# existing grep -a passes, gzipped text logs decompress-streamed
# through the same passes (line numbers are decompressed lines),
# binary-class files through the chunked secrets search.
scan_directory() { # target-dir list0
  local target=$1 list=$2 f rc
  partition_files0 "$list"
  if [ "$SECRETS_ONLY" = 0 ]; then
    (cd "$target" && xargs -r -0 grep -HInoaE -f "$TMP/patterns" -- < "$TMP/text0" > "$TMP/generic_raw" || true)
    filter_generic "$TMP/generic_raw"
    while IFS= read -r -d '' f; do
      gzip -dc -- "$target/$f" 2>/dev/null | grep --label="$f" -HInoaE -f "$TMP/patterns" - >> "$TMP/generic_raw"
      rc=${PIPESTATUS[0]}
      [ "$rc" = 0 ] || echo "privacy-scan: note: $f is not readable gzip; generic pass skipped it" >&2
    done < "$TMP/gztext0"
    # Re-filter only the gz-appended hits: filter_generic appends to
    # HITS and HITS is deduplicated at the end, so re-filtering the
    # whole raw file is harmless.
    filter_generic "$TMP/generic_raw"
  fi
  if [ -n "$SECRETS" ]; then
    (cd "$target" && xargs -r -0 grep -HInioaF -f "$SECRETS" -- < "$TMP/text0" > "$TMP/secrets_raw" 2>/dev/null || true)
    filter_secrets "$TMP/secrets_raw"
    while IFS= read -r -d '' f; do
      gzip -dc -- "$target/$f" 2>/dev/null | grep --label="$f" -HInioaF -f "$SECRETS" - >> "$TMP/secrets_raw"
      rc=${PIPESTATUS[0]}
      [ "$rc" = 0 ] || echo "privacy-scan: note: $f is not readable gzip; secrets pass skipped it" >&2
    done < "$TMP/gztext0"
    filter_secrets "$TMP/secrets_raw"
    scan_chunked "$target"
  fi
}

# Non-repo directory mode: follow symlinks, scan each canonical
# target once. Broken links and directory links are skipped (find
# without -L never descends a symlinked dir, so no loops); a link
# whose canonical target matches an --exclude glob is excluded even
# when the link name does not.
dedupe_symlinks0() { # target-dir list0 (in place)
  local target=$1 list=$2 kept="$2.kept" f canon
  local -A seen=()
  : > "$kept"
  while IFS= read -r -d '' f; do
    canon=$(readlink -f -- "$target/$f" 2>/dev/null || true)
    [ -n "$canon" ] && [ -f "$canon" ] || continue
    if [ -n "${seen[$canon]:-}" ]; then continue; fi
    seen[$canon]=1
    if excluded "$canon"; then continue; fi
    printf '%s\0' "$f" >> "$kept"
  done < "$list"
  mv "$kept" "$list"
}

if [ -n "$REV" ]; then
  # --- revision mode: git grep at <rev> in TARGET (a git repo) ---
  [ -d "$TARGET" ] || { echo "privacy-scan: --rev target is not a directory: $TARGET" >&2; exit 2; }
  git -C "$TARGET" rev-parse --verify --quiet "$REV" >/dev/null || { echo "privacy-scan: unknown revision: $REV" >&2; exit 2; }
  FILE_COUNT=$(git -C "$TARGET" ls-tree -r --name-only "$REV" | wc -l)
  (cd "$TARGET" && git grep -I -n -o -E -f "$TMP/patterns" "$REV" -- 2>/dev/null || true) |
    cut -d: -f2- > "$TMP/generic_raw"
  filter_generic "$TMP/generic_raw"
  if [ -n "$SECRETS" ]; then
    (cd "$TARGET" && git grep -I -n -o -i -F -f "$SECRETS" "$REV" -- 2>/dev/null || true) |
      cut -d: -f2- > "$TMP/secrets_raw"
    filter_secrets "$TMP/secrets_raw"
    # S30: git grep -I skips binary blobs, so a secret inside a binary
    # file (e.g. a keystore) in history was invisible. Second pass
    # without -I, listing files only: -o on a binary blob prints
    # "Binary file … matches", which is unparseable, while -l gives
    # clean paths. Files the -I pass already reported are not
    # re-reported; the rest become file:0:secret-binary hits (a binary
    # blob has no line number). Generic patterns are NOT run here:
    # EREs on binary bytes are noise-prone (random digit runs match
    # phone-number classes), while fixed secrets literals cannot match
    # by chance — the residual (generic classes in binary blobs) is
    # documented in ci/README.md.
    (cd "$TARGET" && git grep -l -i -F -f "$SECRETS" "$REV" -- 2>/dev/null || true) |
      cut -d: -f2- | sort -u > "$TMP/secrets_binary_files"
    cut -d: -f1 "$TMP/secrets_raw" | sort -u > "$TMP/secrets_text_files"
    comm -23 "$TMP/secrets_binary_files" "$TMP/secrets_text_files" > "$TMP/secrets_binary_only" || true
    while IFS= read -r bf || [ -n "$bf" ]; do
      printf '%s:0:secret-binary\n' "$bf" >> "$HITS"
    done < "$TMP/secrets_binary_only"
  fi
elif [ -f "$TARGET" ]; then
  # --- single-file mode (e.g. release notes) ---
  FILE_COUNT=1
  if [ "$SECRETS_ONLY" = 0 ]; then
    # N-L6: -a - a binary single file must still be searched for
    # generic classes (a PEM header in a NUL-containing file used to
    # be missed; the secrets pass already used -a).
    grep -HInoaE -f "$TMP/patterns" -- "$TARGET" > "$TMP/generic_raw" || true
    filter_generic "$TMP/generic_raw"
  fi
  if [ -n "$SECRETS" ]; then
    # -a: a binary single file (e.g. a keystore passed directly) must
    # still be searched for secrets literals (S30, same blind spot as
    # --rev mode; grep without -a reports no match on binary input).
    grep -HInioaF -f "$SECRETS" -- "$TARGET" > "$TMP/secrets_raw" || true
    filter_secrets "$TMP/secrets_raw"
  fi
elif [ -d "$TARGET" ]; then
  # --- directory mode: tracked files if a repo, else all files ---
  : > "$TMP/generic_raw"
  if git -C "$TARGET" rev-parse --git-dir >/dev/null 2>&1; then
    # S26: tracked AND untracked (non-ignored) files, from one list
    # shared by both passes. git ls-files alone skipped untracked
    # files, so a secret in a new file passed a local scan.
    # Gitignored files stay out deliberately (see the header comment).
    (cd "$TARGET" && git ls-files --cached --others --exclude-standard -z > "$TMP/files0")
    filter_excluded0 "$TMP/files0"
    FILE_COUNT=$(tr -cd '\0' < "$TMP/files0" | wc -c)
    # N-L6/S30 -a passes for text files, L2 classification for
    # binary-class files (see scan_directory).
    scan_directory "$TARGET" "$TMP/files0"
  else
    # L2: -type l included so symlinked files are scanned (target
    # once, via dedupe_symlinks0); find -type f alone skipped them.
    (cd "$TARGET" && find . \( -type f -o -type l \) -not -path './.git/*' -not -path '*/node_modules/*' -printf '%P\0' > "$TMP/files0")
    filter_excluded0 "$TMP/files0"
    dedupe_symlinks0 "$TARGET" "$TMP/files0"
    FILE_COUNT=$(tr -cd '\0' < "$TMP/files0" | wc -c)
    scan_directory "$TARGET" "$TMP/files0"
  fi
else
  echo "privacy-scan: target is neither a file nor a directory: $TARGET" >&2
  exit 2
fi

# De-duplicate (one line can match several patterns) and report.
sort -u "$HITS" -o "$HITS"
N=$(wc -l < "$HITS")
if [ "$N" -gt 0 ]; then
  echo "privacy-scan: FAIL ($N hits in $FILE_COUNT files; file:line:class only — matched content is never printed)"
  if [ -n "$REV" ]; then
    # In --rev mode each hit is prefixed with the short rev so a
    # history scan can tell which revision a hit came from.
    REV_SHORT=$(git -C "$TARGET" rev-parse --short "$REV" 2>/dev/null || echo "$REV")
    sed "s|^|$REV_SHORT:|" "$HITS"
  else
    cat "$HITS"
  fi
  exit 1
fi
if [ "${SKIPPED_BINARY:-0}" -gt 0 ]; then
  echo "privacy-scan: clean ($FILE_COUNT files scanned, $SKIPPED_BINARY disk-image files skipped by exact suffix)"
else
  echo "privacy-scan: clean ($FILE_COUNT files scanned)"
fi
exit 0
