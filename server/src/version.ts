import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The release version's single source of truth is the ROOT
 * package.json (`name: "fmd-web"`). The server reads it at runtime so
 * /healthz, Settings→About and the OpenAPI document can never drift
 * from the released version again (the hard-coded 0.1.0 literal
 * outlived four releases). The docker image label is stamped from the
 * same value at build time (docker/Dockerfile FMD_WEB_VERSION guard).
 *
 * Resolution walks UP from this module's own location, skipping the
 * nested workspace manifests (@fmd/server, …), until it finds the root
 * manifest. Both layouts resolve:
 *   - repo / tsx / vitest: server/src/version.ts      → <repo>/package.json
 *   - built / image:       server/dist/src/version.js → /app/package.json
 *     (the Dockerfile runtime layer COPYs /app/package.json).
 */

export const ROOT_PACKAGE_NAME = 'fmd-web';

interface ManifestShape {
  readonly name?: unknown;
  readonly version?: unknown;
}

export function readRootPackageVersion(from: URL = new URL(import.meta.url)): string {
  let dir = dirname(fileURLToPath(from));
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      const manifest = JSON.parse(readFileSync(candidate, 'utf8')) as ManifestShape;
      if (manifest.name === ROOT_PACKAGE_NAME) {
        if (typeof manifest.version !== 'string' || manifest.version === '') {
          throw new Error(`root package.json at ${candidate} has no version`);
        }
        return manifest.version;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(
        `could not locate the root package.json (name "${ROOT_PACKAGE_NAME}") above ${fileURLToPath(from)}`,
      );
    }
    dir = parent;
  }
}

/** The running fmd-web version (root package.json), resolved once at load. */
export const FMD_WEB_VERSION: string = readRootPackageVersion();
