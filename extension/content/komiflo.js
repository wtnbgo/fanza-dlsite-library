"use strict";
/*
 * Komiflo ストア (store.komiflo.com) 収集
 *
 * 2つの役割を持つ:
 * 1. 購入一覧 (/item/list/mycontents) の目録収集。
 *    リスト表示 (?th=thlist) を ?page=0,1,... (0始まり) と実際に遷移して
 *    描画済み DOM から読む。1ページの件数は可変 (実測18件)。
 *    一覧には /item/{id} へのリンクが無く、タイトルもリンクではない。
 *    各作品は「今すぐ読む」ビューアリンク
 *    (https://komiflo.com/comics/{id}/1) で識別し、その近傍のテキストから
 *    タイトル (プレーンテキスト) と著者リンクを読む。
 *    終端は、ページネーションのリンクから分かる最終ページに到達した
 *    時点で判定する (範囲外の次ページへ遷移すると、空ページの描画待ち
 *    で長時間固まるため)。リンクから最終ページが分からない場合は
 *    保険として「新規の作品 ID が1つも増えないページに到達したこと」
 *    で判定する (サイト側に総件数表示は無く、範囲外の ?page= が
 *    先頭ページへ戻される場合でも既知 ID しか出ないため無限ループに
 *    ならない)。
 *    購入日はストアのどこにも表示されないため空欄で取り込む
 *    (購入日は購入明細コレクターが別途埋める)。
 * 2. 作品ページ (/item/{数値ID}) の詳細収集。
 *    詳細ページは SPA 描画 + bot 保護で fetch では読めないため、
 *    ユーザーが開いた描画済みページから読む訪問駆動型にしている。
 *    配信開始日・ページ数・出版社名・レーベル・種類・ファイル形式・
 *    ジャンルタグ・表紙 (og:image、署名クエリを落とす) を取り、
 *    拡張メタとして内蔵アプリへ適用する。
 */
(function () {
  const C = window.__lcCore;
  const K = window.__lcKomiflo;
  if (!C || !K) return;
  const SOURCE = "komiflo";
  const LIST_PATH = "/item/list/mycontents";
  const ITEM_RE = /^\/item\/(\d+)\/?$/;
  const ACTION_LABELS = new Set([
    "今すぐ読む",
    "ダウンロード",
    "レビューする",
    "シェア",
    "お気に入り",
    "♡",
  ]);

  function listUrl(page) {
    return (
      "https://store.komiflo.com" + LIST_PATH + "?th=thlist&page=" + page
    );
  }

  /*
   * ジョブ状態は拡張機能側ストレージ (chrome.storage.session) に置く。
   * ページ自身の sessionStorage には置かない (サイト側スクリプトから
   * ジョブを偽造されないようにするため)。再開にはサービスワーカー
   * 発行のジョブ ID の照合を通す。
   */
  async function loadJob() {
    const js = C.jobState();
    if (!js) return null;
    try {
      return await js.load(SOURCE);
    } catch (e) {
      return null;
    }
  }

  async function saveJob(job) {
    const js = C.jobState();
    if (!js) return;
    try {
      if (job) await js.save(SOURCE, job);
      else await js.clear(SOURCE);
    } catch (e) {
      /* 保存できない環境では継続不可 */
    }
  }

  /* ================= 目録収集 ================= */

  const VIEWER_SELECTOR = 'a[href^="https://komiflo.com/comics/"]';

  // 「今すぐ読む」ビューアリンク (作品 ID を含む) を文書順に集める。
  // 一覧ページには /item/{id} へのリンクが無いため、これが作品の印になる。
  function viewerAnchors() {
    const out = [];
    for (const a of document.querySelectorAll(VIEWER_SELECTOR)) {
      if (K.viewerWorkId(a.getAttribute("href"))) out.push(a);
    }
    return out;
  }

  // root の内側にある有効なビューアリンクの数を数える
  function viewerCountIn(root) {
    let n = 0;
    for (const a of root.querySelectorAll(VIEWER_SELECTOR)) {
      if (K.viewerWorkId(a.getAttribute("href"))) n += 1;
    }
    return n;
  }

  // SPA 描画が終わるまで待つ (ビューアリンクが出るか、空表示が出るまで)。
  // 一覧には件数表示が無いため、「○件」の文言では判定しない。
  async function waitForListRender() {
    for (let waited = 0; waited < 20000; waited += 400) {
      C.checkCancelled();
      if (viewerAnchors().length > 0) return true;
      const text = (document.body && document.body.textContent) || "";
      if (/購入した(作品|コンテンツ)がありません|表示する(作品|コンテンツ)がありません/.test(text)) {
        return false;
      }
      await C.sleep(400);
    }
    return viewerAnchors().length > 0;
  }

  function cleanText(el) {
    return el ? (el.textContent || "").replace(/\s+/g, " ").trim() : "";
  }

  /*
   * アイテムのコンテナを探す: ビューアリンクから祖先を辿り、著者リンク
   * (artists=) を含み、かつビューアリンクがちょうど1つだけの階層を
   * その作品の領域とする。上位の共通ラッパ (複数作品を含む) には
   * 到達しないよう、ビューアリンクが2つ以上になった時点で諦める。
   */
  function findItemContainer(anchor) {
    let el = anchor.parentElement;
    for (let depth = 0; el && depth < 12; depth += 1, el = el.parentElement) {
      if (viewerCountIn(el) !== 1) return null;
      if (el.querySelector('a[href*="artists="]')) return el;
    }
    return null;
  }

  /*
   * フォールバック: コンテナが見つからない場合、文書順でこのビューア
   * リンクから次のビューアリンクまでの要素列をこの作品の領域とする
   * (次のリンクを含む要素に当たったら、そこは次の作品の側なので打ち切る)。
   */
  function segmentElements(anchor, nextAnchor) {
    const out = [];
    if (!document.body) return out;
    const walker = document.createTreeWalker(
      document.body, NodeFilter.SHOW_ELEMENT
    );
    let started = false;
    let node;
    while ((node = walker.nextNode())) {
      if (node === anchor) {
        started = true;
        continue;
      }
      if (!started) continue;
      if (nextAnchor && (node === nextAnchor || node.contains(nextAnchor))) {
        break;
      }
      out.push(node);
    }
    return out;
  }

  /*
   * 領域内のテキスト断片を集める。リーフ要素のテキストと、要素直下の
   * テキストノード (タイトル文字列がバッジ等の子要素と同居する場合) を
   * 対象とし、重複は呼び出し側 (pickTitle) で除く。
   */
  function textChunksOf(elements) {
    const chunks = [];
    const pushText = (s) => {
      const t = (s || "").replace(/\s+/g, " ").trim();
      if (t) chunks.push(t);
    };
    const visit = (el) => {
      if (el.children.length === 0) pushText(el.textContent);
      for (const node of el.childNodes) {
        if (node.nodeType === 3) pushText(node.textContent);
      }
    };
    for (const el of elements) {
      visit(el);
      for (const sub of el.querySelectorAll("*")) visit(sub);
    }
    return chunks;
  }

  // 領域内から表紙を拾う (無ければ空。一覧では取れないことが多く、
  // その場合は作品ページの詳細収集が og:image で埋める)
  function coverIn(elements) {
    for (const el of elements) {
      const imgs = el.querySelectorAll ? [el, ...el.querySelectorAll("img")] : [el];
      for (const img of imgs) {
        if (!img.getAttribute) continue;
        const src = img.getAttribute("data-src") || img.getAttribute("src") || "";
        if (src) {
          try {
            const u = K.stripSignedUrl(new URL(src, location.href).href);
            if (u) return u;
          } catch (e) {
            /* 取れなければ次へ */
          }
        }
      }
      const styled = [el, ...(el.querySelectorAll ? el.querySelectorAll("[style]") : [])];
      for (const s of styled) {
        const m = /url\(["']?([^"')]+)["']?\)/.exec(s.getAttribute("style") || "");
        if (m) {
          try {
            const u = K.stripSignedUrl(new URL(m[1], location.href).href);
            if (u) return u;
          } catch (e) {
            /* 取れなければ次へ */
          }
        }
      }
    }
    return "";
  }

  // 1作品分を rows へマージする
  function extractItem(rows, anchor, nextAnchor) {
    const workId = K.viewerWorkId(anchor.getAttribute("href"));
    if (!workId) return;
    const container = findItemContainer(anchor);
    const scope = container ? [container] : segmentElements(anchor, nextAnchor);

    let creator = "";
    for (const el of scope) {
      const link =
        el.matches && el.matches('a[href*="artists="]')
          ? el
          : el.querySelector
            ? el.querySelector('a[href*="artists="]')
            : null;
      if (link) {
        creator = cleanText(link);
        if (creator) break;
      }
    }
    const title = K.pickTitle(textChunksOf(scope), [...ACTION_LABELS, creator]);

    const rec = rows[workId] || {
      source: SOURCE,
      work_id: workId,
      title: "",
      creator: "",
      category: "book",
      purchase_date: "", // ストアには表示が無い (購入明細で後から埋める)
      cover_url: "",
      detail_url: K.detailUrlFor(workId),
    };
    if (!rec.title && title) rec.title = title;
    if (!rec.creator && creator) rec.creator = creator;
    if (!rec.cover_url) {
      const cover = coverIn(scope);
      if (cover) rec.cover_url = cover;
    }
    rows[workId] = rec;
  }

  // 1ページ分を rows へマージし、このページで見えた ID を文書順に返す
  function extractListPage(rows) {
    const anchors = viewerAnchors();
    const ids = [];
    anchors.forEach((a, i) => {
      const workId = K.viewerWorkId(a.getAttribute("href"));
      if (workId) ids.push(workId);
      extractItem(rows, a, anchors[i + 1] || null);
    });
    return ids;
  }

  let advancingCatalog = false;

  async function advanceCatalog() {
    if (advancingCatalog) return;
    advancingCatalog = true;
    const job = await loadJob();
    if (!job) {
      advancingCatalog = false;
      return;
    }
    // 再開は、ワーカーの登録簿でジョブが有効な場合だけ
    if (!(await C.checkJob(SOURCE, job.jobId))) {
      await saveJob(null);
      advancingCatalog = false;
      return;
    }
    C.state.jobId = job.jobId;
    C.createOverlay("統合蔵書コレクター: Komiflo");
    try {
      C.checkStopConditions(document, location.href);
      const params = new URL(location.href).searchParams;
      if (params.get("th") !== "thlist") {
        // リスト表示でないとタイトル・著者がテキストで出ないため切り替える
        C.updateOverlay("リスト表示に切り替えます…");
        await C.pace(500);
        location.href = listUrl(job.page || 0);
        return;
      }
      const currentPage = parseInt(params.get("page") || "0", 10) || 0;
      if (currentPage < (job.page || 0)) {
        // 期待より前のページに戻された = 範囲外のページ指定で先頭へ
        // リダイレクトされたものとみなし、ここまでを全件として終端する
        return finishCatalog(job);
      }
      if (currentPage !== (job.page || 0)) {
        location.href = listUrl(job.page || 0);
        return;
      }
      C.updateOverlay("購入一覧 " + (currentPage + 1) + "ページ目を描画待ち…");
      const hasItems = await waitForListRender();
      const rows = job.rows || {};
      const knownIds = Object.keys(rows);
      const pageIds = hasItems ? extractListPage(rows) : [];
      job.rows = rows;
      const fresh = K.newIdsAmong(knownIds, pageIds);
      if (fresh.length === 0) {
        // 新規の作品が1つも増えないページ = 終端 (ページネーションから
        // 最終ページが分からない場合の保険。空ページでも、先頭へ
        // 戻された場合でも成立する)
        return finishCatalog(job);
      }
      C.updateOverlay(
        "購入一覧 " + (currentPage + 1) + "ページ目: " + pageIds.length +
        "件 (累計 " + Object.keys(rows).length + "件)"
      );
      // ページネーションのリンクから最終ページが分かる場合は、範囲外の
      // 次ページへ遷移して描画待ちで固まらずに、ここで終端する
      // (リンクが無い場合は従来どおり、新規 ID が増えないページで判定)
      const pageHrefs = [];
      for (const a of document.querySelectorAll("a[href]")) {
        pageHrefs.push(a.getAttribute("href"));
      }
      const lastPage = K.maxListPage(pageHrefs);
      if (lastPage !== null && currentPage >= lastPage) {
        return finishCatalog(job);
      }
      job.page = currentPage + 1;
      await saveJob(job);
      if (job.page > 200) return finishCatalog(job); // 安全上限
      await C.pace(600);
      location.href = listUrl(job.page);
    } catch (e) {
      await saveJob(null);
      advancingCatalog = false;
      let summary;
      if (e instanceof C.CancelError) {
        summary = "キャンセルされました。CSV はダウンロードしていません。";
      } else if (e instanceof C.StopError) {
        summary = "停止条件に遭遇したため中止しました: " + e.reason;
      } else {
        summary = "エラーで中止しました: " + (e && e.message ? e.message : String(e));
      }
      C.finishOverlay(summary, true);
      C.saveResult({ source: SOURCE, ok: false, summary, finishedAt: new Date().toLocaleString("ja-JP") });
    }
  }

  async function finishCatalog(job) {
    // 保存済みオブジェクトをそのまま転送せず、正規の列だけに作り直す
    const list = C.rebuildRows(Object.values(job.rows || {}), SOURCE);
    await saveJob(null);
    advancingCatalog = false;
    if (list.length === 0) {
      const summary = "作品が1件も取れませんでした。購入一覧が表示されているか確認してください。";
      C.finishOverlay(summary, true);
      C.saveResult({ source: SOURCE, ok: false, summary, finishedAt: new Date().toLocaleString("ja-JP") });
      return;
    }
    const noTitle = list.filter((r) => !r.title).length;
    C.downloadCsv(SOURCE, list);
    const imp = await C.importRows(list);
    const summary =
      "完了: Komiflo " + list.length + "件を CSV に保存しました" +
      (noTitle ? " (うちタイトル未取得 " + noTitle + "件)" : "") +
      "。サイト側に総件数表示が無いため、新規の作品が増えなくなる" +
      "ページまでの全ページ分を全件として扱っています。" +
      "購入日はストアに表示が無いため空欄です" +
      " (購入明細コレクターで後から埋められます)。" +
      C.importSummary(imp);
    C.finishOverlay(summary, false);
    C.saveResult({ source: SOURCE, ok: true, summary, finishedAt: new Date().toLocaleString("ja-JP") });
  }

  /* ================= 作品ページの詳細収集 ================= */

  // ラベル文字列と完全一致する要素を探し、その値を返す。
  // dt/dd・th/td の兄弟、「ラベル: 値」形式の親要素、の順に探す。
  function labelValue(label) {
    const candidates = [];
    for (const el of document.querySelectorAll("dt, th, span, div, p, li, td")) {
      if ((el.textContent || "").replace(/\s+/g, " ").trim() !== label) continue;
      candidates.push(el);
    }
    // 子要素の無い (リーフな) 要素を優先する
    candidates.sort((a, b) => a.children.length - b.children.length);
    for (const el of candidates) {
      const sib = el.nextElementSibling;
      if (sib) {
        const v = cleanText(sib);
        if (v && v !== label) return v;
      }
      const parent = el.parentElement;
      if (parent) {
        const t = cleanText(parent);
        if (t.startsWith(label)) {
          const rest = t.slice(label.length).replace(/^[:：\s]+/, "").trim();
          if (rest && rest !== t) return rest;
        }
        const psib = parent.nextElementSibling;
        if (psib) {
          const v = cleanText(psib);
          if (v && v !== label) return v;
        }
      }
    }
    return "";
  }

  function readTags() {
    const tags = [];
    for (const a of document.querySelectorAll('a[href*="tags="]')) {
      const name = cleanText(a).replace(/\s*\d+\s*$/, "").trim();
      if (name && !tags.includes(name)) tags.push(name);
    }
    return tags;
  }

  // 「+N more」の折りたたみがあれば開いてタグを読み直す
  async function expandTags() {
    for (const el of document.querySelectorAll("a, button, span, div")) {
      if (el.children.length === 0 && /^\+\s*\d+\s*more/i.test(cleanText(el))) {
        el.click();
        await C.sleep(900);
        return;
      }
    }
  }

  async function waitForItemRender() {
    for (let waited = 0; waited < 20000; waited += 400) {
      C.checkCancelled();
      if (document.querySelector('meta[property="og:image"]')) return true;
      if (labelValue("配信開始日")) return true;
      await C.sleep(400);
    }
    return false;
  }

  async function collectItem() {
    C.checkStopConditions(document, location.href);
    const m = location.pathname.match(ITEM_RE);
    if (!m) throw new C.StopError("作品ページではありません: " + location.href);
    const workId = m[1];

    C.reportProgress(SOURCE, "作品ページの描画を待っています…");
    const rendered = await waitForItemRender();
    if (!rendered) {
      throw new C.StopError("作品情報が描画されませんでした。ページが完全に表示されてから再実行してください。");
    }
    await expandTags();

    const og = document.querySelector('meta[property="og:image"]');
    const cover = og ? K.stripSignedUrl(og.getAttribute("content") || "") : null;

    const extra = {};
    for (const label of ["ページ数", "出版社名", "レーベル", "種類", "ファイル形式"]) {
      const v = labelValue(label);
      if (v) extra[label] = v;
    }
    const entry = {
      source: SOURCE,
      work_id: workId,
      release_date: C.normaliseDate(labelValue("配信開始日")) || null,
      extra,
      meta_tags: readTags(),
    };
    if (cover) entry.cover_url = cover;

    if (!entry.release_date && !entry.meta_tags.length && !Object.keys(extra).length && !cover) {
      throw new C.StopError("項目を1つも抽出できませんでした。ページ構造が変わっている可能性があります。");
    }
    const resp = await C.applyEnrichment([entry], "Komiflo 作品ページから詳細収集");
    if (!resp) {
      throw new C.StopError("内蔵アプリへの適用ができませんでした。拡張機能を再読み込みしてから再実行してください。");
    }
    if (!resp.applied) {
      return (
        "この作品は内蔵アプリの蔵書にまだ無いため、詳細を適用できませんでした。" +
        "先に購入一覧 (mycontents) の目録収集を実行してください。"
      );
    }
    return (
      "完了: Komiflo 作品 " + workId + " の詳細を取り込みました" +
      " (発売日 " + (entry.release_date || "なし") +
      " / ページ数 " + (extra["ページ数"] || "なし") +
      " / タグ " + entry.meta_tags.length + "件" +
      (cover ? " / 表紙あり" : "") + ")。"
    );
  }

  /* ================= 登録 ================= */

  if (location.pathname.startsWith(LIST_PATH)) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== "LC_START" || msg.source !== SOURCE) return;
      // ワーカー発行のジョブ ID を伴わない開始は受け付けない
      if (!msg.jobId || typeof msg.jobId !== "string") return;
      (async () => {
        const existing = await loadJob();
        if (existing && existing.jobId === msg.jobId) return; // 実行中 (再送)
        C.state.jobId = msg.jobId;
        const params = new URL(location.href).searchParams;
        const startPage = parseInt(params.get("page") || "0", 10) || 0;
        await saveJob({ jobId: msg.jobId, page: startPage, rows: {} });
        advanceCatalog();
      })();
    });
    // ページ遷移で再読み込みされた場合、ジョブがあれば継続する
    (async () => {
      if (!(await loadJob())) return;
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => advanceCatalog());
      } else {
        advanceCatalog();
      }
    })();
  } else if (ITEM_RE.test(location.pathname)) {
    C.listenForStart("komiflo_item", "Komiflo 作品詳細", collectItem);
  }
})();
