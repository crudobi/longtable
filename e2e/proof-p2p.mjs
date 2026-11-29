/**
 * Phase 1 P2P proof: two emulators converge on the same recipe with no server
 * storing it. TEMPORARY proof script (not part of the e2e gate).
 *
 * Flow:
 *   1. A creates "P2P Pancakes", shares it (QR payload via UI).
 *   2. B joins via pasted payload; assert B lists the recipe.
 *   3. PARTITION: force-stop both apps + kill signaling server.
 *   4. Relaunch both (no signaling = no connection). A renames title,
 *      B adds an ingredient — concurrent offline edits.
 *   5. Restart signaling; relaunch apps; wait for sync.
 *   6. Assert BOTH devices show the merged recipe with zero field loss.
 *
 * Run: node proof-p2p.mjs
 * Requires: signaling server controllable via tmux lt-signaling (we kill/start it).
 */
import { remote } from 'webdriverio';
import { execFileSync } from 'node:child_process';
import net from 'node:net';

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { waitForWebview } from './wait-for-webview.mjs'
// Host layout derives from this file's location (env LT_ROOT wins):
// the repo is <LT_ROOT>/code/longtable.
const LT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LT_ROOT = process.env.LT_ROOT ?? path.resolve(LT_REPO, '..', '..')
const LT_ADB = process.env.ADB ?? path.join(LT_ROOT, 'tools/android-sdk/platform-tools/adb')
const ADB = LT_ADB;
// Hang protection (Wave 6): every synchronous adb call is bounded —
// a hung adb used to block the proof stage forever. 300s is far
// above normal adb latency (seconds) and far below the 1500s
// stage timeout; Node throws ETIMEDOUT on expiry.
const ADB_TIMEOUT_MS = 300_000
const PKG = 'kitchen.longtable.app';
const SIGNAL_TMUX = 'lt-signaling';
// tmux panes do not inherit LT_ROOT, and server.mjs derives its
// fixture-cert path from LT_ROOT when unset — from a CI worktree
// the path-derived fallback is wrong and the L15 guard refuses
// to start. Forward the value this proof already has in its env.
const SIGNAL_CMD = 'env LT_ROOT=' + LT_ROOT + ' node ' + path.join(LT_REPO, 'signaling/server.mjs');

const adb = (serial, ...args) =>
  execFileSync(ADB, ['-s', serial, ...args], { stdio: 'pipe', timeout: ADB_TIMEOUT_MS }).toString();

function makeDriver(udid) {
  return remote({
    protocol: 'http', hostname: '127.0.0.1', port: 4723, path: '/',
    capabilities: {
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:udid': udid,
      'appium:appPackage': PKG,
      'appium:appActivity': `${PKG}.MainActivity`,
      'appium:noReset': true,
      'appium:chromedriverAutodownload': true,
      'appium:newCommandTimeout': 180,
    },
  });
}

// Wave 1 M14: the shared waitForWebview helper (same 60s budget this
// file already used) replaces the local webview() poll.
async function webview(driver, label) {
  await waitForWebview(driver, 60000, label)
}

const el = (driver, sel, timeout = 15000) =>
  driver.$(sel).then(async (e) => { await e.waitForExist({ timeout }); return e; });

async function backToList(driver) {
  // The list header has the "Recipes" back button in detail; from modals use close.
  for (let i = 0; i < 4; i++) {
    try {
      const list = await driver.$('[data-testid="recipe-list"]');
      if (await list.isExisting()) return;
    } catch { /* ignore */ }
    await driver.back().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 800));
  }
}

// Port probe: a plain TCP connect tells us whether anything still
// listens on :4444 (the signaling port).
function portOpen(port, ms = 1000) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1')
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
    s.setTimeout(ms, () => { s.destroy(); resolve(false) })
  })
}

// Kill-step guard: fail the step if signaling will not die, instead
// of passing a vacuous partition.
async function waitForSignalingDown(timeoutMs = 10000) {
  const t0 = Date.now()
  for (;;) {
    if (!(await portOpen(4444, 500))) return
    if (Date.now() - t0 > timeoutMs) throw new Error('signaling still listening on :4444 after kill')
    await new Promise((r) => setTimeout(r, 500))
  }
}

async function signaling(action) {
  // action: 'kill' | 'start'
  if (action === 'kill') {
    // Root-cause fix for the f93743f CI failure (4/4 p2p attempts):
    // killing the tmux session is not the same as killing the listener.
    // A previous run's signaling node can outlive its tmux session (the
    // session's server socket went away while node kept :4444 — orphan
    // PID 1097543, started 06:53:42 in the 3ab5568 run, still answering
    // /health at 07:19). Provision then reports "already up" from the
    // bare port check and never creates a session, so this kill threw
    // "can't find session" and the partition step failed — while the
    // orphan kept serving, which would also have made the partition
    // itself vacuous. Kill the session if present, then kill whatever
    // still listens on :4444, and VERIFY the port is actually closed
    // before returning: the partition gate needs signaling truly down.
    // This strengthens the gate; it does not weaken it.
    try { execFileSync('tmux', ['kill-session', '-t', SIGNAL_TMUX], { stdio: 'ignore' }); } catch { /* already dead */ }
    try { execFileSync('fuser', ['-k', '4444/tcp'], { stdio: 'ignore' }); } catch { /* nothing listening */ }
    await waitForSignalingDown()
  } else {
    try { execFileSync('tmux', ['kill-session', '-t', SIGNAL_TMUX], { stdio: 'ignore' }); } catch { /* already dead */ }
    execFileSync('tmux', ['new', '-s', SIGNAL_TMUX, '-d', SIGNAL_CMD], { stdio: 'ignore' });
  }
}

// Heal-step guard: a restarted signaling server that died instantly
// (e.g. the L15 TLS refusal) used to pass as "signaling up" because
// nothing checked the port — the peers then burned two 3-minute
// convergence timeouts. Poll :4444 and fail the step if it never
// listens, instead of claiming success.
async function waitForSignaling(timeoutMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    const up = await new Promise((resolve) => {
      const sock = net.connect(4444, '127.0.0.1');
      sock.on('connect', () => { sock.destroy(); resolve(true); });
      sock.on('error', () => { sock.destroy(); resolve(false); });
    });
    if (up) return;
    if (Date.now() - t0 > timeoutMs) {
      throw new Error('signaling did not start: port 4444 not listening after restart');
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

function launch(serial) {
  adb(serial, 'shell', 'am', 'start', '-n', `${PKG}/${PKG}.MainActivity`);
}
function forceStop(serial) {
  adb(serial, 'shell', 'am', 'force-stop', PKG);
}

let failures = 0;
async function step(name, fn) {
  process.stdout.write(`[....] ${name}\n`);
  try {
    const detail = await fn();
    console.log(`       PASS — ${detail}`);
  } catch (e) {
    failures++;
    console.log(`       FAIL — ${String(e.message || e).split('\n')[0]}`);
  }
}

const A = 'emulator-5554';
const B = 'emulator-5556';
let driverA, driverB;
let recipeId = null;

try {
  // Fresh state on both
  forceStop(A); forceStop(B);
  adb(A, 'shell', 'pm', 'clear', PKG);
  adb(B, 'shell', 'pm', 'clear', PKG);
  launch(A); launch(B);

  driverA = await makeDriver(A);
  driverB = await makeDriver(B);
  await webview(driverA, 'A');
  await webview(driverB, 'B');

  // 1. A creates a recipe
  await step('A creates "P2P Pancakes"', async () => {
    await (await el(driverA, '[data-testid="new-recipe"]')).click();
    await (await el(driverA, '[data-testid="field-title"]')).setValue('P2P Pancakes');
    for (const ing of ['2 cups flour', '1 tsp salt']) {
      await (await el(driverA, '[data-testid="field-ingredient"]')).setValue(ing);
      await (await el(driverA, '[data-testid="add-ingredient"]')).click();
    }
    for (const st of ['Mix well.', 'Cook.']) {
      await (await el(driverA, '[data-testid="field-step"]')).setValue(st);
      await (await el(driverA, '[data-testid="add-step"]')).click();
    }
    await (await el(driverA, '[data-testid="save-recipe"]')).click();
    await el(driverA, '[data-testid="recipe-detail"]');
    return 'created';
  });

  // 2. A shares -> capture payload
  let payload = null;
  await step('A shares the recipe (QR payload)', async () => {
    await (await el(driverA, '[data-testid="share-recipe"]')).click();
    await el(driverA, '[data-testid="share-modal"]');
    await el(driverA, '[data-testid="share-qr"]');
    payload = await driverA.executeScript(
      'return document.querySelector(\'[data-testid="share-code"]\').value;', []
    );
    if (!payload || !payload.includes('longtable-share-')) throw new Error('payload missing room');
    recipeId = (JSON.parse(payload)).recipeId;
    await (await el(driverA, '[data-testid="close-share"]')).click();
    await backToList(driverA);
    // Flush wait: the share must reach the Keystore before any force-stop.
    await driverA.executeScript('return window.__ltSecrets.flush();', []);
    return `room ${(JSON.parse(payload)).room}`;
  });

  // 3. B joins
  await step('B joins via pasted code', async () => {
    // DOM clicks for the modal flow: coordinate clicks on these buttons
    // are intermittently swallowed/misdirected in this emulator +
    // chromedriver environment (Phase 4 proof-hubfail diagnostics: a
    // coordinate click on Join could land on the adjacent Cancel,
    // closing the modal with no join and no error). Same real elements,
    // same assertions below.
    await driverB.executeScript(
      'document.querySelector(\'[data-testid="join-recipe"]\')?.click();', []
    );
    await el(driverB, '[data-testid="join-modal"]');
    await (await el(driverB, '[data-testid="join-code"]')).setValue(payload);
    await driverB.executeScript(
      'document.querySelector(\'[data-testid="join-confirm"]\')?.click();', []
    );
    // Wait for the recipe to appear in B's list (sync may take a few seconds)
    const t0 = Date.now();
    let found = false;
    while (Date.now() - t0 < 30000) {
      await backToList(driverB).catch(() => undefined);
      try {
        const items = await driverB.$$('[data-testid="recipe-item"]');
        for (const it of items) {
          const txt = await it.getText();
          if (txt.includes('P2P Pancakes')) { found = true; break; }
        }
        if (found) break;
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!found) throw new Error('B never listed the shared recipe');
    const bShares = await driverB.executeScript('return window.__ltSecrets.readSecret("longtable:shares");', []);
    if (!bShares || !bShares.includes(recipeId)) throw new Error('B join did not persist share');
    // Let the Keystore flush land: force-stop before the flush loses the
    // saved share.
    await driverB.executeScript('return window.__ltSecrets.flush();', []);
    return 'B lists "P2P Pancakes", share persisted+flushed';
  });

  // 4. PARTITION: kill apps + signaling
  await step('partition: force-stop both apps, kill signaling', async () => {
    await driverA.deleteSession().catch(() => undefined);
    await driverB.deleteSession().catch(() => undefined);
    driverA = driverB = null;
    forceStop(A); forceStop(B);
    await signaling('kill');
    await new Promise((r) => setTimeout(r, 2000));
    return 'no peer connection possible';
  });

  // 5. Relaunch (no signaling), concurrent offline edits
  await step('A renames title while partitioned', async () => {
    launch(A);
    driverA = await makeDriver(A);
    await webview(driverA, 'A2');
    await el(driverA, '[data-testid="recipe-list"]', 30000);
    await el(driverA, '[data-testid="recipe-item"]', 30000);
    // Open the recipe and edit the title
    const items = await driverA.$$('[data-testid="recipe-item"]');
    let opened = false;
    for (const it of items) {
      if ((await it.getText()).includes('P2P Pancakes')) { await it.click(); opened = true; break; }
    }
    if (!opened) throw new Error('A lost the recipe after relaunch');
    await el(driverA, '[data-testid="recipe-detail"]');
    await (await el(driverA, '[data-testid="edit-recipe"]')).click();
    const title = await el(driverA, '[data-testid="field-title"]');
    await title.setValue('P2P Pancakes REMIXED');
    await (await el(driverA, '[data-testid="save-recipe"]')).click();
    await el(driverA, '[data-testid="recipe-detail"]');
    await backToList(driverA);
    return 'title -> "P2P Pancakes REMIXED"';
  });

  await step('B adds ingredient while partitioned', async () => {
    launch(B);
    driverB = await makeDriver(B);
    await webview(driverB, 'B2');
    // Wait for the list to actually render before interacting
    await el(driverB, '[data-testid="recipe-list"]', 30000);
    await el(driverB, '[data-testid="recipe-item"]', 30000);
    const items = await driverB.$$('[data-testid="recipe-item"]');
    let opened = false;
    for (const it of items) {
      if ((await it.getText()).includes('P2P Pancakes')) { await it.click(); opened = true; break; }
    }
    if (!opened) throw new Error('B lost the recipe after relaunch');
    await el(driverB, '[data-testid="recipe-detail"]');
    await (await el(driverB, '[data-testid="edit-recipe"]')).click();
    await (await el(driverB, '[data-testid="field-ingredient"]')).setValue('1 tbsp sugar');
    await (await el(driverB, '[data-testid="add-ingredient"]')).click();
    await (await el(driverB, '[data-testid="save-recipe"]')).click();
    await el(driverB, '[data-testid="recipe-detail"]');
    await backToList(driverB);
    return 'ingredients += "1 tbsp sugar"';
  });

  // 6. Heal: restart signaling, relaunch apps, wait for sync
  await step('heal partition, wait for sync', async () => {
    await signaling('start');
    await waitForSignaling();
    await driverA.deleteSession().catch(() => undefined);
    await driverB.deleteSession().catch(() => undefined);
    forceStop(A); forceStop(B);
    launch(A); launch(B);
    driverA = await makeDriver(A);
    driverB = await makeDriver(B);
    await webview(driverA, 'A3');
    await webview(driverB, 'B3');
    return 'signaling up, apps relaunched';
  });

  // 6b. Live y-webrtc sync (works now that the test CA is installed on both
  // emulators: signaling connects, peers discover each other, and the data
  // channel carries the Yjs updates automatically — no manual hook needed).
  // Step 7 polls each device for convergence (up to 60s each); this step just
  // gives ICE a moment to establish before the first poll.
  await step('live y-webrtc sync window', async () => {
    await new Promise((r) => setTimeout(r, 15000));
    return 'peers syncing via WebRTC data channel';
  });

  // 7. Assert convergence with zero field loss on BOTH devices
  async function readRecipe(driver, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      try {
        await backToList(driver);
        const items = await driver.$$('[data-testid="recipe-item"]');
        for (const it of items) {
          const txt = await it.getText();
          if (txt.includes('P2P Pancakes')) { await it.click(); break; }
        }
        await el(driver, '[data-testid="recipe-detail"]', 10000);
        const title = await (await el(driver, '[data-testid="recipe-title"]')).getText();
        const body = await (await el(driver, '[data-testid="recipe-detail"]')).getText();
        // Converged when BOTH edits are visible
        if (title.includes('REMIXED') && body.includes('1 tbsp sugar')) {
          return { title, hasSugar: true, hasFlour: body.includes('2 cups flour') };
        }
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 3000));
    }
    throw new Error(`${label}: never converged`);
  }

  await step('A converged with zero field loss', async () => {
    const r = await readRecipe(driverA, 'A');
    if (!r.hasFlour) throw new Error('A lost original ingredients');
    return `title="${r.title}", sugar present, flour present`;
  });

  await step('B converged with zero field loss', async () => {
    const r = await readRecipe(driverB, 'B');
    if (!r.hasFlour) throw new Error('B lost original ingredients');
    return `title="${r.title}", sugar present, flour present`;
  });

} finally {
  try { await driverA?.deleteSession(); } catch { /* ignore */ }
  try { await driverB?.deleteSession(); } catch { /* ignore */ }
}

console.log(`==== p2p proof: ${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'} ====`);
process.exit(failures === 0 ? 0 : 1);
