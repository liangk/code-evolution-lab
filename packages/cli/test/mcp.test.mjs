// Talks to `code-evolution-lab mcp` as a client does: JSON lines over stdio. Needs a build.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-evolution-lab.js');
const ROUTE = `import express from 'express';
import fs from 'fs';
const app = express();
app.get('/terms', (req, res) => {
  const text = fs.readFileSync('terms.txt', 'utf8');
  res.send(text);
});
`;

let dir, outside, server, lines, next = 1;
const waiting = new Map();
const notes = [];

function request(method, params = {}) {
  const id = next++;
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((done) => waiting.set(id, done));
}
async function call(name, args = {}, extra = {}) {
  const r = await request('tools/call', { name, arguments: args, ...extra });
  return { text: r.result?.content?.[0].text ?? JSON.stringify(r.error), isError: r.result?.isError ?? !!r.error };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-'));
  outside = mkdtempSync(join(tmpdir(), 'mcp-out-'));
  mkdirSync(join(dir, 'src/empty'), { recursive: true });
  writeFileSync(join(dir, 'src/route.ts'), ROUTE);
  writeFileSync(join(outside, 'a.ts'), ROUTE);
  server = spawn(process.execPath, [BIN, 'mcp', '--root', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
  server.stderr.resume();
  lines = [];
  createInterface({ input: server.stdout }).on('line', (l) => {
    lines.push(l);
    const m = JSON.parse(l);   // anything else on stdout breaks a client
    if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } else notes.push(m);
  });
  const hello = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.result.serverInfo.name, 'code-evolution-lab');
  assert.match(hello.result.instructions, /Check first/);
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
});
after(() => { server.stdin.end(); server.kill(); rmSync(dir, { recursive: true }); rmSync(outside, { recursive: true }); });

test('offers four tools, and none that writes', async () => {
  const { tools } = (await request('tools/list')).result;
  assert.deepEqual(tools.map((t) => t.name), ['scan_project', 'get_finding', 'recheck', 'list_rules']);
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, true);
});

test('says so when there is nothing to show or to compare yet', async () => {
  for (const [name, args] of [['get_finding', { id: 'abc' }], ['recheck', {}]]) {
    const r = await call(name, args);
    assert.equal(r.isError, true);
    assert.match(r.text, /scan_project first/);
  }
});

test('scan, look, fix, recheck', async () => {
  const scan = await call('scan_project');
  assert.match(scan.text, /1 finding\./);
  assert.match(scan.text, /54 of 70 findings were real/);
  assert.match(scan.text, /Check first: Does a request get here/);
  const id = scan.text.match(/\[([0-9a-f]{12})\] \w+ src\/route\.ts:5/)[1];

  const finding = await call('get_finding', { id });
  assert.match(finding.text, /readFileSync\('terms\.txt'/);
  assert.equal(finding.text.split('Make the handler async').length, 2);   // said once, and no code for a handler that is not async
  assert.doesNotMatch(finding.text, /Suggested code/);

  writeFileSync(join(dir, 'src/async.ts'), ROUTE.replace('(req, res)', 'async (req, res)'));
  const other = (await call('scan_project')).text.match(/\[([0-9a-f]{12})\] \w+ src\/async\.ts:5/)[1];
  assert.match((await call('get_finding', { id: other })).text, /Suggested code[^]*not tested[^]*await fs\.promises\.readFile/);
  rmSync(join(dir, 'src/async.ts'));
  assert.match((await call('recheck')).text, /1 gone, 0 new, 1 still there/);

  // Lines above the finding do not make it a new one.
  writeFileSync(join(dir, 'src/route.ts'), `// a comment\n\n${ROUTE}`);
  const moved = await call('recheck');
  assert.match(moved.text, /0 gone, 0 new, 1 still there/);
  assert.match(moved.text, /src\/route\.ts:7/);
  assert.equal((await call('get_finding', { id })).isError, true);

  writeFileSync(join(dir, 'src/route.ts'), ROUTE.replace('(req, res)', 'async (req, res)').replace("fs.readFileSync('terms.txt', 'utf8')", "await fs.promises.readFile('terms.txt', 'utf8')"));
  const fixed = await call('recheck');
  assert.match(fixed.text, /1 gone, 0 new, 0 still there/);
  assert.match(fixed.text, /run the tests/);
  assert.match((await call('scan_project')).text, /not that the code is fast/);
  writeFileSync(join(dir, 'src/route.ts'), ROUTE);
});

test('does not read outside of the project', async () => {
  symlinkSync(outside, join(dir, 'link'), 'junction');
  for (const path of ['..', outside, '../..', 'link', 'src/../..']) {
    const r = await call('scan_project', { path });
    assert.equal(r.isError, true, path);
    assert.match(r.text, /outside of/, path);
  }
  rmSync(join(dir, 'link'));
  assert.match((await call('scan_project', { path: 'src/route.ts' })).text, /is a file/);
  assert.match((await call('scan_project', { path: 'nope' })).text, /No such directory/);
  assert.match((await call('scan_project', { path: 'src/empty' })).text, /says nothing about the code/);
});

test('pages, filters and refuses wrong input', async () => {
  for (let n = 0; n < 5; n++) writeFileSync(join(dir, `src/r${n}.ts`), ROUTE);
  const first = await call('scan_project', { limit: 4 });
  assert.match(first.text, /6 findings\. Showing 1 to 4; call again with offset 4/);
  const second = await call('scan_project', { limit: 4, offset: 4 });
  assert.match(second.text, /Showing 5 to 6\./);
  const ids = (t) => [...t.matchAll(/\[([0-9a-f]{12})\]/g)].map((m) => m[1]);
  assert.equal(new Set([...ids(first.text), ...ids(second.text)]).size, 6);
  assert.match((await call('scan_project', { severity: 'critical' })).text, /0 findings of severity critical/);
  assert.match((await call('scan_project', { category: 'memory' })).text, /0 findings/);
  assert.equal((await call('scan_project', { category: 'nonsense' })).isError, true);
});

test('lists the rules with their scores', async () => {
  const { text } = await call('list_rules');
  const [on, off] = text.split('## Off by default');
  assert.match(on, /n1\/query-in-loop.*42 of 80/);
  assert.match(off, /resource\/unclosed-stream.*2 of 122/);
});

test('can be cancelled, and goes on afterwards', async () => {
  const id = next;
  const scan = request('tools/call', { name: 'scan_project', arguments: {} });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
  assert.match((await call('scan_project')).text, /6 findings/);
  await Promise.race([scan, Promise.resolve()]);
});

test('refuses to start in the home folder, and prints nothing on stdout', () => {
  const r = spawnSync(process.execPath, [BIN, 'mcp'], { cwd: dir, env: { ...process.env, HOME: dir, USERPROFILE: dir }, input: '', encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--root/);
  assert.equal(r.stdout, '');
});
