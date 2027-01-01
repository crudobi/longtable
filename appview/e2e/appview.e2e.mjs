/**
 * AppView e2e against the local ATProto testnet.
 *
 *   npm run test:e2e
 *
 * Requires the testnet to be up (PDS on :2583, PLC on :2582) and seeded
 * accounts at <LT_ROOT>/ops/longtable-atproto/accounts.json
 * ({author:{handle,password,did}, attacker:{handle,password,did}}).
 *
 * Flow: start the AppView in-process (APPVIEW_E2E_PORT, default 3211;
 * CI uses a dedicated port because the fleet TLS proxy holds 3211)
 * with a temp DB -> author
 * publishes a device-signed recipe (binding first) -> poll search until
 * the firehose->verify->index path surfaces it (latency printed) ->
 * /recipe/ + /search must carry deviceDid/deviceSignature/deviceKey ->
 * attacker publishes a same-named recipe, signed under their OWN binding
 * (both must appear, each under its own DID) -> ingestClaim a forged
 * record in the author's name (must be rejected, never searchable) ->
 * author publishes a TAMPERED record (genuine signature, altered
 * content) in their own repo (must be dropped at ingest, counted in
 * stats.signatureRejected, never searchable, 404 on /recipe/) -> author
 * deletes the record (must disappear from search).
 */
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AtpAgent } from '@atproto/api'
import { createAppView } from '../server.mjs'
import {
  canonicalRecipeHashHex,
  recipeSignatureMessage,
  pubkeyBindingMessage,
  pubkeyRkeyForDeviceDid,
  didKeyFromPublicKeyBytes,
} from '../device-signature.mjs'

const PDS_URL = process.env.PDS_URL ?? 'http://localhost:2583'
const PLC_URL = process.env.PLC_URL ?? 'http://localhost:2582'
const PORT = Number(process.env.APPVIEW_E2E_PORT ?? 3211)
const BASE = `http://localhost:${PORT}`
const LT_ROOT =
  process.env.LT_ROOT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const ACCOUNTS_FILE =
  process.env.ACCOUNTS_FILE ?? path.join(LT_ROOT, 'ops/longtable-atproto/accounts.json')
const COLLECTION = 'kitchen.longtable.recipe'
const TIMEOUT_MS = 90_000

let failures = 0
function check(label, cond, detail = '') {
  if (cond) {
    console.log(`PASS ${label}`)
  } else {
    failures++
    console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

async function getJson(p) {
  const res = await fetch(`${BASE}${p}`)
  if (!res.ok) throw new Error(`GET ${p} -> HTTP ${res.status}`)
  return res.json()
}

async function waitFor(label, fn, timeoutMs = TIMEOUT_MS) {
  const start = Date.now()
  for (;;) {
    try {
      const v = await fn()
      if (v) return { value: v, ms: Date.now() - start }
    } catch {
      // not yet; keep polling
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for: ${label}`)
    await new Promise((r) => setTimeout(r, 500))
  }
}

function recipeRecord(name, longtableId, ingredients) {
  const now = new Date().toISOString()
  return {
    $type: COLLECTION,
    name,
    description: 'e2e recipe',
    ingredients,
    instructions: ['Prep.', 'Cook.', 'Serve.'],
    tags: ['e2e'],
    longtableId,
    createdAt: now,
    updatedAt: now,
  }
}

async function login(account) {
  const agent = new AtpAgent({ service: PDS_URL })
  await agent.login({ identifier: account.handle, password: account.password })
  return agent
}

// The e2e publishes through raw createRecord (not the app UI), so it must
// do the device's job itself: mint a device keypair, publish the pubkey
// binding, and sign each recipe record — otherwise the AppView's
// device-signature gate (C2) correctly drops every record as unsigned.
// Keys are node:crypto Ed25519 (independent signer from the libsodium
// verifier), fresh per run; each run's binding is a NEW per-device
// record (H-N1), so old runs' bindings persist in the repo — revocation
// (deleting a device's binding) is a separate feature, not this script.
function makeDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const publicKeyBytes = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32))
  return {
    privateKey,
    publicKeyBytes,
    deviceDid: didKeyFromPublicKeyBytes(publicKeyBytes),
    devicePublicKey: Buffer.from(publicKeyBytes).toString('base64'),
  }
}

function signMsg(device, message) {
  return crypto.sign(null, Buffer.from(message, 'utf8'), device.privateKey).toString('base64')
}

async function publishBinding(agent, account, device) {
  // Per-device rkey (H-N1): the binding lives at the rkey derived from
  // the deviceDid, so a second device adds its own binding instead of
  // overwriting the first device's.
  await agent.com.atproto.repo.putRecord({
    repo: account.did,
    collection: 'kitchen.longtable.pubkey',
    rkey: pubkeyRkeyForDeviceDid(device.deviceDid),
    record: {
      $type: 'kitchen.longtable.pubkey',
      deviceDid: device.deviceDid,
      devicePublicKey: device.devicePublicKey,
      signature: signMsg(
        device,
        pubkeyBindingMessage(account.did, device.deviceDid, device.devicePublicKey),
      ),
      createdAt: new Date().toISOString(),
    },
  })
}

function signedRecipeRecord(device, accountDid, name, longtableId, ingredients) {
  const record = recipeRecord(name, longtableId, ingredients)
  const hashHex = canonicalRecipeHashHex(record)
  return {
    ...record,
    deviceDid: device.deviceDid,
    // Sec L11: the signer emits the v2 message, bound to createdAt.
    deviceSignature: signMsg(
      device,
      recipeSignatureMessage(accountDid, record.longtableId, hashHex, record.createdAt),
    ),
  }
}

// F4 (2026-12-31 review): publish exactly like the app does —
// putRecord at rkey === longtableId. Ingest S16 rejects any record
// whose rkey is not its longtableId (the device signature binds the
// id, not the rkey), so the old createRecord sites (server-minted
// TID rkey) were all dropped as rkey-longtableId-mismatch and this
// script timed out. Every recipe publish goes through here.
async function publishRecipe(agent, account, record) {
  const res = await agent.com.atproto.repo.putRecord({
    repo: account.did,
    collection: COLLECTION,
    rkey: record.longtableId,
    record,
  })
  return { uri: res.data.uri, rkey: record.longtableId }
}

async function main() {
  // Gate: testnet must be up.
  try {
    const h = await fetch(`${PDS_URL}/xrpc/_health`)
    if (!h.ok) throw new Error(`HTTP ${h.status}`)
  } catch (err) {
    console.log(`FAIL testnet PDS not reachable at ${PDS_URL} (${err.message}) — is the testnet up?`)
    process.exit(1)
  }
  const accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'))
  const { author, attacker } = accounts
  if (!author?.did || !attacker?.did) {
    console.log(`FAIL accounts file ${ACCOUNTS_FILE} missing author/attacker DIDs`)
    process.exit(1)
  }
  console.log(`author=${author.did} attacker=${attacker.did}`)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'appview-e2e-'))
  const app = createAppView({
    dbPath: path.join(tmpDir, 'appview.db'),
    pdsUrl: PDS_URL,
    plcUrl: PLC_URL,
  })
  await app.listen(PORT)
  app.ingestor.startFirehose()
  console.log(`appview on :${PORT}, db=${tmpDir}/appview.db, fts5=${app.index.ftsEnabled}`)

  let authorUri, authorRkey, attackerUri, attackerRkey
  try {
    const health = await getJson('/health')
    check('health endpoint', health.ok === true)

    // --- author publishes ---
    const authorAgent = await login(author)
    const authorDevice = makeDevice()
    await publishBinding(authorAgent, author, authorDevice)
    const t0 = Date.now()
    const created = await publishRecipe(
      authorAgent,
      author,
      signedRecipeRecord(authorDevice, author.did, 'AppView Borscht', 'e2e-borscht-author', ['3 beets', '1 onion']),
    )
    authorUri = created.uri
    authorRkey = created.rkey
    console.log(`author published ${authorUri}`)

    const found = await waitFor('author recipe in /search?q=Borscht', async () => {
      const s = await getJson('/search?q=Borscht')
      return s.results.find((r) => r.uri === authorUri)
    })
    console.log(`ingest latency (publish -> searchable): ${Date.now() - t0}ms (poll wait ${found.ms}ms)`)
    check('author recipe searchable by name', !!found.value)
    check('author recipe attributed to author DID', found.value.did === author.did)

    const byIng = await getJson('/search?ingredients=beets,onion')
    check(
      'author recipe searchable by ingredients AND (beets,onion)',
      byIng.results.some((r) => r.uri === authorUri),
      JSON.stringify(byIng.results.map((r) => r.uri)),
    )
    const byIngMiss = await getJson('/search?ingredients=beets,rice')
    check(
      'ingredient AND excludes non-matching (beets,rice)',
      !byIngMiss.results.some((r) => r.uri === authorUri),
    )

    const full = await getJson(`/recipe/${encodeURIComponent(author.did)}/${authorRkey}`)
    check('GET /recipe returns full record', full.name === 'AppView Borscht' && full.did === author.did)
    check(
      'GET /recipe serves deviceDid/deviceSignature/deviceKey',
      full.deviceDid === authorDevice.deviceDid &&
        full.deviceKey === authorDevice.devicePublicKey &&
        typeof full.deviceSignature === 'string' &&
        full.deviceSignature.length > 0,
      JSON.stringify({ deviceDid: full.deviceDid, deviceKey: full.deviceKey }),
    )
    check(
      'search summary carries the same signature fields',
      found.value.deviceDid === authorDevice.deviceDid &&
        found.value.deviceKey === authorDevice.devicePublicKey &&
        typeof found.value.deviceSignature === 'string',
      JSON.stringify(found.value),
    )

    // --- H-N1: a second device publishes its own binding + recipe ---
    // The second device must NOT un-index the first device's recipe:
    // both bindings coexist (per-device rkeys) and both recipes stay
    // searchable, each under its own deviceDid/deviceKey.
    const authorDevice2 = makeDevice()
    await publishBinding(authorAgent, author, authorDevice2)
    const createdSecond = await publishRecipe(
      authorAgent,
      author,
      signedRecipeRecord(authorDevice2, author.did, 'AppView Borscht Two', 'e2e-borscht-author-2', ['1 beet', '1 potato']),
    )
    const authorUri2 = createdSecond.uri
    console.log(`author second device published ${authorUri2}`)
    const bothDevices = await waitFor('both author-device recipes in search', async () => {
      const s = await getJson('/search?q=Borscht')
      const a = s.results.find((r) => r.uri === authorUri)
      const b = s.results.find((r) => r.uri === authorUri2)
      return a && b ? { a, b } : null
    })
    check('second device publish keeps first device recipe searchable (H-N1)', !!bothDevices.value)
    check(
      'second device recipe carries its own deviceDid/deviceKey',
      bothDevices.value?.b.deviceDid === authorDevice2.deviceDid &&
        bothDevices.value?.b.deviceKey === authorDevice2.devicePublicKey,
      JSON.stringify(bothDevices.value?.b),
    )

    // --- attacker publishes a same-named recipe in their OWN repo ---
    const attackerAgent = await login(attacker)
    const attackerDevice = makeDevice()
    await publishBinding(attackerAgent, attacker, attackerDevice)
    const created2 = await publishRecipe(
      attackerAgent,
      attacker,
      signedRecipeRecord(attackerDevice, attacker.did, 'AppView Borscht', 'e2e-borscht-attacker', ['2 beets', '1 carrot']),
    )
    attackerUri = created2.uri
    attackerRkey = created2.rkey
    console.log(`attacker published ${attackerUri}`)

    const both = await waitFor('both recipes in search', async () => {
      const s = await getJson('/search?q=Borscht')
      const a = s.results.find((r) => r.uri === authorUri)
      const b = s.results.find((r) => r.uri === attackerUri)
      return a && b ? { a, b } : null
    })
    check('same-named recipes from both authors are searchable', !!both.value)
    check(
      'authorship comes from the repo, never record content',
      both.value.a.did === author.did && both.value.b.did === attacker.did,
      `author-row did=${both.value.a.did}, attacker-row did=${both.value.b.did}`,
    )
    const authorPage = await getJson(`/author/${encodeURIComponent(attacker.did)}`)
    check(
      'GET /author/:did lists only that author',
      authorPage.results.length >= 1 && authorPage.results.every((r) => r.did === attacker.did),
    )

    // --- forged claim: a record in the author's name that was never in their repo ---
    const statsBefore = await getJson('/stats')
    const forged = recipeRecord('Forged Borscht', 'e2e-forged', ['99 beets'])
    const claim = await app.ingestor.ingestClaim({
      did: author.did,
      collection: COLLECTION,
      rkey: 'forgedborscht1',
      record: forged,
    })
    check('ingestClaim rejects the forged record', claim.indexed === false, JSON.stringify(claim))
    const forgedSearch = await getJson('/search?q=Forged')
    check('forged recipe absent from search', forgedSearch.results.length === 0)
    const stats = await getJson('/stats')
    check('stats.rejected >= 1 after forged claim', stats.rejected >= 1, JSON.stringify(stats))
    check(
      'forged claim indexed nothing (total unchanged)',
      stats.total === statsBefore.total,
      `before=${statsBefore.total} after=${stats.total}`,
    )

    // --- tampered record: in the author's OWN repo, genuine signature, altered content ---
    // The PDS accepts it (the repo commit signature is the PDS's own), so
    // this is the AppView-level forgery: the device signature must fail
    // and the record must never be indexed.
    const statsBeforeTamper = await getJson('/stats')
    const genuineRec = await authorAgent.com.atproto.repo.getRecord({
      repo: author.did,
      collection: COLLECTION,
      rkey: authorRkey,
    })
    // The tampered copy needs its OWN longtableId (rkey === longtableId
    // under S16; reusing the genuine id would overwrite the genuine
    // record). The copied deviceSignature was made over the genuine
    // id + content hash, so it fails verification for this record on
    // both counts — still a signature rejection, never indexed.
    const tampered = {
      ...genuineRec.data.value,
      longtableId: 'e2e-borscht-tampered',
      ingredients: [...genuineRec.data.value.ingredients, '1 cup motor oil'],
    }
    const tamperedCreated = await publishRecipe(authorAgent, author, tampered)
    const tamperedRkey = tamperedCreated.rkey
    console.log(`author published tampered record ${tamperedCreated.uri} (genuine signature, altered ingredients)`)
    const tamperRejected = await waitFor('tampered record rejected (stats.signatureRejected increases)', async () => {
      const s = await getJson('/stats')
      return s.signatureRejected > (statsBeforeTamper.signatureRejected ?? 0) ? s : null
    })
    check('tampered record counted as signature-rejected', !!tamperRejected.value, JSON.stringify(tamperRejected.value))
    const tamperedSearch = await getJson('/search?q=Borscht')
    check('tampered record absent from search', !tamperedSearch.results.some((r) => r.rkey === tamperedRkey))
    const tamperedGet = await fetch(`${BASE}/recipe/${encodeURIComponent(author.did)}/${tamperedRkey}`)
    check('tampered record 404s on /recipe/', tamperedGet.status === 404)
    const stillThere = await getJson('/search?q=Borscht')
    check('genuine recipe still searchable after tamper rejection', stillThere.results.some((r) => r.uri === authorUri))

    // --- author deletes -> reconcile diff removes it from search ---
    await authorAgent.com.atproto.repo.deleteRecord({
      repo: author.did,
      collection: COLLECTION,
      rkey: authorRkey,
    })
    console.log(`author deleted ${authorUri}`)
    await waitFor('author recipe gone from search', async () => {
      const s = await getJson('/search?q=Borscht')
      return !s.results.some((r) => r.uri === authorUri) ? true : null
    })
    check('deleted recipe disappears from search', true)
    const after = await getJson('/search?q=Borscht')
    check('attacker recipe still searchable after author delete', after.results.some((r) => r.uri === attackerUri))
  } catch (err) {
    failures++
    console.log(`FAIL e2e error: ${err?.stack ?? err}`)
  } finally {
    // Best-effort cleanup so reruns start clean: delete the attacker's
    // record, plus any 'AppView Borscht' records left in the author's repo
    // by an earlier interrupted run.
    try {
      if (attackerUri) {
        const attackerAgent = await login(attacker)
        await attackerAgent.com.atproto.repo.deleteRecord({
          repo: attacker.did,
          collection: COLLECTION,
          rkey: attackerRkey,
        })
      }
    } catch {
      // ignore cleanup errors
    }
    try {
      const authorAgent = await login(author)
      const listed = await authorAgent.com.atproto.repo.listRecords({
        repo: author.did,
        collection: COLLECTION,
        limit: 100,
      })
      for (const rec of listed.data.records) {
        if (typeof rec.value?.name === 'string' && rec.value.name.startsWith('AppView Borscht')) {
          await authorAgent.com.atproto.repo.deleteRecord({
            repo: author.did,
            collection: COLLECTION,
            rkey: rec.uri.split('/').pop(),
          })
        }
      }
    } catch {
      // ignore cleanup errors
    }
    await app.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  console.log(failures === 0 ? 'E2E RESULT: ALL PASS' : `E2E RESULT: ${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
}

await main()
