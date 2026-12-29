/**
 * Element names as spelled in the source document (story 47).
 *
 * InternetTools keeps the source spelling of element names — `name()` of
 * `<DIV>` is "DIV" (FPC oracle corpus/fixtures/capture/attr-case-0032
 * `gap-element-name-out`, collation-0033 `e-name-*`) — while htmlparser2,
 * under linkedom, lower-cases every HTML tag name before the element is
 * created. This module re-reads the start tags the way the htmlparser2
 * tokenizer does (raw-text elements, comments, declarations, quoted
 * attribute values) and pairs them, in document order, with the elements
 * linkedom built. The pairing is only kept when every pair agrees
 * case-insensitively and the counts match; anything else (implied tags,
 * unusual markup) leaves the document without source names, and name()
 * falls back to the lower-cased name it reported before.
 */

const sourceNames = new WeakMap<object, string>();

const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp']);

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTagSectionEnd(ch: string): boolean {
  return ch === '/' || ch === '>' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/** Next `</name` (ASCII case-insensitive) at or after `from`. */
function indexOfCloseTag(html: string, lowerName: string, from: number): number {
  let at = html.indexOf('</', from);
  while (at !== -1) {
    if (html.slice(at + 2, at + 2 + lowerName.length).toLowerCase() === lowerName) {
      return at;
    }
    at = html.indexOf('</', at + 2);
  }
  return -1;
}

/** Start-tag names in source order, as htmlparser2's HTML tokenizer reads them. */
export function scanStartTagNames(html: string): string[] {
  const names: string[] = [];
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1 || lt + 1 >= n) {
      break;
    }
    const next = html[lt + 1] as string;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (next === '!' || next === '?' || next === '/') {
      const end = html.indexOf('>', lt + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (!isAsciiAlpha(next.charCodeAt(0))) {
      i = lt + 1;
      continue;
    }
    let k = lt + 1;
    while (k < n && !isTagSectionEnd(html[k] as string)) {
      k += 1;
    }
    const name = html.slice(lt + 1, k);
    // attributes up to the closing '>', honouring quoted values
    let selfClosing = false;
    while (k < n && html[k] !== '>') {
      const ch = html[k] as string;
      if (ch === '"' || ch === "'") {
        const close = html.indexOf(ch, k + 1);
        k = close === -1 ? n : close + 1;
        continue;
      }
      selfClosing = ch === '/' ? true : ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' ? selfClosing : false;
      k += 1;
    }
    names.push(name);
    i = k + 1;
    const lowerName = name.toLowerCase();
    if (RAW_TEXT.has(lowerName) && !selfClosing) {
      const end = indexOfCloseTag(html, lowerName, i);
      i = end === -1 ? n : end;
    }
  }
  return names;
}

interface ElementLike {
  readonly nodeType: number;
  readonly localName?: string;
  readonly childNodes?: ArrayLike<unknown>;
}

// Pre-order (document order), with an explicit stack: a hostile page nested
// tens of thousands deep must not overflow the call stack. Children are
// pushed in reverse so the first child is visited first.
function elementsInOrder(root: ElementLike): ElementLike[] {
  const out: ElementLike[] = [];
  const childElements = (node: ElementLike): ElementLike[] =>
    (node.childNodes === undefined ? [] : (Array.from(node.childNodes) as ElementLike[])).filter(
      (kid) => kid.nodeType === 1,
    );
  const pending = childElements(root).reverse();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    out.push(node);
    const kids = childElements(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      pending.push(kids[i] as ElementLike);
    }
  }
  return out;
}

/**
 * Record source spellings for the elements of `doc`, parsed from `html`.
 * Returns whether the pairing held (false → no names recorded).
 */
export function recordSourceElementNames(doc: object, html: string): boolean {
  const names = scanStartTagNames(html);
  const elements = elementsInOrder(doc as ElementLike);
  if (names.length !== elements.length) {
    return false;
  }
  for (let i = 0; i < names.length; i += 1) {
    if ((names[i] as string).toLowerCase() !== (elements[i]?.localName ?? '').toLowerCase()) {
      return false;
    }
  }
  elements.forEach((el, i) => {
    const name = names[i] as string;
    if (name !== el.localName) {
      sourceNames.set(el, name);
    }
  });
  return true;
}

/** The element's source spelling when it differs from its (lower-cased) local name. */
export function sourceElementName(node: object): string | undefined {
  return sourceNames.get(node);
}
