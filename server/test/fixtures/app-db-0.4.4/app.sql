PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE job (
      id              INTEGER PRIMARY KEY,
      type            TEXT    NOT NULL CHECK (type IN ('info','download','update','sync')),
      module_id       TEXT,
      payload         TEXT    NOT NULL,
      state           TEXT    NOT NULL CHECK (state IN ('queued','running','retry','done','failed','cancelled')),
      priority        INTEGER NOT NULL DEFAULT 0,
      progress        TEXT,
      failure         TEXT    CHECK (failure IS NULL OR failure IN ('worker_stalled','engine_oom','net','pack')),
      error           TEXT,
      idempotency_key TEXT UNIQUE,
      idempotency_fp  TEXT,
      attempts        INTEGER NOT NULL DEFAULT 0,
      claimed_by      TEXT,
      claimed_at      INTEGER,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      paused          INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER
    );
CREATE TABLE downloaded_chapters (
      id         TEXT PRIMARY KEY,
      chapters   TEXT,
      updated_at INTEGER NOT NULL
    );
INSERT INTO downloaded_chapters VALUES('66666666666666666666666666666666https://boot-gate.example/manga/checked-auto',replace('https://boot-gate.example/manga/checked-auto/ch/1\nhttps://boot-gate.example/manga/checked-auto/ch/2\nhttps://boot-gate.example/manga/checked-auto/ch/3\n','\n',char(10)),1798444003193);
CREATE TABLE favorite (
      manga_key              TEXT PRIMARY KEY,
      module_id              TEXT NOT NULL,
      url                    TEXT NOT NULL,
      title                  TEXT,
      status                 TEXT,
      current_chapter        INTEGER,
      last_check             INTEGER,
      last_updated           INTEGER,
      auto_download          INTEGER NOT NULL DEFAULT 1,
      new_chapter_count      INTEGER NOT NULL DEFAULT 0,
      downloaded_chapter_list TEXT
    , save_to TEXT, enabled INTEGER NOT NULL DEFAULT 1, date_added INTEGER, cover_link TEXT, library_folder TEXT);
INSERT INTO favorite VALUES('66666666666666666666666666666666https://boot-gate.example/manga/never-checked','66666666666666666666666666666666','https://boot-gate.example/manga/never-checked',NULL,NULL,NULL,NULL,NULL,1,0,'',NULL,1,1798444003167,NULL,NULL);
INSERT INTO favorite VALUES('66666666666666666666666666666666https://boot-gate.example/manga/checked-auto','66666666666666666666666666666666','https://boot-gate.example/manga/checked-auto',NULL,'Ongoing',3,1798444003187,1798444003187,1,3,replace('https://boot-gate.example/manga/checked-auto/ch/1\nhttps://boot-gate.example/manga/checked-auto/ch/2\nhttps://boot-gate.example/manga/checked-auto/ch/3\n','\n',char(10)),NULL,1,1798444003183,NULL,NULL);
INSERT INTO favorite VALUES('66666666666666666666666666666666https://boot-gate.example/manga/checked-badge','66666666666666666666666666666666','https://boot-gate.example/manga/checked-badge',NULL,'Ongoing',3,1798444003195,1798444003195,0,3,'',NULL,1,1798444003185,NULL,NULL);
CREATE TABLE library_files (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      module_id  TEXT NOT NULL,
      manga      TEXT NOT NULL,
      file       TEXT NOT NULL,
      path       TEXT NOT NULL UNIQUE,
      bytes      INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    , verified_at INTEGER, manga_url TEXT, chapter_link TEXT, state TEXT, mtime INTEGER);
CREATE TABLE app_settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
INSERT INTO app_settings VALUES('api.token','0000000000000000000000000000000000000000000000000000000000000000');
CREATE TABLE site_availability (
      module_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('reachable', 'unreachable')),
      reason TEXT,
      checked_at INTEGER NOT NULL
    );
CREATE TABLE inbox_event (
      chapter_key   TEXT PRIMARY KEY,
      module_id     TEXT NOT NULL,
      manga_key     TEXT NOT NULL,
      manga_url     TEXT NOT NULL,
      manga_title   TEXT,
      cover_link    TEXT,
      chapter_link  TEXT NOT NULL,
      chapter_label TEXT NOT NULL DEFAULT '',
      detected_at   INTEGER NOT NULL,
      seen_at       INTEGER
    );
INSERT INTO inbox_event VALUES('66666666666666666666666666666666|https://boot-gate.example/manga/checked-auto/ch/1','66666666666666666666666666666666','66666666666666666666666666666666https://boot-gate.example/manga/checked-auto','https://boot-gate.example/manga/checked-auto',NULL,NULL,'https://boot-gate.example/manga/checked-auto/ch/1','Chapter 1',1798444003187,NULL);
INSERT INTO inbox_event VALUES('66666666666666666666666666666666|https://boot-gate.example/manga/checked-auto/ch/2','66666666666666666666666666666666','66666666666666666666666666666666https://boot-gate.example/manga/checked-auto','https://boot-gate.example/manga/checked-auto',NULL,NULL,'https://boot-gate.example/manga/checked-auto/ch/2','Chapter 2',1798444003187,NULL);
INSERT INTO inbox_event VALUES('66666666666666666666666666666666|https://boot-gate.example/manga/checked-auto/ch/3','66666666666666666666666666666666','66666666666666666666666666666666https://boot-gate.example/manga/checked-auto','https://boot-gate.example/manga/checked-auto',NULL,NULL,'https://boot-gate.example/manga/checked-auto/ch/3','Chapter 3',1798444003187,NULL);
INSERT INTO inbox_event VALUES('66666666666666666666666666666666|https://boot-gate.example/manga/checked-badge/ch/1','66666666666666666666666666666666','66666666666666666666666666666666https://boot-gate.example/manga/checked-badge','https://boot-gate.example/manga/checked-badge',NULL,NULL,'https://boot-gate.example/manga/checked-badge/ch/1','Chapter 1',1798444003195,NULL);
INSERT INTO inbox_event VALUES('66666666666666666666666666666666|https://boot-gate.example/manga/checked-badge/ch/2','66666666666666666666666666666666','66666666666666666666666666666666https://boot-gate.example/manga/checked-badge','https://boot-gate.example/manga/checked-badge',NULL,NULL,'https://boot-gate.example/manga/checked-badge/ch/2','Chapter 2',1798444003195,NULL);
INSERT INTO inbox_event VALUES('66666666666666666666666666666666|https://boot-gate.example/manga/checked-badge/ch/3','66666666666666666666666666666666','66666666666666666666666666666666https://boot-gate.example/manga/checked-badge','https://boot-gate.example/manga/checked-badge',NULL,NULL,'https://boot-gate.example/manga/checked-badge/ch/3','Chapter 3',1798444003195,NULL);
CREATE TABLE account (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      module_id    TEXT NOT NULL UNIQUE,
      username_enc TEXT NOT NULL DEFAULT '',
      password_enc TEXT NOT NULL DEFAULT '',
      cookies_enc  TEXT NOT NULL DEFAULT '',
      status       INTEGER NOT NULL DEFAULT 0,
      enabled      INTEGER NOT NULL DEFAULT 1,
      updated_at   INTEGER NOT NULL
    );
DELETE FROM sqlite_sequence;
CREATE INDEX job_type_state ON job (type, state);
CREATE INDEX job_retention  ON job (state, updated_at);
CREATE INDEX inbox_event_seen_idx
      ON inbox_event (seen_at, detected_at);
COMMIT;
