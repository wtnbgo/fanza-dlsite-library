"""スタンドアロン版の起動エントリ。

使い方 (リポジトリのルートから):

    python3 -m app.server

環境変数:
    LIBRARY_HOST      待ち受けホスト (既定 127.0.0.1)
    LIBRARY_PORT      待ち受けポート (既定 8765)
    LIBRARY_DATA_DIR  データディレクトリ (既定 app/data/)
    LIBRARY_TOKEN     設定すると全画面にトークン認証を要求する
"""

from .web import main

if __name__ == "__main__":
    main()
