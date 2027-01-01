/**
 * How often each rule was right, and what a reader has to look up before changing anything.
 *
 * The counts are from findings read against written criteria, on applications that the rule was not tuned on
 * (https://github.com/liangk/empirical-study, one story per category). They are samples: the true share can be more
 * than ten points off. `check` is the question that decided most labels, and that a scanner cannot answer.
 */
export interface RuleEvidence {
  /** Findings that met the criteria. */
  real: number;
  /** Findings that were read. 0 if there were none to read. */
  scored: number;
  /** Whether the counts are for this rule, or for all rules of its category together. */
  scope: 'rule' | 'category';
  /** What limits the counts, if anything does. */
  note?: string;
  /** What to find out in the code before acting on a finding. */
  check: string;
}

const N1 = 'How many rounds can the loop make? Worth changing if the list grows with use. Leave it if the list is short or fixed, if each round already asks for a block of rows, or if the row has to be read fresh in each round, for example right before a payment or a deletion.';
const ROWS = 'Can this match many rows? Look at what the table holds and at the filter. Leave it if the filter pins it to a key with few rows, or if a limit is set elsewhere. A limit drops the rows after it, so check that no caller needs them all.';
const BLOCKING = 'Does a request get here while the server is running? Leave it if it runs once at startup, if the result is kept, or if it is a command line tool.';
const MEMORY = 'Is this set up more than once in the life of the page, and is it really never removed? Look for a removal in another method or in the parent, and leave it if only the root component does this.';
const LOOP = 'How long can both lists get? Below about 100 items a Map is not faster. Leave it if they are short by design, such as roles, columns or menu entries.';
const RESOURCE = 'Does something else close it: a wrapper, the framework, the end of the process? And does it happen again and again, or once?';

const blocking: RuleEvidence = { real: 54, scored: 70, scope: 'category', check: BLOCKING };
const memory: RuleEvidence = { real: 26, scored: 29, scope: 'category', note: '19 of the 29 are from one application', check: MEMORY };
const newLoop: RuleEvidence = { real: 24, scored: 51, scope: 'category', check: LOOP };
const oldLoop: RuleEvidence = { real: 0, scored: 0, scope: 'category', note: 'about 4% of what these rules report is worth changing', check: LOOP };
const resource: RuleEvidence = { real: 2, scored: 122, scope: 'category', note: 'scored on the code it was tuned on', check: RESOURCE };

const EVIDENCE: Record<string, RuleEvidence> = {
  'n1/query-in-loop': { real: 42, scored: 80, scope: 'rule', check: N1 },

  'blocking-io/sync-file-operation': blocking,
  'blocking-io/sync-crypto-operation': blocking,
  'blocking-io/sync-zlib-operation': blocking,
  'blocking-io/sync-child-process': blocking,
  'blocking-io/sync-database-operation': blocking,
  'blocking-io/sync-isolate-execution': blocking,

  'memory/missing-effect-cleanup': memory,
  'memory/missing-event-removal': memory,
  'memory/missing-timer-cleanup': memory,
  'memory/missing-subscription': memory,
  'memory/missing-observer-disconnect': memory,
  'memory/missing-lifecycle-cleanup': memory,

  'index/missing-fk-index': {
    real: 44, scored: 60, scope: 'rule',
    check: 'Does a query filter or join on this key, or does the code delete the parent rows? And does this table grow with use? Leave it if it stays small. Look in the SQL migrations too: an index that is only there is not seen.',
  },
  'index/missing-filter-index': {
    real: 52, scored: 67, scope: 'rule',
    check: 'Does this table grow with use, and does the filter pick out a small part of it? Look in the SQL migrations too: an index that is only there is not seen.',
  },
  'index/missing-sort-index': {
    real: 0, scored: 2, scope: 'rule',
    check: 'Does this table grow with use, and does the query ask for the first rows only? Without a limit the index hardly helps.',
  },

  'payload/unbounded-query': { real: 22, scored: 40, scope: 'rule', check: ROWS },
  'payload/api-response': { real: 19, scored: 30, scope: 'rule', check: `${ROWS} If a client shows the list, pagination is the better fix.` },
  'payload/large-return': { real: 11, scored: 30, scope: 'rule', check: ROWS },
  'payload/unbounded-graphql': { real: 0, scored: 0, scope: 'rule', check: ROWS },
  'payload/deep-include': {
    real: 26, scored: 30, scope: 'rule', note: 'real means that the query does this, not that it is slow',
    check: 'Which of the nested relations does the caller use, and how many rows can each level hold? Drop those that nobody reads.',
  },
  'payload/select-star': {
    real: 18, scored: 30, scope: 'rule', note: 'real means that the query does this, not that it is slow',
    check: 'Which columns does the caller use, and is one of the others large (text, JSON, a file)? Leave it if the rows are small.',
  },

  'bundle/whole-library': {
    real: 17, scored: 28, scope: 'rule',
    check: 'Is this the last import of the whole library? As long as another file or a dependency imports all of it, changing this one saves nothing.',
  },
  'bundle/icon-set-by-name': {
    real: 1, scored: 3, scope: 'rule',
    check: 'Is the set of names known? If it is, list those icons. If users can pick any icon, load the set when it is needed.',
  },

  'redos/dangerous-pattern': {
    real: 31, scored: 55, scope: 'rule', note: 'real means that it hangs for a second and can get a text that does it, not that it can be attacked',
    check: 'Where does the text come from, and how long can it be? Leave it if the text is fixed, or is cut to a short length before the regex sees it.',
  },
  'redos/regex-user-input': {
    real: 0, scored: 5, scope: 'rule', note: 'all five were of the slow kind, which a default scan now leaves out. The kind that hangs on a short text has not been scored',
    check: 'How long can this part of the request be? Node refuses more than 16 KB of address and headers, and a body has the limit of its parser.',
  },

  'loop/array-scan-in-loop': newLoop,
  'loop/accumulator-copy': newLoop,
  'loop/nested-loops': oldLoop,
  'loop/nested-array-methods': oldLoop,
  'loop/sequential-await': { ...oldLoop, check: 'Do the calls depend on each other, run in a transaction, or have to stop at the first failure? Then the loop is right. If they are independent, run them together with a limit.' },
  'loop/regex-in-loop': oldLoop,
  'loop/json-parse-in-loop': { ...oldLoop, check: 'Is the same text parsed again in each round? If every round has its own text, there is nothing to save.' },

  'caching/repeated-query': {
    real: 2, scored: 13, scope: 'rule',
    check: 'Can the row change between the two reads: a write, a wait for a lock, a poll? Then the second read is needed.',
  },
  'dom/innerhtml-append-in-loop': {
    real: 0, scored: 2, scope: 'rule',
    check: 'How many rounds can the loop make? For a few elements it does not matter.',
  },

  'resource/unclosed-connection': resource,
  'resource/unclosed-file-handle': resource,
  'resource/unclosed-stream': resource,
};

/** The evidence for a rule, or undefined for a rule that is not one of ours. */
export function getRuleEvidence(ruleId: string): RuleEvidence | undefined {
  return EVIDENCE[ruleId];
}
