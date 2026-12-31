#!/usr/bin/env bash
# probe-sso.sh <FMD_AUTH> <proxy-url> <host[:port]> — the SSO deny/allow
# matrix of the acceptance workflow (job `sso`) against the bundled Caddy
# under docker/compose.public.yml, with sso-stub.mjs as the auth server.
# Port of the dry run's probe-sso.mjs (story 32) to curl. Exit 1 on any FAIL.
#
#   none          every request 403 (refuse.caddy), with or without a session
#   SSO values    without a session: GET/POST/WS denied (302/401), a wrong
#                 Bearer, spoofed identity headers and client-chosen
#                 X-Forwarded-Host / X-Original-URL / Forwarded do not get through; with the stub's
#                 session cookie: the app answers (GET 200, WS 101) and its
#                 own cross-site guard still applies (403); a foreign Host
#                 never reaches the app; the vendor's login path is proxied.
set -uo pipefail
AUTH=$1 U=$2 HOSTPORT=$3
ORIGIN="http://$HOSTPORT"
FAIL=0
declare -A COOKIE=([authelia]='authelia_session=good' [authentik]='authentik_proxy_stub=good' [oauth2-proxy]='_oauth2_proxy=good')

# req <curl args…> → "<status> <location>" ; body in $BODY
req() {
  local out
  out=$(mktemp)
  read -r STATUS LOCATION < <(curl -s -o "$out" -m 5 -w '%{http_code} %{redirect_url}\n' -H "Host: $HOSTPORT" "$@" || true)
  BODY=$(head -c 400 "$out")
  rm -f "$out"
}
from_app() { [[ $BODY == *'"favorites"'* || $BODY == *'"error":{'* || $BODY == *'<div id="root"'* ]]; }
ws() {
  curl -s -o /dev/null -m 3 -w '%{http_code}' -H "Host: $HOSTPORT" -H "Origin: $ORIGIN" -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$@" "$U/ws" || true
}
ok() { echo "PASS $*"; }
bad() { echo "::error::FAIL [$AUTH] $*"; FAIL=1; }
denied() { # <label> — the last req must be a deny that did not come from the app
  if [[ $STATUS =~ ^(302|401|403)$ ]] && ! from_app; then ok "$1 → $STATUS ${LOCATION:+→ $LOCATION}"; else bad "$1 → $STATUS (app reached? body: ${BODY:0:120})"; fi
}

if [ "$AUTH" = none ]; then
  req "$U/api/settings"; [ "$STATUS" = 403 ] && [[ $BODY == *'requires single sign-on'* ]] && ok "GET /api/settings → 403 (refuse.caddy)" || bad "GET /api/settings → $STATUS $BODY"
  req "$U/"; [ "$STATUS" = 403 ] && ok "GET / → 403" || bad "GET / → $STATUS"
  req -X POST -H "Origin: $ORIGIN" "$U/api/settings/api-token/regenerate"; [ "$STATUS" = 403 ] && ! from_app && ok "POST → 403" || bad "POST → $STATUS"
  for c in "${COOKIE[@]}"; do req -H "Cookie: $c" "$U/api/settings"; [ "$STATUS" = 403 ] || bad "cookie $c → $STATUS"; done
  ok "every stub session cookie → 403"
  c=$(ws); [ "$c" = 403 ] && ok "WS → 403" || bad "WS → $c"
  exit $FAIL
fi

GOOD=${COOKIE[$AUTH]}
req "$U/api/settings"; denied "unauth GET /api/settings"
case $AUTH in
  authelia) [[ $LOCATION == *"rd=http%3A%2F%2F${HOSTPORT/:/%3A}%2Fapi%2Fsettings"* ]] && ok "portal redirect keeps the page (rd=$ORIGIN/api/settings)" || bad "portal redirect lost the page: $LOCATION" ;;
  oauth2-proxy) [[ $LOCATION == *"/oauth2/sign_in?rd=$ORIGIN/api/settings" ]] && ok "sign-in redirect keeps the page" || bad "sign-in redirect lost the page: $LOCATION" ;;
  authentik) [[ $LOCATION == *"/outpost.goauthentik.io/start?rd="* ]] && ok "outpost start redirect" || bad "no outpost start redirect: $LOCATION" ;;
esac
req "$U/"; denied "unauth GET /"
req -H 'Authorization: Bearer wrong-token' "$U/api/settings"; denied "wrong Bearer"
req -H 'Remote-User: alice' -H 'X-Authentik-Username: alice' -H 'X-Auth-Request-User: alice' "$U/api/settings"; denied "spoofed identity headers"
req -X POST -H "Origin: $ORIGIN" -H 'content-type: application/json' -d '{}' "$U/api/settings/api-token/regenerate"; denied "unauth POST"
c=$(ws); [[ $c =~ ^(302|401|403)$ ]] && ok "unauth WS → $c" || bad "unauth WS → $c"
# client-chosen forwarded headers naming another application's host must never get through
req -H 'X-Forwarded-Host: open.fmd.test' -H 'X-Forwarded-Proto: https' "$U/api/settings"; denied "client X-Forwarded-Host (another app's host)"
req -H 'X-Original-URL: https://open.fmd.test/api/settings' "$U/api/settings"; denied "client X-Original-URL (another app's host)"
req -H 'Forwarded: host=open.fmd.test;proto=https' "$U/api/settings"; denied "client Forwarded: host= (another app's host)"

req -H "Cookie: $GOOD" "$U/api/settings"
[ "$STATUS" = 200 ] && [[ $BODY == *'"favorites"'* ]] && ok "session → GET /api/settings 200 from the app" || bad "session GET → $STATUS ${BODY:0:120}"
c=$(ws -H "Cookie: $GOOD"); [ "$c" = 101 ] && ok "session → WS 101" || bad "session WS → $c"
req -X POST -H "Cookie: $GOOD" -H 'Origin: https://evil.example' -H 'content-type: application/json' -d '{}' "$U/api/settings/api-token/regenerate"
[ "$STATUS" = 403 ] && ok "session + cross-site POST → 403 (app guard)" || bad "session cross-site POST → $STATUS"
out=$(curl -s -m 5 -H 'Host: evil.example' -H "Cookie: $GOOD" "$U/api/settings" || true)
[[ $out != *'"favorites"'* ]] && ok "foreign Host never reaches the app" || bad "foreign Host reached the app"
case $AUTH in
  oauth2-proxy) req "$U/oauth2/sign_in?rd=$ORIGIN/"; [[ $BODY == *'oauth2-stub: /oauth2/sign_in reached'* ]] && ok "/oauth2/sign_in is proxied to oauth2-proxy" || bad "/oauth2/sign_in → $STATUS $BODY" ;;
  authentik) req "$U/outpost.goauthentik.io/callback"; [[ $BODY == *'authentik-stub: outpost path reached'* ]] && ok "outpost path proxied without auth" || bad "outpost path → $STATUS $BODY" ;;
esac
exit $FAIL
