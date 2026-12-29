import { collationEqual } from './internettools-collation.js';

/**
 * InternetTools CSS 3 selectors (story 47): a port of
 * TXQueryEngine.parseCSSTerm (vendor internettools data/xquery.pas:8749-9145),
 * emitting XPath text instead of a term tree. FMD2's `css("…")` runs that
 * term tree, so class, id and attribute matches go through the default
 * collation (`#id` / `[a=b]` → `=`, `.cls` / `~=` / `|=` → pxp:split-equal
 * with collation.equal, `^= $= *=` → starts-with / ends-with / contains)
 * and element names through nodeCollation.equal. The emitted XPath is fed
 * through the collation rewrite, so it gets the same semantics as XPath
 * written by hand.
 *
 * Parse errors throw (InternetTools raises pxp:CSS, which FMD2's Eval
 * swallows to an empty result).
 */

export class CssParseError extends Error {}

const WS = new Set([' ', '\t', '\n', '\f', '\r']);
const TOKEN_STOP = new Set(['=', '~', '^', '$', '*', '|', ':', '(', ')', '#', '>', '+', '[', ']', '.', ',']);
const HACPN = new Set(['#', '.', '[', ':']);

function lit(s: string): string {
  return `"${s.replace(/"/gu, '""')}"`;
}

/** Pascal striEqual: ASCII case-insensitive. */
function asciiEq(a: string, b: string): boolean {
  return collationEqual(a, b);
}

export function cssToXPath(css: string): string {
  if (css === '') {
    return '()';
  }
  let pos = 0;
  const ch = (k = 0): string => css[pos + k] ?? '\0';
  const fail = (msg: string): never => {
    throw new CssParseError(`pxp:CSS ${msg}`);
  };
  const skipSpace = (): void => {
    while (WS.has(ch())) {
      pos += 1;
    }
  };
  const nextToken = (): string => {
    if (WS.has(ch())) {
      fail('Unexpected whitespace');
    }
    const c = ch();
    if (c === '*') {
      pos += 1;
      return '*';
    }
    if (c === '"' || c === "'") {
      pos += 1;
      const start = pos;
      while (ch() !== '\0' && ch() !== c) {
        pos += 1;
      }
      if (ch() !== c) {
        fail('Unclosed string');
      }
      const out = css.slice(start, pos);
      pos += 1;
      return out;
    }
    const start = pos;
    while (ch() !== '\0' && !TOKEN_STOP.has(ch()) && !WS.has(ch())) {
      pos += 1;
    }
    if (pos === start) {
      pos += 1;
      return c;
    }
    return css.slice(start, pos);
  };
  const nextInt = (): string => {
    if (WS.has(ch())) {
      fail('Unexpected whitespace');
    }
    const start = pos;
    while (ch() >= '0' && ch() <= '9') {
      pos += 1;
    }
    return css.slice(start, pos);
  };
  const expect = (c: string): void => {
    if (ch() === c) {
      pos += 1;
    } else {
      fail(`"${c}" expected, but "${css.slice(pos)}" found`);
    }
  };
  const strToInt = (s: string): number => {
    if (!/^[+-]?\d+$/u.test(s)) {
      fail(`"${s}" is not an integer`);
    }
    return Number.parseInt(s, 10);
  };
  const namespacedIdent = (): string => {
    let namespace = '*';
    let element = '*';
    if (ch() !== '|' && !HACPN.has(ch())) {
      const token = nextToken();
      if (ch() !== '|' || ch(1) === '=') {
        element = token;
      } else {
        namespace = token;
        pos += 1;
        element = nextToken();
      }
    } else if (ch() === '|') {
      namespace = '';
      pos += 1;
      element = nextToken();
    }
    return namespace !== '*' || element !== '*' ? `${namespace}:${element}` : element;
  };
  // '*:name' (any namespace) — every node here is in the XHTML default namespace
  const nameTest = (name: string): string => (name === '*:*' ? '*' : name.startsWith('*:') ? name.slice(2) : name);
  const hash = (): string => {
    expect('#');
    return `@id = ${lit(nextToken())}`;
  };
  const classs = (): string => {
    expect('.');
    return `fmd:split-equal(@class, ${lit(nextToken())}, " ")`;
  };
  const attrib = (): string => {
    expect('[');
    skipSpace();
    const name = `@${nameTest(namespacedIdent())}`;
    skipSpace();
    const op = ch();
    pos += 1;
    if (op === ']') {
      return `exists(${name})`;
    }
    if (op !== '=') {
      expect('=');
    }
    skipSpace();
    const value = lit(nextToken());
    let out: string;
    switch (op) {
      case '^':
        out = `starts-with(${name}, ${value})`;
        break;
      case '$':
        out = `ends-with(${name}, ${value})`;
        break;
      case '*':
        out = `contains(${name}, ${value})`;
        break;
      case '~':
        out = `fmd:split-equal(${name}, ${value}, " ")`;
        break;
      case '|':
        out = `fmd:split-equal(${name}, ${value}, "-")`;
        break;
      case '=':
        out = `${name} = ${value}`;
        break;
      default:
        return fail(`Unknown operator: ${op}`);
    }
    skipSpace();
    expect(']');
    return out;
  };
  const pseudoOrNegation = (elementName: string): string => {
    const isNth = (index: string, a: number, b: number): string => (a === 0 ? `${index} = ${b}` : `fmd:is-nth(${index}, ${a}, ${b})`);
    const allOfSameType = (axis: string): string => {
      if (elementName !== '*') {
        return axis !== '' ? `${axis}::${nameTest(elementName)}` : `../${nameTest(elementName)}`;
      }
      const axisTerm = axis !== '' ? `${axis}::*` : '../*';
      return `(for $fmd-csstemp in name() return ${axisTerm}[$fmd-csstemp = name()])`;
    };
    expect(':');
    if (ch() === ':') {
      fail(':: pseudo elements are not supported');
    }
    const t = nextToken();
    if (ch() === '(') {
      expect('(');
      skipSpace();
      let result: string;
      if (asciiEq(t, 'lang')) {
        result = `${lit(nextToken())} = (ancestor-or-self::*/@lang)[last()]`;
      } else if (asciiEq(t, 'not')) {
        let inner: string;
        switch (ch()) {
          case '\0':
            return fail('Unclosed not');
          case '#':
            inner = hash();
            break;
          case '.':
            inner = classs();
            break;
          case '[':
            inner = attrib();
            break;
          case ':':
            inner = pseudoOrNegation(elementName);
            break;
          default:
            inner = `self::${nameTest(namespacedIdent())}`;
        }
        result = `not(${inner})`;
      } else if (['nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type'].some((n) => asciiEq(t, n))) {
        let a: number;
        let b: number;
        const c = ch();
        if (c === 'o' || c === 'O') {
          if (!asciiEq(nextToken(), 'ODD')) {
            fail('Expected "odd"');
          }
          a = 2;
          b = 1;
        } else if (c === 'e' || c === 'E') {
          if (!asciiEq(nextToken(), 'EVEN')) {
            fail('Expected "even"');
          }
          a = 2;
          b = 0;
        } else if (c === '-' || c === '+' || (c >= '0' && c <= '9')) {
          a = 0;
          b = 1;
          if (ch() === '-') {
            pos += 1;
            b = -1;
          } else if (ch() === '+') {
            pos += 1;
          }
          const tn = nextInt();
          if (ch() === 'n' || ch() === 'N') {
            a = tn !== '' ? b * strToInt(tn) : b;
            pos += 1;
            skipSpace();
            b = 1;
            if (ch() === '-') {
              pos += 1;
              b = -1;
            } else if (ch() === '+') {
              pos += 1;
            } else {
              b = 0;
            }
            skipSpace();
            if (b !== 0) {
              b *= strToInt(nextToken());
            }
          } else {
            b *= strToInt(tn);
          }
        } else if (c === 'n' || c === 'N') {
          a = 1;
          pos += 1;
          skipSpace();
          b = 1;
          if (ch() === '-') {
            pos += 1;
            b = -1;
          } else if (ch() === '+') {
            pos += 1;
          } else {
            b = 0;
          }
          skipSpace();
          if (b !== 0) {
            b *= strToInt(nextToken());
          }
        } else {
          return fail('Expected nth');
        }
        if (asciiEq(t, 'nth-child')) {
          result = isNth('count(preceding-sibling::*)', a, b - 1);
        } else if (asciiEq(t, 'nth-last-child')) {
          result = isNth('count(following-sibling::*)', a, b - 1);
        } else if (asciiEq(t, 'nth-of-type')) {
          result = isNth(`count(${allOfSameType('preceding-sibling')})`, a, b - 1);
        } else {
          result = isNth(`count(${allOfSameType('following-sibling')})`, a, b - 1);
        }
      } else {
        return fail(`Unknown function: ${t}`);
      }
      skipSpace();
      expect(')');
      return result;
    }
    if (asciiEq(t, 'root')) {
      return '(..) is root(.)';
    }
    if (asciiEq(t, 'first-child')) {
      return 'empty(preceding-sibling::*)';
    }
    if (asciiEq(t, 'last-child')) {
      return 'empty(following-sibling::*)';
    }
    if (asciiEq(t, 'first-of-type')) {
      return `empty(${allOfSameType('preceding-sibling')})`;
    }
    if (asciiEq(t, 'last-of-type')) {
      return `empty(${allOfSameType('following-sibling')})`;
    }
    if (asciiEq(t, 'only-child')) {
      return '(empty(preceding-sibling::*) and empty(following-sibling::*))';
    }
    if (asciiEq(t, 'only-of-type')) {
      return `count(${allOfSameType('')}) = 1`;
    }
    if (asciiEq(t, 'empty')) {
      return 'not(node())';
    }
    if (asciiEq(t, 'link')) {
      return '(self::a and exists(@href))';
    }
    if (asciiEq(t, 'checked')) {
      return 'exists(@checked)';
    }
    if (['enabled', 'disabled', 'visited', 'active', 'hover', 'focus', 'target'].some((n) => asciiEq(t, n))) {
      return fail(`Unsupported pseudo class: ${t}`);
    }
    return fail(`Unknown pseudo class: ${t}`);
  };
  const simpleSelectorSequence = (): string => {
    let axis = 'descendant-or-self';
    let adjacent = false;
    let result: string | null = null;
    while (ch() !== '\0') {
      const elementName = namespacedIdent();
      if ((elementName === '*' || elementName === '*:*') && axis === 'descendant-or-self') {
        axis = 'descendant';
      }
      // adjacent: FilterSequence(FilterSequence(axis::*, 1), self::name)
      const step = adjacent ? `${axis}::*[1][self::${nameTest(elementName)}]` : `${axis}::${nameTest(elementName)}`;
      result = result === null ? step : `${result}/${step}`;
      // Every filter is a non-positional boolean over the context node, so
      // InternetTools' FilterSequence over the path (and its `and` merge of
      // consecutive filters) equals one predicate per filter on the step.
      while (HACPN.has(ch())) {
        let filter: string;
        switch (ch()) {
          case '#':
            filter = hash();
            break;
          case '.':
            filter = classs();
            break;
          case '[':
            filter = attrib();
            break;
          default:
            filter = pseudoOrNegation(elementName);
        }
        result = `${result}[${filter}]`;
      }
      skipSpace();
      if (ch() === ',' || ch() === ')' || ch() === '\0') {
        return result;
      }
      adjacent = false;
      switch (ch()) {
        case '+':
          axis = 'following-sibling';
          adjacent = true;
          expect('+');
          skipSpace();
          break;
        case '>':
          axis = 'child';
          expect('>');
          skipSpace();
          break;
        case '~':
          axis = 'following-sibling';
          expect('~');
          skipSpace();
          break;
        default:
          axis = 'descendant';
      }
    }
    return result ?? '()';
  };

  const groups: string[] = [];
  while (ch() !== '\0') {
    skipSpace();
    groups.push(simpleSelectorSequence());
    skipSpace();
    if (ch() === '\0') {
      break;
    }
    expect(',');
  }
  return groups.length === 1 ? `(${groups[0] as string})` : `(${groups.map((g) => `(${g})`).join(' | ')})`;
}
