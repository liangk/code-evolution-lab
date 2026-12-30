/**
 * Resource leaks get a note that says what to check, never code: 2 of the rules' 117
 * findings on the study's corpus are leaks (empirical-study/stories/05-resource-leaks).
 */
import { parse } from '@babel/parser';
import { resourceRules } from '../rules/resource-rules';
import { generateSolutionsFor, hasSolutionGenerator } from '../solutions';

const cases: Array<[string, string, RegExp]> = [
  ['resource/unclosed-connection', 'async function f() { const c = await db.getConnection(); await c.query(q); }', /pool.*finally/s],
  ['resource/unclosed-stream', 'function f() { const s = fs.createWriteStream(p); s.write(x); }', /pipeline\(\)/],
  ['resource/unclosed-file-handle', 'function f() { const fd = fs.openSync(p); const h = fs.open(p); }', /closes the handle/],
];

describe('Resource solutions', () => {
  it.each(cases)('%s: a note with no code', async (rule, code, text) => {
    const issue = resourceRules[0].detect('src/a.ts', code, parse(code, { sourceType: 'module' })).find((i) => i.rule === rule)!;
    const solutions = await generateSolutionsFor(issue);
    expect(solutions).toHaveLength(1);
    expect(solutions[0]).toMatchObject({ type: 'resource-check', code: '', riskLevel: 'high', explanation: issue.recommendation });
    expect(issue.recommendation).toMatch(/^Check first: /);
    expect(issue.recommendation).toMatch(text);
  });

  it('is registered', () => expect(hasSolutionGenerator('resource')).toBe(true));
});
