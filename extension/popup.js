"use strict";
/*
 * 統合蔵書コレクター — ポップアップ
 *
 * アクティブタブの URL からソースを判定し、対応する収集開始ボタンだけを
 * 有効化する。開始はコンテンツスクリプトへメッセージを送るだけ。
 * 進捗と結果はコンテンツスクリプトからの通知と chrome.storage で受け取る。
 */

const SOURCE_MATCHERS = [
  { source: "fanza_books", test: (u) => u.startsWith("https://book.dmm.co.jp/shelf") },
  { source: "fanza_doujin", test: (u) => u.startsWith("https://www.dmm.co.jp/dc/-/mylibrary") },
  { source: "dlsite", test: (u) => u.startsWith("https://play.dlsite.com/") },
  { source: "komiflo_receipt", test: (u) => u.startsWith("https://auth.komiflo.com/settings/receipt/store") },
  { source: "komiflo", test: (u) => u.startsWith("https://store.komiflo.com/item/list/mycontents") },
  { source: "komiflo_item", test: (u) => /^https:\/\/store\.komiflo\.com\/item\/\d+/.test(u) },
];

let activeTabId = null;
let activeSource = null;

function setStatus(text) {
  document.getElementById("status").textContent = text || "";
}

function showResult(result) {
  const el = document.getElementById("last");
  if (!result) {
    el.textContent = "";
    return;
  }
  el.innerHTML = "";
  const head = document.createElement("div");
  head.textContent = "前回の結果 (" + (result.finishedAt || "") + ")";
  head.style.fontWeight = "700";
  const body = document.createElement("div");
  body.textContent = result.summary || "";
  body.className = result.ok ? "ok" : "ng";
  el.appendChild(head);
  el.appendChild(body);
}

async function showOverview() {
  const el = document.getElementById("overview");
  if (!el) return;
  try {
    const resp = await chrome.runtime.sendMessage({ type: "LC_GET_OVERVIEW" });
    if (resp && resp.ok && resp.stats) {
      const per = resp.stats.per_source || {};
      const parts = Object.keys(per).map((k) => k + " " + per[k] + "件");
      el.textContent =
        "内蔵アプリの蔵書: 全 " + resp.stats.total + "件" +
        (parts.length ? " (" + parts.join(" / ") + ")" : "") +
        " / 詳細収集済み " + resp.stats.enriched + "件";
    }
  } catch (e) {
    /* サービスワーカーが応答しない場合は表示しない */
  }
}

async function init() {
  const openBtn = document.getElementById("open-app");
  if (openBtn) {
    openBtn.addEventListener("click", () => {
      chrome.tabs.create({ url: chrome.runtime.getURL("app/library.html") });
    });
  }
  showOverview();
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (tab) {
    activeTabId = tab.id;
    const url = tab.url || "";
    for (const m of SOURCE_MATCHERS) {
      if (m.test(url)) activeSource = m.source;
    }
  }
  for (const btn of document.querySelectorAll("button[data-source]")) {
    const source = btn.getAttribute("data-source");
    if (source === activeSource) {
      btn.disabled = false;
      btn.addEventListener("click", () => startCollection(source));
    }
  }
  if (!activeSource) {
    setStatus("対象ページが開かれていません。FANZAブックス本棚 / FANZA同人マイライブラリ / DLsite Play / Komiflo 購入一覧・作品ページ・購入明細 のいずれかを開いてください。");
  } else {
    setStatus("対象ページを開いています。そのまま収集開始できます。");
  }
  try {
    const stored = await chrome.storage.local.get("lcLastResult");
    if (stored && stored.lcLastResult) showResult(stored.lcLastResult);
  } catch (e) {
    /* 前回結果が無ければ何もしない */
  }
}

async function startCollection(source) {
  if (activeTabId == null) return;
  for (const btn of document.querySelectorAll("button[data-source]")) btn.disabled = true;
  setStatus("収集を開始しました。進捗はページ右下の表示で確認できます。このポップアップは閉じても構いません。");
  try {
    await chrome.tabs.sendMessage(activeTabId, { type: "LC_START", source });
  } catch (e) {
    setStatus("ページ側のスクリプトに接続できませんでした。ページを再読み込みしてから開き直してください。");
    for (const btn of document.querySelectorAll("button[data-source]")) {
      if (btn.getAttribute("data-source") === activeSource) btn.disabled = false;
    }
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "LC_PROGRESS") {
    setStatus(msg.message || "");
  } else if (msg.type === "LC_DONE") {
    showResult(msg.result);
    setStatus("");
    for (const btn of document.querySelectorAll("button[data-source]")) {
      if (btn.getAttribute("data-source") === activeSource) btn.disabled = false;
    }
  }
});

init();
