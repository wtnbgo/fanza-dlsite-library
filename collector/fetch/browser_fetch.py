"""取得ステップのモジュール境界 (意図的に未実装)。

このモジュールは「どのページをどう読むか」を実装しない。
サイトの構造は変わりやすく、取得手順は文書 (COLLECTOR_GUIDE.md) として
維持し、AI エージェントがそれを読んで利用者のログイン済みブラウザを
読み取り専用で操作する方式を標準とするためである (collector/README.md)。

独自の取得スクリプトを書く場合は、このモジュールと同じ契約で
差し替えること:

    fetch(source: str) -> str (出力 CSV のパス)

契約:
- 入力: 対象ソース ("fanza_books" / "fanza_doujin" / "dlsite")
- 前提: 利用者本人のログイン済みブラウザセッションが外側で用意されている。
  このモジュールにパスワード・Cookie 等の認証情報を渡してはならない
- 出力: templates/ と同じ列を持つ CSV ファイルのパスと、
  検証用サマリ (総件数・内訳・最古/最新の購入日) の表示
- 原則: 読み取り専用、低頻度、メタデータのみ、認証・DRM 回避なし
"""

import os
import sys

sys.path.insert(
    0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
)


def fetch(source):
    raise NotImplementedError(
        "取得ステップは意図的に未実装です。COLLECTOR_GUIDE.md の手順に従い、"
        "AI エージェントがログイン済みブラウザで取得するか、"
        "このモジュールを契約に沿った自作実装に差し替えてください。"
        "詳細は collector/README.md を参照。"
    )
