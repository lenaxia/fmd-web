---
type: fixed
---
- **v0.7.0 audit P3s (story 63)** — A chapter in the downloaded list that
  this server never stored a file for (FMD2 history import, a transfer, a
  queued chapter) no longer reads as a red `missing` on the manga page: it
  keeps the downloaded row and reads **no file recorded** (FMD2 marks it
  downloaded from the list alone), and `GET /api/library/title-files` gives
  it the new state `ledger_only`; `missing` now only means a stored file is
  gone. The manga page's error state has its h1 and tab title. A download
  started from the manga page after a site transfer goes into the series'
  existing folder instead of a new `<title> [<site id>]` one. A series that
  0.7.0 already split keeps both folders, and new downloads go to the
  original folder; no file is moved. To merge them, move the files into the
  original folder and run Rescan, which now re-links a file moved between
  two folders of the same series. Where both folders hold a file with the
  same name, the other site's leftover entry is deleted by hand (runbook
  § "Library: a series split into two folders"). docs/API.md
  now covers `lastCheckFailure`, `options[].caption`, pre-dedup facet
  counts and foreign-host chapter links, and the webhook route says
  proxy-failed deliveries are parked.
