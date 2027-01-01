/**
 * Does the table behind an unbounded query grow with use?
 *
 * The row-limit rules are nearly always right that a query has no limit. What they could not tell is whether that
 * matters: in a sample of 110 findings from 51 applications about two in three read roles, view fields, providers or
 * another table that somebody fills by hand. A list of messages grows every day, a list of roles does not.
 *
 * The code does not contain row counts, but it does name the table, and the name says a lot. A default scan reports a
 * query when the last word of the table's name is one of these:
 *
 *   - STREAMS get a row whenever something happens: messages, events, runs, history. They grow under any filter
 *     but a list of keys.
 *   - ENTITIES are made by users: documents, orders, contacts. They grow for a user, a team or the whole table, but
 *     the attachments of one comment are few. So a filter on another kind of parent, or on a list, takes them out.
 *
 * All other findings are still made, and are marked `experimental`: they show with `--category payload`.
 */

import { parseExpression } from '@babel/parser';

const words = (list: string): Set<string> => new Set(list.trim().split(/\s+/));

const STREAMS = words(`
  message comment reply event log audit notification activity history revision version change changeset commit
  transaction transfer visit click hit pageview heartbeat ping execution run result response answer submission session
  delivery snapshot trace span reading measurement entry usage feed record row job attempt occurrence
`);

const ENTITIES = words(`
  user contact customer subscriber person people lead deal ticket issue task todo order payment invoice charge booking
  reservation appointment post article page note doc document file upload media image photo video asset blob attachment
  thread topic conversation chat reaction like vote star follow follower download review rating
  link bookmark expense income leave face embedding chunk recipient attendee artifact idea discussion memory generation
`);

/** A column that picks out one row, or one row for each value in a list. */
const UNIQUE_COLUMN = /^(email|username|user_?name|slug|token|hash|sha\d*|checksum|key|code|url|path|domain|hostname)$/i;

/** Filtering on one of these leaves all rows of a user or a tenant, which can be many. */
const OWNERS = words(`
  user owner creator author member team org organization organisation workspace tenant project account company
  environment env app application site customer subscriber server instance base store shop
`);

const HANDLES = /^(em|orm|manager|entitymanager|db|database|tx|trx|transaction|client|prisma|knex|kysely|mongoose|datasource|conn|connection|query)$/i;
const SUFFIX = /(repository|repo|model|dao|collection|entity|schema|table_?names?|table|service|delegate)$/i;

const singular = (word: string): string =>
  word.replace(/ies$/, 'y').replace(/(ss|x|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1');

const split = (name: string): string[] =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** `typeOrmTimeLogRepository` -> `time_log`. Null when nothing but a handle is left. */
function clean(name: string | null | undefined): string | null {
  if (!name) return null;
  let n = name.replace(/^[_$]+/, '').replace(/^(typeOrm|mikroOrm)/, '').split('.').pop()!.split(/\s+/)[0];
  while (SUFFIX.test(n) && n.replace(SUFFIX, '') !== n) n = n.replace(SUFFIX, '').replace(/_$/, '');
  return !n || HANDLES.test(n) || /^(this|self|get)$/i.test(n) ? null : n;
}

/** What an argument names: `'users'`, `User`, `MetaTable.COMMENTS`, `${ChatsTableName}`. */
function argumentName(arg: any): string | null {
  if (arg?.type === 'StringLiteral') return arg.value;
  if (arg?.type === 'Identifier') return arg.name;
  if (arg?.type === 'MemberExpression') return arg.property?.name ?? null;
  if (arg?.type === 'TemplateLiteral') {
    return arg.expressions.length === 0 ? arg.quasis[0].value.cooked : arg.expressions.length === 1 ? argumentName(arg.expressions[0]) : null;
  }
  return null;
}

const TABLE_CALLS = new Set(['from', 'table', 'selectFrom', 'collection', 'getRepository', 'model', 'getCollection']);

function nameOf(node: any): string | null {
  if (!node) return null;
  if (/^(TS|Parenthesized|Await)/.test(node.type)) return nameOf(node.expression ?? node.argument);
  if (node.type === 'Identifier') return clean(node.name);
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
    return clean(node.property?.name) ?? nameOf(node.object);
  }
  if (node.type !== 'CallExpression') return null;
  const callee = node.callee;
  const method = callee?.property?.name ?? callee?.name;
  // A table named by a call wins over what the call is made on: knex.select().from('users').
  if (TABLE_CALLS.has(method)) return clean(argumentName(node.arguments[0]));
  if (callee?.type === 'Identifier' || HANDLES.test(method ?? '')) {
    return clean(argumentName(node.arguments[0])) ?? clean(callee.name);
  }
  const receiver = nameOf(callee?.object);
  // em.find(User, ...), manager.createQueryBuilder(User, 'u')
  return receiver ?? (node.arguments[0]?.type === 'Identifier' && /^[A-Z]/.test(node.arguments[0].name) ? clean(node.arguments[0].name) : null);
}

/** `session.repository.ts`, `MessageModel.js` -> the table that `this` stands for. */
function nameOfFile(file: string): string | null {
  return clean(file.split('/').pop()!.replace(/\.[cm]?[jt]sx?$/, '').replace(/[.\-_](repository|repo|service|model|dao|entity)$/i, ''));
}

const ID = /^(\w+?)_?(id|ids|uuid|uuids)$/i;

/** The parents that a query filters on, `topicId` -> `topic`, and whether one is a list. */
function filtersOf(node: any): { parents: Set<string>; list: boolean; unique: boolean } {
  const parents = new Set<string>();
  let list = false;
  let unique = false;
  const note = (name: string): void => {
    const last = name.split('.').pop()!;
    if (UNIQUE_COLUMN.test(last)) unique = true;
    const id = ID.exec(last);
    if (!id || !/(I|_i|U|_u)(d|ds|uid|uids)$/.test(last)) return;
    if (/s$/.test(last)) list = true;
    parents.add(singular(split(id[1]).pop() ?? ''));
  };
  const collect = (n: any): void => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(collect); return; }
    if (n.type === 'ObjectProperty') {
      const key = n.key?.name ?? n.key?.value;
      if (typeof key === 'string') {
        note(key);
        if (key === 'in' || key === '$in') list = true;
      }
      if (n.value?.type === 'ObjectExpression' || n.value?.type === 'ArrayExpression' || n.value?.type === 'CallExpression') collect(n.value);
      return;
    }
    if (n.type === 'StringLiteral') { (n.value.match(/[\w.]+/g) ?? []).forEach(note); if (/\bIN\s*\(/i.test(n.value)) list = true; return; }
    if (n.type === 'TemplateElement') { (n.value.raw.match(/[\w.]+/g) ?? []).forEach(note); return; }
    if (n.type === 'MemberExpression') { if (n.property?.name) note(n.property.name); return; }
    if (n.type === 'CallExpression' && /^(In|inArray)$/.test(n.callee?.name ?? '')) list = true;
    for (const k of Object.keys(n)) if (k !== 'loc' && k !== 'extra' && !k.endsWith('Comments')) collect(n[k]);
  };
  let call = node;
  while (call?.type === 'CallExpression') {
    const method = call.callee?.property?.name ?? '';
    if (/where$|^where|^filter/i.test(method)) {
      if (/In$/.test(method)) list = true;
      // Column first: `where('topic_id', id)`. The value after it is not a filter.
      if (call.arguments[0]?.type === 'StringLiteral') collect(call.arguments[0]);
      else collect(call.arguments);
    } else if (/^find/.test(method)) {
      for (const arg of call.arguments) {
        if (arg.type !== 'ObjectExpression') continue;
        const where = arg.properties.find((p: any) => (p.key?.name ?? p.key?.value) === 'where');
        if (where) collect(where.value);
        else if (arg === call.arguments[0]) collect(arg);
      }
    }
    call = call.callee?.object;
  }
  return { parents, list, unique };
}

/** True when the rows that `source` returns grow with use, as far as the names in it say. */
export function readsGrowingTable(source: string | undefined, file: string): boolean {
  if (!source) return false;
  let node: any;
  try {
    node = parseExpression(source, { plugins: ['typescript', 'decorators-legacy'] });
  } catch {
    return false;
  }
  const table = nameOf(node) ?? nameOfFile(file);
  const parts = table ? split(table).map(singular) : [];
  const last = parts[parts.length - 1];
  if (!last || (!STREAMS.has(last) && !ENTITIES.has(last))) return false;
  // `organizationUser`, `teamEmail`, `agentsToSessions`: who belongs to what, not the users or the sessions.
  if (parts.includes('to') || (parts.length > 1 && OWNERS.has(parts[parts.length - 2]) && /^(user|email|contact)$/.test(last))) return false;
  const { parents, list, unique } = filtersOf(node);
  if (unique) return false;
  // A list of keys bounds the rows, unless it is a list of owners: `ownerId IN (...)` is all the rows of each.
  const byOwner = [...parents].every(p => OWNERS.has(p));
  if (list) return byOwner && parents.size > 0;
  return STREAMS.has(last) || byOwner;
}
