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
  // タイトルは見出し (h1.productTitle__txt) の素のタイトル
  assert.equal(
    result.title,
    "どうやら僕は「性欲があることが異常すぎて死ぬほど心配される世界線」にやってきたらしい"
  );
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
  // カテゴリーはブックスの種別として取れる
  assert.equal(result.category, "アダルトマンガ単行本");
  // 出版社・掲載誌レーベルは基本情報フィールドとして取れる
  assert.equal(result.publisher, "ワニマガジン社");
  assert.equal(result.label, "WANIMAGAZINE COMICS SPECIAL");
  // 作家は著者 (creator) として取れる
  assert.equal(result.creator, "角煮煮");
});

test("books: 出版社と掲載誌・レーベルを publisher / label として返す", () => {
  const html =
    "<html><body><dl>" +
    "<dt>出版社</dt><dd>テスト出版</dd>" +
    "<dt>掲載誌・レーベル</dt><dd>テストレーベル</dd>" +
    "<dt>ページ数</dt><dd>10ページ</dd>" +
    "<dt>配信開始日</dt><dd>2025/01/01 00:00</dd>" +
    "</dl></body></html>";
  const result = P.parseBooks(html);
  assert.equal(result.publisher, "テスト出版");
  assert.equal(result.label, "テストレーベル");
});

test("books: 作家を creator として返す", () => {
  const html =
    "<html><body><dl>" +
    "<dt>作家</dt><dd>テスト作家</dd>" +
    "<dt>ページ数</dt><dd>10ページ</dd>" +
    "<dt>配信開始日</dt><dd>2025/01/01 00:00</dd>" +
    "</dl></body></html>";
  const result = P.parseBooks(html);
  assert.equal(result.creator, "テスト作家");
});

test("books: 作家の項目が無ければ creator は含まれない", () => {
  const html =
    "<html><body><dl>" +
    "<dt>ページ数</dt><dd>10ページ</dd>" +
    "<dt>配信開始日</dt><dd>2025/01/01 00:00</dd>" +
    "</dl></body></html>";
  const result = P.parseBooks(html);
  assert.ok(!("creator" in result));
});

test("doujin: 作家の項目があっても creator は返さない", () => {
  const html =
    "<html><body><dl>" +
    "<dt>作家</dt><dd>テスト作家</dd>" +
    "<dt>ページ数</dt><dd>87ページ</dd>" +
    "<dt>配信開始日</dt><dd>2026/09/28 00:00</dd>" +
    "</dl></body></html>";
  const result = P.parseDoujin(html);
  assert.ok(!("creator" in result));
});

/* ---- ブックス: ログイン済みページの購入日とカテゴリー ---- */

function booksHtml(purchasedBlock) {
  return (
    "<html><body>" +
    (purchasedBlock || "") +
    "<dl>" +
    "<dt>シリーズ名</dt><dd>テストシリーズ</dd>" +
    "<dt>カテゴリー</dt><dd>アダルトマンガ単行本</dd>" +
    '<dt>ジャンル</dt><dd><a href="#">恋愛</a><a href="#">美少女</a></dd>' +
    "<dt>ページ数</dt><dd>167ページ</dd>" +
    "<dt>配信開始日</dt><dd>2025/02/03 00:00</dd>" +
    "</dl>" +
    "</body></html>"
  );
}

test("books ログイン済みページ: 購入済みブロックから購入日を取る", () => {
  const html = booksHtml(
    '<div><p>この作品は購入済みです</p><p>購入日 2026/12/04 20:49</p>' +
      '<a href="#">ブラウザで読む</a></div>'
  );
  const result = P.parseBooks(html);
  assert.equal(result.purchase_date, "2026-12-04");
  assert.equal(result.category, "アダルトマンガ単行本");
  assert.equal(result.release_date, "2025-02-03");
  assert.equal(result.page_count, 167);
  assert.equal(result.series, "テストシリーズ");
});

test("books ログイン済みページ: 購入日が和文表記でも取る", () => {
  const html = booksHtml(
    "<div><p>この作品は購入済みです</p><p>購入日：2026年12月4日</p></div>"
  );
  const result = P.parseBooks(html);
  assert.equal(result.purchase_date, "2026-12-04");
});

test("books 購入済みブロックが無ければ購入日は含まれない", () => {
  const result = P.parseBooks(booksHtml(""));
  assert.ok(!("purchase_date" in result));
  // 他の項目は通常通り取れる
  assert.equal(result.release_date, "2025-02-03");
  assert.equal(result.category, "アダルトマンガ単行本");
});

test("books 購入済みマーカーが無ければ購入日表記があっても採用しない", () => {
  const html = booksHtml("<div><p>購入日 2026/12/04 20:49</p></div>");
  const result = P.parseBooks(html);
  assert.ok(!("purchase_date" in result));
});

test("doujin: カテゴリーは取らず、購入済みマーカーだけでは購入日も取らない", () => {
  const html =
    "<html><body>" +
    "<div><p>この作品は購入済みです</p></div>" +
    "<dl>" +
    "<dt>カテゴリー</dt><dd>コミック</dd>" +
    '<dt>ジャンル</dt><dd><a href="#">学園もの</a></dd>' +
    "<dt>ページ数</dt><dd>87ページ</dd>" +
    "<dt>配信開始日</dt><dd>2026/09/28 00:00</dd>" +
    "</dl>" +
    "</body></html>";
  const result = P.parseDoujin(html);
  assert.ok(!("category" in result));
  assert.ok(!("purchase_date" in result));
  assert.equal(result.release_date, "2026-09-28");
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
  // 出版社はあるが掲載誌・レーベルの項目が無い作品では label は含まれない
  assert.equal(result.publisher, "ティーアイネット");
  assert.ok(!("label" in result));
});

test("dlsite RJ316880", (t) => {
  const html = loadFixture("dlsite_RJ316880.html", t);
  if (html === null) return;
  const result = P.parseDlsite(html);
  assert.equal(result.release_date, "2021-02-13");
  assert.equal(result.series, "セックススマートフォン");
  // タイトルは SSR ペイロードの work.work_name が正 (素のタイトル)
  assert.equal(result.title, "セックススマートフォン～ハーレム学園総集編～");
  // メーカーは SSR ペイロードの work.maker.maker_name が正
  assert.equal(result.creator, "かみか堂");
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

test("DMM: 情報撤去ページは NotFoundError (同人・ブックス共通)", () => {
  // 実地確認 (2026-12-07 FANZA同人): 作品情報が消えた作品の詳細ページは
  // 詳細表が無く、この文言だけが表示される
  const html =
    "<html><body><p>有効なコンテンツを見つけることができませんでした。</p></body></html>";
  for (const parse of [P.parseDoujin, P.parseBooks]) {
    assert.throws(
      () => parse(html),
      (e) =>
        e.name === "NotFoundError" &&
        /作品ページが見つかりません \(DMM\)/.test(e.message)
    );
  }
});

test("DLsite: 販売終了 (404) ページは NotFoundError", () => {
  // 実ページ (RJ021144 / VJ002318) の形: <title> と見出しに
  // 「この作品は現在販売されていません」が出て、SSR ペイロードは無い
  const html =
    "<html><head><title>エラー: この作品は現在販売されていません</title></head>" +
    '<body><p class="p-errorPc__title">この作品は現在販売されていません</p></body></html>';
  assert.throws(
    () => P.parseDlsite(html),
    (e) =>
      e.name === "NotFoundError" && /商品ページが存在しませんでした/.test(e.message)
  );
});

test("DLsite: 目印の無いペイロード無しページは FetchError のまま", () => {
  assert.throws(
    () => P.parseDlsite("<html><body></body></html>"),
    (e) => e.name === "FetchError" && e.name !== "NotFoundError"
  );
});

/* ---- 監査 B2: パーサの安全性 (上限・メモ化) ---- */

const parseLib = require("../../extension/lib/parse.js");

test("parseBySource: HTML 長の上限を超えると FetchError", () => {
  const html = "x".repeat(parseLib.MAX_HTML_LENGTH + 1);
  assert.throws(() => parseLib.parseBySource("fanza_doujin", html), (e) => {
    assert.equal(e.name, "FetchError");
    return true;
  });
  // 未知ソース ('constructor' 等) も FetchError
  assert.throws(() => parseLib.parseBySource("constructor", "<html/>"), (e) => {
    assert.equal(e.name, "FetchError");
    return true;
  });
});

function dlsiteHtml(payloadJson) {
  return (
    "<html><head><title>RJ123456 [サークル] テスト作品 | DLsite</title></head><body>" +
    '<script type="application/json" data-nuxt-data="nuxt-app" data-ssr="true" id="__NUXT_DATA__">' +
    payloadJson +
    "</script></body></html>"
  );
}

test("DLsite パーサ: 共有参照の DAG はメモ化で線形に解ける", () => {
  // payload[i] = [i+1, i+1] の連鎖は、メモ化なしでは 2^40 に膨らむ。
  // 完走すること自体がメモ化の証明になる。
  const N = 40;
  const payload = [];
  for (let i = 0; i < N; i++) payload.push([i + 1, i + 1]);
  payload.push({ product_id: "RJ123456", release_date: "2020-01-01" });
  // work 要素の手前に DAG の根を置き、genres 経由で辿らせる
  payload.unshift({ genres: 1 });
  const html = dlsiteHtml(JSON.stringify(payload));
  const started = Date.now();
  const result = parseLib.parseBySource("dlsite", html);
  assert.equal(result.release_date, "2020-01-01");
  assert.ok(Date.now() - started < 5000, "メモ化されていれば即座に終わる");
});

test("DLsite パーサ: creator はペイロードの maker.maker_name から取る", () => {
  const payload = [
    { product_id: 1, release_date: 2, maker: 3 },
    "RJ123456",
    "2020-01-01",
    { maker_id: 4, maker_name: 5 },
    "RG00001",
    "テストサークル",
  ];
  const result = parseLib.parseBySource("dlsite", dlsiteHtml(JSON.stringify(payload)));
  assert.equal(result.creator, "テストサークル");
  assert.equal(result.release_date, "2020-01-01");
});

test("DLsite パーサ: creator のフォールバックは情報表のラベルから取る", () => {
  const payload = [{ product_id: 1, release_date: 2 }, "RJ123456", "2020-01-01"];
  const base = dlsiteHtml(JSON.stringify(payload));
  const withCircle = base.replace(
    "</body>",
    "<table><tr><th>サークル名</th><td><a href=\"/maniax/circle/profile/=/maker_id/RG00002.html\">表のサークル</a></td></tr></table></body>"
  );
  assert.equal(parseLib.parseBySource("dlsite", withCircle).creator, "表のサークル");
  const withBrand = base.replace(
    "</body>",
    "<table><tr><th>ブランド</th><td>表のブランド</td></tr></table></body>"
  );
  assert.equal(parseLib.parseBySource("dlsite", withBrand).creator, "表のブランド");
  // どちらも無ければ creator は付かない
  const bare = parseLib.parseBySource("dlsite", base);
  assert.ok(!("creator" in bare));
});

test("DLsite パーサ: title はペイロードの work.work_name から取る", () => {
  const payload = [
    { product_id: 1, release_date: 2, work_name: 3 },
    "RJ123456",
    "2020-01-01",
    "ペイロードのタイトル",
  ];
  const result = parseLib.parseBySource("dlsite", dlsiteHtml(JSON.stringify(payload)));
  assert.equal(result.title, "ペイロードのタイトル");
});

test("DLsite パーサ: work_name が無ければ見出し (h1.headline__title) から title を取る", () => {
  const payload = [{ product_id: 1, release_date: 2 }, "RJ123456", "2020-01-01"];
  const base = dlsiteHtml(JSON.stringify(payload));
  const withHeadline = base.replace(
    "</body>",
    '<h1 class="headline__title">見出しのタイトル</h1></body>'
  );
  assert.equal(parseLib.parseBySource("dlsite", withHeadline).title, "見出しのタイトル");
  // どちらも無ければ title は付かない
  const bare = parseLib.parseBySource("dlsite", base);
  assert.ok(!("title" in bare));
});

test("doujin: title は見出し (h1.productTitle__txt) から取り、<title> の接尾辞は含めない", () => {
  const html =
    "<html><head><title>作品タイトル(テストサークル)｜FANZA同人</title></head><body>" +
    '<h1 class="productTitle__txt">\n  作品タイトル\n</h1>' +
    "<dl>" +
    "<dt>ページ数</dt><dd>87ページ</dd>" +
    "<dt>配信開始日</dt><dd>2026/09/28 00:00</dd>" +
    "</dl></body></html>";
  const result = P.parseDoujin(html);
  assert.equal(result.title, "作品タイトル");
});

test("doujin: 見出しが無ければ title は含まれない", () => {
  const html =
    "<html><body><dl>" +
    "<dt>ページ数</dt><dd>87ページ</dd>" +
    "<dt>配信開始日</dt><dd>2026/09/28 00:00</dd>" +
    "</dl></body></html>";
  const result = P.parseDoujin(html);
  assert.ok(!("title" in result));
});

test("books: 見出しがあっても title は返さない", () => {
  const html =
    "<html><body>" +
    '<h1 class="productTitle__txt">作品タイトル</h1>' +
    "<dl>" +
    "<dt>ページ数</dt><dd>10ページ</dd>" +
    "<dt>配信開始日</dt><dd>2025/01/01 00:00</dd>" +
    "</dl></body></html>";
  const result = P.parseBooks(html);
  assert.ok(!("title" in result));
});

test("DLsite パーサ: 入れ子が深すぎるペイロードは FetchError", () => {
  // [i+1] の一方向連鎖を深さ上限 (100) より深くする
  const N = 150;
  const payload = [{ genres: 1 }];
  for (let i = 1; i <= N; i++) payload.push([i + 1]);
  payload.push({ product_id: "RJ123456", release_date: "2020-01-01" });
  const html = dlsiteHtml(JSON.stringify(payload));
  assert.throws(() => parseLib.parseBySource("dlsite", html), (e) => {
    assert.equal(e.name, "FetchError");
    return true;
  });
});
