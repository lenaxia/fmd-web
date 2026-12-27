/**
 * Module-tree serialization (TLA SyncInstall F4a + NEW-3): the registry
 * sweep reads the file list + treeSha once and every file after an await,
 * so a tree swap landing mid-sweep yields a MIXED registry; two module
 * syncs in flight diff against the same stale `previousSha`. Every
 * operation that reads or replaces `data/lua/` as a whole (module sync,
 * registry sweep) runs through one `ModuleTreeGuard`: exclusive, FIFO.
 */
export class ModuleTreeGuard {
  private tail: Promise<unknown> = Promise.resolve();

  /** Run `fn` once every previously queued tree operation settled. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run: Promise<T> = this.tail.then(fn, fn);
    this.tail = run.catch((): void => undefined);
    return run;
  }
}

/**
 * Single-flight wrapper: while one call is in flight, further calls join
 * it (same promise, same result or rejection) instead of starting a
 * second, competing run.
 */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inflight: Promise<T> | undefined;
  return (): Promise<T> => {
    if (inflight === undefined) {
      inflight = fn().finally((): void => {
        inflight = undefined;
      });
    }
    return inflight;
  };
}
