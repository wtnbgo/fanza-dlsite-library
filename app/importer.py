"""import / export の共通ロジック。

Space 版 (APP_SPEC.md) と同じ振る舞いルールに従う:

- import は (source, work_id) で upsert する
- 既存作品の既読状態・メモ・user_tags・本棚所属は保持し、上書きしない
- ペイロードに含まれない作品は削除しない
- カテゴリ等の列挙値は検証し、未知の値は弾かず保持する

安全性 (監査指摘への対応):
- URL は https のみ許可し、セッション類のクエリパラメータを除去する
- 取り込んだテキストは表示時に必ずエスケープする (render 側の責務)
"""

import csv
import io
import json
import re
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from . import db, queries

CANONICAL_COLUMNS = [
    "source",
    "work_id",
    "title",
    "creator",
    "category",
    "purchase_date",
    "cover_url",
    "detail_url",
]

# コレクターの生 CSV で使われる別名列 → 正規列
ALIASES = {
    "category_collected": "category",
    "circle": "creator",
    "author": "creator",
}

_SESSION_PARAM_RE = re.compile(
    r"(session|token|sid|auth|passwd|password|secret|api[-_]?key)", re.IGNORECASE
)


def sanitise_url(url):
    """https 以外は空にし、セッション類のクエリパラメータを除去する。"""
    if not url:
        return None
    url = url.strip()
    if not url:
        return None
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.netloc:
        return None
    query = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if not _SESSION_PARAM_RE.search(k)
    ]
    return urlunparse(parsed._replace(query=urlencode(query), fragment=""))


def _split_tags(value):
    if value is None:
        return []
    if isinstance(value, list):
        return [str(v).strip() for v in value if str(v).strip()]
    text = str(value).strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [str(v).strip() for v in parsed if str(v).strip()]
        except json.JSONDecodeError:
            pass
    return [t.strip() for t in re.split(r"[|;]", text) if t.strip()]


def normalise_row(raw):
    """コレクター出力 / import ペイロードの1行を正規形にする。

    必須項目 (source, work_id) が無い行は None を返す。
    """
    row = {}
    for key, value in raw.items():
        if key is None:
            continue
        key = ALIASES.get(key.strip(), key.strip())
        row[key] = value
    source = (row.get("source") or "").strip()
    work_id = (row.get("work_id") or "").strip()
    if not source or not work_id:
        return None
    out = {
        "source": source,
        "work_id": work_id,
        "title": (row.get("title") or "").strip(),
        "creator": (row.get("creator") or "").strip(),
        "category": (row.get("category") or "").strip(),
        "purchase_date": (row.get("purchase_date") or "").strip() or None,
        "cover_url": sanitise_url(row.get("cover_url")),
        "detail_url": sanitise_url(row.get("detail_url")),
        "series": (row.get("series") or "").strip() or None,
        "release_date": (row.get("release_date") or "").strip() or None,
        "meta_tags": _split_tags(row.get("meta_tags")),
    }
    page_count = row.get("page_count")
    try:
        out["page_count"] = int(page_count) if page_count not in (None, "") else None
    except (TypeError, ValueError):
        out["page_count"] = None
    # JSON import (自前 export の往復) ではローカル管理項目も任意で受ける
    for optional in ("user_tags",):
        if optional in row:
            out[optional] = _split_tags(row.get(optional))
    for optional in ("read_status", "note", "enriched_at"):
        if optional in row and row.get(optional) not in (None, ""):
            out[optional] = str(row.get(optional))
    return out


def import_rows(conn, rows, note="", kind="import"):
    """正規化済み行のリストを upsert する。(added, updated, skipped) を返す。"""
    added = updated = skipped = 0
    now = db.now_iso()
    sources = set()
    for row in rows:
        if row is None:
            skipped += 1
            continue
        sources.add(row["source"])
        existing = conn.execute(
            "SELECT id FROM works WHERE source = ? AND work_id = ?",
            (row["source"], row["work_id"]),
        ).fetchone()
        if existing is None:
            cur = conn.execute(
                "INSERT INTO works (source, work_id, title, creator, category,"
                " purchase_date, cover_url, detail_url, series, release_date,"
                " page_count, enriched_at, read_status, note,"
                " first_seen_at, last_seen_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    row["source"],
                    row["work_id"],
                    row["title"],
                    row["creator"],
                    row["category"],
                    row["purchase_date"],
                    row["cover_url"],
                    row["detail_url"],
                    row["series"],
                    row["release_date"],
                    row["page_count"],
                    row.get("enriched_at"),
                    row.get("read_status", "未読"),
                    row.get("note", ""),
                    now,
                    now,
                ),
            )
            pk = cur.lastrowid
            added += 1
            if "user_tags" in row:
                _replace_tags(conn, "work_user_tags", pk, row["user_tags"])
            _replace_tags(conn, "work_meta_tags", pk, row["meta_tags"])
        else:
            pk = existing[0]
            # 目録項目だけ更新する。既読状態・メモ・user_tags・本棚所属は保持。
            conn.execute(
                "UPDATE works SET title = ?, creator = ?, category = ?,"
                " purchase_date = ?, cover_url = ?, detail_url = ?,"
                " series = COALESCE(?, series),"
                " release_date = COALESCE(?, release_date),"
                " page_count = COALESCE(?, page_count), last_seen_at = ?"
                " WHERE id = ?",
                (
                    row["title"],
                    row["creator"],
                    row["category"],
                    row["purchase_date"],
                    row["cover_url"],
                    row["detail_url"],
                    row["series"],
                    row["release_date"],
                    row["page_count"],
                    now,
                    pk,
                ),
            )
            if row["meta_tags"]:
                _replace_tags(conn, "work_meta_tags", pk, row["meta_tags"])
            updated += 1
    db.record_sync_run(
        conn,
        kind,
        source=",".join(sorted(sources)) or None,
        note=note,
        added=added,
        updated=updated,
    )
    conn.commit()
    return added, updated, skipped


def _replace_tags(conn, table, pk, tags):
    conn.execute(f"DELETE FROM {table} WHERE work_pk = ?", (pk,))
    for tag in dict.fromkeys(tags):
        conn.execute(
            f"INSERT OR IGNORE INTO {table} (work_pk, tag) VALUES (?, ?)",
            (pk, tag),
        )


def set_user_tags(conn, pk, tags):
    _replace_tags(conn, "work_user_tags", pk, tags)
    conn.commit()


def set_meta_tags(conn, pk, tags):
    _replace_tags(conn, "work_meta_tags", pk, tags)
    conn.commit()


def rows_from_csv(text):
    reader = csv.DictReader(io.StringIO(text))
    return [normalise_row(r) for r in reader]


def rows_from_json(text):
    data = json.loads(text)
    if isinstance(data, dict):
        data = data.get("works", [])
    return [normalise_row(r) for r in data]


def import_csv_text(conn, text, note=""):
    return import_rows(conn, rows_from_csv(text), note=note)


def import_json_text(conn, text, note=""):
    data = json.loads(text)
    result = import_rows(conn, rows_from_json(text), note=note)
    if isinstance(data, dict) and data.get("shelves"):
        restore_shelves(conn, data["shelves"])
    return result


def restore_shelves(conn, shelves):
    """export JSON の本棚を復元する。同名の本棚があれば作品をマージする。"""
    for shelf in shelves:
        name = (shelf.get("name") or "").strip()
        if not name:
            continue
        existing = conn.execute(
            "SELECT id FROM shelves WHERE name = ?", (name,)
        ).fetchone()
        if existing is None:
            shelf_id = queries.create_shelf(
                conn, name, shelf.get("description", "")
            )
        else:
            shelf_id = existing[0]
        pks = []
        for source, work_id in shelf.get("work_keys", []):
            row = conn.execute(
                "SELECT id FROM works WHERE source = ? AND work_id = ?",
                (source, work_id),
            ).fetchone()
            if row is not None:
                pks.append(row[0])
        queries.add_works_to_shelf(conn, shelf_id, pks)
    conn.commit()


def export_rows(conn):
    rows = []
    for r in conn.execute("SELECT * FROM works ORDER BY source, work_id"):
        work = db.get_work(conn, r["id"])
        rows.append(work)
    return rows


def export_json(conn):
    payload = {
        "format": "fanza-dlsite-library/1",
        "works": [
            {
                k: w[k]
                for k in (
                    "source",
                    "work_id",
                    "title",
                    "creator",
                    "category",
                    "purchase_date",
                    "cover_url",
                    "detail_url",
                    "series",
                    "release_date",
                    "page_count",
                    "enriched_at",
                    "read_status",
                    "note",
                    "user_tags",
                    "meta_tags",
                    "first_seen_at",
                    "last_seen_at",
                )
            }
            for w in export_rows(conn)
        ],
        "shelves": [
            {
                "name": s["name"],
                "description": s["description"],
                "work_keys": [
                    [w["source"], w["work_id"]]
                    for w in queries.shelf_works(conn, s["id"])
                ],
            }
            for s in queries.list_shelves(conn)
        ],
    }
    return json.dumps(payload, ensure_ascii=False, indent=1)


def export_csv(conn):
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(CANONICAL_COLUMNS + ["series", "release_date", "meta_tags"])
    for w in export_rows(conn):
        writer.writerow(
            [w[c] or "" for c in CANONICAL_COLUMNS]
            + [w["series"] or "", w["release_date"] or "", "|".join(w["meta_tags"])]
        )
    return buf.getvalue()
