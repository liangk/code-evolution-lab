# code-evolution-lab CLI

> Evolution-Aware Static Analysis — empirical software diagnostics as code

`code-evolution-lab` scans any JavaScript or TypeScript codebase for performance anti-patterns that are known to cause measurable degradation in production. Its rules are derived from **11 completed empirical studies** published in [liangk/empirical-study](https://github.com/liangk/empirical-study), which combine controlled benchmarks with static analysis evaluation and real-world corpus scans.

It is not a linter that flags style preferences. It flags patterns where measured evidence shows a **10×–64× performance cost** at realistic data scales — and it tells you the exact magnitude.

---

## Why use this tool?

Most static analysis tools flag what *could* be wrong. `code-evolution-lab` flags patterns that were studied in published empirical research — measured with controlled experiments and paired with static analysis evaluation and corpus scans.

**What you get:**

- **Evidence-backed findings** — every issue links to the study and benchmark that quantified the cost (e.g., `46× slower at n=100,000`)
- **A confidence score** — a single 0–100 health number for your codebase that you can track over time
- **Temporal comparison** — capture a snapshot before refactoring, compare after, and know definitively whether you improved or regressed
- **Reproducible benchmarks** — re-run the original study benchmarks locally with `replay` to verify the evidence for yourself
- **CI-ready output** — JSON, Markdown, and exit codes designed for pipeline integration out of the box

**Who is this for:**

- **Engineering teams** who want to catch performance regressions before they reach production
- **Tech leads and architects** who want an objective, evidence-based measure of codebase health
- **Individual developers** who want to learn which patterns actually matter and why
- **Open source maintainers** who want a reproducibility-first approach to performance claims

---

## Quick Start

```bash
# Scan your project immediately — no install required
npx code-evolution-lab analyze .
```

For a typical first-use workflow:

```bash
# 1. Analyze your project (writes findings to .codeevolution/)
npx code-evolution-lab analyze . --severity high

# 2. Capture a baseline snapshot before making changes
npx code-evolution-lab scan

# 3. Refactor, then verify you improved (not regressed)
npx code-evolution-lab compare
```

---

## Installation

```bash
# Run directly with npx (no install required)
npx code-evolution-lab analyze .

# Or install globally for repeated use
npm install -g code-evolution-lab
```

---

## Commands

### `analyze` — Scan a project

```bash
code-evolution-lab analyze [paths...]
```

Analyzes the target directories (default: current directory) and produces:

- A colored console summary with rule IDs, file locations, severity, and empirical speedup data
- `.codeevolution/results.json` — full machine-readable findings
- `.codeevolution/hotspots.md` — human-readable Markdown report with code context
- `.codeevolution/confidence-score.txt` — the overall 0–100 health score

The package has 42 rules in 11 categories, derived from empirical studies. The ten loop and resource rules are experimental and run only when asked for:

| Category | Patterns detected | Source study |
|----------|-------------------|-------------|
| **N+1** | ORM/DB call made once per loop iteration | Study 01 — N+1 Query |
| **Blocking I/O** | Sync file, crypto, zlib, child-process, DB and isolated-vm calls | Study 02 — Blocking I/O |
| **Loop** (experimental) | A list searched again for every item, an accumulator copied for every item; await, regex, `JSON.parse` and nested loops inside loops | Study 04 — Loop Performance |
| **Memory** | Missing useEffect cleanup, event listener leaks, timer leaks, RxJS subscription leaks, Observer leaks, Vue/Angular lifecycle leaks | Study 03 — Memory Leaks |
| **Index** | Missing FK index, missing filter/sort index, missing composite index (Prisma schemas) | Study 05 — Missing Index |
| **Resource** (experimental) | Unclosed connections, streams, file handles | Study 06 — Resource Leaks |
| **Bundle** | Heavy package imports, namespace imports that block tree-shaking | Study 07 — Bundle Bloat |
| **DOM** | DOM manipulation in loops, innerHTML XSS risk, document.write() | Study 08 — DOM Manipulation |
| **Payload** | Unbounded queries, unpaginated API and GraphQL responses, deep relation includes, `SELECT *` sent to a database | Study 09 — Large Payloads |
| **ReDoS** | Regexes that hang on short input, and slow regexes applied to request data | Study 10 — ReDoS |
| **Caching** | Repeated expensive calls, uncached API/DB calls in hot paths | Study 11 — Caching |

Full per-rule detail for every category is in [Detection Rules](#detection-rules) below.

**Options:**

| Flag | Description | Default |
|------|-------------|---------|
| `-s, --severity <level>` | Minimum severity to report: `critical\|high\|medium\|low` | `low` |
| `-c, --category <cat>` | Filter to one category: `n1\|blocking-io\|loop\|memory\|index\|resource\|bundle\|dom\|payload\|redos\|caching` | all but `loop` and `resource` |
| `--experimental` | Also run every experimental rule: resource, loop, and the five loop rules that report any await, regex, `JSON.parse` or nested loop inside a loop | false |
| `-o, --output <dir>` | Directory for output files | `.codeevolution/` |
| `--solutions` | Generate a suggested rewrite for each finding, written into `results.json`. Currently N+1, missing index, payload row limits, blocking I/O and memory leaks; resource leaks get a note on what to check, with no code; a regex that hangs is rewritten only if the new one accepts the same strings, and gets a note otherwise; a finding with no applicable rewrite gets none rather than a template | false |
| `--json` | Output JSON to stdout only (suppresses console output) | false |
| `--no-files` | Skip writing output files to disk | false |

**Examples:**

```bash
# Analyze current directory (all rules, all severities)
code-evolution-lab analyze

# Focus on a specific project path
code-evolution-lab analyze ~/projects/my-app

# Scan several sibling directories as one scope
code-evolution-lab analyze server/routes server/commands server/queues

# High-severity issues only — ideal for CI gates
code-evolution-lab analyze . --severity high

# Lists searched or copied once per item (experimental, about half are real)
code-evolution-lab analyze . --category loop

# Machine-readable output for downstream tools or dashboards
code-evolution-lab analyze . --json > report.json

# Analyze without writing any files (terminal review only)
code-evolution-lab analyze . --no-files
```

---

### `scan` — Capture a performance snapshot

```bash
code-evolution-lab scan
```

Runs a full analysis and saves the result as a reference snapshot at `.codeevolution/baseline.json`. Use this before making significant changes — refactoring a hot path, migrating a library, or upgrading a framework.

The snapshot records your current issue hashes, confidence score, and summary statistics. Later `compare` runs diff against this exact state, so you get a precise, reproducible before/after view.

**Options:**

| Flag | Description | Default |
|------|-------------|---------|
| `-o, --output <dir>` | Output directory for the snapshot | `.codeevolution/` |

```bash
# Capture snapshot in default directory
code-evolution-lab scan

# Capture snapshot in a custom directory
code-evolution-lab scan --output .diagnostics
```

**Recommended workflow:** commit `.codeevolution/baseline.json` to your repository so the snapshot travels with your code and CI can always compare against it.

---

### `compare` — Detect regressions or improvements

```bash
code-evolution-lab compare
```

Re-runs the full analysis and compares it against the saved `baseline.json`. The output tells you exactly:

- How many new issues were introduced since the snapshot
- How many issues were resolved
- Whether the overall confidence score improved or regressed

Exits with code `1` if the score decreased — ideal for failing CI on regressions.

**Options:**

| Flag | Description | Default |
|------|-------------|---------|
| `-o, --output <dir>` | Directory containing the baseline snapshot | `.codeevolution/` |

**Example output:**

```
Baseline scan comparison

  Previous score: 73/100
  Current score:  71/100
  Delta:          -2
  Unchanged:      40

  New issues (2):
    HIGH     n1/query-in-loop  src/services/matcher.ts:89
             Database call inside a loop

  Resolved issues (1):
    ✓ memory/missing-effect-cleanup  src/hooks/useData.ts:45
```

**Full scan → compare workflow:**

```bash
# Step 1: Before refactoring — capture a reference
code-evolution-lab scan
git add .codeevolution/baseline.json
git commit -m "chore: capture performance snapshot"

# Step 2: Make your changes...

# Step 3: After refactoring — verify improvement
code-evolution-lab compare
# Exit 0 = improved or unchanged
# Exit 1 = regression introduced
```

---

### `replay` — Reproduce study benchmarks locally

```bash
code-evolution-lab replay [study-number]
```

Re-runs the exact controlled benchmarks from the underlying empirical studies. This lets you:

- **Verify the evidence** — confirm the measured speedups on your own hardware
- **Understand the scale** — see at what input sizes the patterns become critical
- **Use as a learning tool** — run the study, then examine the code and apply the same patterns in your own projects

| Study | Topic | Requirements |
|-------|-------|-------------|
| `01` | N+1 Query / Missing Index (PostgreSQL) | PostgreSQL running locally |
| `02` | Blocking I/O patterns | Node.js only |
| `03` | Memory leak scenarios (React, Vue, Angular, RxJS) | Node.js only |
| `04` | Loop performance anti-patterns | Node.js only |
| `05` | Prisma query index impact | PostgreSQL running locally |

```bash
# List all available studies with descriptions
code-evolution-lab replay

# Run Study 03 (Memory Leaks — no DB required)
code-evolution-lab replay 03

# Run Study 04 (Loop Performance — no DB required)
code-evolution-lab replay 04

# Quick mode: reduced trial count for fast validation (~2 min)
code-evolution-lab replay 04 --quick

# Full mode: statistically robust trial count (~10–20 min)
code-evolution-lab replay 04
```

Each replay writes a timestamped Markdown report to the local results directory, including benchmark tables, statistical summaries, and the methodology used.

---

## Output Format

All output is written to `.codeevolution/` by default (override with `--output`):

```
.codeevolution/
  results.json           # Full structured findings (machine-readable)
  hotspots.md            # Human-readable report with code snippets
  confidence-score.txt   # Overall health score with breakdown
  baseline.json          # Scan snapshot (created by `scan`)
```

### `results.json` schema

```json
{
  "version": "1.0.0",
  "timestamp": "2026-02-21T...",
  "target": "/path/to/project",
  "summary": {
    "filesScanned": 1247,
    "issuesFound": 42,
    "bySeverity": { "critical": 2, "high": 15, "medium": 25, "low": 0 },
    "byCategory": { "n1": 21, "blocking-io": 2, "memory": 12, "index": 7 },
    "confidenceScore": 73
  },
  "issues": [
    {
      "id": "a1b2c3d4e5f6",
      "rule": "loop/array-scan-in-loop",
      "category": "loop",
      "severity": "medium",
      "file": "src/services/matcher.ts",
      "line": 89,
      "title": "cells is searched from the start for every item",
      "description": "The loop runs once per item (the rows recordRepo.find() returns), and each pass searches `cells` (the rows cellsRepo.find() returns). ...",
      "recommendation": "Group `cells` by the compared key into a Map of arrays once, before the loop, and read the group inside it.",
      "studyReference": "Study 04 BM-04, Loops story",
      "empiricalSpeedup": "65x at 10,000 items, none at 100",
      "confidence": 0.5
    }
  ]
}
```

### Confidence Score

The confidence score (0–100) is **penalty density**: each issue contributes a penalty weighted by severity and by the rule's own confidence, and the total is divided by the number of files scanned. Dividing by scan size is what makes the number comparable between a 300-file package and a 300,000-line monolith, and what makes `compare` able to detect improvement at all — an absolute penalty saturates at zero after roughly twenty-five high-severity findings, which left every non-trivial project sitting at 0 with a permanently flat delta.

| Score | Interpretation |
|-------|---------------|
| **90–100** | Excellent — no significant anti-patterns detected |
| **70–89** | Good — minor issues unlikely to impact production at current scale |
| **50–69** | Needs attention — several patterns with measurable performance impact |
| **0–49** | Critical — patterns that cause significant degradation at realistic data sizes |

A score of 100 with zero files scanned means nothing was found to scan, not that nothing is wrong. The CLI warns when that happens.

Track this score over time as a team health metric. A declining score across PRs is an early signal of accruing performance debt.

---

## Detection Rules

### Loop Rules (Study 04 — Loop Performance)

All seven are **experimental** and off in a default scan. They were scored on 51 open-source applications: in 1.8.0 the loop rules made 37,230 findings there, and about 4% were a real problem.

`--category loop` runs the two that look for evidence in the file that the lists grow, such as rows from a database. On 25 applications kept apart for scoring they made 51 findings, and 24 were real (47%). They miss most problems where a list comes in as a parameter, because then nothing in the file says how large it is.

| Rule | Severity | What it detects | Measured cost |
|------|----------|----------------|--------------|
| `loop/array-scan-in-loop` | medium | `find`, `filter`, `some`, `includes`, `indexOf` or an inner loop that searches one list for every item of another | A `Map` is **65x faster** at 10,000 items, the same at 100, and slower at 10 |
| `loop/accumulator-copy` | medium | `{ ...acc, [id]: x }`, `[...acc, x]` or `acc.concat(x)` for every item | The copying grows with the square of the number of items |

`--experimental` also runs the five that report the shape of a loop, whatever is in it:

| Rule | Severity | What it detects | When it matters |
|------|----------|----------------|--------------|
| `loop/sequential-await` | low | `await` inside a loop | When the passes do not depend on each other, and order, load and stopping at the first failure do not matter |
| `loop/nested-loops` | low | A loop over an independent list inside a loop | When the inner loop only looks for a match |
| `loop/nested-array-methods` | low | An array method inside two or more loops | Rarely: it usually walks the item's own children |
| `loop/regex-in-loop` | low | A `RegExp` made inside a loop | V8 keeps compiled patterns: 1.03x for a literal. A pattern built from loop data is compiled on every pass |
| `loop/json-parse-in-loop` | low | `JSON.parse()` inside a loop | When the text is the same on every pass |

### Memory Rules (Study 03 — Memory Leaks)

A missing cleanup is a leak only if something that outlives the component holds the registration, and it is made again and again. These rules report one only when both can be read from the file, and when no removal in it can work. One-shot timeouts and listeners on a component's own elements are not reported. `.vue` files are not read.

On the 404 source trees of the Memory Leaks study they report 108 findings, 87 of them real leaks when read by hand (59 in ordinary use, 28 only on an uncommon path). They miss most leaks that need another file to see.

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `memory/missing-effect-cleanup` | high | In a React effect: a listener on `window`/`document`, an interval or an observer that nothing removes | One more stays each time the effect runs, with everything it closes over |
| `memory/missing-lifecycle-cleanup` | high | The same in a Vue, Angular or class mount hook | One more stays for every instance mounted |
| `memory/missing-event-removal` | high | A removal that cannot work (another function, a second `.bind()`, another capture flag), or a listener added elsewhere in a component class and never removed | The code looks cleaned up, but every listener stays |
| `memory/missing-timer-cleanup` | high / medium | An interval never cleared, or cleared only by an event handler and not at unmount (medium) | It runs for ever and keeps the instance |
| `memory/missing-subscription` | high | In an Angular component: a subscription to a store, `router.events`, the parent route or a service's stream, with no `takeUntil`, `take` or `unsubscribe` | The stream keeps every component that ever subscribed |
| `memory/missing-observer-disconnect` | high | An observer on `document`, `body` or `<html>` in a component class, never disconnected | The document keeps the observer and its callback |

### Index Rules (Study 05 — Missing Database Indexes)

These patterns are detected from **Prisma schema files** combined with query call-site analysis. Missing indexes at scale produce full table scans that grow linearly with row count — the single most common cause of slow API responses in data-heavy applications.

Prisma does not create indexes for foreign keys — unlike Rails and Django, which do it automatically. A [scan of 2,890 public Prisma schemas](https://github.com/liangk/empirical-study/tree/main/stories/02-missing-index) found the typical one leaves 40% of its foreign keys unindexed.

Coverage follows Postgres: an index serves a column only when that column **leads** it, so `@@index([projectId, createdAt])` covers `projectId` but not `createdAt` alone. `@id`, `@unique`, `@@id` and `@@unique` count as indexes, because they create one. The schema parser agrees with Prisma's own on every model, foreign key and index across 2,961 public schemas.

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `index/missing-fk-index` | high | A foreign key from `@relation(fields: [...])` that no index leads with. A composite foreign key counts once and is covered only by an index leading with all of its columns. Models marked `@@ignore` are skipped | JOIN and cascade operations scan the full child table |
| `index/missing-filter-index` | high | A field in a query's `where` that no index leads with. Operators (`in`, `gte`, `contains`) and Prisma's compound-key selector (`projectId_email`) are not mistaken for fields, and a multi-field filter fully served by a composite index is not reported | Full table scan on every filtered query — cost grows with row count |
| `index/missing-sort-index` | medium | A field in an actual `orderBy` that no index leads with | Database sorts the matched rows in memory instead of reading them in index order |
| `index/missing-composite` | medium | Several fields filtered together with no index leading with all of them | One index is used and the rest are re-checked row by row |

### N+1 Rules (Study 01 — N+1 Query)

| Rule | Severity | What it detects | Measured cost |
|------|----------|----------------|--------------|
| `n1/query-in-loop` | medium–critical | ORM/DB call made once per loop iteration. Distinctive ORM method names count on their own; ambiguous ones (`find`, `get`, `query`) need corroboration from an ORM import, a query-builder chain or a database handle, so `Map.get()` and `Array.find(cb)` are not reported | **10–100× slower** at 100K rows vs. a single batched query |

### Blocking I/O Rules (Study 02 — Blocking I/O)

| Rule | Severity | What it detects | Measured cost |
|------|----------|----------------|--------------|
| `blocking-io/sync-file-operation` | low–critical | `readFileSync`/`writeFileSync`/etc. blocking the event loop | **5–15× slower** under concurrent load. High in a request handler (critical in a loop), and also when a handler calls the function within two levels, in the same file or through an import; the description names the handler. Low everywhere else. Scripts, `bin/`, examples, benchmarks, codemods, migrations, build config and bundles are not reported |
| `blocking-io/sync-crypto-operation` | low–high | `pbkdf2Sync`, `scryptSync`, `generateKeyPairSync`, `randomBytes`, `randomFillSync` | Key derivation is deliberately CPU-intensive and blocks for its whole duration. `randomBytes`/`randomFillSync` are low, medium when a handler reaches them; `createHash`/`createHmac` are not reported at all — constructing a hash object does no work |
| `blocking-io/sync-zlib-operation` | low–high | `gzipSync`, `inflateSync`, `brotliCompressSync` and the other zlib `*Sync` methods | Compression runs on the event loop; for a large buffer it blocks as long as a file read |
| `blocking-io/sync-child-process` | low–high | `execSync`, `execFileSync`, `spawnSync` | Blocks until the child process exits. Low outside a handler, where it is almost always a CLI or build step |
| `blocking-io/sync-isolate-execution` | low–high | isolated-vm `runSync`, `applySync`, `evalSync`, ... (files importing isolated-vm) | Runs the isolate on the calling thread until it returns or times out |
| `blocking-io/sync-database-operation` | medium–critical | driver sync APIs: `querySync`, `executeSync`, `prepareSync` | Blocks all concurrent requests |

### Resource Rules (Study 06 — Resource Leaks)

Experimental: run with `--category resource`.

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `resource/unclosed-connection` | low | DB/socket connection with no apparent close/release | Connection pool exhaustion under load |
| `resource/unclosed-stream` | low | Read/write stream with no apparent close/destroy | File descriptor leak |
| `resource/unclosed-file-handle` | low | `fs.open()`/`openSync()` with no matching close | System file-handle exhaustion |

### Bundle Rules (Study 07 — Bundle Bloat)

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `bundle/heavy-package-import` | medium | Import of a known-heavy package (moment, lodash, jquery, etc.) | Adds tens to hundreds of KB to the bundle |
| `bundle/namespace-import` | high | `import * as` on a tree-shakable package | Pulls in the entire package regardless of usage |

### DOM Rules (Study 08 — DOM Manipulation)

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `dom/manipulation-in-loop` | medium–high | `appendChild`/innerHTML/etc. inside a loop | Repeated reflow/repaint per iteration |
| `dom/innerhtml-user-input` | critical | `innerHTML` assigned from unsanitized user input | XSS vulnerability |
| `dom/document-write` | high | `document.write()`/`writeln()` | Blocks HTML parsing |

### Payload Rules (Study 09 — Large Payloads)

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `payload/unbounded-query` | medium | A collection query (ORM finder, knex, TypeORM query builder, Kysely) with no row limit | Loads every matching row as the table grows |
| `payload/large-return` | high | Function returns unbounded query results directly | Memory pressure and slow responses at scale |
| `payload/api-response` | high | Unbounded query results sent to the client by a route handler, a Nest controller or a tRPC procedure, traced across files | Response size grows with the table |
| `payload/unbounded-graphql` | high | Unbounded query results returned by a GraphQL resolver | A list field returns the whole table |
| `payload/deep-include` | medium | An ORM query loading relations three or more levels deep, with a to-many among them (Prisma schema read when present) | Rows multiply per to-many level |
| `payload/select-star` | low | A `SELECT *` string that reaches a database call | Every column travels, including wide ones |

### ReDoS Rules (Study 10 — ReDoS)

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `redos/dangerous-pattern` | medium–high | A regex whose work explodes on short input. High when each extra character multiplies it (`(a+)+$`, `(a\|a)*$`), medium when a couple of thousand characters are enough (`.*a.*b.*c`). Proved by counting the steps of a small matcher, never by running the regex | The thread is busy for seconds or longer. A plain alternation such as `(view\|edit)` is not reported, and neither is `\s+$`, which needs tens of thousands of characters |
| `redos/regex-user-input` | medium–critical | Such a regex applied to request data (`req.body`, `req.query`, ...), directly or through one variable. Here the kind that needs up to 100,000 characters counts too, as medium | One request can hang the server. A safe regex on request data is not reported |

### Caching Rules (Study 11 — Caching)

| Rule | Severity | What it detects | Real-world impact |
|------|----------|----------------|------------------|
| `caching/repeated-expensive-call` | medium | The same expensive call repeated in one function | Wasted redundant network/DB round-trips |
| `caching/api-without-cache` | medium | fetch/axios/DB call in a hot path (render/handler/effect) with no cache indicator nearby | Uncached calls add latency to every invocation |

---

## CI Integration

### Exit Codes

| Code | Meaning |
|------|---------|
| `0` | No issues at or above the reporting threshold; or score held / improved vs. baseline |
| `1` | Issues found at or above threshold; or confidence score decreased vs. baseline |

### GitHub Actions (recommended)

Use the dedicated [`code-evolution-action`](../github-action/) for pull request integration. It automatically:

- Scans only the files changed in the PR
- Compares against the committed baseline snapshot
- Posts a structured comment directly on the PR with new issues, resolved issues, and score delta
- Sets a pass/fail check status based on your configured severity threshold

See [`packages/github-action/`](../github-action/) for setup instructions.

### Generic CI pipeline

```yaml
# .github/workflows/diagnostics.yml
steps:
  - uses: actions/checkout@v4

  - name: Install dependencies
    run: npm ci

  - name: Analyze for high-severity issues
    run: npx code-evolution-lab analyze . --severity high --json > report.json

  - name: Fail if score regressed since last snapshot
    run: npx code-evolution-lab compare || (echo "Performance score decreased — review new issues" && exit 1)

  - name: Upload report artifact
    uses: actions/upload-artifact@v4
    with:
      name: code-evolution-report
      path: .codeevolution/
```

**Recommended CI setup for teams:**

1. Run `code-evolution-lab scan` locally and commit `.codeevolution/baseline.json` to the repo
2. Add the `compare` step to your CI pipeline
3. Any PR that introduces new high-severity issues or drops the confidence score will fail the check automatically

---

## Empirical Research Backing

`code-evolution-lab` is built on top of 11 completed empirical studies published in [`liangk/empirical-study`](https://github.com/liangk/empirical-study). Across the completed studies, the methodology combines controlled benchmark experiments, static analysis evaluation, and real-world corpus scans.

| Study | Topic | Key finding |
|-------|-------|------------|
| Study 01 | N+1 Query / Missing Index | Indexed lookups 10–100× faster than unindexed full table scans at 100K rows |
| Study 02 | Blocking I/O | Sequential blocking calls 5–15× slower than async equivalents under load |
| Study 03 | Memory Leaks | Missing cleanup causes heap to grow proportionally with component mount count |
| Study 04 | Loop Performance | Searching a list for every item is 64× slower than a `Map` at 10,000 items; few loops in applications are that large |
| Study 05 | Prisma Missing Index | Missing composite indexes add full-table-scan cost to every filtered query |
| Study 06 | Resource Leaks | Unclosed connections/streams/handles exhaust system resources under sustained load |
| Study 07 | Bundle Bloat | Heavy dependencies and namespace imports add tens to hundreds of KB per bundle |
| Study 08 | DOM Manipulation | Unbatched DOM writes in loops trigger repeated reflow/repaint |
| Study 09 | Large Payloads | Unbounded queries return far more data than clients need, adding network cost |
| Study 10 | ReDoS | Nested-quantifier regex patterns can hang on crafted input (catastrophic backtracking) |
| Study 11 | Caching | Uncached hot-path calls repeat identical work on every invocation |

Raw data, methodology, and benchmark code are available in the [empirical-study repository](https://github.com/liangk/empirical-study). Use `code-evolution-lab replay` to run any study benchmark locally.

---

## Links

- **npm:** [npmjs.com/package/code-evolution-lab](https://www.npmjs.com/package/code-evolution-lab)
- **GitHub Action:** [`packages/github-action/`](../github-action/)
- **Research:** [github.com/liangk/empirical-study](https://github.com/liangk/empirical-study)
- **Publication:** [stackinsight.dev](https://stackinsight.dev)
- **Tool:** [codeevolutionlab.com](https://codeevolutionlab.com)
