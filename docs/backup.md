# Backup & restore — export + encrypted backup (Wave 3 C3)

Longtable is local-first: recipes, friends, and the device identity live
only on the device. Before this work there was no export or backup at
all — losing the phone meant losing everything. There are now two
separate mechanisms, kept visibly separate in the UI so nobody mistakes
one for the other.

## 1. Recipe export — `longtable-json` v1 (plaintext)

**File:** `longtable-export-YYYY-MM-DD.json`, produced by the Backup
panel (`src/components/BackupPanel.tsx`) via `collectExport` /
`serializeExport` in `src/backup/export.ts`.

**Contents:** every recipe (id, title, ingredients, steps, photos,
prep/cook minutes, visibility, createdAt/updatedAt) plus friends by
name + DID. The file is the same shape the shipped `longtable-json`
importer already reads (`{ "recipes": [...] }` — see
`src/importers/jsonImporter.ts`), so an export round-trips through the
Import panel with no new import code, and the round-trip is proven in
`src/test/backup.test.ts` (byte-identical recipe content through the
real importer + validator — except a friends-only tier, which imports
as private; see below).

**Provenance rides with the export.** Every recipe carries a
`provenance` marker — `'own'`, or `'received'` with the owner's DID —
and its own export id. A re-imported received copy is recorded under
its new local id, so the publish/share gates refuse it as not-ours;
an own export re-imported after the original was deleted keeps its
id, so re-publishing updates the original public record instead of
orphaning it with a second record. A re-import while the original is
still in the cookbook is skipped as a duplicate, not a second copy.

**Deliberately NOT in the export:** pair secrets, key-vault entries,
and the identity key. The file is plaintext by design, and it says so
in its own `notes` field — including the warning that friends-only
recipes are in the file in full, so anyone holding it can read their
contents. A friends-only recipe keeps its `visibility` marker in the
export, but the keys that make the share work are not there:
re-importing it downgrades it to private with a visible warning
(a friends-only tier with no vault key would otherwise display
"encrypted for chosen friends" while no friend can read it and
nothing is shared), and restoring sharing from a bare JSON export
alone needs re-pairing and re-sharing. The export's `visibility`
field survives the importer because `ImportedRecipe` gained an
optional `visibility` and `validateImportedRecipe` passes a valid
tier through (an unknown tier is dropped, never stored).

## 2. Encrypted backup — `longtable-backup` v1 (`.ltbackup`)

**File:** `longtable-backup-YYYY-MM-DD.ltbackup` (JSON), produced by
`createEncryptedBackup` and opened by `decryptBackupFile` /
`restoreBackup` in `src/backup/backup.ts`.

### File format (outer, unencrypted JSON)

```json
{
  "format": "longtable-backup",
  "version": 1,
  "kdf": "argon2id",
  "opsLimit": 3,
  "memLimit": 268435456,
  "salt": "<base64, 16 bytes>",
  "nonce": "<base64, 24 bytes>",
  "ciphertext": "<base64 secretbox ciphertext>"
}
```

### Crypto

- **KDF: Argon2id, libsodium MODERATE preset** — opsLimit 3,
  memLimit 256 MiB, 16-byte random salt, 32-byte key. Measured on the
  build machine: ~430 ms per derivation (INTERACTIVE ~80 ms, SENSITIVE
  ~2.2 s). The limits are stored in the file so a future version can
  raise them; restore enforces bounds (ops 1–4, mem 8 MiB–512 MiB)
  *before* deriving — the cap is what the app writes plus modest
  headroom, so a crafted file cannot force a 1 GiB / ops-10 derivation
  on a phone. The file itself, its ciphertext, and the decrypted
  plaintext are each capped at 50 MB, checked before decode/derive,
  and every array in the payload has a count cap checked before any
  per-entry work, so a crafted multi-hundred-MB file fails fast.
- **Encryption: libsodium secretbox** (XSalsa20-Poly1305) over the
  plaintext JSON, random 24-byte nonce per backup. The secretbox MAC is
  the integrity check: a wrong passphrase and a corrupt file both fail
  it, and are therefore indistinguishable by construction.
- **Why the SUMO build.** The brief assumed `crypto_pwhash` from the
  pinned `libsodium-wrappers@0.8.4`, but the STANDARD build ships no
  `crypto_pwhash` at all — verified at runtime (`typeof
  sodium.crypto_pwhash === 'undefined'`; scrypt and HMAC-SHA256 are
  absent too). The backup therefore adds
  `libsodium-wrappers-sumo@0.8.4` (same libsodium, full function set)
  and imports it **dynamically**, only on the backup code paths. The
  rest of the app stays on the standard build; the production build
  emits sumo as a separate lazy chunk (`libsodium-wrappers-*.js`,
  loaded via `import()` from `backup.ts`), and the PWA precache
  includes it, so backup/restore work offline.
- **Passphrase:** entered at create and at restore, kept only in the
  Backup panel's component state for the duration of one operation,
  cleared afterwards. Never written to storage, never logged, never in
  a report. Minimum 12 characters at create, and a bundled list of the
  most commonly used passwords is refused (no network, no telemetry —
  see `src/backup/commonPasswords.ts`). The panel shows a strength
  hint next to the passphrase field. **There is no recovery:**
  a forgotten passphrase means the backup cannot be opened, and the UI
  says so in plain words.

### Plaintext contents (inside the secretbox)

```json
{
  "format": "longtable-backup",
  "version": 1,
  "exportedAt": "<ISO-8601>",
  "displayName": "<string>",
  "identity": { "did": "did:key:z...", "secretKey": "<base64, 64 bytes>" },
  "friends": [ "<FriendRecord>, incl. pairSecret, pairId, channelTag" ],
  "vault": { "<recipeId>": "<RecipeKeyRecord>" },
  "shares": [ "<ShareRecord>: recipeId, room, signaling, role, secret" ],
  "received": { "<ownerDid>:<recipeId>": { "localId": "<uuid>", "updatedAt": "..." } },
  "recipes": [ { "id": "<uuid>", "<full Recipe>" } ],
  "shelves": [ { "friendDid": "...", "guid": "shelf-...", "update": "<base64 Yjs update>" } ],
  "publications": { "<recipeId>": "<Publication: did, uri, rkey, cid, pdsUrl, updatedAt>" },
  "usedInvites": [ "<UsedInvite: pairId, room, peerDid, usedAt>" ],
  "pendingRevocations": [ "<PendingRevocation: friendDid, friend, recipeIds, ...>" ],
  "devicePins": { "<accountDid>": { "<deviceDid>": "<first-seen ISO>" } },
  "provenance": { "<localId>": "<ReceivedProvenance: ownerDid, ownerName, recipeId, receivedAt>" },
  "manifest": { "recipeCount": "<n>", "recipeIndexChecksum": "<fnv1a64 hex over sorted recipe ids>" }
}
```

Everything a phone loss would destroy: the identity key (so the DID
survives), friends + pair secrets, the key vault, P2P share records,
the received-shares mapping, every recipe under its original id with
its original timestamps, and every friend-channel shelf document (so
shares a friend sent me survive even while they are offline — the
shelf doc is captured as a Yjs state update per friend, read directly
by guid with no channel join and no network). Plus the publications
registry (so a restored public recipe still refuses a signed-out
delete/unpublish instead of silently orphaning its PDS record), the
secondary security state (used invites, pending revocations, device
pins, received-recipe provenance — so single-use invite enforcement,
interrupted unfriends, TOFU pins, and the not-ours publish refusal
all survive a restore), and a manifest (recipe count + index checksum)
that restore verifies before the wipe.

The new payload fields are all optional on read: a v0.3.0-format
backup without them restores exactly as before. A field that is
absent leaves the corresponding local store untouched (the old
device's entries for recipes restored under the same ids stay
valid); a field that is present replaces that store wholesale.

### Restore semantics

- **Replace, not merge.** Restore replaces ALL local state, after the
  UI's explicit checkbox confirmation. Merging would duplicate recipes
  and could leave a stale identity key alongside the restored one —
  two DIDs on one device is exactly the conflict a backup must not
  create. The app reloads automatically after a restore (interaction
  is blocked until the reload happens) so the restored identity and
  channels take effect — the old key must not keep signing publishes
  while the store holds the restored secret.
- **Fail closed, in order:** (1) parse the outer file (size-capped),
  (2) derive the key and open the secretbox — wrong passphrase or
  corrupt file stops here with one message, (3) fully validate the
  payload — the identity DID re-derived from the secret key, the
  pubkey re-derived from the seed (a crafted `seed || attackerPubkey`
  is refused), recipe contents through the store's own sanitizer,
  share rooms re-derived from their recipe ids, shelf updates
  trial-applied to scratch docs, the manifest count + checksum
  verified, array counts capped — and only then (4) wipe local state
  and write. Validation happens before ANY write, so a backup that
  fails validation leaves local state untouched.
- **Rollback, not ruin.** The wipe + write phases run under a
  snapshot of the pre-restore state (every key-value store restore
  writes, plus the full Yjs state of the index, every current recipe,
  and every shelf doc), taken before the wipe. Any throw in those
  phases — a write that fails, the final flush that fails — triggers
  a best-effort rollback that puts the snapshot back, and the error
  says whether the rollback succeeded. The DID-mismatch check happens
  before the identity write (restoreIdentitySecret takes the expected
  DID and throws before storing), so a mismatch can no longer strand
  a half-written identity. The panel copy scopes the guarantee
  accordingly: a wrong passphrase or a damaged file is caught before
  the replacement starts, and a failure once it has started puts the
  previous data back.
- **Skipped recipes refuse, they never vanish.** Both collectors
  count index entries whose document cannot be read and refuse when
  any are skipped — a backup that silently dropped recipes would,
  restored, delete those recipes in the wipe. The manifest is the
  second half: the recipe count + index checksum are verified on
  restore, so a backup that lost recipes between collect and restore
  is refused before the wipe.
- **Shares keep working.** Share records restore verbatim (same room,
  same secret, same role), and the vault keys + shelf docs they depend
  on restore with them — a friends-only recipe needs no re-pairing.
  Proven in `src/test/backup.test.ts`: after wipe + restore, the
  friend's identity still opens the restored envelope and decrypts the
  restored payload.
- **Orphans are dropped and counted, never silently kept.** A share
  record whose recipe is missing from the backup, and a
  received-mapping entry whose local recipe is missing, are left out of
  the restored state; the restore report carries both counts. (The
  delete flow removes share records with their recipes, so orphans
  should not occur — but a backup must not resurrect a dead share.)
  The mapping is only an upsert cache; a dropped entry is rebuilt the
  next time that share is imported.

### Deliberately NOT in the backup

- The ATProto publishing session (a login — sign in again under
  Publishing). Restore CLEARS any existing session: leaving the
  previous identity's login live beside the restored identity was
  the M9 mixed-identity state. Public PDS records themselves live
  on the PDS, not on the device, and are unaffected by restore.
- Local API settings (cleared by restore: off, token gone —
  re-enable under the API settings). A token must not silently
  re-enable on a new device via a backup file.

Hub configuration IS in the backup since M9 (TURN credentials ride
inside the encrypted file, as they ride in a hub invite link) and
replaces the local registry wholesale on restore — restoring
another device's hubs is the device-migration case. An old backup
without hub/AppView fields clears both to defaults instead of
keeping the previous identity's. The pre-restore snapshot covers
the session, hub, local-API, and AppView keys, and rollback flushes
the secret store before reporting completeness.
- The stable Yjs client id (`longtable:client-id` — device-local,
  regenerable; restored docs carry their own state).

The publications list, used invites, pending revocations, device
pins, and received-recipe provenance ARE in the backup (see above) —
they used to be in this list, and are not anymore.

### What the tests prove (`src/test/backup.test.ts`, 19 tests)

- Export → real `jsonImporter` → validator: byte-identical recipe
  content (title, ingredients, steps, photos, minutes) — except a
  friends-only tier, which imports as private with a warning, and
  provenance + the export id, which ride through the import;
  the export text contains no pair secret, vault key, or identity key.
- Backup → wipe (fresh store) → restore: identical DID, identical
  recipes (ids, content, timestamps, photos), identical friends,
  vault, shares, received mapping, and byte-identical shelf-doc state.
- Friend-decrypt after restore: the friend's identity opens the
  restored envelope and decrypts the restored friends-only recipe.
- Wrong passphrase, truncated ciphertext, single flipped ciphertext
  character, non-JSON file: all fail closed with no partial import
  (identity key, friends, vault, shares, recipes all still absent).
- Tampered inner payload (valid encryption, DID no longer matching its
  key): caught by validation before any write.
- Restore replaces existing state (other identity/recipe/friend gone).
- Short passphrase refused at create (12-character minimum);
  a common passphrase refused at create; KDF settings outside the
  bounds (ops 5, mem 1 GiB, mem 4 GiB) refused before deriving.
- Publications + secondary security state survive a restore
  byte-identical, and a signed-out delete of a restored public recipe
  is still refused; a v0.3.0-format backup (no new fields) still
  restores; a manifest that disagrees with the recipes is refused
  before the wipe; unreadable recipes refuse a backup and an export;
  a write-phase failure rolls the pre-restore state back intact; a
  seed that derives a different pubkey than the stored half is
  refused; oversized files (51 MB) and entry counts (10,001 recipes)
  are refused.

### `allowBackup` is unchanged

Android `allowBackup` stays `false` (`android/app/src/main/AndroidManifest.xml`).
The backup is an explicit user action (an export file the user keeps),
never Android auto-backup — a cloud copy of the identity key outside
the user's control would defeat the point.

## 3. Recovering from damaged data (H8/H9)

Saved data can go bad (a torn write, a corrupt Keystore entry, a bad
migration): the stored value is present but unreadable. The app never
silently destroys it and never silently works around it.

- **Quarantine, not deletion.** Any store whose saved JSON cannot be
  read (unparseable, or the wrong top-level shape) is copied verbatim
  under `<store-key>.corrupt-<fnv1a64-hex>` — e.g.
  `longtable:friends.corrupt-3f9a21c47b8e05d1` — and the live value
  stays in place. The quarantine key is deterministic (same bytes →
  same key), so re-detecting the damage does not pile up copies.
  Quarantine copies of secret stores route to the Keystore on native
  exactly like the keys they preserve. The corrupt value is never
  deleted by the app, except by the user's explicit "Discard damaged
  copy" (see below) — and even then the quarantine copy remains.
- **Damaged identity (H8) blocks the app.** If the stored identity
  secret is present but unreadable, no fresh identity is minted — a
  new DID would orphan every friend and published recipe — and the
  app shows a blocking "Your device identity is damaged" screen
  instead of the cookbook. The only way forward is restoring from an
  encrypted backup (the panel's restore flow works without a working
  identity; creating a backup does not). Restore replaces the damaged
  key with the backed-up one, and the app reloads onto the restored
  DID. A plain read path — including the localhost API's identity
  endpoint — can never rotate the DID by asking for it.
- **Damaged JSON stores (H9) read as safe empty views.** The friend
  list, key vault, P2P shares, received-shares mapping, hub registry,
  publications list, and local API settings each load as their empty
  default when their stored JSON is corrupt, and the app shows a
  banner naming each damaged store and its quarantine key. Saves
  refuse to overwrite a damaged store (pairing, key rotation,
  share/unshare, hub changes, and API-settings saves all throw a
  plain-language error instead), so a load-then-save round-trip can
  never persist emptiness over the damaged bytes. One bad entry
  inside an otherwise readable store is dropped individually — it
  never wipes the other entries.
- **Restore heals what the backup covers.** Restoring replaces the
  identity, friends, key vault, shares, received mapping, recipes,
  shelf docs, the publications list, and the secondary security state
  — and is the one writer allowed to overwrite a damaged store (it
  clears the damage record first, after the backup itself validated).
  Not in the backup, and therefore not healed by restore: the
  local API settings (restore clears them). For those, the banner
  offers "Discard damaged copy": the live damaged value is removed
  (the quarantine copy keeps the bytes) and the store heals to its
  default — re-enter the hubs, re-enable the API.
  The identity key is never offered for discard.
- **A backup is never made from damaged data.** `collectBackup`
  refuses when any of its source stores (friends, vault, shares,
  received mapping, publications list) is damaged: the reads would
  return safe empty views, and backing those up would mint a backup
  that deletes the user's data on restore. It also refuses when any
  recipe in the index cannot be read (see the manifest note above).

What the tests prove (`src/test/corrupt.test.ts`): corrupt input is
quarantined with bytes preserved and never overwritten by any save
path; a damaged identity blocks regeneration and offers restore;
restore heals the damaged stores; a backup refuses to snapshot
damaged sources.
