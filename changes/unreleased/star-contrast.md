---
type: fixed
---
**The "preferred site" star is visible in the light theme (story 67,
`tsk-fierce-border-verifies`)** — the filled star that marks a
preferred site in the site picker and the first-run site list was
amber-500 and measured 2.05:1 on the light page (1.88:1 on a hovered
row), below the 3:1 that WCAG 1.4.11 asks of a state indicator. It now
uses a new `--preferred` theme token: a darker amber in the light
theme (4.42:1 or more, hovered included) and the same amber as before
in the dark theme (7.79:1 or more). The token-contrast test now checks
state icons at 3:1 on every surface in both themes, and the
mobile/a11y fixtures measure the pressed star in the browser, at rest
and hovered, at 390, 360 and 1280 px. Also from the v0.7.0 reviews:
the README and `docker/compose.yml` image pins name `v0.7.0`; the
REVERSE-PROXY nginx note says when `$host:$server_port` is right and
when it is not (behind a TLS edge on another port); and the SSO recipe
test rejects `$http_host` anywhere in the SSO nginx blocks, sign-in
redirects included. Found by the v0.7.0 pre-tag audit (GAP 11 and
GAP 8) and the PR #48 review.
