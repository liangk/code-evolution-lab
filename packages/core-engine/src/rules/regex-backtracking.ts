/**
 * Does a regex backtrack out of control?
 *
 * Built in Stage 2 of the ReDoS story (empirical-study/stories/07-redos), where the
 * rule that matched shapes in the pattern's text was right about a third of the time.
 * This one works in two steps:
 *
 *   1. Candidates. The pattern is parsed into the positions that consume a character
 *      and which position can follow which. Two ways to read the same text and come
 *      back to the same position is exponential; several loops in a row over the same
 *      character is polynomial. Both give a text to repeat.
 *   2. Proof. A small backtracking matcher runs the pattern on that text and counts
 *      its steps, with a budget. Only growth it has counted is reported, so anchors,
 *      lookaheads and loops that can never fail need no special cases in step 1.
 *
 * Nothing here runs the regex itself, so a scan cannot hang on what it is looking for.
 * A pattern this cannot parse (the `v` flag's set operations) is not reported.
 */

export interface Backtracking {
  kind: 'exponential' | 'polynomial';
  /** Input length, in characters, at which V8 is expected to need about a second. */
  hangsAt: number;
  /** The text the growth was counted on: prefix, then pump repeated, then suffix. For checking a rewrite, not for reports. */
  text: { prefix: string; pump: string; suffix: string };
}

export type Ranges = Array<[number, number]>;
export type Node =
  | { t: 'char'; set: Ranges; id: number }
  | { t: 'seq' | 'alt'; of: Node[] }
  | { t: 'group'; n: number; of: Node }
  | { t: 'look'; behind: boolean; not: boolean; of: Node }
  | { t: 'back'; ref: number | string }
  | { t: 'assert'; k: '^' | '$' | 'b' | 'B' }
  | { t: 'rep'; min: number; max: number; lazy: boolean; of: Node };

// ---------------------------------------------------------------- parser
const DIGIT: Ranges = [[48, 57]];
const WORD: Ranges = [[48, 57], [65, 90], [95, 95], [97, 122]];
const SPACE: Ranges = [[9, 13], [32, 32], [160, 160], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]];
const NEWLINE: Ranges = [[10, 10], [13, 13], [0x2028, 0x2029]];

function invert(set: Ranges): Ranges {
  const out: Ranges = [];
  let at = 0;
  for (const [a, b] of [...set].sort((x, y) => x[0] - y[0])) {
    if (a > at) out.push([at, a - 1]);
    at = Math.max(at, b + 1);
  }
  if (at <= 0xffff) out.push([at, 0xffff]);
  return out;
}

const properties = new Map<string, Ranges>();
function property(escape: string): Ranges {
  if (!properties.has(escape)) {
    const re = new RegExp(escape, 'u');
    const set: Ranges = [];
    for (let c = 0; c <= 0xffff; c++) {
      if (!re.test(String.fromCharCode(c))) continue;
      const last = set[set.length - 1];
      if (last && last[1] === c - 1) last[1] = c; else set.push([c, c]);
    }
    properties.set(escape, set);
  }
  return properties.get(escape)!;
}

/** One element of a sequence and where it sits in the source: atom from `start` to `q`, quantifier from `q` to `end`. */
export interface Item { start: number; q: number; end: number; node: Node; inner?: Item[] }

export class Parser {
  /** For rewriting: every sequence, and every branch of an alternation. */
  seqs: Item[][] = [];
  branches: Array<{ start: number; end: number; first: boolean }> = [];
  private last: Item[][] = [];

  at = 0;
  groups = 0;
  names = new Map<string, number>();
  chars: Array<Extract<Node, { t: 'char' }>> = [];
  constructor(readonly s: string, readonly flags: string) {
    if (flags.includes('v')) throw new Error('v flag');
  }

  parse(): Node {
    const n = this.alt();
    if (this.at < this.s.length) throw new Error('unbalanced');
    return n;
  }
  private has(x: string): boolean {
    if (!this.s.startsWith(x, this.at)) return false;
    this.at += x.length;
    return true;
  }
  private char(set: Ranges): Node {
    const n = { t: 'char' as const, set, id: this.chars.length };
    this.chars.push(n);
    return n;
  }
  private alt(): Node {
    const of: Node[] = [], spans: Parser['branches'] = [], items: Item[][] = [];
    do {
      const start = this.at;
      of.push(this.seq());
      items.push(this.seqs[this.seqs.length - 1]);
      spans.push({ start, end: this.at, first: of.length === 1 });
    } while (this.has('|'));
    if (of.length > 1) this.branches.push(...spans);
    this.last = items;
    return of.length === 1 ? of[0] : { t: 'alt', of };
  }
  private seq(): Node {
    const of: Node[] = [], items: Item[] = [];
    while (this.at < this.s.length && this.s[this.at] !== '|' && this.s[this.at] !== ')') {
      const start = this.at, group = this.s[start] === '(';
      const atom = this.atom(), q = this.at;
      const inner = group && this.last.length === 1 ? this.last[0] : undefined;
      const node = this.quantified(atom);
      of.push(node);
      items.push({ start, q, end: this.at, node, inner });
    }
    this.seqs.push(items);
    return of.length === 1 ? of[0] : { t: 'seq', of };
  }
  private quantified(of: Node): Node {
    let min: number, max: number;
    if (this.has('*')) [min, max] = [0, Infinity];
    else if (this.has('+')) [min, max] = [1, Infinity];
    else if (this.has('?')) [min, max] = [0, 1];
    else {
      const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(this.s.slice(this.at, this.at + 24));
      if (!m) return of;
      this.at += m[0].length;
      min = Number(m[1]);
      max = !m[2] ? min : m[3] ? Number(m[3]) : Infinity;
    }
    return { t: 'rep', min, max, lazy: this.has('?'), of };
  }
  private atom(): Node {
    if (this.has('(')) return this.group();
    if (this.has('[')) return this.char(this.set());
    if (this.has('^')) return { t: 'assert', k: '^' };
    if (this.has('$')) return { t: 'assert', k: '$' };
    if (this.has('.')) return this.char(this.flags.includes('s') ? [[0, 0xffff]] : invert(NEWLINE));
    if (this.has('\\')) {
      const c = this.s[this.at];
      if (c === 'b' || c === 'B') { this.at++; return { t: 'assert', k: c }; }
      const number = /^[1-9]\d*/.exec(this.s.slice(this.at, this.at + 4));
      if (number) { this.at += number[0].length; return { t: 'back', ref: Number(number[0]) }; }
      const name = c === 'k' && /^k<([^>]+)>/.exec(this.s.slice(this.at));
      if (name) { this.at += name[0].length; return { t: 'back', ref: name[1] }; }
      return this.char(this.escape());
    }
    const c = this.s.charCodeAt(this.at++);
    return this.char([[c, c]]);
  }
  private group(): Node {
    let wrap: (of: Node) => Node;
    if (this.has('?:')) wrap = (of) => of;
    else if (this.has('?=')) wrap = (of) => ({ t: 'look', behind: false, not: false, of });
    else if (this.has('?!')) wrap = (of) => ({ t: 'look', behind: false, not: true, of });
    else if (this.has('?<=')) wrap = (of) => ({ t: 'look', behind: true, not: false, of });
    else if (this.has('?<!')) wrap = (of) => ({ t: 'look', behind: true, not: true, of });
    else {
      const n = ++this.groups;
      const name = /^\?<([^>]+)>/.exec(this.s.slice(this.at));
      if (name) { this.at += name[0].length; this.names.set(name[1], n); } else if (this.s[this.at] === '?') throw new Error('modifiers');
      wrap = (of) => ({ t: 'group', n, of });
    }
    const of = this.alt();
    if (!this.has(')')) throw new Error('unbalanced');
    return wrap(of);
  }
  /** After a backslash, outside or inside a class. */
  private escape(): Ranges {
    const c = this.s[this.at++];
    switch (c) {
      case 'd': return DIGIT;
      case 'D': return invert(DIGIT);
      case 'w': return WORD;
      case 'W': return invert(WORD);
      case 's': return SPACE;
      case 'S': return invert(SPACE);
      case 'n': return [[10, 10]];
      case 'r': return [[13, 13]];
      case 't': return [[9, 9]];
      case 'v': return [[11, 11]];
      case 'f': return [[12, 12]];
      case '0': return [[0, 0]];
      case 'c': { const x = this.s.charCodeAt(this.at++) % 32; return [[x, x]]; }
      case 'p': case 'P': {
        const m = this.flags.includes('u') && /^\{[^}]+\}/.exec(this.s.slice(this.at));
        if (m) { this.at += m[0].length; return property(`\\${c}${m[0]}`); }
        break;
      }
      case 'x': case 'u': {
        const m = (c === 'x' ? /^([\da-f]{2})/i : /^(?:\{([\da-f]+)\}|([\da-f]{4}))/i).exec(this.s.slice(this.at, this.at + 12));
        if (m) { this.at += m[0].length; const x = Math.min(parseInt(m[1] ?? m[2], 16), 0xffff); return [[x, x]]; }
        break;
      }
      case undefined: throw new Error('trailing backslash');
    }
    const x = c.charCodeAt(0);
    return [[x, x]];
  }
  private set(): Ranges {
    const not = this.has('^');
    const out: Ranges = [];
    const one = (): Ranges => {
      if (this.at >= this.s.length) throw new Error('open class');
      if (this.has('\\')) { if (this.has('b')) return [[8, 8]]; return this.escape(); }
      const c = this.s.charCodeAt(this.at++);
      return [[c, c]];
    };
    while (!this.has(']')) {
      const a = one();
      const range = a.length === 1 && a[0][0] === a[0][1] && this.s[this.at] === '-' && this.s[this.at + 1] !== ']';
      if (!range) { out.push(...a); continue; }
      this.at++;
      const b = one();
      if (b.length === 1 && b[0][0] === b[0][1]) out.push([a[0][0], b[0][0]]);
      else out.push(...a, [45, 45], ...b);
    }
    return not ? invert(out) : out;
  }
}

const inSet = (set: Ranges, c: number): boolean => set.some(([a, b]) => c >= a && c <= b);
export function accepts(set: Ranges, c: number, ignoreCase: boolean): boolean {
  if (inSet(set, c)) return true;
  if (!ignoreCase) return false;
  const s = String.fromCharCode(c);
  return inSet(set, s.toLowerCase().charCodeAt(0)) || inSet(set, s.toUpperCase().charCodeAt(0));
}

// ---------------------------------------------------------------- step 1: candidates
const MAX_POSITIONS = 160;
interface Text { prefix: string; pump: string }

/** Positions in order: what can be first, last, and follow what, with how many ways (up to 2). */
interface Positions { first: number[]; empty: number; last: number[] }

class Graph {
  /** follow.get(p) maps the next position to the number of ways to get there. */
  follow: Array<Map<number, number>> = [];
  sets: Ranges[] = [];
  first: number[] = [];

  constructor(root: Node) { this.first = this.add(root).first; }

  private link(from: number[], to: number[]): void {
    for (const p of from) for (const q of to) this.follow[p].set(q, Math.min(2, (this.follow[p].get(q) || 0) + 1));
  }
  private add(n: Node): Positions {
    switch (n.t) {
      case 'char': {
        const p = this.sets.push(n.set) - 1;
        if (p >= MAX_POSITIONS) throw new Error('too long');
        this.follow.push(new Map());
        return { first: [p], last: [p], empty: 0 };
      }
      case 'alt': {
        const xs = n.of.map((x) => this.add(x));
        return { first: xs.flatMap((x) => x.first), last: xs.flatMap((x) => x.last), empty: Math.min(2, xs.reduce((a, x) => a + x.empty, 0)) };
      }
      case 'seq': {
        let all: Positions = { first: [], last: [], empty: 1 };
        for (const c of n.of) {
          const x = this.add(c);
          this.link(all.last, x.first);
          all = { first: all.empty ? [...all.first, ...x.first] : all.first, last: x.empty ? [...all.last, ...x.last] : x.last, empty: Math.min(2, all.empty * x.empty) };
        }
        return all;
      }
      case 'group': return this.add(n.of);
      case 'rep': {
        // A counted loop is unrolled a little; the matcher counts it exactly.
        const long = n.max === Infinity || n.max > 8;
        const copies = long ? Math.max(1, Math.min(n.min, 3)) : n.max;
        let all: Positions = { first: [], last: [], empty: 1 };
        for (let i = 0; i < copies; i++) {
          const x = this.add(n.of);
          if (long && i === copies - 1) this.link(x.last, x.first);
          this.link(all.last, x.first);
          const skip = i >= n.min ? 1 : x.empty;
          all = { first: all.empty ? [...all.first, ...x.first] : all.first, last: skip ? [...all.last, ...x.last] : x.last, empty: Math.min(1, all.empty * skip) };
        }
        return all;
      }
      default: return { first: [], last: [], empty: 1 }; // assertions: the matcher decides
    }
  }
}

/** One character for every way the pattern's sets divide the alphabet, readable ones first. */
export function alphabet(sets: Ranges[]): number[] {
  const out = new Set([97, 48, 32, 65, 45, 46, 47, 95, 10, 9, 34, 39, 58, 64, 33]);
  for (const set of sets) for (const [a, b] of set.slice(0, 12)) { out.add(a); out.add(b); if (a) out.add(a - 1); if (b < 0xffff) out.add(b + 1); }
  return [...out].slice(0, 140);
}

function candidates(root: Node, ignoreCase: boolean): { exponential: Text[]; polynomial: Text[] } {
  const g = new Graph(root);
  const n = g.sets.length;
  const chars = alphabet(g.sets);
  const reads = g.sets.map((s) => chars.filter((c) => accepts(s, c, ignoreCase)));
  const readSets = reads.map((r) => new Set(r));
  const common = (p: number, q: number): number | undefined => (p === q ? reads[p][0] : reads[p].find((c) => readSets[q].has(c)));

  // The shortest text that ends in each position.
  const reach: Array<string | undefined> = new Array(n);
  const queue: number[] = [];
  const visit = (p: number, text: string): void => { if (reach[p] === undefined && reads[p].length) { reach[p] = text + String.fromCharCode(reads[p][0]); queue.push(p); } };
  g.first.forEach((p) => visit(p, ''));
  for (let i = 0; i < queue.length; i++) for (const q of g.follow[queue[i]].keys()) visit(q, reach[queue[i]]!);

  // Exponential: from (p, p), two different ways over the same text back to (p, p).
  const exponential: Text[] = [];
  let budget = 400000;
  for (let p = 0; p < n && exponential.length < 6; p++) {
    if (reach[p] === undefined) continue;
    const key = (a: number, b: number, split: number): number => (a * n + b) * 2 + split;
    const from = new Map<number, [number, number]>([[key(p, p, 0), [-1, 0]]]);
    const todo: Array<[number, number, number]> = [[p, p, 0]];
    let found = false;
    for (let i = 0; i < todo.length && !found && budget > 0; i++) {
      const [a, b, split] = todo[i];
      for (const [a2, ways] of g.follow[a]) {
        for (const b2 of g.follow[b].keys()) {
          budget--;
          const c = common(a2, b2);
          if (c === undefined) continue;
          const s2 = split || a2 !== b2 || (a === b && ways > 1) ? 1 : 0;
          const k = key(a2, b2, s2);
          if (from.has(k)) continue;
          from.set(k, [key(a, b, split), c]);
          if (a2 === p && b2 === p && s2) { found = true; break; }
          todo.push([a2, b2, s2]);
        }
        if (found) break;
      }
    }
    if (!found) continue;
    let pump = '';
    for (let k = key(p, p, 1); from.get(k)![0] !== -1; k = from.get(k)![0]) pump = String.fromCharCode(from.get(k)![1]) + pump;
    exponential.push({ prefix: reach[p]!, pump });
  }

  // Polynomial: for one character, the longest chain of loops over it.
  const polynomial: Array<Text & { loops: number }> = [];
  for (const c of chars) {
    const on = (p: number): boolean => readSets[p].has(c);
    const loops = (p: number): boolean => on(p) && g.follow[p].has(p);
    const depth = new Map<number, number>();
    const chain = (p: number, seen: number): number => {
      if (depth.has(p)) return depth.get(p)!;
      depth.set(p, 0); // a cycle adds nothing
      let best = 0;
      if (seen < 400) for (const q of g.follow[p].keys()) if (q !== p && on(q)) best = Math.max(best, chain(q, seen + 1));
      best += loops(p) ? 1 : 0;
      depth.set(p, best);
      return best;
    };
    let best = -1;
    for (let p = 0; p < n; p++) if (loops(p) && reach[p] !== undefined && (best < 0 || chain(p, 0) > chain(best, 0))) best = p;
    if (best < 0) continue;
    polynomial.push({ prefix: reach[best]!.slice(0, -1), pump: String.fromCharCode(c), loops: chain(best, 0) });
    polynomial.push({ prefix: '\u0001', pump: String.fromCharCode(c), loops: chain(best, 0) });
    if (reach[best]!.length > 1) polynomial.push({ prefix: '', pump: String.fromCharCode(c), loops: chain(best, 0) });
    if (reach[best]!.length > 1 && reach[best]!.length < 12) polynomial.push({ prefix: '', pump: reach[best]!, loops: 1 });
  }
  polynomial.sort((a, b) => b.loops - a.loops);
  return { exponential, polynomial: polynomial.slice(0, 12) };
}

// ---------------------------------------------------------------- step 2: proof
class OutOfSteps extends Error {}
type Next = (i: number) => boolean;

/** Count what a backtracking engine does to search `text`, up to `budget` steps: to the first match, or with `all` to every one. */
export function countSteps(root: Node, parser: Parser, flags: string, text: string, budget: number, all = false): number {
  const ignoreCase = flags.includes('i'), multiline = flags.includes('m');
  const caps: Array<[number, number] | undefined> = [];
  let steps = 0;
  const step = (): void => { if (++steps > budget) throw new OutOfSteps(); };
  const word = (i: number): boolean => i >= 0 && i < text.length && inSet(WORD, text.charCodeAt(i));
  const line = (i: number): boolean => inSet(NEWLINE, text.charCodeAt(i));

  const compile = (n: Node, next: Next): Next => {
    switch (n.t) {
      case 'char': {
        const memo = new Map<number, boolean>();
        return (i) => {
          step();
          if (i >= text.length) return false;
          const c = text.charCodeAt(i);
          let ok = memo.get(c);
          if (ok === undefined) memo.set(c, ok = accepts(n.set, c, ignoreCase));
          return ok && next(i + 1);
        };
      }
      case 'seq': return n.of.reduceRight<Next>((k, x) => compile(x, k), next);
      case 'alt': { const xs = n.of.map((x) => compile(x, next)); return (i) => xs.some((x) => x(i)); }
      case 'group': {
        const starts: number[] = [];
        const inner = compile(n.of, (i) => {
          const old = caps[n.n], start = starts.pop()!;
          caps[n.n] = [start, i];
          if (next(i)) return true;
          caps[n.n] = old;
          starts.push(start);
          return false;
        });
        return (i) => { starts.push(i); if (inner(i)) return true; starts.pop(); return false; };
      }
      case 'look': {
        const ahead = n.behind ? null : compile(n.of, () => true);
        let end = 0;
        const behind = n.behind ? compile(n.of, (i) => i === end) : null;
        return (i) => {
          let ok = false;
          if (ahead) ok = ahead(i);
          else { const was = end; end = i; for (let j = i; j >= 0 && !ok; j--) ok = behind!(j); end = was; }
          return ok !== n.not && next(i);
        };
      }
      case 'back': return (i) => {
        const g = caps[typeof n.ref === 'number' ? n.ref : parser.names.get(n.ref) ?? 0];
        const s = g ? text.slice(g[0], g[1]) : '';
        step();
        return text.startsWith(s, i) && next(i + s.length);
      };
      case 'assert': return (i) => {
        step();
        const ok = n.k === '^' ? i === 0 || (multiline && line(i - 1)) : n.k === '$' ? i === text.length || (multiline && line(i)) : (word(i - 1) !== word(i)) === (n.k === 'b');
        return ok && next(i);
      };
      case 'rep': {
        const { min, max, lazy } = n;
        const at: Array<[number, number]> = []; // iterations done, where this one began
        const again = (count: number, i: number): boolean => { at.push([count, i]); if (inner(i)) return true; at.pop(); return false; };
        const loop = (count: number, i: number): boolean => {
          if (count < min) return again(count, i);
          if (lazy) return next(i) || (count < max && again(count, i));
          return (count < max && again(count, i)) || next(i);
        };
        const inner = compile(n.of, (i) => {
          const [count, start] = at.pop()!;
          if ((i !== start || count < min) && loop(count + 1, i)) return true;
          at.push([count, start]);
          return false;
        });
        return (i) => loop(0, i);
      }
    }
  };
  try {
    let end = 0;
    const run = compile(root, (i) => { end = i; return true; });
    for (let i = 0; i <= text.length; i++) {
      caps.length = 0;
      step();
      const found = run(i);
      if (!all && (found || flags.includes('y'))) break;
      if (found && end > i) i = end - 1;
    }
  } catch (e) {
    if (e instanceof OutOfSteps) return Infinity;
    throw e;
  }
  return steps;
}

/** Most steps to count for one regex, about a third of a second. */
const MAX_STEPS = 1.5e7;
/** Steps V8 gets through in about a second, from the story's timings. */
const STEPS_PER_SECOND = 1e9;
const SUFFIXES = ['\u0000', '', '\n\u0000', '!'];

const memo = new Map<string, Backtracking | null>();
export function findBacktracking(source: string, flags = ''): Backtracking | null {
  const key = `${flags}/${source}`;
  if (!memo.has(key)) memo.set(key, analyze(source, flags));
  return memo.get(key)!;
}

function analyze(source: string, flags: string): Backtracking | null {
  if (!/[*+]|\{\d+,?\d*\}/.test(source) || source.length > 3000) return null; // nothing repeats
  let worst: Backtracking | null = null;
  try {
    const parser = new Parser(source, flags);
    const root = parser.parse();
    const { exponential, polynomial } = candidates(root, flags.includes('i'));
    let left = MAX_STEPS;
    const steps = (t: Text, times: number, suffix: string, budget: number): number => {
      if (left <= 0) throw new Error('budget');
      const n = countSteps(root, parser, flags, t.prefix + t.pump.repeat(times) + suffix, budget);
      left -= Math.min(n, budget);
      return n;
    };

    for (const t of exponential) {
      for (const suffix of SUFFIXES) {
        // Each repeat multiplies the work: four more, at least 2.5 times the steps, twice.
        const counts: number[] = [];
        for (const n of [2, 6, 10, 14]) { counts.push(steps(t, n, suffix, 400000)); if (counts[counts.length - 1] === Infinity) break; }
        if (counts[counts.length - 1] === Infinity) counts.pop();
        if (counts.length < 2) continue;
        const [b, c] = counts.slice(-2);
        if (!(c > b * 2.5) || (counts.length > 2 && !(b > counts[counts.length - 3] * 2.5))) continue;
        const per = Math.pow(c / b, 1 / 4);
        const last = 2 + (counts.length - 1) * 4;
        return { kind: 'exponential', text: { ...t, suffix }, hangsAt: Math.ceil(t.prefix.length + t.pump.length * (last + Math.log(STEPS_PER_SECOND / c) / Math.log(per))) };
      }
    }
    for (const t of polynomial) {
      for (const suffix of SUFFIXES) {
        if (left <= 0) return worst;
        const [n1, n2] = [60, 120].map((n) => Math.max(4, Math.floor(n / t.pump.length)));
        const a = steps(t, n1, suffix, 1e6);
        if (a === Infinity) return { kind: 'polynomial', text: { ...t, suffix }, hangsAt: 600 };
        const b = steps(t, n2, suffix, 3e6);
        const degree = Math.log(Math.min(b, 3e6) / a) / Math.log(n2 / n1);
        if (degree < 1.6) continue;
        const hangsAt = Math.ceil(n2 * t.pump.length * Math.pow(STEPS_PER_SECOND / Math.min(b, 3e6), 1 / degree));
        // A loop with a maximum stops growing: `{0,79}` is slow at 80 characters and no slower at 800.
        if (worst && hangsAt >= worst.hangsAt) continue;
        if (b !== Infinity && hangsAt < 5000 && !(steps(t, n2 * 2, suffix, 3e6) > b * 3)) continue;
        // The same for a slow one, over a longer stretch: `{8,100}` still grows between 60 and 120 characters.
        if (b !== Infinity && hangsAt >= 5000 && !(steps(t, n2 * 16, suffix, 3e6) > b * 100)) continue;
        worst = { kind: 'polynomial', text: { ...t, suffix }, hangsAt };
      }
    }
    return worst;
  } catch {
    return worst; // not parsed, or out of steps: what was counted by then
  }
}
