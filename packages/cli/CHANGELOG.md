# Changelog

All notable changes to `code-evolution-lab` and `@code-evolution/core-engine`.

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.1] - 2027-01-01

### Fixed

- `replay 01`, `02` and `05` need Prisma or Express, which the npm package doesn't install, and stopped with an error about a
  missing module. They now say what is missing and how to run them from a clone. 03 and 04 work from npm.

### Documentation

- README: how to try the MCP server in the browser with MCP Inspector. The assistant setup uses `@latest`, so that `npx`
  doesn't run an older installed version, which has no `mcp` command.

## [2.1.0] - 2027-01-01

### Added

- **`code-evolution-lab mcp`: an MCP server**, so that an AI assistant can use the scanner. It has four tools: `scan_project`,
  `get_finding`, `recheck` and `list_rules`. With every finding the assistant gets how often the rule was right on other
  projects, and the question to answer from the code before it changes anything. The server only reads, only inside the
  project, and runs on your machine. It needs Node.js 20, and the MCP SDK as an optional dependency. The rest still
  runs on Node.js 18.
- `getRuleEvidence(ruleId)` in core-engine: the same scores and questions, for your own tools.

### Fixed

- **A first `npm install -g code-evolution-lab` did not work**: `Cannot find module '@babel/parser'`. npm left the packages
  that the bundled core-engine needs as empty folders. 2.0.0 and 1.8.0 have this too. `npx` and a local install were not
  affected. core-engine is now a normal dependency.
- `n1/query-in-loop` took `Prisma.raw()` for a query when it was returned from a callback. It only makes a piece of SQL.
  There were 6 such findings in 103 applications, one of them `critical`.

## [2.0.0] - 2027-01-01

**A rule now runs by default only if at least half of its findings are real, on applications that it was not tuned on.**
What "real" means is written down before any finding is read, and a second reader labels the same findings without seeing
the first labels. Every category that is on has passed this. Loops, DOM, caching and resource leaks have not, and are off.

| Category | Real | Default scan |
|---|---|---|
| Memory leaks | 26 of 29, 19 of them in one application | On |
| Blocking I/O | 54 of 70 | On, for calls that a request handler leads to |
| Missing indexes | foreign keys 44 of 60, filters 52 of 67, sorts 0 of 2 | On, without sorts |
| Payloads | 22 of 40, 19 of 30, 26 of 30, 18 of 30, and 11 of 30 | On, without the last one (`large-return`) and `unbounded-graphql`, which had no findings to score |
| Bundle size | 17 of 28, and 1 of 3 | On, without the last one (`icon-set-by-name`) |
| ReDoS | 31 of 55, and 0 of 5 for request data that needs a long text | On, without the slow kind |
| N+1 | 42 of 80 | On |
| Loops | 24 of 51 | Off |
| Caching | 2 of 13 | Off |
| Resource leaks | 2 of 122, on the code it was tuned on | Off |
| DOM | 0 of 2 | Off |

A default scan of 51 open-source applications makes 1,391 findings. With 1.8.0 it was more than 70,000, about 65,000 of them
from loops, bundle size, DOM and caching, whose old rules were nearly always wrong or reported what did not matter.

### Upgrading

- **A default scan reports far less.** Scores go up, and a baseline made with an older version shows
  most findings as fixed. Take a new baseline after upgrading.
- **`loop`, `dom` and `caching` no longer run in a default scan**, like `resource`. Name the category to run
  them. The five old loop rules need `--experimental`.
- **These rule ids are gone.** Remove them from your configuration and your filters:

  | Gone | Instead |
  |---|---|
  | `bundle/heavy-package-import`, `bundle/namespace-import` | `bundle/whole-library`, `bundle/icon-set-by-name` |
  | `dom/manipulation-in-loop` | `dom/innerhtml-append-in-loop`, for `innerHTML +=` only |
  | `dom/innerhtml-user-input`, `dom/document-write` | Nothing. Use a security scanner that follows the value |
  | `caching/repeated-expensive-call` | `caching/repeated-query`, for database reads and `GET` requests only |
  | `caching/api-without-cache` | Nothing |
  | `index/missing-composite` | Nothing. It asked for a second index where one already narrows the query |
  | `loop/chained-array-methods` | Nothing. Its condition could never be true, so it never reported anything |

- **`payload/large-return` and `payload/unbounded-graphql` are off by default.** The first had 11 of 30 findings real.
  The second had none to score. Name the category, or use `--experimental`, to run them.
- **A missing row limit is reported only for tables that grow with use**, by their name: messages, orders, logs. With
  `--category payload` you still get all of them.
- **N+1 queries are left out of a default scan** in migrations, seeds and scripts, in loops over a list written out in the
  code, and where a round waits for a request or already asks for a block of rows. `--category n1` has them.
- **`redos/regex-user-input` no longer reports the slow kind by default**: a regex that needs more than 2,000 characters of request data
  to hang. Name the category to see them.
- **Blocking calls that no request handler leads to are left out** of a default scan. Name the category, or use
  `--experimental`, to see them.
- **The GitHub Action** runs the default rules, so it no longer comments on loops, DOM or caching. No rule in
  those categories was `critical` except `dom/innerhtml-user-input`, which failed a build by default.

### Added

- `bundle/whole-library`: all of lodash, validator, crypto-js, the default export of lodash-es, or every
  CodeMirror language of `@uiw/codemirror-extensions-langs` is sent to the browser, and only a few parts
  are used. One finding per library and application. It follows imports from the code that runs in a
  browser, and leaves out what a build plugin or Next.js rewrites by itself. On 969 repositories kept
  apart for scoring, 17 of its 28 findings were real.
- `bundle/icon-set-by-name` (experimental): a whole icon set is sent because icons are looked up by name,
  as in `Icons[name]`. Runs with `--category bundle`. 1 of 3 real.
- `loop/array-scan-in-loop` (experimental): a list searched from the start for every item of another
  (`find`, `filter`, `some`, `includes`, `indexOf`, or an inner loop that only looks for a
  match).
- `loop/accumulator-copy` (experimental): everything built so far copied again for every item
  (`{ ...acc, [id]: x }`, `[...acc, x]`, `acc.concat(x)`).
- Both report only where the file shows that the lists grow, such as rows from a database.
  On 25 applications kept apart for scoring they made 51 findings, and 24 were real (47%).
- `dom/innerhtml-append-in-loop` (experimental): `x.innerHTML += ...` on the same element on every pass of a
  loop, `forEach` included. 2 findings in 1,057 repositories kept apart, 0 real.
- `caching/repeated-query` (experimental): the same database read or `GET` request twice in one run of a
  function, with nothing in between that changes the answer. 2 of 13 real on 52 applications kept apart.
  Nine of the others were tests, which it now recognises. That has not been scored again.
- `--experimental` runs every experimental rule.

### Changed

- `n1/query-in-loop`: on 46 applications kept apart, 42 of 80 sampled findings of a default scan were worth changing.
  That is just over the bar. `raw()` as a piece of a query, MongoDB bulk operations, IndexedDB and `model.get('field')` are not reported
  as queries any more.
- `payload/*`, on 52 applications kept apart: `unbounded-query` 22 of 40, `api-response` 19 of 30, `deep-include` 26 of 30,
  `select-star` 18 of 30. After the scoring three causes of false findings were fixed, and that has not been scored
  again: Drizzle's `.get()`, `regex.exec()`, and integration tests.
- `index/missing-filter-index` reports a query only if no index can narrow it, and is `medium`. It used to report every
  column in a `where` that had no index, next to a primary key too. One finding per missing index. On 52
  applications kept apart for scoring 52 of its 67 findings were real.
- `index/missing-sort-index` is experimental, and reports only the first rows of a sorted table. 0 of 2 real.
- `memory/*`: on 52 applications kept apart, 26 of 29 findings were leaks, 19 of them in one application.
- `redos/*`: on the same 52, 31 of 55 sampled findings of `dangerous-pattern` hang for a second and can get a text that does it.
  For `regex-user-input` it was 0 of 5: four match an address or a header, and Node refuses more than 16 KB of those. The rule now
  knows that limit, and no longer takes a loop with a maximum, such as `{8,100}`, for one that keeps growing. Build tools and
  copies of jQuery plugins are skipped.
- `index/missing-fk-index`: on the same 52, 44 of 60 sampled findings were real. A model that is in several schemas is now reported
  once, and a key of two columns is left alone if an index leads with the one that holds the parent's generated id.
- `blocking-io/*`: on 74 applications kept apart, 54 of 70 sampled findings of a default scan were real.
  `randomBytes` is `low` everywhere, because it takes a microsecond or two.
- `loop/sequential-await`, `loop/nested-loops`, `loop/nested-array-methods`,
  `loop/regex-in-loop` and `loop/json-parse-in-loop` are `low`, and say when there is
  nothing to change. `sequential-await` no longer advises `Promise.all` without a limit.
- Loop rules leave out tests, scripts, examples, migrations and minified files.

### Fixed

- **`--solutions` for N+1 queries was wrong, and is rewritten.** It put a call to a `batchQuery` that does not exist
  before the loop, left the query inside, and said that the loop used cached data. Of 1,125 findings in 51
  applications 744 got such code, and 231 of those were not even valid syntax. Now a loop is rewritten only if the
  batched form can be read from it, and nothing else in the loop is waited for, because a row loaded before the loop could be
  out of date by then. That leaves 2 of 2,815 findings in 103 applications. The others get a note (`n1-refactor`) that says what
  to batch, and why there is no code. The solution types `batch-query-before-loop`, `prisma-include`, `sequelize-include` and
  `memoization` are gone.
- `--solutions` for row limits no longer guesses the library from a method name. It added `.limit(100)` to methods of a
  project's own classes, and MikroORM's option to a TypeORM call. 181 of 1,655 suggestions are gone, a few of them right.
  The limit goes before options that are not written out at the query (`...pagination`), so that a limit in them still counts.
- `--solutions` for indexes advises `prisma db push` for MongoDB, which has no migrations.
- `--solutions` for blocking calls: nothing for an object of the project that has a method of Node's name, where the
  new code would have waited forever, and nothing for `randomBytes`, which is faster than its async form. In TypeScript
  the promise has a type.
- `index/missing-fk-index` reads a Prisma schema that is split over several files, and no longer reports foreign
  keys on MySQL, where the database adds the index, unless `relationMode = "prisma"` is set.
- Files with `accessor` fields (Lit) or Flow types are read. They were skipped without a
  word, by every rule: 762 files in the 71 repositories of the Loops story.
- A scan no longer takes minutes on a generated file of a few megabytes. The old caching rule walked the
  whole function again for every call in it.

## [1.8.0] - 2026-12-30

The ReDoS rules were rebuilt against every regex in the 313 repositories of the
ReDoS study (Study 10's corpus), each tested in V8.

### Upgrading

- **`redos/*` findings change almost completely.** In 1.7.0 about a third of the
  regexes `redos/dangerous-pattern` reported could be made to hang. Now nearly all can.
- **Severities.** `dangerous-pattern` is `high` or `medium`, no longer `critical`.
  `regex-user-input` is `critical` only for an exponential regex on request data.
- **`redos/regex-user-input` no longer reports safe regexes.** It used to report any
  regex near a name such as `data` or `input`.
- **The GitHub Action fails on fewer ReDoS findings by default**, since it fails on
  `critical`. Set `fail-on: high` to stop on any exponential regex.

### Changed

- `redos/dangerous-pattern` works out whether a pattern backtracks out of control and
  proves it by counting steps, instead of matching shapes in its text. Tests, scripts,
  configuration, docs and minified files are left out.
- **Resource findings say what to check first** (`--category resource`): who closes the
  handle, and whether the code runs more than once. They used to say "wrap in
  try/finally" for every finding, and closing a handle someone else owns breaks it.

### Added

- `--solutions` covers resource leaks with that note, marked high risk, with no code.
- `--solutions` rewrites a regex that hangs, such as `/^[a-z0-9]+(-*[a-z0-9]+)*$/` to
  `/^[a-z0-9]+(-+[a-z0-9]+)*$/`. It is offered only if the new one no longer hangs on
  short input, accepts the same strings (proved, except with lookarounds and
  backreferences) and gives the same matches and groups on thousands of texts. Otherwise
  the finding gets a note without code.

## [1.7.0] - 2026-12-29

The memory rules were recalibrated against the repositories of the Memory Leaks
study (Study 03's corpus, rescanned at the same commits). About 8% of what they
reported in product code was a leak.

### Upgrading

- **Far fewer `memory/*` findings.** On the study's corpus 1.6.0 reports 24,347 and
  this version 108, of which 87 are real leaks when read by hand. A baseline made
  with an older version will show most memory findings as fixed.
- **`missing-effect-cleanup` is `high`** (was `critical`) and
  `missing-observer-disconnect` is `high` (was `medium`).

### Changed

- A listener, interval, subscription or observer is reported only when something
  that outlives the component holds it, it is made repeatedly, and no removal in
  the file can remove it. No longer reported: one-shot `setTimeout`, a component's
  own elements, module-level and app-root code, code behind an install-once flag,
  tests, examples, docs and minified files.
- `missing-subscription` covers Angular components, by the type of the service.
- Findings point at the registration, not at the `useEffect` or class around it.

### Added

- `missing-event-removal` finds removals that cannot work: a different function, a
  second `.bind()`, a different capture flag.
- `missing-timer-cleanup` finds intervals cleared by a handler but not at unmount.
- **Solutions for memory leaks** (`--solutions`). Of the 108 findings on the study's
  corpus, 59 get a rewrite to paste over the effect, method or statement; it is
  offered only if the edited file parses and the finding is gone. The other 49 get a
  note that says what to change, marked high risk, with no code.
- `DiagnosticIssue.codeAfter`: `codeBefore` rewritten, where the rule knows the fix.

## [1.6.0] - 2026-12-27

The resource rules were recalibrated against the 359 repositories of the
Resource Leaks study (Study 06's corpus, rescanned at the same commits), and
are now **experimental and off by default**. Checked by hand, almost nothing
they reported was a leak: 2 real leaks in 122 findings at their strictest.

### Upgrading

- **`resource/*` findings disappear from a default scan.** The three rules
  (`unclosed-connection`, `unclosed-stream`, `unclosed-file-handle`) run only
  when asked for: `--category resource` on the CLI, their ids in `rules`, or
  `includeExperimental: true` in `ScanOptions`. The GitHub Action no longer
  reports them.
- **Their severity is `low`** (was `high`), so a `fail-on: high` gate never
  fails on them even when they run.
- On the study's corpus, 1.5.1 reported 2,419 resource findings; with the
  category named, this version reports 117.

### Added

- `RuleDefinition.experimental` and `ScanOptions.includeExperimental`: an
  experimental rule runs only when its category or id is named, or when
  `includeExperimental` is set.

### Changed

- The resource rules skip code that does not run in a product: tests, specs,
  examples, samples, benchmarks, demos, docs, `scripts/`, `bin/`, top-level
  `tools/`, `etc/` and `dev/`, vendored files and minified bundles.
- They skip module-level calls (acquired once per process), react-redux's
  `connect()` and `x.getConnection().query(...)` used on the spot.
- They skip a handle whose ownership leaves the function: returned,
  resolved, pushed into a pool, piped, given to `pipeline()`, set as a
  response body, or stored on an owner that closes it; and `this.connect()`.
- They report a connection or stream only when the code holds it: kept in a
  local or a member, or `x.connect()` on an `x` made with `new` in the same
  function.

### Fixed

- The close check now counts a bare `closeSync(fd)` (an imported function), not
  only `fs.closeSync(fd)`.

## [1.5.1] - 2026-10-20

### Fixed

- blocking-io reachability now follows a `require` wrapped in a TypeScript
  cast, `require('./x') as typeof import('./x')`, and parenthesised or
  non-null-asserted requires. Next.js loads its crypto helpers this way, so
  `decryptWithSecret`'s `pbkdf2Sync` (run on every request in Preview Mode)
  was reported at medium with "no caller found". It is now high, reached
  from `tryGetPreviewData` one call up.

## [1.5.0] - 2026-10-20

The blocking-io rules were recalibrated against the 237 repositories of the
Blocking I/O study (Study 02's corpus, rescanned at the same commits) and
extended. They report about half as many findings. They rank findings by
whether a request handler reaches the call, and suggest the async rewrite, or
the refactor, that fixes each one.

### Upgrading

- **Blocking-io findings change a great deal from 1.4.x.** On the study's
  corpus, 1.4.1 reported 16,103 blocking-io findings, an estimated 3.7% of
  them real once test directories are left out. 1.5.0 reports 6,001.
- **Severity has a new meaning.** High and critical now mean that a request
  handler runs the call, directly or within two calls. Everything else is low,
  even in a file that imports a server module.
  - A `fail-on: high` gate can start failing where a handler reaches a sync
    call through a helper.
  - It can stop failing where 1.4.x flagged sync calls outside any handler.
- **`sync-database-operation` no longer matches `runSync`, `getSync` or
  `allSync`.** isolated-vm's calls moved to their own rule.
- **The walker skips test directories.** Whole-repository scans count fewer
  files and findings for projects that keep tests in `test/` or `tests/`.

Take a new baseline after upgrading, or `compare` will show findings appearing
and disappearing that have nothing to do with your code.

### Added

- `blocking-io/sync-zlib-operation`: the nine zlib `*Sync` methods
  (`gzipSync`, `inflateSync`, `brotliCompressSync`, ...).
- `blocking-io/sync-isolate-execution`: isolated-vm's synchronous API
  (`runSync`, `applySync`, `evalSync`, ...), only in files that import
  isolated-vm. These calls used to be counted as database operations.
- `randomFillSync` is reported with the other synchronous crypto calls.
- `.cjs` files are scanned by the blocking-io rules. A `.cjs` file that no
  active rule reads is not collected, so file counts and scores of other
  scans do not change.
- A blocking I/O solution generator. It applies only when the call's function
  is already async, so the `await` is legal. It rewrites:
  - fs calls to `fs.promises`;
  - crypto and zlib calls to their callback form wrapped in a promise;
  - isolated-vm calls to their async twins.

  It makes no suggestion for fd-based fs calls, child processes or database
  calls, where the async form is not a drop-in.
- Where a call cannot be awaited, the blocking-io recommendation is a
  refactor note labelled `Refactor, not a drop-in fix:`:
  - in a sync handler: make the handler async;
  - in a sync function: make it async, and await it at the callers the scan
    can see (it names them);
  - in a sync callback: restructure it as a `for...of` in an async function;
  - at module level: usually startup and fine as it is.

  The generator returns this note as a `blocking-io-refactor` solution with
  high risk and no code.

### Changed

- Scans now also skip directories named `test`, `tests`, `fixtures`,
  `__fixtures__`, `cypress` and `integration-tests`, alongside `__tests__`,
  `__mocks__` and `e2e`. Many projects keep tests in `test/` or `tests/`
  without `.test.` in the file name, so they were scanned as production code:
  across the 237 repositories of the Blocking I/O study, 5,242 of 16,103
  blocking-io findings (32.6%) were in these directories. Counts and scores on
  a whole-repository scan will drop for projects laid out this way. A target
  that is itself one of these directories is still scanned. Measured against
  the published N+1, Missing Index and Large Payloads studies, no published
  figure changes (`empirical-study/stories/04-blocking-io/scripts/walker-impact.js`).
- blocking-io rules no longer report code in scripts, CLI entry points
  (`bin/`), examples and demos, benchmarks, codemods, migrations and seeds,
  build configuration (`*.config.*`, `Makefile.js`, `gulpfile.js`), bundled
  tools (`compiled/`, `.yarn/`, yarn releases, minified files) and test
  helpers the walker does not skip. `tools/`, `tasks/` and `docs/` count only
  at a repository or package root. On the Blocking I/O study's 237
  repositories this removes 4,902 of 10,861 findings (4,762 by path, 140 in
  minified bundles), and none of the 40 locations labelled as blocking a
  serving process.
- `blocking-io/sync-database-operation` reports only `querySync`,
  `executeSync` and `prepareSync`. `runSync`, `getSync` and `allSync` matched
  unrelated methods of the same name (an ORM's hook runner, config getters,
  async API clients, isolated-vm script calls); 35 of the 36 such findings in
  the study were not database calls, and those 35 are gone.
- blocking-io severity now follows request-handler context only. A call in a
  request handler is high (critical in a loop); elsewhere it is low, whether
  or not the file imports a server module, which did not separate real
  problems from noise. Key derivation (`pbkdf2Sync`, `scryptSync`, ...) never
  goes below medium; `randomBytes` in a handler is medium; a synchronous child
  process outside a handler is low.
- blocking-io's request-handler check now recognises arrow functions and
  class or object methods that take `(req, res)`, not only `function`
  declarations and expressions.
- blocking-io findings are raised to handler severity when a handler calls
  their function within two levels, in the same file or through an imported
  binding (including `x = new Imported()` instances). Handlers now include:
  - callbacks registered on `app`/`router`, under a URL path, with
    `createServer` or with `ipcMain`, whether inline or by name;
  - `(request, reply)` and `(request, response)` functions;
  - Next.js `pages/api` default exports and App Router route handlers;
  - controller methods taking `ctx` under `controllers/`.

  The description names the handler and how far up it is. On the Blocking I/O
  study's corpus, 30 of the 40 labelled true positives are now above low
  severity (14 before), and 258 of 5,924 findings are.

## [1.4.1] - 2026-10-06

GitHub Action fixes. The engine and CLI are unchanged; they are republished at
1.4.1 so all three packages keep one version.

### Fixed

- GitHub Action: the bundled `action-dist` was built before the four new
  payload rules landed, so the action ran 35 of the 39 rules. Rebuilt; CI now
  fails if the committed bundle does not match a fresh build.
- GitHub Action: `github-token` is now a declared input defaulting to
  `${{ github.token }}`. Without it, workflows that did not pass a token got no
  PR comment and the fail check covered the whole repository instead of the
  PR's changed files.
- GitHub Action: with `path:` set to a subdirectory, PR scoping compared
  scan-relative issue paths with repo-root PR paths, so every finding was
  filtered out and PRs passed.
- GitHub Action: the PR's changed files are now paginated. Only the first 100
  were read, so findings in later files were ignored.
- GitHub Action: a failed PR comment (read-only token on a fork PR) is now a
  warning instead of failing the check.
- GitHub Action: re-runs update the action's PR comment instead of adding a
  new one each push.
- GitHub Action: invalid `severity` or `fail-on` values and a missing `path`
  now fail with a clear error instead of passing silently.
- GitHub Action: the baseline is looked up at the repo root (where
  `code-evolution-lab scan` writes it) before `<path>/.codeevolution/`; a
  corrupt baseline is a warning; `new-issues` and `resolved-issues` default to
  `0` when there is no baseline.
- GitHub Action: runs on `node24` (Node 20 was removed from GitHub runners on
  2026-09-23).
- Release: the `v1` tag is moved to each new `v1.x.y` release automatically.

## [1.4.0] - 2026-10-02

The payload rules were recalibrated against the 300 repositories Study 09
scanned and extended to cover every large-payload pattern. Index and payload
findings now come with a suggested fix that removes them.

### Upgrading

Payload findings change a great deal from 1.3.x. On Study 09's corpus,
1.3.0's two payload rules reported about 3,500 findings, an estimated 9% of
them real. Recalibrated, the same two rules report 923, about 53% real;
query-builder support and four new payload rules then add their own. A baseline taken with 1.3.x will show payload findings appearing
and disappearing on `compare` that have nothing to do with your code. Take a
new baseline after upgrading.

### Added

- `payload/api-response`: an unbounded query whose rows a route handler sends
  to the client (`res.json`, `reply.send`, `c.json`, `ctx.body`,
  `NextResponse.json`, a Nest controller method, a tRPC procedure). It is
  traced across files: when a route returns what a service returns, which a
  repository method in another file returns, the finding sits on the query and
  names the endpoint that sends it.
- `payload/unbounded-graphql`: the same for GraphQL resolvers (resolver maps,
  Nest `@Query`/`@ResolveField`, type-graphql `@FieldResolver`, graphql-js /
  Pothos / Nexus field configs, one-resolver-per-file `resolvers/<Type>/`
  layouts).
- `payload/deep-include`: an ORM query that loads relations three or more
  levels deep. Depth is counted in relations for Prisma, Drizzle, Sequelize,
  TypeORM, MikroORM, Mongoose and Objection, not in nested objects. When the
  project's `schema.prisma` is scanned, a Prisma tree whose relations are all
  to-one is not reported.
- `payload/select-star`: a `SELECT *` string that reaches a database call
  (`query`, `raw`, `execute`, `$queryRawUnsafe`, a `sql` tagged template, or a
  `const` passed to one). `EXISTS (SELECT *)`, `INSERT ... SELECT *` and
  `SELECT *` over a subquery or a function are not reported.
- Query builders in the row-limit rules: knex chains (including a mutable
  builder limited later through its variable), TypeORM's `createQueryBuilder`
  and Kysely's `selectFrom`.
- A solution generator for missing indexes: the finding's own model block from
  `schema.prisma` with the `@@index` line added, or nothing when the model,
  field or existing index does not line up.
- A solution generator for the four row-limit payload rules: the query with a
  row limit in the form its library takes (`take`, `limit`, `.limit()`,
  `.take()`). Applied to every row-limit finding on Study 09's corpus, it gave
  a suggestion for 1,092 of 1,198, and every one removed its finding on a
  rescan. It returns nothing where the library cannot be told from the code.
  The explanation says plainly that a fixed limit is a cap, not pagination.
  `--solutions` picks both generators up with no change on your side.
- `finalize(issues)` hook on `RuleDefinition`, run once after every file has
  been scanned, for rules that need to see the whole project.
- Payload findings carry the query as written in `codeBefore`.

### Changed

- `payload/unbounded-query` and `payload/large-return` now use the same
  database-call heuristics as the N+1 rules: a method named `find` is not a
  query on its own. Queries bounded by a unique key or a list of ids, a
  `.limit()` / `.first()` later in the chain, or a count are not reported.
- A query with a row limit but no field selection is no longer reported. What
  makes a payload large is the number of rows.
- A query is reported once: a returned query is `large-return` (or
  `api-response`, or `unbounded-graphql`), not also `unbounded-query`.
- Payload rules skip code that never serves a request: test and e2e
  directories (including hyphenated ones such as `e2e-tests/` and
  `test-utils/`), migrations, seeds, scripts, examples, and minified bundles.

## [1.3.0] - 2026-09-21

`@code-evolution/core-engine` is now published on its own, the index rules
have been rewritten, and the CLI can suggest rewrites.

### Upgrading

The index rules report different findings from 1.2.x — most of the old
ones were wrong, and some genuine ones were missed. A baseline taken with
1.2.x will show index findings appearing and disappearing on `compare` that
have nothing to do with your code. Take a new baseline after upgrading.

### Added

- `@code-evolution/core-engine` as a standalone package, for using the
  detection engine without the CLI. It exports `parseSchema` and
  `foreignKeyCoverage` for Prisma schema analysis on its own.
- `--solutions` on `analyze`, generating a suggested rewrite for each finding
  and writing it into `results.json`. The solution generation layer moved into
  the core engine from the backend, so the CLI and the API now produce the same
  suggestions from the same code.
- `DiagnosticIssue.codeBefore` — the whole problematic construct (the loop
  body, the effect) rather than only the reported line. Solution generators
  transform this, so the suggestion comes back carrying your own variable
  names.
- `results.json` now carries a `metrics` object: denominators from the rules
  that ran, such as `index.foreignKeys` and `index.querySitesExamined`. A
  finding count on its own cannot say how common something is — one unindexed
  foreign key reads differently against three than against three hundred.
- Optional `reset()` and `metrics()` hooks on `RuleDefinition`, for rules that
  accumulate state across files.

### Changed

- **The index rules were rewritten.** On a real Prisma project they produced 31
  findings of which roughly 26 were wrong, and missed the one foreign key that
  genuinely had no index. Four causes, all now handled:

  - `@@unique` was never parsed. The line matcher required a word character
    where `@` sits, so a composite unique — which Postgres implements as a real
    index — was invisible, and every query it served was reported as unindexed.
  - Composite indexes marked every column as independently indexed.
    `@@index([projectId, createdAt])` cannot serve `WHERE createdAt = x`; only
    a leading column is usable alone. Index coverage is now modelled as ordered
    column lists, and a multi-field filter is checked as a set before its
    fields are checked individually.
  - Foreign keys were guessed from the field name (`/Id$/` plus a String or Int
    type) rather than read from `@relation(fields: [...])`, which is the
    declaration. A `BigInt` foreign key was therefore invisible — that was the
    missed one.
  - Query call sites were matched with a line regex over a ten-line window.
    `where:\s*\{([^}]+)\}` stops at the first `}`, so operators like `in`,
    `gte` and `lt` leaked into the field list, Prisma's compound-key selector
    `projectId_email` was read as a column, and a window starting at one query
    picked up the `where` of the next — reporting one model's fields against
    another model's name. Query analysis is now AST-based.

- `index/missing-sort-index` moved from the schema to the query rules. It used
  to report every field named `createdAt` or `updatedAt` on the theory that
  they are "commonly used in orderBy", having looked at no query at all. It now
  reports only where an `orderBy` actually appears in code.

- `index/missing-fk-index` no longer reports foreign keys on models marked
  `@@ignore`. Prisma leaves those out of its own model list — they are
  typically introspected tables Prisma Client cannot use — so their foreign
  keys were never Prisma's to index, and reporting them was noise.

- Five code paths in the solution generators that always reported success were
  fixed or dropped rather than ported as they were. Three were in the
  transformer: `transformLoopQueryToBatch` and `transformMemoize` prepended a
  comment header to unchanged code, and `transformBatchMethodCalls` emitted
  code referencing a variable it never declared. Two more were in the N+1
  generator's own include strategies, which fell back to a literal `'Model'`
  when no model name could be found and produced a template about a fictional
  `Model.findAll({ include: [] })` with the reader's code pasted into a comment
  block underneath. Scanning outline gave 25 of its 27 findings one of those.
  Both strategies now require real names — a Prisma model with at least one
  relation, or two Sequelize models — and return nothing otherwise.
- The N+1 generator no longer falls back to emitting a pattern-analysis
  comment block when no transformation applies. It returns nothing instead.
  Findings with no applicable rewrite now carry no `solutions` key at all; on
  outline that is 4 of 27.

### Fixed

- `--json` was not usable from a pipe. A `Scanning:` line was printed to
  stdout ahead of the report, so anything parsing the output failed; and the
  report itself was only printed when output files were written, so
  `--json --no-files` printed nothing. stdout now carries the report and
  nothing else. A scan with critical findings also sets the exit code rather
  than calling `process.exit()`, which could cut off a large report before it
  finished writing to the pipe.
- `results.json` reported `"version": "1.0.0"` whatever version produced it.
  The version was a literal in the engine that had not been touched since
  1.0.0, so no result from 1.2.x could say which rules it came from. It is now
  read from the package.
- The index rules depended on `schema.prisma` being scanned before the files
  that query it, which was decided by directory order. On a project laid out
  with `src/` ahead of `prisma/`, every query-level index rule silently found
  nothing — no error, no warning, zero findings. Schema files are now sorted
  first, and rules can declare a `reset` hook so accumulated state cannot leak
  between scans of different projects.
- The Prisma schema parser now agrees with Prisma's own on every one of 2,961
  public schemas and all 90,029 of their foreign keys — same models, same
  foreign keys, same index coverage — checked by running both over a corpus
  collected from GitHub. The cross-check found six shapes the parser
  misread, all valid Prisma:
  - `@@index(field)` without brackets was ignored, so the field was reported
    as unindexed.
  - Fields at column 0, with no indentation, were not read at all.
  - A commented-out `// @@index([field])` was read as a real index, hiding an
    unindexed foreign key.
  - Models inside a `/* */` block comment were read as live.
  - `}model Next {` on one line lost the second model entirely.
  - `fields : [x]`, with a space before the colon, was not recognised as a
    foreign key.

  Three of those dropped foreign keys silently rather than misreporting
  them, which is why no amount of spot-checking findings would have caught
  them: a key that is never counted never appears in the output to be checked.

### Note

The two include strategies passed every unit test before the fix. They were
only caught by running the scanner against a real repository and asking why
one strategy fired 25 times out of 27. The index rules were the same story at
larger scale. Unit tests check the paths you thought of; a corpus scan checks
the ones you didn't.

## [1.2.1] - 2026-09-20

Rule calibration. Every change here came from running the scanner against its
own source: 62 findings and a score of 0 on 21 files, most of them wrong.

### Changed

- **`payload/unbounded-query` and `payload/large-return`** no longer match on
  method name alone. The rule matched `find`, `findAll` and `findMany` with
  nothing to corroborate them, so `Array.prototype.find` and `Map` lookups were
  reported as unbounded database queries. Both rules now go through the shared
  database-call heuristics: distinctive ORM method names count on their own,
  ambiguous ones need an ORM import, a query-builder chain, a database handle
  or a data-access receiver. Single-record finders (`findUnique`) are no longer
  reported at all — they are database calls, but a payload rule is about rows
  coming back.
- **`loop/regex-in-loop`** was reporting every regex in a loop as `high` with
  the description "Regex is recompiled on every iteration". That is not what
  happens: V8 caches the compiled pattern per literal site, which is why the
  measured cost is 1.03x. Regex literals and `new RegExp()` with a fixed
  pattern are now `low`; `new RegExp()` with a pattern computed from loop data
  is `medium`, because that one genuinely recompiles and cannot be hoisted. The
  reported measurement no longer cites a CPython number in a JavaScript tool.
- **`redos/dangerous-pattern`** scored regex *complexity* — two points per
  quantifier, two per group, three per alternation branch, report above ten.
  That measures length, not backtracking: a flat anchored alternation like
  `/^(chunk|batch|partition)$/` scored 17 and was reported as a ReDoS
  vulnerability despite matching in linear time. The rule now reports only the
  three structures that actually backtrack — a nested quantifier, two unbounded
  quantifiers over the same character class, or alternation inside a quantified
  group. `str.split(',')` and `str.replace('a', 'b')` are no longer treated as
  regex operations.
- **`blocking-io/sync-file-operation`** had its severity ladder inverted: being
  inside a loop outranked being inside a request handler, so a CLI walking a
  directory tree with `statSync` scored `critical`. Handler context now
  dominates, and findings in a file with no sign of belonging to a server (no
  server framework import, no `(req, res)` handler) are reported at `low` with
  low confidence — synchronous fs is usually the right call in a CLI or build
  script.
- **`blocking-io/sync-crypto-operation`** no longer reports `createHash` or
  `createHmac`. Constructing a hash object does no work. `randomBytes` is now
  `low` and is skipped entirely when called with a callback; the key-derivation
  functions remain the ones worth flagging.

### Added

- `rules/db-call-heuristics.ts` — the shared "is this actually a database call"
  logic, extracted so the N+1 and payload rules cannot drift apart. Adding a
  rule that identifies database calls by method name means using this module.
- A warning when a scan matches zero files. Previously that case printed
  "No issues found" and a score of 100, which is indistinguishable from a clean
  codebase and is what a mistyped path or a `dist`-only package looks like.

## [1.2.0] - 2026-09-20

The N+1 query detector from the [empirical
study](https://stackinsight.dev/blog/n-plus-1-query-detection-story) replaces
the original implementation, and the confidence score becomes usable on real
codebases.

### Changed

- **BREAKING:** `calculateScore(issues)` is now
  `calculateScore(issues, filesScanned)`. The score is penalty *density* rather
  than an absolute penalty, which saturated at zero after roughly twenty-five
  high-severity findings. Every non-trivial project scored 0, and because both
  sides of a baseline comparison clamped to 0, `compare` could never detect
  improvement — its CI guard never fired. Delete any `baseline.json` written by
  an earlier version; the stored scores are not comparable.
- **`n1/query-in-loop`** is the detector from the study, replacing one that
  matched any of a flat list of method names inside any loop. That version had
  a 60.3% false-positive rate on three repositories and 88.6% across twenty
  more, and could not see write-side N+1s at all because its method list held
  only readers. Seven rounds of corpus work produced: distinctive and ambiguous
  method names, hard vetoes for `Map.get()` / `Array.find(cb)` / `Promise.all`,
  innermost-loop attribution, and skips for retry loops, pagination loops,
  pre-chunked batches, bulk flushes and fallback chains. Re-scanning outline,
  cal.com and immich reproduces the published counts exactly: 27, 7 and 8
  findings with identical line numbers.
- **`loop/nested-loops`** reported any loop inside another loop as `high`.
  Walking a tree — `for (const child of node.children)` inside
  `for (const node of nodes)` — is linear in the total number of elements, not
  quadratic, and it is how most recursive structures get traversed. The rule
  now reports only a cross product: an inner loop whose collection does not
  derive from the outer loop variable. Severity is `medium` at depth 2 and
  `high` at depth 3 or more.
- Test and spec files are excluded from scans by default, along with
  `__tests__`, `__mocks__` and `e2e` directories. A deliberate anti-pattern in
  a fixture is not a finding, and counting test files skews the score against
  well-tested codebases.

### Added

- `analyze`, `scan` and `compare` accept multiple directories, for a scope made
  of sibling directories such as `server/{routes,commands,queues}`. Reported
  paths stay relative to the current directory so they read the same as a
  single-directory scan.
- Glob patterns are rejected with an explanation instead of being silently
  swallowed by the argument parser and scanning the current directory instead.
- A warning when the scan path is inside `node_modules`. The walker skips
  `node_modules` as a child directory, but that does nothing when the scan
  *starts* inside one.
- A warning when `compare` runs against a different path than the one the
  baseline was taken from, which otherwise produces a meaningless diff.

### Fixed

- `@code-evolution/replay` was pinned to `1.0.0` in the CLI's dependencies
  while the workspace had moved to `1.2.0`, so npm treated it as an external
  package and failed to resolve it from the registry.

[Unreleased]: https://github.com/liangk/code-evolution-lab/compare/v1.4.0...HEAD
[1.4.0]: https://github.com/liangk/code-evolution-lab/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/liangk/code-evolution-lab/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/liangk/code-evolution-lab/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/liangk/code-evolution-lab/compare/v1.1.0...v1.2.0
