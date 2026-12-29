import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSession } from './harness.js';
import { compareOrUpdateGolden } from './golden.js';

/**
 * Manga18Club GetInfo (story 47): the chapter list is
 * `x.XPathHREFAll('//div[@class="chapter_box"]//a[not(@title)]', …)`
 * (lua/modules/Manga18Club.lua:56). fontoxpath refuses attribute nodes as
 * arguments to the dialect's `fmd:not`, so before story 47 the whole
 * expression raised, was swallowed, and the title listed ZERO chapters.
 * The page is the committed capture fixture
 * corpus/fixtures/capture/module-sample-0034.html (hand-written, shaped
 * like the site's chapter box); the truth is its FPC-oracle triple
 * `Manga18Club-56`, reversed as the module does.
 */

const CAPTURE_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'corpus', 'fixtures', 'capture');
const MANGA_PATH = '/manhwa/sample-title';
const MANGA_URL = `https://manga18.club${MANGA_PATH}`;

function oracleLinks(): string[] {
  const doc = JSON.parse(readFileSync(join(CAPTURE_DIR, 'module-sample-0034.triples.json'), 'utf8')) as {
    triples: { id: string; resultKind: string; result: unknown }[];
  };
  const hit = doc.triples.find((t) => t.id === 'Manga18Club-56');
  if (hit === undefined || hit.resultKind !== 'list') {
    throw new Error('oracle triple module-sample-0034#Manga18Club-56 missing');
  }
  return hit.result as string[];
}

describe('Manga18Club GetInfo', () => {
  it('lists the chapters a[not(@title)] selects, like FMD2, offline', async () => {
    const expected = [...oracleLinks()].reverse();
    expect(expected).toEqual(['/ch-1', '/ch-3']);

    const session = await openSession({
      moduleFile: 'modules/Manga18Club.lua',
      responses: [
        {
          url: MANGA_URL,
          status: 200,
          mimeType: 'text/html;charset=UTF-8',
          body: readFileSync(join(CAPTURE_DIR, 'module-sample-0034.html'), 'utf8'),
        },
      ],
    });
    try {
      expect(session.descriptor.id).toBe('719b7acfe3d847ab9e6b4f5661d8bbf0');

      const result = session.dispatch('GetInfo', { url: MANGA_PATH });
      expect(result.kind).toBe('code');
      expect(result.kind === 'code' && result.value).toBe(0); // no_error

      const count = session.runLua('return MANGAINFO.ChapterLinks.Count') as number;
      const links: string[] = [];
      const names: string[] = [];
      for (let i = 0; i < count; i += 1) {
        links.push(String(session.runLua(`return MANGAINFO.ChapterLinks[${i}]`)));
        names.push(String(session.runLua(`return MANGAINFO.ChapterNames[${i}]`)));
      }
      expect(links).toEqual(expected);
      expect(names).toEqual(['Chapter 1', 'Chapter 3']);

      compareOrUpdateGolden('manga18club-getinfo', {
        module: 'Manga18Club',
        moduleId: session.descriptor.id,
        event: 'GetInfo',
        url: MANGA_URL,
        fixtureProvenance:
          'corpus/fixtures/capture/module-sample-0034.html (hand-written, no live traffic); truth = module-sample-0034.triples.json#Manga18Club-56 (fmd_capture), reversed by the module',
        result,
        chapterLinks: links,
        chapterNames: names,
        httpRequests: session.resolver.requests,
      });
    } finally {
      await session.dispose();
    }
  });
});
