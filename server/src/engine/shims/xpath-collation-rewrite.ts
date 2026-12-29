import fontoxpath from 'fontoxpath';
import { cssToXPath } from './internettools-css.js';
const { parseScript, evaluateXPath } = fontoxpath;

/**
 * InternetTools comparison semantics, applied as a source rewrite over the
 * fontoxpath AST (DESIGN.md §5.6, story 47).
 *
 * FMD2 evaluates every XPath with the InternetTools default static
 * context: its default collation is the FIRST registered one,
 * `case-insensitive-clever` (xquery.pas:10507 "first is default",
 * xquery.internals.collations.pas:82 internalDefaultCollation), and FMD2
 * never changes it (baseunits/XQueryEngineHTML.pas:384-400 only configures
 * the tree parser). fontoxpath supports no collations at all, so the
 * operations that use the default collation are routed to `fmd:*` custom
 * functions (internettools-collation.ts) that port the Pascal code:
 *
 * - general (`= != < <= > >=`) and value (`eq ne lt le gt ge`)
 *   comparisons → `fmd:general-compare` / `fmd:value-compare`
 *   (xquery.pas:7145 compareCommon, :7397 compareGeneral);
 * - contains, starts-with, ends-with, substring-before, substring-after,
 *   compare, contains-token, index-of, distinct-values, deep-equal, min,
 *   max and sort, when called WITHOUT an explicit collation argument
 *   (xquery__functions.pas:1679-1750, 2594, 2637, 2779, 3085, 5339, 5725);
 * - name() / local-name() report the element's source spelling;
 * - element name tests match ASCII-case-insensitively
 *   (xquery.pas:9424 nodeCondition.equalFunction := nodeCollation.equal).
 *
 * fontoxpath refuses attribute nodes as custom-function arguments, so
 * every rewritten argument goes through {@link wrapItems}: attribute
 * nodes become `map{"fmd:attr": value, "fmd:name": name, "fmd:local":
 * local-name}` records; every other item passes through unchanged.
 * The same wrapping is applied to the dialect's own `fmd:json`,
 * `fmd:parse-json`, `fmd:not`, `fmd:string` and `fmd:string-join` calls,
 * which fixes `not(@x)`, `string(@x)` and `json(@data-x)`.
 *
 * Positions come from the AST: `parseScript(..., {debug: true})` wraps
 * sub-expressions in `x:stackTrace` elements carrying source offsets. The
 * rewrite is all-or-nothing: if any span is missing, the pieces do not
 * line up, or the result does not parse, the input is returned unchanged.
 */

type AstNode = AstElement | AstLeaf;

interface AstElement {
  readonly type: 'el';
  readonly localName: string;
  readonly attrs: Map<string, string>;
  children: AstNode[];
  parent: AstElement | null;
}

interface AstLeaf {
  readonly type: 'text' | 'other';
  data: string;
  parent: AstElement | null;
}

function localOf(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

const nodesFactory = {
  createElementNS: (_ns: string, name: string): AstElement => ({
    type: 'el',
    localName: localOf(name),
    attrs: new Map(),
    children: [],
    parent: null,
  }),
  createTextNode: (data: string): AstLeaf => ({ type: 'text', data, parent: null }),
  createCDATASection: (data: string): AstLeaf => ({ type: 'text', data, parent: null }),
  createComment: (data: string): AstLeaf => ({ type: 'other', data, parent: null }),
  createProcessingInstruction: (_target: string, data: string): AstLeaf => ({ type: 'other', data, parent: null }),
  createAttributeNS: (): never => {
    throw new Error('xpath-collation-rewrite: attribute nodes are not used');
  },
};

const documentWriter = {
  insertBefore: (parent: AstElement, node: AstNode, ref: AstNode | null): void => {
    node.parent = parent;
    const at = ref === null ? -1 : parent.children.indexOf(ref);
    if (at === -1) {
      parent.children.push(node);
    } else {
      parent.children.splice(at, 0, node);
    }
  },
  removeChild: (parent: AstElement, child: AstNode): void => {
    parent.children = parent.children.filter((c) => c !== child);
  },
  setAttributeNS: (node: AstElement, _ns: string, name: string, value: string): void => {
    node.attrs.set(localOf(name), value);
  },
  removeAttributeNS: (node: AstElement, _ns: string, name: string): void => {
    node.attrs.delete(localOf(name));
  },
  setData: (node: AstLeaf, data: string): void => {
    node.data = data;
  },
};

const FMD_PREFIX_NS = 'https://fmd-web.dev/ns';
const FN_NS = 'http://www.w3.org/2005/xpath-functions';

function parseOptions(debug: boolean): Parameters<typeof parseScript>[1] {
  return {
    language: evaluateXPath.XPATH_3_1_LANGUAGE,
    debug,
    namespaceResolver: (prefix: string | null): string | null => {
      if (prefix === 'fmd') {
        return FMD_PREFIX_NS;
      }
      if (prefix === null || prefix === '') {
        return 'http://www.w3.org/1999/xhtml';
      }
      return null;
    },
  };
}

function parseAst(expression: string, debug: boolean): AstElement {
  // The factory/writer pair builds this module's plain tree; fontoxpath's
  // declared DOM types are structural only.
  return parseScript(
    expression,
    parseOptions(debug),
    nodesFactory as unknown as Parameters<typeof parseScript>[2],
    documentWriter as unknown as Parameters<typeof parseScript>[3],
  ) as unknown as AstElement;
}

function elementChildren(node: AstElement): AstElement[] {
  return node.children.filter((c): c is AstElement => c.type === 'el');
}

function child(node: AstElement, localName: string): AstElement | undefined {
  return elementChildren(node).find((c) => c.localName === localName);
}

function textOf(node: AstNode): string {
  return node.type === 'el' ? node.children.map(textOf).join('') : node.type === 'text' ? node.data : '';
}

interface Span {
  readonly start: number;
  readonly end: number;
  /** the expression element the span covers (first non-stackTrace descendant) */
  readonly expr: AstElement;
}

function spanOfStackTrace(node: AstElement): Span | null {
  const start = node.attrs.get('start');
  const end = node.attrs.get('end');
  if (start === undefined || end === undefined) {
    return null;
  }
  let expr: AstElement | undefined = node;
  while (expr !== undefined && expr.localName === 'stackTrace') {
    expr = elementChildren(expr)[0];
  }
  if (expr === undefined) {
    return null;
  }
  const s = (JSON.parse(start) as { offset: number }).offset;
  const e = (JSON.parse(end) as { offset: number }).offset;
  return { start: s, end: e, expr };
}

/** Span of the operand/argument element: its first stackTrace child. */
function operandSpan(holder: AstElement | undefined): Span | null {
  if (holder === undefined) {
    return null;
  }
  const first = elementChildren(holder)[0];
  return first !== undefined && first.localName === 'stackTrace' ? spanOfStackTrace(first) : null;
}

/** Span of an expression node: its nearest enclosing stackTrace. */
function ownSpan(node: AstElement): Span | null {
  const parent = node.parent;
  return parent === null || parent.localName !== 'stackTrace' ? null : spanOfStackTrace(parent);
}

/**
 * Span of an operand holder (firstOperand / secondOperand). fontoxpath
 * does not wrap every expression in a stackTrace (e.g. `last() - 1`); a
 * binary operator without one spans from its first operand's start to its
 * second operand's end, which is exact because the operator text sits
 * between them.
 */
function holderSpan(holder: AstElement | undefined): Span | null {
  if (holder === undefined) {
    return null;
  }
  const direct = operandSpan(holder);
  if (direct !== null) {
    return direct;
  }
  const expr = elementChildren(holder)[0];
  if (expr === undefined) {
    return null;
  }
  const a = holderSpan(child(expr, 'firstOperand'));
  const b = holderSpan(child(expr, 'secondOperand'));
  return a === null || b === null ? null : { start: a.start, end: b.end, expr };
}

class RewriteAbort extends Error {}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly render: (r: Renderer) => string;
}

interface Renderer {
  (span: { readonly start: number; readonly end: number }): string;
}

const GENERAL_OPS: Readonly<Record<string, string>> = {
  equalOp: '=',
  notEqualOp: '!=',
  lessThanOp: '<',
  lessThanOrEqualOp: '<=',
  greaterThanOp: '>',
  greaterThanOrEqualOp: '>=',
};

const VALUE_OPS: Readonly<Record<string, string>> = {
  eqOp: 'eq',
  neOp: 'ne',
  ltOp: 'lt',
  leOp: 'le',
  gtOp: 'gt',
  geOp: 'ge',
};

/** fn:* functions that use the default collation, by the arity WITHOUT a collation argument. */
const COLLATION_FUNCTIONS: Readonly<Record<string, readonly number[]>> = {
  contains: [2],
  'starts-with': [2],
  'ends-with': [2],
  'substring-before': [2],
  'substring-after': [2],
  compare: [2],
  'contains-token': [2],
  'index-of': [2],
  'distinct-values': [1],
  'deep-equal': [2],
  min: [1],
  max: [1],
  sort: [1],
  name: [0, 1],
  'local-name': [0, 1],
};

/** The dialect's own custom functions whose arguments may carry attribute nodes. */
const FMD_WRAPPED_FUNCTIONS: ReadonlySet<string> = new Set(['json', 'parse-json', 'not', 'string', 'string-join', 'split-equal']);

const LITERAL_EXPRS: ReadonlySet<string> = new Set([
  'stringConstantExpr',
  'integerConstantExpr',
  'decimalConstantExpr',
  'doubleConstantExpr',
]);

/**
 * `(X) ! (if (. instance of attribute()) then map{…} else .)` — the
 * attribute-safe form of an argument (literals need no wrapping).
 */
export function wrapItems(rendered: string, expr: AstElement | null = null): string {
  if (expr !== null && LITERAL_EXPRS.has(expr.localName)) {
    return rendered;
  }
  return `(${rendered}) ! (if (. instance of attribute()) then map{"fmd:attr": fn:string(.), "fmd:name": fn:name(.), "fmd:local": fn:local-name(.)} else .)`;
}

const OPERATOR_TEXT = /^\s*(=|!=|<=|>=|<|>|eq|ne|lt|le|gt|ge)\s*$/u;

function collectEdits(root: AstElement, source: string): Edit[] {
  const edits: Edit[] = [];
  const visit = (node: AstElement): void => {
    const general = GENERAL_OPS[node.localName];
    const value = VALUE_OPS[node.localName];
    if (general !== undefined || value !== undefined) {
      const a = holderSpan(child(node, 'firstOperand'));
      const b = holderSpan(child(node, 'secondOperand'));
      if (a === null || b === null) {
        throw new RewriteAbort(`no operand span for ${node.localName}`);
      }
      const between = OPERATOR_TEXT.exec(source.slice(a.end, b.start));
      const op = general ?? value ?? '';
      if (between === null || between[1] !== op) {
        throw new RewriteAbort(`operator text does not line up for ${node.localName}`);
      }
      const fn = general !== undefined ? 'fmd:general-compare' : 'fmd:value-compare';
      edits.push({
        start: a.start,
        end: b.end,
        render: (r) => `${fn}(${wrapItems(r(a), a.expr)}, ${wrapItems(r(b), b.expr)}, "${op}")`,
      });
    } else if (node.localName === 'functionCallExpr') {
      collectCallEdit(node, source, edits);
    } else if (node.localName === 'pathExpr') {
      collectAttributeOrderEdit(node, source, edits);
    }
    if (SET_OPS.has(node.localName) || node.localName === 'pathExpr') {
      collectSourceOrderEdit(node, source, edits);
    }
    for (const c of elementChildren(node)) {
      visit(c);
    }
  };
  visit(root);
  return edits;
}

let sortVariableCounter = 0;

function collectCallEdit(node: AstElement, source: string, edits: Edit[]): void {
  const nameEl = child(node, 'functionName');
  if (nameEl === undefined) {
    return;
  }
  const prefix = nameEl.attrs.get('prefix') ?? '';
  const uri = nameEl.attrs.get('URI');
  const local = textOf(nameEl);
  const argsEl = child(node, 'arguments');
  const args = argsEl === undefined ? [] : elementChildren(argsEl);
  const isFn = (prefix === '' || prefix === 'fn') && (uri === undefined || uri === FN_NS);
  const isFmd = prefix === 'fmd';
  const arities = isFn ? COLLATION_FUNCTIONS[local] : undefined;
  if (isFmd && local === 'css') {
    collectCssEdit(node, args, edits);
    return;
  }
  const wrapsFmd = isFmd && FMD_WRAPPED_FUNCTIONS.has(local);
  if ((arities === undefined || !arities.includes(args.length)) && !wrapsFmd) {
    return;
  }
  const span = ownSpan(node);
  if (span === null) {
    throw new RewriteAbort(`no span for ${local}()`);
  }
  const argSpans = args.map((a) => (a.localName === 'stackTrace' ? spanOfStackTrace(a) : null));
  if (argSpans.some((s) => s === null)) {
    throw new RewriteAbort(`no argument span for ${local}()`);
  }
  const spans = argSpans as Span[];
  if (!/^(fn:|fmd:)?[\w.-]+\s*\(/u.test(source.slice(span.start, span.end))) {
    throw new RewriteAbort(`call text does not line up for ${local}()`);
  }
  const wrapped = (r: Renderer, i: number): string => wrapItems(r(spans[i] as Span), (spans[i] as Span).expr);
  let render: (r: Renderer) => string;
  if (wrapsFmd) {
    if (local === 'string' && spans.length === 0) {
      render = () => `fmd:string(${wrapItems('.')})`;
    } else if (local === 'string-join' && spans.length === 1) {
      render = (r) => `fmd:string-join(${wrapped(r, 0)}, "")`;
    } else if (local === 'string-join' && spans.length === 2) {
      render = (r) => `fmd:string-join(${wrapped(r, 0)}, ${r(spans[1] as Span)})`;
    } else {
      render = (r) => `fmd:${local}(${spans.map((_s, i) => wrapped(r, i)).join(', ')})`;
    }
  } else if (local === 'sort') {
    sortVariableCounter += 1;
    const v = `$fmd-sorted-${sortVariableCounter}`;
    render = (r) => `(let ${v} := (${r(spans[0] as Span)}) return for $fmd-i in fmd:sort-order(${wrapItems(v)}) return ${v}[$fmd-i])`;
  } else if ((local === 'name' || local === 'local-name') && spans.length === 0) {
    render = () => `fmd:${local}(${wrapItems('.')})`;
  } else {
    render = (r) => `fmd:${local}(${spans.map((_s, i) => wrapped(r, i)).join(', ')})`;
  }
  edits.push({ start: span.start, end: span.end, render });
}

/**
 * `css("literal")` → the InternetTools CSS term tree as XPath
 * (internettools-css.ts), itself run through this rewrite so class, id,
 * attribute and element-name matching use the collation. A selector that
 * does not parse raises, as pxp:CSS does (FMD2 swallows it to empty).
 * Non-literal arguments keep the linkedom `fmd:css` lookup.
 */
function collectCssEdit(node: AstElement, args: readonly AstElement[], edits: Edit[]): void {
  if (args.length !== 1) {
    return;
  }
  const span = ownSpan(node);
  const arg = args[0] === undefined || args[0].localName !== 'stackTrace' ? null : spanOfStackTrace(args[0]);
  if (span === null || arg === null || arg.expr.localName !== 'stringConstantExpr') {
    return;
  }
  const valueEl = child(arg.expr, 'value');
  const selector = valueEl === undefined ? '' : textOf(valueEl);
  let xpath: string;
  try {
    xpath = applyInternetToolsSemantics(cssToXPath(selector));
  } catch {
    xpath = 'fn:error()';
  }
  edits.push({ start: span.start, end: span.end, render: () => `(${xpath})` });
}

/**
 * `@*` in source attribute order. fontoxpath sorts attribute nodes of one
 * element by local name (its document-order comparator, fontoxpath.js
 * `rd()`: `c.value.node.localName > d.value.node.localName`); InternetTools
 * keeps the parser's source order. A path whose only wildcard attribute
 * step is `P/@*[preds]rest` becomes
 * `(P) ! (if (. instance of element()) then fmd:attributes(.)[preds] else ())`
 * — the simple map keeps element order and each element's source order.
 * A trailing single function step (`/name()`, `/string()`) is mapped with
 * `!` so it is not re-sorted; longer rests keep `/` (their node results are
 * in document order anyway).
 */
function collectAttributeOrderEdit(path: AstElement, source: string, edits: Edit[]): void {
  const steps = elementChildren(path).filter((c) => c.localName === 'stepExpr');
  const wildcardAttr = steps.filter((st) => {
    const axis = child(st, 'xpathAxis');
    return axis !== undefined && textOf(axis) === 'attribute' && child(st, 'Wildcard') !== undefined;
  });
  if (wildcardAttr.length !== 1) {
    return;
  }
  const span = ownSpan(path);
  if (span === null) {
    return;
  }
  const step = wildcardAttr[0] as AstElement;
  const stepIndex = steps.indexOf(step);
  const predicates = child(step, 'predicates');
  const predSpans = predicates === undefined ? [] : elementChildren(predicates).map((p) => (p.localName === 'stackTrace' ? spanOfStackTrace(p) : null));
  if (predSpans.some((p) => p === null)) {
    return;
  }
  // locate the step text: the last `@*` / `attribute::*` before the first predicate (or the rest)
  const nested = collectNestedSpans(path).filter((n) => n.start >= span.start && n.end <= span.end);
  const masked = maskRanges(source, span.start, span.end, nested);
  const searchEnd = predSpans.length > 0 ? (predSpans[0] as Span).start : span.end;
  const re = /@\s*\*|attribute\s*::\s*\*/gu;
  let token: RegExpExecArray | null = null;
  for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
    if (span.start + m.index + m[0].length <= searchEnd) {
      token = m;
    }
  }
  if (token === null) {
    return;
  }
  const tokenStart = span.start + token.index;
  let tokenEnd = tokenStart + token[0].length;
  if (predSpans.length > 0) {
    const close = source.indexOf(']', (predSpans[predSpans.length - 1] as Span).end);
    if (close === -1) {
      return;
    }
    tokenEnd = close + 1;
  }
  const before = source.slice(span.start, tokenStart);
  const sep = /(\/\/|\/)\s*$/u.exec(before);
  if (stepIndex > 0 && sep === null) {
    return;
  }
  const prefixEnd = sep === null ? tokenStart : span.start + sep.index;
  const rest = steps.slice(stepIndex + 1);
  const restIsOneFunctionStep = rest.length === 1 && child(rest[0] as AstElement, 'filterExpr') !== undefined
    && /^\s*\/(?!\/)/u.test(source.slice(tokenEnd, span.end));
  edits.push({
    start: span.start,
    end: span.end,
    render: (r) => {
      const prefix = prefixEnd > span.start ? r({ start: span.start, end: prefixEnd }) : '';
      let base: string;
      if (sep === null) {
        base = '.';
      } else if (sep[1] === '//') {
        base = `${prefix}/descendant-or-self::node()`;
      } else {
        base = prefix === '' ? '/' : prefix;
      }
      const preds = predSpans.map((p) => `[${r(p as Span)}]`).join('');
      const attrs = `(${base}) ! (if (. instance of element()) then fmd:attributes(.)${preds} else ())`;
      if (tokenEnd >= span.end) {
        return `(${attrs})`;
      }
      const restText = r({ start: tokenEnd, end: span.end });
      return restIsOneFunctionStep ? `((${attrs}) ! ${restText.replace(/^\s*\//u, '')})` : `((${attrs})${restText})`;
    },
  });
}

const SET_OPS: ReadonlySet<string> = new Set(['unionOp', 'intersectOp', 'exceptOp']);

function containsAttributeStep(node: AstElement): boolean {
  if (node.localName === 'xpathAxis' && textOf(node) === 'attribute') {
    return true;
  }
  return elementChildren(node).some(containsAttributeStep);
}

/** A union / intersect / except over attribute steps somewhere inside `node` (or `node` itself). */
function hasAttributeSetOp(node: AstElement): boolean {
  if (SET_OPS.has(node.localName) && containsAttributeStep(node)) {
    return true;
  }
  return elementChildren(node).some(hasAttributeSetOp);
}

let sourceOrderCounter = 0;

/** `(E)` with each run of attributes of one element put back in source order. */
function sourceOrdered(rendered: string): string {
  sourceOrderCounter += 1;
  const v = `$fmd-so-${sourceOrderCounter}`;
  return `(let ${v} := (${rendered}) return for $fmd-i in fmd:source-order(${v} ! (if (. instance of attribute()) then map{"fmd:owner": .., "fmd:name": fn:name(.)} else .)) return ${v}[$fmd-i])`;
}

/**
 * Document order of attributes produced by unions (`img/(@data-src|@src)`,
 * MHScans.lua:73, SubManhwa.lua:83). Every fontoxpath operator that sorts
 * — `|`, `intersect`, `except` and the path operator — orders attributes
 * of one element by local name (fontoxpath.js `rd()`), so the set
 * operation and every path around it is re-sorted: within document order
 * only runs of same-element attributes move, which is exactly where
 * InternetTools' order (source order) differs. A path ending in a single
 * function step (`…/(@a|@b)/string()`) is split so the step maps over the
 * re-ordered nodes with `!`. Positional predicates applied to such a set
 * inside a path still see fontoxpath's order.
 */
function collectSourceOrderEdit(node: AstElement, source: string, edits: Edit[]): void {
  if (!hasAttributeSetOp(node)) {
    return;
  }
  const span = ownSpan(node);
  if (span === null) {
    return;
  }
  if (node.localName === 'pathExpr') {
    const steps = elementChildren(node).filter((c) => c.localName === 'stepExpr');
    const last = steps[steps.length - 1];
    const lastFilter = last === undefined ? undefined : child(last, 'filterExpr');
    const lastIsFunction = last !== undefined && lastFilter !== undefined && child(last, 'predicates') === undefined
      && steps.length > 1 && hasDescendant(lastFilter, 'functionCallExpr') && !hasAttributeSetOp(lastFilter);
    if (lastIsFunction) {
      const text = source.slice(span.start, span.end);
      const m = /\/\s*((fn:|fmd:)?[\w.-]+\s*\((?:[^()]|\([^()]*\))*\))\s*$/u.exec(text);
      if (m === null || m[1] === undefined) {
        return;
      }
      const sepAt = span.start + m.index;
      const fnStart = span.start + m.index + m[0].indexOf(m[1]);
      edits.push({
        start: span.start,
        end: span.end,
        render: (r) => `(${sourceOrdered(r({ start: span.start, end: sepAt }))} ! ${r({ start: fnStart, end: span.end })})`,
      });
      return;
    }
  }
  edits.push({ start: span.start, end: span.end, render: (r) => sourceOrdered(r(span)) });
}

function hasDescendant(node: AstElement, localName: string): boolean {
  return elementChildren(node).some((c) => c.localName === localName || hasDescendant(c, localName));
}

/** Spans of the sub-expressions nested in a path (predicates, filter expressions). */
function collectNestedSpans(path: AstElement): Span[] {
  const out: Span[] = [];
  const visit = (node: AstElement): void => {
    for (const c of elementChildren(node)) {
      if (c.localName === 'stackTrace') {
        const sp = spanOfStackTrace(c);
        if (sp !== null) {
          out.push(sp);
        }
        continue;
      }
      visit(c);
    }
  };
  visit(path);
  return out;
}

/** Source slice [start, end) with nested ranges blanked (offsets preserved, relative to start). */
function maskRanges(source: string, start: number, end: number, ranges: readonly Span[]): string {
  const chars = source.slice(start, end).split('');
  for (const r of ranges) {
    for (let i = r.start; i < r.end; i += 1) {
      chars[i - start] = ' ';
    }
  }
  return chars.join('');
}

/**
 * Element name tests that contain an ASCII capital: `IMG` → `*[fmd:name-is(., "IMG")]`
 * (HTML elements compare ASCII-case-insensitively, JSON-tree keys exactly).
 * Lower-case tests already match linkedom's lower-cased HTML names.
 */
function collectNameTestEdits(root: AstElement, source: string, literalRanges: readonly (readonly [number, number])[]): Edit[] {
  const wanted = new Map<string, number>();
  const visit = (node: AstElement): void => {
    if (node.localName === 'nameTest' && (node.attrs.get('prefix') ?? '') === '') {
      const step = node.parent;
      const axis = step === null ? undefined : child(step, 'xpathAxis');
      const name = textOf(node);
      if (axis !== undefined && textOf(axis) !== 'attribute' && /[A-Z]/u.test(name)) {
        wanted.set(name, (wanted.get(name) ?? 0) + 1);
      }
    }
    for (const c of elementChildren(node)) {
      visit(c);
    }
  };
  visit(root);
  if (wanted.size === 0) {
    return [];
  }
  const edits: Edit[] = [];
  const found = new Map<string, number>();
  const token = /[A-Za-z_][\w.-]*/gu;
  for (let m = token.exec(source); m !== null; m = token.exec(source)) {
    const name = m[0];
    const at = m.index;
    if (!wanted.has(name) || literalRanges.some(([s, e]) => at >= s && at < e)) {
      continue;
    }
    if (!isNameTestPosition(source, at, at + name.length)) {
      continue;
    }
    found.set(name, (found.get(name) ?? 0) + 1);
    edits.push({ start: at, end: at + name.length, render: () => `*[fmd:name-is(., ${JSON.stringify(name)})]` });
  }
  for (const [name, count] of wanted) {
    if (found.get(name) !== count) {
      throw new RewriteAbort(`name test ${name} does not line up`);
    }
  }
  return edits;
}

function isNameTestPosition(source: string, start: number, end: number): boolean {
  const before = source.slice(0, start);
  const prev = before.slice(-1);
  if (/[\w.$@?#}-]/u.test(prev)) {
    return false;
  }
  const trimmedBefore = before.trimEnd();
  if (trimmedBefore.endsWith(':') && !trimmedBefore.endsWith('::')) {
    return false;
  }
  if (/\battribute\s*::\s*$/u.test(before)) {
    return false;
  }
  if (/\b(element|attribute|schema-element|schema-attribute)\s*\(\s*$/u.test(before)) {
    return false;
  }
  const after = source.slice(end).trimStart();
  return !/^(\(|:|#|\{)/u.test(after) || after.startsWith('::');
}

/** [start, end) ranges of the string literals of an expression. */
function stringLiteralRanges(root: AstElement): (readonly [number, number])[] {
  const out: (readonly [number, number])[] = [];
  const visit = (node: AstElement): void => {
    if (node.localName === 'stackTrace') {
      const span = spanOfStackTrace(node);
      if (span !== null && span.expr.localName === 'stringConstantExpr') {
        out.push([span.start, span.end]);
      }
    }
    for (const c of elementChildren(node)) {
      visit(c);
    }
  };
  visit(root);
  return out;
}

interface EditNode {
  readonly edit: Edit;
  readonly children: EditNode[];
}

/** Nest the edits by span; partial overlaps abort the rewrite. */
function nestEdits(edits: readonly Edit[]): EditNode[] {
  const sorted = [...edits].sort((x, y) => x.start - y.start || y.end - x.end);
  const roots: EditNode[] = [];
  const stack: EditNode[] = [];
  for (const edit of sorted) {
    while (stack.length > 0 && edit.start >= (stack[stack.length - 1] as EditNode).edit.end) {
      stack.pop();
    }
    const top = stack[stack.length - 1];
    if (top !== undefined && edit.end > top.edit.end) {
      throw new RewriteAbort('overlapping edits');
    }
    const node: EditNode = { edit, children: [] };
    (top === undefined ? roots : top.children).push(node);
    stack.push(node);
  }
  return roots;
}

/**
 * Render [start, end) of the source with the given sibling edits applied.
 * Every edit inside an edit must land inside one of the spans its render
 * asks for (operands / arguments) — otherwise it would be dropped.
 */
function renderRange(source: string, start: number, end: number, nodes: readonly EditNode[], used: Set<EditNode>): string {
  let out = '';
  let cursor = start;
  for (const node of nodes) {
    if (node.edit.start < start || node.edit.end > end) {
      continue;
    }
    out += source.slice(cursor, node.edit.start);
    out += node.edit.render((span) => renderRange(source, span.start, span.end, node.children, used));
    used.add(node);
    cursor = node.edit.end;
  }
  return out + source.slice(cursor, end);
}

function countNodes(nodes: readonly EditNode[]): number {
  return nodes.reduce((n, node) => n + 1 + countNodes(node.children), 0);
}

function render(source: string, edits: readonly Edit[]): string {
  const roots = nestEdits(edits);
  const used = new Set<EditNode>();
  const out = renderRange(source, 0, source.length, roots, used);
  if (used.size !== countNodes(roots)) {
    throw new RewriteAbort('an edit fell outside its parent operands');
  }
  return out;
}

const cache = new Map<string, string>();
const CACHE_LIMIT = 4096;

/**
 * Rewrite one (dialect-transformed) expression so fontoxpath evaluates it
 * with InternetTools collation and name semantics. Returns the input
 * unchanged when it does not parse or cannot be rewritten safely.
 */
export function applyInternetToolsSemantics(expression: string): string {
  const hit = cache.get(expression);
  if (hit !== undefined) {
    return hit;
  }
  const out = rewrite(expression);
  if (cache.size >= CACHE_LIMIT) {
    cache.clear();
  }
  cache.set(expression, out);
  return out;
}

/** Outcome of one rewrite, for tests and the corpus coverage report. */
export interface RewriteOutcome {
  readonly output: string;
  readonly rewritten: boolean;
  readonly reason?: string;
}

export function explainRewrite(expression: string): RewriteOutcome {
  let root: AstElement;
  try {
    root = parseAst(expression, true);
  } catch (error) {
    return { output: expression, rewritten: false, reason: `parse: ${(error as Error).message}` };
  }
  try {
    const literals = stringLiteralRanges(root);
    const edits = [...collectEdits(root, expression), ...collectNameTestEdits(root, expression, literals)];
    if (edits.length === 0) {
      return { output: expression, rewritten: false, reason: 'nothing to rewrite' };
    }
    const output = render(expression, edits);
    parseAst(output, false);
    return { output, rewritten: true };
  } catch (error) {
    return { output: expression, rewritten: false, reason: (error as Error).message };
  }
}

function rewrite(expression: string): string {
  return explainRewrite(expression).output;
}
