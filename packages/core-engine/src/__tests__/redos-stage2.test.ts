/**
 * ReDoS rules, Stage 2 of the ReDoS story (empirical-study/stories/07-redos).
 * The slow patterns are the published article's own benchmarks and textbook examples.
 */
import { Worker } from 'worker_threads';
import { parse } from '@babel/parser';
import { findBacktracking } from '../rules/regex-backtracking';
import { redosRules } from '../rules/redos-rules';

const detect = (code: string, file = 'src/a.ts') => redosRules[0].detect(file, code, parse(code, { sourceType: 'module', plugins: ['typescript'] }));
const said = (code: string, file?: string) => detect(code, file).map((i) => `${i.rule.slice(6)} ${i.severity} ${i.line}`);

const EXPONENTIAL = ['(a+)+$', '(a*)*$', '(a|a)*$', '(a{1,100})*b', '((a+)+)+$', '^([a-zA-Z0-9_%+-]+)+@([a-zA-Z0-9.-]+)+\\.[a-zA-Z]{2,}$', '^(token|token)+end$', '^(\\w+\\s?)*$', '(?<x>a+)+$'];
const SAFE = ['^(view|edit)?$', '^\\d+$', '^[^@]+@[^@]+$', '^\\d{4}-\\d{2}-\\d{2}$', '^(a|b)*$', '^(\\w+,)*$', '(?:ab)+c', '[a-z]+\\d+[a-z]+$', '^(?:a+b)+$'];

describe('findBacktracking', () => {
  it.each(EXPONENTIAL)('%s is exponential', (s) => expect(findBacktracking(s)).toMatchObject({ kind: 'exponential' }));

  it.each(EXPONENTIAL)('%s: V8 does hang on the text it was counted on', async (s) => {
    const { prefix, pump, suffix } = findBacktracking(s)!.text;
    const input = prefix + pump.repeat(Math.ceil(400 / pump.length)) + suffix;
    const worker = new Worker('const { workerData: d, parentPort: p } = require("worker_threads"); p.postMessage("up"); new RegExp(d.s).test(d.input); p.postMessage("done")', { eval: true, workerData: { s, input } });
    const done = await new Promise<boolean>((ok) => worker.on('message', (m) => (m === 'up' ? setTimeout(() => ok(false), 300) : ok(true))));
    await worker.terminate();
    expect(done).toBe(false);
  });

  it.each(SAFE)('%s is not slow on short input', (s) => {
    const x = findBacktracking(s);
    expect(x === null || (x.kind === 'polynomial' && x.hangsAt > 2000)).toBe(true);
  });

  it('knows a loop that cannot fail', () => {
    expect(findBacktracking('(a+)+')).toBeNull();
    expect(findBacktracking('(a*)*')).toBeNull();
  });

  it('tells cubic from quadratic', () => {
    expect(findBacktracking('.*a.*b.*c')).toMatchObject({ kind: 'polynomial' });
    expect(findBacktracking('.*a.*b.*c')!.hangsAt).toBeLessThan(2000);
    expect(findBacktracking('\\s+$')!.hangsAt).toBeGreaterThan(20000);
  });

  it('says nothing about a pattern it cannot parse', () => expect(findBacktracking('[\\w--a]+$', 'v')).toBeNull());

  it('gives up in reasonable time', () => {
    const t = Date.now();
    findBacktracking('(\\s*)(.*?)(\\s*)([=:].*)(\\s*)(.*?)(\\s*)$');
    expect(Date.now() - t).toBeLessThan(3000);
  });
});

describe('redos/dangerous-pattern', () => {
  it('reports exponential as high and short polynomial as medium', () => {
    expect(said('const r = /(a+)+$/;\nconst q = new RegExp(".*a.*b.*c");')).toEqual(['dangerous-pattern high 1', 'dangerous-pattern medium 2']);
  });
  it('leaves out alternation, loops without overlap and the slow-only-when-long kind', () => {
    expect(said('const a = /(view|edit)+x/, b = /(\\w+,)*/, c = /\\s+$/, d = /.*x.*/;')).toEqual([]);
  });
  it('leaves out tests, scripts, configuration and minified files', () => {
    for (const f of ['test/a.ts', 'src/a.spec.ts', 'scripts/a.js', 'webpack.config.js']) expect(said('const r = /(a+)+$/;', f)).toEqual([]);
    expect(said(`const r = /(a+)+$/; const s = "${'x'.repeat(6000)}";`)).toEqual([]);
  });
});

describe('redos/regex-user-input', () => {
  it('is critical for an exponential regex on request data', () => {
    expect(said('app.post("/", (req, res) => { if (/(a+)+$/.test(req.body.name)) res.end(); });')).toEqual(['regex-user-input critical 1']);
  });
  it('follows a constant regex and one variable, and reports the pattern once', () => {
    expect(said('const R = /^(a+)+$/;\nfunction f(req) {\n  const { q } = req.query;\n  return q.match(R);\n}')).toEqual(['regex-user-input critical 4']);
  });
  it('reports the slow-only-when-long kind too, as medium', () => {
    expect(said('const f = (req) => req.body.text.replace(/\\s+$/, "");')).toEqual(['regex-user-input medium 1']);
  });
  it('says nothing about a safe regex, or about a value that only has a familiar name', () => {
    expect(said('const f = (req) => /^\\d+$/.test(req.body.id);')).toEqual([]);
    expect(said('const f = (data) => data.replace(/\\s+$/, "");')).toEqual([]);
  });
});

// Found on applications that the rules had not seen (stories/07-redos/eval/default-scan-criteria.md).
describe('how long the text can be', () => {
  it('does not stretch a loop with a maximum', () => {
    expect(findBacktracking('^[\\w.:-]{8,100}$')).toBeNull();
    expect(findBacktracking('\\/+$')!.hangsAt).toBeGreaterThan(16384);
  });

  it('knows that an address or a header is at most 16 KB, and a body is not', () => {
    expect(said("app.use((req) => req.path.replace(/\\/+$/, ''));")).toEqual([]);
    expect(said("const ok = (req) => /\\/+$/.test(req.headers['x-path']);")).toEqual([]);
    expect(said("const ok = (req) => req.body.path.replace(/\\/+$/, '');")).toEqual(['regex-user-input medium 1']);
    expect(said('const ok = (req) => /^(a+)+$/.test(req.query.name);')).toEqual(['regex-user-input critical 1']);
  });

  it('keeps the slow kind out of a default scan, and not what a short text can hang', () => {
    expect(detect("const ok = (req) => req.body.path.replace(/\\/+$/, '');")[0].experimental).toBe(true);
    expect(detect('const ok = (req) => /^(a+)+$/.test(req.query.name);')[0].experimental).toBeUndefined();
  });

  it('leaves out build tools and copies of jQuery plugins', () => {
    const slow = 'export const r = /^(a+)+$/;';
    expect(said(slow, 'buildtools/deploy.js')).toEqual([]);
    expect(said(slow, 'client/static/fancytree/jquery.fancytree-all.js')).toEqual([]);
    expect(said(slow, 'src/a.ts')).toHaveLength(1);
  });
});
