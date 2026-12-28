import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSession } from './harness.js';
import { compareOrUpdateGolden } from './golden.js';

/**
 * Starter-site download path — MangaKatana GetPageNumber (story 36): the
 * real module, the chapter page recorded ONCE from the live site, and the
 * FPC-oracle truth for the page list. The page list is a single-quoted JS
 * array with a trailing comma (`var thzq=['…','…',];`); the module hands
 * it to `json(*)()`, whose InternetTools parser is the LIBERAL one
 * (xquery.pas:8410 DefaultJSONParser options; fastjsonscanner.pas:248-252
 * only rejects `'` under joStrict). Before the fix the shim's strict
 * JSON.parse threw, the expression swallowed to empty, and the chapter
 * downloaded zero pages.
 */

const SEED_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'corpus', 'fixtures', 'seed', 'MangaKatana');
const CHAPTER_PATH = '/manga/haunted-peak.27846/c27';
const CHAPTER_URL = `https://mangakatana.com${CHAPTER_PATH}`;

interface OracleTriple {
  readonly fixtureId: string;
  readonly id: string;
  readonly resultKind: string;
  readonly result: unknown;
}

function oracleTriple(fixtureId: string, id: string): OracleTriple {
  const doc = JSON.parse(readFileSync(join(SEED_DIR, 'triples.json'), 'utf8')) as { triples: OracleTriple[] };
  const hit = doc.triples.find((t) => t.fixtureId === fixtureId && t.id === id);
  if (hit === undefined) {
    throw new Error(`oracle triple ${fixtureId}#${id} missing`);
  }
  return hit;
}

describe('starter site: MangaKatana GetPageNumber', () => {
  it('resolves the recorded chapter page to the FMD2 oracle page list, offline', async () => {
    const truth = oracleTriple('seed/MangaKatana/chapter-thzq', '103#1');
    expect(truth.resultKind).toBe('list');
    const expected = truth.result as string[];
    expect(expected).toHaveLength(20);

    const session = await openSession({
      moduleFile: 'modules/MangaKatana.lua',
      responses: [
        {
          url: CHAPTER_URL,
          status: 200,
          mimeType: 'text/html; charset=UTF-8',
          body: readFileSync(join(SEED_DIR, 'chapter.html'), 'utf8'),
        },
      ],
    });
    try {
      expect(session.descriptor.id).toBe('29826228ef9e4d1bad17f4c22e8d9951');
      expect(session.descriptor.name).toBe('MangaKatana');

      const result = session.dispatch('GetPageNumber', { url: CHAPTER_PATH });
      expect(result.kind).toBe('boolean');
      expect(result.kind === 'boolean' && result.value).toBe(true);

      const count = session.runLua('return TASK.PageLinks.Count') as number;
      const links: string[] = [];
      for (let i = 0; i < count; i += 1) {
        links.push(String(session.runLua(`return TASK.PageLinks[${i}]`)));
      }
      expect(links).toEqual(expected);

      const swallowed = session.logger.records.filter((r) => r.message.includes('JSON parse error'));
      expect(swallowed).toEqual([]);

      compareOrUpdateGolden('mangakatana-getpagenumber', {
        module: 'MangaKatana',
        moduleId: session.descriptor.id,
        event: 'GetPageNumber',
        url: CHAPTER_URL,
        fixtureProvenance:
          'corpus/fixtures/seed/MangaKatana/chapter.html (RECORDED 2026-12-28); truth = triples.json seed/MangaKatana/chapter-thzq#103#1 (fmd_capture)',
        result,
        taskPageLinks: links,
        httpRequests: session.resolver.requests,
      });
    } finally {
      await session.dispose();
    }
  });
});
