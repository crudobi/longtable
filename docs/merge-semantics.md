# Concurrent-edit merge semantics — what actually happens when two devices edit at once

Longtable has two sharing channels with two different merge semantics,
and neither is a per-element CRDT list merge — that was explicitly
declined (5F). This document states what each channel does, so a user
who loses an edit can see why, and so a later reader does not "fix"
the merge by inventing a third semantics.

## P2P (QR) shares — the Yjs document is the truth

A QR-shared recipe lives in one Yjs document synced between host and
guest over y-webrtc. Edits merge in the document itself:

- **Scalars (title, minutes, description, …) are per-key
  last-writer-wins by (Lamport clock, clientID).** The clientID is
  stable per device (`src/store/repo.ts` — persisted in localStorage),
  so the same device wins every tie deterministically: two devices
  editing the same field at the same Lamport clock converge on the
  higher-clientID device's value, every time, and the loser's edit is
  silently dropped. There is no conflict UI for the dropped value.
- **Lists (ingredients, steps, photos, tags) replace wholesale.**
  Every list write is `replaceArray` (`src/store/recipes.ts`):
  delete-all + push-the-whole-list. Two concurrent list edits therefore
  *union*: both sides' inserts survive, a deletion can be resurrected
  by the other side re-inserting the whole list, and identical strings
  can appear twice as distinct items. There is no per-element merge.
- **`setIfChanged` stops no-op writes minting competing items.**
  A scalar write whose value is unchanged is skipped, and a list write
  whose content is identical is skipped — otherwise the write would
  mint fresh Yjs item IDs that compete with a peer's genuine edit on
  merge (a higher-clientID peer re-writing an old title used to revert
  a concurrent rename).
- **`updateRecipe` bumps `updatedAt` unconditionally, even for a
  no-op patch.** The stamp is the edit's recency marker, not a
  content-change marker — a save that changed nothing still looks like
  the newest version to any timestamp comparison downstream.

When a remote update changes the recipe open in the detail view, the
app shows a notice ("A shared edit changed this recipe while it was
open — this view now shows the merged result") and re-reads the
document. The notice fires only for updates that arrived over the
wire (y-webrtc applies remote sync with a non-null transaction origin;
local edits carry a null origin) and only when the open recipe's
content actually changed. The user's own save never trips it.

Known limitation: the edit form holds a snapshot of the recipe as
opened. A remote edit that lands while the form is open does not
update the form, and saving overwrites it under the scalar/list rules
above. A pre-save "changed underneath you" warning for the form is
future work, not built here.

## Friends-only shares — whole-recipe last-writer-wins

A friends-only share is not a synced document: the owner encrypts the
whole recipe into each friend's shelf channel, and the friend imports
it (`src/friends/service.ts` `upsertReceived`). The semantics are:

- **Whole-recipe LWW gated by timestamp.** An incoming payload
  applies when its `updatedAt` is newer than the last import's, and
  never when it is older. A same-timestamp re-edit falls back to a
  content hash: identical content is already current, changed content
  applies.
- **Different-field concurrent edits lose one side.** The payload is
  the owner's whole recipe, applied wholesale — there is no per-field
  merge. If the owner edits the title while the friend edits the
  ingredients, one of the two edits is lost.
- **A local edit newer than the incoming payload is kept
  (NEW-M1).** The old gate compared only against the last-*import*
  time, so an owner edit could overwrite a newer local edit. The
  import now also compares against the local document's own
  `updatedAt` and skips the import when the local copy is newer; a
  later owner edit still lands. The descriptive fields (description,
  recipeYield, tags, author, sourceUrl) sync with the rest of the
  recipe now — they used to be local-only because the upsert dropped
  them.
- **A delete recalls the copy.** The owner's delete writes a signed
  tombstone; the friend's next import deletes their local copy, edits
  and all. A device that never syncs again keeps its copy.

## The index is per-field, not whole-entry

The recipe list reads from the index document, updated per field
(`updateIndexEntry`, `src/store/recipes.ts` — rel L2): a rename moves
only the title, a tier change moves only the visibility, `updatedAt`
always moves. A concurrent rename by a peer is never rebuilt away
from a stale snapshot. One lag remains: a P2P guest's index title and
`updatedAt` are set once at join and backfilled from the document by
the startup reconcile pass (`reconcileIndexOrphans`, rel NEW-M2), so
within one session a host rename still shows the old title in the
list until the next launch, while the detail view shows the new one
immediately.

## What this document does not promise

- No per-element list merge. Concurrent list edits union; deletions
  can resurrect; duplicates can appear. That is the accepted shape,
  not a bug awaiting a merge algorithm.
- No conflict UI beyond the merged-edits notice. A silently dropped
  same-field edit (P2P) or a lost side of a friends-only concurrent
  edit is not recoverable from the app — the other device still holds
  its version until the next sync overwrites it.
- No ordering guarantee across channels. A recipe shared both by QR
  and friends-only merges under each channel's rules independently.
