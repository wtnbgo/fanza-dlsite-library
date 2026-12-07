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
 * ここには DOM に依存しない純粋関数 (署名付き URL の処理、一覧の
 * カード特定とレビューリンクからのストア作品 ID 抽出・タイトル選択・
 * 終端判定・ページネーション、作品情報ラベルの正規化、
 * 日付正規化、明細タイトル→日付の突き合わせ、作品詳細ジョブの
 * 結果集計とウォッチドッグ判断) だけを置く。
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

  /*
   * Komiflo には ID が2体系ある:
   * - ストア作品 ID: 作品ページ /item/{数値ID} の ID。蔵書の work_id は
   *   こちらを使う。一覧ページに作品ページそのものへのリンクは無いが、
   *   各カードにはレビューページへのリンク (/item/{数値ID}/review) が
   *   あり、そこからストア作品 ID が取れる (共有コントロールの URL にも
   *   作品ページ URL が埋め込まれている)。
   * - ビューア ID: 「今すぐ読む」リンク (komiflo.com/comics/{数値ID}/...)
   *   の ID。ストア作品 ID とは別体系で、同じ作品でも値が違う
   *   (例: ストア作品 ID 1995 の作品のビューア ID は 33056)。
   *   こちらを work_id に使うと detail_url が別作品 (または存在しない
   *   作品) を指してしまうため、絶対に work_id として使わない。
   *   ビューアリンクは一覧でカードを特定する目印としてだけ使う。
   * ビューアリンクの href からビューア ID を取り出す (該当しなければ
   * null)。カードの特定・件数判定専用で、work_id には使わない。
   */
  const VIEWER_HREF_RE = /^https:\/\/komiflo\.com\/comics\/(\d+)(?:[/?#]|$)/;

  function viewerWorkId(href) {
    if (!href) return null;
    const m = String(href).match(VIEWER_HREF_RE);
    return m ? m[1] : null;
  }

  /*
   * レビューリンクの href (/item/{数値ID}/review、相対でも絶対でも可)
   * からストア作品 ID を取り出す (該当しなければ null)。
   * これが蔵書の work_id になる ID。
   */
  const REVIEW_HREF_RE =
    /^(?:https:\/\/store\.komiflo\.com)?\/item\/(\d+)\/review(?:[/?#]|$)/;

  function storeItemIdFromReviewHref(href) {
    if (!href) return null;
    const m = String(href).match(REVIEW_HREF_RE);
    return m ? m[1] : null;
  }

  // 検証済みの数値 ID (ストア作品 ID) から作品ページ URL を組み立てる
  // (数値でなければ null)
  function detailUrlFor(workId) {
    const id = String(workId == null ? "" : workId);
    return /^\d+$/.test(id) ? "https://store.komiflo.com/item/" + id : null;
  }

  /*
   * 作品情報セクションのラベル要素のテキストを正規化する。
   * 実ページではラベル要素のテキストが「配信開始日：」のように末尾の
   * 全角コロン付きで描画され、値は兄弟要素に別にある (2026-12-07
   * 実地)。空白を畳んで前後を切り、末尾のコロン (全角・半角) を
   * 落とすことで、素のラベル文字列と完全一致で比べられるようにする。
   * 正規化は末尾コロンの除去のみで、ラベルで始まるだけの長い文字列
   * (「配信開始日：2026/05/08」など) はラベルとは一致しない。
   */
  function normaliseLabelText(text) {
    return String(text == null ? "" : text)
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[:：]\s*$/, "")
      .trim();
  }

  /*
   * 一覧のアイテム領域から集めたテキスト断片のうち、最もタイトルらしい
   * ものを選ぶ。除外リスト (操作ラベルや著者名など) と空文字列を除き、
   * 残りの中で最も長いものを採用する (同点は先勝ち)。無ければ ""。
   */
  function pickTitle(chunks, excluded) {
    const ex = new Set();
    for (const e of excluded || []) {
      const t = String(e == null ? "" : e).replace(/\s+/g, " ").trim();
      if (t) ex.add(t);
    }
    const seen = new Set();
    let best = "";
    for (const c of chunks || []) {
      const t = String(c == null ? "" : c).replace(/\s+/g, " ").trim();
      if (!t || ex.has(t) || seen.has(t)) continue;
      seen.add(t);
      if (t.length > best.length) best = t;
    }
    return best;
  }

  /*
   * 1ページで見えた ID のうち、既存の rows に無い (新規の) ID を返す。
   * 目録収集の終端判定は「新規 ID が 0 件のページに到達したこと」で行う。
   * 範囲外の ?page= が先頭ページへリダイレクトされる場合も、既知 ID
   * しか出てこないため新規 0 件となり、無限ループにならない。
   */
  function newIdsAmong(existingIds, pageIds) {
    const existing = new Set(existingIds || []);
    const seen = new Set();
    const out = [];
    for (const id of pageIds || []) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (!existing.has(id)) out.push(id);
    }
    return out;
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
   * 明細ページのテキストから注文日を取り出し、normaliseReceiptDate と
   * 同じ「YYYY-MM-DD」へ正規化する。明細モーダルの注文日は
   * 「2026 年 12 月 6 日」の和文形式 (年月日の前後に空白) が主で、
   * YYYY/MM/DD のスラッシュ形式が予備。どちらも無ければ ""。
   * 注文一覧の「12 / 6」のような年なし表記は、年が分からないため
   * 日付として扱わない。
   */
  const RECEIPT_DATE_JP_RE = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/;
  const RECEIPT_DATE_SLASH_RE = /(\d{4})\/(\d{1,2})\/(\d{1,2})/;

  function extractReceiptDate(text) {
    if (!text) return "";
    const m =
      String(text).match(RECEIPT_DATE_JP_RE) ||
      String(text).match(RECEIPT_DATE_SLASH_RE);
    if (!m) return "";
    const mm = String(m[2]).padStart(2, "0");
    const dd = String(m[3]).padStart(2, "0");
    return m[1] + "-" + mm + "-" + dd;
  }

  /*
   * テキストに完全な日付 (和文形式またはスラッシュ形式) が含まれるか。
   * 明細モーダルのタイトル抽出で、日付の行をタイトルと誤認しないために使う。
   */
  function containsReceiptDate(text) {
    if (!text) return false;
    const s = String(text);
    return RECEIPT_DATE_JP_RE.test(s) || RECEIPT_DATE_SLASH_RE.test(s);
  }

  /*
   * テキストに日付らしい文字列が含まれるか。完全な日付に加え、注文一覧の
   * 「12 / 6」(月 / 日のみ、年は区切り行にしか出ない) も対象とする。
   * 注文行 (明細ボタンと日付が並ぶ階層) の判定専用で、年の無い表記を
   * 日付として取り出す用途には使わない。
   */
  const MONTH_DAY_RE = /\d{1,2}\s*\/\s*\d{1,2}/;

  function containsDateish(text) {
    if (!text) return false;
    return containsReceiptDate(text) || MONTH_DAY_RE.test(String(text));
  }

  /*
   * 明細モーダルのテキスト行が「作品タイトルではない (ノイズ)」かを判定する。
   * モーダルには見出し・宛名・日付・列見出し・合計系の行・金額・数量が
   * タイトルと混ざって並ぶため、タイトル抽出ではこれらを除外する。
   * 対象: 見出し「領収書」、宛名の「様」、発行日 / 購入日を含む行、
   * 列見出し (商品名 / 数量 / 金額)、合計系ラベル (合計金額 / 小計 /
   * 合計 / ポイント使用 / ポイント利用 / クーポン / 消費税 / 支払額)、
   * 円で終わる金額行、数字だけの行 (数量など)、日付らしい行、空行。
   */
  const RECEIPT_NOISE_RE =
    /(発行日|購入日|商品名|数量|金額|合計金額|小計|合計|ポイント使用|ポイント利用|クーポン|消費税|支払額)/;

  function isReceiptNoiseLine(text) {
    const t = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    if (!t) return true;
    if (t === "領収書" || t === "様") return true;
    if (containsReceiptDate(t)) return true;
    if (/^[\d,]+$/.test(t)) return true;
    if (/円$/.test(t)) return true;
    return RECEIPT_NOISE_RE.test(t);
  }

  /*
   * 購入一覧のページネーション (mycontents への page= つきリンク) から
   * 最終ページの番号 (0始まり) を求める。該当リンクが1つも無ければ null
   * (呼び出し側は従来の終端判定に委ねる)。
   */
  function maxListPage(hrefs) {
    let max = null;
    for (const href of hrefs || []) {
      if (!href) continue;
      let url;
      try {
        url = new URL(String(href), "https://store.komiflo.com");
      } catch (e) {
        continue;
      }
      if (url.hostname !== "store.komiflo.com") continue;
      if (url.pathname !== "/item/list/mycontents") continue;
      const p = url.searchParams.get("page");
      if (p === null || !/^\d+$/.test(p)) continue;
      const n = parseInt(p, 10);
      if (max === null || n > max) max = n;
    }
    return max;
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

  /*
   * 作品詳細ジョブの結果集計。pending (対象作品の順序つきリスト) と
   * results (work_id → {ok, reason}) から、完了通知用の結果リストと
   * 成功/失敗件数を作る。結果が記録されていない作品 (一覧の全ページを
   * 探しても見つからなかった作品) は「購入一覧で見つかりませんでした」
   * の失敗として数える。コレクター (結果リストの生成) とワーカー
   * (件数の再集計) の両方が同じ規則で数えるためにここへ置く。
   */
  function summariseTourResults(pending, results) {
    const list = [];
    let okCount = 0;
    for (const item of pending || []) {
      const id = String((item && item.work_id) || "");
      if (!id) continue;
      const r = results ? results[id] : null;
      if (r && r.ok) {
        okCount += 1;
        list.push({ work_id: id, ok: true, reason: "" });
      } else {
        list.push({
          work_id: id,
          ok: false,
          reason: (r && r.reason) || "購入一覧で見つかりませんでした",
        });
      }
    }
    return { list, okCount, failCount: list.length - okCount };
  }

  /*
   * 作品詳細ジョブのワーカー側ウォッチドッグの判断 (純粋関数)。
   * ワーカーは収集タブと、ステップの前進時刻 (lastBeatAt。順次遷移
   * 方式ではステップ開始時刻を渡す) を定期的に確認し、次のいずれ
   * かを返す:
   * - "recover-error": タブがサイトのエラーページ (/error/...) に
   *   一定時間留まっている。ページ側の復帰処理が動いていない
   *   (スクリプトがエラーページで動かない、アラートで止まっている等)
   *   ため、ワーカーがその作品を失敗として次へ進める
   * - "recreate": 前進時刻から一定時間進んでいない (アラートで
   *   ページ側 JS が止まっている、スクリプトが死んでいる等)。
   *   タブを閉じて新しいタブで残りの作品から再開する
   * - "giveup": タブの再作成が上限に達した。それ以上の復旧はせず、
   *   ここまでの部分結果でジョブを終える
   * - "none": 様子見を続ける
   * 入力: { now, lastBeatAt, onErrorPage, errorSince, recreations,
   *         maxRecreations, errorUrlMs, stallMs } (時刻は epoch ms、
   * errorSince はエラーページ滞留の起点、無ければ 0)。
   * エラーページ復帰を停滞判定より優先する (エラーページでは
   * ページ側の前進も止まるため、先に失敗として処理する方が早い)。
   */
  function tourWatchdogAction(opts) {
    const o = opts || {};
    const now = typeof o.now === "number" ? o.now : 0;
    const errorUrlMs = o.errorUrlMs > 0 ? o.errorUrlMs : 10000;
    const stallMs = o.stallMs > 0 ? o.stallMs : 120000;
    const maxRecreations = o.maxRecreations >= 0 ? o.maxRecreations : 2;
    if (o.onErrorPage && o.errorSince && now - o.errorSince > errorUrlMs) {
      return "recover-error";
    }
    const lastBeatAt = typeof o.lastBeatAt === "number" ? o.lastBeatAt : 0;
    if (now - lastBeatAt > stallMs) {
      return (o.recreations || 0) >= maxRecreations ? "giveup" : "recreate";
    }
    return "none";
  }

  return {
    SOURCE,
    stripSignedUrl,
    viewerWorkId,
    storeItemIdFromReviewHref,
    detailUrlFor,
    normaliseLabelText,
    pickTitle,
    newIdsAmong,
    maxListPage,
    summariseTourResults,
    tourWatchdogAction,
    normaliseReceiptDate,
    extractReceiptDate,
    containsReceiptDate,
    containsDateish,
    isReceiptNoiseLine,
    buildReceiptDateMap,
    matchReceiptDates,
  };
});
