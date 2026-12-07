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
 * 画面上部のステータス欄は lcJobStatus を lib/jobstatus.js で整形して
 * 描く: 実行中はジョブの種類・進捗バー・処理済み/成功/失敗件数・
 * 処理中の対象・経過時間を、終了後は前回の結果サマリと終了時刻を
 * 表示する。storage.onChanged で開いたままの画面にも追随する。
 * ジョブが固まった場合は「ジョブを強制終了」ボタン (running の間だけ
 * 表示) でワーカーに LC_FORCE_CANCEL を送り、状態を強制解除できる。
 */

const JobStatus = window.__lcJobStatus || null;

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

let lastJobStatus = null;
let elapsedTicker = null;

function setLine(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text || "";
}

/*
 * lcJobStatus をステータス欄へ描く。サービスワーカーが途中で終了すると
 * running のまま古い状態が残ることがあるため、更新から時間が経った
 * running は失効扱いにする (整形と失効判定は lib/jobstatus.js 側)。
 * 強制終了ボタンは、失効扱いの stale でも保存上の running が立っている
 * 限り解除できるよう表示する。
 */
function renderJobStatus(st) {
  lastJobStatus = st || null;
  setForceCancelVisible(!!(st && st.running));
  if (!JobStatus) {
    // 整形ライブラリが読めなかった場合の最低限の表示
    setRunButtonsEnabled(!(st && st.running));
    setLine("job-message", st ? st.message || "" : "");
    return;
  }
  const view = JobStatus.describe(st, Date.now());
  setRunButtonsEnabled(view.state !== "running");
  setLine("job-kind", view.kindLabel || "収集ジョブ");
  const stateEl = document.getElementById("job-state");
  if (stateEl) {
    stateEl.textContent = view.stateLabel;
    stateEl.className = "job-state " + view.state;
    stateEl.hidden = view.state === "none";
  }
  setLine("job-step", view.stepText);
  const bar = document.getElementById("job-bar");
  const fill = document.getElementById("job-bar-fill");
  if (bar && fill) {
    if (view.percent != null) {
      bar.hidden = false;
      fill.style.width = view.percent + "%";
    } else {
      bar.hidden = true;
    }
  }
  setLine("job-counts", view.countsText);
  setLine("job-current", view.current ? "処理中: " + view.current : "");
  let message = view.message;
  if (view.state === "stale") {
    message =
      (message ? message + "\n" : "") +
      "このジョブは中断された可能性があります。必要なら再実行してください。";
  }
  setLine(
    "job-message",
    view.state === "none" ? "まだ収集を実行していません。" : message
  );
  setLine("job-time", view.timeText);
  // 実行中は経過時間を1秒ごとに描き直す
  if (view.state === "running" && !elapsedTicker) {
    elapsedTicker = setInterval(() => {
      if (lastJobStatus) renderJobStatus(lastJobStatus);
    }, 1000);
  } else if (view.state !== "running" && elapsedTicker) {
    clearInterval(elapsedTicker);
    elapsedTicker = null;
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
    // 記録が無ければ「まだ実行していません」の表示になる
    renderJobStatus(stored.lcJobStatus || null);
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
  if (msg.type === "LC_DONE") {
    // 進捗表示は lcJobStatus (storage.onChanged) 側で一元管理する。
    // ここではコレクターの最終結果だけを受け取る。ボタンの有効/無効も
    // lcJobStatus 側で管理する (まとめて収集の途中の LC_DONE で
    // 早まって有効化しないため)
    showResult(msg.result);
  }
});

init();
