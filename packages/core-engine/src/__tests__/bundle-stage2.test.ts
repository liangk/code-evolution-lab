/**
 * Bundle size story, Stage 2: bundle/whole-library and bundle/icon-set-by-name. The cases are
 * shortened from the places labelled in empirical-study/stories/09-bundle-size/eval.
 */

import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RuleRegistry, analyzeDirectory } from '../engine';
import { bundleRules } from '../rules/bundle-rules';
import { getAllRules } from '../rules';

type Files = Record<string, string | object>;
const APP = { private: true, dependencies: { react: '19', 'react-dom': '19', lodash: '4', validator: '^13.0.0' }, devDependencies: { vite: '7' } };
const DEBOUNCE = "import { debounce } from 'lodash';\nexport const Search = () => <input onChange={debounce(() => {}, 300)} />;";

function report(files: Files, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bundle-'));
  for (const [f, code] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), typeof code === 'string' ? code : JSON.stringify(code));
  }
  const registry = new RuleRegistry();
  registry.registerAll(bundleRules);
  return analyzeDirectory({ targetPath: root, includeExperimental: true, ...options }, registry);
}
const scan = (files: Files) => report(files).issues.map((i) => `${i.rule.slice(7)} ${i.file}:${i.line}`);
const app = (code: string, pkg: object = APP) => scan({ 'package.json': pkg, 'src/A.tsx': code });
const FOUND = ['whole-library src/A.tsx:1'];

describe('a whole library for a few functions', () => {
  it.each([
    ['a named import', DEBOUNCE],
    ['the default import', "import _ from 'lodash';\nexport const A = () => <p>{_.capitalize('x')}</p>;"],
    ['a namespace import', "import * as _ from 'lodash';\nexport const A = () => <p>{_.capitalize('x')}</p>;"],
    ['require', "const _ = require('lodash');\nexport const A = () => <p>{_.capitalize('x')}</p>;"],
    ['the default import of lodash-es', "import _ from 'lodash-es';\nexport const A = () => <p>{_.capitalize('x')}</p>;"],
    ['validator', "import validator from 'validator';\nexport const A = ({ v }) => <p>{validator.isEmail(v)}</p>;"],
    ['every CodeMirror language for one (novu)', "import { loadLanguage } from '@uiw/codemirror-extensions-langs';\nexport const A = () => <Editor extensions={[loadLanguage('json')]} />;"],
  ])('%s', (_name, code) => expect(app(code)).toEqual(FOUND));

  it.each([
    ['one function by its path, which is the fix', "import debounce from 'lodash/debounce';\nexport const A = () => <p>{debounce(f)}</p>;"],
    ['a named import of lodash-es, which is the fix', "import { debounce } from 'lodash-es';\nexport const A = () => <p>{debounce(f)}</p>;"],
    ['a namespace import of lodash-es', "import * as _ from 'lodash-es';\nexport const A = () => <p>{_.debounce(f)}</p>;"],
    ['a barrel import, which is cut down', "import { Button } from '@mui/material';\nexport const A = () => <Button />;"],
    ['import type', "import type { Dictionary } from 'lodash';\nexport const A = (p: Dictionary<string>) => <p />;"],
    ['an import that is only used as a type', "import _ from 'lodash';\nexport const A = (p: _.Dictionary<string>) => <p />;"],
    ['a chain', "import _ from 'lodash';\nexport const A = ({ xs }) => <p>{_(xs).map('a').value()}</p>;"],
    ['_.chain', "import _ from 'lodash';\nexport const A = ({ xs }) => <p>{_.chain(xs).map('a').value()}</p>;"],
    ['the object handed to other code', "import _ from 'lodash';\nexport const A = ({ code }) => <p>{run(code, { _ })}</p>;"],
    ['a language chosen at run time (typebot)', "import { loadLanguage } from '@uiw/codemirror-extensions-langs';\nexport const A = ({ lang }) => <Editor extensions={[loadLanguage(lang)]} />;"],
  ])('not %s', (_name, code) => expect(app(code)).toEqual([]));

  it('is not reported when a build plugin or alias already does it', () => {
    expect(app(DEBOUNCE, { ...APP, devDependencies: { 'babel-plugin-lodash': '3' } })).toEqual([]);
    expect(scan({ 'package.json': APP, 'vite.config.ts': "export default { resolve: { alias: { lodash: 'lodash-es' } } };", 'src/A.tsx': DEBOUNCE })).toEqual([]);
    // superset: the plugin is set up one level up
    expect(scan({ 'web/package.json': { ...APP, devDependencies: { 'babel-plugin-lodash': '3' } }, 'web/packages/core/package.json': APP, 'web/packages/core/src/A.tsx': DEBOUNCE })).toEqual([]);
  });

  it('knows that Next.js rewrites named imports of lodash, but not the default import', () => {
    const next = { private: true, dependencies: { next: '16', react: '19' } };
    expect(app(DEBOUNCE, next)).toEqual([]);
    expect(app("import _ from 'lodash';\nexport const A = () => <p>{_.capitalize('x')}</p>;", next)).toEqual(FOUND);
  });

  it('knows lodash-es installed under the name lodash (element-web)', () => {
    const alias = { ...APP, dependencies: { ...APP.dependencies, lodash: 'npm:lodash-es@^4.17.21' } };
    expect(app(DEBOUNCE, alias)).toEqual([]);
    expect(app("import _ from 'lodash';\nexport const A = () => <p>{_.set({}, 'a', 1)}</p>;", alias)).toEqual(FOUND);
  });

  it('leaves out validator 12 and older, a third of the size (Ghost Admin)', () => {
    const code = "import validator from 'validator';\nexport const A = ({ v }) => <p>{validator.isEmail(v)}</p>;";
    expect(app(code, { ...APP, dependencies: { react: '19', validator: '7.2.0' } })).toEqual([]);
  });

  it('leaves out an application that uses more functions than the change is worth', () => {
    const many = Array.from({ length: 41 }, (_, i) => `f${i}`);
    expect(app(`import { ${many.join(', ')} } from 'lodash';\nexport const A = () => <p>{[${many.join(', ')}]}</p>;`)).toEqual([]);
  });
});

describe('only code that runs in a browser', () => {
  const LIB = "import { debounce } from 'lodash';\nexport const slow = debounce(() => {}, 300);";

  it('follows a helper to the component that imports it, across packages', () => {
    expect(scan({
      'package.json': { private: true },
      'packages/common/package.json': { name: '@acme/common' },
      'packages/common/src/index.ts': "export * from './slow';",
      'packages/common/src/slow.ts': LIB,
      'apps/web/package.json': { ...APP, dependencies: { react: '19', '@acme/common': 'workspace:*' } },
      'apps/web/src/A.tsx': "import { slow } from '@acme/common';\nexport const A = () => <p onClick={slow} />;",
    })).toEqual(['whole-library packages/common/src/slow.ts:1']);
  });

  it.each([
    ['nothing in the browser imports it', { 'src/slow.ts': LIB }],
    ['it is on the server side', { 'src/server/slow.ts': LIB, 'src/A.tsx': "import { slow } from './server/slow';\nexport const A = () => <p onClick={slow} />;" }],
    ['it uses Node itself', { 'src/slow.ts': `import fs from 'fs';\n${LIB}`, 'src/A.tsx': "import { slow } from './slow';\nexport const A = () => <p onClick={slow} />;" }],
    ['the browser only takes a type from it (strapi)', { 'src/slow.ts': `${LIB}\nexport interface Slow { a: string }`, 'src/A.tsx': "import { Slow } from './slow';\nexport const A = (p: Slow) => <p>{p.a}</p>;" }],
    ['it runs in the extension host of an editor (tldraw)', { 'src/slow.ts': `import * as vscode from 'vscode';\n${LIB}`, 'src/A.tsx': "import { slow } from './slow';\nexport const A = () => <p onClick={slow} />;" }],
    ['it is a test', { 'src/A.test.tsx': DEBOUNCE }],
    ['it is a story', { 'src/A.stories.tsx': DEBOUNCE }],
    ['it is a demo', { 'packages/visx-demo/src/A.tsx': DEBOUNCE }],
  ])('nothing when %s', (_name, files) => expect(scan({ 'package.json': APP, ...(files as unknown as Files) })).toEqual([]));

  it('nothing in a server project', () => {
    expect(scan({ 'package.json': { dependencies: { express: '5' } }, 'src/a.js': "const _ = require('lodash');\nmodule.exports = (q) => _.pick(q, 'a');" })).toEqual([]);
  });

  it('reads JSX in a .js file as browser code, so a chain there counts (m3)', () => {
    const page = "import React from 'react';\nimport _ from 'lodash';\nexport const P = ({ s }) => <p>{_.first(s)}</p>;";
    const chain = "import React from 'react';\nimport _ from 'lodash';\nexport const Q = ({ s }) => <p>{_.chain(s).nth(1).value()}</p>;";
    expect(scan({ 'package.json': APP, 'src/P.js': page })).toEqual(['whole-library src/P.js:2']);
    expect(scan({ 'package.json': APP, 'src/P.js': page, 'src/Q.js': chain })).toEqual([]);
  });

  it('works on a folder without a package.json', () => {
    expect(scan({ 'A.tsx': DEBOUNCE })).toEqual(['whole-library A.tsx:1']);
  });
});

describe('one finding per library and application', () => {
  it('counts files, not findings', () => {
    const { issues, summary } = report({ 'package.json': APP, 'src/A.tsx': DEBOUNCE, 'src/B.tsx': "import { isEqual } from 'lodash';\nexport const B = ({ a, b }) => <p>{isEqual(a, b)}</p>;" });
    expect(issues).toHaveLength(1);
    expect(issues[0].description).toContain('2 files import');
    expect(issues[0].description).toContain('debounce, isEqual');
    // package.json is read, but it is not a file with code in it.
    expect(summary.filesScanned).toBe(2);
  });

  it('is one finding for two applications that share the files (supabase)', () => {
    const web = { ...APP, dependencies: { react: '19', '@acme/ui': 'workspace:*' } };
    const page = "import { Search } from '@acme/ui';\nexport const Page = () => <Search />;";
    expect(scan({
      'packages/ui/package.json': { name: '@acme/ui', dependencies: { react: '19' } }, 'packages/ui/src/index.tsx': "export * from './Search';", 'packages/ui/src/Search.tsx': DEBOUNCE,
      'apps/one/package.json': web, 'apps/one/src/A.tsx': page, 'apps/two/package.json': web, 'apps/two/src/A.tsx': page,
    })).toEqual(['whole-library packages/ui/src/Search.tsx:1']);
  });

  it('keeps nothing from one scan to the next', () => {
    expect(app(DEBOUNCE)).toEqual(FOUND);
    expect(app('export const A = () => <p />;')).toEqual([]);
  });
});

describe('an icon set looked up by name', () => {
  const ICON = "import * as Icons from 'lucide-react';\nexport const Icon = ({ name }) => { const I = Icons[name]; return <I />; };";
  it('is reported', () => expect(app(ICON)).toEqual(['icon-set-by-name src/A.tsx:1']));
  it('is not when icons are read by member', () => expect(app("import * as Icons from 'lucide-react';\nexport const A = () => <Icons.House />;")).toEqual([]));
  it('is not when the application lists every icon, as a picker does (ToolJet)', () => {
    expect(scan({ 'package.json': APP, 'src/A.tsx': ICON, 'src/Picker.tsx': "import * as Icons from 'lucide-react';\nexport const Picker = () => <ul>{Object.keys(Icons).map((n) => <li key={n}>{n}</li>)}</ul>;" })).toEqual([]);
  });
});

it('has no rule left that goes by the name of a package alone', () => {
  const ids = getAllRules().map((r) => r.id);
  expect(ids).not.toContain('bundle/heavy-package-import');
  expect(ids).not.toContain('bundle/namespace-import');
});
