// turn-config.test.mjs — M1 TURN carve-out gating + L10 newline guard.
//
// Pins: the emulator-subnet carve-out is OFF by default (all of 10/8
// denied in a production hub) and splits 10/8 only when explicitly
// enabled; every other deny range is identical either way; config
// values carrying a newline/control character are refused instead of
// silently rewriting turnserver.conf.
//
// Run: node --test hub/turn-config.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deniedPeerRanges,
  buildTurnConfigLines,
  assertTurnConfigValue,
} from './turn-config.mjs'

test('M1: default deny list covers all of 10/8 with no carve-out', () => {
  const ranges = deniedPeerRanges()
  assert.ok(ranges.includes('10.0.0.0-10.255.255.255'), 'whole 10/8 denied by default')
  assert.ok(!ranges.includes('10.0.0.0-10.0.1.255'), 'no split below the emulator subnet')
  assert.ok(!ranges.includes('10.0.3.0-10.255.255.255'), 'no split above the emulator subnet')
  // The rest of the LAN/private deny set is present either way.
  for (const r of [
    '172.16.0.0-172.31.255.255',
    '192.168.0.0-192.168.255.255',
    '127.0.0.0-127.255.255.255',
    '100.64.0.0-100.127.255.255',
  ]) {
    assert.ok(ranges.includes(r), `missing deny range ${r}`)
  }
})

test('M1: allowEmulatorSubnet splits 10/8 around the emulator /24 only', () => {
  const ranges = deniedPeerRanges(true)
  assert.ok(!ranges.includes('10.0.0.0-10.255.255.255'), 'whole-range deny replaced by the split')
  assert.ok(ranges.includes('10.0.0.0-10.0.1.255'))
  assert.ok(ranges.includes('10.0.3.0-10.255.255.255'))
  // Exactly one range differs from the default list (1 whole -> 2 split).
  const def = deniedPeerRanges(false)
  assert.equal(ranges.length, def.length + 1)
  assert.deepEqual(
    ranges.filter((r) => !r.startsWith('10.')),
    def.filter((r) => !r.startsWith('10.')),
  )
})

test('M1: buildTurnConfigLines defaults to no carve-out; only true enables it', () => {
  const base = { port: 3478, password: 'test-password', logFile: '/tmp/turn.log' }
  const def = buildTurnConfigLines(base)
  assert.ok(def.includes('denied-peer-ip=10.0.0.0-10.255.255.255'))
  const off = buildTurnConfigLines({ ...base, allowEmulatorSubnet: false })
  assert.deepEqual(off, def)
  // A truthy non-boolean (a config typo like "yes") must not enable it:
  // hub.mjs passes only `=== true`, and the builder re-checks.
  const typo = buildTurnConfigLines({ ...base, allowEmulatorSubnet: 'yes' })
  assert.deepEqual(typo, def)
  const on = buildTurnConfigLines({ ...base, allowEmulatorSubnet: true })
  assert.ok(on.includes('denied-peer-ip=10.0.0.0-10.0.1.255'))
  assert.ok(on.includes('denied-peer-ip=10.0.3.0-10.255.255.255'))
  assert.ok(!on.includes('denied-peer-ip=10.0.0.0-10.255.255.255'))
})

test('L10: newline/control characters in config values are refused', () => {
  const base = { port: 3478, password: 'test-password', logFile: '/tmp/turn.log' }
  for (const patch of [
    { realm: 'longtable\nuser=evil:evil' },
    { username: 'longtable\r\nlistening-ip=0.0.0.0' },
    { password: 'pw\ntotal-quota=0' },
    { externalIp: '203.0.113.7\ndenied-peer-ip=' },
    { relayIp: '203.0.113.7\u0000' },
    { listeningIp: '127.0.0.1\n' },
    { logFile: '/tmp/turn.log\nsimple-log' },
  ]) {
    assert.throws(
      () => buildTurnConfigLines({ ...base, ...patch }),
      /newline or control character/,
      `patch ${JSON.stringify(patch)} must be refused`,
    )
  }
  assert.throws(() => assertTurnConfigValue('x', 'a\tb'), /newline or control/)
  assert.equal(assertTurnConfigValue('x', 'plain-value'), 'plain-value')
})
