"use strict";
/*
 * 統合蔵書コレクター — ポップアップ
 *
 * 各ソースのボタンは「開いて収集」: サービスワーカーのジョブランナーに
 * 開始を依頼すると、対象ページのタブを開く (既存があれば使う) ところから
 * 収集までを自動で行う。Komiflo は一覧→購入明細の「まとめて収集」が
 * あり、作品詳細は全ソース共通の「詳細収集」ボタンで収集する。
 * ジョブの状態は chrome.storage.local の lcJobStatus に記録されるため、
 * ポップアップを開き直しても進捗・結果が分かる。ボタンの有効/無効は
 * lcJobStatus.running に連動させる。
 * ジョブが固まった場合は「ジョブを強制終了」ボタン (running の間だけ
 * 表示) でワーカーに LC_FORCE_CANCEL を送り、状態を強制解除できる。
 */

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

function setRunButtonsEnabled(enabled) {
  for (const btn of document.querySelectorAll("button[data-run]")) {
    btn.disabled = !enabled;
  }
}

function setForceCancelVisible(visible) {
  const row = document.getElementById("force-cancel-row");
  if (row) row.hidden = !visible;
}

// サービスワーカーが途中で終了すると running のまま古い状態が残る
// ことがあるため、更新から時間が経った running は失効扱いにする
// (バックグラウンド側のステップ上限 10分より少し長く取る)
const JOB_STALE_MS = 11 * 60 * 1000;

function renderJobStatus(st) {
  if (!st) return;
  // 強制終了ボタンは running の間だけ出す (失効扱いの stale でも、
  // 保存上の running が立っている限り解除できるよう表示する)
  setForceCancelVisible(!!st.running);
  const stale =
    st.updatedAt &&
    Date.now() - new Date(st.updatedAt).getTime() > JOB_STALE_MS;
  if (st.running && !stale) {
    setRunButtonsEnabled(false);
    setStatus(
      "実行中: " + (st.label || "収集") +
      (st.step ? "\n工程: " + st.step : "") +
      (st.message ? "\n" + st.message : "")
    );
  } else {
    setRunButtonsEnabled(true);
    if (st.message) {
      setStatus(
        (st.label ? st.label + ": " : "") + st.message +
        (st.running && stale
          ? "\n(このジョブは中断された可能性があります。必要なら再実行してください)"
          : "")
      );
    }
  }
}

async function startRun(kind) {
  const msg =
    kind === "komiflo_bundle"
      ? { type: "LC_RUN_KOMIFLO_BUNDLE" }
      : kind === "detail_items"
        ? { type: "LC_RUN_DETAIL_ITEMS" }
        : { type: "LC_RUN_SOURCE", source: kind };
  setRunButtonsEnabled(false);
  setStatus("収集を開始しています…");
  let resp = null;
  try {
    resp = await chrome.runtime.sendMessage(msg);
  } catch (e) {
    /* 応答が無い場合は下で汎用メッセージを出す */
  }
  if (!resp || !resp.ok) {
    setStatus(
      (resp && resp.message) ||
        "開始できませんでした。拡張機能を再読み込みしてから試してください。"
    );
    setRunButtonsEnabled(true);
    return;
  }
  setStatus(
    resp.message +
      "。進捗はこの表示とページ右下の表示で確認できます。" +
      "このポップアップは閉じても構いません。"
  );
}

async function forceCancel() {
  const btn = document.getElementById("force-cancel");
  if (btn) btn.disabled = true;
  setStatus("ジョブを強制終了しています…");
  let resp = null;
  try {
    resp = await chrome.runtime.sendMessage({ type: "LC_FORCE_CANCEL" });
  } catch (e) {
    /* 応答が無い場合は下で汎用メッセージを出す */
  }
  if (resp && resp.ok) {
    // ワーカーが lcJobStatus を書き換えると storage.onChanged 経由で
    // renderJobStatus が再描画する。ここでも即座に反映しておく。
    setStatus(resp.message || "ジョブを強制終了しました");
    setRunButtonsEnabled(true);
    setForceCancelVisible(false);
  } else {
    setStatus(
      (resp && resp.message) ||
        "強制終了できませんでした。拡張機能を再読み込みしてから試してください。"
    );
  }
  if (btn) btn.disabled = false;
}

async function init() {
  const openBtn = document.getElementById("open-app");
  if (openBtn) {
    openBtn.addEventListener("click", () => {
      chrome.tabs.create({ url: chrome.runtime.getURL("app/library.html") });
    });
  }
  const forceBtn = document.getElementById("force-cancel");
  if (forceBtn) {
    forceBtn.addEventListener("click", forceCancel);
  }
  for (const btn of document.querySelectorAll("button[data-run]")) {
    btn.addEventListener("click", () => startRun(btn.getAttribute("data-run")));
  }
  showOverview();
  try {
    const stored = await chrome.storage.local.get(["lcLastResult", "lcJobStatus"]);
    if (stored.lcLastResult) showResult(stored.lcLastResult);
    if (stored.lcJobStatus) {
      renderJobStatus(stored.lcJobStatus);
    } else {
      setStatus("ボタンを押すと対象ページを開いて収集します。");
    }
  } catch (e) {
    /* 前回結果が無ければ何もしない */
  }
}

// ジョブ状態と前回結果は storage 経由でも受け取る (ポップアップを
// 開き直した直後や、他の画面で状態が変わった場合に追随する)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.lcJobStatus) renderJobStatus(changes.lcJobStatus.newValue);
  if (changes.lcLastResult) showResult(changes.lcLastResult.newValue);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "LC_PROGRESS") {
    setStatus(msg.message || "");
  } else if (msg.type === "LC_DONE") {
    // ボタンの有効/無効は lcJobStatus 側で管理する (まとめて収集の
    // 途中の LC_DONE で早まって有効化しないため)
    showResult(msg.result);
  }
});

init();
