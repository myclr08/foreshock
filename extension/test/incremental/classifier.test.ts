import { describe, expect, it } from 'vitest';
import { classifyTestFileChange, type FileChange } from '../../src/incremental/classifier';
import { fixture, testClass } from './helpers';

const EXISTING = `    private readonly Calc _calc = new();

    public CalcTests(ITestOutputHelper output) { }

    [Fact]
    public void Adds()
    {
        Assert.Equal(3, _calc.Add(1, 2));
    }

    [Theory]
    [InlineData(1)]
    public void Negates(int x) => Assert.Equal(-x, _calc.Negate(x));
`;

const NEW_FACT = `
    [Fact]
    public void Subtracts()
    {
        Assert.Equal(1, _calc.Subtract(3, 2));
    }
`;

function additive(change: FileChange): { selectors: string[]; added: string[] } {
  if (change.kind !== 'additive') {
    throw new Error(`expected additive, got ${JSON.stringify(change)}`);
  }
  return {
    selectors: change.selectors.map((s) => `${s.namespace}|${s.types.map((t) => `${t.name}/${t.arity}`).join('+')}|${s.member ?? '*'}`),
    added: change.added,
  };
}

function modified(change: FileChange): string {
  if (change.kind !== 'modified') {
    throw new Error(`expected modified, got ${JSON.stringify(change)}`);
  }
  return change.reason;
}

const before = testClass(EXISTING);

describe('classifier: pure structural additions', () => {
  it('a new test method at the end of a class', () => {
    const result = additive(classifyTestFileChange(before, testClass(EXISTING + NEW_FACT)));
    expect(result.selectors).toEqual(['Sample.Tests|CalcTests/0|Subtracts']);
    expect(result.added).toEqual(['Sample.Tests.CalcTests.Subtracts']);
  });

  it('a new test method between existing members', () => {
    const members = EXISTING.replace('    [Theory]', `${NEW_FACT}\n    [Theory]`);
    expect(additive(classifyTestFileChange(before, testClass(members))).selectors).toEqual(['Sample.Tests|CalcTests/0|Subtracts']);
  });

  it('a new test at the very start of the class body', () => {
    expect(additive(classifyTestFileChange(before, testClass(NEW_FACT + EXISTING))).selectors).toEqual(['Sample.Tests|CalcTests/0|Subtracts']);
  });

  it('a new theory with several data attributes and a new data property', () => {
    const add = `
    public static IEnumerable<object[]> Pairs => new[] { new object[] { 1, 2 } };

    [Theory]
    [MemberData(nameof(Pairs))]
    [InlineData(5, 6)]
    public void Multiplies(int a, int b) { Assert.True(_calc.Multiply(a, b) > 0); }
`;
    expect(additive(classifyTestFileChange(before, testClass(EXISTING + add))).selectors).toEqual(['Sample.Tests|CalcTests/0|Multiplies']);
  });

  it('comment and whitespace changes count as unchanged', () => {
    const reformatted = testClass(EXISTING.replace('Assert.Equal(3, _calc.Add(1, 2));', '// checks addition\n        Assert.Equal(  3,_calc.Add(1, 2) );'));
    expect(classifyTestFileChange(before, reformatted)).toEqual({ kind: 'unchanged' });
  });

  it('a helper method without attributes is additive but selects no tests', () => {
    const add = '\n    private static int Twice(int x) => x * 2;\n';
    expect(additive(classifyTestFileChange(before, testClass(EXISTING + add)))).toEqual({ selectors: [], added: [] });
  });

  it('a new nested test class inside an existing class', () => {
    const add = '\n    public class WhenEmpty\n    {\n        [Fact] public void IsZero() { }\n    }\n';
    expect(additive(classifyTestFileChange(before, testClass(EXISTING + add))).selectors).toEqual(['Sample.Tests|CalcTests/0+WhenEmpty/0|*']);
  });

  it('a new top-level test class in an existing file (file-scoped namespace)', () => {
    const after = before + '\npublic class MoreTests\n{\n    [Fact] public void Works() { }\n}\n';
    expect(additive(classifyTestFileChange(before, after)).selectors).toEqual(['Sample.Tests|MoreTests/0|*']);
  });

  it('a new class, a new nested class and a new generic class in a new file with block namespaces', () => {
    const result = additive(classifyTestFileChange(undefined, fixture('classifier', 'NewFile.cs')));
    expect(result.selectors).toEqual([
      'Sample.Tests.Extra|ExtraTests/0|*',
      'Sample.Tests.Extra|ExtraTests/0+Inner/0|*',
      'Sample.Tests.Extra|GenericFixture/1|*',
      'Sample.Tests.Extra.Deep|DerivedTests/0|*',
    ]);
  });

  it('a new class that only inherits tests from an existing base class is selected', () => {
    const after = before + '\npublic class SqlCalcTests : CalcTestsBase { }\n';
    expect(additive(classifyTestFileChange(before, after)).selectors).toEqual(['Sample.Tests|SqlCalcTests/0|*']);
  });

  it('a new plain helper class (no attributes, no base) selects nothing', () => {
    const after = before + '\ninternal static class Builders { public static int Make() => 1; }\n';
    expect(additive(classifyTestFileChange(before, after)).selectors).toEqual([]);
  });

  it('a new block namespace with its own using directive in an existing file', () => {
    const old = 'using Xunit;\nnamespace A { public class T1 { [Fact] public void X() { } } }\n';
    const after = old + 'namespace B { using System.Linq; public class T2 { [Fact] public void Y() { } } }\n';
    expect(additive(classifyTestFileChange(old, after)).selectors).toEqual(['B|T2/0|*']);
  });

  it('a new test in a generic class and in a nested class of an existing file', () => {
    const old = 'namespace N { public class G<T> { [Test] public void A() { } public class In { [Test] public void B() { } } } }';
    const after = 'namespace N { public class G<T> { [Test] public void A() { } [Test] public void A2() { } public class In { [Test] public void B() { } [Test] public void B2() { } } } }';
    expect(additive(classifyTestFileChange(old, after)).selectors).toEqual(['N|G/1+In/0|B2', 'N|G/1|A2']);
  });

  it('new members in a partial class part are allowed when the declaration is plain', () => {
    const result = additive(classifyTestFileChange(undefined, 'namespace N;\npublic partial class CalcTests\n{\n    [Fact] public void FromPart() { }\n}\n'));
    expect(result.selectors).toEqual(['N|CalcTests/0|FromPart']);
  });

  it('region lines around new tests are allowed', () => {
    const add = `\n    #region New tests${NEW_FACT}    #endregion\n`;
    expect(additive(classifyTestFileChange(before, testClass(EXISTING + add))).selectors).toEqual(['Sample.Tests|CalcTests/0|Subtracts']);
  });

  it('records and structs as new types', () => {
    const after = before + '\npublic record RecordTests { [Fact] public void R() { } }\n';
    expect(additive(classifyTestFileChange(before, after)).selectors).toEqual(['Sample.Tests|RecordTests/0|*']);
  });

  it('works on fixture pair: methods added around #if blocks and tricky literals', () => {
    const result = additive(classifyTestFileChange(fixture('classifier', 'Tricky.old.cs'), fixture('classifier', 'Tricky.new.cs')));
    expect(result.selectors).toEqual(['Sample.Tests|TrickyTests/0|NewAfterRaw', 'Sample.Tests|TrickyTests/0|NewAtEnd']);
  });
});

describe('classifier: changes that need the whole project', () => {
  it('an edit inside an existing test body', () => {
    const after = testClass(EXISTING.replace('_calc.Add(1, 2)', '_calc.Add(2, 1)'));
    expect(modified(classifyTestFileChange(before, after))).toMatch(/existing member 'Adds'.*changed/);
  });

  it('an edit inside an existing expression-bodied test', () => {
    const after = testClass(EXISTING.replace('_calc.Negate(x)', '_calc.Negate(x + 0)'));
    expect(modified(classifyTestFileChange(before, after))).toMatch(/Negates/);
  });

  it('a deleted test', () => {
    const after = testClass(EXISTING.replace(/ {4}\[Fact\]\n {4}public void Adds\(\)\n {4}\{\n.*\n {4}\}\n/, ''));
    expect(modified(classifyTestFileChange(before, after))).toMatch(/'Adds'.*removed/);
  });

  it('a changed attribute such as Skip', () => {
    const after = testClass(EXISTING.replace('[Fact]', '[Fact(Skip = "flaky")]'));
    expect(modified(classifyTestFileChange(before, after))).toMatch(/Adds/);
  });

  it('an attribute added to an existing member', () => {
    const after = testClass(EXISTING.replace('    [Fact]\n', '    [Fact]\n    [Trait("Category", "Slow")]\n'));
    expect(modified(classifyTestFileChange(before, after))).toMatch(/Adds/);
  });

  it('a new InlineData row on an existing theory', () => {
    const after = testClass(EXISTING.replace('[InlineData(1)]', '[InlineData(1)]\n    [InlineData(2)]'));
    expect(modified(classifyTestFileChange(before, after))).toMatch(/Negates/);
  });

  it('a changed field initializer or constructor (fixture setup)', () => {
    expect(modified(classifyTestFileChange(before, testClass(EXISTING.replace('new();', 'new() { Precision = 3 };'))))).toMatch(/_calc/);
    expect(modified(classifyTestFileChange(before, testClass(EXISTING.replace('{ }', '{ output.WriteLine("x"); }'))))).toMatch(/CalcTests/);
  });

  it('a new field', () => {
    expect(modified(classifyTestFileChange(before, testClass(EXISTING + '\n    private static int _counter = Init();\n')))).toMatch(/field was added/);
  });

  it('a new constructor, finalizer or static constructor', () => {
    expect(modified(classifyTestFileChange(before, testClass(EXISTING + '\n    static CalcTests() { }\n')))).toMatch(/constructor/);
    expect(modified(classifyTestFileChange(before, testClass(EXISTING + '\n    ~CalcTests() { }\n')))).toMatch(/finalizer/);
  });

  it('a new property with an initializer', () => {
    expect(modified(classifyTestFileChange(before, testClass(EXISTING + '\n    public int Seed { get; } = Random.Shared.Next();\n')))).toMatch(/initializer/);
  });

  it('a new Dispose / InitializeAsync / DisposeAsync', () => {
    for (const method of ['public void Dispose() { }', 'public Task InitializeAsync() => Task.CompletedTask;', 'public ValueTask DisposeAsync() => default;']) {
      expect(modified(classifyTestFileChange(before, testClass(EXISTING + `\n    ${method}\n`)))).toMatch(/lifecycle/);
    }
  });

  it('a new setup method (NUnit, MSTest, TUnit)', () => {
    for (const attr of ['SetUp', 'TearDown', 'OneTimeSetUp', 'TestInitialize', 'ClassInitialize', 'Before(Test)']) {
      expect(modified(classifyTestFileChange(before, testClass(EXISTING + `\n    [${attr}] public void Init() { }\n`)))).toMatch(/setup\/teardown/);
    }
  });

  it('a new override or new-modifier member', () => {
    expect(modified(classifyTestFileChange(before, testClass(EXISTING + '\n    protected override void Configure() { }\n')))).toMatch(/'override'/);
    expect(modified(classifyTestFileChange(before, testClass(EXISTING + '\n    public new void Reset() { }\n')))).toMatch(/'new'/);
  });

  it('class-level changes: base class, IClassFixture, IAsyncLifetime, attributes', () => {
    const variants = [
      'public class CalcTests : IClassFixture<DbFixture>',
      'public class CalcTests : IAsyncLifetime',
      'public class CalcTests : TestBase',
      '[Collection("Db")]\npublic class CalcTests',
      'public sealed class CalcTests',
    ];
    for (const header of variants) {
      expect(modified(classifyTestFileChange(before, testClass(EXISTING + NEW_FACT, header)))).toMatch(/declaration of existing class 'CalcTests' \(line \d+\) changed/);
    }
  });

  it('a new assembly-level attribute', () => {
    expect(modified(classifyTestFileChange(before, '[assembly: CollectionBehavior(DisableTestParallelization = true)]\n' + before))).toMatch(/assembly-level/);
  });

  it('a new using directive in an existing scope', () => {
    expect(modified(classifyTestFileChange(before, 'using System.Linq;\n' + before))).toMatch(/using directive/);
  });

  it('a new global using, even in a new file', () => {
    expect(modified(classifyTestFileChange(undefined, 'global using Xunit;\n'))).toMatch(/global using/);
  });

  it('new code with module initializers, NUnit SetUpFixture, MSTest AssemblyInitialize, xUnit CollectionDefinition', () => {
    const cases = [
      'internal static class Init { [ModuleInitializer] internal static void Run() { } }',
      '[SetUpFixture] public class GlobalSetup { [OneTimeSetUp] public void Go() { } }',
      '[TestClass] public class AsmInit { [AssemblyInitialize] public static void Go(TestContext c) { } }',
      '[CollectionDefinition("Db")] public class DbCollection : ICollectionFixture<DbFixture> { }',
      'public class Hooks { [Before(Assembly)] public static void Go() { } }',
      'public class Hooks { [BeforeEvery(Test)] public static void Go() { } }',
    ];
    for (const add of cases) {
      expect(modified(classifyTestFileChange(undefined, `namespace N;\n${add}\n`))).toMatch(/affects/);
    }
  });

  it('a partial part that adds attributes or base types to a type', () => {
    expect(modified(classifyTestFileChange(undefined, 'namespace N; public partial class CalcTests : IDisposable { }'))).toMatch(/partial/);
    expect(modified(classifyTestFileChange(undefined, 'namespace N; [Collection("x")] public partial class CalcTests { }'))).toMatch(/partial/);
  });

  it('a new test in a class other test classes inherit from', () => {
    const old = 'namespace N; public abstract class RepoTests { [Fact] public void A() { } }';
    expect(modified(classifyTestFileChange(old, old.replace('{ } }', '{ } [Fact] public void B() { } }')))).toMatch(/inherit/);
    const plain = 'namespace N; public class RepoTests { [Fact] public void A() { } }';
    expect(modified(classifyTestFileChange(plain, plain.replace('{ } }', '{ } [Fact] public void B() { } }'), { baseTypeNames: new Set(['RepoTests']) }))).toMatch(/inherit/);
  });

  it('reordered members', () => {
    const reordered = testClass(EXISTING.replace(/( {4}\[Fact\][\s\S]*?\n {4}\}\n)\n( {4}\[Theory\][\s\S]*)$/, '$2\n$1'));
    expect(reordered).not.toBe(before);
    expect(classifyTestFileChange(before, reordered).kind).toBe('modified');
  });

  it('new preprocessor conditions in an existing file', () => {
    const add = `\n#if DEBUG${NEW_FACT}#endif\n`;
    expect(modified(classifyTestFileChange(before, testClass(EXISTING + add)))).toMatch(/preprocessor/);
  });

  it('a changed namespace', () => {
    expect(classifyTestFileChange(before, before.replace('namespace Sample.Tests;', 'namespace Sample.Other;')).kind).toBe('modified');
  });

  it('files that cannot be scanned', () => {
    expect(modified(classifyTestFileChange(before, before + '\npublic class Broken {'))).toMatch(/could not be scanned/);
    expect(modified(classifyTestFileChange('class X { void M() { ', before))).toMatch(/previous version/);
  });

  it('top-level statements added to a file', () => {
    expect(modified(classifyTestFileChange(before, before + '\nConsole.WriteLine("x");\n'))).toMatch(/outside a type/);
  });

  it('a changed enum or delegate', () => {
    const old = 'namespace N; public enum E { A, B } public class T { [Fact] public void X() { } }';
    expect(modified(classifyTestFileChange(old, old.replace('A, B', 'A, B, C')))).toMatch(/enum 'E'/);
  });
});
