/**
 * Missing index rules: Study 05, rebuilt in the Missing Index story (empirical-study/stories/02-missing-index).
 *
 * Reads the Prisma schema, and then the queries that use it:
 *   index/missing-fk-index     : a foreign key with no index
 *   index/missing-filter-index : a query whose filter no index can narrow, so that the whole table is read
 *   index/missing-sort-index   : the first rows of a sorted table that no index keeps in order
 *
 * Foreign keys. The first version guessed them from the name (`/Id$/`), did not read `@@unique`, and took every
 * column of a composite index as indexed. This one reads `@relation(fields: [...])` and was compared with Prisma's own
 * parser on 2,961 schemas. MySQL adds the index itself, so there a foreign key is only reported with
 * `relationMode = "prisma"`.
 *
 * Queries (stage 4 of the story, 2026-12-31). The second version asked for an index on every column in a
 * `where`. `where: { id, deletedAt: null }` is answered by the primary key, and `deletedAt` was still
 * reported; so were relations, which are not columns. Those findings were
 * 1,915 of the 8,818 in 51 applications. On 52 others the filter rule is now right in 52 of 67 (78%), and the sort
 * rule, in 0 of 2, is experimental.
 * A finding now needs all of this:
 *   - every condition of the query is in the code (no variable, no spread);
 *   - none of the conditions that have to hold is on the first column of an index, and none goes through
 *     another table;
 *   - one of them is on a column that an index would help with: not a boolean or an enum, not `null`, `not` or
 *     `contains`, not one fixed text such as `status: 'active'`.
 * One finding per model and set of columns, with the other places that need it.
 *
 * Removed: index/missing-composite, which asked for a composite index where a single one already narrows the
 * query. Whether that is worth another index depends on how many rows are left, and the code does not say.
 */

import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import * as t from '@babel/types';
import type { RuleDefinition, DiagnosticIssue } from '../types';

const PRISMA_PATTERNS = ['*.prisma'];   // a schema can be split over a folder
const TS_PATTERNS = ['*.ts', '*.tsx', '*.js', '*.mjs'];

/** Code whose queries nobody waits for. */
const NOT_PRODUCT_PATH = new RegExp([
  String.raw`(^|/)([\w.-]*[-_.])?(tests?|specs?|e2e)([-_.][\w.-]*)?(/|$)`,
  String.raw`(^|/)(__tests__|__mocks__|__fixtures__|fixtures|mocks?|cypress|playwright|testing)(/|$)`,
  String.raw`[._-](tests?|spec|test-d|e2e|e2e-spec|cy|stories|story|bench)(\.\w+)*\.[cm]?[jt]sx?$`,
  String.raw`(^|/)(examples?|samples?|sandbox|playgrounds?|benchmarks?|demos?|docs?)(/|$)`,
  String.raw`(^|/)(scripts|bin)(/|$)`,
  String.raw`(^|/)(migrations?|upgrades?|seeds?|seeders?)(/|$)|\.seed\.|(^|/)(migrate|migration|upgrade|seed)s?\.\w+$`,
].join('|'), 'i');

// ---------------------------------------------------------------------------
// Prisma schema model
// ---------------------------------------------------------------------------

interface FieldInfo {
  name: string;
  type: string;
  line: number;
  /** Declared via @relation(fields: [...]) on this model. */
  isForeignKey: boolean;
}

/** An index and where it came from. All of them serve queries identically. */
interface IndexInfo {
  columns: string[];
  /**
   * `index` is a deliberate `@@index`. `unique` is `@unique` or `@@unique`,
   * and `id` is a primary key — both of those create a real index as a side
   * effect of enforcing a constraint, which is why coverage must count them,
   * and why counting them as "indexes this project added for performance"
   * would overstate the case.
   */
  source: 'index' | 'unique' | 'id';
}

interface ModelInfo {
  name: string;
  line: number;
  fields: Map<string, FieldInfo>;
  /**
   * Every index on the model, as an ordered column list. Covers @id, @unique,
   * @@id, @@unique and @@index — Postgres builds a real index for all of them.
   */
  indexes: IndexInfo[];
  /**
   * Every foreign key, one entry per `@relation(fields: [...])`. A composite
   * foreign key is *one* entry with several columns, not several foreign keys:
   * `@relation(fields: [chequeNo, uniqueNo])` needs one index that leads with
   * both, and counting it as two would double it in the denominator and report
   * the second column as unindexed even when a matching composite index exists.
   */
  foreignKeys: Array<{ columns: string[]; line: number }>;
  /**
   * Marked `@@ignore`. Prisma leaves these out of its own model list — they
   * are typically introspected tables Prisma Client cannot use — so their
   * foreign keys were never Prisma's to index and are not counted.
   */
  ignored: boolean;
  /**
   * The model block exactly as written in schema.prisma, comments included,
   * from `model X {` through its closing brace. The fix for every index
   * finding is an edit to this block, so it travels with the finding as
   * `codeBefore` and the solution generator hands back the reader's own model
   * with one line added, rather than a template about a model it invented.
   */
  source: string;
}

/** An index serves a single-field lookup only when that field leads it. */
function servesField(model: ModelInfo, field: string): boolean {
  return model.indexes.some(index => index.columns[0] === field);
}

/**
 * An index serves a multi-field filter when the fields cover a prefix of it.
 * `@@index([a, b, c])` serves `{a, b}` but not `{b, c}`.
 */
function servesFieldSet(model: ModelInfo, fields: string[]): boolean {
  const wanted = new Set(fields);
  return model.indexes.some(({ columns }) => {
    if (columns.length < wanted.size) return false;
    for (let i = 0; i < wanted.size; i++) {
      if (!wanted.has(columns[i])) return false;
    }
    return true;
  });
}

/**
 * Blank out comments, keeping every newline so line numbers stay exact.
 *
 * The attribute patterns below match anywhere on a line, so without this a
 * commented-out `// @@index([userId])` was read as a real index — the
 * foreign key was then reported as covered when Prisma, correctly, sees no
 * index at all. Block comments are worse: Prisma accepts `/* ... *\/` and
 * ignores whole models inside one, which the line parser read as live.
 * Both were found by cross-checking every corpus schema against Prisma's own
 * parser.
 *
 * Quoted strings are respected, so `@default("https://example.com")` keeps
 * its `//`. A string cannot span lines in Prisma, so an unterminated quote is
 * closed at the newline rather than swallowing the rest of the file.
 */
function stripComments(content: string): string {
  let out = '';
  let i = 0;
  let inString = false;

  while (i < content.length) {
    const c = content[i];
    const next = content[i + 1];

    if (inString) {
      if (c === '\\' && i + 1 < content.length) {
        out += c + next;
        i += 2;
        continue;
      }
      out += c;
      if (c === '"' || c === '\n') inString = false;
      i++;
      continue;
    }

    if (c === '"') {
      inString = true;
      out += c;
      i++;
      continue;
    }

    if (c === '/' && next === '*') {
      const end = content.indexOf('*/', i + 2);
      const stop = end === -1 ? content.length : end + 2;
      out += content.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    if (c === '/' && next === '/') {
      const end = content.indexOf('\n', i);
      const stop = end === -1 ? content.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }

    out += c;
    i++;
  }

  return out;
}

export function parseSchema(content: string): Map<string, ModelInfo> {
  const models = new Map<string, ModelInfo>();
  const lines = stripComments(content).split('\n');
  // stripComments blanks comments in place, so a column in `lines` is the
  // same column in `rawLines`. That is what lets a model's closing brace,
  // found in the stripped text, cut the original text at the same point.
  const rawLines = content.split('\n');
  let current: ModelInfo | null = null;
  let currentStart = 0;
  /** Where `model` begins on its line — not 0 after `}model Next {`. */
  let currentStartCol = 0;

  /** Close the open model at line `i`, whose closing brace is at `braceCol`. */
  const closeModel = (i: number, braceCol: number): void => {
    if (!current) return;
    const block = rawLines.slice(currentStart, i);
    if (block.length > 0) block[0] = block[0].slice(currentStartCol);
    block.push(rawLines[i].slice(0, braceCol + 1));
    current.source = block.join('\n');
    current = null;
  };

  const columnsOf = (raw: string): string[] =>
    raw.split(',').map(f => f.trim().split('(')[0].trim()).filter(Boolean);

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const lineNo = i + 1;

    // `}model Next {` — Prisma accepts a closing brace and the next block
    // declaration on the same line. The model pattern requires `model` at
    // the start of a line, so fazendansaibiraci-wq/gestao-fazenda lost a whole
    // model and its five foreign keys: the `}` closed the previous model and
    // the declaration on the same line was never seen. Close, then carry on
    // with whatever follows the brace, on the same line number.
    const closeThen = line.match(/^\s*\}\s*(\S.*)$/);
    if (closeThen) {
      closeModel(i, line.indexOf('}'));
      line = closeThen[1];
    }

    const modelMatch = line.match(/^\s*model\s+(\w+)\s*\{/);
    if (modelMatch) {
      current = {
        name: modelMatch[1], line: lineNo, fields: new Map(), indexes: [], foreignKeys: [],
        ignored: false, source: '',
      };
      currentStart = i;
      currentStartCol = lines[i].length - line.length + line.search(/\S/);
      models.set(current.name, current);
      continue;
    }
    if (!current) continue;
    if (/^\s*\}/.test(line)) { closeModel(i, line.indexOf('}')); continue; }

    if (/@@ignore\b/.test(line)) { current.ignored = true; continue; }

    // Block attributes: @@index, @@unique, @@id — all become real indexes.
    //
    // Prisma accepts a single field without brackets: `@@index(companyId)` is
    // the same index as `@@index([companyId])`, and Prisma's own DMMF records
    // it as one. The first version of this regex required the brackets, so
    // that form was silently dropped and both its fields were reported as
    // unindexed. Found during manual verification of the schema corpus.
    const blockIndex = line.match(
      /@@(index|unique|id)\s*\(\s*(?:fields\s*:\s*)?(?:\[([^\]]+)\]|([A-Za-z_]\w*))/,
    );
    if (blockIndex) {
      const columns = blockIndex[2] !== undefined ? columnsOf(blockIndex[2]) : [blockIndex[3]];
      const kind = blockIndex[1] as 'index' | 'unique' | 'id';
      if (columns.length > 0) current.indexes.push({ columns, source: kind });
      continue;
    }

    // Prisma does not require indentation. WinnieLooh/BoboQ has every field
    // at column 0, and `^\s+` required at least one leading space, so all its
    // fields — and its three foreign keys — were silently skipped. This only
    // runs inside a model block (`current` is set), so `^\s*` cannot pick up
    // generator, datasource or enum lines.
    const fieldMatch = line.match(/^\s*(\w+)\s+([\w[\]?]+)/);
    if (!fieldMatch) continue;
    const [, name, type] = fieldMatch;

    // `project Project @relation(fields: [projectId], references: [id])`
    // names the foreign key column. This is the declaration, not a guess.
    // `fields: projectId` without brackets is equally valid Prisma; missing it
    // would leave the foreign key out of the denominator entirely, which is
    // worse than a false positive because nothing shows up to be checked.
    // Prisma also allows whitespace before the colon — DivijJ16's schema
    // writes `fields : [userId]`, which `fields:` did not match.
    const relation = line.match(/@relation\s*\([^)]*fields\s*:\s*(?:\[([^\]]+)\]|([A-Za-z_]\w*))/);
    if (relation) {
      const columns = relation[1] !== undefined ? columnsOf(relation[1]) : [relation[2]];
      for (const fk of columns) {
        const existing = current.fields.get(fk);
        if (existing) existing.isForeignKey = true;
        else current.fields.set(fk, { name: fk, type: 'unknown', line: lineNo, isForeignKey: true });
      }
      const key = columns.join(',');
      if (columns.length > 0 && !current.foreignKeys.some(f => f.columns.join(',') === key)) {
        current.foreignKeys.push({ columns, line: lineNo });
      }
      // The relation field itself is not a column.
      continue;
    }

    const existing = current.fields.get(name);
    if (existing) {
      existing.type = type;
      existing.line = lineNo;
    } else {
      current.fields.set(name, { name, type, line: lineNo, isForeignKey: false });
    }

    // Field-level @id / @unique are single-column indexes.
    if (/@id\b/.test(line)) current.indexes.push({ columns: [name], source: 'id' });
    else if (/@unique\b/.test(line)) current.indexes.push({ columns: [name], source: 'unique' });
  }

  // A schema that ends without closing its last model: keep what is there.
  if (current) {
    const rest = rawLines.slice(currentStart);
    rest[0] = rest[0].slice(currentStartCol);
    (current as ModelInfo).source = rest.join('\n');
  }

  return models;
}

// ---------------------------------------------------------------------------
// Recommendation format
// ---------------------------------------------------------------------------

/**
 * The recommendation every index rule emits. All four rules build it here, and
 * the solution generator reads the model and columns back with
 * `parseIndexRecommendation` — keeping both halves in one file is what stops
 * the wording drifting away from the parser.
 */
export function indexRecommendation(model: string, columns: string[]): string {
  return `Add @@index([${columns.join(', ')}]) to model '${model}' in schema.prisma`;
}

/** The model and columns an index finding asks for, or null if it names none. */
export function parseIndexRecommendation(recommendation: string): { model: string; columns: string[] } | null {
  const match = recommendation.match(/@@index\(\[([^\]]+)\]\) to model '(\w+)'/);
  if (!match) return null;
  const columns = match[1].split(',').map(c => c.trim()).filter(Boolean);
  return columns.length > 0 ? { model: match[2], columns } : null;
}

/** One foreign key and whether any index can serve it. */
export interface ForeignKeyCoverage {
  model: string;
  columns: string[];
  /** The line of the first column's declaration. */
  line: number;
  indexed: boolean;
}

/**
 * Every foreign key across the given models, with its coverage.
 *
 * This is the one place foreign-key coverage is decided. The detection rule,
 * the scan metrics and the study harness all call it, so the number of
 * findings, the denominator in `results.json` and the figures in an article
 * cannot disagree — the study script previously reimplemented the coverage
 * check itself, which is how a second implementation starts to drift.
 *
 * A composite foreign key counts as covered only when a single index leads
 * with *all* of its columns. An index leading with just the first column does
 * help Postgres, but it still re-checks the remaining columns row by row,
 * so it is not taken as covered.
 */
export function foreignKeyCoverage(models: Map<string, ModelInfo>): ForeignKeyCoverage[] {
  const out: ForeignKeyCoverage[] = [];
  for (const model of models.values()) {
    if (model.ignored) continue;
    for (const fk of model.foreignKeys) {
      out.push({
        model: model.name,
        columns: fk.columns,
        line: model.fields.get(fk.columns[0])?.line ?? fk.line,
        indexed: servesFieldSet(model, fk.columns),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cross-file model registry
// ---------------------------------------------------------------------------

let schemaModels: Map<string, ModelInfo> = new Map();
/** Every definition of a model: an application can have one schema per database. */
let definitions: Map<string, ModelInfo[]> = new Map();
let sites: QuerySite[] = [];
/** Folders whose datasource adds an index to every foreign key by itself. */
let indexedByDatabase: Set<string> = new Set();

/** Query call sites examined this scan. Not derivable from the registry. */
let querySitesExamined = 0;

/**
 * Clear models collected from a previous scan. The engine calls this before
 * every run: without it, models leak between scans of different projects, and
 * a stale model makes findings that name fields the current schema does not
 * have.
 */
export function resetIndexRuleCache(): void {
  schemaModels = new Map();
  definitions = new Map();
  sites = [];
  indexedByDatabase = new Set();
  querySitesExamined = 0;
}

/**
 * Denominators for this scan.
 *
 * "12 unindexed foreign keys" is not a result on its own — across 20 foreign
 * keys it is a broken schema, across 400 it is housekeeping. Prevalence is the
 * question an application report answers, so the count of what was examined
 * ships alongside the count of what was found.
 *
 * Foreign-key figures are computed from the parsed models rather than tallied
 * during detection, so they cannot drift from what the rules actually saw.
 *
 * `index.explicitIndexes` counts `@@index` only. Primary keys and unique
 * constraints also create real indexes, and coverage checks count them — but
 * reporting them here would inflate the figure with indexes nobody chose to
 * add. A schema with eight models has at least eight primary keys whether or
 * not anyone thought about performance.
 */
export function indexRuleMetrics(): Record<string, number> {
  let models = 0;
  let explicitIndexes = 0;

  for (const model of schemaModels.values()) {
    if (model.ignored) continue;
    models++;
    explicitIndexes += model.indexes.filter(i => i.source === 'index').length;
  }

  const coverage = foreignKeyCoverage(schemaModels);

  return {
    'index.models': models,
    'index.explicitIndexes': explicitIndexes,
    'index.foreignKeys': coverage.length,
    'index.foreignKeysIndexed': coverage.filter(fk => fk.indexed).length,
    'index.querySitesExamined': querySitesExamined,
  };
}

// ---------------------------------------------------------------------------
// Schema-level detection
// ---------------------------------------------------------------------------

const folderOf = (file: string): string => file.replace(/\\/g, '/').split('/').slice(0, -1).join('/');

function detectSchemaIssues(filePath: string, _content: string, _ast: any): DiagnosticIssue[] {
  const models = parseSchema(_content);
  for (const [name, model] of models) {
    schemaModels.set(name, model);
    definitions.set(name, [...(definitions.get(name) ?? []), model]);
  }
  // InnoDB creates the index with the constraint. With relationMode = "prisma" there is no constraint.
  const datasource = stripComments(_content).match(/\bdatasource\s+\w+\s*\{([^}]*)\}/)?.[1] ?? '';
  if (/provider\s*=\s*"mysql"/.test(datasource) && !/relationMode\s*=\s*"prisma"/.test(datasource)) indexedByDatabase.add(folderOf(filePath));
  if (NOT_PRODUCT_PATH.test(filePath.replace(/\\/g, '/'))) return [];

  const issues: DiagnosticIssue[] = [];

  for (const fk of foreignKeyCoverage(models)) {
    if (fk.indexed) continue;

    const label = fk.columns.length === 1 ? `'${fk.columns[0]}'` : `[${fk.columns.join(', ')}]`;

    issues.push({
      id: '', rule: 'index/missing-fk-index', category: 'index', severity: 'high',
      file: filePath, line: fk.line,
      title: `Foreign key ${label} on '${fk.model}' has no index`,
      description:
        `Prisma does not create indexes for foreign keys — unlike Rails and Django, which do it ` +
        `automatically. Every query filtering or joining on ${label}, and every cascading ` +
        `delete of the parent row, scans the whole '${fk.model}' table.`,
      codeBefore: models.get(fk.model)?.source,
      recommendation: indexRecommendation(fk.model, fk.columns),
      studyReference: 'Study 05, BM-03',
      empiricalSpeedup: '10–100× depending on table size',
      confidence: 0.9,
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Query call-site detection
// ---------------------------------------------------------------------------

interface QuerySite {
  file: string;
  line: number;
  column: number;
  model: string;
  kind: 'filter' | 'sort';
  columns: string[];
}

/** `prisma.subscriber.findMany(...)` / `tx.subscriber.count(...)` → "Subscriber". */
function prismaModelName(callee: any): string | null {
  const owner = callee.object;
  if (!t.isMemberExpression(owner) || !t.isIdentifier(owner.property)) return null;
  const rootName = t.isIdentifier(owner.object)
    ? owner.object.name
    : t.isMemberExpression(owner.object) && t.isIdentifier(owner.object.property)
      ? owner.object.property.name
      : null;
  if (!rootName || !/^(prisma|prismaClient|db|tx|trx|client)$/i.test(rootName)) return null;
  const raw = owner.property.name;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

const SCALARS = new Set(['String', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Bytes', 'Boolean', 'Json']);
/** Types with enough different values for an index on the column to leave few rows. */
const SELECTIVE = new Set(['String', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Bytes']);
const EQUAL = new Set(['equals', 'in']);
const RANGE = new Set(['gt', 'gte', 'lt', 'lte']);

/**
 * What a filter leaves the database to do.
 *   served  : an index narrows it
 *   unknown : it depends on something that is not in this code, or goes through another table
 *   scan    : no index narrows it. `equal` and `range` are the columns for which one would, if any
 */
type Access = { kind: 'served' } | { kind: 'unknown' } | { kind: 'scan'; equal: string[]; range: string[]; text: boolean };

const keyOf = (prop: any): string | null =>
  prop.computed ? null : t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : null;

const unwrap = (node: any): any => {
  while (t.isTSAsExpression(node) || t.isTSSatisfiesExpression(node) || t.isTSNonNullExpression(node) || t.isParenthesizedExpression(node)) node = node.expression;
  return node;
};

/** A value written in the code is the same on every call: `status: 'active'`, `type: { in: ['a', 'b'] }`. */
const isFixed = (node: any): boolean => {
  node = unwrap(node);
  return t.isStringLiteral(node) || t.isNumericLiteral(node) || (t.isArrayExpression(node) && node.elements.every(isFixed))
    || (t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.object) && /^[A-Z]/.test(node.object.name));   // Status.ACTIVE
};

function accessOf(where: any, model: ModelInfo): Access {
  where = unwrap(where);
  if (!t.isObjectExpression(where)) return { kind: 'unknown' };
  const equal: string[] = [], range: string[] = [];
  let served = false, unknown = false, text = false;
  const take = (inner: Access) => {
    if (inner.kind === 'served') served = true;
    else if (inner.kind === 'unknown') unknown = true;
    else { equal.push(...inner.equal); range.push(...inner.range); text ||= inner.text; }
  };

  for (const prop of where.properties) {
    if (!t.isObjectProperty(prop)) { unknown = true; continue; }          // ...(teamId ? { teamId } : {})
    const key = keyOf(prop);
    const value = unwrap(prop.value);
    if (key === 'AND') {
      if (t.isArrayExpression(value)) value.elements.forEach((e: any) => take(accessOf(e, model)));
      else take(accessOf(value, model));
      continue;
    }
    if (key === 'OR') {
      if (!t.isArrayExpression(value) || value.elements.length === 0) { unknown = true; continue; }
      const branches = value.elements.map((e: any) => accessOf(e, model));
      if (branches.every((b: Access) => b.kind === 'served')) served = true;
      // One branch without an index reads the whole table. Naming one index would not be the whole answer.
      else unknown = true;
      continue;
    }
    if (key === 'NOT') { text = true; continue; }
    const field = key ? model.fields.get(key) : undefined;
    const type = field?.type.replace(/[?[\]]/g, '') ?? '';
    // A relation, a compound key (`projectId_email`), or a name that this schema does not have
    if (!field || (!SCALARS.has(type) && (schemaModels.has(type) || type === 'unknown')) || field.type.includes('[')) { unknown = true; continue; }
    if (t.isIdentifier(value) && value.name === 'undefined') continue;

    let use: 'equal' | 'range' | 'none' = 'equal', fixed = isFixed(value);
    if (t.isNullLiteral(value) || t.isBooleanLiteral(value)) use = 'none';
    else if (t.isObjectExpression(value)) {
      const operators = value.properties.map((q: any) => (t.isObjectProperty(q) ? keyOf(q) : null));
      const operand = value.properties.find((q: any) => t.isObjectProperty(q) && EQUAL.has(keyOf(q) ?? '')) as any;
      if (operators.includes(null)) { unknown = true; continue; }
      if (operand) { fixed = isFixed(operand.value); if (t.isNullLiteral(unwrap(operand.value))) use = 'none'; }
      else if (operators.some((o: string | null) => RANGE.has(o!))) use = 'range';
      else { use = 'none'; text ||= operators.some((o: string | null) => /contains|endsWith|startsWith|search|path|has/.test(o!)); }
    }
    // An index on the column narrows the query, or at least might: a flag that few rows have is a good index
    if (servesField(model, key!) && !(t.isObjectExpression(value) && use === 'none')) { served = true; continue; }
    if (type === 'Json') text = true;
    if (use === 'none' || fixed || !SELECTIVE.has(type)) continue;
    (use === 'range' ? range : equal).push(key!);
  }
  if (served) return { kind: 'served' };
  if (unknown) return { kind: 'unknown' };
  return { kind: 'scan', equal: [...new Set(equal)], range: [...new Set(range)], text };
}

/** The first column of `orderBy`, if it is a column of this table and is written in the code. */
function firstSort(node: any, model: ModelInfo): string | null {
  node = unwrap(node);
  if (t.isArrayExpression(node)) node = unwrap(node.elements[0]);
  if (!t.isObjectExpression(node) || !t.isObjectProperty(node.properties[0])) return null;
  const key = keyOf(node.properties[0]);
  const type = key ? model.fields.get(key)?.type.replace('?', '') : undefined;
  return key && type && SELECTIVE.has(type) ? key : null;
}

const NARROWED = /^(findMany|findFirst|findFirstOrThrow|count|aggregate|groupBy|updateMany|updateManyAndReturn|deleteMany)$/;

function collectQuerySites(file: string, content: string): void {
  let ast;
  try {
    ast = parse(content, {
      sourceType: 'unambiguous',
      plugins: ['typescript', 'jsx', 'decorators-legacy', 'decoratorAutoAccessors'],
      errorRecovery: true,
    });
  } catch {
    return;
  }

  traverse(ast, {
    noScope: true,
    CallExpression(path: any) {
      const node = path.node;
      if (!t.isMemberExpression(node.callee) || !t.isIdentifier(node.callee.property)) return;
      const method = node.callee.property.name;
      if (!NARROWED.test(method) && !/^findUnique(OrThrow)?$/.test(method)) return;
      const name = prismaModelName(node.callee);
      const models = name ? definitions.get(name) : undefined;
      const loc = node.loc?.start;
      if (!name || !models || !loc) return;
      const arg = unwrap(node.arguments[0]);
      if (arg && !t.isObjectExpression(arg)) return;
      const option = (key: string) => arg?.properties.find((p: any) => t.isObjectProperty(p) && keyOf(p) === key)?.value;
      const where = option('where'), orderBy = option('orderBy');
      if (!where && !orderBy) return;
      querySitesExamined++;
      if (!NARROWED.test(method) || arg.properties.some((p: any) => t.isSpreadElement(p))) return;   // by its unique key, or not all of it is here

      // With one schema per database, an index in any of them is enough to leave the query alone.
      const all = models.map((m) => (where ? accessOf(where, m) : { kind: 'scan', equal: [], range: [], text: false } as Access));
      if (all.some((a) => a.kind !== 'scan')) return;
      const { equal, range, text } = all[0] as Extract<Access, { kind: 'scan' }>;
      const at = { file, line: loc.line, column: loc.column, model: name };
      if (equal.length + range.length > 0) {
        sites.push({ ...at, kind: 'filter', columns: [...equal.slice(0, 3), ...(equal.length < 3 ? range.slice(0, 1) : [])] });
        return;
      }
      // Without a limit every row is wanted, and then an index does not save the reading.
      const limited = !!option('take') || /^findFirst/.test(method);
      const sort = orderBy && limited && !text ? firstSort(orderBy, models[0]) : null;
      if (sort && !models.some((m) => servesField(m, sort))) sites.push({ ...at, kind: 'sort', columns: [sort] });
    },
  });
}

function detectQueryIssues(filePath: string, content: string, _ast: any): DiagnosticIssue[] {
  if (definitions.size === 0 || NOT_PRODUCT_PATH.test(filePath.replace(/\\/g, '/'))) return [];
  if (!/\b(prisma\w*|db|tx|trx|client)\s*\.\s*\w+\s*\./i.test(content)) return [];
  collectQuerySites(filePath, content);
  return [];
}

/**
 * A foreign key of several columns, where an index leads with the one that is enough to find the parent: `accountId` of
 * [accountId, userId], if the ids of accounts are generated. A second index would hardly save anything.
 */
function narrowedByOneColumn(issue: DiagnosticIssue): boolean {
  const columns = issue.title.match(/^Foreign key \[([^\]]+)\]/)?.[1].split(', ');
  if (!columns || !issue.codeBefore) return false;
  const list = (text?: string) => text?.split(',').map((c) => c.trim()) ?? [];
  for (const line of stripComments(issue.codeBefore).split('\n')) {
    const fields = list(line.match(/@relation\([^)]*\bfields:\s*\[([^\]]*)\]/)?.[1]);
    if (fields.join() !== columns.join()) continue;
    const references = list(line.match(/\breferences:\s*\[([^\]]*)\]/)?.[1]);
    const parent = definitions.get(line.trim().split(/\s+/)[1]?.replace('?', ''))?.[0];
    const child = [...parseSchema(issue.codeBefore).values()][0];
    if (!parent || !child) return false;
    return fields.some((field, n) => servesField(child, field)
      && new RegExp(String.raw`^\s*${references[n]}\s.*(@id\b|@unique\b|@default\((uuid|cuid|ulid|nanoid|autoincrement|auto|dbgenerated)\()`, 'm').test(stripComments(parent.source)));
  }
  return false;
}

/** An application can keep the same model in several schemas: one per database, or a template they are made from. */
function mergeCopies(issues: DiagnosticIssue[]): DiagnosticIssue[] {
  const first = new Map<string, DiagnosticIssue>();
  return issues.filter((i) => {
    if (i.rule !== 'index/missing-fk-index') return true;
    const key = `${i.title}\n${(i.codeBefore ?? '').replace(/\s+/g, ' ')}`;
    const other = first.get(key);
    if (!other) { first.set(key, i); return true; }
    if (other.file === i.file) return true;
    other.description += ` The same model is in ${i.file.replace(/\\/g, '/')} too.`;
    return false;
  });
}

/** One finding per index that is missing, at the first query that needs it. */
export function finalizeIndexIssues(issues: DiagnosticIssue[]): DiagnosticIssue[] {
  const out = mergeCopies(issues.filter((i) => i.rule !== 'index/missing-fk-index' || !(indexedByDatabase.has(folderOf(i.file)) || narrowedByOneColumn(i))));
  // One index can serve several queries: `email` for { email, expires } and for { email, createdAt }.
  const groups: Array<{ sites: QuerySite[]; columns: string[] }> = [];
  for (const site of sites) {
    // An unindexed foreign key has its own finding, in the schema.
    const open = foreignKeyCoverage(new Map([[site.model, definitions.get(site.model)![0]]])).filter((k) => !k.indexed);
    if (open.some((k) => k.columns.some((c) => site.columns.includes(c)))) continue;
    const group = groups.find((g) => g.sites[0].kind === site.kind && g.sites[0].model === site.model && g.columns.some((c) => site.columns.includes(c)));
    if (group) { group.sites.push(site); group.columns = group.columns.filter((c) => site.columns.includes(c)); }
    else groups.push({ sites: [site], columns: site.columns });
  }
  for (const { sites: [first, ...others], columns } of groups) {
    const { model, kind } = first;
    const source = definitions.get(model)![0].source;
    const list = columns.map((c) => `'${c}'`).join(' and ');
    const more = others.length === 0 ? '' : ` ${others.length} more ${others.length === 1 ? 'query needs' : 'queries need'} it: `
      + others.slice(0, 3).map((o) => `${o.file.replace(/\\/g, '/')}:${o.line}`).join(', ') + (others.length > 3 ? ', ...' : '') + '.';
    const base = {
      id: '', category: 'index' as const, severity: 'medium' as const, file: first.file, line: first.line, column: first.column,
      codeBefore: source, recommendation: indexRecommendation(model, columns),
    };
    if (kind === 'filter') {
      out.push({
        ...base, rule: 'index/missing-filter-index',
        title: `'${model}' is searched by ${list} with no index`,
        description:
          `No condition of this query is on the first column of an index, so the database reads the whole '${model}' ` +
          `table to find the rows.${more} It does not matter while the table is small.`,
        studyReference: 'Study 05, BM-01',
        empiricalSpeedup: 'grows with the table',
        confidence: 0.6,
      });
    } else {
      out.push({
        ...base, rule: 'index/missing-sort-index',
        title: `The first rows of '${model}' by ${list}, with no index`,
        description:
          `This query wants a few rows in the order of ${list}, and no index has that order. So the database reads ` +
          `and sorts the whole '${model}' table each time.${more} It does not matter while the table is small.`,
        studyReference: 'Study 05, BM-02',
        empiricalSpeedup: 'grows with the table',
        confidence: 0.6,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rule exports
// ---------------------------------------------------------------------------

const shared = { reset: resetIndexRuleCache, metrics: indexRuleMetrics, finalize: finalizeIndexIssues, needsAst: false };

export const indexRules: RuleDefinition[] = [
  {
    id: 'index/missing-fk-index', name: 'Missing FK Index', category: 'index', severity: 'high',
    filePatterns: PRISMA_PATTERNS, detect: detectSchemaIssues, ...shared,
  },
  {
    id: 'index/missing-filter-index', name: 'Missing Filter Index', category: 'index', severity: 'medium',
    filePatterns: TS_PATTERNS, detect: detectQueryIssues, ...shared,
  },
  {
    id: 'index/missing-sort-index', name: 'Missing Sort Index', category: 'index', severity: 'medium', experimental: true,
    filePatterns: TS_PATTERNS, detect: detectQueryIssues, ...shared,
  },
];
