// check-staged-deps.test.mjs — L1 pack dep check strengthening.
// Run: node --test hub/check-staged-deps.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, 'check-staged-deps.mjs')

function writePkg(dir, manifest, files = { 'index.js': 'export {}\n' }) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest))
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, body)
  }
}

/** A minimal valid stage: each service declares one dep with one transitive. */
function makeStage() {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-depcheck-'))
  for (const svc of ['signaling', 'appview', 'services/atproto-testnet']) {
    const svcDir = path.join(stage, svc)
    writePkg(svcDir, { name: `svc-${svc}`, version: '0.1.0', dependencies: { alpha: '^1.0.0' } })
    writePkg(path.join(svcDir, 'node_modules', 'alpha'), {
      name: 'alpha', version: '1.0.0', main: 'index.js', dependencies: { beta: '^2.0.0' },
    })
    writePkg(path.join(svcDir, 'node_modules', 'beta'), {
      name: 'beta', version: '2.0.0', exports: { '.': { import: './esm.mjs', require: './cjs.cjs' } },
    }, { 'esm.mjs': 'export {}\n', 'cjs.cjs': 'module.exports = {}\n' })
  }
  return stage
}

function run(stage) {
  return spawnSync(process.execPath, [SCRIPT, stage], { encoding: 'utf8' })
}

test('L1: valid stage with transitive deps passes and names its limits', () => {
  const stage = makeStage()
  try {
    const res = run(stage)
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /staged dependencies OK/)
    assert.match(res.stdout, /limits:/)
    assert.match(res.stdout, /incl\. transitive/)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})

test('L1: a stub {} dep manifest fails (presence alone no longer passes)', () => {
  const stage = makeStage()
  try {
    fs.writeFileSync(
      path.join(stage, 'appview', 'node_modules', 'alpha', 'package.json'),
      '{}',
    )
    const res = run(stage)
    assert.equal(res.status, 1)
    assert.match(res.stderr, /alpha.*stub package/)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})

test('L1: a missing transitive dep fails by name', () => {
  const stage = makeStage()
  try {
    fs.rmSync(path.join(stage, 'signaling', 'node_modules', 'beta'), { recursive: true })
    const res = run(stage)
    assert.equal(res.status, 1)
    assert.match(res.stderr, /beta \(transitive via alpha\) is missing/)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})

test('L1: a dep whose entry target does not exist fails', () => {
  const stage = makeStage()
  try {
    fs.rmSync(path.join(stage, 'appview', 'node_modules', 'alpha', 'index.js'))
    const res = run(stage)
    assert.equal(res.status, 1)
    assert.match(res.stderr, /alpha.*none of its declared entry targets exist/)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})
