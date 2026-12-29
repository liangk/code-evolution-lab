/**
 * What the memory rules read from a file: who makes a registration and how often,
 * what holds it, and whether a removal can remove it. Shared by memory-rules.ts,
 * which reports, and memory-fix.ts, which rewrites.
 */

// ---------------------------------------------------------------------------
// A small tree walk with parents. No Babel scope: a scope-less nested traverse
// throws inside a rule and silently drops the rest of the file (found in the
// Resource Leaks story).
// ---------------------------------------------------------------------------

export type Node = any;
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'extra', 'errors', 'tokens', 'comments']);

export function walk(node: Node, visit: (n: Node) => void, parents?: Map<Node, Node>): void {
  visit(node);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) if (c && typeof c.type === 'string') { parents?.set(c, node); walk(c, visit, parents); }
    } else if (child && typeof child.type === 'string') { parents?.set(child, node); walk(child, visit, parents); }
  }
}

export const isFn = (n: Node) => !!n && /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(n.type);
export const isCall = (n: Node) => n?.type === 'CallExpression' || n?.type === 'OptionalCallExpression';
export const isMember = (n: Node) => n?.type === 'MemberExpression' || n?.type === 'OptionalMemberExpression';

/** Strip casts, `!`, parentheses and `await`. */
export function bare(n: Node): Node {
  while (n && /^(TSAsExpression|TSNonNullExpression|TSTypeAssertion|TSSatisfiesExpression|ParenthesizedExpression|AwaitExpression)$/.test(n.type)) n = n.expression ?? n.argument;
  return n;
}
/** `a.b.c`, `this.x`; '' for anything that is not a plain path. */
export function pathText(raw: Node): string {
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
export function calleeName(n: Node): string {
  const c = bare(n?.callee);
  if (c?.type === 'Identifier') return c.name;
  return isMember(c) && !c.computed ? c.property?.name ?? '' : '';
}
export const keyName = (n: Node): string => n?.key?.name ?? n?.key?.value ?? n?.key?.id?.name ?? '';

// ---------------------------------------------------------------------------
// Who makes the registration, and how often
// ---------------------------------------------------------------------------

export type Owner =
  | { kind: 'effect'; node: Node }
  | { kind: 'hook'; node: Node; name: string }      // a Vue mount hook, or a use* function
  | { kind: 'class'; node: Node; method: string }   // a component class
  | { kind: 'options'; node: Node; name: string };  // Vue options or a directive

export const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
export const VUE_MOUNT = new Set(['onMounted', 'onBeforeMount', 'onActivated']);
const OPTION_MOUNT = new Set(['mounted', 'created', 'beforeMount', 'activated', 'bind', 'inserted', 'beforeCreate']);
export const TEARDOWN = new Set([
  'componentWillUnmount', 'ngOnDestroy', 'disconnectedCallback', 'unmounted', 'beforeUnmount', 'beforeDestroy',
  'destroyed', 'deactivated', 'unbind', 'dispose', 'destroy', 'teardown', 'cleanup', 'onDestroy', 'onUnmount', 'willDestroy',
]);
const COMPONENT_BASE = /(^|\.)\w*(Component|Element)$/;
export const COMPONENT_DECORATOR = new Set(['Component', 'Directive', 'Pipe']);

export function decorator(cls: Node, names: Set<string>): Node | null {
  return (cls.decorators ?? []).map((d: Node) => d.expression).find((e: Node) => names.has(calleeName(e))) ?? null;
}
export function componentKind(cls: Node): 'angular' | 'class' | null {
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
export const ROOT_FILE = /(^|\/)(_?app|main|_layout|layout|root|bootstrap|app\.component|_document)\.[cm]?[jt]sx?$/i;

export class FileModel {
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

export const GLOBAL_TARGET = /^((window|globalThis|self)(\.(visualViewport|document|document\.(body|documentElement)))?|document(\.(body|documentElement|defaultView))?)$/;

export function listenerTarget(m: FileModel, call: Node): string {
  const c = bare(call.callee);
  const t = isMember(c) ? pathText(c.object) : 'window';
  return m.aliases.get(t) ?? t;
}
export const literal = (n: Node): string | null => (n?.type === 'StringLiteral' ? n.value : n?.type === 'TemplateLiteral' && !n.expressions.length ? n.quasis[0].value.cooked : null);
/** A new function each time it is evaluated: an inline one, `.bind()`, a factory call. */
export const isNewFunction = (n: Node) => isFn(n) || isCall(n);

/** Is `h` in the removal meant to be `handler`, as far as the text tells? */
export function sameIntent(m: FileModel, handler: Node, h: Node): boolean {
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
export function capture(opt: Node): boolean | null {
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
export function selfRemoving(opt: Node): boolean {
  if (!opt || opt.type === 'BooleanLiteral') return false;
  if (opt.type !== 'ObjectExpression') return true;
  return opt.properties.some((p: Node) => p.type === 'SpreadElement' || ['once', 'signal'].includes(keyName(p)));
}

export type Removal = 'none' | 'works' | 'other-function' | 'other-capture';

export function listenerRemoval(m: FileModel, call: Node, target: string): Removal {
  const [event, handler, opt] = call.arguments;
  const name = literal(event);
  let verdict: Removal = 'none';
  for (const r of m.calls) {
    if (calleeName(r) !== 'removeEventListener') continue;
    const [e, h, o] = r.arguments;
    const other = literal(e);
    // A named constant (Events.ACTIVATE) with another handler is another listener.
    if (other === null && isMember(bare(e)) && !bare(e).computed && pathText(h) && pathText(handler) && pathText(h) !== pathText(handler)) continue;
    // Two named constants with different names are two events.
    if (other === null && name === null && [e, event].every((x) => isMember(bare(x)) && !bare(x).computed && pathText(x)) && pathText(e) !== pathText(event)) continue;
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

export const ENDS_ITSELF = /^(take|first|last|single|find|takeUntil|takeWhile|takeUntilDestroyed|untilDestroyed|untilComponentDestroyed|takeUntilDestroy|toPromise|elementAt|timeout|bindToLifecycle|\w*[uU]ntil\w*)$/;
const LONG_LIVED_TYPE = /(Service|Store|Facade|Router|State|Manager|Query|Bus)$/;

/** The chain a `.subscribe()` hangs on, from its root, and the operators in it. */
export function chain(call: Node): { root: Node; links: string[]; ends: boolean } {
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
export function injected(cls: Node): Map<string, string> {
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
export function longLivedSource(m: FileModel, call: Node, cls: Node): string | null {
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
