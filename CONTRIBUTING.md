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
- Only a release-prep PR may change `CHANGELOG.md`. A release-prep PR
  is one that changes the root `package.json` `version`. The
  `changelog: none` opt-out does not lift this rule.

Only release prep turns fragments into a `CHANGELOG.md` section (see
`docs/runbook.md`, "Release (tag push)").
