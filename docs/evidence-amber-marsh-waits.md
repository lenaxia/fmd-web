# Evidence — tsk-amber-marsh-waits (09 Version stamping + license metadata)

Branch `fix/version-license`, fix commit `4ad6087` (on `fixes/post-0.4.4` @ 7d238f5).

## OWNER ACTION — legal confirmation required
License metadata now says **GPL-2.0-only** everywhere (5× package.json, Dockerfile
`org.opencontainers.image.licenses`, README "License" section), matching the
plain GPLv2 text in `LICENSE` (53622ba). The owner should confirm `-only` vs
`-or-later` (FMD2's own headers decide what a derivative may choose); `-only` is
the conservative reading. This is not legal advice.

## AC1 — /healthz reports the root package.json version; no 0.1.0 runtime source
- `server/test/api/version-source.test.ts` — `/healthz` == root package.json
  version (red on the old `SERVER_VERSION = '0.1.0'` after the root bump: 3 failures).
- Live: `server/dist/src/runtime-entry.js` on :3209 → `{"status":"ok","version":"0.4.4"}`;
  log `starting fmd-web 0.4.4`.
- Grep (the only hit is a prose comment):

```
$ grep -rn "0\.1\.0" server/src web/src contract/src corpus/src docker .github scripts/release package.json */package.json   (runtime version sources)
server/src/version.ts:9: * from the released version again (the hard-coded 0.1.0 literal
(exit 0 — only hits shown above; socks-proxy-agent ^10.1.0 dependency range filtered)

$ grep -n "\"license\"" package.json */package.json
package.json:7:  "license": "GPL-2.0-only",
contract/package.json:5:  "license": "GPL-2.0-only",
server/package.json:5:  "license": "GPL-2.0-only",
corpus/package.json:5:  "license": "GPL-2.0-only",
web/package.json:5:  "license": "GPL-2.0-only",

$ grep -n "image.version=\|image.licenses=" docker/Dockerfile
57:      org.opencontainers.image.version="${FMD_WEB_VERSION:-local}" \
59:      org.opencontainers.image.licenses="GPL-2.0-only"
```

## AC2 — license fields + Dockerfile label GPL-2.0-only; release tests green
Grep above. Release tests (`scripts/test/release.test.ts`, +13 metadata tests;
8 of them red against the old Dockerfile/package.json/release.yml):

```
 ✓ scripts/test/release.test.ts (27 tests) 897ms
 ✓ server/test/api/health.test.ts (4 tests) 248ms
 ✓ server/test/api/version-source.test.ts (7 tests) 197ms
 Test Files  3 passed (3)
      Tests  38 passed (38)
```

Full offline suite (`vitest run --no-file-parallelism`): 284 files, 2702 passed, 3 skipped.
eslint (changed files) + `tsc -b` clean. Docker build not run here (no daemon); the
Dockerfile's version guard line is run verbatim by the release test.

## Follow-up for the release story
Tagging now requires the root + workspace package.json versions to equal the tag
(minus `v`) — the image build fails otherwise — and `npm run api:snapshot`
(OpenAPI `info.version` follows the version).
