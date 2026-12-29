import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { DRAIN_TIMEOUT_MS } from '../../src/runtime-entry.js';

/**
 * PR #18 review blocking 1a: docker/compose.yml set no
 * `stop_grace_period`, so docker's 10 s default SIGKILLed a SIGTERM drain
 * that used its 25 s bound. Only compose.e2e.yml had 30 s. Every
 * shipped compose file's app grace must cover the drain bound plus a
 * margin for process exit and the init's reap.
 */

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const MARGIN_MS = 3_000;

/** Compose duration ("30s", "1m30s", "1500ms") → ms. */
function durationMs(value: unknown): number {
  const text = String(value ?? '');
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s|us)/g;
  let total = 0;
  let matched = '';
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    const unit = m[2];
    total += unit === 'h' ? n * 3_600_000 : unit === 'm' ? n * 60_000 : unit === 's' ? n * 1_000 : unit === 'ms' ? n : n / 1_000;
    matched += m[0];
  }
  if (matched === '' || matched !== text) {
    throw new Error(`not a compose duration: ${JSON.stringify(value)}`);
  }
  return total;
}

function appGraceMs(rel: string): number {
  // compose's `!override` tag is opaque to the yaml lib — silence its warning
  const doc = parse(readFileSync(`${ROOT}${rel}`, 'utf8'), { logLevel: 'error' }) as {
    services: Record<string, { stop_grace_period?: unknown }>;
  };
  const app = doc.services['app'];
  expect(app, `${rel} has an app service`).toBeDefined();
  // unset = docker's default 10 s
  return app?.stop_grace_period === undefined ? 10_000 : durationMs(app.stop_grace_period);
}

describe('compose stop grace covers the SIGTERM drain bound', (): void => {
  it('the drain bound is the 25 s the docs state', (): void => {
    expect(DRAIN_TIMEOUT_MS).toBe(25_000);
  });

  for (const rel of ['docker/compose.yml', 'docker/compose.e2e.yml']) {
    it(`${rel}: app stop_grace_period ≥ drain bound + ${String(MARGIN_MS)} ms`, (): void => {
      expect(appGraceMs(rel)).toBeGreaterThanOrEqual(DRAIN_TIMEOUT_MS + MARGIN_MS);
    });
  }

  it('the compose comment names the docker run equivalent', (): void => {
    expect(readFileSync(`${ROOT}docker/compose.yml`, 'utf8')).toContain('--stop-timeout 30');
  });
});
