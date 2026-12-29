import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLuaHost } from '../../../src/engine/lua/host.js';
import { createMemoryLogger } from '../../../src/engine/lua/logger.js';
import type { WasmoonLuaEngine } from '../../../src/engine/lua/engine.js';
import type { WasmoonLuaHost } from '../../../src/engine/lua/host.js';
import { openSession } from '../e2e/harness.js';

/**
 * [status-defaults] Lens L-06 (desktop dry run, P2 parity): FMD2
 * declares `MangaInfoStatusIfPos(SearchStr; OngoingStr = 'ongoing';
 * CompletedStr = 'complete'; HiatusStr = 'hiatus'; CancelledStr =
 * 'cancel')` (uBaseUnit.pas:626-628) and the Lua binding dispatches on
 * lua_gettop (LuaBaseUnit.pas:43-58), so every argument a module leaves
 * out takes its default. fmd-web passed '' for each missing one: the
 * one-argument form (MangaKatana.lua:83 and ~68 more calls in the FMD2
 * module tree) always answered 'Unknown' — One Piece read "Status |
 * Unknown" while the site said Ongoing.
 *
 * Corpus-derived: (1) the FPC oracle self-test cases of
 * corpus/harness/fmdselftest.pas:269-287 (TestMangaInfoStatusIfPos — the
 * Pascal function's own answers), run through the LUA global the modules
 * call; (2) the real MangaKatana.lua GetInfo, offline, over a page
 * shaped like its `//ul[@class="meta d-table"]/li[(./div="Status:")]`
 * expression expects; (3) a sweep over the FMD2 module tree pinning
 * that the one-argument form is what the modules actually use.
 */

const FMD2_LUA = join(import.meta.dirname, '..', '..', '..', '..', '..', 'FMD2', 'lua');

describe('MangaInfoStatusIfPos defaults through the Lua global (fmdselftest.pas:269-287)', () => {
  let host: WasmoonLuaHost;
  let engine: WasmoonLuaEngine;

  beforeEach(async () => {
    host = createLuaHost(createMemoryLogger());
    engine = await host.createEngine();
    await host.chunkCache.get('status.lua', 'STATUS_PLACEHOLDER = true');
    await engine.loadModule('status.lua');
  });

  afterEach(async () => {
    await engine.dispose();
    await host.dispose();
  });

  const run = (code: string): unknown => engine.innerEngine.doStringSync(code);

  // [name, Lua call, FMD2 answer] — the oracle group verbatim
  const ORACLE: ReadonlyArray<readonly [string, string, unknown]> = [
    ['empty-search', `MangaInfoStatusIfPos('')`, ''],
    ['ongoing', `MangaInfoStatusIfPos('ongoing')`, '1'],
    ['ongoing-case', `MangaInfoStatusIfPos('OnGoing')`, '1'],
    ['completed', `MangaInfoStatusIfPos('Completed')`, '0'],
    ['hiatus', `MangaInfoStatusIfPos('Hiatus')`, '2'],
    ['cancelled', `MangaInfoStatusIfPos('Cancelled')`, '3'],
    ['unknown', `MangaInfoStatusIfPos('Unknown')`, 'Unknown'],
    ['nomatch', `MangaInfoStatusIfPos('dropped')`, 'Unknown'],
    ['contains-first', `MangaInfoStatusIfPos('status: ongoing and complete')`, '1'],
    ['custom-pipe', `MangaInfoStatusIfPos('Series is complete!', 'ongoing', 'complete|done')`, '0'],
    ['custom-pipe-miss', `MangaInfoStatusIfPos('Series is complete!', 'ongoing', 'finished')`, 'Unknown'],
  ];

  for (const [name, call, expected] of ORACLE) {
    it(`${name}: ${call} → ${JSON.stringify(expected)}`, () => {
      expect(run(`return ${call}`)).toBe(expected);
    });
  }

  it('a partial argument list keeps the remaining defaults (2-, 3- and 4-argument forms)', () => {
    // MangaInfoStatusIfPos(x, 'ongoing|releasing') — completed still 'complete'
    expect(run(`return MangaInfoStatusIfPos('Completed', 'ongoing|releasing')`)).toBe('0');
    expect(run(`return MangaInfoStatusIfPos('On Hiatus', 'ongoing', 'completed')`)).toBe('2');
    expect(run(`return MangaInfoStatusIfPos('Cancelled', 'ongoing', 'completed', 'paused')`)).toBe('3');
  });

  it('a passed nil is an empty keyword (luaToString), not the default — lua_gettop counts it', () => {
    expect(run(`return MangaInfoStatusIfPos('Ongoing', nil, 'complete')`)).toBe('Unknown');
  });

  it('an empty "|" alternative never matches (Pascal Pos(\'\', s) = 0)', () => {
    expect(run(`return MangaInfoStatusIfPos('abc', 'x||q', 'z', 'w', 'v')`)).toBe('Unknown');
  });
});

describe('real module: MangaKatana GetInfo status (MangaKatana.lua:83, one-argument form)', () => {
  const MANGA_URL = 'https://mangakatana.com/manga/one-piece.1';

  function infoPage(status: string): string {
    return [
      '<!DOCTYPE html><html><body>',
      '<h1>One Piece</h1>',
      '<ul class="meta d-table">',
      '<li><div>Author(s):</div><div><a class="author" href="#">Oda Eiichiro</a></div></li>',
      `<li><div>Status:</div><div class="value status">${status}</div></li>`,
      '</ul>',
      '<div class="summary"><p>Pirates.</p></div>',
      '<div class="chapters"><a href="https://mangakatana.com/manga/one-piece.1/c2">Chapter 2</a>',
      '<a href="https://mangakatana.com/manga/one-piece.1/c1">Chapter 1</a></div>',
      '</body></html>',
    ].join('\n');
  }

  for (const [label, expected] of [
    ['Ongoing', '1'],
    ['Completed', '0'],
  ] as const) {
    it(`"Status: ${label}" → MANGAINFO.Status ${expected} (was 'Unknown')`, async () => {
      const session = await openSession({
        moduleFile: 'modules/MangaKatana.lua',
        responses: [{ url: MANGA_URL, status: 200, mimeType: 'text/html; charset=UTF-8', body: infoPage(label) }],
      });
      try {
        const result = session.dispatch('GetInfo', { url: '/manga/one-piece.1' });
        expect(result.kind === 'code' && result.value).toBe(0);
        expect(session.runLua('return MANGAINFO.Status')).toBe(expected);
        expect(session.runLua('return MANGAINFO.Title')).toBe('One Piece');
      } finally {
        await session.dispose();
      }
    });
  }
});

describe('FMD2 module tree: the defaults are load-bearing', () => {
  it('most MangaInfoStatusIfPos calls in the pinned FMD2 modules pass ONE argument', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.lua')) files.push(full);
      }
    };
    walk(FMD2_LUA);
    let calls = 0;
    let oneArg = 0;
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/MangaInfoStatusIfPos\(/g)) {
        calls += 1;
        // walk the balanced argument list; count top-level commas
        let depth = 0;
        let commas = 0;
        let quote: string | undefined;
        for (let i = (match.index ?? 0) + match[0].length; i < text.length; i += 1) {
          const ch = text[i];
          if (quote !== undefined) {
            if (ch === '\\') i += 1;
            else if (ch === quote) quote = undefined;
            continue;
          }
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
          else if (ch === ']' || ch === '}') depth -= 1;
          else if (ch === ')') {
            if (depth === 0) break;
            depth -= 1;
          } else if (ch === ',' && depth === 0) commas += 1;
        }
        if (commas === 0) oneArg += 1;
      }
    }
    expect(calls).toBeGreaterThan(100);
    expect(oneArg).toBeGreaterThan(50);
  });
});
