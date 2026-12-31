// FIRST import, before anything that can compile wasm: the process-wide
// V8 flag that keeps wasm↔JS wrappers generic (nodejs/node#67556).
import { WASM_WRAPPER_TIERING_BUDGET_FLAG } from './runtime/v8-flags.js';
import { pathToFileURL } from 'node:url';
import { createServer, type Server } from 'node:http';
import { buildRuntime, loadRuntimeConfig } from './runtime/assembly.js';
import { missingSpaBundleWarning, registerStatic } from './runtime/static.js';
import { respondAsync } from './main.js';
import { SERVER_VERSION } from './main.js';
import { attachWebSocketHub, type WsAttachment } from './api/ws/attach.js';
import { NetworkGuardConfigError, wsAdmission } from './api/network-guard.js';
import { installProcessSafetyNet } from './runtime/process-safety.js';
import { unreadableDatabaseFatal } from './runtime/boot-fatal.js';
import { closeHttpServer, trackSockets } from './runtime/http-drain.js';

/**
 * Production runtime entry (DESIGN §4): assemble the real services,
 * listen, run the D20 first-run bootstrap with /readyz surfacing the
 * stage, serve the SPA, and drain on SIGTERM — bounded, logged, and
 * flushed. The compose e2e (scripts/e2e.sh) asserts every one of those
 * behaviors: bootstrap logs, non-root uid, drain ≤ 30 s with flush
 * lines in `compose logs`.
 */

/**
 * The SIGTERM drain bound. docker/compose.yml's `stop_grace_period` must
 * exceed it (server/test/docker/compose-stop-grace.test.ts), or docker
 * SIGKILLs a drain that uses its bound.
 */
export const DRAIN_TIMEOUT_MS = 25_000;
/** How long in-flight HTTP requests may finish during a drain. */
export const CONNECTION_GRACE_MS = 5_000;

function log(message: string): void {
  // One line per event — compose/docker log assertions key on the `fmd:`
  // prefix (structured logging = observability story).
  console.log(`fmd: ${message}`);
}

async function main(): Promise<void> {
  let config: ReturnType<typeof loadRuntimeConfig>;
  try {
    config = loadRuntimeConfig();
  } catch (error: unknown) {
    if (error instanceof NetworkGuardConfigError) {
      log(`FATAL: ${error.message} (docs/REVERSE-PROXY.md)`);
      process.exit(2);
    }
    throw error;
  }
  log(`starting fmd-web ${SERVER_VERSION} (data dir ${config.dataDir}, port ${String(config.port)})`);
  log(`v8: ${WASM_WRAPPER_TIERING_BUDGET_FLAG.slice(2)} (nodejs/node#67556 mitigation)`);

  let runtime: Awaited<ReturnType<typeof buildRuntime>>;
  try {
    runtime = await buildRuntime({
      config,
      log,
      version: SERVER_VERSION,
    });
  } catch (error: unknown) {
    const fatal = unreadableDatabaseFatal(error, config.dataDir);
    if (fatal !== undefined) {
      log(fatal);
      process.exit(1);
    }
    throw error;
  }

  if (config.staticDir !== undefined) {
    registerStatic(runtime.app, config.staticDir);
    log(`serving SPA from ${config.staticDir}`);
    const bundleWarning = missingSpaBundleWarning(config.staticDir);
    if (bundleWarning !== undefined) {
      log(bundleWarning);
    }
  }

  const server: Server = createServer((req, res): void => {
    void respondAsync(runtime.app, req, res);
  });
  // Every accepted socket, upgraded WebSockets included — the drain's
  // grace destroys whatever is still open (http-drain.ts).
  const sockets = trackSockets(server);

  // Required reverse proxy (owner ruling 2026-12-27): the posture is
  // logged once at boot; the escape hatch is impossible to miss.
  log(`network guard: ${runtime.networkGuard.describe()}`);
  if (runtime.networkGuard.config.allowDirect) {
    log('WARNING: FMD_ALLOW_DIRECT=1 — the reverse-proxy requirement is OFF. ANY host that can reach this port can change');
    log('WARNING: settings, read and rotate the API token and start downloads. Use it for throwaway tests only (docs/REVERSE-PROXY.md).');
  }

  // §10/D19: `/ws` upgrades bypass the respondAsync bridge entirely —
  // the hub owns them on the raw server (backfill + live job events).
  // No credential wall (the R4 token is accepted wherever presented
  // but never gates); the network guard admits peer + Host + Origin
  // first, the same posture as the HTTP onRequest hook.
  const ws: WsAttachment = attachWebSocketHub(server, runtime.wsHub, {
    admit: wsAdmission(runtime.networkGuard, runtime.onGuardRefusal),
  });

  let draining = false;
  // A crash-initiated drain (uncaughtException) leaves non-zero even if
  // it lands while an operator SIGTERM drain is already under way.
  let exitCode = 0;

  const drain = (signal: string, code = 0): void => {
    exitCode = Math.max(exitCode, code);
    if (draining) {
      return;
    }
    draining = true;
    const startedAt = Date.now();
    log(`${signal} received — beginning graceful drain (bound ${DRAIN_TIMEOUT_MS}ms)`);
    runtime.bootstrap.cancel();

    // WebSocket clients hold `server.close()` open — close them first.
    ws.dispose();

    // Stop accepting at once, then wait (bounded) for the open
    // connections: idle keep-alive sockets a reverse proxy pools are
    // swept; in-flight requests and closing WebSockets get
    // CONNECTION_GRACE_MS, then every socket still open is destroyed —
    // so requests finish before the stores close, and the flush below
    // never waits on an unresponsive peer.
    const connectionsClosed = closeHttpServer(server, { graceMs: CONNECTION_GRACE_MS, sockets });
    log('drain: stopped accepting connections');

    // Bounded flush (§4): in-memory queue summary + close every store,
    // then exit. The durable SQLite queue story replaces the summary
    // with a real job-state flush.
    void (async (): Promise<void> => {
      try {
        const connections = await connectionsClosed;
        if (connections.destroyed > 0) {
          log(
            `drain: destroyed ${String(connections.destroyed)} lingering connection(s) at the ${String(CONNECTION_GRACE_MS)}ms grace ` +
              '(requests still in flight, or WebSocket peers that never answered the close frame)',
          );
        }
        log(
          connections.closed
            ? `drain: all connections closed (${String(connections.elapsedMs)}ms)`
            : `drain: connections not confirmed closed after ${String(connections.elapsedMs)}ms — flushing anyway`,
        );
        const jobStore = runtime.services.jobs;
        const queued = jobStore.list({ state: 'queued', limit: 1000 });
        log(`drain: flushing state — ${String(queued.jobs.length)} queued job(s) preserved in the run log`);
        for (const job of queued.jobs) {
          log(`drain: job ${job.id} (${String(job.payload['moduleId'] ?? '')}) remains ${job.state} — replayed by the queue story on restart`);
        }
        await runtime.dispose();
        log('drain: catalog stores closed, engines disposed (flush complete)');
        const elapsed = Date.now() - startedAt;
        log(`drain: complete in ${String(elapsed)}ms — exiting ${String(exitCode)}`);
        process.exit(exitCode);
      } catch (error: unknown) {
        log(`drain: error during flush — ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    })();

    // Never hang the drain past the bound (§4).
    setTimeout((): void => {
      server.closeAllConnections();
      for (const socket of sockets.open) {
        socket.destroy();
      }
      log(`drain: timeout bound reached — exiting ${String(exitCode)} (forced)`);
      process.exit(exitCode);
    }, DRAIN_TIMEOUT_MS).unref();
  };

  installProcessSafetyNet(process, { log, drain });

  process.on('SIGTERM', (): void => {
    drain('SIGTERM');
  });
  process.on('SIGINT', (): void => {
    drain('SIGINT');
  });

  server.listen(config.port, (): void => {
    log(`listening on port ${String(config.port)} (/healthz up, /readyz gated on bootstrap)`);
    // D20 bootstrap, supervised (operator F13): retried with capped
    // exponential backoff (1.5 s → 60 s) until it succeeds or SIGTERM
    // cancels it. The first retry still covers the compose start-order
    // race (the mock upstream may be starting when the first sync
    // fires); a real outage no longer strands the process unready
    // forever behind a green /healthz — /readyz carries the last
    // failure and the retry countdown while it waits.
    void (async (): Promise<void> => {
      const done = await runtime.bootstrap.runUntilDone();
      if (done) {
        log('ready: bootstrap complete — /readyz now 200');
      }
    })();
  });
}

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  void main();
}
