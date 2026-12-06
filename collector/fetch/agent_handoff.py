#!/usr/bin/env python3
"""フェッチャー (標準): ジョブを AI エージェントへ引き渡す。

スタンドアロン版の標準の取得方式はドキュメント方式であり、実際の
ブラウザ操作は COLLECTOR_GUIDE.md を読んだ AI エージェント (Muse 等)
が行う。このスクリプトはその橋渡しをする:

1. ランナーから渡されたジョブファイルを collection/inbox/ にコピーする
2. エージェントが拾うべき場所と、結果ファイルの置き場所を表示する
3. 終了コード 3 で終わる (ランナーは「引き渡し済み」として扱い、
   依頼を未処理のまま残す。エラーではない)

エージェント側の手順:
- inbox のジョブを読み、対象作品の詳細ページ (拡張メタ収集) または
  一覧ページ (再取得) を、利用者のログイン済みブラウザで読み取り専用に
  取得する。停止条件に当たったら結果を作らず、その旨を所有者に報告する
- 結果を CSV / JSON で、表示された結果ファイルのパスに置く
- run_collection.py を再実行する (結果が取り込まれ、依頼が完了になる)
"""

import json
import os
import shutil
import sys


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 2:
        print("使い方: agent_handoff.py <job.json> <result.csv>", file=sys.stderr)
        return 2
    job_path, result_path = argv
    with open(job_path, encoding="utf-8") as fh:
        job = json.load(fh)
    inbox_dir = os.path.join(os.path.dirname(os.path.abspath(job_path)), "inbox")
    os.makedirs(inbox_dir, exist_ok=True)
    inbox_path = os.path.join(inbox_dir, os.path.basename(job_path))
    shutil.copyfile(job_path, inbox_path)

    kind_label = "再取得" if job.get("type") == "refresh" else "拡張メタ収集"
    print("ジョブを AI エージェントへ引き渡しました。")
    print(f"  種別: {kind_label} / 対象: {len(job.get('targets', []))} 件"
          f" / ソース: {', '.join(job.get('sources') or [])}")
    print(f"  ジョブ (inbox): {inbox_path}")
    print("エージェントへの依頼内容:")
    print("  COLLECTOR_GUIDE.md の手順で、利用者のログイン済みブラウザを")
    print("  読み取り専用で操作し、このジョブの対象分を取得してください。")
    print("  停止条件 (ログイン切れ・CAPTCHA・403/429 等) に当たったら")
    print("  結果を作らず、どこで止まったかを所有者に報告してください。")
    print(f"  結果ファイルの置き場所: {result_path}")
    print("  結果を置いたら run_collection.py を再実行すると取り込まれます。")
    return 3


if __name__ == "__main__":
    raise SystemExit(main())
