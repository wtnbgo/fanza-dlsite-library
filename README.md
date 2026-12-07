# fanza-dlsite-library（統合蔵書ライブラリ）

FANZAブックス / FANZA同人 / DLsite / Komiflo の購入作品を統合管理するための
個人用アプリと、そのデータ取得 (コレクター) のガイドライン。

GitHub リポジトリ: `wtnbgo/fanza-dlsite-library`（このリポジトリ自身）

## 構造

このプロジェクトのアプリ実装は2つあります。データモデル・機能・振る舞いの
仕様の正は `APP_SPEC.md` です。

1. **Space 版 = 正（常用）**
   Muse の Screen (Space) 上の web アプリ。作者の運用ではこちらが正で、
   Muse の画面からそのまま使います。
2. **拡張内蔵版 (Chrome 拡張機能)**
   `extension/` の Chrome 拡張機能に、蔵書アプリそのものを内蔵した実装です。
   目録の収集 (コレクター) と蔵書アプリが1つの拡張に収まっており、
   収集した目録はそのままアプリへ取り込まれます。データは Chrome
   プロファイル内の IndexedDB に保存されます。詳細は
   `extension/README.md` を参照してください。

どちらのアプリも蔵書データ自体は含まず、CSV / JSON の import で投入する
汎用設計です (蔵書データは `data/` 等に置き、Git 管理外)。データ形式は
共通で、相互に import / export できます。

運用形態も2つあります。**Space 単体モード**では、Space 版の再取得依頼
(`refreshlibrary`) と拡張メタ収集依頼 (`requestenrichment`) を、所有者の
Muse エージェントがログイン済みブラウザで履行し、結果を Space へ
投入します。**拡張主導モード**では、拡張内蔵版で収集し、export した
データを Space 版へ import して供給します。拡張主導モードで運用する
場合は、所有者の指示で Space 側の収集経路 (依頼の履行と定期再取得) を
止めて構いません。

- `INSTALL.md` — 導入手順 (Space 版 / 拡張内蔵版)
- `APP_SPEC.md` — アプリの構築仕様書（データモデル、機能、公開アクション、振る舞いルール、実装ノート）
- `PLAN.md` — 計画とデータモデル
- `COLLECTOR_GUIDE.md` — 各サイトから目録を再取得する方法と、壊れたときの再実装手順
- `SCHEDULING.md` — 定期実行の方法論 (拡張内蔵版の収集運用と Space 版の定期再取得)
- `extension/` — Chrome 拡張機能 (コレクター + 内蔵アプリ。詳細は `extension/README.md`)
- `templates/` — コレクター出力 CSV のヘッダテンプレート（ソース別）
- `data/` — 取得した個人の蔵書データ (Git 管理外)

閲覧は各公式サイトで行う。このプロジェクトが扱うのは目録メタデータのみで、
作品本文や DRM には触れない。

ライセンス: MIT (LICENSE を参照)
