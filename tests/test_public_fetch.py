"""app.public_fetch のパーサテスト。

実ページを保存したフィクスチャ (data/fixtures/、git 管理外) に対して
実行する。フィクスチャが無い環境では自動でスキップされる。

実行 (リポジトリのルートから):
    python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app import public_fetch  # noqa: E402

FIXTURES = os.path.join(
    os.path.dirname(__file__), "..", "data", "fixtures"
)


def load_fixture(name):
    path = os.path.join(FIXTURES, name)
    if not os.path.exists(path):
        raise unittest.SkipTest(f"フィクスチャがありません: {name}")
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class TestDoujin(unittest.TestCase):
    def test_d_818978(self):
        result = public_fetch.parse_doujin(load_fixture("doujin_d_818978.html"))
        self.assertEqual(result["release_date"], "2026-09-28")
        self.assertEqual(result["page_count"], 87)
        self.assertIsNone(result["series"])  # シリーズ名の項目が無い作品
        self.assertEqual(
            result["meta_tags"],
            [
                "制服",
                "学園もの",
                "中出し",
                "フェラ",
                "おっぱい",
                "男性向け",
                "成人向け",
                "ファンタジー",
                "常識改変",
                "準新作",
            ],
        )


class TestBooks(unittest.TestCase):
    def test_b915awnmg03127(self):
        result = public_fetch.parse_books(
            load_fixture("books_b915awnmg03127.html")
        )
        self.assertEqual(result["release_date"], "2025-02-03")
        self.assertEqual(result["page_count"], 167)
        self.assertEqual(result["series"], "常識改変による性交の実践")
        self.assertEqual(len(result["meta_tags"]), 37)
        self.assertEqual(result["meta_tags"][0], "恋愛")
        self.assertEqual(result["meta_tags"][-1], "即ハメ")
        # 購入日は公開ページに出ないため、結果に含まれない
        self.assertNotIn("purchase_date", result)


class TestDlsite(unittest.TestCase):
    def test_rj316880(self):
        result = public_fetch.parse_dlsite(
            load_fixture("dlsite_RJ316880.html")
        )
        self.assertEqual(result["release_date"], "2021-02-13")
        self.assertEqual(result["series"], "セックススマートフォン")
        self.assertIsNone(result["page_count"])  # DLsite では収集対象外
        # このフィクスチャは地域制限のある表示で取得されたため、
        # ジャンルデータが含まれていない (国内向け表示では
        # ペイロード/ジャンル欄から取れる想定で、抽出経路は別途ある)
        self.assertEqual(result["meta_tags"], [])


class TestDefensive(unittest.TestCase):
    def test_empty_page_raises_fetch_error(self):
        with self.assertRaises(public_fetch.FetchError):
            public_fetch.parse_doujin("<html><body></body></html>")

    def test_not_found_page_raises_not_found(self):
        with self.assertRaises(public_fetch.NotFoundError):
            public_fetch.parse_doujin(
                "<html><body>お探しのページは見つかりませんでした</body></html>"
            )


if __name__ == "__main__":
    unittest.main()
