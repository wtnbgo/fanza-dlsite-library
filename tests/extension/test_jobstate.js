"use strict";
/*
 * extension/lib/jobstate.js のテスト (Node)。
 *
 * コレクタージョブ状態を拡張機能側ストレージ (chrome.storage.session
 * 互換 area) に置き、再開・取り込み・完了の照合にワーカー発行の
 * ジョブ ID を必須とする仕組み (監査 F1 / Codex §2 対応) を検証する。
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_jobstate.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const jobLib = require("../../extension/lib/jobstate.js");

// chrome.storage.* 互換のモック area (get は {key: value} を返す)
function mockArea() {
  const data = new Map();
  return {
    async get(key) {
      const out = {};
      if (data.has(key)) out[key] = structuredClone(data.get(key));
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) {
        data.set(k, structuredClone(v));
      }
    },
    async remove(key) {
      data.delete(key);
    },
    _data: data,
  };
}

test("ジョブ状態: 保存・読み出し・削除がソースごとに独立する", async () => {
  const state = jobLib.createJobState(mockArea());
  assert.equal(await state.load("dlsite"), null);
  await state.save("dlsite", { jobId: "job-1", index: 2, rows: {} });
  await state.save("komiflo", { jobId: "job-2", page: 0, rows: {} });
  assert.equal((await state.load("dlsite")).jobId, "job-1");
  assert.equal((await state.load("dlsite")).index, 2);
  assert.equal((await state.load("komiflo")).jobId, "job-2");
  await state.clear("dlsite");
  assert.equal(await state.load("dlsite"), null);
  assert.equal((await state.load("komiflo")).jobId, "job-2");
});

test("ジョブ ID ゲート: ワーカー発行 ID と一致するジョブだけが再開できる", async () => {
  const state = jobLib.createJobState(mockArea());
  const registry = jobLib.createJobRegistry(mockArea());
  const jobId = jobLib.newJobId();
  await registry.register("dlsite", jobId, 42);
  await state.save("dlsite", { jobId, index: 0, rows: {} });

  // 正規の再開: 保存済みジョブと登録簿が一致する
  const job = await state.load("dlsite");
  assert.equal(jobLib.jobMatches(job, jobId), true);
  assert.equal(await registry.check("dlsite", job.jobId, 42), true);

  // ページ側が仕込んだつもりの状態 (ジョブ ID 無し・未知の ID) は通らない
  assert.equal(jobLib.jobMatches({ index: 4, rows: {} }, jobId), false);
  assert.equal(jobLib.jobMatches(job, "job-forged"), false);
  assert.equal(jobLib.jobMatches(job, ""), false);
  assert.equal(jobLib.jobMatches(job, null), false);
  assert.equal(await registry.check("dlsite", "job-forged", 42), false);
  assert.equal(await registry.check("dlsite", null, 42), false);

  // 別タブからの照合は通らない
  assert.equal(await registry.check("dlsite", jobId, 99), false);
  // 別ソースの登録では通らない
  assert.equal(await registry.check("komiflo", jobId, 42), false);

  // ジョブ終了 (登録簿クリア) 後は再開できない
  await registry.clear("dlsite");
  assert.equal(await registry.check("dlsite", jobId, 42), false);
});

test("newJobId: 空でない一意な文字列を返す", () => {
  const a = jobLib.newJobId();
  const b = jobLib.newJobId();
  assert.equal(typeof a, "string");
  assert.ok(a.length >= 8);
  assert.notEqual(a, b);
});

test("登録簿: 'constructor' 等のキーでも誤判定しない", async () => {
  const registry = jobLib.createJobRegistry(mockArea());
  assert.equal(await registry.check("constructor", "job-x", 1), false);
  await registry.register("dlsite", "job-1", 1);
  assert.equal(await registry.check("constructor", "job-1", 1), false);
  assert.equal(await registry.check("dlsite", "job-1", 1), true);
});
