import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { removeHostFromURL } from '../../src/engine/normalize/fmdstrings.js';

/**
 * The compose e2e reaches the mock upstream by a host FMD2 can split.
 *
 * FMD2's SplitURL (httpsendthread.pas:191-262) only takes the part before
 * the first '/' as the host when it contains a '.', so for a dotless host
 * (`http://e2e-mock:8081/manga/x/ch/1`) the WHOLE remainder becomes the
 * host and the path is ''. GetInfoFromURL's RemoveHostFromURLsPair
 * (uData.pas:175-179, on by default) then deletes every chapter link whose
 * path is '' — the compose leg's live-info step rendered "Chapters (0)"
 * while the process twin (127.0.0.1, dotted) showed 3. The engine keeps
 * the FMD2 behaviour; the fixture topology uses a dotted alias instead.
 */

const root = (rel: string): string => fileURLToPath(new URL(`../../../${rel}`, import.meta.url));

const CHAPTER = '/manga/alpha-quest/ch/1';

function composeMockBase(): string {
  const script = readFileSync(root('scripts/e2e.sh'), 'utf8');
  const match = /if \[\[ "\$MODE" == "compose" \]\]; then\n(?:\s*#.*\n)*\s*MOCK_BASE="([^"]+)"/.exec(script);
  expect(match, 'scripts/e2e.sh sets MOCK_BASE for compose mode').not.toBeNull();
  return match?.[1] ?? '';
}

describe('compose e2e mock host survives FMD2 RemoveHostFromURL', (): void => {
  it('pins the FMD2 SplitURL behaviour this guards against', (): void => {
    expect(removeHostFromURL(`http://e2e-mock:8081${CHAPTER}`)).toBe('');
    expect(removeHostFromURL(`http://127.0.0.1:8091${CHAPTER}`)).toBe(CHAPTER);
  });

  it('scripts/e2e.sh compose MOCK_BASE keeps chapter paths', (): void => {
    expect(removeHostFromURL(`${composeMockBase()}${CHAPTER}`)).toBe(CHAPTER);
  });

  it('e2e/prep.mjs default base and generated env URLs keep their paths', (): void => {
    const prep = readFileSync(root('e2e/prep.mjs'), 'utf8');
    const urls = [...prep.matchAll(/https?:\/\/e2e-mock[^/'"`\s]*/g)].map((m): string => m[0]);
    expect(urls.length).toBeGreaterThan(0);
    for (const base of urls) {
      expect(removeHostFromURL(`${base}${CHAPTER}`), base).toBe(CHAPTER);
    }
  });

  it('the compose mock carries the alias and the app allow-lists it', (): void => {
    const doc = parse(readFileSync(root('docker/compose.e2e.yml'), 'utf8'), {
      customTags: [{ tag: '!override', collection: 'seq', resolve: (v: unknown): unknown => v }],
    }) as {
      services: Record<string, { networks?: Record<string, { aliases?: string[] }>; environment?: Record<string, string> }>;
    };
    const host = new URL(composeMockBase()).hostname;
    expect(doc.services['e2e-mock']?.networks?.['default']?.aliases).toContain(host);
    expect(doc.services['app']?.environment?.['FMD_HTTP_ALLOW_HOSTS']).toBe(host);
  });
});
