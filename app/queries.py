"""一覧の絞り込み・並び替え、重複検出、タグ/作者集計、本棚操作。"""

import re
import unicodedata

from . import db

SORT_COLUMNS = {
    "purchase_date": "purchase_date",
    "title": "title",
    "creator": "creator",
    "release_date": "release_date",
    "added_date": "first_seen_at",
}

FILTER_KEYS = (
    "q",
    "source",
    "category",
    "creator",
    "year",
    "read_status",
    "user_tag",
    "meta_tag",
    "enriched",
    "shelf",
)


def empty_filters():
    return {k: "" for k in FILTER_KEYS}


def list_works(conn, filters, sort="purchase_date", direction="desc",
               limit=None, offset=0):
    """絞り込み条件に一致する作品と総件数を返す。"""
    where, params = [], []
    if filters.get("q"):
        where.append("(title LIKE ? OR creator LIKE ?)")
        like = "%" + filters["q"] + "%"
        params += [like, like]
    if filters.get("source"):
        where.append("source = ?")
        params.append(filters["source"])
    if filters.get("category"):
        where.append("category = ?")
        params.append(filters["category"])
    if filters.get("creator"):
        where.append("creator = ?")
        params.append(filters["creator"])
    if filters.get("year"):
        where.append("substr(purchase_date, 1, 4) = ?")
        params.append(filters["year"])
    if filters.get("read_status"):
        where.append("read_status = ?")
        params.append(filters["read_status"])
    if filters.get("enriched") == "yes":
        where.append("enriched_at IS NOT NULL")
    elif filters.get("enriched") == "no":
        where.append("enriched_at IS NULL")
    if filters.get("user_tag"):
        where.append("id IN (SELECT work_pk FROM work_user_tags WHERE tag = ?)")
        params.append(filters["user_tag"])
    if filters.get("meta_tag"):
        where.append("id IN (SELECT work_pk FROM work_meta_tags WHERE tag = ?)")
        params.append(filters["meta_tag"])
    if filters.get("shelf"):
        where.append("id IN (SELECT work_pk FROM shelf_works WHERE shelf_id = ?)")
        params.append(int(filters["shelf"]))
    clause = (" WHERE " + " AND ".join(where)) if where else ""
    total = conn.execute(
        "SELECT COUNT(*) FROM works" + clause, params
    ).fetchone()[0]
    column = SORT_COLUMNS.get(sort, "purchase_date")
    direction_sql = "ASC" if direction == "asc" else "DESC"
    sql = (
        "SELECT id FROM works" + clause
        + " ORDER BY (" + column + " IS NULL) ASC, " + column + " "
        + direction_sql + ", id ASC"
    )
    if limit is not None:
        sql += " LIMIT ? OFFSET ?"
        params = params + [limit, offset]
    pks = [r[0] for r in conn.execute(sql, params)]
    return [db.get_work(conn, pk) for pk in pks], total


def facet_values(conn, column):
    sql = (
        "SELECT DISTINCT " + column + " FROM works WHERE " + column
        + " IS NOT NULL AND " + column + " != '' ORDER BY " + column
    )
    return [r[0] for r in conn.execute(sql)]


def purchase_years(conn):
    return [
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT substr(purchase_date, 1, 4) AS y FROM works"
            " WHERE purchase_date IS NOT NULL ORDER BY y DESC"
        )
    ]


def taxonomy(conn):
    """タグ一覧 (user/meta を分けて) と作者一覧を件数つきで返す。"""
    user_tags = conn.execute(
        "SELECT tag, COUNT(*) AS n FROM work_user_tags GROUP BY tag"
        " ORDER BY n DESC, tag"
    ).fetchall()
    meta_tags = conn.execute(
        "SELECT tag, COUNT(*) AS n FROM work_meta_tags GROUP BY tag"
        " ORDER BY n DESC, tag"
    ).fetchall()
    authors = []
    for creator, n in conn.execute(
        "SELECT creator, COUNT(*) AS n FROM works WHERE creator != ''"
        " GROUP BY creator ORDER BY n DESC, creator"
    ):
        per_source = {
            r[0]: r[1]
            for r in conn.execute(
                "SELECT source, COUNT(*) FROM works WHERE creator = ?"
                " GROUP BY source",
                (creator,),
            )
        }
        authors.append(
            {"creator": creator, "count": n, "per_source": per_source}
        )
    return {
        "user_tags": [(r[0], r[1]) for r in user_tags],
        "meta_tags": [(r[0], r[1]) for r in meta_tags],
        "authors": authors,
    }


_NORMALISE_DROP = re.compile(r"[\s　・:：/／\-—―~〜!！?？「」『』()（）\[\]【】]+")


def normalise_key(title, creator):
    text = unicodedata.normalize("NFKC", title + "\x00" + creator).lower()
    return _NORMALISE_DROP.sub("", text)


def find_duplicates(conn):
    groups = {}
    for r in conn.execute("SELECT id, title, creator FROM works"):
        key = normalise_key(r["title"], r["creator"])
        if key.strip("\x00"):
            groups.setdefault(key, []).append(r["id"])
    result = []
    for pks in groups.values():
        if len(pks) > 1:
            result.append([db.get_work(conn, pk) for pk in pks])
    result.sort(key=lambda g: (-len(g), g[0]["title"]))
    return result


# ---- 本棚 ----

def list_shelves(conn):
    shelves = []
    for r in conn.execute("SELECT * FROM shelves ORDER BY name"):
        shelf = dict(r)
        shelf["count"] = conn.execute(
            "SELECT COUNT(*) FROM shelf_works WHERE shelf_id = ?", (r["id"],)
        ).fetchone()[0]
        shelves.append(shelf)
    return shelves


def create_shelf(conn, name, description="", work_pks=()):
    cur = conn.execute(
        "INSERT INTO shelves (name, description, created_at) VALUES (?, ?, ?)",
        (name, description, db.now_iso()),
    )
    shelf_id = cur.lastrowid
    add_works_to_shelf(conn, shelf_id, work_pks)
    conn.commit()
    return shelf_id


def add_works_to_shelf(conn, shelf_id, work_pks):
    base = conn.execute(
        "SELECT COALESCE(MAX(position), 0) FROM shelf_works WHERE shelf_id = ?",
        (shelf_id,),
    ).fetchone()[0]
    for i, pk in enumerate(work_pks, start=1):
        conn.execute(
            "INSERT OR IGNORE INTO shelf_works (shelf_id, work_pk, position)"
            " VALUES (?, ?, ?)",
            (shelf_id, int(pk), base + i),
        )
    conn.commit()


def remove_work_from_shelf(conn, shelf_id, work_pk):
    conn.execute(
        "DELETE FROM shelf_works WHERE shelf_id = ? AND work_pk = ?",
        (shelf_id, work_pk),
    )
    conn.commit()


def update_shelf(conn, shelf_id, name, description):
    conn.execute(
        "UPDATE shelves SET name = ?, description = ? WHERE id = ?",
        (name, description, shelf_id),
    )
    conn.commit()


def delete_shelf(conn, shelf_id):
    conn.execute("DELETE FROM shelves WHERE id = ?", (shelf_id,))
    conn.commit()


def shelf_works(conn, shelf_id):
    pks = [
        r[0]
        for r in conn.execute(
            "SELECT work_pk FROM shelf_works WHERE shelf_id = ?"
            " ORDER BY position, work_pk",
            (shelf_id,),
        )
    ]
    return [db.get_work(conn, pk) for pk in pks]
