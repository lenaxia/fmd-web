#!/usr/bin/env bash
# Compose-leg validation (scripts/e2e.sh runs this in BOTH modes).
#
# Validates the e2e compose overlay with the REAL docker compose
# implementation — `docker compose config` renders + merges the two
# files (env_file interpolation, profiles, depends_on conditions,
# healthcheck overrides) purely client-side; NO docker daemon needed.
# On a docker host the host CLI is used; otherwise a vendored static
# CLI + compose plugin (e2e/.tmp/bin, authoring-time download, pinned
# below) provides the same validation. This does NOT run containers —
# daemon execution stays compose-mode's job; what it removes is the
# "merge by construction only" risk for the compose leg.
#
# Pinned tooling: docker CLI 27.5.1 + compose v2.32.4 (both from
# download.docker.com / github.com/docker/compose releases).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ART="${1:-$ROOT/e2e/.tmp/artifacts}"
STRICT="${COMPOSE_CHECK_STRICT:-0}"   # 1 = fail when no docker CLI at all
# strict (default) = a pin that no longer matches the registry's current
# node:24-bookworm-slim digest FAILS (the release/local gate); advisory =
# warn only (PR CI: upstream re-publishing the tag is not the PR's fault).
PIN_FRESHNESS="${COMPOSE_CHECK_PIN_FRESHNESS:-strict}"
mkdir -p "$ART"

log() { printf '[compose-check] %s\n' "$*"; }
fail() { printf '[compose-check] FAIL: %s\n' "$*" >&2; exit 1; }

COMPOSE_FILES=(-f docker/compose.yml -f docker/compose.e2e.yml)

# ── pick a docker CLI ───────────────────────────────────────────────────
DOCKER_BIN=""
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  DOCKER_BIN="docker"
  log "using host docker CLI: $(docker --version 2>&1)"
elif [[ -x "$ROOT/e2e/.tmp/bin/docker/docker" && -x "$ROOT/e2e/.tmp/bin/cli-plugins/docker-compose" ]]; then
  export DOCKER_CONFIG="$ROOT/e2e/.tmp/bin"
  DOCKER_BIN="$ROOT/e2e/.tmp/bin/docker/docker"
  log "using vendored docker CLI: $($DOCKER_BIN --version 2>&1) + $($DOCKER_BIN compose version 2>&1)"
else
  if [[ "$STRICT" == "1" ]]; then
    fail "no docker CLI with the compose plugin (host docker, or vendored e2e/.tmp/bin) — compose leg cannot be validated"
  fi
  log "WARN: no docker CLI available — compose-leg validation SKIPPED (install docker, or vendor e2e/.tmp/bin per docs/docker-pinning.md)"
  echo "skipped: no docker CLI" > "$ART/compose-config.NOTE"
  exit 0
fi

# ── render + merge with the real implementation ────────────────────────
log "rendering the merged config (docker compose config — real merge, no daemon)"
# shellcheck disable=SC2086
"$DOCKER_BIN" compose -p fmd-e2e "${COMPOSE_FILES[@]}" --profile test config > "$ART/compose-config.rendered.yaml" 2>"$ART/compose-config.err" \
  || fail "docker compose config rejected the files: $(cat "$ART/compose-config.err")"
"$DOCKER_BIN" compose -p fmd-e2e "${COMPOSE_FILES[@]}" --profile test config --format json > "$ART/compose-config.json" 2>/dev/null \
  || fail "docker compose config --format json failed"

# ── assert the effective merged config ─────────────────────────────────
python3 - "$ART/compose-config.json" <<'PY'
import json, os, sys

cfg = json.load(open(sys.argv[1]))
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(sys.argv[1]))))
services = cfg.get("services", {})

def fail(msg):
    print(f"[compose-check] FAIL: {msg}", file=sys.stderr)
    sys.exit(1)

if set(services) != {"proxy", "app", "e2e-mock"}:
    fail(f"merged services must be proxy + app + e2e-mock, got {sorted(services)}")

app = services["app"]
mock = services["e2e-mock"]
proxy = services["proxy"]

# app: mock ordering, drain budget, clean stop, published port, data volume
deps = (app.get("depends_on") or {}).get("e2e-mock", {})
if deps.get("condition") != "service_healthy":
    fail(f"app must depend_on e2e-mock service_healthy, got {deps}")
if app.get("stop_grace_period") != "30s":
    fail(f"app stop_grace_period must be 30s (drain budget), got {app.get('stop_grace_period')}")
if app.get("restart") not in ("no", None):
    fail(f"app restart must be 'no' in the e2e leg, got {app.get('restart')}")
# Required reverse proxy (story 20): the APP publishes nothing; the e2e
# leg reaches it through the bundled proxy on host port 3000 (the base
# file's 80/443 are !override-replaced, so the e2e host binds only 3000).
if app.get("ports"):
    fail(f"app must NOT publish a port (reverse proxy required), got {app.get('ports')}")
proxy_ports = proxy.get("ports") or []
proxy_published = sorted(str(p.get("published")) for p in proxy_ports if isinstance(p, dict))
if proxy_published != ["3000"] or not any(str(p.get("target")) == "3000" for p in proxy_ports):
    fail(f"e2e proxy must map exactly host 3000 -> 3000, got {proxy_ports}")
if any(p.get("host_ip") != "127.0.0.1" for p in proxy_ports if isinstance(p, dict)):
    fail(f"e2e proxy must bind 127.0.0.1 only, got {proxy_ports}")
if (proxy.get("environment") or {}).get("FMD_SITE_ADDRESS") != "http://:3000":
    fail(f"e2e proxy must serve http://:3000, got {(proxy.get('environment') or {}).get('FMD_SITE_ADDRESS')!r}")
vols = app.get("volumes") or []
if not any(v.get("target") == "/app/data" for v in vols):
    fail(f"app must mount a volume at /app/data, got {vols}")

# app env: the e2e env_file landed (interpolated into the merge)
env = app.get("environment") or {}
required_env = {
    "FMD2_CODELOAD_URL": "http://e2e-mock.test:8081/codeload",
    "FMD_DB_URL": "http://e2e-mock.test:8081/FMD2-DB/master",
    "FMD_DB_API_BASE": "http://e2e-mock.test:8081/api-github",
    "FMD_HTTP_ALLOW_HOSTS": "e2e-mock.test",
    "FMD_STATIC_DIR": "/app/web/dist-web",
    "FMD_WEB_DATA_DIR": "/app/data",
    "PORT": "3000",
    "FMD_TRUSTED_PROXIES": "proxy",
    "FMD_PUBLIC_ORIGIN": "http://localhost:3000",
}
for key, expected in required_env.items():
    if env.get(key) != expected:
        fail(f"app env {key}={env.get(key)!r}, expected {expected!r}")

hc = " ".join(str(x) for x in (app.get("healthcheck") or {}).get("test", []))
if "/healthz" not in hc:
    fail(f"app healthcheck must target /healthz, got {hc!r}")

# mock: digest-pinned base, test profile, fixture mounts exist on the host
image = mock.get("image", "")
if "@" not in image or not image.endswith("sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202"):
    fail(f"e2e-mock image must be the digest-pinned node:24-bookworm-slim, got {image!r}")
profiles = mock.get("profiles") or []
if "test" not in profiles:
    fail(f"e2e-mock must live under the test profile, got {profiles}")
cmd = " ".join(str(x) for x in (mock.get("command") or []))
if "mock-upstream.mjs" not in cmd or "--port 8081" not in cmd:
    fail(f"e2e-mock command must run the mock on 8081, got {mock.get('command')!r}")
mock_ports = mock.get("ports") or []
if not any(str(p.get("published")) == "8091" and str(p.get("target")) == "8081" for p in mock_ports):
    fail(f"e2e-mock must map host 8091 -> 8081, got {mock_ports}")
# the app addresses the mock by a DOTTED alias: FMD2's SplitURL only
# sees a host with a dot, so chapter links on `e2e-mock` would be dropped
aliases = ((mock.get("networks") or {}).get("default") or {}).get("aliases") or []
if "e2e-mock.test" not in aliases:
    fail(f"e2e-mock must carry the default-network alias e2e-mock.test, got {aliases}")
for v in mock.get("volumes") or []:
    src = v.get("source", "")
    # `compose config` renders bind sources absolute; if a relative path
    # ever slips through, resolve it against the repo root.
    target = src if os.path.isabs(src) else os.path.join(REPO_ROOT, src)
    if not os.path.exists(target):
        fail(f"e2e-mock bind source does not exist: {src}")
    if v.get("type") != "bind":
        fail(f"e2e-mock mount must be a bind mount, got {v}")

print("[compose-check] merged config asserts OK (app env/depends_on/drain budget/unpublished port/volume, proxy on 3000, mock pin/profile/mounts)")
PY

# ── Dockerfile contract (what the compose build produces) ──────────────
grep -q '^USER node' docker/Dockerfile || fail "Dockerfile must run as USER node (non-root)"
grep -q 'HEALTHCHECK' docker/Dockerfile || fail "Dockerfile must carry a HEALTHCHECK"
# Operator F1: the image ships the documented live egress setting (an
# unset allow-list refuses every site hop — nothing downloads).
grep -Eq '^[[:space:]]+FMD_HTTP_ALLOW_HOSTS=\*$' docker/Dockerfile \
  || fail "Dockerfile ENV must ship FMD_HTTP_ALLOW_HOSTS=* (live site traffic default, operator F1)"
CMD_FILE=$(sed -n 's/^CMD \["node", "\([^"]*\)"\]$/\1/p' docker/Dockerfile | tail -1)
[[ -n "$CMD_FILE" ]] || fail "Dockerfile CMD must run a node entry file"
# CMD_FILE is the dist-tree path (server/dist/src/runtime-entry.js):
# its presence proves the runtime entry was built (npm run build).
[[ -f "$ROOT/$CMD_FILE" ]] || fail "built runtime entry missing: $CMD_FILE (run npm run build)"
# The SPA bundle is NOT a host-side prerequisite: the Dockerfile's build
# stage runs `npm run build -w @fmd/web` itself and the runtime layer
# copies it --from=build (web/dist-web is not committed — story 35).
grep -q 'npm run build -w @fmd/web' docker/Dockerfile \
  || fail "Dockerfile build stage must build the SPA (web/dist-web is not committed — the image is its only producer)"
grep -q 'COPY --from=build .*/app/web/dist-web' docker/Dockerfile \
  || fail "Dockerfile runtime layer must COPY the SPA bundle from the build stage"
log "Dockerfile contract OK (non-root USER, HEALTHCHECK, CMD -> built runtime entry, SPA built in-image)"

# ── digest pin freshness (registry check; advisory when offline) ───────
PIN="sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202"
if TOKEN=$(curl -fsS --max-time 10 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull" 2>/dev/null | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])" 2>/dev/null); then
  RESOLVED=$(curl -fsS --max-time 10 -H "Authorization: Bearer $TOKEN" \
    -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" \
    -I "https://registry-1.docker.io/v2/library/node/manifests/24-bookworm-slim" 2>/dev/null \
    | grep -i docker-content-digest | awk '{print $2}' | tr -d '\r')
  if [[ "$RESOLVED" == "$PIN" ]]; then
    log "digest pin FRESH: node:24-bookworm-slim = $PIN"
    echo "$RESOLVED" > "$ART/mock-image-digest.txt"
  elif [[ "$PIN_FRESHNESS" == "advisory" ]]; then
    # PR CI (ci.yml docker job): the floating tag moving upstream is not
    # a regression in the PR under test — annotate, do not fail. The
    # pinned digest stays pullable, so the build itself is unaffected.
    log "WARN: compose pin $PIN differs from the registry digest for node:24-bookworm-slim ($RESOLVED) — re-pin (docs/docker-pinning.md)"
    echo "::warning title=stale node:24-bookworm-slim pin::compose-check: pinned $PIN, registry now $RESOLVED — re-pin per docs/docker-pinning.md"
  else
    fail "compose pin $PIN differs from the registry digest for node:24-bookworm-slim ($RESOLVED) — re-pin (docs/docker-pinning.md)"
  fi
else
  log "WARN: registry unreachable — digest freshness check skipped (pin asserted against docs/docker-pinning.md only)"
fi

# ── §5.11 browser profile render (docker/compose.yml standalone) ───────
# The `browser` profile is validated with the SAME real implementation:
# a render WITHOUT the profile must NOT contain flaresolverr (the
# known-broken flags stand); a render WITH it must carry the
# digest-pinned flaresolverr service + healthcheck + the app's
# FMD_WEB_BROWSER_SIDECAR_URL pass-through (empty default).
log "rendering the §5.11 browser profile (docker compose config — real merge, no daemon)"
"$DOCKER_BIN" compose -p fmd-browser -f docker/compose.yml --profile browser config --format json > "$ART/compose-config.browser.json" 2>/dev/null \
  || fail "docker compose config rejected the browser profile render"
python3 - "$ART/compose-config.json" "$ART/compose-config.browser.json" <<'PY'
import json, os, sys

base = json.load(open(sys.argv[1]))
browser = json.load(open(sys.argv[2]))

def fail(msg):
    print(f"[compose-check] FAIL: {msg}", file=sys.stderr)
    sys.exit(1)

if "flaresolverr" in base.get("services", {}):
    fail("flaresolverr must NOT be in the default (no-profile) render — the §5.10 known-broken flags stand without --profile browser")

services = browser.get("services", {})
if "flaresolverr" not in services:
    fail("browser-profile render must contain the flaresolverr service")
fl = services["flaresolverr"]
PIN = "ghcr.io/flaresolverr/flaresolverr:v3.3.21@sha256:f104ee51e5124d83cf3be9b37480649355d223f7d8f9e453d0d5ef06c6e3b31b"
if fl.get("image") != PIN:
    fail(f"flaresolverr image must be digest-pinned {PIN}, got {fl.get('image')}")
hc = (fl.get("healthcheck") or {}).get("test") or []
if not any("8191/health" in str(part) for part in hc):
    fail("flaresolverr healthcheck must probe http://127.0.0.1:8191/health (the adapter's health gate path)")
profiles = fl.get("profiles") or []
if "browser" not in profiles:
    fail("flaresolverr must carry profiles: [browser]")
if fl.get("ports"):
    fail(f"flaresolverr must NOT publish a host port (unauthenticated fetch-anything API; compose network only), got {fl.get('ports')}")
if fl.get("network_mode") == "host":
    fail("flaresolverr must not run with network_mode: host")
app_env = (services.get("app") or {}).get("environment") or {}
sidecar = app_env.get("FMD_WEB_BROWSER_SIDECAR_URL")
if sidecar is None:
    fail("app must carry the FMD_WEB_BROWSER_SIDECAR_URL env pass-through (empty default)")
# Operator F1: the standalone (user-facing) compose renders the live
# egress default; the e2e merge above stays pinned to the mock (e2e-mock.test).
allow = app_env.get("FMD_HTTP_ALLOW_HOSTS")
if os.environ.get("FMD_HTTP_ALLOW_HOSTS") is None and allow != "*":
    fail(f"docker/compose.yml app must default FMD_HTTP_ALLOW_HOSTS to '*' (live site traffic), got {allow!r}")
print("[compose-check] §5.11 browser profile OK (digest-pinned flaresolverr + healthcheck + unpublished port + sidecar env pass-through)")

# Required reverse proxy (story 20) — the user-facing standalone render:
# the app publishes NO port and trusts only the bundled proxy; the proxy
# is the digest-pinned Caddy, published on 127.0.0.1 ONLY (PR #3 review
# finding 1: a site address is a Host match, not a source restriction),
# mounts the Caddyfile + auth snippets and forwards to app:3000.
app = services.get("app") or {}
if app.get("ports"):
    fail(f"docker/compose.yml app must NOT publish a port (reverse proxy required), got {app.get('ports')}")
if os.environ.get("FMD_TRUSTED_PROXIES") is None and app_env.get("FMD_TRUSTED_PROXIES") != "proxy":
    fail(f"docker/compose.yml app must default FMD_TRUSTED_PROXIES to 'proxy', got {app_env.get('FMD_TRUSTED_PROXIES')!r}")
proxy = services.get("proxy")
if proxy is None:
    fail("docker/compose.yml must ship the bundled reverse proxy service `proxy`")
CADDY_PIN = "caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0"
if proxy.get("image") != CADDY_PIN:
    fail(f"proxy image must be digest-pinned {CADDY_PIN}, got {proxy.get('image')}")
proxy_ports = [p for p in proxy.get("ports") or [] if isinstance(p, dict)]
if not proxy_ports or any(p.get("host_ip") != "127.0.0.1" for p in proxy_ports):
    fail(f"docker/compose.yml proxy must publish on 127.0.0.1 ONLY (LAN exposure = docker/compose.public.yml), got {proxy_ports}")
published = sorted({str(p.get("published")) for p in proxy_ports})
if os.environ.get("FMD_HTTP_PORT") is None and published != ["8080"]:
    fail(f"proxy must publish 127.0.0.1:8080 by default, got {published}")
if os.environ.get("FMD_PUBLIC_ORIGIN") is None and app_env.get("FMD_PUBLIC_ORIGIN") != "http://localhost:8080":
    fail(f"app FMD_PUBLIC_ORIGIN must default to http://localhost:8080 (required with a trusted proxy), got {app_env.get('FMD_PUBLIC_ORIGIN')!r}")
mounts = proxy.get("volumes") or []
caddyfile = [m for m in mounts if m.get("target") == "/etc/caddy/Caddyfile"]
if not caddyfile or not os.path.isfile(caddyfile[0].get("source", "")):
    fail(f"proxy must bind-mount docker/Caddyfile at /etc/caddy/Caddyfile, got {mounts}")
if "reverse_proxy app:3000" not in open(caddyfile[0]["source"]).read():
    fail("docker/Caddyfile must reverse_proxy to app:3000")
auth = [m for m in mounts if m.get("target") == "/etc/caddy/auth"]
if not auth or not os.path.isfile(os.path.join(auth[0].get("source", ""), "none.caddy")):
    fail(f"proxy must bind-mount docker/caddy-auth at /etc/caddy/auth, got {mounts}")
print("[compose-check] reverse proxy OK (app unpublished + FMD_TRUSTED_PROXIES=proxy + FMD_PUBLIC_ORIGIN, pinned Caddy on 127.0.0.1:8080 with docker/Caddyfile + caddy-auth)")
PY

# ── LAN/public exposure overlay (docker/compose.public.yml) ─────────────
# Must REFUSE to render without FMD_SITE_ADDRESS / FMD_AUTH /
# FMD_PUBLIC_ORIGIN, and with them must publish 80/443 on all interfaces
# with refuse.caddy mounted over none.caddy (no exposure without SSO).
PUBLIC_FILES=(-f docker/compose.yml -f docker/compose.public.yml)
if env -u FMD_SITE_ADDRESS -u FMD_AUTH -u FMD_PUBLIC_ORIGIN "$DOCKER_BIN" compose -p fmd-public "${PUBLIC_FILES[@]}" config >/dev/null 2>"$ART/compose-public.err"; then
  fail "docker/compose.public.yml rendered WITHOUT FMD_SITE_ADDRESS/FMD_AUTH/FMD_PUBLIC_ORIGIN — exposure must require them"
fi
grep -q "FMD_" "$ART/compose-public.err" || fail "compose.public.yml refusal must name the missing setting: $(cat "$ART/compose-public.err")"
FMD_SITE_ADDRESS=fmd.example.com FMD_PUBLIC_ORIGIN=https://fmd.example.com FMD_AUTH=authelia \
  "$DOCKER_BIN" compose -p fmd-public "${PUBLIC_FILES[@]}" config --format json > "$ART/compose-config.public.json" 2>"$ART/compose-public.err" \
  || fail "docker compose config rejected the public overlay: $(cat "$ART/compose-public.err")"
python3 - "$ART/compose-config.public.json" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
def fail(msg):
    print(f"[compose-check] FAIL: {msg}", file=sys.stderr)
    sys.exit(1)
proxy = cfg["services"]["proxy"]
ports = [p for p in proxy.get("ports") or [] if isinstance(p, dict)]
if sorted({str(p.get("published")) for p in ports}) != ["443", "80"] or any(p.get("host_ip") not in ("0.0.0.0", None) for p in ports):
    fail(f"public overlay must publish 80/443 on all interfaces, got {ports}")
if not any(m.get("target") == "/etc/caddy/auth/none.caddy" and m.get("source", "").endswith("refuse.caddy") for m in proxy.get("volumes") or []):
    fail("public overlay must mount refuse.caddy over /etc/caddy/auth/none.caddy")
env = proxy.get("environment") or {}
if env.get("FMD_AUTH") != "authelia" or env.get("FMD_SITE_ADDRESS") != "fmd.example.com":
    fail(f"public overlay must pass FMD_AUTH + FMD_SITE_ADDRESS through, got {env}")
if (cfg["services"]["app"].get("environment") or {}).get("FMD_PUBLIC_ORIGIN") != "https://fmd.example.com":
    fail("public overlay must pass FMD_PUBLIC_ORIGIN to the app")
print("[compose-check] public overlay OK (refuses without site/auth/origin; 80/443 on all interfaces; refuse.caddy over none.caddy)")
PY

log "PASS — compose leg validated with the real docker compose implementation"
