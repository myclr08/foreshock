/**
 * Decides whether a change to a test file is a *pure structural addition* (only complete new
 * members or types were inserted between existing ones, nothing existing was touched), in which
 * case running just the new tests and adding their coverage to the cached coverage is exact.
 * Anything else is reported as `modified`, which makes the planner rerun the whole test project.
 */
import { CSharpScanError } from './csharpLexer';
import { normalizeTokens, scanCSharp, type CSharpFile, type Item, type MemberItem, type TypeItem } from './csharpStructure';

/** Identifies tests to run: a type (all tests in it) or one method of a type. */
export interface TestSelector {
  /** Namespace, '' for the global namespace. */
  namespace: string;
  /** Enclosing types, outermost first; the last one declares the tests. */
  types: { name: string; arity: number }[];
  /** Test method name; absent for "every test in the type". */
  member?: string;
}

export type FileChange =
  | { kind: 'unchanged' }
  | { kind: 'additive'; selectors: TestSelector[]; added: string[] }
  | { kind: 'modified'; reason: string };

export interface ClassifyContext {
  /** Simple names of types used as base types anywhere in the test project (new members there reach derived test classes). */
  baseTypeNames?: ReadonlySet<string>;
}

/** Attributes whose effect reaches beyond the member or type they are written on. Never allowed in added code. */
const GLOBAL_EFFECT_ATTRIBUTES = new Set([
  'ModuleInitializer', // runs when the test assembly loads
  'SetUpFixture', // NUnit: setup for a whole namespace
  'AssemblyInitialize', // MSTest
  'AssemblyCleanup',
  'GlobalTestInitialize', // MSTest: before every test of the assembly
  'GlobalTestCleanup',
  'CollectionDefinition', // xUnit: collection fixtures / parallelization shared with existing classes
  'AssemblyFixture', // xUnit v3
  'BeforeEvery', // TUnit
  'AfterEvery',
]);

/** Setup/teardown attributes: they change what existing tests of the same class run. */
const SETUP_ATTRIBUTES = new Set([
  'SetUp', 'TearDown', 'OneTimeSetUp', 'OneTimeTearDown', 'TestFixtureSetUp', 'TestFixtureTearDown',
  'TestInitialize', 'TestCleanup', 'ClassInitialize', 'ClassCleanup', 'Before', 'After',
]);

/** Methods the test frameworks call around every test or class (xUnit IDisposable / IAsyncLifetime, finalizers). */
const LIFECYCLE_METHODS = new Set(['Dispose', 'DisposeAsync', 'InitializeAsync', 'Finalize']);

const FORBIDDEN_MEMBER_MODIFIERS = ['override', 'new', 'extern', 'partial'];

class NotAdditive extends Error {}

interface Scope {
  namespace: string;
  /** Enclosing types, outermost first. */
  types: TypeItem[];
  /** True inside a new file or a new namespace block: scoped `using`s and directives are harmless there. */
  newScope: boolean;
  /** True when the whole file is new. */
  newFile: boolean;
}

function describe(item: Item): string {
  switch (item.kind) {
    case 'member':
      return `member '${item.name || item.text.slice(0, 40)}' (line ${item.line})`;
    case 'type':
      return `${item.keyword} '${item.name}' (line ${item.line})`;
    case 'namespace':
      return `namespace '${item.name}' (line ${item.line})`;
    case 'directive':
      return `preprocessor line '${item.text}' (line ${item.line})`;
    case 'using':
      return `using directive '${item.text.replace(/ ;$/, '')}' (line ${item.line})`;
    case 'assemblyAttribute':
      return `assembly attribute (line ${item.line})`;
    case 'externAlias':
      return `extern alias (line ${item.line})`;
  }
}

class Classifier {
  readonly selectors: TestSelector[] = [];
  readonly added: string[] = [];

  constructor(private readonly context: ClassifyContext) {}

  fail(reason: string): never {
    throw new NotAdditive(reason);
  }

  private sameIdentity(a: Item, b: Item): boolean {
    if (a.kind !== b.kind) {
      return false;
    }
    if (a.kind === 'namespace' && b.kind === 'namespace') {
      return a.header === b.header && a.fileScoped === b.fileScoped;
    }
    if (a.kind === 'type' && b.kind === 'type') {
      return a.header === b.header;
    }
    return a.text === b.text;
  }

  private removedReason(old: Item, newItems: Item[]): string {
    const counterpart = newItems.find(
      (n) =>
        n.kind === old.kind &&
        ((n.kind === 'member' && old.kind === 'member' && n.name === old.name && n.memberKind === old.memberKind) ||
          (n.kind === 'type' && old.kind === 'type' && n.name === old.name) ||
          (n.kind === 'namespace' && old.kind === 'namespace' && n.name === old.name)),
    );
    if (counterpart?.kind === 'type') {
      return `the declaration of existing ${describe(old)} changed (attributes, modifiers, base types or parameters)`;
    }
    if (counterpart) {
      return `existing ${describe(old)} was changed (its attributes, signature or body)`;
    }
    return `existing ${describe(old)} was removed, renamed or moved`;
  }

  compareSequence(oldItems: Item[], newItems: Item[], scope: Scope): void {
    let j = 0;
    const inserted: Item[] = [];
    for (const old of oldItems) {
      while (j < newItems.length && !this.sameIdentity(old, newItems[j])) {
        inserted.push(newItems[j]);
        j++;
      }
      if (j >= newItems.length) {
        this.fail(this.removedReason(old, newItems));
      }
      const current = newItems[j];
      if (old.text !== current.text) {
        if (old.kind === 'namespace' && current.kind === 'namespace') {
          this.compareSequence(old.children, current.children, { ...scope, namespace: join(scope.namespace, current.name) });
        } else if (old.kind === 'type' && current.kind === 'type') {
          if (old.keyword === 'enum' || old.keyword === 'delegate') {
            this.fail(`existing ${describe(old)} was changed`);
          }
          this.compareSequence(old.members, current.members, { ...scope, types: [...scope.types, current] });
        } else {
          this.fail(this.removedReason(old, newItems));
        }
      }
      j++;
    }
    inserted.push(...newItems.slice(j));
    for (const item of inserted) {
      this.validateInsertion(item, scope);
    }
  }

  validateInsertion(item: Item, scope: Scope): void {
    if (item.kind === 'directive') {
      if (!/^#(end)?region\b/.test(item.text) && !scope.newFile) {
        this.fail(`a ${describe(item)} was added; it can change how existing code compiles`);
      }
    } else if (item.kind === 'using') {
      if (/^global\b/.test(item.text)) {
        this.fail(`a global using directive was added (line ${item.line}); it changes how every file binds`);
      }
      if (!scope.newScope) {
        this.fail(`a ${describe(item)} was added to an existing scope; it can change how existing code binds`);
      }
    } else if (item.kind === 'externAlias') {
      if (!scope.newFile) {
        this.fail(`an ${describe(item)} was added`);
      }
    } else if (item.kind === 'assemblyAttribute') {
      this.fail(`an assembly-level attribute was added (line ${item.line}); it affects every test`);
    } else if (item.kind === 'namespace') {
      const inner: Scope = { ...scope, namespace: join(scope.namespace, item.name), newScope: true };
      for (const child of item.children) {
        this.validateInsertion(child, inner);
      }
    } else if (item.kind === 'type') {
      this.validateNewType(item, scope);
    } else if (item.kind === 'member') {
      const owner = scope.types[scope.types.length - 1];
      if (!owner) {
        this.fail(`code outside a type was added (line ${item.line})`);
      }
      this.validateNewMember(item, owner, scope);
    }
  }

  private checkGlobalEffects(item: Item): void {
    const tokens = item.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== 'ident') {
        continue;
      }
      const name = t.text.replace(/^@/, '').replace(/Attribute$/, '');
      if (GLOBAL_EFFECT_ATTRIBUTES.has(name)) {
        this.fail(`added code uses [${name}] (line ${item.line}), which affects tests outside the new code`);
      }
      if ((name === 'Before' || name === 'After') && tokens[i + 1]?.text === '(') {
        const arg = tokens.slice(i + 2, i + 5).map((x) => x.text).join('');
        if (/\b(Assembly|TestSession|TestDiscovery)\b/.test(arg)) {
          this.fail(`added code uses [${name}(${arg.replace(/\).*$/, '')})] (line ${item.line}), which affects other tests`);
        }
      }
    }
  }

  private validateNewType(type: TypeItem, scope: Scope): void {
    this.checkGlobalEffects(type);
    const types = [...scope.types, type];
    if (type.modifiers.includes('partial')) {
      // May be another part of an existing type: it must not change the type's declaration,
      // and its members follow the rules for members added to an existing type.
      if (type.attributes.length > 0 || type.hasBaseList || type.hasParameterList || type.tokens.some((t) => t.kind === 'ident' && t.text === 'where')) {
        this.fail(`partial ${describe(type)} was added with attributes, base types or constraints; it may change an existing type`);
      }
      const inner: Scope = { ...scope, types };
      for (const member of type.members) {
        if (member.kind === 'type') {
          this.validateNewType(member, inner);
        } else if (member.kind === 'member') {
          this.validateNewMember(member, type, inner);
        } else if (member.kind === 'directive' && !/^#(end)?region\b/.test(member.text) && !scope.newFile) {
          this.fail(`a ${describe(member)} was added`);
        }
      }
      return;
    }
    // A brand-new type: everything inside it is new; only its own tests (and tests it inherits) run.
    const runnable = type.keyword === 'class' || type.keyword === 'record' || type.keyword === 'struct';
    const hasAttributedMember = type.members.some((m) => m.kind === 'member' && m.attributes.length > 0);
    if (runnable && (type.hasBaseList || type.attributes.length > 0 || hasAttributedMember)) {
      this.selectors.push({ namespace: scope.namespace, types: types.map(simpleType) });
      this.added.push(`${displayName(scope.namespace, types)} (new ${type.keyword})`);
    }
    for (const member of type.members) {
      if (member.kind === 'type') {
        this.validateNewType(member, { ...scope, types });
      }
    }
  }

  private validateNewMember(member: MemberItem, owner: TypeItem, scope: Scope): void {
    this.checkGlobalEffects(member);
    const where = `${describe(member)} in '${owner.name}'`;
    const setup = member.attributes.find((a) => SETUP_ATTRIBUTES.has(a.name));
    if (setup) {
      this.fail(`added ${where} is a setup/teardown method ([${setup.name}]); it runs for existing tests`);
    }
    const modifier = member.modifiers.find((m) => FORBIDDEN_MEMBER_MODIFIERS.includes(m));
    if (modifier) {
      this.fail(`added ${where} is '${modifier}'; it can change what existing code calls`);
    }
    const kind = member.memberKind;
    if (kind === 'method') {
      if (LIFECYCLE_METHODS.has(member.name)) {
        this.fail(`added ${where} is a lifecycle method the test framework calls for existing tests`);
      }
    } else if (kind === 'property' || kind === 'indexer') {
      if (member.hasInitializer) {
        this.fail(`added ${where} has an initializer, which runs whenever the class is created`);
      }
    } else {
      const why: Record<string, string> = {
        field: 'a field was added; field initializers run for existing tests',
        constructor: 'a constructor was added; it runs for existing tests',
        destructor: 'a finalizer was added',
        event: 'an event was added',
        operator: 'an operator was added; it can change how existing code binds',
      };
      this.fail(`${why[kind] ?? 'an unrecognized member was added'} (${where})`);
    }
    if (member.memberKind !== 'method' || member.attributes.length === 0) {
      // No attributes: not a test in any framework. It cannot run unless existing code calls it, and existing code did not change.
      return;
    }
    if (owner.modifiers.includes('abstract') || this.context.baseTypeNames?.has(owner.name)) {
      this.fail(`added ${where} is in a class other test classes inherit from; its tests run under the derived classes' names`);
    }
    this.selectors.push({ namespace: scope.namespace, types: scope.types.map(simpleType), member: member.name });
    this.added.push(`${displayName(scope.namespace, scope.types)}.${member.name}`);
  }
}

function join(ns: string, name: string): string {
  return ns ? `${ns}.${name}` : name;
}

function simpleType(type: TypeItem): { name: string; arity: number } {
  return { name: type.name, arity: type.arity };
}

function displayName(ns: string, types: TypeItem[]): string {
  const typePart = types.map((t) => (t.arity > 0 ? `${t.name}<${','.repeat(t.arity - 1)}>` : t.name)).join('+');
  return ns ? `${ns}.${typePart}` : typePart;
}

function scan(text: string): CSharpFile {
  return scanCSharp(text);
}

/**
 * Classifies the change from `oldText` (undefined for a new file) to `newText`.
 * Comment-only and whitespace-only changes are `unchanged`.
 */
export function classifyTestFileChange(oldText: string | undefined, newText: string, context: ClassifyContext = {}): FileChange {
  let newFile: CSharpFile;
  try {
    newFile = scan(newText);
  } catch (error) {
    return { kind: 'modified', reason: `the file could not be scanned (${scanMessage(error)})` };
  }
  const classifier = new Classifier(context);
  try {
    if (oldText === undefined) {
      const scope: Scope = { namespace: '', types: [], newScope: true, newFile: true };
      for (const item of newFile.items) {
        classifier.validateInsertion(item, scope);
      }
    } else {
      let oldFile: CSharpFile;
      try {
        oldFile = scan(oldText);
      } catch (error) {
        return { kind: 'modified', reason: `the previous version could not be scanned (${scanMessage(error)})` };
      }
      if (allText(oldFile) === allText(newFile)) {
        return { kind: 'unchanged' };
      }
      classifier.compareSequence(oldFile.items, newFile.items, { namespace: '', types: [], newScope: false, newFile: false });
    }
  } catch (error) {
    if (error instanceof NotAdditive) {
      return { kind: 'modified', reason: error.message };
    }
    if (error instanceof CSharpScanError) {
      return { kind: 'modified', reason: `the file could not be scanned (${error.message})` };
    }
    throw error;
  }
  return { kind: 'additive', selectors: classifier.selectors, added: classifier.added };
}

function allText(file: CSharpFile): string {
  return file.items.map((i) => normalizeTokens(i.tokens)).join('\n');
}

function scanMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
