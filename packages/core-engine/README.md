# @code-evolution/core-engine

> Unified detection engine for empirical software diagnostics

`@code-evolution/core-engine` is the shared analysis package behind the `code-evolution-lab` CLI and the GitHub Action. It turns the research from [`liangk/empirical-study`](https://github.com/liangk/empirical-study) into reusable programmatic building blocks for scanning projects, generating reports, and comparing codebase health over time.

It is designed for teams that want the detection engine without coupling themselves to the CLI UX. If you want to embed empirical diagnostics into your own workflow, CI pipeline, internal platform, or developer tooling, this is the package that provides the underlying primitives.

```bash
npm install @code-evolution/core-engine
```

Requires Node 18 or later. Ships TypeScript types. If you just want to scan a
project from the command line, install [`code-evolution-lab`](https://www.npmjs.com/package/code-evolution-lab)
instead — it bundles this package.

## What this package provides

- **35 detection rules** derived from all 11 empirical studies
- **Babel AST analysis** for JavaScript/TypeScript patterns
- **Prisma schema analysis** for missing database indexes
- **Reporting** in JSON, Markdown, and console formats
- **Baseline system** for temporal comparison

## Why use the core engine directly?

- **Build custom workflows** — integrate diagnostics into your own scripts, editors, bots, or internal tooling
- **Reuse the report pipeline** — generate JSON, Markdown, and score outputs without reimplementing reporting logic
- **Control the analysis scope** — choose categories, severity thresholds, and registry composition programmatically
- **Extend the rule set** — register your own custom rules alongside the built-in empirical ones

## Who uses this package?

- **The CLI** uses it to scan local projects and write `.codeevolution/` output
- **The GitHub Action** uses it to analyze pull requests and compare against baselines
- **Custom integrations** can call it directly to build organization-specific diagnostics workflows

## Rule categories

| Category | What it covers | Origin |
|----------|----------------|--------|
| **N+1** | ORM/DB calls made once per loop iteration instead of a batched query | Study 01 — N+1 Query |
| **Blocking I/O** | Sync file, crypto, zlib, child-process, DB and isolated-vm calls that block the event loop | Study 02 — Blocking I/O |
| **Memory** | React/Vue/Angular cleanup issues, listener leaks, timer leaks, subscription leaks, observer leaks | Study 03 — Memory Leaks |
| **Loop** (experimental) | A list searched again for every item, an accumulator copied for every item, both only where the file shows the lists grow; by rule id, also await, regex, `JSON.parse` and nested loops inside loops | Study 04 — Loop Performance |
| **Index** | Missing Prisma foreign-key, filter, sort, and composite indexes | Study 05 — Missing Index |
| **Resource** (experimental) | Unclosed connections, streams, and file handles | Study 06 — Resource Leaks |
| **Bundle** | Heavy package imports and namespace imports that defeat tree-shaking | Study 07 — Bundle Bloat |
| **DOM** | DOM manipulation in loops, innerHTML XSS risk, document.write() | Study 08 — DOM Manipulation |
| **Payload** | Unbounded queries (ORM finders and query builders), unpaginated API and GraphQL responses, deep relation includes, `SELECT *` sent to a database | Study 09 — Large Payloads |
| **ReDoS** | Regex patterns vulnerable to catastrophic backtracking | Study 10 — ReDoS |
| **Caching** | Repeated expensive calls and uncached API/DB calls in hot paths | Study 11 — Caching |

Experimental rules do not run in a default scan, because most of what they report is not a real problem. Name their category in `categories`, name the rule in `rules`, or set `includeExperimental`.

Every issue emitted by the engine carries rule metadata, severity, a recommendation, and research context such as `studyReference` and `empiricalSpeedup` when available.

## API

```typescript
import {
  RuleRegistry,
  getAllRules,
  analyzeDirectory,
  createBaseline,
  compareBaseline,
  writeJsonReport,
  writeMarkdownReport,
  writeScoreFile,
  printReport,
} from '@code-evolution/core-engine';

// Set up registry with all rules
const registry = new RuleRegistry();
registry.registerAll(getAllRules());

// Analyze a directory
const report = analyzeDirectory({
  targetPath: '/path/to/project',
  minSeverity: 'medium',
  categories: ['loop', 'memory'],
}, registry);

// Or several sibling directories as one scope. Reported paths stay relative
// to targetPath, so they read the same as a single-directory scan.
const scoped = analyzeDirectory({
  targetPath: '/path/to/project',
  includePaths: ['/path/to/project/server/routes', '/path/to/project/server/queues'],
}, registry);

// Denominators from the rules that ran, e.g. { 'index.foreignKeys': 8, ... }
console.log(report.metrics);

// Output
printReport(report);                          // Console
writeJsonReport(report, '.codeevolution');     // JSON file
writeMarkdownReport(report, '.codeevolution'); // Markdown file
writeScoreFile(report, '.codeevolution');       // Score file

// Baseline
const baseline = createBaseline(report);
// ... later ...
const diff = compareBaseline(baseline, newReport);
```

### Suggested rewrites

```typescript
import { attachSolutions } from '@code-evolution/core-engine';

// Adds a ranked `solutions` array to each finding that has a generator.
// A finding with no applicable rewrite gets no `solutions` key at all rather
// than a generic template.
const withSolutions = await attachSolutions(report.issues);
```

Generators transform `issue.codeBefore` — the whole loop or construct, not just
the reported line — so a suggestion comes back with your own variable names in
it. What comes out is a scaffold with a placeholder where the real batch query
goes, not a patch to apply blind. N+1, missing index, payload, blocking I/O and
memory leaks have generators so far. All but N+1 are held to a stricter standard:
paste the suggestion over `codeBefore`, scan again, and the finding is gone. Where
that is not possible, blocking I/O and memory leaks return a refactor note with no
code.

## Prisma schema analysis

The schema parser behind the index rules is exported for use on its own:

```typescript
import { readFileSync } from 'fs';
import { parseSchema, foreignKeyCoverage } from '@code-evolution/core-engine';

const models = parseSchema(readFileSync('prisma/schema.prisma', 'utf8'));

for (const fk of foreignKeyCoverage(models)) {
  if (!fk.indexed) console.log(`${fk.model}(${fk.columns.join(', ')}) line ${fk.line}`);
}
```

`foreignKeyCoverage` is the single place foreign-key coverage is decided: the
detection rule and the scan metrics both call it. A foreign key is covered when
some index leads with all of its columns — `@id`, `@unique`, `@@id`,
`@@unique` and `@@index` all count, since each creates a real index. Models
marked `@@ignore` are skipped, and views are not parsed.

The parser agrees with Prisma's own on every model, foreign key and index
across 2,961 public schemas; the cross-check is in
[`stories/02-missing-index`](https://github.com/liangk/empirical-study/tree/main/stories/02-missing-index).

## Types

```typescript
interface DiagnosticIssue {
  id: string;
  rule: string;              // e.g. "loop/array-scan-in-loop"
  category: DiagnosticCategory;
  severity: Severity;
  file: string;
  line: number;
  title: string;
  description: string;
  snippet?: string;          // the reported line
  codeBefore?: string;       // the whole construct, for solution generators
  codeAfter?: string;        // the same, rewritten, where the rule knows the fix (memory)
  recommendation: string;
  studyReference?: string;   // e.g. "Study 04, BM-04"
  empiricalSpeedup?: string; // e.g. "64× at n=10,000"
  confidence: number;        // 0.0–1.0
}

type DiagnosticCategory =
  | 'n1' | 'blocking-io' | 'memory' | 'loop' | 'index'
  | 'resource' | 'bundle' | 'dom' | 'payload' | 'redos' | 'caching';
type Severity = 'critical' | 'high' | 'medium' | 'low';
```

## Custom Rules

```typescript
import { RuleDefinition, RuleRegistry } from '@code-evolution/core-engine';

const myRule: RuleDefinition = {
  id: 'custom/my-pattern',
  name: 'My Custom Pattern',
  category: 'loop',
  severity: 'high',
  filePatterns: ['*.ts', '*.js'],
  needsAst: false,
  detect(filePath, content) {
    const issues = [];
    // Your detection logic here
    return issues;
  },
};

const registry = new RuleRegistry();
registry.register(myRule);
```

Two optional hooks exist for rules that work across files. `reset()` is called
before every scan, so state from one project cannot leak into the next.
`metrics()` is called after it and returns namespaced counters — what the rule
examined, not just what it found — which the engine collects into
`report.metrics`.

## License

MIT
