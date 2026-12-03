import { describe, expect, it } from 'vitest';
import { CSharpScanError, tokenizeCSharp } from '../../src/incremental/csharpLexer';
import { baseTypeNames, declaredTypes, scanCSharp, type Item, type MemberItem, type TypeItem } from '../../src/incremental/csharpStructure';
import { fixture } from './helpers';

const code = (src: string): string[] => tokenizeCSharp(src).filter((t) => t.kind !== 'directive').map((t) => t.text);
const kinds = (src: string): string[] => tokenizeCSharp(src).map((t) => `${t.kind}:${t.text}`);

function types(src: string): TypeItem[] {
  return declaredTypes(scanCSharp(src)).map((d) => d.type);
}

function members(type: TypeItem): MemberItem[] {
  return type.members.filter((m): m is MemberItem => m.kind === 'member');
}

describe('C# lexer', () => {
  it('drops comments and whitespace', () => {
    expect(code('a /* { */ b // }\n c')).toEqual(['a', 'b', 'c']);
  });

  it('keeps braces inside regular, verbatim and char literals out of the code', () => {
    expect(code('x = "}{\\"}"; y = @"C:\\{ ""}"" "; z = \'{\'; w = \'\\\'\';')).toEqual([
      'x', '=', '"}{\\"}"', ';', 'y', '=', '@"C:\\{ ""}"" "', ';', 'z', '=', "'{'", ';', 'w', '=', "'\\''", ';',
    ]);
  });

  it('handles interpolated strings with nested holes, strings and format specifiers', () => {
    const src = 'var s = $"a {b} {{lit}} {c.ToString("}")} {d:N2} {new { X = "}" }.X} {global::System.Math.PI}";';
    const tokens = tokenizeCSharp(src);
    expect(tokens.filter((t) => t.kind === 'string')).toHaveLength(1);
    expect(tokens[tokens.length - 1].text).toBe(';');
  });

  it('handles verbatim interpolated strings in both prefix orders', () => {
    expect(code('a = $@"x ""{y}"" }}"; b = @$"{"}"}";')).toEqual(['a', '=', '$@"x ""{y}"" }}"', ';', 'b', '=', '@$"{"}"}"', ';']);
  });

  it('handles raw string literals, including quotes and braces inside', () => {
    const src = 'var a = """\n  { "quoted" } ""\n  """;\nvar b = """"x""" y"""";';
    expect(code(src)).toEqual(['var', 'a', '=', '"""\n  { "quoted" } ""\n  """', ';', 'var', 'b', '=', '""""x""" y""""', ';']);
  });

  it('handles interpolated raw strings with multiple dollars', () => {
    const src = 'var j = $$"""{ "name": "{{name}}", "n": {{n + 1}} }""";';
    expect(code(src)).toEqual(['var', 'j', '=', '$$"""{ "name": "{{name}}", "n": {{n + 1}} }"""', ';']);
    expect(code('var k = $"""{x}{{y}}""";')).toEqual(['var', 'k', '=', '$"""{x}{{y}}"""', ';']);
  });

  it('handles UTF-8 string literals and empty strings', () => {
    expect(code('ReadOnlySpan<byte> u = "{"u8; var e = ""; var f = $"";')).toContain('"{"u8');
  });

  it('turns preprocessor lines into directive tokens', () => {
    expect(kinds('#if DEBUG // c\nint x;\n  #  region  Tests here\n#endregion')).toEqual([
      'directive:#if DEBUG', 'ident:int', 'ident:x', 'punct:;', 'directive:#region Tests here', 'directive:#endregion',
    ]);
  });

  it('does not treat # inside a line as a directive', () => {
    expect(kinds('var x = "#if"; // #endif')).toEqual(['ident:var', 'ident:x', 'punct:=', 'string:"#if"', 'punct:;']);
  });

  it('reads verbatim identifiers, numbers and multi-character operators', () => {
    expect(code('@class x = 1_000.5e-3m; a ??= b => c; i[1..2]')).toEqual(['@class', 'x', '=', '1_000.5e-3m', ';', 'a', '??=', 'b', '=>', 'c', ';', 'i', '[', '1', '..', '2', ']']);
  });

  it('reports unterminated literals and comments', () => {
    expect(() => tokenizeCSharp('x = "abc')).toThrow(CSharpScanError);
    expect(() => tokenizeCSharp('/* never closed')).toThrow(CSharpScanError);
    expect(() => tokenizeCSharp('x = """ never')).toThrow(CSharpScanError);
    expect(() => tokenizeCSharp('x = $"{ y ')).toThrow(CSharpScanError);
  });
});

describe('C# structure', () => {
  it('finds types and members in a file-scoped namespace', () => {
    const [type] = types(fixture('scanner', 'FileScoped.cs'));
    expect(type.name).toBe('CalculatorTests');
    expect(members(type).map((m) => `${m.memberKind}:${m.name}`)).toEqual([
      'field:_calc',
      'constructor:CalculatorTests',
      'method:Adds',
      'method:Divides',
      'property:Cases',
      'method:Helper',
    ]);
    expect(members(type)[2].attributes.map((a) => a.name)).toEqual(['Fact']);
    expect(members(type)[3].attributes.map((a) => a.name)).toEqual(['Theory', 'InlineData', 'InlineData']);
  });

  it('finds nested, generic and block-namespace types', () => {
    const declared = declaredTypes(scanCSharp(fixture('scanner', 'Nested.cs')));
    expect(declared.map((d) => `${d.namespace}:${d.path.map((t) => `${t.name}/${t.arity}`).join('+')}`)).toEqual([
      'Outer.Inner:Container/0',
      'Outer.Inner:Container/0+Nested/0',
      'Outer.Inner:Container/0+Nested/0+Deeper/0',
      'Outer.Inner:Generic/2',
      'Outer.Inner:Generic/2+InGeneric/0',
      'Other:Point/0',
      'Other:Shape/0',
      'Other:Color/0',
      'Other:Handler/0',
    ]);
  });

  it('reads records, primary constructors and base lists', () => {
    const [point, shape] = types('namespace N; public record Point(int X, int Y); public sealed partial class Shape(int a) : Base(a), IClassFixture<Fx>, global::Xunit.IAsyncLifetime where T : class { }');
    expect(point.keyword).toBe('record');
    expect(point.hasParameterList).toBe(true);
    expect(point.members).toEqual([]);
    expect(shape.modifiers).toEqual(['public', 'sealed', 'partial']);
    expect(shape.hasBaseList).toBe(true);
    expect(baseTypeNames(shape)).toEqual(['Base', 'IClassFixture', 'IAsyncLifetime']);
  });

  it('classifies member kinds', () => {
    const [type] = types(`class C {
      int a, b;
      const int K = 1;
      public event Action E;
      public event Action F { add { } remove { } }
      public int P { get; set; } = 5;
      public int Q => 1;
      public int R { get => 1; }
      public int this[int i] => i;
      public (int, string) Tuple() => (1, "");
      public List<Dictionary<int, string>> Generic<T>() where T : class { return null; }
      public static C operator +(C x, C y) => x;
      public static implicit operator int(C c) => 0;
      static C() { }
      ~C() { }
      public C() : this(1) { }
      Func<int> f = () => { return 1; };
      int[] arr = { 1, 2 };
      void Local() { void Inner() { } }
      async Task<int> M2() => await Task.FromResult(1);
      int @event() => 0;
    }`);
    expect(members(type).map((m) => `${m.memberKind}:${m.name}${m.hasInitializer ? '=' : ''}`)).toEqual([
      'field:a',
      'field:K=',
      'event:E',
      'event:F',
      'property:P=',
      'property:Q',
      'property:R',
      'indexer:this[]',
      'method:Tuple',
      'method:Generic',
      'operator:operator',
      'operator:operator',
      'constructor:C',
      'destructor:~C',
      'constructor:C',
      'field:f=',
      'field:arr=',
      'method:Local',
      'method:M2',
      'method:event',
    ]);
  });

  it('keeps attributes with their member, including targets and generic attributes', () => {
    const [type] = types('class C { [Fact, Trait("a", "b")] [return: NotNull] [Xunit.InlineDataAttribute(1)] [My<int>] public object M() => null; }');
    expect(members(type)[0].attributes.map((a) => `${a.target ?? ''}:${a.name}(${a.args})`)).toEqual([':Fact()', ':Trait("a" , "b")', 'return:NotNull()', ':InlineData(1)', ':My()']);
  });

  it('scans tricky literals without losing structure', () => {
    const [type] = types(fixture('scanner', 'Literals.cs'));
    expect(members(type).map((m) => m.name)).toEqual(['Raw', 'Interpolated', 'Verbatim', 'Chars', 'RawInterpolated']);
  });

  it('keeps #if blocks as directive items between members', () => {
    const [type] = types(fixture('scanner', 'Preprocessor.cs'));
    expect(type.members.map((m: Item) => (m.kind === 'directive' ? m.text : `${m.kind}:${(m as MemberItem).name}`))).toEqual([
      'member:Always',
      '#if NET8_0_OR_GREATER',
      'member:OnlyNet8',
      '#else',
      'member:OnlyOld',
      '#endif',
      '#region Helpers',
      'member:Helper',
      '#endregion',
    ]);
  });

  it('reads usings, aliases and assembly attributes at file level', () => {
    const file = scanCSharp('extern alias X;\nglobal using System;\nusing static System.Math;\nusing A = B.C;\n[assembly: CollectionBehavior(DisableTestParallelization = true)]\nnamespace N { class C { } }');
    expect(file.items.map((i) => i.kind)).toEqual(['externAlias', 'using', 'using', 'using', 'assemblyAttribute', 'namespace']);
  });

  it('rejects unbalanced structure', () => {
    expect(() => scanCSharp('class C { void M() { }')).toThrow(CSharpScanError);
    expect(() => scanCSharp('class C { void M() } }')).toThrow(CSharpScanError);
    expect(() => scanCSharp('class C { int x }')).toThrow(CSharpScanError);
  });
});
