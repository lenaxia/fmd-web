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
| `FMD_PUBLIC_ORIGIN` | *(empty: derived)* | The URL people type, e.g. `https://fmd.example.com`. Takes a comma-separated list if you serve several names. **Recommended.** When it is set, only that host is served, and a request whose raw `Host` is neither that host nor a loopback name is refused. That stops a DNS-rebinding page even if it adds its own `X-Forwarded-Host`. When it is empty, the host forwarded by the trusted proxy is accepted as-is, so rebinding protection then depends on the proxy routing by hostname (every config below does). |
| `FMD_ALLOW_DIRECT` | `0` | `1` admits **any** peer. It is for throwaway tests only, and the boot log prints a WARNING banner. Host and Origin checks still apply, and `X-Forwarded-*` from a non-trusted peer is still ignored. |

A malformed value stops the boot with `FATAL: FMD_TRUSTED_PROXIES: …`.
The app never silently widens who can reach it.

The boot log prints the posture it is running with:

```
fmd: network guard: trusted proxies: proxy; public origin: https://fmd.example.com; direct access: refused
```

## Option 1 — the bundled compose (Caddy, automatic TLS)

`docker/compose.yml` ships a `proxy` service (Caddy, digest-pinned) in
front of `app`. The app's port is **not published**: it is reachable only
on the compose network, and the app trusts the proxy by its service name
(`FMD_TRUSTED_PROXIES=proxy`).

```sh
# public DNS name → Caddy obtains and renews a certificate automatically
FMD_SITE_ADDRESS=fmd.example.com FMD_PUBLIC_ORIGIN=https://fmd.example.com \
  docker compose -f docker/compose.yml up -d

# LAN-only, plain HTTP on a local name
FMD_SITE_ADDRESS=http://fmd.lan FMD_PUBLIC_ORIGIN=http://fmd.lan \
  docker compose -f docker/compose.yml up -d

# defaults: http://localhost on the Docker host only
docker compose -f docker/compose.yml up -d
```

| Variable | Default | Meaning |
|---|---|---|
| `FMD_SITE_ADDRESS` | `http://localhost` | The Caddy site address. A bare DNS name gets automatic HTTPS; `http://name` serves plain HTTP. Caddy serves **only** this host. |
| `FMD_HTTP_PORT` / `FMD_HTTPS_PORT` | `80` / `443` | Host ports the proxy publishes. |
| `FMD_PUBLIC_ORIGIN` | *(empty)* | Passed to the app. Set it to the same URL as the site address. |

The proxy configuration is [`docker/Caddyfile`](../docker/Caddyfile).
Edit it to enable SSO; it already contains commented `forward_auth`
blocks for Authelia, Authentik and PocketID.

The same setup with plain `docker run` (no compose):

```sh
docker network create fmd-web
docker run -d --name fmd-web --network fmd-web --init \
  -v fmd-web-data:/app/data --restart unless-stopped \
  -e FMD_HTTP_ALLOW_HOSTS='*' -e FMD_TRUSTED_PROXIES=fmd-web-proxy \
  -e FMD_PUBLIC_ORIGIN=https://fmd.example.com \
  ghcr.io/lenaxia/fmd-web:latest
docker run -d --name fmd-web-proxy --network fmd-web --restart unless-stopped \
  -p 80:80 -p 443:443 -v fmd-web-caddy:/data \
  caddy:2.11.9-alpine caddy reverse-proxy --from fmd.example.com --to fmd-web:3000
```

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
     usually `172.17.0.1`).
   - No container (process twin): bind is all interfaces, but only
     loopback and the trusted list are admitted. Use
     `FMD_TRUSTED_PROXIES=127.0.0.1` when the proxy runs on the same
     machine.
2. Set `FMD_PUBLIC_ORIGIN` to the URL users type. This is **mandatory**
   when the trusted address is shared with other local software (a
   loopback or a host-gateway address). Without it, a page that rebinds
   its domain to that address could pick its own `X-Forwarded-Host`.
3. Make the proxy pass the original `Host` (or `X-Forwarded-Host`) and
   support WebSocket upgrades on `/ws`. Caddy and Traefik do both by
   default. nginx needs the headers shown below.
4. Allow uploads up to 100 MB (FMD2 import) and long-lived connections
   (`/ws`, the blocking `POST /api/sync/modules`).

The configurations below were tested live against a running fmd-web
(2026-12-28: Caddy 2.11.9, Traefik 3.6.7, nginx 1.22.1). The test
checked a same-origin read and write (200), a cross-site `text/plain`
write (403), a foreign Host (refused by the proxy or the app), a foreign
Host with a spoofed `X-Forwarded-Host` (refused), a same-origin
WebSocket (101) and a cross-origin WebSocket (403). The upstream
address in each config is `app:3000`; replace it with yours.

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
    proxy_set_header X-Forwarded-Host $http_host;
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
> or run the script on the app's host against `http://localhost:3000`
> (loopback is always admitted).

### Authelia

Add Authelia to the compose file (see the Authelia docs for its own
configuration: `configuration.yml`, users, session domain), then enable
the block in `docker/Caddyfile`:

```caddyfile
fmd.example.com {
	forward_auth authelia:9091 {
		uri /api/authz/forward-auth
		copy_headers Remote-User Remote-Groups Remote-Email Remote-Name
	}
	reverse_proxy app:3000
}
```

Traefik middleware:

```yaml
http:
  middlewares:
    authelia:
      forwardAuth:
        address: "http://authelia:9091/api/authz/forward-auth"
        trustForwardHeader: true
        authResponseHeaders: [Remote-User, Remote-Groups, Remote-Email, Remote-Name]
  routers:
    fmd-web:
      middlewares: [authelia]
```

nginx (`auth_request`):

```nginx
location /internal/authelia/authz {
  internal;
  proxy_pass http://authelia:9091/api/authz/auth-request;
  proxy_set_header X-Original-Method $request_method;
  proxy_set_header X-Original-URL $scheme://$http_host$request_uri;
  proxy_set_header X-Forwarded-For $remote_addr;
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

Create a Proxy Provider in *Forward auth (single application)* mode for
`https://fmd.example.com` and add it to the embedded outpost. Then:

```caddyfile
fmd.example.com {
	reverse_proxy /outpost.goauthentik.io/* authentik-server:9000
	forward_auth authentik-server:9000 {
		uri /outpost.goauthentik.io/auth/caddy
		copy_headers X-Authentik-Username X-Authentik-Groups X-Authentik-Email X-Authentik-Name X-Authentik-Uid
		trusted_proxies private_ranges
	}
	reverse_proxy app:3000
}
```

Traefik: a `forwardAuth` middleware with
`address: http://authentik-server:9000/outpost.goauthentik.io/auth/traefik`
and `trustForwardHeader: true`. nginx: `auth_request` against
`/outpost.goauthentik.io/auth/nginx` (Authentik's nginx snippet).

### PocketID (OIDC, through oauth2-proxy)

PocketID is an OIDC provider (passkeys), not a forward-auth server, so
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
```

```caddyfile
fmd.example.com {
	handle /oauth2/* {
		reverse_proxy oauth2-proxy:4180
	}
	handle {
		forward_auth oauth2-proxy:4180 {
			uri /oauth2/auth
			copy_headers X-Auth-Request-User X-Auth-Request-Email
			@unauthorized status 401
			handle_response @unauthorized {
				redir * /oauth2/sign_in?rd={scheme}://{host}{uri}
			}
		}
		reverse_proxy app:3000
	}
}
```

Traefik and nginx use oauth2-proxy the same way: a `forwardAuth` or
`auth_request` against `http://oauth2-proxy:4180/oauth2/auth`, with
`/oauth2/*` routed to oauth2-proxy.

## Threat model (what the guard stops, and what it does not)

| # | Threat | Mitigation | Tested in |
|---|---|---|---|
| T1 | **Direct exposure.** Anyone on the LAN reaching the app port has full control (settings, token, downloads). | Peer admission: loopback + `FMD_TRUSTED_PROXIES` only. Compose does not publish the app port. | `server/test/api/network-guard.test.ts` (T1, real sockets) |
| T2 | **Cross-site writes.** A page you visit POSTs `text/plain` or `multipart/form-data` ("simple" requests that need no CORS preflight). This could rotate the token or import an FMD2 settings file that sets the global egress proxy. | The Origin check on every state-changing method, regardless of content type, including the `Sec-Fetch-Site` fallback. | same file (T2) |
| T3 | **DNS rebinding.** A page rebinds its own domain to the app or proxy address and becomes "same-origin", so it can read `/api/settings/api-token`. | Host validation: `FMD_PUBLIC_ORIGIN` pins the host; loopback clients must use loopback names; the raw `Host` is checked even when `X-Forwarded-Host` is honoured; the proxy configs route by hostname. | same file (T3) |
| T4 | **Cross-site WebSocket hijacking.** A page opens `/ws` and reads job titles, URLs and library paths. | The Origin check on every upgrade. Refusal is 403 before the handshake. | same file (T4, real sockets) |
| T5 | **Clickjacking.** Settings → Regenerate or delete is framed and click-baited. | `frame-ancestors 'none'` + `X-Frame-Options: DENY` on every response. | same file (T5) |
| T6 | **Spoofed `X-Forwarded-*`.** A client claims a different host to pass the Host check. | Forwarded headers are honoured only from `FMD_TRUSTED_PROXIES`, never from a loopback or direct peer that is not listed. | same file (T6) |
| T7 | **Secret disclosure.** `GET /api/settings` returned the proxy password and webhook secret in clear text. | Write-only fields (`passSet` / `secretSet`). An omitted value on PUT keeps the stored one. A stored proxy password is not carried over to a different proxy host or user. | `server/test/api/settings-secrets.test.ts` |

What the guard does **not** do:

- **Authenticate people.** Anyone who passes the proxy is the operator
  (R2: single user). Use SSO if the proxy is reachable by anyone else.
- **Protect a misconfigured trusted list.** A trusted CIDR that contains
  untrusted hosts makes those hosts "proxies". List the proxy's own
  address or name.
- **Stop a malicious page on the app's own origin**, or other software
  on the same loopback that you chose to trust.
