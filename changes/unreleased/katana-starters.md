---
type: fixed
---
**Upgraded data dirs get MangaKatana's working image server; anti-bot
blocked starter sites are reported, not warned (story 73,
`tsk-claret-toolbar-thirsts`)** — an upgraded data dir in which no
*Server preference* was ever saved (one that started on 0.5.x or
earlier, before the first-run seed existed) kept MangaKatana on the
module default Server 1, whose
image CDN answers 403, so every MangaKatana download failed until the
user changed it by hand. Its first boot on this version now stores
Server 2, the value a fresh install is seeded with, but only when no
value was ever saved for that option. A saved choice, Server 1 included,
is kept. The migration runs once per data dir (recorded in `app.db`
`modules.option-migrations`) and is logged. FMD2 has no such migration
because its modules.json saves every option, defaults included, so it
cannot tell a default from a choice. MangaKakalot and MangaNato chapter
pages answer a Cloudflare managed challenge to datacenter IPs. A plain
`curl` with a browser User-Agent from the same AWS address is challenged
the same way, and FMD2 stops at the same challenge unless FlareSolverr
is set up, so this is an environment limitation, not a product bug. It
is now listed as a known issue. The weekly site-liveness check counts a
site whose every attempt met an anti-bot challenge as **blocked**. A
blocked site shows in the report and the state file, is not a warning,
and never escalates to `failed`.
