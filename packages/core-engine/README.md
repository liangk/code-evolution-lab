# @code-evolution/core-engine

> The detection engine behind [`code-evolution-lab`](https://www.npmjs.com/package/code-evolution-lab), as a library.

It scans JavaScript, TypeScript and Prisma schemas for performance problems, and returns the findings as data. The command line tool and the GitHub Action are built on it. If you only want to scan a project, use the [command line tool](https://www.npmjs.com/package/code-evolution-lab) instead.

```bash
npm install @code-evolution/core-engine
```

Node.js 18 or later. Types are included.

## What's new in 2.0

- **A rule runs by default only if at least half of its findings were real** on applications that it was not tuned on. 22 of the 38 rules do. In 1.8 nothing had been scored that way.
- **`loop`, `dom`, `caching` and `resource` are off by default.** Name the category to run them.
- **A single finding can be off by default too.** Scans that name no category or rule leave out every issue with `experimental: true`.
- **New rules** for loops, bundle size, DOM and caching. Nine old rule ids are gone.
- **The N+1 generator is rewritten.** The solution types `batch-query-before-loop`, `prisma-include`, `sequelize-include` and `memoization` are replaced by `n1-batch`, with code, and `n1-refactor`, a note.
- **For your own rules:** `experimental: 'by-id'` is new, and `detect()` or `finalize()` can mark single findings as experimental.

A default scan of 51 open-source applications makes 1,391 findings instead of more than 70,000. Take new baselines after upgrading. The [changelog](https://github.com/liangk/code-evolution-lab/blob/main/packages/cli/CHANGELOG.md) has the full list, with replacements for the rules that are gone.

## Before you build on it

The 38 rules come from eleven studies in [liangk/empirical-study](https://github.com/liangk/empirical-study). For every category we checked what the rules report against the source, and rebuilt them, because most of what the first versions reported was wrong. This is where they stand, on applications kept apart for scoring:

| Category | Default scan | Findings that are real |
|---|---|---|
| `memory` | On | 26 of 29, 19 of them in one application |
| `blocking-io` | On, for calls that a request handler leads to | 54 of 70 |
| `index` | On, two of three rules | Foreign keys 44 of 60, filters 52 of 67. Sorts, 0 of 2, are off |
| `payload` | On, four of six rules | 22 of 40, 19 of 30, 26 of 30 and 18 of 30 |
| `bundle` | On, one of two rules | 17 of 28 |
| `redos` | On | 31 of 55 hang for a second and can get a text that does it. Whether an attacker can reach them is not checked |
| `n1` | On | 42 of 80 are worth changing |
| `loop` | **Off** | 24 of 51 for two rules, about 4% for the other five |
| `caching` | **Off** | 2 of 13 |
| `resource` | **Off** | 2 of 122, on the code it was tuned on |
| `dom` | **Off** | 0 of 2 |

These are samples, so the true share can be more than ten points off. The rules also miss things. The [command line tool's README](https://github.com/liangk/code-evolution-lab/tree/main/packages/cli#how-often-is-a-finding-right) has the details, every rule, and the known problems.

If you show findings to other people, show this too. A list where half is wrong is useful to someone who knows it, and a waste of time to someone who doesn't.

The same numbers are in the package, with the question that decides whether a finding is worth changing:

```ts
import { getRuleEvidence } from '@code-evolution/core-engine';

getRuleEvidence('n1/query-in-loop');
// { real: 42, scored: 80, scope: 'rule', check: 'How many rounds can the loop make? …' }
```

## Scan a project

```typescript
import { RuleRegistry, getAllRules, analyzeDirectory } from '@code-evolution/core-engine';

const registry = new RuleRegistry();
registry.registerAll(getAllRules());

const report = analyzeDirectory({
  targetPath: '/path/to/project',
  categories: ['n1', 'redos', 'memory'],
  minSeverity: 'medium',
}, registry);

for (const issue of report.issues) {
  console.log(`${issue.severity} ${issue.rule} ${issue.file}:${issue.line}`);
}
```

Other options:

| Option | What it does |
|---|---|
| `includePaths` | Scan these directories as one. Paths in the report stay relative to `targetPath` |
| `rules` | Run only these rule ids |
| `includeExperimental` | Also run every rule that is off by default |
| `exclude` | Skip files and directories with these exact names. Not globs |

**Rules that are off by default** carry `experimental: true`, and run when you name their category or id. Naming `bundle` therefore runs one rule more than a default scan does. With `experimental: 'by-id'` naming the category is not enough. Five loop rules are like that, because they would bury the other two.

`report.metrics` holds what the rules looked at, for example `index.foreignKeys`. One foreign key without an index means something else among three than among three hundred.

## Reports and baselines

```typescript
import {
  printReport, writeJsonReport, writeMarkdownReport, writeScoreFile,
  createBaseline, compareBaseline,
} from '@code-evolution/core-engine';

printReport(report);
writeJsonReport(report, '.codeevolution');
writeMarkdownReport(report, '.codeevolution');
writeScoreFile(report, '.codeevolution');

const baseline = createBaseline(report);
const diff = compareBaseline(baseline, laterReport);   // new and resolved findings, change in score
```

A finding is recognised by its rule, file, line and title, so one that moves to another line counts as resolved and new.

The score (0 to 100) is the number of findings per file, weighted by severity and `confidence`. The weights are set by hand. Use it to see whether one project moves, not to compare projects.

## Suggested fixes

```typescript
import { attachSolutions } from '@code-evolution/core-engine';

const issues = await attachSolutions(report.issues);
```

This adds a `solutions` array to each finding that has one.

| Category | What you get |
|---|---|
| `index`, `payload` (row limits), `blocking-io`, `memory` | Code to put in place of `codeBefore`, tested by applying it and scanning again: the finding is gone |
| `redos` | A regex that no longer hangs on short input and accepts the same strings. Proved, except with lookarounds and backreferences, where it is tested |
| `n1` | A note that says what to batch, and why there is no code. Code only if nothing in the loop could change the rows between the queries: 2 of 2,815 findings in 103 applications |
| `resource` | A note on what to check, without code |
| `loop`, `bundle`, `dom`, `caching` | Nothing beyond `recommendation` |

Where no safe rewrite exists, `n1`, `blocking-io`, `memory` and `redos` return a note without code, and the others return nothing. A finding that goes away is not proof that the code behaves the same. A row limit, for one, cuts off the rows after it. We pasted and scanned every suggestion on 103 applications and then read a sample of each kind, because a scan can't see a wrong result. Read yours too.

## Prisma schemas

The parser behind the index rules can be used on its own:

```typescript
import { readFileSync } from 'fs';
import { parseSchema, foreignKeyCoverage } from '@code-evolution/core-engine';

const models = parseSchema(readFileSync('prisma/schema.prisma', 'utf8'));

for (const fk of foreignKeyCoverage(models)) {
  if (!fk.indexed) console.log(`${fk.model}(${fk.columns.join(', ')}) line ${fk.line}`);
}
```

A foreign key is covered when an index starts with all of its columns. `@id`, `@unique`, `@@id`, `@@unique` and `@@index` count, because each creates a real index. Models marked `@@ignore` are skipped, and views are not parsed.

On [2,961 public schemas](https://github.com/liangk/empirical-study/tree/main/stories/02-missing-index) the parser agrees with Prisma's own on every model, foreign key and index. It reads the schema, not the database: MySQL indexes a foreign key by itself when it has the constraint, and the parser doesn't take that into account.

## What a finding looks like

```typescript
interface DiagnosticIssue {
  id: string;
  rule: string;              // e.g. "n1/query-in-loop"
  category: DiagnosticCategory;
  severity: Severity;        // the impact if it is real, not how likely that is
  file: string;
  line: number;
  title: string;
  description: string;
  recommendation: string;
  snippet?: string;          // the reported line
  codeBefore?: string;       // the whole construct, for suggested fixes
  codeAfter?: string;        // the same, rewritten, where the rule knows the fix
  studyReference?: string;   // where the rule comes from
  empiricalSpeedup?: string; // what a benchmark measured, not a prediction for this code
  confidence: number;        // 0 to 1, a weight set by hand. Not the measured share of real findings
}

type DiagnosticCategory =
  | 'n1' | 'blocking-io' | 'memory' | 'loop' | 'index'
  | 'resource' | 'bundle' | 'dom' | 'payload' | 'redos' | 'caching';
type Severity = 'critical' | 'high' | 'medium' | 'low';
```

## Your own rules

```typescript
import { RuleRegistry, type RuleDefinition } from '@code-evolution/core-engine';

const noDebugger: RuleDefinition = {
  id: 'custom/no-debugger',
  name: 'Debugger statement',
  category: 'blocking-io',
  severity: 'low',
  filePatterns: ['*.ts', '*.js'],
  needsAst: false,
  detect(filePath, content) {
    return content.split('\n').flatMap((text, i) => (/^\s*debugger\b/.test(text) ? [{
      id: '', rule: 'custom/no-debugger', category: 'blocking-io' as const, severity: 'low' as const,
      file: filePath, line: i + 1,
      title: 'debugger statement', description: 'Stops the process when a debugger is attached.',
      recommendation: 'Remove it.', confidence: 1,
    }] : []));
  },
};

const registry = new RuleRegistry();
registry.register(noDebugger);
```

With `needsAst: true`, `detect` gets a Babel AST as its third argument.

Rules that work across files have three more hooks: `reset()` runs before each scan, `finalize(issues)` runs after the last file and can replace the rule family's findings, and `metrics()` returns counters for `report.metrics`.

Before you trust a new rule, run it on code you didn't write and read what it reports. Every rule we checked that matched on a method name alone was wrong most of the time.

## License

MIT
