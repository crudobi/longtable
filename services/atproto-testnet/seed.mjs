// Seed the local ATProto testnet with the two Longtable proof accounts.
//
// Creates (or, if they already exist, logs into) on the local PDS:
//   author:   olga.test    / olga@test.local
//   attacker: mallory.test / mallory@test.local
// The password comes from LT_SEED_PASSWORD when set; otherwise a random
// one is generated per run and printed only when an account is actually
// created this run (see the end of this file).
// There is deliberately no default password: this script is also the
// documented way hub operators create their starter accounts, so a
// shipped constant would be a published credential for every hub.
// Writes handles/passwords/DIDs to the accounts file:
//   { author: { handle, password, did }, attacker: { handle, password, did } }
//
// The testnet is ephemeral — every restart of start.mjs mints brand-new
// DIDs — so this script must be re-run after each start. It is idempotent
// within a single testnet lifetime: re-running it logs in instead of
// failing on "handle already taken" and refreshes the DIDs in the file.
//
// Seed/PLC divergence (Wave 1 CI incident, 2026-12-31): if the PDS
// data directory persisted across a restart but the in-memory PLC did
// not, login still succeeds while the PLC knows none of the DIDs —
// seeding used to report success and the AppView then indexed
// nothing. Seed now verifies the PLC knows each seeded DID (PLC_URL,
// or derived as the loopback port below PDS_URL) BEFORE writing the
// accounts file, and fails loudly with the remedy on divergence.
// See plc-check.mjs for why this is a stop, not a self-heal.
//
// @atproto/api is CommonJS, so it is loaded via createRequire.

import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path, { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const LT_ROOT =
  process.env.LT_ROOT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
import { randomBytes } from 'node:crypto'
import { derivePlcUrl, assertPlcKnowsSeededDids } from './plc-check.mjs'

const require = createRequire(import.meta.url)
const { BskyAgent } = require('@atproto/api')

const PDS_URL = process.env.PDS_URL ?? 'http://localhost:2583'
const ACCOUNTS_FILE =
  process.env.ACCOUNTS_FILE ?? path.join(LT_ROOT, 'ops/longtable-atproto/accounts.json')
const GENERATED = !process.env.LT_SEED_PASSWORD
const PASSWORD = process.env.LT_SEED_PASSWORD ?? randomBytes(18).toString('base64url')

// Passwords from a previous seed (same testnet lifetime): re-running the
// seed must stay idempotent, so the login fallback also tries the stored
// password — a fresh random PASSWORD alone could not log back into
// accounts created minutes ago by an earlier run of this same script.
let stored = {}
try {
  stored = JSON.parse(await readFile(ACCOUNTS_FILE, 'utf8'))
} catch {
  /* first seed — no accounts file yet */
}

const SPECS = [
  { key: 'author', handle: 'olga.test', email: 'olga@test.local' },
  { key: 'attacker', handle: 'mallory.test', email: 'mallory@test.local' },
]

async function ensureAccount(spec) {
  const agent = new BskyAgent({ service: PDS_URL })
  try {
    const res = await agent.createAccount({
      handle: spec.handle,
      email: spec.email,
      password: PASSWORD,
    })
    console.log(`[seed] created ${spec.handle} -> ${res.data.did}`)
    return { did: res.data.did, password: PASSWORD, created: true }
  } catch (createErr) {
    // Already exists (in this testnet lifetime): log in and reuse its
    // DID. Try this run's password first, then the stored one.
    const candidates = [PASSWORD, stored[spec.key]?.password].filter(
      (v, i, a) => typeof v === 'string' && v && a.indexOf(v) === i,
    )
    for (const pw of candidates) {
      try {
        const res = await agent.login({ identifier: spec.handle, password: pw })
        console.log(
          `[seed] ${spec.handle} already exists, logged in -> ${res.data.did} (create failed with: ${createErr.message})`,
        )
        // Return the password that WORKED — the caller writes it back to
        // the accounts file. (Writing this run's fresh random here when
        // the stored password was the one that authenticated would poison
        // the file: the next run could then log in with neither.)
        return { did: res.data.did, password: pw, created: false }
      } catch {
        /* try the next candidate */
      }
    }
    // Neither create nor any login worked: surface the original error.
    throw createErr
  }
}

const accounts = {}
let createdAny = false
for (const spec of SPECS) {
  const { did, password, created } = await ensureAccount(spec)
  accounts[spec.key] = { handle: spec.handle, password, did }
  createdAny = createdAny || created
}

// Divergence gate: the PLC must know every seeded DID before the
// accounts file is written or success is reported. A throw here
// exits non-zero with the remedy (plc-check.mjs) and leaves any
// previous accounts file untouched.
const plcUrl = derivePlcUrl(PDS_URL, process.env.PLC_URL)
if (process.env.LT_SEED_SKIP_PLC_CHECK === '1') {
  console.log('[seed] WARNING: LT_SEED_SKIP_PLC_CHECK=1 — PLC divergence check skipped by operator request')
} else if (plcUrl) {
  await assertPlcKnowsSeededDids(accounts, plcUrl)
  console.log(`[seed] PLC check OK: ${plcUrl} knows both seeded DIDs`)
} else {
  console.log(
    '[seed] WARNING: PDS_URL is not loopback and PLC_URL is unset — cannot derive ' +
      'the PLC to verify seeded DIDs; set PLC_URL to enable the divergence check',
  )
}

await mkdir(dirname(ACCOUNTS_FILE), { recursive: true })
await writeFile(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2) + '\n')
console.log(`[seed] wrote ${ACCOUNTS_FILE}`)
for (const spec of SPECS) {
  console.log(`[seed] ${spec.key}: ${spec.handle} -> ${accounts[spec.key].did}`)
}
// Print only when an account was actually created this run. The old
// `if (GENERATED)` printed on every run — including idempotent re-runs
// that only logged into existing accounts — so every seed invocation
// re-printed the stored password into CI/fleet logs (90 ops-pass hits,
// 2026-11-29). accounts.json remains the record of the password.
if (GENERATED && createdAny) {
  console.log('[seed] ------------------------------------------------------------')
  console.log('[seed] Seed password(s) — shown once, store them now:')
  for (const spec of SPECS) {
    console.log(`[seed]   ${spec.handle}: ${accounts[spec.key].password}`)
  }
  console.log('[seed] They are also stored in the accounts file; treat that')
  console.log('[seed] file as a secret. Set LT_SEED_PASSWORD to choose your own.')
  console.log('[seed] ------------------------------------------------------------')
}
