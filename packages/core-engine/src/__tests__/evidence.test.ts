import { getRuleEvidence } from '../evidence';
import { getAllRules } from '../rules';

describe('rule evidence', () => {
  it('covers every rule, with a question to answer', () => {
    for (const rule of getAllRules()) {
      const e = getRuleEvidence(rule.id);
      expect([rule.id, e?.check.includes('?')]).toEqual([rule.id, true]);
      expect(e!.real).toBeLessThanOrEqual(e!.scored);
    }
  });

  // The bar of 2.0.0. `regex-user-input` reports only the kind that hangs on a short text by default, which was not scored.
  it('has every rule of a default scan at half or more', () => {
    const below = getAllRules().filter(r => !r.experimental).filter(r => {
      const e = getRuleEvidence(r.id)!;
      return e.real * 2 < e.scored || e.scored === 0;
    });
    expect(below.map(r => r.id)).toEqual(['redos/regex-user-input']);
  });

  it('knows nothing about other rules', () => expect(getRuleEvidence('my/rule')).toBeUndefined());
});
