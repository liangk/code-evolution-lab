/**
 * Loops story, Stage 2: loop/array-scan-in-loop and loop/accumulator-copy, and which of
 * the loop rules run when. The cases are shortened from the places labelled in
 * empirical-study/stories/08-loops/eval; `source` says which.
 */

import * as parser from '@babel/parser';
import { mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { analyzeDirectory, RuleRegistry } from '../engine';
import { getAllRules } from '../rules';
import { loopRules } from '../rules/loop-rules';

const rule = loopRules.find(r => r.id === 'loop/array-scan-in-loop')!;
function detect(code: string, file = 'src/service.ts') {
  const ast = parser.parse(code, { sourceType: 'unambiguous', plugins: ['jsx', 'typescript'], errorRecovery: true });
  return rule.detect(file, code, ast);
}
const ids = (code: string, file?: string) => detect(code, file).map(i => i.rule);
const SCAN = ['loop/array-scan-in-loop'];
const COPY = ['loop/accumulator-copy'];

describe('a search repeated for every row', () => {
  const real: Array<[string, string, string]> = [
    ['filter per record', 'activepieces record.service.ts:112', `
      async function list(tableId) {
        const records = await recordRepo().find({ where: { tableId } });
        const cells = await cellsRepo().find({ where: { recordId: In(records.map((r) => r.id)) } });
        records.map((record) => { record.cells = cells.filter((cell) => cell.recordId === record.id); });
        return records;
      }`],
    ['filter in for...of, rows of a data-access object, from Promise.all', 'infisical group-service.ts:480', `
      async function clean(ids) {
        const rows = await membershipDAL.findEffectiveInOrg({ ids });
        const [members] = await Promise.all([userGroupMembershipDAL.find({ $in: { groupId: ids } })]);
        for (const g of new Set(rows.map((r) => r.actorGroupId))) {
          for (const m of members.filter((x) => x.groupId === g)) seen.add(m.userId);
        }
      }`],
    ['find on two keys, two loops deep', 'bhima finance/budget/index.js:151', `
      async function build() {
        const accounts = await db.exec(sql);
        const budget = await db.exec(budgetSql);
        accounts.forEach((acct) => { months.forEach((mon) => {
          const row = budget.find((b) => b.id === acct.id && b.period === mon.period);
          acct.push(row);
        }); });
      }`],
    ['includes on ids read from the database', 'Ghost services/users.js:128', `
      async function tag(userPosts0) {
        const userPosts = await knex('posts').where('author', id).select('id');
        const tagged = await knex('posts_tags').where('tag_id', tagId).select('post_id');
        return userPosts.map((p) => p.post_id).filter((p) => !tagged.includes(p));
      }`],
    ['the whole body of an inner loop is the search', 'bhima finance/budget/index.js, written with for', `
      async function join() {
        const orders = await prisma.order.findMany();
        const customers = await prisma.customer.findMany();
        for (const order of orders) {
          for (let i = 0; i < customers.length; i++) { if (customers[i].id === order.customerId) order.customer = customers[i]; }
        }
      }`],
    ['an array filled from rows', 'made up', `
      async function ids() {
        const users = await prisma.user.findMany();
        const banned = await prisma.ban.findMany();
        const bannedIds = [];
        for (const b of banned) bannedIds.push(b.userId);
        return users.filter((u) => !bannedIds.includes(u.id));
      }`],
  ];
  it.each(real)('%s (%s)', (_name, _source, code) => expect(ids(code)).toEqual(SCAN));

  it('says where both sizes come from, and which index to build', () => {
    const [i] = detect(real[0][2]);
    expect(i.severity).toBe('medium');
    expect(i.description).toContain('cells');
    expect(i.recommendation).toContain('Map of arrays');
    expect(i.codeBefore).toContain('records.map(');
    expect(detect(real[3][2])[0].recommendation).toContain('Set');
  });

  const not: Array<[string, string, string]> = [
    ['nothing says how large either side is', 'P003 and most of the sample', `
      function pick(items, fields) { return items.map((i) => fields.find((f) => f.key === i.key)); }`],
    ['a handful of options against rows', 'criteria.md, both sides of a scan', `
      async function f() { const rows = await prisma.row.findMany(); const options = await prisma.option.findMany();
        return rows.map((r) => options.find((o) => o.id === r.optionId)); }`],
    ['the item searches its own children', 'fp-needed', `
      async function f() { const users = await prisma.user.findMany({ include: { posts: true } });
        return users.map((u) => u.posts.find((p) => p.id === u.pinnedId)); }`],
    ['compared with a constant', 'fp-needed', `
      async function f() { const users = await prisma.user.findMany(); const posts = await prisma.post.findMany();
        return users.map((u) => ({ ...u, n: posts.filter((p) => p.status === 'live') })); }`],
    ['one page of rows', 'Rocket.Chat im.ts:462', `
      async function f(offset, count) {
        const { cursor, totalCount } = Users.findPaginatedByActiveUsers(filter, { skip: offset, limit: count });
        const [members, total] = await Promise.all([cursor.toArray(), totalCount]);
        const subs = await Subscriptions.findByUserIds(members.map((m) => m._id)).toArray();
        return members.map((m) => subs.find((s) => s.u._id === m._id)); }`],
    ['a range from start to stop', 'NodeBB api/chats.js:268', `
      async function f(start, stop) {
        const users = await messaging.getUsersInRoomFromSet(key, roomId, start, stop, true);
        const online = await io.getUidsInRoom(roomId);
        users.forEach((user) => { user.online = online.includes(String(user.uid)); }); }`],
    ['the first twenty', 'made up', `
      async function f() { const posts = await prisma.post.findMany({ take: 20 }); const users = await prisma.user.findMany();
        return posts.map((p) => users.find((u) => u.id === p.userId)); }`],
    ['each pass waits for a request anyway', 'made up', `
      async function f() { const users = await prisma.user.findMany(); const posts = await prisma.post.findMany();
        for (const u of users) { const p = posts.find((x) => x.userId === u.id); await mail(u, p); } }`],
    ['a query, not an array', 'fp-not-loop', `
      async function f() { const ids = await redis.smembers('ids'); for (const id of ids) use(User.find({ id })); }`],
    ['already a Set', 'made up', `
      async function f() { const users = await prisma.user.findMany(); const seen = new Set((await prisma.ban.findMany()).map((b) => b.id));
        return users.filter((u) => !seen.has(u.id)); }`],
  ];
  it.each(not)('not reported: %s (%s)', (_name, _source, code) => expect(ids(code)).toEqual([]));

  it.each(['src/a.test.ts', 'scripts/sync.ts', 'src/migrations/001.ts', 'src/upgrade.js', 'prisma/seed.seed.ts', 'examples/app.js'])(
    'not reported in %s', (file) => expect(ids(real[0][2], file)).toEqual([]));
});

describe('an accumulator copied for every item', () => {
  const rows = 'const rows = await prisma.event.findMany();';
  it.each([
    ['object spread by id', 'made up', `return rows.reduce((acc, r) => ({ ...acc, [r.id]: r }), {});`],
    ['array spread', 'made up', `return rows.reduce((acc, r) => [...acc, r.id], []);`],
    ['concat', 'Ghost event-repository.js:1031', `return rows.reduce((acc, r) => { return acc.concat([{ d: r.date }]); }, []);`],
    ['groups whose arrays are copied', 'Ghost event-repository.js:1002', `
      return rows.reduce((acc, r) => { if (!acc[r.currency]) { return { ...acc, [r.currency]: [r] }; }
        return { ...acc, [r.currency]: acc[r.currency].concat([r]) }; }, {});`],
    ['written as a loop', 'made up', `let out = []; for (const r of rows) out = [...out, r.id]; return out;`],
  ])('%s (%s)', (_name, _source, body) => expect(ids(`async function f() { ${rows} ${body} }`)).toEqual(COPY));

  it.each([
    ['changed in place', `return rows.reduce((acc, r) => { acc[r.id] = r; return acc; }, {});`],
    ['a count per group: it grows with the groups', `return rows.reduce((acc, r) => ({ ...acc, [r.type]: (acc[r.type] ?? 0) + 1 }), {});`],
    ['a fixed key', `return rows.reduce((acc, r) => ({ ...acc, total: acc.total + r.amount }), { total: 0 });`],
    ['a copy of the item, not of the accumulator', `return rows.reduce((acc, r) => { acc.push({ ...r, x: 1 }); return acc; }, []);`],
    ['starts again with every pass', `for (const r of rows) { let out = []; out = [...out, r.id]; use(out); }`],
  ])('not reported: %s', (_name, body) => expect(ids(`async function f() { ${rows} ${body} }`)).toEqual([]));

  it('not reported when nothing says how many items there are', () => {
    expect(ids(`const byId = (items) => items.reduce((acc, i) => ({ ...acc, [i.id]: i }), {});`)).toEqual([]);
  });
});

describe('experimental: off in a default scan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-exp-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.js'), `
    async function sync() {
      const users = await prisma.user.findMany(); const posts = await prisma.post.findMany();
      for (const u of users) await save(u);
      return users.map((u) => posts.filter((p) => p.userId === u.id));
    }`);
  const registry = new RuleRegistry();
  registry.registerAll(getAllRules());
  const loops = (opts: object) => analyzeDirectory({ targetPath: dir, ...opts }, registry)
    .issues.filter(i => i.category === 'loop').map(i => `${i.rule}:${i.severity}`).sort();

  it('marks all seven, five of them by id only', () => {
    expect(loopRules.map(r => [r.id, r.severity, r.experimental])).toEqual([
      ['loop/array-scan-in-loop', 'medium', true], ['loop/accumulator-copy', 'medium', true],
      ['loop/sequential-await', 'low', 'by-id'], ['loop/nested-loops', 'low', 'by-id'], ['loop/nested-array-methods', 'low', 'by-id'],
      ['loop/regex-in-loop', 'low', 'by-id'], ['loop/json-parse-in-loop', 'low', 'by-id'],
    ]);
  });
  it('runs none in a default scan', () => expect(loops({})).toEqual([]));
  it('runs the two that need evidence when the category is named', () => {
    expect(loops({ categories: ['loop'] })).toEqual(['loop/array-scan-in-loop:medium']);
  });
  it('runs one when its id is named', () => {
    expect(loops({ rules: ['loop/sequential-await'] })).toEqual(['loop/sequential-await:low']);
  });
  it('runs them with includeExperimental', () => {
    expect(loops({ includeExperimental: true })).toEqual(['loop/array-scan-in-loop:medium', 'loop/sequential-await:low']);
  });
});

describe('syntax the parser used to give up on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-parse-'));
  const body = `async function f() { const a = await prisma.user.findMany(); const b = await prisma.post.findMany(); return a.map((u) => b.find((p) => p.userId === u.id)); }`;
  writeFileSync(join(dir, 'lit.ts'), `class El extends LitElement { @property({ attribute: false }) accessor name = ''; }\n${body}`);
  writeFileSync(join(dir, 'flow.js'), `/* @flow strict-local */\nimport type {A} from './a';\ntype P = {| +x: number, ...A |};\nexport opaque type Id = string;\n${body}`);
  const registry = new RuleRegistry();
  registry.registerAll(getAllRules());
  it('reads accessor fields and Flow files', () => {
    expect(analyzeDirectory({ targetPath: dir, categories: ['loop'] }, registry).issues.map(i => `${i.file} ${i.rule}`).sort())
      .toEqual(['flow.js loop/array-scan-in-loop', 'lit.ts loop/array-scan-in-loop']);
  });
});
