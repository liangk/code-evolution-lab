# code-evolution-lab

> Finds performance problems in JavaScript and TypeScript, and tells you how often each rule is right.

`code-evolution-lab` scans a project for patterns such as database queries in a loop, synchronous calls in a request handler, regexes that hang, listeners that are never removed and missing Prisma indexes.

Every rule started as a study in [liangk/empirical-study](https://github.com/liangk/empirical-study): a benchmark of what the pattern costs, and a scan of real repositories. Then we went back, read what the rules reported against the source, and rebuilt them. Most of what the first versions reported was wrong, and the original articles now say so.

So a finding is a place to look. It is not a proven problem, and [the table below](#how-often-is-a-finding-right) says how much to trust it.

```bash
npx code-evolution-lab analyze .
```

It runs on your machine and needs Node.js 18 or later. AI assistants can use it too, through the [MCP server](#use-it-from-an-ai-assistant) that is new in 2.1.

## What's new in 2.0

**A rule now has to earn its place in a default scan.** At least half of its findings must be real, on applications that it was not tuned on. We write down what "real" means before we read any of them, and a second reader labels the same findings without seeing the first labels. Every category that is on has passed this.

| | 1.8 | 2.0 |
|---|---|---|
| Findings in a default scan of 51 open-source applications | over 70,000 | **1,391**, 14 in the typical one |
| Categories in a default scan | 10 of 11 | 7 of 11 |
| Scored on applications that the rules had not seen | nothing | **every category that is on** |
| Suggested fixes for N+1 queries | Code for 744 of 1,125, and 231 of those didn't parse | Code only where nothing can change between the queries, which is rare. Otherwise a note on what to batch |

- **Loops, DOM, caching and resource leaks are off by default.** They didn't reach half. They still run when you name them, and [this is why](#why-four-categories-are-off).
- **Loops, bundle size, DOM and caching have new rules.** The old ones made about 65,000 of those 70,000 findings, and nearly all were wrong or didn't matter.
- **N+1, payloads, blocking I/O, missing indexes and ReDoS report less**, and say more often why a place matters: which request handler leads to it, or which other queries need the same index.
- **Every kind of suggested fix was checked again** on 103 applications: pasted over the code, parsed and scanned again, and then a sample was read. Reading found what the scan could not, such as a row limit that replaced the page size already there.

**Upgrading from 1.x:** take a new baseline, because most old findings will show as fixed. Nine rule ids are gone, `bundle/heavy-package-import` and `dom/innerhtml-user-input` among them. The [changelog](https://github.com/liangk/code-evolution-lab/blob/main/packages/cli/CHANGELOG.md) lists them with their replacements.

## How often is a finding right?

"Real" means that the finding met written criteria when it was read against the source: the query is worth batching, the leak really stays, the regex really hangs on a text it can get.

| Category | Default scan | Scored on | Before | Now |
|---|---|---|---|---|
| [Memory leaks](https://github.com/liangk/empirical-study/tree/main/stories/06-memory-leaks) | On | 52 applications | about 8% real | **26 of 29** real, 19 of them in one application |
| [Blocking I/O](https://github.com/liangk/empirical-study/tree/main/stories/04-blocking-io) | On | 74 applications | about 4% real | **54 of 70** real. Calls that no request handler leads to are left out: about 4% of those are real |
| [Missing indexes](https://github.com/liangk/empirical-study/tree/main/stories/02-missing-index) | On, 2 of 3 rules | 52 applications | 5 of 31 right, on one project | Foreign keys: **44 of 60** real. Filters: **52 of 67** |
| [Large payloads](https://github.com/liangk/empirical-study/tree/main/stories/03-large-payloads) | On, 4 of 6 rules | 52 applications | about 9% real | **85 of 130** real. By rule it goes from 22 of 40 to 26 of 30 |
| [Bundle size](https://github.com/liangk/empirical-study/tree/main/stories/09-bundle-size) | On, 1 of 2 rules | 969 repositories | 9 of 68 libraries | **17 of 28** real |
| [ReDoS](https://github.com/liangk/empirical-study/tree/main/stories/07-redos) | On | 52 applications | 35% hang | **31 of 55** hang for a second and can get a text that does it |
| [N+1 queries](https://github.com/liangk/empirical-study/tree/main/stories/01-n-plus-1-query) | On | 46 applications | 12 to 40% real | **42 of 80** worth changing. Nearly all are a query in a loop: 212 of 213 in an earlier check |
| [Loops](https://github.com/liangk/empirical-study/tree/main/stories/08-loops) | **Off** | 25 applications | about 4% real | **24 of 51** real |
| [Caching](https://github.com/liangk/empirical-study/tree/main/stories/11-caching) | **Off** | 52 applications | 0 of 40 sampled, for one of two rules | **2 of 13** real |
| [Resource leaks](https://github.com/liangk/empirical-study/tree/main/stories/05-resource-leaks) | **Off** | 359 repositories, the ones it was tuned on | almost none | **2 of 122** real |
| [DOM](https://github.com/liangk/empirical-study/tree/main/stories/10-dom-manipulation) | **Off** | 1,057 repositories | 2 of 30 read, for two of three rules | **0 of 2** real |

What these numbers rest on:

- **They are samples, mostly of large open-source web applications.** With 30 to 80 findings each, the true share can be more than ten points higher or lower. On other kinds of code it can be further off.
- **Some causes of wrong findings were fixed after the scoring**, in payloads, ReDoS, foreign keys and caching. Those fixes have not been scored, so the numbers are from before them.
- **The reading was done with AI assistants**, against written criteria. The criteria, the labels and the scripts are in the linked folders, so you can check them. For ReDoS only the counts are public, because the labels would name projects with a regex that hangs.
- **They miss things.** The memory rules find 6 of the 31 leaks we knew of, and the loop rules 2 of 18. ReDoS leaves out regexes that need tens of thousands of characters to hang. A clean scan means that nothing obvious was found.
- **Real is not the same as urgent.** A real N+1 on ten rows in an admin page can wait. How often the code runs and on how much data is something you know and the scanner doesn't.

### Why four categories are off

Mostly for the same reason: the code shows what is done, but not how often, or on how much. A loop over ten toolbar buttons and a loop over ten thousand rows look alike. That doesn't make the problems unimportant. It means that a scanner can't tell which of them matter, and you can. So name the category when you are looking for one: `--category loop`.

Single findings can be left out too. Blocking I/O reports only the calls that a request handler leads to, and with `--category blocking-io` you get the rest.

In the 51 applications, [a default scan's findings](https://github.com/liangk/empirical-study/blob/main/stories/07-redos/results/default-scan.json) are 35% N+1 queries, 28% large payloads, 17% missing indexes, 8% blocking I/O and 8% ReDoS. Memory leaks are 2% and bundle size is 1%.

## Use it from an AI assistant

`code-evolution-lab mcp` is an [MCP](https://modelcontextprotocol.io) server. The scanner finds places, and the assistant does what the scanner can't: it reads the code around a finding, checks how much data there can be, and leaves alone what isn't worth changing.

### Try it without an assistant

The [MCP Inspector](https://github.com/modelcontextprotocol/inspector) shows the tools in your browser. There is nothing to configure. In your project:

```bash
npm install -g code-evolution-lab@latest
npx -y @modelcontextprotocol/inspector code-evolution-lab mcp
```

1. Your browser opens. If it doesn't, open the whole address that the terminal shows, token included.
2. Turn on the switch on the `code-evolution-lab` card, then open **Tools**.
3. Choose `scan_project` and press **Execute Tool**. Each finding has an id in square brackets.
4. Give an id to `get_finding` to see the code, what to check and a suggested fix.
5. Change the code, then run `recheck`.

Ctrl+C in the terminal stops it. The Inspector needs Node.js 22.19 or later. You only need it for this test. To remove the scanner again, run `npm uninstall -g code-evolution-lab`.

### Connect your assistant

In Claude Code, in your project:

```bash
claude mcp add code-evolution-lab -- npx -y code-evolution-lab@latest mcp
```

On Windows, outside of WSL, put `cmd /c` before `npx`. Keep `@latest`: without it, `npx` runs an older version if you have one installed, and versions before 2.1 have no `mcp` command.

For other clients, such as Cursor or Claude Desktop:

```json
{
  "mcpServers": {
    "code-evolution-lab": {
      "command": "npx",
      "args": ["-y", "code-evolution-lab@latest", "mcp", "--root", "/path/to/your/project"]
    }
  }
}
```

Then ask, for example: *Scan this project for performance problems, check each finding, and tell me which ones are worth fixing.*

### Tools and limits

| Tool | What it does |
|---|---|
| `scan_project` | Scans the project or a directory in it. Lists the findings by rule, with how often that rule was right and what to check first |
| `get_finding` | Shows one finding: the code, the reason, the check, and a suggested fix if there is one |
| `recheck` | Scans again after a change: what is gone, what is new, what is still there |
| `list_rules` | All rules with their scores |

- **It doesn't change files.** The assistant makes the changes, with the permissions you give it. The server only reads, and only inside the project.
- **Nothing is sent anywhere by the server.** But what a tool returns includes your code, and your assistant may send that to its model, like any file it reads.
- **A finding that's gone isn't a tested fix.** Run your tests.
- We haven't measured yet how well assistants answer the checks. Look at what they skip, too.
- It needs Node.js 20 or later. A very large project takes up to a minute to scan.

## Commands

### `analyze`

```bash
code-evolution-lab analyze [paths...]
```

Scans the given directories (default: the current one), prints the findings, and writes them to `.codeevolution/`.

| Flag | What it does | Default |
|------|-------------|---------|
| `-s, --severity <level>` | Lowest severity to report: `critical\|high\|medium\|low` | `low` |
| `-c, --category <cat>` | One category: `n1\|blocking-io\|memory\|index\|payload\|redos\|bundle\|dom\|caching\|loop\|resource` | all but `loop`, `resource`, `dom` and `caching` |
| `--experimental` | Also run every rule that is off by default | off |
| `--solutions` | Add a suggested fix to each finding that has one, in `results.json` | off |
| `-o, --output <dir>` | Where to write the files | `.codeevolution/` |
| `--json` | Print the report as JSON and nothing else | off |
| `--no-files` | Write no files | off |

```bash
# Several directories as one scan
code-evolution-lab analyze server/routes server/queues

# One category, with suggested fixes
code-evolution-lab analyze . --category index --solutions

# A list searched or copied once per item. About half are real
code-evolution-lab analyze . --category loop
```

Tests, `node_modules` and build output are skipped. `.vue` files are not read.

**Suggested fixes** exist for N+1, missing indexes, payload row limits, blocking I/O, memory leaks and ReDoS. Where no safe rewrite exists you get a note without code, or nothing. Read each one before you use it:

- An N+1 suggestion is nearly always a note: what to batch, and why there is no code to paste. Moving a query out of a loop is safe only if nothing can change the rows meanwhile, and that was plain in 2 of 2,815 findings.
- A row limit is a cap, not pagination: rows past it stop coming back. If the query gets a limit from somewhere else, that one still counts.
- A regex is rewritten only if the new one no longer hangs and accepts the same strings. That is proved, except with lookarounds and backreferences, where it is tested.

### `scan` and `compare`

```bash
code-evolution-lab scan [paths...]      # save the current findings as .codeevolution/baseline.json
code-evolution-lab compare [paths...]   # scan again and show what is new and what is gone
```

Use the same paths for both. A finding is recognised by its file, line and title, so one that moves to another line shows up as gone and as new. After an upgrade take a new baseline, because the rules change between versions and `compare` would show that as changes in your code.

### `mcp`

```bash
code-evolution-lab mcp [--root <dir>]
```

Starts the [MCP server](#use-it-from-an-ai-assistant). A client starts it for you. `--root` is the project to scan, and the only folder the server reads (default: the current directory).

### `replay`

```bash
code-evolution-lab replay               # list the studies
code-evolution-lab replay 04 --quick    # run one, with fewer trials
```

Runs the original benchmarks of studies 01 to 05 on your machine. From npm, only 03 and 04 work: 01, 02 and 05 need Express or Prisma, which this package doesn't install. Run those from a clone of [the repository](https://github.com/liangk/code-evolution-lab). 01 and 05 also need PostgreSQL. `--quick` shortens 02, 03 and 04. The other studies' benchmarks are in the [study repository](https://github.com/liangk/empirical-study/tree/main/studies).

## Rules

38 rules in 11 categories. 22 of them run in a default scan. Severity is a judgement about impact if the finding is real. It says nothing about how likely that is.

### N+1

| Rule | Severity | Reports |
|---|---|---|
| `n1/query-in-loop` | medium to critical | A database call made once per item. A method name such as `find` or `get` is not enough: there has to be an ORM import, a query builder or a database handle as well |

A default scan leaves out the loops that are seldom worth changing: in migrations, seeds and scripts, over a list written out in the code, with a query that already takes a block of rows, or with a slow request in each round. `--category n1` has them too. About half of what is left is worth changing. The others are mostly loops that stay short for a reason the code gives somewhere else.

**Cost:** for 1,000 items with the database 5 ms away, 5.1 seconds one by one and 52 ms in one query. On the same machine it was 232 ms and 7 ms, which is why it is easy to miss in development.

### Blocking I/O

| Rule | Severity | Reports |
|---|---|---|
| `blocking-io/sync-file-operation` | high, critical in a loop | `readFileSync`, `writeFileSync` and the like |
| `blocking-io/sync-crypto-operation` | high | `pbkdf2Sync`, `scryptSync`, `generateKeyPairSync` |
| `blocking-io/sync-zlib-operation` | high | `gzipSync`, `inflateSync` and the like |
| `blocking-io/sync-child-process` | high | `execSync`, `spawnSync` |
| `blocking-io/sync-isolate-execution` | high | isolated-vm's `runSync`, `evalSync` and the like |
| `blocking-io/sync-database-operation` | critical | `querySync`, `executeSync`, `prepareSync` |

`high` means that a request handler runs the call, directly or within two calls, also through an import. The finding names the handler. A default scan has only these. With `--category blocking-io` you also get the calls that no handler leads to, as `low` or `medium`. A synchronous call at startup or in a build script is usually the right choice. `randomBytes` is always `low`: 32 bytes take under 2 µs.

**Cost:** in a request handler with 100 connections, `readFileSync` served 3.2 times fewer requests than the async version, and `execSync` 280 times fewer.

### Memory

| Rule | Severity | Reports |
|---|---|---|
| `memory/missing-effect-cleanup` | high | A React effect that adds a listener on `window` or `document`, an interval or an observer that nothing removes |
| `memory/missing-lifecycle-cleanup` | high | The same in a Vue, Angular or class mount hook |
| `memory/missing-event-removal` | high | A removal that cannot work: another function, a second `.bind()`, another capture flag |
| `memory/missing-timer-cleanup` | medium to high | An interval that is never cleared, or not at unmount |
| `memory/missing-subscription` | high | An Angular subscription to something that outlives the component |
| `memory/missing-observer-disconnect` | high | An observer on the document, never disconnected |

A missing cleanup is a leak only if something that outlives the component holds the registration, and it is made again and again. Both have to be visible in the file. In 45 of 52 applications the rules found nothing. One-shot timeouts and listeners on a component's own elements are not reported.

### Missing indexes (Prisma)

| Rule | Severity | Reports |
|---|---|---|
| `index/missing-fk-index` | high | A foreign key that no index leads with |
| `index/missing-filter-index` | medium | A query that has to read the whole table, because none of its conditions is on the first column of an index. One finding per missing index |
| `index/missing-sort-index` | medium | The first rows of a sorted table, with no index in that order. Experimental: 0 of 2 real |

Prisma does not index foreign keys for you. In [2,720 public schemas](https://github.com/liangk/empirical-study/tree/main/stories/02-missing-index) the typical one leaves 41% of them without an index.

On MySQL a foreign key is only reported with `relationMode = "prisma"`, because otherwise InnoDB creates the index itself. An index that exists only in a SQL migration isn't seen. Foreign keys are reported whether or not your queries use them: of 60 that we checked, 6 were never read by the key, and 4 were in tables that stay small. And on a table of a few hundred rows a missing index rarely matters.

**Cost:** on a table of a million rows, finding the rows of one foreign key took 41 ms without an index and 0.3 ms with one. That is one table size, on one machine.

### Payload

| Rule | Severity | Default scan | Reports | Real, on applications kept apart |
|---|---|---|---|---|
| `payload/unbounded-query` | medium | On | A query for a list with no row limit | 22 of 40 |
| `payload/large-return` | high | **Off** | The same, returned by a function | 11 of 30 |
| `payload/api-response` | high | On | The same, sent to the client by a route, also across files | 19 of 30 |
| `payload/unbounded-graphql` | high | **Off** | The same, returned by a GraphQL resolver | Not measured: no findings in those applications |
| `payload/deep-include` | medium | On | Relations loaded three or more levels deep | 26 of 30 |
| `payload/select-star` | low | On | `SELECT *` that reaches a database call | 18 of 30 |

Most lists without a limit never get long: roles, settings, a user's API keys. The code doesn't say how many rows a table has, but it does name the table. So a default scan reports a missing limit only for tables whose name says that they grow with use, such as messages, orders or logs. `--category payload` has all of them, about eight times as many.

**Cost:** an endpoint sending 10,000 rows took 1.2 seconds on the server and sent 13.7 MB. With a limit of 100 it took 16 ms and sent 139 KB.

### ReDoS

| Rule | Severity | Reports |
|---|---|---|
| `redos/dangerous-pattern` | medium to high | A regex whose work explodes on short input. `high` when every extra character multiplies it, as in `(a+)+$` |
| `redos/regex-user-input` | medium to critical | Such a regex applied to request data. With `--category redos` also the slower ones that only a long request body can make hang: 0 of 5 of those were real |

The rules prove it by counting the steps of a small matcher. They never run your regex. They don't know whether an attacker can reach it, so a finding is a regex that hangs, not a vulnerability. Of 55 that we read, 17 were in code that isn't the product, or only ever get a short or fixed text. Another 7 took between 0.7 and 1 second on our machine, and on a faster one some of the 31 that count would too. Patterns like `\s+$`, which need tens of thousands of characters, are left out of a default scan.

**Cost:** it depends on the text. `(a+)+$` takes over a second on 32 characters. The ones reported as `medium` need up to 2,000.

### Loops (off by default)

| Rule | Severity | Runs with | Reports |
|---|---|---|---|
| `loop/array-scan-in-loop` | medium | `--category loop` | One list searched from the start for every item of another, with `find`, `filter`, `includes` or an inner loop |
| `loop/accumulator-copy` | medium | `--category loop` | `{ ...acc, [id]: x }`, `[...acc, x]` or `acc.concat(x)` for every item |
| `loop/sequential-await` | low | `--experimental` | Any `await` in a loop |
| `loop/nested-loops` | low | `--experimental` | A loop over an unrelated list in a loop |
| `loop/nested-array-methods` | low | `--experimental` | An array method two or more loops deep |
| `loop/regex-in-loop` | low | `--experimental` | A `RegExp` made in a loop |
| `loop/json-parse-in-loop` | low | `--experimental` | `JSON.parse` in a loop |

We had set the bar for a default scan at half of the findings real, before scoring. The first two came to 47%, so they stay off. For the other five it was about 4%, and most `await`s in loops are there for a reason.

**Cost:** it depends on size. At 10 items a `Map` was 3 times slower than a nested loop, at 100 the same, at 10,000 65 times faster.

### Resource leaks (off by default)

| Rule | Severity | Reports |
|---|---|---|
| `resource/unclosed-connection` | low | A connection with no visible close |
| `resource/unclosed-stream` | low | A stream with no visible close |
| `resource/unclosed-file-handle` | low | `fs.open` with no matching close |

Code that opens such a handle mostly takes care of it, often in another file. Use `--category resource` as a checklist for an audit, not as a list of leaks.

### Bundle size

| Rule | Severity | Default scan | Reports |
|---|---|---|---|
| `bundle/whole-library` | medium | On | All of lodash, validator, crypto-js, the default export of lodash-es, or every language of `@uiw/codemirror-extensions-langs` is sent to the browser, and a few parts are used |
| `bundle/icon-set-by-name` | medium | **Off** (`--category bundle`) | A whole icon set is sent, because icons are looked up by name: `Icons[name]` |

One finding per library and application, not per import. A bundler includes a library once, and it stays until the last such import is gone.

The rule follows imports from the code that runs in a browser. It leaves out types, servers and tests, and what a build plugin or Next.js already rewrites. It can't see whether a dependency brings in the whole library anyway, so check the result with a bundle analyzer. Desktop applications look like web applications to it.

**Cost:** `import { debounce } from 'lodash'` adds 27 KB gzipped, as much as importing all of it. `lodash/debounce` adds 1.6 KB. `import _ from 'lodash-es'` is worse than both: 34 KB. The 38 real findings we measured saved between 13 KB and 514 KB, with a median of 26 KB.

**Not reported, on purpose:** `import { Button } from '@mui/material'` and `import * as d3 from 'd3'`. With esbuild, webpack and Rollup they are cut down to what you use. Nor moment, axios or jQuery: only another library would be smaller, and that is your decision.

### DOM (off by default)

| Rule | Severity | Reports |
|---|---|---|
| `dom/innerhtml-append-in-loop` | high | `list.innerHTML += ...` on every pass of a loop, which parses the whole list again each time |

The pattern is slow, and it's rare. In 1,204 repositories the rule found two, both on lists that stay short. Our study's scan had 127 findings for `innerHTML` in a loop, and in product code none of them adds to it.

**Cost:** adding 1,000 small elements this way took 256 ms, against 3 ms when they are added once. At 100 elements it's 2.5 ms.

**Not reported, on purpose:** measuring and writing in the same loop, known as layout thrashing. It costs as much: 214 ms for 1,000 elements, against 3. But of 82 such loops that we read, 5 were worth changing. Nor `appendChild` in a loop, which costs the same as a fragment.

### Caching (off by default)

| Rule | Severity | Reports |
|---|---|---|
| `caching/repeated-query` | medium | The same database read or `GET` request twice in one function, with nothing in between that changes the answer |

It looks at one function at a time. A user that is loaded in a middleware and again in the handler is not found.

On 52 applications that we had kept apart, 2 of its 13 findings were real, and 9 were tests with names it didn't know. Before that, 1,096 other repositories, mostly libraries, gave 6 findings, all in tests. Those are left out now, but we haven't scored it again.

**Not reported, on purpose:** `parseInt`, `new URL` or `JSON.parse` called twice. A second call costs about a microsecond or less, and looking the result up in a cache isn't much cheaper.

## Output

```
.codeevolution/
  results.json           # every finding
  hotspots.md            # the same, to read
  confidence-score.txt   # the score
  baseline.json          # written by `scan`
```

A finding in `results.json`:

```json
{
  "rule": "loop/array-scan-in-loop",
  "category": "loop",
  "severity": "medium",
  "file": "src/services/matcher.ts",
  "line": 89,
  "title": "cells is searched from the start for every item",
  "recommendation": "Group `cells` by the compared key into a Map of arrays once, before the loop, and read the group inside it.",
  "studyReference": "Study 04 BM-04, Loops story",
  "empiricalSpeedup": "65x at 10,000 items, none at 100",
  "confidence": 0.5
}
```

`empiricalSpeedup` is what a benchmark measured, not a prediction for your code. `confidence` is a weight we set by hand for each rule. It is not the measured share of real findings: that is in the table at the top.

**The score** (0 to 100) adds up the findings, weighted by severity and `confidence`, and divides by the number of files. It is useful for one thing: seeing whether the same project moves. It is not a grade. On 51 open-source applications it runs from 90 to 100, half of them at 99 or more, and we have no evidence that a higher score means faster software.

## In CI

| Command | Exits with 1 when |
|---|---|
| `analyze` | there is a `critical` finding. `--severity high` changes what is reported, not the exit code |
| `compare` | the score is lower than the baseline's. A few new findings in a large project may not move it |

To fail on something narrower, read the JSON. This stops on any memory leak:

```yaml
- run: npx code-evolution-lab analyze . --json --no-files > report.json || true
- run: node -e "const n = require('./report.json').issues.filter((i) => i.category === 'memory').length; if (n) { console.error(n + ' memory leaks'); process.exit(1); }"
```

Choose rules you'd trust to stop a colleague's work. By the table above, that means memory leaks, blocking I/O and missing indexes. Filter the report as shown: `--category` would add the findings that a default scan leaves out.

For pull requests there is a [GitHub Action](https://github.com/liangk/code-evolution-lab/tree/main/packages/github-action), which reports only on the files that changed.

## When we were wrong

Checking our own studies changed a lot of what we had published. The articles keep their original text, with a correction at the top.

| Study | Published | After checking |
|---|---|---|
| 02 Blocking I/O | 10,609 calls, about 7% in request paths | About 3% block other work |
| 03 Memory leaks | 55,864 missing cleanups | About 3.5% are leaks |
| 04 Loops | 2,238 anti-patterns in JavaScript | 31% don't run once per pass of a loop, and the detector could not see the nested loop the study measured |
| 07 Bundle size | 3,637 imports that cost 77 MB | 44 libraries in 29 applications, 0.8 MB at most: a bundler includes a library once |
| 08 DOM | Layout thrashing is 2.3 times slower, and 2,789 findings | Our benchmark never caused it. When it happens it is 74 times slower at 1,000 elements. 5 of the 82 loops we read are worth changing |
| 09 Large payloads | 52,010 findings | 12.7% are database calls at all |
| 10 ReDoS | 9,528 patterns | The detector reported any group with a `\|` in it |
| 11 Caching | 1,247 cache opportunities | Not the figures of our scan, which has 12,009 findings. None of those is a query or request sent twice |

If a rule is wrong on your code, [open an issue](https://github.com/liangk/code-evolution-lab/issues) with the snippet. Many of the tests in this repository began as a wrong finding.

## Links

- [Studies, criteria, labels and scripts](https://github.com/liangk/empirical-study)
- [Articles](https://stackinsight.dev)
- [Changelog](https://github.com/liangk/code-evolution-lab/blob/main/packages/cli/CHANGELOG.md)
- [`@code-evolution/core-engine`](https://www.npmjs.com/package/@code-evolution/core-engine), the engine as a library

MIT
