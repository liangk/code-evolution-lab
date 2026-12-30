/**
 * ReDoS Solution Generator
 *
 * Offers the regex rewritten so that it no longer hangs, and only if the new one gave the
 * same answers as the old one (see regex-rewrite.ts for how that is checked).
 * Without such a rewrite it is a note: a regex that is fast but matches something else
 * is a bug that nobody would notice.
 */

import { parseExpression } from '@babel/parser';
import { BaseSolutionGenerator } from './base-generator';
import { rewriteRegex } from './regex-rewrite';
import { regexOf, SHORT, BODY } from '../rules/redos-rules';
import type { DiagnosticIssue, Solution, SolutionContext } from './types';

export class RedosSolutionGenerator extends BaseSolutionGenerator {
  name = 'ReDoS Solution Generator';

  async generateSolutions(issue: DiagnosticIssue, _context: SolutionContext): Promise<Solution[]> {
    if (issue.category !== 'redos' || !issue.codeBefore) return [];
    const before = issue.codeBefore;
    const node: any = parseExpression(before, { plugins: ['typescript'] });
    const testOnly = node.type === 'CallExpression' && node.callee.property?.name === 'test';
    const target = testOnly ? node.callee.object : node;
    const regex = regexOf(target);
    if (!regex) return [];

    const upTo = issue.rule === 'redos/regex-user-input' ? BODY : SHORT;
    const found = rewriteRegex(regex.pattern, regex.flags, { upTo, testOnly });
    if (!found) {
      const note = `No rewrite of this regex was found that is fast and matches the same. ${issue.recommendation ?? ''}`.trim();
      return [this.createSolution(issue.id || '', 1, 'redos-check', '', 40, note, 'high')];
    }

    const literal = target.type === 'RegExpLiteral';
    const written = literal ? `/${found.pattern}/${regex.flags}` : `new RegExp(${JSON.stringify(found.pattern)}${regex.flags ? `, ${JSON.stringify(regex.flags)}` : ''})`;
    const code = before.slice(0, target.start) + written + before.slice(target.end);
    const onlyTest = testOnly && !/[gy]/.test(regex.flags);
    const texts = `${found.compared.toLocaleString('en-US')} short texts`;
    const reasoning = [
      onlyTest ? 'Same answer from test(), without the runaway backtracking.' : 'Same matches, without the runaway backtracking.',
      found.proved && onlyTest ? 'Proved for every string, not only for samples.'
        : found.proved ? `Both accept exactly the same strings. That the match and the groups come out the same was compared on ${texts}, which is a test and not a proof, so run your own cases too.`
          : `Compared with the original on ${texts}, with the same answer on all. That is a test and not a proof, so run your own cases too.`,
      ...(found.hangsAt ? [`It still slows down on very long input: about ${(Math.round(found.hangsAt / 1000) * 1000).toLocaleString('en-US')} characters for a second. Cap the length if the input can be that long.`] : []),
    ].join('\n');
    return [this.createSolution(issue.id || '', 1, 'redos-rewrite', code, 85, reasoning, 'medium')];
  }
}
