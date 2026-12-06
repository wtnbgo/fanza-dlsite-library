#!/usr/bin/env python3
"""収集ランナー: アプリに記録された再取得 / 拡張メタ収集の依頼を処理する。

スタンドアロン版アプリは依頼 (sync_runs の refresh_request /
enrichment_request) を記録するだけで、取得そのものは行わない。
このランナーが未処理の依頼を読み、対象を決めてジョブファイルを作り、
外部のフェッチャーコマンドに渡し、返ってきた結果 CSV / JSON を
アプリへ取り込むところまでを担う。

フェッチャー契約 (詳細は collector/README.md と SCHEDULING.md):

    <fetch-cmd> <job.json> <result.csv>

- 終了コード 0 かつ結果ファイルがあれば取り込み、完了を sync_runs に
  記録する (kind='import'。アプリ画面の「取得中」表示はこの記録で消える)
- 終了コード 3 は「引き渡し済み」(同梱の agent_handoff.py)。
  依頼は未処理のまま残り、エラーとして扱わない
- それ以外の終了コード、または結果ファイルが無い場合は失敗として
  ログに残し、依頼は未処理のままにする

使い方:

    python3 collector/run_collection.py --once [--limit 20] \
        [--fetch-cmd "コマンド"] [--data-dir DIR] [--inbox DIR] [--dry-run]

フェッチャーは --fetch-cmd か環境変数 LIBRARY_FETCH_CMD で指定する。
未指定の場合は同梱の agent_handoff.py (AI エージェントへの引き渡し) を使う。
スケジューラ (systemd timer / タスクスケジューラ / launchd) からは
--once を付けて定期実行する想定。deploy/ に設定サンプルがある。

受信箱 (inbox) の自動取り込み:

依頼処理の前に、受信箱フォルダ (既定は <データディレクトリ>/collection/inbox、
環境変数 LIBRARY_INBOX_DIR か --inbox で変更可) にある
library-*.csv / library-*.json (Chrome 拡張機能などのコレクターの
出力ファイル) をファイル名順に取り込む。取り込みに成功したファイルは
inbox/processed/ へ移動して保管し、失敗したファイルはその場に残して
エラーをログに記録する (その場合の終了コードは 1)。取り込みは
(source, work_id) の upsert なので、同じファイルの再取り込みは安全。
"""

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
from datetime import datetime

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from app import db, importer  # noqa: E402

REQUEST_KINDS = ("refresh_request", "enrichment_request")
HANDOFF_EXIT_CODE = 3
# 結果行で空なら既存レコードの値を補う目録項目 (import の UPDATE は
# 行の値で上書きするため、拡張メタだけの結果で既存値を消さないように)
CATALOG_FIELDS = (
    "title",
    "creator",
    "category",
    "purchase_date",
    "cover_url",
    "detail_url",
)


def timestamp():
    return datetime.now().strftime("%Y%m%d-%H%M%S")


class Runner:
    def __init__(self, data_dir, fetch_cmd, limit, dry_run=False, inbox_dir=None):
        self.data_dir = data_dir
        self.collection_dir = os.path.join(data_dir, "collection")
        self.inbox_dir = inbox_dir or os.path.join(
            self.collection_dir, "inbox"
        )
        self.fetch_cmd = fetch_cmd
        self.limit = limit
        self.dry_run = dry_run
        self._log_fh = None

    # -- ログ --
    def log(self, message):
        line = f"[{db.now_iso()}] {message}"
        print(line, flush=True)
        if self.dry_run:
            return
        if self._log_fh is None:
            os.makedirs(self.collection_dir, exist_ok=True)
            self._log_fh = open(
                os.path.join(self.collection_dir, "runner.log"),
                "a",
                encoding="utf-8",
            )
        self._log_fh.write(line + "\n")
        self._log_fh.flush()

    def close(self):
        if self._log_fh is not None:
            self._log_fh.close()
            self._log_fh = None

    # -- 依頼の判定 (app/web.py の _sync_status と同じ規則) --
    def pending_requests(self, conn):
        last_import = conn.execute(
            "SELECT MAX(id) FROM sync_runs WHERE kind = 'import'"
        ).fetchone()[0]
        rows = conn.execute(
            "SELECT * FROM sync_runs"
            " WHERE kind IN ('refresh_request', 'enrichment_request')"
            " AND id > ? ORDER BY id ASC",
            (last_import or 0,),
        ).fetchall()
        return [dict(r) for r in rows]

    # -- 対象選定 --
    def enrichment_targets(self, conn):
        rows = conn.execute(
            "SELECT source, work_id, title, detail_url FROM works"
            " WHERE enriched_at IS NULL"
            " ORDER BY (purchase_date IS NULL) ASC, purchase_date DESC,"
            " first_seen_at ASC LIMIT ?",
            (self.limit,),
        ).fetchall()
        return [dict(r) for r in rows]

    # -- ジョブ実行 --
    def write_job(self, job):
        os.makedirs(self.collection_dir, exist_ok=True)
        suffix = job["type"]
        if job.get("source"):
            suffix += f"-{job['source']}"
        name = f"job-{timestamp()}-{suffix}.json"
        path = os.path.join(self.collection_dir, name)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(job, fh, ensure_ascii=False, indent=1)
        return path

    def run_fetcher(self, job_path, result_path):
        cmd = shlex.split(self.fetch_cmd) + [job_path, result_path]
        self.log(f"フェッチャー実行: {' '.join(cmd)}")
        proc = subprocess.run(cmd, capture_output=True, text=True)
        for line in (proc.stdout or "").splitlines():
            self.log(f"  [fetcher] {line}")
        for line in (proc.stderr or "").splitlines():
            self.log(f"  [fetcher/stderr] {line}")
        return proc.returncode

    def apply_result(self, conn, result_path, job_label):
        """結果ファイルを取り込み、(追加, 更新) を返す。行が無ければ None。"""
        with open(result_path, encoding="utf-8-sig") as fh:
            text = fh.read()
        if text.lstrip()[:1] in ("{", "["):
            rows = importer.rows_from_json(text)
        else:
            rows = importer.rows_from_csv(text)
        valid, seen, enriched_keys = [], set(), []
        for row in rows:
            if row is None or row["source"] not in db.SOURCES:
                continue
            key = (row["source"], row["work_id"])
            if key in seen:
                continue
            seen.add(key)
            existing = conn.execute(
                "SELECT * FROM works WHERE source = ? AND work_id = ?", key
            ).fetchone()
            if existing is not None:
                for field in CATALOG_FIELDS:
                    if not row.get(field):
                        row[field] = existing[field]
            if row.get("enriched_at"):
                enriched_keys.append((key, row["enriched_at"]))
            valid.append(row)
        if not valid:
            return None
        added, updated, _ = importer.import_rows(
            conn, valid, note=f"run_collection: {job_label}"
        )
        # import の UPDATE 経路は enriched_at を触らないため、結果に
        # enriched_at が明記された作品にはここで収集済み印を付ける
        for (source, work_id), enriched_at in enriched_keys:
            conn.execute(
                "UPDATE works SET enriched_at = ?"
                " WHERE source = ? AND work_id = ?",
                (enriched_at, source, work_id),
            )
        conn.commit()
        return added, updated

    def run_job(self, conn, job):
        """1ジョブを実行し、'done' / 'handoff' / 'failed' を返す。"""
        job_path = self.write_job(job)
        result_path = os.path.splitext(job_path)[0] + ".result.csv"
        self.log(
            f"ジョブ作成: {job_path} (type={job['type']},"
            f" 対象 {len(job['targets'])} 件)"
        )
        code = self.run_fetcher(job_path, result_path)
        if code == HANDOFF_EXIT_CODE:
            self.record_handoff(job, job_path)
            self.log(
                "フェッチャーへ引き渡しました。依頼は未処理のまま残ります"
                " (結果が用意できたら再実行してください)。"
            )
            return "handoff"
        if code != 0:
            self.log(f"フェッチャーが異常終了しました (exit {code})。依頼は未処理のままです。")
            return "failed"
        if not os.path.exists(result_path):
            self.log("結果ファイルがありません。依頼は未処理のままです。")
            return "failed"
        outcome = self.apply_result(conn, result_path, os.path.basename(job_path))
        if outcome is None:
            self.log("結果ファイルに取り込める行がありませんでした。依頼は未処理のままです。")
            return "failed"
        added, updated = outcome
        self.log(f"取り込み完了: 追加 {added} / 更新 {updated} (結果: {result_path})")
        return "done"

    def record_handoff(self, job, job_path):
        state_path = os.path.join(self.collection_dir, "state.json")
        state = {}
        if os.path.exists(state_path):
            try:
                with open(state_path, encoding="utf-8") as fh:
                    state = json.load(fh)
            except (OSError, json.JSONDecodeError):
                state = {}
        state["last_handoff"] = {
            "at": db.now_iso(),
            "type": job["type"],
            "source": job.get("source"),
            "targets": len(job["targets"]),
            "job": job_path,
        }
        with open(state_path, "w", encoding="utf-8") as fh:
            json.dump(state, fh, ensure_ascii=False, indent=1)

    # -- 依頼ごとの処理 (戻り値: 'done' / 'handoff' / 'failed') --
    def process_refresh(self, conn, request):
        sources = [
            s.strip()
            for s in (request.get("source") or "").split(",")
            if s.strip() in db.SOURCES
        ]
        if not sources:
            sources = list(db.SOURCES)
        self.log(
            f"再取得依頼 #{request['id']} を処理します (ソース: {', '.join(sources)})"
        )
        for source in sources:
            job = {
                "type": "refresh",
                "source": source,
                "sources": [source],
                "targets": [],
            }
            status = self.run_job(conn, job)
            if status != "done":
                return status
        return "done"

    def process_enrichment(self, conn, request):
        targets = self.enrichment_targets(conn)
        self.log(
            f"拡張メタ収集依頼 #{request['id']} を処理します"
            f" (未収集 {len(targets)} 件が今回の対象、上限 {self.limit})"
        )
        if not targets:
            # 対象が無ければ 0 件の import 記録で依頼を完了扱いにする
            importer.import_rows(
                conn, [], note="run_collection: 拡張メタ収集の対象なし"
            )
            self.log("未収集の作品はありません。依頼を完了として記録しました。")
            return "done"
        job = {
            "type": "enrichment",
            "source": None,
            "sources": sorted({t["source"] for t in targets}),
            "targets": targets,
        }
        return self.run_job(conn, job)

    # -- 受信箱 (inbox) の自動取り込み --
    def inbox_files(self):
        """取り込み対象の library-*.csv / library-*.json をファイル名順に返す。"""
        if not os.path.isdir(self.inbox_dir):
            return []
        paths = []
        for name in sorted(os.listdir(self.inbox_dir)):
            if not name.startswith("library-"):
                continue
            if not name.lower().endswith((".csv", ".json")):
                continue
            path = os.path.join(self.inbox_dir, name)
            if os.path.isfile(path):
                paths.append(path)
        return paths

    def scan_inbox(self, conn):
        """受信箱のファイルを順に取り込む。失敗があれば 1、無ければ 0。"""
        files = self.inbox_files()
        if not files:
            return 0
        self.log(
            f"受信箱 ({self.inbox_dir}) の取り込み対象: {len(files)} 件"
        )
        failed = False
        for path in files:
            name = os.path.basename(path)
            try:
                outcome = self.apply_result(conn, path, f"inbox: {name}")
            except Exception as exc:  # noqa: BLE001 - 解析エラー等を記録して継続
                self.log(
                    f"受信箱の取り込みに失敗しました: {name} ({exc})。"
                    "ファイルは受信箱に残します。"
                )
                failed = True
                continue
            if outcome is None:
                self.log(
                    f"受信箱の取り込みに失敗しました: {name}"
                    " (取り込める行がありません)。"
                    "ファイルは受信箱に残します。"
                )
                failed = True
                continue
            added, updated = outcome
            dest = self._archive_inbox_file(path)
            if dest is None:
                failed = True
                continue
            self.log(
                f"受信箱から取り込みました: {name}"
                f" (追加 {added} / 更新 {updated}) → {dest}"
            )
        return 1 if failed else 0

    def _archive_inbox_file(self, path):
        """取り込み済みファイルを受信箱の processed/ へ移動する。"""
        processed_dir = os.path.join(self.inbox_dir, "processed")
        name = os.path.basename(path)
        dest = os.path.join(processed_dir, f"{timestamp()}-{name}")
        try:
            os.makedirs(processed_dir, exist_ok=True)
            counter = 1
            base = dest
            while os.path.exists(dest):
                counter += 1
                dest = f"{base}.{counter}"
            shutil.move(path, dest)
        except OSError as exc:
            self.log(
                f"取り込み済みファイルの移動に失敗しました: {name} ({exc})。"
                "取り込み自体は完了しています (再取り込みは安全です)。"
            )
            return None
        return dest

    # -- 全体 --
    def run(self, conn):
        exit_code = self.scan_inbox(conn)
        pending = self.pending_requests(conn)
        if not pending:
            self.log("未処理の依頼はありません。")
            return exit_code
        self.log(f"未処理の依頼: {len(pending)} 件")
        while True:
            pending = self.pending_requests(conn)
            if not pending:
                break
            request = pending[0]
            if request["kind"] == "refresh_request":
                status = self.process_refresh(conn, request)
            else:
                status = self.process_enrichment(conn, request)
            if status != "done":
                # 失敗・引き渡しのときは後続の依頼を処理しない。
                # 後続の取り込みが未完了の依頼まで「完了」扱いに
                # してしまうのを防ぐため。引き渡しは正常系なので
                # 終了コードは 0、失敗のときだけ 1 にする。
                if status == "failed":
                    exit_code = 1
                break
        return exit_code

    def plan(self, conn):
        """--dry-run: 計画だけを表示する (ファイル・DB は変更しない)。"""
        pending = self.pending_requests(conn)
        print(f"データディレクトリ: {self.data_dir}")
        print(f"フェッチャー: {self.fetch_cmd}")
        inbox = self.inbox_files()
        if inbox:
            print(f"受信箱 ({self.inbox_dir}) の取り込み予定: {len(inbox)} 件")
            for path in inbox:
                print(
                    f"- {os.path.basename(path)} を取り込み、"
                    "processed/ へ移動します"
                )
        else:
            print("受信箱に取り込み対象ファイルはありません。")
        if not pending:
            print("未処理の依頼はありません。")
            return 0
        for request in pending:
            if request["kind"] == "refresh_request":
                sources = [
                    s.strip()
                    for s in (request.get("source") or "").split(",")
                    if s.strip() in db.SOURCES
                ] or list(db.SOURCES)
                print(
                    f"- 再取得依頼 #{request['id']}: ソース {sources} ごとに"
                    " ジョブを作成しフェッチャーを呼びます"
                )
            else:
                targets = self.enrichment_targets(conn)
                print(
                    f"- 拡張メタ収集依頼 #{request['id']}: 未収集"
                    f" {len(targets)} 件 (上限 {self.limit}) を対象に"
                    " ジョブを作成しフェッチャーを呼びます"
                )
                for t in targets[:5]:
                    print(f"    例: {t['source']}/{t['work_id']} {t['title']}")
        return 0


class Lock:
    """データディレクトリ内のロックファイルによる単一実行の保証。"""

    def __init__(self, data_dir):
        self.path = os.path.join(data_dir, "run_collection.lock")
        self.acquired = False

    def acquire(self):
        for _ in range(2):
            try:
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                if self._is_stale():
                    os.unlink(self.path)
                    continue
                return False
            with os.fdopen(fd, "w") as fh:
                fh.write(str(os.getpid()))
            self.acquired = True
            return True
        return False

    def _is_stale(self):
        try:
            with open(self.path, encoding="utf-8") as fh:
                pid = int(fh.read().strip())
            os.kill(pid, 0)
            return False
        except (OSError, ValueError):
            return True

    def release(self):
        if self.acquired:
            try:
                os.unlink(self.path)
            except OSError:
                pass
            self.acquired = False


def default_fetch_cmd():
    handoff = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "fetch", "agent_handoff.py"
    )
    return f"{shlex.quote(sys.executable)} {shlex.quote(handoff)}"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--once",
        action="store_true",
        help="現在の未処理依頼を1回分処理して終了する (スケジューラ用)",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=20,
        help="1回の拡張メタ収集で対象にする最大件数 (既定 20)",
    )
    parser.add_argument(
        "--fetch-cmd",
        default=None,
        help="フェッチャーコマンド (既定: 環境変数 LIBRARY_FETCH_CMD、"
        "無ければ同梱の agent_handoff.py)",
    )
    parser.add_argument(
        "--data-dir",
        default=None,
        help="アプリのデータディレクトリ (既定: 環境変数 LIBRARY_DATA_DIR または app/data)",
    )
    parser.add_argument(
        "--inbox",
        default=None,
        help="受信箱フォルダ (既定: 環境変数 LIBRARY_INBOX_DIR、"
        "無ければ <データディレクトリ>/collection/inbox)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="計画だけを表示し、ファイルも DB も変更しない",
    )
    args = parser.parse_args(argv)

    data_dir = args.data_dir or db.default_data_dir()
    fetch_cmd = (
        args.fetch_cmd or os.environ.get("LIBRARY_FETCH_CMD") or default_fetch_cmd()
    )
    inbox_dir = (
        args.inbox
        or os.environ.get("LIBRARY_INBOX_DIR")
        or os.path.join(data_dir, "collection", "inbox")
    )
    runner = Runner(
        data_dir, fetch_cmd, args.limit, dry_run=args.dry_run, inbox_dir=inbox_dir
    )
    if args.dry_run:
        conn = db.connect(data_dir)
        try:
            return runner.plan(conn)
        finally:
            conn.close()
    os.makedirs(data_dir, exist_ok=True)
    lock = Lock(data_dir)
    if not lock.acquire():
        print(
            "別の run_collection.py が実行中のため終了します"
            f" (ロック: {lock.path})",
            file=sys.stderr,
        )
        return 1
    conn = db.connect(data_dir)
    try:
        runner.log("収集ランナーを開始します")
        code = runner.run(conn)
        runner.log(f"収集ランナーを終了します (exit {code})")
        return code
    finally:
        conn.close()
        runner.close()
        lock.release()


if __name__ == "__main__":
    raise SystemExit(main())
