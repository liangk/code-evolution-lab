/**
 * Memory rules, Stage 2 of the Memory Leaks story
 * (empirical-study/stories/06-memory-leaks): report a registration only when
 * something that outlives the owner holds it, it is made again and again, and no
 * removal in the file can remove it. Most cases are cut down from the corpus.
 */
import { parse } from '@babel/parser';
import { memoryRules } from '../rules/memory-rules';

function detect(code: string, filePath = 'src/components/Widget.tsx') {
  const ast = parse(code, { sourceType: 'unambiguous', plugins: ['jsx', 'typescript', 'decorators-legacy'], errorRecovery: true });
  return memoryRules[0].detect(filePath, code, ast).map((i: any) => i.rule.replace('memory/', ''));
}
const effect = (body: string) => `function W() { const f = () => go(); useEffect(() => { ${body} }, []); }`;
const ng = (body: string, params = '', meta = '') => `@Component({ selector: 'x'${meta} }) class X { constructor(${params}) {} ${body} }`;

describe('listeners: held by window or document', () => {
  it.each([
    ['no cleanup', effect(`window.addEventListener('resize', f);`), 'missing-effect-cleanup'],
    ['one of two removed (dify)', effect(`document.addEventListener('mousemove', a); document.addEventListener('mouseup', f); return () => document.removeEventListener('mousemove', a);`), 'missing-effect-cleanup'],
    ['added on window, removed from document (hedgedoc)', effect(`window.addEventListener('focus', f); return () => document.removeEventListener('focus', f);`), 'missing-effect-cleanup'],
    ['capture mismatch (mattermost, metabase, tldraw)', effect(`document.addEventListener('click', f, { capture: true }); return () => document.removeEventListener('click', f);`), 'missing-event-removal'],
    ['a new function to remove (posthog)', effect(`document.addEventListener('scroll', () => g(1)); return () => document.removeEventListener('scroll', () => g(1));`), 'missing-event-removal'],
    ['.bind() twice (tldraw, spree)', `class M { init() { document.addEventListener('click', this.h.bind(this)); } destroy() { document.removeEventListener('click', this.h.bind(this)); } }`, 'missing-event-removal'],
    ['an inline wrapper, the method removed (immich)', `class M { on() { window.addEventListener('mouseup', () => this.up()); } off() { window.removeEventListener('mouseup', this.up); } }`, 'missing-event-removal'],
    ['another listener removed by a constant event name (mattermost)', effect(`document.addEventListener('click', f, true); el.addEventListener(E.ACTIVATE, g); return () => { document.removeEventListener('click', f); el.removeEventListener(E.ACTIVATE, g); };`), 'missing-event-removal'],
    ['once, when the cleanup adds instead of removing (signal)', effect(`window.addEventListener('click', f, { capture: true }); return () => { window.addEventListener('click', f, { capture: true }); };`), 'missing-effect-cleanup'],
    ['through an alias', effect(`const body = document.body; body.addEventListener('click', f);`), 'missing-effect-cleanup'],
    ['Vue mounted hook', `export default { mounted() { window.addEventListener('scroll', this.on); } }`, 'missing-lifecycle-cleanup'],
    ['onMounted', `function useX() { const f = () => 1; onMounted(() => { window.addEventListener('scroll', f); }); }`, 'missing-lifecycle-cleanup'],
    ['componentDidMount', `class A extends React.Component { componentDidMount() { window.addEventListener('message', this.on); } }`, 'missing-lifecycle-cleanup'],
  ])('reports: %s', (_, code, rule) => { expect(detect(code)).toEqual([rule]); });

  it.each([
    ['removed', effect(`window.addEventListener('resize', f); return () => window.removeEventListener('resize', f);`)],
    ['once', effect(`window.addEventListener('load', f, { once: true });`)],
    ['an abort signal', effect(`window.addEventListener('load', f, { signal: c.signal });`)],
    ['options it cannot read', effect(`window.addEventListener('load', f, opts);`)],
    ['the component\'s own element', effect(`ref.current.addEventListener('click', f);`)],
    ['capture given in two ways', effect(`window.addEventListener('x', f, true); return () => window.removeEventListener('x', f, { capture: true });`)],
    ['a loop over event names', effect(`window.addEventListener('x', f); return () => names.forEach((n) => window.removeEventListener(n, f));`)],
    ['one function for the whole module', `function f() {} function W() { useEffect(() => { window.addEventListener('copy', f); }, []); }`],
    ['a function that removes itself', `function w() { return new Promise((r) => { window.addEventListener('message', function on(e) { window.removeEventListener('message', on); r(e); }); }); }`],
    ['installed once behind a flag', effect(`if (!window.installed) { window.installed = true; window.addEventListener('x', f); }`)],
    ['a plain function: nothing says it repeats', `function setup() { window.addEventListener('x', () => 1); }`],
    ['module level', `window.addEventListener('x', () => 1);`],
    ['a local addEventListener', `import { addEventListener } from './linking'; ${effect(`addEventListener('url', f);`)}`],
  ])('does not report: %s', (_, code) => { expect(detect(code)).toEqual([]); });

  it('does not report the app root or code outside the product', () => {
    const code = effect(`window.addEventListener('resize', f);`);
    for (const f of ['src/App.tsx', 'src/main.tsx', 'docs-ui/x.tsx', 'packages/react-examples/x.tsx', 'e2e-app/x.tsx', 'src/Button.stories.tsx', 'x.example.tsx', 'dist/a.min.js']) expect(detect(code, f)).toEqual([]);
    expect(detect(code, 'src/apple/x.tsx')).toHaveLength(1);
  });
});

describe('timers', () => {
  it.each([
    ['id dropped', effect(`setInterval(f, 100);`), 'missing-effect-cleanup'],
    ['id never used', effect(`const t = setInterval(f, 100);`), 'missing-effect-cleanup'],
    ['cleared by a touch handler only (taro-ui)', `class A extends React.Component { start() { this.t = setInterval(() => 1, 100); } end() { clearInterval(this.t); } componentWillUnmount() { this.ref = null; } }`, 'missing-timer-cleanup'],
  ])('reports: %s', (_, code, rule) => { expect(detect(code)).toEqual([rule]); });

  it.each([
    ['a one-shot timeout', effect(`setTimeout(f, 100);`)],
    ['cleared', effect(`const t = setInterval(f, 100); return () => clearInterval(t);`)],
    ['stops itself', `class A extends React.Component { start() { this.t = setInterval(() => { if (done) clearInterval(this.t); }, 100); } }`],
    ['cleared at unmount through a method', `class A extends React.Component { start() { this.t = setInterval(f, 1); } stop() { clearInterval(this.t); } componentWillUnmount() { this.stop(); } }`],
    ['cleared through destroyRef.onDestroy', ng(`start() { this.t = setInterval(f, 1); } stop() { clearInterval(this.t); } ngOnInit() { this.destroyRef.onDestroy(() => this.stop()); }`)],
    ['cleared by a mouseup on document (blueprint)', `class A extends React.Component { down() { this.t = setInterval(f, 1); document.addEventListener('mouseup', this.up); } up = () => { clearInterval(this.t); document.removeEventListener('mouseup', this.up); } }`],
    ['a state setter called setInterval (kibana)', `function W() { const [interval, setInterval] = useState(1); useEffect(() => { setInterval(5); }, []); }`],
  ])('does not report: %s', (_, code) => { expect(detect(code)).toEqual([]); });
});

describe('Angular subscriptions', () => {
  it.each([
    ['router.events', ng(`ngOnInit() { this.router.events.subscribe(() => 1); }`, 'private router: Router')],
    ['a store', ng(`ngOnInit() { this.store.select(x).pipe(map(y)).subscribe(() => 1); }`, 'private store: Store')],
    ['a service stream', ng(`ngOnInit() { this.search.state$.subscribe(() => 1); }`, 'private search: SearchBarService')],
    ['an inject() field', ng(`search = inject(SearchService); ngOnInit() { this.search.state$.subscribe(() => 1); }`)],
    ['the parent route', ng(`ngOnInit() { this.route.parent?.params.subscribe(() => 1); }`, 'private route: ActivatedRoute')],
  ])('reports: %s', (_, code) => { expect(detect(code, 'src/x.component.ts')).toEqual(['missing-subscription']); });

  it.each([
    ['takeUntilDestroyed', ng(`ngOnInit() { this.router.events.pipe(takeUntilDestroyed(this.d)).subscribe(() => 1); }`, 'private router: Router')],
    ['untilDestroyed', ng(`ngOnInit() { this.s.state$.pipe(untilDestroyed(this)).subscribe(() => 1); }`, 'private s: XService')],
    ['take(1)', ng(`ngOnInit() { this.s.state$.pipe(take(1)).subscribe(() => 1); }`, 'private s: XService')],
    ['added to a Subscription', ng(`ngOnInit() { this.subs.add(this.s.state$.subscribe(() => 1)); }`, 'private s: XService')],
    ['kept and unsubscribed', ng(`ngOnInit() { this.a = this.s.state$.subscribe(() => 1); } ngOnDestroy() { this.a.unsubscribe(); }`, 'private s: XService')],
    ['its own route', ng(`ngOnInit() { this.route.params.subscribe(() => 1); }`, 'private route: ActivatedRoute')],
    ['a request', ng(`ngOnInit() { this.api.load().subscribe(() => 1); }`, 'private api: ApiService')],
    ['a service it provides itself', ng(`ngOnInit() { this.s.state$.subscribe(() => 1); }`, 'private s: XService', ', providers: [XService]')],
    ['a root service, not a component', `@Injectable() class S { constructor(private r: Router) { this.r.events.subscribe(() => 1); } }`],
  ])('does not report: %s', (_, code) => { expect(detect(code, 'src/x.component.ts')).toEqual([]); });
});

describe('observers', () => {
  it('reports one on document.body that is never disconnected', () => {
    expect(detect(effect(`const o = new MutationObserver(f); o.observe(document.body, {});`))).toEqual(['missing-effect-cleanup']);
  });
  it.each([
    ['disconnected', effect(`const o = new MutationObserver(f); o.observe(document.body, {}); return () => o.disconnect();`)],
    ['on its own element', effect(`const o = new ResizeObserver(f); o.observe(ref.current);`)],
  ])('does not report: %s', (_, code) => { expect(detect(code)).toEqual([]); });
});
