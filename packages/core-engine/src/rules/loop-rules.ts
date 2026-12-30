/**
 * Loop performance rules. The first version came from Study 04 (js-loop-detector.ts);
 * recalibrated in the Loops story (empirical-study/stories/08-loops, Stage 2).
 *
 * All are EXPERIMENTAL and off in a default scan.
 *
 * `--category loop` runs the two that ask for evidence in the file that the collections grow
 * (loop-model.ts). On the 25 applications kept apart for scoring they made 51 findings, of
 * which 24 were real (47%). At least half was the condition, set beforehand, for a default scan:
 *   loop/array-scan-in-loop    : a collection searched from the start for every item of another
 *   loop/accumulator-copy      : everything built so far copied again for every item
 *
 * `--experimental`, or the id, also runs the five that report the shape of a loop. In 1.8.0
 * the loop rules made 37,230 findings on the story's 51 applications, about 4% of them real:
 *   loop/sequential-await      : await inside a loop
 *   loop/nested-loops          : a loop over an independent collection inside a loop
 *   loop/nested-array-methods  : an array method two or more loops deep
 *   loop/regex-in-loop         : a RegExp made inside a loop
 *   loop/json-parse-in-loop    : JSON.parse inside a loop
 *
 * loop/chained-array-methods was removed: its condition could never be true.
 */

import traverse from '@babel/traverse';
import * as t from '@babel/types';
import type { RuleDefinition, DiagnosticIssue } from '../types';
import { LoopModel, type LoopSite } from './loop-model';

const ARRAY_METHODS = new Set(['forEach', 'map', 'filter', 'reduce', 'find', 'findIndex', 'some', 'every', 'flatMap']);
const JS_PATTERNS = ['*.js', '*.ts', '*.jsx', '*.tsx', '*.mjs'];

// Code that does not run in a product, or runs once: tests, examples, docs, scripts, vendored
// and minified bundles, migrations and seeds. Kept here rather than in the shared walker, as
// the resource and redos rules do, so other categories' figures do not move.
const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)(tests?|__tests__|specs?|__mocks__|__fixtures__|fixtures|cypress|e2e|integration-tests|system-tests?|test-utils)(/|$)`,
  String.raw`[._-](test|spec|e2e|stories)\.[cm]?[jt]sx?$`,
  String.raw`(^|/)(examples?|samples?|sandbox|playground|benchmarks?|demos?|docs?|website)(/|$)`,
  String.raw`(^|/)(scripts|bin)(/|$)`,
  String.raw`^(tools|etc|dev|utilities)/`,
  String.raw`(^|/)(vendor|third_party|\.yarn)(/|$)|\.min\.[cm]?js$`,
  String.raw`(^|/)(migrations?|upgrades?|seeds?|seeders?)(/|$)|\.seed\.|(^|/)(migrate|migration|upgrade)s?\.\w+$`,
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
const skip = (filePath: string, content: string): boolean => NOT_PRODUCT_PATH.test(filePath.replace(/\\/g, '/')) || looksMinified(content);

// ---------------------------------------------------------------------------
// Scans and copies, with evidence of size
// ---------------------------------------------------------------------------

const short = (s: string, n = 60): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

function siteIssue(site: LoopSite, content: string, filePath: string): DiagnosticIssue | null {
  const loc = site.node.loc?.start;
  if (!loc) return null;
  const at = {
    file: filePath, line: loc.line, column: loc.column, snippet: snippetAt(content, loc.line),
    codeBefore: content.slice(site.loop.start, site.loop.end),
  };
  const name = `\`${short(site.collection)}\``;
  if (site.kind === 'copy') {
    return {
      id: '', rule: 'loop/accumulator-copy', category: 'loop', severity: 'medium', ...at,
      title: `Everything built so far is copied for every item (${site.method})`,
      description:
        `Each pass makes a new copy of the result and adds to it, so the copying grows with the square ` +
        `of the number of items. The items are ${site.outer}, and nothing in this file limits them.`,
      recommendation:
        'Add to the accumulator in place (`acc[key] = value`, `acc.push(item)`, `set.add(item)`) and return it. ' +
        'It is safe when the accumulator was made here, as the initial value of the reduce is.',
      studyReference: 'Study 04, Loops story',
      empiricalSpeedup: 'Grows with n',
      confidence: 0.5,
    };
  }
  const all = site.method === 'filter' || site.method === 'forEach' || site.method === 'for';
  const has = site.method === 'includes' || site.method === 'some' || site.method === 'indexOf';
  return {
    id: '', rule: 'loop/array-scan-in-loop', category: 'loop', severity: 'medium', ...at,
    title: `${short(site.collection, 40)} is searched from the start for every item`,
    description:
      `The loop runs once per item (${site.outer}), and each pass searches ${name} (${site.inner}). ` +
      `The time grows with one size times the other. Up to about 100 items a plain search is as fast as an index; ` +
      `the difference shows from about 1,000.`,
    recommendation: all
      ? `Group ${name} by the compared key into a Map of arrays once, before the loop, and read the group inside it.`
      : has
        ? `Make a Set of the compared values once, before the loop, and use \`set.has(...)\` inside it.`
        : `Make a Map from the compared key to the item once, before the loop, and use \`map.get(...)\` inside it. ` +
          `When a key can occur twice, keep the first one: \`find\` returns the first.`,
    studyReference: 'Study 04 BM-04, Loops story',
    empiricalSpeedup: '65x at 10,000 items, none at 100',
    confidence: 0.5,
  };
}

function detectRepeatedWork(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast || !/\bawait\b|\.split\(|readdirSync|globSync|\.sync\(/.test(content) || skip(filePath, content)) return [];
  try {
    return new LoopModel(ast, content).sites().map((s) => siteIssue(s, content, filePath)).filter((i): i is DiagnosticIssue => !!i);
  } catch {
    return [];
  }
}

function snippetAt(code: string, line: number): string {
  return (code.split('\n')[line - 1] ?? '').trim().slice(0, 120);
}

function isInsideLoop(path: any): boolean {
  let p = path.parentPath;
  while (p?.node) {
    const type = p.node.type ?? '';
    if (['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'].includes(type)) return true;
    if (type === 'CallExpression') {
      const callee = p.node.callee;
      if (t.isMemberExpression(callee) && t.isIdentifier(callee.property) && ARRAY_METHODS.has(callee.property.name)) return true;
    }
    p = p.parentPath;
  }
  return false;
}

function countLoopDepth(path: any): number {
  let depth = 0;
  let p = path.parentPath;
  while (p?.node) {
    const type = p.node.type ?? '';
    if (['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'].includes(type)) depth++;
    if (type === 'CallExpression') {
      const callee = p.node.callee;
      if (t.isMemberExpression(callee) && t.isIdentifier(callee.property) && ARRAY_METHODS.has(callee.property.name)) depth++;
    }
    p = p.parentPath;
  }
  return depth;
}

// ---------------------------------------------------------------------------
// Nested-loop analysis
//
// A loop inside a loop is not by itself a problem. Walking a tree or a
// matrix — `for (const child of node.children)` inside `for (const node of
// nodes)` — is linear in the total number of elements, not quadratic, and it
// is how most recursive data structures get traversed. Reporting every such
// loop as a HIGH O(n²) risk is what made this rule fire 86 times on one
// dependency tree.
//
// What is actually quadratic is a *cross product*: an inner loop whose
// iteration source owes nothing to the outer loop variable, so it replays the
// whole inner collection once per outer element. That is the case a Map or Set
// lookup collapses to O(n), and it is the only case this rule now reports.
// ---------------------------------------------------------------------------

const LOOP_STATEMENT_TYPES = ['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'];

function collectPatternNames(node: any, out: Set<string>): void {
  if (!node) return;
  if (t.isIdentifier(node)) { out.add(node.name); return; }
  if (t.isObjectPattern(node)) {
    for (const prop of node.properties) {
      collectPatternNames(t.isObjectProperty(prop) ? prop.value : (prop as any).argument, out);
    }
    return;
  }
  if (t.isArrayPattern(node)) {
    for (const el of node.elements) collectPatternNames(el, out);
    return;
  }
  if (t.isRestElement(node)) { collectPatternNames(node.argument, out); return; }
  if (t.isAssignmentPattern(node)) { collectPatternNames(node.left, out); return; }
}

function loopBindingNames(node: any, out: Set<string>): void {
  if (t.isForOfStatement(node) || t.isForInStatement(node)) {
    const left = node.left;
    if (t.isVariableDeclaration(left)) {
      for (const decl of left.declarations) collectPatternNames(decl.id, out);
    } else {
      collectPatternNames(left, out);
    }
    return;
  }
  if (t.isForStatement(node) && t.isVariableDeclaration(node.init)) {
    for (const decl of node.init.declarations) collectPatternNames(decl.id, out);
  }
}

/** Names bound by every loop enclosing this one, including array-method callback params. */
function enclosingLoopBindings(path: any): Set<string> {
  const names = new Set<string>();
  let p = path.parentPath;
  while (p?.node) {
    const type = p.node.type ?? '';
    if (LOOP_STATEMENT_TYPES.includes(type)) loopBindingNames(p.node, names);
    if (type === 'CallExpression') {
      const callee = p.node.callee;
      if (t.isMemberExpression(callee) && t.isIdentifier(callee.property) && ARRAY_METHODS.has(callee.property.name)) {
        for (const arg of p.node.arguments) {
          if (t.isArrowFunctionExpression(arg) || t.isFunctionExpression(arg)) {
            for (const param of arg.params) collectPatternNames(param, names);
          }
        }
      }
    }
    p = p.parentPath;
  }
  return names;
}

/** Every identifier name appearing anywhere in an AST subtree. */
function identifiersIn(node: any): Set<string> {
  const out = new Set<string>();
  const seen = new Set<any>();
  function visit(n: any): void {
    if (!n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { for (const item of n) visit(item); return; }
    if (n.type === 'Identifier' && typeof n.name === 'string') out.add(n.name);
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key.endsWith('Comments')) continue;
      visit(n[key]);
    }
  }
  visit(node);
  return out;
}

/**
 * The expression that decides how many times this loop runs: the iterable for
 * for-of/for-in, the test condition for a counted for-loop.
 */
function iterationSourceOf(node: any): any {
  if (t.isForOfStatement(node) || t.isForInStatement(node)) return node.right;
  if (t.isForStatement(node)) return node.test;
  return null;
}

function nestedLoopIssue(path: any, content: string, filePath: string, label: string): DiagnosticIssue | null {
  const depth = countLoopDepth(path);
  if (depth < 1) return null;

  const loc = path.node.loc?.start;
  if (!loc) return null;

  // Derived from an enclosing loop variable → nested data, not a cross product.
  const bindings = enclosingLoopBindings(path);
  const source = iterationSourceOf(path.node);
  if (!source) return null;
  for (const name of identifiersIn(source)) {
    if (bindings.has(name)) return null;
  }

  const level = depth + 1;
  return {
    id: '', rule: 'loop/nested-loops', category: 'loop',
    severity: 'low',
    file: filePath, line: loc.line, column: loc.column,
    title: `Nested ${label} at depth ${level} over an independent collection`,
    description:
      `The inner collection does not derive from the outer loop variable, so all of it is ` +
      `walked once per outer element. That is fine when every pair is needed or the ` +
      `collections are small. When the inner loop only looks for a match, a Map or Set does.`,
    snippet: snippetAt(content, loc.line),
    recommendation: 'If the inner loop searches for a match and both sides can reach about 1,000 items, index the inner one into a Map or Set before the outer loop.',
    studyReference: 'Study 04, BM-04',
    empiricalSpeedup: '65x at 10,000 items, none at 100',
    confidence: 0.3,
  };
}

/**
 * A regex literal in a loop is not recompiled. Since ES5 each evaluation
 * produces a new RegExp *object*, but V8 caches the compiled pattern per
 * literal site, so the only per-iteration cost is the allocation — which is
 * why Study 04 measured 1.03× in V8 rather than anything dramatic.
 *
 * `new RegExp(dynamicString)` is different: the pattern text changes between
 * iterations, so it genuinely recompiles each time and cannot simply be
 * hoisted. That is the case worth reporting.
 */
function isStaticPattern(arg: any): boolean {
  if (!arg) return true;
  if (t.isStringLiteral(arg)) return true;
  if (t.isTemplateLiteral(arg)) return arg.expressions.length === 0;
  return false;
}

// ---------------------------------------------------------------------------
// The shape rules (experimental)
// ---------------------------------------------------------------------------

function detectLoopShapes(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast || skip(filePath, content)) return [];
  const issues: DiagnosticIssue[] = [];

  try {
    traverse(ast, {
      noScope: true,

      RegExpLiteral(path: any) {
        if (!isInsideLoop(path)) return;
        const loc = path.node.loc?.start;
        if (!loc) return;
        issues.push({
          id: '', rule: 'loop/regex-in-loop', category: 'loop', severity: 'low',
          file: filePath, line: loc.line, column: loc.column,
          title: 'Regex literal inside loop',
          description:
            'A new RegExp object is allocated on each iteration, but V8 caches the compiled ' +
            'pattern for this literal, so it is not recompiled. Hoisting it removes the ' +
            'allocation only — Study 04 measured 1.03× in V8. Worth doing in a hot loop, ' +
            'not worth restructuring code for.',
          snippet: snippetAt(content, loc.line),
          recommendation: 'Move the regex to a constant outside the loop if this is a hot path.',
          studyReference: 'Study 04, BM-01',
          empiricalSpeedup: '1.03× in V8',
          confidence: 0.2,
        });
      },

      NewExpression(path: any) {
        if (!t.isIdentifier(path.node.callee, { name: 'RegExp' })) return;
        if (!isInsideLoop(path)) return;
        const loc = path.node.loc?.start;
        if (!loc) return;

        const staticPattern = isStaticPattern(path.node.arguments?.[0]);
        issues.push({
          id: '', rule: 'loop/regex-in-loop', category: 'loop',
          severity: 'low',
          file: filePath, line: loc.line, column: loc.column,
          title: staticPattern
            ? 'new RegExp() with a fixed pattern inside loop'
            : 'new RegExp() with a computed pattern inside loop',
          description: staticPattern
            ? 'The pattern is constant, so V8 serves it from the regexp compilation cache. ' +
              'Hoisting removes the allocation only.'
            : 'The pattern string is built from loop data, so a new regex is compiled on every ' +
              'iteration — this one cannot be served from the compilation cache. Compilation is ' +
              'far more expensive than matching.',
          snippet: snippetAt(content, loc.line),
          recommendation: staticPattern
            ? 'Move `new RegExp(...)` to a constant outside the loop if this is a hot path.'
            : 'Build the pattern before the loop, or memoise compiled RegExp objects keyed by pattern string.',
          studyReference: 'Study 04, BM-01',
          empiricalSpeedup: staticPattern ? '1.03× in V8' : 'Compilation cost per iteration',
          confidence: 0.3,
        });
      },

      CallExpression(path: any) {
        const { node } = path;
        const loc = node.loc?.start;
        if (!loc) return;

        if (t.isMemberExpression(node.callee)) {
          const prop = node.callee.property;

          // JSON.parse in loop
          if (t.isIdentifier(prop, { name: 'parse' })) {
            const obj = node.callee.object;
            if (t.isIdentifier(obj, { name: 'JSON' }) && isInsideLoop(path)) {
              issues.push({
                id: '', rule: 'loop/json-parse-in-loop', category: 'loop', severity: 'low',
                file: filePath, line: loc.line, column: loc.column,
                title: 'JSON.parse() inside loop',
                description: 'If the text is the same on every pass, one parse before the loop is enough. If every item brings its own text, or this makes a copy for each item, there is nothing to change.',
                snippet: snippetAt(content, loc.line),
                recommendation: 'Move `JSON.parse(...)` before the loop only if its input does not change inside it.',
                studyReference: 'Study 04, BM-02',
                empiricalSpeedup: '46x at n=100,000, when the text is the same',
                confidence: 0.2,
              });
            }
          }

          // Nested array methods
          if (t.isIdentifier(prop) && ARRAY_METHODS.has(prop.name)) {
            const depth = countLoopDepth(path);
            if (depth >= 2) {
              issues.push({
                id: '', rule: 'loop/nested-array-methods', category: 'loop', severity: 'low',
                file: filePath, line: loc.line, column: loc.column,
                title: `Nested .${prop.name}() at loop depth ${depth}`,
                description: `An array method inside ${depth} loops. Usually it walks the item's own children, which is linear in all.`,
                snippet: snippetAt(content, loc.line),
                recommendation: 'Look at it only if it searches one large collection for every item of another.',
                studyReference: 'Study 04, BM-05',
                empiricalSpeedup: 'None by itself',
                confidence: 0.2,
              });
            }
          }
        }

        // Sequential await in loop
        if (t.isAwaitExpression(path.parent) && isInsideLoop(path)) {
          issues.push({
            id: '', rule: 'loop/sequential-await', category: 'loop', severity: 'low',
            file: filePath, line: loc.line, column: loc.column,
            title: 'await inside a loop',
            description:
              'Each pass waits for the one before. Often that is the point: writes in order, a limit on load, ' +
              'one connection or transaction, or stopping at the first failure. Where the passes do not depend ' +
              'on each other, they can run together.',
            snippet: snippetAt(content, loc.line),
            recommendation: 'If the passes are independent, use one query for all items, or run them together with a limit. `Promise.all` over an unbounded list can exhaust connections, and it does not stop at the first failure.',
            studyReference: 'Study 04, BM-03',
            empiricalSpeedup: 'Up to the number of passes run at once',
            confidence: 0.3,
          });
        }
      },

      ForStatement(path: any) {
        const issue = nestedLoopIssue(path, content, filePath, 'for-loop');
        if (issue) issues.push(issue);
      },

      ForOfStatement(path: any) {
        const issue = nestedLoopIssue(path, content, filePath, 'for-of');
        if (issue) issues.push(issue);
      },
    });
  } catch {
    // AST traversal failed — skip
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Rule exports
// ---------------------------------------------------------------------------

export const loopRules: RuleDefinition[] = [
  {
    id: 'loop/array-scan-in-loop', name: 'Array Scan in Loop', category: 'loop', severity: 'medium', experimental: true,
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectRepeatedWork,
  },
  {
    id: 'loop/accumulator-copy', name: 'Accumulator Copy', category: 'loop', severity: 'medium', experimental: true,
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectRepeatedWork,
  },
  {
    id: 'loop/sequential-await', name: 'Sequential Await in Loop', category: 'loop', severity: 'low', experimental: 'by-id',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectLoopShapes,
  },
  {
    id: 'loop/nested-loops', name: 'Nested Loops', category: 'loop', severity: 'low', experimental: 'by-id',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectLoopShapes,
  },
  {
    id: 'loop/nested-array-methods', name: 'Nested Array Methods', category: 'loop', severity: 'low', experimental: 'by-id',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectLoopShapes,
  },
  {
    id: 'loop/regex-in-loop', name: 'Regex in Loop', category: 'loop', severity: 'low', experimental: 'by-id',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectLoopShapes,
  },
  {
    id: 'loop/json-parse-in-loop', name: 'JSON.parse in Loop', category: 'loop', severity: 'low', experimental: 'by-id',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectLoopShapes,
  },
];
