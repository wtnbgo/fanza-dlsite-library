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

  /*
   * レビュー作成リンク /review/add/{code}/ から商品コードを取り出す
   * (小文字化して返す)。所蔵マーカーの一種で、本棚の所蔵カードに
   * だけ現れる。該当しなければ null。
   */
  const REVIEW_PATH_RE = /\/review\/add\/([a-z0-9_]+)\//i;

  function reviewCodeFromHref(href) {
    const m = String(href || "").match(REVIEW_PATH_RE);
    return m ? m[1].toLowerCase() : null;
  }

  /*
   * 商品一覧とページ内の全リンクから、所蔵作品のコードを決める
   * 純粋関数。
   *
   * v1.4.3 までは「商品リンクと所蔵マーカーが同じカード要素内に
   * ある」前提で商品リンクから祖先を遡っていたが、実ページでは
   * その前提が成り立たず0件になった。そのため商品とマーカーを
   * 分離して集め、コードの突き合わせだけで所蔵を判定する。
   * products: [{ code, ... }] の配列 (code は productCodeFromHref で
   *   正規化済みのもの。重複があってもよい)
   * hrefs: ページ内の全アンカーの href 文字列の配列
   * 所蔵マーカーは次の2種:
   * - レビュー作成リンク /review/add/{code}/
   * - #tab3 付き商品リンク (断片を除いてから商品コードを解釈し、
   *   商品一覧にあるコードと一致するものだけをマーカーとして数える)
   * 戻り値: { ownedCodes, reviewCodes, tab3Codes, counts, fallback }
   *   ownedCodes は products の出現順で、重複は除く。
   *   counts: { distinctCodes, reviewMarkers, tab3Markers, ownedCodes,
   *             fallback }
   *   fallback は「商品はあるのに所蔵が1件も決まらなかった」場合に
   *   true になる。counts の中とトップレベルの両方に返す (呼び出し
   *   側はトップレベルの pairing.fallback を見ること。以前は counts
   *   の中だけにあり、呼び出し側がトップレベルを見て常に undefined
   *   になり、フォールバックが発動しない不具合があった)。
   *   呼び出し側は fallback のとき従来方式 (商品を全件採用) に
   *   倒して取りこぼしを防ぐ。
   *   なお実ページでは href のマーカー自体が存在しないことが実地で
   *   分かったため (下記 hasOwnedCardText のコメント参照)、
   *   コレクターの所蔵判定は v1.4.7 以降テキストマーカー方式に
   *   移行した。この関数は href ベースの突き合わせとして残す。
   */
  function pairOwnedWorks(products, hrefs) {
    const list = products || [];
    const productCodes = new Set();
    for (const p of list) {
      if (p && p.code) productCodes.add(p.code);
    }
    const reviewCodes = new Set();
    const tab3Codes = new Set();
    let reviewMarkers = 0;
    let tab3Markers = 0;
    for (const href of hrefs || []) {
      const h = String(href || "");
      const rc = reviewCodeFromHref(h);
      if (rc) {
        reviewMarkers += 1;
        reviewCodes.add(rc);
        continue;
      }
      if (h.includes("#tab3")) {
        const code = productCodeFromHref(h.split("#")[0]);
        if (code && productCodes.has(code)) {
          tab3Markers += 1;
          tab3Codes.add(code);
        }
      }
    }
    const ownedCodes = [];
    for (const p of list) {
      if (!p || !p.code) continue;
      if (ownedCodes.includes(p.code)) continue;
      if (reviewCodes.has(p.code) || tab3Codes.has(p.code)) {
        ownedCodes.push(p.code);
      }
    }
    const fallback = ownedCodes.length === 0 && productCodes.size > 0;
    return {
      ownedCodes,
      reviewCodes: Array.from(reviewCodes),
      tab3Codes: Array.from(tab3Codes),
      fallback,
      counts: {
        distinctCodes: productCodes.size,
        reviewMarkers,
        tab3Markers,
        ownedCodes: ownedCodes.length,
        fallback,
      },
    };
  }

  /*
   * カード内のリーフテキスト列に、所蔵カードの目印の文言があるかを
   * 判定する純粋関数。
   *
   * 実ページの所蔵カードには「購入済み最新巻のレビューを書く」
   * 「単行本一覧」という表示があるが、どちらも href を持たない
   * JS 駆動のクリック可能要素で、リンクとしては現れない (この
   * サイトのページネーションと同じパターン)。2026-12-07 の実地
   * 診断 (v1.4.4) では商品リンク54件・コード26種に対し
   * /review/add/ リンク 0件・#tab3 リンク 0件だった。そのため
   * 所蔵カードの特定は href ではなく表示テキストで行う。
   * entries: [{ text, isLink }] の配列 (文字列だけの配列でもよい)。
   * 「最近チェックした作品」カルーセルのタイルにはどちらの文言も
   * 無いため false になる。
   */
  function hasOwnedCardText(entries) {
    for (const entry of entries || []) {
      const isObj = entry != null && typeof entry === "object";
      const text = normaliseLeafText(isObj ? entry.text : entry);
      if (!text) continue;
      if (text === "単行本一覧" || text.includes("レビューを書く")) return true;
    }
    return false;
  }

  /*
   * カード内のリーフテキスト列 (文書順) から著者名を取り出す純粋関数。
   *
   * 本棚カードの著者はリンクではなくプレーンテキストで出るため、
   * クラス名やリンク先では拾えない。実地で確認したカード内の並びは
   * 「タイトル → (バッジ) → 著者 → ジャンル → レビューを書くリンク →
   * 単行本一覧リンク」で、著者はタイトルの後に来る最初の素のテキスト。
   * entries: [{ text, isLink }] の配列 (文字列だけの配列でもよい。
   * その場合はリンクでないテキストとして扱う)。title はカードの
   * タイトル (img alt) で、タイトル自身の要素を読み飛ばすために使う。
   *
   * 読み飛ばすもの:
   * - タイトルと完全一致するテキスト
   * - バッジ・状態表示と著者なしプレースホルダ (下記 CREATOR_SKIP_TEXTS。
   *   セットは最小限に保ち、増やすときは実地の表示で裏を取ること)
   * - リンクのテキスト (isLink のもの、および既知のリンク文言
   *   「購入済み最新巻のレビューを書く」「単行本一覧」)
   * 最初に残ったテキストが著者候補。ただしそれがジャンル行らしい
   * (カテゴリ語 マンガ / 単行本 / 小説 を含む。実例「アダルトマンガ
   * 単行本」) 場合は、著者の要素が無いか並びが想定と違うという
   * ことなので、後続を推測で拾わず "" を返す。
   */
  /*
   * 著者の位置に出る、著者ではない文言。
   * - 「完結」: バッジ (実地確認済み)
   * - 「販売終了」: 販売終了の作品では著者の位置にこの状態表示が出る
   *   (2026-12-07 ユーザー実地報告)。状態表示を著者と誤認しないよう
   *   読み飛ばす。後ろに本物の著者が続く場合はそちらを拾い、ジャンル行
   *   が続く場合は著者なしとして "" になる
   * - 「未購入続刊あり」: 未購入の続刊がある作品でも著者の位置にこの
   *   状態表示が出る (2026-12-07 ユーザー実地報告)。扱いは「販売終了」
   *   と同じ
   * - "----": 著者表示が無い作品のプレースホルダ (照合済みの正本
   *   データで確認。例: b182asnw00207)
   */
  const CREATOR_SKIP_TEXTS = new Set(["完結", "販売終了", "未購入続刊あり", "----"]);
  const CREATOR_GENRE_RE = /マンガ|単行本|小説/;

  function normaliseLeafText(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function creatorFromLeafTexts(entries, title) {
    const titleText = normaliseLeafText(title);
    for (const entry of entries || []) {
      const isObj = entry != null && typeof entry === "object";
      const text = normaliseLeafText(isObj ? entry.text : entry);
      if (!text) continue;
      if (titleText && text === titleText) continue;
      if (CREATOR_SKIP_TEXTS.has(text)) continue;
      if (isObj && entry.isLink) continue;
      if (text === "単行本一覧" || text.includes("レビューを書く")) continue;
      if (CREATOR_GENRE_RE.test(text)) return "";
      return text;
    }
    return "";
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
    reviewCodeFromHref,
    pairOwnedWorks,
    hasOwnedCardText,
    creatorFromLeafTexts,
    parseTotal,
    expectedPages,
    decideAfterPage,
    mergeRows,
  };
});
