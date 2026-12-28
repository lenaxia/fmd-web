/**
 * InternetTools JSON reader (pinned internettools 2724779): a port of
 * `TJSONScanner` (data/fastjsonscanner.pas) + `TJsonReader.parse`
 * (data/fastjsonreader.pas:113-206) + `TXQJsonParser` (data/xquery.pas
 * :6415-6705), the parser behind FMD2's `json()` and `parse-json()`.
 *
 * The two entry points differ only in their parser options:
 * - `json()` (pxp:json, xquery_json.pas:132-148) copies the engine's
 *   DefaultJSONParser options — `[jpoAllowMultipleTopLevelItems,
 *   jpoLiberal, jpoAllowTrailingComma, jpoJSONiq]` (xquery.pas:8410, set
 *   because xquery_json's initialization turns AllowJSONDefaultInternal on,
 *   xquery_json.pas:196). Liberal = the scanner runs WITHOUT joStrict
 *   (fastjsonreader.pas:97), so single-quoted strings, unquoted keys,
 *   trailing commas, leading zeros, `.5`, NaN/INF, raw control characters
 *   and several top-level items are all accepted.
 * - `parse-json()` (fn:parse-json, xquery__functions.pas:6586-6596) uses
 *   `TXQJsonParser.create(context)` → options `[]` (xquery.pas:6595-6608):
 *   strict scanner, ONE top-level item, no JSONiq number typing.
 *
 * Any error throws; the caller turns it into the EXQEvaluationException
 * that aborts the whole expression (XQueryEngineHTML.pas Eval swallow).
 */

export interface InternetToolsJsonOptions {
  /** jpoLiberal — scanner without joStrict, identifier keys, NaN/INF. */
  readonly liberal: boolean;
  /** jpoAllowTrailingComma — `[1,]` / `{"a":1,}`. */
  readonly allowTrailingComma: boolean;
  /** jpoAllowMultipleTopLevelItems — `[1] [2]` → two items. */
  readonly allowMultipleTopLevelItems: boolean;
  /** jpoJSONiq — integer/decimal/double number typing, JSONiq null. */
  readonly jsoniq: boolean;
}

/** pxp:json — DefaultJSONParser options (xquery.pas:8410). */
export const PXP_JSON_OPTIONS: InternetToolsJsonOptions = {
  liberal: true,
  allowTrailingComma: true,
  allowMultipleTopLevelItems: true,
  jsoniq: true,
};

/** fn:parse-json — `TXQJsonParser.create(context)`: options `[]`. */
export const FN_PARSE_JSON_OPTIONS: InternetToolsJsonOptions = {
  liberal: false,
  allowTrailingComma: false,
  allowMultipleTopLevelItems: false,
  jsoniq: false,
};

/** A JSON number carried as its XPath canonical string (xs:integer/decimal/double). */
export class InternetToolsJsonNumber {
  constructor(readonly text: string) {}
}

export type InternetToolsJsonValue =
  | string
  | boolean
  | null
  | InternetToolsJsonNumber
  | InternetToolsJsonValue[]
  | Map<string, InternetToolsJsonValue>;

type Token =
  | 'eof'
  | 'whitespace'
  | 'string'
  | 'number'
  | 'true'
  | 'false'
  | 'null'
  | 'comma'
  | 'colon'
  | 'curlyOpen'
  | 'curlyClose'
  | 'squareOpen'
  | 'squareClose'
  | 'identifier';

/** Length of each literal token's text (TokenInfos, fastjsonscanner.pas:113-130). */
const LITERAL_LENGTH: Readonly<Record<'true' | 'false' | 'null', number>> = { true: 4, false: 5, null: 4 };

const REPLACEMENT_CHARACTER = '\uFFFD';

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9';
}

function isHex(c: string | undefined): boolean {
  return c !== undefined && /^[0-9A-Fa-f]$/u.test(c);
}

function isIdentChar(c: string | undefined): boolean {
  return c !== undefined && /^[A-Za-z0-9_]$/u.test(c);
}

/** TJSONScanner.FetchToken (fastjsonscanner.pas:205-417). */
class Scanner {
  private pos = 0;
  token: Token = 'eof';
  tokenStart = 0;
  tokenLength = 0;

  constructor(
    private readonly src: string,
    private readonly strict: boolean,
  ) {}

  private at(i: number): string | undefined {
    return i < this.src.length ? this.src[i] : undefined;
  }

  private fail(what: string): never {
    throw new Error(`Invalid character at offset ${this.pos}: ${what}`);
  }

  fetch(): Token {
    this.token = this.scan();
    return this.token;
  }

  fetchNoWhitespace(): Token {
    let t: Token;
    do {
      t = this.fetch();
    } while (t === 'whitespace');
    return t;
  }

  /** Token text (string tokens: between the quotes). */
  text(): string {
    return this.src.slice(this.tokenStart, this.tokenStart + this.tokenLength);
  }

  private scan(): Token {
    const src = this.src;
    if (this.pos >= src.length) {
      return 'eof';
    }
    const c = src[this.pos] as string;
    if (c === '\0') {
      if (this.strict) this.fail('NUL');
      while (this.at(this.pos) === '\0') this.pos += 1;
      return 'whitespace';
    }
    if (c === '\t' || c === ' ' || c === '\n' || c === '\r') {
      while (true) {
        const w = this.at(this.pos);
        if (w !== '\t' && w !== ' ' && w !== '\n' && w !== '\r') break;
        this.pos += 1;
      }
      return 'whitespace';
    }
    if (c === '"' || c === "'") {
      if (c === "'" && this.strict) this.fail("'");
      this.pos += 1;
      this.tokenStart = this.pos;
      while (true) {
        const s = this.at(this.pos);
        if (s === undefined || s === '\0') this.fail('unterminated string');
        if (s === '\\') {
          this.pos += 1;
          const e = this.at(this.pos);
          if (e !== undefined && '"\'tbnrf\\/'.includes(e)) {
            this.pos += 1;
          } else if (e === 'u') {
            this.pos += 1;
            for (let k = 0; k < 4; k += 1) {
              if (!isHex(this.at(this.pos + k))) this.fail('bad \\u escape');
            }
            this.pos += 4;
          } else {
            this.fail('bad escape');
          }
          continue;
        }
        if (s === c) break;
        // #0..#$19 (sic, fastjsonscanner.pas:279): raw controls only under joStrict
        if (s.charCodeAt(0) <= 0x19 && this.strict) this.fail('control character in string');
        this.pos += 1;
      }
      this.tokenLength = this.pos - this.tokenStart;
      this.pos += 1;
      return 'string';
    }
    if (c === ',') {
      this.pos += 1;
      return 'comma';
    }
    if (isDigit(c) || c === '.' || c === '-') {
      return this.scanNumber();
    }
    if (c === ':') {
      this.pos += 1;
      return 'colon';
    }
    if (c === '{' || c === '}' || c === '[' || c === ']') {
      this.pos += 1;
      return c === '{' ? 'curlyOpen' : c === '}' ? 'curlyClose' : c === '[' ? 'squareOpen' : 'squareClose';
    }
    if (/^[A-Za-z_]$/u.test(c)) {
      return this.scanIdentifier();
    }
    return this.fail(c);
  }

  /** fastjsonscanner.pas:300-354. */
  private scanNumber(): Token {
    this.tokenStart = this.pos;
    if (this.at(this.pos) === '-') this.pos += 1;
    const first = this.at(this.pos);
    if (first !== undefined && first >= '1' && first <= '9') {
      this.pos += 1;
    } else if (first === '0') {
      this.pos += 1;
      if (this.strict && isDigit(this.at(this.pos))) this.fail('leading zero');
    } else if (first === '.') {
      if (this.strict) this.fail('.');
    } else {
      this.fail(first ?? 'EOF');
    }
    while (true) {
      const d = this.at(this.pos);
      if (isDigit(d)) {
        this.pos += 1;
        continue;
      }
      if (d === '.') {
        const next = this.at(this.pos + 1);
        if (isDigit(next)) {
          this.pos += 2;
        } else if (next === 'e' || next === 'E') {
          if (this.strict) this.fail('.e');
          this.pos += 1;
        } else {
          this.fail('.');
        }
        while (isDigit(this.at(this.pos))) this.pos += 1;
      }
      break;
    }
    const e = this.at(this.pos);
    if (e === 'e' || e === 'E') {
      this.pos += 1;
      const sign = this.at(this.pos);
      if (sign === '-' || sign === '+') this.pos += 1;
      if (!isDigit(this.at(this.pos))) this.fail('exponent');
      do {
        this.pos += 1;
      } while (isDigit(this.at(this.pos)));
    }
    const term = this.at(this.pos);
    if (term !== undefined && !'\r\n\0}],\t '.includes(term)) this.fail(term);
    this.tokenLength = this.pos - this.tokenStart;
    return 'number';
  }

  /**
   * fastjsonscanner.pas:381-410, quirks included: a lowercase
   * `true`/`false`/`null` PREFIX keeps its literal token even when more
   * identifier characters follow (`truex` → true); other identifiers match
   * the literals case-insensitively (`True`, `NULL`) unless strict.
   */
  private scanIdentifier(): Token {
    this.tokenStart = this.pos;
    let result: Token = 'identifier';
    const src = this.src;
    if (src.startsWith('true', this.pos)) result = 'true';
    else if (src.startsWith('false', this.pos)) result = 'false';
    else if (src.startsWith('null', this.pos)) result = 'null';
    if (result !== 'identifier') this.pos += LITERAL_LENGTH[result] - 1;
    do {
      this.pos += 1;
    } while (isIdentChar(this.at(this.pos)));
    this.tokenLength = this.pos - this.tokenStart;
    if (result === 'identifier' || this.tokenLength !== LITERAL_LENGTH[result]) {
      if (this.strict) this.fail(this.text());
      const lower = this.text().toLowerCase();
      if (lower === 'true' || lower === 'false' || lower === 'null') {
        return lower;
      }
    }
    return result;
  }
}

/**
 * TJSONScanner.decodeJSONString (fastjsonscanner.pas:540-600) in the
 * escape mode TXQJsonParser selects for an XSD 1.1 engine
 * (jecEscapeForXML11, xquery.pas:6400): only NUL is unrepresentable
 * (→ U+FFFD); invalid code points (lone surrogates, U+FFFE/U+FFFF) →
 * U+FFFD; everything else is kept verbatim.
 */
function decodeString(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const c = raw[i] as string;
    if (c === '\\') {
      const e = raw[i + 1] as string;
      switch (e) {
        case 'b':
          out += '\b';
          break;
        case 't':
          out += '\t';
          break;
        case 'n':
          out += '\n';
          break;
        case 'f':
          out += '\f';
          break;
        case 'r':
          out += '\r';
          break;
        case 'u': {
          const hex = raw.slice(i + 2, i + 6);
          // high surrogate: the pair check only peeks at the 2nd escape's
          // hex digits 1-2 (`D` + `C..F`), not its `\u` (:574-578)
          if (/^[Dd][89ABab]/u.test(hex)) {
            const second = raw.slice(i + 6, i + 12);
            if (i + 12 <= raw.length && /^..[Dd][C-Fc-f]/u.test(second)) {
              const hi = Number.parseInt(hex, 16);
              const lo = Number.parseInt(second.slice(2), 16);
              out += String.fromCodePoint((((hi & 0x3ff) << 10) | (lo & 0x3ff)) + 0x10000);
              i += 12;
            } else {
              out += REPLACEMENT_CHARACTER;
              i += 6;
            }
            continue;
          }
          out += codePointOut(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
        default:
          // `"`, `'`, `/`, `\` (the scanner rejected every other escape)
          out += e;
      }
      i += 2;
      continue;
    }
    const cp = raw.codePointAt(i) as number;
    out += codePointOut(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return out;
}

/** appendSuspiciousCodepoint + appendLowCodePoint under jecEscapeForXML11. */
function codePointOut(cp: number): string {
  if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0xfffe || cp === 0xffff) {
    return REPLACEMENT_CHARACTER;
  }
  return String.fromCodePoint(cp);
}

/** Canonical xs:integer string (`01` → `1`, `-0` → `0`). */
function canonicalInteger(token: string): string {
  return BigInt(token).toString();
}

/** Canonical xs:decimal string (`1.50` → `1.5`, `.5` → `0.5`, `100.0` → `100`). */
function canonicalDecimal(token: string): string {
  const negative = token.startsWith('-');
  const body = negative ? token.slice(1) : token;
  const [intRaw = '', fracRaw = ''] = body.split('.');
  const intPart = intRaw.replace(/^0+/u, '') || '0';
  const fracPart = fracRaw.replace(/0+$/u, '');
  const text = fracPart === '' ? intPart : `${intPart}.${fracPart}`;
  return negative && text !== '0' ? `-${text}` : text;
}

/**
 * Canonical xs:double string (XPath 3.1 §19.1.2.2, as InternetTools
 * prints it): NaN/INF/-INF; plain decimal notation for 1e-6 <= |v| < 1e6;
 * otherwise mantissa-E-exponent with at least one fractional digit
 * (`1.0E7`, `1.5E-7`).
 */
export function canonicalDouble(v: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'INF';
  if (v === -Infinity) return '-INF';
  const abs = Math.abs(v);
  if (abs === 0 || (abs >= 1e-6 && abs < 1e6)) {
    return Object.is(v, -0) ? '-0' : String(v);
  }
  const [mantissa = '', exponent = ''] = v.toExponential().split('e');
  const m = mantissa.includes('.') ? mantissa : `${mantissa}.0`;
  return `${m}E${exponent.replace(/^\+/u, '')}`;
}

/** TXQJsonParser.decodeNumber (xquery.pas:6415-6430). */
function decodeNumber(token: string, jsoniq: boolean): InternetToolsJsonNumber {
  if (jsoniq) {
    if (/^-?\d+$/u.test(token)) return new InternetToolsJsonNumber(canonicalInteger(token));
    if (!/[eE]/u.test(token)) return new InternetToolsJsonNumber(canonicalDecimal(token));
  }
  return new InternetToolsJsonNumber(canonicalDouble(Number(token.replace(/\.(?=[eE])/u, ''))));
}

type Phase = 'root' | 'arrayValue' | 'arrayComma' | 'objectKey' | 'objectValue' | 'objectComma';

interface Container {
  readonly value: InternetToolsJsonValue[] | Map<string, InternetToolsJsonValue>;
}

/**
 * Parse `data` into its top-level items (TXQJsonParser.parse,
 * xquery.pas:6677-6703). Throws on any scanner or reader error, including
 * unclosed containers and (non-liberal) empty input.
 */
export function parseInternetToolsJson(
  data: string,
  options: InternetToolsJsonOptions,
): InternetToolsJsonValue[] {
  const scanner = new Scanner(data, !options.liberal);
  const output: InternetToolsJsonValue[] = [];
  const stack: Container[] = [];
  let phase: Phase = 'root';
  let currentKey = '';
  const fail = (message: string): never => {
    throw new Error(`${message} at offset ${scanner.tokenStart}`);
  };

  /** TXQJsonParser.pushValue (:6487-6512); duplicates: xqmdrUseFirst. */
  const pushValue = (v: InternetToolsJsonValue): void => {
    switch (phase) {
      case 'arrayValue': {
        const top = stack[stack.length - 1]?.value;
        if (!Array.isArray(top)) fail('value not allowed');
        (top as InternetToolsJsonValue[]).push(v);
        phase = 'arrayComma';
        return;
      }
      case 'objectValue': {
        const top = stack[stack.length - 1]?.value;
        if (!(top instanceof Map)) fail('value not allowed');
        phase = 'objectComma';
        const map = top as Map<string, InternetToolsJsonValue>;
        if (!map.has(currentKey)) map.set(currentKey, v);
        return;
      }
      case 'root':
        output.push(v);
        if (output.length > 1 && !options.allowMultipleTopLevelItems) fail('multiple top-level items');
        return;
      default:
        fail('value not allowed');
    }
  };

  const pushContainer = (value: InternetToolsJsonValue[] | Map<string, InternetToolsJsonValue>): void => {
    pushValue(value);
    stack.push({ value });
  };

  /** popContainer (:6460-6474): the parent's phase. */
  const popContainer = (): Phase => {
    if (stack.length === 0) fail('Unexpected closing parenthesis');
    stack.pop();
    const parent = stack[stack.length - 1];
    if (parent === undefined) return 'root';
    return Array.isArray(parent.value) ? 'arrayComma' : 'objectComma';
  };

  const readKey = (): void => {
    phase = 'objectValue';
    currentKey = scanner.token === 'string' ? decodeString(scanner.text()) : scanner.text();
    if (scanner.fetchNoWhitespace() !== 'colon') fail('Expected : between property name and value');
  };

  if (scanner.fetchNoWhitespace() === 'eof' && !options.liberal) fail('No data');
  for (;;) {
    switch (scanner.token) {
      case 'eof':
        if (stack.length > 0) fail('unclosed');
        return output;
      case 'string':
        if (phase === 'objectKey') readKey();
        else pushValue(decodeString(scanner.text()));
        break;
      case 'number':
        pushValue(decodeNumber(scanner.text(), options.jsoniq));
        break;
      case 'true':
        pushValue(true);
        break;
      case 'false':
        pushValue(false);
        break;
      case 'null':
        pushValue(null);
        break;
      case 'comma':
        if (phase === 'objectComma') phase = 'objectKey';
        else if (phase === 'arrayComma') phase = 'arrayValue';
        else fail('unexpected ,');
        break;
      case 'curlyOpen':
        pushContainer(new Map());
        if (scanner.fetchNoWhitespace() === 'curlyClose') {
          phase = popContainer();
          break;
        }
        phase = 'objectKey';
        continue;
      case 'curlyClose':
        if (phase === 'objectComma' || (phase === 'objectKey' && options.allowTrailingComma)) phase = popContainer();
        else fail('unexpected }');
        break;
      case 'squareOpen':
        pushContainer([]);
        if (scanner.fetchNoWhitespace() === 'squareClose') {
          phase = popContainer();
          break;
        }
        phase = 'arrayValue';
        continue;
      case 'squareClose':
        if (phase === 'arrayComma' || (phase === 'arrayValue' && options.allowTrailingComma)) phase = popContainer();
        else fail('unexpected ]');
        break;
      case 'identifier': {
        if (!options.liberal) fail('identifier');
        const lower = scanner.text().toLowerCase();
        if (phase === 'objectKey') readKey();
        else if (lower === 'inf' || lower === 'infinity') pushValue(new InternetToolsJsonNumber('INF'));
        else if (lower === 'nan') pushValue(new InternetToolsJsonNumber('NaN'));
        else fail('identifier');
        break;
      }
      default:
        fail(`unexpected ${scanner.token}`);
    }
    scanner.fetchNoWhitespace();
  }
}
