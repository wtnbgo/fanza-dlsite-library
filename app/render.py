"""HTML レンダリング。

取り込んだテキストは必ず html.escape してから埋め込む
(インポートデータ経由の HTML 注入を防ぐ。監査指摘への対応)。
"""

import html
from urllib.parse import urlencode

SOURCE_LABELS = {
    "fanza_books": "FANZAブックス",
    "fanza_doujin": "FANZA同人",
    "dlsite": "DLsite",
}

CSS = """
body { font-family: sans-serif; margin: 0; background: #f6f6f8; color: #222; }
header { background: #2b2b3a; color: #fff; padding: 10px 16px; }
header a { color: #fff; text-decoration: none; margin-right: 14px; }
header .title { font-weight: bold; font-size: 18px; }
main { padding: 16px; max-width: 1400px; margin: 0 auto; }
.help { background: #fff8e1; border: 1px solid #e0d9b0; padding: 6px 12px;
        margin-bottom: 12px; border-radius: 6px; }
.help summary { cursor: pointer; font-weight: bold; }
.filters { background: #fff; padding: 10px 12px; border-radius: 6px;
           margin-bottom: 12px; }
.filters input[type=text], .filters select { margin: 2px 4px 2px 0; }
.grid { display: grid; gap: 12px;
        grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); }
.grid.dense { gap: 8px;
        grid-template-columns: repeat(auto-fill, minmax(105px, 1fr)); }
.card { background: #fff; border-radius: 6px; padding: 8px; overflow: hidden; }
.card img { width: 100%; aspect-ratio: 3/4; object-fit: cover;
            background: #ddd; border-radius: 4px; }
.card .t { font-size: 13px; font-weight: bold; margin: 6px 0 2px; }
.card .m { font-size: 11px; color: #666; }
.dense .t { font-size: 11px; }
table.list { width: 100%; border-collapse: collapse; background: #fff; }
table.list td, table.list th { border-bottom: 1px solid #eee;
        padding: 6px 8px; font-size: 13px; text-align: left; }
table.list img { width: 40px; height: 54px; object-fit: cover; }
.btn { display: inline-block; background: #2b2b3a; color: #fff; border: none;
       padding: 5px 12px; border-radius: 4px; text-decoration: none;
       cursor: pointer; font-size: 13px; }
.btn.sub { background: #888; }
.btn.read { background: #b03a5b; }
.tag { display: inline-block; background: #e8e8f0; border-radius: 10px;
       padding: 1px 8px; font-size: 11px; margin: 1px 2px 1px 0; }
.pager { margin: 12px 0; }
.pager a { margin-right: 10px; }
form.inline { display: inline; }
label.f { font-size: 12px; color: #555; }
.flash { background: #e6f4ea; border: 1px solid #9ccc9c; padding: 8px 12px;
         border-radius: 6px; margin-bottom: 12px; }
"""


def esc(value):
    return html.escape("" if value is None else str(value), quote=True)


def page(title, body, flash=""):
    flash_html = f'<div class="flash">{esc(flash)}</div>' if flash else ""
    return f"""<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(title)} | 統合蔵書ライブラリ (スタンドアロン版)</title>
<style>{CSS}</style></head>
<body>
<header>
<span class="title">統合蔵書ライブラリ</span>
<a href="/">蔵書</a><a href="/shelves">本棚</a><a href="/tags">タグ</a>
<a href="/authors">作者</a><a href="/duplicates">重複</a>
<a href="/data">入出力・同期</a><a href="/guide">ガイド</a>
</header>
<main>{flash_html}{body}</main>
</body></html>"""


def help_box(text):
    return (
        '<details class="help"><summary>? この画面の使い方</summary>'
        f"<p>{text}</p></details>"
    )


def work_card(work, view, shelves):
    cover = (
        f'<img src="{esc(work["cover_url"])}" alt="" loading="lazy"'
        ' referrerpolicy="no-referrer">'
        if work.get("cover_url")
        else '<img alt="">'
    )
    read_link = (
        f'<a class="btn read" target="_blank" rel="noopener"'
        f' href="{esc(work["detail_url"])}">読む</a>'
        if work.get("detail_url")
        else ""
    )
    dense = view == "dense"
    meta = (
        f'{esc(SOURCE_LABELS.get(work["source"], work["source"]))}'
        f' / {esc(work["purchase_date"] or "")}'
    )
    if not dense:
        meta = (
            f'{esc(work["creator"])}<br>{meta}<br>{esc(work["category"])}'
            f' / {esc(work["read_status"])}'
        )
    return f"""<div class="card">
<label><input type="checkbox" name="sel" value="{work['id']}"> 選択</label>
<a href="/work/{work['id']}">{cover}</a>
<div class="t"><a href="/work/{work['id']}">{esc(work['title'])}</a></div>
<div class="m">{meta}</div>
<div style="margin-top:6px">{read_link}
<a class="btn sub" href="/work/{work['id']}">詳細</a></div>
</div>"""


def work_row(work):
    cover = (
        f'<img src="{esc(work["cover_url"])}" alt="" loading="lazy"'
        ' referrerpolicy="no-referrer">'
        if work.get("cover_url")
        else ""
    )
    read_link = (
        f'<a class="btn read" target="_blank" rel="noopener"'
        f' href="{esc(work["detail_url"])}">読む</a>'
        if work.get("detail_url")
        else ""
    )
    tags = "".join(f'<span class="tag">{esc(t)}</span>' for t in work["user_tags"])
    return f"""<tr>
<td><input type="checkbox" name="sel" value="{work['id']}"></td>
<td>{cover}</td>
<td><a href="/work/{work['id']}">{esc(work['title'])}</a><br>{tags}</td>
<td>{esc(work['creator'])}</td>
<td>{esc(SOURCE_LABELS.get(work['source'], work['source']))}</td>
<td>{esc(work['category'])}</td>
<td>{esc(work['purchase_date'] or '')}</td>
<td>{esc(work['read_status'])}</td>
<td>{read_link}</td>
</tr>"""


def list_url(params):
    clean = {k: v for k, v in params.items() if v not in ("", None)}
    return "/?" + urlencode(clean) if clean else "/"
