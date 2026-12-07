"use strict";
/*
 * extension/lib/parse.js のパーサテスト (Node)。
 *
 * 実ページを保存したフィクスチャ (data/fixtures/、git 管理外) に対して
 * 実行する。正解値は Python 版の tests/test_public_fetch.py と同一。
 * フィクスチャが無い環境では自動でスキップされる。
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_parse.js tests/extension/test_store.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const P = require("../../extension/lib/parse.js");

const FIXTURES = path.join(__dirname, "..", "..", "data", "fixtures");

function loadFixture(name, t) {
  const file = path.join(FIXTURES, name);
  if (!fs.existsSync(file)) {
    t.skip("フィクスチャがありません: " + name);
    return null;
  }
  return fs.readFileSync(file, "utf-8");
}

test("doujin d_818978", (t) => {
  const html = loadFixture("doujin_d_818978.html", t);
  if (html === null) return;
  const result = P.parseDoujin(html);
  assert.equal(result.release_date, "2026-09-28");
  assert.equal(result.page_count, 87);
  assert.equal(result.series, null); // シリーズ名の項目が無い作品
  assert.deepEqual(result.meta_tags, [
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
  ]);
});

test("books b915awnmg03127", (t) => {
  const html = loadFixture("books_b915awnmg03127.html", t);
  if (html === null) return;
  const result = P.parseBooks(html);
  assert.equal(result.release_date, "2025-02-03");
  assert.equal(result.page_count, 167);
  assert.equal(result.series, "常識改変による性交の実践");
  assert.equal(result.meta_tags.length, 37);
  assert.equal(result.meta_tags[0], "恋愛");
  assert.equal(result.meta_tags[result.meta_tags.length - 1], "即ハメ");
  // 購入日は公開ページに出ないため、結果に含まれない
  assert.ok(!("purchase_date" in result));
});

test("books b104atint02405 (Python 版と一致すること)", (t) => {
  const html = loadFixture("books_b104atint02405.html", t);
  if (html === null) return;
  const result = P.parseBooks(html);
  assert.equal(result.release_date, "2025-11-14");
  assert.equal(result.page_count, 185);
  assert.equal(result.series, "ちびっ娘ハーレムnワンルーム");
  assert.equal(result.meta_tags.length, 10);
  assert.deepEqual(result.meta_tags.slice(0, 3), ["美少女", "フェラ", "中出し"]);
});

test("dlsite RJ316880", (t) => {
  const html = loadFixture("dlsite_RJ316880.html", t);
  if (html === null) return;
  const result = P.parseDlsite(html);
  assert.equal(result.release_date, "2021-02-13");
  assert.equal(result.series, "セックススマートフォン");
  assert.equal(result.page_count, null); // DLsite では収集対象外
  // このフィクスチャは地域制限のある表示で取得されたため、
  // ジャンルデータが含まれていない (国内向け表示では取れる想定)
  assert.deepEqual(result.meta_tags, []);
});

test("空ページは FetchError", () => {
  assert.throws(
    () => P.parseDoujin("<html><body></body></html>"),
    (e) => e.name === "FetchError"
  );
});

test("販売停止ページは NotFoundError", () => {
  assert.throws(
    () =>
      P.parseDoujin(
        "<html><body>お探しのページは見つかりませんでした</body></html>"
      ),
    (e) => e.name === "NotFoundError"
  );
});
