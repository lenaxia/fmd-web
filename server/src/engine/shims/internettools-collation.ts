import fontoxpath from 'fontoxpath';
const { evaluateXPath, registerCustomXPathFunction } = fontoxpath;

/**
 * InternetTools default-collation semantics (story 47), registered as the
 * `fmd:*` functions that xpath-collation-rewrite.ts routes comparisons and
 * collation-aware functions to.
 *
 * The default collation is `case-insensitive-clever`
 * (xquery.pas:10507, TXQCollationCodepointInsensitiveClever):
 * - compare → striCompareClever = strCompareClever(lowercase(a),
 *   lowercase(b)) (bbutils.pas:4559-4605): ASCII-only lower-casing, digit
 *   runs compared as numbers, leading zeros only break ties;
 * - equal / contains / starts-with / ends-with / index → striEqual,
 *   striContains, striBeginsWith, striEndsWith, striIndexOf
 *   (xquery.internals.collations.pas:327-355): ASCII case folding only.
 *
 * Comparisons follow TXQStaticContext.compareCommon (xquery.pas:7145) with
 * strictTypeChecking off (FMD2 never enables it): strings and nodes
 * compare as strings, a number against a string parses the string, JSON
 * null sorts below everything, booleans only meet booleans or castable
 * strings. Node strings are trimmed (XQGlobalTrimNodes, xquery.pas:5291);
 * JSON string values are not (they are not nodes in InternetTools).
 * Every expectation here is pinned by the FPC oracle batch
 * corpus/fixtures/capture/collation-0033.
 */

export const FMD_SEMANTICS_NS = 'https://fmd-web.dev/ns';

/** How the shim's node tree is read (injected by txquery-shim.ts). */
export interface SemanticsNodeView {
  /** JSON node-tree kind of an element, undefined for HTML/XML nodes. */
  jsonKind(node: object): 'map' | 'array' | 'string' | 'number' | 'boolean' | 'null' | undefined;
  /** FMD2 node → string (trimmed, XQGlobalTrimNodes). */
  nodeString(node: object): string;
  /** The element's name as spelled in the source document, when known. */
  sourceName(node: object): string | undefined;
}

// ---------------------------------------------------------------------------
// Collation primitives
// ---------------------------------------------------------------------------

/** FPC LowerCase: ASCII A-Z only. */
export function asciiLower(s: string): string {
  return /[A-Z]/u.test(s) ? s.replace(/[A-Z]/gu, (c) => String.fromCharCode(c.charCodeAt(0) + 32)) : s;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function sign(n: number): -1 | 0 | 1 {
  return n < 0 ? -1 : n > 0 ? 1 : 0;
}

/** bbutils.pas:4559 strCompareClever — a literal port. */
export function strCompareClever(t1: string, t2: string): -1 | 0 | 1 {
  let result: -1 | 0 | 1 = 0;
  let i = 0;
  let j = 0;
  while (i < t1.length && j < t2.length) {
    const c1 = t1.charCodeAt(i);
    const c2 = t2.charCodeAt(j);
    if (isDigit(c1) && isDigit(c2)) {
      const iz = i;
      const jz = j;
      while (i < t1.length && t1.charCodeAt(i) === 0x30) {
        i += 1;
      }
      while (j < t2.length && t2.charCodeAt(j) === 0x30) {
        j += 1;
      }
      const ib = i;
      const jb = j;
      while (i < t1.length && isDigit(t1.charCodeAt(i))) {
        i += 1;
      }
      while (j < t2.length && isDigit(t2.charCodeAt(j))) {
        j += 1;
      }
      if (i - ib !== j - jb) {
        return sign(i - ib - (j - jb));
      }
      for (let p = 0; p < i - ib; p += 1) {
        const d1 = t1.charCodeAt(ib + p);
        const d2 = t2.charCodeAt(jb + p);
        if (d1 !== d2) {
          return sign(d1 - d2);
        }
      }
      if (result === 0) {
        result = sign(i - iz - (j - jz));
      }
    } else {
      if (c1 !== c2) {
        // Pascal strings are UTF-8 bytes: byte order is code point order
        return sign((t1.codePointAt(i) ?? c1) - (t2.codePointAt(j) ?? c2));
      }
      i += 1;
      j += 1;
    }
  }
  if (result === 0) {
    result = sign(t1.length - t2.length);
  }
  return result;
}

/** The default collation's compare (striCompareClever). */
export function collationCompare(a: string, b: string): -1 | 0 | 1 {
  return strCompareClever(asciiLower(a), asciiLower(b));
}

/** The default collation's equal (striEqual). */
export function collationEqual(a: string, b: string): boolean {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}

// ---------------------------------------------------------------------------
// Items as InternetTools sees them
// ---------------------------------------------------------------------------

/** fontoxpath record of an attribute node (see xpath-collation-rewrite wrapItems). */
interface AttributeRecord {
  readonly 'fmd:attr': string;
  readonly 'fmd:name': string;
  readonly 'fmd:local': string;
}

export function isAttributeRecord(item: unknown): item is AttributeRecord {
  return item !== null && typeof item === 'object' && !Array.isArray(item)
    && typeof (item as Record<string, unknown>)['fmd:attr'] === 'string'
    && (item as { nodeType?: unknown }).nodeType === undefined;
}

/**
 * One atomized value. `untyped` marks values that came from nodes
 * (xs:untypedAtomic): min/max cast those to double.
 */
type Atom =
  | { readonly k: 'str'; readonly v: string; readonly untyped: boolean }
  | { readonly k: 'num'; readonly v: number }
  | { readonly k: 'bool'; readonly v: boolean }
  | { readonly k: 'null' }
  | { readonly k: 'obj' }
  | { readonly k: 'other'; readonly raw: unknown };

function isNode(item: unknown): item is { nodeType: number } {
  return item !== null && typeof item === 'object' && typeof (item as { nodeType?: unknown }).nodeType === 'number';
}

function jsonNumber(text: string): number {
  return text === 'INF' ? Infinity : text === '-INF' ? -Infinity : Number(text);
}

/**
 * Atomize a fontoxpath item sequence the InternetTools way. Arrays (XPath
 * arrays and JSON-tree arrays) are transparent, as in compareGeneral.
 */
function atomize(items: readonly unknown[], view: SemanticsNodeView, out: Atom[] = []): Atom[] {
  for (const item of items) {
    if (typeof item === 'string') {
      out.push({ k: 'str', v: item, untyped: false });
    } else if (typeof item === 'number') {
      out.push({ k: 'num', v: item });
    } else if (typeof item === 'boolean') {
      out.push({ k: 'bool', v: item });
    } else if (Array.isArray(item)) {
      atomize(item, view, out);
    } else if (isAttributeRecord(item)) {
      out.push({ k: 'str', v: pascalTrim(item['fmd:attr']), untyped: true });
    } else if (isNode(item)) {
      const kind = item.nodeType === 1 ? view.jsonKind(item) : undefined;
      const text = (item as { textContent?: string | null }).textContent ?? '';
      switch (kind) {
        case 'number':
          out.push({ k: 'num', v: jsonNumber(pascalTrim(text)) });
          break;
        case 'boolean':
          out.push({ k: 'bool', v: pascalTrim(text) === 'true' });
          break;
        case 'null':
          out.push({ k: 'null' });
          break;
        case 'string':
          out.push({ k: 'str', v: text, untyped: false });
          break;
        case 'array':
          atomize(childElements(item), view, out);
          break;
        case 'map':
          out.push({ k: 'obj' });
          break;
        default:
          out.push({ k: 'str', v: view.nodeString(item), untyped: true });
      }
    } else if (item === null || item === undefined) {
      continue;
    } else {
      out.push({ k: 'other', raw: item });
    }
  }
  return out;
}

function childElements(node: object): unknown[] {
  const kids = (node as { childNodes?: ArrayLike<unknown> }).childNodes;
  return kids === undefined ? [] : Array.from(kids).filter((k) => isNode(k) && k.nodeType === 1);
}

/** Pascal strTrim: chars in [#0..' ']. */
function pascalTrim(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  while (end > start && s.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  return s.slice(start, end);
}

/** InternetTools toString of one atom (sequence toString concatenates). */
function atomString(a: Atom): string {
  switch (a.k) {
    case 'str':
      return a.v;
    case 'num':
      return numberString(a.v);
    case 'bool':
      return a.v ? 'true' : 'false';
    case 'null':
      return 'null';
    case 'obj':
      throw new Error('FOTY0014: object cannot be used as string');
    case 'other':
      return String(a.raw);
  }
}

function numberString(n: number): string {
  if (Number.isNaN(n)) {
    return 'NaN';
  }
  if (!Number.isFinite(n)) {
    return n > 0 ? 'INF' : '-INF';
  }
  return String(n);
}

function stringArg(items: readonly unknown[], view: SemanticsNodeView): string {
  return atomize(items, view).map(atomString).join('');
}

// ---------------------------------------------------------------------------
// compareCommon (xquery.pas:7145)
// ---------------------------------------------------------------------------

type Ordering = 'lt' | 'eq' | 'gt' | 'nan';

function fromSign(n: number): Ordering {
  return n < 0 ? 'lt' : n > 0 ? 'gt' : 'eq';
}

function compareNumbers(a: number, b: number): Ordering {
  if (Number.isNaN(a) || Number.isNaN(b)) {
    return 'nan';
  }
  return a < b ? 'lt' : a > b ? 'gt' : 'eq';
}

const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/u;

/** vtodecimalstr + tryStrToBigDecimal (+ the 'N' float fallback). */
function stringToNumber(s: string): number {
  const t = pascalTrim(s);
  if (DECIMAL.test(t)) {
    return Number(t);
  }
  if (t.includes('N')) {
    if (t === 'NaN') {
      return NaN;
    }
    if (t === 'INF' || t === '+INF') {
      return Infinity;
    }
    if (t === '-INF') {
      return -Infinity;
    }
  }
  throw new Error(`FORG0001: Cannot convert "${t}" to a number`);
}

function stringToBoolean(s: string): boolean {
  const t = pascalTrim(s);
  if (t === 'true' || t === '1') {
    return true;
  }
  if (t === 'false' || t === '0') {
    return false;
  }
  throw new Error(`FORG0001: Cannot convert "${t}" to xs:boolean`);
}

const NATIVE_OPS: Readonly<Record<string, string>> = { '=': 'eq', '!=': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' };

/** Values outside the InternetTools-modelled kinds (dates, durations, …) keep fontoxpath's rules. */
function nativeOrdering(a: unknown, b: unknown): Ordering {
  const vars = { a, b };
  if (evaluateXPath('$a eq $b', null, null, vars) === true) {
    return 'eq';
  }
  if (evaluateXPath('$a lt $b', null, null, vars) === true) {
    return 'lt';
  }
  if (evaluateXPath('$a gt $b', null, null, vars) === true) {
    return 'gt';
  }
  return 'nan';
}

function rawOf(a: Atom): unknown {
  switch (a.k) {
    case 'other':
      return a.raw;
    case 'str':
      return a.v;
    case 'num':
      return a.v;
    case 'bool':
      return a.v;
    default:
      return null;
  }
}

/**
 * compareCommon for two atoms. `castUnknownToString` is true for value
 * comparisons (compareAtomic) and false for general ones (compareGeneral).
 */
function compareCommon(a: Atom, b: Atom, castUnknownToString: boolean): Ordering {
  if (a.k === 'obj' || b.k === 'obj') {
    throw new Error('XPTY0004: a JSON object cannot be compared');
  }
  if (a.k === 'other' || b.k === 'other') {
    return nativeOrdering(rawOf(a), rawOf(b));
  }
  if (a.k === b.k) {
    switch (a.k) {
      case 'bool':
        return fromSign(Number(a.v) - Number((b as typeof a).v));
      case 'num':
        return compareNumbers(a.v, (b as typeof a).v);
      case 'str':
        return fromSign(collationCompare(a.v, (b as typeof a).v));
      case 'null':
        return 'eq';
    }
  }
  if (b.k === 'null') {
    return 'gt';
  }
  if (a.k === 'null') {
    return 'lt';
  }
  if (castUnknownToString && (a.k === 'str' || b.k === 'str')) {
    return fromSign(collationCompare(atomString(a), atomString(b)));
  }
  if (a.k === 'num' || b.k === 'num') {
    const other = a.k === 'num' ? b : a;
    if (other.k !== 'str') {
      throw new Error('XPTY0004: cannot compare a number with a boolean');
    }
    const an = a.k === 'num' ? a.v : stringToNumber(a.k === 'str' ? a.v : '');
    const bn = b.k === 'num' ? b.v : stringToNumber(b.k === 'str' ? b.v : '');
    return compareNumbers(an, bn);
  }
  // one boolean, one string: the string is cast to xs:boolean
  const ab = a.k === 'bool' ? a.v : stringToBoolean(a.k === 'str' ? a.v : '');
  const bb = b.k === 'bool' ? b.v : stringToBoolean(b.k === 'str' ? b.v : '');
  return fromSign(Number(ab) - Number(bb));
}

const ACCEPT: Readonly<Record<string, readonly Ordering[]>> = {
  '=': ['eq'],
  '!=': ['lt', 'gt'],
  '<': ['lt'],
  '<=': ['lt', 'eq'],
  '>': ['gt'],
  '>=': ['gt', 'eq'],
  eq: ['eq'],
  ne: ['lt', 'gt', 'nan'],
  lt: ['lt'],
  le: ['lt', 'eq'],
  gt: ['gt'],
  ge: ['gt', 'eq'],
};

/** xqvalueEqualGeneric & co. (xquery__functions.pas:690-719). */
export function generalCompare(left: readonly unknown[], right: readonly unknown[], op: string, view: SemanticsNodeView): boolean {
  const accept = ACCEPT[op];
  if (accept === undefined || NATIVE_OPS[op] === undefined) {
    throw new Error(`unknown general comparison ${op}`);
  }
  const as = atomize(left, view);
  const bs = atomize(right, view);
  for (const a of as) {
    for (const b of bs) {
      if (accept.includes(compareCommon(a, b, false))) {
        return true;
      }
    }
  }
  return false;
}

/** xqvalueEqualAtomic & co. (xquery__functions.pas:650-688); empty → (). */
export function valueCompare(left: readonly unknown[], right: readonly unknown[], op: string, view: SemanticsNodeView): boolean | null {
  const accept = ACCEPT[op];
  if (accept === undefined || NATIVE_OPS[op] !== undefined) {
    throw new Error(`unknown value comparison ${op}`);
  }
  const as = atomize(left, view);
  const bs = atomize(right, view);
  if (as.length === 0 || bs.length === 0) {
    return null;
  }
  if (as.length > 1 || bs.length > 1) {
    throw new Error('XPTY0004: value comparison needs singletons');
  }
  return accept.includes(compareCommon(as[0] as Atom, bs[0] as Atom, true));
}

/** comparableTypes + compareAtomic (xquery.pas:7425 compareDeepAtomic, NaN = NaN). */
function deepEqualAtoms(a: Atom, b: Atom): boolean {
  if (a.k === 'other' || b.k === 'other') {
    return nativeOrdering(rawOf(a), rawOf(b)) === 'eq';
  }
  if (a.k !== b.k || a.k === 'obj' || a.k === 'null') {
    return false;
  }
  if (a.k === 'num' && b.k === 'num' && Number.isNaN(a.v) && Number.isNaN(b.v)) {
    return true;
  }
  return compareCommon(a, b, true) === 'eq';
}

// ---------------------------------------------------------------------------
// Functions (xquery__functions.pas)
// ---------------------------------------------------------------------------

function contains(items: readonly unknown[], search: readonly unknown[], view: SemanticsNodeView): boolean {
  const t = stringArg(search, view);
  return t === '' || asciiLower(stringArg(items, view)).includes(asciiLower(t));
}

function startsWith(items: readonly unknown[], search: readonly unknown[], view: SemanticsNodeView): boolean {
  return asciiLower(stringArg(items, view)).startsWith(asciiLower(stringArg(search, view)));
}

function endsWith(items: readonly unknown[], search: readonly unknown[], view: SemanticsNodeView): boolean {
  return asciiLower(stringArg(items, view)).endsWith(asciiLower(stringArg(search, view)));
}

function substringBefore(items: readonly unknown[], search: readonly unknown[], view: SemanticsNodeView): string {
  const a = stringArg(items, view);
  const b = stringArg(search, view);
  if (b === '') {
    return '';
  }
  const at = asciiLower(a).indexOf(asciiLower(b));
  return at === -1 ? '' : a.slice(0, at);
}

function substringAfter(items: readonly unknown[], search: readonly unknown[], view: SemanticsNodeView): string {
  const a = stringArg(items, view);
  const b = stringArg(search, view);
  if (b === '') {
    return a;
  }
  const at = asciiLower(a).indexOf(asciiLower(b));
  return at === -1 ? '' : a.slice(at + b.length);
}

function compare(a: readonly unknown[], b: readonly unknown[], view: SemanticsNodeView): number | null {
  if (a.length === 0 || b.length === 0) {
    return null;
  }
  return collationCompare(stringArg(a, view), stringArg(b, view));
}

/** bbutils strTrimAndNormalize(s, WHITE_SPACE): WHITE_SPACE = [#9, #10, #13, ' ']. */
function trimAndNormalize(s: string): string {
  return s.replace(/[\t\n\r ]+/gu, ' ').replace(/^ | $/gu, '');
}

/** xqFunctionContains_Token (xquery__functions.pas:5339). */
function containsToken(items: readonly unknown[], token: readonly unknown[], view: SemanticsNodeView): boolean {
  const atoms = atomize(items, view);
  if (atoms.length === 0) {
    return false;
  }
  const t = pascalTrim(stringArg(token, view));
  if (t === '') {
    return false;
  }
  return atoms.some((a) => trimAndNormalize(atomString(a)).split(' ').some((part) => collationEqual(part, t)));
}

/** xqFunctionIndex_of (xquery__functions.pas:2594): comparableTypes and equalAtomic. */
function indexOf(items: readonly unknown[], search: readonly unknown[], view: SemanticsNodeView): number[] {
  const needle = atomize(search, view);
  if (needle.length !== 1) {
    throw new Error('XPTY0004: index-of needs a single search value');
  }
  const n = needle[0] as Atom;
  const out: number[] = [];
  atomize(items, view).forEach((a, i) => {
    const comparable = (a.k === n.k && a.k !== 'obj' && a.k !== 'null') || a.k === 'other' || n.k === 'other';
    if (comparable && compareCommon(a, n, true) === 'eq') {
      out.push(i + 1);
    }
  });
  return out;
}

function atomValue(a: Atom): unknown {
  switch (a.k) {
    case 'str':
      return a.v;
    case 'num':
      return a.v;
    case 'bool':
      return a.v;
    case 'other':
      return a.raw;
    default:
      throw new Error('XPTY0004: JSON null/object values are not atomic here');
  }
}

/** xqFunctionDistinct_values (xquery__functions.pas:2637): first of each equal class wins. */
function distinctValues(items: readonly unknown[], view: SemanticsNodeView): unknown[] {
  const kept: Atom[] = [];
  for (const a of atomize(items, view)) {
    if (!kept.some((k) => deepEqualAtoms(k, a))) {
      kept.push(a);
    }
  }
  return kept.map(atomValue);
}

/** fn:deep-equal over atomic values (xqvalueDeep_equal, xquery.pas:5551). */
function deepEqual(a: readonly unknown[], b: readonly unknown[], view: SemanticsNodeView): boolean {
  const as = atomize(a, view);
  const bs = atomize(b, view);
  return as.length === bs.length && as.every((x, i) => deepEqualAtoms(x, bs[i] as Atom));
}

/** xqFunctionminmax (xquery__functions.pas:3066): untyped → double, strings by collation. */
function minMax(items: readonly unknown[], asMin: boolean, view: SemanticsNodeView): unknown {
  const atoms = atomize(items, view).map((a): Atom => (a.k === 'str' && a.untyped ? { k: 'num', v: stringToNumber(a.v) } : a));
  if (atoms.length === 0) {
    return null;
  }
  const kinds = new Set(atoms.map((a) => a.k));
  if (kinds.size > 1) {
    throw new Error('FORG0006: min/max over mixed types');
  }
  const first = atoms[0] as Atom;
  switch (first.k) {
    case 'num': {
      let best = first.v;
      if (Number.isNaN(best)) {
        return NaN;
      }
      for (const a of atoms) {
        const v = (a as typeof first).v;
        if (Number.isNaN(v)) {
          return NaN;
        }
        if ((v < best) === asMin) {
          best = v;
        }
      }
      return best;
    }
    case 'str': {
      let best = first.v;
      for (const a of atoms) {
        const v = (a as typeof first).v;
        if ((collationCompare(v, best) < 0) === asMin) {
          best = v;
        }
      }
      return best;
    }
    case 'bool': {
      return asMin ? atoms.every((a) => (a as typeof first).v) : atoms.some((a) => (a as typeof first).v);
    }
    case 'other': {
      const raws = atoms.map(rawOf);
      return evaluateXPath(asMin ? 'fn:min($s)' : 'fn:max($s)', null, null, { s: raws });
    }
    default:
      throw new Error('FORG0006: min/max over JSON null/object');
  }
}

/** compareDirect (xquery__functions.pas:5602): node strings by collation, else compareDeepAtomic. */
function sortOrder(items: readonly unknown[], view: SemanticsNodeView): number[] {
  const keyed = items.map((item, i) => {
    const atoms = atomize([item], view);
    if (atoms.length !== 1) {
      throw new Error('XPTY0004: sort key must be a single atomic value');
    }
    return { i, key: atoms[0] as Atom };
  });
  const cmp = (x: Atom, y: Atom): number => {
    if (x.k === 'num' && y.k === 'num' && (Number.isNaN(x.v) || Number.isNaN(y.v))) {
      // compareDeepAtomic moves NaN first
      return Number(!Number.isNaN(x.v)) - Number(!Number.isNaN(y.v));
    }
    const comparable = x.k === y.k ? x.k !== 'obj' && x.k !== 'null' : x.k === 'other' || y.k === 'other';
    if (!comparable) {
      throw new Error('XPTY0004: sorting failed, values are not comparable');
    }
    const r = compareCommon(x, y, true);
    return r === 'lt' ? -1 : r === 'gt' ? 1 : 0;
  };
  return keyed.sort((p, q) => cmp(p.key, q.key) || p.i - q.i).map((p) => p.i + 1);
}

/** name()/local-name(): attributes and elements keep their source spelling. */
function nodeName(items: readonly unknown[], local: boolean, view: SemanticsNodeView): string {
  if (items.length === 0) {
    return '';
  }
  if (items.length > 1) {
    throw new Error('XPTY0004: name() needs a single node');
  }
  const item = items[0];
  if (isAttributeRecord(item)) {
    return local ? item['fmd:local'] : item['fmd:name'];
  }
  if (!isNode(item)) {
    throw new Error('XPTY0004: name() needs a node');
  }
  if (item.nodeType === 1) {
    const element = item as { localName?: string; nodeName?: string };
    const name = view.jsonKind(item) === undefined ? view.sourceName(item) : undefined;
    return name ?? element.localName ?? element.nodeName ?? '';
  }
  if (item.nodeType === 7) {
    return (item as { target?: string }).target ?? '';
  }
  return '';
}

/** Element name test (nodeCollation.equal = striEqual); JSON-tree keys stay exact. */
function nameIs(element: unknown, test: string, view: SemanticsNodeView): boolean {
  if (!isNode(element) || element.nodeType !== 1) {
    return false;
  }
  const name = (element as { localName?: string }).localName ?? '';
  return view.jsonKind(element) !== undefined ? name === test : collationEqual(name, test);
}

/** pxp:split-equal (xquery__functions.pas:1756): strSplit then collation.equal. */
function splitEqual(list: readonly unknown[], searched: readonly unknown[], sep: string, view: SemanticsNodeView): boolean {
  const s = stringArg(searched, view);
  return stringArg(list, view).split(sep).some((part) => collationEqual(part, s));
}

/** pxp:is-nth (xquery__functions.pas:1921): i = a·n + b for some n ≥ 0. */
function isNth(i: number, a: number, b: number): boolean {
  if (a === 0) {
    return i === b;
  }
  const n = Math.trunc((i - b) / a);
  return n >= 0 && i === a * n + b;
}

/**
 * Permutation (1-based) that puts every run of consecutive attributes of
 * one element into the element's source attribute order, leaving all
 * other items in place. Items are `{fmd:owner, fmd:name}` records for
 * attributes (xpath-collation-rewrite.ts sourceOrdered) or anything else.
 */
function sourceOrder(items: readonly unknown[]): number[] {
  const out: number[] = [];
  let i = 0;
  const ownerOf = (item: unknown): object | null => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return null;
    }
    const owner = (item as Record<string, unknown>)['fmd:owner'];
    return owner !== null && typeof owner === 'object' && !isAttributeRecord(item) ? owner : null;
  };
  while (i < items.length) {
    const owner = ownerOf(items[i]);
    if (owner === null) {
      out.push(i + 1);
      i += 1;
      continue;
    }
    let j = i;
    while (j < items.length && ownerOf(items[j]) === owner) {
      j += 1;
    }
    const names = Array.from((owner as { attributes?: Iterable<{ name: string }> }).attributes ?? [], (a) => a.name);
    const run: { at: number; index: number }[] = [];
    for (let k = i; k < j; k += 1) {
      const name = String((items[k] as Record<string, unknown>)['fmd:name']);
      run.push({ at: k + 1, index: names.indexOf(name) });
    }
    run.sort((x, y) => x.index - y.index || x.at - y.at);
    out.push(...run.map((r) => r.at));
    i = j;
  }
  return out;
}

function seq(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
}

let registered = false;

/** Register the fmd:* semantics functions (idempotent). */
export function registerInternetToolsSemantics(view: SemanticsNodeView): void {
  if (registered) {
    return;
  }
  registered = true;
  const ns = FMD_SEMANTICS_NS;
  const fn = (localName: string, args: string[], ret: string, impl: (...a: unknown[]) => unknown): void => {
    registerCustomXPathFunction({ namespaceURI: ns, localName }, args, ret, (_dc: unknown, ...a: unknown[]) => impl(...a));
  };
  const items = 'item()*';
  fn('general-compare', [items, items, 'xs:string'], 'xs:boolean', (a, b, op) => generalCompare(seq(a), seq(b), String(op), view));
  fn('value-compare', [items, items, 'xs:string'], 'xs:boolean?', (a, b, op) => valueCompare(seq(a), seq(b), String(op), view));
  fn('contains', [items, items], 'xs:boolean', (a, b) => contains(seq(a), seq(b), view));
  fn('starts-with', [items, items], 'xs:boolean', (a, b) => startsWith(seq(a), seq(b), view));
  fn('ends-with', [items, items], 'xs:boolean', (a, b) => endsWith(seq(a), seq(b), view));
  fn('substring-before', [items, items], 'xs:string', (a, b) => substringBefore(seq(a), seq(b), view));
  fn('substring-after', [items, items], 'xs:string', (a, b) => substringAfter(seq(a), seq(b), view));
  fn('compare', [items, items], 'xs:integer?', (a, b) => compare(seq(a), seq(b), view));
  fn('contains-token', [items, items], 'xs:boolean', (a, b) => containsToken(seq(a), seq(b), view));
  fn('index-of', [items, items], 'xs:integer*', (a, b) => indexOf(seq(a), seq(b), view));
  fn('distinct-values', [items], 'item()*', (a) => distinctValues(seq(a), view));
  fn('deep-equal', [items, items], 'xs:boolean', (a, b) => deepEqual(seq(a), seq(b), view));
  fn('min', [items], 'item()?', (a) => minMax(seq(a), true, view));
  fn('max', [items], 'item()?', (a) => minMax(seq(a), false, view));
  fn('sort-order', [items], 'xs:integer*', (a) => sortOrder(seq(a), view));
  fn('name', [items], 'xs:string', (a) => nodeName(seq(a), false, view));
  fn('local-name', [items], 'xs:string', (a) => nodeName(seq(a), true, view));
  fn('name-is', ['element()', 'xs:string'], 'xs:boolean', (el, test) => nameIs(el, String(test), view));
  fn('split-equal', [items, items, 'xs:string'], 'xs:boolean', (a, b, sep) => splitEqual(seq(a), seq(b), String(sep), view));
  fn('is-nth', ['xs:integer', 'xs:integer', 'xs:integer'], 'xs:boolean', (i, a, b) => isNth(Number(i), Number(a), Number(b)));
  fn('source-order', [items], 'xs:integer*', (a) => sourceOrder(seq(a)));
  // attributes in the parser's source order (fontoxpath orders them by name)
  fn('attributes', ['element()'], 'attribute()*', (el) => {
    const attrs = (el as { attributes?: Iterable<unknown> }).attributes;
    return attrs === undefined ? [] : Array.from(attrs);
  });
}
