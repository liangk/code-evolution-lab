/**
 * What the loop rules read from a file: which work a loop repeats, whether an index could
 * replace it, and whether the collections can grow. Used by loop-rules.ts.
 *
 * Calibrated in the Loops story (empirical-study/stories/08-loops, Stage 2). In its labelled
 * sample 23 of 365 places were real, and half of the others were small lists: the code looks
 * the same for ten options and for ten thousand rows. So a place is reported only when the
 * file itself shows where the size comes from.
 */

import { bare, calleeName, isCall, isFn, isMember, walk, type Node } from './memory-model';
import { classifyDatabaseCall, collectDbContext, type DbContext } from './db-call-heuristics';

const LOOPS = /^(ForStatement|ForInStatement|ForOfStatement|WhileStatement|DoWhileStatement)$/;
const CALLBACK_METHODS = new Set(['forEach', 'map', 'filter', 'reduce', 'find', 'findIndex', 'some', 'every', 'flatMap']);
const SEARCHES = new Set(['find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'filter']);

/** Things a person adds one at a time, or a fixed set: too few for an index to matter. */
const SMALL_NOUN = new RegExp(
  '(column|field|option|tab|role|permission|scope|environment|env|plugin|extension|setting|config|preference|type|kind|categor(y|ie)|'
  + 'layer|locale|language|currenc(y|ie)|provider|integration|connector|theme|color|variant|size|level|status(es)?|state|step|stage|phase|'
  + 'filter|sort|order_?by|param(eter)?|arg(ument)?|flag|feature|method|operator|mode|format|unit|tag|label|header|dimension|metric|'
  + 'attribute|propert(y|ie)|prop|schema|relation|include|exclude|allowed|disallowed|ignored?|reserved|supported|enabled|disabled|default|'
  + 'required|selected|view|widget|component|panel|section|action|trigger|condition|rule|processor|handler|adapter|driver|engine|region|zone|'
  + 'plan|tier|class|module|package|dependenc(y|ie)|script|template|workspace|project|team|channel|queue|table|model|entit(y|ie)|'
  + 'collection|database|index(es)?|constraint|migration|enum|constant|keyword|prefix(es)?|suffix(es)?|pattern|extension|weekday|department|organi[sz]ation|org|offer|newsletter|source|screen|monitor|display|worksheet|sheet|connection|instance|business_?hour|'
  + 'argument|variable|branch(es)?|environment|cluster|node_?type|server|host|port|dir(ector(y|ie))?|folder|'
  + 'depot|warehouse|location|site|office|owner|admin(istrator)?|moderator|approver|reviewer|bypasser|line_?item|subscription_?item)(e?s)?$', 'i');
const SETTINGS = /^(config(uration)?|settings?|options?|defaults?|allowed|supported|enabled|builtin|built_?in)([A-Z_]|$)/;
/** `departmentIds`, `roleNames`: the noun without what is kept of it. */
const small = (name: string): boolean => SETTINGS.test(name) || SMALL_NOUN.test(name) || SMALL_NOUN.test(name.replace(/_?(ids?|uuids?|names?|slugs?|keys?|list|array|data|map|set)$/i, ''));
/** `findGroupsByOrgId` reads groups, whatever it reads them by. */
const noun = (method: string): string => method.replace(/(By|In|For|With|Of|From|Where)[A-Z]\w*$/, '');
/** Names of a data-access object. */
const DATA_LAYER = /(DAL|DAO|Dao|Dal|Repository|Repo|Queries)$/;
/** Calls that return one thing, or a number of them. */
const ONE = /^(find(One|First|Unique|ById|ByPk|By(Id|Pk|Key|Slug|Name|Email))\w*|get(One|ById|First)\w*|count\w*|aggregate|exists?\w*|has\w*|is\w*|create|insert|update|delete|remove|save|upsert|sum|max|min)$/;
const MANY = /^(findMany|findAll|findBy|findAndCount\w*|toArray|getMany\w*|getRawMany|selectAll|scan|listAll|getAll\w*|fetchAll\w*|loadAll\w*|findManyBy\w*)$/;
const READ = /^(get|find|fetch|list|load|query|select|search|read|retrieve|scan|collect)([A-Z_]\w*)$/;
const PAGE_OF = /^(data|rows?|items|results?|records|hits|docs|documents|body|list|nodes|edges|entries|objects|values|content|payload|response|members|users|messages|files)$/;
const PASS_THROUGH = new Set(['map', 'filter', 'flatMap', 'sort', 'toSorted', 'reverse', 'toReversed', 'concat', 'flat', 'toArray', 'fetch', 'lean', 'exec', 'execute', 'toJSON', 'all', 'json', 'entries', 'values', 'keys']);

export type ScanKind = 'lookup' | 'same-every-pass';
export interface LoopSite {
  kind: 'scan' | 'copy';
  node: Node;
  /** The outermost statement or call to rewrite. */
  loop: Node;
  method: string;
  /** Source text of the collection searched or built. */
  collection: string;
  scan?: ScanKind;
  outer: string;
  inner: string;
}

/** Every identifier in a subtree that is a value, not a property name. */
function valueNames(node: Node, out = new Set<string>()): Set<string> {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'Identifier') { out.add(node.name); return out; }
  if (isMember(node) && !node.computed) return valueNames(node.object, out);
  if (/^Object(Property|Method)$/.test(node.type) && !node.computed) return valueNames(node.value ?? node.body, out);
  if (/^TS(Type|As|Sat)/.test(node.type) && node.expression) return valueNames(node.expression, out);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'extra' || k === 'typeAnnotation' || k === 'typeParameters' || k.endsWith('Comments')) continue;
    const c = node[k];
    if (Array.isArray(c)) for (const x of c) { if (x && typeof x.type === 'string') valueNames(x, out); }
    else if (c && typeof c.type === 'string') valueNames(c, out);
  }
  return out;
}
/** Names a pattern binds. */
function patternNames(p: Node, out = new Set<string>()): Set<string> {
  if (!p) return out;
  if (p.type === 'Identifier') out.add(p.name);
  else if (p.type === 'ObjectPattern') for (const q of p.properties) patternNames(q.type === 'RestElement' ? q.argument : q.value, out);
  else if (p.type === 'ArrayPattern') for (const e of p.elements) patternNames(e, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  else if (p.type === 'TSParameterProperty') patternNames(p.parameter, out);
  return out;
}
const meets = (a: Set<string>, b: Set<string>) => { for (const x of a) if (b.has(x)) return true; return false; };
const lastName = (n: Node): string => {
  const b = bare(n);
  if (b?.type === 'Identifier') return b.name;
  if (isMember(b) && !b.computed) return b.property?.name ?? b.property?.id?.name ?? '';
  if (isCall(b)) {
    const c = calleeName(b);
    if (PASS_THROUGH.has(c) && isMember(bare(b.callee))) return lastName(bare(b.callee).object);
    if (/^(keys|values|entries|from)$/.test(c)) return lastName(b.arguments?.[0]);
    return c.replace(/^(get|find|fetch|list|load|query|select|search|read|retrieve|compute|build)(?=[A-Z])/, '');
  }
  return '';
};

export class LoopModel {
  private parents = new Map<Node, Node>();
  private nodes: Node[] = [];
  /** name -> declarations, each with the function (or program) that holds it. */
  private decls = new Map<string, Array<{ fn: Node; pattern: Node; init: Node; kind: 'var' | 'param' | 'loop' | 'import' }>>();
  private db: DbContext;
  private boundIn = new Map<Node, Set<string>>();
  /** name -> values assigned after the declaration, and arrays filled with push(). */
  private assigned = new Map<string, Node[]>();
  private filled = new Map<string, Node[]>();

  constructor(private ast: Node, private content: string) {
    walk(ast.program ?? ast, (n) => { this.nodes.push(n); }, this.parents);
    this.db = collectDbContext(ast);
    for (const n of this.nodes) this.declare(n);
  }
  private text(n: Node): string { return this.content.slice(n.start, n.end).replace(/\s+/g, ' '); }
  private fnOf(n: Node): Node { let p = this.parents.get(n); while (p && !isFn(p)) p = this.parents.get(p); return p ?? null; }
  private add(name: string, d: { fn: Node; pattern: Node; init: Node; kind: 'var' | 'param' | 'loop' | 'import' }) {
    const l = this.decls.get(name); if (l) l.push(d); else this.decls.set(name, [d]);
  }
  private declare(n: Node) {
    if (n.type === 'VariableDeclarator') {
      const loop = this.parents.get(this.parents.get(n));
      const own = loop && /^For(Of|In)Statement$/.test(loop.type) && loop.left === this.parents.get(n);
      for (const x of patternNames(n.id)) this.add(x, { fn: this.fnOf(n), pattern: n.id, init: own ? loop.right : n.init, kind: own ? 'loop' : 'var' });
    } else if (isFn(n)) for (const p of n.params ?? []) for (const x of patternNames(p)) this.add(x, { fn: n, pattern: p, init: null, kind: 'param' });
    else if (n.type === 'AssignmentExpression' && n.operator === '=' && n.left.type === 'Identifier') this.assigned.set(n.left.name, [...(this.assigned.get(n.left.name) ?? []), n.right]);
    else if (isCall(n) && /^(push|unshift|add)$/.test(calleeName(n)) && isMember(bare(n.callee)) && bare(bare(n.callee).object)?.type === 'Identifier') {
      const x = bare(bare(n.callee).object).name; this.filled.set(x, [...(this.filled.get(x) ?? []), n]);
    } else if (n.type === 'ImportDeclaration') for (const s of n.specifiers ?? []) this.add(s.local.name, { fn: null, pattern: s.local, init: null, kind: 'import' });
  }
  /** The declaration a name refers to: the innermost function around the use that has one. */
  private lookup(name: string, at: Node) {
    const l = this.decls.get(name);
    if (!l) return null;
    for (let fn: Node = isFn(at) ? at : this.fnOf(at); ; fn = fn ? this.fnOf(fn) : undefined) {
      if (fn === undefined) return null;
      const d = l.filter((x) => x.fn === fn);
      if (d.length) return d.length === 1 ? d[0] : d.filter((x) => (x.pattern.start ?? 0) <= at.start).pop() ?? d[0];
      if (!fn) return null;
    }
  }

  // ---- loops ------------------------------------------------------------------------------

  /** The loops a node runs in, innermost first. A function that is only defined there ends it. */
  private loops(n: Node): Array<{ node: Node; over: Node; body: Node }> {
    const out: Array<{ node: Node; over: Node; body: Node }> = [];
    for (let c = n, p = this.parents.get(n); p; c = p, p = this.parents.get(p)) {
      if (LOOPS.test(p.type) && c !== p.right && c !== p.init && c !== p.left) {
        out.push({ node: p, body: p.body, over: /^For(Of|In)Statement$/.test(p.type) ? p.right : this.countedOver(p) });
      }
      if (isFn(p)) {
        const call = this.parents.get(p);
        if (isCall(call) && call.arguments[0] === p && isMember(bare(call.callee)) && CALLBACK_METHODS.has(calleeName(call))) {
          out.push({ node: call, body: p, over: bare(call.callee).object });
        } else break;
      }
    }
    return out;
  }
  /** `i < xs.length`: the collection a counted loop walks. */
  private countedOver(loop: Node): Node {
    const t = loop.test;
    if (loop.type !== 'ForStatement' || t?.type !== 'BinaryExpression') return null;
    for (const s of [t.right, t.left]) if (isMember(bare(s)) && /^(length|size)$/.test(bare(s).property?.name ?? '')) return bare(s).object;
    return null;
  }
  /** Names whose value belongs to one pass of a loop. */
  private bound(loop: Node): Set<string> {
    let out = this.boundIn.get(loop);
    if (out) return out;
    out = new Set<string>();
    const from = isCall(loop) ? loop.arguments[0] : loop;
    walk(from, (n) => {
      if (n.type === 'VariableDeclarator') patternNames(n.id, out);
      else if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier') out!.add(n.left.name);
      else if (n.type === 'UpdateExpression' && n.argument.type === 'Identifier') out!.add(n.argument.name);
      else if (isFn(n)) for (const p of n.params) patternNames(p, out);
    });
    if (/^For(Of|In)Statement$/.test(loop.type)) patternNames(loop.left, out);
    this.boundIn.set(loop, out);
    return out;
  }
  /** A pass that waits for something costs far more than a search in memory. */
  private waits(loop: { node: Node; body: Node }): boolean {
    let found = false;
    const go = (n: Node, top: boolean): void => {
      if (found || !n || typeof n.type !== 'string') return;
      if (n.type === 'AwaitExpression') { found = true; return; }
      if (isFn(n) && !top) return;
      for (const k of Object.keys(n)) {
        if (k === 'loc' || k.endsWith('Comments')) continue;
        const c = n[k];
        if (Array.isArray(c)) c.forEach((x) => x && go(x, false)); else if (c && typeof c.type === 'string') go(c, false);
      }
    };
    go(loop.body, true);
    return found;
  }

  // ---- size -------------------------------------------------------------------------------

  /** Why a collection can grow, as far as this file shows, or null. */
  growth(expr: Node, at: Node, depth = 0): string | null {
    const n = bare(expr);
    if (!n || depth > 8) return null;
    if (depth === 0 && small(lastName(n))) return null;
    if (n.type === 'Identifier') {
      if (/^[A-Z][A-Z0-9_]+$/.test(n.name)) return null;
      const d = this.lookup(n.name, at);
      if (!d || d.kind !== 'var') return null;
      const direct = d.init ? this.fromInit(d.init, d.pattern, n.name, depth + 1) : null;
      if (direct) return direct;
      const mine = (l?: Node[]) => (l ?? []).filter((x) => this.lookup(n.name, x) === d && x.start < at.start);
      for (const v of mine(this.assigned.get(n.name))) { const g = this.fromInit(v, d.pattern, n.name, depth + 1); if (g) return g; }
      return this.filledFrom(mine(this.filled.get(n.name)), d, depth + 1);
    }
    if (isMember(n)) {
      // rows of an awaited answer: `page.data`, `result.rows`
      const base = bare(n.object), prop = n.property?.name ?? '';
      if (base?.type === 'Identifier' && !n.computed) {
        const d = this.lookup(base.name, at);
        if (d?.init && d.kind === 'var' && d.pattern.type === 'Identifier' && PAGE_OF.test(prop) && !small(prop) && !small(base.name.replace(/(Response|Result|Res|Data|Page|Query)$/, ''))) return this.answer(d.init);
      }
      if (isCall(base) && PAGE_OF.test(prop)) return this.answer(n.object);
      return null;
    }
    if (n.type === 'ArrayExpression') {
      for (const e of n.elements) if (e?.type === 'SpreadElement') { const g = this.growth(e.argument, at, depth + 1); if (g) return g; }
      return null;
    }
    if (n.type === 'NewExpression' && /^(Set|Map)$/.test(n.callee?.name ?? '')) return this.growth(n.arguments[0], at, depth + 1);
    if (n.type === 'LogicalExpression') return this.growth(n.left, at, depth + 1);
    if (n.type === 'ConditionalExpression') return this.growth(n.consequent, at, depth + 1) ?? this.growth(n.alternate, at, depth + 1);
    if (isCall(n)) {
      const m = calleeName(n), callee = bare(n.callee), recv = isMember(callee) ? bare(callee.object) : null;
      if (/^(keys|values|entries|from)$/.test(m) && /^(Object|Array)$/.test(recv?.name ?? '')) return this.growth(n.arguments[0], at, depth + 1);
      if (m === 'split' && /^['"`]\\r?\\?n?|\\n/.test(n.arguments[0] ? this.text(n.arguments[0]) : '')) return 'the lines of a text';
      if (recv && PASS_THROUGH.has(m) && !this.many(n)) return this.growth(recv, at, depth + 1);
      if (m === 'slice') return n.arguments.length > 1 ? null : this.growth(recv, at, depth + 1);
      return this.many(n);
    }
    return null;
  }
  /** `const ids = []; for (const row of rows) ids.push(row.id)`: as large as what fills it. */
  private filledFrom(pushes: Node[], d: { fn: Node; pattern: Node }, depth: number): string | null {
    for (const p of pushes) {
      const arg = p.arguments[0];
      if (arg?.type === 'SpreadElement') { const g = this.growth(arg.argument, p, depth); if (g) return g; }
      for (const l of this.loops(p)) if (l.node.start > (d.pattern.start ?? 0) && l.over) { const g = this.growth(l.over, l.node, depth); if (g) return g; }
    }
    return null;
  }
  private fromInit(init: Node, pattern: Node, name: string, depth: number): string | null {
    if (pattern.type === 'Identifier') {
      return /^AwaitExpression$/.test(init.type) ? this.answer(init) ?? this.growth(init, init, depth) : this.growth(init, init, depth);
    }
    // const { cursor } = findPaginated(...)
    const b = bare(init);
    if (pattern.type === 'ArrayPattern') { // const [a, b] = await Promise.all([qa, qb])
      const i = pattern.elements.findIndex((e: Node) => e && patternNames(e).has(name));
      if (isCall(b) && calleeName(b) === 'all' && b.arguments[0]?.type === 'ArrayExpression') { const e = b.arguments[0].elements[i]; return e && pattern.elements[i].type === 'Identifier' ? this.many(bare(e)) ?? null : null; }
      return i === 0 && init.type === 'AwaitExpression' && pattern.elements[0].type === 'Identifier' ? this.answer(init) : null;
    }
    if (pattern.type === 'ObjectPattern') {
      const p = pattern.properties.find((q: Node) => q.type !== 'RestElement' && patternNames(q.value).has(name));
      const key = p?.key?.name ?? '';
      if (!p || !PAGE_OF.test(key)) return null;
      return init.type === 'AwaitExpression' ? this.answer(init) : null;
    }
    return null;
  }
  /** An awaited value: rows if the call reads many things. */
  private answer(init: Node): string | null {
    const c = bare(init);
    return isCall(c) ? this.many(c) : null;
  }
  /** Does this call return many records, from a database, an API or a disk? */
  private many(call: Node): string | null {
    if (!isCall(call)) return null;
    const m = calleeName(call);
    if (!m || ONE.test(m) || small(noun(m))) return null;
    const recv = isMember(bare(call.callee)) ? lastName(bare(call.callee).object) : '';
    const waited = this.isAwaited(call);
    if (/^(readdir|readdirSync|glob|globSync)$/.test(m) || /^(glob|fg|globby|fastGlob)$/.test(recv) && m === 'sync') return 'the files on disk';
    if (small(recv.replace(/(DAL|DAO|Dao|Dal|Repository|Repo|Model|Service|Store|Collection|Query|Queries|Api|API|Client)$/, '')) && !!recv) return null;
    if (this.limited(call)) return null;
    // const { cursor } = Rooms.findPaginated(...); ... cursor.toArray()
    const from = isMember(bare(call.callee)) ? bare(bare(call.callee).object) : null;
    const made = from?.type === 'Identifier' ? bare(this.lookup(from.name, call)?.init) : null;
    if (isCall(made) && this.limited(made)) return null;
    if (MANY.test(m) && (waited || classifyDatabaseCall(call, m, this.db, waited))) return `the records ${m}() returns`;
    if (waited && m === 'list') return `what ${recv ? `${recv}.` : ''}list() returns`;
    const db = classifyDatabaseCall(call, m, this.db, waited) ?? (DATA_LAYER.test(recv) && /^(find|get|list|query|select|search|fetch|load)/.test(m) ? 'Data layer' : null);
    if (db && waited) return `the rows ${recv ? `${recv}.` : ''}${m}() returns`;
    const r = READ.exec(m);
    if (waited && r && /[^s]s$|List$|All$/.test(noun(r[2])) && !small(noun(r[2]))) return `what ${m}() returns`;
    return null;
  }
  private isAwaited(call: Node): boolean {
    let c = call, p = this.parents.get(call);
    while (p) {
      if (p.type === 'AwaitExpression') return true;
      if (isMember(p) && p.object === c || isCall(p) && p.callee === c || /^TS|Parenthesized/.test(p.type)) { c = p; p = this.parents.get(p); continue; }
      if (p.type === 'ArrayExpression') { const q = this.parents.get(p); if (isCall(q) && calleeName(q) === 'all') return true; }
      return false;
    }
    return false;
  }
  /** `take: 20`, `.limit(10)`: at most a hundred. With an offset, or from `start` to `stop`, it is one page. */
  private limited(call: Node): boolean {
    const t = this.text(call);
    if (/\b(skip|offset|page|pageNumber|cursor|after|startAfter)\b\s*[:(,}]/.test(t) && /\b(take|limit|pageSize|perPage|first|size|count)\b\s*[:(,}]/.test(t)) return true;
    if (/[a-z]Paginated|[a-z]Page(d|s?ById)?\b/.test(calleeName(call))) return true;
    const args = call.arguments.map((a: Node) => bare(a));
    for (let i = 0; i + 1 < args.length; i++) {
      const [a, b] = [args[i], args[i + 1]];
      if (a.type === 'Identifier' && /^(start|from|offset|skip)$/.test(a.name) && b.type === 'Identifier' && /^(stop|end|to|limit|count)$/.test(b.name)) return true;
      if (a.type === 'NumericLiteral' && b.type === 'NumericLiteral' && b.value - a.value > 0 && b.value - a.value <= 100) return true;
    }
    const m = /\b(take|limit|pageSize|perPage|first|size)\b\s*[:(]\s*(\d+)/.exec(t);
    return !!m && Number(m[2]) <= 100;
  }

  // ---- what repeats -----------------------------------------------------------------------

  /** Is there an equality in the test with the searched item on one side only? */
  private keyed(test: Node, item: Set<string>, pass: Set<string>): ScanKind | null {
    const t = bare(test);
    if (!t) return null;
    if (t.type === 'LogicalExpression' && t.operator === '&&') return this.keyed(t.left, item, pass) ?? this.keyed(t.right, item, pass);
    if (t.type !== 'BinaryExpression' || !/^===?$/.test(t.operator)) return null;
    const l = valueNames(t.left), r = valueNames(t.right);
    const [own, other] = meets(l, item) ? [l, r] : [r, l];
    if (!meets(own, item) || meets(other, item) || meets(own, pass)) return null;
    if (!other.size) return null; // compared with a constant: the same few every time
    return meets(other, pass) ? 'lookup' : 'same-every-pass';
  }
  private result(fn: Node): Node {
    if (fn.body.type !== 'BlockStatement') return fn.body;
    const b = fn.body.body;
    return b.length === 1 && b[0].type === 'ReturnStatement' ? b[0].argument : null;
  }

  sites(): LoopSite[] {
    const out: LoopSite[] = [];
    for (const n of this.nodes) {
      const s = isCall(n) ? this.searchCall(n) ?? this.reduceCopy(n) ?? this.searchLoop(n) : /^For(Of)?Statement$/.test(n.type) ? this.searchLoop(n) : n.type === 'AssignmentExpression' ? this.assignCopy(n) : null;
      if (s) out.push(s);
    }
    return out;
  }
  private searchCall(n: Node): LoopSite | null {
    const m = calleeName(n), callee = bare(n.callee);
    if (!isMember(callee) || !(SEARCHES.has(m) || m === 'includes' || m === 'indexOf')) return null;
    const arg = n.arguments[0];
    if (!arg) return null;
    const loops = this.loops(n);
    if (!loops.length) return null;
    const pass = new Set(loops.flatMap((l) => [...this.bound(l.node)]));
    let scan: ScanKind | null;
    if (SEARCHES.has(m)) {
      if (!isFn(arg) || !arg.params.length) return null;
      scan = this.keyed(this.result(arg), patternNames(arg.params[0]), this.without(pass, patternNames(arg.params[0])));
    } else {
      const names = valueNames(arg);
      scan = n.arguments.length === 1 && names.size && meets(names, pass) ? 'lookup' : null;
    }
    if (!scan) return null;
    return this.site(n, callee.object, m, scan, loops);
  }
  private without(a: Set<string>, b: Set<string>): Set<string> { return new Set([...a].filter((x) => !b.has(x))); }
  /**
   * A loop whose whole body is `if (y.id === x.id) { ... }`, inside a loop over xs: written
   * with for...of, with an index, or with forEach.
   */
  private searchLoop(n: Node): LoopSite | null {
    if (n.await) return null;
    const each = isCall(n);
    const over = each ? (isMember(bare(n.callee)) ? bare(n.callee).object : null) : n.type === 'ForOfStatement' ? n.right : this.countedOver(n);
    const fn = each ? n.arguments[0] : null;
    if (!over || each && (calleeName(n) !== 'forEach' || !isFn(fn))) return null;
    const loops = this.loops(n);
    if (!loops.length) return null;
    const block = each ? fn.body : n.body;
    const body = block.type === 'BlockStatement' ? block.body : [block];
    const rest = body.filter((s: Node) => s.type !== 'VariableDeclaration');
    if (rest.length !== 1 || rest[0].type !== 'IfStatement' || rest[0].alternate) return null;
    const item = new Set<string>();
    if (each) patternNames(fn.params[0], item);
    else if (n.type === 'ForOfStatement') patternNames(n.left.type === 'VariableDeclaration' ? n.left.declarations[0].id : n.left, item);
    else if (n.init?.type === 'VariableDeclaration') for (const d of n.init.declarations) patternNames(d.id, item);
    if (!item.size) return null;
    for (const s of body) if (s.type === 'VariableDeclaration') for (const d of s.declarations) if (d.init && meets(valueNames(d.init), item)) patternNames(d.id, item);
    const pass = this.without(new Set(loops.flatMap((l) => [...this.bound(l.node)])), item);
    return this.keyed(rest[0].test, item, pass) === 'lookup' ? this.site(n, over, each ? 'forEach' : 'for', 'lookup', loops) : null;
  }
  private site(n: Node, over: Node, method: string, scan: ScanKind, loops: Array<{ node: Node; over: Node; body: Node }>): LoopSite | null {
    const names = valueNames(over);
    const root = bare(over);
    // A collection that belongs to the pass is its own data.
    const end = loops.findIndex((l) => meets(names, this.bound(l.node)));
    const outside = end < 0 ? loops : loops.slice(0, end);
    if (!outside.length) return null;
    if (outside.some((l) => this.waits(l))) return null;
    const outer = outside.map((l) => l.over && this.growth(l.over, l.node)).find(Boolean) ?? null;
    if (!outer) return null;
    let inner = this.growth(root, n);
    if (!inner && !small(lastName(root))) {
      if (outside.some((l) => l.over && this.text(bare(l.over)) === this.text(root))) inner = 'the same collection';
      else if (this.grownIn(root, outside.filter((l) => l.over && this.growth(l.over, l.node)))) inner = 'filled by the same loop';
    }
    if (!inner) return null;
    return { kind: 'scan', node: n, loop: outside[outside.length - 1].node, method, collection: this.text(root), scan, outer, inner };
  }
  /** `seen.push(x)` in the loop, with `seen` declared outside it. */
  private grownIn(root: Node, loops: Array<{ node: Node }>): boolean {
    const t = this.text(root);
    if (!/^[\w.$]+$/.test(t)) return false;
    return loops.some((l) => { let hit = false; walk(isCall(l.node) ? l.node.arguments[0] : l.node.body, (x) => { if (!hit && isCall(x) && calleeName(x) === 'push' && isMember(bare(x.callee)) && this.text(bare(bare(x.callee).object)) === t) hit = true; }); return hit; });
  }

  /** reduce((acc, x) => ({ ...acc, [x.id]: x }), {}): every pass copies all the ones before. */
  private reduceCopy(n: Node): LoopSite | null {
    if (calleeName(n) !== 'reduce' || !isMember(bare(n.callee))) return null;
    const fn = n.arguments[0];
    if (!isFn(fn) || fn.params[0]?.type !== 'Identifier' || !fn.params[1] || fn.async) return null;
    const acc = fn.params[0].name, item = patternNames(fn.params[1]);
    if (fn.params[2]) patternNames(fn.params[2], item);
    walk(fn.body, (x) => { if (x.type === 'VariableDeclarator' && x.init && meets(valueNames(x.init), item)) patternNames(x.id, item); });
    const hits: Node[] = [];
    const go = (x: Node): void => {
      if (!x || typeof x.type !== 'string' || isFn(x)) return;
      if (this.adds(x, acc, item)) { hits.push(x); return; }
      for (const k of Object.keys(x)) { if (k === 'loc' || k.endsWith('Comments')) continue; const c = x[k]; if (Array.isArray(c)) c.forEach(go); else if (c && typeof c.type === 'string') go(c); }
    };
    go(fn.body);
    // `{ ...acc, [k]: acc[k] + 1 }` groups: it grows with the groups, not with the items, and there
    // may be three of them. `{ ...acc, [k]: [...acc[k], x] }` copies the group too, and that grows.
    let hit = hits[0];
    if (hit?.type === 'ObjectExpression' && this.reads(fn.body, acc)) hit = hits.find((h) => this.copiesGroup(h, acc));
    if (!hit) return null;
    const over = bare(n.callee).object, grows = this.growth(over, n);
    if (!grows) return null;
    return { kind: 'copy', node: hit, loop: n, method: 'reduce', collection: this.text(bare(over)), outer: grows, inner: grows };
  }
  /** for (const x of xs) out = [...out, x]: the same, written as a loop. */
  private assignCopy(n: Node): LoopSite | null {
    if (n.operator !== '=' || n.left.type !== 'Identifier') return null;
    const loops = this.loops(n), name = n.left.name;
    if (!loops.length || !this.adds(bare(n.right), name, new Set(loops.flatMap((l) => [...this.bound(l.node)])))) return null;
    const d = this.lookup(name, n);
    // Declared inside the loop, it starts again with every pass.
    const outside = loops.filter((l) => d?.pattern && !(d.pattern.start >= l.node.start && d.pattern.end <= l.node.end));
    if (!outside.length || outside.some((l) => this.waits(l))) return null;
    const grows = outside.map((l) => l.over && this.growth(l.over, l.node)).find(Boolean);
    if (!grows) return null;
    return { kind: 'copy', node: n, loop: outside[outside.length - 1].node, method: 'assignment', collection: name, outer: grows, inner: grows };
  }
  /** A copy of the accumulator with something of the item's added: it grows with every pass. */
  private adds(x: Node, acc: string, item: Set<string>): boolean {
    const spread = (e: Node) => e?.type === 'SpreadElement' && e.argument.type === 'Identifier' && e.argument.name === acc;
    if (x.type === 'ObjectExpression') return x.properties.some(spread) && x.properties.some((p: Node) => (p.computed && meets(valueNames(p.key), item)) || (p.type === 'SpreadElement' && !spread(p) && meets(valueNames(p.argument), item)));
    if (x.type === 'ArrayExpression') return x.elements.some(spread) && x.elements.some((e: Node) => e && !spread(e));
    return isCall(x) && calleeName(x) === 'concat' && isMember(bare(x.callee)) && bare(bare(x.callee).object).name === acc;
  }
  /** `acc[k]` */
  private group(e: Node, acc: string): boolean { const g = bare(e); return isMember(g) && g.computed && bare(g.object)?.type === 'Identifier' && bare(g.object).name === acc; }
  private reads(x: Node, acc: string): boolean { let hit = false; walk(x, (y) => { if (this.group(y, acc)) hit = true; }); return hit; }
  private copiesGroup(x: Node, acc: string): boolean {
    let hit = false;
    const of = (e: Node) => this.group(e, acc) || bare(e)?.type === 'LogicalExpression' && this.group(bare(e).left, acc);
    walk(x, (y) => {
      if (y.type === 'ArrayExpression' && y.elements.some((e: Node) => e?.type === 'SpreadElement' && of(e.argument))) hit = true;
      if (isCall(y) && calleeName(y) === 'concat' && isMember(bare(y.callee)) && of(bare(y.callee).object)) hit = true;
    });
    return hit;
  }
}
