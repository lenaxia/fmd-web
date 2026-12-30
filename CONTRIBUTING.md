# Contributing

## Changelog entries: one fragment per change

Do not edit `CHANGELOG.md` in a feature or fix PR. Add one file instead:

```
changes/unreleased/<story-or-pr-slug>.md
```

```markdown
---
type: fixed
---
**Short title (story 61, `tsk-…`)** — what changed, in words a user of
the app understands.
```

- `type` is one of `added`, `changed`, `fixed`, `security`,
  `known-issue`. No other front-matter key is accepted.
- The text becomes one list item in the release section. Write it as
  plain text, without the leading `- `. To add several list items, start
  every item with `- `; that text is then used as written.
- The file name is lower-case `a-z 0-9 . _ -` and ends in `.md`. The
  story slug (`changelog-fragments.md`) or the PR slug keeps names unique.
  Entries in one group are sorted by file name.
- A follow-up PR for the same story edits that story's fragment.
- A change that users never see (docs, tests, CI, tooling) needs no
  fragment. Add the label `changelog: none` to the PR, or put a line
  `changelog: none` in the PR description.
- To check your fragment locally, run `npm run changelog:assemble -- --check`.

The `changelog` workflow (`.github/workflows/changelog.yml`,
`scripts/changelog/gate.ts`) enforces these rules on every PR:

- A PR that changes product code needs a fragment. Product code is
  `server/src`, `server/tools`, `web/src`, `web/public`,
  `web/index.html`, `web/vite.config.ts`, `contract/` (not its tests),
  `corpus/harvester`, `corpus/runner`, `docker/`, and any
  `package.json` or `package-lock.json`.
- `CHANGELOG.md` and the root `package.json` `version` change only in
  two kinds of PR: release prep (`changelog:assemble --version`) and,
  while a release candidate is out, rc assembly
  (`changelog:assemble --into`). The gate re-runs the assembler and
  requires an exact match. The `changelog: none` opt-out lifts neither
  rule.
- `main` is not branch-protected. The orchestrator merges only green PRs
  (`docs/runbook.md`, "Merge gate").

Only release prep and rc assembly turn fragments into `CHANGELOG.md`
text. The steps are in `docs/runbook.md` ("Release prep", "Release
candidates").
