import { parse } from '@babel/parser';
import { domRules } from '../rules/dom-rules';

// DOM story, Stage 2 (empirical-study/stories/10-dom-manipulation)
const lines = (code: string, file = 'src/a.ts'): number[] => {
  const ast = parse(code, { sourceType: 'unambiguous', plugins: ['typescript', 'jsx'], errorRecovery: true });
  return domRules.flatMap((r) => r.detect(file, code, ast)).map((i) => i.line);
};

describe('dom/innerhtml-append-in-loop', () => {
  it.each([
    ['for...of', 'for (const r of rows) {\n list.innerHTML += `<li>${r}</li>`;\n}'],
    ['for with a counter', 'for (let i = 0; i < rows.length; i++) {\n list.innerHTML += rows[i];\n}'],
    ['while', 'while (it.next()) {\n el.innerHTML += it.value;\n}'],
    ['forEach', 'rows.forEach((r) => {\n list.innerHTML += r;\n});'],
    ['Object.keys().forEach', 'Object.keys(o).forEach(function (k) {\n list.innerHTML += o[k];\n});'],
    ['jQuery each', '$.each(rows, function () { });\n$(rows).each(function () { list.innerHTML += this; });'],
    ['x = x + y', 'for (const r of rows) {\n list.innerHTML = list.innerHTML + r + "<br>";\n}'],
    ['a template with itself in it', 'for (const r of rows) {\n list.innerHTML = `${list.innerHTML}<li>${r}</li>`;\n}'],
    ['a member', 'for (const r of rows) {\n this.box!.innerHTML += r;\n}'],
    ['found on every pass', "for (const r of rows) {\n document.getElementById('list').innerHTML += r;\n}"],
    ['the same element, in a condition', 'for (const r of rows) {\n if (r.ok) list.innerHTML += r.name;\n}'],
  ])('reports %s', (_name, code) => expect(lines(code)).toEqual([2]));

  it('reports the inner loop when the outer one makes the element', () => {
    expect(lines('for (const r of rows) {\n const li = make();\n for (const c of r.cells) {\n  li.innerHTML += c;\n }\n}')).toEqual([4]);
  });

  it.each([
    ['another element each time', 'for (const el of els) { el.innerHTML += "!"; }'],
    ['another element each time, by index', 'for (let i = 0; i < els.length; i++) { els[i].innerHTML += "!"; }'],
    ['another element each time, by id', 'for (const id of ids) { document.getElementById(id).innerHTML += "!"; }'],
    ['an element made in the loop', "for (const r of rows) { const li = document.createElement('li'); li.innerHTML += r; list.appendChild(li); }"],
    ['innerHTML set, not added to', 'for (const r of rows) { list.innerHTML = r; }'],
    ['a string that is called innerHTML', 'let innerHTML = ""; for (const r of rows) { innerHTML += r; } el.innerHTML = innerHTML;'],
    ['no loop', 'list.innerHTML += "<li>last</li>";'],
    ['a function that is only defined in the loop', 'for (const r of rows) { r.onclick = () => { list.innerHTML += r; }; }'],
    ['a list written out in the code', "['a', 'b'].forEach((x) => { list.innerHTML += x; });"],
    ['a constant list', "const COLORS = ['red', 'blue'];\nfor (const c of COLORS) { list.innerHTML += c; }"],
    ['a small number of passes', 'for (let i = 0; i < 5; i++) { stars.innerHTML += "*"; }'],
    ['appendChild', "for (const r of rows) { list.appendChild(document.createElement('li')); }"],
    ['a size read and a style written', "for (const el of els) { el.style.height = el.offsetHeight + 1 + 'px'; }"],
  ])('leaves alone: %s', (_name, code) => expect(lines(code)).toEqual([]));

  it('leaves tests, examples and minified files alone', () => {
    const code = 'for (const r of rows) { list.innerHTML += r; }';
    for (const f of ['test/a.js', 'src/a.spec.ts', 'examples/a.js', 'docs/a.js', 'vendor/a.js', 'src/a.min.js']) expect(lines(code, f)).toEqual([]);
    expect(lines(`${code}\nvar x = "${'a'.repeat(1200)}";`)).toEqual([]);
  });

  it('survives a name that is declared twice', () => {
    expect(() => lines('const a = 1; const a = 2; for (const r of rows) { list.innerHTML += r; }')).not.toThrow();
  });
});
