/**
 * plc-check.mjs — seed/PLC divergence detection.
 *
 * Wave 1 CI incident (2026-12-31): after a reboot, a persistent
 * pds-data directory came back with a wiped in-memory PLC. Seed
 * login succeeded (the PDS still held the accounts), so seeding
 * reported success — but the PLC knew none of the DIDs, the AppView
 * could not resolve the author, nothing indexed, and proof-public
 * failed opaquely an hour later. The divergence was undetectable
 * from seed's output.
 *
 * seed.mjs now verifies, for every seeded account, that the PLC
 * actually knows the DID before writing the accounts file. On
 * divergence it fails loudly with the remedy and writes nothing.
 *
 * Why not self-heal by recreating the accounts? The handle is taken
 * on the persisted PDS and login works; recreating means deleting
 * the existing account/repo — destroying the preserved pds-data the
 * operator may still want — and re-registering the SAME DID is not
 * possible from seed (the PLC genesis operation is signed by keys
 * the PDS holds, not seed). A fresh DID under the same handle is a
 * different identity either way, so the honest move is a loud stop
 * with the preservation remedy, not silent data destruction.
 */

/** Derive the PLC URL seed should check: explicit PLC_URL wins; a
 * loopback PDS implies the bundled PLC on the port below the PDS
 * (2583 -> 2582 in every shipped config); a non-loopback PDS with
 * no PLC_URL returns null (check skipped with a warning — seed
 * cannot guess a remote deployment's PLC). */
export function derivePlcUrl(pdsUrl, plcUrlEnv) {
  if (plcUrlEnv) return plcUrlEnv.replace(/\/$/, '')
  try {
    const u = new URL(pdsUrl)
    const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)
    if (!loopback) return null
    const port = u.port ? Number(u.port) - 1 : 2582
    if (!Number.isInteger(port) || port < 1) return null
    return `${u.protocol}//${u.hostname}:${port}`
  } catch {
    return null
  }
}

/**
 * Verify the PLC knows every seeded DID. `accounts` is
 * {key: {handle, did}}. Returns {checked: n} on success; throws an
 * Error naming the divergence + remedy on a PLC 404, and a distinct
 * error when the PLC cannot be reached at all (also a stop: seeding
 * against an unreachable PLC is the same unverifiable state).
 */
export async function assertPlcKnowsSeededDids(accounts, plcUrl, fetchImpl = fetch) {
  const base = plcUrl.replace(/\/$/, '')
  for (const [key, account] of Object.entries(accounts)) {
    let res
    try {
      res = await fetchImpl(`${base}/${account.did}`, {
        signal: AbortSignal.timeout(10_000),
      })
    } catch (err) {
      throw new Error(
        `[seed] PLC check failed: cannot reach the PLC directory at ${base} ` +
          `(${err?.message ?? err}). The PDS answered but its PLC did not — ` +
          'refusing to report a successful seed against an unverifiable PLC. ' +
          'Start the testnet (PLC + PDS together) or set PLC_URL to the PLC ' +
          'this PDS registers with, then re-run seed.',
        { cause: err },
      )
    }
    if (res.status === 404) {
      throw new Error(
        `[seed] SEED/PLC DIVERGENCE: ${account.handle} (${key}) logs in on the PDS ` +
          `but the PLC at ${base} does not know its DID (${account.did}). ` +
          'This is the persistent-pds-data + wiped-in-memory-PLC state: accounts ' +
          'exist on the PDS, their DIDs were never (re-)registered in this PLC, ' +
          'so the AppView cannot resolve the author and will index nothing. ' +
          'Refusing to write the accounts file or report success. Remedy: ' +
          'preserve the current PDS data directory aside (do not delete it), ' +
          'restart the testnet/hub with a FRESH PDS data directory, and re-run ' +
          'seed — fresh accounts get fresh DIDs registered in the live PLC. ' +
          'There is no safe in-place re-registration of the old DID from seed.',
      )
    }
    if (!res.ok) {
      throw new Error(
        `[seed] PLC check failed: GET ${base}/${account.did} -> HTTP ${res.status}. ` +
          'Refusing to report a successful seed against an unverifiable PLC.',
      )
    }
    // A 200 for a different DID document is also divergence.
    let doc = null
    try {
      doc = await res.json()
    } catch {
      /* handled below */
    }
    if (!doc || doc.id !== account.did) {
      throw new Error(
        `[seed] SEED/PLC DIVERGENCE: the PLC at ${base} answered for ` +
          `${account.handle} with a DID document that is not ${account.did}. ` +
          'Refusing to write the accounts file; see the fresh-data-dir remedy ' +
          'in plc-check.mjs.',
      )
    }
  }
  return { checked: Object.keys(accounts).length }
}
