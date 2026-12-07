"use strict";
/*
 * Komiflo 対応のテスト (Node)。
 *
 * - lib/komiflo.js の純粋ロジック (署名付き URL の除去、一覧の
 *   レビューリンクからのストア作品 ID 抽出・タイトル選択・新規 ID に
 *   よる終端判定、作品情報ラベルの正規化 (末尾コロンの除去)、
 *   ページネーションからの最終ページ判定、作品詳細ジョブの結果集計、
 *   購入明細の日付抽出
 *   (和文形式・スラッシュ形式) とタイトル→日付の突き合わせ:
 *   完全一致・重複時は最も古い日付・一致しない明細/作品の扱い)
 * - 実データ (data/komiflo_mycontents.csv、git 管理外) の取り込み:
 *   24件が入り、購入明細の日付マップを適用すると 7件に購入日が付く
 * - Komiflo 作品も統一詳細収集 (listPendingDetails) の対象になること
 * - 作品ページ収集の適用 (出版社・レーベル / extra / 表紙 / 拡張メタ)
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_komiflo.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const model = require("../../extension/lib/model.js");
const K = require("../../extension/lib/komiflo.js");
const { createStore } = require("../../extension/lib/store.js");
const { createMemoryBackend } = require("./memory_backend.js");

const KOMIFLO_CSV = path.join(
  __dirname, "..", "..", "data", "komiflo_mycontents.csv"
);

function newStore() {
  return createStore(createMemoryBackend());
}

function work(source, workId, title, purchaseDate) {
  return {
    key: model.workKey(source, workId),
    source,
    work_id: workId,
    title,
    purchase_date: purchaseDate || null,
  };
}

test("stripSignedUrl: 署名クエリを落とし、無署名 URL はそのまま", () => {
  const signed =
    "https://t.komiflo.com/images/414_mobile_medium_2x/contents/ab12cd.jpg?exp=1899999999&sig=deadbeef";
  assert.equal(
    K.stripSignedUrl(signed),
    "https://t.komiflo.com/images/414_mobile_medium_2x/contents/ab12cd.jpg"
  );
  const plain = "https://t.komiflo.com/images/contents/ab12cd.jpg";
  assert.equal(K.stripSignedUrl(plain), plain);
  assert.equal(K.stripSignedUrl("http://t.komiflo.com/x.jpg?sig=1"), null);
  assert.equal(K.stripSignedUrl(""), null);
  assert.equal(K.stripSignedUrl(null), null);
});

test("viewerWorkId: ビューアリンクから作品 ID を取り出す", () => {
  assert.equal(K.viewerWorkId("https://komiflo.com/comics/1995/1"), "1995");
  assert.equal(K.viewerWorkId("https://komiflo.com/comics/871/1"), "871");
  assert.equal(K.viewerWorkId("https://komiflo.com/comics/42"), "42");
  assert.equal(K.viewerWorkId("https://komiflo.com/comics/42/1?from=list"), "42");
  // 作品ページや共有リンクはビューアリンクではない
  assert.equal(K.viewerWorkId("https://store.komiflo.com/item/1995"), null);
  assert.equal(K.viewerWorkId("https://komiflo.com/comics/abc/1"), null);
  assert.equal(K.viewerWorkId("https://komiflo.com/comics/"), null);
  assert.equal(K.viewerWorkId("https://example.com/comics/1995/1"), null);
  assert.equal(K.viewerWorkId(""), null);
  assert.equal(K.viewerWorkId(null), null);
});

test("storeItemIdFromReviewHref: レビューリンクからストア作品 ID を取り出す", () => {
  // カード内のレビューリンクは相対 URL で出る
  assert.equal(K.storeItemIdFromReviewHref("/item/1995/review"), "1995");
  assert.equal(K.storeItemIdFromReviewHref("/item/871/review"), "871");
  // 絶対 URL でもよい
  assert.equal(
    K.storeItemIdFromReviewHref("https://store.komiflo.com/item/1995/review"),
    "1995"
  );
  // クエリ・末尾スラッシュは許容する
  assert.equal(K.storeItemIdFromReviewHref("/item/42/review?from=list"), "42");
  assert.equal(K.storeItemIdFromReviewHref("/item/42/review/"), "42");
  // 作品ページそのものや、レビュー以外のパスは対象外
  assert.equal(K.storeItemIdFromReviewHref("/item/1995"), null);
  assert.equal(K.storeItemIdFromReviewHref("/item/1995/reviewx"), null);
  assert.equal(K.storeItemIdFromReviewHref("/item/abc/review"), null);
  // ビューアリンク (別体系の ID) はレビューリンクではない
  assert.equal(K.storeItemIdFromReviewHref("https://komiflo.com/comics/33056/1"), null);
  // 他ホストの同形パスは拾わない
  assert.equal(K.storeItemIdFromReviewHref("https://example.com/item/1995/review"), null);
  assert.equal(K.storeItemIdFromReviewHref(""), null);
  assert.equal(K.storeItemIdFromReviewHref(null), null);
});

test("detailUrlFor: 数値 ID からのみ作品ページ URL を組み立てる", () => {
  assert.equal(
    K.detailUrlFor("1995"),
    "https://store.komiflo.com/item/1995"
  );
  assert.equal(K.detailUrlFor(871), "https://store.komiflo.com/item/871");
  assert.equal(K.detailUrlFor("19a5"), null);
  assert.equal(K.detailUrlFor(""), null);
  assert.equal(K.detailUrlFor(null), null);
});

test("pickTitle: 操作ラベルと著者名を除き、最も長い断片を選ぶ", () => {
  const labels = ["今すぐ読む", "ダウンロード", "レビューする", "シェア"];
  const chunks = [
    "今すぐ読む",
    "ダウンロード",
    "短い題",
    "著者 名",
    "レビューする",
    "本当のタイトルはこちらです",
    "1 / 5",
    "",
    "本当のタイトルはこちらです", // 重複は無視
  ];
  assert.equal(
    K.pickTitle(chunks, [...labels, "著者 名"]),
    "本当のタイトルはこちらです"
  );
  // 候補が操作ラベルしか無ければ空
  assert.equal(K.pickTitle(["今すぐ読む", "シェア"], labels), "");
  assert.equal(K.pickTitle([], labels), "");
  assert.equal(K.pickTitle(null, null), "");
});

test("newIdsAmong: 終端判定 (新規 ID が無ければ終端)", () => {
  // 1ページ目: 全て新規
  assert.deepEqual(K.newIdsAmong([], ["101", "102"]), ["101", "102"]);
  // 2ページ目: 一部新規
  assert.deepEqual(K.newIdsAmong(["101", "102"], ["102", "103"]), ["103"]);
  // 範囲外ページが先頭へ戻された場合: 既知 ID しか出ず新規 0 件 → 終端
  assert.deepEqual(K.newIdsAmong(["101", "102"], ["101", "102"]), []);
  // 空ページ: 新規 0 件 → 終端
  assert.deepEqual(K.newIdsAmong(["101"], []), []);
  // 同一ページ内の重複 ID は1回だけ数える
  assert.deepEqual(K.newIdsAmong([], ["101", "101", "102"]), ["101", "102"]);
  assert.deepEqual(K.newIdsAmong(null, null), []);
});

test("maxListPage: ページネーションリンクから最終ページを求める", () => {
  const base = "https://store.komiflo.com/item/list/mycontents?th=thlist&page=";
  // 2ページ分 (page=0, 1) のリンクがあれば最終ページは 1
  assert.equal(K.maxListPage([base + "0", base + "1"]), 1);
  assert.equal(K.maxListPage([base + "1"]), 1);
  // 相対 URL でも読め、最大値を取る
  assert.equal(
    K.maxListPage(["/item/list/mycontents?th=thlist&page=3", base + "1"]),
    3
  );
  // 最終ページ側では自分より大きいリンクが無くても、その番号が返る
  assert.equal(K.maxListPage([base + "0"]), 0);
  // ページネーションが無ければ null (呼び出し側は従来の終端判定に委ねる)
  assert.equal(K.maxListPage([]), null);
  assert.equal(K.maxListPage(null), null);
  // 一覧以外へのリンク・page の無いリンク・他ホストは数えない
  assert.equal(
    K.maxListPage([
      "https://store.komiflo.com/item/1995",
      "https://store.komiflo.com/item/list/mycontents?th=thlist",
    ]),
    null
  );
  assert.equal(
    K.maxListPage(["https://example.com/item/list/mycontents?page=9"]),
    null
  );
});

test("extractReceiptDate: 和文形式を主、スラッシュ形式を予備として正規化", () => {
  // 明細モーダルの実表記 (年月日の前後に空白)
  assert.equal(K.extractReceiptDate("2026 年 12 月 6 日"), "2026-12-06");
  assert.equal(K.extractReceiptDate("2023年7月21日"), "2023-07-21");
  // スラッシュ形式 (予備)
  assert.equal(K.extractReceiptDate("2026/12/6"), "2026-12-06");
  assert.equal(K.extractReceiptDate("2023/07/21"), "2023-07-21");
  // 文中に埋め込まれていても取り出す
  assert.equal(
    K.extractReceiptDate("領収書\n2026 年 12 月 6 日\n小計 ¥1,000"),
    "2026-12-06"
  );
  // 一覧の「12 / 6」(年なし) は年が分からないため日付として扱わない
  assert.equal(K.extractReceiptDate("12 / 6"), "");
  assert.equal(K.extractReceiptDate("購入日"), "");
  assert.equal(K.extractReceiptDate(""), "");
  assert.equal(K.extractReceiptDate(null), "");
});

test("containsReceiptDate / containsDateish: 日付行と注文行の判定", () => {
  assert.equal(K.containsReceiptDate("2026 年 12 月 6 日"), true);
  assert.equal(K.containsReceiptDate("2023/07/21"), true);
  assert.equal(K.containsReceiptDate("作品タイトル"), false);
  // 年なしの月 / 日は完全な日付ではない
  assert.equal(K.containsReceiptDate("12 / 6"), false);
  // 注文行の判定では年なしの月 / 日も日付らしいものとして扱う
  assert.equal(K.containsDateish("12 / 6"), true);
  assert.equal(K.containsDateish("2026 年 12 月 6 日"), true);
  assert.equal(K.containsDateish("作品タイトル"), false);
  assert.equal(K.containsDateish(""), false);
});

test("isReceiptNoiseLine: モーダルのノイズ行と実タイトルの切り分け", () => {
  // 金額の行 (円で終わる・合計系ラベルを含む)
  assert.equal(K.isReceiptNoiseLine("1,806 円"), true);
  assert.equal(K.isReceiptNoiseLine("（ポイント使用） -726 円"), true);
  assert.equal(K.isReceiptNoiseLine("合計金額(税込) 2,532 円"), true);
  // 合計系ラベルだけの行
  assert.equal(K.isReceiptNoiseLine("合計金額(税込)"), true);
  assert.equal(K.isReceiptNoiseLine("小計"), true);
  assert.equal(K.isReceiptNoiseLine("クーポン割引"), true);
  assert.equal(K.isReceiptNoiseLine("消費税額(税率10%)"), true);
  assert.equal(K.isReceiptNoiseLine("支払額"), true);
  // 日付の行 (スラッシュ形式・和文形式とも)
  assert.equal(K.isReceiptNoiseLine("発行日：2026/12/06"), true);
  assert.equal(K.isReceiptNoiseLine("購入日：2026/12/06"), true);
  assert.equal(K.isReceiptNoiseLine("2026 年 12 月 6 日"), true);
  // 数量などの数字だけの行
  assert.equal(K.isReceiptNoiseLine("1"), true);
  assert.equal(K.isReceiptNoiseLine("6"), true);
  assert.equal(K.isReceiptNoiseLine("1,234"), true);
  // 見出し・宛名・列見出し
  assert.equal(K.isReceiptNoiseLine("領収書"), true);
  assert.equal(K.isReceiptNoiseLine("様"), true);
  assert.equal(K.isReceiptNoiseLine("商品名"), true);
  assert.equal(K.isReceiptNoiseLine("数量"), true);
  assert.equal(K.isReceiptNoiseLine("金額(税込)"), true);
  // 空行はタイトルではない
  assert.equal(K.isReceiptNoiseLine(""), true);
  assert.equal(K.isReceiptNoiseLine("  "), true);
  assert.equal(K.isReceiptNoiseLine(null), true);
  // 実タイトルはノイズではない
  assert.equal(K.isReceiptNoiseLine("【単話】本当の作品タイトル"), false);
  assert.equal(K.isReceiptNoiseLine("タイトルに数字123が入る作品"), false);
});

test("buildReceiptDateMap: 同タイトルは最も古い日付、無効な行は無視", () => {
  const map = K.buildReceiptDateMap([
    { title: "作品A", date: "2024/05/01" },
    { title: "作品A", date: "2023/01/15" },
    { title: "作品A", date: "2025/12/31" },
    { title: "作品B", date: "2023年7月21日" },
    { title: "", date: "2023/01/01" },
    { title: "作品C", date: "日付なし" },
  ]);
  assert.equal(map.get("作品A"), "2023-01-15");
  assert.equal(map.get("作品B"), "2023-07-21");
  assert.equal(map.size, 2);
});

test("matchReceiptDates: 完全一致・最も古い日付・未一致の切り分け", () => {
  const works = [
    work("komiflo", "101", "作品A", null),
    work("komiflo", "102", "作品B", "2024-01-01"), // 明細の方が古い → 更新
    work("komiflo", "103", "作品C", "2020-01-01"), // 明細の方が新しい → 保持
    work("komiflo", "104", "作品D", null), // 明細に無い → 空のまま
    work("dlsite", "RJ1", "作品A", null), // 他ソースは対象外
  ];
  const pairs = [
    { title: "作品A", date: "2023/03/03" },
    { title: "作品B", date: "2022/02/02" },
    { title: "作品C", date: "2021/06/06" },
    { title: "作品Z", date: "2020/01/01" }, // 蔵書に無いタイトル
  ];
  const plan = K.matchReceiptDates(works, pairs);
  assert.equal(plan.matchedWorks, 3);
  assert.deepEqual(plan.unmatchedTitles, ["作品Z"]);
  assert.equal(plan.undatedWorks, 1); // 作品D
  const byTitle = new Map(plan.updates.map((u) => [u.title, u.purchase_date]));
  assert.equal(byTitle.get("作品A"), "2023-03-03");
  assert.equal(byTitle.get("作品B"), "2022-02-02");
  assert.ok(!byTitle.has("作品C")); // 既存の方が古いので更新しない
  assert.equal(plan.updates.length, 2);
});

test("実データ CSV: 24件 import → 明細適用で 7件に購入日", async (t) => {
  if (!fs.existsSync(KOMIFLO_CSV)) {
    t.skip("実データがありません: data/komiflo_mycontents.csv");
    return;
  }
  const text = fs.readFileSync(KOMIFLO_CSV, "utf-8");
  const rows = model.parseCsv(text);
  assert.equal(rows.length, 24);
  // 明細の日付マップは CSV の purchase_date 列 (突き合わせ済み) から作る
  const pairs = rows
    .filter((r) => r.purchase_date)
    .map((r) => ({ title: r.title, date: r.purchase_date }));
  assert.equal(pairs.length, 7);

  const store = newStore();
  // 目録収集の再現: 購入日は空で取り込む
  const catalogRows = rows.map((r) => ({ ...r, purchase_date: "" }));
  const result = await store.importRows(catalogRows);
  assert.deepEqual(result, { added: 24, updated: 0, skipped: 0 });
  const st = await store.stats();
  assert.equal(st.total, 24);
  assert.deepEqual(st.per_source, { komiflo: 24 });

  const sample = await store.getWorkBySourceId("komiflo", "871");
  assert.equal(sample.category, "book");
  assert.equal(sample.purchase_date, null);

  const applied = await store.applyReceiptDates(pairs);
  assert.equal(applied.matched, 7);
  assert.equal(applied.updated, 7);
  assert.deepEqual(applied.unmatchedTitles, []);
  assert.equal(applied.undatedWorks, 17);

  const dated = await store.getWorkBySourceId("komiflo", "871");
  assert.equal(dated.purchase_date, "2023-07-21");
  const undated = await store.getWorkBySourceId("komiflo", "2070");
  assert.equal(undated.purchase_date, null);

  // 再適用しても (同日なので) 更新は増えない
  const again = await store.applyReceiptDates(pairs);
  assert.equal(again.updated, 0);
  assert.equal(again.matched, 7);
});

test("Komiflo も統一詳細収集 (listPendingDetails) の対象になる", async (t) => {
  if (!fs.existsSync(KOMIFLO_CSV)) {
    t.skip("実データがありません: data/komiflo_mycontents.csv");
    return;
  }
  const store = newStore();
  await store.importCsvText(fs.readFileSync(KOMIFLO_CSV, "utf-8"));
  await store.importRows([
    {
      source: "dlsite",
      work_id: "RJ000001",
      title: "DLsite作品",
      creator: "",
      category: "book",
      purchase_date: "2020-01-01",
    },
  ]);
  // komiflo 24件 + dlsite 1件が全て未収集で対象になる
  const pending = await store.listPendingDetails(500);
  assert.equal(pending.length, 25);
  const komifloPending = pending.filter((p) => p.source === "komiflo");
  assert.equal(komifloPending.length, 24);
  // 詳細 URL は保存済み値ではなく検証済み ID から組み立てる
  assert.ok(
    komifloPending.every(
      (p) =>
        p.detail_url ===
        "https://store.komiflo.com/item/" + p.work_id
    )
  );
  const qs = await store.enrichQueueStats();
  assert.equal(qs.unenriched, 25);
});

test("作品ページ収集の適用: 出版社・レーベルは基本情報フィールドへ、残りは extra へ", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "komiflo",
      work_id: "1995",
      title: "タイトル",
      creator: "著者",
      category: "book",
      purchase_date: "",
      detail_url: "https://store.komiflo.com/item/1995",
    },
  ]);
  // コンテンツスクリプトの抽出結果 (applyEnrichResult 経由で適用する)
  const key = model.workKey("komiflo", "1995");
  const result = await store.applyEnrichResult(key, {
    source: "komiflo",
    work_id: "1995",
    release_date: "2026-05-08",
    cover_url:
      "https://t.komiflo.com/images/414_mobile_medium_2x/contents/ab12cd.jpg",
    publisher: "出版社",
    label: "レーベル名",
    extra: {
      "ページ数": "450",
      "種類": "単行本",
      "ファイル形式": "PDF",
    },
    meta_tags: ["タグ1", "タグ2"],
  });
  assert.deepEqual(result, { applied: true });
  const w = await store.getWorkBySourceId("komiflo", "1995");
  assert.equal(w.release_date, "2026-05-08");
  assert.equal(w.page_count, 450); // extra の「ページ数」から
  assert.equal(w.publisher, "出版社");
  assert.equal(w.label, "レーベル名");
  assert.equal(w.extra["種類"], "単行本");
  assert.equal(w.extra["ファイル形式"], "PDF");
  assert.equal(
    w.cover_url,
    "https://t.komiflo.com/images/414_mobile_medium_2x/contents/ab12cd.jpg"
  );
  assert.deepEqual(w.meta_tags, ["タグ1", "タグ2"]);
  assert.ok(w.enriched_at);
  // 出版社・レーベルまで揃ったので詳細収集の対象から外れる
  assert.deepEqual(await store.listKomifloPendingDetails(60), []);
  // export の往復でもフィールドが保持される
  const exported = JSON.parse(await store.exportJson());
  assert.equal(exported.works[0].publisher, "出版社");
  assert.equal(exported.works[0].label, "レーベル名");
});

test("listKomifloPendingDetails: 未収集・項目不足の komiflo 作品を上限つきで返す", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "komiflo",
      work_id: "1",
      title: "未収集A",
      purchase_date: "2024-01-01",
      detail_url: "https://store.komiflo.com/item/1",
    },
    {
      source: "komiflo",
      work_id: "2",
      title: "未収集B",
      purchase_date: "2025-01-01",
      detail_url: "https://store.komiflo.com/item/2",
    },
    {
      source: "komiflo",
      work_id: "3",
      title: "収集済み",
      purchase_date: "2026-01-01",
      detail_url: "https://store.komiflo.com/item/3",
    },
    {
      source: "komiflo",
      work_id: "4",
      title: "詳細URLなし",
      purchase_date: "2026-06-01",
      detail_url: "",
    },
    {
      source: "dlsite",
      work_id: "RJ1",
      title: "他ソース",
      detail_url: "https://www.dlsite.com/example",
    },
  ]);
  // 作品 3 は出版社・レーベルまで揃えて初めて対象外になる
  await store.applyEnrichment(
    [
      {
        source: "komiflo",
        work_id: "3",
        release_date: "2026-01-02",
        publisher: "出版社",
        label: "レーベル",
      },
    ],
    "テスト"
  );
  const all = await store.listKomifloPendingDetails(60);
  // 収集完了・他ソースは対象外。詳細 URL は保存済み値ではなく
  // 検証済み ID から組み立てるため、保存済み URL が無い作品も対象になる。
  // 並びは実効日の新しい順
  assert.deepEqual(
    all.map((x) => x.work_id),
    ["4", "2", "1"]
  );
  assert.deepEqual(all[1], {
    work_id: "2",
    title: "未収集B",
    detail_url: "https://store.komiflo.com/item/2",
  });
  const capped = await store.listKomifloPendingDetails(1);
  assert.equal(capped.length, 1);
  assert.equal(capped[0].work_id, "4");
});

test("listKomifloPendingDetails: 保存済み detail_url が毒入りでも組み立て URL を返す", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "komiflo",
      work_id: "42",
      title: "毒入り",
      detail_url: "https://evil.example/item/42",
    },
  ]);
  const pending = await store.listKomifloPendingDetails(10);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].detail_url, "https://store.komiflo.com/item/42");
});

test("normaliseRow: extra は文字列の組だけ通す", () => {
  const row = model.normaliseRow({
    source: "komiflo",
    work_id: "1",
    title: "t",
    extra: { "ページ数": 450, "空": "", "出版社名": "社" },
  });
  assert.deepEqual(row.extra, { "ページ数": "450", "出版社名": "社" });
});

test("summariseTourResults: 成功・失敗 (理由つき) を対象順に集計する", () => {
  const pending = [
    { work_id: "101", detail_url: "https://store.komiflo.com/item/101" },
    { work_id: "102", detail_url: "https://store.komiflo.com/item/102" },
    { work_id: "103", detail_url: "https://store.komiflo.com/item/103" },
  ];
  const agg = K.summariseTourResults(pending, {
    101: { ok: true, reason: "" },
    102: { ok: false, reason: "詳細ボタン(i)が見つかりませんでした" },
    103: { ok: true },
  });
  assert.equal(agg.okCount, 2);
  assert.equal(agg.failCount, 1);
  assert.deepEqual(agg.list, [
    { work_id: "101", ok: true, reason: "" },
    { work_id: "102", ok: false, reason: "詳細ボタン(i)が見つかりませんでした" },
    { work_id: "103", ok: true, reason: "" },
  ]);
});

test("summariseTourResults: 結果の無い作品は「見つかりませんでした」の失敗", () => {
  const agg = K.summariseTourResults(
    [{ work_id: "201" }, { work_id: "202" }],
    { 201: { ok: true } }
  );
  assert.equal(agg.okCount, 1);
  assert.equal(agg.failCount, 1);
  assert.deepEqual(agg.list[1], {
    work_id: "202",
    ok: false,
    reason: "購入一覧で見つかりませんでした",
  });
});

test("summariseTourResults: 空の対象と不正な行では 0 件になる", () => {
  assert.deepEqual(K.summariseTourResults([], {}), {
    list: [],
    okCount: 0,
    failCount: 0,
  });
  const agg = K.summariseTourResults([{ work_id: "" }, null, {}], null);
  assert.deepEqual(agg, { list: [], okCount: 0, failCount: 0 });
});

test("tourWatchdogAction: 順調な間は none", () => {
  const base = {
    now: 100000,
    lastBeatAt: 95000,
    onErrorPage: false,
    errorSince: 0,
    recreations: 0,
    maxRecreations: 2,
    errorUrlMs: 10000,
    stallMs: 120000,
  };
  assert.equal(K.tourWatchdogAction(base), "none");
  // エラーページに着いた直後 (滞留時間が短い) もまだ様子見
  assert.equal(
    K.tourWatchdogAction({ ...base, onErrorPage: true, errorSince: 95000 }),
    "none"
  );
});

test("tourWatchdogAction: エラーページ滞留が長ければ recover-error (停滞より優先)", () => {
  const act = K.tourWatchdogAction({
    now: 200000,
    lastBeatAt: 0, // ハートビートも止まっているが、まず一覧へ戻す
    onErrorPage: true,
    errorSince: 100000,
    recreations: 0,
    maxRecreations: 2,
    errorUrlMs: 10000,
    stallMs: 120000,
  });
  assert.equal(act, "recover-error");
});

test("tourWatchdogAction: ハートビート停止で recreate、上限後は giveup", () => {
  const base = {
    now: 200000,
    lastBeatAt: 1000,
    onErrorPage: false,
    errorSince: 0,
    maxRecreations: 2,
    errorUrlMs: 10000,
    stallMs: 120000,
  };
  assert.equal(K.tourWatchdogAction({ ...base, recreations: 0 }), "recreate");
  assert.equal(K.tourWatchdogAction({ ...base, recreations: 1 }), "recreate");
  assert.equal(K.tourWatchdogAction({ ...base, recreations: 2 }), "giveup");
  // ハートビートが新しい場合は停滞とみなさない
  assert.equal(
    K.tourWatchdogAction({ ...base, lastBeatAt: 199000, recreations: 2 }),
    "none"
  );
});

test("normaliseLabelText: 末尾コロン付きラベルが素のラベルと一致する", () => {
  // 実ページのラベル要素は「配信開始日：」のように末尾の全角コロン
  // 付きで描画される (値は兄弟要素)。正規化後に完全一致で比べる。
  assert.equal(K.normaliseLabelText("配信開始日："), "配信開始日");
  assert.equal(K.normaliseLabelText("ページ数:"), "ページ数");
  assert.equal(K.normaliseLabelText("出版社名："), "出版社名");
  assert.equal(K.normaliseLabelText("レーベル："), "レーベル");
  // コロンの無いラベルもそのまま一致する
  assert.equal(K.normaliseLabelText("配信開始日"), "配信開始日");
  // 前後の空白・コロン前の空白も畳む
  assert.equal(K.normaliseLabelText("  配信開始日：  "), "配信開始日");
  assert.equal(K.normaliseLabelText("配信開始日 ："), "配信開始日");
  // ラベルで始まるだけの長い文字列はラベルと一致しない
  assert.notEqual(K.normaliseLabelText("配信開始日：2026/05/08"), "配信開始日");
  assert.notEqual(K.normaliseLabelText("ページ数：450"), "ページ数");
  // 空・null は空文字列
  assert.equal(K.normaliseLabelText(""), "");
  assert.equal(K.normaliseLabelText(null), "");
});
