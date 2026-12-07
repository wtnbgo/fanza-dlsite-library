"use strict";
/*
 * 統合蔵書ライブラリ — FANZAブックス固有の純粋ロジック
 *
 * 本棚 (book.dmm.co.jp/shelf/) はクライアント側で描画されるため、
 * fetch した HTML には商品リンクが含まれず、実際にタブ遷移して
 * 描画済み DOM から読むしかない。コレクター (content/books.js) は
 * ページ遷移をまたいで継続するので、ここには DOM に依存しない
 * 純粋関数 (ページ番号・総件数の解釈、ページ処理後の継続/終了判定、
 * 行のマージ) だけを置く。
 * ブラウザでは self.__lcBooks、Node では module.exports として公開する。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcBooks = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  const SOURCE = "fanza_books";
  const PAGE_SIZE = 20; // 本棚は20件/ページ (総ページ数 = ceil(総件数 / 20))
  const MAX_PAGES = 200; // 暴走防止の絶対上限

  // URL の page パラメータを読む (1始まり。無ければ1)
  function parsePageParam(url) {
    try {
      const p = parseInt(new URL(url).searchParams.get("page") || "", 10);
      return Number.isFinite(p) && p >= 1 ? p : 1;
    } catch (e) {
      return 1;
    }
  }

  // 次ページの URL を組み立てる。ページネーション UI は href を持たない
  // JS 駆動のため、現在の URL の page パラメータを付け替える
  // (page 以外のクエリパラメータは保持する)。
  function buildPageUrl(url, page) {
    const u = new URL(url);
    u.searchParams.set("page", String(page));
    return u.href;
  }

  /*
   * 商品リンクの href から商品コードを取り出す (小文字化して返す)。
   * 該当しなければ null。
   * 実在するコードの形状は、英字+数字+英字+数字 (b915awnmg03127、
   * k568agotp04023、s152asikr00249 等) と、アンダースコア入りの
   * dmmmg_3790 形式で、いずれも数字を必ず含む。数字を含まない
   * セグメント (シリーズページへのリンクの "volumes" 等) は商品
   * コードではないため弾く。
   */
  const PRODUCT_PATH_RE = /\/product\/\d+\/([a-z0-9_]+)\//i;

  function productCodeFromHref(href) {
    const m = String(href || "").match(PRODUCT_PATH_RE);
    if (!m) return null;
    const code = m[1].toLowerCase();
    return /\d/.test(code) ? code : null;
  }

  // 「全X件」の総件数表示を読む (取れなければ null)
  function parseTotal(text) {
    const m = String(text || "").match(/全\s*([\d,]+)\s*件/);
    return m ? parseInt(m[1].replace(/,/g, ""), 10) : null;
  }

  // 総件数から想定される最終ページ (総件数不明なら null)
  function expectedPages(total) {
    if (typeof total !== "number" || !(total > 0)) return null;
    return Math.ceil(total / PAGE_SIZE);
  }

  /*
   * 1ページ処理した後の継続/終了判定。
   * state: { count, total (null可), currentPage, noGrowth }
   *   count: ここまでの累計件数
   *   noGrowth: 新規が増えなかった連続ページ数 (今回分を含む)
   * 戻り値: { done: true } | { done: false, nextPage }
   * 終了条件は fetch 方式だった頃と同じ:
   * - 累計が総件数に到達した
   * - 想定最終ページ (ceil(総件数/20)) を処理した
   * - 新規が増えないページが2回続いた (想定より早く増えなくなった
   *   場合は構造変化とみなす。総件数不明時はこれが主たる終了条件)
   * - 絶対上限ページに達した
   */
  function decideAfterPage(state) {
    const count = state.count || 0;
    const total = state.total != null ? state.total : null;
    const currentPage = state.currentPage || 1;
    const noGrowth = state.noGrowth || 0;
    if (total != null && count >= total) return { done: true };
    const exp = expectedPages(total);
    if (exp != null && currentPage >= exp) return { done: true };
    if (noGrowth >= 2) return { done: true };
    if (currentPage >= MAX_PAGES) return { done: true };
    return { done: false, nextPage: currentPage + 1 };
  }

  /*
   * 1ページ分に抽出した行を、蓄積済みの行 (work_id → 行) へマージし、
   * 新規に追加された件数を返す。既にある work_id は上書きしない
   * (先に現れたページの情報を優先する)。
   */
  function mergeRows(rows, pageRows) {
    let added = 0;
    for (const r of pageRows || []) {
      if (!r || !r.work_id) continue;
      if (!Object.prototype.hasOwnProperty.call(rows, r.work_id)) {
        rows[r.work_id] = r;
        added += 1;
      }
    }
    return added;
  }

  return {
    SOURCE,
    PAGE_SIZE,
    MAX_PAGES,
    parsePageParam,
    buildPageUrl,
    productCodeFromHref,
    parseTotal,
    expectedPages,
    decideAfterPage,
    mergeRows,
  };
});
