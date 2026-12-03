/**
 * Builds `dotnet test --filter` expressions (VSTest filter syntax) that select new tests.
 *
 * Terms use the "contains" operator (`FullyQualifiedName~...`). Selecting *more* tests than the new
 * ones is harmless when only tests were added: an existing, unchanged test contributes coverage
 * the cached report already holds. Selecting *fewer* would lose coverage, so the terms are built to
 * match whatever form the adapters use for a test's fully qualified name:
 * - nested types: `Ns.Outer+Inner.Method` (xUnit, NUnit) or `Ns.Outer.Inner.Method`;
 * - generic types: `Ns.Fixture<Int32>.Method` (NUnit) or ``Ns.Fixture`1.Method``;
 * - parameterized tests: `Ns.Class.Method(1, 2)` (NUnit) or `Ns.Class.Method` (xUnit, MSTest).
 */
import type { TestSelector } from './classifier';

/** Characters with a meaning in the filter grammar, escaped with a backslash. */
const SPECIAL = /[\\()&|=!~]/g;

export function escapeFilterValue(value: string): string {
  return value.replace(SPECIAL, (c) => `\\${c}`);
}

/** The literal fragments a test's fully qualified name must contain, in order of appearance. */
export function selectorFragments(selector: TestSelector): string[] {
  const fragments: string[] = [];
  const types = selector.types;
  if (types.length === 0) {
    throw new Error('A test selector needs at least one type.');
  }
  let current = selector.namespace ? `${selector.namespace}.${types[0].name}` : types[0].name;
  let lastGeneric = types[0].arity > 0;
  for (let i = 1; i < types.length; i++) {
    // The separator before a nested type differs between adapters ('+' or '.'): start a new fragment.
    fragments.push(current);
    current = types[i].name;
    lastGeneric = types[i].arity > 0;
  }
  if (selector.member !== undefined) {
    if (lastGeneric) {
      fragments.push(current);
      current = `.${selector.member}`;
    } else {
      current = `${current}.${selector.member}`;
    }
  } else if (!lastGeneric) {
    current = `${current}.`;
  }
  fragments.push(current);
  return fragments.map((f) => f.replace(/@/g, ''));
}

export function selectorTerm(selector: TestSelector): string {
  const terms = selectorFragments(selector).map((f) => `FullyQualifiedName~${escapeFilterValue(f)}`);
  return terms.length === 1 ? terms[0] : `(${terms.join('&')})`;
}

/** One filter for all selectors (terms joined with `|`), or undefined when there is nothing to select. */
export function buildTestFilter(selectors: readonly TestSelector[]): string | undefined {
  const terms = [...new Set(selectors.map(selectorTerm))];
  // A type term ("Ns.Class.") already selects every method term that starts with it.
  const typePrefixes = terms.filter((t) => /^FullyQualifiedName~[^()&|]*\.$/.test(t)).map((t) => t.slice('FullyQualifiedName~'.length));
  const kept = terms.filter((t) => {
    if (!t.startsWith('FullyQualifiedName~') || t.endsWith('.')) {
      return true;
    }
    const value = t.slice('FullyQualifiedName~'.length);
    return !typePrefixes.some((prefix) => value.startsWith(prefix));
  });
  return kept.length === 0 ? undefined : kept.join('|');
}

/** Default safe length for a filter: far below the Windows command-line limit (32,767 characters) and cmd.exe's (8,191). */
export const DEFAULT_MAX_FILTER_LENGTH = 7000;
