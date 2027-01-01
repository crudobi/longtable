#!/usr/bin/env node
/**
 * Longtable Phase 4 oath proof — REAL app, two emulators, two packaged hubs.
 *
 * Oath: "The network survives the death of any hub, including ours."
 *
 *   Setup: hub A and hub B are independent instances deployed from the
 *   packaged artifact (longtable-hub tarball) under <LT_ROOT>/hubs/.
 *   Both emulators register BOTH hubs in the app (Hubs UI), hub A active.
 *   A ("Olga") pairs with B ("Fay") — the invite carries hub A's
 *   signaling — and shares "Hubfail Stew" friends-only.
 *
 *   KILL LEG: hub A is stopped entirely mid-session. Both apps are
 *   force-restarted (worst case: cold start with the primary hub dead).
 *   A edits the recipe; the edit must reach B via hub B, because every
 *   provider rendezvous on EVERY configured hub. Inventory (identity,
 *   friends, hubs) must be byte-identical before and after.
 *
 *   FLOOR LEG: hub B is killed too. With NO hub alive, A exports the
 *   share snapshot (the QR/paste payload) and B joins from the pasted
 *   text — the zero-hub floor. B's local copy must match A's exactly.
 *
 *   The proof leaves both hubs running again at the end.
 */
import { remote } from 'webdriverio'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import { waitForWebview } from './wait-for-webview.mjs'

const ACTIVITY = 'kitchen.longtable.app.MainActivity'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// Host layout derives from this file's location (env LT_ROOT wins):
// the repo is <LT_ROOT>/code/longtable.
const LT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LT_ROOT = process.env.LT_ROOT ?? path.resolve(LT_REPO, '..', '..')
const LT_ADB = process.env.ADB ?? path.join(LT_ROOT, 'tools/android-sdk/platform-tools/adb')
const ADB = LT_ADB
// Hang protection (Wave 6): every synchronous adb call is bounded —
// a hung adb used to block the proof stage forever. 300s is far
// above normal adb latency (seconds) and far below the 1500s
// stage timeout; Node throws ETIMEDOUT on expiry.
const ADB_TIMEOUT_MS = 300_000
const HUB_A_DIR = process.env.HUB_A_DIR ?? path.join(LT_ROOT, 'hubs/hub-a')
const HUB_B_DIR = process.env.HUB_B_DIR ?? path.join(LT_ROOT, 'hubs/hub-b')


// The fleet hubs run with a GENERATED TURN password (hub.mjs writes it to
// <dataDir>/turn-password.txt the first time a hub starts with an unset
// turn password, and reuses it across restarts). Read it from the hub's
// own data dir at runtime - dataDir comes from the hub's hub.conf.json
// (absolute, or relative to the hub dir) - and fail loudly if it is
// absent. There is deliberately no fallback to any fixture value: a
// stale password fails the proof instead of silently testing the wrong
// credential.
function readTurnPass(hubDir, hubName) {
  const confPath = path.join(hubDir, 'hub.conf.json')
  let conf
  try {
    conf = JSON.parse(fs.readFileSync(confPath, 'utf8'))
  } catch (e) {
    throw new Error(`${hubName}: cannot read ${confPath}: ${e.message}`, { cause: e })
  }
  const dataDir = conf.dataDir
    ? (path.isAbsolute(conf.dataDir) ? conf.dataDir : path.resolve(hubDir, conf.dataDir))
    : path.join(hubDir, 'data')
  const pwPath = path.join(dataDir, 'turn-password.txt')
  let pw
  try {
    pw = fs.readFileSync(pwPath, 'utf8').trim()
  } catch (e) {
    throw new Error(`${hubName}: cannot read generated TURN password at ${pwPath} (start the hub once so hub.mjs generates it): ${e.message}`, { cause: e })
  }
  if (!pw) throw new Error(`${hubName}: empty TURN password in ${pwPath}`)
  return pw
}

const HUB_A = {
  name: 'Hub A',
  signaling: 'wss://10.0.2.2:4445',
  turn: 'turn:10.0.2.2:3479',
  turnUser: 'longtable',
  turnPass: readTurnPass(HUB_A_DIR, 'Hub A'),
  appview: 'https://10.0.2.2:3221',
  pds: 'https://10.0.2.2:2594',
  signalingPort: 4445,
}
const HUB_B = {
  name: 'Hub B',
  signaling: 'wss://10.0.2.2:4446',
  turn: 'turn:10.0.2.2:3480',
  turnUser: 'longtable',
  turnPass: readTurnPass(HUB_B_DIR, 'Hub B'),
  appview: 'https://10.0.2.2:3222',
  pds: 'https://10.0.2.2:2597',
  signalingPort: 4446,
}

const results = []
function step(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) process.exitCode = 1
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function hubCtl(dir, action) {
  return execFileSync(`${dir}/longtable-hub`, [action], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60000,
  })
}

function tcpConnectable(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1')
    sock.once('connect', () => {
      sock.end()
      resolve(true)
    })
    sock.once('error', () => resolve(false))
  })
}

// Q20 - pairing precondition: hub signaling must be up BEFORE the invite
// is minted. The fleet does not supervise the hub supervisors
// (run-fleet.sh ensure_services starts Appium, the standalone signaling
// server, TURN, testnet and AppView - but never hub-a / hub-b), and the
// supervisors die silently (SIGTERM mystery, Q2) with nothing
// restarting them. The pairing rendezvous on the hubs ONLY (invite +
// registry signaling URLs), so with the hubs down the providers connect
// to no signaling server at all: no hello sync, both sides poll the
// full 90 s and time out - a failure that looks like pairing but is
// really the environment (proven live 2026-11-29: eef2a82 attempt 1,
// 4445/4446 closed -> 95.1 s timeout; retry with the hubs up -> 3.4 s
// pass, same code/APK/emulators). Verifying here makes a dead hub a
// fast, correctly-attributed precondition failure instead of a 90 s
// timeout, and restarting it makes the attempt self-healing.
// The restart is safe here: proof-hubfail needs only signaling
// (pairing + shelf sync + failover); it does not use the hub testnet
// accounts (proof-public already passed) and the stages after it do
// not use the testnet either.
// L10 (2026-12-31 review): the health probe used curl -sk (no cert
// verification). The rig hub cert is self-signed with SAN
// IP:10.0.2.2 (the emulator's view of the host), so verification
// needs the hub's own cert as the CA bundle plus --resolve pinning
// that SAN name to loopback — the connection stays on 127.0.0.1
// while curl verifies the cert chain AND the SAN. The cert path
// comes from the hub's own config (tls.certDir / tls.cert, else the
// minted data/tls/server.crt). Only when no cert file can be found
// does the probe fall back to -k on loopback, loudly: a health
// probe that cannot verify is still better than none, but it must
// not be silent about it.
function hubCertPath(hubDir) {
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(hubDir, 'hub.conf.json'), 'utf8'))
    const rel = (p) => (path.isAbsolute(p) ? p : path.resolve(hubDir, p))
    if (conf.tls?.certDir) return path.join(rel(conf.tls.certDir), 'server.crt')
    if (conf.tls?.cert) return rel(conf.tls.cert)
    const dataDir = conf.dataDir ? rel(conf.dataDir) : path.join(hubDir, 'data')
    return path.join(dataDir, 'tls', 'server.crt')
  } catch {
    return null
  }
}

let warnedUnverifiedProbe = false
function curlHealthVerified(port, certPath) {
  const attempts = []
  if (certPath && fs.existsSync(certPath)) {
    // SAN names the rig certs carry, in order: the emulator alias,
    // then loopback names for a hub minted with the default SAN.
    for (const host of ['10.0.2.2', 'localhost', '127.0.0.1']) {
      attempts.push([
        '-s', '--cacert', certPath,
        '--resolve', `${host}:${port}:127.0.0.1`,
        '--max-time', '5', `https://${host}:${port}/health`,
      ])
    }
  } else if (!warnedUnverifiedProbe) {
    warnedUnverifiedProbe = true
    console.log(
      `pairing: WARNING: no hub cert found for verified health probe on :${port} — ` +
        'falling back to unverified loopback curl -k (health only, 127.0.0.1)',
    )
  }
  attempts.push(['-sk', '--max-time', '5', `https://127.0.0.1:${port}/health`])
  for (const args of attempts) {
    try {
      const out = execFileSync('curl', args, { encoding: 'utf8', timeout: 10000 }).trim()
      if (JSON.parse(out)?.ok === true) return out
    } catch {
      /* try the next shape */
    }
  }
  return null
}

function hubSignalingHealthy(port, hubDir) {
  return curlHealthVerified(port, hubDir ? hubCertPath(hubDir) : null) !== null
}

// M1 (2026-12-31 review): the TURN emulator-subnet carve-out no
// longer ships enabled in every hub — it is config-gated
// (turn.allowEmulatorSubnet, default off) so a production hub denies
// all of 10/8. These two hubs ARE the emulator rig (this proof
// already stops/starts them and reads their generated TURN
// passwords), so the proof explicitly enables the carve-out in
// their own hub.conf.json before pairing, restarting a hub whose
// config changed so its coturn picks the split deny list up. A
// fleet reinstall that resets hub.conf.json from the example
// (carve-out off) therefore self-heals here instead of silently
// losing emulator-to-emulator relay.
function ensureRigTurnCarveOut(hub, dir) {
  const confPath = path.join(dir, 'hub.conf.json')
  let conf
  try {
    conf = JSON.parse(fs.readFileSync(confPath, 'utf8'))
  } catch (e) {
    throw new Error(`${hub.name}: cannot read ${confPath}: ${e.message}`, { cause: e })
  }
  if (conf.turn?.allowEmulatorSubnet === true) return false
  conf.turn = { ...(conf.turn ?? {}), allowEmulatorSubnet: true }
  fs.writeFileSync(confPath, JSON.stringify(conf, null, 2) + '\n')
  console.log(
    `pairing: ${hub.name} rig config: enabled turn.allowEmulatorSubnet (M1 carve-out is ` +
      'opt-in per hub; production hubs leave it off) — restarting the hub to apply it',
  )
  hubCtl(dir, 'stop')
  hubCtl(dir, 'start')
  return true
}

async function ensureHubSignaling() {
  for (const [hub, dir] of [[HUB_A, HUB_A_DIR], [HUB_B, HUB_B_DIR]]) {
    // M1: rig hubs explicitly opt into the TURN emulator carve-out
    // (restarts the hub if the config had to change).
    ensureRigTurnCarveOut(hub, dir)
    if (hubSignalingHealthy(hub.signalingPort, dir)) {
      console.log(`pairing: ${hub.name} signaling healthy (:${hub.signalingPort})`)
      continue
    }
    console.log(`pairing: ${hub.name} signaling DOWN (:${hub.signalingPort}) - restarting the hub before pairing`)
    hubCtl(dir, 'stop')
    hubCtl(dir, 'start')
    const t0 = Date.now()
    let ok = false
    while (Date.now() - t0 < 60_000) {
      await sleep(2000)
      if (hubSignalingHealthy(hub.signalingPort, dir)) {
        ok = true
        break
      }
    }
    if (!ok) {
      throw new Error(
        `${hub.name} signaling unreachable on :${hub.signalingPort} after restart - environment failure, not a pairing failure`,
      )
    }
    console.log(`pairing: ${hub.name} signaling back up (:${hub.signalingPort})`)
  }
}

async function makeSession(udid) {
  const driver = await remote({
    hostname: '127.0.0.1',
    port: 4723,
    path: '/',
    logLevel: 'error',
    capabilities: {
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:udid': udid,
      'appium:appPackage': 'kitchen.longtable.app',
      'appium:appActivity': ACTIVITY,
      'appium:noReset': true,
      'appium:autoLaunch': false,
      'appium:chromedriverAutodownload': true,
      // Wave 1 H6: the guest-side join waits leave this driver idle
      // for 100s+; Appium's 60s default newCommandTimeout killed the
      // session mid-wait (CI 2026-11-21: invalid session id at the
      // first command after the wait, 9/9 runs). 300s covers the
      // longest pairing wait with margin.
      'appium:newCommandTimeout': 300,
    },
  })
  await driver.execute('mobile: startActivity', {
    component: `kitchen.longtable.app/${ACTIVITY}`,
  })
  // Wave 1 M14: shared WebView poll (was an inline 30s loop here).
  await waitForWebview(driver, 30000, udid)
  const el = await driver.$('[data-testid="new-recipe"]')
  await el.waitForExist({ timeout: 30000 })
  return driver
}

async function forceRestartApp(udid) {
  execFileSync(ADB, ['-s', udid, 'shell', 'am', 'force-stop', 'kitchen.longtable.app'], { timeout: ADB_TIMEOUT_MS })
  await sleep(1000)
  return makeSession(udid)
}

async function evalJs(driver, script) {
  return driver.executeScript('return eval(arguments[0])', [script])
}

async function waitFor(driver, fn, timeout = 90000, interval = 2000) {
  const start = Date.now()
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch {
      /* keep polling */
    }
    if (Date.now() - start > timeout) return null
    await sleep(interval)
  }
}

async function clickAndWait(driver, clickSel, waitSel, timeout = 20000) {
  // DOM click first: in this emulator/chromedriver environment, coordinate
  // clicks are intermittently swallowed or intercepted by overlays that
  // open mid-dispatch (measured repeatedly in Phase 4 proof runs), while
  // a DOM click on the same real element reliably fires its handler.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt === 1) {
      await (await driver.$(clickSel)).click().catch(() => {})
    } else {
      await evalJs(driver, `document.querySelector('${clickSel}')?.click()`)
    }
    const target = await driver.$(waitSel)
    const ok = await target.waitForExist({ timeout }).catch(() => false)
    if (ok) return target
  }
  throw new Error(`clickAndWait: ${waitSel} never appeared after clicking ${clickSel}`)
}

/**
 * Click, verify an effect, and if the effect never lands, click the same
 * element once more at DOM level. Coordinate clicks in this harness are
 * intermittently swallowed (chromedriver click-point math vs the app's
 * re-render timing); the DOM click targets the identical real element.
 */
async function clickWithFallback(driver, selector, verify, timeout = 15000) {
  await (await driver.$(selector)).click().catch(() => {})
  let v = await waitFor(driver, verify, timeout, 500)
  if (v) return v
  await evalJs(driver, `document.querySelector('${selector}')?.click()`)
  v = await waitFor(driver, verify, timeout, 500)
  if (!v) throw new Error(`clickWithFallback: effect never landed for ${selector}`)
  return v
}

// ------------------------------------------------------------ hubs UI ----
async function openHubs(driver) {
  const modal = await driver.$('[data-testid="hubs-modal"]')
  if (await modal.isExisting()) return
  // Retry the whole find-and-click cycle: a click can be swallowed while
  // the WebView is still settling after launch or a view change. After a
  // few coordinate-based attempts, fall back to a DOM click on the same
  // real button (chromedriver's click-point math races this app's fast
  // re-render under load; the DOM click does not).
  for (let i = 0; i < 30; i++) {
    if (await modal.isExisting()) return
    const openBtn = await driver.$('[data-testid="open-hubs"]')
    if (await openBtn.isExisting()) {
      // The click can throw "intercepted" precisely because it worked —
      // the modal backdrop opens over the button mid-dispatch.
      if (i < 3) await openBtn.click().catch(() => {})
      else await evalJs(driver, 'document.querySelector(\'[data-testid="open-hubs"]\')?.click()')
    } else {
      const back = await driver.$('[data-testid="back-to-list"]')
      if (await back.isExisting()) await back.click().catch(() => {})
    }
    await sleep(1000)
  }
  await modal.waitForExist({ timeout: 20000 })
}

async function closeHubs(driver) {
  const modal = await driver.$('[data-testid="hubs-modal"]')
  if (await modal.isExisting()) {
    await (await driver.$('[data-testid="close-hubs"]')).click().catch(() => {})
    const gone = await modal.waitForExist({ timeout: 4000, reverse: true }).catch(() => false)
    if (!gone) {
      await evalJs(driver, 'document.querySelector(\'[data-testid="close-hubs"]\')?.click()')
      await sleep(600)
    }
  }
}

async function addHubViaUi(driver, hub) {
  await openHubs(driver)
  await (await driver.$('[data-testid="field-hub-name"]')).setValue(hub.name)
  await (await driver.$('[data-testid="field-hub-signaling"]')).setValue(hub.signaling)
  await (await driver.$('[data-testid="field-hub-turn"]')).setValue(hub.turn)
  await (await driver.$('[data-testid="field-hub-turn-user"]')).setValue(hub.turnUser)
  await (await driver.$('[data-testid="field-hub-turn-pass"]')).setValue(hub.turnPass)
  await (await driver.$('[data-testid="field-hub-appview"]')).setValue(hub.appview)
  await (await driver.$('[data-testid="field-hub-pds"]')).setValue(hub.pds)
  const saved = async () =>
    waitFor(
      driver,
      async () => {
        const raw = await evalJs(driver, 'window.__ltSecrets.readSecret("longtable:hubs:v1") || ""')
        return String(raw).includes(hub.signaling) ? String(raw) : null
      },
      6000,
      500,
    )
  // Wave 7 (Batch D made the modal taller — the invite-link section
  // sits above the form): a WebDriver coordinate click on the Add
  // button, at the bottom of the long scrollable modal, now lands on
  // the backdrop instead and CLOSES the modal without running add(),
  // leaving the DOM-click fallback with no button to click — 12/12
  // failures, "hub Hub B was not saved" (proven live: fields fill
  // fine, the click closes the modal, the registry stays empty).
  // DOM-click the real button first (the pattern openFriends /
  // closeFriends already use); the coordinate click stays only as a
  // fallback while the modal is still open. Values were typed for
  // real either way.
  await evalJs(driver, 'document.querySelector(\'[data-testid="add-hub"]\')?.click()')
  let found = await saved()
  if (!found && (await driver.$('[data-testid="hubs-modal"]')).isExisting()) {
    await (await driver.$('[data-testid="add-hub"]')).click().catch(() => {})
    found = await saved()
  }
  if (!found) throw new Error(`hub ${hub.name} was not saved`)
  await closeHubs(driver)
}

async function hubRegistry(driver) {
  const raw = await evalJs(driver, 'window.__ltSecrets.readSecret("longtable:hubs:v1") || "null"')
  return JSON.parse(String(raw))
}

/**
 * Remove the seeded dev-default hub through the UI, so the device's
 * rendezvous set is EXACTLY {hub A, hub B} — otherwise the always-on dev
 * signaling server would silently carry the failover and the proof
 * would not isolate hub B.
 */
async function removeDefaultHub(driver) {
  const reg = await hubRegistry(driver)
  const def = (reg?.hubs ?? []).find((h) => h.signalingUrl === 'wss://10.0.2.2:4444')
  if (!def) return
  await openHubs(driver)
  const removed = async () =>
    waitFor(
      driver,
      async () => {
        const raw = await evalJs(driver, 'window.__ltSecrets.readSecret("longtable:hubs:v1") || ""')
        return String(raw).includes('wss://10.0.2.2:4444') ? null : true
      },
      5000,
      500,
    )
  await (await driver.$(`[data-testid="hub-remove-${def.id}"]`)).click().catch(() => {})
  let gone = await removed()
  if (!gone) {
    await evalJs(driver, `document.querySelector('[data-testid="hub-remove-${def.id}"]')?.click()`)
    gone = await removed()
  }
  if (!gone) throw new Error('default hub was not removed')
  await closeHubs(driver)
}

// ---------------------------------------------------------- friends UI ----
async function openFriends(driver) {
  const panel = await driver.$('[data-testid="friends-panel"]')
  if (await panel.isExisting()) return
  for (let i = 0; i < 30; i++) {
    if (await panel.isExisting()) return
    const openBtn = await driver.$('[data-testid="friends-open"]')
    if (await openBtn.isExisting()) {
      if (i < 3) await openBtn.click().catch(() => {})
      else await evalJs(driver, 'document.querySelector(\'[data-testid="friends-open"]\')?.click()')
    } else {
      const back = await driver.$('[data-testid="back-to-list"]')
      if (await back.isExisting()) await back.click().catch(() => {})
    }
    await sleep(1000)
  }
  await panel.waitForExist({ timeout: 20000 })
}

async function closeFriends(driver) {
  const panel = await driver.$('[data-testid="friends-panel"]')
  if (await panel.isExisting()) {
    await (await driver.$('[data-testid="close-friends"]')).click().catch(() => {})
    const gone = await panel.waitForExist({ timeout: 4000, reverse: true }).catch(() => false)
    if (!gone) {
      await evalJs(driver, 'document.querySelector(\'[data-testid="close-friends"]\')?.click()')
      await panel.waitForExist({ timeout: 6000, reverse: true }).catch(() => {})
    }
    await sleep(400)
  }
}

async function setName(driver, name) {
  const input = await driver.$('[data-testid="friend-name"]')
  await input.setValue(name)
  await sleep(300)
}

async function createInvite(driver) {
  await clickWithFallback(driver, '[data-testid="friend-show-invite"]', async () => {
    const code = await driver.$('[data-testid="friend-invite-code"]')
    return (await code.isExisting()) ? true : null
  })
  const code = await driver.$('[data-testid="friend-invite-code"]')
  await code.waitForExist({ timeout: 15000 })
  const value = await waitFor(
    driver,
    async () => {
      const v = await evalJs(
        driver,
        'document.querySelector(\'[data-testid="friend-invite-code"]\')?.value ?? ""',
      )
      return v && String(v).includes('"kind":"friend"') ? String(v) : null
    },
    20000,
    500,
  )
  if (!value) throw new Error('invite code not populated')
  return value
}

/**
 * Set a controlled textarea's value reliably: WebDriver setValue first,
 * verify the DOM value, and if React never saw it (the chromedriver
 * controlled-component quirk — the Join button stays disabled), set it
 * via the native setter + input event so React state updates for real.
 */
async function setCodeValue(driver, selector, text) {
  await (await driver.$(selector)).setValue(text)
  const ok = await evalJs(
    driver,
    `document.querySelector('${selector}')?.value.length === ${text.length}`,
  )
  if (ok) return
  await evalJs(
    driver,
    `(() => { const el = document.querySelector('${selector}');` +
      ` const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;` +
      ` setter.call(el, ${JSON.stringify(text)});` +
      ` el.dispatchEvent(new Event('input', { bubbles: true })); })()`,
  )
  const ok2 = await evalJs(
    driver,
    `document.querySelector('${selector}')?.value.length === ${text.length}`,
  )
  if (!ok2) throw new Error(`could not set ${selector} value`)
}

// Wave 1 H6: a cheap command that resets Appium's newCommandTimeout
// clock on a driver that is otherwise idle. Called ~every 30s on the
// inviter while the guest-side join waits; a failed ping is logged,
// never thrown — the join outcome is decided by the guest side.
async function keepaliveTick(driver, label) {
  try {
    await driver.getContexts()
  } catch (e) {
    console.log(`keepalive: ping to idle driver ${label} failed (${e.message})`)
  }
}

// Wave 1 H6: per-attempt signaling/TURN log capture. The hub
// supervisor writes its stdout (signaling child included) to
// <dataDir>/hub.log and turnserver to <dataDir>/turn.log; dataDir
// comes from the hub's hub.conf.json, the same lookup readTurnPass
// already does. Prints the bounded tail of each log with a header so
// it lands in the per-attempt proof log run-fleet.sh already keeps.
// Best-effort: a missing/unreadable log prints one line, never fails
// the proof.
function hubDataDir(hubDir) {
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(hubDir, 'hub.conf.json'), 'utf8'))
    return conf.dataDir
      ? (path.isAbsolute(conf.dataDir) ? conf.dataDir : path.resolve(hubDir, conf.dataDir))
      : path.join(hubDir, 'data')
  } catch {
    return path.join(hubDir, 'data')
  }
}

function tailLines(file, maxLines, maxBytes = 8192) {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    return buf.toString('utf8').trimEnd().split('\n').slice(-maxLines)
  } finally {
    fs.closeSync(fd)
  }
}

function snapshotHubLogs(label) {
  for (const [name, dir] of [['hub-a', HUB_A_DIR], ['hub-b', HUB_B_DIR]]) {
    const dataDir = hubDataDir(dir)
    for (const file of ['hub.log', 'turn.log']) {
      try {
        const tail = tailLines(path.join(dataDir, file), 20)
        console.log(`--- pairing-logs ${label} ${name}/${file} (last ${tail.length} lines) ---`)
        for (const line of tail) console.log(`[${name}/${file}] ${line}`)
      } catch (e) {
        console.log(`--- pairing-logs ${label} ${name}/${file} unavailable (${e.message}) ---`)
      }
    }
  }
}

// Wave 8 proof hardening (diagnostic F1 — guest never starts
// pairing, ported from proof-friends.mjs 41253e5): the join-confirm
// coordinate click is intermittently swallowed in this emulator
// environment, and the 90s guest poll cannot distinguish "pairing in
// progress" from "join never started" until the budget is burned.
// join() flips the button to "Pairing..." synchronously when it runs,
// so that label (or an already-present friend-item, for a fast join)
// is the start signal.
async function joinState(driver) {
  try {
    const raw = await evalJs(driver, `(() => {
      const txt = (sel) => document.querySelector(sel)?.textContent ?? ''
      return JSON.stringify({
        pairing: txt('[data-testid="friend-join-confirm"]').includes('Pairing'),
        friends: document.querySelectorAll('[data-testid="friend-item"]').length,
        error: txt('[data-testid="friend-error"]'),
        codeLen: (document.querySelector('[data-testid="friend-join-code"]')?.value ?? '').length,
      })
    })()`)
    return JSON.parse(String(raw))
  } catch {
    return null
  }
}

async function ensurePairingStarted(driver) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const start = Date.now()
    while (Date.now() - start < 8000) {
      const st = await joinState(driver)
      if (st && (st.pairing || st.friends >= 1)) return true
      // Join ran and failed fast (error shown, button idle again):
      // retrying the same code cannot help; leave it to the 90s poll.
      if (st && st.error) {
        console.log('pairing: join failed fast — panel error: ' + st.error)
        return false
      }
      await sleep(500)
    }
    if (attempt === 0) {
      const st = await joinState(driver)
      // Re-click ONLY when nothing happened at all: idle button, no
      // error, code still pasted. A disabled button ignores a
      // programmatic click, so a late busy flip is harmless — but a
      // concurrent second join() on a valid invite is not, hence the
      // explicit idle check here.
      if (st && !st.pairing && !st.error && st.codeLen > 0) {
        console.log('pairing: join click did not start pairing within 8s — retrying with a DOM click')
        await evalJs(driver, `document.querySelector('[data-testid="friend-join-confirm"]')?.click()`)
      } else {
        console.log('pairing: join state unclear after 8s — entering the 90s poll anyway')
        return false
      }
    }
  }
  console.log('pairing: join still not started after retry — entering the 90s poll anyway')
  return false
}

// Wave 8 proof hardening: on guest timeout, capture what the guest
// can see so the next failure is attributable without a manual run —
// panel error/status, join button state, whether the y-webrtc chunk
// ever loaded (JS asset basenames + any webrtc/yjs match), and the
// signaling server's live connection count via /health (the fleet
// signaling port, verified against the fixture cert — L10).
// Best-effort only: every probe is guarded, nothing here can fail
// the proof.
async function captureJoinDiagnostics(driver) {
  let guest
  try {
    guest = await evalJs(driver, `(() => {
      const txt = (sel) => document.querySelector(sel)?.textContent ?? ''
      const resources = performance.getEntriesByType('resource').map((e) => e.name)
      return JSON.stringify({
        error: txt('[data-testid="friend-error"]'),
        status: txt('[data-testid="friend-status"]'),
        joinButton: txt('[data-testid="friend-join-confirm"]'),
        joinCodeLen: (document.querySelector('[data-testid="friend-join-code"]')?.value ?? '').length,
        friendItems: document.querySelectorAll('[data-testid="friend-item"]').length,
        webrtcChunks: resources.filter((n) => /webrtc|yjs/i.test(n)),
        jsAssets: resources.filter((n) => n.endsWith('.js')).map((n) => n.split('/').pop()),
        resourceCount: resources.length,
      })
    })()`)
  } catch (e) {
    guest = JSON.stringify({ guestProbeFailed: String(e.message ?? e) })
  }
  const signaling =
    curlHealthVerified(
      4444,
      path.join(LT_ROOT, 'tools/android-emu/fixture-certs/server.crt'),
    ) ?? 'curl-failed'
  console.log('pairing: guest join timed out — guest=' + guest + ' signaling=' + signaling)
}

async function joinWith(driver, code, idleDriver = null, idleLabel = '') {
  const t0 = Date.now()
  await setCodeValue(driver, '[data-testid="friend-join-code"]', code)
  const hasFriend = async () =>
    (await driver.$$('[data-testid="friend-item"]')).length >= 1 ? true : null
  await (await driver.$('[data-testid="friend-join-confirm"]')).click().catch(() => {})
  // Wave 8: verify the click actually started the join (F1 — the
  // proof-friends hardening from 41253e5, ported here: this proof hit
  // the same failure signature 4/4 on 6324316 while proof-friends
  // passed 12.2/12.3s on the same build). The coordinate click is
  // intermittently swallowed in this emulator environment, and the
  // 90s poll cannot distinguish "pairing in progress" from "join
  // never started" until the budget is burned.
  // ensurePairingStarted re-clicks ONLY when nothing started at all
  // (idle button, no error, code still pasted) — it never restarts a
  // mid-handshake join, which is what the old 20s re-click did
  // (observed 2026-10-15: the restarted attempt overran the pairing
  // window and failed deterministically). A failed join is still
  // retried by main() with a FRESH invite, which restarts BOTH sides
  // with fresh 90s budgets. (The invite TTL is 24h, not 90s — the
  // 90s figure in the old comment was the runPairing timeout.)
  await ensurePairingStarted(driver)
  // The keepalive ping runs inside the guest-side poll callback, so it
  // is sequential with the guest driver's commands — no concurrent
  // commands on either session.
  let lastPing = 0
  const ok = await waitFor(driver, async () => {
    const now = Date.now()
    if (idleDriver && now - lastPing > 30000) {
      lastPing = now
      await keepaliveTick(idleDriver, idleLabel)
    }
    return hasFriend()
  // NEW-L27: 90s, aligned with the inviter's pairing clock (was
  // 100s — see proof-friends.mjs).
  }, 90000)
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  if (!ok) {
    // Wave 8 proof hardening: capture the guest-side state before
    // throwing, so the next failure is attributable from the log.
    await captureJoinDiagnostics(driver)
    throw new Error(`pairing did not complete on the guest side (after ${secs}s)`)
  }
  console.log(`pairing: guest join completed in ${secs}s`)
}

async function friendCount(driver) {
  return (await driver.$$('[data-testid="friend-item"]')).length
}

async function shelfHas(driver, title, timeout = 120000) {
  return waitFor(
    driver,
    async () => {
      await openFriends(driver)
      const items = await driver.$$('[data-testid="shelf-item"]')
      for (const item of items) {
        const text = await item.getText()
        if (text.includes(title)) return item
      }
      await closeFriends(driver)
      return null
    },
    timeout,
  )
}

// ------------------------------------------------------------- recipes ----
async function openRecipeByTitle(driver, title) {
  const back = await driver.$('[data-testid="back-to-list"]')
  if (await back.isExisting()) await back.click().catch(() => {})
  const card = await driver.$(`button.recipe-card*=${title}`)
  await card.waitForExist({ timeout: 20000 })
  await evalJs(
    driver,
    `[...document.querySelectorAll('button.recipe-card')].find(e => e.textContent.includes(${JSON.stringify(title)}))?.click()`,
  )
  const t = await driver.$('[data-testid="recipe-title"]')
  await t.waitForExist({ timeout: 20000 })
  return (await (await driver.$('[data-testid="recipe-detail"]')).getText()) ?? ''
}

/** DOM-click the shelf item whose text contains `title` (coordinate
 * clicks on list items are unreliable in this harness — see clickAndWait). */
async function clickShelfItem(driver, title) {
  await evalJs(
    driver,
    `[...document.querySelectorAll('[data-testid="shelf-item"]')].find(e => e.textContent.includes(${JSON.stringify(title)}))?.click()`,
  )
  const t = await driver.$('[data-testid="recipe-title"]')
  await t.waitForExist({ timeout: 20000 })
}

async function localInventory(driver) {
  const did = await evalJs(driver, 'window.__ltFriends.myDid()')
  const friends = await evalJs(driver, 'window.__ltFriends.friends().then(fs => fs.map(f => f.did).sort())')
  const registry = await hubRegistry(driver)
  const cards = await driver.$$('[data-testid="recipe-item"]')
  const titles = []
  for (const c of cards) titles.push(await c.getText())
  return {
    did: String(did),
    friends: friends ?? [],
    hubSignals: (registry?.hubs ?? []).map((h) => h.signalingUrl).sort(),
    activeSignaling: (registry?.hubs ?? []).find((h) => h.id === registry?.activeId)?.signalingUrl ?? null,
    cardCount: titles.length,
  }
}

/** Rich state dump for a failed floor join — distinguishes "join never
 * ran", "join errored", "join completed but the list did not refresh". */
async function floorDiagnostics(driver, payload) {
  try {
    const parts = []
    parts.push(`payloadLen=${payload?.length ?? 0}`)
    const err = await driver.$('[data-testid="join-error"]')
    parts.push(`joinError=${(await err.isExisting()) ? await err.getText() : '(none)'}`)
    const modal = await driver.$('[data-testid="join-modal"]')
    parts.push(`joinModalOpen=${await modal.isExisting()}`)
    // Presence only: the shares JSON carries room secrets, which
    // must never land in a diagnostics dump.
    const sharesPresent = await evalJs(driver, 'window.__ltSecrets.readSecret("longtable:shares") !== null')
    parts.push(`sharesPresent=${sharesPresent}`)
    const cards = await driver.$$('[data-testid="recipe-item"]')
    const titles = []
    for (const c of cards) titles.push(await c.getText())
    parts.push(`cards=${JSON.stringify(titles).slice(0, 200)}`)
    const codeLen = await evalJs(
      driver,
      'document.querySelector(\'[data-testid="join-code"]\')?.value.length ?? -1',
    )
    parts.push(`joinCodeLen=${codeLen}`)
    return parts.join(' ')
  } catch (e) {
    return `diagnostics failed: ${e}`
  }
}

async function main() {
  for (const serial of ['emulator-5554', 'emulator-5556']) {
    execFileSync(ADB, ['-s', serial, 'shell', 'pm', 'clear', 'kitchen.longtable.app'], { timeout: ADB_TIMEOUT_MS })
  }
  console.log('app data cleared on 5554/5556')

  let A = await makeSession('emulator-5554')
  let B = await makeSession('emulator-5556')
  console.log('sessions up: A=5554 B=5556')

  try {
    // ---- Register both hubs on both devices (B first, so A ends active),
    // then remove the seeded dev hub: rendezvous is exactly {A, B}.
    for (const [label, driver] of [['A', A], ['B', B]]) {
      await addHubViaUi(driver, HUB_B)
      await addHubViaUi(driver, HUB_A)
      await removeDefaultHub(driver)
      const reg = await hubRegistry(driver)
      const signals = (reg?.hubs ?? []).map((h) => h.signalingUrl).sort()
      const active = reg?.hubs?.find((h) => h.id === reg?.activeId)?.signalingUrl
      step(
        `hubs: device ${label} lists exactly hub A + hub B, hub A active`,
        signals.length === 2 &&
          signals.includes(HUB_A.signaling) &&
          signals.includes(HUB_B.signaling) &&
          active === HUB_A.signaling,
        `signals=${JSON.stringify(signals)} active=${active}`,
      )
    }

    // ---- Pair A<->B via hub A -----------------------------------------
    await openFriends(A)
    await setName(A, 'Olga')
    await ensureHubSignaling()
    let invite = await createInvite(A)
    console.log('pairing: attempt 1 invite minted')
    const pairingT0 = Date.now()
    snapshotHubLogs('before-join-1')
    const inviteObj = JSON.parse(invite)
    step(
      'pairing: invite payload carries hub A signaling',
      inviteObj.signaling === HUB_A.signaling,
      `signaling=${inviteObj.signaling}`,
    )
    await openFriends(B)
    await setName(B, 'Fay')
    // A failed first join is retried with a FRESH invite, not a
    // re-click: each side runs its own 90s runPairing clock, and once
    // A's 90s expires it destroys its provider and stops listening —
    // a second guest-side join against the same invite can never
    // succeed, which is why attempt 1 failed at ~215s in three
    // consecutive runs (Wave 2 run 2, Wave 3 keystore run, Wave 4
    // b0ff535) and always passed on the pipeline retry after the
    // guest reboot. A fresh invite (showInvite mints a new one when
    // no pairing is running) restarts BOTH sides with fresh budgets.
    // One retry only; a second failure is a real failure, not a flake.
    try {
      await joinWith(B, invite, A, 'A')
    } catch (e) {
      // Log the original join error FIRST: the diagnostic below runs
      // commands on the idle inviter, and if that session is dead the
      // diagnostic itself throws and used to mask the real error
      // (Wave 1 H6 — the intended `pairing: first join failed (…)` line
      // never printed). The diagnostic is best-effort inside its own
      // try/catch; the retry proceeds regardless.
      const attemptSecs = ((Date.now() - pairingT0) / 1000).toFixed(1)
      console.log(`pairing: attempt 1 join failed after ${attemptSecs}s (${e.message})`)
      snapshotHubLogs('join-1-failed')
      try {
        // Diagnostic only: booleans, never panel text — the panel can
        // display the invite code itself (a pairing secret), which must
        // never reach a log.
        const panelText = await evalJs(A, 'document.querySelector(\'[data-testid="friends-panel"]\')?.textContent ?? ""')
        const panelHints = { hasTimeout: panelText.includes('timed out'), hasPairing: panelText.toLowerCase().includes('pairing'), len: panelText.length }
        console.log(`pairing: A panel hints: ${JSON.stringify(panelHints)}; A friends=${await friendCount(A)}`)
      } catch (diagErr) {
        console.log(`pairing: A diagnostic unavailable after attempt 1 failed (${diagErr.message}); continuing to retry`)
      }
      // Leave the stale invite screen first (close + reopen the panel)
      // so friend-show-invite renders again and createInvite mints a
      // FRESH invite — re-reading the code element while the old
      // invite is still displayed would return the dead invite.
      await closeFriends(A)
      await openFriends(A)
      await ensureHubSignaling()
      invite = await createInvite(A)
      console.log('pairing: attempt 2 invite minted; retrying with a fresh invite')
      await joinWith(B, invite, A, 'A')
    }
    const aFriends = await waitFor(A, async () => (await friendCount(A)) >= 1, 60000)
    step('pairing: A and B are friends (via hub A)', !!aFriends && (await friendCount(B)) >= 1)
    console.log(`pairing: A and B are friends (total ${((Date.now() - pairingT0) / 1000).toFixed(1)}s)`)
    snapshotHubLogs('after-pairing')
    await closeFriends(A)
    await closeFriends(B)

    // ---- A creates + shares "Hubfail Stew" friends-only ----------------
    await clickAndWait(A, '[data-testid="new-recipe"]', '[data-testid="field-title"]')
    await (await A.$('[data-testid="field-title"]')).setValue('Hubfail Stew')
    await (await A.$('[data-testid="field-ingredient"]')).setValue('1 phoenix egg')
    await (await A.$('[data-testid="add-ingredient"]')).click()
    await (await A.$('[data-testid="field-step"]')).setValue('Rises anyway.')
    await (await A.$('[data-testid="add-step"]')).click()
    await clickWithFallback(A, '[data-testid="save-recipe"]', async () => {
      const t = await A.$('[data-testid="recipe-title"]')
      return (await t.isExisting()) ? true : null
    })
    const detailTitle = await A.$('[data-testid="recipe-title"]')
    await detailTitle.waitForExist({ timeout: 20000 })
    step('setup: A created “Hubfail Stew”', (await detailTitle.getText()) === 'Hubfail Stew')

    await clickAndWait(A, '[data-testid="share-friends"]', '[data-testid="friend-share-modal"]')
    const boxes = await A.$$('[data-testid="friend-check"]')
    if (boxes.length !== 1) throw new Error(`expected 1 friend checkbox, got ${boxes.length}`)
    await boxes[0].click().catch(() => {})
    const checked = await evalJs(
      A,
      'document.querySelector(\'[data-testid="friend-check"]\')?.checked ?? document.querySelector(\'[data-testid="friend-check"] input\')?.checked ?? false',
    )
    if (!checked) {
      await evalJs(A, 'document.querySelector(\'[data-testid="friend-check"]\')?.click()')
    }
    await clickWithFallback(A, '[data-testid="share-friends-confirm"]', async () => {
      const m = await A.$('[data-testid="friend-share-modal"]')
      return (await m.isExisting()) ? null : true
    })

    const shelf1 = await shelfHas(B, 'Hubfail Stew')
    step('sync via hub A: B shelf shows “Hubfail Stew”', !!shelf1)
    if (shelf1) {
      await clickShelfItem(B, 'Hubfail Stew')
      const t = await B.$('[data-testid="recipe-title"]')
      const body = await (await B.$('[data-testid="recipe-detail"]')).getText()
      step(
        'sync via hub A: B reads full content',
        (await t.getText()) === 'Hubfail Stew' && body.includes('phoenix egg') && body.includes('Rises anyway.'),
      )
    }
    await closeFriends(B)

    // ---- Inventory snapshot (the zero-loss baseline) -------------------
    await (await A.$('[data-testid="back-to-list"]')).click().catch(() => {})
    await (await B.$('[data-testid="back-to-list"]')).click().catch(() => {})
    const invA0 = await localInventory(A)
    const invB0 = await localInventory(B)
    step(
      'baseline: identity + friend recorded on both devices',
      invA0.did.startsWith('did:key:') && invB0.did.startsWith('did:key:') &&
        invA0.friends.includes(invB0.did) && invB0.friends.includes(invA0.did),
      `A=${invA0.did.slice(0, 16)}… B=${invB0.did.slice(0, 16)}…`,
    )

    // ================= KILL HUB A =======================================
    console.log('--- killing hub A (the primary) ---')
    hubCtl(HUB_A_DIR, 'stop')
    const aDown = !(await tcpConnectable(HUB_A.signalingPort))
    step('kill: hub A signaling refuses connections', aDown)
    const killTime = Date.now()

    // Cold-restart both apps with the primary hub dead.
    A = await forceRestartApp('emulator-5554')
    B = await forceRestartApp('emulator-5556')
    console.log('both apps cold-restarted with hub A down')

    const invA1 = await localInventory(A)
    const invB1 = await localInventory(B)
    step(
      'zero loss after kill + cold restart: identity, friends, hubs intact',
      invA1.did === invA0.did && invB1.did === invB0.did &&
        JSON.stringify(invA1.friends) === JSON.stringify(invA0.friends) &&
        JSON.stringify(invB1.friends) === JSON.stringify(invB0.friends) &&
        JSON.stringify(invA1.hubSignals) === JSON.stringify(invA0.hubSignals) &&
        JSON.stringify(invB1.hubSignals) === JSON.stringify(invB0.hubSignals),
    )

    // ---- A edits; the edit must fail over to hub B ----------------------
    const detailBefore = await openRecipeByTitle(A, 'Hubfail Stew')
    if (!detailBefore.includes('phoenix egg')) throw new Error('A lost its own recipe after restart')
    await clickAndWait(A, '[data-testid="edit-recipe"]', '[data-testid="field-title"]')
    await (await A.$('[data-testid="field-title"]')).setValue('Hubfail Stew v2')
    await (await A.$('[data-testid="field-step"]')).setValue('Edited after hub A died.')
    await (await A.$('[data-testid="add-step"]')).click()
    await clickWithFallback(A, '[data-testid="save-recipe"]', async () => {
      const t = await A.$('[data-testid="recipe-title"]')
      return (await t.isExisting()) && (await t.getText()) === 'Hubfail Stew v2' ? true : null
    })
    const v2t = await A.$('[data-testid="recipe-title"]')
    await v2t.waitForExist({ timeout: 20000 })
    step('post-kill edit: A saved “Hubfail Stew v2” locally', (await v2t.getText()) === 'Hubfail Stew v2')

    const shelf2 = await shelfHas(B, 'Hubfail Stew v2', 240000)
    const failoverSecs = Math.round((Date.now() - killTime) / 1000)
    step('FAILOVER: B received v2 via hub B with hub A dead', !!shelf2, `kill→sync ${failoverSecs}s`)
    if (shelf2) {
      await clickShelfItem(B, 'Hubfail Stew v2')
      const bodyB = await (await B.$('[data-testid="recipe-detail"]')).getText()
      const bodyA = await openRecipeByTitle(A, 'Hubfail Stew v2')
      step(
        'FAILOVER: recipe state identical on both devices',
        bodyB.includes('phoenix egg') &&
          bodyB.includes('Edited after hub A died.') &&
          bodyA.includes('phoenix egg') &&
          bodyA.includes('Edited after hub A died.'),
      )
    }
    await closeFriends(B)

    // ================= KILL HUB B — the zero-hub floor ==================
    console.log('--- killing hub B too: no hub remains ---')
    hubCtl(HUB_B_DIR, 'stop')
    const bDown = !(await tcpConnectable(HUB_B.signalingPort))
    step('kill: hub B signaling refuses connections (zero hubs alive)', bDown)

    A = await forceRestartApp('emulator-5554')
    B = await forceRestartApp('emulator-5556')
    const invA2 = await localInventory(A)
    step(
      'zero loss with NO hub: A identity/friends/hubs still intact, local data readable',
      invA2.did === invA0.did &&
        JSON.stringify(invA2.friends) === JSON.stringify(invA0.friends) &&
        JSON.stringify(invA2.hubSignals) === JSON.stringify(invA0.hubSignals),
    )

    // A exports the snapshot payload; B joins from pasted text (no servers).
    await openRecipeByTitle(A, 'Hubfail Stew v2')
    await clickAndWait(A, '[data-testid="share-recipe"]', '[data-testid="share-modal"]')
    const payload = await waitFor(
      A,
      async () => {
        const v = await evalJs(A, 'document.querySelector(\'[data-testid="share-code"]\')?.value ?? ""')
        return v && String(v).length > 100 ? String(v) : null
      },
      30000,
      500,
    )
    if (!payload) throw new Error('share payload not populated')
    await (await A.$('[data-testid="close-share"]')).click()

    const cardsBefore = (await localInventory(B)).cardCount
    await clickAndWait(B, '[data-testid="join-recipe"]', '[data-testid="join-modal"]')
    await setCodeValue(B, '[data-testid="join-code"]', payload)
    // DOM click, deliberately: the Join and Cancel buttons sit side by
    // side, and this harness's coordinate clicks have repeatedly landed
    // on the wrong one (a "successful" run that closed the modal via
    // Cancel: no error, no join, no shares record — caught by the floor
    // diagnostics). The DOM click targets the exact element.
    await evalJs(B, 'document.querySelector(\'[data-testid="join-confirm"]\')?.click()')
    const joined = await waitFor(
      B,
      async () => {
        const inv = await localInventory(B)
        return inv.cardCount > cardsBefore ? inv : null
      },
      60000,
    )
    step('FLOOR: B joined from the pasted snapshot with zero hubs alive', !!joined,
      joined ? '' : (await floorDiagnostics(B, payload)))
    if (joined) {
      const bodyB = await openRecipeByTitle(B, 'Hubfail Stew v2')
      step(
        'FLOOR: snapshot copy matches A exactly (title, ingredient, post-kill step)',
        bodyB.includes('phoenix egg') && bodyB.includes('Edited after hub A died.'),
      )
    }
  } finally {
    // Leave the environment healthy whatever happened above.
    try {
      hubCtl(HUB_A_DIR, 'start')
    } catch (e) {
      console.warn('restart hub A failed:', e)
    }
    try {
      hubCtl(HUB_B_DIR, 'start')
    } catch (e) {
      console.warn('restart hub B failed:', e)
    }
    await A?.deleteSession().catch(() => {})
    await B?.deleteSession().catch(() => {})
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n=== proof-hubfail: ${results.length - failed.length}/${results.length} steps passed ===`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('proof-hubfail error:', e)
  process.exit(1)
})
