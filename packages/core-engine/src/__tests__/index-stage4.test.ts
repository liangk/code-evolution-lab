/** Stage 4 of the Missing Index story: which queries read a whole table, and which only look like it. */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { RuleRegistry, analyzeDirectory } from '../engine';
import { indexRules } from '../rules/index-rules';

const SCHEMA = `
datasource db {
  provider = "postgresql"
}

enum Role { ADMIN MEMBER }

model User {
  id        Int       @id @default(autoincrement())
  email     String    @unique
  phone     String?
  city      String
  role      Role
  locked    Boolean   @default(false)
  settings  Json?
  teamId    Int
  createdAt DateTime  @default(now())
  deletedAt DateTime?
  posts     Post[]

  @@index([teamId, createdAt])
}

model Post {
  id        Int      @id
  title     String
  slug      String
  createdAt DateTime
  authorId  Int
  author    User     @relation(fields: [authorId], references: [id])
  editorId  Int
  editor    User     @relation("e", fields: [editorId], references: [id])

  @@index([authorId])
}
`;

function scan(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'index-'));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  const registry = new RuleRegistry();
  registry.registerAll(indexRules);
  const { issues } = analyzeDirectory({ targetPath: dir, includeExperimental: true }, registry);
  rmSync(dir, { recursive: true });
  return issues;
}
const queries = (code: string, schema = SCHEMA) => scan({ 'prisma/schema.prisma': schema, 'src/a.ts': code }).filter((i) => i.file === 'src/a.ts');
const asked = (code: string) => queries(code).map((i) => `${i.rule.slice(14)} ${i.recommendation.match(/\[(.*)\]/)![1]}`);

describe('a filter that no index narrows', () => {
  it.each([
    ['one column', 'prisma.user.findFirst({ where: { phone } })', 'filter-index phone'],
    ['two columns', 'prisma.user.findMany({ where: { phone, city } })', 'filter-index phone, city'],
    ['equal columns first, then the range', 'prisma.user.findMany({ where: { createdAt: { gte: from }, city } })', 'filter-index city, createdAt'],
    ['a range', 'prisma.user.deleteMany({ where: { deletedAt: { lt: old } } })', 'filter-index deletedAt'],
    ['with a flag next to it', 'prisma.user.findMany({ where: { phone, locked: false, deletedAt: null } })', 'filter-index phone'],
    ['the second column of an index', 'prisma.user.findMany({ where: { createdAt: { gte: from } } })', 'filter-index createdAt'],
    ['inside AND', 'prisma.user.findMany({ where: { AND: [{ phone }, { locked: true }] } })', 'filter-index phone'],
    ['this.prisma', 'this.prisma.user.count({ where: { phone } })', 'filter-index phone'],
  ])('%s', (_name, code, expected) => expect(asked(code)).toEqual([expected]));
});

describe('a filter that is fine, or cannot be judged', () => {
  it.each([
    ['the primary key, and a column that has no index', 'prisma.user.findFirst({ where: { id, phone } })'],
    ['a unique column, and null', 'prisma.user.findFirst({ where: { email, deletedAt: null } })'],
    ['the first column of an index', 'prisma.user.findMany({ where: { teamId, city } })'],
    ['findUnique', 'prisma.user.findUnique({ where: { id, phone } })'],
    ['an index on every branch of OR', 'prisma.user.findMany({ where: { OR: [{ id }, { email }] } })'],
    ['a branch of OR without one', 'prisma.user.findMany({ where: { OR: [{ id }, { phone }] } })'],
    ['a relation', 'prisma.user.findMany({ where: { phone, posts: { some: { id } } } })'],
    ['a spread', 'prisma.user.findMany({ where: { phone, ...(id ? { id } : {}) } })'],
    ['a variable', 'prisma.user.findMany({ where })'],
    ['a flag', 'prisma.user.findMany({ where: { locked: true } })'],
    ['an enum', 'prisma.user.findMany({ where: { role } })'],
    ['null', 'prisma.user.findMany({ where: { deletedAt: null } })'],
    ['a fixed text', "prisma.user.findMany({ where: { city: 'Sydney' } })"],
    ['a fixed list', "prisma.user.findMany({ where: { city: { in: ['Sydney', 'Perth'] } } })"],
    ['contains', 'prisma.user.findMany({ where: { phone: { contains: q } } })'],
    ['not', 'prisma.user.findMany({ where: { phone: { not: phone } } })'],
    ['Json', "prisma.user.findMany({ where: { settings: { path: ['a'], equals: x } } })"],
    ['a name that the schema does not have', 'prisma.user.findMany({ where: { nickname, phone } })'],
    ['another client', 'mongo.user.findMany({ where: { phone } })'],
    ['a foreign key, which the schema finding is about', 'prisma.post.findMany({ where: { editorId } })'],
  ])('%s', (_name, code) => expect(asked(code)).toEqual([]));

  it.each(['scripts/fix.ts', 'prisma/seed.ts', 'examples/a.ts', 'src/user.mock.spec.ts'])('%s', (file) => {
    const issues = scan({ 'prisma/schema.prisma': SCHEMA, [file]: 'prisma.user.findFirst({ where: { phone } })' });
    expect(issues.filter((i) => i.file === file)).toEqual([]);
  });
});

describe('a sort', () => {
  it.each([
    ['the first rows of the table', 'prisma.user.findMany({ orderBy: { createdAt: "desc" }, take: 20 })', ['sort-index createdAt']],
    ['with a flag', 'prisma.user.findMany({ where: { locked: false }, orderBy: [{ createdAt: "desc" }], take: n })', ['sort-index createdAt']],
    ['findFirst', 'prisma.user.findFirst({ orderBy: { createdAt: "desc" } })', ['sort-index createdAt']],
    ['every row, which has to be read anyway', 'prisma.user.findMany({ orderBy: { createdAt: "desc" } })', []],
    ['the few rows of one team', 'prisma.user.findMany({ where: { teamId }, orderBy: { city: "asc" }, take: 20 })', []],
    ['by the primary key', 'prisma.user.findMany({ orderBy: { id: "desc" }, take: 20 })', []],
    ['by a number of relations', 'prisma.user.findMany({ orderBy: { posts: { _count: "desc" } }, take: 20 })', []],
  ])('%s', (_name, code, expected) => expect(asked(code)).toEqual(expected));
});

describe('one finding per index', () => {
  it('puts the queries that the same index serves together', () => {
    const issues = queries('prisma.user.count({ where: { phone, createdAt: { gt: a } } });\nprisma.user.findFirst({ where: { phone, city } });\nprisma.post.findFirst({ where: { slug } });');
    expect(issues.map((i) => i.recommendation.match(/\[(.*)\]/)![1]).sort()).toEqual(['phone', 'slug']);
    expect(issues.find((i) => i.line === 1)!.description).toContain('1 more query needs it: src/a.ts:2');
  });
});

describe('schemas', () => {
  const fk = (schema: Record<string, string>) => scan(schema).filter((i) => i.rule === 'index/missing-fk-index').length;
  it('reads a schema that is split over a folder', () => {
    const [users, posts] = SCHEMA.split('model Post');
    expect(fk({ 'prisma/schema/user.prisma': users, 'prisma/schema/post.prisma': `model Post${posts}` })).toBe(1);
  });
  it('knows that MySQL indexes a foreign key itself', () => {
    const mysql = SCHEMA.replace('postgresql', 'mysql');
    expect(fk({ 'prisma/schema.prisma': SCHEMA })).toBe(1);
    expect(fk({ 'prisma/schema.prisma': mysql })).toBe(0);
    expect(fk({ 'prisma/schema.prisma': mysql.replace('"mysql"', '"mysql"\n  relationMode = "prisma"') })).toBe(1);
  });
  it('leaves a query alone when one of two schemas has the index', () => {
    const issues = scan({ 'a/schema.prisma': SCHEMA, 'b/schema.prisma': SCHEMA.replace('phone     String?', 'phone     String? @unique'), 'src/a.ts': 'prisma.user.findFirst({ where: { phone } })' });
    expect(issues.filter((i) => i.file === 'src/a.ts')).toEqual([]);
  });
});

describe('foreign keys, on applications that the rules had not seen', () => {
  const schema = (child: string, parentId = '@default(uuid())') => `
datasource db {
  provider = "postgresql"
}
model Account {
  id     String ${parentId}
  userId String
  tags   Tagging[]
  @@id([id, userId])
}
model Tagging {
  accountId String
  userId    String
  tagId     String
  account   Account @relation(fields: [accountId, userId], references: [id, userId])
  ${child}
}`;
  const found = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'index-'));
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
    const registry = new RuleRegistry();
    registry.registerAll(indexRules);
    const { issues } = analyzeDirectory({ targetPath: dir }, registry);
    rmSync(dir, { recursive: true });
    return issues;
  };

  it('takes an index on the generated id of the parent as enough for a key of two columns', () => {
    expect(found({ 'schema.prisma': schema('@@id([accountId, tagId, userId])') })).toHaveLength(0);
    expect(found({ 'schema.prisma': schema('@@id([userId, tagId])') })).toHaveLength(1);
    expect(found({ 'schema.prisma': schema('@@id([accountId, tagId, userId])', '') })).toHaveLength(1);   // an id such as a line number
  });

  it('reports a model that is in two schemas once', () => {
    const issues = found({ 'prisma/template.prisma': schema('@@id([tagId])'), 'prisma/postgres/schema.prisma': schema('@@id([tagId])') });
    expect(issues).toHaveLength(1);
    expect(issues[0].description).toContain('The same model is in');
    expect(found({ 'a/schema.prisma': schema('@@id([tagId])'), 'b/schema.prisma': schema('@@id([tagId, userId])') })).toHaveLength(2);
  });
});
