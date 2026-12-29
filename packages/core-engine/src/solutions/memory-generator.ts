/**
 * Memory Leak Solution Generator
 *
 * Held to the Missing Index standard: paste the suggestion over `codeBefore` and
 * the finding it came from is gone, and the file still parses. Unlike the other
 * categories the rewrite is made by the rule (rules/memory-fix.ts), not here: a
 * fix needs the whole file (is `untilDestroyed` imported, which method runs at
 * unmount, is the name free), and it is checked against the whole file.
 *
 * Where no single construct can hold the fix, the rule writes a refactor note into
 * the recommendation, and it comes back as a `memory-refactor` solution: risk high,
 * no code.
 */

import { BaseSolutionGenerator } from './base-generator';
import { REFACTOR_PREFIX } from './blocking-io-generator';
import type { DiagnosticIssue, Solution, SolutionContext } from './types';

export class MemorySolutionGenerator extends BaseSolutionGenerator {
  name = 'Memory Leak Solution Generator';

  async generateSolutions(issue: DiagnosticIssue, _context: SolutionContext): Promise<Solution[]> {
    if (issue.category !== 'memory') return [];
    if (issue.codeBefore && issue.codeAfter) {
      return [this.createSolution(issue.id || '', 1, 'memory-cleanup', issue.codeAfter, 85, issue.recommendation, 'low')];
    }
    if (!issue.recommendation?.startsWith(REFACTOR_PREFIX)) return [];
    return [this.createSolution(issue.id || '', 1, 'memory-refactor', '', 40, issue.recommendation, 'high')];
  }
}
