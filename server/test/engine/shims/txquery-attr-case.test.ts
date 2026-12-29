import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../../../src/engine/lua/logger.js';
import { FontoXPathQueryEngine } from '../../../src/engine/shims/txquery-shim.js';
import { transformExpression } from '../../../src/engine/shims/query-dialect.js';

/**
 * Story 45 — attribute name tests match ASCII-case-insensitively, exactly
 * as InternetTools: the tneaAttribute step compares
 * `striEqual(attrib.value, command.value)` (data/xquery.pas:9475), while
 * name() keeps the source spelling. Every expectation is FPC-oracle truth:
 * corpus/fixtures/capture/attr-case-0032.triples.json, captured by
 * corpus/harness/bin/fmd_capture at the pinned internettools commit.
 * WebToons GetPageNumber asks for `@data-URL` on a page that writes
 * `data-url` (lua/modules/WebToons.lua:121).
 */

const CAPTURE_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'corpus', 'fixtures', 'capture');

interface Triple {
  readonly id: string;
  readonly expression: string;
  readonly output: 'scalar' | 'list' | 'count';
  readonly resultKind: 'scalar' | 'list' | 'count' | 'empty';
  readonly result: unknown;
}

const triples = (
  JSON.parse(readFileSync(join(CAPTURE_DIR, 'attr-case-0032.triples.json'), 'utf8')) as { triples: Triple[] }
).triples;
const html = readFileSync(join(CAPTURE_DIR, 'attr-case-0032.html'), 'utf8');

/**
 * Oracle cases the shim still diverges on. Asserted to diverge so that
 * fixing one forces this list to be updated. Story 47 turned gap-element-name,
 * gap-collation-value, gap-element-name-out and string-scalar into parity
 * cases (txquery-collation.test.ts covers them in depth).
 */
const KNOWN_GAPS: Readonly<Record<string, string>> = {
  'names-all': 'fontoxpath orders attributes by name (its attribute pointers use nodeName as the document-order key); InternetTools keeps source order',
};

describe('attribute-name case vs the FPC oracle (capture/attr-case-0032)', () => {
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
    return t.resultKind === 'scalar'
      ? r.scalar === t.result
      : JSON.stringify([...r.list]) === JSON.stringify(t.result);
  };

  it('covers the batch; every known gap names a real case', () => {
    expect(triples.length).toBeGreaterThanOrEqual(19);
    const ids = new Set(triples.map((t) => t.id));
    for (const id of Object.keys(KNOWN_GAPS)) {
      expect(ids.has(id), id).toBe(true);
    }
  });

  it.each(triples.filter((t) => KNOWN_GAPS[t.id] === undefined).map((t) => [t.id, t] as const))(
    '%s matches the oracle',
    (_id, t) => {
      expect(matches(t)).toBe(true);
    },
  );

  it.each(triples.filter((t) => KNOWN_GAPS[t.id] !== undefined).map((t) => [t.id, t] as const))(
    '%s is a documented divergence',
    (id, t) => {
      expect(matches(t), KNOWN_GAPS[id]).toBe(false);
    },
  );
});

describe('foldAttributeNameTests (dialect transform)', () => {
  it('leaves quoted literals, @* and prefixed names alone', () => {
    expect(transformExpression('//p[.="@data-URL"]')).toContain('"@data-URL"');
    expect(transformExpression('//p[.="@data-URL"]')).not.toContain('translate(');
    expect(transformExpression('//img/@*')).toBe('//img/@*');
    expect(transformExpression('//x/@xml:lang')).toBe('//x/@xml:lang');
  });

  it('folds @Name and attribute::Name to an ASCII-case-insensitive name test', () => {
    const folded = '@*[translate(name(),"ABCDEFGHIJKLMNOPQRSTUVWXYZ","abcdefghijklmnopqrstuvwxyz")="data-url"]';
    expect(transformExpression('//img/@data-URL')).toBe(`//img/${folded}`);
    expect(transformExpression('//img/attribute::data-URL')).toBe(`//img/${folded}`);
  });
});
