---
type: fixed
---
- **Fixed: MangaPill covers load; focus and other P3 follow-ups (story 61,
  `tsk-basic-column-pricks`)** — `/api/cover` now also serves a cover url
  that the site's module itself returned, from any manga info read since
  the start or stored on a favorite. Before, it only fetched covers from
  the module's own domain and a short list of image CDNs, so MangaPill
  (covers on `cdn.readdetectiveconan.com`) showed "No cover" everywhere.
  The url must match exactly, apart from rotating `token`/`ttl` params;
  other urls on that host are still refused, so the proxy is still not
  open, and `FMD_HTTP_ALLOW_HOSTS` and the private-address guard still
  apply. FMD2 also loads whatever cover url the module returned
  (`uGetMangaInfosThread.pas:143-147`). Smaller fixes:
  - After **Add by URL → Preview**, focus moves to the preview's title,
    so Tab reaches Follow. A failed preview returns focus to the field.
    Before, focus fell to the page.
  - Leaving a favorite's inline Rename (Esc, Cancel or Save) puts focus
    back on its actions button.
  - The Attention nav badge is announced as "N need attention", because it
    counts failing favorite checks as well as failed downloads.
  - AVIF detection reads `ftyp` boxes with a size of 0 (to the end of the
    file) or 1 (64-bit size).
  - `package.json` `engines.node` is now `>=22.19.0`, the floor the
    runtime dependencies declare (undici 8 needs 22.19; it said `>=20.10`).
    The Docker image runs Node 24 and is not affected.
  - Docs: WebSocket frames may gain fields and new frame types, so clients
    ignore what they do not know (as the webhook payloads already said).
    The runbook's IPv6 sidecar firewall gets the host-resolver exception
    the IPv4 block has, and a note to list a GUA resolver inside `LAN6` in
    `DNS6`.
  - Tests: the forbidden-fill contrast scan also catches near-solid fills
    (`bg-success/90`) and CSS files. The HTTP drain tests no longer use
    wall-clock upper bounds. The runbook log-quote check reads every
    fragment.
