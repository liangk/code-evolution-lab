/**
 * Caching rules. The first version came from Study 11 (scanner.ts); rebuilt in the Caching story
 * (empirical-study/stories/11-caching, Stage 2).
 *
 *   caching/repeated-query : the same database read or GET request twice in one run of a function
 *
 * EXPERIMENTAL, runs with `--category caching`. On the 52 applications kept apart for scoring, 2 of its 13
 * findings were real. At least half was the condition, set beforehand, for a default scan. Most of the wrong
 * ones were tests; that is repaired, but not scored again.
 *
 * Removed, with what the story found in 51 applications:
 *   caching/repeated-expensive-call : 8,560 findings. It went by the name (`find` of an array, `query`) and
 *     compared only literals and plain names, so two different SQL statements were the same call. What was
 *     left when that is taken out was mostly `DROP INDEX` in generated migrations.
 *   caching/api-without-cache : 2,128 findings, 0 real in a sample of 40. Whether an older answer will do is
 *     not in the code.
 *
 * Not reported on purpose: the same `parseInt`, `new URL` or `JSON.parse` twice. That costs about a
 * microsecond or less, and looking the result up is not much cheaper.
 */

import traverse from '@babel/traverse';
import * as t from '@babel/types';
import type { RuleDefinition, DiagnosticIssue } from '../types';
import { classifyDatabaseCall, collectDbContext, flattenStringLiteral, isDefinitelyNotADatabaseCall, type DbContext } from './db-call-heuristics';

const JS_PATTERNS = ['*.js', '*.ts', '*.jsx', '*.tsx', '*.mjs', '*.mts', '*.cts'];

const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)([\w.-]*[-_.])?(tests?|specs?|e2e)([-_.][\w.-]*)?(/|$)`,
  String.raw`(^|/)(__tests__|__mocks__|__fixtures__|fixtures|mocks?|cypress|playwright|testing)(/|$)`,
  String.raw`[._-](tests?|spec|test-d|e2e|e2e-spec|cy|stories|story|bench)(\.\w+)*\.[cm]?[jt]sx?$`,
  String.raw`(^|/)(examples?|samples?|sandbox|playgrounds?|benchmarks?|demos?|docs?|website)(/|$)`,
  String.raw`(^|/)(scripts|bin)(/|$)`,
  String.raw`(^|/)(vendor|third_party|\.yarn)(/|$)|[.-]min\.[cm]?js$`,
  String.raw`(^|/)(migrations?|upgrades?|seeds?|seeders?)(/|$)|\.seed\.|(^|/)(migrate|migration|upgrade|seed)s?\.\w+$`,
].join('|'), 'i');

/** A test by what is in it: `a.clienttest.tsx`, `a.integration.ts` and `conformance.ts` do not say so by a name that everyone uses. */
const IS_TEST = /\b(describe|it|test)(\.(only|skip|each|concurrent)[^\n]{0,200}?)?\(\s*['"`]/;
const EXPECTS = /\b(expect|assert(\.\w+)?|should\.\w+)\s*\(/;
/** Asked again, these give another answer: a sequence, a lock, a clock. */
const NOT_THE_SAME = /(nextval|random|newid|\bnow)\(|forupdate|forshare|forkeyshare|skiplocked|advisory|Date\.now|newDate\(\)|(uuid(v\d)?|nanoid|cuid|randomBytes|randomUUID)\(/i;
const WRITES_SQL = /\b(insert\s+into|update\s+\S+\s+set|delete\s+from|merge\s+into|replace\s+into|truncate|drop|alter|create)\b/i;

/** Methods that read. `query`, `raw` and `execute` count when their text is a SELECT. */
const READ = /^(find|findOne|findFirst|findMany|findUnique|findBy|findAll|findAndCount|get|getOne|getMany|getRaw|getCount|count|exists|exist|aggregate|groupBy|distinct|first|pluck|all|list|load|lookup|select|selectFrom|executeTakeFirst|toArray|fetch|read)([A-Z_]\w*)?$/;
const NOT_READ = /(AndUpdate|AndDelete|AndReplace|AndRemove|OrCreate|OrInsert|OrUpdate|OrBuild)$/;
const HTTP_CLIENT = /^(axios|got|ky|superagent|needle|\$http|http|httpClient|\$axios)$/;
/** An awaited call with a name like this leaves the data alone. Anything else between the two may change it. */
const HARMLESS = /^(Boolean|Number|String|BigInt|find|get|fetch|load|list|count|exists?|aggregate|groupBy|distinct|first|pluck|all|allSettled|lookup|select|read|is|has|can|check|validate|verify|assert|ensureHas|must|require|authorize|authorise|parse|format|build|compute|calculate|resolve|decode|decrypt|encrypt|hash|compare|sign|render|serialize|serialise|json|text|toArray|then|catch|map|filter|includes|query|raw|t|translate|throwIf|throwUnless|info|debug|warn|error|log)([A-Z_]\w*)?$/;
/** `validateAndSave`, `getOrCreate`: a harmless start, and a write after it. */
const ALSO_WRITES = /[a-z](Run|Save|Update|Create|Delete|Remove|Insert|Execute|Write|Migrat|Sync|Apply|Recompute|Refresh|Reset|Upsert)/;
const CHANGES = /^(create|update|save|insert|delete|remove|destroy|upsert|set|add|push|pop|shift|unshift|splice|sort|reverse|increment|decrement|patch|put|post|write|clear|reset|refresh|reload|invalidate|commit|flush|merge|assign|sleep|wait|delay|setTimeout|lock|acquire)([A-Z_]\w*)?$/;

/** userDAL.findSteps(...), folderDB.getInfo(...), and any awaited x.findOneByName(...): more than db-call-heuristics takes for a query, because here it has to be there twice. */
const DATA_HANDLE = /(DAL|Dal|DAO|Dao|DB|Db|Repository|Repo)$/;
const FINDER = /^find(One|All|Many|First|Last|Unique|By)([A-Z]\w*)?$/;

interface Read { path: any; key: string; what: 'query' | 'request'; label: string }

const text = (code: string, n: any): string => code.slice(n.start, n.end).replace(/\/\*[\s\S]*?\*\/|(?<![:'"`\w])\/\/[^\n]*/g, '').replace(/\s+/g, '').replace(/,(?=[)\]}])/g, '');
const short = (s: string, n = 60): string => { const one = s.replace(/\s+/g, ' ').trim(); return one.length > n ? `${one.slice(0, n - 3)}...` : one; };
const methodOf = (call: any): string => {
  const c = call?.callee;
  return c?.type === 'Identifier' ? c.name : (c?.type === 'MemberExpression' || c?.type === 'OptionalMemberExpression') && !c.computed ? c.property?.name ?? '' : '';
};
const looksMinified = (content: string): boolean => content.split('\n', 2000).some((line) => line.length > 2000);

/** The end of a chain that starts here: `db.select().from(a)` for `db.select()`. `.then()` and `.catch()` are not part of it. */
function wholeChain(path: any): any {
  let p = path;
  while (p.parentPath && (p.parentPath.isMemberExpression() || p.parentPath.isOptionalMemberExpression()) && p.key === 'object') {
    const call = p.parentPath.parentPath;
    if (!call || !(call.isCallExpression() || call.isOptionalCallExpression()) || p.parentPath.key !== 'callee') break;
    if (['then', 'catch', 'finally'].includes(p.parentPath.node.property?.name)) break;
    p = call;
  }
  return p;
}

/** Somebody waits for the result here: await, return, `.then()`, or an element of Promise.all([...]). */
function isRun(path: any): boolean {
  let p = path;
  while (p.parentPath && (p.parentPath.isTSNonNullExpression() || p.parentPath.isTSAsExpression() || p.parentPath.isParenthesizedExpression())) p = p.parentPath;
  const up = p.parentPath;
  if (!up) return false;
  if (up.isAwaitExpression() || up.isReturnStatement()) return true;
  if (up.isArrowFunctionExpression() && p.key === 'body') return true;
  if ((up.isMemberExpression() || up.isOptionalMemberExpression()) && ['then', 'catch', 'finally'].includes(up.node.property?.name)) return true;
  if (up.isArrayExpression()) { const call = up.parentPath; return !!call?.isCallExpression() && /^(all|allSettled)$/.test(methodOf(call.node)); }
  return false;
}

function readOf(path: any, code: string, ctx: DbContext): Read | null {
  const node = path.node;
  const method = methodOf(node);
  if (!method) return null;
  const callee = node.callee;
  if (callee.type === 'Identifier') {
    if (method !== 'fetch' && method !== '$fetch') return null;
    const options = node.arguments[1];
    if (options && !(t.isObjectExpression(options) && !/\bmethod\b(?!\s*:\s*['"](GET|HEAD)['"])|\.\.\./.test(code.slice(options.start as number, options.end as number)))) return null;
    return node.arguments.length && isRun(path) ? { path, key: text(code, node), what: 'request', label: short(code.slice(node.start, node.end)) } : null;
  }
  if (t.isIdentifier(callee.object) && HTTP_CLIENT.test(callee.object.name)) {
    return /^(get|head)$/.test(method) && node.arguments.length && isRun(path) ? { path, key: text(code, node), what: 'request', label: short(code.slice(node.start, node.end)) } : null;
  }
  const end = wholeChain(path);
  if (end !== path || !isRun(path)) return null;   // looked at again as the end of its chain
  const chain: string[] = [];
  for (let c: any = node; c?.type === 'CallExpression' || c?.type === 'OptionalCallExpression'; c = c.callee?.object) { const m = methodOf(c); if (!m) break; chain.push(m); }
  if (chain.some((m) => NOT_READ.test(m) || CHANGES.test(m) && !/^(set|sort)$/.test(m))) return null;
  const sql = ['query', 'raw', 'execute', 'exec', '$queryRaw'].includes(method) ? flattenStringLiteral(node.arguments[0]) : '';
  if (sql ? !/^\s*(select|with)\b/i.test(sql) : !chain.some((m) => READ.test(m))) return null;
  for (let c: any = node; c?.type === 'CallExpression' || c?.type === 'OptionalCallExpression'; c = c.callee?.object) {
    const m = methodOf(c);
    if (isDefinitelyNotADatabaseCall(c, m, ctx)) return null;
    const on = c.callee?.object;
    const receiver = on?.type === 'Identifier' ? on.name : on?.type === 'MemberExpression' && !on.computed ? on.property?.name : '';
    if (classifyDatabaseCall(c, m, ctx, true) || (receiver && (DATA_HANDLE.test(receiver) || FINDER.test(m)))) return { path, key: text(code, node), what: 'query', label: short(code.slice(node.start, node.end)) };
  }
  return null;
}

const EXITS = new Set(['ReturnStatement', 'ThrowStatement', 'ContinueStatement']);
function endsRun(statements: any[]): boolean { return statements.length > 0 && EXITS.has(statements[statements.length - 1].type); }

/** `b` can run after `a` in one run of the function. `a` stands first in the text. */
function onOnePath(a: any, b: any): boolean {
  const above = (p: any): any[] => { const l = []; for (let q = p; q; q = q.parentPath) l.push(q); return l; };
  const A = above(a), B = above(b);
  const nodes = new Set(A.map((q) => q.node));
  const bi = B.findIndex((q) => nodes.has(q.node));
  const meet = B[bi];
  const ai = A.findIndex((q) => q.node === meet.node);
  const ca = A[ai - 1], cb = B[bi - 1];
  if (!ca || !cb) return false;
  if ((meet.isIfStatement() || meet.isConditionalExpression()) && ca.key !== 'test') return false;
  if (meet.isLogicalExpression() && meet.node.operator !== '&&') return false;
  if (meet.isSwitchStatement() && ca.key !== 'discriminant') return false;
  if (meet.isTryStatement() && (cb.key === 'handler' || ca.key === 'handler')) return false;
  // Everything from `a` up to the meeting point: a block that leaves at its end, or a catch
  for (const q of A.slice(0, ai)) {
    if (EXITS.has(q.node.type)) return false;
    if (q.isCatchClause()) return false;
    if (q.isBlockStatement() && endsRun(q.node.body)) return false;
    if (q.isSwitchCase() && endsRun(q.node.consequent)) return false;
  }
  for (const q of B.slice(0, bi)) if (q.isCatchClause()) return false;
  // `if (x === 1) { a } if (x === 2) { b }`: two values of one name
  const tests = (l: any[], i: number, key: string): any[] => l.slice(0, i).filter((q) => (q.parentPath?.isIfStatement() || q.parentPath?.isConditionalExpression()) && q.key === key).map((q) => q.parentPath.node.test);
  for (const x of tests(A, ai, 'consequent')) for (const y of tests(B, bi, 'consequent')) if (exclusive(x, y)) return false;
  // `kind === 'to' ? a : b` and `kind === 'from' ? a : b`: the two are meant to swap
  for (const x of tests(A, ai, 'alternate')) for (const y of tests(B, bi, 'alternate')) if (exclusive(x, y)) return false;
  return true;
}
/** Names that a block, loop, catch or function makes for itself. */
function declares(n: any): string[] {
  const names: string[] = [];
  const pattern = (x: any): void => {
    if (!x) return;
    if (x.type === 'Identifier') names.push(x.name);
    else if (x.type === 'ObjectPattern') x.properties.forEach((q: any) => pattern(q.value ?? q.argument));
    else if (x.type === 'ArrayPattern') x.elements.forEach(pattern);
    else if (x.type === 'AssignmentPattern') pattern(x.left);
    else if (x.type === 'RestElement') pattern(x.argument);
  };
  const statement = (x: any): void => {
    if (x?.type === 'VariableDeclaration') x.declarations.forEach((d: any) => pattern(d.id));
    else if (x?.type === 'FunctionDeclaration' || x?.type === 'ClassDeclaration') pattern(x.id);
  };
  if (n.type === 'BlockStatement') n.body.forEach(statement);
  else if (n.type === 'SwitchStatement') n.cases.forEach((c: any) => c.consequent.forEach(statement));
  else if (n.type === 'ForOfStatement' || n.type === 'ForInStatement') statement(n.left);
  else if (n.type === 'ForStatement') statement(n.init);
  else if (n.type === 'CatchClause') pattern(n.param);
  return names;
}
/** A name in the call stands for another variable in one of the two places: `const { id } = a` in one block, `const { id } = b` in the other. */
function otherVariable(a: any, b: any, names: Set<string>): boolean {
  const above = (p: any): any[] => { const l = []; for (let q = p.parentPath; q; q = q.parentPath) l.push(q.node); return l; };
  const A = above(a), B = above(b);
  const both = new Set(A.filter((n) => B.includes(n)));
  return [...A, ...B].some((n) => !both.has(n) && declares(n).some((x) => names.has(x)));
}

/** `kind === 'a'` and `kind === 'b'`, or `x` and `!x`. */
function exclusive(x: any, y: any): boolean {
  const eq = (n: any): [string, string] | null => (n?.type === 'BinaryExpression' && n.operator === '===' || n?.operator === '==') && n.left && n.right ? [JSON.stringify(shape(n.left)), JSON.stringify(shape(n.right))] : null;
  const a = eq(x), b = eq(y);
  if (a && b) return a[0] === b[0] && a[1] !== b[1];
  const not = (n: any): any => (n?.type === 'UnaryExpression' && n.operator === '!' ? n.argument : null);
  const same = (m: any, n: any): boolean => !!m && !!n && JSON.stringify(shape(m)) === JSON.stringify(shape(n));
  return same(not(x), y) || same(x, not(y));
}
function shape(n: any): any {
  if (Array.isArray(n)) return n.map(shape);
  if (!n || typeof n !== 'object') return n;
  const o: any = {};
  for (const k of Object.keys(n)) if (!['start', 'end', 'loc', 'extra', 'range', 'leadingComments', 'trailingComments', 'innerComments'].includes(k)) o[k] = shape(n[k]);
  return o;
}

/** Every variable named in `n`: not the `b` of `a.b`, nor the key of `{ key: value }`. */
function collectNames(n: any, into: Set<string>): void {
  if (!n || typeof n !== 'object') return;
  if (Array.isArray(n)) { n.forEach((x) => collectNames(x, into)); return; }
  if (n.type === 'Identifier') { into.add(n.name); return; }
  for (const k of Object.keys(n)) {
    if (['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments'].includes(k)) continue;
    if (!n.computed && (k === 'property' || (k === 'key' && !n.shorthand))) continue;
    collectNames(n[k], into);
  }
}
const memberPath = (n: any): string => (n.type === 'Identifier' ? n.name : n.type === 'ThisExpression' ? 'this' : n.type === 'MemberExpression' && !n.computed ? `${memberPath(n.object)}.${n.property.name}` : '?');

/** Something between the two that can change the answer: a write, a wait, or a new value for a name in the call. */
function changedBetween(fn: any, a: Read, b: Read, content: string): boolean {
  const from = a.path.node.end as number, to = b.path.node.start as number;
  const names = new Set<string>();
  collectNames(b.path.node, names);
  if (otherVariable(a.path, b.path, names)) return true;
  const key = b.key;
  let changed = false;
  // A loop around the second one only: what stands after it also runs before it, on the next pass
  const loops: any[] = [];
  for (let q = b.path; q && q.node !== fn.node; q = q.parentPath) if (/^(For|While|DoWhile)/.test(q.node.type) && !(q.node.start <= a.path.node.start && q.node.end >= a.path.node.end)) loops.push(q.node);
  const between = (n: any): boolean => (n.start >= from && n.end <= to) || loops.some((l) => n.start >= l.start && n.end <= l.end && !(n.start <= b.path.node.start && n.end >= b.path.node.end) && n !== b.path.node);
  // `if (!version) { ... second ... }`, where the first one's branch gives `version` its value
  const asked = new Set<string>();
  const askedMembers: string[] = [];
  for (let q = b.path; q.parentPath && q.node !== fn.node; q = q.parentPath) if (q.parentPath.isIfStatement() && q.key === 'consequent') {
    collectNames(q.parentPath.node.test, asked);
    askedMembers.push(text(content, q.parentPath.node.test));
  }
  // The first one is itself what gives that value: `if (a) { x.y = await read() } if (x.y == null) { ... }`
  const target = a.path.findParent((p: any) => p.isAssignmentExpression() || p.isStatement());
  if (target?.isAssignmentExpression() && target.node.left.type === 'MemberExpression' && askedMembers.some((m) => m.includes(text(content, target.node.left)))) return true;
  if (target?.isAssignmentExpression() && target.node.left.type === 'Identifier' && asked.has(target.node.left.name)) return true;
  fn.traverse({
    noScope: true,
    AssignmentExpression(p: any) {
      if (!between(p.node)) return;
      let l = p.node.left;
      if (l.type === 'ObjectPattern' || l.type === 'ArrayPattern') { changed = true; p.stop(); return; }
      if (l.type === 'MemberExpression') {
        // this.id = ..., options.where = ...: only if the call uses it, or the object as a whole
        const path = l.computed ? '' : `${memberPath(l)}`;
        let root = l; while (root.type === 'MemberExpression') root = root.object;
        const whole = root.type === 'Identifier' && names.has(root.name) && !new RegExp(`\\b${root.name.replace(/\$/g, '\\$')}\\.`).test(key);
        if (whole || (path && (key.includes(path) || askedMembers.some((m) => m.includes(path))))) { changed = true; p.stop(); }
        return;
      }
      if (l.type === 'Identifier' && (names.has(l.name) || asked.has(l.name))) { changed = true; p.stop(); }
    },
    UpdateExpression(p: any) { if (between(p.node) && t.isIdentifier(p.node.argument) && names.has(p.node.argument.name)) { changed = true; p.stop(); } },
    'CallExpression|OptionalCallExpression'(p: any) {
      if (!between(p.node)) return;
      const m = methodOf(p.node);
      // `if (!a) return res.send(404)`: whoever goes there does not come to the second one
      if (p.findParent((q: any) => (q.isReturnStatement() || q.isThrowStatement()) && q.getFunctionParent()?.node === fn.node)) return;
      const awaited = isRun(p);   // also in Promise.all([...])
      // Asked again after a lock, on purpose
      const call = content.slice(p.node.start, Math.min(p.node.end, p.node.start + 400));
      if (/lock/i.test(call.slice(0, 200)) || (awaited && WRITES_SQL.test(call))) { changed = true; p.stop(); return; }
      if (awaited ? !HARMLESS.test(m) || ALSO_WRITES.test(m) : CHANGES.test(m)) {
        // list.push(x), map.set(k, v) on something the call does not use
        const on = p.node.callee.object;
        if (!awaited && t.isIdentifier(on) && !names.has(on.name)) return;
        changed = true; p.stop();
      }
    },
    'ForAwaitStatement|YieldExpression'(p: any) { if (between(p.node)) { changed = true; p.stop(); } },
  });
  return changed;
}

function detectRepeated(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast || !/\bawait\b|\.then\(/.test(content) || NOT_PRODUCT_PATH.test(filePath.replace(/\\/g, '/')) || looksMinified(content) || (IS_TEST.test(content) && EXPECTS.test(content))) return [];
  const issues: DiagnosticIssue[] = [];
  try {
    const ctx = collectDbContext(ast);
    const byFunction = new Map<any, { fn: any; reads: Map<string, Read[]> }>();
    traverse(ast, {
      noScope: true,
      'CallExpression|OptionalCallExpression'(path: any) {
        const read = readOf(path, content, ctx);
        if (!read || NOT_THE_SAME.test(read.key)) return;
        const fn = path.getFunctionParent();
        if (!fn) return;
        let g = byFunction.get(fn.node);
        if (!g) byFunction.set(fn.node, g = { fn, reads: new Map() });
        const list = g.reads.get(read.key);
        if (list) list.push(read); else g.reads.set(read.key, [read]);
      },
    } as any);
    for (const { fn, reads } of byFunction.values()) {
      for (const list of reads.values()) {
        for (let i = 1; i < list.length; i++) {
          const first = list.slice(0, i).reverse().find((a) => onOnePath(a.path, list[i].path) && !changedBetween(fn, a, list[i], content));
          if (!first) continue;
          issues.push(issue(filePath, content, first, list[i]));
          break;
        }
      }
    }
  } catch {
    // A tree that Babel cannot walk: no findings
  }
  return issues;
}

function issue(file: string, content: string, first: Read, second: Read): DiagnosticIssue {
  const loc = second.path.node.loc.start;
  const at = first.path.node.loc.start.line;
  const thing = second.what === 'query' ? 'query' : 'request';
  return {
    id: '', rule: 'caching/repeated-query', category: 'caching', severity: 'medium',
    file, line: loc.line, column: loc.column,
    title: `The same ${thing} is sent twice: ${second.label}`,
    description:
      `Line ${at} already asks for this, in the same function and with the same arguments, and nothing between the two lines seems to change the answer. ` +
      `So one run of this function waits for two round trips where one would do.`,
    snippet: (content.split('\n')[loc.line - 1] ?? '').trim().slice(0, 120),
    recommendation:
      `Keep the result of line ${at} in a variable and use it here. If it is asked again on purpose, for example to see what another request changed in the meantime, leave it and say so in a comment.`,
    studyReference: 'Study 11, Caching story',
    confidence: 0.6,
  };
}

export const cachingRules: RuleDefinition[] = [
  {
    id: 'caching/repeated-query', name: 'Repeated Query', category: 'caching', severity: 'medium',
    filePatterns: JS_PATTERNS, needsAst: true, experimental: true, detect: detectRepeated,
  },
];
