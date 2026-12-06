"""公開ページからの拡張メタ収集ワーカー (サーバ内蔵バックグラウンド)。

サーバが動いている間、未収集の作品を購入日の新しい順に少しずつ処理する。
取得はログイン不要の公開ページのみ (app/public_fetch.py)。ブックスの
購入日のようなログイン時しか見えない項目は対象にしない。

環境変数:
    LIBRARY_ENRICH_DISABLE=1     ワーカーを起動しない
    LIBRARY_ENRICH_INTERVAL_SEC  作品間の間隔 (既定 240 秒、±25% の揺らぎ)
    LIBRARY_ENRICH_DAILY_MAX     1日の収集上限 (既定 60 件。達したら翌日まで待つ)

失敗した作品は enrichment_attempts に記録し、5回失敗するか販売停止が
確定したら gave_up として以降の対象から外す。停止条件 (403/429・
ログイン壁・CAPTCHA) に当たったら、その旨をログに残してワーカーを
停止する (サーバ自体は動き続ける。再開はサーバの再起動)。
"""

import os
import random
import threading
import time
from datetime import date, datetime, time as dtime, timedelta

from . import db, importer, public_fetch

MAX_ATTEMPTS = 5


def log(message):
    print(f"[enrich] {message}", flush=True)


def detail_url_for(work):
    """作品の公開詳細ページ URL を決める。

    蔵書に保存された detail_url は購入者向けページ (同人のマイライブラリ、
    DLsite Play) のことがあり、ログインなしでは読めない。公開ページが
    work_id から組み立てられるソースはそちらを使い、ブックスだけは
    保存済みの商品ページ URL をそのまま使う。
    """
    work_id = work["work_id"]
    if work["source"] == "fanza_doujin":
        return f"https://www.dmm.co.jp/dc/doujin/-/detail/=/cid={work_id}/"
    if work["source"] == "dlsite":
        if work_id.startswith("VJ"):
            return f"https://www.dlsite.com/pro/work/=/product_id/{work_id}.html"
        return f"https://www.dlsite.com/maniax/work/=/product_id/{work_id}.html"
    return work["detail_url"] or None


def next_work(conn):
    """次に処理する未収集の作品を1件返す (無ければ None)。"""
    row = conn.execute(
        "SELECT w.* FROM works w"
        " LEFT JOIN enrichment_attempts a ON a.work_id = w.id"
        " WHERE w.enriched_at IS NULL AND COALESCE(a.gave_up, 0) = 0"
        " ORDER BY (w.purchase_date IS NULL), w.purchase_date DESC, w.id"
        " LIMIT 1"
    ).fetchone()
    return dict(row) if row is not None else None


def _record_failure(conn, work_pk, give_up_now=False):
    row = conn.execute(
        "SELECT attempts FROM enrichment_attempts WHERE work_id = ?",
        (work_pk,),
    ).fetchone()
    attempts = (row[0] if row else 0) + 1
    gave_up = 1 if (give_up_now or attempts >= MAX_ATTEMPTS) else 0
    conn.execute(
        "INSERT INTO enrichment_attempts"
        " (work_id, attempts, last_attempt_at, gave_up)"
        " VALUES (?, ?, ?, ?)"
        " ON CONFLICT(work_id) DO UPDATE SET"
        " attempts = excluded.attempts,"
        " last_attempt_at = excluded.last_attempt_at,"
        " gave_up = excluded.gave_up",
        (work_pk, attempts, db.now_iso(), gave_up),
    )
    conn.commit()
    return attempts, gave_up


def enrich_work(conn, session, work):
    """1作品を収集する。結果は "done" / "failed" / "not_found" / "blocked"。

    BlockedError の場合は呼び出し側 (ワーカー) が停止を判断するため、
    ここでは "blocked" を返し、試行回数には数えない。
    """
    label = f"{work['source']}/{work['work_id']} 「{work['title']}」"
    url = detail_url_for(work)
    try:
        if not url:
            raise public_fetch.FetchError("詳細 URL がありません")
        parsed = public_fetch.fetch_and_parse(session, work["source"], url)
    except public_fetch.BlockedError as exc:
        log(f"停止条件に当たりました: {label}: {exc}")
        return "blocked"
    except public_fetch.NotFoundError as exc:
        _record_failure(conn, work["id"], give_up_now=True)
        log(f"販売停止等のため対象から外しました: {label}: {exc}")
        return "not_found"
    except public_fetch.FetchError as exc:
        attempts, gave_up = _record_failure(conn, work["id"])
        suffix = " (上限に達したため対象から外しました)" if gave_up else ""
        log(f"収集に失敗しました ({attempts}/{MAX_ATTEMPTS}): {label}: {exc}{suffix}")
        return "failed"
    conn.execute(
        "UPDATE works SET series = COALESCE(?, series),"
        " release_date = COALESCE(?, release_date),"
        " page_count = COALESCE(?, page_count), enriched_at = ?"
        " WHERE id = ?",
        (
            parsed["series"],
            parsed["release_date"],
            parsed["page_count"],
            db.now_iso(),
            work["id"],
        ),
    )
    if parsed["meta_tags"]:
        importer.set_meta_tags(conn, work["id"], parsed["meta_tags"])
    conn.execute(
        "DELETE FROM enrichment_attempts WHERE work_id = ?", (work["id"],)
    )
    conn.commit()
    log(
        f"収集しました: {label}: 発売日 {parsed['release_date'] or '-'} /"
        f" ページ数 {parsed['page_count'] or '-'} /"
        f" シリーズ {parsed['series'] or '-'} /"
        f" タグ {len(parsed['meta_tags'])} 件"
    )
    return "done"


def enrich_next(conn, session):
    """次の未収集作品を1件処理する。対象が無ければ "idle" を返す。"""
    work = next_work(conn)
    if work is None:
        return "idle"
    return enrich_work(conn, session, work)


class EnrichWorker(threading.Thread):
    """間隔を空けながら少しずつ収集するデーモンスレッド。"""

    def __init__(self, data_dir, interval_sec=None, daily_max=None):
        super().__init__(name="enrich-worker", daemon=True)
        self.data_dir = data_dir
        self.interval_sec = (
            interval_sec
            if interval_sec is not None
            else float(os.environ.get("LIBRARY_ENRICH_INTERVAL_SEC", "240"))
        )
        self.daily_max = (
            daily_max
            if daily_max is not None
            else int(os.environ.get("LIBRARY_ENRICH_DAILY_MAX", "60"))
        )
        self._day = date.today()
        self._done_today = 0

    def _sleep(self, seconds):
        time.sleep(max(1.0, seconds))

    def _sleep_until_tomorrow(self):
        tomorrow = datetime.combine(
            date.today() + timedelta(days=1), dtime.min
        )
        seconds = (tomorrow - datetime.now()).total_seconds()
        log(
            f"本日の収集上限 ({self.daily_max} 件) に達しました。"
            "翌日まで待機します"
        )
        # 日付が変わるまで小刻みに眠る (時計の巻き戻し等にも耐える)
        while date.today() == self._day:
            self._sleep(min(900, max(1.0, seconds)))
            seconds = (tomorrow - datetime.now()).total_seconds()

    def run(self):
        conn = db.connect(self.data_dir)
        session = public_fetch.Session()
        log(
            f"開始しました (間隔 {self.interval_sec:g} 秒 /"
            f" 日次上限 {self.daily_max} 件)"
        )
        while True:
            if date.today() != self._day:
                self._day = date.today()
                self._done_today = 0
            if self._done_today >= self.daily_max:
                self._sleep_until_tomorrow()
                continue
            try:
                outcome = enrich_next(conn, session)
            except Exception as exc:  # 想定外でもスレッドを落とさない
                log(f"想定外のエラー: {type(exc).__name__}: {exc}")
                outcome = "failed"
            if outcome == "blocked":
                log(
                    "停止条件のため収集を中断しました。"
                    "再開するにはサーバを再起動してください"
                )
                return
            if outcome == "done":
                self._done_today += 1
            if outcome == "idle":
                self._sleep(600)
            else:
                jitter = random.uniform(0.75, 1.25)
                self._sleep(self.interval_sec * jitter)


def start(data_dir):
    """環境変数を見てワーカーを開始する。開始したらそのワーカー、しなければ None。"""
    if os.environ.get("LIBRARY_ENRICH_DISABLE") == "1":
        return None
    worker = EnrichWorker(data_dir)
    worker.start()
    return worker
