import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSession } from './harness.js';
import { compareOrUpdateGolden } from './golden.js';

/**
 * WebToons GetPageNumber (story 45): the real module, the episode viewer
 * page recorded ONCE from the live site, and the FPC-oracle truth for the
 * page list. The module asks for
 * `//div[@id="_imageList"]/img[@class="_images"]/@data-URL`
 * (lua/modules/WebToons.lua:121); the page writes `data-url`. InternetTools
 * matches attribute names ASCII-case-insensitively (xquery.pas:9475
 * striEqual); before the fix fontoxpath compared exactly and the episode
 * listed zero pages.
 */

const SEED_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'corpus', 'fixtures', 'seed', 'WebToons');
const VIEWER_PATH = '/en/fantasy/tower-of-god/season-1-ep-0/viewer?title_no=95&episode_no=1';
const VIEWER_URL = `https://www.webtoons.com${VIEWER_PATH}`;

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

describe('WebToons GetPageNumber', () => {
  it('resolves the recorded viewer page to the FMD2 oracle page list, offline', async () => {
    const truth = oracleTriple('seed/WebToons/viewer', '121#1');
    expect(truth.resultKind).toBe('list');
    const expected = truth.result as string[];
    expect(expected).toHaveLength(8);

    const session = await openSession({
      moduleFile: 'modules/WebToons.lua',
      responses: [
        {
          url: VIEWER_URL,
          status: 200,
          mimeType: 'text/html;charset=UTF-8',
          body: readFileSync(join(SEED_DIR, 'viewer.html'), 'utf8'),
        },
      ],
    });
    try {
      expect(session.descriptor.id).toBe('18f636ec7fdf47fabe95d940ad0b548f');
      expect(session.descriptor.name).toBe('WebToons');

      const result = session.dispatch('GetPageNumber', { url: VIEWER_PATH });
      expect(result.kind).toBe('boolean');
      expect(result.kind === 'boolean' && result.value).toBe(true);

      const count = session.runLua('return TASK.PageLinks.Count') as number;
      const links: string[] = [];
      for (let i = 0; i < count; i += 1) {
        links.push(String(session.runLua(`return TASK.PageLinks[${i}]`)));
      }
      expect(links).toEqual(expected);

      compareOrUpdateGolden('webtoons-getpagenumber', {
        module: 'WebToons',
        moduleId: session.descriptor.id,
        event: 'GetPageNumber',
        url: VIEWER_URL,
        fixtureProvenance:
          'corpus/fixtures/seed/WebToons/viewer.html (RECORDED 2026-12-29); truth = triples.json seed/WebToons/viewer#121#1 (fmd_capture)',
        result,
        taskPageLinks: links,
        httpRequests: session.resolver.requests,
      });
    } finally {
      await session.dispose();
    }
  });
});
