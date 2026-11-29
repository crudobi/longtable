# Architecture — module map and stable boundaries

One TypeScript codebase: a Vite + React PWA, wrapped for Android with
Capacitor. Server-side pieces are plain Node (`appview/`, `hub/`,
`signaling/`, `services/`). This map names each module's job, its public
interface (the exports other code — including yours — may rely on), and
the boundary rules that keep the system extensible.

```
src/
  store/      local recipe storage (Yjs docs in IndexedDB)
  identity/   device identity: did:key (Ed25519) via libsodium
  p2p/        one-off recipe sharing rooms (y-webrtc)
  friends/    friend pairing, encrypted channels, friends-only shelves
  public/     ATProto publishing, discovery, the visibility byte-paths
  hubs/       hub registry (endpoints only — never content)
  importers/  Importer API v1: contract, registry, reference importers
  backup/     export (longtable-json) + encrypted backup/restore
  localapi/   localhost HTTP API: router, host seam, settings, server
  components/ React UI (panels/modals; no business logic)
appview/      hub-side public index (verify-then-index, FTS5 search)
hub/          the single-artifact hub bundle (all hub roles, one tarball)
signaling/    the WebSocket signaling server (standalone)
services/     the local ATProto testnet used in development/proofs
lexicons/     kitchen.longtable.* record schemas
```

## store — `src/store/`

The source of truth for everything local. One Yjs document per recipe,
persisted to IndexedDB (`longtable:recipe:<guid>`), plus one index doc.

- `repo.ts` — the Yjs store handle. `getRepo()`, `getOrCreateDoc(store,
  guid)`, `docUrl(guid)`. Also owns the per-device Yjs clientID
  persistence (a fresh random clientID per launch breaks merge
  tie-breaks; the persisted ID is load-bearing).
- `recipes.ts` — the recipe CRUD interface the whole app uses:
  `getOrCreateIndex`, `createRecipe`, `getRecipe`, `updateRecipe`,
  `deleteRecipe`, `listRecipes`, `registerSharedRecipe` (P2P joins).
  Types live in `src/types.ts`: `Recipe`, `RecipeInput`, `RecipePatch`,
  `RecipeSummary`, `VisibilityTier`.
- `migrateFromAutomerge.ts` — the Phase 0→1 recovery migration
  (flag-guarded, dynamic import). Storage-format changes must ship with
  a migration and an upgrade test; that rule is enforced by CI.

**Boundary:** nothing outside `store/` touches Yjs documents or
IndexedDB directly. Sync layers exchange whole `Recipe` values through
this interface.

## identity — `src/identity/`

One Ed25519 keypair per device, generated and kept on-device.

- `identity.ts` — `getOrCreateIdentity()`, `identityFromSeed()`,
  `signDetached()`, `verifyDetached()`, `didFromPublicKey()`,
  `publicKeyFromDid()`, `encPublicKeyForDid()` (the encryption identity
  is derived from the signing key: Ed25519→Curve25519). `Identity` =
  `{ did, publicKey, … }`; the DID is `did:key:z…` (base58btc).
- `codec.ts` — base64 / UTF-8 / hex helpers shared by all crypto users.

**Boundary:** private key material never leaves this module; callers get
signatures and public keys, never the seed.

## p2p — `src/p2p/share.ts`

One-off sharing: one y-webrtc room per shared recipe
(`longtable-share-<id>`). A share payload (JSON, shown as QR + paste
text) carries the room and the hub's signaling endpoint. Entry points:
`shareRecipe`, `joinShare`, `parseSharePayload`, `rejoinShares`,
`onShareUpdate`, `destroyAllShareProviders`, `peerCount`. Concurrent
edits merge through Yjs; there is no server copy. Scalar fields merge;
list fields (ingredients, steps, photos) replace wholesale via
`replaceArray` in `src/store/recipes.ts`, so concurrent edits to the
same list can drop one side. Per-element list merging is explicitly
declined as a feature: the claim correction in the README is the fix
for that finding, not a merge implementation. The full merge
semantics — both channels, the tie rules, and the merged-edits
notice — are in [merge-semantics.md](merge-semantics.md).

Provenance (H5): a v2 share payload names the recipe's owner DID
(`ownerDid`), and `joinShare` records it as received provenance, so
the H4 gate refuses to publish or QR-share a guest's copy onward. A
v1 payload (minted before the field existed) carries no owner and
stays ungated until the host re-shares (minting v2) and the guest
re-joins. Pre-fix builds reject v2 payloads outright (their parser
requires `v: 1` and refuses the unknown `ownerDid` key), so a guest
on an older build must update to join a new share — the same
incompatibility the strict unknown-key check already imposed on any
new payload field.

## friends — `src/friends/`

Friend pairing and friends-only sharing (Phase 2).

- `friends.ts` — pairing + channels. Invites (v2) carry the inviter's
  DID, a one-time pairing room, and a 32-byte pair secret; both sides
  exchange signed hellos (`longtable-pair:v2:<room>:<did>:<pairId>`,
  plus a v3 signature binding the display name) and the guest pins
  the inviter's DID and name from the invite, so substitution fails.
  Each pair gets a persistent channel room/doc bound to BOTH DIDs
  (`channelTag`, derived from the pairId and the sorted DIDs), so two
  pairings on one reused invite land in different rooms; the y-webrtc
  room password is the pair secret. Invites expire after 24 h and are
  single-use at the app's entry points. Interface:
  `createFriendInvite`, `parseFriendInvite`, `runPairing`,
  `buildMyHello` / `verifyPeerHello` / `finalizePairing` (the shared
  hello core — see below), `listFriends`/`getFriend`/`saveFriend`/
  `removeFriend`, `joinFriendChannel`, `rejoinFriendChannels`,
  `onChannelUpdate`.
- `manualSdp.ts` — the manual-SDP fallback (E3): the same pairing
  with no hub in the path. The offerer mints an invite and a WebRTC
  offer; the offer blob (offer SDP + invite, base64url) is copied to
  the guest by hand or as a link with the blob in its URL hash, and
  the answer blob is pasted back. The two devices then pair over the
  direct RTCPeerConnection data channel. Only the transport changes:
  the hello is built, verified, and persisted by the shared core in
  `friends.ts`, so the DID-bound channel, the signed name, and
  single-use enforcement hold exactly as on the signaling path. ICE
  servers (STUN/TURN from the configured hubs) are still used for NAT
  traversal; only signaling is manual. Interface:
  `createManualOffer`, `acceptManualOffer`, `completeManualOffer`,
  `exchangeHelloOverChannel` (hello exchange over any `HelloChannel`;
  the loopback pair is the test implementation),
  `encodeManualOffer` / `decodeManualOffer` / `encodeManualAnswer` /
  `decodeManualAnswer`, `manualOfferLink`, `isManualSdpSupported`.
- `shelf.ts` — the friends-only cryptography. Each shared recipe gets a
  random secretbox key, kept in an owner-only local vault (`loadVault`,
  `ensureRecipeKey`, `getRecipeKey`). What enters the channel is only:
  ciphertext, one sealed-box (`crypto_box_seal`) key envelope per
  authorized friend, and a **signed shelf manifest** listing share IDs
  and key IDs — never titles. `buildManifest`, `verifyManifest`,
  `publishShare`, `unpublishShare`, `processChannel` (receiver side:
  verify manifest → find my envelope → decrypt; every failure is an
  explicit, named result — `no key envelope addressed to me` etc.).
  No forward secrecy on add (accepted residual, Sec L4 — see
  [accepted-risks.md](accepted-risks.md)): a friend added to a recipe
  receives a sealed-box envelope holding that recipe's *existing* key,
  so they can read the shared content as it stands; the key is rotated
  only on unfriend, never on add.
- `service.ts` — the app-facing orchestration: `shareRecipeWithFriends`,
  `republishIfShared`, `unshareRecipeEverywhere`, `unfriendAndRekey`
  (rotate the recipe key, republish to remaining friends, unpublish from
  the removed friend's channel — revocation is forward-only by design),
  `importReceivedShares`, `listReceivedShares`, display-name helpers.

**Boundary:** plaintext friends-only content exists only inside `store/`
documents and this module's decrypt path. The channel carries ciphertext
and manifests exclusively.

## public — `src/public/`

Public publishing on ATProto (Phase 3) — see
[public-protocol.md](public-protocol.md) for the wire contract.

- `atproto.ts` — a minimal hand-rolled XRPC client (`AtprotoClient`:
  `createSession`, `refreshSession` with one retry, `putRecord`,
  `deleteRecord`, `getRecord`, `uploadBlob`, `getBlob`), the session
  store, and the local publications registry. Errors are `AtprotoError`
  (`status`, XRPC `error` name).
- `publish.ts` — local recipe ⇄ `kitchen.longtable.recipe` record.
  `buildRecipeRecord` is pure; `canonicalRecipeHash`,
  `recipeSignatureMessage`, `signRecipeRecord` implement the device
  signature scheme exactly as the protocol doc specifies;
  `ensurePubkeyBinding` maintains the `kitchen.longtable.pubkey`
  record; `publishRecipe` / `unpublishRecipe` do the byte movement.
- `discover.ts` — AppView reads: `searchAppView`,
  `fetchPublicRecipe`, `publicRecordToInput` (a public record becomes
  an ordinary local `RecipeInput` — "save a copy").

**Boundary:** visibility changes are byte movements performed here and
in `friends/service.ts` (the App component orchestrates): going public
writes the record *then* flips the tier; going private deletes the
record *first*. The local document is always the source of truth.

## hubs — `src/hubs/hubs.ts`

The hub registry: `HubConfig { id, name, signalingUrl, stunUrl?,
turnUrl?, turnUsername?, turnCredential?, appviewUrl, pdsUrl }` in
localStorage (`longtable:hubs:v1`). `listHubs`, `getActiveHub`,
`addHub`, `removeHub`, `setActiveHub`, `updateHub`,
`getSignalingUrls()`, `getIceServers()`.

Design rule: **hubs are rendezvous, not repositories.** Clients hand
y-webrtc *every* configured hub's signaling URL (peers rendezvous on any
shared live hub) and aggregate ICE servers across all hubs. Switching
the active hub rebuilds only network providers — docs, friends, shares,
and identity are hub-independent, so switching loses nothing by
construction.

## importers — `src/importers/`

The extension point most third parties will touch; specified fully in
[importers.md](importers.md). `contract.ts` (API v1 types +
`validateImportedRecipe` + `assertImporterShape`), `registry.ts`
(built-ins + lazy drop-in plugin discovery from
`src/importers/plugins/`, `runImporter` as the single validated path),
reference importers `urlImporterAdapter.ts` (web pages, JSON-LD/
OpenGraph), `jsonImporter.ts`, `mealieImporter.ts`, plus
`photoImport.ts` (local photo attach + downscale).

## backup — `src/backup/`

Export + encrypted backup/restore (Wave 3 C3). Specified fully in
[backup.md](backup.md). `export.ts` builds the versioned
`longtable-json` export (recipes + friends by name/DID, no secrets);
`backup.ts` collects the whole restorable state, encrypts it
(Argon2id via the dynamically-imported SUMO libsodium build — the
standard build has no `crypto_pwhash` — + secretbox), and restores it
with validate-everything-first, replace-not-merge semantics;
`fileShare.ts` hands files to the system share sheet or a download;
`BackupPanel.tsx` is the UI. Reads identity, vault, friends, shares,
and recipes only through their existing accessors, and adds three
small ones the backup needs: `restoreIdentitySecret` (identity),
`listShares`/`saveShares` (`p2p/share`), `loadReceivedMap`/
`saveReceivedMap` (friends service), plus `restoreRecipe` (store:
recreate a recipe under its original id). No storage internals changed.

**Boundary:** the backup never touches the network and never stores a
passphrase; `allowBackup` stays `false` — the backup is an explicit
user-held file, not Android auto-backup.

## localapi — `src/localapi/`

The localhost API (E9): an HTTP API on the device itself, for scripts
and local integrations. Specified for users in
[localhost-api.md](localhost-api.md).

- `settings.ts` — enabled flag, port, per-install bearer token in
  localStorage (`longtable:localapi`). Off by default; the token is
  minted on first enable. Additive local state, not recipe storage.
- `plugin.ts` — the JS side of the `LocalApi` Capacitor plugin
  (`registerPlugin`), plus `localApiAvailable()` feature detection
  (the settings UI explains the Android-only limit where it's absent).
- `server.ts` — lifecycle: registers the plugin's `request` listener
  once, dispatches through the router against current settings,
  starts/stops the native socket to match the toggle
  (`syncLocalApiServer`, idempotent; App calls it at startup and the
  settings panel calls it on every change).
- `router.ts` — the whole HTTP surface as one pure function
  (`handleApiRequest`): auth (everything but `GET /v1/health` needs
  the bearer token), routes, validation (the importer contract's
  validator), tier rules, `{ error }` bodies with correct statuses.
- `host.ts` — `LocalApiHost`, the seam the router executes against,
  and `createLocalApiHost`. App wires its hooks to the UI's own flows
  (`applyRecipeUpdate`, `performDelete`, `applyVisibility` in
  `App.tsx`), so API writes republish/unpublish/unshare exactly like
  in-app ones. Friends are exposed as names + DIDs only — key material
  never crosses this seam.

The native half is
`android/app/src/main/java/kitchen/longtable/app/LocalApiPlugin.kt`:
a `ServerSocket` bound to **127.0.0.1 only**, just enough HTTP/1.1
framing, and a request-id-correlated forward to the JS layer. It
contains no recipe logic and no auth decisions. It lives only while
the app process does (no foreground service).

**Boundary:** the API is a client of the same flows as the UI, never
a shortcut around them — visibility byte-paths, importer validation,
and friends-only encryption are all upstream of it by construction.

## appview — `appview/` (Node)

The hub's public index. `ingest.mjs` consumes the PDS repo firehose
(`com.atproto.sync.subscribeRepos`) filtered at the consumer to
`kitchen.longtable.recipe` + `kitchen.longtable.pubkey` only
(`WANTED_COLLECTIONS`). **Verify-then-index:** a record enters the
SQLite FTS5 index (`db.mjs`, `RecipeIndex`) only after `verify.mjs`
validates the repo commit signature against the DID-document key and
the record's CID appears in the verified repo state. `server.mjs`
serves the read API (see the protocol doc) plus the content-addressed
public media cache (`media.mjs`, `GET /media/:did/:cid`). The AppView
verifies *repo authorship*; device-signature verification is the client
layer (also specified in the protocol doc).

## hub — `hub/`

The deployable unit: one tarball (`longtable-hub-<version>.tar.gz`),
one config file, `./longtable-hub start`. `hub.mjs` supervises the PWA
static host, signaling (TLS), coturn (generated config), the AppView,
and optionally a managed PDS. Anyone can run one; clients carry a hub
*list*, so no hub is special.

## UI — `src/components/`

React panels/modals over the modules above: `RecipeList`,
`RecipeDetail`, `RecipeForm`, `FriendsPanel`, `FriendShareModal`,
`ShareModal`, `JoinModal`, `DiscoverPanel`, `ImportPanel`,
`PublishSettingsModal`, `HubSettingsModal`, `LocalApiSettingsModal`
(the Developer panel), `UrlImportDialog`.
All user-facing failures render through `src/friendlyError.ts`
(plain-language mapping; raw transport errors never reach the UI).

## Tests and proofs

- Unit: `src/test/*.test.ts` (vitest) + `appview/test/` — run by CI.
- Device gate: `e2e/test.mjs` (Appium, DOM-verified interactions) —
  install, CRUD, offline, photos, URL import, first-run state, the
  unfriend caveat, the importer UI.
- Oath proofs: `e2e/proof-*.mjs` (P2P convergence, friends-only
  confidentiality incl. unfriend/re-key, public forge-resistance +
  privacy audit, storage migration, hub-death failover, the localhost
  API end-to-end via its docs-only example client) and
  `e2e/telemetry-audit.sh`.
- CI: every commit to `main` runs typecheck → unit tests → AppView
  tests → web build → cap sync → APK → e2e gate → migration proof →
  publish (only if all green).
