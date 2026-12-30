# shellcheck shell=bash
# Shared helpers for the acceptance scripts (.github/workflows/acceptance.yml).
# Source it; needs curl + jq. BASE = the app as the host sees it (through the
# bundled Caddy), e.g. http://localhost:3000 under docker/compose.e2e.yml.

: "${BASE:=http://localhost:3000}"

log() { echo "$(date -u +%H:%M:%S) $*"; }

# wait_ready [timeout-s] — /readyz 200 (bootstrap done, registry loaded).
wait_ready() {
  local deadline=$(( $(date +%s) + ${1:-180} ))
  until curl -fsS -o /dev/null "$BASE/readyz" 2>/dev/null; do
    if (( $(date +%s) > deadline )); then
      echo "::error::$BASE/readyz not ready after ${1:-180}s"
      curl -sS "$BASE/readyz" || true
      return 1
    fi
    sleep 2
  done
}

# api_token — the app-wide API key (readable from the trusted proxy).
api_token() { curl -fsS "$BASE/api/settings/api-token" | jq -er .token; }

# api <curl args…> — authenticated JSON call; TOKEN must be set. Prints the
# body; fails (with the body on stderr) on a non-2xx status.
api() {
  local out code
  out=$(mktemp)
  code=$(curl -sS -o "$out" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' "$@") || { rm -f "$out"; return 1; }
  if [[ $code != 2* ]]; then
    echo "::error::HTTP $code for: $*" >&2
    cat "$out" >&2; echo >&2
    rm -f "$out"
    return 1
  fi
  cat "$out"
  rm -f "$out"
}

# wait_job <id> [timeout-s] — until the job is terminal; prints its state.
wait_job() {
  local id=$1 deadline=$(( $(date +%s) + ${2:-120} )) state
  while :; do
    state=$(api "$BASE/api/jobs/$id" | jq -r '.job.state // .state')
    case $state in done|failed|cancelled) echo "$state"; return 0 ;; esac
    if (( $(date +%s) > deadline )); then echo "timeout($state)"; return 1; fi
    sleep 2
  done
}

# snapshot <prefix> — the user-visible state as JSON files <prefix>-<name>.json.
snapshot() {
  local p
  for p in settings favorites library inbox jobs; do
    api "$BASE/api/$p" > "$1-$p.json"
  done
}
