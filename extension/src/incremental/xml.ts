/** A minimal, non-validating XML reader/writer for coverage reports (no DTDs, no external entities). */

export interface XmlElement {
  name: string;
  attributes: Map<string, string>;
  children: XmlNode[];
}

export type XmlNode = XmlElement | string;

export class XmlError extends Error {}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

export function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Parses a document and returns its root element. Whitespace-only text is dropped. */
export function parseXml(text: string): XmlElement {
  let pos = 0;
  const n = text.length;
  const root: XmlElement = { name: '#document', attributes: new Map(), children: [] };
  const stack: XmlElement[] = [root];
  const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  while (pos < n) {
    const lt = text.indexOf('<', pos);
    if (lt < 0) {
      break;
    }
    if (lt > pos) {
      const raw = text.slice(pos, lt);
      if (raw.trim()) {
        stack[stack.length - 1].children.push(decodeEntities(raw));
      }
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError('Unterminated comment.');
      pos = end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError('Unterminated processing instruction.');
      pos = end + 2;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlError('Unterminated CDATA.');
      stack[stack.length - 1].children.push(text.slice(lt + 9, end));
      pos = end + 3;
      continue;
    }
    if (text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt + 2);
      if (end < 0) throw new XmlError('Unterminated declaration.');
      pos = end + 1;
      continue;
    }
    // Find the end of the tag, honoring quoted attribute values.
    let end = lt + 1;
    let quote = '';
    for (; end < n; end++) {
      const c = text[end];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
    }
    if (end >= n) throw new XmlError('Unterminated tag.');
    const body = text.slice(lt + 1, end);
    pos = end + 1;
    if (body.startsWith('/')) {
      const name = body.slice(1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) throw new XmlError(`Mismatched closing tag </${name}>.`);
      continue;
    }
    const selfClosing = body.endsWith('/');
    const inner = selfClosing ? body.slice(0, -1) : body;
    const nameMatch = /^[^\s/>]+/.exec(inner);
    if (!nameMatch) throw new XmlError('Malformed tag.');
    const element: XmlElement = { name: nameMatch[0], attributes: new Map(), children: [] };
    attrRe.lastIndex = nameMatch[0].length;
    for (let m = attrRe.exec(inner); m; m = attrRe.exec(inner)) {
      element.attributes.set(m[1], decodeEntities(m[3] ?? m[4] ?? ''));
    }
    stack[stack.length - 1].children.push(element);
    if (!selfClosing) stack.push(element);
  }
  if (stack.length !== 1) throw new XmlError(`Unclosed element <${stack[stack.length - 1].name}>.`);
  const top = root.children.find((c): c is XmlElement => typeof c !== 'string');
  if (!top) throw new XmlError('No root element.');
  return top;
}

export function childElements(element: XmlElement, name?: string): XmlElement[] {
  return element.children.filter((c): c is XmlElement => typeof c !== 'string' && (name === undefined || c.name === name));
}

export function firstChild(element: XmlElement, name: string): XmlElement | undefined {
  return childElements(element, name)[0];
}

export function textOf(element: XmlElement | undefined): string {
  if (!element) return '';
  return element.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
}

export function element(name: string, attributes: Record<string, string | number> = {}, children: XmlNode[] = []): XmlElement {
  return { name, attributes: new Map(Object.entries(attributes).map(([k, v]) => [k, String(v)])), children };
}

export function serializeXml(root: XmlElement): string {
  const out: string[] = ['<?xml version="1.0" encoding="utf-8"?>\n'];
  const write = (el: XmlElement, indent: string): void => {
    const attrs = [...el.attributes].map(([k, v]) => ` ${k}="${escapeAttribute(v)}"`).join('');
    if (el.children.length === 0) {
      out.push(`${indent}<${el.name}${attrs} />\n`);
      return;
    }
    if (el.children.every((c) => typeof c === 'string')) {
      out.push(`${indent}<${el.name}${attrs}>${escapeText(el.children.join(''))}</${el.name}>\n`);
      return;
    }
    out.push(`${indent}<${el.name}${attrs}>\n`);
    for (const child of el.children) {
      if (typeof child === 'string') {
        out.push(`${indent}  ${escapeText(child)}\n`);
      } else {
        write(child, indent + '  ');
      }
    }
    out.push(`${indent}</${el.name}>\n`);
  };
  write(root, '');
  return out.join('');
}
