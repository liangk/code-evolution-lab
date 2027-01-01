/**
 * Tests for solution generation.
 *
 * The rejection cases matter most. The first N+1 generator put `await batchQuery(allIds)` before the loop, left the
 * query inside it, and called that optimized. A suggestion has to take the query out of the loop, or be a note.
 */

import { N1SolutionGenerator } from '../solutions/n1-generator';
import { generateSolutionsFor, hasSolutionGenerator } from '../solutions';
import type { DiagnosticIssue } from '../types';

function issue(codeBefore: string, over: Partial<DiagnosticIssue> = {}): DiagnosticIssue {
  return {
    id: 'test-1',
    rule: 'n1/query-in-loop',
    category: 'n1',
    severity: 'medium',
    file: 'src/service.ts',
    line: 1,
    title: 'N+1 query in loop',
    description: 'test fixture',
    recommendation: 'test fixture',
    confidence: 0.85,
    codeBefore,
    ...over,
  };
}

const SEQUELIZE_LOOP = `for (const mention of mentions) {
  const recipient = await User.findByPk(mention.modelId);
  recipients.push(recipient);
}`;

/** An issue as the rule writes it, with the queries in the description. */
function n1(codeBefore: string, ...queries: string[]): DiagnosticIssue {
  return issue(codeBefore, { description: `Found ${queries.length} database ${queries.length === 1 ? 'query' : 'queries'} (${queries.map(q => `${q}()`).join(', ')}) inside a for-of loop.` });
}
const solve = async (code: string, ...queries: string[]) => (await new N1SolutionGenerator().generateSolutions(n1(code, ...queries), {}))[0];

describe('N1SolutionGenerator: loops it rewrites', () => {
  it('reads the rows once and looks them up in the loop', async () => {
    const s = await solve(SEQUELIZE_LOOP, 'Sequelize.findByPk');
    expect([s.type, s.riskLevel]).toEqual(['n1-batch', 'medium']);
    expect(s.code).toBe(`const userById = new Map((await User.findAll({ where: { id: Array.from(mentions, (mention) => mention.modelId) } })).map(row => [String(row.id), row]));
for (const mention of mentions) {
  const recipient = userById.get(String(mention.modelId)) ?? null;
  recipients.push(recipient);
}`);
    expect(s.explanation).toMatch(/primary key of User is called id/);
  });

  // Found in an application the generator had not seen: the row is read again right before money moves.
  it('gives no code when the loop waits for other work, because the row could be out of date by then', async () => {
    const s = await solve(`for (const { id } of stranded) {
  const placement = await db.placement.findUnique({ where: { id } });
  if (!placement || placement.status === 'pending') continue;
  await payOut(placement);
}`, 'Prisma.findUnique');
    expect(s.type).toBe('n1-refactor');
    expect(s.code).toBe('');
    expect(s.explanation).toMatch(/also waits for other work, and a row loaded before it could be out of date/);
  });

  it.each([
    ['adds the key to the selected columns', `for (const { userId } of posts) {
  const u = await prisma.user.findUnique({ where: { id: userId, deleted: false }, select: { name: true } });
  out(u);
}`, 'Prisma.findUnique', `const userById = new Map((await prisma.user.findMany({ where: { id: { in: Array.from(posts, ({ userId }) => userId) }, deleted: false }, select: { id: true, name: true } })).map(row => [row.id, row]));
for (const { userId } of posts) {
  const u = userById.get(userId) ?? null;
  out(u);
}`],
    ['leaves out the keys that the loop skips', `for (const p of posts) {
  if (!p.editor) continue;
  out((await Editor.findById(p.editor)).name);
}`, 'Mongoose.findById', `const editorById = new Map((await Editor.find({ _id: { $in: Array.from(posts, (p) => p.editor).filter(key => key != null) } })).map(row => [String(row._id), row]));
for (const p of posts) {
  if (!p.editor) continue;
  out((editorById.get(String(p.editor)) ?? null).name);
}`],
    ['create', 'for (const o of options) {\n  await prisma.link.create({ data: { memberId: member.id, optionId: o.id } });\n}', 'Prisma.create',
      'await prisma.link.createMany({ data: Array.from(options, (o) => ({ memberId: member.id, optionId: o.id })) });'],
    ['delete', 'for (const ch of gone) await prisma.channel.delete({ where: { id: ch.id } });', 'Prisma.delete',
      'await prisma.channel.deleteMany({ where: { id: { in: Array.from(gone, (ch) => ch.id) } } });'],
    ['update to the same values', 'for (const id of ids) { await tx.job.update({ where: { id }, data: { state: "done" } }); }', 'Prisma.update',
      'await tx.job.updateMany({ where: { id: { in: Array.from(ids, (id) => id) } }, data: { state: "done" } });'],
  ])('%s', async (_name, before, query, after) => {
    expect((await solve(before, query)).code).toBe(after);
  });
});

describe('N1SolutionGenerator: loops it leaves to the reader', () => {
  it.each([
    ['an index loop, for which the first version wrote `.map( => .id)`', 'for (let i = 0; i < xs.length; i++) { out(await User.findByPk(xs[i].id)); }', 'Sequelize.findByPk', /only for\.\.\.of loops/],
    ['a key that the loop computes', 'for (const x of xs) { const id = key(x); out(await User.findByPk(id)); }', 'Sequelize.findByPk', /more than the key of the item/],
    ['a write to the same model', 'for (const x of xs) { const u = await prisma.user.findUnique({ where: { id: x.id } }); await prisma.user.count(); out(u); }', 'Prisma.findUnique', /out of date/],
    ['an error that is caught for one item', 'for (const x of xs) { try { const u = await prisma.user.findUnique({ where: { id: x.id } }); out(u); } catch {} }', 'Prisma.findUnique', /caught for one item/],
    ['findFirst on a column that can repeat', "for (const x of xs) { const u = await prisma.user.findFirst({ where: { name: x.name } }); out(u); }", 'Prisma.findFirst', /one of several rows/],
    ['related rows in a create', 'for (const x of xs) { await prisma.user.create({ data: { name: x.name, posts: { create: x.posts } } }); }', 'Prisma.create', /related rows/],
    ['each row its own values', 'for (const x of xs) { await prisma.user.update({ where: { id: x.id }, data: { rank: x.rank } }); }', 'Prisma.update', /its own values/],
    ['a callback', 'xs.map(async x => { out(await User.findByPk(x.id)); })', 'Sequelize.findByPk', /callback inside a larger expression/],
    ['a list that is computed in the header', 'for (const x of load()) { out(await User.findByPk(x.id)); }', 'Sequelize.findByPk', /computed in the loop header/],
    ["a project's own method", 'for (const x of xs) { out(await this.userRepository.get(x.id)); }', 'Repository.get', /no batched form/],
  ])('%s', async (_name, before, query, reason) => {
    const s = await solve(before, query);
    expect([s.type, s.code, s.riskLevel]).toEqual(['n1-refactor', '', 'high']);
    expect(s.explanation).toMatch(/^Refactor, not a drop-in fix: the loop runs \w+\(\) once for each item\./);
    expect(s.explanation).toMatch(reason);
  });

  it('names a step for each kind of query', async () => {
    const s = await solve('for (const x of xs) { await a.findOne(x); await b.insert(x); }', 'Mongoose.findOne', 'Knex.insert');
    expect(s.explanation).toMatch(/findOne\(\): collect the keys.*\$in: keys/);
    expect(s.explanation).toMatch(/insert\(\): collect the rows/);
  });

  it('returns nothing when there is no code or no query', async () => {
    expect(await solve('', 'Prisma.create')).toBeUndefined();
    expect(await new N1SolutionGenerator().generateSolutions(issue(SEQUELIZE_LOOP), {})).toEqual([]);
  });
});

describe('generateSolutionsFor', () => {
  it('has a generator for n1 and not for categories that were not ported', () => {
    expect(hasSolutionGenerator('n1')).toBe(true);
    expect(hasSolutionGenerator('caching')).toBe(false);
  });

  it('returns an empty array for a category with no generator', async () => {
    const caching = issue(SEQUELIZE_LOOP, { category: 'caching', rule: 'caching/repeated-pure-call' });
    expect(await generateSolutionsFor(caching)).toEqual([]);
  });

  it('returns an empty array rather than throwing on unparseable code', async () => {
    expect(await generateSolutionsFor(issue('for (const x of { { {'))).toEqual([]);
  });
});
