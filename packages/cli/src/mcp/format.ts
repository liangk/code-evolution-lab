import { getAllRules, getRuleEvidence } from '@code-evolution/core-engine';
import type { DiagnosticIssue, RuleEvidence, Severity, Solution } from '@code-evolution/core-engine';
import type { Recheck, Scan } from './session';

const ORDER: Severity[] = ['critical', 'high', 'medium', 'low'];
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function howOften(e: RuleEvidence | undefined): string {
  if (!e) return 'not scored';
  const where = e.scope === 'category' ? ', all rules of this category together' : '';
  const counts = e.scored ? `${e.real} of ${e.scored} findings were real${where}` : 'not scored';
  return e.note ? `${counts} (${e.note})` : counts;
}

/** Most severe first. Within that, the rules that were right more often. */
function sorted(issues: DiagnosticIssue[]): DiagnosticIssue[] {
  const share = (i: DiagnosticIssue) => { const e = getRuleEvidence(i.rule); return e?.scored ? e.real / e.scored : 0; };
  return [...issues].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity)
    || share(b) - share(a) || a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file) || a.line - b.line);
}

/** One line each, under the rule, so that what is true of the rule is said once. */
function list(issues: DiagnosticIssue[], evidence = true): string {
  const rules = new Map<string, DiagnosticIssue[]>();
  for (const i of issues) rules.set(i.rule, [...(rules.get(i.rule) ?? []), i]);
  return [...rules].map(([rule, found]) => {
    const e = getRuleEvidence(rule);
    return [
      `## ${rule}`,
      ...(evidence ? [`Scored on other projects: ${howOften(e)}.`, ...(e ? [`Check first: ${e.check}`] : [])] : []),
      ...found.map((i) => `- [${i.id}] ${i.severity} ${i.file}:${i.line} ${i.title}`),
    ].join('\n');
  }).join('\n\n');
}

export interface Page { severity?: Severity; limit: number; offset: number }

export function formatScan({ scope, report, seconds }: Scan, page: Page): string {
  const { filesScanned } = report.summary;
  const where = scope.path === '.' ? 'the project' : scope.path;
  if (filesScanned === 0) {
    return `No .js, .ts, .jsx, .tsx, .mjs or .cjs files were found in ${where}, so this says nothing about the code. Tests, build output and node_modules are skipped.`;
  }
  const lowest = ORDER.indexOf(page.severity ?? 'low');
  const issues = sorted(report.issues.filter((i) => ORDER.indexOf(i.severity) <= lowest));
  const shown = issues.slice(page.offset, page.offset + page.limit);
  const head = `Scanned ${plural(filesScanned, 'file')} in ${where} in ${seconds.toFixed(1)} s. ${plural(issues.length, 'finding')}${page.severity ? ` of severity ${page.severity} or higher` : ''}.`;
  if (issues.length === 0) return `${head} That means that nothing obvious was found, not that the code is fast.`;
  if (shown.length === 0) return `${head} Nothing from number ${page.offset + 1} on.`;
  const end = page.offset + shown.length;
  const range = shown.length < issues.length ? ` Showing ${page.offset + 1} to ${end}${end < issues.length ? `; call again with offset ${end} for more` : ''}.` : '';
  return `${head}${range}\nA finding is a place to look, not a proven problem. Answer the check for each one from the code before you change it.\n\n${list(shown)}`;
}

export function formatFinding(issue: DiagnosticIssue, solutions: Solution[]): string {
  const e = getRuleEvidence(issue.rule);
  const code = issue.codeBefore ?? issue.snippet;
  const fix = solutions[0];
  const parts = [
    `${issue.rule}, ${issue.severity}, ${issue.file}:${issue.line}\n${issue.title}`,
    issue.description,
    ...(code ? [`Code:\n${fence(code)}`] : []),
    `Scored on other projects: ${howOften(e)}.`,
    ...(e ? [`Check first: ${e.check}`] : []),
    `How to fix: ${issue.recommendation}`,
  ];
  if (fix?.code.trim()) {
    parts.push(`Suggested code. It replaces the code above, and was not tested in this project:\n${fence(fix.code)}`);
  }
  // A note without code can be the recommendation itself.
  if (fix?.reasoning && fix.reasoning !== issue.recommendation) parts.push(`${fix.code.trim() ? 'About the suggestion' : 'Why there is no code to paste'}: ${fix.reasoning}`);
  return parts.join('\n\n');
}

export function formatRecheck({ fixed, left, added, scan }: Recheck): string {
  const gone = fixed.length ? `\n\nNo longer reported:\n${fixed.map((i) => `- ${i.rule} ${i.file}:${i.line} ${i.title}`).join('\n')}` : '';
  const fresh = added.length ? `\n\nNew since the last scan:\n\n${list(sorted(added))}` : '';
  const stay = left.length
    ? `\n\nStill there, with their current ids${left.length > 30 ? ' (the first 30)' : ''}:\n\n${list(sorted(left).slice(0, 30), false)}` : '';
  return `Scanned ${plural(scan.report.summary.filesScanned, 'file')} again. ${fixed.length} gone, ${added.length} new, ${left.length} still there.`
    + (fixed.length ? '\nGone means that the rule no longer matches. It does not show that the code still does the same: run the tests.' : '')
    + gone + fresh + stay;
}

export function formatRules(): string {
  const line = (r: { id: string; name: string }) => `- ${r.id}: ${r.name}. ${howOften(getRuleEvidence(r.id))}.`;
  const rules = getAllRules();
  return [
    'How often a finding was real when it was read against the source, on projects that the rule was not tuned on. These are samples: the true share can be more than ten points off.',
    `## In a default scan\n${rules.filter((r) => !r.experimental).map(line).join('\n')}`,
    `## Off by default. They run when you name the category, or with experimental: true\n${rules.filter((r) => r.experimental).map(line).join('\n')}`,
  ].join('\n\n');
}

/** Longer than any backticks in the code, so that the code cannot end the block. */
function fence(code: string): string {
  const ticks = '`'.repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((t) => t.length + 1)));
  return `${ticks}\n${code}\n${ticks}`;
}
