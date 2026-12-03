/**
 * Structural scanner for C# files: splits a file into top-level items, namespaces, type
 * declarations and their members by tracking braces over the token stream from
 * {@link tokenizeCSharp}. No semantic analysis; anything it cannot place exactly raises
 * {@link CSharpScanError} so callers can fall back to the safe path.
 */
import { CSharpScanError, tokenizeCSharp, type Token } from './csharpLexer';

export type ItemKind = 'using' | 'externAlias' | 'assemblyAttribute' | 'directive' | 'namespace' | 'type' | 'member';

export type TypeKeyword = 'class' | 'struct' | 'interface' | 'record' | 'enum' | 'delegate';

export type MemberKind = 'method' | 'property' | 'indexer' | 'field' | 'event' | 'constructor' | 'destructor' | 'operator' | 'other';

export interface AttributeUse {
  /** Simple name without namespace and without the `Attribute` suffix, e.g. `Fact`. */
  name: string;
  /** Normalized text of the argument list, without parentheses ('' when absent). */
  args: string;
  /** `assembly`, `module`, `return`, ... when written as `[target: X]`. */
  target?: string;
}

interface ItemBase {
  kind: ItemKind;
  /** Normalized token text of the whole item (comments and whitespace ignored). */
  text: string;
  tokens: Token[];
  /** 1-based line where the item starts (for messages). */
  line: number;
}

export interface NamespaceItem extends ItemBase {
  kind: 'namespace';
  name: string;
  fileScoped: boolean;
  /** Normalized `namespace X.Y` text. */
  header: string;
  children: Item[];
}

export interface TypeItem extends ItemBase {
  kind: 'type';
  keyword: TypeKeyword;
  name: string;
  /** Number of type parameters (0 when not generic). */
  arity: number;
  modifiers: string[];
  attributes: AttributeUse[];
  /** Normalized text of everything before the body: attributes, modifiers, name, type parameters, primary constructor, base list, constraints. */
  header: string;
  /** Has a `:` base list. */
  hasBaseList: boolean;
  /** Has a primary constructor parameter list. */
  hasParameterList: boolean;
  /** Members; empty for enums, delegates and body-less declarations. Enum bodies are part of `text` only. */
  members: Item[];
}

export interface MemberItem extends ItemBase {
  kind: 'member';
  memberKind: MemberKind;
  name: string;
  modifiers: string[];
  attributes: AttributeUse[];
  /** A property or event with an initializer (`{ get; } = value;`). */
  hasInitializer: boolean;
}

export interface SimpleItem extends ItemBase {
  kind: 'using' | 'externAlias' | 'assemblyAttribute' | 'directive';
}

export type Item = NamespaceItem | TypeItem | MemberItem | SimpleItem;

export interface CSharpFile {
  items: Item[];
}

const MODIFIERS = new Set([
  'public', 'private', 'protected', 'internal', 'static', 'abstract', 'sealed', 'partial', 'readonly', 'unsafe', 'new',
  'override', 'virtual', 'extern', 'async', 'volatile', 'const', 'required', 'file', 'ref', 'fixed', 'scoped',
]);
const TYPE_KEYWORDS = new Set<string>(['class', 'struct', 'interface', 'record', 'enum', 'delegate']);

export function normalizeTokens(tokens: readonly Token[]): string {
  return tokens.map((t) => t.text).join(' ');
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

class Parser {
  constructor(
    private readonly tokens: Token[],
    private readonly source: string,
  ) {}

  private is(i: number, text: string): boolean {
    const t = this.tokens[i];
    return t !== undefined && t.kind !== 'string' && t.kind !== 'char' && t.kind !== 'directive' && t.text === text;
  }

  /** Index of the token matching the opener at `open` (`{`, `(`, `[`). */
  private matching(open: number): number {
    const opener = this.tokens[open].text;
    const closer = opener === '{' ? '}' : opener === '(' ? ')' : ']';
    let depth = 0;
    for (let i = open; i < this.tokens.length; i++) {
      const t = this.tokens[i];
      if (t.kind !== 'punct') {
        continue;
      }
      if (t.text === '{' || t.text === '(' || t.text === '[') {
        depth++;
      } else if (t.text === '}' || t.text === ')' || t.text === ']') {
        depth--;
        if (depth === 0) {
          if (t.text !== closer) {
            throw new CSharpScanError(`Mismatched '${t.text}'.`, t.start);
          }
          return i;
        }
        if (depth < 0) {
          break;
        }
      }
    }
    throw new CSharpScanError(`Unbalanced '${opener}'.`, this.tokens[open].start);
  }

  private line(index: number): number {
    return lineOf(this.source, this.tokens[index]?.start ?? this.source.length);
  }

  /** Parses items in [start, end). `level` decides which item kinds are legal. */
  parseSequence(start: number, end: number, level: 'file' | 'namespace' | 'type'): Item[] {
    const items: Item[] = [];
    let i = start;
    while (i < end) {
      const t = this.tokens[i];
      if (t.kind === 'directive') {
        items.push({ kind: 'directive', text: t.text, tokens: [t], line: this.line(i) });
        i++;
        continue;
      }
      if (level !== 'type') {
        if (this.is(i, 'using') || (this.is(i, 'global') && this.is(i + 1, 'using'))) {
          const stop = this.findSemicolon(i, end);
          items.push(this.simple('using', i, stop + 1));
          i = stop + 1;
          continue;
        }
        if (this.is(i, 'extern') && this.is(i + 1, 'alias')) {
          const stop = this.findSemicolon(i, end);
          items.push(this.simple('externAlias', i, stop + 1));
          i = stop + 1;
          continue;
        }
        if (this.is(i, '[') && this.tokens[i + 1]?.kind === 'ident' && ['assembly', 'module'].includes(this.tokens[i + 1].text) && this.is(i + 2, ':')) {
          const close = this.matching(i);
          items.push(this.simple('assemblyAttribute', i, close + 1));
          i = close + 1;
          continue;
        }
        if (this.is(i, 'namespace')) {
          i = this.namespace(i, end, items);
          continue;
        }
      }
      const stop = this.declarationEnd(i, end);
      items.push(this.declaration(i, stop));
      i = stop;
    }
    return items;
  }

  private simple(kind: SimpleItem['kind'], start: number, end: number): SimpleItem {
    const tokens = this.tokens.slice(start, end);
    return { kind, text: normalizeTokens(tokens), tokens, line: this.line(start) };
  }

  private findSemicolon(start: number, end: number): number {
    for (let i = start; i < end; i++) {
      if (this.is(i, ';')) {
        return i;
      }
      if (this.is(i, '{') || this.is(i, '(') || this.is(i, '[')) {
        i = this.matching(i);
      }
    }
    throw new CSharpScanError('Missing semicolon.', this.tokens[start].start);
  }

  private namespace(start: number, end: number, items: Item[]): number {
    let i = start + 1;
    const nameParts: string[] = [];
    while (i < end && !this.is(i, '{') && !this.is(i, ';')) {
      nameParts.push(this.tokens[i].text);
      i++;
    }
    if (i >= end) {
      throw new CSharpScanError('Malformed namespace declaration.', this.tokens[start].start);
    }
    const name = nameParts.join('');
    const header = normalizeTokens(this.tokens.slice(start, i));
    if (this.is(i, ';')) {
      const children = this.parseSequence(i + 1, end, 'namespace');
      const tokens = this.tokens.slice(start, end);
      items.push({ kind: 'namespace', name, fileScoped: true, header, children, text: normalizeTokens(tokens), tokens, line: this.line(start) });
      return end;
    }
    const close = this.matching(i);
    if (close >= end) {
      throw new CSharpScanError('Namespace body runs past its container.', this.tokens[i].start);
    }
    const children = this.parseSequence(i + 1, close, 'namespace');
    let stop = close + 1;
    if (stop < end && this.is(stop, ';')) {
      stop++;
    }
    const tokens = this.tokens.slice(start, stop);
    items.push({ kind: 'namespace', name, fileScoped: false, header, children, text: normalizeTokens(tokens), tokens, line: this.line(start) });
    return stop;
  }

  /**
   * End (exclusive) of the declaration starting at `start`: a `;` at depth 0, or the `}` closing a
   * body block that was not opened after `=`/`=>` (then a following `;` is swallowed, and a
   * following `=` starts a property initializer that runs to the next `;`).
   */
  private declarationEnd(start: number, end: number): number {
    let afterAssignment = false;
    for (let i = start; i < end; i++) {
      const t = this.tokens[i];
      if (t.kind !== 'punct') {
        continue;
      }
      if (t.text === ';') {
        return i + 1;
      }
      if (t.text === '=' || t.text === '=>') {
        afterAssignment = true;
        continue;
      }
      if (t.text === '(' || t.text === '[') {
        i = this.matching(i);
        continue;
      }
      if (t.text === '{') {
        const close = this.matching(i);
        if (close >= end) {
          throw new CSharpScanError('Block runs past its container.', t.start);
        }
        if (afterAssignment) {
          i = close;
          continue;
        }
        const next = this.nextCode(close + 1, end);
        if (next !== undefined && this.is(next, ';')) {
          return next + 1;
        }
        if (next !== undefined && this.is(next, '=')) {
          afterAssignment = true;
          i = next;
          continue;
        }
        return close + 1;
      }
      if (t.text === '}' || t.text === ')' || t.text === ']') {
        throw new CSharpScanError(`Unexpected '${t.text}'.`, t.start);
      }
    }
    throw new CSharpScanError('Declaration is not terminated.', this.tokens[start].start);
  }

  private nextCode(from: number, end: number): number | undefined {
    for (let i = from; i < end; i++) {
      if (this.tokens[i].kind !== 'directive') {
        return i;
      }
    }
    return undefined;
  }

  /** Reads leading attribute sections; returns the attributes and the index after them. */
  private attributes(start: number, end: number): { attributes: AttributeUse[]; next: number } {
    const attributes: AttributeUse[] = [];
    let i = start;
    while (i < end && (this.is(i, '[') || this.tokens[i].kind === 'directive')) {
      if (this.tokens[i].kind === 'directive') {
        i++;
        continue;
      }
      const close = this.matching(i);
      let j = i + 1;
      let target: string | undefined;
      if (this.tokens[j]?.kind === 'ident' && this.is(j + 1, ':') && !this.is(j + 2, ':')) {
        target = this.tokens[j].text;
        j += 2;
      }
      // Attributes separated by commas at depth 0 within the section.
      while (j < close) {
        const nameParts: string[] = [];
        while (j < close && !this.is(j, '(') && !this.is(j, ',')) {
          if (this.is(j, '<')) {
            // Generic attribute: skip type arguments.
            let depth = 0;
            for (; j < close; j++) {
              if (this.is(j, '<')) depth++;
              else if (this.is(j, '>')) {
                depth--;
                if (depth === 0) break;
              }
            }
            j++;
            continue;
          }
          nameParts.push(this.tokens[j].text);
          j++;
        }
        let args = '';
        if (this.is(j, '(')) {
          const argsClose = this.matching(j);
          args = normalizeTokens(this.tokens.slice(j + 1, argsClose));
          j = argsClose + 1;
        }
        const qualified = nameParts.join('');
        const simple = qualified.split(/::|\./).pop() ?? qualified;
        const name = simple.replace(/^@/, '').replace(/Attribute$/, '');
        if (name) {
          attributes.push({ name, args, target });
        }
        if (this.is(j, ',')) {
          j++;
        }
      }
      i = close + 1;
    }
    return { attributes, next: i };
  }

  private declaration(start: number, end: number): Item {
    const tokens = this.tokens.slice(start, end);
    const line = this.line(start);
    const { attributes, next } = this.attributes(start, end);
    let i = next;
    const modifiers: string[] = [];
    while (i < end && this.tokens[i].kind === 'ident' && MODIFIERS.has(this.tokens[i].text)) {
      // `ref struct`, `ref readonly` are modifiers too; `new(` would be an expression, not a modifier.
      if (this.tokens[i].text === 'new' && this.is(i + 1, '(')) {
        break;
      }
      modifiers.push(this.tokens[i].text);
      i++;
    }
    // Type declaration: the type keyword directly follows the attributes and modifiers.
    // (`record` is contextual: `record Foo` / `record class` / `record struct`, not a member named record.)
    const keyword = this.tokens[i];
    if (keyword?.kind === 'ident' && TYPE_KEYWORDS.has(keyword.text) && (keyword.text !== 'record' || this.tokens[i + 1]?.kind === 'ident')) {
      return this.typeDeclaration(start, end, i, attributes, modifiers, tokens, line);
    }
    return this.member(start, end, i, attributes, modifiers, tokens, line);
  }

  private typeDeclaration(start: number, end: number, keywordIndex: number, attributes: AttributeUse[], modifiers: string[], tokens: Token[], line: number): TypeItem {
    const keyword = this.tokens[keywordIndex].text as TypeKeyword;
    let i = keywordIndex + 1;
    if (keyword === 'record' && (this.is(i, 'class') || this.is(i, 'struct'))) {
      i++;
    }
    let name: string;
    if (keyword === 'delegate') {
      // delegate <return type> Name<T>(...);
      let paren = i;
      while (paren < end && !this.is(paren, '(')) {
        paren++;
      }
      let nameIndex = paren - 1;
      if (this.is(nameIndex, '>')) {
        let depth = 0;
        for (; nameIndex > i; nameIndex--) {
          if (this.is(nameIndex, '>')) depth++;
          else if (this.is(nameIndex, '<')) {
            depth--;
            if (depth === 0) break;
          }
        }
        nameIndex--;
      }
      name = this.tokens[nameIndex]?.text ?? '';
    } else {
      name = this.tokens[i]?.text ?? '';
      i++;
    }
    let arity = 0;
    if (keyword !== 'delegate' && this.is(i, '<')) {
      let depth = 0;
      for (; i < end; i++) {
        if (this.is(i, '<')) {
          depth++;
          if (depth === 1) arity++;
        } else if (this.is(i, ',') && depth === 1) {
          arity++;
        } else if (this.is(i, '>')) {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
    }
    // Body: the first `{` at depth 0 after the header (none for `;`-terminated declarations).
    let bodyOpen = -1;
    let hasBaseList = false;
    let hasParameterList = false;
    for (let k = i; k < end; k++) {
      if (this.is(k, '(')) {
        if (k === i) hasParameterList = true;
        k = this.matching(k);
        continue;
      }
      if (this.is(k, '[')) {
        k = this.matching(k);
        continue;
      }
      if (this.is(k, ':')) {
        hasBaseList = true;
      }
      if (this.is(k, '{')) {
        bodyOpen = k;
        break;
      }
      if (this.is(k, ';')) {
        break;
      }
    }
    const headerEnd = bodyOpen >= 0 ? bodyOpen : end;
    const header = normalizeTokens(this.tokens.slice(start, headerEnd));
    let members: Item[] = [];
    if (bodyOpen >= 0 && keyword !== 'enum' && keyword !== 'delegate') {
      const close = this.matching(bodyOpen);
      members = this.parseSequence(bodyOpen + 1, close, 'type');
    }
    return {
      kind: 'type',
      keyword,
      name: name.replace(/^@/, ''),
      arity,
      modifiers,
      attributes,
      header,
      hasBaseList,
      hasParameterList,
      members,
      text: normalizeTokens(tokens),
      tokens,
      line,
    };
  }

  private member(_start: number, end: number, i: number, attributes: AttributeUse[], modifiers: string[], tokens: Token[], line: number): MemberItem {
    let memberKind: MemberKind = 'other';
    let name = '';
    let hasInitializer = false;
    const first = this.tokens[i];
    if (first && this.is(i, '~')) {
      memberKind = 'destructor';
      name = '~' + (this.tokens[i + 1]?.text ?? '');
    } else {
      let previousIdent: { text: string; index: number } | undefined;
      let identsBefore = 0;
      for (let k = i; k < end; k++) {
        const t = this.tokens[k];
        if (t.kind === 'directive') {
          continue;
        }
        if (t.kind === 'ident') {
          if (t.text === 'operator' || t.text === 'implicit' || t.text === 'explicit') {
            memberKind = 'operator';
            name = 'operator';
            break;
          }
          if (t.text === 'event') {
            memberKind = 'event';
          }
          if (t.text === 'this' && this.is(k + 1, '[')) {
            memberKind = 'indexer';
            name = 'this[]';
            hasInitializer = false;
            break;
          }
          previousIdent = { text: t.text, index: k };
          identsBefore++;
          continue;
        }
        if (this.is(k, '<')) {
          // Generic method name or generic return type: skip the angle brackets.
          let depth = 0;
          for (; k < end; k++) {
            if (this.is(k, '<')) depth++;
            else if (this.is(k, '>')) {
              depth--;
              if (depth === 0) break;
            } else if (this.is(k, '(') || this.is(k, '[')) {
              k = this.matching(k);
            }
          }
          continue;
        }
        if (this.is(k, '[')) {
          // Array or pointer types: int[] x
          k = this.matching(k);
          continue;
        }
        if (this.is(k, '(') && previousIdent === undefined) {
          // Tuple return type: (int, string) M()
          k = this.matching(k);
          identsBefore++;
          continue;
        }
        if (this.is(k, '(')) {
          name = previousIdent?.text ?? '';
          if (memberKind !== 'event') {
            memberKind = identsBefore === 1 ? 'constructor' : 'method';
          }
          break;
        }
        if (this.is(k, '{') || this.is(k, '=>')) {
          name = previousIdent?.text ?? '';
          if (memberKind !== 'event') {
            memberKind = 'property';
          }
          if (this.is(k, '{')) {
            const close = this.matching(k);
            const after = this.nextCode(close + 1, end);
            hasInitializer = after !== undefined && this.is(after, '=');
          }
          break;
        }
        if (this.is(k, '=') || this.is(k, ';') || this.is(k, ',')) {
          name = previousIdent?.text ?? '';
          if (memberKind !== 'event') {
            memberKind = 'field';
          }
          hasInitializer = this.is(k, '=');
          break;
        }
      }
    }
    return {
      kind: 'member',
      memberKind,
      name: name.replace(/^@/, ''),
      modifiers,
      attributes,
      hasInitializer,
      text: normalizeTokens(tokens),
      tokens,
      line,
    };
  }
}

/** Scans a C# file into its structure. Throws {@link CSharpScanError} when the structure is not clear. */
export function scanCSharp(source: string): CSharpFile {
  const tokens = tokenizeCSharp(source);
  const parser = new Parser(tokens, source);
  return { items: parser.parseSequence(0, tokens.length, 'file') };
}

/** Every type declared in the file, with its namespace and the chain of enclosing types. */
export interface DeclaredType {
  namespace: string;
  /** Outermost first. */
  path: TypeItem[];
  type: TypeItem;
}

export function declaredTypes(file: CSharpFile): DeclaredType[] {
  const found: DeclaredType[] = [];
  const visit = (items: Item[], ns: string, path: TypeItem[]): void => {
    for (const item of items) {
      if (item.kind === 'namespace') {
        visit(item.children, ns ? `${ns}.${item.name}` : item.name, path);
      } else if (item.kind === 'type') {
        const chain = [...path, item];
        found.push({ namespace: ns, path: chain, type: item });
        visit(item.members, ns, chain);
      }
    }
  };
  visit(file.items, '', []);
  return found;
}

/** Simple names of types mentioned in base lists (`class A : B, IC<T>` gives B and IC). */
export function baseTypeNames(type: TypeItem): string[] {
  const tokens = type.tokens;
  const names: string[] = [];
  // Find the header part between ':' (base list start) and '{' / 'where' / ';'.
  let depth = 0;
  let inBase = false;
  let expectName = false;
  for (const t of tokens) {
    if (t.kind === 'punct') {
      if (t.text === '(' || t.text === '[' || t.text === '<') depth++;
      else if (t.text === ')' || t.text === ']' || t.text === '>') depth--;
      else if (t.text === ':' && depth === 0 && !inBase) {
        inBase = true;
        expectName = true;
        continue;
      } else if (t.text === '{' || t.text === ';') {
        break;
      } else if (t.text === ',' && depth === 0 && inBase) {
        expectName = true;
        continue;
      }
    }
    if (inBase && t.kind === 'ident' && t.text === 'where' && depth === 0) {
      break;
    }
    if (inBase && depth === 0 && t.kind === 'ident') {
      if (expectName) {
        names.push(t.text.replace(/^@/, ''));
      } else if (names.length > 0) {
        // Qualified name: keep the last segment.
        names[names.length - 1] = t.text.replace(/^@/, '');
      }
      expectName = false;
    }
  }
  return names;
}
