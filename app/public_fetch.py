"""ログイン不要の公開ページからの拡張メタ取得。

詳細ページのうち、ログインしなくても読める公開ページだけを対象にする
(項目マップの確定版は COLLECTOR_GUIDE.md を参照)。

- FANZA同人 / FANZAブックス (DMM): 唯一の関門は年齢確認。年齢確認ページへ
  飛ばされたら、ブラウザで「同意する」を押すのと同じ declared=yes の URL を
  1回辿って Cookie (age_check_done) を付け、再取得する。認証情報は扱わない。
  ブックスの購入日はログイン時のサイドバーにしか出ないため、この経路では
  取得しない (目録側・ログイン経由の収集で埋める項目)。
- DLsite: ゲート無し。作品ページに埋め込まれた SSR ペイロード
  (devalue 形式) を解決して発売日・シリーズを取り、ジャンルは
  ペイロード内データまたはジャンル欄の表示から取る。

停止条件 (検出したら BlockedError を送出し、呼び出し側は収集を止める):
- HTTP 403 / 429
- ログイン壁 (最終 URL が accounts.dmm.co.jp または /service/login を含む)
- CAPTCHA の痕跡

販売停止・削除済みの作品ページは NotFoundError、それ以外の取得・抽出の
失敗は FetchError を送出する。パーサは項目が欠けていても例外にせず、
取れた項目だけを返す (全項目が空の場合のみ FetchError)。
"""

import http.cookiejar
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from html import unescape

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    " (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
)
JST = timezone(timedelta(hours=9))

DMM_AGE_CHECK_URL = "https://www.dmm.co.jp/age_check/=/declared=yes/?rurl="


class FetchError(Exception):
    """取得または抽出に失敗した (再試行の余地がある)。"""


class BlockedError(FetchError):
    """停止条件に当たった。収集を中断すべき状態。"""


class NotFoundError(FetchError):
    """作品ページが存在しない (販売停止・削除済み)。"""


_CAPTCHA_MARKERS = (
    "g-recaptcha",
    "h-captcha",
    "recaptcha/api",
    "hcaptcha.com",
    "ロボットではありません",
)

_NOT_FOUND_MARKERS = (
    "お探しのページは見つかりませんでした",
    "お探しのページが見つかりません",
    "ページが見つかりませんでした",
)


class Session:
    """Cookie を保持する取得セッション。年齢確認は自動で1回だけ通す。"""

    def __init__(self):
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def _get(self, url):
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept-Language": "ja,en;q=0.5",
            },
        )
        try:
            with self._opener.open(req, timeout=30) as resp:
                final_url = resp.geturl()
                raw = resp.read()
                charset = resp.headers.get_content_charset() or "utf-8"
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 429):
                raise BlockedError(f"HTTP {exc.code}: {url}") from exc
            if exc.code in (404, 410):
                raise NotFoundError(f"HTTP {exc.code}: {url}") from exc
            raise FetchError(f"HTTP {exc.code}: {url}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise FetchError(f"{type(exc).__name__}: {url}: {exc}") from exc
        try:
            text = raw.decode(charset, "replace")
        except (LookupError, UnicodeDecodeError):
            text = raw.decode("utf-8", "replace")
        return final_url, text

    def fetch(self, url):
        """公開ページの HTML を返す。DMM の年齢確認は自動で通す。"""
        final_url, html = self._get(url)
        if "age_check" in final_url:
            self._declare_age(url)
            final_url, html = self._get(url)
            if "age_check" in final_url:
                raise BlockedError(f"年齢確認を通過できませんでした: {url}")
        self._check_blocked(url, final_url, html)
        return html

    def _declare_age(self, target_url):
        gate = DMM_AGE_CHECK_URL + urllib.parse.quote(target_url, safe="")
        try:
            self._get(gate)
        except NotFoundError:
            pass  # ゲート側の 404 は致命的でない (本体の取得結果で判定する)

    @staticmethod
    def _check_blocked(url, final_url, html):
        if "accounts.dmm.co.jp" in final_url or "/service/login" in final_url:
            raise BlockedError(
                f"ログイン壁に当たりました: {url} -> {final_url}"
            )
        if any(marker in html for marker in _CAPTCHA_MARKERS):
            raise BlockedError(f"CAPTCHA を検出しました: {url}")


# ---------------------------------------------------------------------------
# 共通の抽出ヘルパー
# ---------------------------------------------------------------------------

_COMMENT_RE = re.compile(r"<!--.*?-->", re.S)
_TAG_RE = re.compile(r"<[^>]+>")
_DATE_RE = re.compile(r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})")


def _text(fragment):
    """HTML 断片をプレーンテキスト化する。"""
    text = _TAG_RE.sub(" ", _COMMENT_RE.sub("", fragment or ""))
    return re.sub(r"\s+", " ", unescape(text)).strip()


def _date_value(text):
    m = _DATE_RE.search(text or "")
    if not m:
        return None
    return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"


def _empty_result():
    return {
        "release_date": None,
        "page_count": None,
        "series": None,
        "meta_tags": [],
    }


def _require_any(result, what):
    if (
        result["release_date"] is None
        and result["page_count"] is None
        and result["series"] is None
        and not result["meta_tags"]
    ):
        raise FetchError(f"{what}: 項目を抽出できませんでした")
    return result


# ---------------------------------------------------------------------------
# DMM (FANZA同人 / FANZAブックス)
#
# どちらのサイトも作品情報は <dt>ラベル</dt><dd>値</dd> の並びで出る
# (クラス名はサイト・時期で変わるため、ラベル文字列で引く)。
# ---------------------------------------------------------------------------

_DT_DD_RE = re.compile(r"<dt[^>]*>(.*?)</dt>\s*<dd[^>]*>(.*?)</dd>", re.S)
_A_RE = re.compile(r"<a[^>]*>(.*?)</a>", re.S)


def _dmm_info_map(html):
    info = {}
    for dt, dd in _DT_DD_RE.findall(html):
        label = _text(dt)
        if label and label not in info:
            info[label] = dd
    return info


def _parse_dmm(html):
    info = _dmm_info_map(html)
    if not info:
        if any(marker in html for marker in _NOT_FOUND_MARKERS):
            raise NotFoundError("作品ページが見つかりません (DMM)")
        raise FetchError("作品情報の項目が見つかりませんでした (DMM)")
    result = _empty_result()
    if "配信開始日" in info:
        result["release_date"] = _date_value(_text(info["配信開始日"]))
    if "ページ数" in info:
        m = re.search(r"(\d[\d,]*)", _text(info["ページ数"]))
        if m:
            result["page_count"] = int(m.group(1).replace(",", ""))
    if "シリーズ名" in info:
        result["series"] = _text(info["シリーズ名"]) or None
    if "ジャンル" in info:
        tags = [_text(a) for a in _A_RE.findall(info["ジャンル"])]
        tags = [t for t in tags if t]
        if not tags:
            tags = [
                t
                for t in re.split(r"[\s、,]+", _text(info["ジャンル"]))
                if t
            ]
        result["meta_tags"] = tags
    return _require_any(result, "DMM")


def parse_doujin(html):
    """FANZA同人の作品詳細ページを解析する。"""
    return _parse_dmm(html)


def parse_books(html):
    """FANZAブックスの商品ページを解析する (購入日は対象外)。"""
    return _parse_dmm(html)


# ---------------------------------------------------------------------------
# DLsite
#
# 作品ページの SSR ペイロード (devalue 形式: 値が全て配列へのインデックスに
# なっているフラットな配列) を解決する。発売日は release_date (Unix 時刻)、
# シリーズは title.title_name。ジャンルはペイロード内の genre 系データ、
# 無ければジャンル欄の表示から取る。
# ---------------------------------------------------------------------------

_SCRIPT_RE = re.compile(r"<script[^>]*>(.*?)</script>", re.S)
_SPECIAL_FORMS = ("ShallowReactive", "Reactive", "Ref", "ShallowRef")


def _dlsite_payload(html):
    for body in _SCRIPT_RE.findall(html):
        body = body.strip()
        if not body.startswith("["):
            continue
        try:
            data = json.loads(body)
        except ValueError:
            continue
        if isinstance(data, list) and any(
            isinstance(el, dict) and "product_id" in el and "release_date" in el
            for el in data
        ):
            return data
    return None


def _resolve(payload, idx, _path=None):
    """devalue 形式のインデックス参照を再帰的に実体化する。"""
    if not isinstance(idx, int) or idx < 0 or idx >= len(payload):
        return idx
    value = payload[idx]
    if isinstance(value, dict):
        if _path is not None and idx in _path:
            return None
        path = (_path or set()) | {idx}
        return {
            key: _resolve(payload, v, path) if isinstance(v, int) else v
            for key, v in value.items()
        }
    if isinstance(value, list):
        if value and isinstance(value[0], str) and value[0] in _SPECIAL_FORMS:
            return _resolve(payload, value[1], _path) if len(value) > 1 else None
        if _path is not None and idx in _path:
            return None
        path = (_path or set()) | {idx}
        return [
            _resolve(payload, v, path) if isinstance(v, int) else v
            for v in value
        ]
    return value


def _series_from_json_ld(html):
    """パンくず (BreadcrumbList) の「…シリーズ」からシリーズ名を取る予備経路。"""
    for body in _SCRIPT_RE.findall(html):
        body = body.strip()
        if '"BreadcrumbList"' not in body:
            continue
        try:
            data = json.loads(body)
        except ValueError:
            continue
        items = data.get("itemListElement") or []
        names = [
            (item.get("name") or "").strip()
            for item in items
            if isinstance(item, dict)
        ]
        for name in names[:-1]:  # 末尾は作品自身なので除く
            if name.endswith("シリーズ") and len(name) > len("シリーズ"):
                return name[: -len("シリーズ")]
    return None


def _genre_texts(fragment):
    """ジャンル欄の断片からタグ文字列を取り、文らしい混入物を除く。"""
    texts = [_text(a) for a in _A_RE.findall(fragment)]
    if not texts:
        texts = [_text(fragment)]
    tags = []
    for text in texts:
        text = text.lstrip("#").strip()
        if not text:
            continue
        # キャンペーン文言のような「タグでない文字列」を除外する
        if len(text) > 25 or "。" in text or "！" in text or "…" in text:
            continue
        tags.append(text)
    return tags


def _payload_genre_list(payload, el, key):
    """ペイロードの dict の genre 系キーを解決し、タグ文字列のリストにする。"""
    value = el.get(key)
    if not isinstance(value, int):
        return []
    resolved = _resolve(payload, value)
    if not isinstance(resolved, list):
        return []
    tags = []
    for item in resolved:
        if isinstance(item, str):
            tags.append(item)
        elif isinstance(item, dict):
            name = item.get("name") or item.get("genre_name")
            if name:
                tags.append(str(name))
    return [
        t
        for t in (tag.strip().lstrip("#") for tag in tags)
        if t and len(t) <= 25 and "。" not in t and "！" not in t
    ]


def _dlsite_genres(payload, html):
    # 1) ペイロード内の genre 系データ。本来のジャンルは "genres" キーに
    #    入る。"custom_genres" はキャンペーン文言等の混入物なので使わない
    for el in payload:
        if isinstance(el, dict) and "genres" in el:
            tags = _payload_genre_list(payload, el, "genres")
            if tags:
                return tags
    for el in payload:
        if not isinstance(el, dict):
            continue
        for key in el:
            if (
                "genre" in key.lower()
                and key not in ("genres", "custom_genres")
            ):
                tags = _payload_genre_list(payload, el, key)
                if tags:
                    return tags
    # 2) ジャンル欄の表示 (表形式のページ)
    m = re.search(
        r"<(?:th|dt)[^>]*>\s*ジャンル\s*</(?:th|dt)>\s*<(?:td|dd)[^>]*>(.*?)</(?:td|dd)>",
        html,
        re.S,
    )
    if m:
        return _genre_texts(m.group(1))
    return []


def parse_dlsite(html):
    """DLsite の作品ページを解析する (page_count は構造化されていないため対象外)。"""
    payload = _dlsite_payload(html)
    if payload is None:
        if any(marker in html for marker in _NOT_FOUND_MARKERS):
            raise NotFoundError("作品ページが見つかりません (DLsite)")
        raise FetchError("作品データ (SSR ペイロード) が見つかりませんでした")
    work_idx = next(
        i
        for i, el in enumerate(payload)
        if isinstance(el, dict) and "product_id" in el and "release_date" in el
    )
    work = _resolve(payload, work_idx)
    if not isinstance(work, dict):
        raise FetchError("作品データを解決できませんでした (DLsite)")
    result = _empty_result()
    raw_date = work.get("release_date")
    if isinstance(raw_date, (int, float)) and raw_date > 0:
        result["release_date"] = datetime.fromtimestamp(
            raw_date, tz=JST
        ).strftime("%Y-%m-%d")
    elif isinstance(raw_date, str):
        result["release_date"] = _date_value(raw_date)
    title = work.get("title")
    if isinstance(title, dict):
        result["series"] = (title.get("title_name") or "").strip() or None
    if result["series"] is None:
        result["series"] = _series_from_json_ld(html)
    result["meta_tags"] = _dlsite_genres(payload, html)
    return _require_any(result, "DLsite")


PARSERS = {
    "fanza_doujin": parse_doujin,
    "fanza_books": parse_books,
    "dlsite": parse_dlsite,
}


def fetch_and_parse(session, source, url):
    """URL を取得してソース別のパーサで解析する。"""
    parser = PARSERS.get(source)
    if parser is None:
        raise FetchError(f"未対応のソースです: {source}")
    return parser(session.fetch(url))
