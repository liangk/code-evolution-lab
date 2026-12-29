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

import { withFixes } from './memory-fix';
import type { Site } from './memory-fix';
import {
  ROOT_FILE, isMember, bare, pathText, calleeName, componentKind, FileModel, GLOBAL_TARGET, listenerTarget, literal, capture, selfRemoving, listenerRemoval, Removal, longLivedSource,
} from './memory-model';
import type { Node, Owner } from './memory-model';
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
// The detector
// ---------------------------------------------------------------------------

const OBSERVERS = new Set(['IntersectionObserver', 'MutationObserver', 'ResizeObserver']);

function detectMemoryIssues(filePath: string, content: string, ast: any): DiagnosticIssue[] {
  return findLeaks(filePath, content, ast, true);
}

/** `fix`: work out a rewrite for each finding. Off when a rewrite is being checked. */
function findLeaks(filePath: string, content: string, ast: any, fix: boolean): DiagnosticIssue[] {
  if (!ast || NOT_PRODUCT_PATH.test(filePath)) return [];
  if (!/addEventListener|setInterval|\.subscribe\b|(Intersection|Mutation|Resize)Observer/.test(content)) return [];
  if (looksMinified(content)) return [];
  const m = new FileModel(filePath, content, ast);
  const lines = content.split('\n');
  const issues: DiagnosticIssue[] = [];
  const sites: Site[] = [];
  const rootFile = ROOT_FILE.test(filePath);

  const report = (rule: string, severity: Severity, node: Node, title: string, description: string, recommendation: string, confidence: number, site: Omit<Site, 'issue' | 'node'>) => {
    const loc = node.loc?.start;
    if (!loc) return;
    const issue: DiagnosticIssue = {
      id: '', rule: `memory/${rule}`, category: 'memory', severity, file: filePath, line: loc.line, column: loc.column,
      title, description, snippet: (lines[loc.line - 1] ?? '').trim().slice(0, 120), recommendation, studyReference: 'Study 03', confidence,
    };
    issues.push(issue);
    sites.push({ issue, node, ...site });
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
        removal === 'other-function' ? 'Keep one reference to the handler and pass it to both calls.' : 'Pass the same capture option to both calls.', 0.9, { kind: 'listener', owner: m.owner(call), removal });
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
      'Remove it at unmount with the same function reference, or pass an AbortController signal.', 0.8, { kind: 'listener', owner, removal });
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
          'Clear it in the teardown method too.', 0.7, { kind: 'interval', owner, name: kept.name });
        continue;
      }
      // Read anywhere else, it may be cleared by whoever reads it.
      if (m.reads(kept.name) > 0) continue;
    }
    report(ruleFor(owner, 'missing-timer-cleanup'), 'high', call, 'Interval is never cleared',
      `Nothing can clear it: the id is ${kept.kind === 'dropped' ? 'not kept' : 'never used'}. One more interval runs ${where(owner)}, and keeps everything it closes over.`,
      'Keep the id and call clearInterval at unmount.', 0.85, { kind: 'interval', owner, name: kept.kind === 'name' ? kept.name : undefined });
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
      'Add takeUntilDestroyed(), or keep the subscription and unsubscribe in ngOnDestroy, or use the async pipe.', 0.85, { kind: 'subscription', owner });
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
      `${global} outlives the component and keeps its observers, so one more stays ${where(owner)}.`, 'Call disconnect() at unmount.', 0.85, { kind: 'observer', owner, name: kept.kind === 'name' ? kept.name : undefined });
  }

  if (fix && sites.length) withFixes(m, sites, (code, tree) => findLeaks(filePath, code, tree, false));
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
