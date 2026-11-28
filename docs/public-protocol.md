# The public recipe protocol

Public Longtable recipes are ordinary ATProto records in the author's
own repository, signed twice: once by the account's repo key (standard
ATProto) and once by the author's Longtable **device key**. Any client
can find, read, and verify them with nothing but this document, the
lexicons in [`../lexicons/`](../lexicons/), and standard ATProto
libraries — the Longtable app is not involved. Private and friends-only
recipes are **not** part of this protocol: no lexicon exists for them,
and they never touch a PDS.

## Records

### `kitchen.longtable.recipe`

One record per public recipe. The app uses the recipe's local ID as the
record key (`rkey`), and repeats it in the record as `longtableId`.
Schema: [`lexicons/kitchen.longtable.recipe.json`](../lexicons/kitchen.longtable.recipe.json).

| Field | Type | Notes |
|---|---|---|
| `name` | string | Recipe title. |
| `description` | string? | |
| `ingredients` | string[] | One entry per ingredient line. |
| `instructions` | string[] | One entry per step. |
| `prepTimeMinutes` / `cookTimeMinutes` | int? | Minutes. |
| `recipeYield` | string? | e.g. `"4 servings"`. |
| `tags` | string[]? | |
| `images` | blob[]? | Standard ATProto blob refs; fetch bytes via `com.atproto.sync.getBlob`, or via an AppView's media cache (below). |
| `deviceDid` | did? | The author's Longtable device identity (`did:key:…`). |
| `deviceSignature` | string? | Base64 Ed25519 detached signature — see below. |
| `longtableId` | string | The recipe's ID in the author's app (= `rkey`). |
| `createdAt` / `updatedAt` | datetime | |

### `kitchen.longtable.pubkey` (the binding)

One record per device. The record key is derived from the deviceDid:
`dev-` + the first 32 hex characters of the BLAKE2b-256 of the
deviceDid string (see `pubkeyRkeyForDeviceDid` in
`src/public/publish.ts` / `appview/device-signature.mjs` — both pin
the same test vector). The deviceDid itself is not the rkey: it
contains colons, which PDS implementations validate unevenly; the
`dev-<hex>` form is valid under every rkey rule. The legacy
single-slot record key `self` (pre-H-N1 clients) is still honored as
one device's binding, so existing published recipes keep verifying —
but no current client writes it, and a second device publishing never
overwrites the first device's binding. Binds the author's device key
to the account. Schema:
[`lexicons/kitchen.longtable.pubkey.json`](../lexicons/kitchen.longtable.pubkey.json).

| Field | Type | Notes |
|---|---|---|
| `deviceDid` | did | The device identity, `did:key:z…`. |
| `devicePublicKey` | string | Base64 raw Ed25519 public key (32 bytes). |
| `signature` | string | Base64 Ed25519 detached signature by the device key. |
| `createdAt` | datetime | |

## The two signatures

**1. Repo signature (ATProto itself).** Every repo commit is signed by
the account's signing key, published in the DID document
(`verificationMethod` `#atproto`). A record that appears in a verified
repo export (`com.atproto.sync.getRepo`, checked with
`verifyRepoCar` from `@atproto/repo`) is proven to be the account's.
This layer alone makes records unforgeable as *the account's* records.

**2. Device signatures (Longtable).** These bind records to the
physical device key, so authorship survives account moves and is
checkable without trusting any server.

*Binding signature* — signs the UTF-8 string:

```
longtable-pubkey:v1\n<accountDid>\n<deviceDid>\n<devicePublicKeyBase64>
```

*Recipe signature* (`deviceSignature` on the recipe record) — first
compute the canonical hash: BLAKE2b-256 (libsodium `crypto_generichash`
with 32-byte output), hex-encoded, over the UTF-8 JSON string of this
exact array:

```json
[name, description || "", ingredients, instructions,
 prepTimeMinutes ?? null, cookTimeMinutes ?? null,
 recipeYield || "", tags || [], imageCids]
```

where `imageCids` are the `images[].ref.$link` strings, in order. Then
sign the UTF-8 string (v2 — Sec L11: the signature binds the record's
`createdAt`, so it cannot be transplanted onto a copy of the recipe
created at a different time):

```
longtable-recipe:v2\n<accountDid>\n<longtableId>\n<hashHex>\n<createdAt>
```

Verifiers accept the v1 string (the same lines without `createdAt`)
as the legacy form for records published before v2. The canonical
hash is unchanged — `createdAt` is bound by the message, not the hash
— so v1-signed records keep verifying under their own message. A
signature has no expiry: an old signed version re-put verbatim still
verifies as that old version (replay is the AppView-side S17 item);
true expiry would invalidate every already-published record and is a
protocol-version decision for a future release.

Both signatures are Ed25519 detached signatures produced by the device
key, base64-encoded in the records.

**What the hash does NOT cover (documented decision, Int L5).**
`createdAt` / `updatedAt`, image mime/size, and the record `$type`
are not inputs to the canonical hash: two records that differ only in
a timestamp, in a photo's mime type or byte size, or in `$type` hash
identically and verify identically. That is deliberate — the signed
message (`longtable-recipe:v1`) covers the recipe content, not its
metadata — and it is frozen: adding a field to the hash would change
the signed message and invalidate every existing recipe signature, so
it can only happen as a versioned message-format change, never as a
quiet fix. The same statement lives in the code at
`appview/device-signature.mjs` (`canonicalRecipeHashHex`) and
`src/public/publish.ts` (`canonicalRecipeHash`).

## Reading and verifying a public recipe (third-party flow)

1. **Find it.** Query any AppView (below) by name or ingredients, or
   crawl a PDS repo directly for the `kitchen.longtable.recipe`
   collection. An AppView is an index, not an authority — treat its
   results as hints.
2. **Resolve the author.** Resolve the account DID (PLC directory or
   `did:web`) to its DID document: the `#atproto` signing key and the
   `AtprotoPersonalDataServer` service endpoint.
3. **Fetch the records from the author's PDS** with plain XRPC:
   `com.atproto.repo.getRecord` for the recipe record and for
   `kitchen.longtable.pubkey/<rkey>` where `<rkey>` is the device's
   per-device rkey (`dev-` + first 32 hex of BLAKE2b-256 of the
   recipe's `deviceDid`) — or the whole repo via
   `com.atproto.sync.getRepo`.
4. **Verify the repo** (if you fetched the CAR): `verifyRepoCar`
   against the DID-document key; confirm the record's CID in the
   verified repo state.
5. **Verify the binding:** decode `devicePublicKey` from the pubkey
   record; check `deviceDid` matches `did:key` of that key; verify the
   binding signature over the string above with that key. A recipe
   verifies against ITS OWN device's binding — an account may carry
   several (one per device).
6. **Verify the recipe:** recompute the canonical hash from the record
   fields, rebuild the signed string, and verify `deviceSignature`
   with the (now trusted) device public key.

If any step fails, the recipe is not the author's — full stop.
`examples/third-party-client/` implements exactly this flow against an
AppView + PDS; `scripts/verify-public/` is a deeper standalone verifier
(repo audit + forgery self-test) built the same way.

**What the AppView is (not) trusted for (S3/H-N4).** The flow above
fetches the binding from the author's PDS, never from the AppView —
that is the point. An AppView that serves a recipe is an index, not
an authority: a dishonest AppView could re-sign altered content with
its own key and serve a self-consistent forgery, so the Longtable
client resolves the author's PDS from the DID document via PLC first
and fetches the binding for the recipe's deviceDid directly from that
PDS (the viewer's own PDS URL is only a fallback hint when PLC yields
no PDS — never a first choice, since a signed-out viewer's hint is the
hub's own PDS, the exact party this check distrusts) and verifies the
binding signature itself before it believes the recipe
(`src/public/binding.ts`). A hub-minted device has no binding in the
author's repo, so its forgery is rejected (`binding-not-found`).
Residual trust, stated plainly: the author's PDS is still trusted to
serve the binding actually in the author's repo (it holds the repo
key, so a compromised PDS could insert a forged binding the way it
could forge any record), and the PLC / did:web DID-document
resolution itself is trusted without signature verification (sec N-C):
the client fetches the DID document and trusts `d.id === accountDid`
plus the named PDS endpoint, so a compromised PLC directory could
redirect an author's DID to an attacker PDS — the same class as the
PDS residual, one step further up the chain, and an inherent ATProto
trust root (there is no signature on a PLC DID document to verify
against). First sight of a device is trust-on-first-use — the
client pins devices per author and the detail view shows the
deviceDid plus known/new status, so a substitution after first sight
is visible.

## Writing public recipes

Standard ATProto writes on the author's own PDS:

1. `com.atproto.server.createSession` (handle + app password) →
   access/refresh JWTs.
2. For each photo: `com.atproto.repo.uploadBlob` → blob ref (CID).
3. `com.atproto.repo.putRecord` — `{ repo: <did>,
   collection: "kitchen.longtable.recipe", rkey: <longtableId>,
   record: {…} }`, after attaching `deviceDid` and computing
   `deviceSignature` as above. Publish the `kitchen.longtable.pubkey`
   binding first (at the device's per-device rkey) if it isn't in the
   repo yet.
4. Unpublish: `com.atproto.repo.deleteRecord` for the recipe record.

A record is not a Longtable public recipe unless it conforms to the
lexicon and its device signature verifies against a binding record in
the same repo.

## The AppView API

An AppView indexes verified public recipes and serves reads. It is a
convenience, never an authority: it only indexes records whose repo
signature verified (verify-then-index), and clients can always check
signatures themselves via the flow above. All responses are JSON with
`access-control-allow-origin: *`.

| Endpoint | Response |
|---|---|
| `GET /health` | `{"ok": true}` |
| `GET /search?q=<name>&ingredients=<a,b>` | `{"results": [summary…]}` — `q` is a recipe-name prefix match; `ingredients` is comma-separated with AND semantics (every listed ingredient must match). Either parameter may be omitted. |
| `GET /recipe/:did/:rkey` | The full indexed recipe: `{uri, did, rkey, cid, name, description, ingredients, instructions, prepTimeMinutes, cookTimeMinutes, recipeYield, tags, images, longtableId, createdAt, updatedAt}`. 404 if unknown. |
| `GET /author/:did` | `{"did": …, "results": [summary…]}` — everything indexed for that author. |
| `GET /media/:did/:cid` | Raw blob bytes for a public recipe image, content-addressed; `x-longtable-media-cache: hit\|miss` says whether the AppView served its cache or fetched from the author's PDS. |
| `GET /stats` | Ingest counters (accepted/rejected), index size, media cache stats. A rising `rejected` count is forgery attempts being refused. |

A *summary* is `{uri, did, rkey, name, ingredients, tags, updatedAt}`.

Search semantics are FTS5-backed: name search is a token-prefix match
(`pancak` finds "Pancakes"), ingredient search requires every listed
ingredient token to be present in the recipe's ingredient lines.

## Hubs

A hub bundles the rendezvous/indexing roles (signaling, TURN, AppView,
optionally a managed PDS, PWA hosting) in one deployable artifact
(`hub/`). Clients keep a *list* of hubs and rendezvous friend channels
on any shared live one. Nothing in this protocol depends on a
particular hub existing: records live in authors' repos, and any
AppView can rebuild its index from the firehose.
