/**
 * Child harness for the search-OOM regression test
 * (search-oom-regression.test.ts) — the v0.4.1 incident repro body.
 *
 * Run as a SEPARATE node process with a LOW heap cap:
 *
 *   node --max-old-space-size=256 search-oom-child.js <dataDir>
 *
 * (argv flag, NOT NODE_OPTIONS: wrapper CLIs like tsx re-spawn node and
 * demonstrably drop NODE_OPTIONS — the cap must ride argv to be
 * guaranteed; the test asserts the child-reported heap limit.)
 *
 * What it does: the REAL production union-search path (CatalogFileStore
 * + UnionSearchService) over the multi-catalog fixture the test seeded
 * — exactly the first-search-after-bootstrap shape that OOM-crashed the
 * v0.4.1 deployment (the lazy FTS sidecar build materialized whole
 * catalogs on the JS heap). Prints two lines:
 *
 *   CHILD-HEAP <heapUsedBytes> <heapLimitBytes>   (cap sanity evidence)
 *   RESULT <json>                                  (search outcome)
 *
 * Exit 0 = the search survived the heap cap; non-zero (V8 FATAL =
 * SIGABRT) = the allocation regression is back.
 */
import * as v8 from 'node:v8';
import { CatalogFileStore } from '../../../src/sync/db/catalog-store.js';
import { UnionSearchService } from '../../../src/api/search-service.js';
import { InMemoryModuleService } from '../../../src/api/services.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import { fixtureId } from './fixtures.js';

interface ChildArgs {
  readonly dataDir: string;
}

function parseArgs(argv: readonly string[]): ChildArgs {
  const dataDir: string | undefined = argv[2];
  if (dataDir === undefined || dataDir === '') {
    throw new Error(`usage: ${argv[1] ?? 'search-oom-child'} <dataDir>`);
  }
  return { dataDir };
}

/** The four union sites the regression fixture seeds (see the test). */
const SITES: readonly { readonly id: string; readonly name: string }[] = [
  { id: fixtureId('oom-big-catalog'), name: 'OomBigSite' },
  { id: fixtureId('oom-small-catalog-0'), name: 'OomSmallSite0' },
  { id: fixtureId('oom-small-catalog-1'), name: 'OomSmallSite1' },
  { id: fixtureId('oom-small-catalog-2'), name: 'OomSmallSite2' },
];

/**
 * Module registry rows for the seeded sites — the SAME in-memory
 * ModuleService the §10 API harness uses (registration records with
 * everything off; the union service only reads id/name/enabled).
 */
function makeModules(): InMemoryModuleService {
  const rows: readonly RegistrationRecord[] = SITES.map(
    (site): RegistrationRecord => ({
      id: site.id,
      name: site.name,
      rootURL: 'https://example.org',
      category: 'Manga',
      accountSupport: false,
      options: [],
      capabilities: {
        requires_subprocess: false,
        requires_browser: false,
        bypass_python_gated: false,
        requires_imagepuzzle: false,
        requires_mangafoxwatermark: false,
        events: [],
        known_broken_flags: [],
        live_scrape_fallback: false,
      },
      file: `${site.name}.lua`,
    }),
  );
  return new InMemoryModuleService(rows);
}

async function main(): Promise<void> {
  const { dataDir }: ChildArgs = parseArgs(process.argv);
  const heap = v8.getHeapStatistics();
  process.stdout.write(`CHILD-HEAP ${String(heap.used_heap_size)} ${String(heap.heap_size_limit)}\n`);

  const store: CatalogFileStore = new CatalogFileStore({ dataDir });
  try {
    const union: UnionSearchService = new UnionSearchService(makeModules(), store);
    const page = await union.search({ q: 'needle', limit: 5 });
    process.stdout.write(
      `RESULT ${JSON.stringify({
        entries: page.entries.length,
        facets: page.facets.map((f): string => f.siteId),
        warnings: page.warnings.map((w): string => w.siteId),
      })}\n`,
    );
  } finally {
    store.closeAll();
  }
}

void main();
