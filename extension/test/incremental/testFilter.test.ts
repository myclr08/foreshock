import { describe, expect, it } from 'vitest';
import { buildTestFilter, escapeFilterValue, selectorFragments, selectorTerm } from '../../src/incremental/testFilter';

describe('test filter', () => {
  it('selects one method with a contains term on Namespace.Class.Method', () => {
    expect(selectorTerm({ namespace: 'Sample.Tests', types: [{ name: 'CalcTests', arity: 0 }], member: 'Adds' })).toBe('FullyQualifiedName~Sample.Tests.CalcTests.Adds');
  });

  it('selects a whole new class with a trailing dot', () => {
    expect(selectorTerm({ namespace: 'Sample.Tests', types: [{ name: 'MoreTests', arity: 0 }] })).toBe('FullyQualifiedName~Sample.Tests.MoreTests.');
  });

  it('nested classes match both "+" and "." separators', () => {
    const selector = { namespace: 'N', types: [{ name: 'Outer', arity: 0 }, { name: 'Inner', arity: 0 }], member: 'M' };
    expect(selectorFragments(selector)).toEqual(['N.Outer', 'Inner.M']);
    expect(selectorTerm(selector)).toBe('(FullyQualifiedName~N.Outer&FullyQualifiedName~Inner.M)');
    for (const fqn of ['N.Outer+Inner.M', 'N.Outer.Inner.M']) {
      expect(selectorFragments(selector).every((f) => fqn.includes(f))).toBe(true);
    }
  });

  it('generic classes match closed names and arity suffixes', () => {
    const method = { namespace: 'N', types: [{ name: 'Fixture', arity: 1 }], member: 'M' };
    expect(selectorTerm(method)).toBe('(FullyQualifiedName~N.Fixture&FullyQualifiedName~.M)');
    for (const fqn of ['N.Fixture<Int32>.M', 'N.Fixture`1.M', 'N.Fixture<String>.M(1)']) {
      expect(selectorFragments(method).every((f) => fqn.includes(f))).toBe(true);
    }
    expect(selectorTerm({ namespace: 'N', types: [{ name: 'Fixture', arity: 2 }] })).toBe('FullyQualifiedName~N.Fixture');
  });

  it('parameterized names (NUnit TestCase) still contain the term', () => {
    const fragments = selectorFragments({ namespace: 'N', types: [{ name: 'C', arity: 0 }], member: 'M' });
    expect('N.C.M(1,2)'.includes(fragments[0])).toBe(true);
  });

  it('global namespace types', () => {
    expect(selectorTerm({ namespace: '', types: [{ name: 'C', arity: 0 }], member: 'M' })).toBe('FullyQualifiedName~C.M');
  });

  it('escapes filter operators', () => {
    expect(escapeFilterValue('a(b)c&d|e=f!g~h\\i')).toBe('a\\(b\\)c\\&d\\|e\\=f\\!g\\~h\\\\i');
  });

  it('strips verbatim-identifier @', () => {
    expect(selectorTerm({ namespace: 'N', types: [{ name: 'C', arity: 0 }], member: '@class' })).toBe('FullyQualifiedName~N.C.class');
  });

  it('joins terms with | and removes duplicates and terms covered by a class term', () => {
    const filter = buildTestFilter([
      { namespace: 'N', types: [{ name: 'A', arity: 0 }], member: 'X' },
      { namespace: 'N', types: [{ name: 'A', arity: 0 }], member: 'X' },
      { namespace: 'N', types: [{ name: 'B', arity: 0 }] },
      { namespace: 'N', types: [{ name: 'B', arity: 0 }], member: 'Y' },
      { namespace: 'N', types: [{ name: 'O', arity: 0 }, { name: 'I', arity: 0 }], member: 'Z' },
    ]);
    expect(filter).toBe('FullyQualifiedName~N.A.X|FullyQualifiedName~N.B.|(FullyQualifiedName~N.O&FullyQualifiedName~I.Z)');
  });

  it('returns undefined without selectors', () => {
    expect(buildTestFilter([])).toBeUndefined();
  });
});
