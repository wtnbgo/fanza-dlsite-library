"use strict";
/*
 * 統合蔵書ライブラリ — Komiflo 固有の純粋ロジック
 *
 * Komiflo ストアは他の3ソースと性質が異なる:
 * - ストア側 (一覧・詳細) に購入日が一切表示されない。購入日は
 *   auth.komiflo.com の購入明細 (注文履歴) の明細モーダルに並ぶ
 *   作品タイトルと、ストアのタイトルを完全一致で突き合わせて復元する
 * - 詳細ページは SPA + bot 保護のため、バックグラウンド fetch では
 *   読めない。詳細収集は描画済みページ上のコンテンツスクリプトが担う
 * ここには DOM に依存しない純粋関数 (署名付き URL の処理、日付正規化、
 * 明細タイトル→日付の突き合わせ) だけを置く。
 * ブラウザでは self.__lcKomiflo、Node では module.exports として公開する。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcKomiflo = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  const SOURCE = "komiflo";

  /*
   * 表紙の og:image は t.komiflo.com の署名付き URL
   * (…/contents/{hash}.jpg?exp=…&sig=…) で、クエリを落とした
   * 無署名 URL でも画像は取得できる。保存用にクエリとフラグメントを
   * 落とした URL を返す。https 以外は null。
   */
  function stripSignedUrl(url) {
    if (!url) return null;
    let parsed;
    try {
      parsed = new URL(String(url).trim());
    } catch (e) {
      return null;
    }
    if (parsed.protocol !== "https:" || !parsed.host) return null;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  }

  // 「2023/07/21」「2023年7月21日」「2023-07-21」→「2023-07-21」
  function normaliseReceiptDate(text) {
    if (!text) return "";
    const m = String(text).match(/(\d{4})\s*[年\/-]\s*(\d{1,2})\s*[月\/-]\s*(\d{1,2})/);
    if (!m) return "";
    const mm = String(m[2]).padStart(2, "0");
    const dd = String(m[3]).padStart(2, "0");
    return m[1] + "-" + mm + "-" + dd;
  }

  /*
   * 明細から読んだ {title, date} の列を、タイトル → 最も古い購入日 の
   * Map にする。同じタイトルが複数注文に現れた場合は最も古い日付が
   * 初回の購入日なので、それを採用する。
   */
  function buildReceiptDateMap(pairs) {
    const map = new Map();
    for (const pair of pairs || []) {
      const title = String((pair && pair.title) || "").trim();
      const date = normaliseReceiptDate(pair && pair.date);
      if (!title || !date) continue;
      const cur = map.get(title);
      if (!cur || date < cur) map.set(title, date);
    }
    return map;
  }

  /*
   * 明細の日付マップを蔵書の komiflo 作品へ適用する計画を作る。
   * 突き合わせはタイトルの完全一致のみ。既存の購入日より古い明細日付が
   * あればそちらに寄せ、同日・新しい日付では上書きしない。
   * 戻り値:
   *   updates:        [{key, title, purchase_date}] 実際に書き換える作品
   *   matchedWorks:   明細にタイトルが一致した komiflo 作品数
   *   unmatchedTitles: 明細にあるが蔵書に無いタイトル (退会・削除済み等)
   *   undatedWorks:   明細になく、購入日も空のままの komiflo 作品数
   */
  function matchReceiptDates(works, pairs) {
    const map = buildReceiptDateMap(pairs);
    const updates = [];
    const matchedTitles = new Set();
    let matchedWorks = 0;
    let undatedWorks = 0;
    for (const w of works || []) {
      if (!w || w.source !== SOURCE) continue;
      const title = String(w.title || "").trim();
      const date = map.get(title);
      if (date) {
        matchedWorks += 1;
        matchedTitles.add(title);
        if (!w.purchase_date || date < w.purchase_date) {
          updates.push({ key: w.key, title: w.title, purchase_date: date });
        }
      } else if (!w.purchase_date) {
        undatedWorks += 1;
      }
    }
    const unmatchedTitles = [];
    for (const title of map.keys()) {
      if (!matchedTitles.has(title)) unmatchedTitles.push(title);
    }
    return { updates, matchedWorks, unmatchedTitles, undatedWorks };
  }

  return {
    SOURCE,
    stripSignedUrl,
    normaliseReceiptDate,
    buildReceiptDateMap,
    matchReceiptDates,
  };
});
