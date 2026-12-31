---
type: fixed
---
**Post-1.0 sweep: the smaller findings of the 1.0 acceptance battery
(story 79, `tsk-hazel-shanty-speeds`).**
- A chapter that fails with no pages now says what the site answered.
  A removed chapter reads "the site answered HTTP 404 … the chapter may
  have been removed", and an anti-bot page reads "the site answered with
  an anti-bot challenge page (HTTP 403 …)". Before, both showed only
  "GetPageNumber produced no pages" (API-01, DSK-03).
- The API spec now lists the fields of a job's `payload` and `progress`,
  so scripts no longer have to cast `payload.chapterLink` (API-02). It
  also declares the FMD2 import routes' multipart upload (API-06), and
  it explains that `GET /api/jobs` lists only the newest attempt of each
  chapter (API NEW-V1).
- Transfer site: a second preview of the same target no longer throws
  away a valid mapping, and the target is no longer looked up twice. A
  successful transfer now shows a confirmation (desktop NEW-V1, DSK-09).
- The command palette ranks a followed series above a site whose name
  only contains the query (DSK-01).
- Library: a missing file links to its manga page, or to a search for
  the series. The rescan summary says "1 orphan" (DSK-02, DSK-13). The
  "no file recorded" hint lists a deleted file as one of its causes
  (DSK-07).
- Phones:
  - The manga page's Save-to row fits at 320 px (MA-04).
  - A long file name in Import list no longer makes the dialog scroll
    sideways.
  - The confirm dialogs keep their screen margin.
- Accessibility:
  - The download confirmation is announced from a live region that
    already exists, instead of one that is added with the text in it
    (MA-08).
  - The closed command palette no longer leaves its hidden title in the
    page (MA-10).
  - The Inbox and Attention empty states use an h2 (MA-11).
- Downloads no longer says "caught up after a connection gap" on a fresh
  page load (DSK-14, MA-13).
- Site options no longer show "item index" in their labels (DSK-05).
- Operators:
  - A data dir whose `app.db` is not a SQLite database stops with one
    FATAL line that names the file and the fix (OP-02).
  - Each favorites sweep logs a plain summary line (OP-05).
  - The MangaKatana migration line names "Server 2" (OP-06), and a fresh
    1.0 data dir records that migration on its first run (rc1 audit
    GAP 2).
  - The README and runbook say that a configured proxy resolves
    hostnames itself (OP-01).
  - The runbook shows how to back up and restore the compose named
    volume (OP NEW-V1).
  - The webhook docs say that a new `url` sent without a `secret` makes
    deliveries unsigned (API-04).
  - The API examples use the proxy URL (API-05).
