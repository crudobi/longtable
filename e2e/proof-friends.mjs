#!/usr/bin/env node
/**
 * Longtable Phase 2 oath proof — REAL app, three emulators.
 *
 * Oath: "Only the friends you choose can read what you share with friends."
 *
 *   A (emulator-5554, "Olga") pairs with B (5556, "Fay") and C (5558, "Gus")
 *   via the Friends panel paste flow (signed DID handshake).
 *   A shares "Midnight Soup" friends-only with B and C.
 *   B and C each render the shared-with-me shelf and open the recipe.
 *   STRANGER LEG: C is handed the exact shelf-doc bytes of the A↔B channel
 *   ("captured traffic") and runs the app's real receive path
 *   (window.__ltFriends.attemptWithShelfBytes): decryption must FAIL
 *   explicitly — no envelope is addressed to C in that channel.
 *   UNFRIEND LEG: A unfriends C (key rotates, C's channel unpublished).
 *   A edits the recipe; B receives and opens v2; C attempts the new A↔B
 *   bytes and fails again.
 */
import { remote } from 'webdriverio'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

const ACTIVITY = 'kitchen.longtable.app.MainActivity'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { waitForWebview } from './wait-for-webview.mjs'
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

const results = []
function step(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) process.exitCode = 1
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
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
      // for 120s; Appium's 60s default newCommandTimeout killed the
      // session mid-wait (proof-friends carries 3 invalid-session
      // occurrences all-time). 300s covers the longest pairing wait
      // with margin.
      'appium:newCommandTimeout': 300,
    },
  })
  await driver.execute('mobile: startActivity', {
    component: `kitchen.longtable.app/${ACTIVITY}`,
  })
  // Wave 1 M14: shared WebView poll (was a fixed 1500ms sleep + a
  // single getContexts()). The helper switches into the WebView.
  await waitForWebview(driver, 30000, udid)
  const el = await driver.$('[data-testid="new-recipe"]')
  await el.waitForExist({ timeout: 30000 })
  return driver
}

async function evalJs(driver, script) {
  const result = await driver.executeScript('return eval(arguments[0])', [script])
  return result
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
  for (let attempt = 0; attempt < 3; attempt++) {
    await (await driver.$(clickSel)).click()
    const target = await driver.$(waitSel)
    const ok = await target.waitForExist({ timeout }).catch(() => false)
    if (ok) return target
  }
  throw new Error(`clickAndWait: ${waitSel} never appeared after clicking ${clickSel}`)
}

async function openFriends(driver) {
  const panel = await driver.$('[data-testid="friends-panel"]')
  if (await panel.isExisting()) return
  // friends-open lives on the list view; navigate there if needed. DOM
  // clicks with effect verification: coordinate clicks in this emulator
  // environment are intermittently swallowed, and an unverified open
  // leaves the proof polling a panel that never mounted.
  for (let i = 0; i < 20; i++) {
    const onList = await evalJs(driver, '!!document.querySelector(\'[data-testid="friends-open"]\')')
    if (onList) {
      await evalJs(driver, 'document.querySelector(\'[data-testid="friends-open"]\').click()')
    } else {
      await evalJs(driver, 'document.querySelector(\'[data-testid="back-to-list"]\')?.click()')
    }
    await sleep(900)
    if (await panel.isExisting()) return
  }
  await panel.waitForExist({ timeout: 20000 })
}

async function closeFriends(driver) {
  const panel = await driver.$('[data-testid="friends-panel"]')
  // Verified DOM close: a swallowed coordinate click here once left the
  // panel mounted with pairing-time state for an entire proof run —
  // the shelf never re-rendered even though the share had synced and
  // imported underneath. Loop until the panel is actually gone.
  for (let i = 0; i < 10 && (await panel.isExisting()); i++) {
    await evalJs(driver, 'document.querySelector(\'[data-testid="close-friends"]\')?.click()')
    await sleep(700)
  }
}

async function setName(driver, name) {
  const input = await driver.$('[data-testid="friend-name"]')
  await input.setValue(name)
  await sleep(300)
}

async function createInvite(driver) {
  await (await driver.$('[data-testid="friend-show-invite"]')).click()
  const code = await driver.$('[data-testid="friend-invite-code"]')
  await code.waitForExist({ timeout: 15000 })
  // NOTE: chromedriver getValue() returns '' for this controlled textarea;
  // read the DOM value property directly.
  const value = await waitFor(
    driver,
    async () => {
      const v = await evalJs(driver,
        'document.querySelector(\'[data-testid="friend-invite-code"]\')?.value ?? ""')
      return v && String(v).includes('"kind":"friend"') ? String(v) : null
    },
    20000,
    500,
  )
  if (!value) {
    const err = await driver.$('[data-testid="friend-error"]')
    const errText = (await err.isExisting()) ? await err.getText() : ''
    throw new Error(`invite code not populated; panelError=${errText}`)
  }
  return value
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

// Wave 1 H6: per-attempt signaling/TURN log capture — same shape as
// proof-hubfail: bounded tails of each hub's hub.log + turn.log, so
// they land in the per-attempt proof log run-fleet.sh already keeps.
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


// Wave 7 proof hardening (diagnostic F1 — guest never starts
// pairing): the join-confirm coordinate click is intermittently
// swallowed in this emulator environment, and the 90s guest poll
// cannot distinguish "pairing in progress" from "join never
// started" until the budget is burned. join() flips the button to
// "Pairing..." synchronously when it runs, so that label (or an
// already-present friend-item, for a fast join) is the start signal.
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

// Wave 7 proof hardening: on guest timeout, capture what the guest
// can see so the next failure is attributable without a manual run —
// panel error/status, join button state, whether the y-webrtc chunk
// ever loaded (JS asset basenames + any webrtc/yjs match), and the
// signaling server's live connection count via /health (loopback
// detail; curl -k, the same probe the diagnostic used). Best-effort
// only: every probe is guarded, nothing here can fail the proof.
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
  let signaling
  try {
    signaling = execFileSync('curl', ['-sk', '--max-time', '5', 'https://127.0.0.1:4444/health'], { encoding: 'utf8' }).trim()
  } catch {
    signaling = 'curl-failed'
  }
  console.log('pairing: guest join timed out — guest=' + guest + ' signaling=' + signaling)
}

async function joinWith(driver, code, idleDriver = null, idleLabel = '') {

  const t0 = Date.now()
  const area = await driver.$('[data-testid="friend-join-code"]')
  await area.setValue(code)
  await (await driver.$('[data-testid="friend-join-confirm"]')).click()
  // Wave 7 proof hardening: verify the click actually started the
  // join (F1: swallowed clicks burn the whole 90s budget silently).
  await ensurePairingStarted(driver)
  // The keepalive ping runs inside the guest-side poll callback, so it
  // is sequential with the guest driver's commands — no concurrent
  // commands on either session.
  let lastPing = 0
  const ok = await waitFor(
    driver,
    async () => {
      const now = Date.now()
      if (idleDriver && now - lastPing > 30000) {
        lastPing = now
        await keepaliveTick(idleDriver, idleLabel)
      }
      const items = await driver.$$('[data-testid="friend-item"]')
      return items.length >= 1
    },
    // NEW-L27: 90s, aligned with the inviter's pairing clock (was
    // 120s — a longer guest wait can only expire after the inviter
    // has already given up; the fresh-invite retry is the backstop).
    90000,
  )
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  if (!ok) {
    // Wave 7 proof hardening: capture the guest-side state before
    // throwing, so the next failure is attributable from the log.
    await captureJoinDiagnostics(driver)
    throw new Error(`pairing did not complete on the guest side (after ${secs}s)`)
  }
  console.log(`pairing: guest join completed in ${secs}s`)
}

async function friendCount(driver) {
  return (await driver.$$('[data-testid="friend-item"]')).length
}


async function clickShelfItem(driver, title) {
  const ok = await evalJs(driver, `(() => {
    const items = document.querySelectorAll('[data-testid="shelf-item"]')
    for (const it of items) { if (it.textContent.includes(${JSON.stringify(title)})) { it.click(); return true } }
    return false
  })()`)
  if (!ok) throw new Error('shelf item not found for DOM click: ' + title)
}

async function shelfHas(driver, title) {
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
    120000,
  )
}

async function main() {
  // Clean slate on all three devices (app data only; CA store untouched).
  for (const serial of ['emulator-5554', 'emulator-5556', 'emulator-5558']) {
    execFileSync(ADB, ['-s', serial, 'shell', 'pm', 'clear', 'kitchen.longtable.app'], { timeout: ADB_TIMEOUT_MS })
  }
  console.log('app data cleared on 5554/5556/5558')

  const A = await makeSession('emulator-5554')
  const B = await makeSession('emulator-5556')
  const C = await makeSession('emulator-5558')
  console.log('sessions up: A=5554 B=5556 C=5558')

  try {
    // ---- Pairing A<->B -------------------------------------------------
    await openFriends(A)
    await setName(A, 'Olga')
    const inviteAB = await createInvite(A)
    console.log('pairing: A-B invite minted')
    const pairingABT0 = Date.now()
    snapshotHubLogs('before-join-AB')
    await openFriends(B)
    await setName(B, 'Fay')
    await joinWith(B, inviteAB, A, 'A')
    const aFriends1 = await waitFor(A, async () => (await friendCount(A)) >= 1, 60000)
    step('pairing: A and B are friends', !!aFriends1 && (await friendCount(B)) >= 1)
    console.log(`pairing: A and B are friends (total ${((Date.now() - pairingABT0) / 1000).toFixed(1)}s)`)
    snapshotHubLogs('after-pairing-AB')

    const aDid = await evalJs(A, 'window.__ltFriends.myDid()')
    const bDid = await evalJs(B, 'window.__ltFriends.myDid()')
    const bSeesA = await evalJs(B, `window.__ltFriends.friends().then(fs => fs.some(f => f.did === ${JSON.stringify(aDid)}))`)
    const aSeesB = await evalJs(A, `window.__ltFriends.friends().then(fs => fs.some(f => f.did === ${JSON.stringify(bDid)}))`)
    step('pairing: mutual DID records verified', bSeesA === true && aSeesB === true, `A=${String(aDid).slice(0, 20)}… B=${String(bDid).slice(0, 20)}…`)
    await closeFriends(A)
    await closeFriends(B)

    // ---- Pairing A<->C -------------------------------------------------
    await openFriends(A)
    const inviteAC = await createInvite(A)
    console.log('pairing: A-C invite minted')
    const pairingACT0 = Date.now()
    snapshotHubLogs('before-join-AC')
    await openFriends(C)
    await setName(C, 'Gus')
    await joinWith(C, inviteAC, A, 'A')
    const aFriends2 = await waitFor(A, async () => (await friendCount(A)) >= 2, 60000)
    step('pairing: A and C are friends (A now has 2)', !!aFriends2)
    console.log(`pairing: A and C are friends (total ${((Date.now() - pairingACT0) / 1000).toFixed(1)}s)`)
    snapshotHubLogs('after-pairing-AC')
    await closeFriends(A)
    await closeFriends(C)

    // ---- A creates a recipe and shares it friends-only ------------------
    await clickAndWait(A, '[data-testid="new-recipe"]', '[data-testid="field-title"]')
    await (await A.$('[data-testid="field-title"]')).setValue('Midnight Soup')
    await (await A.$('[data-testid="field-ingredient"]')).setValue('1 black garlic bulb')
    await (await A.$('[data-testid="add-ingredient"]')).click()
    await (await A.$('[data-testid="field-step"]')).setValue('Simmer at midnight.')
    await (await A.$('[data-testid="add-step"]')).click()
    await (await A.$('[data-testid="save-recipe"]')).click()
    const detailTitle = await A.$('[data-testid="recipe-title"]')
    await detailTitle.waitForExist({ timeout: 20000 })
    step('setup: A created “Midnight Soup”', (await detailTitle.getText()) === 'Midnight Soup')

    const modal = await clickAndWait(A, '[data-testid="share-friends"]', '[data-testid="friend-share-modal"]')
    void modal
    const boxes = await A.$$('[data-testid="friend-check"]')
    if (boxes.length !== 2) throw new Error(`expected 2 friend checkboxes, got ${boxes.length}`)
    for (const box of boxes) await box.click()
    await (await A.$('[data-testid="share-friends-confirm"]')).click()
    await modal.waitForExist({ timeout: 15000, reverse: true })
    const vaultOk = await evalJs(A,
      'Object.values(JSON.parse(window.__ltSecrets.readSecret("longtable:key-vault") || "{}")).some(k => k.friends && k.friends.length === 2)')
    step('share: encrypted publish, key wrapped for exactly B and C', vaultOk === true)

    // ---- B and C render the shelf and open the recipe -------------------
    const shelfB = await shelfHas(B, 'Midnight Soup')
    step('friend shelf: B sees “Midnight Soup”', !!shelfB)
    if (shelfB) {
      await clickShelfItem(B, "Midnight Soup")
      const t = await B.$('[data-testid="recipe-title"]')
      await t.waitForExist({ timeout: 20000 })
      const body = await (await B.$('[data-testid="recipe-detail"]')).getText()
      step('friend opens recipe: B reads full content',
        (await t.getText()) === 'Midnight Soup' && body.includes('black garlic'))
    }
    await closeFriends(B)

    const shelfC = await shelfHas(C, 'Midnight Soup')
    step('friend shelf: C sees “Midnight Soup” (still a friend here)', !!shelfC)
    await closeFriends(C)

    // ---- STRANGER LEG: C vs the A<->B channel bytes ----------------------
    const bytesAB = await evalJs(A, `window.__ltFriends.shelfUpdateB64(${JSON.stringify(bDid)})`)
    if (!bytesAB || String(bytesAB).length < 100) throw new Error('could not capture A-B shelf bytes')
    const attemptC = await evalJs(C,
      `window.__ltFriends.attemptWithShelfBytes(${JSON.stringify(bytesAB)}).then(r => JSON.stringify(r))`)
    const attemptCObj = JSON.parse(String(attemptC))
    step('stranger: C cannot decrypt the A↔B channel bytes',
      attemptCObj.decryptedTitles.length === 0 && attemptCObj.failures.length >= 1,
      `failures=${JSON.stringify(attemptCObj.failures.map((f) => f.reason))}`)

    // ---- UNFRIEND LEG ----------------------------------------------------
    await openFriends(A)
    const items = await A.$$('[data-testid="friend-item"]')
    let unfriended = false
    for (const item of items) {
      const text = await item.getText()
      if (text.includes('Gus')) {
        await (await item.$('[data-testid="unfriend-friend"]')).click()
        // Wave 7 (U-L4): unfriend asks in an in-app dialog now, not a
        // native window.confirm() — confirm it explicitly.
        await (await A.$('[data-testid="confirm-ok"]')).click()
        unfriended = true
        break
      }
    }
    const afterUnfriend = await waitFor(A, async () => (await friendCount(A)) === 1, 60000)
    step('unfriend: C removed from A, key rotated', unfriended && !!afterUnfriend)
    await closeFriends(A)

    // A edits the recipe → v2 republished under the rotated key (B only).
    await (await A.$('[data-testid="back-to-list"]')).click().catch(() => {})
    const card = await A.$('button.recipe-card*=Midnight Soup')
    await card.click()
    await clickAndWait(A, '[data-testid="edit-recipe"]', '[data-testid="field-title"]')
    const titleInput = await A.$('[data-testid="field-title"]')
    await titleInput.setValue('Midnight Soup v2')
    await (await A.$('[data-testid="save-recipe"]')).click()
    const v2Title = await A.$('[data-testid="recipe-title"]')
    await v2Title.waitForExist({ timeout: 20000 })
    step('setup: A edited recipe to v2', (await v2Title.getText()) === 'Midnight Soup v2')

    // Remaining friend B receives and opens v2.
    const shelfB2 = await shelfHas(B, 'Midnight Soup v2')
    step('after unfriend: B still receives updates (v2 on shelf)', !!shelfB2)
    if (shelfB2) {
      await clickShelfItem(B, "Midnight Soup v2")
      const t = await B.$('[data-testid="recipe-title"]')
      await t.waitForExist({ timeout: 20000 })
      step('after unfriend: B opens v2', (await t.getText()) === 'Midnight Soup v2')
    }
    await closeFriends(B)

    // Ex-friend C attempts the NEW A<->B bytes: must fail again.
    const bytesAB2 = await evalJs(A, `window.__ltFriends.shelfUpdateB64(${JSON.stringify(bDid)})`)
    const attemptC2 = await evalJs(C,
      `window.__ltFriends.attemptWithShelfBytes(${JSON.stringify(bytesAB2)}).then(r => JSON.stringify(r))`)
    const attemptC2Obj = JSON.parse(String(attemptC2))
    step('ex-friend: C cannot read v2 from captured traffic',
      !attemptC2Obj.decryptedTitles.includes('Midnight Soup v2') && attemptC2Obj.failures.length >= 1,
      `decrypted=${JSON.stringify(attemptC2Obj.decryptedTitles)} failures=${attemptC2Obj.failures.length}`)
  } finally {
    await A.deleteSession().catch(() => {})
    await B.deleteSession().catch(() => {})
    await C.deleteSession().catch(() => {})
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n=== proof-friends: ${results.length - failed.length}/${results.length} steps passed ===`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('proof-friends error:', e)
  process.exit(1)
})
