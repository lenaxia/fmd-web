# A real FMD2 export (test fixture)

`userdata/` is an FMD2 `userdata` folder written by FMD2's own code, not
by hand. `server/test/import/fmd2-real-export.test.ts` imports it.

| File | Written by |
|---|---|
| `favorites.db` | `FavoritesDB.pas` + `SQLiteData.pas`, through `TFavoriteContainer.DBInsert`'s call (`uFavoritesManager.pas:234-251`). The chapter list is `ChapterLinks.Text` (`frmMain.pas:2829-2836`). |
| `downloadedchapters.db` | `DownloadedChaptersDB.pas` (the `Chapters[module, link] :=` setter with its `MergeCaseInsensitive` merge, `frmMain.pas:2782`). |
| `downloads.db` | `DownloadsDB.pas`: `Add` then `Update` to finished (`uDownloadsManager.pas:1445-1490`). |
| `settings.json` | FPC's `TJSONIniFile` (the class FMD2 uses, `FMDOptions.pas:242`), with the `Write*` calls of `TMainForm.SaveOptions` (`frmMain.pas:5981-6164`) in order. |
| `modules.json` | FPC's `TJSONStreamer` with the body of `TWebsiteModules.SaveToFile` (`WebsiteModules.pas:635-691`). |

The four FMD2 units are compiled **unchanged** from the pinned source. The
build copies them and prints their sha256:

```
2f0bcc85ded1a45e61af7a81bc41ac975c1bead05989cc3d90fc8f62589f6868  SQLiteData.pas
57714e98d1587124ad779adeb4a39a4e8497ae23dbf1c586bddfd9ea9829694c  FavoritesDB.pas
7f98de371e0aac756392a9be4b0db6965ff8eca825c4df0d5e604c321061ea4b  DownloadsDB.pas
98a1b73c7dfa4af53c552719d0b1544aec2738e878ad58dc09274e81a3b5a4bb  DownloadedChaptersDB.pas
```

The shims in `generator/shims/` stand in for the parts that pull in the LCL or Synapse:

- `uBaseUnit.pas` holds `EncryptString`, `DecryptString` and
  `MergeCaseInsensitive`, copied verbatim (`uBaseUnit.pas:1438-1472`,
  `:1557-1589`).
- `WebsiteModulesData.pas` holds the published settings and account
  classes, copied verbatim except that the connection-queue side effects
  of two setters are dropped.
- `LazFileUtils` and `MultiLog` are stubs. FMD2's units name them but
  call nothing from them, apart from `Logger.SendCallStack` on an error.

Secrets are sealed by the real DCPcrypt, the package FMD2 builds with
(https://github.com/NDXDeveloper/dcpcrypt-lazarus, built at
`52e4977da7c0bb643ac995f8336bee8cb80fd48b`).

## Rebuild

```
DCPCRYPT_SRC=<dcpcrypt-lazarus checkout> FMD2_SRC=<FMD2 checkout> \
  bash generator/build.sh userdata https://scripted.example 77777777777777777777777777777777
```

The arguments are the site base URL and the module id. The output is
deterministic: the build prints the sha256 of every file, and the test
pins them.

The build used FPC 3.2.2 on aarch64-linux and the system libsqlite3
3.40.1. `build.sh` links empty `__libc_csu_*` stand-ins, because FPC
3.2.2's `cprt0.o` predates glibc 2.34.

## How it differs from a Windows install

- **Line breaks.** FMD2 runs on Windows, so `TStrings.Text` writes CRLF.
  The generator sets `DefaultTextLineBreakStyle := tlbsCRLF`, and the
  chapter lists use CRLF exactly as on Windows. Only the indentation
  whitespace of the JSON files uses LF.
- **SQLite page bytes** depend on the libsqlite3 version. The schema and
  the row values are FMD2's.
- **Timestamps** are fixed, so the output is reproducible. FMD2 writes
  `Now` in local time with no zone.
- **Omitted settings.** `settings.json` leaves out the colour section
  (`frmCustomColor.SaveToIniFile`) and the drop-target window section.
  Both are UI-only.
- **Empty module parts.** `modules.json` has no `Options` block (the
  fixture modules have no options) and empty persistent-cookie arrays.
