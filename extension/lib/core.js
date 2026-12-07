"use strict";
/*
 * 統合蔵書コレクター — 共通部品
 *
 * 3ソースのコンテンツスクリプトから使う、CSV 生成・ダウンロード、
 * 進捗オーバーレイ、停止条件チェック、日付正規化などの共通処理。
 * 外部への通信は一切行わない (ダウンロードはページ内の anchor クリックのみ)。
 */
(function () {
  if (window.__lcCore) return;

  const CSV_HEADER = "source,work_id,title,creator,category,purchase_date,cover_url,detail_url";

  class StopError extends Error {
    constructor(reason) {
      super(reason);
      this.name = "StopError";
      this.reason = reason;
    }
  }

  class CancelError extends Error {
    constructor() {
      super("ユーザーによりキャンセルされました");
      this.name = "CancelError";
    }
  }

  // 実行状態 (ソースごとに1つだけ走る)
  const state = { running: false, cancelled: false };
  window.__lcState = state;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // 人間並みのペース用のランダム待ち (基準 ± ばらつき)
  function pace(base) {
    return sleep(base + Math.floor(Math.random() * 300));
  }

  function checkCancelled() {
    if (state.cancelled) throw new CancelError();
  }

  /*
   * 停止条件チェック (COLLECTOR_GUIDE.md の停止条件):
   * ログイン画面・CAPTCHA・警告表示に遭遇したら例外を投げて止める。
   * 回避や再試行はしない。
   */
  function checkStopConditions(doc, url) {
    const u = String(url || (doc && doc.location && doc.location.href) || "");
    if (/\/(login|signin|sign-in)\b/i.test(u) || /login\./i.test(u)) {
      throw new StopError("ログイン画面に遷移しました (セッション切れの可能性)。ログインし直してから再実行してください: " + u);
    }
    if (doc) {
      if (doc.querySelector('input[type="password"]')) {
        throw new StopError("パスワード入力欄のあるページが表示されました (ログイン要求)。処理を停止します。");
      }
      const text = (doc.body && doc.body.textContent) || "";
      if (/captcha/i.test(text) || /通常と異なるアクセス/.test(text) || /不正なアクセス/.test(text)) {
        throw new StopError("CAPTCHA またはアクセス警告が表示されました。処理を停止します。");
      }
    }
  }

  async function fetchPage(url) {
    let res;
    try {
      res = await fetch(url, { credentials: "same-origin" });
    } catch (e) {
      throw new StopError("ページの取得に失敗しました: " + url + " (" + e.message + ")");
    }
    if (res.status === 403 || res.status === 429) {
      throw new StopError("HTTP " + res.status + " が返りました。処理を停止します: " + url);
    }
    if (!res.ok) {
      throw new StopError("HTTP " + res.status + " が返りました。処理を停止します: " + url);
    }
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    // fetch のリダイレクト先 URL は res.url で判定する
    checkStopConditions(doc, res.url || url);
    return doc;
  }

  // 「2026年10月1日」「2026/10/01」「2026-10-01」→「2026-10-01」
  function normaliseDate(text) {
    if (!text) return "";
    const m = String(text).match(/(\d{4})\s*[年\/-]\s*(\d{1,2})\s*[月\/-]\s*(\d{1,2})/);
    if (!m) return "";
    const mm = String(m[2]).padStart(2, "0");
    const dd = String(m[3]).padStart(2, "0");
    return m[1] + "-" + mm + "-" + dd;
  }

  /*
   * 要素より前 (文書順) にある日付見出しを探す。
   * 購入日でグループ化された一覧で、各アイテムの所属日付を得るために使う。
   * root の範囲内で、要素の祖先をたどりながら前の兄弟要素のテキストを見る。
   */
  function findPrecedingDate(el, root) {
    let node = el;
    while (node && node !== root) {
      let sib = node.previousElementSibling;
      while (sib) {
        const d = normaliseDate(sib.textContent);
        if (d) return d;
        sib = sib.previousElementSibling;
      }
      node = node.parentElement;
    }
    return "";
  }

  function csvEscape(value) {
    const s = value == null ? "" : String(value);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function buildCsv(rows) {
    const lines = [CSV_HEADER];
    for (const r of rows) {
      lines.push(
        [r.source, r.work_id, r.title, r.creator, r.category, r.purchase_date, r.cover_url, r.detail_url]
          .map(csvEscape)
          .join(",")
      );
    }
    // Excel での文字化け防止に BOM を付け、改行は CRLF にする
    return "﻿" + lines.join("\r\n") + "\r\n";
  }

  function todayStamp() {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return "" + d.getFullYear() + mm + dd;
  }

  // ページ内 anchor クリックで CSV をダウンロードする
  function downloadCsv(source, rows) {
    const csv = buildCsv(rows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "library-" + source + "-" + todayStamp() + ".csv";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 5000);
  }

  /* ---- 進捗オーバーレイ (ページ右下に固定表示、キャンセルボタン付き) ---- */

  let overlayEls = null;

  function createOverlay(title) {
    removeOverlay();
    const box = document.createElement("div");
    box.id = "lc-overlay";
    box.setAttribute(
      "style",
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;width:320px;" +
        "background:#1f2937;color:#f9fafb;border-radius:10px;padding:12px 14px;" +
        "font:13px/1.5 sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);"
    );
    const head = document.createElement("div");
    head.textContent = title;
    head.setAttribute("style", "font-weight:700;margin-bottom:6px;");
    const msg = document.createElement("div");
    msg.id = "lc-overlay-msg";
    msg.textContent = "準備中…";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "キャンセル";
    btn.setAttribute(
      "style",
      "margin-top:10px;background:#b91c1c;color:#fff;border:0;border-radius:6px;" +
        "padding:6px 14px;cursor:pointer;font:13px sans-serif;"
    );
    btn.addEventListener("click", () => {
      state.cancelled = true;
      msg.textContent = "キャンセルしています…";
      btn.disabled = true;
    });
    box.appendChild(head);
    box.appendChild(msg);
    box.appendChild(btn);
    document.body.appendChild(box);
    overlayEls = { box, msg, btn };
    return overlayEls;
  }

  function updateOverlay(text) {
    if (overlayEls) overlayEls.msg.textContent = text;
  }

  function finishOverlay(text, isError) {
    if (!overlayEls) return;
    overlayEls.msg.textContent = text;
    overlayEls.btn.textContent = "閉じる";
    overlayEls.btn.disabled = false;
    overlayEls.btn.style.background = isError ? "#b91c1c" : "#374151";
    const btn = overlayEls.btn;
    btn.replaceWith(btn.cloneNode(true));
    boxDismiss(overlayEls.box);
  }

  function boxDismiss(box) {
    const btn = box.querySelector("button");
    if (btn) btn.addEventListener("click", () => box.remove());
  }

  function removeOverlay() {
    const old = document.getElementById("lc-overlay");
    if (old) old.remove();
    overlayEls = null;
  }

  /* ---- popup への進捗通知と結果保存 ---- */

  function reportProgress(source, message, count) {
    updateOverlay(message);
    try {
      chrome.runtime.sendMessage({ type: "LC_PROGRESS", source, message, count });
    } catch (e) {
      /* popup が閉じていれば送れないだけ */
    }
  }

  function saveResult(result) {
    try {
      chrome.storage.local.set({ lcLastResult: result });
    } catch (e) {
      /* 保存できなくても収集自体は完了扱い */
    }
    try {
      chrome.runtime.sendMessage({ type: "LC_DONE", result });
    } catch (e) {
      /* 同上 */
    }
  }

  /*
   * 収集した行を内蔵アプリ (IndexedDB) へ直接取り込む。
   * サービスワーカーが受け取り、(source, work_id) で upsert する。
   * 失敗したら null を返す (CSV は別途ダウンロードされるので、
   * そちらから取り込むこともできる)。
   */
  function importRows(rows) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "LC_IMPORT_ROWS", rows }, (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok) resolve(null);
          else resolve(resp);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function sendToWorker(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok) resolve(null);
          else resolve(resp);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /*
   * 描画済みページから集めた詳細情報 (拡張メタ) を内蔵アプリへ適用する。
   * バックグラウンド fetch では読めないページ (Komiflo 等) 用。
   * 失敗したら null を返す。
   */
  function applyEnrichment(entries, note) {
    return sendToWorker({ type: "LC_APPLY_ENRICHMENT", entries, note });
  }

  /*
   * Komiflo 購入明細の {title, date} 列をサービスワーカーへ渡し、
   * タイトル完全一致で komiflo 作品の購入日に適用してもらう。
   * 失敗したら null を返す。
   */
  function applyReceiptDates(pairs) {
    return sendToWorker({ type: "LC_APPLY_RECEIPT_DATES", pairs });
  }

  // 取り込み結果を完了サマリに添える文言
  function importSummary(imp) {
    if (!imp) {
      return "内蔵アプリへの取り込みはできませんでした (ダウンロードした CSV から取り込めます)。";
    }
    return (
      "内蔵アプリにも取り込みました (追加 " + imp.added + " 件 / 更新 " +
      imp.updated + " 件)。"
    );
  }

  /*
   * 収集ラン全体の枠組み: 二重起動防止、オーバーレイ、例外の報告。
   * run は async 関数で、完了サマリ文字列を返すこと。
   */
  async function runCollection(source, label, run) {
    if (state.running) return;
    state.running = true;
    state.cancelled = false;
    createOverlay("統合蔵書コレクター: " + label);
    const started = new Date();
    try {
      const summary = await run();
      const result = {
        source,
        ok: true,
        summary,
        finishedAt: started.toLocaleString("ja-JP"),
      };
      finishOverlay(summary, false);
      saveResult(result);
    } catch (e) {
      let summary;
      if (e instanceof CancelError) {
        summary = "キャンセルされました。CSV はダウンロードしていません。";
      } else if (e instanceof StopError) {
        summary = "停止条件に遭遇したため中止しました: " + e.reason;
      } else {
        summary = "エラーで中止しました: " + (e && e.message ? e.message : String(e));
      }
      const result = { source, ok: false, summary, finishedAt: started.toLocaleString("ja-JP") };
      finishOverlay(summary, true);
      saveResult(result);
    } finally {
      state.running = false;
    }
  }

  // popup からの開始メッセージを受ける共通登録
  function listenForStart(source, label, run) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "LC_START" && msg.source === source) {
        runCollection(source, label, run);
      }
    });
  }

  window.__lcCore = {
    CSV_HEADER,
    StopError,
    CancelError,
    state,
    sleep,
    pace,
    checkCancelled,
    checkStopConditions,
    fetchPage,
    normaliseDate,
    findPrecedingDate,
    buildCsv,
    downloadCsv,
    createOverlay,
    updateOverlay,
    finishOverlay,
    removeOverlay,
    reportProgress,
    saveResult,
    importRows,
    applyEnrichment,
    applyReceiptDates,
    importSummary,
    runCollection,
    listenForStart,
  };
})();
