"use strict";
/*
 * 統合蔵書ライブラリ — 詳細収集 (公開ページ) の共通ヘルパー
 *
 * app/enrich_worker.py + app/public_fetch.py の Session まわりを移植。
 * 公開ページの URL 組み立て、年齢確認ゲート、停止条件の判定、日次上限の
 * 設定保持 (chrome.storage.local) など、サービスワーカーとアプリ画面で
 * 共有する部分。設定キーは lcEnrichSettings。
 *
 * 停止条件 (検出したら収集を中断し、手動で再開するまで止める):
 * - HTTP 403 / 429
 * - ログイン壁 (最終 URL が accounts.dmm.co.jp または /service/login を含む)
 * - CAPTCHA の痕跡
 * ブックスの購入日はログイン時のみ表示されるため、収集対象に含めない。
 */
(function (root, factory) {
  const parse =
    typeof module !== "undefined" && module.exports
      ? require("./parse.js")
      : root.__lcParse;
  const model =
    typeof module !== "undefined" && module.exports
      ? require("./model.js")
      : root.__lcModel;
  const api = factory(parse, model);
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcEnrich = api;
  }
})(typeof self !== "undefined" ? self : this, function (parse, model) {
  const SETTINGS_KEY = "lcEnrichSettings";
  const ALARM_NAME = "lcEnrichTick";
  const DEFAULT_DAILY_MAX = 60;
  const MAX_ATTEMPTS = 5;

  const DMM_AGE_CHECK_URL = "https://www.dmm.co.jp/age_check/=/declared=yes/?rurl=";

  function ageGateUrl(targetUrl) {
    return DMM_AGE_CHECK_URL + encodeURIComponent(targetUrl);
  }

  /*
   * 作品の公開詳細ページ URL を決める。
   * 保存済み detail_url は購入者向けページ (同人のマイライブラリ、
   * DLsite Play) のことがありログインなしでは読めないため、公開ページが
   * work_id から組み立てられるソースはそちらを使う。
   * 監査 F2 対応: URL は必ず検証済みの work_id から組み立てる。
   * ブックスは商品ページ URL に数字の商品 ID が必要なため、保存済み
   * detail_url をそのまま使わず、ホスト・パス形式・コードの一致を
   * 検証したうえで数字部分だけを取り出して組み直す。検証できない
   * 場合は null を返し、取得対象から外す。
   */
  const BOOKS_PRODUCT_RE = /^\/product\/(\d+)\/([a-z0-9_]+)\/$/;

  function booksUrlFromStored(work) {
    if (!work.detail_url) return null;
    let u;
    try {
      u = new URL(work.detail_url);
    } catch (e) {
      return null;
    }
    if (u.protocol !== "https:" || u.host !== "book.dmm.co.jp") return null;
    const m = BOOKS_PRODUCT_RE.exec(u.pathname);
    if (!m || m[2] !== work.work_id) return null;
    return (
      "https://book.dmm.co.jp/product/" +
      m[1] +
      "/" +
      encodeURIComponent(work.work_id) +
      "/"
    );
  }

  function detailUrlFor(work) {
    if (!work) return null;
    const workId = work.work_id;
    // Komiflo の詳細ページは SPA + bot 保護で fetch では読めないため、
    // バックグラウンド収集の対象外 (キュー側でも除外している)。
    if (work.source === "komiflo") {
      return null;
    }
    if (!model.isValidWorkId(work.source, workId)) return null;
    if (work.source === "fanza_doujin") {
      return (
        "https://www.dmm.co.jp/dc/doujin/-/detail/=/cid=" +
        encodeURIComponent(workId) +
        "/"
      );
    }
    if (work.source === "dlsite") {
      if (workId.startsWith("VJ")) {
        return (
          "https://www.dlsite.com/pro/work/=/product_id/" +
          encodeURIComponent(workId) +
          ".html"
        );
      }
      if (workId.startsWith("RJ")) {
        return (
          "https://www.dlsite.com/maniax/work/=/product_id/" +
          encodeURIComponent(workId) +
          ".html"
        );
      }
      return null; // BJ 等は公開ページの URL 形式が異なるため対象外
    }
    if (work.source === "fanza_books") {
      return booksUrlFromStored(work);
    }
    return null;
  }

  // Cloudflare のチャレンジページの目印 (監査 F8)
  const CLOUDFLARE_MARKERS = [
    "Just a moment",
    "cf-chl",
    "challenges.cloudflare.com",
    "Attention Required",
  ];

  // 停止条件に当たれば理由文字列、なければ null を返す
  function blockedReason(finalUrl, html) {
    const url = String(finalUrl || "");
    if (
      url.includes("accounts.dmm.co.jp") ||
      url.includes("login.dlsite.com") ||
      url.includes("/service/login")
    ) {
      return "ログイン壁に当たりました: " + url;
    }
    if (html && parse.CAPTCHA_MARKERS.some((m) => html.includes(m))) {
      return "CAPTCHA を検出しました";
    }
    if (html && CLOUDFLARE_MARKERS.some((m) => html.includes(m))) {
      return "Cloudflare のチャレンジを検出しました";
    }
    return null;
  }

  function isAgeCheckUrl(url) {
    // DMM の年齢確認ページだけを対象にする (監査 Codex §7)。
    // 任意の URL に age_check の文字列が含まれるだけでは判定しない
    try {
      const u = new URL(String(url || ""));
      return u.host === "www.dmm.co.jp" && u.pathname.startsWith("/age_check/");
    } catch (e) {
      return false;
    }
  }

  function localDayKey(date) {
    const d = date || new Date();
    const p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function defaultSettings() {
    return {
      enabled: true,
      dailyMax: DEFAULT_DAILY_MAX,
      suspended: false,
      suspendReason: "",
      suspendedAt: "",
      day: localDayKey(),
      doneToday: 0,
      // 日次上限は成功数ではなくリクエスト総数で数える (監査 F8)。
      // 年齢確認ゲートの往復なども含む
      requestsToday: 0,
      lastRunAt: "",
      lastMessage: "",
    };
  }

  // 日付が変わっていたら日次カウントをリセットした設定を返す
  function rollDay(settings) {
    const today = localDayKey();
    if (settings.day !== today) {
      return { ...settings, day: today, doneToday: 0, requestsToday: 0 };
    }
    return settings;
  }

  async function loadSettings(storageArea) {
    const stored = await storageArea.get(SETTINGS_KEY);
    const merged = { ...defaultSettings(), ...(stored[SETTINGS_KEY] || {}) };
    return rollDay(merged);
  }

  async function saveSettings(storageArea, settings) {
    await storageArea.set({ [SETTINGS_KEY]: settings });
    return settings;
  }

  return {
    SETTINGS_KEY,
    ALARM_NAME,
    DEFAULT_DAILY_MAX,
    MAX_ATTEMPTS,
    DMM_AGE_CHECK_URL,
    ageGateUrl,
    detailUrlFor,
    blockedReason,
    CLOUDFLARE_MARKERS,
    isAgeCheckUrl,
    localDayKey,
    defaultSettings,
    rollDay,
    loadSettings,
    saveSettings,
  };
});
