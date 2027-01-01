/**
 * N+1 Query Solution Generator
 *
 * Held to the standard of the other generators: paste the suggestion over the loop and the finding is gone, the
 * file still parses, and the loop does the same work with fewer queries.
 *
 * The first version was ported from the backend and met none of that. It put `await batchQuery(allIds)` in front of
 * the loop, left the query inside it, and said that the loop "now uses cached data". For a `for (let i ...)` loop it
 * wrote `const allIds = .map( => .id)`.
 *
 * Code is written for these shapes, in a `for...of` loop:
 *
 *   Prisma     await x.user.findUnique({ where: { id: item.userId } })   one findMany, and a Map read in the loop
 *              the same with findFirst, for `id` only
 *   Mongoose   await User.findById(item.userId)                          one find with $in, and a Map
 *   Sequelize  await User.findByPk(item.userId)                          one findAll, and a Map
 *   Prisma     a loop that only creates, only deletes by key, or only sets the same values by key
 *                                                                        createMany, deleteMany, updateMany
 *
 * and only if every query of the finding can go, the key comes from the item alone, and nothing else in the loop
 * touches the same model or is waited for. Otherwise a row loaded before the loop could be out of date when it is used:
 * three of the four loops that first got code in applications we had not seen read each row again on purpose, right
 * before a payment or a deletion.
 *
 * Everything else gets a note (`n1-refactor`, risk high, no code) that names the queries, says what to batch them
 * into, and says why there is no code to paste. Most findings are of that kind: what the loop does between two
 * queries decides whether they can be moved, and that takes a person.
 */

import { BaseSolutionGenerator } from './base-generator';
import { parse } from '@babel/parser';
import type { DiagnosticIssue, Solution, SolutionContext } from './types';

/** How the note starts, as in the blocking I/O and memory notes. */
const REFACTOR_PREFIX = 'Refactor, not a drop-in fix:';

export interface BatchEdit {
  code: string;
  what: string;
  /** What the reader has to check before pasting. */
  check: string[];
  risk: 'low' | 'medium';
}

/** A shape that cannot be rewritten, with the reason as the note gives it. */
class NoRewrite extends Error {}

export class N1SolutionGenerator extends BaseSolutionGenerator {
  name = 'N+1 Query Solution Generator';

  async generateSolutions(issue: DiagnosticIssue, _context: SolutionContext): Promise<Solution[]> {
    if (issue.category !== 'n1') return [];
    const before = issue.codeBefore ?? '';
    if (!before.trim()) return [];
    const queries = queriesOf(issue.description);
    if (queries.length === 0) return [];

    const result = batchLoop(before, queries);
    if (typeof result !== 'string') {
      const reasoning = [result.what, ...result.check].join('\n');
      return [this.createSolution(issue.id || '', 1, 'n1-batch', result.code, 85, reasoning, result.risk)];
    }
    return [this.createSolution(issue.id || '', 1, 'n1-refactor', '', 40, refactorNote(queries, result), 'high')];
  }
}

interface Query { orm: string; method: string }

/** The queries that the rule lists in the description: `(Prisma.findUnique(), Raw SQL.query())`. */
export function queriesOf(description: string): Query[] {
  const list = description.match(/quer(?:y|ies) \((.+?\(\))\) inside a /);
  if (!list) return [];
  return list[1].split(', ').map(text => {
    const dot = text.lastIndexOf('.');
    return { orm: text.slice(0, dot), method: text.slice(dot + 1, -2) };
  });
}

// ---------------------------------------------------------------------------
// The note
// ---------------------------------------------------------------------------

const READ = /^(find|get|select|count|aggregate|groupBy|first|fetch|load|exists|executeTakeFirst)/;
const DELETE = /^(delete|destroy|remove)/;
const INSERT = /^(create|insert|bulkCreate)/;
const UPSERT = /^(upsert|findOrCreate|save)/;
const UPDATE = /^(update|increment|decrement|findByIdAndUpdate|findOneAndUpdate)/;

const READ_HINT: Record<string, string> = {
  Prisma: 'findMany with `{ in: keys }`',
  Sequelize: 'findAll with the keys as an array in `where`',
  Mongoose: 'find with `{ $in: keys }`',
  TypeORM: 'find with `In(keys)`',
  Knex: 'whereIn',
  Drizzle: 'inArray',
  'SQL Builder': "where(column, 'in', keys)",
  'Raw SQL': 'WHERE column IN (...)',
};
const INSERT_HINT: Record<string, string> = {
  Prisma: 'createMany', Sequelize: 'bulkCreate', Mongoose: 'insertMany', TypeORM: 'insert with an array',
  Knex: 'insert with an array', Drizzle: 'values with an array', 'SQL Builder': 'values with an array',
  'Raw SQL': 'one INSERT with several rows',
};

function refactorNote(queries: Query[], reason: string): string {
  const names = [...new Set(queries.map(q => `${q.method}()`))].join(', ');
  const steps: string[] = [];
  const add = (step: string): void => { if (!steps.includes(step)) steps.push(step); };
  for (const { orm, method } of queries) {
    // Before the reads: findOrCreate and findByIdAndUpdate write.
    if (UPSERT.test(method)) {
      add(`${method}(): load the rows that exist in one query, then insert the missing ones together, or use one insert that updates on conflict.`);
    } else if (UPDATE.test(method)) {
      add(orm === 'Mongoose'
        ? `${method}(): send the updates together with bulkWrite.`
        : `${method}(): rows that get the same values can be updated in one statement by their keys. Where each row gets its own, a transaction saves the commits but not the round trips.`);
    } else if (DELETE.test(method)) {
      add(`${method}(): delete the rows in one statement by their keys, unless a hook has to run for each.`);
    } else if (INSERT.test(method)) {
      add(`${method}(): collect the rows in the loop and insert them together after it${INSERT_HINT[orm] ? ` (${INSERT_HINT[orm]})` : ''}.`);
    } else if (READ.test(method)) {
      add(`${method}(): collect the keys, load the rows in one query before the loop${READ_HINT[orm] ? ` (${READ_HINT[orm]})` : ''}, put them in a Map by key, and read the Map in the loop.`);
    } else {
      add(`${method}(): if it reads, load all rows in one query before the loop; if it writes, collect the values and send them together.`);
    }
  }
  return [`${REFACTOR_PREFIX} the loop runs ${names} once for each item.`, ...steps, `No code to paste, because ${reason}.`].join('\n');
}

// ---------------------------------------------------------------------------
// The rewrite
// ---------------------------------------------------------------------------

interface Edit { start: number; end: number; text: string }

/** The loop with its queries batched, or the reason why this loop is left to the reader. */
export function batchLoop(code: string, queries: Query[]): BatchEdit | string {
  try {
    return rewrite(code, queries);
  } catch (error) {
    if (error instanceof NoRewrite) return error.message;
    return 'the loop has a form that is not recognised';
  }
}

function rewrite(code: string, queries: Query[]): BatchEdit {
  const statements = parseStatements(code);
  const loop = statements?.length === 1 ? statements[0] : null;
  if (!loop) throw new NoRewrite('the loop could not be read on its own');
  if (loop.type !== 'ForOfStatement') {
    throw new NoRewrite(loop.type === 'ExpressionStatement'
      ? 'the loop is a callback inside a larger expression, and the batched query has to go before that'
      : 'only for...of loops say plainly which value each round works on');
  }
  if (loop.await) throw new NoRewrite('the items of a for await loop are not all there before it starts');
  if (loop.left.type !== 'VariableDeclaration') throw new NoRewrite('the loop variable is declared outside the loop');
  if (!isPlainCollection(loop.right)) throw new NoRewrite('the list is computed in the loop header, and the batch would compute it twice');

  const item: Item = {
    pattern: src(code, loop.left.declarations[0].id),
    names: new Set(boundNames(loop.left.declarations[0].id)),
    collection: src(code, loop.right),
    // Everything the body declares or assigns: a query that uses one of these depends on the round.
    changing: changedIn(loop.body),
  };

  const methods = new Set(queries.map(q => q.method));
  const calls = callsIn(loop.body).filter(c => methods.has(c.method));
  if (calls.length !== queries.length) throw new NoRewrite('some of its calls have the same name as the query');

  const write = calls.length === 1 ? rewriteWrite(code, loop, calls[0], queries[0], item) : null;
  if (write) return check(write);

  const edits: Edit[] = [];
  const setup: string[] = [];
  const notes = new Set<string>();
  const used = new Set(identifiersIn(loop));
  const what: string[] = [];
  let risk: BatchEdit['risk'] = 'low';
  for (const call of calls) {
    const query = queries.find(q => q.method === call.method)!;
    const read = readOf(code, call, query, item);
    const { awaited, parent } = awaitOf(call);
    if (!awaited || parent.type === 'ExpressionStatement') throw new NoRewrite(`the result of ${call.method}() is not awaited in place`);
    if (call.path.some(n => /Function|ObjectMethod|ClassMethod/.test(n.type))) throw new NoRewrite(`${call.method}() runs in a function inside the loop`);
    if (call.path.some(n => /^(For|While|DoWhile)/.test(n.type))) throw new NoRewrite(`${call.method}() runs in another loop inside this one`);
    if (call.path.some(n => n.type === 'TryStatement')) throw new NoRewrite(`an error of ${call.method}() is caught for one item, and one query for all would fail for all`);
    if (touchedElsewhere(code, loop.body, call, read.receiver)) throw new NoRewrite(`the loop also calls ${read.receiver} in another way, so a row loaded before the loop could be out of date`);

    const base = lowerFirst(read.receiver.split('.').pop()!);
    const map = freeName(`${base}By${upperFirst(read.key.replace(/^_+/, ''))}`, used);
    // A key that the loop checks first may be missing for some items.
    const guarded = call.path.some(n => /^(If|Conditional|Logical|Switch)/.test(n.type)) || hasEarlierCheck(loop.body, call);
    const keys = `Array.from(${item.collection}${read.value === item.pattern ? '' : `, (${item.pattern}) => ${read.value}`})${guarded ? '.filter(key => key != null)' : ''}`;
    setup.push(`const ${map} = new Map((await ${read.query(keys)}).map(row => [${read.rowKey('row')}, row]));`);
    const plain = awaited.extra?.parenthesized || parent.type === 'VariableDeclarator' || (parent.type === 'AssignmentExpression' && parent.right === awaited);
    const lookup = `${map}.get(${read.mapKey(read.value)}) ?? null`;
    edits.push({ start: awaited.start, end: awaited.end, text: plain ? lookup : `(${lookup})` });
    what.push(`${call.method}() ran once for each item. Now one ${read.batchName} before the loop loads the rows, and the loop reads them from ${map}.`);
    read.notes.forEach(n => notes.add(n));
    if (read.risk === 'medium') risk = 'medium';
  }
  // Last, because the other reasons say more.
  const reads = new Set(calls.map(c => c.node));
  if (some(loop.body, n => n.type === 'YieldExpression' || n.type === 'ForOfStatement' && n.await || (n.type === 'AwaitExpression' && !reads.has(n.argument)))) {
    throw new NoRewrite('the loop also waits for other work, and a row loaded before it could be out of date by then');
  }
  if (new Set(setup).size !== setup.length) throw new NoRewrite('the same query runs twice in a round');
  notes.add('The rows are read once, before the loop. If something the loop calls changes them, keep the query inside.');
  notes.add('A database limits how many values one query can take. For lists of thousands, split the keys into chunks.');

  const body = edits.sort((a, b) => b.start - a.start).reduce((text, e) => text.slice(0, e.start) + e.text + text.slice(e.end), code);
  const eol = code.includes('\r\n') ? '\r\n' : '\n';
  const indent = closingIndent(code);
  return check({ code: [...setup, body].join(eol + indent), what: what.join('\n'), check: [...notes], risk });
}

/** The last check: what goes out has to parse. */
function check(edit: BatchEdit): BatchEdit {
  if (!parseStatements(edit.code)) throw new NoRewrite('the rewritten loop would not be valid code');
  return edit;
}

interface Item { pattern: string; names: Set<string>; collection: string; changing: Set<string> }

interface Read {
  receiver: string;
  /** The column. */
  key: string;
  /** The value of the item it is compared with. */
  value: string;
  query: (keys: string) => string;
  batchName: string;
  rowKey: (row: string) => string;
  mapKey: (value: string) => string;
  notes: string[];
  risk: 'low' | 'medium';
}

function readOf(code: string, call: Call, query: Query, item: Item): Read {
  const callee = call.node.callee;
  if (!isPath(callee.object)) throw new NoRewrite(`${call.method}() is built up in steps or called on something other than a model`);
  const receiver = src(code, callee.object);
  const args = call.node.arguments;
  const plain = { mapKey: (v: string) => v, risk: 'low' as const };

  if (call.method === 'findUnique' || (call.method === 'findFirst' && query.orm === 'Prisma')) {
    const options = objectOf(args, 1);
    const where = options && value(options, 'where');
    const allowed = new Set(['where', 'select', 'include']);
    if (!options || where?.type !== 'ObjectExpression' || !isSimpleObject(where) || !options.properties.every((p: any) => allowed.has(p.key.name))) {
      throw new NoRewrite(`the arguments of ${call.method}() are not a plain where`);
    }
    const keyed = where.properties.filter((p: any) => mentions(p.value, item.names));
    if (keyed.length !== 1) throw new NoRewrite(`${call.method}() does not look up one key of the item`);
    const key = keyed[0].key.name;
    if (!isItemPath(keyed[0].value, item)) throw new NoRewrite(`the key of ${call.method}() is not a plain value of the item`);
    // Two rows can have the same value in any other column, and findFirst picks one of them.
    if (call.method === 'findFirst' && key !== 'id') throw new NoRewrite('findFirst() picks one of several rows, and one query for all cannot do that');
    for (const p of options.properties) {
      const node = p.key.name === 'where' ? null : p.value;
      if (node && (mentions(node, item.names) || mentions(node, item.changing))) throw new NoRewrite(`the arguments of ${call.method}() differ from item to item`);
    }
    for (const p of where.properties) {
      if (p !== keyed[0] && (mentions(p.value, item.changing) || hasAwait(p.value))) throw new NoRewrite(`the arguments of ${call.method}() differ from item to item`);
    }
    const select = value(options, 'select');
    if (select && (select.type !== 'ObjectExpression' || !isSimpleObject(select))) throw new NoRewrite('the selected columns are not written out');
    const hasKey = select?.properties.some((p: any) => p.key.name === key && p.value.type === 'BooleanLiteral' && p.value.value);
    if (select && !hasKey && select.properties.some((p: any) => p.key.name === key)) throw new NoRewrite('the key is left out of the selected columns');
    const v = src(code, keyed[0].value);
    return {
      ...plain, receiver, key, value: v, batchName: 'findMany',
      query: keys => {
        const edits: Edit[] = [{ start: keyed[0].start, end: keyed[0].end, text: `${key}: { in: ${keys} }` }];
        if (select && !hasKey) edits.push({ start: select.start + 1, end: select.start + 1, text: ` ${key}: true,` });
        return `${receiver}.findMany(${apply(code, options, edits)})`;
      },
      rowKey: row => `${row}.${key}`,
      notes: key === 'id' ? [] : [`The Map compares ${key} exactly. If the database ignores case for it, a row can be missed.`],
    };
  }

  if (call.method === 'findById' && query.orm === 'Mongoose' && /^[A-Z]\w*$/.test(receiver)) {
    if (args.length !== 1 || !isItemPath(args[0], item)) throw new NoRewrite('findById() has more than the id of the item');
    const v = src(code, args[0]);
    return {
      ...plain, receiver, key: '_id', value: v, batchName: 'find',
      query: keys => `${receiver}.find({ _id: { $in: ${keys} } })`,
      rowKey: row => `String(${row}._id)`, mapKey: x => `String(${x})`,
      notes: ['Two items with the same id now share one document. Changes to it are seen by both.'],
    };
  }

  if (call.method === 'findByPk' && query.orm === 'Sequelize' && /^[A-Z]\w*$/.test(receiver)) {
    if (args.length !== 1 || !isItemPath(args[0], item)) throw new NoRewrite('findByPk() has more than the key of the item');
    const v = src(code, args[0]);
    return {
      ...plain, receiver, key: 'id', value: v, batchName: 'findAll', risk: 'medium',
      query: keys => `${receiver}.findAll({ where: { id: ${keys} } })`,
      rowKey: row => `String(${row}.id)`, mapKey: x => `String(${x})`,
      notes: [
        `This assumes that the primary key of ${receiver} is called id. Check the model.`,
        'Two items with the same key now share one instance. Changes to it are seen by both.',
      ],
    };
  }

  throw new NoRewrite(`${call.method}() has no batched form that can be read from this loop alone`);
}

/** A loop that does nothing but one Prisma write for each item. Null when the loop is anything else. */
function rewriteWrite(code: string, loop: any, call: Call, query: Query, item: Item): BatchEdit | null {
  if (query.orm !== 'Prisma' || !['create', 'delete', 'update'].includes(call.method)) return null;
  const receiver = src(code, call.node.callee.object);
  if (!isPath(call.node.callee.object) || !/\.\w+$/.test(receiver)) return null;
  const only = loop.body.type === 'BlockStatement' ? (loop.body.body.length === 1 ? loop.body.body[0] : null) : loop.body;
  if (only?.type !== 'ExpressionStatement' || only.expression.type !== 'AwaitExpression' || only.expression.argument !== call.node) {
    throw new NoRewrite(`the loop does more than ${call.method}(), and the order may matter`);
  }
  if (/\/[/*]/.test(code.slice(loop.body.start, only.start))) throw new NoRewrite('the loop has comments that the batched form would drop');
  const options = objectOf(call.node.arguments, 1);
  if (!options) throw new NoRewrite(`the arguments of ${call.method}() are not written out`);
  const keys = options.properties.map((p: any) => p.key.name).sort().join();
  const all = `Array.from(${item.collection}, (${item.pattern}) => `;

  if (call.method === 'create') {
    const data = value(options, 'data');
    if (keys !== 'data' || data.type !== 'ObjectExpression' || !isFlat(data) || hasAwait(data)) {
      throw new NoRewrite('createMany takes plain columns only, and this create may have related rows or a result');
    }
    return {
      code: `await ${receiver}.createMany({ data: ${all}(${src(code, data)})) });`,
      what: 'create() ran once for each item. Now one createMany inserts all rows.',
      check: [
        'All rows go in together: if one fails, none is inserted. Before, the rows ahead of it stayed.',
        'createMany takes columns only. It does not work if one of the values is a related record.',
      ], risk: 'medium',
    };
  }

  const where = value(options, 'where');
  if (where?.type !== 'ObjectExpression' || !isSimpleObject(where)) throw new NoRewrite(`the where of ${call.method}() is not written out`);
  const keyed = where.properties.filter((p: any) => mentions(p.value, item.names));
  if (keyed.length !== 1 || !isItemPath(keyed[0].value, item)) throw new NoRewrite(`${call.method}() does not look up one key of the item`);
  if (where.properties.some((p: any) => p !== keyed[0] && hasAwait(p.value))) throw new NoRewrite(`the where of ${call.method}() waits for something else`);
  const inKeys: Edit = { start: keyed[0].start, end: keyed[0].end, text: `${keyed[0].key.name}: { in: ${all}${src(code, keyed[0].value)}) }` };

  if (call.method === 'delete') {
    if (keys !== 'where') throw new NoRewrite('delete() returns columns that deleteMany does not');
    return {
      code: `await ${receiver}.deleteMany(${apply(code, options, [inKeys])});`,
      what: 'delete() ran once for each item. Now one deleteMany removes all rows.',
      check: ['delete() throws when a row is gone already, and deleteMany does not. Compare its count if that matters.'], risk: 'medium',
    };
  }
  const data = value(options, 'data');
  if (keys !== 'data,where' || data.type !== 'ObjectExpression' || !isFlat(data) || hasAwait(data)) throw new NoRewrite('updateMany takes plain columns only, and this update may have more');
  if (mentions(data, item.names)) throw new NoRewrite('each row gets its own values, and updateMany gives all rows the same');
  if (callsIn(data).length > 0 || hasPlainCall(data)) throw new NoRewrite('the new values are computed for each row');
  return {
    code: `await ${receiver}.updateMany(${apply(code, options, [inKeys])});`,
    what: 'update() ran once for each item with the same values. Now one updateMany sets them on all rows.',
    check: ['update() throws when a row does not exist, and updateMany does not. Compare its count if that matters.'], risk: 'medium',
  };
}

// ---------------------------------------------------------------------------
// Small helpers on the syntax tree
// ---------------------------------------------------------------------------

function parseStatements(code: string): any[] | null {
  for (const plugins of [['typescript', 'decorators-legacy'], ['typescript', 'jsx', 'decorators-legacy']]) {
    try {
      const ast = parse(code, {
        sourceType: 'module', plugins: plugins as any,
        allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, allowSuperOutsideMethod: true,
      });
      return ast.program.body;
    } catch { /* try the next one */ }
  }
  return null;
}

function src(code: string, node: any): string { return code.slice(node.start, node.end); }

function apply(code: string, node: any, edits: Edit[]): string {
  return [...edits].sort((a, b) => b.start - a.start)
    .reduce((text, e) => text.slice(0, e.start - node.start) + e.text + text.slice(e.end - node.start), src(code, node));
}

function childrenOf(node: any): any[] {
  const out: any[] = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'extra' || key.endsWith('Comments')) continue;
    const v = node[key];
    if (Array.isArray(v)) out.push(...v.filter(x => x && typeof x.type === 'string'));
    else if (v && typeof v.type === 'string') out.push(v);
  }
  return out;
}

function some(node: any, test: (n: any) => boolean): boolean {
  return test(node) || childrenOf(node).some(c => some(c, test));
}

const hasAwait = (node: any): boolean => some(node, n => n.type === 'AwaitExpression' || n.type === 'YieldExpression');
const hasPlainCall = (node: any): boolean =>
  some(node, n => n.type === 'CallExpression' || n.type === 'UpdateExpression' || (n.type === 'NewExpression' && n.callee.name !== 'Date'));

/** True when the expression reads one of the names. A property or key of that name does not count. */
function mentions(node: any, names: Set<string>): boolean {
  if (node.type === 'Identifier') return names.has(node.name);
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
    return mentions(node.object, names) || (node.computed && mentions(node.property, names));
  }
  if (node.type === 'ObjectProperty') return mentions(node.value, names) || (node.computed && mentions(node.key, names));
  return childrenOf(node).some(c => mentions(c, names));
}

function identifiersIn(node: any): string[] {
  const own = node.type === 'Identifier' || node.type === 'JSXIdentifier' ? [node.name] : [];
  return [...own, ...childrenOf(node).flatMap(identifiersIn)];
}

function boundNames(pattern: any): string[] {
  switch (pattern?.type) {
    case 'Identifier': return [pattern.name];
    case 'ObjectPattern': return pattern.properties.flatMap((p: any) => boundNames(p.type === 'RestElement' ? p.argument : p.value));
    case 'ArrayPattern': return pattern.elements.flatMap(boundNames);
    case 'AssignmentPattern': return boundNames(pattern.left);
    case 'RestElement': return boundNames(pattern.argument);
    default: return [];
  }
}

function changedIn(body: any): Set<string> {
  const names = new Set<string>();
  const walk = (n: any): void => {
    if (n.type === 'VariableDeclarator') boundNames(n.id).forEach(x => names.add(x));
    if (n.type === 'FunctionDeclaration' && n.id) names.add(n.id.name);
    if (n.type === 'AssignmentExpression') identifiersIn(n.left).slice(0, 1).concat(boundNames(n.left)).forEach(x => names.add(x));
    if (n.type === 'UpdateExpression') identifiersIn(n.argument).slice(0, 1).forEach(x => names.add(x));
    childrenOf(n).forEach(walk);
  };
  walk(body);
  return names;
}

interface Call { node: any; method: string; /** From the loop body down to the parent of the call. */ path: any[] }

function callsIn(root: any): Call[] {
  const calls: Call[] = [];
  const walk = (n: any, path: any[]): void => {
    const method = n.type === 'CallExpression' || n.type === 'OptionalCallExpression' ? n.callee?.property?.name : undefined;
    if (typeof method === 'string') calls.push({ node: n, method, path });
    childrenOf(n).forEach(c => walk(c, [...path, n]));
  };
  walk(root, []);
  return calls;
}

function awaitOf(call: Call): { awaited: any | null; parent: any } {
  const awaited = call.path[call.path.length - 1];
  return awaited?.type === 'AwaitExpression' ? { awaited, parent: call.path[call.path.length - 2] } : { awaited: null, parent: awaited };
}

/** `users`, `this.users`, `data.users`, or the entries, keys or values of one of those. */
function isPlainCollection(node: any): boolean {
  if (isPath(node)) return true;
  return node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.object.name === 'Object'
    && ['entries', 'keys', 'values'].includes(node.callee.property.name) && node.arguments.length === 1 && isPath(node.arguments[0]);
}

/** Names joined by dots. */
function isPath(node: any): boolean {
  if (node.type === 'Identifier' || node.type === 'ThisExpression') return true;
  return node.type === 'MemberExpression' && !node.computed && isPath(node.object);
}

/** A value of the item and nothing else: `item`, `item.user.id`, `item.id!`. */
function isItemPath(node: any, item: Item): boolean {
  let n = node;
  while (n.type === 'MemberExpression' || n.type === 'TSNonNullExpression' || n.type === 'TSAsExpression') {
    if (n.type === 'MemberExpression' && n.computed) return false;
    n = n.type === 'MemberExpression' ? n.object : n.expression;
  }
  // An item that the body assigns to is not the one the batch would see.
  return n.type === 'Identifier' && item.names.has(n.name) && !item.changing.has(n.name);
}

function objectOf(args: any[], count: number): any | null {
  return args.length === count && args[0].type === 'ObjectExpression' && isSimpleObject(args[0]) ? args[0] : null;
}

/** Only `name: value` pairs: no spread, no computed keys, no methods. */
function isSimpleObject(node: any): boolean {
  return node.properties.every((p: any) => p.type === 'ObjectProperty' && !p.computed && p.key.type === 'Identifier');
}

/** Plain columns: no value is itself an object or a list, which in Prisma can mean related rows. */
function isFlat(node: any): boolean {
  return isSimpleObject(node) && node.properties.every((p: any) => !some(p.value, n => n.type === 'ObjectExpression' || n.type === 'ArrayExpression'));
}

function value(object: any, name: string): any {
  return object.properties.find((p: any) => p.key.name === name)?.value;
}

/** True when the loop uses the same model for anything else. */
function touchedElsewhere(code: string, body: any, call: Call, receiver: string): boolean {
  const model = receiver.split('.').pop()!;
  return callsIn(body).some(c => c.node !== call.node && c.node.callee.object && isPath(c.node.callee.object)
    && src(code, c.node.callee.object).split('.').pop() === model);
}

/** True when an `if` stands before the query in the loop body. */
function hasEarlierCheck(body: any, call: Call): boolean {
  return some(body, n => n.type === 'IfStatement' && n.end <= call.node.start);
}

function freeName(wanted: string, used: Set<string>): string {
  let name = wanted;
  for (let i = 2; used.has(name); i++) name = `${wanted}${i}`;
  used.add(name);
  return name;
}

/** The indentation of the loop, which `codeBefore` does not include, read from its closing line. */
function closingIndent(code: string): string {
  const last = code.split(/\r?\n/).pop()!;
  return code.includes('\n') ? last.match(/^\s*/)![0] : '';
}

const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);
const upperFirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
