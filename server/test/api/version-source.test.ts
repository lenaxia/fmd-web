/**
 * Version single source of truth: the ROOT package.json `version` is
 * the one place the release version lives. The server reads it at
 * runtime (server/src/version.ts), /healthz and the OpenAPI document
 * report it, and every workspace package.json mirrors it. Regression
 * for the 0.1.0 hard-coded SERVER_VERSION that survived four releases
 * (CHANGELOG at 0.4.4 while /healthz + Settings→About said 0.1.0).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp, createDefaultServices, SERVER_VERSION } from '../../src/main.js';
import { generateOpenApiDocument } from '../../src/api/openapi.js';
import { readRootPackageVersion, ROOT_PACKAGE_NAME } from '../../src/version.js';

const REPO_ROOT = new URL('../../../', import.meta.url);

interface PackageJsonShape {
  readonly name: string;
  readonly version: string;
  readonly license: string;
}

function readPkg(rel: string): PackageJsonShape {
  return JSON.parse(readFileSync(new URL(rel, REPO_ROOT), 'utf8')) as PackageJsonShape;
}

const ROOT = readPkg('package.json');
const WORKSPACES = ['contract/package.json', 'server/package.json', 'corpus/package.json', 'web/package.json'];

describe('version single source of truth (root package.json)', (): void => {
  it('SERVER_VERSION is the root package.json version', (): void => {
    expect(ROOT.name).toBe(ROOT_PACKAGE_NAME);
    expect(SERVER_VERSION).toBe(ROOT.version);
  });

  it('/healthz reports the root package.json version', async (): Promise<void> => {
    const app = createApp(createDefaultServices());
    try {
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok', version: ROOT.version });
    } finally {
      await app.close();
    }
  });

  it('the OpenAPI document info.version is the root package.json version', (): void => {
    expect(generateOpenApiDocument(SERVER_VERSION).info.version).toBe(ROOT.version);
  });

  it('every workspace package.json mirrors the root version', (): void => {
    for (const rel of WORKSPACES) {
      expect({ rel, version: readPkg(rel).version }).toEqual({ rel, version: ROOT.version });
    }
  });

  it('is semver (the release tag vX.Y.Z maps onto it)', (): void => {
    expect(ROOT.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });
});

describe('readRootPackageVersion (walk-up resolver)', (): void => {
  const dir = mkdtempSync(join(tmpdir(), 'fmd-version-'));
  afterAll((): void => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips nested workspace manifests and returns the root manifest version', (): void => {
    // Layout mirrors both the repo (server/src/version.ts) and the image
    // (/app/server/dist/src/version.js): a nested @fmd/server manifest
    // sits between the module and the root.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: ROOT_PACKAGE_NAME, version: '9.8.7' }));
    mkdirSync(join(dir, 'server', 'dist', 'src'), { recursive: true });
    writeFileSync(join(dir, 'server', 'package.json'), JSON.stringify({ name: '@fmd/server', version: '0.0.1' }));
    const from = pathToFileURL(join(dir, 'server', 'dist', 'src', 'version.js'));
    expect(readRootPackageVersion(from)).toBe('9.8.7');
  });

  it('fails loudly when no root manifest is reachable (no silent fallback literal)', (): void => {
    const lone = mkdtempSync(join(tmpdir(), 'fmd-version-lone-'));
    try {
      expect((): string => readRootPackageVersion(pathToFileURL(join(lone, 'x.js')))).toThrow(
        /root package\.json/,
      );
    } finally {
      rmSync(lone, { recursive: true, force: true });
    }
  });
});
