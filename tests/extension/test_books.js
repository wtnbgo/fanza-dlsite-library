"use strict";
/*
 * FANZAブックス対応のテスト (Node)。
 *
 * - lib/books.js の純粋ロジック (ページ番号・遷移先 URL・総件数の解釈、
 *   ページ処理後の継続/終了判定、行のマージ)
 *   コレクター本体 (content/books.js) は実際にタブ遷移して描画済み
 *   DOM から読むブラウザ依存の処理なので、ここではその判断材料に
 *   なる純粋関数のみを対象とする (Komiflo の lib 分離と同じ方針)
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_books.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const B = require("../../extension/lib/books.js");

test("parsePageParam: page パラメータを読む (1始まり、欠落・不正は1)", () => {
  assert.equal(B.parsePageParam("https://book.dmm.co.jp/shelf/"), 1);
  assert.equal(B.parsePageParam("https://book.dmm.co.jp/shelf/?page=2"), 2);
  assert.equal(B.parsePageParam("https://book.dmm.co.jp/shelf/?page=34"), 34);
  assert.equal(B.parsePageParam("https://book.dmm.co.jp/shelf/?foo=1&page=3"), 3);
  assert.equal(B.parsePageParam("https://book.dmm.co.jp/shelf/?page=0"), 1);
  assert.equal(B.parsePageParam("https://book.dmm.co.jp/shelf/?page=abc"), 1);
  assert.equal(B.parsePageParam("not a url"), 1);
});

test("buildPageUrl: page だけを付け替え、他のパラメータは保持する", () => {
  assert.equal(
    B.buildPageUrl("https://book.dmm.co.jp/shelf/", 2),
    "https://book.dmm.co.jp/shelf/?page=2"
  );
  assert.equal(
    B.buildPageUrl("https://book.dmm.co.jp/shelf/?page=2", 3),
    "https://book.dmm.co.jp/shelf/?page=3"
  );
  assert.equal(
    B.buildPageUrl("https://book.dmm.co.jp/shelf/?sort=2&page=9", 10),
    "https://book.dmm.co.jp/shelf/?sort=2&page=10"
  );
});

test("parseTotal: 「全X件」を読む (カンマ区切り対応、無ければ null)", () => {
  assert.equal(B.parseTotal("1〜20件/全669件"), 669);
  assert.equal(B.parseTotal("全 1,234 件"), 1234);
  assert.equal(B.parseTotal("表示件数 20件"), null);
  assert.equal(B.parseTotal(""), null);
  assert.equal(B.parseTotal(null), null);
});

test("productCodeFromHref: 実在する商品コードの形状を取り出す", () => {
  // b / k / s + 数字 + 英字 + 数字の形状 (実データの例)
  assert.equal(
    B.productCodeFromHref("https://book.dmm.co.jp/product/512999/b158aakn00068/"),
    "b158aakn00068"
  );
  assert.equal(
    B.productCodeFromHref("/product/1000/k568agotp04023/"),
    "k568agotp04023"
  );
  assert.equal(
    B.productCodeFromHref("/product/1000/s152asikr00249/"),
    "s152asikr00249"
  );
  // アンダースコア入りの dmmmg_ 形式 (旧正規表現では取りこぼしていた)
  assert.equal(
    B.productCodeFromHref("https://book.dmm.co.jp/product/734947/dmmmg_3790/"),
    "dmmmg_3790"
  );
  // 大文字混じりは小文字に統一する
  assert.equal(
    B.productCodeFromHref("/product/6062308/B915AWNMG03127/"),
    "b915awnmg03127"
  );
});

test("productCodeFromHref: 商品コードでないリンクは弾く", () => {
  // シリーズページへのリンク (数字を含まないセグメント)
  assert.equal(
    B.productCodeFromHref("https://book.dmm.co.jp/product/6062308/volumes/?tab=purchased"),
    null
  );
  // コード部分が無い・商品リンクでない・空
  assert.equal(B.productCodeFromHref("/product/6062308/"), null);
  assert.equal(B.productCodeFromHref("https://book.dmm.co.jp/shelf/"), null);
  assert.equal(B.productCodeFromHref(""), null);
  assert.equal(B.productCodeFromHref(null), null);
  assert.equal(B.productCodeFromHref(undefined), null);
});

test("expectedPages: ceil(総件数/20)、不明なら null", () => {
  assert.equal(B.expectedPages(669), 34);
  assert.equal(B.expectedPages(20), 1);
  assert.equal(B.expectedPages(21), 2);
  assert.equal(B.expectedPages(0), null);
  assert.equal(B.expectedPages(null), null);
});

test("decideAfterPage: 累計が総件数に到達したら終了", () => {
  assert.deepEqual(
    B.decideAfterPage({ count: 669, total: 669, currentPage: 30, noGrowth: 0 }),
    { done: true }
  );
  assert.deepEqual(
    B.decideAfterPage({ count: 670, total: 669, currentPage: 30, noGrowth: 0 }),
    { done: true }
  );
});

test("decideAfterPage: 想定最終ページを処理したら終了 (総件数に届かなくても)", () => {
  // 34ページ目が最終ページ (669件/20件)。累計が少なくても打ち切る
  assert.deepEqual(
    B.decideAfterPage({ count: 660, total: 669, currentPage: 34, noGrowth: 0 }),
    { done: true }
  );
  // 途中ページでは継続する
  assert.deepEqual(
    B.decideAfterPage({ count: 660, total: 669, currentPage: 33, noGrowth: 0 }),
    { done: false, nextPage: 34 }
  );
});

test("decideAfterPage: 新規ゼロが2ページ続いたら終了 (総件数不明時の主条件)", () => {
  assert.deepEqual(
    B.decideAfterPage({ count: 100, total: null, currentPage: 5, noGrowth: 1 }),
    { done: false, nextPage: 6 }
  );
  assert.deepEqual(
    B.decideAfterPage({ count: 100, total: null, currentPage: 6, noGrowth: 2 }),
    { done: true }
  );
  // 総件数が分かっていても、想定より早く増えなくなれば構造変化として止める
  assert.deepEqual(
    B.decideAfterPage({ count: 100, total: 669, currentPage: 6, noGrowth: 2 }),
    { done: true }
  );
});

test("decideAfterPage: 絶対上限ページで終了する", () => {
  assert.deepEqual(
    B.decideAfterPage({
      count: 5000,
      total: null,
      currentPage: B.MAX_PAGES,
      noGrowth: 0,
    }),
    { done: true }
  );
});

test("decideAfterPage: 通常は次ページへ進む", () => {
  assert.deepEqual(
    B.decideAfterPage({ count: 26, total: 669, currentPage: 1, noGrowth: 0 }),
    { done: false, nextPage: 2 }
  );
  assert.deepEqual(
    B.decideAfterPage({ count: 0, total: null, currentPage: 1, noGrowth: 1 }),
    { done: false, nextPage: 2 }
  );
});

test("creatorFromLeafTexts: タイトル→バッジ→著者→ジャンルの並びから著者を拾う", () => {
  // 実地確認した所蔵カードの並び (「常識改変による性交の実践」)
  const entries = [
    { text: "常識改変による性交の実践", isLink: true },
    { text: "完結", isLink: false },
    { text: "角煮煮", isLink: false },
    { text: "アダルトマンガ単行本", isLink: false },
    { text: "購入済み最新巻のレビューを書く", isLink: true },
    { text: "単行本一覧", isLink: true },
  ];
  assert.equal(
    B.creatorFromLeafTexts(entries, "常識改変による性交の実践"),
    "角煮煮"
  );
});

test("creatorFromLeafTexts: バッジの無いカードでも著者を拾う", () => {
  const entries = [
    { text: "ちびっ娘ハーレムinワンルーム【1話試し読み付き】", isLink: true },
    { text: "西村飯店他", isLink: false },
    { text: "アダルトマンガ単行本", isLink: false },
    { text: "購入済み最新巻のレビューを書く", isLink: true },
    { text: "単行本一覧", isLink: true },
  ];
  assert.equal(
    B.creatorFromLeafTexts(
      entries,
      "ちびっ娘ハーレムinワンルーム【1話試し読み付き】"
    ),
    "西村飯店他"
  );
});

test("creatorFromLeafTexts: 最初の候補がジャンル行なら著者は空にする", () => {
  // 著者の要素が無い (または並びが想定と違う) 場合は、後続のテキストを
  // 推測で拾わず "" を返す
  const entries = [
    { text: "タイトル", isLink: true },
    { text: "アダルトマンガ単行本", isLink: false },
    { text: "誰か", isLink: false },
  ];
  assert.equal(B.creatorFromLeafTexts(entries, "タイトル"), "");
});

test("creatorFromLeafTexts: リンク文言は isLink でなくても読み飛ばす", () => {
  const entries = [
    "タイトル",
    "単行本一覧",
    "購入済み最新巻のレビューを書く",
    "著者名",
    "アダルトマンガ単行本",
  ];
  assert.equal(B.creatorFromLeafTexts(entries, "タイトル"), "著者名");
});

test("creatorFromLeafTexts: 候補が無ければ空文字", () => {
  assert.equal(B.creatorFromLeafTexts([], "タイトル"), "");
  assert.equal(B.creatorFromLeafTexts(null, "タイトル"), "");
  assert.equal(
    B.creatorFromLeafTexts([{ text: "タイトル", isLink: false }], "タイトル"),
    ""
  );
  assert.equal(
    B.creatorFromLeafTexts(
      [
        { text: "完結", isLink: false },
        { text: "アダルトマンガ単行本", isLink: false },
      ],
      ""
    ),
    ""
  );
});

test("mergeRows: 新規だけを数え、既存は上書きしない", () => {
  const rows = {
    b001: { work_id: "b001", title: "既存" },
  };
  const added = B.mergeRows(rows, [
    { work_id: "b001", title: "別ページで再出現" },
    { work_id: "b002", title: "新規A" },
    { work_id: "b003", title: "新規B" },
    { work_id: "", title: "IDなし" },
    null,
  ]);
  assert.equal(added, 2);
  assert.equal(Object.keys(rows).length, 3);
  assert.equal(rows.b001.title, "既存");
  assert.equal(rows.b002.title, "新規A");
});

test("全ページ走査のシミュレーション: 669件・34ページで過不足なく終わる", () => {
  // 20件/ページ (最終ページだけ9件) を順にマージしていくと、
  // 34ページ目で「総件数到達」により終了し、次ページへ進まない
  const rows = {};
  let noGrowth = 0;
  let decision = null;
  for (let page = 1; page <= 40; page += 1) {
    const size = page < 34 ? 20 : 9;
    const pageRows = [];
    for (let i = 0; i < size; i += 1) {
      pageRows.push({ work_id: "w" + page + "_" + i, title: "作品" });
    }
    const added = B.mergeRows(rows, pageRows);
    noGrowth = added === 0 ? noGrowth + 1 : 0;
    decision = B.decideAfterPage({
      count: Object.keys(rows).length,
      total: 669,
      currentPage: page,
      noGrowth,
    });
    if (decision.done) {
      assert.equal(page, 34);
      break;
    }
    assert.equal(decision.nextPage, page + 1);
  }
  assert.deepEqual(decision, { done: true });
  assert.equal(Object.keys(rows).length, 669);
});
