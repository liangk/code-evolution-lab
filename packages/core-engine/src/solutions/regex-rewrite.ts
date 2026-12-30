/**
 * Rewrites a regex that backtracks out of control into one that does not and that
 * matches the same.
 *
 * The rewrites are small edits to the pattern's own text (drop a repeat inside a repeat,
 * drop an alternative another one covers, keep a loop off the character that ends it).
 * Most edits change what the regex matches, so none is trusted. A candidate has to pass:
 *   1. the same strings accepted, decided with automata (regex-equivalence.ts) where the
 *      pattern has no lookaround or backreference
 *   2. the same matches and groups on thousands of texts: all short strings over one
 *      character per class, plus texts generated from the pattern and damaged a little.
 *      That is a test, not a proof.
 *   3. no runaway backtracking left, also on texts the detector does not try
 */

import { Parser, accepts, alphabet, countSteps, findBacktracking, type Item, type Node } from '../rules/regex-backtracking';
import { sameLanguage } from './regex-equivalence';

export interface Rewrite {
  pattern: string;
  /** Both accept exactly the same strings; false if the pattern is of a kind that cannot be decided. */
  proved: boolean;
  /** Texts on which both gave the same answer. */
  compared: number;
  /** Characters after which the new one takes about a second, or null. */
  hangsAt: number | null;
}
export interface RewriteOptions {
  /** The new regex must be fast on inputs up to this length. */
  upTo: number;
  /** Only test() is called, so the groups and the ends of the match do not matter. */
  testOnly?: boolean;
}

const SHORT_TEXTS = 12000, MADE_TEXTS = 4000, QUICK = 400;
/** Limits on work, not on time, so the answer does not depend on the machine. */
const MAX_TRIED = 600, MAX_CHECKED = 40, MAX_EDITS = 3;

/** The estimate comes from short texts and can be a few times off. */
const MARGIN = 4;

/** Same numbers every time, so a scan gives the same answer twice. */
function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- texts to compare on
/** One character for each combination of the pattern's classes it can be in. */
function representatives(parser: Parser, flags: string): number[] {
  const sets = parser.chars.map((c) => c.set);
  const seen = new Map<string, number>();
  for (const c of [...alphabet(sets), 13, 0x2028, 0xe9]) {
    const s = String.fromCharCode(c);
    const key = sets.map((x) => (accepts(x, c, flags.includes('i')) ? 1 : 0)).join('') + (/\w/.test(s) ? 'w' : '') + (/\s/.test(s) ? 's' : '') + (/./.test(s) ? '' : 'n');
    if (!seen.has(key)) seen.set(key, c);
  }
  return [...seen.values()];
}

/** Writes a text the node would match, looking away from assertions. */
function maker(parser: Parser, flags: string, chars: number[], random: () => number): (n: Node, most?: number) => string {
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
  const readable = new Map(parser.chars.map((n) => [n.id, chars.filter((c) => accepts(n.set, c, flags.includes('i')))]));
  const caps: string[] = [];
  const make = (n: Node, most = 3): string => {
    switch (n.t) {
      case 'char': { const xs = readable.get(n.id)!; return String.fromCharCode(xs.length ? pick(xs) : n.set[0]?.[0] ?? 0); }
      case 'seq': return n.of.map((x) => make(x, most)).join('');
      case 'alt': return make(pick(n.of), most);
      case 'group': return (caps[n.n] = make(n.of, most));
      case 'look': return n.not || random() < 0.5 ? '' : make(n.of, most);
      case 'back': return caps[typeof n.ref === 'number' ? n.ref : parser.names.get(n.ref) ?? 0] ?? '';
      case 'assert': return '';
      case 'rep': {
        // Now and then right at, or one past, the most a counted loop takes.
        const edge = most > 1 && n.max > 3 && n.max <= 200 && random() < 0.25;
        const times = edge ? n.max + Math.floor(random() * 2) : Math.min(n.max, n.min + Math.floor(random() * (most + 1)));
        let out = '';
        for (let i = times; i > 0 && out.length < 600; i--) out += make(n.of, most);
        return out;
      }
    }
  };
  return make;
}

export function comparisonTexts(source: string, flags: string, seed = 1, scale = 1): string[] {
  const parser = new Parser(source, flags);
  const root = parser.parse();
  const chars = representatives(parser, flags);
  const random = randomFrom(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
  const make = maker(parser, flags, chars, random);

  const made = new Set<string>();
  const junk = (): string => Array.from({ length: Math.floor(random() * 3) }, () => String.fromCharCode(pick(chars))).join('');
  for (let i = 0; i < MADE_TEXTS * scale; i++) {
    let s = make(root);
    if (random() < 0.3) s += pick(['', ' ', '\n']) + make(root);
    if (random() < 0.4) s = junk() + s + junk();
    for (let edits = Math.floor(random() * 4); edits > 0 && s; edits--) {
      const at = Math.floor(random() * s.length), c = String.fromCharCode(pick(chars));
      s = pick([s.slice(0, at) + s.slice(at + 1), s.slice(0, at) + c + s.slice(at), s.slice(0, at) + c + s.slice(at + 1), s.slice(0, at) + s[at].repeat(3) + s.slice(at)]);
    }
    if (s.length > 600) continue;
    made.add(s);
  }
  // These run on the original too, so leave out any that would make it slow.
  const safe = [...made].filter((s) => s.length <= 10 || countSteps(root, parser, flags, s, 100000, true) !== Infinity);

  const short = [''];
  for (let i = 0; i < short.length && short.length < SHORT_TEXTS * scale; i++) for (const c of chars) short.push(short[i] + String.fromCharCode(c));
  return [...safe, ...short.slice(0, SHORT_TEXTS * scale)];
}

function answers(source: string, flags: string, testOnly: boolean): (s: string) => string {
  if (testOnly && !/[gy]/.test(flags)) { const re = new RegExp(source, flags); return (s) => String(re.test(s)); }
  const re = new RegExp(source, flags.includes('g') ? flags : `${flags}g`);
  return (s) => JSON.stringify([...s.matchAll(re)].map((m) => [m.index, [...m].map((x) => x ?? null), m.groups ?? null]));
}

/** Do both patterns answer the same on every text? False also if `b` is slow on one of them. The texts are safe for `a`. */
export function sameAnswers(a: string, b: string, flags: string, texts: string[], testOnly = false): boolean {
  const x = answers(a, flags, testOnly), y = answers(b, flags, testOnly);
  return texts.every((s) => (s.length <= 18 || isQuick(b, flags, s)) && x(s) === y(s));
}

// ---------------------------------------------------------------- edits
const isSpace = (s: string): boolean => s === '\\s' || s === '[\\s]' || s === ' ' || s === '[ \\t]';

/** The class without `c`, as text, or null if there is no short way to write it. */
function without(atom: string, c: string): string | null {
  const inClass = /^[\]\\^-]$/.test(c) ? `\\${c}` : c === '\n' ? '\\n' : c;
  if (atom === '.') return `[^${inClass}\\n\\r\\u2028\\u2029]`;
  if (atom === '\\S') return inClass === '\\s' ? null : `[^\\s${inClass}]`;
  if (atom === '\\D' || atom === '\\W') return `[^\\${atom[1].toLowerCase()}${inClass}]`;
  if (atom === '[\\s\\S]' || atom === '[\\S\\s]') return c === '\\s' ? '\\S' : `[^${inClass}]`;
  if (atom.startsWith('[^') && !atom.includes(inClass)) return `${atom.slice(0, -1)}${inClass}]`;
  return null;
}

function* edits(source: string, flags: string): Generator<string> {
  const parser = new Parser(source, flags);
  parser.parse();
  const swap = (from: number, to: number, text: string): string => source.slice(0, from) + text + source.slice(to);
  const literals = new Set(parser.chars.filter((c) => c.set.length === 1 && c.set[0][0] === c.set[0][1]).map((c) => String.fromCharCode(c.set[0][0])));
  const stops = [...literals, '\\s', '\\d'].slice(0, 16);

  for (const items of parser.seqs) {
    for (const item of items) {
      if (item.node.t !== 'rep') continue;
      const atom = source.slice(item.start, item.q), many = item.node.max > 1;
      if (many) {
        yield swap(item.q, item.end, '');
        if (item.node.min === 0) yield swap(item.q, item.end, '?');
        if (item.node.max === Infinity && !(item.node.min === 1 && !item.node.lazy)) yield swap(item.q, item.end, '+');
        if (item.node.max === Infinity && !(item.node.min === 0 && !item.node.lazy)) yield swap(item.q, item.end, '*');
      }
      yield swap(item.start, item.end, '');
      if (item.start === 1 && source[0] === '^') yield swap(0, item.end, '');
      if (item.node.max === Infinity) for (const c of stops) {
        const less = without(atom, c);
        if (less) yield swap(item.start, item.q, less);
      }
    }
    // `\s*(.*?)\s*`: let the middle part begin and end on something that is not a space.
    for (let i = 1; i < items.length; i++) {
      if (items[i - 1].node.t !== 'rep' || !isSpace(source.slice(items[i - 1].start, items[i - 1].q))) continue;
      const middle: Item | undefined = items[i].node.t === 'group' && items[i].inner?.length === 1 ? items[i].inner![0] : items[i];
      if (middle.node.t !== 'rep' || middle.node.max !== Infinity || middle.node.min > 1) continue;
      const x = source.slice(middle.start, middle.q);
      const solid = x === '.' ? '\\S' : without(x, '\\s');
      if (!solid) continue;
      const wrap = middle === items[i] ? ['(?:', ')'] : ['', ''];
      for (const lazy of middle.node.lazy ? ['?'] : ['']) {
        yield swap(middle.start, middle.end, `${wrap[0]}${solid}(?:${x}*${lazy}${solid})?${lazy}${middle.node.min ? `|${x}` : '|'}${wrap[1]}`);
        yield swap(middle.start, middle.end, `${wrap[0]}${solid}(?:${x}*${lazy}${solid})?${lazy}${wrap[1]}`);
      }
    }
  }
  for (const b of parser.branches) yield b.first ? swap(b.start, b.end + 1, '') : swap(b.start - 1, b.end, '');
}

/**
 * findBacktracking repeats one character when it looks for polynomial growth, so it can
 * miss a loop over a longer piece, like `(:\d+)+` after `.*`, or two loops fed one after
 * the other. That is fine for a report and not for a fix: here every loop's own text is
 * repeated, after every start of a match and after a run of something else.
 * Returns the length at which the worst of them takes about a second.
 */
function slowestLoop(source: string, flags: string): number {
  const parser = new Parser(source, flags);
  const root = parser.parse();
  const chars = representatives(parser, flags);
  const make = maker(parser, flags, chars, randomFrom(3));
  const before = (n: Node, target: Node): string | null => {
    if (n === target) return '';
    if (n.t === 'alt') { for (const x of n.of) { const s = before(x, target); if (s !== null) return s; } return null; }
    if (n.t === 'seq') { let out = ''; for (const x of n.of) { const s = before(x, target); if (s !== null) return out + s; out += make(x, 0); } return null; }
    return n.t === 'group' || n.t === 'look' || n.t === 'rep' ? before(n.of, target) : null;
  };
  const starts = new Set(['']), pumps = new Set<string>();
  const loops = parser.seqs.flat().map((x) => x.node).filter((n): n is Extract<Node, { t: 'rep' }> => n.t === 'rep' && n.max === Infinity);
  for (const n of loops) starts.add(before(root, n) ?? '');
  for (const n of loops) for (let i = 0; i < 6; i++) { const s = make(n.of, 1); if (s && s.length <= 24) pumps.add(s); }
  for (const s of starts) if (s && s.length <= 6) pumps.add(s);
  // One text per loop, and a newline, since with /m a match can start after each.
  const line = parser.chars.some((x) => accepts(x.set, 10, false)) ? ['\n'] : [];
  const base = [...new Set([...line, ...loops.map((n) => make(n.of, 0))])].filter((s) => s && s.length <= 24).slice(0, 8);
  for (const a of base) for (const c of base) if (a !== c && pumps.size < 45) pumps.add(a + c);
  // What few of the pattern's classes accept is what makes a match fail at the end.
  const rare = [...chars].sort((a, c) => count(a) - count(c)).slice(0, 2).map((c) => String.fromCharCode(c));
  function count(c: number): number { return parser.chars.filter((x) => accepts(x.set, c, flags.includes('i'))).length; }
  const ends = new Set(['\u0000', ...rare]);

  let worst = Infinity;
  let worstText: ((length: number) => string) | null = null;
  const measure = (text: (length: number) => string, length = 40): void => {
    const x = text(length), y = text(length * 2);
    const a = stepsOn(source, flags, x, 1e7);
    if (a === Infinity) { worst = 0; return; }
    const c = Math.min(stepsOn(source, flags, y, 3e7), 3e7);
    const degree = Math.log(c / a) / Math.log(y.length / x.length);
    const slowAt = degree >= 1.6 ? Math.ceil(y.length * Math.pow(1e9 / c, 1 / degree)) : Infinity;
    if (slowAt < worst) { worst = slowAt; worstText = text; }
  };
  const run = (pump: string, length: number): string => pump.repeat(Math.max(length / 10, Math.floor(length / pump.length))); // twice the length is always twice the repeats
  for (const end of ends) {
    for (const pump of pumps) {
      for (const start of [...starts].slice(0, 10)) if (worst) measure((n) => start + run(pump, n) + end);
      for (const first of base) if (worst && first !== pump) measure((n) => run(first, n / 2) + run(pump, n) + end);
    }
  }
  // A run that several starts of a match can cross, then the way to a loop, then that loop.
  for (const n of loops) {
    const way = before(root, n) ?? '', own = new Set([make(n.of, 1), make(n.of, 1), make(n.of, 1)]);
    for (const pump of own) if (pump && pump.length <= 24) for (const first of base) for (const end of ends) if (worst) measure((m) => run(first, m / 2) + way + run(pump, m) + end);
  }
  if (worst && worstText) measure(worstText, 200); // short texts make the growth look slower than it is
  return worst;
}

/** `(?:a)+` says no more than `a+`. */
function tidy(source: string, flags: string): string {
  const parser = new Parser(source, flags);
  parser.parse();
  for (const x of parser.seqs.flat()) {
    const only = x.inner?.length === 1 ? x.inner[0] : null;
    if (source.startsWith('(?:', x.start) && only && only.node.t === 'char') return tidy(source.slice(0, x.start) + source.slice(only.start, only.end) + source.slice(x.q), flags);
  }
  return source;
}

/** The smallest change that makes the regex fast and leaves its answers alone, or null. */
export function rewriteRegex(source: string, flags: string, { upTo, testOnly = false }: RewriteOptions): Rewrite | null {
  try {
    const texts = comparisonTexts(source, flags);
    const quick = [...texts.filter((s) => s.length <= 18).slice(0, QUICK), ...texts.slice(-SHORT_TEXTS).slice(0, QUICK)];
    const proof = new Map<string, boolean | null>();
    /** True if proved the same, null if that cannot be decided. */
    const prove = (next: string): boolean | null => {
      const all = (testOnly ? ['search'] as const : ['whole', 'search'] as const).map((mode) => sameLanguage(source, next, flags, mode));
      return all.includes(false) ? false : all.includes(null) ? null : true;
    };
    const slow = slowText(source, flags);
    const seen = new Set([source]);
    let level = [source];
    let tried = 0, checked = 0;
    for (let n = 1; n <= MAX_EDITS && level.length; n++) {
      const same: string[] = [], fast: Array<{ pattern: string; hangsAt: number }> = [];
      for (const from of level) for (const next of edits(from, flags)) {
        if (seen.has(next) || next.length > source.length + 60 || checked >= MAX_CHECKED || ++tried > MAX_TRIED) continue;
        seen.add(next);
        try {
          if (!sameAnswers(source, next, flags, quick, testOnly)) continue;
          const proved = prove(next);
          if (proved === false) continue;
          proof.set(next, proved);
        } catch { continue; } // not a valid regex
        if (slow && !isQuick(next, flags, slow.text, slow.steps / 2)) { same.push(next); continue; } // no better on what slows the original
        checked++;
        const found = findBacktracking(next, flags);
        if (found && (found.kind === 'exponential' || found.hangsAt <= upTo)) { same.push(next); continue; }
        fast.push({ pattern: next, hangsAt: found?.hangsAt ?? Infinity });
      }
      // The best of them, if it also passes the two slower checks.
      fast.sort((a, b) => (a.hangsAt === b.hangsAt ? a.pattern.length - b.pattern.length : b.hangsAt - a.hangsAt));
      for (const { pattern, hangsAt } of fast.slice(0, 8)) {
        const loop = slowestLoop(pattern, flags);
        if (loop <= upTo * MARGIN) { same.push(pattern); continue; }
        // All the texts, and the other side of the comparison: texts made from the new pattern.
        if (!sameAnswers(source, pattern, flags, texts, testOnly)) continue;
        const more = comparisonTexts(pattern, flags, 2).filter((s) => s.length <= 10 || isQuick(source, flags, s));
        if (!sameAnswers(source, pattern, flags, more, testOnly)) continue;
        const slowest = Math.min(hangsAt, loop);
        return { pattern: tidy(pattern, flags), proved: proof.get(pattern) === true, compared: new Set([...texts, ...more]).size, hangsAt: slowest === Infinity ? null : slowest };
      }
      level = same.sort((a, b) => a.length - b.length).slice(0, 12);
    }
  } catch { /* a pattern the parser does not read */ }
  return null;
}

function isQuick(source: string, flags: string, text: string, budget = 100000): boolean {
  return stepsOn(source, flags, text, budget, true) !== Infinity;
}

/** The text that slows the original, long enough to tell, and the steps it takes. */
function slowText(source: string, flags: string): { text: string; steps: number } | null {
  const found = findBacktracking(source, flags);
  if (!found) return null;
  const { prefix, pump, suffix } = found.text;
  for (let n = 4; ; n += 4) {
    const text = prefix + pump.repeat(n) + suffix;
    const steps = stepsOn(source, flags, text, 200000);
    if (steps === Infinity) return { text, steps: 200000 };
    if (text.length > 120) return { text, steps };
  }
}

const parsed = new Map<string, [Node, Parser]>();
function stepsOn(source: string, flags: string, text: string, budget: number, all = false): number {
  const key = `${flags}/${source}`;
  if (!parsed.has(key)) {
    if (parsed.size > 50) parsed.clear();
    const p = new Parser(source, flags);
    parsed.set(key, [p.parse(), p]);
  }
  const [root, parser] = parsed.get(key)!;
  return countSteps(root, parser, flags, text, budget, all);
}
