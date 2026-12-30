---
type: fixed
---
**The weekly site-liveness run finishes (story 70,
`tsk-arctic-wagon-seizes`)** — every scheduled run had failed. The early
ones never got past the build. The latest (2026-12-28) died after 73 min
with `JavaScript heap out of memory` (exit 134): MangaDex's directory
listing ignores the page index and walks the whole catalog, and the
harness ran it on its own main thread, where nothing could stop it. Each
site's directory sample now runs in its own process, capped at 120 s and
a 1 GB heap, so a hung or runaway module is that site's `skipped` week
with the reason. Each site gets at most 10 min of series attempts, no new
site starts after 240 min, and the state files are written after every
site, so a run that ends early still keeps what it checked. The harness
and the listing child now also set the V8 wasm flag from story 40, which
they never loaded. The workflow uploads the report (and a node report on
a fatal V8 error) on every run, and commits the state back only on
`main`. See docs/runbook.md "Weekly site-liveness run".
