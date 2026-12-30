/**
 * Rewriting a regex that hangs. The patterns are textbook examples and the article's own.
 */
import { parse } from '@babel/parser';
import { redosRules } from '../rules/redos-rules';
import { findBacktracking } from '../rules/regex-backtracking';
import { comparisonTexts, rewriteRegex, sameAnswers } from '../solutions/regex-rewrite';
import { sameLanguage } from '../solutions/regex-equivalence';
import { attachSolutions, hasSolutionGenerator } from '../solutions';

const rewrite = (s: string, flags = '', testOnly = false) => rewriteRegex(s, flags, { upTo: 2000, testOnly })?.pattern ?? null;
const solve = async (code: string) => (await attachSolutions(redosRules[0].detect('src/a.ts', code, parse(code, { sourceType: 'module', plugins: ['typescript'] })))).flatMap((i) => i.solutions ?? []);

describe('rewriteRegex', () => {
  it.each([
    ['^(?:a+)+$', ''],
    ['^(?:\\w+\\s?)*$', ''],
    ['^(?:[a-z0-9-]+[.]?)+$', 'i'],
    ['^[a-z0-9]+(-*[a-z0-9]+)*$', ''],
    ['"(?:[^"\\\\]+|\\\\.)*"', 'g'],
    ['^(token|token)+end$', ''],
    ['\\{\\{\\s*([^}]*?)\\s*\\}\\}', 'g'],
    ['^[^\\s]*[^\\s]+[^\\s]*$', ''],
  ])('%s: fast, and the same on texts it was not chosen on', (s, flags) => {
    const next = rewrite(s, flags)!;
    expect(next).not.toBeNull();
    const now = findBacktracking(next, flags);
    expect(now === null || (now.kind === 'polynomial' && now.hangsAt > 2000)).toBe(true);
    const texts = [...comparisonTexts(s, flags, 91), ...comparisonTexts(next, flags, 92)].filter((t) => t.length <= 20);
    expect(texts.length).toBeGreaterThan(5000);
    expect(sameAnswers(s, next, flags, texts)).toBe(true);
  });

  it('says so when it finds none, instead of offering one that matches less', () => {
    expect(rewrite('.+\\/(.+)$')).toBeNull();
  });

  it('may change where a match starts only if nobody looks', () => {
    const forTest = rewrite('.+\\/(.+)$', '', true)!;
    expect(forTest).not.toBeNull();
    expect(new RegExp(forTest).test('a/b')).toBe(true);
    expect(new RegExp(forTest).test('/b')).toBe(false);
  });

  it('keeps groups', () => {
    const next = rewrite('^(\\d+)(?:(-)|\\s+)+$')!;
    expect(next).not.toBeNull();
    expect('12 -  '.match(new RegExp(next))).toEqual('12 -  '.match(/^(\d+)(?:(-)|\s+)+$/));
  });

  it('does not take one that two loops fed one after the other still slow', () => {
    // Keeping `.*?` off the bar is exact but leaves "((((((]||||||" cubic, which recheck found.
    expect(rewrite('(\\(.*?(\\|.*?)+\\))')).not.toBe('(\\(.*?(\\|[^|\\n\\r\\u2028\\u2029]*?)+\\))');
  });
});

describe('sameAnswers', () => {
  const differs = (a: string, b: string, flags = '') => !sameAnswers(a, b, flags, comparisonTexts(a, flags));
  it('sees a different language, end, group and newline', () => {
    expect(differs('^(a+)+$', '^a$')).toBe(true);
    expect(differs('a+', 'a')).toBe(true);
    expect(differs('(a+)b', '(a)+b')).toBe(true);
    expect(differs('^.*x', '^[^x]*x')).toBe(true);
  });
});

describe('sameLanguage', () => {
  it.each([
    ['(a{1,100})*b', '(a{1,100})?b', '', 'whole', false], // differs from the 101st character on
    ['(a{1,100})*b', 'a*b', '', 'whole', true],
    ['^(?:\\d+(?:-\\d+)?,?)+$', '^(?:\\d(?:-\\d)?,?)+$', '', 'whole', true],
    ['a+', 'a', '', 'whole', false],
    ['a+', 'a', '', 'search', true],
    ['^a', 'a', '', 'search', false],
    ['\\ba', 'a', '', 'search', false],
    ['^a|\\na', '^a', 'm', 'search', true],
    ['[a-z]', '[A-Z]', 'i', 'whole', true],
    ['.', '[^\\n]', '', 'whole', false],
    ['a(?=b)', 'a', '', 'whole', null],
    ['(a)\\1', 'aa', '', 'whole', null],
  ] as const)('%s and %s with /%s, %s: %s', (a, b, flags, mode, same) => expect(sameLanguage(a, b, flags, mode)).toBe(same));

  it('never lets through what only a long text would show', () => {
    expect(rewrite('(a{1,100})*b')).toBeNull(); // no rewrite keeps what the group holds
    expect(rewrite('(?:a{1,100})*b')).toBe('a*b');
  });
});

describe('redos solutions', () => {
  it('covers the category', () => expect(hasSolutionGenerator('redos')).toBe(true));

  it('hands back the regex as written, ready to paste', async () => {
    const [s] = await solve('const R = /^(?:\\w+\\s?)*$/i;');
    expect(s).toMatchObject({ type: 'redos-rewrite', riskLevel: 'medium' });
    expect(s.code).toMatch(/^\/.*\/i$/);
    expect(s.explanation).toContain('not a proof');
  });

  it('keeps the call around a plain test(), and a RegExp() call', async () => {
    const [a] = await solve('export const ok = (name) => /^(a+)+$/.test(name.trim());');
    expect(a.code).toMatch(/^\/.*\/\.test\(name\.trim\(\)\)$/);
    const [b] = await solve('const q = new RegExp("^(?:\\\\w+\\\\s?)*$", "i");');
    expect(b.code).toMatch(/^new RegExp\("\^.*\$", "i"\)$/);
    expect(b.code).toContain('\\\\w');
  });

  it('gives a note without code when there is no safe rewrite', async () => {
    const [s] = await solve('const m = x.match(/(.+)\\[(.+):(.+),(.+)\\]/);');
    expect(s).toMatchObject({ type: 'redos-check', riskLevel: 'high', code: '' });
    const [t] = await solve('const f = (req) => req.body.text.replace(/\\s+$/, "");');
    expect(t).toMatchObject({ type: 'redos-check', code: '' });
  });
});
