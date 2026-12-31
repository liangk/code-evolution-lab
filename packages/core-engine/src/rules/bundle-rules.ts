/**
 * Bundle size rules. The first version came from Study 07 (bundle-size-detector.ts); rewritten in the
 * Bundle size story (empirical-study/stories/09-bundle-size, Stage 2).
 *
 *   bundle/whole-library    : every function of a library is sent to the browser, a few are used, and
 *                             the same library offers them one by one. On 969 repositories kept apart
 *                             for scoring 17 of its 28 findings were real (61%)
 *   bundle/icon-set-by-name : a whole icon set is sent, because icons are looked up by name.
 *                             EXPERIMENTAL and off in a default scan: 1 of 3 there, and 1 of 5 before.
 *                             The others were icon pickers, documentation and demos
 *
 * Real means: it runs in a browser, nothing else in the bundle needs the whole library, and the change
 * saves at least 10 KB gzipped, measured by bundling what the application imports.
 *
 * One finding per library and application, not per import: a bundler includes a library once. Both are
 * made in finalize(), when every file has been read.
 *
 * Removed: bundle/heavy-package-import, which named 15 packages wherever they were imported, the fix
 * included (`lodash/debounce`), and bundle/namespace-import, for which our own benchmark had found no
 * difference: with esbuild, webpack and Rollup, `import * as` leaves the unused part out as well. On 51
 * applications the two made 16,715 findings, and 9 libraries among them were worth a change.
 */

import type { RuleDefinition, DiagnosticIssue } from '../types';
import { BundleModel, WHOLE, baseOf, iconSetSize, type Application, type ImportSite } from './bundle-model';

const PATTERNS = ['*.js', '*.ts', '*.jsx', '*.tsx', '*.mjs', 'package.json'];

// Tests, stories, examples, docs, scripts, vendored and minified code. As in the loop rules, kept here
// rather than in the shared walker.
const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)(tests?|__tests__|specs?|__mocks__|__fixtures__|fixtures|cypress|playwright|e2e|integration-tests|system-tests?|test-?utils?|test-?helpers?|testing|mocks?|mirage)(/|$)`,
  String.raw`[._-](test|spec|e2e|stories|story|cy|mocks?)\.[cm]?[jt]sx?$`,
  String.raw`(^|/)(examples?|example-apps|samples?|sandbox|playgrounds?|[\w-]+-(playground|demo|demos|examples?|docs)|dev|benchmarks?|demos?|docs?|documentation|website|stories|storybook|\.storybook|templates?|starters?)(/|$)`,
  String.raw`(^|/)(scripts|bin)(/|$)`,
  String.raw`(^|/)(vendor|third_party|\.yarn)(/|$)|\.min\.[cm]?js$`,
].join('|'), 'i');

/** A bundle rather than source: any line this long is generated. */
function looksMinified(content: string): boolean {
  let start = 0;
  while (start < content.length) {
    const end = content.indexOf('\n', start);
    const stop = end === -1 ? content.length : end;
    if (stop - start > 5000) return true;
    start = stop + 1;
  }
  return false;
}

const model = new BundleModel();

function detect(filePath: string, content: string, ast?: any): DiagnosticIssue[] {
  const file = filePath.replace(/\\/g, '/');
  if (NOT_PRODUCT_PATH.test(file)) return [];
  if (/(^|\/)package\.json$/.test(file)) model.addPackage(file, content);
  else if (ast && !looksMinified(content)) model.addFile(file, content, ast);
  return [];
}

const list = (xs: string[], n = 6): string => (xs.length > n ? `${xs.slice(0, n).join(', ')} and ${xs.length - n} more` : xs.join(', '));
const files = (sites: ImportSite[]): string => { const n = new Set(sites.map((s) => s.file)).size; return n === 1 ? 'One file imports' : `${n} files import`; };
const where = (app: Application): string => (app.dir ? ` in ${app.dir}` : '');
const unread = (app: Application): string => (['vue', 'svelte', 'nuxt'].some((d) => app.plugins.has(d)) ? ' Component files (.vue, .svelte) are not read, so there may be more.' : '');
const first = (sites: ImportSite[]): ImportSite => [...sites].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)[0];

function wholeLibrary(name: string, all: ImportSite[], app: Application): DiagnosticIssue | null {
  const lib = WHOLE[name];
  if (lib.plugins && ((name === 'lodash' && app.rewritesLodash) || [...app.plugins].some((p) => lib.plugins!.test(p)))) return null;
  const sites = all.filter((s) => lib.entry(s, app));
  if (sites.length === 0) return null;
  // `_(x)`, `_.chain(x)` or the object handed to other code: then all of it may be needed.
  if (sites.some((s) => s.whole || s.lookup || s.listed || s.members.includes('chain') || s.members.includes('mixin'))) return null;
  const members = [...new Set(sites.flatMap((s) => s.members))].sort();
  if (members.length === 0 || members.length > lib.most) return null;
  const at = first(sites);
  return {
    id: '', rule: 'bundle/whole-library', category: 'bundle', severity: 'medium',
    file: at.file, line: at.line, column: at.column, snippet: at.snippet,
    title: `All of ${name} is sent to the browser`,
    description: `${files(sites)} '${name}'${where(app)} by an entry that a bundler cannot cut down, so all of it is included: about ${lib.kb} KB gzipped. Used: ${list(members)}.${unread(app)}`,
    recommendation: `Import only what you use: ${lib.fix(members)}. One import left in any file keeps the whole library, and so does a dependency that imports it, so check the result with a bundle analyzer.`,
    studyReference: 'Study 07, Bundle size story',
    empiricalSpeedup: `up to ${lib.kb} KB gzipped less`,
    confidence: 0.6,
  };
}

function iconSet(source: string, sites: ImportSite[], app: Application): DiagnosticIssue | null {
  const byName = sites.filter((s) => s.lookup);
  // A picker, or a list of every icon, needs them all.
  if (byName.length === 0 || sites.some((s) => s.listed)) return null;
  const at = first(byName);
  const kb = iconSetSize(source)!;
  return {
    id: '', rule: 'bundle/icon-set-by-name', category: 'bundle', severity: 'medium',
    file: at.file, line: at.line, column: at.column, snippet: at.snippet,
    title: `Every icon of ${source} is sent to the browser`,
    description: `Icons of '${source}' are looked up by name${where(app)}, so the bundler has to keep the whole set: about ${kb} KB gzipped.`,
    recommendation: 'Pass the icon component instead of its name, or keep a map of the icons you use. If people can choose any icon, load the set on demand with import().',
    studyReference: 'Study 07, Bundle size story',
    empiricalSpeedup: `up to ${kb} KB gzipped less`,
    confidence: 0.35,
  };
}

function finalize(): DiagnosticIssue[] {
  const out: DiagnosticIssue[] = [];
  // Two applications that import a library in the same files, all of them in shared packages, are one
  // finding: there is one change to make.
  const reported = new Set<ImportSite>();
  const add = (sites: ImportSite[], issue: DiagnosticIssue | null): void => {
    if (!issue || sites.every((s) => reported.has(s))) return;
    sites.forEach((s) => reported.add(s));
    out.push(issue);
  };
  for (const app of model.applications()) {
    const libraries = new Map<string, ImportSite[]>();
    for (const s of app.sites) {
      const key = baseOf(s.source) in WHOLE ? baseOf(s.source) : s.source;
      libraries.set(key, [...(libraries.get(key) ?? []), s]);
    }
    for (const [name, sites] of libraries) add(sites, name in WHOLE ? wholeLibrary(name, sites, app) : iconSet(name, sites, app));
  }
  return out;
}

const shared = { category: 'bundle' as const, severity: 'medium' as const, filePatterns: PATTERNS, needsAst: true, detect, finalize, reset: () => model.clear() };

export const bundleRules: RuleDefinition[] = [
  { id: 'bundle/whole-library', name: 'Whole Library', ...shared },
  { id: 'bundle/icon-set-by-name', name: 'Icon Set By Name', experimental: true, ...shared },
];
