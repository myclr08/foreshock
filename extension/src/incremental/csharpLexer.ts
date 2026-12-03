/**
 * A lightweight C# tokenizer. It does not build a syntax tree; it only has to be exact about where
 * comments, strings, character literals and preprocessor lines start and end, so that braces,
 * semicolons and identifiers seen by the structural scanner are real code.
 *
 * Handled: `//` and `/* *\/` comments, preprocessor lines, regular / verbatim (`@"..."`) /
 * interpolated (`$"..."`, `$@"..."`, `@$"..."`) / raw (`"""..."""`) / interpolated raw
 * (`$$"""...{{x}}..."""`) strings with nested holes, `u8` suffixes, character literals,
 * verbatim identifiers (`@class`), numbers and operators.
 */

export type TokenKind = 'ident' | 'number' | 'string' | 'char' | 'punct' | 'directive';

export interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
}

export class CSharpScanError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(message);
    this.name = 'CSharpScanError';
  }
}

const IDENT_START = /[\p{L}\p{Nl}_]/u;
const IDENT_PART = /[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}\p{Cf}]/u;
const NUMBER = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d[\d_]*)?)(?:[uU][lL]?|[lL][uU]?|[fFdDmM])?/y;
const PUNCTUATORS = ['??=', '<<=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '::', '++', '--', '->', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '..'];

function isNewline(c: string): boolean {
  return c === '\n' || c === '\r' || c === ' ' || c === ' ' || c === '\u0085';
}

function isWhitespace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\v' || c === '\f' || c === '﻿' || /\s/u.test(c);
}

class Lexer {
  private pos = 0;
  private atLineStart = true;

  constructor(private readonly src: string) {}

  tokenize(): Token[] {
    const tokens: Token[] = [];
    for (;;) {
      this.skipTrivia(true);
      if (this.pos >= this.src.length) {
        return tokens;
      }
      if (this.src[this.pos] === '#' && this.atLineStart) {
        tokens.push(this.directive());
        continue;
      }
      this.atLineStart = false;
      tokens.push(this.token());
    }
  }

  /** Skips whitespace and comments; tracks whether only whitespace precedes `pos` on its line. */
  private skipTrivia(trackLines: boolean): void {
    const src = this.src;
    while (this.pos < src.length) {
      const c = src[this.pos];
      if (isNewline(c)) {
        this.pos++;
        if (trackLines) {
          this.atLineStart = true;
        }
      } else if (isWhitespace(c)) {
        this.pos++;
      } else if (c === '/' && src[this.pos + 1] === '/') {
        while (this.pos < src.length && !isNewline(src[this.pos])) {
          this.pos++;
        }
      } else if (c === '/' && src[this.pos + 1] === '*') {
        const close = src.indexOf('*/', this.pos + 2);
        if (close < 0) {
          throw new CSharpScanError('Unterminated block comment.', this.pos);
        }
        this.pos = close + 2;
      } else {
        return;
      }
    }
  }

  private directive(): Token {
    const start = this.pos;
    while (this.pos < this.src.length && !isNewline(this.src[this.pos])) {
      this.pos++;
    }
    const raw = this.src.slice(start, this.pos);
    // Normalize "#  region  x" to "#region x"; drop trailing comments from directives other than region text.
    let text = raw.replace(/^#\s*/, '#').replace(/\s+/g, ' ').trim();
    if (!/^#(end)?region\b/.test(text)) {
      text = text.replace(/\s*\/\/.*$/, '');
    }
    return { kind: 'directive', text, start, end: this.pos };
  }

  /** One code token starting at `pos` (trivia already skipped). */
  token(): Token {
    const src = this.src;
    const start = this.pos;
    const c = src[start];

    // String prefixes: $..$, @, $@, @$ followed by a quote.
    const stringPrefix = /^(\$+@?|@\$*)?"/.exec(src.slice(start, start + 16));
    if (stringPrefix && (c === '"' || c === '$' || c === '@')) {
      const prefix = stringPrefix[1] ?? '';
      this.pos = start + prefix.length;
      this.stringLiteral(prefix);
      if (src[this.pos] === 'u' && src[this.pos + 1] === '8') {
        this.pos += 2;
      }
      return { kind: 'string', text: src.slice(start, this.pos), start, end: this.pos };
    }
    if (c === "'") {
      this.pos++;
      for (;;) {
        const d = src[this.pos];
        if (d === undefined || isNewline(d)) {
          throw new CSharpScanError('Unterminated character literal.', start);
        }
        if (d === '\\') {
          this.pos += 2;
        } else if (d === "'") {
          this.pos++;
          break;
        } else {
          this.pos++;
        }
      }
      return { kind: 'char', text: src.slice(start, this.pos), start, end: this.pos };
    }
    if (IDENT_START.test(c) || (c === '@' && IDENT_START.test(src[start + 1] ?? '')) || (c === '\\' && src[start + 1] === 'u')) {
      this.pos = c === '@' ? start + 1 : start;
      while (this.pos < src.length) {
        const d = src[this.pos];
        if (IDENT_PART.test(d)) {
          this.pos++;
        } else if (d === '\\' && (src[this.pos + 1] === 'u' || src[this.pos + 1] === 'U')) {
          this.pos += src[this.pos + 1] === 'u' ? 6 : 10;
        } else {
          break;
        }
      }
      return { kind: 'ident', text: src.slice(start, this.pos), start, end: this.pos };
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[start + 1] ?? ''))) {
      NUMBER.lastIndex = start;
      const match = NUMBER.exec(src);
      this.pos = start + (match && match[0].length > 0 ? match[0].length : 1);
      return { kind: 'number', text: src.slice(start, this.pos), start, end: this.pos };
    }
    for (const p of PUNCTUATORS) {
      if (src.startsWith(p, start)) {
        this.pos = start + p.length;
        return { kind: 'punct', text: p, start, end: this.pos };
      }
    }
    this.pos = start + 1;
    return { kind: 'punct', text: c, start, end: this.pos };
  }

  /** `pos` is at the first quote; `prefix` is the `$`/`@` prefix already consumed. */
  private stringLiteral(prefix: string): void {
    const src = this.src;
    const start = this.pos;
    const dollars = (prefix.match(/\$/g) ?? []).length;
    const verbatim = prefix.includes('@');
    let quotes = 0;
    while (src[this.pos + quotes] === '"') {
      quotes++;
    }
    if (!verbatim && quotes >= 3) {
      this.rawString(quotes, dollars, start);
      return;
    }
    if (!verbatim && quotes === 2) {
      // Empty string "" (possibly interpolated $"").
      this.pos += 2;
      return;
    }
    this.pos++; // opening quote
    for (;;) {
      const d = src[this.pos];
      if (d === undefined) {
        throw new CSharpScanError('Unterminated string literal.', start);
      }
      if (!verbatim && isNewline(d) && dollars === 0) {
        throw new CSharpScanError('Newline in string literal.', start);
      }
      if (d === '\\' && !verbatim) {
        this.pos += 2;
        continue;
      }
      if (d === '"') {
        if (verbatim && src[this.pos + 1] === '"') {
          this.pos += 2;
          continue;
        }
        this.pos++;
        return;
      }
      if (dollars > 0 && d === '{') {
        if (src[this.pos + 1] === '{') {
          this.pos += 2;
          continue;
        }
        this.pos++;
        this.hole(1);
        continue;
      }
      if (dollars > 0 && d === '}' && src[this.pos + 1] === '}') {
        this.pos += 2;
        continue;
      }
      this.pos++;
    }
  }

  private rawString(quotes: number, dollars: number, start: number): void {
    const src = this.src;
    this.pos += quotes;
    const closing = '"'.repeat(quotes);
    for (;;) {
      if (this.pos >= src.length) {
        throw new CSharpScanError('Unterminated raw string literal.', start);
      }
      if (src.startsWith(closing, this.pos)) {
        this.pos += quotes;
        // A longer run of quotes than the delimiter is a compile error; the extra quotes are not ours.
        return;
      }
      if (dollars > 0 && src[this.pos] === '{') {
        let run = 0;
        while (src[this.pos + run] === '{') {
          run++;
        }
        if (run >= dollars) {
          this.pos += run;
          this.hole(dollars);
          continue;
        }
        this.pos += run;
        continue;
      }
      this.pos++;
    }
  }

  /** Skips an interpolation hole; `pos` is just after its opening brace(s). Consumes the closing brace(s). */
  private hole(closeBraces: number): void {
    const src = this.src;
    const start = this.pos;
    let braces = 0;
    let parens = 0;
    for (;;) {
      this.skipTrivia(false);
      if (this.pos >= src.length) {
        throw new CSharpScanError('Unterminated interpolation.', start);
      }
      const c = src[this.pos];
      if (c === '}' && braces === 0) {
        for (let k = 0; k < closeBraces; k++) {
          if (src[this.pos] !== '}') {
            throw new CSharpScanError('Malformed interpolation end.', this.pos);
          }
          this.pos++;
        }
        return;
      }
      if (c === ':' && braces === 0 && parens === 0 && src[this.pos + 1] !== ':') {
        // Format specifier: literal text up to the closing brace.
        while (this.pos < src.length && src[this.pos] !== '}') {
          this.pos++;
        }
        continue;
      }
      const token = this.token();
      if (token.kind === 'punct') {
        if (token.text === '{') {
          braces++;
        } else if (token.text === '}') {
          braces--;
        } else if (token.text === '(' || token.text === '[') {
          parens++;
        } else if (token.text === ')' || token.text === ']') {
          parens--;
        }
      }
    }
  }
}

/** Tokenizes C# source. Throws {@link CSharpScanError} on unterminated comments or literals. */
export function tokenizeCSharp(source: string): Token[] {
  return new Lexer(source).tokenize();
}
