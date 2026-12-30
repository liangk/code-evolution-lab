/**
 * Resource Leak Solution Generator
 *
 * A note, never code. On the Resource Leaks study's corpus 2 of the rules' 117
 * findings are leaks, so a rewrite would mostly be pasted over code that is right,
 * and closing a handle that someone else owns breaks whoever is still using it.
 * Decided 2026-12-30 (empirical-study/stories/05-resource-leaks, Stage 2): the rule
 * says what to check and where a close would go, and this passes it on.
 */

import { BaseSolutionGenerator } from './base-generator';
import type { DiagnosticIssue, Solution, SolutionContext } from './types';

export class ResourceSolutionGenerator extends BaseSolutionGenerator {
  name = 'Resource Leak Solution Generator';

  async generateSolutions(issue: DiagnosticIssue, _context: SolutionContext): Promise<Solution[]> {
    if (issue.category !== 'resource' || !issue.recommendation) return [];
    return [this.createSolution(issue.id || '', 1, 'resource-check', '', 40, issue.recommendation, 'high')];
  }
}
