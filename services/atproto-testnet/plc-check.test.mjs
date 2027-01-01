// plc-check.test.mjs — seed/PLC divergence detection (Wave 1 CI
// incident, 2026-12-31). Run: node --test services/atproto-testnet/plc-check.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { derivePlcUrl, assertPlcKnowsSeededDids } from './plc-check.mjs'

const accounts = {
  author: { handle: 'olga.test', did: 'did:plc:authorfake' },
  attacker: { handle: 'mallory.test', did: 'did:plc:attackerfake' },
}

test('derivePlcUrl: explicit PLC_URL wins; loopback PDS derives port-1; remote PDS is null', () => {
  assert.equal(derivePlcUrl('http://localhost:2583', 'http://localhost:9999/'), 'http://localhost:9999')
  assert.equal(derivePlcUrl('http://localhost:2583', undefined), 'http://localhost:2582')
  assert.equal(derivePlcUrl('http://127.0.0.1:12583', undefined), 'http://127.0.0.1:12582')
  assert.equal(derivePlcUrl('https://pds.example.org', undefined), null)
  assert.equal(derivePlcUrl('not a url', undefined), null)
})

test('PLC knows both DIDs: passes', async () => {
  const fetchImpl = async (url) => ({
    ok: true,
    status: 200,
    json: async () => ({ id: String(url).split('/').pop() }),
  })
  const res = await assertPlcKnowsSeededDids(accounts, 'http://localhost:2582', fetchImpl)
  assert.equal(res.checked, 2)
})

test('PLC 404 is a loud divergence naming the remedy, not a success', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({}) })
  await assert.rejects(
    assertPlcKnowsSeededDids(accounts, 'http://localhost:2582', fetchImpl),
    /SEED\/PLC DIVERGENCE.*preserve the current PDS data directory aside.*FRESH PDS data directory/s,
  )
})

test('unreachable PLC is a loud stop, distinct from divergence', async () => {
  const fetchImpl = async () => { throw new Error('connect ECONNREFUSED') }
  await assert.rejects(
    assertPlcKnowsSeededDids(accounts, 'http://localhost:2582', fetchImpl),
    /cannot reach the PLC directory/,
  )
})

test('PLC answering with a different DID document is divergence', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ id: 'did:plc:someoneelse' }),
  })
  await assert.rejects(
    assertPlcKnowsSeededDids(accounts, 'http://localhost:2582', fetchImpl),
    /SEED\/PLC DIVERGENCE/,
  )
})
