#!/usr/bin/env python3
"""コレクター出力 CSV の検証・正規化と、スタンドアロン版アプリへの投入。

決定的な処理 (ブラウザ操作を含まない部分) のリファレンス実装。
コレクターが生で出力した CSV (category_collected / circle 等の別名列を含む)
もそのまま受け付け、正規スキーマに直してから投入する。

使い方:

    python3 collector/import_csv.py [--data-dir DIR] file1.csv [file2.csv ...]

検証内容:
- 必須列 (source, work_id) の存在
- ソース値が既知の3ソースのいずれか
- (source, work_id) の重複行
- 日付が ISO 形式 (YYYY-MM-DD) になっているか
- URL が https で、セッション類のパラメータが除去されること
検証で落ちた行は投入せず、理由とともに数える。
"""

import argparse
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from app import db, importer  # noqa: E402


def validate(rows):
    """正規化済み行を検証し、(正常な行, エラー文字列のリスト) を返す。"""
    ok, errors, seen = [], [], set()
    for i, row in enumerate(rows, start=2):  # 2 = ヘッダの次の行番号
        if row is None:
            errors.append(f"行{i}: source / work_id が空のため除外")
            continue
        if row["source"] not in db.SOURCES:
            errors.append(f"行{i}: 未知の source '{row['source']}' のため除外")
            continue
        key = (row["source"], row["work_id"])
        if key in seen:
            errors.append(f"行{i}: {key} が重複しているため除外")
            continue
        seen.add(key)
        date = row["purchase_date"]
        if date and not (
            len(date) == 10 and date[4] == "-" and date[7] == "-"
            and date.replace("-", "").isdigit()
        ):
            errors.append(
                f"行{i}: purchase_date '{date}' が ISO 形式でないため日付のみ空にする"
            )
            row["purchase_date"] = None
        ok.append(row)
    return ok, errors


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="+", help="コレクター出力 CSV")
    parser.add_argument(
        "--data-dir",
        default=None,
        help="アプリのデータディレクトリ (既定: 環境変数 LIBRARY_DATA_DIR または app/data)",
    )
    parser.add_argument("--note", default="", help="同期履歴に残すメモ")
    args = parser.parse_args(argv)

    conn = db.connect(args.data_dir)
    total_added = total_updated = 0
    for path in args.files:
        with open(path, encoding="utf-8-sig") as fh:
            text = fh.read()
        rows, errors = validate(importer.rows_from_csv(text))
        for err in errors:
            print(f"{path}: {err}", file=sys.stderr)
        added, updated, skipped = importer.import_rows(
            conn, rows, note=args.note or f"collector import: {os.path.basename(path)}"
        )
        print(f"{path}: 追加 {added} / 更新 {updated} / 除外 {skipped + len(errors)}")
        total_added += added
        total_updated += updated
    st = db.stats(conn)
    print(f"蔵書合計: {st['total']} 件 (ソース別 {st['per_source']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
