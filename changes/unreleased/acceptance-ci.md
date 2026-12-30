---
type: added
---
**1.0 acceptance workflow (story 65, `tsk-lunar-radar-drills`)** —
`.github/workflows/acceptance.yml` (manual, `workflow_dispatch` with an
image tag or `build`, amd64) runs the docker legs of the 1.0 acceptance
battery: the README quickstart (compose up, `/healthz` version, exposure
checks, restart), the public overlay with every `FMD_AUTH` value against
a local SSO stub (deny without a session, allow with one, no
client-chosen forwarded host), upgrades from the published releases with
seeded data, a volume backup restored into a new project, and a
45-minute hands-off soak on the offline mock site (no duplicate or
repeated downloads across restarts, every webhook signed). The bundled
Caddyfile now drops client-sent `Remote-*`, `X-Authentik-*` and
`X-Auth-Request-*` headers before the SSO snippet, and the oauth2-proxy
recipe sets `OAUTH2_PROXY_WHITELIST_DOMAINS` (users land back on the page
they asked for after login).
