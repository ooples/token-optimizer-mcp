import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractSymbols, resolveSymbol, spanText } from '../../src/hooks-core/symbols.mjs';
import { writeHarvested } from '../../src/hooks-core/harvest-write.mjs';
import { load, loadSymbolsOf, nodeId } from '../../src/hooks-core/wiki.mjs';
import { checkAnchor, indexFile, invalidateChangedAnchors, invalidateOnWrite, qualifiedNameIndex } from '../../src/hooks-core/staleness.mjs';
import { create } from '../../src/hooks-core/curate.mjs';
import { canonicalPath } from '../../src/hooks-core/paths.mjs';
import { seedProject } from '../../src/hooks-core/seed.mjs';
import { mkdirSync } from 'node:fs';

let workspace;
let graph;
let file;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'qualified-python-'));
  graph = join(workspace, 'graph');
  file = join(workspace, 'money.py');
});
afterEach(() => {
  if (!resolve(workspace).startsWith(resolve(tmpdir(), 'qualified-python-')))
    throw new Error('Unexpected fixture cleanup target');
  rmSync(workspace, { recursive: true, force: true });
});

const finding = (name) => ({ type: 'finding', scope: 'project', confidence: .95,
  claim: 'The amount conversion must round rather than truncate.',
  evidence: 'A deterministic fixture.', applicability: 'This conversion method.',
  anchors: [`${file}#${name}`] });

test('the paid-run class-qualified anchor stores without changing legacy symbol keys', () => {
  const source = 'class Money:\n    @classmethod\n    def from_float(cls, value):\n        return round(value * 100)\n';
  writeFileSync(file, source);
  expect(extractSymbols(file, source).map((s) => s.name)).toEqual(['Money', 'from_float']);
  expect(writeHarvested(graph, [finding('Money.from_float')], { projectRoot: workspace })).toHaveLength(1);
  const anchor = load(graph).nodes.get(nodeId('symbol', `${canonicalPath(file)}#Money.from_float`));
  expect(checkAnchor(anchor)).toEqual({ fresh: true });
});

test('class reordering and unrelated method edits cannot change a qualified anchor', () => {
  const a = 'class A:\n    def convert(self):\n        return 1\n';
  const b = 'class B:\n    def convert(self):\n        return 2\n';
  writeFileSync(file, a + b);
  writeHarvested(graph, [finding('A.convert')], { projectRoot: workspace });
  const anchor = load(graph).nodes.get(nodeId('symbol', `${canonicalPath(file)}#A.convert`));
  writeFileSync(file, b.replace('return 2', 'return 999') + a);
  expect(checkAnchor(anchor)).toEqual({ fresh: true });
  writeFileSync(file, b + a.replace('return 1', 'return 100'));
  expect(checkAnchor(anchor)).toMatchObject({ fresh: false, reason: 'symbol body changed' });
});

test('wrong classes and repeated qualified scopes never resolve by method name alone', () => {
  const source = 'class Money:\n    def from_float(self):\n        return 1\n';
  expect(resolveSymbol(file, source, 'Other.from_float')).toBeNull();
  expect(resolveSymbol(file, source + source, 'Money.from_float')).toBeNull();
  writeFileSync(file, source);
  expect(writeHarvested(graph, [finding('Other.from_float')], { projectRoot: workspace })).toHaveLength(0);
});

test('nested classes, async methods and tab indentation resolve exact lexical scopes', () => {
  const source = 'class Outer:\n\tclass Inner:\n\t\tasync def load(self):\n\t\t\treturn 3\n';
  expect(resolveSymbol(file, source, 'Outer.Inner.load')).toMatchObject({ name: 'Outer.Inner.load', line: 3 });
  expect(resolveSymbol(file, source, 'Outer.load')).toBeNull();
});

test('async defs leave legacy names, ordinals and spans exactly as stored graphs know them', () => {
  const source = 'class A:\n    async def handle(self):\n        return 1\nclass B:\n    def handle(self):\n        return 2\n';
  expect(extractSymbols(file, source).map((s) => s.name)).toEqual(['A', 'B', 'handle']);
  expect(resolveSymbol(file, source, 'handle')).toMatchObject({ line: 5 });
  const before = 'def a():\n    return 1\nasync def b():\n    return 2\n';
  expect(resolveSymbol(file, before, 'a')).toMatchObject({ line: 1, endLine: 5 });
  expect(resolveSymbol(file, source, 'A.handle')).toMatchObject({ line: 2, endLine: 3 });
});

test('a function scope qualifies as name.<locals>, never as a class', () => {
  const source = 'def Money():\n    def from_float(v):\n        return v\n    return from_float\n';
  expect(resolveSymbol(file, source, 'Money.from_float')).toBeNull();
  expect(resolveSymbol(file, source, 'Money.<locals>.from_float')).toMatchObject({ line: 2, endLine: 3 });
});

test('a qualified alias is no caller of its own plain name', () => {
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return v\n');
  writeHarvested(graph, [finding('Money.from_float')], { projectRoot: workspace });
  const alias = nodeId('symbol', `${canonicalPath(file)}#Money.from_float`);
  expect(load(graph).edges.filter((e) => e.from === alias && e.edge === 'calls')).toEqual([]);
});

test('a re-index that names no qualified symbol still refreshes the tracked ones', () => {
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return v\n');
  writeHarvested(graph, [finding('Money.from_float')], { projectRoot: workspace });
  const id = nodeId('symbol', `${canonicalPath(file)}#Money.from_float`);
  const changed = 'class Money:\n    def from_float(cls, v):\n        return round(v)\n';
  writeFileSync(file, changed);
  indexFile(graph, file, changed);
  expect(checkAnchor(load(graph).nodes.get(id))).toEqual({ fresh: true });
});

test('a hand-curated qualified anchor is accepted like a harvested one', () => {
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return v\n');
  const created = create(graph, { claim: 'Conversion rounds.', anchors: [`${file}#Money.from_float`] });
  expect(created).not.toBeNull();
});

test('moving a method to another class invalidates its old qualified anchor', () => {
  writeFileSync(file, 'class Money:\n    def convert(self):\n        return 1\n');
  writeHarvested(graph, [finding('Money.convert')], { projectRoot: workspace });
  const anchor = load(graph).nodes.get(nodeId('symbol', `${canonicalPath(file)}#Money.convert`));
  writeFileSync(file, 'class Other:\n    def convert(self):\n        return 1\n');
  expect(checkAnchor(anchor)).toMatchObject({ fresh: false, reason: 'symbol no longer found' });
});

const decorated = [
  'class Money:',
  '    @staticmethod',
  '    # Dispatch metadata',
  '',
  '    @scale(',
  '        10,',
  '    )',
  '    def convert(value):',
  '        return value',
  '    @other(1)',
  '    def sibling(self):',
  '        return self',
].join('\n');

test('qualified snapshots include all decorators and retain the declaration location', () => {
  writeFileSync(file, decorated);
  writeHarvested(graph, [finding('Money.convert')], { projectRoot: workspace });
  const anchor = load(graph).nodes.get(nodeId('symbol', `${canonicalPath(file)}#Money.convert`));
  expect(anchor.line).toBe(8);
  writeFileSync(file, decorated.replace('@other(1)', '@other(2)'));
  expect(checkAnchor(anchor)).toEqual({ fresh: true });
  for (const after of [decorated.replace('@staticmethod', '@classmethod'), decorated.replace('10,', '20,')]) {
    writeFileSync(file, after);
    expect(checkAnchor(anchor)).toMatchObject({ fresh: false, reason: 'symbol body changed' });
  }
});

test.each(['paired', 'after-only'])('%s write invalidation checks the exact qualified span', mode => {
  writeFileSync(file, decorated);
  writeHarvested(graph, [finding('Money.convert')], { projectRoot: workspace });
  const change = (before, after) => {
    writeFileSync(file, after);
    return mode === 'paired' ? invalidateOnWrite(graph, load(graph), file, before, after)
      : invalidateChangedAnchors(graph, load(graph), file);
  };
  const siblingEdit = decorated.replace('@other(1)', '@other(2)');
  expect(change(decorated, siblingEdit)).toEqual([]);
  expect(change(siblingEdit, siblingEdit.replace('@staticmethod', '@classmethod'))).toHaveLength(1);
  const refreshed = load(graph).nodes.get(nodeId('symbol', `${canonicalPath(file)}#Money.convert`));
  expect(checkAnchor(refreshed)).toEqual({ fresh: true });
});

test('a dedented conditional ends a class and its last method', () => {
  const source = 'class A:\n    def actual(self):\n        return 1\nif True:\n    def standalone():\n        return 2\n';
  expect(resolveSymbol(file, source, 'A.standalone')).toBeNull();
  expect(resolveSymbol(file, source, 'A.actual')).toMatchObject({ line: 2, endLine: 3 });
  writeFileSync(file, source);
  expect(writeHarvested(graph, [finding('A.standalone')], { projectRoot: workspace })).toHaveLength(0);
});

test('strings, comments and continued expressions do not end a suite or create declarations', () => {
  const source = [
    'class A:', '    doc = """', 'if True:', '    def fake():', '"""',
    '    value = (', '1 + 2', ')', '# comment', '    if True:',
    '        async def actual(self):', '            return 3',
  ].join('\n');
  expect(resolveSymbol(file, source, 'A.fake')).toBeNull();
  expect(resolveSymbol(file, source, 'A.actual')).toMatchObject({ line: 11, endLine: 12 });
});

test.each(['', '\n    def other(self):\n        return 0'])(
  'a method anchor includes executable lines after declaration-like string content', (sibling) => {
    const body = [
      'class A:', '    def actual(self):', '        text = """', '    def fake():',
      '"""', '        return 5',
    ].join('\n');
    writeFileSync(file, body + sibling);
    writeHarvested(graph, [finding('A.actual')], { projectRoot: workspace });
    const anchor = load(graph).nodes.get(nodeId('symbol', `${canonicalPath(file)}#A.actual`));
    expect(checkAnchor(anchor)).toEqual({ fresh: true });
    writeFileSync(file, body.replace('return 5', 'return 6') + sibling);
    expect(checkAnchor(anchor)).toMatchObject({ fresh: false, reason: 'symbol body changed' });
  });

test('a renamed class cannot take a new claim through the historical node', () => {
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return v\n');
  expect(create(graph, { claim: 'Conversion rounds.', anchors: [`${file}#Money.from_float`] })).not.toBeNull();
  writeFileSync(file, 'class Other:\n    def from_float(cls, v):\n        return v\n');
  expect(load(graph).nodes.has(nodeId('symbol', `${canonicalPath(file)}#Money.from_float`))).toBe(true);
  expect(create(graph, { claim: 'Conversion truncates.', anchors: [`${file}#Money.from_float`] })).toBeNull();
  expect(writeHarvested(graph, [finding('Money.from_float')], { projectRoot: workspace })).toHaveLength(0);
});

test.each([
  ['a 3.12 f-string field quoting its own delimiter', '    print(f"{data["#"]}")'],
  ['a nested format spec with a quote fill', "    print(f\"{v:'>{width}}\", rf'{d[\"}\"]}')"],
  ['an ordinary comment outside any string (control)', '    x = 1  # (not code'],
])('%s does not hide later declarations', (_, line) => {
  const source = `class Money:\n    def before(self):\n${line}\n    def from_float(self):\n        return 1\n`;
  expect(resolveSymbol(file, source, 'Money.from_float')).toMatchObject({ line: 4, endLine: 5 });
});

test('identifiers are read whole and NFKC-normalized as Python does', () => {
  const source = 'class Money:\n    def café(self):\n        return 1\n';
  expect(resolveSymbol(file, source, 'Money.caf')).toBeNull();
  expect(resolveSymbol(file, source, 'Money.café')).toMatchObject({ name: 'Money.café', line: 2 });
  expect(resolveSymbol(file, source, 'Money.cafe\u0301')).toMatchObject({ name: 'Money.cafe\u0301', line: 2 });
  expect(resolveSymbol(file, 'class Money:\n    def ﬁx(self):\n        return 1\n', 'Money.fix')).toMatchObject({ line: 2 });
});

test.each([
  ['backslash-continued', 'class Money:\n    def \\\n        from_float(self):\n        return 1\n'],
  ['one-line (control)', 'class Money:\n    def from_float(self):\n        return 1\n'],
])('a %s declaration header resolves at its first physical line', (_, source) => {
  const found = resolveSymbol(file, source, 'Money.from_float');
  expect(found).toMatchObject({ line: 2 });
  expect(spanText(source, found).split('\n')[0]).toBe(source.split('\n')[1]);
});

test('a section comment after a method is not part of its hash', () => {
  const method = 'class Money:\n    def from_float(self):\n        # inside the suite\n        x = 1\n        return x\n';
  const span = (comment) => {
    const source = `${method}\n# ${comment}\nclass Tax:\n    pass\n`;
    return spanText(source, resolveSymbol(file, source, 'Money.from_float'));
  };
  expect(span('Tax helpers')).toBe(method.trimEnd().split('\n').slice(1).join('\n'));
  expect(span('Tax helpers, renamed')).toBe(span('Tax helpers'));
  const docstring = 'class Money:\n    def from_float(self):\n        """\n# not a comment\n"""\n';
  expect(resolveSymbol(file, docstring, 'Money.from_float')).toMatchObject({ endLine: 5 });
});

test('a rejected refresh of an existing symbol is reported as not current', () => {
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return v\n');
  const first = new Map();
  indexFile(graph, file, undefined, { requestedSymbols: ['Money.from_float'], indexedSymbols: first });
  expect(first.get('Money.from_float')).toBe(true);
  const key = nodeId('symbol', `${canonicalPath(file)}#Money.from_float`);
  const before = load(graph).nodes.get(key).hash;
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return round(v)\n');
  const second = new Map();
  process.env.TOKEN_OPTIMIZER_WIKI_DISABLED = '1';
  try {
    indexFile(graph, file, undefined, { requestedSymbols: ['Money.from_float'], indexedSymbols: second });
  } finally {
    delete process.env.TOKEN_OPTIMIZER_WIKI_DISABLED;
  }
  expect(second.get('Money.from_float')).toBe(false);
  expect(load(graph).nodes.get(key).hash).toBe(before);
});

test('a bulk pass reuses one qualified-name index across files', () => {
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return v\n');
  writeHarvested(graph, [finding('Money.from_float')], { projectRoot: workspace });
  const index = qualifiedNameIndex(load(graph));
  expect([...index.get(canonicalPath(file))]).toEqual(['Money.from_float']);
  const names = new Map();
  indexFile(graph, file, undefined, { qualifiedIndex: index, indexedSymbols: names });
  expect(names.get('Money.from_float')).toBe(true);
  const other = join(workspace, 'other.py');
  writeFileSync(other, 'class Tax:\n    def rate(self):\n        return 1\n');
  indexFile(graph, other, undefined, { requestedSymbols: ['Tax.rate'], qualifiedIndex: index });
  expect([...index.get(canonicalPath(other))]).toEqual(['Tax.rate']);
});

test('an initial BOM, CRLF continuations and form feeds do not hide declarations', () => {
  expect(resolveSymbol(file, '\uFEFFclass Money:\n    def from_float(self):\n        return 1\n', 'Money.from_float'))
    .toMatchObject({ line: 2 });
  const crlf = 'class Money:\r\n    def \\\r\n        from_float(self):\r\n        return 1\r\n';
  expect(resolveSymbol(file, crlf, 'Money.from_float')).toMatchObject({ line: 2, endLine: 4 });
  expect(resolveSymbol(file, '\fclass C:\n    def m(self):\n        return 1\n', 'C.m')).toMatchObject({ line: 2 });
});

test.each([
  ['a raw f-string field after a backslash', String.raw`    print(rf"\{data["#"]}")`],
  ['a field after an escaped backslash', String.raw`    print(f"\\{data["#"]}")`],
  ['a named unicode escape (not a field)', String.raw`    print(f"\N{BULLET} {data["#"]}")`],
])('%s does not hide later declarations', (_, line) => {
  const source = `class Money:\n    def before(self):\n${line}\n    def from_float(self):\n        return 1\n`;
  expect(resolveSymbol(file, source, 'Money.from_float')).toMatchObject({ line: 4, endLine: 5 });
});

test('every tracked spelling of one declaration resolves to the same span', () => {
  const source = 'class Money:\n    def café(self):\n        return 1\n';
  const found = extractSymbols(file, source, ['Money.café', 'Money.cafe\u0301']).filter((s) => s.qualified);
  expect(found.map((s) => s.name).sort()).toEqual(['Money.cafe\u0301', 'Money.café'].sort());
  expect(new Set(found.map((s) => `${s.line}-${s.endLine}`)).size).toBe(1);
});

test('a rebound owner class makes its methods ambiguous', () => {
  const source = 'class Money:\n    def from_float(self):\n        return 1\n\nclass Money:\n    pass\n';
  expect(resolveSymbol(file, source, 'Money.from_float')).toBeNull();
  expect(resolveSymbol(file, source.replace('class Money:\n    pass', 'class Other:\n    pass'), 'Money.from_float'))
    .toMatchObject({ line: 2 });
});

test('a tracked name is found without a full graph load', () => {
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return v\n');
  writeHarvested(graph, [finding('Money.from_float')], { projectRoot: workspace });
  const nodes = [...loadSymbolsOf(graph, canonicalPath(file)).values()];
  expect(nodes.map((n) => n.name)).toContain('Money.from_float');
  expect(nodes.every((n) => n.kind === 'symbol' && n.file === canonicalPath(file))).toBe(true);
  writeFileSync(file, 'class Money:\n    def from_float(cls, v):\n        return round(v)\n');
  const names = new Map();
  indexFile(graph, file, undefined, { indexedSymbols: names });
  expect(names.get('Money.from_float')).toBe(true);
});

test.each([
  ['a keyword before a plain string', "    if'{':\n        pass"],
  ['a raw f-string (control)', '    x = rf"{value}"'],
  ['a byte string (control)', "    x = b'{'"],
])('%s keeps later declarations visible', (_, line) => {
  const source = `class Money:\n    def before(self):\n${line}\n    def from_float(self):\n        return 1\n`;
  const at = source.split('\n').indexOf('    def from_float(self):') + 1;
  expect(resolveSymbol(file, source, 'Money.from_float')).toMatchObject({ line: at });
});

test('form feeds between declaration tokens are separators', () => {
  expect(resolveSymbol(file, 'class Money:\n    def\ffrom_float(self):\n        return 1\n', 'Money.from_float'))
    .toMatchObject({ line: 2 });
  expect(resolveSymbol(file, 'class Money:\n    async\fdef from_float(self):\n        return 1\n', 'Money.from_float'))
    .toMatchObject({ line: 2 });
});

test('a fullwidth stop is not a scope separator', () => {
  const source = 'class Outer:\n    class Inner:\n        def run(self):\n            return 1\n';
  expect(resolveSymbol(file, source, 'Outer.Inner.run')).toMatchObject({ line: 3 });
  expect(resolveSymbol(file, source, 'Outer.Inner\uFF0Erun')).toBeNull();
});

test('a decorator after a continuation-only line starts the span', () => {
  const source = 'class Money:\n    \\\n    @staticmethod\n    def from_float(v):\n        return v\n';
  const found = resolveSymbol(file, source, 'Money.from_float');
  expect(found).toMatchObject({ startLine: 2, line: 4 });
  const changed = source.replace('@staticmethod', '@classmethod');
  expect(spanText(changed, resolveSymbol(file, changed, 'Money.from_float')))
    .not.toBe(spanText(source, found));
});

test('a CRLF method at end of file keeps its hash when the file grows', () => {
  const method = 'class C:\r\n    def m(self):\r\n        return 1';
  const grown = method + '\r\nclass D:\r\n    pass\r\n';
  const span = (source) => spanText(source, resolveSymbol(file, source, 'C.m'));
  expect(span(grown)).toBe(span(method));
  expect(span(grown)).toBe('    def m(self):\r\n        return 1');
});

test('a section comment ends the span even when a deeper comment follows it', () => {
  const body = 'class Money:\n    def from_float(self):\n        pass\n';
  const span = (section) => {
    const source = `${body}# ${section}\n        # note\nclass Tax:\n    pass\n`;
    return spanText(source, resolveSymbol(file, source, 'Money.from_float'));
  };
  expect(span('next section')).toBe('    def from_float(self):\n        pass');
  expect(span('renamed section')).toBe(span('next section'));
  const deeper = `${body}        # trailing note\nclass Tax:\n    pass\n`;
  expect(spanText(deeper, resolveSymbol(file, deeper, 'Money.from_float')))
    .toBe('    def from_float(self):\n        pass\n        # trailing note');
});

test('a comment-only joined line keeps the decorator above it', () => {
  const source = 'class C:\n    @staticmethod\n    \\\n    # comment\n    def m(self): return 1\n';
  const found = resolveSymbol(file, source, 'C.m');
  expect(found).toMatchObject({ startLine: 2, line: 5 });
  const changed = source.replace('@staticmethod', '@classmethod');
  expect(spanText(changed, resolveSymbol(file, changed, 'C.m'))).not.toBe(spanText(source, found));
});

describe('a flat root reports why its traversal stopped', () => {
  const flatRoot = (count) => {
    const root = join(workspace, 'proj');
    mkdirSync(root);
    for (let i = 0; i < count; i++) writeFileSync(join(root, `m${i}.py`), `class M${i}:\n    pass\n`);
    return root;
  };

  test('a deadline reached while folding the first Python file is a deadline', () => {
    const root = flatRoot(1);
    // Frozen until the traversal has read the directory and reached the file;
    // the fold itself then crosses the deadline.
    let calls = 0;
    const now = () => (++calls <= 3 ? 0 : 1e12);
    const result = seedProject(graph, root, { budgetMs: 1000, now });
    expect(result).toMatchObject({ files: 0, stopped: 'deadline' });
  });

  test('a file cap reached inside the last directory is a file cap', () => {
    const root = flatRoot(3);
    const result = seedProject(graph, root, { maxFiles: 1, budgetMs: 60_000, now: () => 0 });
    expect(result).toMatchObject({ files: 1, stopped: 'file-cap' });
  });
});
