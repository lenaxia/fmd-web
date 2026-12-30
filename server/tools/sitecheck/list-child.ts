#!/usr/bin/env node
// First import: the process-wide V8 mitigation for nodejs/node#67556
// (story 40) must be set before any wasm (wasmoon) instance exists.
import '../../src/runtime/v8-flags.js';
import { pathToFileURL } from 'node:url';
import { createLuaHostFactory } from '../../src/engine/lua/host.js';
import { DeadlineAbortHandle, createDeadlineCells } from '../../src/engine/lua/abort.js';
import { createMemoryLogger } from '../../src/engine/lua/logger.js';
import { initShimsHook, installShims, loadRealModuleFile } from '../../src/engine/shims/install.js';
import { RecordedResponseResolver } from '../../src/engine/shims/http-shim.js';
import { LoopbackHttpTransport } from '../../src/engine/shims/http-transport.js';

/**
 * Sitecheck directory sample, run in its OWN process (story 70).
 *
 * The listing is a synchronous Lua call. Its per-event deadline only
 * acts at request boundaries and in `sleep`, so a module that loops
 * without HTTP can neither be timed out nor stopped from the same
 * thread. On 2026-12-28 one of them (run 52327837500) blocked the
 * harness's main thread for 33 min while its heap grew to 4 GB, and
 * the whole weekly run died with "JavaScript heap out of memory"
 * (exit 134). Here, a hang, a heap blow-up or a V8 abort ends this
 * child only. The parent (run.ts `listSeriesIsolated`) kills it on a
 * wall-clock deadline and reports that site as skipped.
 *
 * Protocol: argv = <luaRoot> <module file>; the LAST stdout line that
 * starts with {@link LISTING_LINE_PREFIX} carries the Listing JSON.
 */

export const LISTING_LINE_PREFIX = 'SITECHECK_LISTING ';

/** The one listing event the harness samples (FMD2 TModuleContainer.OnGetNameAndLink). */
export const LISTING_EVENT = 'GetNameAndLink';

export type Listing = { names: string[]; links: string[] } | { error: string };

/**
 * Directory walk: the module's own GetNameAndLink, FIRST page. May
 * throw (Lua load error, shim failure, unbound event); the child turns
 * a throw into an `{ error }` listing.
 */
export async function listSeriesInProcess(luaRoot: string, file: string): Promise<Listing> {
  const inner = new LoopbackHttpTransport({ allowedHosts: ['*'] });
  const logger = createMemoryLogger();
  const host = createLuaHostFactory().createHost(logger);
  try {
    const abort = new DeadlineAbortHandle(createDeadlineCells());
    const resolver = new RecordedResponseResolver([]);
    const hook = initShimsHook({ resolver, abort, logger, moduleId: file, luaRoot });
    const descriptors = await loadRealModuleFile(host, luaRoot, `modules/${file}`, hook);
    const descriptor = descriptors[0];
    if (descriptor === undefined) return { error: 'module produced no descriptor' };
    // FMD2 only walks a directory when the module assigned the handler
    // (uUpdateThread.pas:233 `if Assigned(...OnGetNameAndLink)`); a
    // module without one (8Muses, URL-only sites) has no series listing
    // to sample — a skip with that reason, not a sweep abort (the
    // dispatcher would throw EventNotBoundError).
    const handler = descriptor.eventHandlers[LISTING_EVENT];
    if (handler === undefined || handler === '') return { error: `no ${LISTING_EVENT} handler (module has no directory listing)` };
    const engine = await host.createEngine();
    let installed: ReturnType<typeof installShims> | undefined;
    await engine.loadModule(`modules/${file}`, (a, b): void => {
      installed = installShims(a, b, { resolver, abort, logger, moduleId: descriptor.id, luaRoot, transport: inner });
    });
    if (installed === undefined) return { error: 'shim install did not run' };
    const dispatcher = host.createDispatcher(engine, abort, undefined, { makeHTTP: installed.makeHTTP });
    // URL = the 0-based directory page index: FMD2 passes
    // IntToStr(FWorkPtr) (uUpdateThread.pas:234) and the directory-page
    // walk starts workPtr at 0 (uUpdateThread.pas:695). '1' sampled the
    // SECOND page, which single-page directories do not have.
    const result = dispatcher.dispatch(descriptor, LISTING_EVENT, { url: '0' });
    if (result.kind !== 'code' || result.value !== 0) {
      return { error: `${LISTING_EVENT} failed: ${JSON.stringify(result).slice(0, 80)}` };
    }
    const count = Number(engine.doStringSync('return LINKS.Count'));
    const links: string[] = [];
    const names: string[] = [];
    for (let i = 0; i < count; i += 1) {
      links.push(String(engine.doStringSync(`return LINKS[${String(i)}]`)));
      names.push(String(engine.doStringSync(`return NAMES[${String(i)}]`)));
    }
    return { names, links };
  } finally {
    inner.dispose();
    await host.dispose().catch((): void => undefined);
  }
}

async function main(): Promise<number> {
  const [luaRoot, file] = process.argv.slice(2);
  if (luaRoot === undefined || file === undefined) {
    console.error('usage: list-child <luaRoot> <module file>');
    return 2;
  }
  let listing: Listing;
  try {
    listing = await listSeriesInProcess(luaRoot, file);
  } catch (error: unknown) {
    listing = { error: `listing threw: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}` };
  }
  process.stdout.write(`\n${LISTING_LINE_PREFIX}${JSON.stringify(listing)}\n`);
  return 0;
}

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  const code = await main();
  // Flush stdout before exiting (a pipe write can be async).
  process.stdout.write('', (): void => {
    process.exit(code);
  });
}
