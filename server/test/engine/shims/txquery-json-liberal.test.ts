import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../../../src/engine/lua/logger.js';
import { FontoXPathQueryEngine } from '../../../src/engine/shims/txquery-shim.js';
import {
  FN_PARSE_JSON_OPTIONS,
  PXP_JSON_OPTIONS,
  canonicalDouble,
  parseInternetToolsJson,
} from '../../../src/engine/shims/internettools-json.js';

/**
 * Story 36 — json() is LIBERAL, parse-json() is strict, exactly as the
 * InternetTools reader FMD2 runs (fastjsonscanner.pas + fastjsonreader.pas
 * + xquery.pas TXQJsonParser). Every expectation below is FPC-oracle truth:
 * corpus/fixtures/capture/json-liberal-0031.triples.json, captured by
 * corpus/harness/bin/fmd_capture at the pinned internettools commit.
 */

const CAPTURE_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'corpus', 'fixtures', 'capture');

interface Triple {
  readonly id: string;
  readonly expression: string;
  readonly output: 'scalar' | 'list';
  readonly resultKind: 'scalar' | 'list' | 'empty';
  readonly result: unknown;
}

const triples = (
  JSON.parse(readFileSync(join(CAPTURE_DIR, 'json-liberal-0031.triples.json'), 'utf8')) as { triples: Triple[] }
).triples;
const html = readFileSync(join(CAPTURE_DIR, 'json-liberal-0031.html'), 'utf8');

/**
 * Oracle cases the shim still diverges on. None is a JSON-PARSING gap
 * (the reader is exact on all of them); each is a node-tree / dialect gap
 * that predates story 36 and is out of its scope. They are asserted to
 * diverge so that fixing one forces this list to be updated.
 */
const OBJECT_MEMBER_CALL = 'object() member call yields the KEYS in FMD2 (JSONiq); the node tree yields values';
const CONTAINER_STRING = 'FMD2 stringifies an array as its members joined (an object as ""); the node tree raises FOTY0014';
const JSONIQ_NULL = 'JSONiq null stringifies as "null" (json()); a non-JSONiq null is the empty sequence (parse-json()); the node tree yields ""';
const KNOWN_GAPS: Readonly<Record<string, string>> = {
  'obj-liberal/json-members': OBJECT_MEMBER_CALL,
  'dup-key/json-members': OBJECT_MEMBER_CALL,
  'key-order/json-members': OBJECT_MEMBER_CALL,
  'strict-valid/json-members': OBJECT_MEMBER_CALL,
  'ci-literals/json-members': JSONIQ_NULL,
  'nulls/json-members': JSONIQ_NULL,
  'nulls/parse-json-members': JSONIQ_NULL,
  'nested/json-members': CONTAINER_STRING,
  'nested/parse-json-members': CONTAINER_STRING,
  'objs/json-members': CONTAINER_STRING,
  'objs/parse-json-members': CONTAINER_STRING,
  'strict-valid/parse-json-members': CONTAINER_STRING,
  'strict-valid/json-.k': CONTAINER_STRING,
  'strict-valid/parse-json-?k': CONTAINER_STRING,
  'surrogates/codepoints': 'fontoxpath string-to-codepoints counts UTF-16 code units (the decoded string itself is exact)',
  'bs-escape/codepoints': 'dynamic call $item(1) on a json() string member is not in the dialect transform',
};

describe('json() / parse-json() vs the FPC oracle (capture/json-liberal-0031)', () => {
  const engine = new FontoXPathQueryEngine(createMemoryLogger());
  const doc = engine.parse('html', html);

  const matches = (t: Triple): boolean => {
    const r = engine.evaluate(doc, { id: t.id, expression: t.expression, language: 'xpath', output: t.output });
    if (t.resultKind === 'empty') {
      // FMD2 swallow semantics: engine error OR genuinely empty sequence
      return !r.ok || (r.scalar === '' && r.list.length === 0);
    }
    if (!r.ok) {
      return false;
    }
    return t.resultKind === 'scalar'
      ? r.scalar === t.result
      : JSON.stringify([...r.list]) === JSON.stringify(t.result);
  };

  it('covers the batch; every known gap names a real case', () => {
    expect(triples.length).toBeGreaterThan(150);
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

describe('internettools-json reader', () => {
  it('MangaKatana page list: single quotes + trailing comma parse under json(), not parse-json()', () => {
    const raw = "['https://i1.example/0.jpg','https://i1.example/1.jpg',]";
    expect(parseInternetToolsJson(raw, PXP_JSON_OPTIONS)).toEqual([['https://i1.example/0.jpg', 'https://i1.example/1.jpg']]);
    expect(() => parseInternetToolsJson(raw, FN_PARSE_JSON_OPTIONS)).toThrow();
  });

  it('blank input: no items when liberal, "No data" when strict', () => {
    expect(parseInternetToolsJson('  ', PXP_JSON_OPTIONS)).toEqual([]);
    expect(() => parseInternetToolsJson('  ', FN_PARSE_JSON_OPTIONS)).toThrow(/No data/u);
  });

  it('canonical xs:double strings', () => {
    expect(canonicalDouble(1e7)).toBe('1.0E7');
    expect(canonicalDouble(1.5e-7)).toBe('1.5E-7');
    expect(canonicalDouble(0.000001)).toBe('0.000001');
    expect(canonicalDouble(999999.5)).toBe('999999.5');
    expect(canonicalDouble(-1e6)).toBe('-1.0E6');
    expect(canonicalDouble(Number.NaN)).toBe('NaN');
    expect(canonicalDouble(-Infinity)).toBe('-INF');
  });
});
