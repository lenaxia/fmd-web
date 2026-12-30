---
type: changed
---
**Changelog fragments: one file per change, assembled at release (story 60,
`tsk-wrinkled-beacon-snorts`)** — a change now adds its entry as
`changes/unreleased/<slug>.md` (front matter `type: added | changed | fixed
| security | known-issue`, then the text) instead of editing
`CHANGELOG.md`, so merging one PR no longer forces a CHANGELOG rebase and a
new CI run on every other open PR. Release prep runs `npm run
changelog:assemble -- --version X.Y.Z --date YYYY-MM-DD`, which moves the
fragments into a dated `## [X.Y.Z]` section grouped as Added, Changed,
Fixed, Security, Known issues, deletes them, and leaves `[Unreleased]`
empty. A second run changes nothing. The new `changelog` workflow fails a
PR that changes product code without a fragment (label or description
line `changelog: none` for docs/CI-only work) or that edits `CHANGELOG.md`
without bumping the `package.json` version. The GitHub Release body still
comes from the assembled section (`scripts/release/notes.ts`, unchanged).
See `CONTRIBUTING.md`.
