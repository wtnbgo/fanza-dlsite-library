"""スタンドアロン版の起動エントリ。

使い方 (リポジトリのルートから):

    python3 -m app.server

環境変数:
    LIBRARY_HOST      待ち受けホスト (既定 127.0.0.1)
    LIBRARY_PORT      待ち受けポート (既定 8765)
    LIBRARY_DATA_DIR  データディレクトリ (既定 app/data/)
    LIBRARY_TOKEN     設定すると全画面にトークン認証を要求する

    拡張メタ収集ワーカー (公開ページから少しずつ収集する内蔵スレッド):
    LIBRARY_ENRICH_DISABLE=1     ワーカーを起動しない
    LIBRARY_ENRICH_INTERVAL_SEC  作品間の間隔 (既定 240)
    LIBRARY_ENRICH_DAILY_MAX     1日の収集上限 (既定 60)
"""

from .web import main

if __name__ == "__main__":
    main()
