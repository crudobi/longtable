/**
 * Release-config pairing proof (F1, 2026-12-31 review — Critical).
 *
 * The defect: the seeded default hub carries a TURN URL + username
 * with the credential injected only into proof builds
 * (VITE_LT_DEV_TURN_PASSWORD). In release builds the credential is
 * absent by design, getIceServers emitted the credential-less TURN
 * entry anyway, and browsers threw InvalidAccessError from the
 * RTCPeerConnection constructor — share-by-code, friends pairing and
 * manual SDP were all dead out of the box, with the UI waiting
 * forever. CI never caught it: the proof build injects the password,
 * and the release build was only checked for credential absence,
 * never exercised for pairing.
 *
 * This proof closes that blind spot. It runs against the
 * release-config APK the pipeline's release-build stage just built
 * (hooks off, no dev TURN password injected — asserted in-device
 * below via the absent debug hooks; the release-build stage asserts
 * the credential itself is absent from the bundle), on fresh app
 * data, with the built-in default hub present and untouched on both
 * devices (asserted via the Hubs UI; nothing is added or removed).
 * Pairing is exercised through the real UI only — no debug hooks:
 *
 *   1. A creates a recipe and shares it by code.
 *   2. B joins via the pasted code.
 *   3. A's share modal must report a connected friend (not wait
 *      forever), and B must list the recipe.
 *   4. A edits the title; B must see the edit live — the embedded
 *      snapshot alone cannot carry it, so this proves the peer
 *      connection itself, not just the join.
 *
 * Run by CI as the proof-release-pairing stage, after release-build
 * and before signed-release/publish, while the fleet is still up.
 * Manually: install a release-config APK on emulator-5554/5556 with
 * Appium + signaling up, then `node e2e/proof-release-pairing.mjs`.
 * It is deliberately NOT part of run-fleet.sh's `all` suite: that
 * suite runs the proof build (hooks on), where the release-config
 * assertions below would fail by design.
 */
import { remote } from 'webdriverio';
import { execFileSync } from 'node:child_process';

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { waitForWebview } from './wait-for-webview.mjs'
// Host layout derives from this file's location (env LT_ROOT wins):
// the repo is <LT_ROOT>/code/longtable.
const LT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LT_ROOT = process.env.LT_ROOT ?? path.resolve(LT_REPO, '..', '..')
const ADB = process.env.ADB ?? path.join(LT_ROOT, 'tools/android-sdk/platform-tools/adb')
// Hang protection (same convention as proof-p2p): every synchronous
// adb call is bounded.
const ADB_TIMEOUT_MS = 300_000
const PKG = 'kitchen.longtable.app';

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

async function webview(driver, label) {
  await waitForWebview(driver, 60000, label)
}

const el = (driver, sel, timeout = 15000) =>
  driver.$(sel).then(async (e) => { await e.waitForExist({ timeout }); return e; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// DOM click on the real element: coordinate clicks in this harness
// are intermittently swallowed/misdirected (proof-p2p / proof-hubfail
// diagnostics); the DOM click targets the identical element.
async function domClick(driver, sel) {
  await driver.executeScript(
    `document.querySelector(${JSON.stringify(sel)})?.click();`, []
  );
}

async function backToList(driver) {
  for (let i = 0; i < 4; i++) {
    try {
      const list = await driver.$('[data-testid="recipe-list"]');
      if (await list.isExisting()) return;
    } catch { /* ignore */ }
    await driver.back().catch(() => undefined);
    await sleep(800);
  }
}

// Poll a DOM text predicate; returns the matching text or throws
// naming what never appeared (with the last text seen, truncated —
// never the share code, which carries the room secret).
async function waitForText(driver, sel, predicate, label, timeoutMs = 90000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    try {
      const e = await driver.$(sel);
      if (await e.isExisting()) {
        last = await e.getText();
        if (predicate(last)) return last;
      }
    } catch { /* retry */ }
    await sleep(2000);
  }
  throw new Error(
    `${label}: never appeared within ${timeoutMs}ms ` +
    `(last text: ${JSON.stringify(last.slice(0, 200))})`
  );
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

try {
  // Fresh state on both: the registry seeds the built-in default hub
  // exactly as a release install does.
  for (const s of [A, B]) {
    adb(s, 'shell', 'am', 'force-stop', PKG);
    adb(s, 'shell', 'pm', 'clear', PKG);
    adb(s, 'shell', 'am', 'start', '-n', `${PKG}/${PKG}.MainActivity`);
  }

  driverA = await makeDriver(A);
  driverB = await makeDriver(B);
  await webview(driverA, 'A');
  await webview(driverB, 'B');

  // Release-config witness: the proof-only debug hooks must be
  // absent. (The release-build stage separately asserts the dev TURN
  // credential is absent from this APK's bundle.)
  await step('release config: debug hooks absent on both devices', async () => {
    for (const [driver, label] of [[driverA, 'A'], [driverB, 'B']]) {
      const hooks = await driver.executeScript(
        'return [typeof window.__ltFriends, typeof window.__ltPublic, typeof window.__ltSecrets].join(",");',
        []
      );
      if (hooks !== 'undefined,undefined,undefined') {
        throw new Error(`${label}: debug hooks present (${hooks}) — not a release-config build`);
      }
    }
    return '__ltFriends/__ltPublic/__ltSecrets all undefined';
  });

  // The F1 precondition: the built-in default hub is present and
  // untouched on both devices. Nothing is added or removed.
  await step('built-in default hub present on both devices', async () => {
    for (const [driver, label] of [[driverA, 'A'], [driverB, 'B']]) {
      await el(driver, '[data-testid="recipe-list"]', 30000);
      await domClick(driver, '[data-testid="open-hubs"]');
      await el(driver, '[data-testid="hubs-modal"]', 30000);
      const row = await driver.$('[data-testid="hub-row-local-dev"]');
      if (!(await row.isExisting())) {
        throw new Error(`${label}: default hub row (hub-row-local-dev) missing`);
      }
      const rowText = await row.getText();
      if (!rowText.includes('Local dev hub')) {
        throw new Error(`${label}: default hub row does not name the Local dev hub`);
      }
      await domClick(driver, '[data-testid="close-hubs"]');
      await sleep(600);
    }
    return 'Local dev hub present, untouched, on A and B';
  });

  await step('A creates "Release Pairing Stew"', async () => {
    await (await el(driverA, '[data-testid="new-recipe"]')).click();
    await (await el(driverA, '[data-testid="field-title"]')).setValue('Release Pairing Stew');
    await (await el(driverA, '[data-testid="field-ingredient"]')).setValue('1 cup rice');
    await (await el(driverA, '[data-testid="add-ingredient"]')).click();
    await (await el(driverA, '[data-testid="field-step"]')).setValue('Simmer.');
    await (await el(driverA, '[data-testid="add-step"]')).click();
    await (await el(driverA, '[data-testid="save-recipe"]')).click();
    await el(driverA, '[data-testid="recipe-detail"]');
    return 'created';
  });

  let payload = null;
  await step('A shares the recipe by code', async () => {
    await (await el(driverA, '[data-testid="share-recipe"]')).click();
    await el(driverA, '[data-testid="share-modal"]');
    await el(driverA, '[data-testid="share-qr"]');
    payload = await driverA.executeScript(
      'return document.querySelector(\'[data-testid="share-code"]\').value;', []
    );
    if (!payload || !payload.includes('longtable-share-')) {
      throw new Error('share code missing room');
    }
    // No peer-connection error state may be showing (F1 UI surface).
    const err = await driverA.$('[data-testid="share-peer-error"]');
    if (await err.isExisting()) {
      throw new Error(`A shows a peer-connection error: ${(await err.getText()).slice(0, 200)}`);
    }
    return 'share code minted, no peer error';
  });

  await step('B joins via pasted code', async () => {
    await domClick(driverB, '[data-testid="join-recipe"]');
    await el(driverB, '[data-testid="join-modal"]');
    await (await el(driverB, '[data-testid="join-code"]')).setValue(payload);
    await domClick(driverB, '[data-testid="join-confirm"]');
    const t0 = Date.now();
    let found = false;
    while (Date.now() - t0 < 60000) {
      await backToList(driverB).catch(() => undefined);
      try {
        const items = await driverB.$$('[data-testid="recipe-item"]');
        for (const it of items) {
          if ((await it.getText()).includes('Release Pairing Stew')) {
            found = true;
            break;
          }
        }
        if (found) break;
      } catch { /* retry */ }
      await sleep(2000);
    }
    if (!found) throw new Error('B never listed the shared recipe');
    return 'B lists "Release Pairing Stew"';
  });

  // The core F1 assertion: with the default hub present in a release
  // build, the peers actually connect — the modal leaves the waiting
  // state instead of sitting there forever.
  await step('A share modal reports a connected friend', async () => {
    const text = await waitForText(
      driverA,
      '[data-testid="share-modal"]',
      (t) => /1 friend connected/.test(t),
      'A connected-friend status',
    );
    return `modal: ${text.split('\n').find((l) => l.includes('connected')) ?? 'connected'}`;
  });

  await step('live edit syncs A -> B over the peer connection', async () => {
    await domClick(driverA, '[data-testid="close-share"]');
    await sleep(600);
    // A is on the recipe detail (share was opened from there).
    await el(driverA, '[data-testid="recipe-detail"]', 30000);
    await (await el(driverA, '[data-testid="edit-recipe"]')).click();
    await (await el(driverA, '[data-testid="field-title"]'))
      .setValue('Release Pairing Stew REMIXED');
    await (await el(driverA, '[data-testid="save-recipe"]')).click();
    await el(driverA, '[data-testid="recipe-detail"]');
    // B opens the recipe and must see the new title arrive live.
    const t0 = Date.now();
    while (Date.now() - t0 < 90000) {
      try {
        await backToList(driverB).catch(() => undefined);
        const items = await driverB.$$('[data-testid="recipe-item"]');
        for (const it of items) {
          if ((await it.getText()).includes('Release Pairing Stew')) {
            await it.click();
            break;
          }
        }
        await el(driverB, '[data-testid="recipe-detail"]', 10000);
        const title = await (await el(driverB, '[data-testid="recipe-title"]')).getText();
        if (title.includes('REMIXED')) return `B sees "${title}"`;
      } catch { /* retry */ }
      await sleep(3000);
    }
    throw new Error('B never received the live title edit');
  });
} finally {
  try { await driverA?.deleteSession(); } catch { /* ignore */ }
  try { await driverB?.deleteSession(); } catch { /* ignore */ }
}

console.log(`==== release-pairing proof: ${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'} ====`);
process.exit(failures === 0 ? 0 : 1);
