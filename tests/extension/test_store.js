"use strict";
/*
 * extension/lib/store.js + model.js のデータ層テスト (Node)。
 *
 * インメモリ backend を使い、実データ (data/library_export_for_pc.json、
 * git 管理外) の import・再 import でのユーザー状態保持・本棚復元・
 * added_at (取り込み日) の意味論・詳細収集キューを検証する。
 * 実データが無い環境ではそのテストをスキップする。
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_parse.js tests/extension/test_store.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const model = require("../../extension/lib/model.js");
const { createStore } = require("../../extension/lib/store.js");
const { createMemoryBackend } = require("./memory_backend.js");

const EXPORT_JSON = path.join(
  __dirname, "..", "..", "data", "library_export_for_pc.json"
);

function newStore() {
  return createStore(createMemoryBackend());
}

function loadExport(t) {
  if (!fs.existsSync(EXPORT_JSON)) {
    t.skip("実データがありません: data/library_export_for_pc.json");
    return null;
  }
  return fs.readFileSync(EXPORT_JSON, "utf-8");
}

test("実データ export の import: 全件と本棚が入る", async (t) => {
  const text = loadExport(t);
  if (text === null) return;
  const data = JSON.parse(text);
  const store = newStore();
  const result = await store.importJsonText(text, "テスト");
  assert.equal(result.skipped, 0);
  assert.equal(result.added, data.works.length);

  const st = await store.stats();
  assert.equal(st.total, data.works.length);
  const expectedPerSource = {};
  for (const w of data.works) {
    expectedPerSource[w.source] = (expectedPerSource[w.source] || 0) + 1;
  }
  assert.deepEqual(st.per_source, expectedPerSource);

  const shelves = await store.listShelves();
  assert.equal(shelves.length, data.shelves.length);
  assert.equal(shelves[0].name, data.shelves[0].name);
  assert.equal(shelves[0].count, data.shelves[0].work_keys.length);
  const members = await store.shelfWorks(shelves[0].id);
  assert.equal(members.length, data.shelves[0].work_keys.length);

  // added_at は移行元 export の first_seen_at を引き継ぐ
  const sample = data.works[0];
  const work = await store.getWorkBySourceId(sample.source, sample.work_id);
  assert.equal(work.added_at, sample.first_seen_at);
  assert.equal(work.first_seen_at, sample.first_seen_at);
});

test("再 import でユーザー状態と added_at が保持される", async (t) => {
  const text = loadExport(t);
  if (text === null) return;
  const data = JSON.parse(text);
  const store = newStore();
  await store.importJsonText(text);

  const sample = data.works.find((w) => w.source === "fanza_doujin");
  const key = model.workKey(sample.source, sample.work_id);
  await store.setUserTags(key, ["お気に入り", "再読"]);
  await store.updateWork(key, { read_status: "読了", note: "メモです" });
  const before = await store.getWork(key);

  const result = await store.importJsonText(text, "再取り込み");
  assert.equal(result.added, 0);
  assert.equal(result.updated, data.works.length);

  const after = await store.getWork(key);
  assert.deepEqual(after.user_tags, ["お気に入り", "再読"]);
  assert.equal(after.read_status, "読了");
  assert.equal(after.note, "メモです");
  assert.equal(after.added_at, before.added_at);
  assert.equal(after.first_seen_at, before.first_seen_at);
  // 本棚所属も保持される
  assert.deepEqual(after.shelf_ids.slice().sort(), before.shelf_ids.slice().sort());
});

test("詳細収集で埋めたブックス購入日は目録の再 import で消えない", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "fanza_books",
      work_id: "b000test00001",
      title: "テスト作品",
      creator: "作者",
      category: "コミック",
      purchase_date: "",
      cover_url: "",
      detail_url: "https://book.dmm.co.jp/product/1/b000test00001/",
    },
  ]);
  const key = model.workKey("fanza_books", "b000test00001");
  let work = await store.getWork(key);
  assert.equal(work.purchase_date, null);

  await store.applyEnrichment([
    { source: "fanza_books", work_id: "b000test00001", purchase_date: "2026-01-15" },
  ]);
  work = await store.getWork(key);
  assert.equal(work.purchase_date, "2026-01-15");

  // 目録の再取り込み (購入日は空) でも消えない
  await store.importRows([
    {
      source: "fanza_books",
      work_id: "b000test00001",
      title: "テスト作品",
      creator: "作者",
      category: "コミック",
      purchase_date: "",
      cover_url: "",
      detail_url: "https://book.dmm.co.jp/product/1/b000test00001/",
    },
  ]);
  work = await store.getWork(key);
  assert.equal(work.purchase_date, "2026-01-15");
});

test("再 import: 空欄の目録項目で既存値 (著者・表紙など) は消えない", async () => {
  const store = newStore();
  const cover =
    "https://ebook-assets.dmm.co.jp/digital/e-book/b000test00002/b000test00002ps.webp";
  await store.importRows([
    {
      source: "fanza_books",
      work_id: "b000test00002",
      title: "テスト作品2",
      creator: "作者A",
      category: "コミック",
      purchase_date: "",
      cover_url: cover,
      detail_url: "https://book.dmm.co.jp/product/2/b000test00002/",
    },
  ]);
  const key = model.workKey("fanza_books", "b000test00002");
  let work = await store.getWork(key);
  assert.equal(work.creator, "作者A");
  assert.equal(work.cover_url, cover);

  // コレクターが著者・表紙などを空欄で返す再取り込みでも既存値は残る
  // (ブックスは著者が空欄で収集されるため、これが無いと全件消える)
  await store.importRows([
    {
      source: "fanza_books",
      work_id: "b000test00002",
      title: "",
      creator: "",
      category: "",
      purchase_date: "",
      cover_url: "",
      detail_url: "",
    },
  ]);
  work = await store.getWork(key);
  assert.equal(work.title, "テスト作品2");
  assert.equal(work.creator, "作者A");
  assert.equal(work.category, "コミック");
  assert.equal(work.cover_url, cover);
  assert.equal(
    work.detail_url,
    "https://book.dmm.co.jp/product/2/b000test00002/"
  );

  // 空でない値が来れば上書きされる
  await store.importRows([
    {
      source: "fanza_books",
      work_id: "b000test00002",
      title: "テスト作品2",
      creator: "作者B",
      category: "コミック",
      purchase_date: "",
      cover_url: "",
      detail_url: "https://book.dmm.co.jp/product/2/b000test00002/",
    },
  ]);
  work = await store.getWork(key);
  assert.equal(work.creator, "作者B");
  assert.equal(work.cover_url, cover);
});

test("added_at: 初回 import で付き、再 import で上書きされない", async () => {
  const store = newStore();
  await store.importRows([
    { source: "dlsite", work_id: "RJ999999", title: "A", creator: "", category: "book", purchase_date: "2020-05-01" },
  ]);
  const key = model.workKey("dlsite", "RJ999999");
  const first = await store.getWork(key);
  assert.ok(first.added_at);
  await store.importRows([
    { source: "dlsite", work_id: "RJ999999", title: "A2", creator: "", category: "book", purchase_date: "2020-05-01", added_at: "1999-01-01T00:00:00+0900" },
  ]);
  const second = await store.getWork(key);
  assert.equal(second.added_at, first.added_at);
  assert.equal(second.title, "A2"); // 目録項目は更新される
});

test("実効日ソート: 購入日なしは added_at の位置に並ぶ / 年フィルタは購入日のみ", async () => {
  const store = newStore();
  const rows = [
    { source: "dlsite", work_id: "RJ000001", title: "A", creator: "", category: "", purchase_date: "2026-01-01", added_at: "2026-02-01T00:00:00+0900" },
    { source: "dlsite", work_id: "RJ000002", title: "B", creator: "", category: "", purchase_date: "", added_at: "2026-06-01T00:00:00+0900" },
    { source: "dlsite", work_id: "RJ000003", title: "C", creator: "", category: "", purchase_date: "2025-01-01", added_at: "2026-03-01T00:00:00+0900" },
  ];
  await store.importRows(rows);
  const { works } = await store.listWorks({}, { sort: "purchase_date", direction: "desc" });
  assert.deepEqual(works.map((w) => w.title), ["B", "A", "C"]);
  // 購入年フィルタは purchase_date のみ対象 (B は取り込み年が 2026 でも入らない)
  const filtered = await store.listWorks({ year: "2026" }, {});
  assert.deepEqual(filtered.works.map((w) => w.title), ["A"]);
});

test("詳細収集キュー: 実効日順・失敗上限・結果適用", async () => {
  const store = newStore();
  await store.importRows([
    { source: "fanza_doujin", work_id: "d_000001", title: "古い", creator: "", category: "", purchase_date: "2020-01-01" },
    { source: "fanza_doujin", work_id: "d_000002", title: "新しい", creator: "", category: "", purchase_date: "2026-01-01" },
    { source: "fanza_books", work_id: "b0000000001", title: "購入日なし", creator: "", category: "", purchase_date: "", added_at: "2026-07-01T00:00:00+0900", detail_url: "https://book.dmm.co.jp/product/1/b0000000001/" },
  ]);
  // 購入日が無い作品が、実効日 (取り込み日) で先頭に来る
  const pending0 = await store.listPendingDetails(500);
  assert.deepEqual(
    pending0.map((p) => p.work_id),
    ["b0000000001", "d_000002", "d_000001"]
  );
  // 詳細 URL は検証済み ID から組み立てる (保存済み値の検証込み)
  assert.equal(
    pending0[0].detail_url,
    "https://book.dmm.co.jp/product/1/b0000000001/"
  );
  assert.equal(
    pending0[1].detail_url,
    "https://www.dmm.co.jp/dc/doujin/-/detail/=/cid=d_000002/"
  );

  // 失敗を重ねると gave_up になり、対象から外れる
  const key = pending0[0].key;
  for (let i = 0; i < 4; i++) {
    const r = await store.recordEnrichFailure(key, false);
    assert.equal(r.gave_up, false);
  }
  const r5 = await store.recordEnrichFailure(key, false);
  assert.equal(r5.gave_up, true);
  const pending1 = await store.listPendingDetails(500);
  assert.deepEqual(
    pending1.map((p) => p.work_id),
    ["d_000002", "d_000001"]
  );

  // 結果適用で enriched_at が付き、対象から外れる
  await store.applyEnrichResult(pending1[0].key, {
    release_date: "2025-12-01",
    page_count: 120,
    series: "シリーズ",
    meta_tags: ["タグ1", "タグ2"],
  });
  const done = await store.getWork(pending1[0].key);
  assert.ok(done.enriched_at);
  assert.equal(done.release_date, "2025-12-01");
  assert.equal(done.page_count, 120);
  assert.deepEqual(done.meta_tags, ["タグ1", "タグ2"]);
  const pending2 = await store.listPendingDetails(500);
  assert.deepEqual(
    pending2.map((p) => p.work_id),
    ["d_000001"]
  );

  // 販売停止は即 gave_up
  await store.recordEnrichFailure(pending2[0].key, true);
  assert.deepEqual(await store.listPendingDetails(500), []);
});

test("詳細収集キュー: 収集済みブックスでも期待項目が欠ければ再対象になる", async () => {
  const store = newStore();
  await store.importRows([
    { source: "fanza_books", work_id: "b0000000001", title: "A", creator: "", category: "", purchase_date: "", added_at: "2026-07-01T00:00:00+0900" },
    { source: "fanza_doujin", work_id: "d_000001", title: "C", creator: "", category: "", purchase_date: "", added_at: "2026-05-01T00:00:00+0900" },
    { source: "fanza_books", work_id: "b0000000003", title: "D", creator: "", category: "", purchase_date: "2026-02-02", added_at: "2026-04-01T00:00:00+0900" },
    { source: "fanza_books", work_id: "b0000000002", title: "B", creator: "", category: "アダルトマンガ単行本", purchase_date: "2026-01-01", added_at: "2026-06-01T00:00:00+0900" },
  ]);
  const pendingIds = async () =>
    (await store.listPendingDetails(500)).map((p) => p.work_id);
  assert.deepEqual(await pendingIds(), [
    "b0000000001",
    "d_000001",
    "b0000000003",
    "b0000000002",
  ]);

  // A: 期待項目 (購入日・カテゴリー・出版社) が無いまま
  // 収集が成功しても、再対象のままになり、試行として数えられる
  // (成功扱いで試行回数が消えない)
  const aKey = model.workKey("fanza_books", "b0000000001");
  await store.applyEnrichResult(aKey, {
    release_date: "2025-02-03",
    page_count: 167,
    series: "シリーズ",
    meta_tags: ["タグ"],
  });
  const aWork = await store.getWork(aKey);
  assert.ok(aWork.enriched_at);
  assert.equal(aWork.purchase_date, null);
  assert.equal((await store.enrichQueueStats()).attempted, 1);
  assert.equal((await pendingIds())[0], "b0000000001");

  // A: 期待項目が全て取れれば完了し、試行回数も消える
  await store.applyEnrichResult(aKey, {
    release_date: "2025-02-03",
    purchase_date: "2026-12-04",
    category: "アダルトマンガ単行本",
    publisher: "出版社A",
    label: "レーベルA",
  });
  const aDone = await store.getWork(aKey);
  assert.equal(aDone.purchase_date, "2026-12-04");
  assert.equal(aDone.category, "アダルトマンガ単行本");
  assert.equal(aDone.publisher, "出版社A");
  assert.equal(aDone.label, "レーベルA");
  assert.equal((await store.enrichQueueStats()).attempted, 0);
  assert.deepEqual(await pendingIds(), ["d_000001", "b0000000003", "b0000000002"]);

  // C: 同人は購入日が無くても収集済みなら対象外。カテゴリーも適用されない
  const cKey = model.workKey("fanza_doujin", "d_000001");
  await store.applyEnrichResult(cKey, {
    release_date: "2026-09-28",
    category: "コミック",
  });
  const cWork = await store.getWork(cKey);
  assert.equal(cWork.category, "");
  assert.deepEqual(await pendingIds(), ["b0000000003", "b0000000002"]);

  // D: 購入日はあるがカテゴリー等が欠けているブックスも再対象で、
  // 期待項目が埋まれば完了する
  const dKey = model.workKey("fanza_books", "b0000000003");
  await store.applyEnrichResult(dKey, {
    category: "アダルトマンガ単行本",
    publisher: "出版社D",
    label: "レーベルD",
  });
  assert.equal((await store.getWork(dKey)).category, "アダルトマンガ単行本");
  assert.deepEqual(await pendingIds(), ["b0000000002"]);

  // B: 購入日・カテゴリーがあっても出版社が欠ければ再対象で、
  // 埋まれば対象外になる
  const bKey = model.workKey("fanza_books", "b0000000002");
  await store.applyEnrichResult(bKey, { release_date: "2025-11-14" });
  assert.deepEqual(await pendingIds(), ["b0000000002"]);
  await store.applyEnrichResult(bKey, {
    publisher: "出版社B",
    label: "レーベルB",
  });
  assert.deepEqual(await pendingIds(), []);
  assert.equal((await store.enrichQueueStats()).unenriched, 0);
});

test("詳細収集キュー: 再対象のブックスも試行上限で gave_up になる", async () => {
  const store = newStore();
  await store.importRows([
    { source: "fanza_books", work_id: "b0000000009", title: "E", creator: "", category: "", purchase_date: "", added_at: "2026-07-01T00:00:00+0900" },
  ]);
  const eKey = model.workKey("fanza_books", "b0000000009");
  // 期待項目が取れないまま成功すると試行1回分として数えられる
  await store.applyEnrichResult(eKey, { release_date: "2025-01-01" });
  assert.equal((await store.enrichQueueStats()).unenriched, 1);
  for (let i = 0; i < 3; i++) {
    const r = await store.recordEnrichFailure(eKey, false);
    assert.equal(r.gave_up, false);
  }
  const r5 = await store.recordEnrichFailure(eKey, false);
  assert.equal(r5.gave_up, true);
  assert.deepEqual(await store.listPendingDetails(500), []);
});

test("詳細収集の失敗情報: 理由の記録・絞り込み・統計", async () => {
  const store = newStore();
  await store.importRows([
    { source: "fanza_doujin", work_id: "d_000001", title: "失敗した作品", creator: "", category: "", purchase_date: "2026-01-01" },
    { source: "fanza_doujin", work_id: "d_000002", title: "未試行の作品", creator: "", category: "", purchase_date: "2026-02-01" },
    { source: "fanza_books", work_id: "b0000000001", title: "未充足の作品", creator: "", category: "", purchase_date: "", added_at: "2026-03-01T00:00:00+0900" },
  ]);
  const failKey = model.workKey("fanza_doujin", "d_000001");
  const missingKey = model.workKey("fanza_books", "b0000000001");

  // 失敗記録が無ければ null
  assert.equal(await store.enrichFailureFor(failKey), null);

  // 理由つきで記録すると、理由・回数・最終試行が引ける
  await store.recordEnrichFailure(failKey, false, "サイトのエラーページに移動しました");
  const f1 = await store.enrichFailureFor(failKey);
  assert.equal(f1.attempts, 1);
  assert.equal(f1.gave_up, false);
  assert.equal(f1.last_reason, "サイトのエラーページに移動しました");
  assert.ok(f1.last_attempt_at);

  // 理由なしの記録では前回の理由が残り、新しい理由では上書きされる
  await store.recordEnrichFailure(failKey, false);
  assert.equal(
    (await store.enrichFailureFor(failKey)).last_reason,
    "サイトのエラーページに移動しました"
  );
  await store.recordEnrichFailure(failKey, false, "年齢確認を通過できませんでした");
  const f3 = await store.enrichFailureFor(failKey);
  assert.equal(f3.attempts, 3);
  assert.equal(f3.last_reason, "年齢確認を通過できませんでした");

  // 訪問はできたが期待項目が欠けた場合も、欠けた項目名入りの理由で残る
  await store.applyEnrichResult(missingKey, { release_date: "2025-01-01" });
  const fm = await store.enrichFailureFor(missingKey);
  assert.ok(fm);
  assert.match(fm.last_reason, /期待項目が未充足/);
  assert.match(fm.last_reason, /購入日/);
  assert.match(fm.last_reason, /出版社/);

  // 「収集失敗」絞り込みは失敗記録のある作品だけを返し、失敗情報も付く
  const failed = await store.listWorks({ enriched: "failed" });
  assert.deepEqual(
    failed.works.map((w) => w.work_id).sort(),
    ["b0000000001", "d_000001"]
  );
  const failedRow = failed.works.find((w) => w.work_id === "d_000001");
  assert.equal(failedRow.enrich_failed, true);
  assert.equal(
    failedRow.enrich_failure.last_reason,
    "年齢確認を通過できませんでした"
  );
  // 既存の絞り込みは従来どおり (未収集と失敗は別々に数える)
  assert.equal((await store.listWorks({ enriched: "no" })).total, 2);
  assert.equal((await store.listWorks({ enriched: "" })).total, 3);

  // model.filterWorks 単体でも enriched=failed は enrich_failed で判定する
  const direct = model.filterWorks(
    [
      { key: "a", enrich_failed: true },
      { key: "b", enrich_failed: false },
      { key: "c" },
    ],
    { enriched: "failed" }
  );
  assert.deepEqual(direct.map((w) => w.key), ["a"]);

  // 統計にも失敗件数が出る
  assert.equal((await store.stats()).enrich_failed, 2);

  // 期待項目が揃うと失敗記録は消え、絞り込み・統計からも外れる
  await store.applyEnrichResult(missingKey, {
    purchase_date: "2026-12-04",
    category: "アダルトマンガ単行本",
    publisher: "出版社A",
    label: "レーベルA",
  });
  assert.equal(await store.enrichFailureFor(missingKey), null);
  assert.equal((await store.listWorks({ enriched: "failed" })).total, 1);
  assert.equal((await store.stats()).enrich_failed, 1);

  // gave_up した作品も失敗として引け、印が付く
  await store.recordEnrichFailure(failKey, true, "販売停止のため詳細ページが開けませんでした");
  const fg = await store.enrichFailureFor(failKey);
  assert.equal(fg.gave_up, true);
  assert.equal(fg.last_reason, "販売停止のため詳細ページが開けませんでした");
  assert.equal((await store.listWorks({ enriched: "failed" })).total, 1);
});

test("詳細収集: ブックスのレーベルは任意で、レーベルのみの未充足記録は解消済み扱い", async () => {
  const store = newStore();
  await store.importRows([
    { source: "fanza_books", work_id: "b0000000011", title: "レーベル無しの本", creator: "", category: "", purchase_date: "", added_at: "2026-07-01T00:00:00+0900" },
    { source: "fanza_books", work_id: "b0000000012", title: "出版社も無い本", creator: "", category: "", purchase_date: "", added_at: "2026-07-02T00:00:00+0900" },
  ]);
  const labelKey = model.workKey("fanza_books", "b0000000011");
  const pubKey = model.workKey("fanza_books", "b0000000012");

  // 購入日・カテゴリー・出版社が揃えば、レーベルが無くても完了し、
  // 収集対象にも入らない
  await store.applyEnrichResult(labelKey, {
    purchase_date: "2026-12-01",
    category: "アダルトマンガ単行本",
    publisher: "出版社L",
  });
  assert.deepEqual(store.missingDetailFields(await store.getWork(labelKey)), []);
  assert.equal(await store.enrichFailureFor(labelKey), null);
  assert.deepEqual(
    (await store.listPendingDetails(500)).map((p) => p.work_id),
    ["b0000000012"]
  );

  // 旧バージョンで付いた「レーベルだけが欠けた」未充足記録は、
  // 現在の期待項目が揃っているため解消済みとして扱われる
  // (一覧の印・統計・作品詳細のいずれにも失敗として出ない)
  await store.recordEnrichFailure(labelKey, false, "期待項目が未充足: レーベル");
  assert.equal(await store.enrichFailureFor(labelKey), null);
  assert.equal((await store.listWorks({ enriched: "failed" })).total, 0);
  const row = (await store.listWorks({})).works.find(
    (w) => w.work_id === "b0000000011"
  );
  assert.equal(row.enrich_failed, false);
  assert.equal(row.enrich_failure, null);
  assert.equal((await store.stats()).enrich_failed, 0);

  // 同じ作品でもページ側エラーの理由の記録は失敗として残る
  await store.recordEnrichFailure(
    labelKey,
    false,
    "サイトのエラーページに移動しました"
  );
  const pageErr = await store.enrichFailureFor(labelKey);
  assert.ok(pageErr);
  assert.equal(pageErr.last_reason, "サイトのエラーページに移動しました");
  assert.equal((await store.listWorks({ enriched: "failed" })).total, 1);
  assert.equal((await store.stats()).enrich_failed, 1);

  // 出版社がまだ欠けている本の未充足記録は失敗のまま
  await store.applyEnrichResult(pubKey, {
    purchase_date: "2026-12-02",
    category: "アダルトマンガ単行本",
  });
  const pubFailure = await store.enrichFailureFor(pubKey);
  assert.ok(pubFailure);
  assert.match(pubFailure.last_reason, /期待項目が未充足/);
  assert.match(pubFailure.last_reason, /出版社/);
  assert.equal((await store.listWorks({ enriched: "failed" })).total, 2);
  assert.equal((await store.stats()).enrich_failed, 2);
});

test("listPendingDetails: DLsite BJ は URL が組み立てられず null で返る", async () => {
  const store = newStore();
  await store.importRows([
    { source: "dlsite", work_id: "BJ123456", title: "BJ作品", creator: "", category: "book", purchase_date: "2026-01-01" },
    { source: "dlsite", work_id: "RJ123456", title: "RJ作品", creator: "", category: "book", purchase_date: "2026-02-01" },
  ]);
  const pending = await store.listPendingDetails(500);
  assert.equal(pending.length, 2);
  const bj = pending.find((p) => p.work_id === "BJ123456");
  assert.equal(bj.detail_url, null); // ジョブ側でスキップとして数える
  const rj = pending.find((p) => p.work_id === "RJ123456");
  assert.equal(
    rj.detail_url,
    "https://www.dlsite.com/maniax/work/=/product_id/RJ123456.html"
  );
  // 上限
  assert.equal((await store.listPendingDetails(1)).length, 1);
});

test("applyEnrichResult: Komiflo は出版社・レーベルが欠ければ試行として数える", async () => {
  const store = newStore();
  await store.importRows([
    { source: "komiflo", work_id: "1995", title: "K", creator: "", category: "book", purchase_date: "" },
  ]);
  const key = model.workKey("komiflo", "1995");
  // 発売日だけでは完了にならず、試行1回分として残る
  await store.applyEnrichResult(key, { release_date: "2026-05-08" });
  assert.equal((await store.enrichQueueStats()).attempted, 1);
  assert.equal((await store.listPendingDetails(500)).length, 1);
  // 出版社・レーベルが入れば完了し、試行回数も消える
  await store.applyEnrichResult(key, { publisher: "出版社", label: "レーベル" });
  assert.equal((await store.enrichQueueStats()).attempted, 0);
  assert.deepEqual(await store.listPendingDetails(500), []);
  const w = await store.getWork(key);
  assert.equal(w.publisher, "出版社");
  assert.equal(w.label, "レーベル");
});

test("applyEnrichResult: ブックスの著者は空欄の場合だけ詳細の作家で埋める", async () => {
  const store = newStore();
  await store.importRows([
    { source: "fanza_books", work_id: "b0000000011", title: "著者なし", creator: "", category: "", purchase_date: "" },
    { source: "fanza_books", work_id: "b0000000012", title: "著者あり", creator: "既存の著者", category: "", purchase_date: "" },
    { source: "fanza_doujin", work_id: "d_000001", title: "同人", creator: "", category: "コミック", purchase_date: "" },
  ]);
  // 空欄のブックスは埋まる
  const emptyKey = model.workKey("fanza_books", "b0000000011");
  await store.applyEnrichResult(emptyKey, { creator: "詳細ページの作家" });
  assert.equal((await store.getWork(emptyKey)).creator, "詳細ページの作家");
  // 既存の著者は上書きしない
  const filledKey = model.workKey("fanza_books", "b0000000012");
  await store.applyEnrichResult(filledKey, { creator: "別の作家" });
  assert.equal((await store.getWork(filledKey)).creator, "既存の著者");
  // ブックス以外には適用しない
  const doujinKey = model.workKey("fanza_doujin", "d_000001");
  await store.applyEnrichResult(doujinKey, { creator: "誰か" });
  assert.equal((await store.getWork(doujinKey)).creator, "");
});

test("applyEnrichResult: DLsite の creator は作品ページのメーカーで上書きする", async () => {
  const store = newStore();
  await store.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "伝播した作品", creator: "サンプル堂", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000002", title: "通常の作品", creator: "既存サークル", category: "book", purchase_date: "" },
  ]);
  // 誤った creator は作品ページの値で上書きされる
  const badKey = model.workKey("dlsite", "RJ000001");
  await store.applyEnrichResult(badKey, { creator: "正しいサークル", release_date: "2020-01-01" });
  assert.equal((await store.getWork(badKey)).creator, "正しいサークル");
  // creator が取れていない結果では既存値を消さない
  const okKey = model.workKey("dlsite", "RJ000002");
  await store.applyEnrichResult(okKey, { release_date: "2020-01-01" });
  assert.equal((await store.getWork(okKey)).creator, "既存サークル");
});

test("applyEnrichResult: DLsite / 同人のタイトルは作品ページのもので上書きし、ブックスは変更しない", async () => {
  const store = newStore();
  await store.importRows([
    { source: "dlsite", work_id: "RJ000011", title: "サークル名 作品タイトル ゲーム", creator: "サークル名", category: "game", purchase_date: "" },
    { source: "fanza_doujin", work_id: "d_000011", title: "作品タイトル サークル名", creator: "サークル名", category: "コミック", purchase_date: "" },
    { source: "fanza_books", work_id: "b0000000011", title: "ブックス作品", creator: "著者", category: "", purchase_date: "" },
  ]);
  // DLsite: 一覧で混入したタイトルは作品ページのタイトルで上書きされる
  const dlKey = model.workKey("dlsite", "RJ000011");
  await store.applyEnrichResult(dlKey, { title: "作品タイトル", release_date: "2020-01-01" });
  assert.equal((await store.getWork(dlKey)).title, "作品タイトル");
  // 同人: 同様に上書きされる
  const djKey = model.workKey("fanza_doujin", "d_000011");
  await store.applyEnrichResult(djKey, { title: "作品タイトル", release_date: "2020-01-01" });
  assert.equal((await store.getWork(djKey)).title, "作品タイトル");
  // ブックス: title が渡されても変更しない
  const bkKey = model.workKey("fanza_books", "b0000000011");
  await store.applyEnrichResult(bkKey, { title: "別のタイトル", release_date: "2020-01-01" });
  assert.equal((await store.getWork(bkKey)).title, "ブックス作品");
  // title が取れていない結果では既存タイトルを消さない
  await store.applyEnrichResult(dlKey, { release_date: "2020-01-02" });
  assert.equal((await store.getWork(dlKey)).title, "作品タイトル");
});

test("clearSourceData: 対象ソースの作品・本棚所属・試行記録だけを消し、他ソースと本棚と同期履歴は残す", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "DL作品1", creator: "サークルA", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000002", title: "DL作品2", creator: "サークルB", category: "book", purchase_date: "" },
    { source: "fanza_books", work_id: "b0000000001", title: "ブックス作品", creator: "著者", category: "", purchase_date: "" },
  ]);
  const dlKey1 = model.workKey("dlsite", "RJ000001");
  const dlKey2 = model.workKey("dlsite", "RJ000002");
  const bkKey = model.workKey("fanza_books", "b0000000001");
  const shelfId = await store.createShelf("テスト棚", "", [dlKey1, bkKey]);
  await store.recordEnrichFailure(dlKey1, false);
  await store.recordEnrichFailure(bkKey, false);
  const runsBefore = (await backend.getAll("sync_runs")).length;
  assert.ok(runsBefore > 0);

  const r = await store.clearSourceData("dlsite");
  assert.equal(r.counts.works, 2);
  assert.equal(r.counts.shelf_works, 1);
  assert.equal(r.counts.enrich_attempts, 1);

  // DLsite の作品は消え、ブックスの作品は残る
  assert.equal(await store.getWork(dlKey1), null);
  assert.equal(await store.getWork(dlKey2), null);
  assert.ok(await store.getWork(bkKey));
  // 本棚そのものは残り、所属はブックス分だけ残る
  const shelves = await store.listShelves();
  assert.equal(shelves.length, 1);
  const members = await store.shelfWorks(shelfId);
  assert.deepEqual(members.map((w) => w.key), [bkKey]);
  // 試行記録はブックス分だけ残る
  const attempts = await backend.getAll("enrich_attempts");
  assert.deepEqual(attempts.map((a) => a.work_key), [bkKey]);
  // 同期履歴は履歴として残る
  assert.equal((await backend.getAll("sync_runs")).length, runsBefore);
  // 未知のソースはエラー
  await assert.rejects(() => store.clearSourceData("unknown_source"));
});

test("clearAllData: 全ストアを空にし、その後も取り込み直せる", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "DL作品", creator: "サークル", category: "game", purchase_date: "" },
    { source: "komiflo", work_id: "123", title: "Komiflo作品", creator: "著者", category: "book", purchase_date: "" },
  ]);
  const dlKey = model.workKey("dlsite", "RJ000001");
  await store.createShelf("テスト棚", "", [dlKey]);
  await store.recordEnrichFailure(dlKey, false);
  assert.ok((await backend.getAll("sync_runs")).length > 0);

  const r = await store.clearAllData();
  assert.equal(r.counts.works, 2);
  assert.equal(r.counts.shelves, 1);
  assert.equal(r.counts.shelf_works, 1);
  assert.equal(r.counts.enrich_attempts, 1);
  assert.ok(r.counts.sync_runs > 0);
  for (const name of ["works", "shelves", "shelf_works", "sync_runs", "enrich_attempts"]) {
    assert.deepEqual(await backend.getAll(name), [], name + " が空でない");
  }

  // リセット後も通常どおり取り込み直せる
  const again = await store.importRows([
    { source: "dlsite", work_id: "RJ000009", title: "取り直し", creator: "サークル", category: "game", purchase_date: "" },
  ]);
  assert.equal(again.added, 1);
  assert.ok(await store.getWork(model.workKey("dlsite", "RJ000009")));
});

test("repairPublisherLabelFields: extra の値を基本情報へ引き上げる (冪等)", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  const seed = async (source, workId, extra, fields = {}) => {
    await backend.put("works", {
      key: model.workKey(source, workId),
      source,
      work_id: workId,
      title: "タイトル " + workId,
      creator: "",
      category: "book",
      purchase_date: null,
      cover_url: "",
      detail_url: "",
      release_date: null,
      meta_tags: [],
      extra,
      enriched_at: null,
      read_status: "未読",
      note: "",
      publisher: "",
      label: "",
      ...fields,
    });
  };
  // Komiflo 形式: 出版社名 / レーベル
  await seed("komiflo", "1", { "出版社名": "社K", "レーベル": "レーベルK", "種類": "単行本" });
  // ブックス形式: 出版社 / 掲載誌・レーベル
  await seed("fanza_books", "b1", { "出版社": "社B", "掲載誌・レーベル": "レーベルB" });
  // 既にフィールドがある場合は上書きしない
  await seed("komiflo", "2", { "出版社名": "旧い社" }, { publisher: "既存の社" });
  // extra に値が無い作品は触らない
  await seed("dlsite", "RJ1", {});

  const r1 = await store.repairPublisherLabelFields();
  assert.equal(r1.updated, 2);
  const k1 = await store.getWork(model.workKey("komiflo", "1"));
  assert.equal(k1.publisher, "社K");
  assert.equal(k1.label, "レーベルK");
  // extra は残す (表示側で重複を避ける)
  assert.equal(k1.extra["出版社名"], "社K");
  const b1 = await store.getWork(model.workKey("fanza_books", "b1"));
  assert.equal(b1.publisher, "社B");
  assert.equal(b1.label, "レーベルB");
  const k2 = await store.getWork(model.workKey("komiflo", "2"));
  assert.equal(k2.publisher, "既存の社");
  assert.equal(k2.label, "");
  const rj = await store.getWork(model.workKey("dlsite", "RJ1"));
  assert.equal(rj.publisher, "");

  // 冪等: 2回目は変更なし
  const r2 = await store.repairPublisherLabelFields();
  assert.equal(r2.updated, 0);
});

test("出版社・レーベル: キーワード検索と CSV の往復", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "fanza_books",
      work_id: "b0000000001",
      title: "本A",
      creator: "作者",
      category: "コミック",
      purchase_date: "2026-01-01",
      publisher: "ユニーク出版社",
      label: "ユニークレーベル",
    },
    {
      source: "fanza_books",
      work_id: "b0000000002",
      title: "本B",
      creator: "作者",
      category: "コミック",
      purchase_date: "2026-01-02",
    },
  ]);
  // キーワード検索は出版社・レーベルにも当たる
  const byPublisher = await store.listWorks({ q: "ユニーク出版社" }, {});
  assert.deepEqual(byPublisher.works.map((w) => w.title), ["本A"]);
  const byLabel = await store.listWorks({ q: "ユニークレーベル" }, {});
  assert.deepEqual(byLabel.works.map((w) => w.title), ["本A"]);
  // normaliseRow もフィールドを通す
  const row = model.normaliseRow({
    source: "komiflo",
    work_id: "7",
    title: "t",
    publisher: "社",
    label: "レーベル",
  });
  assert.equal(row.publisher, "社");
  assert.equal(row.label, "レーベル");
  // CSV の往復で保持される
  const csv = await store.exportCsv();
  assert.ok(csv.split("\r\n")[0].endsWith("publisher,label"));
  const store2 = newStore();
  await store2.importCsvText(csv);
  const w = await store2.getWorkBySourceId("fanza_books", "b0000000001");
  assert.equal(w.publisher, "ユニーク出版社");
  assert.equal(w.label, "ユニークレーベル");
});

test("出版社・レーベル: 完全一致フィルタ (一覧のドロップダウン用)", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "fanza_books",
      work_id: "b0000000001",
      title: "本A",
      creator: "作者",
      category: "コミック",
      purchase_date: "2026-01-01",
      publisher: "出版社X",
      label: "レーベルY",
    },
    {
      source: "fanza_books",
      work_id: "b0000000002",
      title: "本B",
      creator: "作者",
      category: "コミック",
      purchase_date: "2026-01-02",
      publisher: "出版社X",
      label: "レーベルZ",
    },
    {
      source: "fanza_books",
      work_id: "b0000000003",
      title: "本C",
      creator: "作者",
      category: "コミック",
      purchase_date: "2026-01-03",
      publisher: "出版社W",
      label: "レーベルY",
    },
    {
      source: "komiflo",
      work_id: "7",
      title: "本D",
      creator: "作者",
      purchase_date: "2026-01-04",
    },
  ]);
  const titles = (r) => r.works.map((w) => w.title).sort();
  // 出版社の完全一致 (部分一致では当たらない)
  assert.deepEqual(titles(await store.listWorks({ publisher: "出版社X" }, {})), ["本A", "本B"]);
  assert.equal((await store.listWorks({ publisher: "出版社" }, {})).total, 0);
  // レーベルの完全一致
  assert.deepEqual(titles(await store.listWorks({ label: "レーベルY" }, {})), ["本A", "本C"]);
  // 出版社 + レーベルの併用は AND
  assert.deepEqual(
    titles(await store.listWorks({ publisher: "出版社X", label: "レーベルY" }, {})),
    ["本A"]
  );
  // キーワード (q) との併用も AND: q は出版社にも当たるが、レーベルでさらに絞れる
  assert.deepEqual(
    titles(await store.listWorks({ q: "出版社X", label: "レーベルZ" }, {})),
    ["本B"]
  );
  assert.equal((await store.listWorks({ q: "本", publisher: "出版社W" }, {})).total, 1);
  // 空文字はフィルタなし (出版社・レーベル未設定の作品も含む全件)
  assert.equal((await store.listWorks({ publisher: "", label: "" }, {})).total, 4);
  // フィルタキーとして保持される (表示状態の保存・復元の対象)
  const f = model.emptyFilters();
  assert.equal(f.publisher, "");
  assert.equal(f.label, "");
});

test("複数選択タグ: 選択したタグをすべて持つ作品だけに絞る (AND)", async () => {
  const works = [
    { title: "A", user_tags: ["x", "y"], meta_tags: ["m1", "m2"] },
    { title: "B", user_tags: ["x"], meta_tags: ["m1", "m2"] },
    { title: "C", user_tags: ["x", "y"], meta_tags: ["m1"] },
    { title: "D", user_tags: [], meta_tags: [] },
    { title: "E" },
  ];
  const titles = (patch) =>
    model
      .filterWorks(works, { ...model.emptyFilters(), ...patch })
      .map((w) => w.title);
  // emptyFilters は配列キーを空配列で持つ
  const f = model.emptyFilters();
  assert.deepEqual(f.user_tags, []);
  assert.deepEqual(f.meta_tags, []);
  // 空選択 = タグでは絞らない (タグを持たない作品も含む全件)
  assert.deepEqual(titles({ user_tags: [], meta_tags: [] }), ["A", "B", "C", "D", "E"]);
  // 自分のタグの AND: x と y の両方を持つ作品だけ (部分一致の B は落ちる)
  assert.deepEqual(titles({ user_tags: ["x", "y"] }), ["A", "C"]);
  // 公式タグの AND
  assert.deepEqual(titles({ meta_tags: ["m1", "m2"] }), ["A", "B"]);
  // 両グループをまたいだ AND
  assert.deepEqual(titles({ user_tags: ["x", "y"], meta_tags: ["m1", "m2"] }), ["A"]);
  // 存在しないタグは0件
  assert.deepEqual(titles({ user_tags: ["zzz"] }), []);
  // 従来の単一タグキーも引き続き効く
  assert.deepEqual(titles({ user_tag: "y" }), ["A", "C"]);
  assert.deepEqual(titles({ meta_tag: "m2" }), ["A", "B"]);

  // store.listWorks 経由でも同じ判定になる
  const store = newStore();
  await store.importRows([
    { source: "fanza_books", work_id: "b1000000001", title: "本A", user_tags: ["x", "y"], meta_tags: ["m1", "m2"] },
    { source: "fanza_books", work_id: "b1000000002", title: "本B", user_tags: ["x"], meta_tags: ["m1", "m2"] },
    { source: "fanza_books", work_id: "b1000000003", title: "本C", user_tags: ["x", "y"], meta_tags: ["m1"] },
  ]);
  const listed = (patch) =>
    store.listWorks({ ...model.emptyFilters(), ...patch }, {}).then((r) =>
      r.works.map((w) => w.title).sort()
    );
  assert.deepEqual(await listed({ user_tags: ["x", "y"], meta_tags: ["m1", "m2"] }), ["本A"]);
  assert.deepEqual(await listed({ user_tags: [] }), ["本A", "本B", "本C"]);
});

test("export の往復で件数と本棚が一致する", async (t) => {
  const text = loadExport(t);
  if (text === null) return;
  const data = JSON.parse(text);
  const store1 = newStore();
  await store1.importJsonText(text);
  const exported = await store1.exportJson();
  const parsed = JSON.parse(exported);
  assert.equal(parsed.format, "fanza-dlsite-library/1");
  assert.equal(parsed.works.length, data.works.length);
  assert.equal(parsed.shelves.length, data.shelves.length);
  assert.equal(parsed.shelves[0].work_keys.length, data.shelves[0].work_keys.length);

  const store2 = newStore();
  await store2.importJsonText(exported);
  const st = await store2.stats();
  assert.equal(st.total, data.works.length);
  const shelves = await store2.listShelves();
  assert.equal(shelves[0].count, data.shelves[0].work_keys.length);
});

test("CSV import (BOM・引用符) と CSV export", async () => {
  const store = newStore();
  const csv =
    "﻿source,work_id,title,creator,category,purchase_date,cover_url,detail_url\r\n" +
    'dlsite,RJ123456,"タイトル, カンマ含む","サークル""引用符""",book,2026-01-02,,https://play.dlsite.com/work/RJ123456\r\n' +
    "fanza_books,b123abc456,本,作者,コミック,,,\r\n";
  const result = await store.importCsvText(csv);
  assert.deepEqual(result, { added: 2, updated: 0, skipped: 0 });
  const work = await store.getWorkBySourceId("dlsite", "RJ123456");
  assert.equal(work.title, "タイトル, カンマ含む");
  assert.equal(work.creator, 'サークル"引用符"');
  const out = await store.exportCsv();
  assert.ok(out.startsWith("source,work_id,title,creator,category,purchase_date,cover_url,detail_url,series,release_date,meta_tags"));
  assert.ok(out.includes("RJ123456"));
});

test("重複検出: 同一タイトル+作者がグループになる", async (t) => {
  const text = loadExport(t);
  if (text === null) return;
  const store = newStore();
  await store.importJsonText(text);
  const groups = await store.findDuplicates();
  assert.ok(groups.length >= 1);
  for (const g of groups) assert.ok(g.length >= 2);
});

test("work_id 正規化: ソースごとの正規形 (モデル規則)", () => {
  assert.equal(model.normaliseWorkId("dlsite", "rj123456"), "RJ123456");
  assert.equal(model.normaliseWorkId("dlsite", " vj009999 "), "VJ009999");
  assert.equal(model.normaliseWorkId("dlsite", "RJ123456"), "RJ123456");
  assert.equal(model.normaliseWorkId("fanza_doujin", "D_123456"), "d_123456");
  assert.equal(model.normaliseWorkId("fanza_doujin", "d_123456"), "d_123456");
  assert.equal(model.normaliseWorkId("fanza_books", "B915AWNMG03127"), "b915awnmg03127");
  assert.equal(model.normaliseWorkId("komiflo", " 1995 "), "1995");
  // komiflo: 数字以外を含む ID は正規化では変えず、検証で弾く
  // (数字の抜き出しは別作品への衝突を招くため。監査 Codex §5)
  assert.equal(model.normaliseWorkId("komiflo", "item/1995"), "item/1995");
  assert.equal(model.isValidWorkId("komiflo", "item/1995"), false);
  assert.equal(model.isValidWorkId("komiflo", "1995"), true);
  // 数字部分には触れない
  assert.equal(model.normaliseWorkId("dlsite", "rj001230"), "RJ001230");
});

test("work_id 検証: ブックスは dmmmg_ 形式を通し、数字なしセグメントを弾く", async () => {
  // アンダースコア入りの実在コード (dmmmg_NNNN) は取り込める
  assert.equal(model.isValidWorkId("fanza_books", "dmmmg_3790"), true);
  assert.equal(model.isValidWorkId("fanza_books", "b915awnmg03127"), true);
  assert.equal(model.isValidWorkId("fanza_books", "k568agotp04023"), true);
  assert.equal(model.isValidWorkId("fanza_books", "s152asikr00249"), true);
  // 数字を含まないセグメント (シリーズページの "volumes" 等) は弾く
  assert.equal(model.isValidWorkId("fanza_books", "volumes"), false);
  assert.equal(model.isValidWorkId("fanza_books", "b_awnmg"), false);

  // 取り込みでも同じ判定になる: dmmmg_ は入り、volumes はスキップ
  const store = newStore();
  const r = await store.importRows([
    { source: "fanza_books", work_id: "dmmmg_3790", title: "じょしラク！", creator: "DISTANCE", category: "" },
    { source: "fanza_books", work_id: "volumes", title: "シリーズページ", creator: "", category: "" },
  ]);
  assert.deepEqual(r, { added: 1, updated: 0, skipped: 1 });
  const work = await store.getWorkBySourceId("fanza_books", "dmmmg_3790");
  assert.equal(work.title, "じょしラク！");
});

test("work_id 正規化: ブックスの大文字コードは小文字レコードへ upsert される", async () => {
  const store = newStore();
  const row = (workId) => ({
    source: "fanza_books",
    work_id: workId,
    title: "常識改変による性交の実践",
    creator: "角煮煮",
    category: "",
    purchase_date: "",
    cover_url: "",
    detail_url: "https://book.dmm.co.jp/product/1234567/b915awnmg03127/",
  });
  const r1 = await store.importRows([row("b915awnmg03127")]);
  assert.deepEqual(r1, { added: 1, updated: 0, skipped: 0 });
  // コレクターが大文字コードで再送してきても二重レコードにならない
  const r2 = await store.importRows([row("B915AWNMG03127")]);
  assert.deepEqual(r2, { added: 0, updated: 1, skipped: 0 });
  const st = await store.stats();
  assert.equal(st.total, 1);
  const work = await store.getWorkBySourceId("fanza_books", "B915AWNMG03127");
  assert.equal(work.work_id, "b915awnmg03127");
});

test("work_id 正規化: DLsite・同人・Komiflo の表記ゆれも同一レコードに寄る", async () => {
  const store = newStore();
  await store.importRows([
    { source: "dlsite", work_id: "rj123456", title: "A", creator: "", category: "book" },
    { source: "fanza_doujin", work_id: "D_123456", title: "B", creator: "", category: "コミック" },
    { source: "komiflo", work_id: " 1995 ", title: "C", creator: "", category: "book" },
  ]);
  let st = await store.stats();
  assert.equal(st.total, 3);
  const r = await store.importRows([
    { source: "dlsite", work_id: "RJ123456", title: "A", creator: "", category: "book" },
    { source: "fanza_doujin", work_id: "d_123456", title: "B", creator: "", category: "コミック" },
    { source: "komiflo", work_id: "1995", title: "C", creator: "", category: "book" },
  ]);
  assert.deepEqual(r, { added: 0, updated: 3, skipped: 0 });
  st = await store.stats();
  assert.equal(st.total, 3);
  assert.equal((await store.getWorkBySourceId("dlsite", "rj123456")).work_id, "RJ123456");
  assert.equal((await store.getWorkBySourceId("fanza_doujin", "D_123456")).work_id, "d_123456");
  assert.equal((await store.getWorkBySourceId("komiflo", "1995")).work_id, "1995");
});

test("work_id 正規化: 詳細収集の表記ゆれも正規レコードに当たる", async () => {
  const store = newStore();
  await store.importRows([
    { source: "dlsite", work_id: "RJ222222", title: "A", creator: "", category: "book" },
  ]);
  const r = await store.applyEnrichment([
    { source: "dlsite", work_id: "rj222222", release_date: "2025-01-01" },
  ]);
  assert.deepEqual(r, { applied: 1, missing: 0 });
  const work = await store.getWorkBySourceId("dlsite", "RJ222222");
  assert.equal(work.release_date, "2025-01-01");
  assert.ok(work.enriched_at);
});

test("mergeWorks: 同一ソースの重複を統合する (状態・タグ・本棚の引き継ぎ)", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "dlsite", work_id: "RJ300001", title: "統合先", creator: "作者",
      category: "book", purchase_date: "", cover_url: "",
      detail_url: "https://play.dlsite.com/work/RJ300001",
      added_at: "2026-06-01T00:00:00+0900",
    },
    {
      source: "dlsite", work_id: "RJ300002", title: "統合元", creator: "作者",
      category: "book", purchase_date: "2025-03-01",
      cover_url: "https://pics.dmm.co.jp/cover.jpg",
      detail_url: "https://play.dlsite.com/work/RJ300002",
      added_at: "2026-01-01T00:00:00+0900",
    },
  ]);
  const keepKey = model.workKey("dlsite", "RJ300001");
  const dropKey = model.workKey("dlsite", "RJ300002");
  // drop 側に詳細収集の結果とユーザー状態を持たせる
  await store.applyEnrichment([
    {
      source: "dlsite", work_id: "RJ300002", series: "シリーズ",
      release_date: "2025-02-01", meta_tags: ["タグA", "タグB"],
      extra: { "出版社名": "出版社" },
    },
  ]);
  await store.setUserTags(keepKey, ["タグkeep"]);
  await store.setUserTags(dropKey, ["タグdrop"]);
  await store.updateWork(dropKey, { read_status: "読了", note: "dropのメモ" });
  const s1 = await store.createShelf("棚1", "", [keepKey, dropKey]);
  const s2 = await store.createShelf("棚2", "", [dropKey]);

  const merged = await store.mergeWorks(keepKey, dropKey);

  // 目録項目: keep の非空値が勝ち、空は drop で補われる
  assert.equal(merged.title, "統合先");
  assert.equal(merged.purchase_date, "2025-03-01");
  assert.equal(merged.cover_url, "https://pics.dmm.co.jp/cover.jpg");
  assert.equal(merged.series, "シリーズ");
  assert.equal(merged.release_date, "2025-02-01");
  assert.equal(merged.extra["出版社名"], "出版社");
  assert.ok(merged.enriched_at);
  // タグは和集合、既読は進んでいる方、メモは keep が空なら drop
  assert.deepEqual(merged.meta_tags.slice().sort(), ["タグA", "タグB"]);
  assert.deepEqual(merged.user_tags.slice().sort(), ["タグdrop", "タグkeep"]);
  assert.equal(merged.read_status, "読了");
  assert.equal(merged.note, "dropのメモ");
  // added_at は古い方
  assert.equal(merged.added_at, "2026-01-01T00:00:00+0900");
  // 本棚所属は和集合 (棚1 では重複しない)
  assert.deepEqual(merged.shelf_ids.slice().sort(), [s1, s2].sort());
  assert.equal((await store.shelfWorks(s1)).length, 1);
  const s2Members = await store.shelfWorks(s2);
  assert.equal(s2Members.length, 1);
  assert.equal(s2Members[0].key, keepKey);
  // drop は消え、統合が同期履歴に残る
  assert.equal(await store.getWork(dropKey), null);
  assert.equal((await store.stats()).total, 1);
  const runs = await store.listSyncRuns(50);
  const mergeRun = runs.find((r) => r.kind === "merge");
  assert.ok(mergeRun);
  assert.ok(mergeRun.note.includes("RJ300002"));
  assert.ok(mergeRun.note.includes("RJ300001"));
});

test("mergeWorks: 両方に値がある目録項目と extra は keep が勝つ", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "fanza_books", work_id: "b0000000001", title: "keep側", creator: "作者",
      category: "", purchase_date: "2026-01-01",
      cover_url: "https://pics.dmm.co.jp/keep.jpg", detail_url: "",
    },
    {
      source: "fanza_books", work_id: "b0000000002", title: "drop側", creator: "作者",
      category: "", purchase_date: "2025-01-01",
      cover_url: "https://pics.dmm.co.jp/drop.jpg", detail_url: "",
    },
  ]);
  const keepKey = model.workKey("fanza_books", "b0000000001");
  const dropKey = model.workKey("fanza_books", "b0000000002");
  await store.applyEnrichment([
    { source: "fanza_books", work_id: "b0000000001", extra: { "レーベル": "keepレーベル" } },
    {
      source: "fanza_books", work_id: "b0000000002",
      extra: { "レーベル": "dropレーベル", "出版社名": "drop社" },
    },
  ]);
  const merged = await store.mergeWorks(keepKey, dropKey);
  assert.equal(merged.title, "keep側");
  assert.equal(merged.purchase_date, "2026-01-01");
  assert.equal(merged.cover_url, "https://pics.dmm.co.jp/keep.jpg");
  assert.equal(merged.extra["レーベル"], "keepレーベル");
  assert.equal(merged.extra["出版社名"], "drop社");
});

test("mergeWorks: 別ソース・同一キー・存在しない作品は拒否される", async () => {
  const store = newStore();
  await store.importRows([
    { source: "dlsite", work_id: "RJ400001", title: "A", creator: "作者", category: "book" },
    { source: "fanza_doujin", work_id: "d_400001", title: "A", creator: "作者", category: "コミック" },
  ]);
  const k1 = model.workKey("dlsite", "RJ400001");
  const k2 = model.workKey("fanza_doujin", "d_400001");
  await assert.rejects(() => store.mergeWorks(k1, k2), /別ソース/);
  await assert.rejects(() => store.mergeWorks(k1, k1), /同じ作品/);
  await assert.rejects(
    () => store.mergeWorks(k1, model.workKey("dlsite", "RJ499999")),
    /見つかりません/
  );
  // 拒否されても両レコードは残る
  assert.equal((await store.stats()).total, 2);
});

test("URL 検証: https 以外とセッション系パラメータは除去される", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "dlsite",
      work_id: "RJ111111",
      title: "X",
      creator: "",
      category: "",
      cover_url: "javascript:alert(1)",
      detail_url: "https://play.dlsite.com/work/RJ111111?session=abc&foo=1#frag",
    },
  ]);
  const work = await store.getWorkBySourceId("dlsite", "RJ111111");
  assert.equal(work.cover_url, null);
  assert.equal(work.detail_url, "https://play.dlsite.com/work/RJ111111?foo=1");
});

/* ---- 監査 B2: ID 検証・上限・CSV・URL サニタイズ ---- */

test("ID 検証: 不正な work_id の行は取り込まれず skipped になる", async () => {
  const store = newStore();
  const result = await store.importRows([
    { source: "dlsite", work_id: "RJ123", title: "正常" },
    { source: "dlsite", work_id: "RJ123/../../evil", title: "パストラバーサル" },
    { source: "dlsite", work_id: "XX999", title: "接頭辞不正" },
    { source: "komiflo", work_id: "item/1995", title: "非数値" },
    { source: "komiflo", work_id: "1995", title: "正常2" },
    { source: "fanza_doujin", work_id: "d_123", title: "正常3" },
    { source: "fanza_doujin", work_id: "cid=d_123", title: "クエリ混入" },
  ]);
  assert.equal(result.added, 3);
  assert.equal(result.skipped, 4);
});

test("上限: MAX_ROWS を超える importRows は例外で、ストアは空のまま", async () => {
  const store = newStore();
  const rows = Array.from({ length: model.MAX_ROWS + 1 }, (_, i) => ({
    source: "komiflo",
    work_id: String(i + 1),
    title: "t" + i,
  }));
  await assert.rejects(() => store.importRows(rows), /上限/);
  const { total } = await store.listWorks({}, {});
  assert.equal(total, 0);
});

test("上限: タイトルが長すぎる行は skipped になる", async () => {
  const store = newStore();
  const result = await store.importRows([
    { source: "komiflo", work_id: "1", title: "x".repeat(2001) },
    { source: "komiflo", work_id: "2", title: "正常" },
  ]);
  assert.equal(result.added, 1);
  assert.equal(result.skipped, 1);
});

test("上限: 巨大なテキストの取り込みは例外になる", async () => {
  const store = newStore();
  const big = "x".repeat(model.MAX_IMPORT_BYTES + 1);
  await assert.rejects(() => store.importCsvText(big), /上限/);
  await assert.rejects(() => store.importJsonText(big), /上限/);
});

test("URL サニタイズ: userinfo は除去される", () => {
  const row = model.normaliseRow({
    source: "komiflo",
    work_id: "7",
    title: "t",
    detail_url: "https://user:pass@store.komiflo.com/item/7",
    cover_url: "https://user@t.komiflo.com/x.jpg",
  });
  assert.equal(row.detail_url, "https://store.komiflo.com/item/7");
  assert.equal(row.cover_url, "https://t.komiflo.com/x.jpg");
});

test("CSV 数式インジェクション: 先頭の =, +, -, @ は無力化される", () => {
  assert.equal(model.csvEscape("=2+5"), "'=2+5");
  assert.equal(model.csvEscape("+cmd"), "'+cmd");
  assert.equal(model.csvEscape("-2+3"), "'-2+3");
  assert.equal(model.csvEscape("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(model.csvEscape("  =2+5"), "'  =2+5");
  assert.equal(model.csvEscape("\t=2+5"), "'\t=2+5");
  assert.equal(model.csvEscape("普通のタイトル"), "普通のタイトル");
  const csv = model.buildCsv(["title"], [["=evil()"]]);
  assert.ok(csv.includes("'=evil()"));
});

test("mergeWorks の原子性: 失敗時はロールバックされる", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.importRows([
    { source: "fanza_books", work_id: "b1", title: "残す方" },
    { source: "fanza_books", work_id: "b2", title: "消す方" },
  ]);
  // トランザクションの途中で例外を起こすと、memory backend の
  // transact はスナップショットへ巻き戻す
  const key1 = model.workKey("fanza_books", "b1");
  const key2 = model.workKey("fanza_books", "b2");
  await assert.rejects(() =>
    backend.transact(["works"], async (tx) => {
      await tx.delete("works", key1);
      throw new Error("boom");
    })
  );
  assert.ok(await backend.get("works", key1));
  // 通常の統合はこれまで通り動く
  const merged = await store.mergeWorks(key1, key2);
  assert.equal(merged.work_id, "b1");
  assert.equal(await store.getWork(key2), null);
});

test("表紙ホスト許可リスト: 公式 CDN 以外の表紙は空になる", async () => {
  // モデルレベル
  assert.equal(
    model.sanitiseCoverUrl("https://pics.dmm.co.jp/x.jpg"),
    "https://pics.dmm.co.jp/x.jpg"
  );
  assert.equal(
    model.sanitiseCoverUrl("https://img.dlsite.jp/x.jpg"),
    "https://img.dlsite.jp/x.jpg"
  );
  assert.equal(model.sanitiseCoverUrl("https://evil.example/x.jpg"), null);
  assert.equal(model.sanitiseCoverUrl("https://pics.dmm.co.jp.evil.example/x.jpg"), null);
  // 取り込みレベル
  const store = newStore();
  await store.importRows([
    {
      source: "komiflo",
      work_id: "11",
      title: "t",
      cover_url: "https://tracker.example/cover.jpg",
    },
    {
      source: "komiflo",
      work_id: "12",
      title: "t2",
      cover_url: "https://t.komiflo.com/cover.jpg",
    },
  ]);
  const bad = await store.getWork(model.workKey("komiflo", "11"));
  const good = await store.getWork(model.workKey("komiflo", "12"));
  assert.equal(bad.cover_url, null);
  assert.equal(good.cover_url, "https://t.komiflo.com/cover.jpg");
  // 詳細適用レベル
  await store.applyEnrichment([
    { source: "komiflo", work_id: "12", cover_url: "https://evil.example/x.jpg" },
  ]);
  const after = await store.getWork(model.workKey("komiflo", "12"));
  assert.equal(after.cover_url, "https://t.komiflo.com/cover.jpg");
});

test("表紙 URL のサイズサフィックス除去: DMM 系は原寸 URL になる", async () => {
  // pl-100x75.jpg → pl.jpg (同人一覧のサムネイル形式)
  assert.equal(
    model.stripCoverSizeSuffix(
      "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl-100x75.jpg"
    ),
    "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl.jpg"
  );
  // pr-200x150.jpg → pr.jpg
  assert.equal(
    model.stripCoverSizeSuffix(
      "https://pics.dmm.co.jp/digital/comic/d_1/d_1pr-200x150.jpg"
    ),
    "https://pics.dmm.co.jp/digital/comic/d_1/d_1pr.jpg"
  );
  // ebook-assets も対象
  assert.equal(
    model.stripCoverSizeSuffix(
      "https://ebook-assets.dmm.co.jp/digital/e-book/b1/b1ps-120x90.jpg"
    ),
    "https://ebook-assets.dmm.co.jp/digital/e-book/b1/b1ps.jpg"
  );
  // サフィックス無しはそのまま
  assert.equal(
    model.stripCoverSizeSuffix("https://pics.dmm.co.jp/x.jpg"),
    "https://pics.dmm.co.jp/x.jpg"
  );
  // DMM 系以外のホストは、サフィックスがあっても触らない
  assert.equal(
    model.stripCoverSizeSuffix("https://img.dlsite.jp/x-100x75.jpg"),
    "https://img.dlsite.jp/x-100x75.jpg"
  );
  // クエリ文字列は保持する
  assert.equal(
    model.stripCoverSizeSuffix(
      "https://pics.dmm.co.jp/a/b-100x75.jpg?foo=bar"
    ),
    "https://pics.dmm.co.jp/a/b.jpg?foo=bar"
  );
  // sanitiseCoverUrl 経由でも除去される (取り込み・適用の入口)
  assert.equal(
    model.sanitiseCoverUrl(
      "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl-100x75.jpg"
    ),
    "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl.jpg"
  );
  assert.equal(
    model.sanitiseCoverUrl("https://img.dlsite.jp/x-100x75.jpg"),
    "https://img.dlsite.jp/x-100x75.jpg"
  );
  // 取り込みレベル: サフィックス付きで取り込んでも原寸で保存される
  const store = newStore();
  await store.importRows([
    {
      source: "fanza_doujin",
      work_id: "d_818978",
      title: "t",
      cover_url:
        "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl-100x75.jpg",
    },
  ]);
  const work = await store.getWork(model.workKey("fanza_doujin", "d_818978"));
  assert.equal(
    work.cover_url,
    "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl.jpg"
  );
});

test("upgradeCoverUrls: 保存済みの小さい表紙だけを原寸に書き換える", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  // 取り込み時の正規化を経ていない旧レコードを直接 seed する
  const seed = async (source, workId, coverUrl, extra = {}) => {
    await backend.put("works", {
      key: model.workKey(source, workId),
      source,
      work_id: workId,
      title: "タイトル " + workId,
      creator: "",
      category: "",
      purchase_date: null,
      cover_url: coverUrl,
      detail_url: null,
      read_status: "未読",
      note: "メモ " + workId,
      ...extra,
    });
  };
  await seed(
    "fanza_doujin",
    "d_818978",
    "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl-100x75.jpg"
  );
  await seed(
    "fanza_doujin",
    "d_2",
    "https://doujin-assets.dmm.co.jp/digital/comic/d_2/d_2pl.jpg"
  );
  await seed("dlsite", "RJ1", "https://img.dlsite.jp/x-100x75.jpg");
  await seed("fanza_books", "b1", null);

  const r1 = await store.upgradeCoverUrls();
  assert.equal(r1.scanned, 4);
  assert.equal(r1.updated, 1);

  const fixed = await store.getWork(model.workKey("fanza_doujin", "d_818978"));
  assert.equal(
    fixed.cover_url,
    "https://doujin-assets.dmm.co.jp/digital/comic/d_818978/d_818978pl.jpg"
  );
  // 表紙以外の項目は触らない
  assert.equal(fixed.title, "タイトル d_818978");
  assert.equal(fixed.note, "メモ d_818978");
  assert.equal(fixed.read_status, "未読");

  // サフィックス無し・他ホスト・null はそのまま
  const plain = await store.getWork(model.workKey("fanza_doujin", "d_2"));
  assert.equal(
    plain.cover_url,
    "https://doujin-assets.dmm.co.jp/digital/comic/d_2/d_2pl.jpg"
  );
  const dlsite = await store.getWork(model.workKey("dlsite", "RJ1"));
  assert.equal(dlsite.cover_url, "https://img.dlsite.jp/x-100x75.jpg");
  const noCover = await store.getWork(model.workKey("fanza_books", "b1"));
  assert.equal(noCover.cover_url, null);

  // 冪等: 2回目は変更なし
  const r2 = await store.upgradeCoverUrls();
  assert.equal(r2.scanned, 4);
  assert.equal(r2.updated, 0);
});

test("repairKomifloEnrichedMarks: 詳細が空のまま収集済みの Komiflo だけを未収集に戻す", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  const NOW = "2026-12-07T00:00:00.000Z";
  // 取り込み時の正規化を経ていない旧レコードを直接 seed する
  const seed = async (source, workId, extra = {}) => {
    await backend.put("works", {
      key: model.workKey(source, workId),
      source,
      work_id: workId,
      title: "タイトル " + workId,
      creator: "",
      category: "book",
      purchase_date: null,
      cover_url: "https://t.komiflo.com/contents/x.jpg",
      detail_url: "https://store.komiflo.com/item/" + workId,
      release_date: null,
      meta_tags: [],
      extra: {},
      enriched_at: null,
      read_status: "未読",
      note: "",
      ...extra,
    });
  };
  // 修復対象: enriched_at ありで発売日・タグ・extra が全て空
  await seed("komiflo", "1001", { enriched_at: NOW });
  // 対象外: 発売日が入っている
  await seed("komiflo", "1002", { enriched_at: NOW, release_date: "2026-01-01" });
  // 対象外: タグが入っている
  await seed("komiflo", "1003", { enriched_at: NOW, meta_tags: ["タグ"] });
  // 対象外: extra が入っている
  await seed("komiflo", "1004", { enriched_at: NOW, extra: { "ページ数": "24" } });
  // 対象外: もともと未収集
  await seed("komiflo", "1005", {});
  // 対象外: 他ソース (同じく空でも触らない)
  await seed("fanza_books", "b1", { enriched_at: NOW });

  const r1 = await store.repairKomifloEnrichedMarks();
  assert.equal(r1.scanned, 6);
  assert.equal(r1.updated, 1);

  const fixed = await store.getWork(model.workKey("komiflo", "1001"));
  assert.equal(fixed.enriched_at, null);
  // 他の項目は触らない
  assert.equal(fixed.title, "タイトル 1001");
  assert.equal(fixed.cover_url, "https://t.komiflo.com/contents/x.jpg");

  for (const [source, id] of [
    ["komiflo", "1002"],
    ["komiflo", "1003"],
    ["komiflo", "1004"],
    ["fanza_books", "b1"],
  ]) {
    const w = await store.getWork(model.workKey(source, id));
    assert.equal(w.enriched_at, NOW, source + "/" + id + " は対象外");
  }
  const plain = await store.getWork(model.workKey("komiflo", "1005"));
  assert.equal(plain.enriched_at, null);

  // 修復された作品は詳細収集の対象に戻る。1002〜1004 は収集済みの
  // まま (修復対象外) だが、出版社・レーベルが欠けているため
  // 統一詳細収集の対象には入る
  const pending = await store.listKomifloPendingDetails(60);
  assert.deepEqual(
    pending.map((p) => p.work_id).sort(),
    ["1001", "1002", "1003", "1004", "1005"]
  );

  // 冪等: 2回目は変更なし
  const r2 = await store.repairKomifloEnrichedMarks();
  assert.equal(r2.scanned, 6);
  assert.equal(r2.updated, 0);
});

test("Komiflo work_id 移行: 同タイトルの旧 ID 行が正しい ID へ移る", async () => {
  const store = newStore();
  // 旧コレクターが取り込んだ、ビューア ID を work_id にした行
  await store.importRows([
    {
      source: "komiflo",
      work_id: "33056",
      title: "HB×RS",
      creator: "著者",
      category: "book",
      purchase_date: "",
      cover_url: "",
      detail_url: "https://store.komiflo.com/item/33056",
    },
  ]);
  const oldKey = model.workKey("komiflo", "33056");
  const before = await store.getWork(oldKey);
  // ユーザー状態・購入日・拡張メタを旧行に蓄積しておく
  await store.updateWork(oldKey, { read_status: "読了", note: "メモ" });
  await store.setUserTags(oldKey, ["お気に入り"]);
  await store.applyReceiptDates([{ title: "HB×RS", date: "2023/07/21" }]);
  await store.applyEnrichment([
    {
      source: "komiflo",
      work_id: "33056",
      release_date: "2020-01-01",
      extra: { "出版社名": "出版社" },
      meta_tags: ["タグ"],
    },
  ]);
  const shelfId = await store.createShelf("テスト棚", "", [oldKey]);

  // 修正後コレクターの行 (正しいストア作品 ID、購入日は空で来る)
  const result = await store.importRows([
    {
      source: "komiflo",
      work_id: "1995",
      title: "HB×RS",
      creator: "著者",
      category: "book",
      purchase_date: "",
      cover_url: "",
      detail_url: "https://store.komiflo.com/item/1995",
    },
  ]);
  // 新規追加ではなく更新として数えられる
  assert.deepEqual(result, { added: 0, updated: 1, skipped: 0 });

  // 旧行は消え、新しい ID の行に保持データが引き継がれる
  assert.equal(await store.getWork(oldKey), null);
  const moved = await store.getWorkBySourceId("komiflo", "1995");
  assert.equal(moved.detail_url, "https://store.komiflo.com/item/1995");
  assert.equal(moved.read_status, "読了");
  assert.equal(moved.note, "メモ");
  assert.deepEqual(moved.user_tags, ["お気に入り"]);
  assert.equal(moved.purchase_date, "2023-07-21");
  assert.equal(moved.release_date, "2020-01-01");
  assert.equal(moved.extra["出版社名"], "出版社");
  assert.deepEqual(moved.meta_tags, ["タグ"]);
  assert.ok(moved.enriched_at);
  assert.equal(moved.added_at, before.added_at);
  assert.equal(moved.first_seen_at, before.first_seen_at);
  // 本棚所属も新しいキーへ移る
  assert.deepEqual(moved.shelf_ids, [shelfId]);
  const members = await store.shelfWorks(shelfId);
  assert.deepEqual(
    members.map((w) => w.work_id),
    ["1995"]
  );
  const st = await store.stats();
  assert.equal(st.total, 1);
});

test("Komiflo work_id 移行: 同タイトルの候補が複数あると移行しない", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "komiflo",
      work_id: "33056",
      title: "同題",
      creator: "",
      category: "book",
      purchase_date: "",
      detail_url: "https://store.komiflo.com/item/33056",
    },
    {
      source: "komiflo",
      work_id: "33057",
      title: "同題",
      creator: "",
      category: "book",
      purchase_date: "",
      detail_url: "https://store.komiflo.com/item/33057",
    },
  ]);
  const result = await store.importRows([
    {
      source: "komiflo",
      work_id: "1995",
      title: "同題",
      creator: "",
      category: "book",
      purchase_date: "",
      detail_url: "https://store.komiflo.com/item/1995",
    },
  ]);
  // 候補が2件あるため移行せず、新規追加になる。旧行は両方残る
  assert.deepEqual(result, { added: 1, updated: 0, skipped: 0 });
  const st = await store.stats();
  assert.equal(st.total, 3);
  assert.ok(await store.getWorkBySourceId("komiflo", "33056"));
  assert.ok(await store.getWorkBySourceId("komiflo", "33057"));
  const added = await store.getWorkBySourceId("komiflo", "1995");
  assert.equal(added.read_status, "未読");
});

test("Komiflo work_id 移行: 候補が無い場合と他ソースの同タイトルでは移行しない", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "dlsite",
      work_id: "RJ999999",
      title: "共通タイトル",
      creator: "",
      category: "book",
      purchase_date: "2020-01-01",
      detail_url: "",
    },
    {
      source: "komiflo",
      work_id: "555",
      title: "別の作品",
      creator: "",
      category: "book",
      purchase_date: "",
      detail_url: "",
    },
  ]);
  const result = await store.importRows([
    {
      source: "komiflo",
      work_id: "1995",
      title: "共通タイトル",
      creator: "",
      category: "book",
      purchase_date: "",
      detail_url: "https://store.komiflo.com/item/1995",
    },
  ]);
  // komiflo 側に同タイトル候補は無く、他ソースの同タイトルは候補に
  // ならないため、通常の新規追加になる
  assert.deepEqual(result, { added: 1, updated: 0, skipped: 0 });
  assert.ok(await store.getWorkBySourceId("dlsite", "RJ999999"));
  assert.ok(await store.getWorkBySourceId("komiflo", "555"));
  const added = await store.getWorkBySourceId("komiflo", "1995");
  assert.equal(added.read_status, "未読");
});

test("Komiflo work_id 移行: ペイロードに detail_url が無ければ正しい ID から組み立てる", async () => {
  const store = newStore();
  await store.importRows([
    {
      source: "komiflo",
      work_id: "33056",
      title: "HB×RS",
      creator: "",
      category: "book",
      purchase_date: "",
      detail_url: "https://store.komiflo.com/item/33056",
    },
  ]);
  const result = await store.importRows([
    {
      source: "komiflo",
      work_id: "1995",
      title: "HB×RS",
      creator: "",
      category: "book",
      purchase_date: "",
      detail_url: "",
    },
  ]);
  assert.deepEqual(result, { added: 0, updated: 1, skipped: 0 });
  const moved = await store.getWorkBySourceId("komiflo", "1995");
  // 旧行の誤った URL を引き継がず、正しい ID の URL になる
  assert.equal(moved.detail_url, "https://store.komiflo.com/item/1995");
  assert.equal(await store.getWorkBySourceId("komiflo", "33056"), null);
});

test("本棚の kind: 既定は manual で、旧レコード (kind 無し) も manual として読める", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.createShelf("通常棚", "");
  // 旧形式の本棚レコード (kind / query / layout を持たない) を直接置く
  await backend.put("shelves", {
    name: "旧形式の棚",
    description: "",
    created_at: "2026-01-01T00:00:00+0900",
  });
  const shelves = await store.listShelves();
  assert.equal(shelves.length, 2);
  for (const s of shelves) {
    assert.equal(s.kind, "manual", s.name);
    assert.equal(s.query, null, s.name);
    assert.equal(s.layout, "auto", s.name);
    assert.equal(s.count, 0, s.name);
  }
});

test("本棚の books_per_row: 既定は 0 (自動) で、setter と正規化が効く", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  const manualId = await store.createShelf("通常棚", "");
  const searchId = await store.createSearchShelf("検索棚", {
    filters: {},
    sort: "title",
    direction: "asc",
  });
  // 既定は 0 (自動 = 幅で決める)
  assert.equal((await store.getShelf(manualId)).books_per_row, 0);
  assert.equal((await store.getShelf(searchId)).books_per_row, 0);
  // setter: 正の整数はそのまま保存され、検索本棚にも効く
  await store.setShelfBooksPerRow(manualId, 6);
  assert.equal((await store.getShelf(manualId)).books_per_row, 6);
  await store.setShelfBooksPerRow(searchId, 8);
  assert.equal((await store.getShelf(searchId)).books_per_row, 8);
  // 0 に戻すと自動
  await store.setShelfBooksPerRow(manualId, 0);
  assert.equal((await store.getShelf(manualId)).books_per_row, 0);
  // 壊れた値はすべて 0 (自動) に倒れる
  for (const bad of [-3, 2.5, "abc", null, undefined, NaN]) {
    await store.setShelfBooksPerRow(manualId, bad);
    assert.equal((await store.getShelf(manualId)).books_per_row, 0, String(bad));
  }
  // 存在しない本棚には何もしない (例外にならない)
  await store.setShelfBooksPerRow(99999, 5);
  // 名前変更では books_per_row は保持される
  await store.setShelfBooksPerRow(manualId, 10);
  await store.updateShelf(manualId, "改名した通常棚", "");
  assert.equal((await store.getShelf(manualId)).books_per_row, 10);
  // 旧レコード (books_per_row 無し / 壊れた値) は読み出し時に補完される
  await backend.put("shelves", {
    name: "旧形式の棚",
    description: "",
    created_at: "2026-01-01T00:00:00+0900",
  });
  await backend.put("shelves", {
    name: "壊れた棚",
    description: "",
    books_per_row: "x",
    created_at: "2026-01-01T00:00:00+0900",
  });
  await backend.put("shelves", {
    name: "冊数あり棚",
    description: "",
    books_per_row: 7,
    created_at: "2026-01-01T00:00:00+0900",
  });
  const byName = new Map((await store.listShelves()).map((s) => [s.name, s]));
  assert.equal(byName.get("旧形式の棚").books_per_row, 0);
  assert.equal(byName.get("壊れた棚").books_per_row, 0);
  assert.equal(byName.get("冊数あり棚").books_per_row, 7);
});

test("export/import 往復: books_per_row が移る", async () => {
  const a = newStore();
  const manualId = await a.createShelf("手動棚", "");
  await a.setShelfBooksPerRow(manualId, 6);
  const searchId = await a.createSearchShelf("検索棚", {
    filters: {},
    sort: "title",
    direction: "asc",
  });
  await a.setShelfBooksPerRow(searchId, 12);
  const parsed = JSON.parse(await a.exportJson());
  assert.equal(parsed.shelves.find((s) => s.name === "手動棚").books_per_row, 6);
  assert.equal(parsed.shelves.find((s) => s.name === "検索棚").books_per_row, 12);

  const b = newStore();
  await b.importJsonText(await a.exportJson());
  const byName = new Map((await b.listShelves()).map((s) => [s.name, s]));
  assert.equal(byName.get("手動棚").books_per_row, 6);
  assert.equal(byName.get("検索棚").books_per_row, 12);
});

test("検索本棚: 条件を保持し shelf_works を作らず、所属はライブに決まる", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "DL作品2", creator: "サークルA", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000002", title: "DL作品1", creator: "サークルB", category: "book", purchase_date: "" },
    { source: "fanza_books", work_id: "b0000000001", title: "ブックス作品", creator: "著者", category: "", purchase_date: "" },
  ]);
  const bkKey = model.workKey("fanza_books", "b0000000001");
  const id = await store.createSearchShelf("DLsite棚", {
    filters: { source: "dlsite", bogus_key: "x" },
    sort: "title",
    direction: "asc",
  });
  // 条件は正規化されて保持される (未知のキーは落ち、並び替えは通る)
  const shelf = await store.getShelf(id);
  assert.equal(shelf.kind, "search");
  assert.equal(shelf.layout, "auto");
  assert.equal(shelf.query.filters.source, "dlsite");
  assert.ok(!("bogus_key" in shelf.query.filters));
  assert.equal(shelf.query.sort, "title");
  assert.equal(shelf.query.direction, "asc");
  // 検索本棚には所属行を作らない
  assert.deepEqual(await backend.getAll("shelf_works"), []);
  // 件数と所属は条件からライブに決まる (タイトル昇順)
  const listed = (await store.listShelves()).find((s) => s.id === id);
  assert.equal(listed.count, 2);
  const members = await store.shelfWorks(id);
  assert.deepEqual(members.map((w) => w.title), ["DL作品1", "DL作品2"]);
  // 一覧への適用は listWorks に条件を渡す経路
  const viaList = await store.listWorks(shelf.query.filters, {
    sort: shelf.query.sort,
    direction: shelf.query.direction,
  });
  assert.equal(viaList.total, 2);
  // 作品を追加しても所属行は作られず、件数も変わらない
  await store.addWorksToShelf(id, [bkKey]);
  assert.deepEqual(await backend.getAll("shelf_works"), []);
  assert.equal((await store.listShelves()).find((s) => s.id === id).count, 2);
  // 新しい一致作品を取り込むと、所属は自動で増える
  await store.importRows([
    { source: "dlsite", work_id: "RJ000003", title: "DL作品3", creator: "サークルC", category: "game", purchase_date: "" },
  ]);
  assert.equal((await store.listShelves()).find((s) => s.id === id).count, 3);
  // 名前変更では kind / query は保持される
  await store.updateShelf(id, "改名した検索棚", "");
  const renamed = await store.getShelf(id);
  assert.equal(renamed.name, "改名した検索棚");
  assert.equal(renamed.kind, "search");
  assert.equal(renamed.query.filters.source, "dlsite");
  // 条件を差し替えると所属が変わる
  await store.setShelfQuery(id, {
    filters: { source: "fanza_books" },
    sort: "purchase_date",
    direction: "desc",
  });
  const after = await store.getShelf(id);
  assert.equal(after.query.filters.source, "fanza_books");
  assert.deepEqual((await store.shelfWorks(id)).map((w) => w.key), [bkKey]);
  // 通常本棚には setShelfQuery は効かない
  const manualId = await store.createShelf("通常棚", "");
  await store.setShelfQuery(manualId, { filters: { source: "dlsite" } });
  assert.equal((await store.getShelf(manualId)).query, null);
});

test("本棚の position: 追加で連番が付き、埋め戻しは現在の順序のまま冪等", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "作品A", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000002", title: "作品B", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000003", title: "作品C", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000004", title: "作品D", creator: "サークル", category: "game", purchase_date: "" },
  ]);
  const keyA = model.workKey("dlsite", "RJ000001");
  const keyB = model.workKey("dlsite", "RJ000002");
  const keyC = model.workKey("dlsite", "RJ000003");
  const keyD = model.workKey("dlsite", "RJ000004");
  // 追加のたびに末尾へ連番が付く
  const shelfId = await store.createShelf("連番棚", "", [keyA, keyB]);
  await store.addWorksToShelf(shelfId, [keyC]);
  let rows = (await backend.getAll("shelf_works")).filter((r) => r.shelf_id === shelfId);
  rows.sort((a, b) => a.position - b.position);
  assert.deepEqual(rows.map((r) => [r.work_key, r.position]), [
    [keyA, 1],
    [keyB, 2],
    [keyC, 3],
  ]);
  // 旧形式の所属 (position 無し) を直接置く。現在の表示順は
  // position 0 同士を取り込み順 (seq) で並べた A → D
  const legacyId = await backend.put("shelves", {
    name: "旧形式の棚",
    description: "",
    created_at: "2026-01-01T00:00:00+0900",
  });
  await backend.put("shelf_works", { shelf_id: legacyId, work_key: keyD });
  await backend.put("shelf_works", { shelf_id: legacyId, work_key: keyA });
  assert.deepEqual((await store.shelfWorks(legacyId)).map((w) => w.key), [keyA, keyD]);

  const r1 = await store.repairShelfWorkPositions();
  // 埋め戻しは旧形式の2行だけ (連番棚の行は既に 1..3 で触らない)
  assert.equal(r1.updated, 2);
  rows = (await backend.getAll("shelf_works")).filter((r) => r.shelf_id === legacyId);
  rows.sort((a, b) => a.position - b.position);
  assert.deepEqual(rows.map((r) => [r.work_key, r.position]), [
    [keyA, 1],
    [keyD, 2],
  ]);
  // 並びは埋め戻し前と同じ
  assert.deepEqual((await store.shelfWorks(legacyId)).map((w) => w.key), [keyA, keyD]);
  // 冪等: 2回目は何も変わらない
  const r2 = await store.repairShelfWorkPositions();
  assert.equal(r2.updated, 0);
});

test("export/import 往復: 検索本棚は条件だけが移り、旧形式 export は通常本棚になる", async () => {
  const a = newStore();
  await a.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "DL作品", creator: "サークルA", category: "game", purchase_date: "" },
    { source: "fanza_books", work_id: "b0000000001", title: "ブックス作品", creator: "著者B", category: "", purchase_date: "" },
  ]);
  const dlKey = model.workKey("dlsite", "RJ000001");
  await a.createShelf("手動棚", "", [dlKey]);
  await a.createSearchShelf("検索棚", {
    filters: { creator: "サークルA" },
    sort: "title",
    direction: "asc",
  });

  const parsed = JSON.parse(await a.exportJson());
  const expSearch = parsed.shelves.find((s) => s.name === "検索棚");
  assert.equal(expSearch.kind, "search");
  assert.equal(expSearch.query.filters.creator, "サークルA");
  assert.equal(expSearch.query.sort, "title");
  assert.deepEqual(expSearch.work_keys, []);
  const expManual = parsed.shelves.find((s) => s.name === "手動棚");
  assert.equal(expManual.kind, "manual");
  assert.deepEqual(expManual.work_keys, [["dlsite", "RJ000001"]]);

  // 別のストアへ取り込むと、種別と条件がそのまま復元される
  const b = newStore();
  await b.importJsonText(await a.exportJson());
  const shelvesB = await b.listShelves();
  const searchB = shelvesB.find((s) => s.name === "検索棚");
  assert.equal(searchB.kind, "search");
  assert.equal(searchB.query.filters.creator, "サークルA");
  assert.equal(searchB.count, 1);
  assert.deepEqual((await b.shelfWorks(searchB.id)).map((w) => w.key), [dlKey]);
  const manualB = shelvesB.find((s) => s.name === "手動棚");
  assert.equal(manualB.kind, "manual");
  assert.deepEqual((await b.shelfWorks(manualB.id)).map((w) => w.key), [dlKey]);

  // kind を持たない旧形式の export は通常本棚として復元される
  const c = newStore();
  await c.importJsonText(JSON.stringify({
    format: "fanza-dlsite-library/1",
    works: [
      { source: "dlsite", work_id: "RJ000001", title: "DL作品", creator: "サークルA" },
    ],
    shelves: [
      { name: "旧棚", description: "", work_keys: [["dlsite", "RJ000001"]] },
    ],
  }));
  const shelvesC = await c.listShelves();
  assert.equal(shelvesC.length, 1);
  assert.equal(shelvesC[0].kind, "manual");
  assert.equal(shelvesC[0].query, null);
  assert.deepEqual((await c.shelfWorks(shelvesC[0].id)).map((w) => w.key), [dlKey]);
});

test("reorderShelfWorks: 並び替えで position が連番になり、shelfWorks に反映される", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "作品A", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000002", title: "作品B", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000003", title: "作品C", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000004", title: "作品D", creator: "サークル", category: "game", purchase_date: "" },
  ]);
  const keyA = model.workKey("dlsite", "RJ000001");
  const keyB = model.workKey("dlsite", "RJ000002");
  const keyC = model.workKey("dlsite", "RJ000003");
  const keyD = model.workKey("dlsite", "RJ000004");
  const shelfId = await store.createShelf("並べ替え棚", "", [keyA, keyB, keyC, keyD]);

  // 逆順に並べ替える
  const ordered = await store.reorderShelfWorks(shelfId, [keyD, keyC, keyB, keyA]);
  assert.deepEqual(ordered, [keyD, keyC, keyB, keyA]);
  // position は 1..N の連番
  const rows = (await backend.getAll("shelf_works")).filter((r) => r.shelf_id === shelfId);
  rows.sort((a, b) => a.position - b.position);
  assert.deepEqual(rows.map((r) => [r.work_key, r.position]), [
    [keyD, 1],
    [keyC, 2],
    [keyB, 3],
    [keyA, 4],
  ]);
  // shelfWorks は新しい並びで返る
  assert.deepEqual((await store.shelfWorks(shelfId)).map((w) => w.key),
    [keyD, keyC, keyB, keyA]);

  // 一部だけ指定すると、未指定の所属は現在の並びのまま末尾に残る
  const partial = await store.reorderShelfWorks(shelfId, [keyA]);
  assert.deepEqual(partial, [keyA, keyD, keyC, keyB]);
  assert.deepEqual((await store.shelfWorks(shelfId)).map((w) => w.key),
    [keyA, keyD, keyC, keyB]);
  const rows2 = (await backend.getAll("shelf_works")).filter((r) => r.shelf_id === shelfId);
  assert.deepEqual(rows2.map((r) => r.position).sort((a, b) => a - b), [1, 2, 3, 4]);
});

test("reorderShelfWorks: 未知のキー・他棚のキーは無視し、検索本棚・不在の棚には何もしない", async () => {
  const backend = createMemoryBackend();
  const store = createStore(backend);
  await store.importRows([
    { source: "dlsite", work_id: "RJ000001", title: "作品A", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000002", title: "作品B", creator: "サークル", category: "game", purchase_date: "" },
    { source: "dlsite", work_id: "RJ000003", title: "作品C", creator: "サークル", category: "game", purchase_date: "" },
  ]);
  const keyA = model.workKey("dlsite", "RJ000001");
  const keyB = model.workKey("dlsite", "RJ000002");
  const keyC = model.workKey("dlsite", "RJ000003");
  const shelfId = await store.createShelf("対象棚", "", [keyA, keyB]);
  const otherId = await store.createShelf("他棚", "", [keyC]);

  // 未知のキーと他棚のキーを混ぜても、所属は増えず並びだけが変わる
  const ghost = model.workKey("dlsite", "RJ999999");
  const ordered = await store.reorderShelfWorks(shelfId, [ghost, keyC, keyB, keyA]);
  assert.deepEqual(ordered, [keyB, keyA]);
  assert.deepEqual((await store.shelfWorks(shelfId)).map((w) => w.key), [keyB, keyA]);
  // 他棚の所属・並びは変わらない
  assert.deepEqual((await store.shelfWorks(otherId)).map((w) => w.key), [keyC]);

  // 重複指定は1回だけ数える
  const deduped = await store.reorderShelfWorks(shelfId, [keyA, keyA, keyB]);
  assert.deepEqual(deduped, [keyA, keyB]);

  // 検索本棚には所属行が無く、並べ替えも効かない
  const searchId = await store.createSearchShelf("検索棚", {
    filters: { source: "dlsite" },
    sort: "title",
    direction: "asc",
  });
  assert.equal(await store.reorderShelfWorks(searchId, [keyA, keyB]), null);
  assert.deepEqual(
    (await backend.getAll("shelf_works")).filter((r) => r.shelf_id === searchId),
    []
  );
  // 存在しない本棚にも何もしない
  assert.equal(await store.reorderShelfWorks(999999, [keyA]), null);
});
