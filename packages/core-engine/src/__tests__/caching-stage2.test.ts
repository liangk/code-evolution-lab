import { parse } from '@babel/parser';
import { cachingRules } from '../rules/caching-rules';

// Caching story, Stage 2 (empirical-study/stories/11-caching)
const lines = (code: string, file = 'src/a.ts'): number[] => {
  const ast = parse(code, { sourceType: 'unambiguous', plugins: ['typescript', 'jsx'], errorRecovery: true });
  return cachingRules.flatMap((r) => r.detect(file, code, ast)).map((i) => i.line);
};
const fn = (...body: string[]): string => `async function f(id, opts) {\n${body.join('\n')}\n}`;
const FIND = 'await prisma.user.findUnique({ where: { id } });';

describe('caching/repeated-query', () => {
  it.each([
    ['one line after the other', [`const a = ${FIND}`, `const b = ${FIND}`], [3]],
    ['a check in between that leaves', [`const a = ${FIND}`, 'if (!a) return null;', `const b = ${FIND}`], [4]],
    ['an answer in between that ends it', [`const a = ${FIND}`, 'if (!a) return res.status(404).send({ error: 1 });', 'if (a.gone) throw await makeError(id);', `const b = ${FIND}`], [5]],
    ['a uuid that is given', ['const a = await userRepo.findOne({ where: { uuid: opts.uuid } });', 'const b = await userRepo.findOne({ where: { uuid: opts.uuid } });'], [3]],
    ['a conversion in between', [`const a = ${FIND}`, 'const w = opts.ids.filter((x) => Boolean(x));', `const b = ${FIND}`], [4]],
    ['the second one in a branch', [`const a = ${FIND}`, `if (opts.full) { const b = ${FIND} }`], [3]],
    ['the first one in a branch that goes on', [`if (id) { const a = ${FIND} }`, `const b = ${FIND}`], [3]],
    ['other reads in between', [`const a = ${FIND}`, 'const posts = await prisma.post.findMany({ where: { id } });', `const b = ${FIND}`], [4]],
    ['a repository', ['const a = await userRepository.findById(id);', 'const b = await userRepository.findById(id);'], [3]],
    ['a data access layer', ['const a = await userDAL.findStepsByUser(id);', 'const b = await userDAL.findStepsByUser(id);'], [3]],
    ['raw SQL that reads', ["const a = await db.query('SELECT * FROM t WHERE id = $1', [id]);", "const b = await db.query('SELECT * FROM t WHERE id = $1', [id]);"], [3]],
    ['a query builder', ["const a = await db.selectFrom('t').where('id', '=', id).execute();", "const b = await db.selectFrom('t').where('id', '=', id).execute();"], [3]],
    ['GET requests', ['const a = await axios.get(`/api/${id}`);', 'const b = await axios.get(`/api/${id}`);'], [3]],
    ['fetch', ['const a = await fetch(`/api/${id}`);', 'const b = await fetch(`/api/${id}`);'], [3]],
    ['in one Promise.all', [`const [a, b] = await Promise.all([prisma.user.count(), prisma.user.count()]);`], [2]],
    ['other line breaks', ['const a = await prisma.user.findUnique({\n  where: { id },\n});', `const b = ${FIND}`], [5]],
    ['three times, once', [`const a = ${FIND}`, `const b = ${FIND}`, `const c = ${FIND}`], [3]],
    ['returned', [`const a = ${FIND}`, `return prisma.user.findUnique({ where: { id } });`], [3]],
  ])('reports %s', (_name, body, want) => expect(lines(fn(...(body as string[])))).toEqual(want));

  it.each([
    ['other arguments', [`const a = ${FIND}`, 'const b = await prisma.user.findUnique({ where: { id: opts.id } });']],
    ['two branches', [`if (id) { const a = ${FIND} } else { const b = ${FIND} }`]],
    ['a branch that leaves', [`if (id) { const a = ${FIND} return a; }`, `const b = ${FIND}`]],
    ['switch cases', [`switch (opts) { case 1: { const a = ${FIND} break; } case 2: { const b = ${FIND} } }`]],
    ['two values of one name', [`if (opts.kind === 'a') { const a = ${FIND} }`, `if (opts.kind === 'b') { const b = ${FIND} }`]],
    ['x and not x', [`if (opts.kind) { const a = ${FIND} }`, `if (!opts.kind) { const b = ${FIND} }`]],
    ['a swap', ["const a = opts.t === 'to' ? await roomRepo.findById(id) : await roomRepo.findOne(id);", "const b = opts.t === 'from' ? await roomRepo.findById(id) : await roomRepo.findOne(id);"]],
    ['a write in between', [`const a = ${FIND}`, 'await prisma.user.update({ where: { id }, data: opts });', `const b = ${FIND}`]],
    ['a write in Promise.all in between', [`const a = ${FIND}`, 'await Promise.all([userRepo.moveAll(id), userRepo.touch(id)]);', `const b = ${FIND}`]],
    ['a function that may write in between', [`const a = ${FIND}`, 'await processOrder(id);', `const b = ${FIND}`]],
    ['a function with a harmless start that writes', [`const a = ${FIND}`, 'await validateAndSave(id);', `const b = ${FIND}`]],
    ['a lock in between', [`const a = ${FIND}`, "await tx.raw('SELECT pg_advisory_xact_lock(?)', [id]);", `const b = ${FIND}`]],
    ['a write in SQL in between', [`const a = ${FIND}`, "await pool.query('UPDATE users SET name = $1 WHERE id = $2', [opts.name, id]);", `const b = ${FIND}`]],
    ['only when the first found nothing', ['if (opts.reply) { opts.channel = await channelRepo.findById(id); }', 'if (opts.channel == null) { opts.channel = await channelRepo.findById(id); }']],
    ['only when the first found nothing, a variable', ['let c;', 'if (opts.reply) { c = await channelRepo.findById(id); }', 'if (!c) { c = await channelRepo.findById(id); }']],
    ['a row that is locked', ["const a = await db.query('SELECT * FROM t WHERE id = $1 FOR UPDATE', [id]);", "const b = await db.query('SELECT * FROM t WHERE id = $1 FOR UPDATE', [id]);"]],
    ['a new uuid each time', ['const a = await userRepo.findOne({ where: { id: uuidv4() } });', 'const b = await userRepo.findOne({ where: { id: uuidv4() } });']],
    ['a sequence', ["const a = await db.query(\"SELECT nextval('s')\");", "const b = await db.query(\"SELECT nextval('s')\");"]],
    ['the time as an argument', ['const a = await eventRepo.findSince(Date.now());', 'const b = await eventRepo.findSince(Date.now());']],
    ['a wait in between', [`const a = ${FIND}`, 'await sleep(1000);', `const b = ${FIND}`]],
    ['a new value for the argument', [`const a = ${FIND}`, 'id = opts.other;', `const b = ${FIND}`]],
    ['another variable of the same name', ['if (opts.a) { const { key } = opts.a; await userRepo.findById(key); }', 'if (opts.b) { const { key } = opts.b; await userRepo.findById(key); }']],
    ['only when the first did not give it', ['let version = opts.version;', 'if (opts.range) { const a = await axios.get(`/p/${id}`); version = pick(a); }', 'if (!version) { const b = await axios.get(`/p/${id}`); }']],
    ['a loop that writes', [`const a = ${FIND}`, `for (const o of opts) { const b = ${FIND} await prisma.user.update({ where: { id }, data: o }); }`]],
    ['a second try', [`try { const a = ${FIND} } catch (e) { const b = ${FIND} }`]],
    ['an array', ['const a = opts.items.find((x) => x.id === id);', 'const b = opts.items.find((x) => x.id === id);']],
    ['a Map', ['const cache = new Map();', 'const a = cache.get(id);', 'const b = cache.get(id);']],
    ['a POST', ["const a = await fetch('/api', { method: 'POST' });", "const b = await fetch('/api', { method: 'POST' });"]],
    ['writes', ['await prisma.log.create({ data: { id } });', 'await prisma.log.create({ data: { id } });']],
    ['findOrCreate', ['await User.findOrCreate({ where: { id } });', 'await User.findOrCreate({ where: { id } });']],
    ['queries that are only built', ["const a = db.selectFrom('t').where('id', '=', id);", "const b = db.selectFrom('t').where('id', '=', id);"]],
  ])('leaves alone: %s', (_name, body) => expect(lines(fn(...(body as string[])))).toEqual([]));

  it('looks at one function at a time', () => {
    expect(lines(`${fn(`return ${FIND}`)}\nasync function g(id) {\nreturn ${FIND}\n}`)).toEqual([]);
    expect(lines(fn(`const a = ${FIND}`, `const load = async () => { const b = ${FIND} };`))).toEqual([]);
  });

  it('leaves tests, migrations and scripts alone', () => {
    const code = fn(`const a = ${FIND}`, `const b = ${FIND}`);
    for (const f of ['test/a.ts', 'src/a.spec.ts', 'src/a.e2e-spec.ts', 'test-tsd/a.ts', 'packages/repository-tests/a.ts', 'accounts/password_tests.js', 'src/a.cy.tsx', 'src/a_test.preload.ts', 'src/migrations/1.ts', 'scripts/a.ts', 'examples/a.ts']) expect(lines(code, f)).toEqual([]);
  });

  it('knows a test by what is in it', () => {
    expect(lines(`describe('x', () => { it('y', ${fn(`const a = ${FIND}`, `const b = ${FIND}`, 'expect(a).toEqual(b);')}); });`, 'src/a.integration.ts')).toEqual([]);
  });

  it('does not take every name with test in it for a test', () => {
    const code = fn(`const a = ${FIND}`, `const b = ${FIND}`);
    for (const f of ['src/contest/a.ts', 'src/latest.ts', 'src/testimonials/a.ts']) expect(lines(code, f)).toEqual([3]);
  });

  it('names the first line', () => {
    const code = fn(`const a = ${FIND}`, `const b = ${FIND}`);
    const ast = parse(code, { sourceType: 'unambiguous', plugins: ['typescript'] });
    expect(cachingRules[0].detect('a.ts', code, ast)[0].description).toMatch(/^Line 2 /);
  });
});
