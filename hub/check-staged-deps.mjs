#!/usr/bin/env node
// check-staged-deps.mjs — verify a packed hub stage carries every service's
// declared dependencies, in a shape Node can actually load.
//
// Usage: node hub/check-staged-deps.mjs <stage-dir>
//
// For each service the pack stages (signaling, appview,
// services/atproto-testnet), reads the STAGED package.json's `dependencies`
// and requires every declared dep to be present under
// <stage>/<service>/node_modules with:
//   - a parseable package.json with a non-empty `name` and `version`
//     (L1, 2026-12-31 review: the old presence-only check passed a
//     stub `{}` manifest; the name is not required to equal the dep
//     key because npm alias installs — undici_v6, string-width-cjs —
//     legitimately carry the aliased package's own name), and
//   - at least one declared entry target that exists (`main`,
//     `module`, or any string target in `exports`). Any-of, not
//     primary-only: real packages declare targets for conditions
//     they do not all ship files for (cliui's import target), and
//     types-only packages (@types/*) declare none at all.
// Transitive `dependencies` of every installed package are checked
// the same way (by name, resolved in the service's node_modules or a
// nested node_modules beside the parent) — the old check was
// direct-deps-only, so a missing transitive dep packed fine and died
// on import in the deployed hub. Optional/peer deps are not required
// (npm legitimately omits them); when present they are still
// validated. Exits 0 when all are present and loadable-shaped, 1
// naming every problem otherwise.
//
// Named limits (printed on every run): this does NOT verify version
// ranges against the lockfile (npm ci guarantees the installed tree
// satisfies them; the failure mode guarded here is a dep missing or
// stubbed in the STAGED tree), does NOT load native bindings, and
// checks only the primary entry target, not every exports subpath.
// Checking the STAGED tree, not the repo tree, is what catches a
// stale node_modules: the stage is what ships (Wave 6: a stale
// appview/node_modules missing libsodium-wrappers packed fine while
// tests passed via upward lookup to the root node_modules).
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

const problems = [];
const checked = {};

function collectTargets(value, out) {
  if (typeof value === 'string') {
    if (!value.includes('*')) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectTargets(v, out);
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      // `types` conditions point at .d.ts files; they prove nothing
      // about the runtime entry and types-only packages ship only
      // those.
      if (key !== 'types') collectTargets(v, out);
    }
  }
  return out;
}

/** Every runtime entry target a package declares. */
function entryTargets(pkg) {
  const out = [];
  if (typeof pkg.main === 'string' && pkg.main) out.push(pkg.main);
  if (typeof pkg.module === 'string' && pkg.module) out.push(pkg.module);
  if (pkg.exports) collectTargets(pkg.exports, out);
  return out;
}

/** Validate one installed package dir; returns its manifest or null. */
function validatePackage(svc, dep, pkgDir, via) {
  const marker = path.join(pkgDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch (e) {
    problems.push(`${svc}: ${dep} (${via}) has no readable package.json at ${marker} (${e.code || e.message})`);
    return null;
  }
  if (typeof pkg.name !== 'string' || !pkg.name) {
    problems.push(`${svc}: ${dep} (${via}) manifest has no name — stub package staged`);
    return null;
  }
  if (typeof pkg.version !== 'string' || !pkg.version) {
    problems.push(`${svc}: ${dep} (${via}) manifest has no version — stub package staged`);
    return null;
  }
  const targets = entryTargets(pkg);
  if (targets.length === 0) {
    // No runtime entry declared: types-only (@types/*) or a package
    // Node resolves by directory index. Accept an index file; a
    // types-only package has neither and is fine — nothing imports
    // it at runtime.
    const hasIndex =
      fs.existsSync(path.join(pkgDir, 'index.js')) ||
      fs.existsSync(path.join(pkgDir, 'index.mjs')) ||
      fs.existsSync(path.join(pkgDir, 'index.cjs'));
    const typesOnly = dep.startsWith('@types/') || typeof pkg.types === 'string' || typeof pkg.typings === 'string';
    if (!hasIndex && !typesOnly) {
      problems.push(`${svc}: ${dep} (${via}) declares no entry target and has no index file in the staged package`);
      return null;
    }
  } else {
    const ok = targets.some((target) => {
      const targetPath = path.join(pkgDir, target);
      return (
        fs.existsSync(targetPath) ||
        fs.existsSync(`${targetPath}.js`) ||
        fs.existsSync(`${targetPath}.mjs`) ||
        fs.existsSync(`${targetPath}.cjs`) ||
        fs.existsSync(path.join(targetPath, 'index.js'))
      );
    });
    if (!ok) {
      problems.push(`${svc}: ${dep} (${via}) none of its declared entry targets exist in the staged package (${targets.slice(0, 3).join(', ')})`);
      return null;
    }
  }
  return pkg;
}

/** Resolve dep for a parent package dir: nested node_modules first,
 * then the service root node_modules (Node's upward lookup, bounded
 * at the service dir — never above it into the repo tree). */
function resolveDep(serviceDir, parentDir, dep) {
  let dir = parentDir;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', dep);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (dir === serviceDir) return null;
    const parent = path.dirname(dir);
    if (parent === dir || !parent.startsWith(serviceDir)) return null;
    dir = parent;
  }
}

for (const svc of SERVICES) {
  const serviceDir = path.join(stage, svc);
  const pkgPath = path.join(serviceDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    console.error(`[depcheck] ERROR: cannot read ${svc} manifest: ${pkgPath} (${e.code || e.message})`);
    process.exit(1);
  }
  const direct = Object.keys(pkg.dependencies || {});
  let total = 0;
  // BFS over direct + transitive dependencies. Visited is keyed by
  // resolved package dir so cycles and diamond deps check once.
  const visited = new Set();
  const queue = direct.map((dep) => ({ dep, parentDir: serviceDir, via: 'direct' }));
  while (queue.length > 0) {
    const { dep, parentDir, via } = queue.shift();
    const pkgDir = resolveDep(serviceDir, parentDir, dep);
    if (!pkgDir) {
      problems.push(`${svc}: ${dep} (${via}) is missing from the staged node_modules`);
      continue;
    }
    if (visited.has(pkgDir)) continue;
    visited.add(pkgDir);
    total++;
    const manifest = validatePackage(svc, dep, pkgDir, via);
    if (!manifest) continue;
    for (const child of Object.keys(manifest.dependencies || {})) {
      queue.push({ dep: child, parentDir: pkgDir, via: `transitive via ${dep}` });
    }
  }
  checked[svc] = { direct: direct.length, total };
}

if (problems.length > 0) {
  console.error('[depcheck] ERROR: staged node_modules is missing or stubbing declared dependencies:');
  for (const p of problems) {
    console.error(`[depcheck]   ${p}`);
  }
  console.error('[depcheck] refusing to pack a hub that would die on import; run `npm ci` in the service dir(s) and re-pack.');
  process.exit(1);
}

for (const svc of SERVICES) {
  console.log(`[depcheck] ${svc}: ${checked[svc].direct} declared deps present (${checked[svc].total} packages incl. transitive, manifests + entry targets validated)`);
}
console.log('[depcheck] staged dependencies OK');
console.log('[depcheck] limits: version ranges vs lockfile not re-verified (npm ci owns that); native bindings not loaded; entry check is any-declared-target-exists (alias names and types-only packages accepted), not every exports subpath');
