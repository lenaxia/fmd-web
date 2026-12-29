import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../../../src/engine/lua/logger.js';
import { FontoXPathQueryEngine } from '../../../src/engine/shims/txquery-shim.js';
import { transformExpression } from '../../../src/engine/shims/query-dialect.js';
import { collationCompare, strCompareClever } from '../../../src/engine/shims/internettools-collation.js';
import { explainRewrite } from '../../../src/engine/shims/xpath-collation-rewrite.js';
import { recordSourceElementNames, scanStartTagNames, sourceElementName } from '../../../src/engine/shims/html-source-names.js';
import { parseHTML } from 'linkedom';
import { CssParseError, cssToXPath } from '../../../src/engine/shims/internettools-css.js';

/**
 * Story 47 — the InternetTools default collation and the remaining XPath
 * divergences, replayed against FPC-oracle truth:
 * - corpus/fixtures/capture/collation-0033: comparisons (general/value),
 *   comparison typing, every collation-aware function, element name tests,
 *   name()/local-name(), attribute nodes as function arguments;
 * - corpus/fixtures/capture/module-sample-0034: real FMD2 module
 *   expressions (ids carry the module file:line) whose result changes;
 * - corpus/fixtures/capture/css-0035: css() selectors (InternetTools
 *   compiles them to collation-aware terms, xquery.pas:8749-9145),
 *   including EHentai.lua:71, JapScan.lua:20 and 9hentai.lua:5;
 * - corpus/fixtures/capture/attr-order-0036: `@*` and attribute unions in
 *   source order (NewToki.lua:75, MHScans.lua:73, SubManhwa.lua:83).
 * Both were captured by corpus/harness/bin/fmd_capture at the pinned
 * internettools commit. FMD2 keeps the default collation
 * (case-insensitive-clever, xquery.pas:10507): XQueryEngineHTML.pas
 * only configures the tree parser.
 */

const CAPTURE_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'corpus', 'fixtures', 'capture');

interface Triple {
  readonly id: string;
  readonly expression: string;
  readonly output: 'scalar' | 'list' | 'count';
  readonly resultKind: 'scalar' | 'list' | 'count' | 'empty';
  readonly result: unknown;
}

function batch(name: string): { triples: Triple[]; html: string } {
  const doc = JSON.parse(readFileSync(join(CAPTURE_DIR, `${name}.triples.json`), 'utf8')) as { triples: Triple[] };
  return { triples: doc.triples, html: readFileSync(join(CAPTURE_DIR, `${name}.html`), 'utf8') };
}

/**
 * Oracle cases that still diverge, asserted so that fixing one forces
 * this list to change.
 */
const KNOWN_GAPS: Readonly<Record<string, string>> = {
  'e-name-json': 'JSON values are a node tree in the shim; in InternetTools they are objects, and /*/name() over an object is empty',
  'e-node-name': 'node-name() returns an xs:QName; fontoxpath serializes it as Q{ns}local and has no source spelling',
};

function replay(name: string, minimum: number, knownGaps: Readonly<Record<string, string>>): void {
  const { triples, html } = batch(name);
  const engine = new FontoXPathQueryEngine(createMemoryLogger());
  const doc = engine.parse('html', html);

  const matches = (t: Triple): boolean => {
    const r = engine.evaluate(doc, { id: t.id, expression: t.expression, language: 'xpath', output: t.output });
    if (t.resultKind === 'empty') {
      return !r.ok || (r.scalar === '' && r.list.length === 0);
    }
    if (!r.ok) {
      return false;
    }
    if (t.resultKind === 'count') {
      return r.count === t.result;
    }
    return t.resultKind === 'scalar' ? r.scalar === t.result : JSON.stringify([...r.list]) === JSON.stringify(t.result);
  };

  it(`${name}: covers the batch; every known gap names a real case`, () => {
    expect(triples.length).toBeGreaterThanOrEqual(minimum);
    const ids = new Set(triples.map((t) => t.id));
    for (const id of Object.keys(knownGaps)) {
      expect(ids.has(id), id).toBe(true);
    }
  });

  it.each(triples.filter((t) => knownGaps[t.id] === undefined).map((t) => [t.id, t] as const))(
    `${name}: %s matches the oracle`,
    (_id, t) => {
      expect(matches(t), t.expression).toBe(true);
    },
  );

  const gaps = triples.filter((t) => knownGaps[t.id] !== undefined);
  if (gaps.length > 0) {
    it.each(gaps.map((t) => [t.id, t] as const))(`${name}: %s is a documented divergence`, (id, t) => {
      expect(matches(t), knownGaps[id]).toBe(false);
    });
  }
}

describe('InternetTools default collation vs the FPC oracle', () => {
  replay('collation-0033', 180, KNOWN_GAPS);
  replay('module-sample-0034', 17, {});
  replay('css-0035', 47, {});
  replay('attr-order-0036', 24, {});
});

describe('striCompareClever port (bbutils.pas:4559-4605)', () => {
  it('orders digit runs numerically and breaks zero-padding ties last', () => {
    expect(strCompareClever('a10', 'a9')).toBe(1);
    expect(strCompareClever('a01', 'a1')).toBe(1);
    expect(strCompareClever('a01c', 'a1b')).toBe(1);
    expect(strCompareClever('a01b', 'a1c')).toBe(-1);
    expect(strCompareClever('00', '0')).toBe(1);
    expect(strCompareClever('ab', 'abc')).toBe(-1);
  });

  it('folds ASCII only, to lower case', () => {
    expect(collationCompare('ABC', 'abc')).toBe(0);
    expect(collationCompare('_', 'A')).toBe(-1); // '_' (95) < 'a' (97); upper-casing would invert it
    expect(collationCompare('\u00c4', '\u00e4')).not.toBe(0);
  });
});

describe('the semantics rewrite', () => {
  it('routes comparisons and collation functions to fmd:*, keeps literals as they are', () => {
    const out = transformExpression('//div[@class="Foo"][contains(., "x")]');
    expect(out).toContain('fmd:general-compare(');
    expect(out).toContain('fmd:contains(');
    expect(out).toContain('"Foo"');
  });

  it('leaves calls with an explicit collation to fontoxpath', () => {
    expect(transformExpression('contains("a", "A", "http://www.w3.org/2005/xpath-functions/collation/codepoint")')).not.toContain('fmd:contains');
  });

  it('folds upper-case element name tests only, and never function names, variables or literals', () => {
    const out = transformExpression('//IMG[@alt = "IMG"]/ancestor::DIV[1] | $IMG | count(//div)');
    expect(out).toContain('*[fmd:name-is(., "IMG")]');
    expect(out).toContain('ancestor::*[fmd:name-is(., "DIV")][1]');
    expect(out).toContain('$IMG');
    expect(out).toContain('"IMG"');
    expect(out).toContain('//div');
  });

  it('derives operand spans for operators fontoxpath does not wrap (position() >= last() - 1)', () => {
    const r = explainRewrite('(//span)[position() >= last() - 1]');
    expect(r.rewritten).toBe(true);
    expect(r.output).toContain('fmd:general-compare((position())');
  });

  it('returns unparseable input unchanged', () => {
    expect(explainRewrite('series_covers?1?image_id').rewritten).toBe(false);
    expect(transformExpression('//a[')).toBe('//a[');
  });
});

describe('element source names', () => {
  it('pairs start tags with linkedom elements and keeps the source spelling', () => {
    const html = '<html><body><DIV id="a"><script>if (a<b) document.write("<P>")</script><Img src="x"></DIV><!-- <SPAN> --></body></html>';
    expect(scanStartTagNames(html)).toEqual(['html', 'body', 'DIV', 'script', 'Img']);
    const { document } = parseHTML(html);
    expect(recordSourceElementNames(document, html)).toBe(true);
    const div = document.querySelector('div');
    expect(div === null ? undefined : sourceElementName(div)).toBe('DIV');
  });

  it('records nothing when the pairing does not hold', () => {
    const html = '<html><body></p>text</body></html>';
    const { document } = parseHTML(html);
    expect(recordSourceElementNames(document, `${html}<b>`)).toBe(false);
  });
});

describe('parseCSSTerm port (xquery.pas:8749-9145)', () => {
  it('emits the InternetTools term shapes as XPath', () => {
    expect(cssToXPath('table.ptt>tbody>tr>td:nth-last-child(2)>a')).toBe(
      '(descendant-or-self::table[fmd:split-equal(@class, "ptt", " ")]/child::tbody/child::tr/child::td[count(following-sibling::*) = 1]/child::a)',
    );
    expect(cssToXPath('div#info > h1')).toBe('(descendant-or-self::div[@id = "info"]/child::h1)');
    expect(cssToXPath('li:nth-child(2n+1), p + span')).toBe(
      '((descendant-or-self::li[fmd:is-nth(count(preceding-sibling::*), 2, 0)]) | (descendant-or-self::p/following-sibling::*[1][self::span]))',
    );
    expect(cssToXPath('a[href^=x]')).toBe('(descendant-or-self::a[starts-with(@href, "x")])');
  });

  it('raises pxp:CSS on what InternetTools rejects', () => {
    expect(() => cssToXPath('a::before')).toThrow(CssParseError);
    expect(() => cssToXPath('a:hover')).toThrow(CssParseError);
  });

  it('keeps a non-literal css() argument on the linkedom lookup', () => {
    expect(transformExpression('css(concat("a", ""))')).toContain('fmd:css(');
    expect(transformExpression('css("a.b")')).not.toContain('fmd:css(');
  });
});

describe('attribute source order', () => {
  it('rewrites @* steps and attribute unions, leaves single named attributes alone', () => {
    expect(transformExpression('//img/@*')).toContain('fmd:attributes(.)');
    expect(transformExpression('//img/(@data-src|@src)')).toContain('fmd:source-order(');
    expect(transformExpression('//img/@src')).not.toContain('fmd:source-order(');
  });
});
