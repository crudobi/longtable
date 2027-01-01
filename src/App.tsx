import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getRepo, isPersistenceDegraded, registerPagehideFlush } from './store/repo'
import {
  createRecipe,
  createRecipesAtomic,
  getOrCreateIndex,
  getRecipe,
  listRecipes,
  updateRecipe,
} from './store/recipes'
import { RecipeList } from './components/RecipeList'
import { RecipeDetail } from './components/RecipeDetail'
import { RecipeForm } from './components/RecipeForm'
import { ShareModal } from './components/ShareModal'
import { JoinModal } from './components/JoinModal'
import {
  destroyAllShareProviders,
  leaveShare,
  loadShares,
  getShare,
  onShareUpdate,
  rejoinShares,
  shareRecipe,
} from './p2p/share'
import {
  applyVisibilityFlow,
  performDeleteFlow,
  FRIENDS_SHARES_LIVE_NOTICE,
  PublicCopyLiveError,
  TOMBSTONE_NOTICE,
  VisibilitySessionError,
  WrongAccountError,
} from './recipeFlows'
import type { SharePayload } from './p2p/share'
import {
  IDENTITY_SECRET_KEY,
  IdentityDamagedError,
  getOrCreateIdentity,
  type Identity,
} from './identity/identity'
import {
  disconnectAllFriendChannels,
  listFriends,
  loadUsedInvites,
  onChannelUpdate,
  rejoinFriendChannels,
} from './friends/friends'
import {
  importReceivedShares,
  installFriendsDebugHooks,
  loadPendingRevocations,
  loadReceivedMap,
  republishIfShared,
  sweepFriendsOnlyShares,
} from './friends/service'
import { getRecipeKey, loadVault } from './friends/shelf'
import { recordReceivedProvenance, loadProvenance } from './friends/provenance'
import type { ImportProvenance } from './importers/contract'
import { listHubs } from './hubs/hubs'
import { loadLocalApiSettings } from './localapi/settings'
import {
  corruptStoreLabel,
  discardCorruptStore,
  listCorruptStores,
  type CorruptStoreEntry,
} from './store/corrupt'
import { FriendsPanel } from './components/FriendsPanel'
import { FriendShareModal } from './components/FriendShareModal'
import { PublishSettingsModal } from './components/PublishSettingsModal'
import { DiscoverPanel } from './components/DiscoverPanel'
import { ImportPanel } from './components/ImportPanel'
import { BackupPanel } from './components/BackupPanel'
import { friendlyError } from './friendlyError'
import { isNativeApp, platformCopy } from './platform'
import { addStartupNotice, type StartupFailureKind } from './startupNotices'
import { DEBUG_HOOKS_ENABLED } from './debugHooks'
import {
  flushSecrets,
  initSecrets,
  isSecureStoreAvailable,
  lastInitReport,
  readSecureStoreRaw,
  secretKv,
  secretsStatus,
} from './secrets/secretStore'
import { HubSettingsModal } from './components/HubSettingsModal'
import { LocalApiSettingsModal } from './components/LocalApiSettingsModal'
import { ConfirmDialog, LiveRegion } from './components/modalShell'
import {
  backupNudgeKind,
  dismissNudge,
  loadLastBackup,
  loadNudgeDismissals,
  type BackupNudgeDismissals,
  type BackupNudgeKind,
  type LastBackupRecord,
} from './backup/lastBackup'
import { createLocalApiHost, LocalApiError } from './localapi/host'
import { setLocalApiHost, syncLocalApiServer } from './localapi/server'
import {
  AtprotoClient,
  loadAppViewUrl,
  loadSession,
  saveSession,
} from './public/atproto'
import {
  getPublication,
  loadPublications,
  publishRecipe,
  sweepOrphanedPublications,
  unpublishRecipe,
} from './public/publish'
import { searchAppView } from './public/discover'
import type { Recipe, RecipeInput, RecipeSummary, SourceTimestamps, VisibilityTier } from './types'

type View =
  | { name: 'list' }
  | { name: 'detail'; id: string }
  | { name: 'new' }
  | { name: 'edit'; id: string }

const emptyInput: RecipeInput = { title: '', ingredients: [], steps: [], photos: [] }

/**
 * NEW-M7 — shown when a remote share update changes the recipe open
 * in the detail view: the reader sees the merged result, not the
 * version they opened. See docs/merge-semantics.md.
 */
const MERGED_CONCURRENT_EDITS_NOTICE =
  'A shared edit changed this recipe while it was open — this view now shows the merged result.'

/**
 * NEW-M7 — content-only comparison for the merge notice: updatedAt
 * moves on every updateRecipe (even a no-op patch), so it must not
 * count as a change; the fields below are the recipe the user reads.
 */
function recipeContentChanged(a: Recipe, b: Recipe): boolean {
  const pick = (r: Recipe) =>
    JSON.stringify({
      title: r.title,
      ingredients: r.ingredients,
      steps: r.steps,
      photos: r.photos,
      prepMinutes: r.prepMinutes,
      cookMinutes: r.cookMinutes,
      description: r.description,
      recipeYield: r.recipeYield,
      tags: r.tags,
      author: r.author,
      sourceUrl: r.sourceUrl,
      visibility: r.visibility,
    })
  return pick(a) !== pick(b)
}

export default function App() {
  const [view, setView] = useState<View>({ name: 'list' })
  const [summaries, setSummaries] = useState<RecipeSummary[]>([])
  const [current, setCurrent] = useState<Recipe | null>(null)
  // NEW-M7: ref mirror of `current` for the merge-notice compare in
  // openDetail — the open detail's recipe before a remote refresh.
  const currentRef = useRef<Recipe | null>(null)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Rel L6: non-blocking startup banner. Background jobs that fail at
  // startup (secret migration, index cleanup, share rejoin, …) append
  // a plain-language notice here instead of failing console-only.
  // The app keeps working; the banner dismisses.
  const [startupNotices, setStartupNotices] = useState<string[]>([])
  const addNotice = useCallback((kind: StartupFailureKind) => {
    setStartupNotices((xs) => addStartupNotice(xs, kind))
  }, [])
  const [sharePayload, setSharePayload] = useState<SharePayload | null>(null)
  const [joinOpen, setJoinOpen] = useState(false)
  const [identity, setIdentity] = useState<Identity | null>(null)
  const identityRef = useRef<Identity | null>(null)
  // H8: the stored identity secret is damaged — the app is blocked on
  // the identity-damaged screen until the user restores from a backup.
  // H9: stores whose saved JSON could not be read (quarantined, never
  // overwritten) — shown as a banner with a recovery action each.
  const [identityDamaged, setIdentityDamaged] = useState<IdentityDamagedError | null>(null)
  const [corruptStores, setCorruptStores] = useState<CorruptStoreEntry[]>([])
  // L-N3: IndexedDB persistence failed — recipes work in memory only
  // this session and will not survive a reload. Shown as a banner.
  const [persistenceDegraded, setPersistenceDegraded] = useState(false)
  // L-NEW-5: the Keystore never became available, so secrets sit in
  // plaintext localStorage. Shown as a persistent banner (dismissed
  // for this session only; it returns next launch while the condition
  // holds) with the Backup panel as the mitigation.
  const [secretsDegraded, setSecretsDegraded] = useState(false)
  // U-M2: dismissing the secrets banner sticks across reloads (it
  // used to return every launch with no explanation). The dismissal
  // is per-device; the banner copy says so.
  const [secretsBannerDismissed, setSecretsBannerDismissed] = useState(() => {
    try {
      return localStorage.getItem('longtable:secrets-degraded-dismissed:v1') === '1'
    } catch {
      return false
    }
  })
  const dismissSecretsBanner = () => {
    setSecretsBannerDismissed(true)
    try {
      localStorage.setItem('longtable:secrets-degraded-dismissed:v1', '1')
    } catch {
      /* storage unavailable — dismissal holds for this session */
    }
  }
  // U-M2: while cooking, non-critical banners (secrets, backup
  // nudge, startup notices) are suppressed so they don't bury the
  // recipe; critical ones (error, corrupt stores, persistence)
  // still show.
  const [cooking, setCooking] = useState(false)
  const [friendsOpen, setFriendsOpen] = useState(false)
  const [friendShareId, setFriendShareId] = useState<string | null>(null)
  const [publishSettingsOpen, setPublishSettingsOpen] = useState(false)
  const [discoverOpen, setDiscoverOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [backupOpen, setBackupOpen] = useState(false)
  const [hubsOpen, setHubsOpen] = useState(false)
  const [developerOpen, setDeveloperOpen] = useState(false)
  /**
   * Wave 7 (U-L4): the pending destructive confirm, rendered as the
   * app's own ConfirmDialog instead of window.confirm. `run` holds the
   * post-confirm half of the flow (delete / going-public / discard);
   * nothing runs until the user taps the confirm button.
   */
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string
    message: string
    confirmLabel: string
    danger: boolean
    run: () => void | Promise<void>
  } | null>(null)
  // Wave 7 (U-H1 + U-L5): the last encrypted backup + which backup
  // nudges the user has dismissed. The banner below fires after the
  // first recipe, again after ~10, and again when recipes arrive
  // after the last backup.
  const [lastBackup, setLastBackup] = useState<LastBackupRecord | null>(() =>
    loadLastBackup(),
  )
  const [nudgeDismissals, setNudgeDismissals] = useState<BackupNudgeDismissals>(() =>
    loadNudgeDismissals(),
  )
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const detailIdRef = useRef<string | null>(null)

  const refresh = useCallback(async () => {
    const repo = getRepo()
    const index = await getOrCreateIndex(repo)
    setSummaries(await listRecipes(index))
    // L-N3: a store call since the last refresh may have flipped the
    // process into in-memory degraded mode — surface it now, not only
    // at startup.
    if (isPersistenceDegraded()) setPersistenceDegraded(true)
  }, [])

  const openDetail = useCallback(async (id: string, opts?: { remoteRefresh?: boolean }) => {
    try {
      const repo = getRepo()
      const index = await getOrCreateIndex(repo)
      const idxDoc = await index.doc()
      const entry = idxDoc?.recipes[id]
      if (!entry) return
      const recipe = await getRecipe(repo, entry.url)
      if (!recipe) return
      // NEW-M7: a REMOTE share update that changed the open recipe's
      // content under the reader says so — the view just refreshed to
      // the merged result. Remote-only (the user's own save never
      // trips it: its update carries a null origin, and openDetail
      // after a save runs without the flag anyway).
      if (
        opts?.remoteRefresh &&
        currentRef.current &&
        recipeContentChanged(currentRef.current, recipe)
      ) {
        setError(MERGED_CONCURRENT_EDITS_NOTICE)
      }
      currentRef.current = recipe
      setCurrent(recipe)
      setView({ name: 'detail', id })
      window.scrollTo(0, 0)
    } catch (e) {
      setError(friendlyError(e))
    }
  }, [])

  useEffect(() => {
    detailIdRef.current = view.name === 'detail' ? view.id : null
  })

  useEffect(() => {
    void (async () => {
      // Wave 3 (Keystore): move legacy localStorage secrets into the
      // Android Keystore BEFORE anything reads them (identity load
      // below). Reports per-key outcomes; degraded mode keeps the app
      // working from localStorage when the Keystore is unavailable.
      try {
        const report = await initSecrets()
        // Outcomes only (per-key outcome + legacyCleared boolean) — no
        // secret values ever reach the log.
        console.log('[longtable] secret migration', JSON.stringify(report))
        if (!report.secureAvailable) {
          console.warn(
            '[longtable] keystore unavailable — secrets stay in localStorage',
            report.perKey,
          )
        }
        // H4 / N-B: a per-key migration failure is not console-only —
        // the startup banner says so. A Keystore that never becomes
        // available is a standing condition, not a one-time failure:
        // the persistent degraded banner names it (plaintext
        // localStorage) until the user dismisses it this session. A
        // persist failure after a successful migration surfaces the
        // same way, via secretsStatus().
        if (Object.values(report.perKey).some((r) => r.outcome === 'failed')) {
          addNotice('secrets-migration')
        }
        if (!report.secureAvailable) {
          setSecretsDegraded(true)
        } else {
          const status = await secretsStatus()
          if (status.lastPersistError) addNotice('secrets-migration')
        }
      } catch (e) {
        console.warn('secret migration failed', e)
        addNotice('secrets-migration')
      }
      // One-time Phase 0 (Automerge) recovery migration: imports any
      // recipes orphaned by the Phase 1 storage swap. Flag-guarded and
      // dynamically imported, so it is inert after the first run. A run
      // with failed documents does NOT set the flag (it retries next
      // launch) and the user is told once per failed set (M14).
      try {
        const { migrateFromAutomergeIfNeeded, migrationFailureNotice } = await import(
          './store/migrateFromAutomerge'
        )
        const outcome = await migrateFromAutomergeIfNeeded()
        const notice = migrationFailureNotice(outcome)
        if (notice) setError(notice)
      } catch (e) {
        console.warn('automerge migration failed', e)
        addNotice('automerge-migration')
      }
      // Startup index-integrity pass (M11/M13): drop index entries
      // whose recipe document is gone or empty (the crash window the
      // index-first create leaves behind) and malformed entries the
      // snapshot drops. Runs before the first refresh below.
      try {
        const { reconcileIndexOrphans } = await import('./store/recipes')
        await reconcileIndexOrphans(getRepo())
      } catch (e) {
        console.warn('startup index cleanup failed', e)
        addNotice('index-cleanup')
      }
      // Phase 2 identity: load (or create) the device DID, rejoin friend
      // channels, and import any friends-only shares waiting in them.
      // H8: a damaged stored secret throws IdentityDamagedError — the
      // app does NOT mint a fresh DID (that would orphan friends +
      // published recipes) and does NOT proceed as if identity-less:
      // the blocking screen takes over until the user restores.
      let damaged: IdentityDamagedError | null = null
      try {
        const id = await getOrCreateIdentity()
        identityRef.current = id
        setIdentity(id)
        if (DEBUG_HOOKS_ENABLED) installFriendsDebugHooks(id)
        await rejoinFriendChannels()
        await importReceivedShares(id).catch((e) => {
          console.warn('import received shares failed', e)
          addNotice('received-shares-import')
        })
        // M1-rel / M-N4: finish any interrupted unfriend, then sweep
        // every friend's shelf so each holds only their own current
        // shares. Best-effort: a failed sweep is logged, never fatal.
        await sweepFriendsOnlyShares(id).catch((e) => {
          console.warn('friends-only sweep failed', e)
          addNotice('friends-sweep')
        })
      } catch (e) {
        if (e instanceof IdentityDamagedError) {
          damaged = e
          setIdentityDamaged(e)
        } else {
          console.warn('identity setup failed', e)
          addNotice('identity-setup')
        }
      }
      // H9: probe every JSON store once, so corruption in a store
      // nothing else reads at startup (key vault, publications, API
      // settings) still surfaces in the banner instead of waiting for
      // the first write to it. The loads are cheap sync reads; a
      // damaged store reads as its safe empty view. Eleven stores:
      // the original eight plus the three rel NEW-M4 stores (used
      // invites, pending revocations, provenance) — corruption in
      // those three used to be swallowed and then overwritten.
      if (!damaged) {
        listFriends()
        loadVault()
        loadShares()
        loadSession()
        loadReceivedMap(secretKv)
        listHubs()
        loadPublications()
        loadLocalApiSettings()
        loadUsedInvites()
        loadPendingRevocations()
        loadProvenance()
        setCorruptStores(listCorruptStores())
      }
      await refresh()
      if (isPersistenceDegraded()) setPersistenceDegraded(true)
      // Rel NEW-M9: retry unpublishes for publications whose local
      // recipe is gone (a failed unpublish + local delete leaves the
      // PDS record live). Fire-and-forget: a slow or unreachable PDS
      // must never delay startup, and the sweep never throws —
      // still-live orphans surface in the startup banner instead.
      if (!damaged) {
        void (async () => {
          try {
            const index = await getOrCreateIndex(getRepo())
            const localIds = new Set((await listRecipes(index)).map((s) => s.id))
            const sweep = await sweepOrphanedPublications(loadSession(), localIds)
            if (sweep.stillLive.length > 0) addNotice('orphaned-publications')
          } catch (e) {
            console.warn('orphaned publications sweep failed', e)
          }
        })()
      }
    })()
      .catch((e) => setError(friendlyError(e)))
      .finally(() => setReady(true))
    // Integrity M12: flush pending IndexedDB writes when the page is
    // hidden, so a kill right after a mutation does not lose the write.
    const stopPagehideFlush = registerPagehideFlush(getRepo())
    // Rejoin P2P shares (peers rediscover via signaling and sync converges).
    void rejoinShares().catch((e) => {
      console.warn('rejoin shares failed', e)
      addNotice('rejoin-shares')
    })
    // Friends-only channel updates: a friend published or republished a
    // share — decrypt what's addressed to me and refresh.
    let channelTimer: ReturnType<typeof setTimeout> | null = null
    const unsubChannel = onChannelUpdate(() => {
      const id = identityRef.current
      if (!id) return
      if (channelTimer) clearTimeout(channelTimer)
      channelTimer = setTimeout(() => {
        void importReceivedShares(id)
          .then(() => refresh())
          .catch((e) => console.warn('channel import failed', e))
      }, 800)
    })
    // Live refresh when a shared doc updates (local or remote edit).
    // Debounced: a burst of keystrokes or sync updates refreshes once.
    // NEW-M7: the callback carries whether the update arrived over the
    // wire — only a remote update re-reading a changed open detail
    // shows the merged-edits notice (openDetail compares content).
    const unsubscribe = onShareUpdate((remote) => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current)
      refreshTimer.current = setTimeout(() => {
        void refresh()
        // If a detail view is open, re-read it so remote edits appear live.
        const id = detailIdRef.current
        if (id) void openDetail(id, { remoteRefresh: remote }).catch(() => undefined)
      }, 800)
    })
    return () => {
      unsubscribe()
      unsubChannel()
      stopPagehideFlush()
      if (channelTimer) clearTimeout(channelTimer)
      if (refreshTimer.current) clearTimeout(refreshTimer.current)
    }
  }, [refresh, openDetail, addNotice])


  const handleCreate = useCallback(
    async (
      input: RecipeInput,
      timestamps?: { createdAt?: string; updatedAt?: string },
    ) => {
      const repo = getRepo()
      const index = await getOrCreateIndex(repo)
      // Timestamps pass through only from save-a-copy (the original
      // recipe's history, preserved); a fresh recipe stamps "now".
      const summary = await createRecipe(repo, index, input, timestamps)
      await refresh()
      await openDetail(summary.id)
    },
    [refresh, openDetail],
  )

  /**
   * The content-update flow itself, without UI navigation: store update
   * plus the two republishes (friends-only share, public record). Used
   * by the edit form AND the localhost API, so an API update takes
   * exactly the UI's path.
   */
  const applyRecipeUpdate = useCallback(
    async (id: string, input: RecipeInput) => {
      const repo = getRepo()
      const index = await getOrCreateIndex(repo)
      await updateRecipe(repo, index, id, {
        title: input.title,
        ingredients: input.ingredients,
        steps: input.steps,
        photos: input.photos,
        prepMinutes: input.prepMinutes,
        cookMinutes: input.cookMinutes,
        // M22 (PATCH): the API's merged patch can carry descriptive
        // fields the form never edits. They ride through only when
        // present in the input object — the form's input never has
        // these keys, so an in-app edit still leaves them untouched.
        // (Also fixes PUT: a descriptive field sent through the API
        // used to be silently dropped by this six-field patch.)
        ...('description' in input ? { description: input.description } : {}),
        ...('recipeYield' in input ? { recipeYield: input.recipeYield } : {}),
        ...('tags' in input ? { tags: input.tags } : {}),
        ...('author' in input ? { author: input.author } : {}),
        ...('sourceUrl' in input ? { sourceUrl: input.sourceUrl } : {}),
      })
      // If this recipe is shared friends-only, republish the new version
      // (encrypted, same key) to its authorized friends.
      const idn = identityRef.current
      const stale: string[] = []
      if (idn) {
        await republishIfShared(id, idn).catch((e) => {
          console.warn('republish failed', e)
          stale.push('the copy shared with your friends')
        })
      }
      // If this recipe is public with a live publication, republish the
      // fresh content (new blobs + a fresh device signature) to the PDS.
      if (idn) {
        try {
          const session = loadSession()
          if (session && getPublication(id)) {
            const entry = (await index.doc())?.recipes[id]
            const fresh = entry ? await getRecipe(repo, entry.url) : null
            if (fresh && fresh.visibility === 'public') {
              const client = new AtprotoClient(session.pdsUrl, {
                onSessionRefresh: (s) => saveSession(s),
              })
              await publishRecipe(client, session, idn, { ...fresh, id })
            }
          }
        } catch (e) {
          console.warn('public republish failed', e)
          stale.push('the public copy')
        }
      }
      // The local save stands either way — but a failed republication is
      // never silent: the user hears that a shared/public copy may still
      // show the older version.
      if (stale.length > 0) {
        setError(
          `Saved on this device — but ${stale.join(' and ')} couldn't be updated just now, so ${stale.length === 1 ? 'it' : 'they'} may still show the older version.`,
        )
      }
    },
    [],
  )

  const handleUpdate = useCallback(
    async (id: string, input: RecipeInput) => {
      await applyRecipeUpdate(id, input)
      await refresh()
      await openDetail(id)
    },
    [applyRecipeUpdate, refresh, openDetail],
  )

  /**
   * The delete flow itself, without the confirmation prompt or UI
   * navigation — see performDeleteFlow in recipeFlows.ts (strip
   * friends-only shares, remove the public record, leave the P2P room,
   * then delete locally). Used by the detail view AND the localhost API.
   * The local delete always proceeds — deleting here is the user's act —
   * but if a remote removal fails, the user is told plainly that the
   * shared/public copy may still be live; it is never swallowed quietly.
   * Returns the flow's warnings (H13) so the API host can surface them.
   */
  const performDelete = useCallback(async (id: string): Promise<string[]> => {
    const warnings = await performDeleteFlow(id, {
      identity: identityRef.current,
    })
    if (warnings.length > 0) {
      setError(warnings.join(' '))
    }
    return warnings
  }, [])

  const handleDelete = useCallback(
    async (id: string) => {
      const summary = summaries.find((s) => s.id === id)
      // U-L2: name the recipe being deleted (the open detail's title
      // first); an untitled recipe is "Untitled", never "this recipe".
      const name = summary?.title || currentRef.current?.title || 'Untitled'
      setPendingConfirm({
        title: `Delete "${name}"?`,
        message: `This cannot be undone. ${TOMBSTONE_NOTICE}`,
        confirmLabel: 'Delete',
        danger: true,
        run: async () => {
          try {
            await performDelete(id)
          } catch (e) {
            if (e instanceof PublicCopyLiveError || e instanceof WrongAccountError) {
              // H5: the delete was refused before anything changed — the
              // public copy is still listed. Say so and stay on the
              // recipe; do not navigate away as if it were deleted.
              // M-NEW-5: the wrong-account refusal says so the same way.
              setError(e.message)
              return
            }
            throw e
          }
          await refresh()
          setView({ name: 'list' })
        },
      })
    },
    [summaries, performDelete, refresh],
  )

  const loadRecipeById = useCallback(async (id: string): Promise<Recipe | null> => {
    const repo = getRepo()
    const index = await getOrCreateIndex(repo)
    const entry = (await index.doc())?.recipes[id]
    if (!entry) return null
    return getRecipe(repo, entry.url)
  }, [])

  /**
   * Visibility switching — see applyVisibilityFlow in recipeFlows.ts for
   * the real byte movement between tiers (public needs a session and
   * publishes first; private/friends-only unpublish, strip friends-only
   * shares, leave the P2P room, then mark the tier). Shared by the detail
   * view and the localhost API host.
   */
  const applyVisibility = useCallback(
    async (id: string, recipe: Recipe, tier: VisibilityTier): Promise<string[]> => {
      return applyVisibilityFlow(id, recipe, tier, {
        identity: identityRef.current,
      })
    },
    [],
  )

  /**
   * The visibility switch itself, after any confirm: the try/catch body
   * of the old handleSetVisibility, split out so the going-public
   * confirm (U-L4) can park the flow in pendingConfirm and resume it.
   */
  const doSetVisibility = useCallback(
    async (id: string, recipe: Recipe, tier: VisibilityTier) => {
      try {
        setError(null)
        const warnings = await applyVisibility(id, recipe, tier)
        await refresh()
        await openDetail(id)
        if (warnings.length > 0) {
          // H13: a flip that leaves a remote copy live (or recalls
          // friends' copies only on sync) says so, like the delete
          // flow does — the tier changed, but the caller is told.
          setError(warnings.join(' '))
        }
        if (tier === 'friends-only') setFriendShareId(id)
      } catch (e) {
        if (e instanceof PublicCopyLiveError || e instanceof WrongAccountError) {
          // H5: the flip was refused — the tier stays public and the
          // public copy is still listed. Name it, and open Publishing
          // so the user can sign in and retry. M-NEW-5: the
          // wrong-account refusal opens Publishing the same way, so
          // the user can sign in as the publishing account.
          setError(e.message)
          setPublishSettingsOpen(true)
          return
        }
        if (e instanceof VisibilitySessionError) {
          // Minor nit (2026-12-31): refusing signed-out used to open
          // Publishing with no explanation. Say what happened and
          // that the tier did not change.
          setError(
            'That recipe was not made public — sign in to a publishing ' +
              'account first, then try again. Its visibility is unchanged.',
          )
          setPublishSettingsOpen(true)
          return
        }
        setError(friendlyError(e, 'the publishing server'))
      }
    },
    [applyVisibility, refresh, openDetail],
  )

  const handleSetVisibility = useCallback(
    async (id: string, recipe: Recipe, tier: VisibilityTier) => {
      // Going public is the one wide-exposure move in the app, so — like
      // delete and unfriend — it confirms first, with the consequence in
      // plain words. Private and friends-only stay one tap, and leaving
      // public (which only removes exposure) stays one tap too.
      if (tier === 'public' && recipe.visibility !== 'public') {
        const name = recipe.title || 'Untitled'
        // L-NEW-10: the going-public confirm says so BEFORE the flip
        // when friends shares are live — the old flow only told the
        // user afterwards, in a banner that clears on the next action.
        const friendsLive = (getRecipeKey(id)?.friends ?? []).length > 0
        setPendingConfirm({
          title: `Make "${name}" public?`,
          message:
            `Anyone with Longtable can find and read it, and it will be listed under your publishing account. You can make it private again later — but copies other people have saved stay theirs.` +
            (friendsLive ? ` ${FRIENDS_SHARES_LIVE_NOTICE}` : ''),
          confirmLabel: 'Make public',
          danger: false,
          run: () => void doSetVisibility(id, recipe, tier),
        })
        return
      }
      await doSetVisibility(id, recipe, tier)
    },
    [doSetVisibility],
  )

  const handleSetVisibilityRef = useRef(handleSetVisibility)
  handleSetVisibilityRef.current = handleSetVisibility

  // Refs to the extracted flows, for the localhost API host below (the
  // host is configured once, the refs keep it on the latest callbacks).
  const applyRecipeUpdateRef = useRef(applyRecipeUpdate)
  applyRecipeUpdateRef.current = applyRecipeUpdate
  const performDeleteRef = useRef(performDelete)
  performDeleteRef.current = performDelete
  const applyVisibilityRef = useRef(applyVisibility)
  applyVisibilityRef.current = applyVisibility

  // Phase 3 debug hooks (e2e proof): window.__ltPublic, installed when the
  // device identity lands — same pattern as installFriendsDebugHooks.
  // Gated by DEBUG_HOOKS_ENABLED (src/debugHooks.ts): CI proof builds
  // only; the published artifact never installs this.
  useEffect(() => {
    if (!identity || !DEBUG_HOOKS_ENABLED) return
    const w = window as unknown as { __ltPublic?: unknown }
    w.__ltPublic = {
      getSession: () => loadSession(),
      publishById: async (id: string) => {
        const session = loadSession()
        if (!session) throw new Error('no ATProto session')
        const rec = await loadRecipeById(id)
        if (!rec) throw new Error(`recipe not found: ${id}`)
        const client = new AtprotoClient(session.pdsUrl, {
          onSessionRefresh: (s) => saveSession(s),
        })
        return publishRecipe(client, session, identity, { ...rec, id })
      },
      unpublishById: async (id: string) => {
        const session = loadSession()
        if (!session) throw new Error('no ATProto session')
        const client = new AtprotoClient(session.pdsUrl, {
          onSessionRefresh: (s) => saveSession(s),
        })
        await unpublishRecipe(client, session, id)
      },
      setVisibilityById: async (id: string, tier: VisibilityTier) => {
        const rec = await loadRecipeById(id)
        if (!rec) throw new Error(`recipe not found: ${id}`)
        await handleSetVisibilityRef.current(id, rec, tier)
      },
      search: (q?: string, ingredients?: string[] | string) =>
        searchAppView(loadAppViewUrl(), { q, ingredients }),
    }
  }, [identity, loadRecipeById])

  // Wave 3 debug hooks (e2e proof): window.__ltSecrets, installed once
  // at mount — same pattern as __ltPublic. Gated by
  // DEBUG_HOOKS_ENABLED (src/debugHooks.ts): CI proof builds only; the
  // published artifact never installs this. readSecret answers from
  // the in-memory mirror (the app's read path); readSecureStore reads
  // the Keystore directly (the migration proof's backing check).
  // Values are exposed only to the proof harness in debug builds —
  // the proof scripts report presence booleans and digests, never
  // values. flush() drains the async Keystore persist queue before
  // a proof force-stops the app.
  useEffect(() => {
    if (!DEBUG_HOOKS_ENABLED) return
    const w = window as unknown as { __ltSecrets?: unknown }
    w.__ltSecrets = {
      available: () => isSecureStoreAvailable(),
      initReport: () => lastInitReport(),
      status: () => secretsStatus(),
      readSecret: (key: string) => secretKv.getItem(key),
      readSecureStore: (key: string) => readSecureStoreRaw(key),
      localStorageHas: (key: string) => {
        try {
          return localStorage.getItem(key) !== null
        } catch {
          return false
        }
      },
      flush: () => flushSecrets(),
    }
  }, [])

  // Localhost API (E9): register the host the API router executes
  // against — wired to the very flows the UI uses, so an API write
  // republishes/unpublishes/unshares exactly like an in-app one — and
  // start the loopback server if the user enabled it in Developer
  // settings. Runs when the identity lands; the server then lives and
  // dies with the app process.
  useEffect(() => {
    if (!identity) return
    setLocalApiHost(
      createLocalApiHost({
        applyUpdate: (id, input) => applyRecipeUpdateRef.current(id, input),
        applyDelete: async (id) => {
          try {
            return await performDeleteRef.current(id)
          } catch (e) {
            if (e instanceof PublicCopyLiveError || e instanceof WrongAccountError) {
              throw new LocalApiError(422, e.message)
            }
            throw e
          }
        },
        applyVisibility: async (id, recipe, tier) => {
          try {
            return await applyVisibilityRef.current(id, recipe, tier)
          } catch (e) {
            if (e instanceof PublicCopyLiveError || e instanceof WrongAccountError) {
              throw new LocalApiError(422, e.message)
            }
            if (e instanceof VisibilitySessionError) {
              throw new LocalApiError(
                422,
                "That recipe can't be made public yet: no publishing " +
                  'account is signed in on this device. Sign in under ' +
                  'Publishing in the app first.',
              )
            }
            throw e
          }
        },
        canPublish: () => loadSession() != null,
        getIdentityDid: async () => identityRef.current?.did ?? null,
        onChanged: () => {
          void refresh()
        },
      }),
    )
    void syncLocalApiServer().catch((e) => {
      console.warn('localhost API start failed', e)
      addNotice('local-api-start')
    })
  }, [identity, refresh, addNotice])

  /**
   * Bulk import (Import panel): recipes arrive fully validated by the
   * importer registry, so creation here is atomic, best-effort (H11) —
   * a mid-loop store failure rolls back what was already created and
   * says so, instead of leaving a partial import behind. No navigation:
   * the panel reports the imported titles.
   */
  /**
   * Bulk import (Import panel): recipes arrive fully validated by the
   * importer registry, so creation here is atomic, best-effort (H11) —
   * a mid-loop store failure rolls back what was already created and
   * says so, instead of leaving a partial import behind. No navigation:
   * the panel reports the imported titles.
   *
   * Provenance + ids (2026-11-28 fix wave): an own export re-imported
   * while the original is still in the cookbook is a duplicate, not a
   * second copy — a fresh id would orphan the original's public record
   * on re-publish — so it is skipped and reported. Otherwise the
   * export's own id is reused when free, and a received copy's
   * provenance is recorded under its new id, so it can never be
   * published or shared onward as the importer's own. Returns null on
   * failure (the error is already surfaced); the panel then reports
   * nothing instead of a false success.
   */
  const handleImportRecipes = useCallback(
    async (
      inputs: RecipeInput[],
      timestamps?: (SourceTimestamps | undefined)[],
      extra?: {
        provenance?: (ImportProvenance | undefined)[]
        sourceIds?: (string | undefined)[]
      },
    ): Promise<{ importedTitles: string[]; skippedTitles: string[] } | null> => {
      const repo = getRepo()
      const index = await getOrCreateIndex(repo)
      const snap = await index.doc()
      const existing = new Set(Object.keys(snap?.recipes ?? {}))
      const kept: {
        input: RecipeInput
        ts: SourceTimestamps | undefined
        prov: ImportProvenance | undefined
        sourceId: string | undefined
      }[] = []
      const skippedTitles: string[] = []
      inputs.forEach((input, i) => {
        const sourceId = extra?.sourceIds?.[i]
        if (sourceId && existing.has(sourceId)) {
          skippedTitles.push(input.title)
          return
        }
        kept.push({
          input,
          ts: timestamps?.[i],
          prov: extra?.provenance?.[i],
          sourceId,
        })
      })
      let ids: string[]
      try {
        // M24: source timestamps ride through, so an import of a
        // backup keeps its original times instead of "now".
        ids = await createRecipesAtomic(
          repo,
          index,
          kept.map((k) => k.input),
          kept.map((k) => k.ts),
          kept.map((k) => k.sourceId),
        )
      } catch (e) {
        setError(friendlyError(e))
        return null
      }
      kept.forEach((k, j) => {
        if (!k.prov || ids[j] === undefined) return
        recordReceivedProvenance(ids[j], {
          ownerDid: k.prov.ownerDid,
          ...(k.prov.ownerClaim ? { ownerClaim: k.prov.ownerClaim } : {}),
          ownerName: k.prov.ownerName ?? '',
          recipeId: k.prov.recipeId ?? k.sourceId ?? '',
          receivedAt: new Date().toISOString(),
        })
      })
      await refresh()
      return { importedTitles: kept.map((k) => k.input.title), skippedTitles }
    },
    [refresh],
  )

  const handleShare = useCallback(async (id: string) => {
    try {
      const summary = summaries.find((s) => s.id === id)
      // H5: pass the owner's DID so the payload is v2 and guests
      // record provenance (a guest can never re-publish it as their
      // own). Without an identity there is no owner to name, so the
      // payload falls back to v1, ungated until re-shared.
      const payload = await shareRecipe(
        id,
        summary?.title ?? 'Shared recipe',
        undefined,
        undefined,
        identityRef.current?.did,
      )
      setSharePayload(payload)
    } catch (e) {
      setError(friendlyError(e))
    }
  }, [summaries])

  /**
   * "Stop sharing" from the share modal: leave the P2P room without
   * deleting the recipe (leaveShare destroys the provider and deletes
   * the share record; the recipe stays). One tap, like the private flip
   * — re-sharing is one tap too.
   */
  const handleStopSharing = useCallback(async (id: string) => {
    // N-E: the room is left either way, but a share record that could
    // not be removed (damaged share list) may come back — say so
    // instead of reporting success.
    let shareRecordLeft: boolean
    try {
      shareRecordLeft = leaveShare(id)
    } catch (e) {
      setError(friendlyError(e))
      return
    }
    if (!shareRecordLeft) {
      setError(
        'The share record could not be removed — the saved share list is damaged. Restore from an encrypted backup to recover it.',
      )
      return
    }
    setSharePayload(null)
    await refresh()
  }, [refresh])

  /**
   * Hub list/active hub changed (Phase 4): rebuild every network provider
   * against the new endpoints. Providers are the ONLY thing rebuilt — docs,
   * share records, friends, and identity are hub-independent, so the switch
   * loses nothing.
   */
  const handleHubsChanged = useCallback(async () => {
    destroyAllShareProviders()
    disconnectAllFriendChannels()
    await rejoinShares().catch((e) => console.warn('rejoin shares after hub change failed', e))
    await rejoinFriendChannels().catch((e) =>
      console.warn('rejoin friend channels after hub change failed', e),
    )
  }, [])

  /**
   * H9: discard one damaged store's live value, after an explicit
   * confirm. The quarantine copy keeps the bytes, so this loses
   * nothing recoverable; the store heals to its absent/default state
   * (re-enter hubs, re-publish, re-enable the API, or restore from
   * backup afterwards). Never offered for the identity key — the
   * blocking identity-damaged screen is the only identity-damage UI.
   */
  const handleDiscardCorrupt = useCallback(
    (entry: CorruptStoreEntry) => {
      if (entry.key === IDENTITY_SECRET_KEY) return
      const label = corruptStoreLabel(entry.key)
      setPendingConfirm({
        title: `Discard the damaged ${label}?`,
        message:
          `The damaged copy is preserved under ${entry.quarantineKey}, ` +
          `but this device will forget the ${label} as it was — you will need to re-enter it, or restore it from a backup.`,
        confirmLabel: 'Discard',
        danger: true,
        run: () => {
          discardCorruptStore(secretKv, entry.key)
          setCorruptStores(listCorruptStores())
          void refresh()
        },
      })
    },
    [refresh],
  )

  const handleJoined = useCallback(async () => {
    setJoinOpen(false)
    await refresh()
  }, [refresh])

  // Wave 7 (U-H1 + U-L5): which backup nudge, if any, the list view
  // shows. Shares are re-read with every list refresh (share/stop/
  // join all refresh), so the summaries are a sound invalidation key.
  const nudge: BackupNudgeKind | null = backupNudgeKind(
    summaries.length,
    lastBackup,
    nudgeDismissals,
  )
  const sharedRecipeIds = useMemo(
    () => new Set(loadShares().map((s) => s.recipeId)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summaries],
  )
  const sharedRooms = useMemo(
    () => new Map(loadShares().map((s) => [s.recipeId, s.room])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summaries],
  )
  const friendsShareCounts = useMemo(
    () =>
      new Map(
        summaries.map((s) => [s.id, (getRecipeKey(s.id)?.friends ?? []).length]),
      ),
    [summaries],
  )
  const dismissBackupNudge = (kind: BackupNudgeKind) => {
    setNudgeDismissals(dismissNudge(kind, lastBackup?.at ?? null))
  }
  const refreshBackupState = useCallback(() => {
    setLastBackup(loadLastBackup())
    setNudgeDismissals(loadNudgeDismissals())
  }, [])

  if (!ready) {
    return (
      <div className="app">
        <div className="view">
          <p className="empty">Loading your recipes…</p>
        </div>
      </div>
    )
  }

  // H8: blocking identity-damaged state. The stored identity key is
  // unreadable, and no fresh identity was minted — minting one would
  // orphan every friend and published recipe. Nothing identity-shaped
  // runs from here (no pairing, publishing, sharing, or localhost
  // API); the only way forward is restoring from an encrypted backup,
  // which replaces the damaged key with the backed-up one and reloads
  // the app. Recipes on this device are untouched by the damage, and
  // the damaged key itself was preserved (quarantine key below).
  if (identityDamaged) {
    return (
      <div className="app">
        <div className="view">
          <h2>Your device identity is damaged</h2>
          <p>
            The key that identifies this device could not be read
            ({identityDamaged.reason}). A new identity was <strong>not</strong>{' '}
            created: a new one would look like a stranger to your friends
            and to your published recipes, and the old connections could
            not be recovered.
          </p>
          {identityDamaged.quarantineKey && (
            <p>
              The damaged key was preserved, not deleted (
              <code>{identityDamaged.quarantineKey}</code>).
            </p>
          )}
          <p>
            <strong>Restore from an encrypted backup</strong> to recover
            your identity, friends, and shares. If you have no backup
            file, the previous identity — and the friend connections
            tied to it — cannot be recovered.
          </p>
          <p>
            If you have no backup, the only way forward is outside the
            app: {isNativeApp()
              ? "clear this app's data in Android Settings, or uninstall and reinstall the app"
              : "clear this site's data in your browser settings"}
            . That gives this device a fresh
            identity — your old friends will see a stranger, and old
            shared recipes can no longer be opened. Only do this when
            you accept losing the old identity for good.
          </p>
          <div className="modal-actions">
            <button
              className="primary"
              data-testid="identity-damaged-restore"
              onClick={() => setBackupOpen(true)}
            >
              Restore from backup
            </button>
          </div>
          {backupOpen && (
            <BackupPanel
              identity={null}
              onClose={() => setBackupOpen(false)}
              onRestored={() => void refresh()}
            />
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="app">
      <LiveRegion
        message={[error, ...startupNotices].filter(Boolean).join(' ')}
      />
      {error && <p className="status error">{error}</p>}
      {!cooking && startupNotices.length > 0 && (
        <div className="status" data-testid="startup-notices">
          <strong>Something didn’t finish at startup.</strong>{' '}
          The cookbook itself is fine — but:
          <ul>
            {startupNotices.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
          <div className="modal-actions">
            <button
              className="ghost"
              data-testid="dismiss-startup-notices"
              onClick={() => setStartupNotices([])}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {secretsDegraded && !secretsBannerDismissed && !cooking && (
        <div className="status error" data-testid="secrets-degraded-banner">
          <strong>Your secrets are stored as plain text on {platformCopy().device}.</strong>{' '}
          {platformCopy().plainSecretsWarning}
          <div className="modal-actions">
            <button
              className="primary"
              data-testid="secrets-degraded-backup"
              onClick={() => setBackupOpen(true)}
            >
              Open backup &amp; restore
            </button>
            <button
              className="ghost"
              data-testid="dismiss-secrets-degraded"
              onClick={dismissSecretsBanner}
            >
              Dismiss (won’t show again on {platformCopy().device})
            </button>
          </div>
        </div>
      )}
      {corruptStores.length > 0 && (
        <div className="status error" data-testid="corrupt-stores-banner">
          <strong>Some saved data could not be read.</strong>{' '}
          The original data was preserved and nothing was overwritten.
          Restore from an encrypted backup to recover it.
          <ul>
            {corruptStores.map((entry) => (
              <li key={entry.key}>
                {corruptStoreLabel(entry.key)} — damaged (
                {entry.reason}); preserved as{' '}
                <code>{entry.quarantineKey}</code>.{' '}
                <button
                  className="ghost"
                  data-testid={`discard-corrupt-${entry.key}`}
                  onClick={() => handleDiscardCorrupt(entry)}
                >
                  Discard damaged copy
                </button>
              </li>
            ))}
          </ul>
          <div className="modal-actions">
            <button
              className="primary"
              data-testid="corrupt-stores-restore"
              onClick={() => setBackupOpen(true)}
            >
              Open backup &amp; restore
            </button>
          </div>
        </div>
      )}
      {persistenceDegraded && (
        <div className="status error" data-testid="persistence-degraded-banner">
          <strong>Your recipes are not being saved on this device.</strong>{' '}
          The app could not use its on-device storage, so recipes work for
          this session only and will be gone after a reload or restart. Free
          up space on the device and reload to try again — and export a
          backup before you leave, so nothing is lost.
          <div className="modal-actions">
            <button
              className="primary"
              data-testid="persistence-degraded-reload"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </div>
        </div>
      )}
      {nudge && !cooking && (
        <div className="status" data-testid="backup-nudge">
          <strong>
            {nudge === 'first' && 'You have your first recipe — back it up now.'}
            {nudge === 'ten' &&
              `You have ${summaries.length} recipes and no backup yet.`}
            {nudge === 'changed' &&
              lastBackup &&
              `You've added ${summaries.length - lastBackup.recipeCount} recipe${summaries.length - lastBackup.recipeCount === 1 ? '' : 's'} since your last backup on ${new Date(lastBackup.at).toLocaleDateString()}.`}
          </strong>{' '}
          {nudge === 'changed'
            ? 'Back up again so the new ones are safe too.'
            : platformCopy().lossWarning}
          <div className="modal-actions">
            <button
              className="primary"
              data-testid="backup-nudge-open"
              onClick={() => setBackupOpen(true)}
            >
              Open backup &amp; restore
            </button>
            <button
              className="ghost"
              data-testid="dismiss-backup-nudge"
              onClick={() => dismissBackupNudge(nudge)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {view.name === 'list' && (
        <RecipeList
          recipes={summaries}
          onOpen={openDetail}
          onNew={() => setView({ name: 'new' })}
          onJoin={() => setJoinOpen(true)}
          onFriends={() => setFriendsOpen(true)}
          onImport={() => setImportOpen(true)}
          onDiscover={() => setDiscoverOpen(true)}
          onHubs={() => setHubsOpen(true)}
          onBackup={identity ? () => setBackupOpen(true) : undefined}
          onDeveloper={() => setDeveloperOpen(true)}
          sharedRecipeIds={sharedRecipeIds}
          sharedRooms={sharedRooms}
          friendsShareCounts={friendsShareCounts}
        />
      )}
      {view.name === 'detail' && current && (
        <RecipeDetail
          recipe={current}
          onEdit={() => setView({ name: 'edit', id: view.id })}
          onDelete={() => void handleDelete(view.id)}
          onShare={() => void handleShare(view.id)}
          onShareFriends={() => setFriendShareId(view.id)}
          onBack={() => setView({ name: 'list' })}
          onSetVisibility={(r, tier) => void handleSetVisibility(view.id, r, tier)}
          onOpenPublishSettings={() => setPublishSettingsOpen(true)}
          friendsShareCount={(getRecipeKey(view.id)?.friends ?? []).length}
          sharedRoom={getShare(view.id)?.room}
          onCookingChange={setCooking}
        />
      )}
      {view.name === 'new' && (
        <RecipeForm
          initial={emptyInput}
          heading="New recipe"
          showUrlImport
          onSave={handleCreate}
          onCancel={() => setView({ name: 'list' })}
        />
      )}
      {view.name === 'edit' && current && (
        <RecipeForm
          initial={{
            title: current.title,
            ingredients: current.ingredients,
            steps: current.steps,
            photos: current.photos,
            prepMinutes: current.prepMinutes,
            cookMinutes: current.cookMinutes,
            description: current.description,
            recipeYield: current.recipeYield,
            tags: current.tags,
            author: current.author,
          }}
          heading="Edit recipe"
          showUrlImport={false}
          onSave={(input) => handleUpdate(view.id, input)}
          onCancel={() => void openDetail(view.id)}
        />
      )}
      {sharePayload && (
        <ShareModal
          payload={sharePayload}
          onClose={() => setSharePayload(null)}
          onStopSharing={() => void handleStopSharing(sharePayload.recipeId)}
        />
      )}
      {joinOpen && (
        <JoinModal onJoined={() => void handleJoined()} onClose={() => setJoinOpen(false)} />
      )}
      {friendsOpen && identity && (
        <FriendsPanel
          identity={identity}
          onClose={() => setFriendsOpen(false)}
          onOpenRecipe={(localId) => void openDetail(localId)}
          onChanged={() => void refresh()}
        />
      )}
      {publishSettingsOpen && (
        <PublishSettingsModal
          identity={identity}
          onClose={() => setPublishSettingsOpen(false)}
        />
      )}
      {importOpen && (
        <ImportPanel
          onClose={() => setImportOpen(false)}
          onImported={handleImportRecipes}
          ownDid={identity?.did ?? null}
        />
      )}
      {backupOpen && identity && (
        <BackupPanel
          identity={identity}
          onClose={() => setBackupOpen(false)}
          onRestored={() => void refresh()}
          recipeCount={summaries.length}
          onBackedUp={refreshBackupState}
        />
      )}
      {discoverOpen && (
        <DiscoverPanel
          onClose={() => setDiscoverOpen(false)}
          onSaveCopy={handleCreate}
        />
      )}
      {hubsOpen && (
        <HubSettingsModal
          onClose={() => setHubsOpen(false)}
          onChanged={() => void handleHubsChanged()}
        />
      )}
      {developerOpen && (
        <LocalApiSettingsModal onClose={() => setDeveloperOpen(false)} />
      )}
      {friendShareId && identity && (
        <FriendShareModal
          recipeId={friendShareId}
          recipeTitle={summaries.find((r) => r.id === friendShareId)?.title || 'Untitled'}
          identity={identity}
          onClose={() => setFriendShareId(null)}
          onDone={() => {
            setFriendShareId(null)
            void refresh()
          }}
        />
      )}
      {pendingConfirm && (
        <ConfirmDialog
          title={pendingConfirm.title}
          message={pendingConfirm.message}
          confirmLabel={pendingConfirm.confirmLabel}
          danger={pendingConfirm.danger}
          onConfirm={() => {
            const c = pendingConfirm
            setPendingConfirm(null)
            void c.run()
          }}
          onCancel={() => setPendingConfirm(null)}
        />
      )}
    </div>
  )
}
