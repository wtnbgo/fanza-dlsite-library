# fanza-dlsite-library（統合蔵書ライブラリ）

FANZAブックス / FANZA同人 / DLsite の購入作品を統合管理するための個人用アプリと、
そのデータ取得 (コレクター) のガイドライン。

GitHub リポジトリ: `wtnbgo/fanza-dlsite-library`（このリポジトリ自身）

- アプリ本体: Muse の Screen (Space) 上の web アプリ。蔵書データは含まず、
  CSV / JSON の import で投入する汎用設計。このリポジトリにはアプリ本体の
  コードではなく、再構築のための仕様書とガイドを置く
- `INSTALL.md` — 自分の Muse 環境へ導入する手順
- `APP_SPEC.md` — アプリの構築仕様書（データモデル、機能、公開アクション、振る舞いルール）
- `PLAN.md` — 計画とデータモデル
- `COLLECTOR_GUIDE.md` — 各サイトから目録を再取得する方法と、壊れたときの再実装手順
- `templates/` — コレクター出力 CSV のヘッダテンプレート（ソース別）
- `data/` — 取得した個人の蔵書データ (Git 管理外)

閲覧は各公式サイトで行う。このプロジェクトが扱うのは目録メタデータのみで、
作品本文や DRM には触れない。

ライセンス: MIT (LICENSE を参照)
