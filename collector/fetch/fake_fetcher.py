#!/usr/bin/env python3
"""フェッチャー (テスト専用): ダミーの拡張メタ結果をでっち上げる。

run_collection.py の動作確認用。本物の取得は行わず、拡張メタ収集
ジョブの先頭最大3件について、最小限の妥当なダミー行
(series / release_date / page_count / meta_tags / enriched_at) を
結果 CSV に書く。再取得ジョブには使えない (終了コード 1)。

本番の取得に使ってはいけない。ダミー値がそのまま蔵書に記録される。
"""

import csv
import json
import os
import sys
from datetime import datetime, timezone

COLUMNS = [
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
    "meta_tags",
    "enriched_at",
]


def now_iso():
    return datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%dT%H:%M:%S%z")


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 2:
        print("使い方: fake_fetcher.py <job.json> <result.csv>", file=sys.stderr)
        return 2
    job_path, result_path = argv
    with open(job_path, encoding="utf-8") as fh:
        job = json.load(fh)
    if job.get("type") != "enrichment":
        print("fake_fetcher は拡張メタ収集ジョブ専用です", file=sys.stderr)
        return 1
    targets = job.get("targets", [])[:3]
    with open(result_path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=COLUMNS)
        writer.writeheader()
        for t in targets:
            writer.writerow(
                {
                    "source": t["source"],
                    "work_id": t["work_id"],
                    "title": t.get("title", ""),
                    "series": "テストシリーズ",
                    "release_date": "2020-01-01",
                    "page_count": 120,
                    "meta_tags": "テストタグ|フェイク取得",
                    "enriched_at": now_iso(),
                }
            )
    print(f"ダミー結果を書きました: {result_path} ({len(targets)} 件)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
