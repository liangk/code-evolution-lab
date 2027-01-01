#!/usr/bin/env node
/**
 * Release guard: fails when a release would ship the wrong core-engine.
 *
 * Usage (from packages/): npm run check:release
 *
 * On 2026-12-27 the first v1.6.0 commit bumped the versions but left the
 * core-engine pins in cli and github-action at 1.5.1. npm then installed 1.5.1
 * from the registry instead of linking the workspace, so everything built and
 * passed its tests while action-dist bundled the old rules. The same kind of
 * stale pin broke 1.2.0 and 1.3.0.
 *
 * Checks:
 *   1. core-engine, cli and github-action share one version (replay has its own)
 *   2. every @code-evolution/* pin equals that workspace's version
 *   3. package-lock.json agrees, and resolves none of them from the registry
 *   4. no registry copy of a workspace is installed inside another workspace
 *   5. the changelog has a section for the version
 *   6. action-dist was bundled from the current core-engine/dist (skipped, with
 *      a note, when core-engine has not been built)
 *   7. in CI, the pushed tag is v<version>
 *   8. the CLI bundles no dependencies: that broke a first `npm install -g`
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SCOPE = '@code-evolution/';
const WORKSPACES = ['core-engine', 'cli', 'replay', 'github-action'];
const RELEASED_TOGETHER = ['core-engine', 'cli', 'github-action'];

const at = (...p) => path.join(ROOT, ...p);
const json = (...p) => JSON.parse(fs.readFileSync(at(...p), 'utf8'));
const problems = [];
const notes = [];

const pkg = Object.fromEntries(WORKSPACES.map((w) => [w, json(w, 'package.json')]));
const versionOf = Object.fromEntries(WORKSPACES.map((w) => [pkg[w].name, pkg[w].version]));
const version = pkg['core-engine'].version;

// 1. One version.
for (const w of RELEASED_TOGETHER) {
  if (pkg[w].version !== version) problems.push(`${w}/package.json is ${pkg[w].version}, core-engine is ${version}`);
}

// 2 and 3. Pins, in package.json and in the lockfile's copy of it.
const lock = json('package-lock.json').packages;
const checkPins = (where, deps) => {
  for (const [name, range] of Object.entries(deps || {})) {
    if (name.startsWith(SCOPE) && range !== versionOf[name]) {
      problems.push(`${where} pins ${name} to ${range}, the workspace is ${versionOf[name]}`);
    }
  }
};
for (const w of WORKSPACES) {
  checkPins(`${w}/package.json`, { ...pkg[w].dependencies, ...pkg[w].devDependencies });
  const entry = lock[w];
  if (!entry) { problems.push(`package-lock.json has no entry for ${w}: run npm install`); continue; }
  if (entry.version !== pkg[w].version) problems.push(`package-lock.json has ${w} at ${entry.version}, not ${pkg[w].version}: run npm install`);
  checkPins(`package-lock.json (${w})`, { ...entry.dependencies, ...entry.devDependencies });
}
for (const [key, entry] of Object.entries(lock)) {
  if (key.includes(`node_modules/${SCOPE}`) && !entry.link) {
    problems.push(`package-lock.json resolves ${key} from the registry (${entry.version}): fix the pins, then npm install`);
  }
}

// 4. Installed registry copies shadow the workspace link.
for (const w of WORKSPACES) {
  const dir = at(w, 'node_modules', SCOPE);
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir)) {
    if (!fs.lstatSync(path.join(dir, name)).isSymbolicLink()) {
      problems.push(`${w}/node_modules/${SCOPE}${name} is an installed copy, not the workspace: delete it, then npm install`);
    }
  }
}

// 5. Changelog.
if (!fs.readFileSync(at('cli', 'CHANGELOG.md'), 'utf8').includes(`## [${version}]`)) {
  problems.push(`cli/CHANGELOG.md has no "## [${version}]" section`);
}

// 6. ncc copies each module's source into the bundle and rewrites only its
// requires and export boilerplate, so every other line of core-engine/dist must
// be in action-dist.
const REWRITTEN = /\brequire\(|^Object\.defineProperty\(exports|^\/\/# sourceMappingURL|^["']use strict["']/;
const dist = at('core-engine', 'dist');
if (!fs.existsSync(dist)) {
  notes.push('core-engine is not built, so action-dist was not checked');
} else {
  const lines = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim());
  const bundle = new Set(lines(at('github-action', 'action-dist', 'index.js')));
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(p);
    // types.js files are type-only: ncc drops their contents.
    return e.name.endsWith('.js') && e.name !== 'types.js' ? [p] : [];
  });
  const stale = walk(dist).filter((file) => lines(file)
    .some((l) => l && !REWRITTEN.test(l) && !bundle.has(l)));
  if (stale.length) {
    problems.push(`github-action/action-dist is not built from the current core-engine (${stale.length} files differ, e.g. ${path.relative(dist, stale[0])}): run npm run build and commit action-dist`);
  }
}

// 7. Tag.
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== `v${version}`) {
  problems.push(`the tag is ${process.env.GITHUB_REF_NAME}, the packages are ${version}`);
}

// 8. npm leaves the packages that a bundled one needs as empty folders on a first
// global install. 2.0.0 and earlier had this.
if (pkg.cli.bundledDependencies || pkg.cli.bundleDependencies) {
  problems.push('cli/package.json has bundledDependencies, which breaks a first "npm install -g"');
}

for (const n of notes) console.log(`note: ${n}`);
if (problems.length) {
  console.error(`Not ready to release ${version}:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`Ready to release ${version}`);
