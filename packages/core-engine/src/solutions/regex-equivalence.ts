/**
 * Do two regexes accept exactly the same strings? Decided, not sampled: both are run as
 * automata over one character per class they tell apart, until every pair of states has
 * been compared. Samples miss what they do not reach, such as the 101st character that
 * separates `(a{1,100})*` from `(a{1,100})?`.
 *
 *   'whole'   the strings that match from the first character to the last
 *   'search'  the strings in which test() finds a match
 *
 * Says nothing about which match exec() picks or what the groups hold. Returns null when
 * it cannot decide: lookarounds, backreferences, or too many states.
 */

import { Parser, accepts, type Node, type Ranges } from '../rules/regex-backtracking';

const MAX_NFA = 3000, MAX_PAIRS = 6000, MAX_WORK = 2e7, MAX_CHARS = 400;
type Assert = Extract<Node, { t: 'assert' }>['k'];
class Undecided extends Error {}

interface State { free: number[]; when?: { k: Assert; to: number }; on?: { set: Ranges; to: number } }

/** Thompson's construction: states from 0, the last one accepts. */
function automaton(root: Node): State[] {
  const states: State[] = [{ free: [] }];
  const add = (): number => { if (states.length > MAX_NFA) throw new Undecided(); return states.push({ free: [] }) - 1; };
  const build = (n: Node, from: number): number => {
    switch (n.t) {
      case 'char': { const to = add(); const mid = add(); states[from].free.push(mid); states[mid].on = { set: n.set, to }; return to; }
      case 'assert': { const to = add(); const mid = add(); states[from].free.push(mid); states[mid].when = { k: n.k, to }; return to; }
      case 'seq': return n.of.reduce((at, x) => build(x, at), from);
      case 'group': return build(n.of, from);
      case 'alt': { const to = add(); for (const x of n.of) { const start = add(); states[from].free.push(start); states[build(x, start)].free.push(to); } return to; }
      case 'rep': {
        let at = from;
        for (let i = 0; i < n.min; i++) at = build(n.of, at);
        if (n.max === Infinity) {
          const loop = add(), to = add();
          states[at].free.push(loop);
          states[loop].free.push(to);
          const start = add();
          states[loop].free.push(start);
          states[build(n.of, start)].free.push(loop);
          return to;
        }
        const to = add();
        for (let i = n.min; i < n.max; i++) { states[at].free.push(to); at = build(n.of, at); }
        states[at].free.push(to);
        return to;
      }
      default: throw new Undecided();
    }
  };
  const end = build(root, 0);
  const accept = add();
  states[end].free.push(accept);
  return states;
}

const isWord = (c: number): boolean => c >= 0 && /\w/.test(String.fromCharCode(c));
const isLine = (c: number): boolean => c >= 0 && !/./.test(String.fromCharCode(c));

/** One character for each way the classes, `\b` and `^`/`$` divide the alphabet. */
function classes(sets: Ranges[], ignoreCase: boolean): number[] {
  const edges = new Set([0, 10, 11, 13, 14, 48, 58, 65, 91, 95, 96, 97, 123, 0x2028, 0x202a, 0xffff]);
  for (const set of sets) for (const [a, b] of set) { edges.add(a); if (a) edges.add(a - 1); edges.add(b); if (b < 0xffff) edges.add(b + 1); }
  if (ignoreCase) for (const c of [...edges]) { const s = String.fromCharCode(c); edges.add(s.toLowerCase().charCodeAt(0)); edges.add(s.toUpperCase().charCodeAt(0)); }
  if (edges.size > MAX_CHARS) throw new Undecided();
  const out = new Map<string, number>();
  for (const c of edges) {
    const key = sets.map((s) => (accepts(s, c, ignoreCase) ? 1 : 0)).join('') + isWord(c) + isLine(c);
    if (!out.has(key)) out.set(key, c);
  }
  return [...out.values()];
}

export function sameLanguage(a: string, b: string, flags: string, mode: 'whole' | 'search'): boolean | null {
  try {
    const parsers = [a, b].map((s) => new Parser(s, flags));
    const nfas = parsers.map((p) => automaton(p.parse()));
    const ignoreCase = flags.includes('i'), multiline = flags.includes('m');
    const chars = classes(parsers.flatMap((p) => p.chars.map((c) => c.set)), ignoreCase);
    const END = -1;
    let work = 0;

    const holds = (k: Assert, before: number, after: number): boolean =>
      k === '^' ? before === END || (multiline && isLine(before))
        : k === '$' ? after === END || (multiline && isLine(after))
          : (isWord(before) !== isWord(after)) === (k === 'b');
    /** Everything reachable without reading, between these two characters. */
    const spread = (nfa: State[], from: number[], before: number, after: number): Set<number> => {
      const seen = new Set(from), todo = [...from];
      for (let s = todo.pop(); s !== undefined; s = todo.pop()) {
        if (++work > MAX_WORK) throw new Undecided();
        const { free, when } = nfa[s];
        for (const t of free) if (!seen.has(t)) { seen.add(t); todo.push(t); }
        if (when && !seen.has(when.to) && holds(when.k, before, after)) { seen.add(when.to); todo.push(when.to); }
      }
      return seen;
    };

    // A state of the comparison: where each automaton can be, whether it has already found
    // a match, and what kind of character came last.
    interface Side { at: number[]; done: boolean }
    const start: Side = { at: [0], done: false };
    const queue: Array<[Side, Side, number]> = [[start, start, END]];
    const seen = new Set<string>();
    const kind = (c: number): string => (c === END ? 'e' : `${isWord(c)}${isLine(c)}`);
    for (let i = 0; i < queue.length; i++) {
      const [x, y, before] = queue[i];
      if (i > MAX_PAIRS) throw new Undecided();
      for (const c of [END, ...chars]) {
        const next = [x, y].map((side, k): Side => {
          if (side.done) return side;
          const nfa = nfas[k], here = spread(nfa, side.at, before, c), accept = here.has(nfa.length - 1);
          if (mode === 'search' && accept) return { at: [], done: true };
          if (c === END) return { at: [], done: accept };
          const at = new Set<number>(mode === 'search' ? [0] : []);
          for (const s of here) { const on = nfa[s].on; if (on && accepts(on.set, c, ignoreCase)) at.add(on.to); }
          return { at: [...at].sort((p, q) => p - q), done: false };
        });
        if (c === END) { if (next[0].done !== next[1].done) return false; continue; }
        if (next[0].done && next[1].done) continue;
        const key = `${next.map((s) => (s.done ? 'd' : s.at.join())).join('|')}|${kind(c)}`;
        if (!seen.has(key)) { seen.add(key); queue.push([next[0], next[1], c]); }
      }
    }
    return true;
  } catch {
    return null;
  }
}
