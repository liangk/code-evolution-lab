/**
 * Resource leak rules — derived from Study 06 (resource-leaks-detector.ts)
 *
 * EXPERIMENTAL, low severity, off in a default scan (run with
 * `--category resource`). Calibrated against 359 repositories in the Resource
 * Leaks story (empirical-study/stories/05-resource-leaks, Stage 2): after
 * items 1-4 below the three rules report 122 findings there, of which 2 are
 * real leaks. Few true resource leaks exist for these patterns to find, and
 * the call names they key on mostly belong to code that manages its handles.
 *
 * Detects 3 anti-patterns using Babel AST traversal:
 *   resource/unclosed-connection  — DB/socket connection opened without close/release
 *   resource/unclosed-stream      — read/write stream opened without close/destroy
 *   resource/unclosed-file-handle — fs.open()/openSync() without a matching close
 */

import traverse from '@babel/traverse';
import type { RuleDefinition, DiagnosticIssue } from '../types';

const JS_PATTERNS = ['*.js', '*.ts', '*.jsx', '*.tsx', '*.mjs'];

const CONNECTION_METHODS = new Set(['createConnection', 'connect', 'createPool', 'getConnection']);
const STREAM_METHODS = new Set(['createReadStream', 'createWriteStream']);
const CLOSE_METHODS = new Set(['close', 'end', 'destroy', 'release', 'disconnect', 'dispose']);

// Code that does not run in a product: tests, examples, benchmarks, docs,
// scripts, CLI entry points, vendored and minified bundles (Resource Leaks
// Stage 2, item 1). A leak needs a long-lived process that acquires again
// and again; none of these is one, and in the story's labelled sample they
// were the largest class of false positive (eval/criteria.md, fp-tooling).
// Decided 2026-12-24 to keep this in the resource rules, as payload and
// blocking-io keep their own NOT_SERVED_PATH, rather than in the shared
// walker: a walker change would move every category's published figures.
const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)(test|tests|__tests__|spec|specs|__fixtures__|fixtures|cypress|e2e|integration-tests|system-tests?|doctests)(/|$)`,
  String.raw`(^|/)[\w.-]+\.(test|spec)(/|$)`,
  String.raw`[._-](test|spec|e2e)\.[cm]?[jt]sx?$`,
  String.raw`(^|/)(examples?|samples?|sandbox|playground|benchmarks?|demos?|docs?)(/|$)`,
  String.raw`(^|/)(scripts|bin)(/|$)`,
  // Top level only: a library's src/tools/ or src/dev/ can be product code.
  String.raw`^(tools|etc|dev)/`,
  String.raw`(^|/)(vendor|\.yarn)(/|$)|\.min\.[cm]?js$`,
].join('|'), 'i');

/** A bundle rather than source: any line this long is generated. */
function looksMinified(content: string): boolean {
  let start = 0;
  while (start < content.length) {
    const end = content.indexOf('\n', start);
    const stop = end === -1 ? content.length : end;
    if (stop - start > 1000) return true;
    start = stop + 1;
  }
  return false;
}

// What to check before closing anything. Most findings are handles that somebody
// else closes, and closing those here would break them, so no advice says "just
// close it", and the solution generator passes this on instead of writing code.
const ADVICE = {
  connection: 'Check first: does this code own the connection, and does it run more than once? If a pool, a framework or a caller closes it, or it is opened once for the life of the process, leave it: closing it here breaks whoever still uses it. If it is yours, close it on every path, errors included: in a finally block when the work ends in this function, or in the close() or destroy() of the object that keeps it.',
  stream: 'Check first: does something else end this stream, and does this code run more than once? If it is piped or handed on, or opened once for the life of the process, leave it. If it is yours, use pipeline() from node:stream/promises, which closes both ends on success and on error, or end it in the close() or destroy() of the object that keeps it.',
  file: 'Check first: is the handle passed to code that closes the handle, and does this run more than once? If it is passed on, or opened once for the life of the process, leave it. If it is yours, close it in a finally block, after the last read or write has finished.',
};

function snippetAt(code: string, line: number): string {
  return (code.split('\n')[line - 1] ?? '').trim().slice(0, 120);
}

function functionBodyHasCloseCall(path: any, closeMethods: Set<string>): boolean {
  const fnScope = path.getFunctionParent?.();
  if (!fnScope) return false;

  let found = false;
  try {
    traverse(fnScope.node, {
      noScope: true,
      CallExpression(inner: any) {
        // A bare call counts too: `closeSync(fd)` after `import { closeSync }`
        // (commitizen, census C006/C007).
        const method = inner.node.callee?.property?.name || inner.node.callee?.name;
        if (method && closeMethods.has(method)) found = true;
      },
    });
  } catch {
    // ignore
  }
  return found;
}

// Local names bound to react-redux / redux imports: `connect(mapState)` there
// is a component wrapper, not a connection (Stage 2, item 2).
const REDUX_SOURCE = /^(react-redux|redux)$|^@reduxjs\//;
function reduxBindings(ast: any): Set<string> {
  const names = new Set<string>();
  for (const stmt of ast?.program?.body ?? []) {
    if (stmt.type !== 'ImportDeclaration' || !REDUX_SOURCE.test(String(stmt.source?.value))) continue;
    for (const sp of stmt.specifiers ?? []) if (sp.local?.name) names.add(sp.local.name);
  }
  return names;
}

/**
 * A connection call that acquires nothing (Stage 2, item 2):
 * - `connect(mapState)(Component)`: a higher-order component, the result is
 *   called at once (react-redux, also when `connect` is a parameter);
 * - `connect` imported from react-redux or redux;
 * - `x.getConnection().query(...)`: an accessor whose result is used on the
 *   spot as a query builder or wrapper (knex, MikroORM), not held.
 */
function rootIsThis(obj: any): boolean {
  while (obj?.type === 'MemberExpression') obj = obj.object;
  return obj?.type === 'ThisExpression';
}

function isNotAnAcquisition(path: any, methodName: string, redux: Set<string>): boolean {
  const node = path.node;
  const parent = path.parent;
  if (methodName === 'connect' && parent?.type === 'CallExpression' && parent.callee === node) return true;
  if (node.callee?.type === 'Identifier' && redux.has(node.callee.name)) return true;
  if (methodName === 'getConnection' && parent?.type === 'MemberExpression' && parent.object === node
    && !['then', 'catch', 'finally'].includes(parent.property?.name)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Ownership moving elsewhere (Stage 2, item 3)
// ---------------------------------------------------------------------------
// A handle that leaves the function is released by whoever receives it, so
// "no close in this function" says nothing. Connections and streams differ in
// what counts as leaving: a stream handed to any call is consumed there
// (pipeline, pipe, a reader, a form body); a connection passed to a helper is
// still the caller's to release (`query(conn, sql)` is the classic leak), so
// only a hand-over by name counts for connections.

const WRAPPERS = new Set(['AwaitExpression', 'TSAsExpression', 'TSNonNullExpression', 'ParenthesizedExpression', 'TSSatisfiesExpression']);
const CONNECTION_HANDOVER = new Set(['resolve', 'push', 'unshift', 'set', 'add', 'callback', 'cb', 'done']);
const CLOSE_NAMES = 'end|close|destroy|release|disconnect|dispose|quit|terminate|closeSync';

function calleeName(call: any): string | undefined {
  return call?.callee?.property?.name || call?.callee?.name;
}

/** Does this use of the value (an expression path) pass it out of the function? */
function leavesHere(p: any, kind: 'connection' | 'stream', content: string): boolean | 'variable' {
  while (p.parentPath && WRAPPERS.has(p.parent.type)) p = p.parentPath;
  const parent = p.parent;
  const node = p.node;
  if (!parent) return false;
  if (parent.type === 'ReturnStatement' || parent.type === 'YieldExpression') return true;
  if (parent.type === 'ArrowFunctionExpression' && parent.body === node) return true;
  if (parent.type === 'ObjectProperty' && parent.value === node) return true;
  if (parent.type === 'ArrayExpression' || parent.type === 'SpreadElement') return true;
  if ((parent.type === 'CallExpression' || parent.type === 'NewExpression') && parent.arguments?.includes(node)) {
    return kind === 'stream' || CONNECTION_HANDOVER.has(calleeName(parent) ?? '');
  }
  if (kind === 'stream' && parent.type === 'MemberExpression' && parent.object === node
    && ['pipe', 'pipeTo', 'pipeThrough'].includes(parent.property?.name)) return true;
  if (parent.type === 'AssignmentExpression' && parent.right === node) {
    const left = parent.left;
    if (left.type === 'Identifier') return 'variable';
    if (left.type === 'MemberExpression') {
      const prop = left.property?.name;
      if (!prop) return false;
      // A response body (Koa's ctx.body) is sent and closed by the framework.
      if (prop === 'body') return true;
      // Stored on an owner: released only if the owner closes it somewhere.
      return new RegExp(String.raw`\.${prop}\??\.(${CLOSE_NAMES})\(`).test(content);
    }
  }
  if (parent.type === 'VariableDeclarator' && parent.init === node && parent.id?.type === 'Identifier') return 'variable';
  return false;
}

/** The acquired value (at `path`) leaves the function, directly or through a variable. */
function ownershipMoves(path: any, kind: 'connection' | 'stream', content: string): boolean {
  const direct = leavesHere(path, kind, content);
  if (direct !== 'variable') return direct;
  let p = path;
  while (p.parentPath && WRAPPERS.has(p.parent.type)) p = p.parentPath;
  const name = p.parent.type === 'VariableDeclarator' ? p.parent.id.name : p.parent.left.name;
  const fn = path.getFunctionParent?.();
  if (!fn) return false;
  let moved = false;
  // traverse(node, { noScope }) rather than fn.traverse(): the outer pass has
  // no scope, and path.traverse() without one throws, which the caller's
  // try/catch would turn into "no findings for the rest of the file".
  try {
    traverse(fn.node, {
      noScope: true,
      Identifier(ref: any) {
        if (moved || ref.node.name !== name || ref.node === p.parent.id || ref.node === p.parent.left) return;
        if (!ref.isReferencedIdentifier?.()) return;
        if (leavesHere(ref, kind, content) === true) moved = true;
      },
    });
  } catch {
    return false;
  }
  return moved;
}

// ---------------------------------------------------------------------------
// Report only what is held (Stage 2, item 4)
// ---------------------------------------------------------------------------
// Decided 2026-12-27: report few, report true. After items 1-3 the rules
// still reported 431 findings with 0 of 40 sampled a leak; the two leaks
// found both kept the handle under a name and never closed it (blessed's
// this._logger write stream; pm2's `new inspector.Session()` connected and
// never disconnected). So a finding now needs a handle that this code holds.

/** Where the acquired value is kept: a local name, a member of an owner, or nowhere. */
function bindingOf(path: any): 'local' | 'member' | null {
  let p = path;
  while (p.parentPath && WRAPPERS.has(p.parent.type)) p = p.parentPath;
  const par = p.parent;
  if (par?.type === 'VariableDeclarator' && par.init === p.node && par.id?.type === 'Identifier') return 'local';
  if (par?.type === 'AssignmentExpression' && par.right === p.node) {
    if (par.left.type === 'Identifier') return 'local';
    if (par.left.type === 'MemberExpression') return 'member';
  }
  return null;
}

/**
 * For `x.connect()`: the path of `new X(...)` that made `x` in this same
 * function, or null. A client made elsewhere and connected here is its
 * owner's to close (a client's own connect(), a pool's, a holder's).
 */
function receiverMadeHere(path: any): any | null {
  const obj = path.node.callee?.object;
  if (obj?.type !== 'Identifier') return null;
  const fn = path.getFunctionParent?.();
  if (!fn) return null;
  let made: any = null;
  try {
    traverse(fn.node, {
      noScope: true,
      VariableDeclarator(d: any) {
        if (d.node.id?.type !== 'Identifier' || d.node.id.name !== obj.name) return;
        let init = d.get('init');
        while (init?.node && WRAPPERS.has(init.node.type)) init = init.get('expression');
        if (init?.node?.type === 'NewExpression') made = init;
      },
    });
  } catch {
    return null;
  }
  return made;
}

function detectResourceLeakIssues(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast) return [];
  if (NOT_PRODUCT_PATH.test(filePath.replace(/\\/g, '/')) || looksMinified(content)) return [];
  const issues: DiagnosticIssue[] = [];
  const redux = reduxBindings(ast);

  try {
    traverse(ast, {
      noScope: true,

      CallExpression(path: any) {
        const node = path.node;
        const callee = node.callee;
        const methodName = callee?.property?.name || callee?.name;
        const loc = node.loc?.start;
        if (!methodName || !loc) return;
        // Module level: acquired once when the module loads and kept for the
        // life of the process, which is not a leak (Stage 2, item 2; the
        // story's sample had 0 tp in 40 module-level connections).
        if (!path.getFunctionParent?.()) return;

        if (CONNECTION_METHODS.has(methodName)) {
          if (isNotAnAcquisition(path, methodName, redux)) return;
          // `this.connect()`: the object connects itself and owns the
          // connection; its own disconnect/close is the release.
          if (methodName === 'connect' && rootIsThis(callee?.object)) return;
          if (ownershipMoves(path, 'connection', content)) return;
          // `x.connect()` connects x: report only an x made here. A bare
          // `connect()` (nats) returns the connection: report it if held.
          if (methodName === 'connect' && callee?.type === 'MemberExpression') {
            const made = receiverMadeHere(path);
            if (!made || ownershipMoves(made, 'connection', content)) return;
          } else if (!bindingOf(path)) return;
          if (!functionBodyHasCloseCall(path, CLOSE_METHODS)) {
            issues.push({
              id: '', rule: 'resource/unclosed-connection', category: 'resource', severity: 'low',
              file: filePath, line: loc.line, column: loc.column,
              title: `Potentially unclosed connection: ${methodName}`,
              description: `Connection created with '${methodName}' has no apparent close/release call in the same function.`,
              snippet: snippetAt(content, loc.line),
              recommendation: ADVICE.connection,
              studyReference: 'Study 06',
              confidence: 0.65,
            });
          }
          return;
        }

        if (STREAM_METHODS.has(methodName)) {
          if (ownershipMoves(path, 'stream', content)) return;
          if (!bindingOf(path)) return;
          if (!functionBodyHasCloseCall(path, new Set(['close', 'end', 'destroy']))) {
            issues.push({
              id: '', rule: 'resource/unclosed-stream', category: 'resource', severity: 'low',
              file: filePath, line: loc.line, column: loc.column,
              title: `Potentially unclosed stream: ${methodName}`,
              description: `Stream created with '${methodName}' has no apparent close/destroy call in the same function.`,
              snippet: snippetAt(content, loc.line),
              recommendation: ADVICE.stream,
              studyReference: 'Study 06',
              confidence: 0.6,
            });
          }
          return;
        }

        const isFsOpen = callee?.property?.name === 'open' && callee?.object?.name === 'fs';
        const isBareOpenSync = callee?.name === 'openSync';
        const isFsPromisesOpen = callee?.object?.property?.name === 'promises' && callee?.property?.name === 'open';
        if (isFsOpen || isBareOpenSync || isFsPromisesOpen) {
          if (!functionBodyHasCloseCall(path, new Set(['close', 'closeSync']))) {
            issues.push({
              id: '', rule: 'resource/unclosed-file-handle', category: 'resource', severity: 'low',
              file: filePath, line: loc.line, column: loc.column,
              title: 'Unclosed file handle',
              description: 'File opened without a corresponding close() call. File handles are a limited system resource.',
              snippet: snippetAt(content, loc.line),
              recommendation: ADVICE.file,
              studyReference: 'Study 06',
              confidence: 0.6,
            });
          }
        }
      },
    });
  } catch {
    // AST traversal failed — skip
  }

  return issues;
}

export const resourceRules: RuleDefinition[] = [
  {
    id: 'resource/unclosed-connection', name: 'Unclosed Connection', category: 'resource', severity: 'low', experimental: true,
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectResourceLeakIssues,
  },
  {
    id: 'resource/unclosed-stream', name: 'Unclosed Stream', category: 'resource', severity: 'low', experimental: true,
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectResourceLeakIssues,
  },
  {
    id: 'resource/unclosed-file-handle', name: 'Unclosed File Handle', category: 'resource', severity: 'low', experimental: true,
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectResourceLeakIssues,
  },
];
