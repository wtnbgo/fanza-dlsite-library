"use strict";
/*
 * 統合蔵書ライブラリ — 詳細収集 (タブ順次遷移方式) の共通ヘルパー
 *
 * 詳細ページ URL の組み立て・到着判定、年齢確認ゲート、停止条件の
 * URL 判定など、サービスワーカーとデータ層で共有する部分。
 * 詳細収集は全ソースとも、ワーカーが1つのタブを作品ページへ順に
 * 遷移させ、描画済みページ上のコンテンツスクリプトが読む方式に
 * 統一されている (旧来の alarms + fetch による自動収集は廃止)。
 *
 * 停止条件 (検出したら収集を中断する):
 * - ログイン壁 (最終 URL が accounts.dmm.co.jp / login.dlsite.com
 *   または /service/login を含む)
 * - CAPTCHA の痕跡、Cloudflare のチャレンジ (HTML がある場合)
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
  const DMM_AGE_CHECK_URL = "https://www.dmm.co.jp/age_check/=/declared=yes/?rurl=";

  function ageGateUrl(targetUrl) {
    return DMM_AGE_CHECK_URL + encodeURIComponent(targetUrl);
  }

  /*
   * 作品の詳細ページ URL を決める。
   * 保存済み detail_url は購入者向けページ (同人のマイライブラリ、
   * DLsite Play) のことがあり、そのままタブで開く対象にはしない。
   * 公開の作品ページが work_id から組み立てられるソースはそちらを使う。
   * 監査 F2 対応: URL は必ず検証済みの work_id から組み立てる。
   * ブックスは商品ページ URL に数字の商品 ID が必要なため、保存済み
   * detail_url をそのまま使わず、ホスト・パス形式・コードの一致を
   * 検証したうえで数字部分だけを取り出して組み直す。検証できない
   * 場合は null を返し、収集対象から外す (スキップとして数える)。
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
    if (!model.isValidWorkId(work.source, workId)) return null;
    if (work.source === "komiflo") {
      return "https://store.komiflo.com/item/" + encodeURIComponent(workId);
    }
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

  /*
   * タブの現在 URL が、対象作品の詳細ページかどうかを判定する。
   * ワーカーが「作品ページに着いた」ことを確認し、コンテンツ
   * スクリプトへ開始を送るタイミングの判定に使う。判定は
   * detailUrlFor が組み立てる URL の形と対になっている。
   */
  function detailUrlMatches(source, workId, url) {
    let u;
    try {
      u = new URL(String(url || ""));
    } catch (e) {
      return false;
    }
    const id = String(workId || "");
    if (!id) return false;
    switch (source) {
      case "fanza_books": {
        if (u.host !== "book.dmm.co.jp") return false;
        const m = /^\/product\/\d+\/([^/]+)\/$/.exec(u.pathname);
        return !!m && m[1].toLowerCase() === id.toLowerCase();
      }
      case "fanza_doujin": {
        if (u.host !== "www.dmm.co.jp") return false;
        const m = /^\/dc\/doujin\/-\/detail\/=\/cid=([^/]+)\/?$/.exec(u.pathname);
        return !!m && m[1] === id;
      }
      case "dlsite": {
        if (u.host !== "www.dlsite.com") return false;
        return u.pathname.endsWith("/work/=/product_id/" + id + ".html");
      }
      case "komiflo": {
        if (u.host !== "store.komiflo.com") return false;
        return u.pathname === "/item/" + id || u.pathname === "/item/" + id + "/";
      }
      default:
        return false;
    }
  }

  // Cloudflare のチャレンジページの目印 (監査 F8)
  const CLOUDFLARE_MARKERS = [
    "Just a moment",
    "cf-chl",
    "challenges.cloudflare.com",
    "Attention Required",
  ];

  // 停止条件に当たれば理由文字列、なければ null を返す。
  // html が無い場合は URL だけから判定する (タブの遷移先監視用)。
  function blockedReason(finalUrl, html) {
    const url = String(finalUrl || "");
    if (
      url.includes("accounts.dmm.co.jp") ||
      url.includes("login.dlsite.com") ||
      url.includes("/service/login")
    ) {
      return "ログイン壁に当たりました: " + url;
    }
    if (html && parse && parse.CAPTCHA_MARKERS.some((m) => html.includes(m))) {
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

  return {
    DMM_AGE_CHECK_URL,
    ageGateUrl,
    detailUrlFor,
    detailUrlMatches,
    blockedReason,
    CLOUDFLARE_MARKERS,
    isAgeCheckUrl,
  };
});
