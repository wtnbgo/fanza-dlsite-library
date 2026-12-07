"use strict";
/*
 * extension/content/detail.js の URL 判定テスト (Node)。
 *
 * コンテンツスクリプトはモジュールではないため、window / location /
 * chrome / document をスタブした vm コンテキストで評価し、
 * sourceForLocation の判定結果を chrome.runtime.onMessage への
 * リスナ登録の有無で観測する。あわせて、登録されたリスナ経由で
 * pageMatches (作品 ID の到着判定) が新セクションでも効くことを見る。
 *
 * 実行 (リポジトリのルートから):
 *   node --test tests/extension/test_detail_content.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const DETAIL_JS = fs.readFileSync(
  path.join(__dirname, "..", "..", "extension", "content", "detail.js"),
  "utf8"
);

function loadDetail(url) {
  const u = new URL(url);
  const calls = { saved: [], removedOverlay: 0 };
  const listeners = [];
  const core = {
    state: {},
    createOverlay() {},
    finishOverlay() {},
    removeOverlay() {
      calls.removedOverlay += 1;
    },
    saveResult(r) {
      calls.saved.push(r);
    },
    checkStopConditions() {},
    // ワーカーの登録簿に無い開始として打ち切る。到着判定
    // (pageMatches) を通過した場合だけここへ到達する
    checkJob: async () => false,
    checkCancelled() {},
    sleep: async () => {},
    applyDetail: async () => ({ applied: true }),
    CancelError: class CancelError extends Error {},
    StopError: class StopError extends Error {},
  };
  const sandbox = {
    console,
    document: {},
    location: { host: u.host, pathname: u.pathname, href: url },
    chrome: {
      runtime: {
        onMessage: {
          addListener: (fn) => listeners.push(fn),
        },
      },
    },
  };
  sandbox.window = { __lcCore: core, __lcParse: {} };
  vm.createContext(sandbox);
  vm.runInContext(DETAIL_JS, sandbox);
  return { listeners, calls };
}

async function until(cond) {
  for (let i = 0; i < 50 && !cond(); i++) {
    await new Promise((r) => setImmediate(r));
  }
}

const DLSITE_SECTIONS = ["maniax", "pro", "aix", "app"];

for (const section of DLSITE_SECTIONS) {
  test(`detail.js: DLsite /${section}/work/ ページで起動する`, () => {
    const { listeners } = loadDetail(
      `https://www.dlsite.com/${section}/work/=/product_id/RJ000001.html`
    );
    assert.equal(listeners.length, 1);
  });
}

test("detail.js: DLsite の作品ページ以外では起動しない", () => {
  assert.equal(
    loadDetail("https://www.dlsite.com/maniax/").listeners.length,
    0
  );
  assert.equal(
    loadDetail("https://example.com/aix/work/=/product_id/RJ000001.html")
      .listeners.length,
    0
  );
});

test("detail.js: /aix/ へ移転した作品も到着判定を通る", async () => {
  const { listeners, calls } = loadDetail(
    "https://www.dlsite.com/aix/work/=/product_id/RJ000001.html"
  );
  assert.equal(listeners.length, 1);
  listeners[0]({
    type: "LC_START",
    source: "detail",
    jobId: "job-1",
    work: { source: "dlsite", work_id: "RJ000001" },
  });
  // 到着判定を通過すると checkJob (false) で静かに終わる
  await until(() => calls.removedOverlay > 0);
  assert.equal(calls.removedOverlay, 1);
  assert.equal(calls.saved.length, 0);
});

test("detail.js: /app/ で別作品の開始は到着判定で失敗になる", async () => {
  const { listeners, calls } = loadDetail(
    "https://www.dlsite.com/app/work/=/product_id/RJ000001.html"
  );
  assert.equal(listeners.length, 1);
  listeners[0]({
    type: "LC_START",
    source: "detail",
    jobId: "job-1",
    work: { source: "dlsite", work_id: "RJ999999" },
  });
  await until(() => calls.saved.length > 0);
  assert.equal(calls.saved.length, 1);
  const result = calls.saved[0].results[0];
  assert.equal(result.ok, false);
  assert.match(result.reason, /遷移できませんでした/);
});
