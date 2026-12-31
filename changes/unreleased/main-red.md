---
type: fixed
---
**`ws` 8.23.4: two denial-of-service advisories closed, and a flaky
Settings accessibility check made deterministic.** The server's WebSocket
library moves from 8.23.0 to 8.23.4, which fixes GHSA-rx28-c24h-x234
(memory exhaustion through retained buffers) and GHSA-w7p6-25gg-jppr (an
uncaught TypeError while parsing frames). Both are rated high and reach
every `/ws` connection. The same version also covers the copy jsdom uses
in the web tests. The moderate `glob`/`minimatch` advisories remain:
they come in through `archiver` (glob 10), and no patched glob 10
exists. Separately, the mobile/a11y axe check on the Import-from-FMD2
preview failed once on CI because axe ran while the `?section=import`
deep link was still smooth-scrolling (about 2,800 px). In that frame axe
reported the Output "replacement character" field (`#output-unicode-char`)
as partly hidden under the sticky section bar. The field itself is
64×36 px on desktop and 64×44 px on phones, and nothing changed in the app.
Every axe run in that spec now waits until the page stops scrolling. A new
check confirms the wait really outlasts the deep-link scroll. It fails if
the check goes back to a fixed 300 ms wait. Another new check measures
every text field, number box and select in Settings: each must be at
least 24 px at 1280 px and 44 px tall on phones, in both themes.
