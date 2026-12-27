/**
 * Resource rules, Stage 2 of the Resource Leaks story
 * (empirical-study/stories/05-resource-leaks): non-product paths, calls that
 * acquire nothing, module-level calls, and ownership that moves elsewhere.
 */
import { parse } from '@babel/parser';
import { resourceRules } from '../rules/resource-rules';

function detect(code: string, filePath = 'src/lib/db.ts') {
  const ast = parse(code, { sourceType: 'unambiguous', plugins: ['jsx', 'typescript', 'decorators-legacy'], errorRecovery: true });
  return resourceRules[0].detect(filePath, code, ast).map((i: any) => i.rule);
}

const LEAK = `function f() { const conn = mysql.createConnection(cfg); conn.query('SELECT 1'); }`;
const STREAM_LEAK = `function f() { const s = fs.createWriteStream(p); s.write('x'); }`;

describe('item 1: code that does not run in a product', () => {
  it.each([
    'examples/basic.js', 'docs/assets/main.js', 'scripts/build.ts', 'benchmarks/pg.js',
    'packages/x/bin/cli.js', 'spec/client_spec.js', 'src/portforward_test.ts', 'system-test/kitchen.ts',
    'doctests/hash.js', 'src/helpers.test/pool.ts', 'tools/common.js', 'vendor/lib.js', 'dist/app.min.js',
  ])('skips %s', (file) => {
    expect(detect(LEAK, file)).toEqual([]);
  });

  it('still scans src/tools/ (top-level tools/ only)', () => {
    expect(detect(LEAK, 'src/tools/db.ts')).toEqual(['resource/unclosed-connection']);
  });

  it('skips a minified file', () => {
    expect(detect(`function f(){const c=mysql.createConnection(x);c.query(1)}${';'.repeat(1200)}`)).toEqual([]);
  });
});

describe('item 2: calls that acquire nothing, and module-level calls', () => {
  it('skips react-redux connect() imported by name', () => {
    expect(detect(`import { connect } from 'react-redux'; function wrap() { const c = connect(mapState); return c; }`)).toEqual([]);
  });

  it('skips connect(mapState)(Component), also when connect is a parameter', () => {
    expect(detect(`const connector = connect => connect(mapStateToProps)(Relationships);`)).toEqual([]);
  });

  it('skips getConnection() used on the spot as a query builder', () => {
    expect(detect(`async function f() { return db.getConnection().select('id').from('t'); }`)).toEqual([]);
  });

  it('skips module-level acquisitions (once per process)', () => {
    expect(detect(`const pool = mysql.createPool(cfg); export default pool;`)).toEqual([]);
  });

  it('still reports a bare connect() that is a real connection inside a function', () => {
    expect(detect(`async function f() { const nc = await connect(); nc.publish('x'); }`)).toEqual(['resource/unclosed-connection']);
  });
});

describe('item 3: ownership that moves elsewhere', () => {
  it('reports a connection that is used and never closed', () => {
    expect(detect(LEAK)).toEqual(['resource/unclosed-connection']);
  });

  it('still reports a pool connection passed to a helper (the caller must release it)', () => {
    expect(detect(`async function f() { const c = await pool.getConnection(); await run(c); }`)).toEqual(['resource/unclosed-connection']);
  });

  it.each([
    ['returned', `function f() { const conn = mysql.createConnection(cfg); return conn; }`],
    ['returned directly', `function f() { return net.createConnection(1); }`],
    ['resolved', `function f() { return new Promise((resolve) => { const s = tls.connect(o); s.on('secureConnect', () => resolve(s)); }); }`],
    ['pushed into a pool', `function f() { const c = net.createConnection(1); this.connections.push(c); }`],
  ])('skips a connection that is %s', (_, code) => {
    expect(detect(code)).toEqual([]);
  });

  it('skips this.connect(): the object connects itself', () => {
    expect(detect(`class C { async send() { if (!this.client) await this.connect(); } }`)).toEqual([]);
  });

  it('reports a write stream that is never ended', () => {
    expect(detect(STREAM_LEAK)).toEqual(['resource/unclosed-stream']);
  });

  it.each([
    ['piped', `function f(res) { const s = fs.createReadStream(p); s.pipe(res); }`],
    ['the destination of a pipe', `function f(src) { src.pipe(fs.createWriteStream(p)); }`],
    ['given to pipeline()', `async function f(src) { await pipeline(src, fs.createWriteStream(p)); }`],
    ['returned', `function f() { return fs.createReadStream(p); }`],
    ['a response body', `async function f(ctx) { ctx.body = fs.createReadStream(p); }`],
    ['stored on this and ended in close()', `class L { open() { this._s = fs.createWriteStream(p); } close() { this._s.end(); } }`],
  ])('skips a stream that is %s', (_, code) => {
    expect(detect(code)).toEqual([]);
  });

  it('reports a stream stored on this that nothing ends (blessed Program._logger)', () => {
    expect(detect(`function Program(o) { this._logger = fs.createWriteStream(o.log); }`)).toEqual(['resource/unclosed-stream']);
  });
});

describe('experimental: off in a default scan', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { mkdtempSync, writeFileSync, mkdirSync } = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { join } = require('path');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { tmpdir } = require('os');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { RuleRegistry, analyzeDirectory } = require('../engine');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getAllRules } = require('../rules');

  const dir = mkdtempSync(join(tmpdir(), 'resource-exp-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'db.js'), LEAK);
  const registry = new RuleRegistry();
  registry.registerAll(getAllRules());
  const resource = (opts: object) => analyzeDirectory({ targetPath: dir, ...opts }, registry)
    .issues.filter((i: any) => i.category === 'resource').map((i: any) => `${i.rule}:${i.severity}`);

  it('marks all three resource rules experimental and low', () => {
    for (const r of resourceRules) expect([r.experimental, r.severity]).toEqual([true, 'low']);
  });
  it('skips them in a default scan', () => {
    expect(resource({})).toEqual([]);
  });
  it('runs them when the category is named', () => {
    expect(resource({ categories: ['resource'] })).toEqual(['resource/unclosed-connection:low']);
  });
  it('runs one when its id is named', () => {
    expect(resource({ rules: ['resource/unclosed-connection'] })).toEqual(['resource/unclosed-connection:low']);
  });
  it('runs them with includeExperimental', () => {
    expect(resource({ includeExperimental: true })).toEqual(['resource/unclosed-connection:low']);
  });
});

describe('a bare close call counts', () => {
  it('sees closeSync(fd) as the close of openSync', () => {
    expect(detect(`function f() { const fd = openSync(p, 'w'); try { writeFileSync(fd, s); } finally { closeSync(fd); } }`)).toEqual([]);
  });
});
