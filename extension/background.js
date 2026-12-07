"use strict";
/*
 * 統合蔵書ライブラリ — サービスワーカー
 *
 * 役割:
 * - コンテンツスクリプトの目録収集結果 (LC_IMPORT_ROWS) を IndexedDB へ取り込む
 * - chrome.alarms (1分間隔) で詳細収集を少しずつ進める。取得はログイン不要の
 *   公開ページのみで、ブラウザ自身の Cookie を使う (年齢確認は普段の
 *   ブラウジングで通過済みのことが多い)。解析はオフスクリーンドキュメントに
 *   委ねる。停止条件 (403/429・ログイン壁・CAPTCHA) に当たったら中断し、
 *   アプリ画面から手動で再開するまで止める
 * - アプリ画面・ポップアップへの統計と設定の受け渡し
 */
importScripts(
  "lib/model.js",
  "lib/komiflo.js",
  "lib/store.js",
  "lib/idb_backend.js",
  "lib/parse.js",
  "lib/enrich.js"
);

const model = self.__lcModel;
const enrich = self.__lcEnrich;

let storePromise = null;
function getStore() {
  if (!storePromise) {
    storePromise = Promise.resolve(
      self.__lcStore.createStore(self.__lcIdbBackend.createIdbBackend())
    );
  }
  return storePromise;
}

function namedError(name, message) {
  const e = new Error(message);
  e.name = name;
  return e;
}

/* ---- 公開ページの取得 (年齢確認ゲート対応) ---- */

async function fetchOnce(url) {
  let resp;
  try {
    resp = await fetch(url, {
      credentials: "include",
      headers: { "Accept-Language": "ja,en;q=0.5" },
    });
  } catch (e) {
    throw namedError("FetchError", "取得に失敗しました: " + url + ": " + e.message);
  }
  if (resp.status === 403 || resp.status === 429) {
    throw namedError("BlockedError", "HTTP " + resp.status + ": " + url);
  }
  if (resp.status === 404 || resp.status === 410) {
    throw namedError("NotFoundError", "HTTP " + resp.status + ": " + url);
  }
  if (!resp.ok) {
    throw namedError("FetchError", "HTTP " + resp.status + ": " + url);
  }
  return { finalUrl: resp.url, html: await resp.text() };
}

async function fetchPublicPage(url) {
  let res = await fetchOnce(url);
  if (enrich.isAgeCheckUrl(res.finalUrl)) {
    // ブラウザで「同意する」を押すのと同じ declared=yes の URL を1回辿る
    try {
      await fetchOnce(enrich.ageGateUrl(url));
    } catch (e) {
      if (e.name === "BlockedError") throw e;
      // ゲート側の失敗は致命的でない (本体の再取得結果で判定する)
    }
    res = await fetchOnce(url);
    if (enrich.isAgeCheckUrl(res.finalUrl)) {
      throw namedError("BlockedError", "年齢確認を通過できませんでした: " + url);
    }
  }
  const reason = enrich.blockedReason(res.finalUrl, res.html);
  if (reason) throw namedError("BlockedError", reason + ": " + url);
  return res;
}

/* ---- オフスクリーンでの解析 ---- */

async function ensureOffscreen() {
  const url = chrome.runtime.getURL("offscreen.html");
  let contexts = [];
  try {
    contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
  } catch (e) {
    /* getContexts が無い環境では作成を試みる */
  }
  if (contexts && contexts.length) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: [chrome.offscreen.Reason.DOM_PARSER],
    justification:
      "FANZA / DLsite の公開詳細ページの HTML を解析して拡張メタを取り出すため",
  });
}

async function parseViaOffscreen(source, html) {
  await ensureOffscreen();
  const resp = await chrome.runtime.sendMessage({
    type: "LC_PARSE_REQUEST",
    source,
    html,
  });
  if (!resp) throw namedError("FetchError", "パーサから応答がありません");
  if (!resp.ok) {
    throw namedError(resp.errorName || "FetchError", resp.message || "解析に失敗しました");
  }
  return resp.result;
}

/* ---- 詳細収集の1ステップ ---- */

let ticking = false;

async function enrichOne(store, settings, work) {
  const label = work.source + "/" + work.work_id + " 「" + work.title + "」";
  const url = enrich.detailUrlFor(work);
  try {
    if (!url) throw namedError("FetchError", "詳細 URL がありません");
    const { html } = await fetchPublicPage(url);
    const parsed = await parseViaOffscreen(work.source, html);
    await store.applyEnrichResult(work.key, parsed);
    settings.doneToday += 1;
    settings.lastRunAt = model.nowIso();
    settings.lastMessage = "収集しました: " + label;
  } catch (e) {
    if (e.name === "BlockedError") {
      settings.suspended = true;
      settings.suspendReason = e.message;
      settings.suspendedAt = model.nowIso();
      settings.lastMessage = "停止条件のため収集を中断しました: " + e.message;
    } else if (e.name === "NotFoundError") {
      await store.recordEnrichFailure(work.key, true);
      settings.lastMessage = "販売停止等のため対象から外しました: " + label;
    } else {
      const r = await store.recordEnrichFailure(work.key, false);
      settings.lastMessage =
        "収集に失敗しました (" + r.attempts + "/" + enrich.MAX_ATTEMPTS + "): " +
        label + ": " + e.message;
    }
  }
  await enrich.saveSettings(chrome.storage.local, settings);
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const settings = await enrich.loadSettings(chrome.storage.local);
    if (!settings.enabled || settings.suspended) return;
    if (settings.doneToday >= settings.dailyMax) return;
    const store = await getStore();
    const work = await store.nextEnrichWork();
    if (!work) return;
    await enrichOne(store, settings, work);
  } catch (e) {
    console.error("[lc-enrich]", e);
  } finally {
    ticking = false;
  }
}

function ensureAlarm() {
  chrome.alarms.create(enrich.ALARM_NAME, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === enrich.ALARM_NAME) tick();
});

/* ---- メッセージ ---- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "LC_IMPORT_ROWS") {
    (async () => {
      const store = await getStore();
      const result = await store.importRows(msg.rows || [], {
        note: "拡張機能の目録収集から取り込み",
        kind: "import",
      });
      sendResponse({ ok: true, ...result });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_APPLY_ENRICHMENT") {
    // 描画済みページのコンテンツスクリプトが集めた詳細 (Komiflo 作品ページ等)
    (async () => {
      const store = await getStore();
      const result = await store.applyEnrichment(msg.entries || [], msg.note || "");
      sendResponse({ ok: true, ...result });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_APPLY_RECEIPT_DATES") {
    // Komiflo 購入明細のタイトル→日付を komiflo 作品の購入日に適用する
    (async () => {
      const store = await getStore();
      const result = await store.applyReceiptDates(msg.pairs || []);
      sendResponse({ ok: true, ...result });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_GET_OVERVIEW") {
    (async () => {
      const store = await getStore();
      const stats = await store.stats();
      const settings = await enrich.loadSettings(chrome.storage.local);
      sendResponse({ ok: true, stats, settings });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_ENRICH_RESUME") {
    (async () => {
      const settings = await enrich.loadSettings(chrome.storage.local);
      settings.suspended = false;
      settings.suspendReason = "";
      settings.lastMessage = "手動で再開しました";
      await enrich.saveSettings(chrome.storage.local, settings);
      sendResponse({ ok: true });
      tick();
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_ENRICH_RUN_NOW") {
    tick().then(() => sendResponse({ ok: true }));
    return true;
  }
});
