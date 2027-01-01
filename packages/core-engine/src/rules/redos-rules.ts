/**
 * ReDoS rules — derived from Study 10, rebuilt in Stage 2 of the ReDoS story
 * (empirical-study/stories/07-redos).
 *
 *   redos/dangerous-pattern  — a regex whose work explodes with the length of its input
 *   redos/regex-user-input   — such a regex, applied to data from a request
 *
 * What counts as explosive is worked out in regex-backtracking.ts and has been checked
 * against V8. Most regexes that can be made slow need tens of thousands of characters
 * (`/\s+$/`), so by itself a pattern is reported only if a few thousand are enough. On
 * request data that can be that long, the slower kind is reported too, outside a default scan.
 *
 * Before that, dangerous-pattern matched shapes in the pattern's text, and
 * regex-user-input reported every regex near a name like `data`, safe or not.
 */

import traverse from '@babel/traverse';
import { findBacktracking, type Backtracking } from './regex-backtracking';
import type { RuleDefinition, DiagnosticIssue } from '../types';

const JS_PATTERNS = ['*.js', '*.ts', '*.jsx', '*.tsx', '*.mjs'];

/** Longest input at which a pattern is reported on its own, in a request body (Express's JSON limit is 100 kB), and in
 *  the rest of a request: Node refuses one whose address and headers together are over 16 KB. */
export const SHORT = 2000;
export const BODY = 100000;
export const HEAD = 16384;

// Code that does not run in a product, as in the resource and memory rules.
const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)(test|tests|__tests__|spec|specs|__mocks__|__fixtures__|fixtures|cypress|e2e|integration-tests?|test-utils?)(/|$)`,
  String.raw`[._-](test|spec|e2e|stories|bench)\.[cm]?[jt]sx?$`,
  String.raw`(^|/)(examples?|samples?|sandbox|playground|benchmarks?|demos?|docs?|website)(/|$)`,
  String.raw`(^|/)(scripts|bin|build-?tools|vendors?|third[_-]?party|\.[^/]+)(/|$)|\.min\.[cm]?js$|(^|/)jquery[.\w-]*\.js$`,
  String.raw`(^|/)(gulpfile|gruntfile|[\w.-]+\.config)\.[cm]?[jt]s$`,
].join('|'), 'i');

function looksMinified(content: string): boolean {
  return content.length > 5000 && content.split('\n').some((l) => l.length > 1000);
}

function snippetAt(code: string, line: number): string {
  return (code.split('\n')[line - 1] ?? '').trim().slice(0, 120);
}

const REQUEST = new Set(['req', 'request', 'ctx']);
const REQUEST_DATA = new Set(['body', 'rawBody', 'query', 'querystring', 'params', 'headers', 'cookies', 'url', 'originalUrl', 'path', 'hostname', 'search']);
const IN_BODY = new Set(['body', 'rawBody']);
const REQUEST_GETTERS = new Set(['get', 'header', 'param']);

interface Bindings { [name: string]: { node: any; key?: string } | null }

/** `const` and friends, by name; null when a name is declared more than once in the file. */
function collectBindings(ast: any): Bindings {
  const out: Bindings = Object.create(null);
  const put = (name: string, node: any): void => { out[name] = name in out ? null : { node }; };
  traverse(ast, {
    noScope: true,
    VariableDeclarator(p: any) {
      const { id, init } = p.node;
      if (id.type === 'Identifier') put(id.name, init);
      else if (id.type === 'ObjectPattern') for (const x of id.properties) if (x.value?.type === 'Identifier') put(x.value.name, init);
    },
    Function(p: any) { for (const x of p.node.params) if (x.type === 'Identifier') put(x.name, null); },
  });
  return out;
}

/** How long this value can be if it is read from a request, 0 if it is not. Follows one variable. */
function requestLength(node: any, bindings: Bindings, hops = 1): number {
  let n = node;
  for (;;) {
    if (!n) return 0;
    if (n.type === 'LogicalExpression' || n.type === 'BinaryExpression') return Math.max(requestLength(n.left, bindings, hops), requestLength(n.right, bindings, hops));
    if (['TSAsExpression', 'TSNonNullExpression', 'ParenthesizedExpression', 'AwaitExpression'].includes(n.type)) { n = n.expression ?? n.argument; continue; }
    if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') {
      const c = n.callee;
      if (c.type === 'Identifier' && c.name === 'String') { n = n.arguments[0]; continue; }
      if (!c.object) return 0;
      if (c.object.type === 'Identifier' && REQUEST.has(c.object.name) && REQUEST_GETTERS.has(c.property.name)) return HEAD;
      n = c.object; // req.body.name.trim()
      continue;
    }
    if (n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression') {
      const o = n.object;
      const root = (o.type === 'Identifier' && REQUEST.has(o.name)) || (o.property && REQUEST.has(o.property.name));
      if (root && REQUEST_DATA.has(n.property.name)) return IN_BODY.has(n.property.name) ? BODY : HEAD;
      n = o;
      continue;
    }
    if (n.type === 'Identifier' && hops > 0) return requestLength(bindings[n.name]?.node, bindings, hops - 1);
    return 0;
  }
}

/** Pattern and flags of a regex literal or a RegExp() with constant arguments. */
export function regexOf(node: any): { pattern: string; flags: string } | null {
  if (node?.type === 'RegExpLiteral') return { pattern: node.pattern, flags: node.flags };
  if ((node?.type !== 'NewExpression' && node?.type !== 'CallExpression') || node.callee?.name !== 'RegExp') return null;
  const [p, f] = node.arguments;
  const text = (a: any): string | null => (a?.type === 'StringLiteral' ? a.value : a?.type === 'TemplateLiteral' && !a.expressions.length ? a.quasis[0].value.cooked : null);
  const pattern = p?.type === 'RegExpLiteral' ? p.pattern : text(p);
  const flags = f ? text(f) : p?.type === 'RegExpLiteral' ? p.flags : '';
  return pattern === null || flags === null ? null : { pattern, flags };
}

const HOW: Record<Backtracking['kind'], string> = {
  exponential: 'can read the same text in more than one way inside a repeated part, so every extra character multiplies the work',
  polynomial: 'has several repeated parts that can match the same text, so the engine tries every way to divide it between them',
};
function about(n: number): string {
  const size = Math.pow(10, Math.max(1, Math.floor(Math.log10(n))));
  return (Math.ceil(n / size) * size).toLocaleString('en-US');
}
const ADVICE: Record<Backtracking['kind'], string> = {
  exponential: 'Give each text only one way to match: do not repeat a group that itself starts or ends with a repeat, as in (a+)+, and do not let alternatives overlap, as in (a|a)*. Limiting the length of the input does not help here, because a short text is enough.',
  polynomial: 'Let neighbouring repeats match different characters, for example [^,]* in place of .* before a comma, or cap the length of the input before matching.',
};

const REGEX_METHODS = new Set(['test', 'exec']);
const STRING_METHODS = new Set(['match', 'matchAll', 'replace', 'replaceAll', 'search', 'split']);

function detectRedosIssues(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast || NOT_PRODUCT_PATH.test(filePath.replace(/\\/g, '/')) || looksMinified(content)) return [];
  const issues: DiagnosticIssue[] = [];

  // For a rewrite: the regex as written, with the call around it if that is a plain test().
  const source = (regex: any, parent: any, call: any): string => {
    const tested = parent?.type === 'MemberExpression' && parent.object === regex && parent.property.name === 'test' && call?.type === 'CallExpression' && call.callee === parent;
    const n = tested && call.end - call.start < 2000 ? call : regex;
    return content.slice(n.start, n.end);
  };
  const report = (node: any, regex: { pattern: string; flags: string }, found: Backtracking, method: string | null, codeBefore: string): void => {
    const loc = node.loc?.start;
    if (!loc) return;
    const shown = regex.pattern.length > 120 ? `${regex.pattern.slice(0, 120)}...` : regex.pattern;
    const short = found.kind === 'exponential' || found.hangsAt <= SHORT;
    issues.push({
      id: '', rule: method ? 'redos/regex-user-input' : 'redos/dangerous-pattern', category: 'redos',
      severity: method ? (found.kind === 'exponential' ? 'critical' : short ? 'high' : 'medium') : found.kind === 'exponential' ? 'high' : 'medium',
      file: filePath, line: loc.line, column: loc.column,
      title: method ? 'Slow regex applied to request data' : 'Regex with runaway backtracking',
      description: `Regex /${shown}/${regex.flags} ${HOW[found.kind]}. ${method ? `'${method}()' applies it to data from a request. ` : ''}About ${about(found.hangsAt)} characters of the wrong text keep it busy for a second.`,
      snippet: snippetAt(content, loc.line),
      recommendation: ADVICE[found.kind],
      codeBefore,
      studyReference: 'Study 10',
      confidence: found.kind === 'exponential' ? 0.95 : short ? 0.9 : 0.7,
      // The slow kind, which only request data can make long enough, is left out of a default scan: 0 of 5 were real on
      // applications that the rules had not seen.
      ...(short ? {} : { experimental: true as const }),
    });
  };

  try {
    let bindings: Bindings | null = null;
    const names = (): Bindings => (bindings ??= collectBindings(ast));
    const onRequest = new Set<any>(); // regexes already reported with their input

    traverse(ast, {
      noScope: true,
      'CallExpression|OptionalCallExpression'(path: any) {
        const { callee, arguments: args } = path.node;
        const method = callee?.property?.name;
        const onRegex = REGEX_METHODS.has(method);
        if (!onRegex && !STRING_METHODS.has(method)) return;
        const [regexNode, input] = onRegex ? [callee.object, args[0]] : [args[0], callee.object];
        const held = regexNode?.type === 'Identifier' ? names()[regexNode.name]?.node : regexNode;
        const regex = regexOf(held);
        const longest = regex ? requestLength(input, names()) : 0;
        if (!regex || !longest) return;
        const found = findBacktracking(regex.pattern, regex.flags);
        if (!found || (found.kind === 'polynomial' && found.hangsAt > longest)) return;
        onRequest.add(held);
        report(path.node, regex, found, method, held === regexNode ? source(held, onRegex ? callee : null, path.node) : source(held, null, null));
      },
    });
    traverse(ast, {
      noScope: true,
      'RegExpLiteral|NewExpression|CallExpression'(path: any) {
        const node = path.node;
        if (onRequest.has(node) || (node.type === 'RegExpLiteral' && path.parent.callee?.name === 'RegExp')) return;
        const regex = regexOf(node);
        if (!regex) return;
        const found = findBacktracking(regex.pattern, regex.flags);
        if (found && (found.kind === 'exponential' || found.hangsAt <= SHORT)) report(node, regex, found, null, source(node, path.parent, path.parentPath?.parent));
      },
    });
  } catch {
    // AST traversal failed — skip
  }
  return issues;
}

export const redosRules: RuleDefinition[] = [
  {
    id: 'redos/dangerous-pattern', name: 'Dangerous Regex Pattern', category: 'redos', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectRedosIssues,
  },
  {
    id: 'redos/regex-user-input', name: 'Slow Regex on Request Data', category: 'redos', severity: 'critical',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectRedosIssues,
  },
];
