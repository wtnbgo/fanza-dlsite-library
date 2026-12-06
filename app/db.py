"""SQLite データ層。

データモデルは APP_SPEC.md の Work / Shelf に一致させる。
蔵書データはこのモジュールが作る SQLite ファイルにのみ保存され、
リポジトリには含まれない (data ディレクトリは .gitignore 対象)。
"""

import os
import sqlite3
from datetime import datetime, timezone

SOURCES = ("fanza_books", "fanza_doujin", "dlsite")
READ_STATUSES = ("未読", "読書中", "読了")

SCHEMA = """
CREATE TABLE IF NOT EXISTS works (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    source        TEXT NOT NULL,
    work_id       TEXT NOT NULL,
    title         TEXT NOT NULL DEFAULT '',
    creator       TEXT NOT NULL DEFAULT '',
    category      TEXT NOT NULL DEFAULT '',
    purchase_date TEXT,
    cover_url     TEXT,
    detail_url    TEXT,
    series        TEXT,
    release_date  TEXT,
    page_count    INTEGER,
    enriched_at   TEXT,
    read_status   TEXT NOT NULL DEFAULT '未読',
    note          TEXT NOT NULL DEFAULT '',
    first_seen_at TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL,
    UNIQUE (source, work_id)
);
CREATE TABLE IF NOT EXISTS work_user_tags (
    work_pk INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    tag     TEXT NOT NULL,
    PRIMARY KEY (work_pk, tag)
);
CREATE TABLE IF NOT EXISTS work_meta_tags (
    work_pk INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    tag     TEXT NOT NULL,
    PRIMARY KEY (work_pk, tag)
);
CREATE TABLE IF NOT EXISTS shelves (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shelf_works (
    shelf_id INTEGER NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
    work_pk  INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (shelf_id, work_pk)
);
CREATE TABLE IF NOT EXISTS enrichment_attempts (
    work_id         INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_attempt_at TEXT,
    gave_up         INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sync_runs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL,
    source     TEXT,
    note       TEXT NOT NULL DEFAULT '',
    added      INTEGER NOT NULL DEFAULT 0,
    updated    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
"""


def now_iso():
    return datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%dT%H:%M:%S%z")


def default_data_dir():
    """データディレクトリ。環境変数 LIBRARY_DATA_DIR で上書き可能。"""
    env = os.environ.get("LIBRARY_DATA_DIR")
    if env:
        return env
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")


def connect(data_dir=None):
    data_dir = data_dir or default_data_dir()
    os.makedirs(data_dir, exist_ok=True)
    conn = sqlite3.connect(os.path.join(data_dir, "library.db"))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    # スレッドごとに接続を持つサーバ (web.py) でも書き込み競合で即エラーにしない
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.executescript(SCHEMA)
    return conn


def record_sync_run(conn, kind, source=None, note="", added=0, updated=0):
    conn.execute(
        "INSERT INTO sync_runs (kind, source, note, added, updated, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (kind, source, note, added, updated, now_iso()),
    )


def get_work(conn, pk):
    row = conn.execute("SELECT * FROM works WHERE id = ?", (pk,)).fetchone()
    if row is None:
        return None
    work = dict(row)
    work["user_tags"] = [
        r[0]
        for r in conn.execute(
            "SELECT tag FROM work_user_tags WHERE work_pk = ? ORDER BY tag", (pk,)
        )
    ]
    work["meta_tags"] = [
        r[0]
        for r in conn.execute(
            "SELECT tag FROM work_meta_tags WHERE work_pk = ? ORDER BY tag", (pk,)
        )
    ]
    work["shelf_ids"] = [
        r[0]
        for r in conn.execute(
            "SELECT shelf_id FROM shelf_works WHERE work_pk = ?", (pk,)
        )
    ]
    return work


def stats(conn):
    total = conn.execute("SELECT COUNT(*) FROM works").fetchone()[0]
    per_source = {
        r[0]: r[1]
        for r in conn.execute(
            "SELECT source, COUNT(*) FROM works GROUP BY source"
        )
    }
    enriched = conn.execute(
        "SELECT COUNT(*) FROM works WHERE enriched_at IS NOT NULL"
    ).fetchone()[0]
    return {"total": total, "per_source": per_source, "enriched": enriched}
