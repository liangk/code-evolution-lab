/**
 * What the bundle rules know about a project: which files run in a browser, which package.json
 * each belongs to, and every place that imports a library worth reporting.
 *
 * The first version of these rules reported every import line that named one of 15 packages. On 51
 * applications that was 16,715 findings. Half were not in an application with a browser bundle, others
 * were types, or `lodash/debounce`, which is the fix. And a bundler includes a library once, however
 * many files import it (empirical-study/stories/09-bundle-size). So the question is asked once per
 * library and application, after all files have been read.
 */

import traverse from '@babel/traverse';
import { posix } from 'path';

// ---------------------------------------------------------------------------
// The libraries
// ---------------------------------------------------------------------------

export interface WholeLibrary {
  /** Gzipped KB of everything, minified by esbuild, at the version of April 2026. */
  kb: number;
  /** Which import brings in everything, given what the application's package.json says. */
  entry: (site: ImportSite, app: Application) => boolean;
  /**
   * With up to this many different functions, the rest is worth at least 10 KB. Measured: the 40 lodash
   * functions that applications use most take 15 KB of the 27, and 80 take 19. 40 of validator's take 13
   * of 44, and 10 parts of crypto-js 14 of 27.
   */
  most: number;
  /** The smaller import of the same code. */
  fix: (members: string[]) => string;
  /** Build plugins that already rewrite the import. */
  plugins?: RegExp;
}

const root = (name: string) => (s: ImportSite): boolean => s.source === name;

// babel-plugin-lodash handles lodash-es as well. The WordPress ones leave lodash out: the page already has it.
const LODASH_PLUGINS = /^(babel-plugin-lodash|lodash-webpack-plugin|babel-plugin-transform-imports|babel-plugin-import|@wordpress\/(scripts|dependency-extraction-webpack-plugin))$/;

/** Libraries whose main entry a bundler cannot cut down, and that also offer the parts one by one. */
export const WHOLE: Record<string, WholeLibrary> = {
  lodash: {
    kb: 27, most: 40,
    // Next.js rewrites `import { x } from 'lodash'` to `lodash/x` by itself, since 13.4.9. And some
    // projects install lodash-es under the name lodash. Then only the default import brings everything.
    entry: (s, app) => s.source === 'lodash' && (s.form !== 'named' || !(app.plugins.has('next') || app.lodashIsEs)),
    plugins: LODASH_PLUGINS,
    fix: (m) => `\`import { ${m.slice(0, 3).join(', ')} } from 'lodash-es'\`, or \`import ${m[0]} from 'lodash/${m[0]}'\` if other files do that already`,
  },
  'lodash-es': {
    // Named imports and `import * as _` are cut down. The default export is one object with everything.
    kb: 34, entry: (s) => s.source === 'lodash-es' && s.form === 'default', most: 80, plugins: LODASH_PLUGINS,
    fix: (m) => `\`import { ${m.slice(0, 3).join(', ')} } from 'lodash-es'\``,
  },
  validator: {
    // Before version 13 it is 12 to 19 KB, and there is less than 10 to save.
    kb: 44, entry: (s, app) => s.source === 'validator' && !app.oldValidator, most: 40,
    fix: (m) => `\`import ${m[0]} from 'validator/es/lib/${m[0]}'\``,
  },
  'crypto-js': {
    kb: 27, entry: root('crypto-js'), most: 10,
    // enc, mode, pad and lib are objects: crypto-js/enc-utf8, crypto-js/mode-ecb, crypto-js/core.
    fix: (m) => { const x = m.find((n) => !/^(enc|mode|pad|lib)$/.test(n)); return x ? `\`import ${x} from 'crypto-js/${x.toLowerCase()}'\`` : "`import CryptoJS from 'crypto-js/core'` with `crypto-js/mode-ecb`, `crypto-js/enc-utf8` and the like"; },
  },
  '@uiw/codemirror-extensions-langs': {
    kb: 525, entry: root('@uiw/codemirror-extensions-langs'), most: 40,
    fix: () => "the package of each language, `import { json } from '@codemirror/lang-json'`",
  },
};

/** The sets in react-icons, gzipped KB. */
const REACT_ICONS: Record<string, number> = {
  ai: 195, bi: 208, bs: 298, cg: 99, ci: 61, di: 179, fa: 426, fa6: 484, fc: 62, fi: 14, gi: 2747, go: 42,
  gr: 157, hi: 29, hi2: 108, im: 81, io: 143, io5: 201, lia: 560, lu: 77, md: 427, pi: 1197, ri: 430, rx: 118,
  si: 1944, sl: 74, tb: 348, tfi: 63, ti: 72, vsc: 125, wi: 92,
};
/**
 * Icon sets: imported one by one they are cut down, but looked up by name the bundler has to keep them
 * all. Gzipped KB of the whole set, measured like the libraries above.
 */
const ICON_SETS: Record<string, number> = {
  '@phosphor-icons/react': 1127, '@mui/icons-material': 801, '@tabler/icons-react': 538, '@material-ui/icons': 407,
  '@ant-design/icons': 213, 'lucide-react': 168,
  'lucide-vue-next': 162, '@radix-ui/react-icons': 99,
};

const NAMES = [...Object.keys(WHOLE), ...Object.keys(ICON_SETS), 'react-icons', '@heroicons/react'];
export const baseOf = (s: string): string => (s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]);
export function iconSetSize(source: string): number | undefined {
  if (source.startsWith('react-icons/')) return REACT_ICONS[source.slice(12)];
  return source.startsWith('@heroicons/react/') ? 40 : ICON_SETS[source];
}

// ---------------------------------------------------------------------------
// One file
// ---------------------------------------------------------------------------

export interface ImportSite {
  file: string;
  line: number;
  column: number;
  snippet: string;
  source: string;
  form: 'default' | 'namespace' | 'named' | 'require';
  /** What is taken from it, by name. */
  members: string[];
  /** Used in a way that needs the whole object: `_(x)`, `f(_)`, `{ ..._ }`. */
  whole: boolean;
  /** Read with a name only known at run time: `Icons[name]`. */
  lookup: boolean;
  /** All of its names are read: `Object.keys(Icons)`. An icon picker needs every icon. */
  listed: boolean;
}

export interface Application {
  dir: string;
  sites: ImportSite[];
  /** Every dependency of the application, its parts and the root package.json. */
  plugins: Set<string>;
  rewritesLodash: boolean;
  lodashIsEs: boolean;
  oldValidator: boolean;
}
interface FileFacts { browser: boolean; server: boolean; links: string[]; /** Names document or window, or is a .js file with JSX in it. Code on a server does that too. */ globals: boolean }
interface PackageFacts { dir: string; name: string; deps: Set<string>; ui: boolean; lodashIsEs: boolean; oldValidator: boolean }

export class BundleModel {
  private files = new Map<string, FileFacts>();
  private packages = new Map<string, PackageFacts>();
  private sites: ImportSite[] = [];
  /** Config files that already rewrite lodash imports, by directory. */
  private rewrites = new Set<string>();
  private importers: Map<string, string[]> | null = null;

  clear(): void { this.files.clear(); this.packages.clear(); this.sites = []; this.rewrites.clear(); this.importers = null; this.names = null; }

  addPackage(file: string, content: string): void {
    let j: any;
    try { j = JSON.parse(content); } catch { return; }
    if (!j || typeof j !== 'object') return;
    const names = (o: any) => Object.keys(o && typeof o === 'object' ? o : {});
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
    const version = (d: string): string => String(j.dependencies?.[d] ?? j.devDependencies?.[d] ?? '');
    const deps = [...names(j.dependencies), ...names(j.devDependencies), ...names(j.peerDependencies)];
    this.packages.set(dir, { dir, name: typeof j.name === 'string' ? j.name : '', deps: new Set(deps), ui: deps.some((d) => UI_PACKAGE.test(d)) && !deps.some((d) => NATIVE_PACKAGE.test(d)),
      lodashIsEs: /^npm:lodash-es\b/.test(version('lodash')), oldValidator: /^[\^~]?\d\b|^[\^~]?1[0-2]\b/.test(version('validator')) });
  }

  addFile(file: string, content: string, ast: any): void {
    if (CONFIG_FILE.test(file)) {
      if (!/rc\.[cm]?[jt]s$|eslint/.test(file) && REWRITES_LODASH.test(content)) this.rewrites.add(file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
      return;
    }
    const facts: FileFacts = { browser: /\.[jt]sx$/.test(file), server: SERVER_PATH.test(file), links: [], globals: BROWSER_GLOBAL.test(content) || (/\bfrom ['"]react['"]/.test(content) && /<\/|\/>/.test(content)) };
    this.files.set(file, facts);
    if (ast.program.directives?.some((d: any) => d.value?.value === 'use server')) facts.server = true;
    const values = /\.[cm]?tsx?$/.test(file) ? valueNames(ast.program) : null;
    for (const node of ast.program.body) {
      if (node.type === 'ImportDeclaration' && node.importKind !== 'type' && SERVER_MODULE.test(node.source.value)) facts.server = true;
      // TypeScript drops an import whose names are only used as types.
      if (values && node.type === 'ImportDeclaration' && node.specifiers.length > 0 && !node.specifiers.some((x: any) => x.importKind !== 'type' && values.has(x.local.name))) continue;
      const source = node.source?.value ?? (node.type === 'TSImportEqualsDeclaration' ? node.moduleReference?.expression?.value : undefined);
      if (typeof source === 'string') {
        if (node.importKind === 'type' || node.exportKind === 'type') continue;
        this.note(facts, source);
      } else if (node.type === 'VariableDeclaration') {
        for (const d of node.declarations) { const s = requiredFrom(d.init); if (s) this.note(facts, s); }
      }
    }
    // `lazy(() => import('./Page'))` links the files too.
    for (const m of content.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) this.note(facts, m[1]);
    if (!facts.server && NAMES.some((n) => content.includes(n))) this.sites.push(...sitesIn(file, content, ast));
  }

  private note(facts: FileFacts, source: string): void {
    if (SERVER_MODULE.test(source)) facts.server = true;
    else if (BROWSER_MODULE.test(source)) facts.browser = true;
    else if (/^[./@~#]|^(src|app|components|lib|utils|shared)\//.test(source) || this.isLocalName(source)) facts.links.push(source);
  }
  // package.json files are read first, so workspace names are known.
  private isLocalName(source: string): boolean { return this.byName().has(baseOf(source)); }
  private names: Map<string, PackageFacts> | null = null;
  private byName(): Map<string, PackageFacts> {
    if (!this.names || this.names.size === 0) this.names = new Map([...this.packages.values()].filter((p) => p.name).map((p) => [p.name, p]));
    return this.names;
  }

  packageOf(file: string): PackageFacts | undefined {
    for (let d = file; ;) {
      const cut = d.lastIndexOf('/');
      d = cut === -1 ? '' : d.slice(0, cut);
      const p = this.packages.get(d);
      if (p) return p;
      if (d === '') return undefined;
    }
  }

  private find(base: string): string | null {
    const clean = posix.normalize(base).replace(/\.(js|jsx|mjs)$/, '').replace(/^\.\//, '');
    for (const ext of ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/src/index.ts', '/src/index.tsx', '/src/index.js']) if (this.files.has(clean + ext)) return clean + ext;
    return null;
  }

  private resolve(from: string, source: string): string | null {
    if (source.startsWith('.')) return this.find(posix.join(posix.dirname(from), source));
    const local = this.byName().get(baseOf(source));
    if (local) {
      const rest = source.slice(baseOf(source).length + 1);
      return this.find(posix.join(local.dir, rest)) ?? this.find(posix.join(local.dir, 'src', rest));
    }
    const dir = this.packageOf(from)?.dir ?? '';
    const bare = source.replace(/^[@~#][\w-]*\//, '');
    for (const base of ['', 'src', 'app', 'frontend', 'client']) for (const s of bare === source ? [source] : [bare, source.slice(1)]) { const f = this.find(posix.join(dir, base, s)); if (f) return f; }
    return null;
  }

  // The scanner does not read .vue, .svelte or .hbs files, so in such a package nothing would seem to be imported.
  private isUnreadUi(file: string): boolean {
    const deps = this.packageOf(file)?.deps;
    return !!deps && ['vue', 'svelte', 'nuxt', 'ember-source', '@angular/core', '@sveltejs/kit', '@sveltejs/vite-plugin-svelte'].some((d) => deps.has(d)) && !['express', 'fastify', '@nestjs/core', 'koa'].some((d) => deps.has(d));
  }

  /** The file runs in a browser, or something in these packages that does imports it, however far away. */
  reachesBrowser(file: string, parts?: Set<PackageFacts>): boolean {
    if (!this.importers) {
      this.importers = new Map();
      for (const [f, facts] of this.files) for (const s of facts.links) {
        const target = this.resolve(f, s);
        if (target && target !== f) (this.importers.get(target) ?? this.importers.set(target, []).get(target)!).push(f);
      }
    }
    const seen = new Set<string>([file]);
    const todo = [file];
    while (todo.length) {
      const f = todo.pop()!;
      const facts = this.files.get(f);
      if (!facts || facts.server) continue;
      if (facts.browser || (facts.globals && (this.packages.size === 0 || this.packageOf(f)?.ui)) || this.isUnreadUi(f)) return true;
      for (const i of this.importers.get(f) ?? []) {
        if (seen.has(i)) continue;
        seen.add(i);
        const p = parts && this.packageOf(i);
        if (!parts || (p && parts.has(p))) todo.push(i);
      }
    }
    return false;
  }

  /**
   * The import sites that ship, grouped by application: a package.json with a browser framework in it,
   * together with the packages of the same repository it depends on. A package that is part of another
   * group is not one itself. A published component library that nothing here depends on is, since the
   * applications that use it get the whole library with it.
   */
  applications(): Application[] {
    const shipped = this.sites.filter((s) => this.reachesBrowser(s.file));
    if (shipped.length === 0) return [];
    if (this.packages.size === 0) return [{ dir: '', sites: shipped, plugins: new Set(), rewritesLodash: this.rewrites.size > 0, lodashIsEs: false, oldValidator: false }];
    const names = this.byName();
    const partsOf = new Map<PackageFacts, Set<PackageFacts>>();
    for (const p of this.packages.values()) {
      if (!p.ui) continue;
      const parts = new Set([p]);
      const todo = [p];
      while (todo.length) for (const d of todo.pop()!.deps) { const w = names.get(d); if (w && !parts.has(w)) { parts.add(w); todo.push(w); } }
      partsOf.set(p, parts);
    }
    const owner = new Map(shipped.map((s) => [s, this.packageOf(s.file)] as const));
    const groups: Application[] = [];
    for (const [p, parts] of partsOf) {
      if ([...partsOf].some(([other, its]) => other !== p && its.has(p) && !parts.has(other))) continue;
      const sites = shipped.filter((s) => { const o = owner.get(s); return !!o && parts.has(o) && this.reachesBrowser(s.file, parts); });
      if (sites.length === 0) continue;
      const plugins = new Set([...parts].flatMap((x) => [...x.deps]));
      // The build is often set up in a package.json further up: the root, or superset-frontend/.
      for (const q of this.packages.values()) if (q.dir === '' || p.dir.startsWith(`${q.dir}/`)) q.deps.forEach((d) => plugins.add(d));
      groups.push({ dir: p.dir, sites, plugins, rewritesLodash: [...this.rewrites].some((r) => r === p.dir || r.startsWith(`${p.dir}/`) || (r === '' && p.dir === '')),
        lodashIsEs: [...parts].some((x) => x.lodashIsEs), oldValidator: [...parts].some((x) => x.oldValidator) });
    }
    return groups.sort((a, b) => b.sites.length - a.sites.length || a.dir.localeCompare(b.dir));
  }
}

// ---------------------------------------------------------------------------
// Where code runs
// ---------------------------------------------------------------------------

const CONFIG_FILE = /(^|\/)(\.[\w-]+rc|\.?[\w-]+\.config(\.\w+)*|webpack[\w.-]*|vite[\w.-]*|rspack[\w.-]*|craco[\w.-]*|\.babelrc|babel[\w.-]*|gulpfile|gruntfile|gatsby-(node|config))\.[cm]?[jt]s$/i;
// alias or externals: { lodash: ... }, modularizeImports: { lodash: { ... } }, libraryName: 'lodash', find: 'lodash'.
const REWRITES_LODASH = /['"]?\blodash['"]?\s*:\s*['"{[]|libraryName:\s*['"]lodash['"]|find:\s*['"/^]+lodash|babel-plugin-lodash|lodash-webpack-plugin/;
const SERVER_PATH = /(^|\/)(servers?|backend|cli|electron|main-process|emails|email-templates|netlify|lambdas?)\/|(^|\/)pages\/api\/|(^|\/)route\.[jt]s$|\.server\.[jt]sx?$|(^|\/)(middleware|instrumentation|proxy)\.[jt]s$/i;
const SERVER_MODULE = /^node:|^(fs|fs\/promises|child_process|http|https|net|tls|dns|os|cluster|worker_threads|readline|v8|vm|async_hooks|server-only|express|fastify|koa|next\/server|next\/headers|typeorm|sequelize|knex|pg|mysql2?|mongoose|mongodb|ioredis|redis|nodemailer|bullmq|electron|vscode|commander|yargs|inquirer|dotenv|fs-extra|glob|react-dom\/server)$|^@nestjs\/|^@prisma\/client|^drizzle-orm|^@react-email\/|^react-native$|^@react-native/;
const BROWSER_MODULE = /^(react-dom|react-dom\/client|vue|svelte|preact|solid-js|jquery|backbone|lit|@angular\/(core|common|platform-browser)|react-router(-dom)?|vue-router|vuex|pinia|react-redux|@ember\/.+|ember-\w.*|@emotion\/.+|styled-components|mobx-react(-lite)?|next\/(link|image|router|navigation|dynamic))$/;
const BROWSER_GLOBAL = /\b(document\.(getElementById|querySelector|createElement|addEventListener|body|cookie)|window\.(addEventListener|location|localStorage|open|innerWidth)|localStorage\.|sessionStorage\.)/;
const UI_PACKAGE = /^(react|react-dom|next|vue|nuxt|@angular\/core|svelte|preact|solid-js|lit|jquery|backbone|ember-source|mithril|inferno|alpinejs|knockout|angular)$|^@sveltejs\/|^@vitejs\/plugin-(react|vue)/;
const NATIVE_PACKAGE = /^(react-native|expo|nativescript|@nativescript\/core)$/;

// ---------------------------------------------------------------------------
// Import sites
// ---------------------------------------------------------------------------

/** Every name a TypeScript file uses outside of types. */
function valueNames(program: any): Set<string> {
  const names = new Set<string>();
  const visit = (node: any): void => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ImportDeclaration') return;
    if (node.type.startsWith('TS') && !/^TS(AsExpression|NonNullExpression|SatisfiesExpression|TypeAssertion|InstantiationExpression|EnumDeclaration|EnumBody|EnumMember|ModuleDeclaration|ModuleBlock|ParameterProperty|ExportAssignment|ImportEqualsDeclaration)$/.test(node.type)) return;
    if (node.type === 'Identifier' || node.type === 'JSXIdentifier') names.add(node.name);
    for (const key in node) {
      if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments' || key === 'extra') continue;
      const child = node[key];
      if (Array.isArray(child)) child.forEach(visit); else if (child && typeof child === 'object') visit(child);
    }
  };
  visit(program);
  return names;
}
function requiredFrom(init: any): string | null {
  if (init?.type === 'MemberExpression') init = init.object;
  if (init?.type !== 'CallExpression' || init.callee?.name !== 'require') return null;
  return typeof init.arguments[0]?.value === 'string' ? init.arguments[0].value : null;
}
const wanted = (s: unknown): s is string => typeof s === 'string' && (baseOf(s) in WHOLE || iconSetSize(s) !== undefined);
const IN_TYPE = /^(TSTypeReference|TSQualifiedName|TSTypeQuery|TSExpressionWithTypeArguments|TSInterfaceHeritage|TSClassImplements|GenericTypeAnnotation|QualifiedTypeIdentifier|TypeofTypeAnnotation)$/;

function sitesIn(file: string, content: string, ast: any): ImportSite[] {
  const out: ImportSite[] = [];
  const lines = content.split('\n');
  const at = (node: any) => ({ file, line: node.loc.start.line, column: node.loc.start.column, snippet: (lines[node.loc.start.line - 1] ?? '').trim().slice(0, 120) });
  const site = (node: any, source: string, form: ImportSite['form']): ImportSite => ({ ...at(node), source, form, members: [], whole: false, lookup: false, listed: false });

  /** Reads every use of a binding that holds the library's object. False if it is only used as a type. */
  const uses = (scope: any, name: string, s: ImportSite): boolean => {
    const members = new Set<string>();
    let value = false;
    for (const p of scope.getBinding(name)?.referencePaths ?? []) {
      const parent = p.parentPath;
      if (IN_TYPE.test(parent.node.type)) continue;
      value = true;
      if ((parent.isMemberExpression() || parent.isOptionalMemberExpression()) && parent.node.object === p.node) {
        const key = parent.node.property;
        if (!parent.node.computed) members.add(key.name);
        else if (key.type === 'StringLiteral') members.add(key.value);
        else s.lookup = true;
      } else if (parent.isJSXMemberExpression()) members.add(parent.node.property.name);
      else if (parent.isVariableDeclarator() && parent.node.init === p.node && parent.node.id.type === 'ObjectPattern' && parent.node.id.properties.every((x: any) => x.type === 'ObjectProperty' && !x.computed)) {
        for (const x of parent.node.id.properties) members.add(x.key.name ?? x.key.value);
      } else if (parent.isCallExpression() && parent.node.callee.type === 'MemberExpression' && parent.node.callee.object?.name === 'Object' && /^(keys|values|entries)$/.test(parent.node.callee.property?.name)) s.listed = true;
      else if (parent.isBinaryExpression() && parent.node.operator === 'in' && parent.node.right === p.node) s.lookup = true;
      else s.whole = true;
    }
    s.members = [...members];
    return value;
  };

  try {
    traverse(ast, {
      ImportDeclaration(path: any) {
        const { node } = path;
        const source = node.source.value;
        if (!wanted(source) || node.importKind === 'type' || node.importKind === 'typeof') return;
        for (const x of node.specifiers) {
          if (x.importKind === 'type' || x.importKind === 'typeof') continue;
          const imported = x.type === 'ImportSpecifier' ? x.imported.name ?? x.imported.value : null;
          const s = site(node, source, x.type === 'ImportNamespaceSpecifier' ? 'namespace' : imported === null || imported === 'default' ? 'default' : 'named');
          const value = uses(path.scope, x.local.name, s);
          // TypeScript drops an import that is only used in types.
          if (!value && /\.tsx?$/.test(file)) continue;
          if (s.form === 'named') {
            const pack = imported === 'icons';   // lucide-react: an object with every icon
            const kept = { members: [imported!], whole: false, lookup: pack, listed: s.listed };
            Object.assign(s, imported === 'loadLanguage' || imported === 'langs' ? { ...kept, ...languages(path.scope, x.local.name, imported!, s) } : kept);
          }
          out.push(s);
        }
      },
      CallExpression(path: any) {
        const { node } = path;
        const source = node.arguments[0]?.value;
        if (node.callee.name !== 'require' || !wanted(source) || path.scope.getBinding('require')) return;
        const s = site(node, source, 'require');
        const up = path.parentPath;
        if (up.isVariableDeclarator() && up.node.id.type === 'Identifier') uses(up.scope, up.node.id.name, s);
        else if (up.isVariableDeclarator() && up.node.id.type === 'ObjectPattern' && up.node.id.properties.every((x: any) => x.type === 'ObjectProperty')) s.members = up.node.id.properties.map((x: any) => x.key.name);
        else if (up.isMemberExpression() && !up.node.computed) s.members = [up.node.property.name];
        else s.whole = true;
        out.push(s);
      },
      // `export * as Icons from 'lucide-react'` and `export { default } from 'lodash'`: used elsewhere, unseen.
      ExportNamedDeclaration(path: any) {
        const source = path.node.source?.value;
        if (!wanted(source) || path.node.exportKind === 'type' || !(baseOf(source) in WHOLE)) return;
        const names = path.node.specifiers.map((x: any) => (x.type === 'ExportSpecifier' ? x.local.name : '*'));
        const s = site(path.node, source, 'named');
        s.members = names.filter((n: string) => n !== '*' && n !== 'default');
        s.whole = names.some((n: string) => n === '*' || n === 'default');
        out.push(s);
      },
    });
  } catch {
    return out;
  }
  return out;
}

/** The languages asked for by `loadLanguage('json')` and `langs.json()`. */
function languages(scope: any, local: string, imported: string, s: ImportSite): Partial<ImportSite> {
  if (imported === 'langs') return { members: s.members, whole: s.whole, lookup: s.lookup, listed: s.listed };
  const members = new Set<string>();
  let whole = false;
  for (const p of scope.getBinding(local)?.referencePaths ?? []) {
    const call = p.parentPath;
    const arg = call.isCallExpression() && call.node.callee === p.node ? call.node.arguments[0] : null;
    if (arg?.type === 'StringLiteral') members.add(arg.value); else if (!IN_TYPE.test(call.node.type)) whole = true;
  }
  return { members: [...members], whole };
}
