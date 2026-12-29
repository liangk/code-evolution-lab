/**
 * Memory leak rules — derived from Study 03, recalibrated in the Memory Leaks
 * story (empirical-study/stories/06-memory-leaks, Stage 2).
 *
 * A missing cleanup is a leak only if three things hold: the registration is not
 * removed on some path, something that outlives its owner holds it, and it is
 * made again and again. Up to 1.6.0 these rules asked only the first, by looking
 * for a cleanup word nearby, and about 92% of what they reported in product code
 * was not a leak. They now report a registration only when all three can be
 * read from the file:
 *
 *   held     a listener or observer on window, document, body or <html>; an
 *            interval; a subscription to a store, the router or a service's
 *            stream. Not: an element the component renders, a one-shot timeout.
 *   repeats  made in an effect, a mount hook, a component class or a custom hook.
 *   removed  a removal counts only if it can remove this registration: the same
 *            event, the same function reference, the same capture flag, and for
 *            an interval one that runs at unmount.
 *
 *   memory/missing-effect-cleanup      in a React effect
 *   memory/missing-lifecycle-cleanup   in a Vue, Angular or class mount hook
 *   memory/missing-event-removal       a listener, elsewhere, or with a removal
 *                                      that cannot work
 *   memory/missing-timer-cleanup       an interval, elsewhere, or cleared only by
 *                                      an event handler
 *   memory/missing-subscription        a subscription in an Angular class
 *   memory/missing-observer-disconnect an observer on document, body or <html>
 */

import type { RuleDefinition, DiagnosticIssue, Severity } from '../types';

const JS_PATTERNS = ['*.js', '*.ts', '*.jsx', '*.tsx', '*.mjs'];

// Code that does not run in a product, as in resource-rules.ts. Kept here rather
// than in the shared walker (decided 2026-12-24): a walker change would move
// every category's published figures.
const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)(test|tests|__tests__|spec|specs|__fixtures__|fixtures|cypress|e2e|integration-tests|playwright|testing)(/|$)`,
  String.raw`[._-](test|spec|e2e|stories|story)\.[cm]?[jt]sx?$`,
  // docs/, docs-ui/, react-examples/, documentation-site/, cubejs-playground/ ...
  String.raw`(^|/)([\w.]+[-_])*(examples?|samples?|sandbox|playgrounds?|benchmarks?|demos?|showcases?|docs?|documentation|e2e|website|storybook|stories)([-_][\w.-]+)?(/|$)`,
  String.raw`(^|/)\.storybook/|[.-]example\.[cm]?[jt]sx?$|^templates?/`,
  String.raw`(^|/)(scripts|bin)(/|$)`,
  String.raw`^(tools|etc|dev)/`,
  String.raw`(^|/)(vendors?|third[-_]party|\.yarn)(/|$)|\.min\.[cm]?js$`,
].join('|'), 'i');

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

// ---------------------------------------------------------------------------
// A small tree walk with parents. No Babel scope: a scope-less nested traverse
// throws inside a rule and silently drops the rest of the file (found in the
// Resource Leaks story).
// ---------------------------------------------------------------------------

type Node = any;
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'extra', 'errors', 'tokens', 'comments']);

function walk(node: Node, visit: (n: Node) => void, parents?: Map<Node, Node>): void {
  visit(node);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) if (c && typeof c.type === 'string') { parents?.set(c, node); walk(c, visit, parents); }
    } else if (child && typeof child.type === 'string') { parents?.set(child, node); walk(child, visit, parents); }
  }
}

const isFn = (n: Node) => !!n && /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(n.type);
const isCall = (n: Node) => n?.type === 'CallExpression' || n?.type === 'OptionalCallExpression';
const isMember = (n: Node) => n?.type === 'MemberExpression' || n?.type === 'OptionalMemberExpression';

/** Strip casts, `!`, parentheses and `await`. */
function bare(n: Node): Node {
  while (n && /^(TSAsExpression|TSNonNullExpression|TSTypeAssertion|TSSatisfiesExpression|ParenthesizedExpression|AwaitExpression)$/.test(n.type)) n = n.expression ?? n.argument;
  return n;
}
/** `a.b.c`, `this.x`; '' for anything that is not a plain path. */
function pathText(raw: Node): string {
  const n = bare(raw);
  if (!n) return '';
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'ThisExpression') return 'this';
  if (isMember(n) && !n.computed) {
    const o = pathText(n.object);
    const p = n.property?.name ?? (n.property?.type === 'PrivateName' ? `#${n.property.id?.name}` : '');
    return o && p ? `${o}.${p}` : '';
  }
  return '';
}
function calleeName(n: Node): string {
  const c = bare(n?.callee);
  if (c?.type === 'Identifier') return c.name;
  return isMember(c) && !c.computed ? c.property?.name ?? '' : '';
}
const keyName = (n: Node): string => n?.key?.name ?? n?.key?.value ?? n?.key?.id?.name ?? '';

// ---------------------------------------------------------------------------
// Who makes the registration, and how often
// ---------------------------------------------------------------------------

type Owner =
  | { kind: 'effect'; node: Node }
  | { kind: 'hook'; node: Node; name: string }      // a Vue mount hook, or a use* function
  | { kind: 'class'; node: Node; method: string }   // a component class
  | { kind: 'options'; node: Node; name: string };  // Vue options or a directive

const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
const VUE_MOUNT = new Set(['onMounted', 'onBeforeMount', 'onActivated']);
const OPTION_MOUNT = new Set(['mounted', 'created', 'beforeMount', 'activated', 'bind', 'inserted', 'beforeCreate']);
const TEARDOWN = new Set([
  'componentWillUnmount', 'ngOnDestroy', 'disconnectedCallback', 'unmounted', 'beforeUnmount', 'beforeDestroy',
  'destroyed', 'deactivated', 'unbind', 'dispose', 'destroy', 'teardown', 'cleanup', 'onDestroy', 'onUnmount', 'willDestroy',
]);
const COMPONENT_BASE = /(^|\.)\w*(Component|Element)$/;
const COMPONENT_DECORATOR = new Set(['Component', 'Directive', 'Pipe']);

function decorator(cls: Node, names: Set<string>): Node | null {
  return (cls.decorators ?? []).map((d: Node) => d.expression).find((e: Node) => names.has(calleeName(e))) ?? null;
}
function componentKind(cls: Node): 'angular' | 'class' | null {
  if (decorator(cls, COMPONENT_DECORATOR)) return 'angular';
  if (COMPONENT_BASE.test(pathText(cls.superClass))) return 'class';
  // Any other class that removes listeners when it is torn down: it is made and
  // thrown away, and says so.
  let removes = false;
  for (const k of cls.body.body) {
    if (isFn(k) && TEARDOWN.has(keyName(k))) walk(k, (c) => { if (isCall(c) && calleeName(c) === 'removeEventListener') removes = true; });
  }
  return removes ? 'class' : null;
}

/** Mounted once for the life of the page: an effect in it runs once. */
const ROOT_FILE = /(^|\/)(_?app|main|_layout|layout|root|bootstrap|app\.component|_document)\.[cm]?[jt]sx?$/i;

class FileModel {
  readonly parents = new Map<Node, Node>();
  readonly calls: Node[] = [];
  readonly news: Node[] = [];
  readonly names = new Map<string, number>();
  /** Names bound at module level, and names bound anywhere. */
  readonly moduleNames = new Set<string>();
  readonly bound = new Set<string>();
  readonly aliases = new Map<string, string>();
  private readonly fields = new Map<string, number>();
  constructor(readonly file: string, readonly code: string, ast: Node) {
    walk(ast.program ?? ast, (n) => {
      if (isCall(n)) this.calls.push(n);
      else if (n.type === 'NewExpression') this.news.push(n);
      else if (n.type === 'Identifier') this.names.set(n.name, (this.names.get(n.name) ?? 0) + 1);
      if (/^Class(Private|Accessor)?Property$/.test(n.type)) this.fields.set(keyName(n), (this.fields.get(keyName(n)) ?? 0) + 1);
      if (n.type === 'VariableDeclarator') {
        this.bind(n.id);
        // const body = document.body;
        const to = pathText(n.init);
        if (n.id.type === 'Identifier' && GLOBAL_TARGET.test(to)) this.aliases.set(n.id.name, to);
      }
      else if (isFn(n)) { if (n.id) this.bound.add(n.id.name); n.params.forEach((p: Node) => this.bind(p)); }
      else if (/^Import\w*Specifier$/.test(n.type)) this.bound.add(n.local.name);
    }, this.parents);
    for (const raw of (ast.program ?? ast).body ?? []) {
      const d = /^Export(Named|Default)Declaration$/.test(raw.type) ? raw.declaration : raw;
      if (d?.type === 'FunctionDeclaration' && d.id) this.moduleNames.add(d.id.name);
      if (d?.type === 'VariableDeclaration') for (const v of d.declarations) if (v.id?.name) this.moduleNames.add(v.id.name);
      if (d?.type === 'ImportDeclaration') for (const sp of d.specifiers) this.moduleNames.add(sp.local.name);
    }
  }
  private bind(p: Node): void {
    if (!p) return;
    if (p.type === 'Identifier') this.bound.add(p.name);
    else if (p.type === 'ObjectPattern') p.properties.forEach((x: Node) => this.bind(x.value ?? x.argument));
    else if (p.type === 'ArrayPattern') p.elements.forEach((x: Node) => this.bind(x));
    else if (p.type === 'AssignmentPattern') this.bind(p.left);
    else if (p.type === 'TSParameterProperty') this.bind(p.parameter);
  }
  /** Times a name is mentioned beyond the assignment that sets it and a field declaration. */
  reads(path: string): number {
    const name = path.split('.').pop()!.replace(/^#/, '');
    return (this.names.get(name) ?? 0) - (this.fields.get(name) ?? 0) - 1;
  }
  text(n: Node): string { return n ? this.code.slice(n.start, n.end).replace(/\s+/g, ' ') : ''; }
  up(n: Node): Node { return this.parents.get(n); }
  *ancestors(n: Node): Generator<Node> { for (let p = this.up(n); p; p = this.up(p)) yield p; }
  inside(n: Node, outer: Node): boolean { for (const a of this.ancestors(n)) if (a === outer) return true; return false; }

  /** The innermost thing that is mounted and unmounted around this call. */
  owner(n: Node): Owner | null {
    for (const p of this.ancestors(n)) {
      if (isFn(p)) {
        const q = this.up(p);
        if (isCall(q) && q.arguments[0] === p) {
          if (EFFECTS.has(calleeName(q))) return { kind: 'effect', node: p };
          if (VUE_MOUNT.has(calleeName(q))) return { kind: 'hook', node: p, name: calleeName(q) };
        }
        const name = p.id?.name ?? (p.type === 'ObjectMethod' ? keyName(p) : q?.type === 'VariableDeclarator' ? q.id?.name : q?.type === 'ObjectProperty' ? keyName(q) : '');
        const obj = p.type === 'ObjectMethod' ? q : q?.type === 'ObjectProperty' ? this.up(q) : null;
        if (obj && OPTION_MOUNT.has(name)) return { kind: 'options', node: obj, name };
      }
      if (p.type === 'ClassDeclaration' || p.type === 'ClassExpression') {
        if (!componentKind(p)) return null;
        let method = '';
        for (const m of [n, ...this.ancestors(n)]) if (this.up(m) === p.body) { method = keyName(m); if (m.static) return null; break; }
        return { kind: 'class', node: p, method };
      }
    }
    return null;
  }
  inFunction(n: Node): boolean { for (const p of this.ancestors(n)) if (isFn(p)) return true; return false; }

  /**
   * Behind a flag that is set on the way in (`if (!installed) { installed = true; ...`):
   * made once, however often the function runs.
   */
  onlyOnce(n: Node): boolean {
    let fn: Node = null;
    for (const p of this.ancestors(n)) if (isFn(p)) { fn = p; break; }
    if (!fn) return false;
    const set: string[] = [];
    const tests: string[] = [];
    const local = new Set<string>();
    walk(fn, (c) => {
      if (c.type === 'VariableDeclarator' && c.id.type === 'Identifier') local.add(c.id.name);
      if (c.type === 'AssignmentExpression' && c.operator === '=' && bare(c.right)?.type === 'BooleanLiteral' && c.right.value) set.push(pathText(c.left).split('.').pop() || '');
      if (c.type === 'IfStatement') tests.push(this.text(c.test));
    });
    return set.some((name) => name && !local.has(name) && !new RegExp(`\\b${name} = false`).test(this.code) && tests.some((t) => t.includes(name)));
  }

  /** Where the value of a call goes: dropped, kept under a name, or elsewhere. */
  result(n: Node): { kind: 'dropped' } | { kind: 'name'; name: string } | { kind: 'elsewhere' } {
    let node = n;
    let p = this.up(n);
    while (p && /^(TSAsExpression|TSNonNullExpression|ParenthesizedExpression|TSTypeAssertion)$/.test(p.type)) { node = p; p = this.up(p); }
    if (p?.type === 'ExpressionStatement') return { kind: 'dropped' };
    if (p?.type === 'UnaryExpression' && p.operator === 'void') return { kind: 'dropped' };
    if (p?.type === 'VariableDeclarator' && p.id?.type === 'Identifier') return { kind: 'name', name: p.id.name };
    if (p?.type === 'AssignmentExpression' && p.right === node && p.operator === '=') {
      const name = pathText(p.left);
      if (name) return { kind: 'name', name };
    }
    return { kind: 'elsewhere' };
  }

  clearedByGlobalListener(clear: Node): boolean {
    const names: string[] = [];
    for (const p of this.ancestors(clear)) {
      if (!isFn(p)) continue;
      const q = this.up(p);
      names.push(keyName(p) || p.id?.name || (q?.type === 'AssignmentExpression' ? pathText(q.left).split('.').pop()! : keyName(q) || q?.id?.name || ''));
    }
    return this.calls.some((c) => calleeName(c) === 'addEventListener' && GLOBAL_TARGET.test(listenerTarget(this, c)) && names.includes(pathText(c.arguments[1]).split('.').pop() || '-'));
  }

  /** Methods of a class or options object that run at teardown, and what they call on `this`. */
  teardownBodies(owner: Node): Node[] {
    const members: Node[] = owner.type === 'ObjectExpression' ? owner.properties : owner.body.body;
    const methods = new Map<string, Node>();
    const add = (m: Node) => { const v = m.value ?? m; if (isFn(v)) methods.set(keyName(m), v); };
    for (const m of members) {
      add(m);
      if (keyName(m) === 'methods' && m.value?.type === 'ObjectExpression') m.value.properties.forEach(add);
    }
    const seen = new Set<string>();
    const queue = [...methods.keys()].filter((k) => TEARDOWN.has(k));
    while (queue.length) {
      const k = queue.pop()!;
      if (seen.has(k)) continue;
      seen.add(k);
      walk(methods.get(k), (c) => {
        const t = isCall(c) ? pathText(c.callee) : '';
        const m = t.startsWith('this.') ? t.slice(5) : '';
        if (methods.has(m)) queue.push(m);
      });
    }
    const bodies = [...seen].map((k) => methods.get(k)!);
    // destroyRef.onDestroy(() => ...), this.disposables.push(() => ...), register(...)
    for (const c of this.calls) {
      if (!/^(on\w*(Destroy\w*|Unmount\w*|Dispose|Cleanup)|add|push|register\w*|tryOnScopeDispose)$/.test(calleeName(c)) || !this.inside(c, owner)) continue;
      for (const a of c.arguments) {
        if (isFn(a)) { bodies.push(a); walk(a, (x) => { const t = isCall(x) ? pathText(x.callee) : ''; const k = t.startsWith('this.') ? t.slice(5) : ''; if (methods.has(k)) bodies.push(methods.get(k)!); }); }
      }
    }
    return bodies;
  }
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

const GLOBAL_TARGET = /^((window|globalThis|self)(\.(visualViewport|document|document\.(body|documentElement)))?|document(\.(body|documentElement|defaultView))?)$/;

function listenerTarget(m: FileModel, call: Node): string {
  const c = bare(call.callee);
  const t = isMember(c) ? pathText(c.object) : 'window';
  return m.aliases.get(t) ?? t;
}
const literal = (n: Node): string | null => (n?.type === 'StringLiteral' ? n.value : n?.type === 'TemplateLiteral' && !n.expressions.length ? n.quasis[0].value.cooked : null);
/** A new function each time it is evaluated: an inline one, `.bind()`, a factory call. */
const isNewFunction = (n: Node) => isFn(n) || isCall(n);

/** Is `h` in the removal meant to be `handler`, as far as the text tells? */
function sameIntent(m: FileModel, handler: Node, h: Node): boolean {
  if (m.text(handler) === m.text(h)) return true;
  const base = (n: Node) => (isCall(n) && calleeName(n) === 'bind' ? pathText(bare(n.callee).object) : pathText(n));
  const a = base(handler), b = base(h);
  if (a && b) return a === b;
  const [inline, name] = isFn(handler) ? [handler, b] : isFn(h) ? [h, a] : [null, ''];
  if (!inline || !name) return isFn(handler) && isFn(h);
  let called = false;                                        // (e) => this.onMove(e) and this.onMove
  walk(inline, (c) => { if (isCall(c) && pathText(c.callee).split('.').pop() === name.split('.').pop()) called = true; });
  return called;
}

/** The capture flag of a listener's options; null when it cannot be read. */
function capture(opt: Node): boolean | null {
  if (!opt) return false;
  if (opt.type === 'BooleanLiteral') return opt.value;
  if (opt.type === 'ObjectExpression') {
    if (opt.properties.some((p: Node) => p.type === 'SpreadElement')) return null;
    const c = opt.properties.find((p: Node) => keyName(p) === 'capture');
    return !c ? false : c.value?.type === 'BooleanLiteral' ? c.value.value : null;
  }
  return null;
}
/** Removed by its options, or possibly so. */
function selfRemoving(opt: Node): boolean {
  if (!opt || opt.type === 'BooleanLiteral') return false;
  if (opt.type !== 'ObjectExpression') return true;
  return opt.properties.some((p: Node) => p.type === 'SpreadElement' || ['once', 'signal'].includes(keyName(p)));
}

type Removal = 'none' | 'works' | 'other-function' | 'other-capture';

function listenerRemoval(m: FileModel, call: Node, target: string): Removal {
  const [event, handler, opt] = call.arguments;
  const name = literal(event);
  let verdict: Removal = 'none';
  for (const r of m.calls) {
    if (calleeName(r) !== 'removeEventListener') continue;
    const [e, h, o] = r.arguments;
    const other = literal(e);
    // A named constant (Events.ACTIVATE) with another handler is another listener.
    if (other === null && isMember(bare(e)) && !bare(e).computed && pathText(h) && pathText(handler) && pathText(h) !== pathText(handler)) continue;
    // An event read from a variable or a loop may be this one.
    if (other === null) return 'works';
    if (name === null) continue;
    if (other !== name) continue;
    const on = listenerTarget(m, r);
    if (on !== target && GLOBAL_TARGET.test(on)) continue;
    if (on !== target) return 'works';                       // a variable that may hold the target
    if (handler.type === 'FunctionExpression' && handler.id && pathText(h) === handler.id.name) return 'works';   // removes itself
    if (isNewFunction(h) || isNewFunction(handler)) {
      if (verdict === 'none' && sameIntent(m, handler, h)) verdict = 'other-function';
      continue;
    }
    if (m.text(h) !== m.text(handler)) {
      // Different names can still be one function (a wrapper, an alias).
      return 'works';
    }
    const a = capture(opt), b = capture(o);
    if (a !== null && b !== null && a !== b) { verdict = 'other-capture'; continue; }
    return 'works';
  }
  return verdict;
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

const ENDS_ITSELF = /^(take|first|last|single|find|takeUntil|takeWhile|takeUntilDestroyed|untilDestroyed|untilComponentDestroyed|takeUntilDestroy|toPromise|elementAt|timeout|bindToLifecycle|\w*[uU]ntil\w*)$/;
const LONG_LIVED_TYPE = /(Service|Store|Facade|Router|State|Manager|Query|Bus)$/;

/** The chain a `.subscribe()` hangs on, from its root, and the operators in it. */
function chain(call: Node): { root: Node; links: string[]; ends: boolean } {
  const links: string[] = [];
  let ends = false;
  let n = bare(bare(call.callee).object);
  for (;;) {
    if (isCall(n)) {
      const name = calleeName(n);
      links.unshift(`${name}()`);
      if (ENDS_ITSELF.test(name)) ends = true;
      if (name === 'pipe') walk(n, (c) => { if (isCall(c) && ENDS_ITSELF.test(calleeName(c))) ends = true; });
      if (!isMember(bare(n.callee))) return { root: n, links, ends };
      n = bare(bare(n.callee).object);
    } else if (isMember(n)) { links.unshift(n.property?.name ?? ''); n = bare(n.object); }
    else return { root: n, links, ends };
  }
}

/** Constructor parameters and `inject()` fields of an Angular class, with their types. */
function injected(cls: Node): Map<string, string> {
  const out = new Map<string, string>();
  const typeName = (n: Node) => n?.typeAnnotation?.typeAnnotation?.typeName?.name ?? '';
  for (const m of cls.body.body) {
    if (m.type === 'ClassMethod' && m.kind === 'constructor') {
      for (const p of m.params) {
        const id = p.type === 'TSParameterProperty' ? p.parameter : p;
        const node = id?.type === 'AssignmentPattern' ? id.left : id;
        if (node?.name) out.set(node.name, typeName(node));
      }
    }
    const v = bare(m.value);
    if (m.type === 'ClassProperty' && isCall(v) && calleeName(v) === 'inject') out.set(keyName(m), pathText(v.arguments[0]));
  }
  return out;
}

/** What long-lived stream an Angular class subscribes to, or null if that cannot be read. */
function longLivedSource(m: FileModel, call: Node, cls: Node): string | null {
  const { root, links, ends } = chain(call);
  if (ends) return null;
  const parts = root?.type === 'ThisExpression' ? links : root?.type === 'Identifier' ? [root.name, ...links] : [];
  const [service, first] = parts;
  const type = service ? injected(cls).get(service) : undefined;
  if (type === undefined || !first) return null;
  // Provided by the component itself: it goes with the component.
  const own = decorator(cls, COMPONENT_DECORATOR)?.arguments?.[0]?.properties?.filter((p: Node) => /providers$/i.test(keyName(p))) ?? [];
  if (type && own.some((p: Node) => m.text(p).includes(type))) return null;
  if (type === 'ActivatedRoute') return first === 'parent' && /^(params|queryParams|paramMap|queryParamMap|data|url)$/.test(parts[2] ?? '') ? 'the parent route' : null;
  if (!LONG_LIVED_TYPE.test(type)) return null;
  if (type === 'Router') return first === 'events' ? 'router.events' : null;
  if (/Store$/.test(type) && /^(select|pipe)\(\)$/.test(first)) return 'the store';
  // A stream the service keeps, not a call that makes a new one (a request).
  if (/\$$|^on[A-Z]\w*$/.test(first)) return `${type}.${first}`;
  return null;
}

// ---------------------------------------------------------------------------
// The detector
// ---------------------------------------------------------------------------

const OBSERVERS = new Set(['IntersectionObserver', 'MutationObserver', 'ResizeObserver']);

function detectMemoryIssues(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  if (!ast || NOT_PRODUCT_PATH.test(filePath)) return [];
  if (!/addEventListener|setInterval|\.subscribe\b|(Intersection|Mutation|Resize)Observer/.test(content)) return [];
  if (looksMinified(content)) return [];
  const m = new FileModel(filePath, content, ast);
  const lines = content.split('\n');
  const issues: DiagnosticIssue[] = [];
  const rootFile = ROOT_FILE.test(filePath);

  const report = (rule: string, severity: Severity, node: Node, title: string, description: string, recommendation: string, confidence: number) => {
    const loc = node.loc?.start;
    if (!loc) return;
    issues.push({
      id: '', rule: `memory/${rule}`, category: 'memory', severity, file: filePath, line: loc.line, column: loc.column,
      title, description, snippet: (lines[loc.line - 1] ?? '').trim().slice(0, 120), recommendation, studyReference: 'Study 03', confidence,
    });
  };
  const ruleFor = (o: Owner, otherwise: string) => (o.kind === 'effect' ? 'missing-effect-cleanup' : o.kind === 'hook' || o.kind === 'options' || /^(componentDidMount|ng\w+|constructor|connectedCallback)$/.test(o.method) ? 'missing-lifecycle-cleanup' : otherwise);
  const where = (o: Owner) => (o.kind === 'effect' ? 'every time the effect runs' : 'for every instance mounted');

  // ---- listeners on window, document, body, <html> ----
  const added = new Map<Node, Set<string>>();
  for (const call of m.calls) {
    if (calleeName(call) !== 'addEventListener' || call.arguments.length < 2) continue;
    const target = listenerTarget(m, call);
    if (!GLOBAL_TARGET.test(target) || selfRemoving(call.arguments[2])) continue;
    if (bare(call.callee).type === 'Identifier' && m.bound.has('addEventListener')) continue;
    // One function for the whole module: adding it again does nothing.
    const handler = bare(call.arguments[1]);
    if (handler.type === 'Identifier' && m.moduleNames.has(handler.name)) continue;
    if (m.onlyOnce(call)) continue;
    const event = literal(call.arguments[0]);
    const removal = listenerRemoval(m, call, target);
    if (removal === 'works') continue;
    if (removal !== 'none') {
      if (!m.inFunction(call)) continue;
      const why = removal === 'other-function'
        ? 'removeEventListener is given a different function than addEventListener was (a new arrow function or a new .bind() is a new function), so it removes nothing.'
        : 'It is added and removed with a different capture flag, so removeEventListener does not find it.';
      report('missing-event-removal', 'high', call, `'${event}' listener on ${target} is never removed: the removal does not match`, `${why} The listener, and everything it closes over, stays on ${target}.`,
        removal === 'other-function' ? 'Keep one reference to the handler and pass it to both calls.' : 'Pass the same capture option to both calls.', 0.9);
      continue;
    }
    const owner = m.owner(call);
    if (!owner || (rootFile && owner.kind !== 'options')) continue;
    // The same listener again (a cleanup that adds instead of removing): the
    // browser keeps one, and it is reported where it was first added.
    const same = [target, m.text(call.arguments[0]), m.text(handler), String(capture(call.arguments[2]))].join('|');
    const seen = added.get(owner.node) ?? new Set<string>();
    added.set(owner.node, seen);
    if (seen.has(same) && pathText(handler)) continue;
    seen.add(same);
    report(ruleFor(owner, 'missing-event-removal'), 'high', call, `${event ? `'${event}' listener` : 'Listener'} on ${target} is never removed`,
      `Nothing in this file removes it. ${target} outlives the component, so one more listener stays ${where(owner)}, with everything it closes over.`,
      'Remove it at unmount with the same function reference, or pass an AbortController signal.', 0.8);
  }

  // ---- intervals ----
  const clears = m.calls.filter((c) => calleeName(c) === 'clearInterval' || calleeName(c) === 'clearTimeout');
  for (const call of m.calls) {
    const callee = pathText(call.callee);
    if (callee !== 'window.setInterval' && (callee !== 'setInterval' || m.bound.has('setInterval'))) continue;
    if (m.onlyOnce(call)) continue;
    const owner = m.owner(call);
    if (!owner || (rootFile && owner.kind !== 'options')) continue;
    const kept = m.result(call);
    if (kept.kind === 'elsewhere') continue;
    if (kept.kind === 'name') {
      const short = kept.name.split('.').pop()!;
      const matching = clears.filter((c) => pathText(c.arguments[0]).split('.').pop() === short);
      if (matching.length) {
        // Cleared, but only by a handler that need not run before unmount.
        if ((owner.kind !== 'class' && owner.kind !== 'options') || !kept.name.startsWith('this.')) continue;
        const inCallback = matching.some((c) => m.inside(c, call));
        const teardown = m.teardownBodies(owner.node);
        const atTeardown = matching.some((c) => teardown.some((b) => m.inside(c, b)));
        const outside = matching.some((c) => !m.inside(c, owner.node));
        // Cleared by a listener on window or document, which still fires after unmount.
        const byGlobal = matching.some((c) => m.clearedByGlobalListener(c));
        if (inCallback || atTeardown || outside || byGlobal) continue;
        report('missing-timer-cleanup', 'medium', call, `Interval ${kept.name} is not cleared at unmount`,
          `${kept.name} is cleared in this class, but not from a teardown method. If the component goes first, the interval runs for ever and keeps the instance.`,
          'Clear it in the teardown method too.', 0.7);
        continue;
      }
      // Read anywhere else, it may be cleared by whoever reads it.
      if (m.reads(kept.name) > 0) continue;
    }
    report(ruleFor(owner, 'missing-timer-cleanup'), 'high', call, 'Interval is never cleared',
      `Nothing can clear it: the id is ${kept.kind === 'dropped' ? 'not kept' : 'never used'}. One more interval runs ${where(owner)}, and keeps everything it closes over.`,
      'Keep the id and call clearInterval at unmount.', 0.85);
  }

  // ---- subscriptions ----
  for (const call of m.calls) {
    if (calleeName(call) !== 'subscribe' || !isMember(bare(call.callee)) || !call.arguments.length) continue;
    const owner = m.owner(call);
    if (owner?.kind !== 'class' || componentKind(owner.node) !== 'angular' || rootFile) continue;
    const kept = m.result(call);
    if (kept.kind === 'elsewhere') continue;
    if (kept.kind === 'name' && m.reads(kept.name) > 0) continue;
    const source = longLivedSource(m, call, owner.node);
    if (!source) continue;
    report('missing-subscription', 'high', call, `Subscription to ${source} is never ended`,
      `${source} outlives the component and does not complete, so it keeps one more subscriber, and the component behind it, for every instance.`,
      'Add takeUntilDestroyed(), or keep the subscription and unsubscribe in ngOnDestroy, or use the async pipe.', 0.85);
  }

  // ---- observers on document, body, <html> ----
  for (const made of m.news) {
    if (!OBSERVERS.has(pathText(made.callee).replace(/^window\./, ''))) continue;
    const owner = m.owner(made);
    if (!owner || rootFile) continue;
    const kept = m.result(made);
    const p = m.up(made);
    let global = '';
    if (isMember(p) && p.property?.name === 'observe') global = pathText(m.up(p)?.arguments?.[0]);
    else if (kept.kind === 'name') {
      const mine = m.calls.filter((c) => isMember(bare(c.callee)) && pathText(bare(c.callee).object) === kept.name);
      if (mine.some((c) => calleeName(c) !== 'observe')) continue;
      if (m.reads(kept.name) > mine.length) continue;
      global = mine.map((c) => pathText(c.arguments[0])).find((t) => GLOBAL_TARGET.test(t) || t === 'document.head') ?? '';
    }
    if (!GLOBAL_TARGET.test(global) && global !== 'document.head') continue;
    report(ruleFor(owner, 'missing-observer-disconnect'), 'high', made, `${made.callee.name ?? 'Observer'} on ${global} is never disconnected`,
      `${global} outlives the component and keeps its observers, so one more stays ${where(owner)}.`, 'Call disconnect() at unmount.', 0.85);
  }

  return issues.sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------
// Rule exports
// ---------------------------------------------------------------------------

export const memoryRules: RuleDefinition[] = [
  {
    id: 'memory/missing-effect-cleanup', name: 'Missing useEffect Cleanup', category: 'memory', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectMemoryIssues,
  },
  {
    id: 'memory/missing-event-removal', name: 'Missing Event Listener Removal', category: 'memory', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectMemoryIssues,
  },
  {
    id: 'memory/missing-timer-cleanup', name: 'Missing Timer Cleanup', category: 'memory', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectMemoryIssues,
  },
  {
    id: 'memory/missing-subscription', name: 'Missing Subscription Cleanup', category: 'memory', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectMemoryIssues,
  },
  {
    id: 'memory/missing-observer-disconnect', name: 'Missing Observer Disconnect', category: 'memory', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectMemoryIssues,
  },
  {
    id: 'memory/missing-lifecycle-cleanup', name: 'Missing Lifecycle Cleanup', category: 'memory', severity: 'high',
    filePatterns: JS_PATTERNS, needsAst: true, detect: detectMemoryIssues,
  },
];
