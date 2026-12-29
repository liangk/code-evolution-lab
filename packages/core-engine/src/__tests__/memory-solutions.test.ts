/**
 * Memory solutions, Stage 2 of the Memory Leaks story
 * (empirical-study/stories/06-memory-leaks): paste the suggestion over
 * `codeBefore`; the file must parse and the finding must be gone.
 */
import { parse } from '@babel/parser';
import { memoryRules } from '../rules/memory-rules';
import { generateSolutionsFor } from '../solutions';

const detect = (code: string, file: string) => memoryRules[0].detect(file, code, parse(code, { sourceType: 'unambiguous', plugins: ['jsx', 'typescript', 'decorators-legacy'], errorRecovery: true }));

/** The whole file after the first finding's rewrite, or its note. */
async function fixed(code: string, file = 'src/Widget.jsx'): Promise<string> {
  const [issue] = detect(code, file);
  const [s] = await generateSolutionsFor(issue);
  if (s.type === 'memory-refactor') { expect([s.code, s.riskLevel]).toEqual(['', 'high']); return s.description; }
  expect(code.split(issue.codeBefore!)).toHaveLength(2);
  const after = code.replace(issue.codeBefore!, () => s.code);
  expect(detect(after, file)).toEqual([]);
  return after;
}
const effect = (...body: string[]) => ['function W() {', '  const f = () => go();', '  useEffect(() => {', ...body.map((l) => `    ${l}`), '  }, []);', '}'].join('\n');

describe('React effects', () => {
  it('adds a cleanup for a named handler', async () => {
    expect(await fixed(effect(`window.addEventListener('resize', f);`))).toBe(effect(`window.addEventListener('resize', f);`, '', 'return () => {', `  window.removeEventListener('resize', f);`, '};').replace(/^ +$/m, ''));
  });

  it('names an inline handler and keeps its parameter typed', async () => {
    const after = await fixed(effect(`window.addEventListener('message', (e) => {`, '  use(e.data);', '});'), 'src/Widget.tsx');
    expect(after).toContain(`const onMessage = (e: WindowEventMap['message']) => {\n      use(e.data);\n    };\n    window.addEventListener('message', onMessage);`);
    expect(after).toContain(`window.removeEventListener('message', onMessage);`);
  });

  it('types an event the target does not list as Event', async () => {
    expect(await fixed(effect(`document.addEventListener('my-event', (e) => use(e));`), 'src/Widget.tsx')).toContain('(e: Event) =>');
    expect(await fixed(effect(`document.addEventListener('storage', (e) => use(e));`), 'src/Widget.tsx')).toContain('(e: Event) =>');
  });

  it('adds to a cleanup that is there, also a one-line one', async () => {
    expect(await fixed(effect(`document.addEventListener('mousemove', a);`, `document.addEventListener('mouseup', f);`, `return () => document.removeEventListener('mousemove', a);`)))
      .toContain(`return () => {\n      document.removeEventListener('mousemove', a);\n      document.removeEventListener('mouseup', f);\n    };`);
  });

  it('fixes every finding of one effect in one rewrite', async () => {
    const after = await fixed(effect(`window.addEventListener('focus', f);`, `window.addEventListener('blur', f);`, 'setInterval(f, 100);'));
    expect(after).toContain('const timer = setInterval(f, 100);');
    expect(after).toContain(`window.removeEventListener('focus', f);\n      window.removeEventListener('blur', f);\n      clearInterval(timer);`);
  });

  it('corrects a cleanup that gets one word wrong', async () => {
    expect(await fixed(effect(`window.addEventListener('focus', f);`, `return () => document.removeEventListener('focus', f);`))).toContain(`return () => window.removeEventListener('focus', f)`);
    expect(await fixed(effect(`window.addEventListener('click', f, true);`, `return () => window.addEventListener('click', f, true);`))).toContain(`return () => window.removeEventListener('click', f, true)`);
    expect(await fixed(effect(`document.addEventListener('click', f, { capture: true });`, `return () => document.removeEventListener('click', f);`))).toContain(`document.removeEventListener('click', f, { capture: true })`);
  });

  it('corrects a cleanup that adds the handler under another event (bigbluebutton)', async () => {
    const after = await fixed(effect(`window.addEventListener(E.OPEN, f);`, `window.addEventListener(E.CLOSE, g);`, 'return () => {', `  window.addEventListener(E.OPEN, f);`, `  window.addEventListener(E.OPEN, g);`, '};'));
    expect(after).toContain(`window.removeEventListener(E.OPEN, f);\n      window.removeEventListener(E.CLOSE, g);`);
  });

  it('keeps one constant for a function written twice', async () => {
    expect(await fixed(effect(`window.addEventListener('resize', debounce(f, 100));`, `return () => window.removeEventListener('resize', debounce(f, 100));`)))
      .toContain(`const onResize = debounce(f, 100);\n    window.addEventListener('resize', onResize);\n    return () => window.removeEventListener('resize', onResize);`);
  });

  it('follows the file: no semicolons, tabs, CRLF', async () => {
    const tabs = `function W() {\n\tconst f = () => go()\n\tuseEffect(() => {\n\t\twindow.addEventListener('scroll', f)\n\t}, [])\n}`;
    expect(await fixed(tabs)).toContain(`\n\n\t\treturn () => {\n\t\t\twindow.removeEventListener('scroll', f)\n\t\t}\n\t}, [])`);
    expect((await fixed(effect(`window.addEventListener('resize', f);`).replace(/\n/g, '\r\n'))).replace(/\r\n/g, '')).not.toContain('\n');
  });

  it.each([
    ['an early return after it', [`window.addEventListener('x', f);`, 'if (a) return;', 'go();']],
    ['a registration made later', [`setTimeout(() => { window.addEventListener('x', f); }, 5);`]],
    ['a returned value it cannot read', [`window.addEventListener('x', f);`, 'return stop;']],
  ])('gives a note, not code, for %s', async (_, body) => {
    expect(await fixed(effect(...body))).toMatch(/^Refactor, not a drop-in fix: return a cleanup from the effect that removes the 'x' listener on every path/);
  });
});

describe('classes', () => {
  const cls = (...body: string[]) => ['class A extends React.Component {', ...body.map((l) => `  ${l}`), '}'].join('\n');

  it('removes in the unmount method that is there, or adds one', async () => {
    expect(await fixed(cls('componentDidMount() {', `  window.addEventListener('message', this.on);`, '}', 'componentWillUnmount() {', '  this.x = 1;', '}')))
      .toContain(`componentWillUnmount() {\n    window.removeEventListener('message', this.on);\n    this.x = 1;`);
    expect(await fixed(cls('componentDidMount() {', `  window.addEventListener('message', this.on);`, '}')))
      .toContain(`  }\n\n  componentWillUnmount() {\n    window.removeEventListener('message', this.on);\n  }\n}`);
  });

  it('clears an interval at unmount, but not one a timeout would start again', async () => {
    expect(await fixed(cls('start() { this.t = setInterval(f, 100); }', 'end() { clearInterval(this.t); }'))).toContain('if (this.t) clearInterval(this.t);');
    expect(await fixed(cls('start() { setTimeout(() => { this.t = setInterval(f, 100); }, 500); }', 'end() { clearInterval(this.t); }'))).toMatch(/clear both/);
  });

  it('says so when a corrected removal still does not run at unmount (mattermost)', async () => {
    const code = cls('componentDidUpdate() {', `  if (this.state.open) document.addEventListener('click', this.on, true);`, `  else document.removeEventListener('click', this.on);`, '}');
    expect(await fixed(code)).toContain(`document.removeEventListener('click', this.on, true)`);
    expect(detect(code, 'a.jsx')[0].recommendation).toMatch(/does not run at unmount/);
  });

  it('names the method to bind once', async () => {
    expect(await fixed(`class M { init() { document.addEventListener('click', this.h.bind(this)); } destroy() { document.removeEventListener('click', this.h.bind(this)); } }`)).toMatch(/bind this\.h once/);
  });
});

describe('Angular subscriptions', () => {
  const ng = (imports: string, dec: string, body: string) => `${imports}\n${dec}\n@Component({ selector: 'x' })\nclass X {\n  constructor(private s: XService) {}\n  ${body}\n}`;
  const sub = 'ngOnInit() { this.s.state$.subscribe(() => 1); }';

  it('uses what the class already has', async () => {
    expect(await fixed(ng(`import { UntilDestroy, untilDestroyed } from '@ngneat/until-destroy';`, '@UntilDestroy()', sub), 'x.component.ts')).toContain('this.s.state$.pipe(untilDestroyed(this)).subscribe(');
    expect(await fixed(ng(`import { takeUntil } from 'rxjs';`, '', `${sub} load() { this.a$.pipe(takeUntil(this.gone$)).subscribe(); } ngOnDestroy() { this.gone$.next(); }`), 'x.component.ts')).toContain('this.s.state$.pipe(takeUntil(this.gone$)).subscribe(');
    expect(await fixed(ng(`import { takeUntilDestroyed } from '@angular/core/rxjs-interop';`, '', `ref = inject(DestroyRef); ngOnInit() { this.s.state$.pipe(map(f)).subscribe(() => 1); }`), 'x.component.ts')).toContain('.pipe(map(f), takeUntilDestroyed(this.ref)).subscribe(');
  });

  it('does not use a subject that nothing fires', async () => {
    expect(await fixed(ng(`import { takeUntil } from 'rxjs';`, '', `${sub} load() { this.a$.pipe(takeUntil(this.gone$)).subscribe(); }`), 'x.component.ts')).toMatch(/^Refactor.*takeUntilDestroyed/);
  });
});
