/**
 * DOM rules. The first version came from Study 08 (dom-pattern-detector.ts); rebuilt in the DOM story
 * (empirical-study/stories/10-dom-manipulation, Stage 2).
 *
 *   dom/innerhtml-append-in-loop : `list.innerHTML += ...` on every pass of a loop
 *
 * EXPERIMENTAL, runs with `--category dom`. The cost is real (about 250 ms for 1,000 elements, against 3), but
 * the pattern is almost gone: 2 findings in 1,204 repositories, and in both the list stays short. At least
 * half of the findings real was the condition, set beforehand, for a default scan.
 *
 * Removed, with what the story found:
 *   dom/manipulation-in-loop : reported appendChild, insertBefore and removeChild in a loop. Chromium does
 *     the layout once, after the loop, so a DocumentFragment saves nothing (3 to 5 ms either way for
 *     1,000 elements). It also reported the loop that fills a DocumentFragment, which was its own advice.
 *   dom/innerhtml-user-input : took any variable called `data` or `value` for user input. A security scanner
 *     that follows the value does this better.
 *   dom/document-write : none of the calls it found in the story's applications was one to change.
 *
 * Not reported on purpose: reading a size and writing a style in the same loop. It costs as much as
 * innerHTML += does, but only 5 of the 82 loops that do it were worth changing. Whether there are ten
 * elements or a thousand, and whether the class that is added changes anything, is not in the code.
 */

import traverse from '@babel/traverse';
import * as t from '@babel/types';
import type { RuleDefinition, DiagnosticIssue } from '../types';

const JS_PATTERNS = ['*.js', '*.jsx', '*.ts', '*.tsx', '*.mjs'];
const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);
const EACH = new Set(['forEach', 'map', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'flatMap', 'each']);
/** A list written out in the code, or a count below this, stays small. In the story's benchmark 100 items take 2 ms. */
const SMALL = 100;

const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)(tests?|__tests__|specs?|__mocks__|__fixtures__|fixtures|cypress|e2e|integration-tests|test-utils)(/|$)`,
  String.raw`[._-](test|spec|e2e|stories|story)\.[cm]?[jt]sx?$`,
  String.raw`(^|/)(examples?|samples?|sandbox|playgrounds?|benchmarks?|demos?|docs?|website|stories|storybook|\.storybook)(/|$)`,
  String.raw`(^|/)(scripts|bin)(/|$)`,
  String.raw`(^|/)(vendor|third_party|\.yarn)(/|$)|[.-]min\.[cm]?js$`,
].join('|'), 'i');

function looksMinified(content: string): boolean {
  return content.split('\n', 2000).some((line) => line.length > 1000);
}

const snippetAt = (code: string, line: number): string => (code.split('\n')[line - 1] ?? '').trim().slice(0, 120);
const short = (s: string, n = 50): string => { const one = s.replace(/\s+/g, ' '); return one.length > n ? `${one.slice(0, n - 3)}...` : one; };
const bare = (n: any): any => (t.isTSNonNullExpression(n) || t.isTSAsExpression(n) || t.isParenthesizedExpression(n) ? bare(n.expression) : n);
const isHtml = (n: any): n is t.MemberExpression => (t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) && !n.computed && t.isIdentifier(n.property) && (n.property.name === 'innerHTML' || n.property.name === 'outerHTML');

/** `x.innerHTML += y`, `x.innerHTML = x.innerHTML + y` or `x.innerHTML = \`${x.innerHTML}...\``. */
function addsToItself(node: t.AssignmentExpression, text: (n: any) => string): boolean {
  const left = bare(node.left);
  if (!isHtml(left)) return false;
  if (node.operator === '+=') return true;
  if (node.operator !== '=') return false;
  const own = text(left);
  let right = bare(node.right);
  if (t.isTemplateLiteral(right)) return right.expressions.some((e) => text(bare(e)) === own);
  while (t.isBinaryExpression(right) && right.operator === '+') {
    if (text(bare(right.right)) === own) return true;
    right = bare(right.left);
  }
  return right !== bare(node.right) && text(right) === own;
}

interface Loop { node: t.Node; items: t.Node | null; count: t.Node | null }

/** The loops around `path` that run it once per pass, from the inside out, up to the function it is in. */
function loopsAround(path: any): Loop[] {
  const out: Loop[] = [];
  for (let p = path; p.parentPath; p = p.parentPath) {
    const up = p.parentPath;
    if (LOOPS.has(up.node.type) && p.key === 'body') {
      out.push({ node: up.node, items: t.isForOfStatement(up.node) || t.isForInStatement(up.node) ? up.node.right : null, count: t.isForStatement(up.node) && t.isBinaryExpression(up.node.test) ? up.node.test.right : null });
    }
    if (p.isFunction?.()) {
      const callee = up.isCallExpression?.() && p.listKey === 'arguments' ? up.node.callee : null;
      if (!(t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) || !t.isIdentifier(callee.property) || !EACH.has(callee.property.name)) break;
      out.push({ node: up.node, items: callee.object, count: null });
    }
  }
  return out;
}

/** Something that the code itself keeps small: a written-out list, or a number. */
function staysSmall(loop: Loop, scope: any): boolean {
  const seen = (n: any): any => {
    let x = bare(n);
    for (let i = 0; i < 3 && t.isIdentifier(x); i++) {
      const b = scope.getBinding(x.name);
      if (!b || b.constantViolations.length || !b.path.isVariableDeclarator() || !b.path.node.init || !t.isIdentifier(b.path.node.id)) break;
      x = bare(b.path.node.init);
    }
    return x;
  };
  if (loop.items) { const x = seen(loop.items); return t.isArrayExpression(x) && x.elements.length < SMALL && !x.elements.some((e) => t.isSpreadElement(e)); }
  if (loop.count) { const x = seen(loop.count); return t.isNumericLiteral(x) && x.value < SMALL; }
  return false;
}

/** The names in `target` that get another value on every pass: `row` in `for (const row of rows) row.innerHTML += ...`. */
function changesPerPass(target: t.Node, loop: Loop, scope: any): boolean {
  let changes = false;
  const { start, end } = loop.node as { start: number; end: number };
  const inside = (n: any): boolean => n && n.start >= start && n.end <= end;
  const look = (n: any): void => {
    if (!n || changes) return;
    if (t.isIdentifier(n)) {
      const b = scope.getBinding(n.name);
      if (b && (inside(b.path.node) || b.constantViolations.some((v: any) => inside(v.node)))) changes = true;
      return;
    }
    if (t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) { look(n.object); if (n.computed) look(n.property); return; }
    if (t.isCallExpression(n)) { look(n.callee); n.arguments.forEach(look); return; }
    if (t.isTemplateLiteral(n)) { n.expressions.forEach(look); return; }
    if (t.isBinaryExpression(n)) { look(n.left); look(n.right); return; }
    if (t.isTSNonNullExpression(n) || t.isTSAsExpression(n)) look(n.expression);
  };
  look(target);
  return changes;
}

function detectAppend(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast || !/(inner|outer)HTML/.test(content) || NOT_PRODUCT_PATH.test(filePath.replace(/\\/g, '/')) || looksMinified(content)) return [];
  const issues: DiagnosticIssue[] = [];
  const text = (n: any): string => content.slice(n.start, n.end).replace(/[\s?!]+/g, '');
  try {
    traverse(ast, {
      AssignmentExpression(path: any) {
        const node = path.node as t.AssignmentExpression;
        if (!addsToItself(node, text)) return;
        const target = (bare(node.left) as t.MemberExpression).object;
        // The loop that adds to one and the same element. In `for (row) for (cell) row.innerHTML += cell` that is the inner one.
        const loop = loopsAround(path).find((l) => !changesPerPass(target, l, path.scope) && !staysSmall(l, path.scope));
        const loc = node.loc?.start;
        if (!loop || !loc) return;
        const name = short(content.slice(target.start as number, target.end as number));
        issues.push({
          id: '', rule: 'dom/innerhtml-append-in-loop', category: 'dom', severity: 'high',
          file: filePath, line: loc.line, column: loc.column,
          title: `${name}.innerHTML is built up in a loop`,
          description:
            `Every pass turns all of \`${name}\` into text, adds to it, and parses it again, so the work grows with the square of the number of passes. ` +
            `In Chromium 1,000 small elements take about 250 ms this way, and 3 ms when they are added once. ` +
            `Each pass also replaces the elements that are there, so their event listeners, focus and scroll position are lost.`,
          snippet: snippetAt(content, loc.line),
          codeBefore: content.slice(loop.node.start as number, loop.node.end as number),
          recommendation:
            'Collect the HTML in an array or a string and set `innerHTML` once after the loop, or call `insertAdjacentHTML(\'beforeend\', html)` on each pass, which leaves the rest alone. ' +
            'Either way, escape text that people wrote.',
          studyReference: 'Study 08 BM-02, DOM story',
          empiricalSpeedup: 'about 80x at 1,000 elements, 4x at 100',
          confidence: 0.6,
        });
      },
    });
  } catch {
    // A name declared twice, or a tree that Babel cannot walk: no findings
  }
  return issues;
}

export const domRules: RuleDefinition[] = [
  {
    id: 'dom/innerhtml-append-in-loop', name: 'innerHTML Built Up in a Loop', category: 'dom', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, experimental: true, detect: detectAppend,
  },
];
