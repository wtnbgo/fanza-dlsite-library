# スタンドアロン版アプリ (app/)

Muse の Space を使わずに、自分のマシンだけで「統合蔵書ライブラリ」を
動かすための**完全なソースコード**です。Python 3 の標準ライブラリだけで
書かれており、追加のインストールは一切不要です。

Space 版 (APP_SPEC.md) と同じデータモデル・同じ CSV / JSON 形式を使うので、
データは相互に import / export で行き来できます。

## 起動

リポジトリのルートから:

```sh
python3 -m app.server
```

ブラウザで `http://127.0.0.1:8765/` を開きます。

## データの置き場所

蔵書データは SQLite ファイル `app/data/library.db` に保存されます
(環境変数 `LIBRARY_DATA_DIR` で変更可能)。このディレクトリは
`.gitignore` 対象で、リポジトリには含まれません。

## データの投入

- 画面の「入出力・同期」からコレクター出力の CSV / JSON を import する
- またはコマンドラインから: `python3 collector/import_csv.py <CSVファイル...>`
  (検証・正規化つき。詳細は `collector/README.md`)

## アクセス制御

- デフォルトでは **localhost (127.0.0.1) でのみ**待ち受けます
- 環境変数 `LIBRARY_TOKEN` を設定すると、全画面にトークン認証がかかります
- LAN やインターネットへ公開する場合は、必ずトークン認証か、
  認証付きリバースプロキシ等と併用してください。蔵書データは個人情報です

## 実装メモ

- `db.py` — SQLite スキーマと接続 (APP_SPEC の Work / Shelf モデル)
- `importer.py` — import / export。upsert と保持ルール、URL の検証
  (https のみ許可、セッション類パラメータの除去) を実装
- `queries.py` — 絞り込み・並び替え、重複検出、タグ/作者集計、本棚操作
- `render.py` — HTML 生成。取り込んだテキストは必ずエスケープする
- `web.py` — HTTP サーバとルーティング
