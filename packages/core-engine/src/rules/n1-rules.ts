/**
 * N+1 query rule — ported from the study detector in
 * `backend/src/detectors/n1-query-detector.ts`.
 *
 * Detects 1 anti-pattern using Babel AST traversal:
 *   n1/query-in-loop — ORM/DB call made once per loop iteration instead of a batched query
 *
 * The naive version of this rule (any method name from a flat list, called
 * inside any loop) produced a 60.3% false-positive rate on three real
 * codebases and 88.6% across twenty more: `Map.get()`, `Array.find(cb)` and
 * `Promise.all()` were all being reported as database queries, while every
 * write-side N+1 — one `update`/`upsert`/`create` per item — was invisible
 * because the method list held only readers.
 *
 * Seven rounds of fixes against that corpus produced the structure below. The
 * half that answers "is this a database call at all" now lives in
 * `db-call-heuristics.ts`, shared with any other rule that needs it. What is
 * left here is the half about loops:
 *
 *   - A query in a nested loop belongs to the innermost loop that contains it,
 *     so one N+1 is not reported once per enclosing loop.
 *   - Retry and polling loops are skipped — their iterations are attempts at
 *     one operation, not items in a collection.
 *   - Pagination loops are skipped — one query per page of rows is the fix,
 *     not the bug.
 *   - Loops over pre-chunked batches are skipped, and so is a query whose
 *     filter consumes the whole iterated item (`where: { id: { in: batch } }`).
 *   - Bulk flushes (a write whose payload is a buffered array) are skipped.
 *   - Fallback chains that return on the first success are skipped.
 *   - Drivers that stage writes and commit once (Firestore, DynamoDB) are
 *     skipped for transaction/batch receivers.
 *
 * Stage 2 asked a second question, whether the finding is worth changing. A default scan leaves these out, and
 * `--category n1` still has them (`experimental` on the issue):
 *
 *   - Migrations, seeds, scripts, tests and developer tools (`NOT_PRODUCT_PATH`).
 *   - Loops over a list that is written out in the code: the rounds are as many as the source says.
 *   - `while` loops, which mostly follow a chain: the next query needs the answer to the last one.
 *   - Queries that already take a list, one per block of rows (`createMany`, `$in: ids`).
 *   - Rounds that do slow work of their own (an HTTP request, a file, a queue) and record the result.
 *
 * Browser stores (IndexedDB, Minimongo) and builders that send nothing (`sql.raw()`) are not queries, and are not reported.
 *
 * Changing any list or veto here — or in the shared module — changes published
 * study results. The reduced corpus cases are in
 * `__tests__/n1-rules.test.ts`; keep them in sync with the study repository.
 */

import traverse from '@babel/traverse';
import type { RuleDefinition, DiagnosticIssue, Severity } from '../types';
import {
  AMBIGUOUS_DB_METHODS,
  DISTINCTIVE_DB_METHODS,
  classifyDatabaseCall,
  collectDbContext,
  isDefinitelyNotADatabaseCall,
  rootIdentifierName,
  type DbContext,
} from './db-call-heuristics';

const JS_PATTERNS = ['*.js', '*.ts', '*.jsx', '*.tsx', '*.mjs'];

const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)(tests?|__tests__|specs?|__mocks__|__fixtures__|fixtures|mocks?|cypress|playwright|e2e|integration-tests|test-?utils?|testing)(/|$)`,
  String.raw`\.(test|spec|e2e-spec|stories|integration)\.\w+$|(^|/)(__integration__|__e2e__)/`,
  String.raw`(^|/)reset-db\.\w+$|(^|/)test[-_][\w-]*\.\w+$`,
  String.raw`(^|/)([\w-]*migrations?|alterations|upgrades?|upgrade-[^/]*|seeds?|seeders?)(/|$)`,
  String.raw`[.-]seeds?\.\w+$|(^|/)(migrate|migration|upgrade|seed)[-\w]*\.\w+$`,
  String.raw`(^|/)(scripts?|\.scripts|bin|tools?|debug|codemods?|benchmarks?|examples?|samples?|demos?|playground|references|vendor)(/|$)`,
].join('|'), 'i');

const BROWSER_FILE = /(^|\/)(client|frontend|browser|components)\/.*\.[jt]sx?$/i;

/** Rounds that wait for one of these are not waiting for the query. */
const ITEM_WORK = /^(fetch|axios|got|request|sleep|delay|setTimeout|upload\w*|download\w*|enqueue\w*|publish\w*|send\w*|dispatch\w*|trigger\w*|emit\w*|putObject|readFile|writeFile|unlink|rename|copyFile|mkdir|rm|stream\w*|generate(Text|Object)\w*|invoke|render\w*|compress\w*|resize\w*|transcode\w*|sync[A-Z]\w*|process[A-Z]\w*|run[A-Z]\w*|import[A-Z]\w*|export[A-Z]\w*)$/;

/** Queries that take a list of rows or keys: one of them per round is a block, not a row. */
const LIST_METHODS = new Set(['createMany', 'bulkCreate', 'insertMany', 'bulkWrite', 'aggregate', 'groupBy']);

/** Helpers that split a collection into fixed-size batches. */
const BATCH_PRODUCERS = /^(chunk|chunked|chunks|batch|batched|batches|partition|paginate|splitIntoChunks|toChunks)$/i;

const STAGED_WRITE_DRIVER =
  /(firebase|firestore|@google-cloud\/firestore|dynamodb|@aws-sdk\/lib-dynamodb)/i;

type LoopKind = 'for-of' | 'for' | 'for-in' | 'while' | 'forEach';

interface LoopInfo {
  kind: LoopKind;
  start: number;
  end: number;
  line: number;
  column: number;
  /** Ranges that actually run once per iteration. */
  scanRanges: Array<[number, number]>;
  itemName: string | null;
  isBatch: boolean;
  /** The items are written out in the code. */
  fixedList: boolean;
  /** Each round waits for slow work on its item. */
  itemWork: boolean;
}

interface CandidateCall {
  node: any;
  method: string;
  start: number;
  end: number;
  promiseContext: boolean;
  /** Awaited, returned, or an item of a list of promises. */
  waitedFor: boolean;
  fallbackChainExit: boolean;
}

interface FileFacts extends DbContext {
  /** Names holding pre-chunked batches, from chunk()/batched()/... */
  batchVars: Set<string>;
  /** Names of lists written out in this file: `const TABLES = ['a', 'b']`. */
  literalLists: Set<string>;
  /** The file runs in a browser, where a query goes to a local store or a hosted API. */
  isBrowserFile: boolean;
  /** True when the file uses a driver that stages writes and commits once. */
  hasStagedWriteDriver: boolean;
}

// ---------------------------------------------------------------------------
// Small AST helpers
// ---------------------------------------------------------------------------

function snippetAt(code: string, line: number): string {
  return (code.split('\n')[line - 1] ?? '').trim().slice(0, 120);
}

function hasRange(node: any): boolean {
  return typeof node?.start === 'number' && typeof node?.end === 'number';
}

/** True when any identifier inside `node` matches `pattern`. */
function mentionsIdentifier(node: any, pattern: RegExp): boolean {
  if (!node) return false;
  let found = false;
  const walk = (current: any, depth: number): void => {
    if (!current || typeof current !== 'object' || found || depth > 8) return;
    if (current.type === 'Identifier' && pattern.test(current.name)) { found = true; return; }
    for (const key of Object.keys(current)) {
      if (key === 'loc' || key.endsWith('Comments')) continue;
      const value = current[key];
      if (Array.isArray(value)) value.forEach(v => walk(v, depth + 1));
      else if (value && typeof value.type === 'string') walk(value, depth + 1);
    }
  };
  walk(node, 0);
  return found;
}

function containsPaginationArguments(node: any): boolean {
  const pagingKeys = new Set(['skip', 'take', 'offset', 'limit', 'cursor', 'lastId', 'after']);
  let found = false;
  const walk = (current: any, depth: number): void => {
    if (!current || typeof current !== 'object' || found || depth > 14) return;
    if (current.type === 'ObjectProperty' && current.key?.type === 'Identifier' && pagingKeys.has(current.key.name)) {
      found = true;
      return;
    }
    for (const key of Object.keys(current)) {
      if (key === 'loc' || key.endsWith('Comments')) continue;
      const value = current[key];
      if (Array.isArray(value)) value.forEach(v => walk(v, depth + 1));
      else if (value && typeof value.type === 'string') walk(value, depth + 1);
    }
  };
  walk(node, 0);
  return found;
}

// ---------------------------------------------------------------------------
// Pass A — file-level facts
// ---------------------------------------------------------------------------

function collectFileFacts(ast: any): FileFacts {
  const batchVars = new Set<string>();
  const literalLists = new Set<string>();
  const pushedTo = new Set<string>();
  let hasStagedWriteDriver = false;

  traverse(ast, {
    noScope: true,

    ImportDeclaration(path: any) {
      if (STAGED_WRITE_DRIVER.test(path.node.source?.value ?? '')) hasStagedWriteDriver = true;
    },

    // A list that starts empty or short and is filled later is not written out.
    CallExpression(path: any) {
      const callee = path.node.callee;
      if (['push', 'unshift', 'splice'].includes(callee?.property?.name) && callee.object?.type === 'Identifier') pushedTo.add(callee.object.name);
    },

    VariableDeclarator(path: any) {
      const id = path.node.id;
      let init = path.node.init;
      if (id?.type === 'Identifier' && isWrittenOut(init, literalLists)) literalLists.add(id.name);
      if (init?.type === 'AwaitExpression') init = init.argument;
      if (init?.type !== 'CallExpression') return;

      const fn = init.callee?.name || init.callee?.property?.name;
      if (id?.type === 'Identifier' && fn && BATCH_PRODUCERS.test(fn)) {
        batchVars.add(id.name);
      }

      if (init.callee?.name === 'require') {
        const arg = init.arguments?.[0];
        if (arg?.type === 'StringLiteral' && STAGED_WRITE_DRIVER.test(arg.value)) {
          hasStagedWriteDriver = true;
        }
      }
    },
  });

  pushedTo.forEach(name => literalLists.delete(name));
  return { ...collectDbContext(ast), batchVars, literalLists, hasStagedWriteDriver, isBrowserFile: false };
}

/** `['a', 'b']`, `[{ ... }]`, `[...] as const`, `Object.keys(SOME_ENUM)`, or the name of one. A spread can hold anything. */
function isWrittenOut(node: any, known: Set<string>): boolean {
  while (node?.type?.startsWith('TS') && node.expression) node = node.expression;
  if (node?.type === 'Identifier') return known.has(node.name) || /^[A-Z][A-Z0-9_]+$/.test(node.name);
  if (node?.type === 'ArrayExpression') return node.elements.length > 0 && node.elements.every((e: any) => e && e.type !== 'SpreadElement');
  if (node?.type === 'CallExpression' && node.callee?.object?.name === 'Object') {
    const arg = node.arguments?.[0];
    return arg?.type === 'Identifier' && /^[A-Z]/.test(arg.name);
  }
  return false;
}

/** True when a round awaits work that takes longer than a query: `await fetch(item.url)`. */
function waitsForItemWork(body: any): boolean {
  let found = false;
  const walk = (node: any, awaited: boolean): void => {
    if (!node || typeof node !== 'object' || found) return;
    if (node.type === 'CallExpression') {
      const name = node.callee?.property?.name ?? node.callee?.name;
      if (awaited && typeof name === 'string' && ITEM_WORK.test(name)) { found = true; return; }
      if (awaited && ['axios', 'got', 'fs', 'fsPromises', 's3', 'stripe'].includes(rootIdentifierName(node.callee?.object) ?? '')) { found = true; return; }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key.endsWith('Comments')) continue;
      const value = node[key];
      const now = node.type === 'AwaitExpression' || node.type === 'ReturnStatement' || (awaited && node.type !== 'BlockStatement' && !/Function/.test(node.type) && key !== 'arguments');
      if (Array.isArray(value)) value.forEach(v => walk(v, now));
      else if (value && typeof value.type === 'string') walk(value, now);
    }
  };
  walk(body, false);
  return found;
}

// ---------------------------------------------------------------------------
// Pass B — loops
// ---------------------------------------------------------------------------

function iterationVariable(node: any, kind: LoopKind): string | null {
  if (kind === 'forEach') {
    const callback = (node.arguments ?? []).find(
      (a: any) => a?.type === 'ArrowFunctionExpression' || a?.type === 'FunctionExpression'
    );
    const first = callback?.params?.[0];
    return first?.type === 'Identifier' ? first.name : null;
  }
  const left = node.left;
  if (left?.type === 'VariableDeclaration') {
    const id = left.declarations?.[0]?.id;
    return id?.type === 'Identifier' ? id.name : null;
  }
  if (left?.type === 'Identifier') return left.name;
  return null;
}

/**
 * The parts of a loop that run once per iteration. Deliberately excludes the
 * expression being iterated: in `(await Model.findAll()).map(...)` the query
 * produces the collection, it does not run per item.
 */
function scanNodesOf(node: any, kind: LoopKind): any[] {
  if (kind === 'forEach') {
    return (node.arguments ?? []).filter(
      (arg: any) => arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression'
    );
  }
  return node.body ? [node.body] : [];
}

/**
 * Loops that walk pre-chunked batches, paginate, retry, or poll are the cure
 * for N+1 rather than a case of it. Reporting them would mean telling people
 * to undo the optimisation they already made.
 */
function isBatchLoop(node: any, kind: LoopKind, batchVars: Set<string>): boolean {
  const iterable = kind === 'forEach' ? node.callee?.object : node.right;

  if (iterable) {
    if (iterable.type === 'Identifier' && batchVars.has(iterable.name)) return true;
    if (iterable.type === 'CallExpression') {
      const fnName = iterable.callee?.name || iterable.callee?.property?.name;
      if (fnName && BATCH_PRODUCERS.test(fnName)) return true;
    }
  }

  if ((kind === 'while' || kind === 'for') && containsPaginationArguments(node)) return true;

  // for (let i = 0; i < ids.length; i += PAGE_SIZE) — fixed-size windows.
  if (kind === 'for' && node.update?.type === 'AssignmentExpression' && node.update.operator === '+=') {
    const step = node.update.right;
    const isSingleStep = step?.type === 'NumericLiteral' && step.value === 1;
    if (!isSingleStep) return true;
  }

  // for (;;) / while (true): retry or polling, no collection being walked.
  if (kind === 'for' && !node.init && !node.test) return true;
  if (kind === 'while' && node.test?.type === 'BooleanLiteral' && node.test.value === true) return true;

  // Bounded retry loops — iterations are attempts at one operation.
  if (kind === 'while' || kind === 'for') {
    const RETRY_NAME = /retr(y|ies)|attempt/i;
    if (mentionsIdentifier(node.test, RETRY_NAME)) return true;
    if (mentionsIdentifier(node.init, RETRY_NAME)) return true;
  }

  // Flag-driven batch loops — `while (hasMore) { ...deleteMany... }`.
  if (kind === 'while' && mentionsIdentifier(node.test, /^(hasMore|hasNext|more|remaining|keepGoing|shouldContinue)$/i)) {
    return true;
  }

  return false;
}

function collectLoops(ast: any, batchVars: Set<string>, literalLists: Set<string>): LoopInfo[] {
  const loops: LoopInfo[] = [];

  const push = (node: any, kind: LoopKind): void => {
    if (!hasRange(node)) return;
    const loc = node.loc?.start;
    if (!loc) return;
    loops.push({
      kind,
      start: node.start,
      end: node.end,
      line: loc.line,
      column: loc.column,
      scanRanges: scanNodesOf(node, kind)
        .filter(hasRange)
        .map((n: any) => [n.start, n.end] as [number, number]),
      itemName: iterationVariable(node, kind),
      isBatch: isBatchLoop(node, kind, batchVars),
      fixedList: isWrittenOut(kind === 'forEach' ? node.callee?.object : node.right, literalLists),
      itemWork: scanNodesOf(node, kind).some(waitsForItemWork),
    });
  };

  traverse(ast, {
    noScope: true,
    ForOfStatement: (path: any) => push(path.node, 'for-of'),
    ForStatement: (path: any) => push(path.node, 'for'),
    ForInStatement: (path: any) => push(path.node, 'for-in'),
    WhileStatement: (path: any) => push(path.node, 'while'),
    CallExpression: (path: any) => {
      const prop = path.node.callee?.property?.name;
      if (prop === 'forEach' || prop === 'map') push(path.node, 'forEach');
    },
  });

  return loops;
}

// ---------------------------------------------------------------------------
// Pass C — candidate calls
// ---------------------------------------------------------------------------

/** Parent node types that mean "this call's result is used as a promise". */
const PROMISE_CONTEXT = new Set([
  'AwaitExpression', 'ReturnStatement', 'ArrowFunctionExpression',
  'ArrayExpression', 'CallExpression', 'YieldExpression',
]);

/**
 * True when the query's result is thrown away and the loop returns straight
 * afterwards in the same block — a fallback chain, where iterations are
 * alternatives to try rather than items to process:
 *
 *     for (const candidate of candidates) {
 *       try {
 *         await client.connect()
 *         await client.query(`CREATE DATABASE ...`)
 *         return                       // first success wins
 *       } catch { lastError = error }
 *     }
 *
 * At most one iteration does any work, the iteration count is a fixed list of
 * alternatives rather than a data collection, and there is no batched form to
 * rewrite it into. Round 3 already skipped loops whose counters are named
 * `retry` or `attempt`; this catches the same shape when it is named after
 * what it iterates instead.
 *
 * Deliberately narrow: a query whose result is assigned is not covered, so an
 * early guard like `if (!user) return` inside a real N+1 still reports.
 */
function isFallbackChainExit(path: any): boolean {
  let p = path.parentPath;
  while (p?.node && ['AwaitExpression', 'TSNonNullExpression', 'TSAsExpression'].includes(p.node.type)) {
    p = p.parentPath;
  }
  if (p?.node?.type !== 'ExpressionStatement') return false;

  const block = p.parentPath?.node;
  if (!block || !Array.isArray(block.body)) return false;

  const index = block.body.indexOf(p.node);
  if (index < 0) return false;

  return block.body.slice(index + 1).some((s: any) => s?.type === 'ReturnStatement');
}

function collectCandidateCalls(ast: any): CandidateCall[] {
  const calls: CandidateCall[] = [];

  traverse(ast, {
    noScope: true,
    CallExpression(path: any) {
      const node = path.node;
      const method = node.callee?.property?.name;
      if (typeof method !== 'string') return;
      if (!DISTINCTIVE_DB_METHODS.has(method) && !AMBIGUOUS_DB_METHODS.has(method)) return;
      if (!hasRange(node)) return;
      calls.push({
        node,
        method,
        start: node.start,
        end: node.end,
        promiseContext: PROMISE_CONTEXT.has(path.parent?.type ?? ''),
        waitedFor: ['AwaitExpression', 'ReturnStatement', 'ArrowFunctionExpression', 'YieldExpression', 'ArrayExpression'].includes(path.parent?.type),
        fallbackChainExit: isFallbackChainExit(path),
      });
    },
  });

  return calls;
}

// ---------------------------------------------------------------------------
// Loop-specific vetoes
// ---------------------------------------------------------------------------

/** `insertInto(t).values(buffer).execute()` or `createMany({ data: rows })`. */
function isBulkOperation(callExpr: any, collectionVars: Set<string>): boolean {
  const isCollectionArg = (arg: any): boolean => {
    if (!arg) return false;
    if (arg.type === 'Identifier') return collectionVars.has(arg.name);
    if (arg.type === 'ArrayExpression') return true;
    if (arg.type === 'SpreadElement') return true;
    if (arg.type === 'ObjectExpression') {
      return arg.properties.some(
        (prop: any) => prop.type === 'ObjectProperty' && prop.key?.name === 'data' && isCollectionArg(prop.value)
      );
    }
    return false;
  };

  if ((callExpr.arguments ?? []).some(isCollectionArg)) return true;

  let current: any = callExpr.callee;
  let depth = 0;
  while (current && depth < 12) {
    depth++;
    if (current.type === 'CallExpression') {
      const method = current.callee?.property?.name;
      if (method && ['values', 'insert', 'addValues', 'createMany'].includes(method)) {
        if ((current.arguments ?? []).some(isCollectionArg)) return true;
      }
      current = current.callee;
    } else if (current.type === 'MemberExpression') {
      current = current.object;
    } else {
      break;
    }
  }

  return false;
}

/**
 * True when the query consumes the whole iterated item as a set, as in
 * `where: { id: { in: batch } }` — one query per batch of rows, which is the
 * batching we would recommend rather than a query per row.
 */
function queryConsumesWholeItem(callExpr: any, itemName: string | null): boolean {
  if (!itemName) return false;
  let found = false;

  const isItem = (node: any): boolean => node?.type === 'Identifier' && node.name === itemName;

  const referencesItem = (node: any, depth: number): boolean => {
    if (!node || typeof node !== 'object' || depth > 4) return false;
    if (isItem(node)) return true;
    if (node.type === 'SpreadElement') return referencesItem(node.argument, depth + 1);
    if (node.type === 'ArrayExpression') return node.elements.some((e: any) => referencesItem(e, depth + 1));
    if (node.type === 'CallExpression') {
      return node.callee?.type === 'MemberExpression' && isItem(node.callee.object);
    }
    return false;
  };

  const walk = (node: any, depth: number): void => {
    if (!node || typeof node !== 'object' || found || depth > 12) return;
    if (
      node.type === 'ObjectProperty' &&
      node.key?.type === 'Identifier' &&
      (node.key.name === 'in' || node.key.name === 'notIn' || node.key.name === 'hasSome') &&
      referencesItem(node.value, 0)
    ) {
      found = true;
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key.endsWith('Comments')) continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(v => walk(v, depth + 1));
      else if (value && typeof value.type === 'string') walk(value, depth + 1);
    }
  };

  (callExpr.arguments ?? []).forEach((arg: any) => walk(arg, 0));
  return found;
}

/** `{ $in: ids }`, `{ in: ids }`, `whereIn('id', ids)`, `In(ids)`: the round already asks for a block of rows. */
function takesAList(callExpr: any): boolean {
  let found = false;
  const walk = (node: any, depth: number): void => {
    if (!node || typeof node !== 'object' || found || depth > 14) return;
    if (/Function/.test(node.type ?? '')) return;
    if (node.type === 'ObjectProperty') {
      const key = node.key?.name ?? node.key?.value;
      // A written-out list is a category (`status: { in: ['open'] }`), not a block of rows.
      if ((key === 'in' || key === '$in') && node.value?.type !== 'ArrayExpression') { found = true; return; }
    }
    if (node.type === 'CallExpression') {
      const name = node.callee?.name ?? node.callee?.property?.name;
      if ((name === 'whereIn' || name === 'In' || name === 'inArray') && node.arguments?.[node.arguments.length - 1]?.type !== 'ArrayExpression') { found = true; return; }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key.endsWith('Comments')) continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(v => walk(v, depth + 1));
      else if (value && typeof value.type === 'string') walk(value, depth + 1);
    }
  };
  walk(callExpr, 0);
  return found;
}

/**
 * Calls that send nothing: `knex.raw('??', [name])` as a piece of a larger query, `bulk.find(q).upsert()` on a MongoDB
 * bulk operation, and `model.get('title')`, which reads a field of a loaded record.
 */
function isOnlyBuilt(call: CandidateCall): boolean {
  // /^a/.exec(path)
  if (call.node.callee?.object?.type === 'RegExpLiteral') return true;
  // `Prisma.raw()` and Drizzle's `sql.raw()` make a piece of SQL, also when the piece is returned from a callback.
  if (call.method === 'raw' && /^(Prisma|sql)$/.test(call.node.callee?.object?.name ?? '')) return true;
  if (call.waitedFor) return false;
  if (call.method === 'raw') return true;
  if (/^(bulk|bulkOp|bulkOps|batch)$/i.test(rootIdentifierName(call.node.callee?.object) ?? '')) return true;
  return call.method === 'get' && (!call.promiseContext || call.node.arguments?.[0]?.type === 'StringLiteral');
}

/** IndexedDB: `trx.objectStore('x').delete(id)`. Nothing leaves the browser. */
function isLocalStore(callExpr: any, facts: FileFacts): boolean {
  let node = callExpr.callee?.object;
  for (let depth = 0; node && depth < 8; depth++) {
    if (node.type === 'CallExpression') {
      if (node.callee?.property?.name === 'objectStore') return true;
      node = node.callee;
    } else node = node.type === 'MemberExpression' ? node.object : null;
  }
  return facts.isBrowserFile;
}

/**
 * Firestore and friends stage writes on a transaction/batch object and commit
 * once, so `transaction.delete(ref)` is not a round trip per item. The
 * receiver name alone is therefore not evidence for those files.
 */
function classifyForLoop(call: CandidateCall, facts: FileFacts): string | null {
  const rootName = rootIdentifierName(call.node.callee?.object);
  const isStagedWrite = rootName === 'transaction' || rootName === 'tx' || rootName === 'batch';
  const allowDbHandle = !(facts.hasStagedWriteDriver && isStagedWrite);
  return classifyDatabaseCall(call.node, call.method, facts, call.promiseContext, allowDbHandle);
}

// ---------------------------------------------------------------------------
// Detector
// ---------------------------------------------------------------------------

function severityFor(queryCount: number): Severity {
  if (queryCount >= 3) return 'critical';
  if (queryCount >= 2) return 'high';
  return 'medium';
}

function detectN1Issues(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast) return [];
  const path = filePath.replace(/\\/g, '/');

  try {
    const facts = collectFileFacts(ast);
    facts.isBrowserFile = BROWSER_FILE.test(path) || /from ['"](dexie|idb|react|vue|meteor\/templating)['"]/.test(content);
    const loops = collectLoops(ast, facts.batchVars, facts.literalLists);
    if (loops.length === 0) return [];

    const candidates = collectCandidateCalls(ast);
    const byLoop = new Map<LoopInfo, string[]>();
    /** Loops with a query that is worth batching, as far as the code says. */
    const worthIt = new Set<LoopInfo>();

    for (const call of candidates) {
      // Attribute the call to the innermost loop whose per-iteration body
      // contains it. Without this, one N+1 is reported once per enclosing
      // loop. Skipped batch loops still own their calls, so a query inside a
      // pagination loop is not pushed up to the loop around it.
      let owner: LoopInfo | null = null;
      for (const loop of loops) {
        const inside = loop.scanRanges.some(([s, e]) => call.start >= s && call.end <= e);
        if (!inside) continue;
        if (!owner || loop.start > owner.start) owner = loop;
      }
      if (!owner || owner.isBatch) continue;

      if (call.fallbackChainExit) continue;
      if (isDefinitelyNotADatabaseCall(call.node, call.method, facts)) continue;
      if (isBulkOperation(call.node, facts.collectionVars)) continue;
      if (queryConsumesWholeItem(call.node, owner.itemName)) continue;
      if (isLocalStore(call.node, facts) || isOnlyBuilt(call)) continue;

      const orm = classifyForLoop(call, facts);
      if (!orm) continue;

      if (owner.kind !== 'while' && !owner.fixedList && !owner.itemWork && !LIST_METHODS.has(call.method) && !takesAList(call.node)) worthIt.add(owner);
      const list = byLoop.get(owner);
      if (list) list.push(`${orm}.${call.method}()`);
      else byLoop.set(owner, [`${orm}.${call.method}()`]);
    }

    const product = !NOT_PRODUCT_PATH.test(path);
    const issues: DiagnosticIssue[] = [];
    for (const [loop, queries] of byLoop) {
      const severity = severityFor(queries.length);
      const queriesIfN100 = queries.length * 100 + 1;
      issues.push({
        id: '', rule: 'n1/query-in-loop', category: 'n1', severity,
        file: filePath, line: loop.line, column: loop.column,
        title: 'N+1 query in loop',
        description:
          `Found ${queries.length} database ${queries.length === 1 ? 'query' : 'queries'} ` +
          `(${queries.join(', ')}) inside a ${loop.kind} loop. This creates an N+1 query problem ` +
          `where each iteration makes a separate database call. This makes ${queriesIfN100} queries ` +
          `for 100 items instead of 1 batched query.`,
        snippet: snippetAt(content, loop.line),
        // The whole loop, so a solution generator can preserve its structure
        // and variable names when rewriting it as a batched query.
        codeBefore: content.slice(loop.start, loop.end),
        recommendation:
          'Batch the lookup before the loop (e.g. findMany/findAll with an `in` filter) or use eager loading / includes.',
        studyReference: 'Study 01',
        empiricalSpeedup: '98\u00d7 at 1,000 items on a 5ms round trip',
        confidence: 0.85,
        ...(product && worthIt.has(loop) ? {} : { experimental: true as const }),
      });
    }

    return issues;
  } catch {
    // AST traversal failed — skip
    return [];
  }
}

export const n1Rules: RuleDefinition[] = [
  {
    id: 'n1/query-in-loop', name: 'N+1 Query in Loop', category: 'n1', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectN1Issues,
  },
];
