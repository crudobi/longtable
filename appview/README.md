# Longtable Hub AppView

The discovery hub for public Longtable recipes. It ingests public recipes
from the local ATProto PDS, **verifies them cryptographically before
indexing — repo-commit signature AND per-recipe device signature —**
and serves a small search API over a local SQLite index.

```
PDS firehose ──(filtered #commit events)──▶ reconcile(did)
                                                │
PLC directory ── DID doc (signing key) ──▶ verifyRepoCar(CAR, did, key)
                                                │  signature-valid repo state only
                                                ▼
                                      SQLite index + FTS5 ──▶ HTTP search API
```

## Ingest choice + filtering principle

We subscribe **directly to the PDS's own repo firehose**
(`com.atproto.sync.subscribeRepos` at `ws://<pds>/xrpc/com.atproto.sync.subscribeRepos`)
instead of running a Jetstream instance against a relay. On this local
testnet there is no relay in the path, and the PDS is the authoritative
source for its repos; Jetstream would add a second service, a second
subscription protocol, and a *pre-filtered, record-content-trusting* feed —
exactly the trust we do not want. Consuming the raw firehose keeps the
filtering decision here, in the consumer.

Filtering follows the **wantedCollections principle, applied at the
consumer**: for each `#commit` frame we inspect only its ops. Unless at
least one op path starts with `kitchen.longtable.recipe/` or
`kitchen.longtable.pubkey/`, the event is ignored entirely — no fetch, no
reconcile, no index write. Frames are decoded with `cborDecodeMulti` from
`@atproto/common` (a firehose frame is two concatenated CBOR objects:
header + body). A matching op triggers `reconcileRepo(did)` for the
commit's repo DID; reconciles are serialized through an internal queue and
the socket reconnects automatically after a drop.

## Verification model (verify-then-index)

`verify.mjs` is the only production path from the network to the index:

1. Resolve the author's DID document from the PLC directory
   (`GET $PLC_URL/<did>`) and extract the `#atproto` verification method's
   `publicKeyMultibase` as a `did:key` (`getSigningDidKey` from
   `@atproto/common`). Note: this testnet's PLC emits the legacy
   `EcdsaSecp256k1VerificationKey2019` shape — `publicKeyMultibase` is
   base58btc of the *raw* public key, with no multicodec prefix, which
   `@atproto/crypto` rejects as-is. `extractSigningDidKey` therefore
   re-wraps raw key bytes into a standard `did:key` using
   `formatDidKey`/`parseDidKey` from `@atproto/crypto` (format
   normalization only — the signature check itself is step 3, unchanged;
   a wrong normalization fails verification and indexes nothing).
2. Fetch the author's **full repo CAR** from the PDS
   (`GET $PDS_URL/xrpc/com.atproto.sync.getRepo?did=<did>`).
3. Verify it with **`verifyRepoCar(carBytes, did, signingKey)`** from
   `@atproto/repo`. That loads the commit, checks `commit.did === did`,
   verifies the commit signature against the DID-doc key via
   `@atproto/crypto`'s `verifySignature`, and walks the MST (diff against
   empty, all leaves required present). It returns the verified *creates*:
   the exact set of (collection, rkey, CID) that the signed repo state
   contains.
4. Read record bodies from the **same CAR** (walk the verified commit's
   MST: `MST.load` + `reachableLeaves()` + `getAndParseRecord` from
   `@atproto/repo`) and require every record's CID to be in the verified
   creates set before it can be diffed into the index.
5. Verify every recipe's **device signature** (`device-signature.mjs`,
   the same scheme as `src/public/publish.ts` and the independent
   verifier in `scripts/verify-public` — same canonical BLAKE2b-256 hash,
   same `longtable-pubkey:v1` / `longtable-recipe:v2` messages (v1 recipe
   messages still accepted as the legacy form), same
   libsodium Ed25519 `verifyDetached`): load ALL of the author's
   `kitchen.longtable.pubkey` bindings from the same verified CAR — one
   record per device at its per-device rkey
   (`dev-` + first 32 hex of BLAKE2b-256 of the deviceDid; the legacy
   single-slot rkey `self` counts as one device's binding, so existing
   published recipes keep verifying) — check each binding signature and
   that each binding's `devicePublicKey` is exactly the key for its
   `deviceDid`, then check each recipe's `deviceSignature` verifies
   against ITS OWN device's bound key over the recomputed canonical
   hash of the record as served. Records failing any check are dropped
   and counted (`rejected` + `signatureRejected`), never indexed.

Reconcile then diffs: upsert verified recipes present in the repo state,
delete indexed recipes for that DID that are no longer in it — including
recipes whose device's binding was deleted or stopped verifying
(deleting a device's binding is that device's revocation; publishing
from a new device only ADDS a binding and never drops another device's
recipes — H-N1). Stats keep
`{indexed, rejected, signatureRejected, validationRejected, budgetExceeded, sweepSkipped, mediaPurged, lastReconcileAt}`; any
verification failure increments `rejected` and indexes nothing.

Before any signature is checked, each recipe record must also pass
lexicon validation (Int M1): `$type` must be exactly
`kitchen.longtable.recipe`, the lexicon-required fields (`name`,
`ingredients`, `instructions`, `createdAt`, `longtableId`) must be
present with the right types, and every field must be within its
lexicon cap (name ≤ 300 chars, description ≤ 3000, ingredients ≤ 100
× 1000 chars, instructions ≤ 200 × 5000 chars, prep/cook minutes
integers 0–10080, yield ≤ 100, tags ≤ 20 × 64, images ≤ 10, device
signature ≤ 256 chars). A record outside the lexicon is rejected,
counted (`validationRejected`) and never indexed — the old
coerce-anything behavior (`recordToRow` never rejecting) is gone.
The repo rkey must also be the record's own `longtableId` (S16): the
device signature binds `longtableId`, not the rkey, and the client
publishes `rkey === longtableId` (`recipe.id` in both) — without the
assert, one signed record could be indexed under any number of
rkeys. A record whose rkey differs is rejected the same way.

One huge repo cannot head-of-line-block the shared queue (S15):
a reconcile stops after 5000 records or 30 s (`MAX_RECONCILE_RECORDS`
/ `MAX_RECONCILE_MS` in `ingest.mjs`, overridable per ingestor) and
leaves the rest for the next periodic sweep. The sweep-delete on a
stopped-early pass runs over the pass's verified interval only —
records after the resume cursor up to the last handled rkey — because
`seen` is incomplete and a full sweep would delete rows the budget
never examined (the L15 failure: 4 live rows). When the budget trips
before any record is handled the interval is empty and the sweep is
skipped entirely (`budgetExceeded: true` in the result, counted in
stats).

Two exceptions to the sweep, both fail-closed the other way. First, NO
*verified* pubkey binding — none present (`missing-binding`), or every
binding record present-but-invalid (corrupt/rotated key, bad binding
signature, key mismatch) — is ambiguous: a binding commit may not have
arrived yet, the CAR may be partial, or a rotation may be in flight.
Reconcile rejects the DID's new records but SKIPS the sweep-delete and
keeps previously-verified rows (and their media) until they are
re-verified (N1 / M-N5; the present-but-invalid half is M4 of the
2026-12-31 review — it used to purge the author's whole indexed
presence). A recipe whose device has no binding while OTHER devices
are bound is different: that device specifically is unbound (its
binding was deleted or never existed), so its records are rejected
and their rows ARE swept. A verified-EMPTY repo state (no binding and
no recipe records) is the author's deletion, so its sweep runs too. Second, reconcile fires on
firehose events only by default,
which never heals a dormant author — so a **startup reconcile** plus an
**hourly periodic sweep** (`reconcileAllDids`, interval
`APPVIEW_RECONCILE_INTERVAL_MS`, default 3600000) re-verifies every
distinct DID in the index through the same serialized queue. The sweep
is the healing path for a missing binding that later appears and for
pre-C2 rows (S2, below). The live firehose itself resumes, too: every
commit carries a sequence number, and the AppView persists the last
seen one in `firehose-cursor.json` next to the index DB (H3; override
with `APPVIEW_FIREHOSE_CURSOR`), subscribing with `?cursor=` on
restart instead of re-scanning from scratch. A cursor the PDS
rejects (connection dies immediately having received nothing) is
dropped once and the AppView reconnects without it, instead of
reconnect-looping. A cursor the PDS rejects as *ahead* of its
sequencer (`FutureCursor` error frame) is classified before
reconnecting: if the cursor's recorded endpoint differs from the
current PDS, or an indexed DID is still present on the PDS
(`listRepos`), or the probe fails, the cursor is kept and the loop
continues loudly — only a confirmed PDS history restart (reseed:
no indexed DID left on the PDS) auto-resets, backing the cursor
file up and deleting it exactly as the manual workaround does. The
endpoint check is never erased by a save: while the stored endpoint
differs from the current PDS and no commit frame has proven the
current endpoint accepted the cursor, saves preserve the stored
endpoint (M2, 2026-12-31 review). A confirmed reseed auto-reset also
re-arms after a fresh cursor is established, so a second reseed in
the same process resets again instead of wedging (M3). The
firehose sequence is a database counter, not a timestamp, so clock
skew cannot cause a FutureCursor error. The sweep only revisits
DIDs already in the index; the cursor resumes the live feed.

### What a hostile hub / ingest source can and cannot do

- **Cannot forge authorship.** Authorship is the repo a record was verified
  in, never a field inside the record. A record claiming someone else's DID
  in its content is indexed (if at all) under the DID whose signed repo
  actually contains it.
- **Cannot inject a record.** A firehose frame, a hub, or a direct
  `ingestClaim()` call only ever *triggers a reconcile*. The bytes that get
  indexed come from the PDS CAR after signature verification, and each
  record's CID must match the signed MST. `ingestClaim({did, collection,
  rkey, record})` computes the claimed record's CID with `cidForRecord`
  from `@atproto/repo` and indexes only if that exact CID is present in the
  verified repo state; otherwise `rejected` increments.
- **Cannot forge or alter recipe content.** The repo-commit signature is
  produced by the PDS, which holds the repo key — so a compromised PDS
  (or anything that writes straight into a repo) could get altered bytes
  into a "verified" repo state. The device signature stops that: the
  device key never leaves the author's phone, the AppView recomputes the
  canonical hash from the served bytes and verifies the detached
  signature against the bound key, and any mismatch is dropped and
  counted in `signatureRejected`. Rebinding is additive: a new device
  publishes its own binding and its recipes index alongside the old
  device's — only DELETING a device's binding drops that device's
  recipes (its revocation).
- **Cannot resurrect or hide deletions.** Because reconcile diffs against
  the full verified state, a record deleted from the repo disappears from
  the index at the next reconcile of that DID, no matter what any
  intermediary claims — and its media blobs are purged from the cache
  at the same time (H1, below), so a deleted/unpublished recipe stops
  being served, not just unlisted.
- **Can cause work / delay.** A hostile source can trigger extra reconciles
  (a full-CAR fetch + verify per trigger) and can withhold events (the
  index goes stale until the next event for that DID or a manual
  reconcile). It cannot make the index *wrong* — only late. The trust
  anchors are the PLC-served DID document, the PDS CAR, and the author's
  device key (via the pubkey binding in the same CAR). A compromised PDS
  can withhold or delete records (availability), but cannot make the
  index contain a recipe the author's device never signed. One residual
  the AppView cannot close on its own: a hub serving its HTTP API
  dishonestly could return JSON that is not its index at all — clients
  must re-verify the served `deviceDid` / `deviceSignature` / `deviceKey`
  before displaying a recipe (client-side verification is the follow-up
  half of C2).

## Index

`node:sqlite` `DatabaseSync`. Table `recipes(uri PK, did, rkey, cid, name,
description, ingredients JSON, instructions JSON, prep, cook, yield, tags
JSON, images JSON, longtable_id, created_at, updated_at, device_did,
device_signature, device_key)` — the last three are the served signature
fields (pre-C2 index DBs gain them by migration; rows carry NULLs until
their next verified reconcile). Only device-verified rows are ever
diffed in by reconcile — and only device-verified rows are ever SERVED:
`/search`, `/recipe/` and `/author/` exclude rows with any NULL
signature field until a verified reconcile re-upserts them (S2; the
startup + periodic sweep is what re-verifies them, and `/stats` reports
the remaining count as `unverified`). FTS5 virtual table `recipes_fts(uri UNINDEXED,
name, ingredients_text, tags_text)` is kept in sync on every upsert/delete.
**FTS5 is available** in this box's Node v24 `node:sqlite` (verified). If it
ever weren't, `RecipeIndex` falls back to LIKE-based search with identical
API semantics and reports `fts5: false` in `/stats`.

Search semantics: `q` is an FTS match over `name` (token-prefix, bm25
ranked). `ingredients` is AND semantics over `ingredients_text` — every
listed ingredient must match (token-prefix per ingredient token, so
`beets` matches the ingredient `"3 beets"`). FTS terms are Unicode
letters/digits (`café` searches as `café`, not `caf`); the LIKE
fallback escapes user-supplied `%`/`_` so they are literals, never
wildcards (M5). Row writes and FTS syncs are one transaction, so the
index and the FTS table cannot disagree (M6).

Media + serving hardening (H1/H2/M12): when a recipe leaves the index
its cached blobs are purged (`purgeImages` on the reconcile sweep,
plus a `purgeUnreferenced` orphan backstop after every periodic
sweep), so unpublishing actually stops serving the bytes. Blobs are
served through a Content-Type allowlist — `image/jpeg/png/gif/webp/
avif` pass through, everything else (including PDS-claimed
`text/html` and `image/svg+xml`) is served as
`application/octet-stream` with `Content-Disposition: attachment`,
`X-Content-Type-Options: nosniff`, and a `default-src 'none'; sandbox`
CSP, so a stored blob can never execute in the AppView origin. The
public API is rate-limited per source IP (300 requests / 60 s, 429
with `Retry-After` past the cap); `/media/:did/:cid` only serves a
blob an indexed recipe of that DID references (otherwise the cache
was an open blob-fetch oracle); `/author/` is bounded at 100 rows;
`/search` bounds `q` to 500 chars and the ingredient list to 20
entries (400 past the bounds). Cached blobs are re-verified against
their CID hash on every serve (Sec L12 — a corrupt or tampered cache
entry is dropped and refetched, never served); eviction is LRU (a
cache hit refreshes the entry's mtime, so the oldest-*read* entries
go first), orphaned `.tmp` files are swept at startup, and their
bytes count toward the cache bound, so they can never push the cache
past its cap uncounted (Int L1).

## HTTP API

| Route | Response |
| --- | --- |
| `GET /health` | `{ok: true}` |
| `GET /stats` | `{indexed, rejected, signatureRejected, validationRejected, budgetExceeded, lastReconcileAt, total, unverified, fts5, media}` |
| `GET /search?q=<name terms>` | `{results: [{uri, did, rkey, name, ingredients, tags, updatedAt, longtableId, deviceDid, deviceSignature, deviceKey}], total, limit, offset}` ranked by FTS rank — device-verified rows only (S2); list items are unverified by the client until opened (S10). `q` matches the recipe name OR its steps (instructions, Int L10a) |
| `GET /search?ingredients=egg,flour` | recipes containing **all** listed ingredients (AND) |
| `GET /search?q=...&ingredients=...` | both filters combined |
| `GET /search?q=...&limit=20&offset=40` | paged results (Int L2): `limit` 1–100 (default 100), `offset` ≥ 0 (default 0); `total` is the full matching count so clients can page to the end instead of guessing at a silent top-100 |
| `GET /recipe/:did/:rkey` | full indexed record JSON (incl. `images` blob refs, `deviceDid`, `deviceSignature`, `deviceKey`) or 404 — a row with NULL signature fields is a 404, not served (S2) |
| `GET /author/:did` | `{did, results: [...]}` — that author's indexed recipes, summaries carrying the same fields as `/search` (incl. `longtableId`), device-verified rows only (S2); bounded at 100 rows |
| `GET /media/:did/:cid` | the recipe photo blob (`image/*` passthrough, anything else as `application/octet-stream` + attachment, nosniff + sandbox CSP — H2), `cache-control: public, max-age=31536000, immutable`; 404 unless an indexed recipe of that DID references the blob (M12 media gating) |

Response contract (for clients verifying at read time): every per-recipe
object carries `deviceDid` (the author's Longtable device DID, a
`did:key:z...` Ed25519 DID, exactly as in the recipe record),
`deviceSignature` (standard padded base64 Ed25519 detached signature,
exactly as in the recipe record, over
`longtable-recipe:v2\n<accountDid>\n<longtableId>\n<hashHex>\n<createdAt>`
— v1, the same string without the `createdAt` line, is still accepted
for records published before v2 — where
`hashHex` is the BLAKE2b-256 hex of the canonical JSON array — see
`device-signature.mjs`), and `deviceKey` (standard padded base64 of the
32-byte Ed25519 device public key — byte-identical to the `devicePublicKey`
field of the author's `kitchen.longtable.pubkey` binding record for THAT
recipe's device — one record per device since H-N1, the legacy `self`
record being one device's binding — NOT the did:key string and NOT hex). A client verifies by checking the
did:key derived from `deviceKey` equals `deviceDid`, recomputing the
canonical hash from the served record fields, and verifying the detached
signature against `deviceKey`. Since S3/H-N4 the client does not stop
there: it fetches the binding for the recipe's deviceDid directly from
the author's PDS and verifies the binding signature itself (see
`src/public/binding.ts`), so a hub that substitutes its own key is
detected — the served `deviceKey` must equal the PDS-bound key.

DIDs in paths may be sent raw (`did:plc:...`) or URL-encoded.

## Configuration

| Env | Default | Meaning |
| --- | --- | --- |
| `APPVIEW_PORT` | `3210` | HTTP listen port |
| `APPVIEW_DB` | `./appview.db` | SQLite index path |
| `PDS_URL` | `http://localhost:2583` | PDS base URL (firehose + `getRepo`) |
| `PLC_URL` | `http://localhost:2582` | PLC directory base URL (DID docs) |
| `APPVIEW_RECONCILE_INTERVAL_MS` | `3600000` | Periodic reconcile-sweep interval in ms (N1/S2 healing sweep) |
| `APPVIEW_FIREHOSE_CURSOR` | `<db dir>/firehose-cursor.json` | Persisted firehose sequence file (H3); the AppView resumes the firehose from the last seen commit seq |

Media fetches from the PDS abort after 30 s (`MEDIA_FETCH_TIMEOUT_MS`
in `media.mjs`, same as `verify.mjs`'s fetch timeout) so a hung PDS
cannot pin a media cache key forever (S11).

## Run

```sh
cd appview
npm install
tmux new -s lt-appview -d 'cd appview && npm start'
curl localhost:3210/health
```

## Tests

```sh
npm test          # vitest unit tests: FTS search, ingredient AND, reconcile
                  # diff/delete via a fake repo-state provider seam, and
                  # ingestClaim forgery rejection (test/*.appview-test.mjs —
                  # the suffix keeps the root package's CI vitest sweep,
                  # which runs without appview's node_modules, from trying
                  # to execute this subpackage's tests)
npm run test:e2e  # e2e/appview.e2e.mjs against the live local testnet:
                  # author publishes a device-signed recipe (binding first)
                  # -> searchable (latency printed); /recipe/ + /search
                  # carry deviceDid/deviceSignature/deviceKey; attacker
                  # publishes same name, signed under their OWN binding
                  # -> both, own DIDs; forged ingestClaim in the author's
                  # name -> rejected, never searchable; author publishes
                  # a TAMPERED record (genuine signature, altered content)
                  # -> dropped at ingest, counted in signatureRejected,
                  # never searchable, 404 on /recipe/; author deletes
                  # -> disappears.
                  # Needs the testnet up + accounts at
                  # <LT_ROOT>/ops/longtable-atproto/accounts.json
                  # (or PDS_URL/PLC_URL/ACCOUNTS_FILE for an isolated
                  # testnet on other ports). Publishes via putRecord
                  # at rkey=longtableId, exactly like the app (S16).
                  # CI runs this as the appview-e2e stage after
                  # fleet-provision + the emulator proofs, on
                  # APPVIEW_E2E_PORT=3219 (the fleet TLS proxy holds
                  # the 3211 default) — F4, 2026-12-31 review: it
                  # previously rotted unrun against ingest changes.
```

## Layout

- `index.mjs` — entry point (env, listen, firehose, signals)
- `server.mjs` — `createAppView()` factory + HTTP API
- `ingest.mjs` — firehose subscription, filtering, `reconcileRepo`,
  `ingestClaim` forge-test hook
- `verify.mjs` — DID-doc key extraction, CAR fetch, `verifyRepoCar`
- `device-signature.mjs` — pubkey-binding + per-recipe device-signature
  verification (canonical hash, binding/recipe messages, did:key)
- `db.mjs` — `RecipeIndex` (SQLite + FTS5)
- `test/` — vitest unit tests · `e2e/` — live-testnet e2e
