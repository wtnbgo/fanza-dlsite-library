"use strict";
/*
 * extension/lib/enrich.js の URL 組み立てテスト (Node)。
 *
 * 監査 F2 対応: 詳細収集の取得 URL は保存済み detail_url ではなく
 * 検証済みの work_id から組み立てる。ブックスは保存済み URL を
 * 検証したうえで数字の商品 ID だけを取り出して組み直す。
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_enrich.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { detailUrlFor } = require("../../extension/lib/enrich.js");

test("detailUrlFor: 同人は work_id から組み立てる", () => {
  assert.equal(
    detailUrlFor({ source: "fanza_doujin", work_id: "d_123456" }),
    "https://www.dmm.co.jp/dc/doujin/-/detail/=/cid=d_123456/"
  );
  // 保存済み detail_url があっても使わない
  assert.equal(
    detailUrlFor({
      source: "fanza_doujin",
      work_id: "d_123456",
      detail_url: "https://evil.example/x",
    }),
    "https://www.dmm.co.jp/dc/doujin/-/detail/=/cid=d_123456/"
  );
});

test("detailUrlFor: DLsite は種別ごとに組み立て、不正 ID は null", () => {
  assert.equal(
    detailUrlFor({ source: "dlsite", work_id: "RJ123456" }),
    "https://www.dlsite.com/maniax/work/=/product_id/RJ123456.html"
  );
  assert.equal(
    detailUrlFor({ source: "dlsite", work_id: "VJ123456" }),
    "https://www.dlsite.com/pro/work/=/product_id/VJ123456.html"
  );
  assert.equal(detailUrlFor({ source: "dlsite", work_id: "BJ123456" }), null);
  assert.equal(
    detailUrlFor({ source: "dlsite", work_id: "RJ123/../../x" }),
    null
  );
  assert.equal(detailUrlFor({ source: "dlsite", work_id: "XX1" }), null);
});

test("detailUrlFor: ブックスは保存済み URL を検証して組み直す", () => {
  assert.equal(
    detailUrlFor({
      source: "fanza_books",
      work_id: "b915awnmg03127",
      detail_url:
        "https://book.dmm.co.jp/product/5967289/b915awnmg03127/",
    }),
    "https://book.dmm.co.jp/product/5967289/b915awnmg03127/"
  );
  // クエリ付きでも検証を通れば組み直される
  assert.equal(
    detailUrlFor({
      source: "fanza_books",
      work_id: "b915awnmg03127",
      detail_url:
        "https://book.dmm.co.jp/product/5967289/b915awnmg03127/?i3_ref=search",
    }),
    "https://book.dmm.co.jp/product/5967289/b915awnmg03127/"
  );
});

test("detailUrlFor: ブックスの検証に落ちる URL は null", () => {
  // ホスト違い
  assert.equal(
    detailUrlFor({
      source: "fanza_books",
      work_id: "b915awnmg03127",
      detail_url: "https://evil.example/product/5967289/b915awnmg03127/",
    }),
    null
  );
  // コード不一致
  assert.equal(
    detailUrlFor({
      source: "fanza_books",
      work_id: "b915awnmg03127",
      detail_url: "https://book.dmm.co.jp/product/5967289/other999/",
    }),
    null
  );
  // http は不可
  assert.equal(
    detailUrlFor({
      source: "fanza_books",
      work_id: "b915awnmg03127",
      detail_url: "http://book.dmm.co.jp/product/5967289/b915awnmg03127/",
    }),
    null
  );
  // detail_url なし
  assert.equal(
    detailUrlFor({ source: "fanza_books", work_id: "b915awnmg03127" }),
    null
  );
  // work_id 自体が不正
  assert.equal(
    detailUrlFor({
      source: "fanza_books",
      work_id: "B915 AWN",
      detail_url: "https://book.dmm.co.jp/product/1/b915awn/",
    }),
    null
  );
});

test("detailUrlFor: komiflo と未知ソースは null", () => {
  assert.equal(detailUrlFor({ source: "komiflo", work_id: "1995" }), null);
  assert.equal(detailUrlFor({ source: "other", work_id: "1" }), null);
  assert.equal(detailUrlFor(null), null);
});
