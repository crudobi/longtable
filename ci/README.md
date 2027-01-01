# Longtable CI (on-box)

Automated tests + build on every commit to `main`. No hosted CI: the
pipeline runs on the project's own infrastructure, on the same machine
that hosts the emulator fleet it drives.

The skeleton — flock serialization, the stage runner, status/history
logging, systemd unit install, always-teardown — is the shared CI
lib at `ops/shared/ci/ci-lib.sh` (see its README);
`ci/run-pipeline.sh` holds the Longtable stages only, including its
own main loop (`lt_main_loop`): the shared lib's loop marks a commit
processed unconditionally after the run, which marked failed runs
processed (M2).

## How it triggers

- `longtable-ci.path` (systemd path unit) watches
  `.git/refs/heads/main`; any commit to `main` fires
  `longtable-ci.service` within seconds.
- `longtable-ci-tag.path` (systemd path unit, Wave 6C) watches
  `.git/refs/tags` and `.git/packed-refs`; any tag change fires
  `longtable-ci.service` within seconds. Tagging an
  already-processed commit re-runs the pipeline for the tag: the
  main loop (`lt_main_loop` in `ci/run-pipeline.sh`) records the
  sorted set of tags pointing at HEAD in
  `last-processed-tags` (one `name object-hash` line per tag, beside
  `last-processed`) and re-runs when that set is non-empty and
  differs from the recorded set. Recording the tag OBJECT hash (not
  just the name) means a tag replaced by a different object of the
  same name re-runs the pipeline, so the replacement is re-verified
  instead of silently never running. A tag deleted from HEAD does not
  re-trigger; a second tag added to the same commit does. The tag
  set is recorded only on a successful run, so a failed tagged
  run retries on the next trigger like a failed commit run.
  The loop also fetches `origin main --tags` before resolving the
  target (Wave 1 M17), so a tag pushed from another clone is seen
  without a manual fetch on the box; new commits still reach the
  checkout only by a local pull.
- `longtable-ci.timer` re-fires the service every 10 minutes as a
  fallback. The runner no-ops when `main` hasn't moved since the last
  processed commit, so the timer costs a few milliseconds when idle.
  The timer is also the backstop if a path unit ever misses a
  change — including a tag change.
- Manual run: `sudo systemctl start longtable-ci.service`
  (or just commit something).

## What a run does

`ci/run-pipeline.sh` (installed into the ops CI dir by
`ci/install-ci.sh`) builds the **committed
tree** in a pristine `git worktree` — a dirty developer checkout never
leaks into a build — and runs, in order:

1. `checkout` — worktree at the target commit
2. `secret-scan` — privacy gate: scans the pristine worktree for
   secrets, private addresses/paths, and PII with the HASH-PINNED
   scanner (`$STATE/scanner/`, H3 — never the worktree's own `ci/`
   copy). Generic pattern classes live in the pinned
   `privacy-patterns` (EREs, no real values); specific values live
   only in the ops-side `privacy-secrets` file (0600, read with
   `grep -f`). Benign matches are allow-listed in the pinned
   `privacy-allowlist` (file-glob + ERE, matched against the
   matched literal, anchored `^...$` — never the whole line). It
   also scans commit messages and tag annotations (M18/S25): the
   message scan covers every commit the release notes will quote
   (previous-tag..HEAD — a batch push can land several commits in
   one run, and scanning HEAD only would miss a secret in an
   intermediate subject), plus the HEAD tag annotation, all BEFORE
   any build or publish. Message hits already recorded in the ops
   history-scan baseline (`message_hits`) are known-benign and
   filtered out by exact (rev, line, class) match; anything else
   fails the run, and a missing/unreadable baseline filters nothing
   (fail closed). Fails closed: a missing scanner/pin, a missing
   secrets file, or any hit fails the run before anything builds.
3. `legacy-hub-digests` — (`ci/check-legacy-hub-digests.py`): re-derives
   the expected FNV-1a-64 digests of the pre-scrub legacy hub values
   from git history (`git show d725e40:src/hubs/hubs.ts`, the scrub
   parent) and compares them against the committed
   `LEGACY_HUB_HASHES` in `src/hubs/hubs.ts`. Prints digests/match
   booleans only, never the values. (The defensive
   `LEGACY_HUB_HASHES_V0` set was pinned the same way until it was
   removed after the v0.2.2 release — the fragment strings never
   shipped, so no device needs it.) Fails closed on any mismatch or an
   unavailable revision — this is the check whose absence let the
   440c8ac digests (which hash strings that never shipped) pass the
   bundle gate (review C1, 2026-11-15).
4. `version-guard` — versionCode monotonicity: versionCode is
   `git rev-list --count HEAD`, so it is monotonic by construction
   unless history is rewritten. Compares HEAD's count against the
   most recent reachable tag; fails if HEAD's count is lower (a
   rewrite would ship a versionCode below the last tagged release,
   which Play refuses). Skips cleanly when no tag is reachable yet.
   Records the count as `version_code` in status.json.
5. `tag-verify` — (Wave 6C) verifies every tag pointing at HEAD
   against the operator-pinned public key
   (`$STATE/tag-signing-key.pub`, see "Signed tags" below).
   Skips cleanly on untagged commits. Fails closed on an unsigned
   tag, a tag signed by any other key, or a tagged HEAD with no
   pinned key configured — before any build or publish.
6. `npm-ci` — `npm ci`
7. `typecheck` — `tsc --noEmit`
8. `lint` — `npm run lint`
9. `unit-tests` — `vitest run`
10. `appview-tests` — the hub AppView subpackage (`appview/`): `npm ci` +
   its own vitest suite (ingest filtering, verify-then-index rejection,
   FTS5 search, HTTP API + CORS). The service-dependent proofs
   (`e2e/proof-public.mjs`, `appview` e2e) run against the standing local
   testnet instead — they need live PLC/PDS/AppView processes and fixed
   ports, which a pristine-worktree stage cannot own.
11. `web-build` — `npm run build` (before `cap sync`, per the known gotcha)
12. `cap-sync` — `npx cap sync android`
13. `apk` — `gradlew assembleDebug` (JDK 21)
14. `fleet-provision` — `e2e/run-fleet.sh provision`: provisions +
   boots all three emulator AVDs from bare state if needed (AVD
   creation + fixture-CA trust, verified), ensures the support
   services (Appium, HTTPS fixture, signaling, TURN, ATProto testnet
   + seed, AppView, TLS proxies), and installs the new APK on every
   device.
15. `e2e-gate` — `e2e/run-e2e.sh <new apk>`
16. `migration-proof` — `e2e/proof-migration.mjs`: Phase 0 APK seeds a
   recipe, the new APK upgrades over it, data must survive. Runs on
   **every** commit — this is the test whose absence let the Phase 1
   storage swap orphan user data, and it does not get tiered away.
17. `proof-p2p`, `proof-friends`, `proof-public`, `proof-thirdparty`,
    `proof-importer`, `proof-localapi`, `proof-hubfail` — the
    multi-device oath proofs, one stage each via
    `e2e/run-fleet.sh run <proof>`, in dependency order, each with an
    app-data reset on its devices first. (`proof-thirdparty` consumes
    `proof-public`'s seeded accounts/mimic; `proof-hubfail` runs last
    because it rewrites the devices' hub configuration.)
18. `release-build` — rebuilds the web bundle hooks-off (no debug
    hooks, no dev TURN password), asserts the hook strings
    (`__ltFriends`/`__ltPublic`/`__ltSecrets`) and the rotated dev
    TURN password are absent from the bundle — the password check
    fails closed if `dev-turn-password` is missing (S27: a missing
    file used to silently skip the check) — and the literals from
    the shared ops-side `privacy-secrets` file are absent from all
    of `dist/` (not just `dist/assets`), asserts the CSP survives
    into the built `index.html` (`assert_csp`, L5), re-syncs and
    rebuilds the debug APK, and asserts the hooks are absent from
    the APK itself (`release_apk_hooks_clean`, L6). That artifact
    is what `publish` ships.
19. `proof-release-pairing` — (F1, 2026-12-31 review) exercises
    share-by-code pairing + live edit sync on the release-config APK
    `release-build` just built, fresh app data, built-in default hub
    present and untouched, real UI only (no debug hooks — asserted
    absent in-device). Every other proof runs the proof build, whose
    injected dev TURN password masked the credential-less default-hub
    TURN entry that killed every peer connection in release builds;
    this stage is the regression gate. Runs while the fleet is still
    up, before `signed-release`/`publish`, so a pairing failure
    blocks shipping. Deliberately not in `run-fleet.sh`'s `all`
    suite, which runs the proof build.
20. `signed-release` — builds `bundleRelease` + `assembleRelease`
    signed with the ops-dir upload keystore (`key.properties` beside
    the keystore, never in the repo), then verifies: `apksigner
    verify`, a signer pin (the release APK's signer-certificate
    SHA-256 digest must equal the pinned upload-key fingerprint in
    `run-pipeline.sh` — a build signed by any other key fails the run
    closed), `bundletool dump manifest` (package + git-derived
    versionCode/versionName), and `aapt2 dump badging` of the release
    APK, plus a privacy-secrets scan of the extracted AAB/APK.
    Keystore backup + recovery: `docs/keystore-recovery.md`.
    Runs ONLY when HEAD carries an exact git tag and SKIPS
    cleanly (recorded as `signed_release: "skipped"`) on untagged
    commits — the A3 fail-closed rule (release builds refuse untagged
    or dirty HEADs) is never relaxed. The tag must be a SIGNED tag
    (`git tag -s`); the `tag-verify` stage already checked its
    signature against the pinned operator key before any build ran.
    Tag a commit (e.g. `v0.1.0`) and push commit + tag together to
    cut a signed release — or tag an already-processed commit, which
    the tag path unit re-runs for the tag (see "Tagging a release").
21. `publish` — copies the debug APK to the published location in the
    builds dir (`longtable-debug.apk`); when the signed-release stage
    published, also copies `longtable-release.aab` +
    `longtable-release.apk` (+ `longtable-release-mapping.txt` when
    produced — currently not, `minifyEnabled false`) with `.sha256`
    sidecars. Copies are atomic (`.tmp` + rename).
22. `github-release` — creates a GitHub Release for the tag (A5)
    with the signed `longtable-release.aab` +
    `longtable-release.apk` and their `.sha256` sidecars,
    changelog from `git log` since the previous tag. The generated
    release notes are scanned with the pinned scanner before
    `gh release create` (defense in depth: the `secret-scan` stage
    already scanned the commit subjects before any build). Notes hits
    on lines quoting a commit whose message hit is already in the
    history-scan baseline are filtered out by exact (rev, line, class)
    match — without this the next tagged run would fail here on the
    known e99e089 residue (its subject names the dev-box hostname and
    is quoted in every notes range since v0.2.2); a hit on any other
    line fails the stage. Runs ONLY
    when the signed-release stage published this run and SKIPS
    cleanly (recorded as `github_release: "skipped"`) on
    untagged commits — same gate as signed-release. If a release for
    the tag already exists AND its assets are byte-identical to this
    run's published artifacts (sha256 against the local files and
    both sidecars), the stage SKIPS with `github_release:
    "published"` instead of failing — that is the retry path after a
    `post-publish-verify` failure or a kill between publish and
    recording (Wave 1 H7). If the existing release's assets DIFFER,
    the stage fails closed; never overwrites or deletes one.
23. `post-publish-verify` — re-downloads the GitHub Release assets
    (`gh release download`, retried 3x) and checks each downloaded
    file against its downloaded `.sha256` sidecar AND against the
    local published file. Runs ONLY when this run published a GitHub
    release; skips cleanly otherwise. A mismatch fails the stage —
    the release is already public at that point, so the failure is
    recorded in status.json for the operator, not absorbed.

## Tagging a release

Cut a release by tagging the commit with a SIGNED tag and pushing
commit + tag together:

```bash
git tag -s v0.2.3 -m "Longtable v0.2.3"   # signed; see "Signed tags"
git push origin main v0.2.3
```

Tagging an already-processed commit works too — that was the Wave 6C
fix. Previously the pipeline only re-ran when HEAD moved, so a tag
on an already-processed commit never triggered a release and the
only recourse was an undocumented manual `last-processed` reset
(the v0.2.2 precedent). Now `longtable-ci-tag.path` fires the
service when the tag appears and `lt_main_loop` re-runs the
pipeline for the new HEAD tag set; the `tag-verify` stage checks
the signature first, then `signed-release` / `github-release` /
`post-publish-verify` run as usual.

Manual reset (sanctioned fallback, only if the tag watch ever
misses a tag): reset `last-processed` to the parent of HEAD so the
next trigger re-runs HEAD, then start the service (or wait for the
next 10-minute timer tick). Do NOT touch `last-processed-tags` —
the re-run records the tag set on success. `<repo>` is the Longtable
checkout, `<host root>/ops/longtable-ci` is the ops CI state dir;
the exact commands with real paths live in the ops-side copy kept
with the CI state (`tagging-ops.md`).

```bash
git -C <repo> rev-parse HEAD^ > <host root>/ops/longtable-ci/last-processed
sudo systemctl start longtable-ci.service
```

After this change is installed, if HEAD already carries a tag whose
release was cut by the old manual procedure, seed the tag state so
the next tick does not re-run (and skip at `github-release` if the
existing release's assets match this run's, or fail there if they
differ):

```bash
git -C <repo> tag --points-at HEAD | sort | while read -r t; do echo "$t $(git -C <repo> rev-parse "$t")"; done > <host root>/ops/longtable-ci/last-processed-tags
```

## Signed tags

Releases require SIGNED tags. The `tag-verify` stage checks every
tag pointing at HEAD against the operator-pinned public key in the
ops CI dir (`$STATE/tag-signing-key.pub`, never in the repo): the
key is imported into a throwaway GNUPGHOME, the fingerprints of its
signing-capable keys (primary + any signing subkeys) are derived
from the key itself, and `git verify-tag --raw` must report
`VALIDSIG` for one of those fingerprints. Unsigned tags, tags
signed by any other key, and tagged HEADs with no pinned key all
fail the run before any build or publish. One tag per commit: more
than one tag pointing at HEAD fails the run (Wave 1 L10) — a release
is cut for exactly one tag, never silently for only the
first-created. A repeated tag-verify failure is distinguishable in
the run record: `failed_stage: "tag-verify"` in status.json /
history.jsonl, plus a `tag-verify: FAILED class=<class> tag=<tag>`
line in the run log (Wave 1 L11) — e.g. `grep '"failed_stage":
"tag-verify"' <host root>/ops/longtable-ci/history.jsonl` lists the
runs that died there (a stray/unsigned tag on HEAD wedges the
pipeline this way until the tag is removed; there is no alerting
beyond the run record). Tags v0.1.0–v0.2.2 were
annotated but unsigned; they point at old commits, so they do not
trip the gate — but no future release can be cut from an unsigned
tag.

The operator key was created 2026-11-21 (ed25519, signing-only,
expires 2028-11-21, no passphrase — the key lives in the operator's
keyring on the build box and signing is done by the operator there;
the pipeline only verifies). Fingerprint:
`2C9EBBBCE1F075CAB42F25C671A715B20FF6D12C`. The public key is pinned
at `$STATE/tag-signing-key.pub`; the secret key is backed up in the
vault (KeePass entry "Longtable tag-signing key"). Future tags MUST
be signed with this key:

```bash
git config --global user.signingkey 2C9EBBBCE1F075CAB42F25C671A715B20FF6D12C   # already set on the build box
git tag -s v0.2.3 -m "Longtable v0.2.3"   # sign with the pinned key
git verify-tag v0.2.3                      # sanity check before pushing
```

Rotating the key means replacing `tag-signing-key.pub` with the new
public key (old tags stay verifiable in git history; only HEAD tags
are checked per run). No passphrase is an accepted residual (Wave 8, sec L-NEW-9): the
pipeline only verifies signatures — the operator signs interactively
on the build box — and a passphrase would leave a secret the operator
does not hold. The key expires 2028-11-21; rotation is replacing the
pinned public key, as above. The proof harness
`ci/test-tag-trigger.sh` covers the verifier with throwaway test
keys: pass on a pinned-key signature, fail-closed on unsigned,
wrong-key, lightweight, and missing-key cases, plus multiple-tags,
mktemp-failure, and subkey-signature cases, the tag-object-hash
re-run, and the github-release idempotent skip/mismatch (stubbed
`gh`).

## Branch protection (sec M-NEW-6)

The live branch protection on `main` is accident-prevention only,
not a review control — say so plainly, because the pipeline's own
gates are what stand between a bad commit and a release:

- One approval is required, but `enforce_admins` is false and the
  repository owner pushes directly to `main`, so the approval is not
  enforced on the only account that lands changes.
- No required status checks and no required signatures are configured
  on the branch itself; the equivalent checks live in the pipeline
  (`secret-scan`, `tag-verify`, typecheck, lint, unit + AppView
  tests, the e2e proofs), which runs on every commit to `main` and
  fails closed.

What the protection does buy: no force-push and no branch deletion
by accident. A pull-request workflow with `enforce_admins=true`
would make the approval real, but that is a workflow decision for
the user (a second reviewer, or the owner reviewing their own
work) — it is not adopted here, and this section must not be read
as claiming the approval gate holds.

## Hash-pinned scanner (H3)

The pipeline never executes the scanner from the worktree it is
judging: a commit could neuter its own gate. Instead both the
per-commit secret-scan stage and the nightly history scan run the
scanner from `$STATE/scanner/`, installed by hand with
`ci/pin-scanner.sh` from a reviewed rev (`git show <rev>:ci/<file>`)
and verified against a `sha256sums` manifest before every use. A
missing pin or a hash mismatch fails the run closed.

- **Pin:** `ci/pin-scanner.sh [--repo DIR] [--state DIR] [--rev REV]`
  (defaults: current repo, `$STATE`, `HEAD`). Review the scanner
  diff first — the pin records the rev in `pinned-from.txt`.
- **Re-pin** after any change to `ci/privacy-scan.sh`,
  `ci/privacy-patterns`, or `ci/privacy-allowlist`, and after every
  merge that touches them: the merge worker verifies the pin against
  the merged scanner (hash check) and re-pins if it differs.
- **Freshness gate (N-F, Wave 6):** the pipeline's `scanner-fresh`
  stage runs right after `checkout` and before `secret-scan`: it
  compares the three pinned files byte for byte against the
  worktree's `ci/` copies and FAILS the run when the pin lags, so a
  scanner change that was never re-pinned can no longer silently
  run the stale gate. The stage names the re-pin command in its
  failure message (`ci/pin-scanner.sh --rev <hash>`, operator, by
  hand, after reviewing the scanner diff).
- The repo's `ci/` copy is only the source the operator pins FROM;
  it is never executed by the pipeline.

Scanner modes (Wave 5D): repo mode scans tracked AND untracked
non-ignored files (`git ls-files --cached --others
--exclude-standard`) — gitignored files are deliberately excluded
(they are build outputs and local secret-adjacent files: `dist/`,
`*.jks`, `.env`, `turn-password.txt`; built/published artifacts are
covered by the artifact gates instead). Single-file mode matches
file-specific allowlist entries by suffix, so an absolute target
path gets the same exemptions as a repo-relative one. A scan
without `--secrets` and without `STATE` set exits 2 (fail closed)
unless `--generic-only` is passed explicitly — a generic-patterns-only
scan is a deliberate, acknowledged reduction, not a silent default.

Two more options (Wave 6): `--secrets-only` skips the generic-pattern
pass (secrets literals only), and `--exclude GLOB` (repeatable) drops
directory-mode files whose target-relative path matches the shell
glob, from both passes — write the glob to match at any depth
(`*turnserver.conf`, `*pds-data/*`); a glob starting `*/` only
matches files below a directory. Both exist for the ops-dir pass
below; `--exclude` applies in directory mode only, and `--rev` mode
scans the whole tree. Generic greps use `-a` (N-L6): a binary file
used to be skipped by the generic pass even when it held a PEM
header after NUL bytes. Directory mode classifies binary-class
files by exact suffix (L2): disk images skipped, gzipped text logs
decompress-streamed, archives/databases chunked-searched for
secrets literals only — see the scanner header.

## Drift check + shared-lib pin (Sec L21)

The installed pipeline must track the repo: a stale installed copy
silently runs old gates (the pre-H3 installed copy ran the worktree
scanner, skipped message scans, and used the shared lib's main loop
that marked failed runs processed). `run-pipeline.sh` and
`history-scan.sh` therefore compare the installed copy against
`$REPO/ci/` (`cmp -s`) at run start — before the lock is taken —
and fail closed on drift; the operator re-runs `ci/install-ci.sh`
after any `ci/` change, before the next run can go green.

The shared CI lib (`ops/shared/ci/ci-lib.sh`) is likewise pinned:
`ci/ci-lib.sha256` holds its SHA-256, and both `run-pipeline.sh`
and `install-ci.sh` verify the hash BEFORE sourcing the lib. Update
the pin ONLY when the shared lib changes deliberately: review the
lib diff, recompute the hash, commit the new pin. A stale pin blocks
every run until updated.

## Ops-side files the pipeline reads

Two files in the ops CI dir (`<host root>/ops/longtable-ci/`) hold
values that must never appear in the repo; the pipeline reads them
with `grep -f`, so they never appear on a command line or in a log:

- `dev-turn-password` -- the rotated dev TURN password. The
  `release-build` stage asserts it is absent from the web bundle.
- `privacy-secrets` -- one literal per line, no blank lines (an
  empty pattern matches everything): the specific values every
  privacy gate checks for -- dev-box hostname, burned TURN
  credential, testnet password, internal paths, the dev TURN
  password (M21), and the CI-upload keystore passwords
  (`storePassword` + `keyPassword` from `key.properties`, M21).
  The `secret-scan` stage and the release-notes scan check the
  worktree, history, and notes against it; the `release-build`
  stage asserts none of them appears in the web bundle (`dist/`
  as a whole), and `signed-release` asserts the same for the
  extracted release AAB/APK. A missing or empty file fails the
  run closed -- no gate can run without its patterns, and nothing
  ships unverified.

Both files are mode `0600`, created once by the operator, and
are NOT managed by `ci/install-ci.sh` (install only copies
`run-pipeline.sh` and the units). If `privacy-secrets` is ever
lost, re-derive it: the hostname and burned credential from the
fragment-assembled `LEGACY_*` constants in git history (they
survive in the public history by design of the Oct-15 scrub): the
hostname is the legacy hub id minus its `-dev` suffix, the
credential is the legacy TURN credential value. The testnet
password is in the pre-rewrite backup bundle
`ops/longtable-history-backup-20261015.bundle` (box-only, never
pushed). The three internal paths are generic literals, described
here by role, not by value: the muscle store root, the operator's
home directory, and the sandbox home directory. The first two are
also in the backup bundle; the third is a defensive tripwire that
was never in the repo. The dev TURN password re-derives from
`dev-turn-password` in the same ops dir; the keystore passwords
from `key.properties` there. After rotating any of them, re-run
the append script so the new value is covered (an old value stays
in the file until the operator removes it — a leaked old value
must stay scannable).

A run stops at the first failed stage and **does not publish**. Runs are
serialized with `flock` (the emulator is a shared resource); if commits
land during a run, the runner loops and processes the new HEAD when it
finishes. The e2e harness itself runs from the repo checkout (it is box
infrastructure that derives its own paths); the artifact under test is always
the worktree-built APK.

Everything runs on every commit — no fast/full tiering. Duration is
dominated by the emulator stages (fleet provision + the proof suite);
see `history.jsonl` for measured per-stage timings.

After the stage chain — pass or fail — the runner stops the emulator
fleet (recorded as a `fleet-teardown` entry in the run's stage list; a
teardown failure is reported there but does not change the publish
outcome, which the test stages have already decided). The fleet stages
drive `e2e/run-fleet.sh` under the same flock the runner itself holds,
so a CI run and a manual fleet run can never overlap.

## Status and logs

All under the ops CI dir (`<host root>/ops/longtable-ci/`):

- `status.json` — the latest run: commit, result, per-stage results and
  durations, whether it published, the published APK md5, the signed
  AAB / release APK md5s and `signed_release` state (`none` /
  `skipped` / `published`), plus `github_release` state (`none` /
  `skipped` / `published`) and the `version_code` recorded by the
  version-guard stage, log path.
- `history.jsonl` — one JSON line per run, append-only.
- `last-processed` — the last successfully processed commit; beside
  it, `last-processed-tags` (Wave 6C; object hashes Wave 1) — the
  sorted tags pointing at that commit when it was processed, one
  `name object-hash` line per tag.
- `tag-signing-key.pub` — the operator-pinned tag-signing public key
  (Wave 6C; see "Signed tags"). Pinned 2026-11-21.
- `history-scan.json` — the latest nightly all-history scan (see
  above); `history-scan-baseline.json` — the recorded known-hit set
  it compares against.
- `logs/<timestamp>-<short-hash>.log` — full output of one run.
- `work/wt` — the build worktree. Removed after a green run; **kept
  after a red run** for inspection (wiped by the next run).

A red pipeline is therefore obvious: `status.json` shows
`"result": "failed"` and `"failed_stage"`, the published APK is
untouched, and `journalctl -u longtable-ci.service` shows the run line.

Manual development is unchanged: `npm test`, `npm run build`,
`e2e/run-e2e.sh` etc. all work by hand exactly as before.

## Nightly history scan

The per-commit `secret-scan` stage only sees HEAD, so a secret
committed and reverted before HEAD would never trip it -- but the
reverted commit is still public on GitHub. `ci/history-scan.sh`
closes that case: every night at 03:17
(`longtable-history-scan.timer`, installed by `ci/install-ci.sh`)
it fetches origin into a mirror under `ops/longtable-ci/work/` and
scans every rev in `git rev-list --all` with the hash-pinned
scanner (`$STATE/scanner/`, H3 — never the repo's own `ci/` copy),
plus every commit message and tag annotation (M18). The tree scan
runs the fixed-literal secrets pass over binary blobs too
(`git grep -l -F`, no `-I`): a secret literal embedded in a binary
file is reported as `file:0:secret-binary`. Generic ERE patterns are
NOT run on binary blobs — they are noise-prone on binary bytes, and
a fixed secrets literal cannot match by chance — so a binary blob
could still hide a generic-pattern-shaped value (a private-key
header, a token prefix); that residual is accepted and documented
here, not silently assumed away.

The published history still contains pre-scrub residue (internal
paths in revs before the Oct-15 rewrite) that the rewrite did not
remove, so the scan compares against a recorded baseline
(`ops/longtable-ci/history-scan-baseline.json`, established on the
first run) and fails only on NEW hits. Status is recorded in
`ops/longtable-ci/history-scan.json` (`result`: `baseline-established`
/ `known` / `dirty`, plus `revs_scanned`, `hits`, `message_hits`,
`new_hits`, `new_message_hits`, and the per-run log path); a `dirty`
result means a new hit needs human review. The pinned scanner is
the backstop against a commit that neuters the scanner in the
worktree — the scan never executes the repo's own `ci/` copy.

### Ops-dir scan (sec D3, Wave 6)

The nightly run also scans the ops dir itself (`$STATE/..`), because
the D3 leak was three stale TURN logs at 0644 in the ops dir —
outside every repo/history gate. The three logs were deleted
2026-11-28 (the only consumer of their literal was the logs
themselves); the scan stops the next one.

A full `--secrets` scan of the ops dir returns 10,760 hits in 1,714
files (measured 2026-11-28), dominated by internal-path echoes in
run logs — so a blanket generic gate over the ops dir cannot pass.
The ops pass is therefore credential-literals only, plus a mode
audit of the secret holders:

- **Credential literals:** lines 2, 3, 7, 8 of `privacy-secrets`
  (burned TURN credential, testnet password, dev TURN password,
  keystore password), derived at runtime and length-checked
  (19/24/48/48) so a reordered secrets file, or a rotated
  credential, fails closed (exit 2) instead of silently scanning
  the wrong lines. Update `OPS_CRED_LENS` in `ci/history-scan.sh`
  when a credential rotates. Lines 1, 4, 5, 6 (hostname + internal
  paths) are NOT credentials; the repo/history gates remain the
  publication boundary for them.
- **Excluded from the scan:** the documented 0600 holders, which
  legitimately contain the literals (`turnserver.conf`,
  `dev-turn-password`, `ci.env`, `key.properties`,
  `privacy-secrets`, `upload-keystore.jks`, `accounts.json`), and
  `pds-data/` (PDS repo data — keys by design, not a config/log
  surface). Anything else holding a credential literal makes the
  run dirty.
  Also excluded, by user decision 2026-11-28 (1a):
  `longtable-history-backup-20261015.bundle` (pre-scrub backup,
  box-only) and `history-scan-mirror/` (the scan's own git mirror) —
  the file-level ops scan must never read either. The mirror still
  serves as the git repo for the --rev history pass.
  Also excluded, by user decision 2026-11-29 (L3 rotation cluster):
  `longtable-ci/work/wt/` (CI build worktrees — proof-build outputs;
  the debug bundle inlines the dev TURN credential at build time, so
  a kept-after-red worktree would re-dirty the pass on every run.
  The release gates remain the boundary for shipped artifacts.)
  Binary-class files (user decision 2026-12-02, tightened L2
  2026-12-31): `grep -a` treats a newline-less binary as one giant
  line, so the 39G `sda2.img` drove the scan to ~37-39G RSS and past
  the 60-min timeout on 2026-12-02. The scanner now classifies by
  exact suffix itself instead of `--exclude` globs (the old `*.img*`
  also excluded `notes.img.txt` and `*.img/` directories, `*.gz` hid
  credentials in rotated text logs, and `*.zip`/`*.tar`/`*.apk`/
  `*.aab` still went through `grep -a`): disk images
  (`.img`/`.iso`/`.qcow2`/`.vmdk`/`.vdi`) are skipped, gzipped text
  logs (`.log.gz` etc.) are decompress-streamed and scanned,
  archives/databases get a bounded-memory chunked secrets search
  (512MiB raw / 1GiB decompressed cap per file, over-cap skipped
  with a note), and symlinked files are followed with each target
  scanned once. See the `ci/privacy-scan.sh` header; fixture proof
  in `ci/test-privacy-scan.sh`.
- **Mode audit:** every holder present must be 0600; a holder with
  wider mode is dirty (the D3 logs were 0644). A missing holder is
  logged and skipped, not a leak.
- **Result:** recorded in `history-scan.json` as `ops_result`
  (`clean`/`dirty`), `ops_hits` (file:line:class only, never
  values), `ops_hit_count`, `ops_mode_bad`. A dirty ops pass sets
  `result` to `ops-dirty` (exit 1) when the history comparison is
  otherwise clean — and it also blocks a fresh baseline from
  blessing a dirty ops dir. The ops pass has no baseline: the ops
  dir has no known-good state to compare against.
- **Residual:** the pass can only scan files readable by the CI
  user; root-owned subtrees under the ops dir (e.g. a rootfs image)
  are out of reach and silently skipped by `find`, exactly as the
  scanner's non-repo mode has always behaved.

Done 2026-11-28 (Wave 6 resume re-seed): the operator updated
`privacy-secrets` line 3 with the post-reseed seed password (24
chars) and `OPS_CRED_LENS` to 19/24/48/48; the gate now covers the
current testnet password.

## Install / update / disable

```bash
ci/install-ci.sh          # installs units + runner; re-run after editing ci/
                          # (also installs longtable-ci-tag.path; see "Tagging a release"
                          # for the one-time tag-state seeding if HEAD already carries
                          # a released tag)
sudo systemctl disable --now longtable-ci.path longtable-ci-tag.path longtable-ci.timer   # disable
sudo systemctl enable --now longtable-ci.path longtable-ci-tag.path longtable-ci.timer    # re-enable
```
