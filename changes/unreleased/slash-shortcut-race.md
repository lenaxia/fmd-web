---
type: fixed
---
**The '/' search shortcut is no longer lost while the page starts (story
74, `tsk-mild-rift-hauls`)** — the '/' and Cmd/Ctrl+K listener was attached
in a React effect that runs only after the app's first render, so a key
pressed as soon as the page loaded could be dropped and the page stayed
where it was (seen once in about 60 CI runs as a failure of
`search-home.spec.ts`). The listener is now installed when the app's
script starts, before the first render: a '/' pressed at that point still
opens the search home with the input focused, and a Cmd/Ctrl+K is held
until the shell can open the palette. '/' typed inside a text field, and
'/' while the palette is open, are still left alone. The shell now sets
`data-app-ready` on `<html>` once it is mounted; the search-home e2e spec
waits for it instead of racing the first render, and a new stress test
presses '/' on 15 fresh page loads the moment the document is
interactive (it fails on the old code within 1–2 loads).
