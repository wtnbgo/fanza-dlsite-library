"""HTTP サーバとルーティング (Python 標準ライブラリのみ)。

アクセス制御 (監査の最重要指摘への対応):
- デフォルトで 127.0.0.1 (localhost) にのみ bind する
- 環境変数 LIBRARY_TOKEN を設定すると、全画面にトークン認証を要求する
- 公開ネットワークへ出す場合は、認証付きリバースプロキシ等の併用が前提
"""

import os
import re
import threading
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

from . import db, enrich_worker, importer, queries
from .render import SOURCE_LABELS, esc, help_box, list_url, page, work_card, work_row

PAGE_SIZES = {"grid": 40, "dense": 100, "list": 50}
VIEWS = ("grid", "dense", "list")


def _first(qs, key, default=""):
    values = qs.get(key)
    return values[0] if values else default


def parse_multipart(body, content_type):
    """最小限の multipart/form-data パーサ (テキストファイル用)。"""
    match = re.search(r"boundary=(.+)$", content_type)
    if not match:
        return {}, {}
    boundary = match.group(1).strip().strip('"').encode()
    fields, files = {}, {}
    for part in body.split(b"--" + boundary):
        if b"\r\n\r\n" not in part:
            continue
        head, _, content = part.partition(b"\r\n\r\n")
        content = content.rstrip(b"\r\n-")
        name_m = re.search(rb'name="([^"]+)"', head)
        if not name_m:
            continue
        name = name_m.group(1).decode()
        file_m = re.search(rb'filename="([^"]*)"', head)
        if file_m and file_m.group(1):
            files[name] = content
        else:
            fields[name] = content.decode("utf-8", "replace")
    return fields, files


class Handler(BaseHTTPRequestHandler):
    server_version = "LibraryStandalone/1.0"

    # -- 基盤 --
    def log_message(self, fmt, *args):  # アクセスログを黙らせる
        pass

    # SQLite の接続はスレッドをまたいで使えない (check_same_thread) ため、
    # ThreadingHTTPServer のワーカースレッドごとに接続を持つ。
    _local = threading.local()

    @property
    def conn(self):
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = db.connect(self.server.data_dir)
            self._local.conn = conn
        return conn

    def _token_ok(self):
        token = self.server.access_token
        if not token:
            return True
        cookie = SimpleCookie(self.headers.get("Cookie", ""))
        if "lib_token" in cookie and cookie["lib_token"].value == token:
            return True
        return False

    def _send(self, body, status=200, content_type="text/html; charset=utf-8",
              headers=None):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _redirect(self, location):
        self.send_response(303)
        # Location ヘッダは latin-1 範囲しか送れないため、日本語の flash
        # メッセージ等は必ずパーセントエンコードする (Windows / Linux 共通)
        self.send_header("Location", quote(location, safe="/?=&%#"))
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length else b""

    def _form(self):
        body = self._read_body()
        ctype = self.headers.get("Content-Type", "")
        if ctype.startswith("multipart/form-data"):
            fields, files = parse_multipart(body, ctype)
            return {k: [v] for k, v in fields.items()}, files
        parsed = parse_qs(body.decode("utf-8", "replace"))
        return parsed, {}

    # -- ルーティング --
    def do_GET(self):
        parsed = urlparse(self.path)
        path, qs = parsed.path, parse_qs(parsed.query)
        if path == "/login":
            return self._login_page()
        if not self._token_ok():
            return self._redirect("/login")
        try:
            if path == "/":
                return self._list_page(qs)
            if re.fullmatch(r"/work/\d+", path):
                return self._work_page(int(path.split("/")[2]), qs)
            if path == "/shelves":
                return self._shelves_page(qs)
            if re.fullmatch(r"/shelf/\d+", path):
                return self._shelf_page(int(path.split("/")[2]), qs)
            if path == "/tags":
                return self._tags_page()
            if path == "/authors":
                return self._authors_page()
            if path == "/duplicates":
                return self._duplicates_page()
            if path == "/data":
                return self._data_page(qs)
            if path == "/data/export.json":
                return self._send(
                    importer.export_json(self.conn),
                    content_type="application/json",
                    headers={"Content-Disposition": 'attachment; filename="library_export.json"'},
                )
            if path == "/data/export.csv":
                return self._send(
                    importer.export_csv(self.conn),
                    content_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="library_export.csv"'},
                )
            if path == "/guide":
                return self._guide_page()
            return self._send(page("404", "<p>ページがありません。</p>"), 404)
        except Exception as exc:  # 表示できる形でエラーを返す
            return self._send(page("エラー", f"<p>{esc(exc)}</p>"), 500)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/login":
            form, _ = self._form()
            token = _first(form, "token")
            if self.server.access_token and token == self.server.access_token:
                self.send_response(303)
                self.send_header("Location", "/")
                self.send_header(
                    "Set-Cookie", f"lib_token={token}; Path=/; HttpOnly; SameSite=Lax"
                )
                self.send_header("Content-Length", "0")
                return self.end_headers()
            return self._login_page("トークンが違います")
        if not self._token_ok():
            return self._redirect("/login")
        form, files = self._form()
        try:
            if re.fullmatch(r"/work/\d+/edit", path):
                return self._work_edit(int(path.split("/")[2]), form)
            if path == "/shelves/create-selection":
                return self._shelf_create(form, from_filter=False)
            if path == "/shelves/create-filter":
                return self._shelf_create(form, from_filter=True)
            if path == "/shelves/add":
                shelf_id = int(_first(form, "shelf_id"))
                queries.add_works_to_shelf(
                    self.conn, shelf_id, form.get("sel", [])
                )
                return self._redirect(f"/shelf/{shelf_id}?flash=追加しました")
            if re.fullmatch(r"/shelf/\d+/rename", path):
                sid = int(path.split("/")[2])
                queries.update_shelf(
                    self.conn, sid, _first(form, "name"), _first(form, "description")
                )
                return self._redirect(f"/shelf/{sid}?flash=更新しました")
            if re.fullmatch(r"/shelf/\d+/delete", path):
                queries.delete_shelf(self.conn, int(path.split("/")[2]))
                return self._redirect("/shelves?flash=本棚を削除しました")
            if re.fullmatch(r"/shelf/\d+/remove", path):
                sid = int(path.split("/")[2])
                queries.remove_work_from_shelf(
                    self.conn, sid, int(_first(form, "work_pk"))
                )
                return self._redirect(f"/shelf/{sid}")
            if path == "/data/import":
                return self._data_import(form, files)
            if path == "/data/request-refresh":
                db.record_sync_run(self.conn, "refresh_request",
                                   note=_first(form, "note"))
                self.conn.commit()
                return self._redirect("/data?flash=再取得依頼を記録しました")
            if path == "/data/request-enrichment":
                db.record_sync_run(self.conn, "enrichment_request",
                                   note=_first(form, "note"))
                self.conn.commit()
                return self._redirect("/data?flash=拡張メタ収集依頼を記録しました")
            return self._send(page("404", "<p>ページがありません。</p>"), 404)
        except Exception as exc:
            return self._send(page("エラー", f"<p>{esc(exc)}</p>"), 500)

    # -- 画面 --
    def _login_page(self, message=""):
        body = f"""<h1>ログイン</h1>
<p>このライブラリはアクセストークンで保護されています。</p>
{f'<p>{esc(message)}</p>' if message else ''}
<form method="post" action="/login">
<input type="password" name="token"> <button class="btn" type="submit">ログイン</button>
</form>"""
        return self._send(page("ログイン", body))

    def _list_page(self, qs):
        filters = {k: _first(qs, k) for k in queries.FILTER_KEYS}
        sort = _first(qs, "sort", "purchase_date")
        direction = _first(qs, "dir", "desc")
        view = _first(qs, "view", "grid")
        if view not in VIEWS:
            view = "grid"
        page_no = max(1, int(_first(qs, "page", "1") or 1))
        size = PAGE_SIZES[view]
        works, total = queries.list_works(
            self.conn, filters, sort, direction,
            limit=size, offset=(page_no - 1) * size,
        )
        st = db.stats(self.conn)
        categories = queries.facet_values(self.conn, "category")
        creators = queries.facet_values(self.conn, "creator")
        years = queries.purchase_years(self.conn)
        tax = queries.taxonomy(self.conn)
        shelves = queries.list_shelves(self.conn)

        def options(values, current, labels=None):
            out = ['<option value="">すべて</option>']
            for v in values:
                label = (labels or {}).get(v, v)
                sel = " selected" if str(v) == str(current) else ""
                out.append(f'<option value="{esc(v)}"{sel}>{esc(label)}</option>')
            return "".join(out)

        shelf_options = "".join(
            f'<option value="{s["id"]}">{esc(s["name"])} ({s["count"]})</option>'
            for s in shelves
        )
        filter_form = f"""<form class="filters" method="get" action="/" id="filterForm">
<div>
<input type="text" name="q" value="{esc(filters['q'])}" placeholder="タイトル / 著者・サークルで検索">
<label class="f">ソース</label><select name="source">{options(list(SOURCE_LABELS), filters['source'], SOURCE_LABELS)}</select>
<label class="f">種別</label><select name="category">{options(categories, filters['category'])}</select>
<label class="f">作者</label><select name="creator">{options(creators, filters['creator'])}</select>
<label class="f">購入年</label><select name="year">{options(years, filters['year'])}</select>
</div>
<div>
<label class="f">既読</label><select name="read_status">{options(list(db.READ_STATUSES), filters['read_status'])}</select>
<label class="f">自分のタグ</label><select name="user_tag">{options([t for t, _ in tax['user_tags']], filters['user_tag'])}</select>
<label class="f">公式タグ</label><select name="meta_tag">{options([t for t, _ in tax['meta_tags']], filters['meta_tag'])}</select>
<label class="f">メタ収集</label><select name="enriched">
<option value="">すべて</option>
<option value="yes"{' selected' if filters['enriched'] == 'yes' else ''}>収集済み</option>
<option value="no"{' selected' if filters['enriched'] == 'no' else ''}>未収集</option>
</select>
<label class="f">本棚</label><select name="shelf"><option value="">すべて</option>{shelf_options}</select>
</div>
<div>
<label class="f">並び替え</label><select name="sort" id="sortSel">
{''.join(f'<option value="{k}"{" selected" if sort == k else ""}>{label}</option>' for k, label in [('purchase_date', '購入日'), ('title', 'タイトル'), ('creator', '著者・サークル'), ('release_date', '発売日'), ('added_date', '追加日')])}
</select>
<select name="dir" id="dirSel">
<option value="desc"{' selected' if direction == 'desc' else ''}>降順</option>
<option value="asc"{' selected' if direction == 'asc' else ''}>昇順</option>
</select>
<label class="f">表示</label><select name="view" id="viewSel">
{''.join(f'<option value="{v}"{" selected" if view == v else ""}>{label}</option>' for v, label in [('grid', 'グリッド'), ('dense', '密グリッド'), ('list', 'リスト')])}
</select>
<button class="btn" type="submit">絞り込む</button>
<a href="/">条件をクリア</a>
</div>
</form>"""

        if view == "list":
            rows = "".join(work_row(w) for w in works)
            listing = (
                '<table class="list"><tr><th></th><th></th><th>タイトル</th>'
                "<th>作者</th><th>ソース</th><th>種別</th><th>購入日</th>"
                f"<th>既読</th><th></th></tr>{rows}</table>"
            )
        else:
            cards = "".join(work_card(w, view, shelves) for w in works)
            listing = f'<div class="grid{" dense" if view == "dense" else ""}">{cards}</div>'

        pages = max(1, (total + size - 1) // size)
        pager_links = ""
        for label, target in (("前へ", page_no - 1), ("次へ", page_no + 1)):
            if 1 <= target <= pages:
                params = {**filters, "sort": sort, "dir": direction,
                          "view": view, "page": target}
                pager_links += f'<a href="{esc(list_url(params))}">{label}</a>'
        pager = (
            f'<div class="pager">{pager_links}'
            f"<span>{total} 件中 {(page_no - 1) * size + 1 if total else 0}"
            f"–{min(page_no * size, total)} 件 / {pages} ページ</span></div>"
        )

        shelf_actions = f"""<div class="filters">
<strong>選択した作品:</strong>
<input type="text" name="new_shelf_name" placeholder="新しい本棚の名前">
<button class="btn" type="submit" formaction="/shelves/create-selection">選択から本棚を作る</button>
<select name="shelf_id">{shelf_options}</select>
<button class="btn sub" type="submit" formaction="/shelves/add">既存の本棚に追加</button>
<span style="margin-left:16px"><strong>絞り込み結果:</strong></span>
<input type="text" name="filter_shelf_name" placeholder="本棚の名前">
<button class="btn" type="submit" formaction="/shelves/create-filter">現在の条件の全件で本棚を作る</button>
</div>"""

        hidden = "".join(
            f'<input type="hidden" name="f_{k}" value="{esc(v)}">'
            for k, v in filters.items()
        )
        body = f"""
{help_box('キーワードと各種の絞り込み、並び替えが使えます。表示形式 (グリッド / 密グリッド / リスト) と並び替えの選択はこのブラウザに記録され、次回も維持されます。作品のチェックボックスを選ぶと本棚の作成・追加ができ、「現在の条件の全件で本棚を作る」は表示中ページだけでなく条件に一致する全件が対象です。「読む」は公式サイトの閲覧入口を新しいタブで開きます。')}
<p>全 {st['total']} 件 (FANZAブックス {st['per_source'].get('fanza_books', 0)} /
FANZA同人 {st['per_source'].get('fanza_doujin', 0)} /
DLsite {st['per_source'].get('dlsite', 0)}、拡張メタ収集済み {st['enriched']} 件)</p>
{filter_form}
<form method="post" action="/shelves/create-selection">
{hidden}
{shelf_actions}
{listing}
</form>
{pager}
<script>
// 表示形式と並び替えの選択をブラウザに保持する
(function () {{
  var params = new URLSearchParams(location.search);
  ['view', 'sort', 'dir'].forEach(function (k) {{
    var stored = localStorage.getItem('lib.' + k);
    if (!params.has(k) && stored) {{
      params.set(k, stored);
      location.replace('/?' + params.toString());
    }}
  }});
  ['viewSel', 'sortSel', 'dirSel'].forEach(function (id) {{
    var el = document.getElementById(id);
    if (el) el.addEventListener('change', function () {{
      localStorage.setItem('lib.' + el.name, el.value);
      document.getElementById('filterForm').submit();
    }});
  }});
}})();
</script>"""
        return self._send(page("蔵書一覧", body, _first(qs, "flash")))

    def _work_page(self, pk, qs):
        work = db.get_work(self.conn, pk)
        if work is None:
            return self._send(page("404", "<p>作品がありません。</p>"), 404)
        shelves = queries.list_shelves(self.conn)
        shelf_names = [
            esc(s["name"]) for s in shelves if s["id"] in work["shelf_ids"]
        ]
        cover = (
            f'<img src="{esc(work["cover_url"])}" style="max-width:240px"'
            ' referrerpolicy="no-referrer">'
            if work["cover_url"] else ""
        )
        read_btn = (
            f'<a class="btn read" target="_blank" rel="noopener"'
            f' href="{esc(work["detail_url"])}">読む (公式サイト)</a>'
            if work["detail_url"] else ""
        )
        user_tags = ", ".join(work["user_tags"])
        meta_tags = ", ".join(work["meta_tags"])
        body = f"""
{help_box('作品の詳細です。「読む」から公式サイトの閲覧入口を開けます。下のフォームでタイトル等の目録項目、既読状態、メモ、タグ、拡張メタ (シリーズ・発売日・公式タグ) を編集できます。')}
<h1>{esc(work['title'])}</h1>
{cover}
<p>{esc(work['creator'])} / {esc(SOURCE_LABELS.get(work['source'], work['source']))}
 / {esc(work['category'])} / 購入日 {esc(work['purchase_date'] or '—')}
 / 発売日 {esc(work['release_date'] or '—')}</p>
<p>シリーズ: {esc(work['series'] or '—')} / ページ数: {esc(work['page_count'] or '—')}
 / 拡張メタ: {esc(work['enriched_at'] or '未収集')}</p>
<p>自分のタグ: {esc(user_tags or '—')}<br>公式タグ: {esc(meta_tags or '—')}</p>
<p>所属する本棚: {esc(', '.join(shelf_names) or '—')}</p>
<p>{read_btn}</p>
<h2>編集</h2>
<form method="post" action="/work/{pk}/edit">
<p><label class="f">タイトル</label><br><input type="text" name="title" size="70" value="{esc(work['title'])}"></p>
<p><label class="f">著者・サークル</label><br><input type="text" name="creator" size="40" value="{esc(work['creator'])}"></p>
<p><label class="f">種別</label><br><input type="text" name="category" size="30" value="{esc(work['category'])}"></p>
<p><label class="f">購入日 (YYYY-MM-DD)</label><br><input type="text" name="purchase_date" value="{esc(work['purchase_date'] or '')}"></p>
<p><label class="f">表紙URL</label><br><input type="text" name="cover_url" size="70" value="{esc(work['cover_url'] or '')}"></p>
<p><label class="f">詳細URL</label><br><input type="text" name="detail_url" size="70" value="{esc(work['detail_url'] or '')}"></p>
<p><label class="f">既読状態</label><br><select name="read_status">
{''.join(f'<option{" selected" if work["read_status"] == s else ""}>{s}</option>' for s in db.READ_STATUSES)}
</select></p>
<p><label class="f">メモ</label><br><textarea name="note" rows="3" cols="70">{esc(work['note'])}</textarea></p>
<p><label class="f">自分のタグ (カンマ区切り)</label><br><input type="text" name="user_tags" size="70" value="{esc(user_tags)}"></p>
<p><label class="f">シリーズ</label><br><input type="text" name="series" size="40" value="{esc(work['series'] or '')}"></p>
<p><label class="f">発売日 (YYYY-MM-DD)</label><br><input type="text" name="release_date" value="{esc(work['release_date'] or '')}"></p>
<p><label class="f">ページ数</label><br><input type="text" name="page_count" value="{esc(work['page_count'] or '')}"></p>
<p><label class="f">公式タグ (カンマ区切り)</label><br><input type="text" name="meta_tags" size="70" value="{esc(meta_tags)}"></p>
<p><label><input type="checkbox" name="mark_enriched" value="1"> 拡張メタ収集済みとして記録する</label></p>
<button class="btn" type="submit">保存する</button>
</form>"""
        return self._send(page(work["title"], body, _first(qs, "flash")))

    def _work_edit(self, pk, form):
        work = db.get_work(self.conn, pk)
        if work is None:
            return self._send(page("404", "<p>作品がありません。</p>"), 404)
        def keep(key, current):
            # フォームに無い項目は既存値を保持する (部分的な送信で消さない)
            return _first(form, key) if key in form else current

        page_count = _first(form, "page_count")
        enriched_at = work["enriched_at"]
        if _first(form, "mark_enriched") == "1" and not enriched_at:
            enriched_at = db.now_iso()
        self.conn.execute(
            "UPDATE works SET title = ?, creator = ?, category = ?,"
            " purchase_date = ?, cover_url = ?, detail_url = ?,"
            " read_status = ?, note = ?, series = ?, release_date = ?,"
            " page_count = ?, enriched_at = ? WHERE id = ?",
            (
                keep("title", work["title"]),
                keep("creator", work["creator"]),
                keep("category", work["category"]),
                keep("purchase_date", work["purchase_date"] or "") or None,
                importer.sanitise_url(
                    keep("cover_url", work["cover_url"] or "")
                ),
                importer.sanitise_url(
                    keep("detail_url", work["detail_url"] or "")
                ),
                _first(form, "read_status", work["read_status"]),
                keep("note", work["note"]),
                keep("series", work["series"] or "") or None,
                keep("release_date", work["release_date"] or "") or None,
                int(page_count)
                if page_count.isdigit()
                else work["page_count"]
                if "page_count" not in form
                else None,
                enriched_at,
                pk,
            ),
        )
        self.conn.commit()
        if "user_tags" in form:
            importer.set_user_tags(
                self.conn, pk,
                [t.strip() for t in _first(form, "user_tags").split(",")
                 if t.strip()],
            )
        if "meta_tags" in form:
            importer.set_meta_tags(
                self.conn, pk,
                [t.strip() for t in _first(form, "meta_tags").split(",")
                 if t.strip()],
            )
        return self._redirect(f"/work/{pk}?flash=保存しました")

    def _shelf_create(self, form, from_filter):
        if from_filter:
            name = _first(form, "filter_shelf_name") or "絞り込み結果"
            filters = {
                k: _first(form, f"f_{k}") for k in queries.FILTER_KEYS
            }
            works, _ = queries.list_works(self.conn, filters)
            pks = [w["id"] for w in works]
        else:
            name = _first(form, "new_shelf_name") or "新しい本棚"
            pks = form.get("sel", [])
        shelf_id = queries.create_shelf(self.conn, name, work_pks=pks)
        return self._redirect(f"/shelf/{shelf_id}?flash=本棚を作成しました")

    def _shelves_page(self, qs):
        shelves = queries.list_shelves(self.conn)
        items = "".join(
            f'<li><a href="/shelf/{s["id"]}">{esc(s["name"])}</a>'
            f' ({s["count"]} 件) {esc(s["description"])}</li>'
            for s in shelves
        ) or "<li>まだ本棚がありません。</li>"
        body = f"""
{help_box('本棚の一覧です。本棚は蔵書一覧で作品を選択するか、絞り込み結果の全件から作れます。本棚を開くと収録作品の確認、名前の変更、作品の除去、削除ができます。')}
<h1>本棚</h1><ul>{items}</ul>"""
        return self._send(page("本棚", body, _first(qs, "flash")))

    def _shelf_page(self, shelf_id, qs):
        shelves = {s["id"]: s for s in queries.list_shelves(self.conn)}
        shelf = shelves.get(shelf_id)
        if shelf is None:
            return self._send(page("404", "<p>本棚がありません。</p>"), 404)
        works = queries.shelf_works(self.conn, shelf_id)
        rows = "".join(
            f"""<tr><td>{esc(w['title'])}</td><td>{esc(w['creator'])}</td>
<td>{esc(SOURCE_LABELS.get(w['source'], w['source']))}</td>
<td><form class="inline" method="post" action="/shelf/{shelf_id}/remove">
<input type="hidden" name="work_pk" value="{w['id']}">
<button class="btn sub" type="submit">除去</button></form></td></tr>"""
            for w in works
        )
        body = f"""
{help_box('本棚の中身です。作品の除去、本棚の名称変更・削除ができます。作品自体は削除されません。')}
<h1>{esc(shelf['name'])}</h1>
<p>{esc(shelf['description'])} ({shelf['count']} 件)</p>
<table class="list"><tr><th>タイトル</th><th>作者</th><th>ソース</th><th></th></tr>{rows}</table>
<h2>名称変更</h2>
<form method="post" action="/shelf/{shelf_id}/rename">
<input type="text" name="name" value="{esc(shelf['name'])}">
<input type="text" name="description" value="{esc(shelf['description'])}" placeholder="説明">
<button class="btn" type="submit">変更する</button>
</form>
<h2>削除</h2>
<form method="post" action="/shelf/{shelf_id}/delete" onsubmit="return confirm('この本棚を削除しますか？')">
<button class="btn sub" type="submit">本棚を削除する</button>
</form>"""
        return self._send(page(shelf["name"], body, _first(qs, "flash")))

    def _tags_page(self):
        tax = queries.taxonomy(self.conn)
        def rows(items, key):
            return "".join(
                f'<li><a href="/?{key}={esc(tag)}">{esc(tag)}</a> ({n} 件)</li>'
                for tag, n in items
            ) or "<li>まだありません。</li>"
        body = f"""
{help_box('タグの一覧です。「自分のタグ」は手付けのタグ、「公式タグ」は拡張メタ収集で記録された公式ジャンル等です。クリックするとそのタグで絞り込んだ蔵書一覧が開きます。')}
<h1>タグ</h1>
<h2>自分のタグ</h2><ul>{rows(tax['user_tags'], 'user_tag')}</ul>
<h2>公式タグ (拡張メタ)</h2><ul>{rows(tax['meta_tags'], 'meta_tag')}</ul>"""
        return self._send(page("タグ", body))

    def _authors_page(self):
        tax = queries.taxonomy(self.conn)
        rows = ""
        for a in tax["authors"]:
            per = ", ".join(
                f"{SOURCE_LABELS.get(s, s)} {n}"
                for s, n in a["per_source"].items()
            )
            from urllib.parse import quote
            rows += (
                f'<li><a href="/?creator={esc(quote(a["creator"]))}">'
                f'{esc(a["creator"])}</a> ({a["count"]} 件: {esc(per)})</li>'
            )
        body = f"""
{help_box('著者・サークルの一覧です。クリックするとその作者で絞り込んだ蔵書一覧が開きます。複数ソースにまたがる場合は内訳も表示します。')}
<h1>作者・サークル</h1><ul>{rows or '<li>まだありません。</li>'}</ul>"""
        return self._send(page("作者", body))

    def _duplicates_page(self):
        groups = queries.find_duplicates(self.conn)
        blocks = ""
        for group in groups:
            items = "".join(
                f'<li><a href="/work/{w["id"]}">{esc(w["title"])}</a>'
                f' — {esc(w["creator"])}'
                f' ({esc(SOURCE_LABELS.get(w["source"], w["source"]))}'
                f' / {esc(w["purchase_date"] or "")})</li>'
                for w in group
            )
            blocks += f"<ul>{items}</ul>"
        body = f"""
{help_box('タイトルと著者・サークルを正規化したキーが一致する作品を「重複所蔵の候補」として表示します。レコードはソース別に保持されたままで、ここでは候補の提示だけを行います。')}
<h1>重複所蔵の候補</h1>
{blocks or '<p>候補はありません。</p>'}"""
        return self._send(page("重複", body))

    def _sync_status(self):
        """取得の状態を sync_runs から判定する。

        再取得/拡張メタ収集の依頼が記録されてから、それ以降の import が
        完了するまでは「取得中」。それ以外は最終取得の完了情報を返す。
        """
        last_import = self.conn.execute(
            "SELECT * FROM sync_runs WHERE kind = 'import'"
            " ORDER BY id DESC LIMIT 1"
        ).fetchone()
        pending = self.conn.execute(
            "SELECT * FROM sync_runs"
            " WHERE kind IN ('refresh_request', 'enrichment_request')"
            " AND (? IS NULL OR id > ?)"
            " ORDER BY id DESC LIMIT 1",
            (
                last_import["id"] if last_import else None,
                last_import["id"] if last_import else 0,
            ),
        ).fetchone()
        return pending, last_import

    def _data_page(self, qs):
        st = db.stats(self.conn)
        pending, last_import = self._sync_status()
        if pending is not None:
            kind_label = (
                "再取得" if pending["kind"] == "refresh_request"
                else "拡張メタ収集"
            )
            status_html = (
                '<div class="flash" style="background:#fff3cd;'
                'border-color:#e0c97f">'
                f"<strong>取得中:</strong> {esc(kind_label)}の依頼が"
                f" {esc(pending['created_at'])} に記録されています。"
                "コレクターの実行と取り込みが完了するまでこの表示になります。"
                "</div>"
            )
        elif last_import is not None:
            status_html = (
                '<div class="flash">'
                f"<strong>最終取得:</strong> {esc(last_import['created_at'])}"
                f" 完了 (追加 {last_import['added']} 件 /"
                f" 更新 {last_import['updated']} 件)"
                "</div>"
            )
        else:
            status_html = (
                '<div class="flash">'
                "<strong>最終取得:</strong> まだ取得・取り込みが完了していません。"
                "</div>"
            )
        runs = self.conn.execute(
            "SELECT * FROM sync_runs ORDER BY id DESC LIMIT 30"
        ).fetchall()
        kind_labels = {
            "import": "取り込み完了",
            "refresh_request": "再取得依頼",
            "enrichment_request": "拡張メタ収集依頼",
        }
        run_rows = "".join(
            f"<tr><td>{esc(r['created_at'])}</td>"
            f"<td>{esc(kind_labels.get(r['kind'], r['kind']))}</td>"
            f"<td>{esc(r['source'] or '')}</td><td>追加 {r['added']} / 更新 {r['updated']}</td>"
            f"<td>{esc(r['note'])}</td></tr>"
            for r in runs
        )
        body = f"""
{help_box('コレクターが出力した CSV / JSON の取り込み (import) と、全データの書き出し (export) ができます。import は (ソース, ID) で上書き統合され、既読状態・メモ・自分のタグ・本棚所属は保持されます。ペイロードに無い作品は削除されません。再取得依頼・拡張メタ収集依頼はここに記録され、コレクター側が次回実行時に参照します。依頼が記録されてから取り込みが完了するまでは、画面上部に「取得中」と表示されます。')}
<h1>入出力・同期</h1>
{status_html}
<p>現在の蔵書: 全 {st['total']} 件 / 拡張メタ収集済み {st['enriched']} 件</p>
<h2>import</h2>
<form method="post" action="/data/import" enctype="multipart/form-data">
<p><input type="file" name="file"> (CSV または JSON)</p>
<p>または貼り付け:<br><textarea name="text" rows="6" cols="80"></textarea></p>
<p><label class="f">形式</label>
<select name="format"><option value="csv">CSV</option><option value="json">JSON</option></select>
<input type="text" name="note" placeholder="メモ (例: 週次再取得)">
<button class="btn" type="submit">取り込む</button></p>
</form>
<h2>export</h2>
<p><a class="btn" href="/data/export.json">JSON で書き出す</a>
<a class="btn sub" href="/data/export.csv">CSV で書き出す</a></p>
<h2>依頼</h2>
<form class="inline" method="post" action="/data/request-refresh">
<button class="btn sub" type="submit">再取得を依頼する</button></form>
<form class="inline" method="post" action="/data/request-enrichment">
<button class="btn sub" type="submit">拡張メタ収集を依頼する</button></form>
<h2>同期履歴</h2>
<table class="list"><tr><th>日時</th><th>種別</th><th>ソース</th><th>結果</th><th>メモ</th></tr>{run_rows}</table>"""
        return self._send(page("入出力・同期", body, _first(qs, "flash")))

    def _data_import(self, form, files):
        fmt = _first(form, "format", "csv")
        note = _first(form, "note")
        raw = files.get("file")
        text = raw.decode("utf-8-sig", "replace") if raw else _first(form, "text")
        if not text.strip():
            return self._redirect("/data?flash=取り込むデータがありません")
        if fmt == "json" or text.lstrip().startswith(("{", "[")):
            added, updated, skipped = importer.import_json_text(
                self.conn, text, note=note
            )
        else:
            added, updated, skipped = importer.import_csv_text(
                self.conn, text, note=note
            )
        return self._redirect(
            f"/data?flash=取り込み完了: 追加 {added} / 更新 {updated} / スキップ {skipped}"
        )

    def _guide_page(self):
        body = """
<h1>ガイド</h1>
<p>このアプリは FANZAブックス / FANZA同人 / DLsite の購入作品の目録を統合管理
するためのものです。閲覧は各公式サイトで行い、ここでは目録と整理だけを扱います
(作品本文や DRM には触れません)。</p>
<h2>データの流れ</h2>
<ol>
<li>コレクターが、利用者本人のログイン済みブラウザセッションで各サイトの
購入一覧を読み取り、共通スキーマの CSV を出力する (読み取り専用・低頻度・
メタデータのみ)。取得手順の詳細はリポジトリの COLLECTOR_GUIDE.md を参照。</li>
<li>このアプリの「入出力・同期」画面から CSV / JSON を import する。
(source, work_id) で upsert され、既読状態・メモ・タグ・本棚は保持される。</li>
<li>一覧で取れない情報 (公式ジャンル、シリーズ、発売日、ページ数) は
拡張メタとして少しずつ収集し、公式タグとして検索・絞り込みに使える。</li>
</ol>
<h2>安全上の原則</h2>
<ul>
<li>取得は自分のアカウントの購入分だけ、読み取り専用で行う</li>
<li>パスワードや Cookie をスクリプトやチャットに書かない</li>
<li>このアプリはデフォルトで localhost でのみ待ち受け、蔵書データは
ローカルの SQLite ファイルにのみ保存される</li>
</ul>"""
        return self._send(page("ガイド", body))


def main():
    host = os.environ.get("LIBRARY_HOST", "127.0.0.1")
    port = int(os.environ.get("LIBRARY_PORT", "8765"))
    server = ThreadingHTTPServer((host, port), Handler)
    server.data_dir = db.default_data_dir()
    server.access_token = os.environ.get("LIBRARY_TOKEN") or None
    print(f"統合蔵書ライブラリ (スタンドアロン版): http://{host}:{port}/", flush=True)
    print(f"データディレクトリ: {server.data_dir}", flush=True)
    if server.access_token:
        print("アクセストークン認証: 有効", flush=True)
    worker = enrich_worker.start(server.data_dir)
    if worker is not None:
        print(
            "拡張メタ収集ワーカー: 有効"
            f" (間隔 {worker.interval_sec:g} 秒 / 日次上限 {worker.daily_max} 件、"
            "公開ページから少しずつ収集します)",
            flush=True,
        )
    else:
        print("拡張メタ収集ワーカー: 無効 (LIBRARY_ENRICH_DISABLE=1)", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
