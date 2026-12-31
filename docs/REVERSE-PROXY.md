# Reverse proxy (required)

fmd-web **requires** a reverse proxy in front of it (owner ruling
2026-12-27, [DESIGN-NORTHSTAR §4.2](DESIGN-NORTHSTAR.md)). The app does
no user authentication. It has one script token (R4), which is accepted
but never required. The proxy owns everything user-facing: TLS, the
public hostname, and (optionally) single sign-on through Authelia,
Authentik or PocketID.

The app enforces this on every HTTP request and every `/ws` upgrade
(`server/src/api/network-guard.ts`):

| Check | Rule | Refusal |
|---|---|---|
| Peer | The TCP peer must be loopback or listed in `FMD_TRUSTED_PROXIES`. | `403 forbidden`, `details.reason: untrusted_peer` |
| Host | The host the browser used must be `FMD_PUBLIC_ORIGIN`'s host. That is `X-Forwarded-Host` from a trusted proxy, otherwise `Host`. A loopback client talking directly must use `localhost`/`127.0.0.1`/`[::1]`. | `421 misdirected_request`, `details.reason: host_not_allowed` |
| Origin | Every state-changing request (any method except GET/HEAD/OPTIONS) and every WebSocket upgrade must either carry no `Origin` (curl, scripts) or carry the app's own origin. `Origin: null`, a foreign origin, and `Sec-Fetch-Site: cross-site`/`same-site` without an Origin are all refused. | `403 forbidden`, `details.reason: cross_origin` |
| Framing | Every response carries `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY` and `X-Content-Type-Options: nosniff`. | — |
| Secrets | `GET /api/settings` and `/api/modules` never return the proxy password, the webhook secret or the API token. They return `passSet` / `secretSet` booleans instead. | — |

`GET`/`HEAD` `/healthz` and `/readyz` are exempt from all checks, so
container, Kubernetes and uptime probes work from anywhere.

Every refusal body names the setting to change and links this file. The
app also logs one line per (peer, reason) per minute:
`network guard: refused untrusted_peer from 192.168.1.50 (403) — …`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `FMD_TRUSTED_PROXIES` | *(empty: loopback only)* | Addresses allowed to connect and to send `X-Forwarded-*`. Takes a comma- or space-separated list of IPs (`10.0.0.5`), CIDRs (`172.18.0.0/16`, `fd00::/8`) and hostnames (`proxy`). Hostnames are resolved at request time and cached for 30 s, so a recreated proxy container is picked up. An unresolvable name trusts nobody. `/0` is rejected. |
| `FMD_PUBLIC_ORIGIN` | *(empty)* | The URL people type, e.g. `https://fmd.example.com`. Takes a comma-separated list if you serve several names. **Required whenever `FMD_TRUSTED_PROXIES` is set: the app refuses to start without it** (`FATAL: FMD_PUBLIC_ORIGIN is required when FMD_TRUSTED_PROXIES is set …`, exit 2). Only that host is served, and a request whose raw `Host` is neither that host nor a loopback name is refused. That stops a DNS-rebinding page even if it adds its own `X-Forwarded-Host`. `X-Forwarded-Host` is never used to *define* the allowed host. A loopback-only deployment (no trusted proxy) needs no origin; it serves loopback names only. |
| `FMD_ALLOW_DIRECT` | `0` | `1` admits **any** peer. It is for throwaway tests only, and the boot log prints a WARNING banner. Host and Origin checks still apply, and `X-Forwarded-*` from a non-trusted peer is still ignored. |

A malformed value stops the boot with `FATAL: FMD_TRUSTED_PROXIES: …`.
The app never silently widens who can reach it.

The boot log prints the posture it is running with:

```
fmd: network guard: trusted proxies: proxy; public origin: https://fmd.example.com; direct access: refused
```

## Option 1 — the bundled compose (Caddy)

`docker/compose.yml` ships a `proxy` service (Caddy, digest-pinned) in
front of `app`. The app's port is **not published**: it is reachable only
on the compose network, and the app trusts the proxy by its service name
(`FMD_TRUSTED_PROXIES=proxy`).

### Default: this machine only

```sh
docker compose -f docker/compose.yml up -d     # → http://localhost:8080
```

The proxy is published on **`127.0.0.1:8080`**, and that bind is not
parameterizable in `compose.yml`. That loopback bind is the whole
protection. A Caddy site address (`http://localhost`) only matches the
`Host` header, which any client can send. Published on all interfaces,
anyone on the LAN who sends `Host: localhost` would control the app.
That is exactly what the first review of this setup reproduced.

### LAN or internet: an explicit opt-in that requires SSO

```sh
FMD_SITE_ADDRESS=fmd.example.com \
FMD_PUBLIC_ORIGIN=https://fmd.example.com \
FMD_AUTH=authelia \
  docker compose -f docker/compose.yml -f docker/compose.public.yml up -d
```

[`docker/compose.public.yml`](../docker/compose.public.yml) publishes
80/443 on all interfaces, or on `FMD_BIND_ADDRESS`, and **refuses to
start** unless all three of these are set: `FMD_SITE_ADDRESS`,
`FMD_PUBLIC_ORIGIN` and `FMD_AUTH`. A DNS name as site address gets
automatic TLS. It also mounts `refuse.caddy` over `none.caddy`, so
`FMD_AUTH=none` makes every request get 403 instead of being forwarded.
Exposure without single sign-on is therefore impossible by construction.
The overlay needs Docker Compose ≥ 2.24.4 (it uses `ports: !override`,
first shipped in Compose v2.24.4).
Run the SSO service itself as described in §Single sign-on below.

| Variable | Default | Meaning |
|---|---|---|
| `FMD_SITE_ADDRESS` | `http://localhost` (public overlay: **required**) | The Caddy site address. A bare DNS name gets automatic HTTPS; `http://name` serves plain HTTP. Caddy serves **only** this host. |
| `FMD_PUBLIC_ORIGIN` | `http://localhost:8080` (public overlay: **required**) | Passed to the app. Must be the URL people type (scheme, host and non-default port). |
| `FMD_AUTH` | `none` (public overlay: **required**, and `none` is refused) | Forward-auth snippet: `authelia`, `authentik` or `oauth2-proxy` (PocketID or any OIDC IdP). Lives in [`docker/caddy-auth/`](../docker/caddy-auth/). Any other value fails closed: a name with no snippet file (typo, wrong case, stray space) or a malformed pattern stops Caddy from starting (for example `File to import not found`; the message per case is in the table below); a glob such as `x*` starts it but answers every request with 403. |
| `FMD_AUTH_UPSTREAM` | the snippet's default (`authelia:9091`, `authentik-server:9000`, `oauth2-proxy:4180`) | The SSO service address as seen from the proxy container. |
| `FMD_HTTP_PORT` / `FMD_HTTPS_PORT` | `8080` (loopback) / public overlay `80` / `443` | Host ports the proxy publishes. |
| `FMD_BIND_ADDRESS` | public overlay only: `0.0.0.0` | Restrict the exposed bind to one LAN address. |

The proxy configuration is [`docker/Caddyfile`](../docker/Caddyfile). It
contains one site block. Its `route` imports
`docker/caddy-auth/$FMD_AUTH.caddy` and forwards to `app:3000`. Caddy
reads the import argument as a glob, and a pattern that matched no file
used to import nothing, which dropped both the SSO and the public
overlay's 403. So the `route` first answers 403 to any `FMD_AUTH` value
other than `none`, `authelia`, `authentik` or `oauth2-proxy`. That 403
covers values Caddy can import (globs such as `x*`, or `refuse`). A
plain name with no snippet file never gets that far: Caddy refuses to
start. Both outcomes are fail-closed. Caddy's message depends on the
value (verified with Caddy 2.11.9 and this Caddyfile):

| `FMD_AUTH` | Caddy refuses to start with |
|---|---|
| a name with no snippet (`autheliaa`, `Authelia`) | `File to import not found: /etc/caddy/auth/autheliaa.caddy` |
| a trailing space (`authelia `) | `File to import not found: /etc/caddy/auth/authelia` |
| a leading space (` authelia`) | `Could not import /etc/caddy/auth/: is a directory` |
| a bracket pattern (`auth[e]lia`) | `Glob pattern may only contain one wildcard (*), but has others: …` |
| set but empty with plain `docker run` (`-e FMD_AUTH=`) | `File to import not found: /etc/caddy/auth/.caddy` (compose turns an empty value into `none`) |

The same default with plain `docker run` (no compose):

```sh
docker network create fmd-web
docker run -d --name fmd-web --network fmd-web --init --stop-timeout 30 \
  -v fmd-web-data:/app/data --restart unless-stopped \
  -e FMD_HTTP_ALLOW_HOSTS='*' -e FMD_TRUSTED_PROXIES=fmd-web-proxy \
  -e FMD_PUBLIC_ORIGIN=http://localhost:8080 \
  ghcr.io/lenaxia/fmd-web:latest
docker run -d --name fmd-web-proxy --network fmd-web --restart unless-stopped \
  -p 127.0.0.1:8080:80 -v fmd-web-caddy:/data \
  caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 \
  caddy reverse-proxy --from http://localhost --to fmd-web:3000
```

`caddy reverse-proxy` has no forward-auth option. To expose with
`docker run`, mount a Caddyfile built from `docker/Caddyfile` plus one
`docker/caddy-auth/*.caddy` snippet, and publish 80/443 only then.

## Option 2 — behind an existing proxy

Remove the `proxy` service, or run the image on its own. Then:

1. Put the app where only the proxy can reach it, and do **not** publish
   its port to the LAN:
   - Same Docker network as the proxy: `--network <proxy-net>`, no `-p`.
     Set `FMD_TRUSTED_PROXIES=<proxy container name>`.
   - Proxy on the Docker host: publish on loopback only
     (`-p 127.0.0.1:3000:3000`). The app then sees the bridge gateway as
     the peer, so set `FMD_TRUSTED_PROXIES` to the bridge gateway address
     (`docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}'`,
     usually `172.17.0.1`). If the app runs under compose, inspect the
     project network instead (`docker network inspect <project>_default`; the repo compose names it `fmd-web_default`,
     typically `172.18.0.1` or higher). A proxy container on that network
     is trusted by its service name.
   - No container (process twin): bind is all interfaces, but only
     loopback and the trusted list are admitted. Use
     `FMD_TRUSTED_PROXIES=127.0.0.1` together with `FMD_PUBLIC_ORIGIN`
     when the proxy runs on the same machine.
2. Set `FMD_PUBLIC_ORIGIN` to the URL users type. This is **enforced**:
   with any `FMD_TRUSTED_PROXIES` entry and no origin, the app exits at
   boot. Why: when the trusted address is shared with other local
   software (loopback, a host-gateway address), a page that rebinds its
   domain to that address can send any `X-Forwarded-Host`. Only a pinned
   origin tells it apart from your proxy.
3. Make the proxy pass the original `Host` (or `X-Forwarded-Host`) and
   support WebSocket upgrades on `/ws`. Caddy and Traefik do both by
   default. nginx needs the headers shown below. The proxy must
   **overwrite** any client-sent `X-Forwarded-Host`, never append to
   it: fmd-web reads the first entry. Caddy and Traefik overwrite by
   default, and the nginx config below sets it explicitly. In a chain of
   proxies, only the outermost one may set it.
4. If the proxy is reachable from anywhere other than this machine, put
   single sign-on in front (§Single sign-on): fmd-web has no login of
   its own.
5. Allow uploads up to 100 MB (FMD2 import) and long-lived connections
   (`/ws`, the blocking `POST /api/sync/modules`).

The configurations below were tested live against a running fmd-web
(2026-12-28: Caddy 2.11.9, Traefik 3.6.7, nginx 1.22.1). The test
checked a same-origin read and write (200), a cross-site `text/plain`
write (403), a foreign Host (refused by the proxy or the app), a foreign
Host with a spoofed `X-Forwarded-Host` (refused), a same-origin
WebSocket (101) and a cross-origin WebSocket (403). The upstream
address in each config is `app:3000`; replace it with yours. This covers
the plain proxy configs only. The SSO recipes further down are
**untested against a live IdP**.

### Caddy

```caddyfile
fmd.example.com {
	encode zstd gzip
	reverse_proxy app:3000
}
```

`reverse_proxy` keeps the client's `Host` header and adds
`X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host`.
WebSockets work as-is.

### Traefik (v3, file provider)

```yaml
http:
  routers:
    fmd-web:
      rule: "Host(`fmd.example.com`)"
      entryPoints: [websecure]
      tls:
        certResolver: letsencrypt
      service: fmd-web
  services:
    fmd-web:
      loadBalancer:
        servers:
          - url: "http://app:3000"
```

With Docker labels instead:

```yaml
    labels:
      - traefik.enable=true
      - traefik.http.routers.fmd-web.rule=Host(`fmd.example.com`)
      - traefik.http.routers.fmd-web.entrypoints=websecure
      - traefik.http.routers.fmd-web.tls.certresolver=letsencrypt
      - traefik.http.services.fmd-web.loadbalancer.server.port=3000
```

Traefik passes `Host` through (`passHostHeader` defaults to true) and
sets `X-Forwarded-Host`/`-Proto`. Set the app's `FMD_TRUSTED_PROXIES` to
the Traefik container name.

### nginx

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

# Anything that is not fmd.example.com gets no answer (anti-rebinding).
server {
  listen 443 ssl default_server;
  ssl_reject_handshake on;
}

server {
  listen 443 ssl;
  server_name fmd.example.com;
  # ssl_certificate / ssl_certificate_key …

  client_max_body_size 110m;

  location / {
    proxy_pass http://app:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    # $host, never $http_host (see "Forwarded headers" below); on a
    # non-default port use $host:$server_port
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 1h;
  }
}
```

nginx's default `Host` sent upstream is the upstream address (`app:3000`).
When `FMD_PUBLIC_ORIGIN` is set, the app refuses that with a 421 that
names `proxy_set_header Host $host`. That is why the line above is
required.

## Single sign-on (forward auth)

> **UNTESTED AGAINST A LIVE IdP.** Every Authelia, Authentik and
> PocketID/oauth2-proxy recipe in this section, and in
> `docker/caddy-auth/`, follows the vendor's documented forward-auth
> endpoints. None has been run against a real Authelia, Authentik,
> PocketID or oauth2-proxy instance. They were run against *stub* auth
> servers that follow each vendor's documented contract. The bundled
> Caddy snippets in `docker/caddy-auth/` run on every acceptance
> workflow run (`.github/workflows/acceptance.yml`, job `sso`, with
> `.github/acceptance/sso-stub.mjs`): without a session, GET, POST and
> WebSocket are denied (401 or a redirect to sign-in); a wrong Bearer
> token, spoofed identity headers and a client-chosen
> `X-Forwarded-Host` do not get through; with a session the app answers
> (WebSocket included) and still refuses cross-site writes. CI also
> replays a spoofed `X-Forwarded-Host` through every Caddy recipe
> against a stub (`server/test/docker/sso-forwarded-headers.test.ts`).
> The nginx `auth_request` recipes run in CI too, with a real nginx
> against the same stub (the same test, `FMD_REQUIRE_NGINX=1` in
> `gates.yml`). The Traefik SSO snippets were run against the stubs by
> hand only (2026-12-30). That covers the proxy plumbing only. **Verify
> your setup before relying on it**: an unauthenticated request must
> not reach the app.

With the bundled compose, set `FMD_AUTH` (and `FMD_AUTH_UPSTREAM` if your
SSO service is not at the snippet's default address) and use the public
overlay (§Option 1). The snippets below are what
`docker/caddy-auth/<FMD_AUTH>.caddy` contains, written as a standalone
site for use with your own Caddy.

Each snippet overwrites only **its own** vendor's identity headers, so
the bundled `docker/Caddyfile` first drops every client-sent
`Remote-*`, `X-Authentik-*` and `X-Auth-Request-*` header
(`request_header -Remote-*` and so on). fmd-web ignores identity
headers today; add the same three lines before `forward_auth` in your
own Caddy config so nothing behind it ever sees a client-chosen
identity.

The proxy asks the SSO service whether each request is allowed before
forwarding it. fmd-web needs no configuration for this. Protect the
whole host, including `/api` and `/ws`: the SPA uses both with the
browser's SSO session cookie.

> **Do not bypass SSO for requests that carry an `Authorization`
> header.** fmd-web accepts the API token but never *requires* it: a
> request with a wrong token is served as anonymous (docs/API.md). So a
> "skip SSO when a bearer is present" rule lets anyone in. For scripts,
> use one of the following: the SSO's own non-interactive credentials
> (Authentik app passwords or service-account tokens, Authelia
> one-factor or basic rules for a specific path), a bypass rule keyed on
> **source network** (your LAN or the script host) and not on a header,
> or run the script on the app's own machine against a loopback
> address. For the process twin that is `http://localhost:3000`
> (loopback is always admitted). Under the bundled compose the app port
> is unpublished, so use the loopback-bound proxy
> (`http://localhost:8080`, no SSO in the default setup), or
> `docker compose exec app` for one-off calls.

### Forwarded headers and the auth server

The auth server decides from the `X-Forwarded-*` (or `X-Original-*`)
headers the proxy sends it, and the Authentik outpost even picks *which
application* to check by `X-Forwarded-Host`. If a client can set those
headers, it can name another application it is allowed into (an
Authentik app with unauthenticated paths, one the attacker has an
account for, an Authelia `bypass` domain), the auth server says yes, and
the request reaches fmd-web unauthenticated. So every recipe below sets
these headers **from the real request** and never passes a client's:

- **Caddy**: `header_up X-Forwarded-Host {hostport}`, `-Proto {scheme}`,
  `-For {remote_host}`, `X-Original-URL`, `X-Original-Method` and
  `X-Real-IP` in every `forward_auth`, with the client's `Forwarded`,
  `X-Forwarded-Prefix` and `X-Original-URI` dropped; the first three
  also on the proxied `/outpost.goauthentik.io/*` and `/oauth2/*` paths.
  `forward_auth` itself sets `X-Forwarded-Method` and `-Uri`. **Do not add `trusted_proxies private_ranges`** (Authentik's
  Caddy example has it, and fmd-web 0.5.0 and 0.6.0 shipped it): it
  makes every LAN client, and under Docker's userland proxy every
  client, a "trusted proxy" whose headers Caddy passes on. A global
  `servers { trusted_proxies … }` has the same effect without the
  explicit `header_up` lines.
- **Traefik**: `trustForwardHeader: false` on the `forwardAuth`
  middleware (Traefik then sets the headers from the request). With
  `true`, any address in the entrypoint's `forwardedHeaders.trustedIPs`
  (or `insecure: true`) can send its own.
- **nginx**: `auth_request` passes every client header to the auth
  server; the auth location must `proxy_set_header` each forwarded
  header itself, and build the host from **`$host`, never
  `$http_host`**. With an absolute-form request line
  (`GET http://fmd.example.com/… HTTP/1.1`) nginx picks the server block
  by the request-line host, while `$http_host` is the client's raw
  `Host` header, which can name another application. `$host` has no
  port: use `$host:$server_port` only when nginx itself listens on the
  public non-default port. Behind a TLS edge on another port, use plain
  `$host` (or `$host:<the edge's port>`): `$server_port` is nginx's own
  listen port, not the one the browser sees.

**A proxy or CDN in front of this one** (it terminates TLS and forwards
to Caddy): keep the `X-Forwarded-Host` line, and trust only that edge's
exact address, never a range your clients are in: in Caddy's global
options `servers { trusted_proxies static 203.0.113.7 }`, then change
the snippet's `X-Forwarded-Proto` line to `header_up X-Forwarded-Proto
https` (and `X-Forwarded-For` to `{client_ip}`) if the auth server must
see the edge's scheme and client address. **Warning:** every address on
that list can choose the host and scheme the auth server checks; a
shared or LAN-wide entry reopens the bypass.

### Authelia

*Untested against a live Authelia.* Add Authelia to the compose file.
Its own configuration (`configuration.yml`, users, session domain) is
covered in the Authelia docs. Then use `FMD_AUTH=authelia`, or:

```caddyfile
fmd.example.com {
	route {
		forward_auth authelia:9091 {
			uri /api/authz/forward-auth
			copy_headers Remote-User Remote-Groups Remote-Email Remote-Name
			# forwarded headers from the real request, never from the client
			header_up X-Forwarded-Host {hostport}
			header_up X-Forwarded-Proto {scheme}
			header_up X-Forwarded-For {remote_host}
			header_up X-Original-URL {scheme}://{hostport}{uri}
			header_up X-Original-Method {method}
			header_up X-Real-IP {remote_host}
			header_up -Forwarded
			header_up -X-Forwarded-Prefix
			header_up -X-Original-URI
		}
		reverse_proxy app:3000
	}
}
```

Traefik middleware (untested):

```yaml
http:
  middlewares:
    authelia:
      forwardAuth:
        address: "http://authelia:9091/api/authz/forward-auth"
        trustForwardHeader: false  # never true: see "Forwarded headers" above
        authResponseHeaders: [Remote-User, Remote-Groups, Remote-Email, Remote-Name]
  routers:
    fmd-web:
      middlewares: [authelia]
```

nginx (`auth_request`, untested):

```nginx
location /internal/authelia/authz {
  internal;
  proxy_pass http://authelia:9091/api/authz/auth-request;
  proxy_set_header X-Original-Method $request_method;
  proxy_set_header X-Original-URL $scheme://$host$request_uri;
  # overwrite what the client sent (auth_request passes its headers on);
  # $host, never $http_host: see "Forwarded headers" above
  proxy_set_header X-Forwarded-Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-Uri $request_uri;
  proxy_set_header X-Forwarded-Method $request_method;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header Forwarded "";
  proxy_set_header X-Forwarded-Prefix "";
  proxy_set_header X-Original-URI "";
  proxy_set_header Content-Length "";
  proxy_pass_request_body off;
}
location / {
  auth_request /internal/authelia/authz;
  auth_request_set $redirection_url $upstream_http_location;
  error_page 401 =302 $redirection_url;
  # … the proxy_pass block from the nginx section above …
}
```

### Authentik (embedded outpost)

*Untested against a live Authentik.* Create a Proxy Provider in
*Forward auth (single application)* mode for `https://fmd.example.com`
and add it to the embedded outpost. Then use `FMD_AUTH=authentik`, or
the snippet below. It follows
[Authentik's Caddy docs](https://docs.goauthentik.io/add-secure-apps/providers/proxy/server_caddy/)
except for their `trusted_proxies private_ranges` line, which lets a
LAN client pick the application (see "Forwarded headers" above).
The `route` block matters: Caddy otherwise orders `forward_auth` before
`reverse_proxy`, so the outpost's own `/outpost.goauthentik.io/*` path
(the login callback) would itself be sent through forward auth. This
was reproduced with a stub outpost (401 on the callback without
`route`).

```caddyfile
fmd.example.com {
	# directive execution order is only as stated if enclosed with route.
	route {
		# always forward outpost path to actual outpost
		reverse_proxy /outpost.goauthentik.io/* http://authentik-server:9000 {
			header_up X-Forwarded-Host {hostport}
			header_up X-Forwarded-Proto {scheme}
			header_up X-Forwarded-For {remote_host}
		}

		# forward authentication to outpost
		forward_auth http://authentik-server:9000 {
			uri /outpost.goauthentik.io/auth/caddy
			# capitalization of the headers is important, otherwise they will be empty
			copy_headers X-Authentik-Username X-Authentik-Groups X-Authentik-Entitlements X-Authentik-Email X-Authentik-Name X-Authentik-Uid X-Authentik-Jwt X-Authentik-Meta-Jwks X-Authentik-Meta-Outpost X-Authentik-Meta-Provider X-Authentik-Meta-App X-Authentik-Meta-Version
			# NOT `trusted_proxies private_ranges` (Authentik's example):
			# the outpost picks the application by X-Forwarded-Host, so a
			# LAN client could name another app. Set it from the request.
			header_up X-Forwarded-Host {hostport}
			header_up X-Forwarded-Proto {scheme}
			header_up X-Forwarded-For {remote_host}
			header_up X-Original-URL {scheme}://{hostport}{uri}
			header_up X-Original-Method {method}
			header_up X-Real-IP {remote_host}
			header_up -Forwarded
			header_up -X-Forwarded-Prefix
			header_up -X-Original-URI
		}

		reverse_proxy app:3000
	}
}
```

Traefik (untested): a `forwardAuth` middleware with
`address: http://authentik-server:9000/outpost.goauthentik.io/auth/traefik`
and `trustForwardHeader: false` (Authentik's example says `true`; see
"Forwarded headers" above). nginx (untested): Authentik's nginx snippet,
with the forwarded headers overwritten in the outpost location, because
`auth_request` passes the client's `X-Forwarded-Host` on and the outpost
picks the application by it:

```nginx
location /outpost.goauthentik.io {
  proxy_pass http://authentik-server:9000/outpost.goauthentik.io;
  proxy_set_header Host $host;
  # $host, never $http_host: see "Forwarded headers" above
  proxy_set_header X-Original-URL $scheme://$host$request_uri;
  proxy_set_header X-Forwarded-Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-Uri $request_uri;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header Forwarded "";
  proxy_set_header X-Forwarded-Prefix "";
  proxy_set_header X-Original-URI "";
  add_header Set-Cookie $auth_cookie;
  auth_request_set $auth_cookie $upstream_http_set_cookie;
  proxy_pass_request_body off;
  proxy_set_header Content-Length "";
}
location @goauthentik_proxy_signin {
  internal;
  add_header Set-Cookie $auth_cookie;
  return 302 /outpost.goauthentik.io/start?rd=$scheme://$host$request_uri;
}
location / {
  auth_request /outpost.goauthentik.io/auth/nginx;
  error_page 401 = @goauthentik_proxy_signin;
  auth_request_set $auth_cookie $upstream_http_set_cookie;
  add_header Set-Cookie $auth_cookie;
  # … the proxy_pass block from the nginx section above …
}
```

### PocketID (OIDC, through oauth2-proxy)

*Untested against a live PocketID or oauth2-proxy.* PocketID is an OIDC provider (passkeys), not a forward-auth server, so
put [oauth2-proxy](https://oauth2-proxy.github.io/oauth2-proxy/) between
the proxy and PocketID. Create an OIDC client in PocketID with the
callback `https://fmd.example.com/oauth2/callback`, then run
oauth2-proxy with:

```sh
OAUTH2_PROXY_PROVIDER=oidc
OAUTH2_PROXY_OIDC_ISSUER_URL=https://id.example.com
OAUTH2_PROXY_CLIENT_ID=…  OAUTH2_PROXY_CLIENT_SECRET=…
OAUTH2_PROXY_COOKIE_SECRET=<32 random bytes, base64>
OAUTH2_PROXY_EMAIL_DOMAINS=*
OAUTH2_PROXY_REVERSE_PROXY=true
OAUTH2_PROXY_HTTP_ADDRESS=0.0.0.0:4180
OAUTH2_PROXY_REDIRECT_URL=https://fmd.example.com/oauth2/callback
OAUTH2_PROXY_SET_XAUTHREQUEST=true
# Back to the page you asked for after login: the sign-in redirect carries
# an absolute rd=https://fmd.example.com/…, which oauth2-proxy follows only
# for a whitelisted domain (append :<port> for a non-default port).
OAUTH2_PROXY_WHITELIST_DOMAINS=fmd.example.com
```

Then use `FMD_AUTH=oauth2-proxy`, or:

```caddyfile
fmd.example.com {
	route {
		handle /oauth2/* {
			reverse_proxy oauth2-proxy:4180 {
				header_up X-Forwarded-Host {hostport}
				header_up X-Forwarded-Proto {scheme}
				header_up X-Forwarded-For {remote_host}
			}
		}
		forward_auth oauth2-proxy:4180 {
			uri /oauth2/auth
			copy_headers X-Auth-Request-User X-Auth-Request-Email
			# forwarded headers from the real request, never from the client
			header_up X-Forwarded-Host {hostport}
			header_up X-Forwarded-Proto {scheme}
			header_up X-Forwarded-For {remote_host}
			header_up X-Original-URL {scheme}://{hostport}{uri}
			header_up X-Original-Method {method}
			header_up X-Real-IP {remote_host}
			header_up -Forwarded
			header_up -X-Forwarded-Prefix
			header_up -X-Original-URI
			@unauthorized status 401
			handle_response @unauthorized {
				redir * /oauth2/sign_in?rd={scheme}://{hostport}{uri}
			}
		}
		reverse_proxy app:3000
	}
}
```

Traefik and nginx (untested) use oauth2-proxy the same way: a `forwardAuth` or
`auth_request` against `http://oauth2-proxy:4180/oauth2/auth`, with
`/oauth2/*` routed to oauth2-proxy, `trustForwardHeader: false`, and in
nginx the forwarded headers overwritten as in the Authelia location.

## Threat model (what the guard stops, and what it does not)

| # | Threat | Mitigation | Tested in |
|---|---|---|---|
| T1 | **Direct exposure.** Anyone on the LAN reaching the app port, or an exposed proxy without SSO, has full control (settings, token, downloads). | Peer admission: loopback + `FMD_TRUSTED_PROXIES` only. Compose does not publish the app port, and publishes the proxy on 127.0.0.1 only. LAN exposure goes through `compose.public.yml`, which requires SSO. | `server/test/api/network-guard.test.ts` (T1, real sockets); `server/test/docker/reverse-proxy-deployment.test.ts`; `scripts/compose-check.sh` |
| T2 | **Cross-site writes.** A page you visit POSTs `text/plain` or `multipart/form-data` ("simple" requests that need no CORS preflight). This could rotate the token or import an FMD2 settings file that sets the global egress proxy. | The Origin check on every state-changing method, regardless of content type, including the `Sec-Fetch-Site` fallback. | same file (T2) |
| T3 | **DNS rebinding.** A page rebinds its own domain to the app or proxy address and becomes "same-origin", so it can read `/api/settings/api-token`. | Host validation: `FMD_PUBLIC_ORIGIN` pins the host and is **required** with any trusted proxy (boot refusal otherwise); loopback clients must use loopback names; the raw `Host` is checked even when `X-Forwarded-Host` is honoured; the proxy configs route by hostname. | same file (T3 + finding-2 regression), `server/test/runtime/network-guard-boot.test.ts` |
| T4 | **Cross-site WebSocket hijacking.** A page opens `/ws` and reads job titles, URLs and library paths. | The Origin check on every upgrade. Refusal is 403 before the handshake. | same file (T4, real sockets) |
| T5 | **Clickjacking.** Settings → Regenerate or delete is framed and click-baited. | `frame-ancestors 'none'` + `X-Frame-Options: DENY` on every response. | same file (T5) |
| T6 | **Spoofed `X-Forwarded-*`.** A client claims a different host to pass the Host check. | Forwarded headers are honoured only from `FMD_TRUSTED_PROXIES`, never from a loopback or direct peer that is not listed. | same file (T6) |
| T7 | **Secret disclosure.** `GET /api/settings` returned the proxy password and webhook secret in clear text. | Write-only fields (`passSet` / `secretSet`). An omitted value on PUT keeps the stored one, except that a stored proxy password never follows a new host or user and a webhook secret never follows a new URL. | `server/test/api/settings-secrets.test.ts` |

What the guard does **not** do:

- **Authenticate people.** Anyone who passes the proxy is the operator
  (R2: single user). Use SSO if the proxy is reachable by anyone else.
- **Protect a misconfigured trusted list.** A trusted CIDR that contains
  untrusted hosts makes those hosts "proxies". List the proxy's own
  address or name.
- **Stop a malicious page on the app's own origin**, or other software
  on the same loopback that you chose to trust.
- **Hide the webhook URL.** `webhook.url` is still returned, and some
  receivers (Discord, Slack) embed a token in it. Treat such a URL as
  visible to anyone who passes the proxy.
