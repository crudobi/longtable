#!/usr/bin/env node
// check-staged-deps.mjs — verify a packed hub stage carries every service's
// declared dependencies.
//
// Usage: node hub/check-staged-deps.mjs <stage-dir>
//
// For each service the pack stages (signaling, appview,
// services/atproto-testnet), reads the STAGED package.json's `dependencies`
// and requires <stage>/<service>/node_modules/<dep>/package.json to exist
// for every declared dep. Exits 0 when all are present, 1 naming every
// missing dep otherwise.
//
// Why presence-only (no version check): `npm ci` already guarantees the
// installed version satisfies the declared range; the failure mode this
// guards is a dep missing entirely. Wave 6 packed a stale appview/
// node_modules (85 entries, libsodium-wrappers absent) while the tests
// still passed via upward lookup to the root node_modules — only the
// packed hub broke (AppView died on import 6x in 300s, supervisor exited
// via the restart cap; Wave 8 fix). Checking the STAGED tree, not the
// repo tree, is what catches that: the stage is what ships.
//
// If a service's declared deps cannot be determined from its staged
// manifest (no package.json, unparseable), the check fails loudly for
// that service rather than passing on a guess.
import fs from 'node:fs';
import path from 'node:path';

const SERVICES = ['signaling', 'appview', 'services/atproto-testnet'];

const stage = process.argv[2];
if (!stage) {
  console.error('[depcheck] ERROR: usage: node check-staged-deps.mjs <stage-dir>');
  process.exit(1);
}

const missing = [];
const checked = {};
for (const svc of SERVICES) {
  const pkgPath = path.join(stage, svc, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    console.error(`[depcheck] ERROR: cannot read ${svc} manifest: ${pkgPath} (${e.code || e.message})`);
    process.exit(1);
  }
  const deps = Object.keys(pkg.dependencies || {});
  checked[svc] = deps.length;
  for (const dep of deps) {
    const marker = path.join(stage, svc, 'node_modules', dep, 'package.json');
    if (!fs.existsSync(marker)) {
      missing.push(`${svc}: ${dep}`);
    }
  }
}

if (missing.length > 0) {
  console.error('[depcheck] ERROR: staged node_modules is missing declared dependencies:');
  for (const m of missing) {
    console.error(`[depcheck]   missing: ${m}`);
  }
  console.error('[depcheck] refusing to pack a hub that would die on import; run `npm ci` in the service dir(s) and re-pack.');
  process.exit(1);
}

for (const svc of SERVICES) {
  console.log(`[depcheck] ${svc}: ${checked[svc]} declared deps present`);
}
console.log('[depcheck] staged dependencies OK');
