"use strict";
/*
 * extension/lib/jobstatus.js のテスト (Node)。
 *
 * lcJobStatus レコードの表示整形 (進捗率・経過時間・件数行・
 * describe の状態判定) を検証する。旧バージョンが書いたレコード
 * (state / kind / カウンタ類が無い形) も読めることが後方互換の要点。
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_jobstatus.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const JS = require("../../extension/lib/jobstatus.js");

const NOW = Date.parse("2026-12-07T15:00:00+09:00");
const iso = (ms) => new Date(ms).toISOString();

test("progressPercent: 率の計算と丸め・クランプ", () => {
  assert.equal(JS.progressPercent({ total: 500, done: 125 }), 25);
  assert.equal(JS.progressPercent({ total: 3, done: 1 }), 33);
  assert.equal(JS.progressPercent({ total: 10, done: 15 }), 100);
  assert.equal(JS.progressPercent({ total: 10, done: 0 }), 0);
});

test("progressPercent: 総数か処理数が不明なら null", () => {
  assert.equal(JS.progressPercent({ total: null, done: 5 }), null);
  assert.equal(JS.progressPercent({ total: 0, done: 0 }), null);
  assert.equal(JS.progressPercent({ done: 5 }), null);
  assert.equal(JS.progressPercent({ total: 10 }), null);
  assert.equal(JS.progressPercent({}), null);
  assert.equal(JS.progressPercent(null), null);
});

test("formatElapsed: 秒・分・時間の表記", () => {
  assert.equal(JS.formatElapsed(0), "0秒");
  assert.equal(JS.formatElapsed(45000), "45秒");
  assert.equal(JS.formatElapsed(59999), "59秒");
  assert.equal(JS.formatElapsed(60000), "1分");
  assert.equal(JS.formatElapsed(185000), "3分5秒");
  assert.equal(JS.formatElapsed(3600000), "1時間");
  assert.equal(JS.formatElapsed(3900000), "1時間5分");
  assert.equal(JS.formatElapsed(-1), "");
  assert.equal(JS.formatElapsed(NaN), "");
  assert.equal(JS.formatElapsed("60000"), "");
});

test("formatClock / formatTime: 読める日時だけ整形する", () => {
  assert.match(JS.formatClock(iso(NOW)), /\d{1,2}:\d{2}/);
  assert.match(JS.formatTime(iso(NOW)), /\d{4}/);
  assert.equal(JS.formatClock(""), "");
  assert.equal(JS.formatClock("not-a-date"), "");
  assert.equal(JS.formatTime(null), "");
});

test("countsText: 詳細収集系は処理済み・成功・失敗 (・スキップ) の内訳", () => {
  assert.equal(
    JS.countsText({ done: 12, total: 500, ok: 10, failed: 2, skipped: 0 }),
    "処理済み 12/500件 ・ 成功 10件 ・ 失敗 2件"
  );
  assert.equal(
    JS.countsText({ done: 15, total: 500, ok: 10, failed: 2, skipped: 3 }),
    "処理済み 15/500件 ・ 成功 10件 ・ 失敗 2件 ・ スキップ 3件"
  );
  assert.equal(
    JS.countsText({ done: 0, total: 500, ok: 0, failed: 0, skipped: 0 }),
    "処理済み 0/500件 ・ 成功 0件 ・ 失敗 0件"
  );
});

test("countsText: 目録系は収集済み件数 (総数が分かれば併記)", () => {
  assert.equal(
    JS.countsText({ done: 45, total: 669, ok: null, failed: null, skipped: null }),
    "収集済み 45件 / 全669件"
  );
  assert.equal(JS.countsText({ done: 45, total: null }), "収集済み 45件");
  assert.equal(JS.countsText({}), "");
  assert.equal(JS.countsText(null), "");
});

test("describe: 記録が無ければ none", () => {
  assert.equal(JS.describe(null, NOW).state, "none");
  assert.equal(JS.describe(undefined, NOW).state, "none");
  assert.equal(JS.describe({}, NOW).state, "none");
});

test("describe: 実行中の詳細収集 (進捗・現在対象・経過時間)", () => {
  const view = JS.describe(
    {
      running: true,
      state: "running",
      kind: "detail",
      label: "詳細収集",
      step: "詳細収集",
      message: "詳細収集 126/500: DLsite 「ある作品」",
      startedAt: iso(NOW - 65000),
      updatedAt: iso(NOW),
      total: 500,
      done: 125,
      ok: 120,
      failed: 5,
      skipped: 0,
      current: "DLsite 「ある作品」",
    },
    NOW
  );
  assert.equal(view.state, "running");
  assert.equal(view.stateLabel, "実行中");
  assert.equal(view.kindLabel, "詳細収集");
  assert.equal(view.stepText, ""); // step が label と同じなら出さない
  assert.equal(view.percent, 25);
  assert.equal(view.countsText, "処理済み 125/500件 ・ 成功 120件 ・ 失敗 5件");
  assert.equal(view.current, "DLsite 「ある作品」");
  assert.match(view.timeText, /開始 /);
  assert.match(view.timeText, /経過 1分5秒/);
});

test("describe: 更新の止まった running は stale (中断の可能性)", () => {
  const view = JS.describe(
    {
      running: true,
      label: "詳細収集",
      message: "詳細収集 3/500: ...",
      updatedAt: iso(NOW - JS.STALE_MS - 1000),
    },
    NOW
  );
  assert.equal(view.state, "stale");
  assert.equal(view.stateLabel, "中断の可能性");
});

test("describe: 終了した目録ジョブ (前回の結果サマリ)", () => {
  const view = JS.describe(
    {
      running: false,
      state: "done",
      kind: "catalog",
      label: "FANZAブックス の収集",
      step: "",
      message: "完了: FANZAブックス 669件を CSV に保存しました",
      startedAt: iso(NOW - 180000),
      finishedAt: iso(NOW),
      updatedAt: iso(NOW),
      total: 669,
      done: 669,
      ok: null,
      failed: null,
      skipped: null,
      current: "",
    },
    NOW
  );
  assert.equal(view.state, "done");
  assert.equal(view.stateLabel, "完了");
  assert.equal(view.percent, 100);
  assert.equal(view.countsText, "収集済み 669件 / 全669件");
  assert.equal(view.current, "");
  assert.match(view.timeText, /終了 /);
  assert.match(view.timeText, /所要 3分/);
});

test("describe: failed / stopped の状態がそのまま伝わる", () => {
  const base = { running: false, label: "詳細収集", message: "x", updatedAt: iso(NOW) };
  assert.equal(JS.describe({ ...base, state: "failed" }, NOW).state, "failed");
  assert.equal(JS.describe({ ...base, state: "failed" }, NOW).stateLabel, "失敗");
  assert.equal(JS.describe({ ...base, state: "stopped" }, NOW).state, "stopped");
  assert.equal(JS.describe({ ...base, state: "stopped" }, NOW).stateLabel, "強制終了");
});

test("describe: 旧レコード (state / カウンタ無し) も読める", () => {
  const view = JS.describe(
    {
      running: false,
      label: "詳細収集",
      step: "",
      message: "詳細収集: 10件成功、0件失敗、0件スキップ (対象 10件)",
      updatedAt: iso(NOW),
    },
    NOW
  );
  assert.equal(view.state, "done");
  assert.equal(view.kindLabel, "詳細収集");
  assert.equal(view.countsText, "");
  assert.equal(view.percent, null);
  assert.equal(
    view.message,
    "詳細収集: 10件成功、0件失敗、0件スキップ (対象 10件)"
  );
  assert.match(view.timeText, /終了 /);
});

test("describe: 旧レコードの running (startedAt 無し) は最終更新で代用する", () => {
  const view = JS.describe(
    {
      running: true,
      label: "FANZAブックス の収集",
      step: "FANZAブックス",
      message: "FANZAブックス を収集中…",
      updatedAt: iso(NOW),
    },
    NOW
  );
  assert.equal(view.state, "running");
  assert.equal(view.stepText, "工程: FANZAブックス");
  assert.match(view.timeText, /最終更新 /);
});

test("describe: kind だけでもラベルを補う / 終了後は current を出さない", () => {
  const view = JS.describe(
    {
      running: false,
      state: "done",
      kind: "detail",
      message: "詳細収集: 1件成功",
      current: "DLsite 「残った表示」",
      updatedAt: iso(NOW),
    },
    NOW
  );
  assert.equal(view.kindLabel, "詳細収集");
  assert.equal(view.current, "");
});
