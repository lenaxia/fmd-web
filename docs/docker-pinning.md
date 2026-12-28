# Image pinning, SBOM, and reproducibility (DESIGN.md §3)

The fmd-web images are built from bases pinned to an exact Node LTS
minor BY INDEX DIGEST, directly in the image definition. This
document is the procedure + the currently recorded pins.

## Base images

| Image | Tag (Dockerfile) | Multi-arch index digest | linux/amd64 digest |
|---|---|---|---|
| `library/node` | `24-bookworm-slim` | `sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f` | `sha256:8e12e31d005d7c14673383bdc64449a483168ec397230792c493fce5c28013e8` |

The release workflow's GATES job additionally runs the battery inside
`node:24-bookworm@sha256:cc20f01f…` (the row above): Debian 12/bookworm
is the dev-sandbox OS the zero-threshold visual fixtures were captured
under (freetype 2.12.1 / fontconfig 2.14.1) — the ubuntu-latest VM
rasterizes text differently and fails every fixture, so the gate
runner is pinned to the certified environment just like the app image.

## Third-party compose services

| Image | Tag (compose) | Multi-arch index digest | Resolved |
|---|---|---|---|
| `ghcr.io/flaresolverr/flaresolverr` | `v3.3.21` (`--profile browser`, §5.11) | `sha256:f104ee51e5124d83cf3be9b37480649355d223f7d8f9e453d0d5ef06c6e3b31b` | 2026-11-15 |
| `caddy` | `2.11.9-alpine` (`proxy` service — the required reverse proxy, story 20) | `sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0` | 2026-12-28 |
| `library/node` (gates container: release + PR CI) | `24-bookworm` (`.github/workflows/gates.yml`, called by `release.yml` + `ci.yml`) | `sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f` | 2026-12-02 |

Verify the flaresolverr pin (ghcr token flow; scripts/compose-check.sh
re-checks freshness when the docker CLI + network are available):

```sh
TOKEN=$(curl -s "https://ghcr.io/token?scope=repository:flaresolverr/flaresolverr:pull" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
curl -sI -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json" \
  https://ghcr.io/v2/flaresolverr/flaresolverr/manifests/v3.3.21 \
  | grep -i docker-content-digest
```

Both digests were resolved from `registry-1.docker.io` at
2026-11-13 (token-authenticated manifest fetch of the tag; the index
digest covers every platform, the amd64 digest pins one). Verify:

```sh
TOKEN=$(curl -s "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
curl -sI -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" \
  https://registry-1.docker.io/v2/library/node/manifests/24-bookworm-slim \
  | grep -i docker-content-digest
```

- **App image** (`docker/Dockerfile`): `FROM
  node:24-bookworm-slim@sha256:1c18d9ab…` — digest-pinned
  directly (both stages), so local builds are byte-deterministic and
  the release workflow builds exactly this file. Drift detection is
  gate-time, not CI-time magic: `scripts/compose-check.sh` (the e2e
  leg of `scripts/ci.sh`, and therefore the release workflow's gates
  job) re-resolves the registry digest for `24-bookworm-slim` and
  FAILS the battery when it no longer matches the recorded pin — which
  covers the Dockerfile pin too (both pin the same tag+digest).
- **Mock container** (`docker/compose.e2e.yml`): pinned by digest
  directly (`node:24-bookworm-slim@sha256:1c18d9ab…`) — the e2e
  fixture container must be byte-reproducible without a custom image.

## Digest recording (per build — scripts/e2e.sh does this)

```sh
docker image inspect fmd-web:local --format '{{.Id}}'            # image config digest
docker image inspect fmd-web:local --format '{{json .RepoDigests}}'  # registry digests after push
```

Artifacts land in `e2e/.tmp/artifacts/` (`image-id.txt`,
`image-repo-digests.json`) when e2e.sh runs in compose mode.

## SBOM procedure

The release workflow generates the SBOM per release (anchore's
sbom-action running `syft` against the pushed image, SPDX-JSON) and
attaches it twice: as a workflow artifact and as the GitHub Release
asset `sbom.json`. An operator verifying supply-chain posture locally
runs the same tool:

```sh
syft fmd-web:local -o spdx-json > fmd-web.sbom.spdx.json
```

(Reproducibility comes from the digest-pinned base + the lockfile-only
`npm ci` in the build; the historical "double-build SBOM diff" idea
was never implemented and is retired — one SBOM per release, attached
where the release lives.)

- The runtime layer ships **no OS packages** (no apt layer): sodium-native
  and 7zip-bin carry their own prebuilt binaries, smoke-checked at image
  build (`RUN node -e …` gates in the Dockerfile), so the SBOM's OS
  component list is exactly the base image's.
- The production dependency set is the npm prune output (`--omit=dev`,
  lockfile-pinned via `npm ci`), so the SBOM dependency list is
  byte-stable across rebuilds of the same `package-lock.json`.

## Compose-leg validation (`scripts/compose-check.sh`)

`scripts/e2e.sh` validates the e2e compose overlay with the REAL docker
compose implementation in BOTH modes: `docker compose config` renders
and merges `docker/compose.yml` + `docker/compose.e2e.yml` client-side
(env_file interpolation, profiles, `depends_on` conditions, healthcheck
overrides — no daemon needed), and the script asserts the effective
config: mock ordering (`service_healthy`), `stop_grace_period: 30s`,
`restart: "no"`, published 3000, app env (from the prep-generated
`e2e.env`), the digest-pinned mock image, test profile, bind-mount
existence, the Dockerfile contract (non-root `USER node`, HEALTHCHECK,
CMD → built runtime entry, COPY sources present), and the pin's
freshness resolved live against the registry. It uses the host docker
CLI on docker hosts, or the vendored static CLI
(`e2e/.tmp/bin/docker/docker` + `cli-plugins/docker-compose`, pinned
docker 27.5.1 / compose v2.32.4 — authoring-time download, gitignored).
Compose mode (`--mode compose`) requires the validation to pass. To
vendor it:

```sh
mkdir -p e2e/.tmp/bin/cli-plugins && cd e2e/.tmp/bin
curl -fsSL -o docker-cli.tgz \
  https://download.docker.com/linux/static/stable/x86_64/docker-27.5.1.tgz
tar -xzf docker-cli.tgz docker/docker && rm docker-cli.tgz
curl -fsSL -o cli-plugins/docker-compose \
  https://github.com/docker/compose/releases/download/v2.32.4/docker-compose-linux-x86_64
chmod +x cli-plugins/docker-compose
DOCKER_CONFIG="$PWD" ./docker/docker compose version
```

## Status in this environment

The authoring environment has no docker daemon (no `docker.sock`, no
`docker` binary, unprivileged user, user namespaces disabled by
`unshare` probe), so `scripts/e2e.sh` runs its **process-mode twin**
(same fixtures, same mock script, same runtime entry, same Playwright
specs) — and validates the compose leg with the real compose
implementation via `scripts/compose-check.sh` (above). What remains
daemon-execution-only: the image build and the container lifecycle —
the first docker-enabled run executes them mechanically (`compose build
→ up → exec id → stop -t 35 → logs/inspect` all scripted); the SBOM
commands below run there too.
