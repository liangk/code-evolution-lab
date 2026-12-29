# Code Evolution Lab — packages

The npm-distributed half of the project. Most users reach the tool through
`code-evolution-lab` on npm; the backends serve the API and a small number of
direct users.

```
core-engine/    detection rules, solution generators, scoring  — published as @code-evolution/core-engine
cli/            the code-evolution-lab command                 — published as code-evolution-lab
replay/         benchmark suites from the empirical studies    — not published, bundled into the CLI
github-action/  CI wrapper
```

## core-engine is the source of truth for detection

**All detector and solution work goes into `core-engine/src/` and nowhere
else.** The two backends — `code-evolution-lab/backend` and
`code-evolution-lab-private/backend` — are frozen for rule changes. They keep
serving the API from their own copies until core-engine has all eleven
detectors and all eleven solution generators, and only then get switched over
in one pass.

This is deliberate, and the alternative was tried. The same detection logic
lived in three places — both backends and core-engine — and it drifted
silently. A fix would land in one copy and not the others, with nothing failing
to signal it. The divergence was per-file rather than per-repo, so neither
backend was simply "the newer one":

- the N+1 detector was newer in the public backend, because that is what ran
  the published study
- `inefficient-loop-solution-generator.ts` was 44 KB in private and 10 KB in
  public
- the private backend had all eleven solution generators; the public one had
  four

Until the switch-over, the backends run uncalibrated rules. That is a known,
accepted cost: the API has few users, and merging three ways later costs more
than the backends being behind now.

### What this means in practice

- A rule fix, a new veto, a severity change, a new detector: `core-engine/src/rules/`
- A solution generator: `core-engine/src/solutions/`
- Shared heuristics used by more than one rule: `core-engine/src/rules/shared/`
  or a named module like `rules/db-call-heuristics.ts`
- Do **not** port the change back to either backend. Let them sit.

## Adding or calibrating a detector

The N+1 detector took seven rounds to get from a 60.3% false-positive rate to
0.5%. What made it work, in order:

1. **Self-scan first.** Run the detector against real code you know — this
   repository, your own projects — before running any corpus. Scanning
   `core-engine/src` produced 62 findings on 21 files and caught four broken
   rules in an afternoon. Every one of them had passed its unit tests.
2. **Reduce each false positive to a test case.** One entry in
   `__tests__/<category>-rules.test.ts`, with a `source` field naming the
   repository and file it came from. That file becomes the record of why each
   veto exists, and it is what lets you rewrite the rule later without fear.
3. **Only then run the corpus.**

### The principle behind every fix so far

> An ambiguous signal needs corroboration before it is reported.

A method name, a regex's length, a function's name — none of these are
evidence on their own. Four rules were wrong in exactly this way:

| Rule | Reported on | Now requires |
|---|---|---|
| `n1/query-in-loop` | any method named `find`, `get`, `query` | an ORM import, a query-builder chain, a database handle, or a data-access receiver |
| `payload/unbounded-query` | same, independently | the same shared heuristics |
| `redos/dangerous-pattern` | a high complexity score | a structure that actually backtracks |
| `blocking-io/sync-file-operation` | the method name `statSync` | context — is there an event loop to block? |

Solution generators have their own version of this failure. Five code paths
reported `success: true` while producing nothing usable: comment headers
prepended to unchanged code, code referencing undeclared variables, templates
about a fictional `Model.findAll()`. **A generator that cannot produce a real
rewrite must return nothing.** Saying nothing is a valid answer; a suggestion
that cannot be applied is worse than silence.

## Denominators

A rule can declare a `metrics()` hook returning namespaced counters, which the
engine collects after each scan into `results.json` under `metrics`. This is
not optional detail for an application report: a finding count alone cannot
answer "how common is this?", and prevalence is the question those reports
exist to answer. One unindexed foreign key reads very differently against
three than against three hundred.

```json
"metrics": {
  "index.models": 8,
  "index.explicitIndexes": 8,
  "index.foreignKeys": 8,
  "index.foreignKeysIndexed": 7,
  "index.querySitesExamined": 56
}
```

Two conventions worth keeping:

**Derive the counter from the same data the rule reports from, not from a
tally kept alongside it.** The foreign-key figures above are computed by
walking the parsed models at the end of the scan, so "examined minus indexed"
and "findings reported" cannot disagree. A separate counter drifts the first
time someone changes the detection logic and forgets it.

**Count what the author chose, not what the framework created.**
`index.explicitIndexes` counts `@@index` and nothing else. Primary keys and
unique constraints also create real indexes and coverage checks must honour
them — but including them in the metric would report eight indexes for a
schema where nobody added one, because eight models have eight primary keys.
A denominator that flatters the subject is not a denominator.

## Cross-file rules

The engine scans one file at a time. A rule whose finding needs more than one
file keeps state across the scan — `reset()` clears it at the start — and can
declare `finalize(issues)`, which runs once after every file, receives every
issue its rule family reported, and returns the issues that replace them.

`payload/api-response` is the first user: a route in one file sends what a
repository method in another file returns, and only after both have been seen
can they be connected. Two conventions:

- **Make the cross-file finding from per-file findings, don't add a second
  one.** finalize() converts the repository's `large-return` into an
  `api-response` that names the endpoint; the query is still counted once.
- **Link cautiously.** A name defined more than once links only when the call
  names one class; otherwise it does not link. A missed endpoint is a false
  negative; a wrong link blames the wrong code.

The engine keeps a finalize family's issues until the hook has run, even rule
ids a `--rules` filter excluded, and re-identifies every issue the hook returns.

## Build order

`cli` resolves core-engine's types from `core-engine/dist`, so a change to
`core-engine/src` is invisible to the CLI until core-engine is built.
`tsc --noEmit` does not emit, which is the most common way to waste ten
minutes here:

```bash
cd packages
npm install
npm run build:core
npm test --workspace=core-engine
npm run build
```

## Releasing

`core-engine`, `cli` and `github-action` share one version. `replay` has its
own and is bumped only when it changes. From `packages/`:

1. Set the new version in `core-engine/package.json`, `cli/package.json` and
   `github-action/package.json`, **and set the `@code-evolution/core-engine` pin
   in `cli` and `github-action` to match**. If `replay` was bumped, its pin in
   `cli` too. `npm version --workspaces` does not touch the pins.
2. In `cli/CHANGELOG.md`, rename `[Unreleased]` to `[x.y.z] - date` and add an
   empty `[Unreleased]` above it.
3. Install, build everything, test and check:

```bash
npm install
npm run build                            # all of it: build:core leaves action-dist stale
npm test --workspace=core-engine
npm run check:release                    # must say "Ready to release x.y.z"
npm publish --dry-run --workspace=cli    # check the tarball
```

4. Commit everything, `package-lock.json` and `action-dist` included, then tag:

```bash
git commit -am "Release x.y.z: ..." && git push
git tag vx.y.z && git push origin vx.y.z
```

`check:release` exists because a stale pin fails silently. npm installs the
previous `core-engine` from the registry instead of linking the workspace, and
the build and tests still pass. It broke 1.2.0 (the `replay` pin in `cli`) and
1.3.0 (the `core-engine` pin in `github-action`), and the first `v1.6.0` tag
had to be withdrawn because its `action-dist` bundled 1.5.1. The publish
workflow runs the same check before anything reaches npm.

Between releases, a pre-commit hook rebuilds `action-dist` whenever a commit
changes the code it bundles. Turn it on once per clone:

```bash
git config core.hooksPath .githooks
```

Tag after pushing the commit. Publish from CI only, never from a local machine.

### npm access

CI publishes through npm trusted publishing, so there is no npm token. On
npmjs.com, `@code-evolution/core-engine` and `code-evolution-lab` each need a
trusted publisher (package Settings, Trusted publishing, GitHub Actions):

| Field | Value |
|---|---|
| Organization or user | `liangk` |
| Repository | `code-evolution-lab` |
| Workflow filename | `publish-npm.yml` |
| Environment name | leave empty |
| Allowed actions | allow `npm publish` (new entries allow only `npm stage publish`) |

A new entry expires unless it publishes successfully within 2 days, so add it
on the day of a release. npm does not validate the fields when saving; a typo
or a missing entry shows up as `E404 Not Found - PUT` at publish time. Entries
cannot be edited: delete the wrong one, add it again, then re-run the failed
jobs.
