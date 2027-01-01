/**
 * What of the N+1 and row-limit findings a default scan has. All of them are made, and the ones that are seldom
 * worth changing are marked `experimental`, so that they show only when the category is named.
 */
import * as parser from '@babel/parser';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RuleRegistry, analyzeDirectory } from '../engine';
import { n1Rules } from '../rules/n1-rules';
import { payloadRules } from '../rules/payload-rules';
import { readsGrowingTable } from '../rules/table-growth';

const run = (rules: typeof n1Rules, code: string, file: string) =>
  rules[0].detect(file, code, parser.parse(code, { sourceType: 'module', plugins: ['typescript'] }));
const n1 = (body: string, file = 'src/orders.ts') =>
  run(n1Rules, `import { PrismaClient } from '@prisma/client';\nasync function f(items) { ${body} }`, file)
    .map((i: any) => (i.experimental ? 'named only' : 'default'));

describe('n1/query-in-loop in a default scan', () => {
  it.each<[string, string, string[]]>([
    ['a lookup for each item', 'for (const x of items) { await prisma.user.findUnique({ where: { id: x.id } }); }', ['default']],
    ['side by side is as many queries', 'await Promise.all(items.map(x => prisma.user.update({ where: { id: x.id }, data: { n: x.n } })));', ['default']],
    ['a list written out in the code', "for (const role of ['admin', 'editor']) { await prisma.role.create({ data: { role } }); }", ['named only']],
    ['the same list under a name', "const ROLES = ['admin', 'editor'];\nfor (const role of ROLES) { await prisma.role.create({ data: { role } }); }", ['named only']],
    ['a list that is filled later is not written out', "const all = ['a'];\nall.push(...items);\nfor (const role of all) { await prisma.role.create({ data: { role } }); }", ['default']],
    ['a query for a block of rows', 'for (const x of items) { await prisma.tag.createMany({ data: x.tags }); }', ['named only']],
    ['a round that waits for a request', 'for (const x of items) { const r = await fetch(x.url); await prisma.page.update({ where: { id: x.id }, data: { ok: r.ok } }); }', ['named only']],
    ['a loop that follows a chain', 'let id = items; while (id) { const p = await prisma.page.findUnique({ where: { id } }); id = p.parentId; }', ['named only']],
    ['Prisma.raw(), returned from a callback', 'const parts = formats.map((f) => Prisma.raw(`mf."format" = \'${f}\'`)); const more = filters.map((f) => { return Prisma.raw(f.operator); });', []],
    ['raw() as a piece of a query', 'for (const x of items) { q = q.orderByRaw(knex.raw("??", [x])); }', []],
    ['a MongoDB bulk operation', 'items.forEach(x => { bulk.find({ _id: x.id }).upsert().updateOne(x); });', []],
    ['IndexedDB', 'await Promise.all(items.map(id => trx.objectStore("index").delete(id)));', []],
  ])('%s', (_name, body, expected) => {
    expect(n1(body)).toEqual(expected);
  });

  it.each(['db/migrations/1-add.ts', 'prisma/seed/users.ts', 'src/goal/goal.seed.ts', 'scripts/fix.ts', 'bin/upgrade.js', 'src/data-migrations/2.ts', 'testing/helpers.ts'])(
    'leaves %s to a scan of the category', file => {
      expect(n1('for (const x of items) { await prisma.user.findUnique({ where: { id: x.id } }); }', file)).toEqual(['named only']);
    });
});

describe('readsGrowingTable', () => {
  it.each<[string, string]>([
    ['a stream, under any parent', 'prisma.message.findMany({ where: { topicId } })'],
    ['a stream, last word of the name', 'prisma.documentAuditLog.findMany({ where: { envelopeId } })'],
    ['an entity of a tenant', 'prisma.document.findMany({ where: { teamId, deletedAt: null } })'],
    ['a whole table', 'getCollection().model("User").find()'],
    ['knex', "knex('comments').where('post_id', id)"],
    ['a constant', 'this.database(NotificationsTableName).select()'],
    ['Drizzle', 'this.db.select().from(messages).where(eq(messages.topicId, id))'],
    ['TypeORM manager', 'manager.createQueryBuilder(WorkflowHistory, "wh").where("wh.workflowId = :id", { id }).getMany()'],
    ['a prefixed repository', 'this.typeOrmTimeLogRepository.find({ where: { employeeId } })'],
    ['all rows of a list of owners', 'prisma.asset.findMany({ where: { ownerId: { in: ids } } })'],
  ])('yes: %s', (_name, code) => expect(readsGrowingTable(code, 'src/a.ts')).toBe(true));

  it.each<[string, string]>([
    ['settings', 'prisma.role.findMany({ where: { teamId } })'],
    ['a channel is not a message', 'prisma.messageChannel.findMany({ where: { workspaceId } })'],
    ['the few attachments of one comment', 'prisma.attachment.findMany({ where: { commentId } })'],
    ['who belongs to what', 'this.organizationUsersRepository.find({ where: { userId } })'],
    ['a mapping table', 'db.select().from(agentsToSessions).where(eq(agentsToSessions.agentId, id))'],
    ['a unique column', "UserModel.find({ where: { username } })"],
    ["the rows' own ids", "knex('transfer').whereIn('transfer.transferId', ids)"],
    ['a list of keys', "trx('saved_sql_versions').whereIn('saved_sql_uuid', ids).select('*')"],
    ['no name to go by', 'query.getMany()'],
  ])('no: %s', (_name, code) => expect(readsGrowingTable(code, 'src/a.ts')).toBe(false));

  it('goes by the file where the query is on `this`', () => {
    expect(readsGrowingTable('this.find({ _subscriberId: id })', 'dal/notification.repository.ts')).toBe(true);
    expect(readsGrowingTable('this.find({ _environmentId: id })', 'dal/layout.repository.ts')).toBe(false);
  });

  it('marks the finding', () => {
    const scan = (table: string) => run(payloadRules, `import { PrismaClient } from '@prisma/client';\nasync function f(teamId) { const r = await prisma.${table}.findMany({ where: { teamId } }); use(r); }`, 'src/a.ts').map((i: any) => !!i.experimental);
    expect([scan('message'), scan('role')]).toEqual([[false], [true]]);
  });
});

describe('payload rules that are off in a default scan', () => {
  const scan = (files: Record<string, string>, options = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'payload-default-'));
    for (const [f, code] of Object.entries(files)) { mkdirSync(join(root, f, '..'), { recursive: true }); writeFileSync(join(root, f), code); }
    const registry = new RuleRegistry();
    registry.registerAll(payloadRules);
    return analyzeDirectory({ targetPath: root, ...options }, registry).issues.map(i => `${i.rule} ${i.file.replace(/\\/g, '/')}`);
  };
  const PRISMA = "import { PrismaClient } from '@prisma/client';\n";
  const repo = { 'src/message.repository.ts': `${PRISMA}export class MessageRepository { async listByTopic(topicId) { return prisma.message.findMany({ where: { topicId } }); } }` };

  it('has large-return only when it is named', () => {
    expect(scan(repo)).toEqual([]);
    expect(scan(repo, { categories: ['payload'] })).toEqual(['payload/large-return src/message.repository.ts']);
  });

  it('still reports the query when an endpoint sends its rows', () => {
    expect(scan({
      ...repo,
      'src/routes.ts': "app.get('/m', async (req, res) => { const rows = await messageRepository.listByTopic(req.query.topic); res.json(rows); });",
    })).toEqual(['payload/api-response src/message.repository.ts']);
  });

  it("does not take Drizzle's .get() for all rows", () => {
    const code = (end: string) => ({ 'src/a.ts': `async function f(db, id) { const row = await db.select().from(messages).where(eq(messages.topicId, id)).${end}(); use(row); }` });
    expect(scan(code('get'), { categories: ['payload'] })).toEqual([]);
    expect(scan(code('all'))).toEqual(['payload/unbounded-query src/a.ts']);
  });
});
