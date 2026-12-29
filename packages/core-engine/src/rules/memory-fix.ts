/**
 * Rewrites for the memory rules.
 *
 * A leak is often fixed in two places (where the listener is added and where it
 * should be removed), so a fix here is a set of edits inside one construct: the
 * effect, the method or the statement that covers them all. `codeBefore` is that
 * construct as written, `codeAfter` the same with the edits applied: paste one
 * over the other and the finding is gone. `withFixes` proves that for each fix by
 * running the rules on the edited file, and drops the ones that do not pass.
 *
 * Where a fix does not fit in one construct (a handler bound twice in two methods,
 * an import that is missing), it gives a note that says what to change, and no code.
 */

import { parse } from '@babel/parser';
import type { DiagnosticIssue } from '../types';
import { REFACTOR_PREFIX } from '../solutions/blocking-io-generator';
import {
  FileModel, GLOBAL_TARGET, TEARDOWN, VUE_MOUNT, bare, calleeName, capture, componentKind, decorator, injected,
  isCall, isFn, isMember, isNewFunction, keyName, listenerTarget, literal, pathText, sameIntent, walk,
} from './memory-model';
import type { Node, Owner, Removal } from './memory-model';

export interface Site {
  issue: DiagnosticIssue;
  kind: 'listener' | 'interval' | 'subscription' | 'observer';
  node: Node;
  owner: Owner | null;
  /** listener: what is wrong with its removal */
  removal?: Removal;
  /** interval or observer: the name its value is kept under */
  name?: string;
}

interface Edit { start: number; end: number; text: string }
interface Fix {
  cover: Node;
  edits: Edit[];
  /** Statements for the cleanup of this effect callback. */
  cleanup?: { fn: Node; line: string };
  what: string;
}
const note = (text: string) => ({ note: text });
type Plan = Fix | { note: string };

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const isBlock = (n: Node) => n?.type === 'BlockStatement' || n?.type === 'Program';
const isAsync = (fn: Node) => !!fn.async || !!fn.generator;

function functionOf(m: FileModel, n: Node): Node | null {
  for (const p of m.ancestors(n)) if (isFn(p)) return p;
  return null;
}
/** The statement around `n` that stands directly in `block`. */
function statementIn(m: FileModel, n: Node, block: Node): Node | null {
  for (let c = n, p = m.up(n); p; c = p, p = m.up(p)) if (p === block) return c;
  return null;
}
function statementOf(m: FileModel, n: Node): Node {
  let c = n;
  for (const p of m.ancestors(n)) { if (isBlock(p) || p.type === 'SwitchCase') return c; c = p; }
  return c;
}
/** The whole construct a reader would replace: an effect call, a method, a function. */
function construct(m: FileModel, n: Node): Node {
  const fn = functionOf(m, n);
  if (!fn) return statementOf(m, n);
  const up = m.up(fn);
  if (isCall(up) && up.arguments[0] === fn) return statementOf(m, up);
  // The cleanup returned from an effect: the effect.
  if (up?.type === 'ReturnStatement') return construct(m, up);
  if (/Method$/.test(fn.type) || fn.type === 'FunctionDeclaration') return fn;
  return statementOf(m, n);
}
const lineCount = (m: FileModel, n: Node) => m.code.slice(n.start, n.end).split('\n').length;

function indentAt(m: FileModel, pos: number): string {
  const line = m.code.slice(m.code.lastIndexOf('\n', pos - 1) + 1, pos);
  return /^[ \t]*/.exec(line)![0];
}
/** Names declared inside `scope` but outside `except`. */
function declaredIn(scope: Node, except: Node): Set<string> {
  const out = new Set<string>();
  const add = (p: Node) => { if (p) walk(p, (x) => { if (x.type === 'Identifier') out.add(x.name); }); };
  const visit = (n: Node) => {
    if (n === except) return;
    if (n.type === 'VariableDeclarator') add(n.id);
    if (isFn(n)) { n.params.forEach(add); if (n.id) add(n.id); }
    if (n.type === 'CatchClause') add(n.param);
    for (const k of Object.keys(n)) {
      if (k === 'loc' || /omments$/.test(k)) continue;
      const c = n[k];
      if (Array.isArray(c)) c.forEach((x: Node) => { if (x && typeof x.type === 'string') visit(x); });
      else if (c && typeof c.type === 'string') visit(c);
    }
  };
  visit(scope);
  return out;
}
function mentions(n: Node, names: Set<string>): boolean {
  let hit = false;
  walk(n, (x) => { if (x.type === 'Identifier' && names.has(x.name)) hit = true; });
  return hit;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Events whose handler would lose its parameter type when it is given a name. */
const DOCUMENT_EVENTS = new Set(['visibilitychange', 'fullscreenchange', 'selectionchange', 'pointerlockchange', 'readystatechange', 'DOMContentLoaded']);
const TYPED_EVENTS = /^(abort|blur|focus(in|out)?|change|input|submit|click|dblclick|auxclick|contextmenu|copy|cut|paste|wheel|scroll|resize|load|error|key(down|up|press)|mouse\w+|pointer(cancel|down|enter|leave|move|out|over|up)|touch\w+|drag\w*|drop|transition\w+|animation\w+|message|storage|online|offline|popstate|hashchange|beforeunload|unload|pagehide|pageshow)$/;

/** Does the file end its statements with semicolons? */
function semicolons(m: FileModel): boolean {
  const ends = m.code.match(/;[ \t]*\r?$/gm)?.length ?? 0;
  return ends > m.code.split('\n').length / 10;
}
/** `const name = handler;`, written to stand before the statement `at`. */
function hoist(m: FileModel, name: string, handler: Node, event: string | null, target: string, at: Node): Edit {
  const from = indentAt(m, handler.start);
  const to = indentAt(m, at.start);
  const extra = from.startsWith(to) ? from.slice(to.length) : '';
  const text = typedHandler(m, handler, event, target).split('\n').map((l, i) => (i && extra && l.startsWith(to + extra) ? to + l.slice(from.length) : l)).join('\n');
  return { start: at.start, end: at.start, text: `const ${name} = ${text}${semicolons(m) ? ';' : ''}\n${to}` };
}

const WINDOW_EVENTS = /^(message|storage|online|offline|popstate|hashchange|beforeunload|unload|pagehide|pageshow)$/;

function typedHandler(m: FileModel, handler: Node, event: string | null, target: string): string {
  const text = m.code.slice(handler.start, handler.end);
  const p = handler.params?.[0];
  if (!/\.tsx?$/.test(m.file) || !isFn(handler) || handler.params.length !== 1 || p.type !== 'Identifier' || p.typeAnnotation) return text;
  const onDocument = /(^|\.)document$/.test(target);
  const onWindow = /^(window|globalThis|self)$/.test(target);
  const map = event && WINDOW_EVENTS.test(event) && !onWindow ? null
    : event && DOCUMENT_EVENTS.has(event) && onDocument ? 'DocumentEventMap'
    : event && TYPED_EVENTS.test(event) ? (onDocument ? 'DocumentEventMap' : onWindow ? 'WindowEventMap' : 'HTMLElementEventMap') : null;
  const type = map ? `${map}['${event}']` : 'Event';
  const at = p.start - handler.start, end = p.end - handler.start;
  const wrapped = text.slice(0, at).includes('(');
  return `${text.slice(0, at)}${wrapped ? '' : '('}${p.name}: ${type}${wrapped ? '' : ')'}${text.slice(end)}`;
}
function freshName(m: FileModel, ...wanted: string[]): string | null {
  return wanted.find((n) => !m.names.has(n)) ?? null;
}
function handlerName(m: FileModel, event: string | null): string | null {
  const words = (event ?? 'event').replace(/^(mouse|key|pointer|touch|before|after|app|page|hash|pop|visibility|fullscreen|selection|context|focus|drag|transition|animation)(?=[a-z])/, '$1-');
  const base = words.replace(/[^A-Za-z0-9]+(\w)?/g, (_, c) => (c ?? '').toUpperCase()).replace(/^\w/, (c) => c.toUpperCase());
  return freshName(m, `on${base}`, `handle${base}`, `on${base}Event`);
}
/** The third argument of a removal: only the capture flag matters to it. */
const removalOptions = (m: FileModel, opt: Node) => (opt && capture(opt) ? `, ${m.text(opt)}` : '');
const receiver = (m: FileModel, call: Node) => { const c = bare(call.callee); return isMember(c) ? m.text(c.object) + '.' : ''; };

/**
 * Can a cleanup be added to this effect, so that it runs whenever the registration
 * was made? Not when the callback returns early after it, or returns something that
 * is not a function written here.
 */
function effectTakesCleanup(m: FileModel, fn: Node, made: Node): boolean {
  if (fn.body.type !== 'BlockStatement' || isAsync(fn) || functionOf(m, made) !== fn) return false;
  const last = fn.body.body[fn.body.body.length - 1];
  let ok = true;
  walk(fn.body, (n) => {
    if (n.type !== 'ReturnStatement' || functionOf(m, n) !== fn) return;
    if (n === last) { if (n.argument && !isFn(n.argument)) ok = false; if (!n.argument) ok = false; } else if (n.argument || n.start > made.start) ok = false;
  });
  return ok && !(last?.type === 'ReturnStatement' && isAsync(last.argument));
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

function planListener(m: FileModel, s: Site): Plan {
  const add = s.node;
  const target = listenerTarget(m, add);
  const [eventArg, handler, opt] = add.arguments;
  const event = literal(eventArg);
  const label = event ? `'${event}'` : m.text(eventArg);
  const sameEvent = (c: Node) => m.text(c.arguments[0]) === m.text(eventArg) || (event !== null && literal(c.arguments[0]) === event);

  if (s.removal === 'other-capture' || s.removal === 'other-function') {
    const removals = m.calls.filter((c) => calleeName(c) === 'removeEventListener' && c.arguments.length > 1 && sameEvent(c) && listenerTarget(m, c) === target && sameIntent(m, handler, c.arguments[1]));
    const [gone] = removals;
    if (!gone || removals.length > 1) return note(`Pass the same function and the same capture option to addEventListener and to every removeEventListener for ${label}.`);
    const [, h] = gone.arguments;
    if (s.removal === 'other-capture') {
      const whole = construct(m, gone);
      // Removed by an update or a click, not at unmount: right, but not the whole story.
      const cls = m.owner(gone);
      const open = cls?.kind === 'class' && componentKind(cls.node) && !m.teardownBodies(cls.node).some((b) => m.inside(gone, b));
      const more = open ? ' This removal does not run at unmount, so call it from the unmount method as well.' : '';
      return {
        cover: lineCount(m, whole) <= 80 ? whole : statementOf(m, gone),
        edits: [{ start: h.end, end: gone.end, text: `${removalOptions(m, opt)})` }],
        what: opt && capture(opt)
          ? `Give removeEventListener the capture option that addEventListener has (${m.text(opt)}).${more}`
          : 'Drop the capture option from removeEventListener, since addEventListener does not have it.' + more,
      };
    }
    // Both in one block: name the function once, use it twice.
    let block: Node = null;
    for (const p of m.ancestors(add)) if (isBlock(p) && m.inside(gone, p)) { block = p; break; }
    const name = handlerName(m, event);
    if (block && block.type !== 'Program' && name) {
      const at = statementIn(m, add, block)!;
      if (!mentions(handler, declaredIn(at, handler)) && at.start < gone.start) {
        return {
          cover: construct(m, add),
          edits: [
            hoist(m, name, handler, event, target, at),
            { start: handler.start, end: handler.end, text: name },
            { start: h.start, end: gone.end, text: `${name}${removalOptions(m, opt)})` },
          ],
          what: `Keep the handler in one constant, ${name}, and pass it to both calls.`,
        };
      }
    }
    const method = [handler, h].map((x) => (isCall(x) && calleeName(x) === 'bind' ? pathText(bare(x.callee).object) : pathText(x))).find((x) => x.startsWith('this.'));
    return note(method
      ? `bind ${method} once, by making it an arrow-function field or with ${method} = ${method}.bind(this) in the constructor, and pass ${method} itself to both addEventListener and removeEventListener for ${label}.`
      : `keep the ${label} handler where both functions can reach it (a field, or a WeakMap keyed by the element), and pass that one reference to both calls.`);
  }

  const o = s.owner!;
  const inline = isNewFunction(handler) || !pathText(handler);
  if (o.kind === 'effect') {
    const effect = m.up(o.node);
    const cover = statementOf(m, effect);
    // The cleanup is there and gets one word wrong.
    for (const c of m.calls) {
      if (c === add || c.arguments.length < 2 || !m.inside(c, o.node) || !sameEvent(c) || inline || m.text(c.arguments[1]) !== m.text(handler)) continue;
      const callee = bare(c.callee);
      if (!isMember(callee)) continue;
      if (calleeName(c) === 'addEventListener' && listenerTarget(m, c) === target && functionOf(m, c) !== o.node) {
        return { cover, edits: [{ start: callee.property.start, end: callee.property.end, text: 'removeEventListener' }], what: 'The cleanup calls addEventListener again; it should call removeEventListener.' };
      }
      if (calleeName(c) === 'removeEventListener' && GLOBAL_TARGET.test(listenerTarget(m, c)) && listenerTarget(m, c) !== target) {
        return { cover, edits: [{ start: callee.object.start, end: callee.object.end, text: receiver(m, add).slice(0, -1) || 'window' }], what: `Remove the listener from ${target}, where it was added.` };
      }
    }
    // Copied and pasted: the cleanup adds this handler, under another event.
    const inCleanup = (c: Node) => m.up(functionOf(m, c))?.type === 'ReturnStatement';
    const twin = inline ? null : m.calls.find((c) => c !== add && calleeName(c) === 'addEventListener' && m.inside(c, o.node) && inCleanup(c) !== inCleanup(add) && m.text(c.arguments[1]) === m.text(handler) && listenerTarget(m, c) === target && !sameEvent(c));
    if (twin && isMember(bare(add.callee)) && isMember(bare(twin.callee))) {
      const [made, wrong] = inCleanup(add) ? [twin, add] : [add, twin];
      const callee = bare(wrong.callee);
      return {
        cover,
        edits: [{ start: callee.property.start, end: callee.property.end, text: 'removeEventListener' }, { start: wrong.arguments[0].start, end: wrong.arguments[0].end, text: m.text(made.arguments[0]) }],
        what: 'The cleanup calls addEventListener again; it should call removeEventListener.',
      };
    }
    if (!effectTakesCleanup(m, o.node, add)) return note(`return a cleanup from the effect that removes the ${label} listener on every path that adds it. An AbortController fits here: pass { signal: controller.signal } to addEventListener, and call controller.abort() in the cleanup.`);
    const at = statementIn(m, add, o.node.body)!;
    // A type error silenced where it is added is there where it is removed, too.
    const quiet = (statementOf(m, add).leadingComments ?? []).map((c: Node) => c.value.trim()).filter((c: string) => /^@ts-(ignore|expect-error)/.test(c)).slice(-1).map((c: string) => `// ${c}\n`).join('');
    const remove = (h: string) => `${quiet}${receiver(m, add)}removeEventListener(${m.text(eventArg)}, ${h}${removalOptions(m, opt)});`;
    if (!inline) {
      const root = pathText(handler).split('.')[0];
      if (root !== 'this' && at !== statementOf(m, add) && declaredIn(at, handler).has(root)) return note(`declare ${root} at the top of the effect, and return a cleanup that removes it from ${target}.`);
      return { cover, edits: [], cleanup: { fn: o.node, line: remove(m.text(handler)) }, what: `Return a cleanup that removes the ${label} listener.` };
    }
    const name = handlerName(m, event);
    if (!name || mentions(handler, declaredIn(at, handler))) return note(`give the ${label} handler a name at the top of the effect, and return a cleanup that removes it from ${target}.`);
    return {
      cover,
      edits: [
        hoist(m, name, handler, event, target, at),
        { start: handler.start, end: handler.end, text: name },
      ],
      cleanup: { fn: o.node, line: remove(name) },
      what: `Give the ${label} handler a name and return a cleanup that removes it.`,
    };
  }

  const line = `${receiver(m, add)}removeEventListener(${m.text(eventArg)}, ${m.text(handler)}${removalOptions(m, opt)});`;
  return atTeardown(m, s, inline ? null : pathText(handler), line, `the ${label} listener on ${target}`, 'keep its handler under a name');
}

// ---------------------------------------------------------------------------
// Teardown of a class, an options object or a composable
// ---------------------------------------------------------------------------

/** Put `line` where the component is torn down; `kept` is the name it depends on. */
function atTeardown(m: FileModel, s: Site, kept: string | null, line: string, thing: string, keep: string): Plan {
  const o = s.owner!;
  const verb = s.kind === 'listener' ? 'remove' : s.kind === 'interval' ? 'clear' : 'disconnect';
  const cap = verb[0].toUpperCase() + verb.slice(1);
  if (o.kind === 'hook') {
    const hook = ['onUnmounted', 'onBeforeUnmount'].find((h) => m.bound.has(h));
    const cb = o.node;
    const local = kept ? declaredIn(cb, null).has(kept.split('.')[0]) : true;
    if (!VUE_MOUNT.has(o.name) || !hook || !kept || local) return note(`${kept && !local ? '' : `${keep} outside ${o.name}, and `}call onUnmounted (imported from 'vue') next to ${o.name} to ${verb} ${thing}.`);
    const st = statementOf(m, m.up(cb));
    const ind = indentAt(m, st.start);
    return { cover: st, edits: [{ start: st.end, end: st.end, text: `\n\n${ind}${hook}(() => {\n${ind}${unit(m)}${line}\n${ind}});` }], what: `${cap} ${thing} in ${hook}.` };
  }
  const members: Node[] = o.node.type === 'ObjectExpression' ? o.node.properties : o.node.body.body;
  const fnOf = (x: Node) => (isFn(x) ? x : isFn(x.value) ? x.value : null);
  const existing = members.find((x) => TEARDOWN.has(keyName(x)) && fnOf(x)?.body?.type === 'BlockStatement' && !x.static);
  const superClass = pathText(o.node.superClass);
  const own = o.kind === 'class' && componentKind(o.node) === 'angular' && m.code.includes('@angular/core') ? 'ngOnDestroy' : /@stencil\/core|stencil-public-runtime/.test(m.code) ? 'disconnectedCallback' : /^((React|Preact)\.)?(Pure)?Component$/.test(superClass) ? 'componentWillUnmount' : null;
  const where = existing ? keyName(existing) : own ?? 'the method that runs at unmount';
  // `this` has to be the component, both here and where the registration is made.
  let plain = false;
  for (const p of m.ancestors(s.node)) { if (p === o.node) break; if (p.type === 'FunctionExpression' && !members.some((x) => x.value === p)) plain = true; }
  if (!kept?.startsWith('this.') || plain) return note(`${keep} (a field of the component), and in ${where} ${verb} ${thing}.`);
  if (existing) {
    const body = fnOf(existing).body;
    const first = body.body[0];
    const ind = first ? indentAt(m, first.start) : indentAt(m, existing.start) + unit(m);
    return { cover: existing, edits: [{ start: body.start + 1, end: body.start + 1, text: `\n${ind}${line}${first ? '' : `\n${indentAt(m, existing.start)}`}` }], what: `${cap} ${thing} in ${keyName(existing)}.` };
  }
  const method = members.find((x) => m.inside(s.node, x));
  if (!own || !method) return note(`in ${where}, ${verb} ${thing}: ${line}`);
  const ind = indentAt(m, method.start);
  return {
    cover: method,
    edits: [{ start: method.end, end: method.end, text: `\n\n${ind}${own}() {\n${ind}${unit(m)}${line}\n${ind}}` }],
    what: `Add ${own}, and ${verb} ${thing} there.`,
  };
}

/** One level of indentation, as the file has it. */
function unit(m: FileModel): string {
  if ((m.code.match(/\n\t/g)?.length ?? 0) > (m.code.match(/\n {2}/g)?.length ?? 0)) return '\t';
  const depths = [...m.code.matchAll(/\n( +)\S/g)].map((d) => d[1].length).filter((n) => n > 1);
  return ' '.repeat(Math.min(4, Math.max(2, Math.min(...depths, 4))));
}

// ---------------------------------------------------------------------------
// Intervals, observers, subscriptions
// ---------------------------------------------------------------------------

function planInterval(m: FileModel, s: Site): Plan {
  const o = s.owner!;
  const clear = `${receiver(m, s.node)}clearInterval`;
  if (o.kind === 'effect') {
    const st = statementIn(m, s.node, o.node.body);
    const direct = st && (st === statementOf(m, s.node)) && effectTakesCleanup(m, o.node, s.node);
    const name = s.name ?? freshName(m, 'timer', 'intervalId', 'intervalTimer');
    if (!direct || !name) return note('keep the id of the interval at the top of the effect, and return a cleanup that calls clearInterval with it.');
    return {
      cover: statementOf(m, m.up(o.node)),
      edits: s.name ? [] : [{ start: st.start, end: st.start, text: `const ${name} = ` }],
      cleanup: { fn: o.node, line: `${clear}(${name});` },
      what: 'Keep the id of the interval and return a cleanup that clears it.',
    };
  }
  // Started from a timeout: clearing the interval alone leaves the timeout, which starts it again.
  const fn = o.kind === 'class' || o.kind === 'options' ? [...m.ancestors(s.node)].filter(isFn).pop() : null;
  const delayed = fn && m.calls.some((c) => calleeName(c) === 'setTimeout' && m.inside(c, fn));
  if (delayed) return note('keep the ids of both the interval and the setTimeout that starts it, and clear both when the component is unmounted. Clearing only the interval is not enough: a pending timeout would start it again.');
  return atTeardown(m, s, s.name ?? null, `if (${s.name}) ${clear}(${s.name});`, 'the interval', 'keep the id of the interval');
}

function planObserver(m: FileModel, s: Site): Plan {
  const o = s.owner!;
  if (o.kind === 'effect' && s.name && effectTakesCleanup(m, o.node, s.node) && statementIn(m, s.node, o.node.body) === statementOf(m, s.node)) {
    return { cover: statementOf(m, m.up(o.node)), edits: [], cleanup: { fn: o.node, line: `${s.name}.disconnect();` }, what: 'Return a cleanup that disconnects the observer.' };
  }
  if (o.kind === 'effect') return note('keep the observer at the top of the effect, and return a cleanup that calls disconnect() on it.');
  return atTeardown(m, s, s.name ?? null, `${s.name}.disconnect();`, 'the observer', 'keep the observer');
}

function planSubscription(m: FileModel, s: Site): Plan {
  const cls = s.owner!.node;
  const calls = m.calls.filter((c) => m.inside(c, cls));
  let op: string | null = null;
  let what = '';
  if (m.bound.has('untilDestroyed') && decorator(cls, new Set(['UntilDestroy']))) {
    op = 'untilDestroyed(this)'; what = 'End it with untilDestroyed(this), as the class does elsewhere.';
  }
  if (!op && m.bound.has('takeUntil')) {
    // A subject the class already completes: takeUntil(this.x), and this.x.next() in ngOnDestroy.
    const down = m.teardownBodies(cls);
    const subject = calls.filter((c) => calleeName(c) === 'takeUntil').map((c) => pathText(c.arguments[0]))
      .find((x) => x.startsWith('this.') && calls.some((c) => pathText(c.callee) === `${x}.next` && down.some((b) => m.inside(c, b))));
    if (subject) { op = `takeUntil(${subject})`; what = `End it with takeUntil(${subject}), which ngOnDestroy already fires.`; }
  }
  if (!op && m.bound.has('takeUntilDestroyed')) {
    const ref = [...injected(cls)].find(([, type]) => type === 'DestroyRef')?.[0];
    const here = (s.owner as any).method === 'constructor' && functionOf(m, s.node)?.kind === 'constructor';
    if (here || ref) { op = `takeUntilDestroyed(${here ? '' : `this.${ref}`})`; what = 'End it with takeUntilDestroyed.'; }
  }
  const source = bare(s.node.callee).object;
  if (!op) return note(`end the subscription with the component. Angular 16 and later: import takeUntilDestroyed from '@angular/core/rxjs-interop', add the field destroyRef = inject(DestroyRef), and put .pipe(takeUntilDestroyed(this.destroyRef)) before .subscribe(). Earlier versions: keep the subscription in a field and unsubscribe in ngOnDestroy.`);
  const st = statementOf(m, s.node);
  const piped = isCall(source) && calleeName(source) === 'pipe' && source.arguments.length ? source.arguments[source.arguments.length - 1] : null;
  return {
    cover: lineCount(m, st) <= 40 ? st : source,
    edits: [piped ? { start: piped.end, end: piped.end, text: `, ${op}` } : { start: source.end, end: source.end, text: `.pipe(${op})` }],
    what,
  };
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

/** The edits that add these statements to the cleanup of an effect callback. */
function cleanupEdits(m: FileModel, fn: Node, all: string[]): Edit[] {
  const body = fn.body.body;
  const last = body[body.length - 1];
  const ind = indentAt(m, body[0].start);
  const one = unit(m);
  const semi = semicolons(m) ? (l: string) => l : (l: string) => l.replace(/;$/, '');
  const lines = all.map(semi).flatMap((l) => l.split('\n'));
  if (last.type !== 'ReturnStatement') {
    return [{ start: last.end, end: last.end, text: `\n\n${ind}return () => {\n${lines.map((l) => `${ind}${one}${l}\n`).join('')}${ind}${semi('};')}` }];
  }
  const back = last.argument.body;
  if (back.type === 'BlockStatement') {
    const end = back.body[back.body.length - 1];
    const deep = end ? indentAt(m, end.start) : ind + one;
    const at = end ? end.end : back.start + 1;
    return [{ start: at, end: at, text: lines.map((l) => `\n${deep}${l}`).join('') + (end || m.code.slice(back.start + 1, back.end - 1).includes('\n') ? '' : `\n${ind}`) }];
  }
  const keep = /^(null|undefined)$/.test(m.text(back)) ? [] : [semi(`${m.code.slice(back.start, back.end)};`)];
  return [{ start: back.start, end: back.end, text: `{\n${[...keep, ...lines].map((l) => `${ind}${one}${l}\n`).join('')}${ind}}` }];
}

function apply(code: string, edits: Edit[], from = 0, to = code.length): string {
  let out = '';
  let at = from;
  for (const e of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) { out += code.slice(at, e.start) + e.text; at = e.end; }
  return out + code.slice(at, to);
}

const PARSE = { sourceType: 'unambiguous' as const, plugins: ['jsx', 'typescript', 'decorators-legacy'] as any[], errorRecovery: true };

/**
 * Add `codeBefore` and `codeAfter`, or a refactor note, to each finding.
 * Findings fixed in the same construct get the same rewrite, which fixes them all.
 */
export function withFixes(m: FileModel, sites: Site[], detect: (code: string, ast: any) => DiagnosticIssue[]): void {
  const groups = new Map<Node, { sites: Site[]; fixes: Fix[] }>();
  for (const s of sites) {
    let plan: Plan;
    try {
      plan = s.kind === 'listener' ? planListener(m, s) : s.kind === 'interval' ? planInterval(m, s) : s.kind === 'observer' ? planObserver(m, s) : planSubscription(m, s);
    } catch { continue; }
    if ('note' in plan) { s.issue.recommendation = `${REFACTOR_PREFIX} ${plan.note}`; continue; }
    const g = groups.get(plan.cover) ?? { sites: [], fixes: [] };
    groups.set(plan.cover, g);
    g.sites.push(s); g.fixes.push(plan);
  }
  const crlf = m.code.includes('\r\n');
  for (const [cover, g] of groups) {
    const edits = new Map<string, Edit>();
    const cleanup = new Map<Node, Set<string>>();
    for (const f of g.fixes) {
      f.edits.forEach((e) => edits.set(`${e.start}|${e.end}|${e.text}`, e));
      if (f.cleanup) (cleanup.get(f.cleanup.fn) ?? cleanup.set(f.cleanup.fn, new Set()).get(f.cleanup.fn)!).add(f.cleanup.line);
    }
    const all = [...edits.values(), ...[...cleanup].flatMap(([fn, lines]) => cleanupEdits(m, fn, [...lines]))]
      .map((e) => (crlf ? { ...e, text: e.text.replace(/\r?\n/g, '\r\n') } : e));
    const sorted = [...all].sort((a, b) => a.start - b.start || a.end - b.end);
    if (sorted.some((e, i) => i > 0 && e.start < sorted[i - 1].end)) continue;
    if (sorted.some((e) => e.start < cover.start || e.end > cover.end)) continue;

    // Proof: the edited file parses, and every finding of this group is gone.
    const after = apply(m.code, sorted);
    let left: DiagnosticIssue[];
    try {
      const ast: any = parse(after, PARSE);
      const before: any = parse(m.code, PARSE);
      if ((ast.errors?.length ?? 0) > (before.errors?.length ?? 0)) continue;
      left = detect(after, ast);
    } catch { continue; }
    if (left.length !== sites.length - g.sites.length) continue;

    const what = [...new Set(g.fixes.map((f) => f.what))].join(' ');
    for (const s of g.sites) {
      s.issue.codeBefore = m.code.slice(cover.start, cover.end);
      s.issue.codeAfter = apply(m.code, sorted, cover.start, cover.end);
      s.issue.recommendation = what;
    }
  }
}
