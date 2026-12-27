/**
 * Process-level safety net (TLA+ JobLifecycle F2/NEW-2 follow-through).
 *
 * The known crash (a DELETE racing a running download) is fixed at its
 * source in LaneRunner.applyOutcome; this net is the backstop for the
 * NEXT stray async error, so one bug in one job can never silently take
 * every in-flight download, WS client and bootstrap down with it.
 *
 * Policy (deliberately asymmetric):
 * - `unhandledRejection` → log (with stack) and KEEP SERVING. A rejected
 *   promise is one failed async operation whose synchronous stack has
 *   already unwound cleanly; every durable state change goes through the
 *   SQLite queue's CAS transitions, so a dropped rejection cannot leave
 *   a half-written invariant behind. Node's default (`throw`) would turn
 *   it into a process exit — strictly worse for a long-running server.
 * - `uncaughtException` → log and leave through the SIGTERM drain path
 *   with a NON-ZERO exit code. A synchronous throw that reached the top
 *   of the event loop unwound arbitrary frames mid-update; continuing is
 *   not safe (Node docs: "not safe to resume normal operation"), but a
 *   bounded drain still lets in-flight handlers settle and stores flush,
 *   and the non-zero code tells the supervisor (compose restart policy)
 *   that this was a crash, not an operator stop.
 */

export interface ProcessEventSource {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  on(event: 'uncaughtException', listener: (error: Error) => void): unknown;
}

export interface ProcessSafetyNetOptions {
  readonly log: (message: string) => void;
  /** The SIGTERM drain path, entered with the exit code to leave with. */
  readonly drain: (reason: string, exitCode: number) => void;
}

function describe(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.stack ?? `${cause.name}: ${cause.message}`;
  }
  return String(cause);
}

export function installProcessSafetyNet(proc: ProcessEventSource, opts: ProcessSafetyNetOptions): void {
  proc.on('unhandledRejection', (reason: unknown): void => {
    opts.log(`error: unhandled promise rejection (process keeps serving) — ${describe(reason)}`);
  });
  proc.on('uncaughtException', (error: Error): void => {
    opts.log(`error: uncaught exception — draining and exiting 1 — ${describe(error)}`);
    opts.drain('uncaughtException', 1);
  });
}
