{ Writes a REAL FMD2 userdata folder (story 57, tsk-misty-coach-rambles).

  Every byte of favorites.db / downloads.db / downloadedchapters.db comes
  from FMD2's own data-writer units, compiled unchanged from the pinned
  source (/workspace/FMD2/baseunits): SQLiteData.pas, FavoritesDB.pas,
  DownloadsDB.pas, DownloadedChaptersDB.pas, over FPC's sqlite3conn.
  settings.json is written by FPC's TJSONIniFile (the class FMD2 uses,
  FMDOptions.pas:242) with the Write* calls of TMainForm.SaveOptions
  (frmMain.pas:5981-6164) in order; modules.json by TJSONStreamer with
  the body of TWebsiteModules.SaveToFile (WebsiteModules.pas:635-691).
  Secrets are sealed by FMD2's EncryptString over the real DCPcrypt.

  The call sequences mirror the desktop app's own paths:
    favorites  TFavoriteManager.Add -> TFavoriteContainer.DBInsert
               (uFavoritesManager.pas:1213-1244, :234-251); the chapter
               list is mangaInfo.ChapterLinks.Text (frmMain.pas:2829-2836)
    ledger     DLManager.DownloadedChapters.Chapters[module, link] :=
               links.Text (frmMain.pas:2782)
    downloads  TTaskContainer.DBInsert then DBUpdate on finish
               (uDownloadsManager.pas:1445-1490)
  FMD2 is a Windows app: TStrings.Text joins with CRLF there, so the
  lists here use LineBreak := #13#10 explicitly.

  Usage: fmd2export <out-dir> <site-base-url> [module-id]
}
program fmd2export;

{$mode objfpc}{$H+}

uses
  cthreads, Classes, SysUtils, DateUtils, fpjson, fpjsonrtti, jsonini,
  SQLiteData, FavoritesDB, DownloadsDB, DownloadedChaptersDB, uBaseUnit,
  WebsiteModulesData;

const
  GONE_MODULE = 'ffffffffffffffffffffffffffffffff';
  STATUS_WAIT = 1;    // TDownloadStatusType ordinals (uDownloadsManager.pas:19-29)
  STATUS_FINISH = 4;

var
  OutDir, Base: String;
  E2E_MODULE: String = 'e2ee000000000000000000000000ca7a'; // the e2e fixture site's catalog id

function WinList(const Items: array of String): String;
var
  sl: TStringList;
  i: Integer;
begin
  sl := TStringList.Create;
  try
    sl.LineBreak := #13#10;
    for i := Low(Items) to High(Items) do
      sl.Add(Items[i]);
    Result := sl.Text;
  finally
    sl.Free;
  end;
end;

function Stamp(const Y, Mo, D, H, Mi, S, Ms: Word): TDateTime;
begin
  Result := EncodeDateTime(Y, Mo, D, H, Mi, S, Ms);
end;

procedure WriteFavorites;
var
  db: TFavoritesDB;

  procedure Add(const AOrder: Integer; const AEnabled: Boolean; const AModuleID, ALink, ATitle,
    AStatus, ACurrentChapter, ADownloadedChapterList, ASaveTo: String; const ADateAdded: TDateTime);
  begin
    // TFavoriteContainer.DBInsert: Fid := LowerCase(ModuleID + Link)
    db.Add(LowerCase(AModuleID + ALink), AOrder, AEnabled, AModuleID, ALink, ATitle, AStatus,
      ACurrentChapter, ADownloadedChapterList, ASaveTo, ADateAdded);
  end;

begin
  db := TFavoritesDB.Create(OutDir + 'favorites.db');
  try
    if not db.Open then
      raise Exception.Create('favorites.db: open failed');
    // Followed while the site listed chapters 1-2 (site order: newest first);
    // the module's RootURL is empty, so FMD2 keeps the absolute manga link.
    Add(0, True, E2E_MODULE, Base + '/manga/alpha-quest', 'Alpha Quest', '1', '2',
      WinList(['/manga/alpha-quest/ch/2', '/manga/alpha-quest/ch/1']),
      'C:\Users\me\Downloads\manga\Alpha Quest', Stamp(2025, 6, 1, 10, 0, 0, 123));
    // Disabled favorite, non-ASCII title, completed status.
    Add(1, False, E2E_MODULE, Base + '/manga/beta-saga', 'Bêta Saga ✓', '0', '1',
      WinList(['/manga/beta-saga/ch/1']), '', Stamp(2025, 6, 2, 11, 30, 15, 0));
    // A site that is no longer in the catalog: host-relative link (most modules).
    Add(2, True, GONE_MODULE, '/series/gone-title', 'Gone Title', '1', '7',
      WinList(['/series/gone-title/7', '/series/gone-title/6']), '', Stamp(2025, 6, 3, 9, 5, 0, 0));
  finally
    db.Free; // FlushSQL + commit (TSQLiteDataWA.Destroy), then Close (vacuum)
  end;
end;

procedure WriteLedger;
var
  db: TDownloadedChaptersDB;
begin
  db := TDownloadedChaptersDB.Create;
  try
    db.Filename := OutDir + 'downloadedchapters.db';
    if not db.Open then
      raise Exception.Create('downloadedchapters.db: open failed');
    // Chapters 1 and 2 of the favorite were downloaded (two downloads:
    // the setter merges case-insensitively and sorts, MergeCaseInsensitive).
    db.Chapters[E2E_MODULE, Base + '/manga/alpha-quest'] := WinList(['/manga/alpha-quest/ch/1']);
    db.Chapters[E2E_MODULE, Base + '/manga/alpha-quest'] := WinList(['/manga/alpha-quest/ch/2']);
    // A series downloaded but never followed.
    db.Chapters[E2E_MODULE, Base + '/manga/gamma-story'] := WinList(['/manga/gamma-story/ch/1']);
    db.Commit;
  finally
    db.Free;
  end;
end;

procedure WriteDownloads;
var
  db: TDownloadsDB;
  id: String;
  added, done: TDateTime;
begin
  db := TDownloadsDB.Create(OutDir + 'downloads.db');
  try
    if not db.Open(False, False) then
      raise Exception.Create('downloads.db: open failed');
    added := Stamp(2025, 6, 1, 10, 1, 0, 0);
    done := Stamp(2025, 6, 1, 10, 4, 30, 500);
    id := db.Add(True, 0, STATUS_WAIT, 0, 0, 0, E2E_MODULE, Base + '/manga/alpha-quest', 'Alpha Quest',
      '', '', 'C:\Users\me\Downloads\manga\Alpha Quest', added, added,
      WinList(['/manga/alpha-quest/ch/1', '/manga/alpha-quest/ch/2']),
      WinList(['Chapter 1: The Beginning', 'Chapter 2: The Middle']), '', '', '', '%NUMBERING% - %CHAPTER%', '');
    db.Update(id, STATUS_FINISH, 2, 24, 24, '[2/2] Completed', '24/24', done, '', '', '',
      WinList(['1', '1']));
    db.Commit(False);
  finally
    db.Free;
  end;
end;

procedure WriteSettings;
var
  ini: TJSONIniFile;
begin
  ini := TJSONIniFile.Create(OutDir + 'settings.json');
  with ini do
    try
      // general
      WriteString('general', 'MangaListSelect', E2E_MODULE);
      WriteInteger('darkmode', 'mode', 0);
      WriteBool('general', 'LiveSearch', True);
      WriteBool('general', 'OneInstanceOnly', True);
      WriteString('languages', 'Selected', 'en');
      WriteBool('general', 'MinimizeOnStart', False);
      WriteBool('general', 'MinimizeToTray', False);
      WriteBool('general', 'DeleteCompletedTasksOnClose', False);
      WriteBool('general', 'SortDownloadsOnNewTasks', False);
      WriteInteger('general', 'LetFMDDo', 0);
      WriteString('general', 'ExternalProgramPath', '');
      WriteString('general', 'ExternalProgramParams', '');
      WriteBool('general', 'ChapterListHideDownloaded', False);
      WriteBool('general', 'AddAsStopped', False);
      WriteBool('general', 'HighlightNewManga', True);
      WriteBool('general', 'HighlightDownloadedChapters', True);
      WriteBool('general', 'VacuumDatabasesOnExit', False);
      WriteBool('general', 'EnableLongNamePaths', False);
      // view
      WriteBool('view', 'ShowDownloadsToolbar', True);
      WriteBool('view', 'ShowDownloadsToolbarLeft', True);
      WriteBool('view', 'ShowFavoritesTabOnNewManga', True);
      WriteBool('view', 'ShowDownloadsTabOnNewTasks', True);
      WriteBool('view', 'ShowDownloadsToolbarDeleteAll', False);
      WriteBool('view', 'LoadMangaCover', True);
      WriteBool('view', 'ShowBalloonHint', True);
      // connections downloads
      WriteInteger('connections', 'NumberOfTasks', 3);
      WriteInteger('connections', 'NumberOfThreadsPerTask', 4);
      WriteInteger('connections', 'Retry', 5);
      WriteInteger('connections', 'NumberOfAutoRetryFailedTask', 1);
      WriteBool('connections', 'AlwaysRetruFailedChaptersOnStart', True);
      // connections misc
      WriteInteger('connections', 'MaxFavoriteThreads', 2);
      WriteInteger('connections', 'MaxUpdateListThreads', 1);
      WriteInteger('connections', 'MaxBackgroundLoadThreads', 1);
      // connections general
      WriteInteger('connections', 'ConnectionTimeout', 30);
      WriteString('connections', 'DefaultUserAgent', '');
      // proxy
      WriteBool('connections', 'UseProxy', True);
      WriteString('connections', 'ProxyType', 'SOCKS5');
      WriteString('connections', 'Host', '10.0.0.5');
      WriteString('connections', 'Port', '1080');
      WriteString('connections', 'User', EncryptString('proxyuser'));
      WriteString('connections', 'Pass', EncryptString('pässwörd ✓'));
      // saveto
      WriteString('saveto', 'SaveTo', 'C:\Users\me\Downloads\manga');
      WriteBool('saveto', 'ChangeUnicodeCharacter', True);
      WriteString('saveto', 'ChangeUnicodeCharacterStr', '_');
      WriteBool('saveto', 'GenerateMangaFolder', True);
      WriteString('saveto', 'MangaCustomRename', '%MANGA%');
      WriteInteger('saveto', 'Compress', 2);
      WriteInteger('saveto', 'PDFQuality', 95);
      WriteBool('saveto', 'RemoveMangaNameFromChapter', True);
      WriteBool('saveto', 'GenerateChapterFolder', True);
      WriteString('saveto', 'ChapterCustomRename', '%CHAPTER%');
      WriteBool('saveto', 'ConvertDigitVolume', True);
      WriteBool('saveto', 'ConvertDigitChapter', True);
      WriteInteger('saveto', 'DigitVolumeLength', 2);
      WriteInteger('saveto', 'DigitChapterLength', 3);
      WriteString('saveto', 'FilenameCustomRename', '%FILENAME%');
      WriteBool('saveto', 'PNGSaveAsJPEG', False);
      WriteInteger('saveto', 'ConvertWebP', 0);
      WriteInteger('saveto', 'PNGCompressionLevel', 1);
      WriteInteger('saveto', 'JPEGQuality', 80);
      // imagemagick
      WriteBool('imagemagick', 'ImageMagickEnabled', False);
      WriteString('imagemagick', 'ImageMagickSaveAs', 'PNG');
      WriteString('imagemagick', 'ImageMagickCompression', 'Undefined');
      WriteInteger('imagemagick', 'ImageMagickQuality', 80);
      // update
      WriteBool('update', 'AutoCheckLatestVersion', True);
      WriteBool('update', 'AutoCheckFavStartup', False);
      WriteBool('update', 'AutoOpenFavStartup', False);
      WriteBool('update', 'AutoCheckFavInterval', True);
      WriteInteger('update', 'AutoCheckFavIntervalMinutes', 90);
      WriteInteger('update', 'NewMangaTime', 1);
      WriteBool('update', 'AutoCheckFavAutoDownload', True);
      WriteBool('update', 'AutoCheckFavAutoRemoveCompletedManga', False);
      WriteBool('update', 'UpdateListNoMangaInfo', False);
      WriteBool('update', 'UpdateListRemoveDuplicateLocalData', False);
      // modules updater
      WriteBool('modulesupdater', 'ShowUpdateWarning', True);
      WriteBool('modulesupdater', 'AutoRestart', False);
      WriteBool('Modules', 'Debug', False);
      // dialogs
      WriteBool('dialogs', 'ShowQuitDialog', True);
      WriteBool('dialogs', 'ShowDeleteDldTaskDialog', True);
      WriteBool('dialogs', 'ShowDownloadMangalistDialog', True);
      // misc (frmCustomColor.SaveToIniFile is UI colours only — not written)
      WriteBool('logger', 'Enabled', False);
      WriteString('logger', 'LogFileName', 'fmd.log');
    finally
      UpdateFile;
      Free;
    end;
end;

procedure WriteModules;
var
  js: TJSONStreamer;
  ja, j_cookies: TJSONArray;
  jo, jo2: TJSONObject;
  fs: TMemoryStream;

  procedure AddModule(const AID: String; ASettings: TWebsiteModuleSettings; AAccount: TWebsiteModuleAccount);
  begin
    // TWebsiteModules.SaveToFile body (WebsiteModules.pas:651-681)
    jo := TJSONObject.Create;
    ja.Add(jo);
    jo.Add('ID', AID);
    jo.Add('Settings', js.ObjectToJSON(ASettings));
    if AAccount <> nil then
    begin
      jo2 := js.ObjectToJSON(AAccount);
      jo2.Strings['Username'] := EncryptString(AAccount.Username);
      jo2.Strings['Password'] := EncryptString(AAccount.Password);
      jo2.Strings['Cookies'] := EncryptString(AAccount.Cookies);
      jo.Add('Account', jo2);
    end;
    j_cookies := TJSONArray.Create;
    jo.Add('Cookies', j_cookies);
  end;

var
  e2e, gone: TWebsiteModuleSettings;
  account: TWebsiteModuleAccount;
begin
  ja := TJSONArray.Create;
  js := TJSONStreamer.Create(nil);
  js.Options := js.Options + [jsoDateTimeAsString];
  e2e := TWebsiteModuleSettings.Create;
  gone := TWebsiteModuleSettings.Create;
  account := TWebsiteModuleAccount.Create;
  try
    e2e.Enabled := True;
    e2e.MaxTaskLimit := 2;
    e2e.HTTP.UserAgent := 'Mozilla/5.0 (FMD2 export)';
    e2e.HTTP.Proxy.ProxyType := ptHTTP;
    e2e.HTTP.Proxy.ProxyHost := 'site-proxy.lan';
    e2e.HTTP.Proxy.ProxyPort := '3128';
    e2e.OverrideSettings.SaveToPath := 'D:\manga\e2e';
    account.Enabled := True;
    account.Username := 'reader@example.org';
    account.Password := 'hunter2 ✓';
    account.Cookies := 'session=abc123';
    account.Status := asValid;
    AddModule(E2E_MODULE, e2e, account);
    // A site the user switched off (Enabled = default False).
    AddModule(GONE_MODULE, gone, nil);
    fs := TMemoryStream.Create;
    try
      ja.DumpJSON(fs);
      fs.SaveToFile(OutDir + 'modules.json');
    finally
      fs.Free;
    end;
  finally
    account.Free;
    gone.Free;
    e2e.Free;
    ja.Free;
    js.Free;
  end;
end;

begin
  if ParamCount < 2 then
  begin
    WriteLn(StdErr, 'usage: fmd2export <out-dir> <site-base-url> [module-id]');
    Halt(2);
  end;
  // Windows TStrings.Text joins with CRLF; every TStringList the FMD2
  // units create (MergeCaseInsensitive in the ledger setter) follows this.
  DefaultTextLineBreakStyle := tlbsCRLF;
  OutDir := IncludeTrailingPathDelimiter(ParamStr(1));
  Base := ParamStr(2);
  if ParamCount >= 3 then
    E2E_MODULE := ParamStr(3);
  ForceDirectories(OutDir);
  WriteFavorites;
  WriteLedger;
  WriteDownloads;
  WriteSettings;
  WriteModules;
  WriteLn('wrote ', OutDir);
end.
