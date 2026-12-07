"use strict";
/*
 * Komiflo ストア (store.komiflo.com) 収集
 *
 * 2つの役割を持つ:
 * 1. 購入一覧 (/item/list/mycontents) の目録収集。
 *    リスト表示 (?th=thlist) を ?page=0,1,... (0始まり) と実際に遷移して
 *    描画済み DOM から読む。1ページの件数は可変 (実測18件)。
 *    一覧には作品ページ (/item/{id}) そのものへのリンクが無く、
 *    タイトルもリンクではない。カードの特定には「今すぐ読む」
 *    ビューアリンク (https://komiflo.com/comics/{id}/...) を使うが、
 *    その ID はビューア側の別体系なので work_id には使わない。
 *    work_id は同じカード内にあるレビューリンク
 *    (/item/{ストア作品ID}/review) から取る。タイトル
 *    (プレーンテキスト) と著者リンクはカード近傍のテキストから読む。
 *    終端は、ページネーションのリンクから分かる最終ページに到達した
 *    時点で判定する (範囲外の次ページへ遷移すると、空ページの描画待ち
 *    で長時間固まるため)。リンクから最終ページが分からない場合は
 *    保険として「新規の作品 ID が1つも増えないページに到達したこと」
 *    で判定する (サイト側に総件数表示は無く、範囲外の ?page= が
 *    先頭ページへ戻される場合でも既知 ID しか出ないため無限ループに
 *    ならない)。
 *    購入日はストアのどこにも表示されないため空欄で取り込む
 *    (購入日は購入明細コレクターが別途埋める)。
 * 2. 作品ページ (/item/{数値ID}) の詳細収集 (ページ内ツアー)。
 *    詳細ページは SPA 描画 + bot 保護で fetch では読めず、
 *    /item/{id} へのフルロード遷移も不安定 (空ページ・404 や、
 *    サイト側の API 失敗による /error/404 行き) なため、購入一覧
 *    (グリッド表示) のページ内で、各カードのハンバーガーメニュー
 *    内の「i」ボタンから同じタブで作品ページへ移って収集する
 *    (詳細はツアーの節のコメント参照)。配信開始日・ページ数・
 *    出版社名・レーベル・種類・ファイル形式・ジャンルタグ・表紙
 *    (og:image、署名クエリを落とす) を取り、拡張メタとして
 *    内蔵アプリへ適用する。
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

  // 「今すぐ読む」ビューアリンクを文書順に集める。
  // 一覧ページには作品ページへのリンクが無いため、これがカードの印に
  // なる (リンク先のビューア ID は work_id ではない。lib/komiflo.js の
  // 2体系の説明を参照)。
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

  // root 内のレビューリンクからストア作品 ID を読む (無ければ null)
  function reviewStoreIdIn(root) {
    if (!root || !root.querySelectorAll) return null;
    for (const a of root.querySelectorAll("a[href]")) {
      const id = K.storeItemIdFromReviewHref(a.getAttribute("href"));
      if (id) return id;
    }
    return null;
  }

  /*
   * ビューアリンクの属するカードのストア作品 ID を探す。ビューア
   * リンクから祖先を辿り、ビューアリンクがちょうど1つだけの階層の
   * 内側でレビューリンク (/item/{id}/review) を探す。別の作品の
   * レビューリンクを拾わないよう、ビューアリンクが2つ以上含まれる
   * 階層には進まない。見つからなければ null。
   */
  function findStoreItemId(anchor) {
    let el = anchor.parentElement;
    for (let depth = 0; el && depth < 12; depth += 1, el = el.parentElement) {
      if (viewerCountIn(el) !== 1) return null;
      const id = reviewStoreIdIn(el);
      if (id) return id;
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

  /*
   * 1作品分を rows へマージする。work_id はカード内のレビューリンク
   * から取るストア作品 ID。レビューリンクが無いカードは、ビューア ID
   * で代用せずに取り込まない (diagnostics.noReview に数えて呼び出し側
   * が結果表示に含める)。戻り値は取り込んだストア作品 ID
   * (取り込まなかった場合は null)。
   */
  function extractItem(rows, anchor, nextAnchor, diagnostics) {
    const workId = findStoreItemId(anchor);
    if (!workId) {
      if (diagnostics) diagnostics.noReview += 1;
      return null;
    }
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
    return workId;
  }

  // 1ページ分を rows へマージし、このページで取り込んだストア作品 ID
  // を文書順に返す (終端判定はこの ID 列の新規分で行う)
  function extractListPage(rows, diagnostics) {
    const anchors = viewerAnchors();
    const ids = [];
    anchors.forEach((a, i) => {
      const workId = extractItem(rows, a, anchors[i + 1] || null, diagnostics);
      if (workId) ids.push(workId);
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
      const diagnostics = { noReview: 0 };
      const pageIds = hasItems ? extractListPage(rows, diagnostics) : [];
      if (diagnostics.noReview > 0) {
        // レビューリンクが無く取り込めなかったカードは、ページを
        // またいで累計し、完了時の結果表示に含める
        job.noReviewCount = (job.noReviewCount || 0) + diagnostics.noReview;
      }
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
      const summary =
        "作品が1件も取れませんでした。購入一覧が表示されているか確認してください。" +
        (job.noReviewCount
          ? " (カード " + job.noReviewCount + "件でレビューリンクが" +
            "見つからず、作品 ID を特定できませんでした)"
          : "");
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
      (job.noReviewCount
        ? " (レビューリンクが無く、作品 ID を特定できなかったため" +
          "取り込めなかったカードが " + job.noReviewCount + "件ありました)"
        : "") +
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

  /*
   * 描画済みの作品ページから拡張メタのエントリを組み立てる。
   * 1つも項目が取れなければ StopError。
   */
  async function extractItemEntry(workId) {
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
    return entry;
  }

  // エントリを内蔵アプリへ適用する。成否と失敗理由を返す。
  async function applyItemEntry(entry) {
    const resp = await C.applyEnrichment([entry], "Komiflo 作品ページから詳細収集");
    if (!resp) {
      return { ok: false, reason: "内蔵アプリへの適用ができませんでした" };
    }
    if (!resp.applied) {
      return { ok: false, reason: "内蔵アプリの蔵書に無いため適用できませんでした" };
    }
    return { ok: true, reason: "" };
  }

  /* ================= 作品詳細ツアー =================
   *
   * 購入一覧 (グリッド表示) のページ内で完結するツアー。
   * /item/{id} へのフルロード遷移は不安定 (空ページ・404、サイト側の
   * API 失敗によるアラート "{}" → /error/404) なのに対し、一覧の
   * カードのハンバーガーメニュー内の「i」ボタンから同じタブで
   * 作品ページへ移る経路 (SPA 遷移) は安定して開ける
   * (2026-12-07 ユーザー実地確認)。そのため、ワーカーから対象作品
   * リストを受け取り、一覧のページ内で カード→メニュー→「i」→
   * 抽出→戻る を繰り返す。
   *
   * ページ遷移 (ページネーションとフォールバック) をまたぐため、
   * 進捗は目録収集と同じく chrome.storage.session のジョブ状態
   * (キー: komiflo_item) に保持し、再開時は LC_JOB_CHECK で照合する。
   * ジョブ状態にはハートビート (最終更新時刻・処理中の作品・結果数)
   * も書き込み、ワーカーがツアーの生存を監視できるようにする
   * (アラート表示中はページ側 JS が止まるため、ハートビートの停止
   * 自体が異常の検出になる。監視と復旧はワーカー側の責務)。
   * 「i」経路で作品ビューに到達できなければ、同じ (温まった) タブの
   * location.assign(detail_url) で1回だけフォールバックする
   * (一覧を開いたタブから URL を開く分には開けることも実地確認
   * 済み)。フォールバック先と、「i」クリックがフルロード遷移に
   * なった場合の処理は、遷移先ページでの継続処理が担う。
   * 完了時は作品ごとの結果を1回の LC_DONE でワーカーへ返す。
   */

  const TOUR_SOURCE = "komiflo_item";
  const MENU_WAIT_MS = 3000; // メニュー内の「i」が出るまでの上限
  const ITEM_VIEW_WAIT_MS = 15000; // 「i」クリック後に作品ビューになるまでの上限
  const LIST_VIEW_WAIT_MS = 15000; // 戻る操作後に一覧が戻るまでの上限
  const TOUR_HEARTBEAT_MS = 5000; // ハートビートの書き込み間隔 (長い待ちの間もこの周期で書く)
  const TOUR_LIST_SETTLE_MS = 4000; // 一覧の描画後、最初のメニュークリックまでの追加の待ち

  function gridListUrl(page) {
    return "https://store.komiflo.com" + LIST_PATH + "?page=" + page;
  }

  async function loadTourJob() {
    const js = C.jobState();
    if (!js) return null;
    try {
      return await js.load(TOUR_SOURCE);
    } catch (e) {
      return null;
    }
  }

  /*
   * ハートビート: ワーカーのウォッチドッグがツアーの生存判定に使う。
   * ジョブ状態を保存するたびに (＝ツアーの各ステップで) 刻み直し、
   * 長い描画待ちの間はインターバルでも定期的に刻む。アラートが
   * 表示されるとページ側の JS (インターバル含む) が止まるため、
   * ハートビートが古いままになること自体が異常の合図になる。
   */
  function tourHeartbeatStamp(job) {
    return {
      at: Date.now(),
      current: job.inflight
        ? String(job.inflight.work_id)
        : job.currentWorkId || "",
      doneCount: Object.keys(job.results || {}).length,
    };
  }

  async function saveTourJob(job) {
    const js = C.jobState();
    if (!js) return;
    try {
      if (job) {
        job.heartbeat = tourHeartbeatStamp(job);
        await js.save(TOUR_SOURCE, job);
      } else {
        await js.clear(TOUR_SOURCE);
      }
    } catch (e) {
      /* 保存できない環境では継続不可 */
    }
  }

  /*
   * 実行中ツアーのジョブオブジェクトへの参照と、ハートビートの
   * インターバル。保存は常にこの同一オブジェクト経由で行われる
   * ため、インターバルの書き込みがツアー本体の新しい状態を古い
   * スナップショットで上書きすることはない。
   */
  let tourHeartbeatTimer = null;
  let tourHeartbeatJob = null;

  function startTourHeartbeat(job) {
    if (job) tourHeartbeatJob = job;
    if (tourHeartbeatTimer) return;
    tourHeartbeatTimer = setInterval(() => {
      const j = tourHeartbeatJob;
      if (!j || !j.jobId) return;
      saveTourJob(j); // 結果は待たない (生存通知が目的)
    }, TOUR_HEARTBEAT_MS);
  }

  function stopTourHeartbeat() {
    if (tourHeartbeatTimer) {
      clearInterval(tourHeartbeatTimer);
      tourHeartbeatTimer = null;
    }
    tourHeartbeatJob = null;
  }

  // 対象作品のうち、結果がまだ記録されていないものを返す
  function tourRemaining(job) {
    const results = job.results || {};
    return (job.pending || []).filter((it) => !results[it.work_id]);
  }

  function reportTourProgress(job) {
    const doneCount = Object.keys(job.results || {}).length;
    C.reportProgress(
      TOUR_SOURCE,
      "作品詳細 " + doneCount + "/" + (job.total || 0) + " 件を処理しました",
      doneCount
    );
  }

  /*
   * 結果を記録して保存する。保存前にジョブ状態が消えていたら
   * (強制終了など) false を返し、呼び出し側はツアーを静かに畳む
   * (消えたジョブを保存で復活させないため)。
   */
  async function recordTourResult(job, workId, result) {
    const cur = await loadTourJob();
    if (!cur || cur.jobId !== job.jobId) return false;
    job.results = job.results || {};
    job.results[workId] = result;
    await saveTourJob(job);
    reportTourProgress(job);
    return true;
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /*
   * グリッドのカード領域を探す。ビューアリンクから祖先を辿り、
   * ビューアリンクがちょうど1つだけの階層のうち、表紙画像 (img) を
   * 含む最も小さいものをカードとする (ハンバーガーメニューは
   * カード内にある前提)。img を含む階層が無ければ、最も小さい
   * 1リンク階層で代用する。見つからなければ null。
   */
  function findCardContainer(anchor) {
    let el = anchor.parentElement;
    let fallback = null;
    for (let depth = 0; el && depth < 12; depth += 1, el = el.parentElement) {
      if (viewerCountIn(el) !== 1) break;
      if (!fallback) fallback = el;
      if (el.querySelector("img")) return el;
    }
    return fallback;
  }

  const MENU_LABEL_RE = /メニュー|menu|その他|オプション/i;

  /*
   * カード内のハンバーガーメニューらしいボタンを探す。
   * aria-label / title がメニュー系のものを最優先し、記号だけの
   * ボタン (≡ / … など) や、カードの右上に位置する小さいボタンに
   * 点を付けて最も高いものを選ぶ。ビューアリンク自体は除く。
   * 見つからなければ null。
   */
  function findMenuButton(card, anchor) {
    const cardRect = card.getBoundingClientRect();
    let best = null;
    let bestScore = 0;
    for (const el of card.querySelectorAll('button, [role="button"]')) {
      if (el === anchor || anchor.contains(el) || el.contains(anchor)) continue;
      const label = (
        (el.getAttribute("aria-label") || "") +
        " " +
        (el.getAttribute("title") || "")
      ).trim();
      const text = cleanText(el);
      let score = 0;
      if (MENU_LABEL_RE.test(label)) score += 40;
      if (/^(≡|☰|…|\.\.\.|⋯|︙)$/.test(text)) score += 30;
      if (!text && el.querySelector("svg")) score += 5;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.width <= 56 && r.height <= 56) {
        // カードの右上寄りにあれば加点 (ハンバーガーは画像の右上)
        if (
          r.left > cardRect.left + cardRect.width * 0.6 &&
          r.top < cardRect.top + cardRect.height * 0.45
        ) {
          score += 20;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return bestScore > 0 ? best : null;
  }

  const INFO_LABEL_RE = /詳細|情報|info|about/i;

  /*
   * 「i」ボタンの探索範囲。開いたメニューらしい要素 (role=menu や
   * menu / popover / dropdown を含むクラス) が可視ならその内側と
   * カード内を優先し、無ければ文書全体から探す。
   */
  function infoSearchScopes(card) {
    const scopes = [];
    for (const el of document.querySelectorAll(
      '[role="menu"], [class*="menu"], [class*="Menu"], [class*="popover"], [class*="dropdown"]'
    )) {
      if (isVisible(el)) scopes.push(el);
    }
    if (card) scopes.push(card);
    if (!scopes.length && document.body) scopes.push(document.body);
    return scopes;
  }

  /*
   * 開いたメニュー内の「i」ボタンを探す。テキストがちょうど「i」の
   * 要素、または aria-label / title が詳細・情報を示す要素を候補とし、
   * 可視のものだけを対象にする。カード内を優先し、同点なら小さい
   * 要素 (「i」は単独の小さいボタンとして出る想定) を優先する。
   * 見つからなければ null。
   */
  function findInfoButton(card) {
    const seen = new Set();
    const matches = [];
    for (const scope of infoSearchScopes(card)) {
      const all = scope.querySelectorAll(
        'button, a, [role="button"], [role="menuitem"], span, div, li'
      );
      for (const el of all) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(el)) continue;
        const label = (
          (el.getAttribute("aria-label") || "") +
          " " +
          (el.getAttribute("title") || "")
        ).trim();
        const text = cleanText(el);
        let score = 0;
        if (text === "i" && el.children.length === 0) score += 50;
        else if (text === "i") score += 35;
        if (INFO_LABEL_RE.test(label)) score += 40;
        if (score === 0) continue;
        if (card && card.contains(el)) score += 10;
        const r = el.getBoundingClientRect();
        matches.push({ el, score, area: r.width * r.height });
      }
    }
    matches.sort((a, b) => b.score - a.score || a.area - b.area);
    return matches.length ? matches[0].el : null;
  }

  async function waitForInfoButton(card) {
    for (let waited = 0; waited < MENU_WAIT_MS; waited += 250) {
      C.checkCancelled();
      const btn = findInfoButton(card);
      if (btn) return btn;
      await C.sleep(250);
    }
    return null;
  }

  /*
   * 「i」クリック後に作品ビューへ移るのを待つ。
   * 戻り値: "ok" (作品ページに着いて描画済み) / "error" (サイトの
   * エラーページに落ちた) / "timeout" (どちらにもならなかった)。
   */
  async function waitForItemView(workId) {
    for (let waited = 0; waited < ITEM_VIEW_WAIT_MS; waited += 400) {
      C.checkCancelled();
      if (location.pathname.startsWith("/error/")) return "error";
      const m = location.pathname.match(ITEM_RE);
      if (m && m[1] === String(workId)) {
        if (document.querySelector('meta[property="og:image"]')) return "ok";
        if (labelValue("配信開始日")) return "ok";
      }
      await C.sleep(400);
    }
    return "timeout";
  }

  // 戻る操作のあと、一覧 (グリッド) の描画が戻るのを待つ
  async function waitForListView() {
    for (let waited = 0; waited < LIST_VIEW_WAIT_MS; waited += 400) {
      C.checkCancelled();
      if (location.pathname.startsWith(LIST_PATH) && viewerAnchors().length > 0) {
        return true;
      }
      await C.sleep(400);
    }
    return (
      location.pathname.startsWith(LIST_PATH) && viewerAnchors().length > 0
    );
  }

  /*
   * 対象作品 (ストア作品 ID) のカードのビューアリンクを探す。
   * カードの同定はビューアリンクではなく、同じカード内の
   * レビューリンクが示すストア作品 ID で照合する (ビューア ID は
   * 別体系で、対象の work_id とは一致しない)。
   */
  function findAnchorFor(workId) {
    for (const a of viewerAnchors()) {
      if (findStoreItemId(a) === String(workId)) return a;
    }
    return null;
  }

  /*
   * 1作品分の訪問。グリッドのカードからメニュー→「i」と辿り、
   * 作品ビューで抽出・適用し、戻る操作で一覧へ帰る。
   * 戻り値:
   * - "done": 結果を記録済みで、一覧のページ内に留まっている
   * - "navigated": ページ遷移が発生 (または発生させる) した。
   *   ツアーは遷移先ページでの継続処理に引き継がれる
   * - "aborted": ジョブ状態が消えた (強制終了など)。静かに畳む
   */
  async function tourVisitItem(job, item) {
    const workId = String(item.work_id);
    job.currentWorkId = workId; // ハートビート用 (処理中の作品)
    const anchor = findAnchorFor(workId);
    if (!anchor) {
      // 呼び出し側で確認した直後に一覧が再描画されて消えた場合の保険
      // (結果を記録せずに戻ると、呼び出し側のループが回り続けるため)
      const saved = await recordTourResult(job, workId, {
        ok: false,
        reason: "購入一覧で見つかりませんでした",
      });
      return saved ? "done" : "aborted";
    }
    const card = findCardContainer(anchor);

    if (!card) {
      return tourFallback(job, item, "カードが見つかりませんでした");
    }
    const menuBtn = findMenuButton(card, anchor);
    if (!menuBtn) {
      return tourFallback(job, item, "メニューが見つかりませんでした");
    }
    menuBtn.click();
    const infoBtn = await waitForInfoButton(card);
    if (!infoBtn) {
      try {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        );
      } catch (e) {
        /* 閉じられなくてもフォールバックへ進む */
      }
      return tourFallback(job, item, "詳細ボタン(i)が見つかりませんでした");
    }
    // 「i」クリックでフルロード遷移する場合に備え、遷移前に訪問中で
    // あることを保存する (遷移先ページの継続処理が拾う)
    job.inflight = { work_id: workId, via: "menu" };
    job.listUrl = location.href;
    await saveTourJob(job);
    infoBtn.click();
    const view = await waitForItemView(workId);
    if (view === "ok") {
      let applied;
      try {
        const entry = await extractItemEntry(workId);
        applied = await applyItemEntry(entry);
      } catch (e) {
        applied = {
          ok: false,
          reason: e && e.reason ? e.reason : (e && e.message) || String(e),
        };
      }
      job.inflight = null;
      if (!(await recordTourResult(job, workId, applied))) return "aborted";
      history.back();
      if (!(await waitForListView())) {
        // SPA の戻るで一覧が描画されなければ、一覧 URL へ戻す
        location.assign(job.listUrl);
        return "navigated";
      }
      return "done";
    }
    if (view === "error") {
      job.inflight = null;
      if (
        !(await recordTourResult(job, workId, {
          ok: false,
          reason: "サイトのエラーページに移動しました",
        }))
      ) {
        return "aborted";
      }
      location.assign(job.listUrl);
      return "navigated";
    }
    // timeout: 作品ビューに到達できなかった → フォールバックへ
    job.inflight = null;
    return tourFallback(job, item, "作品ページへ遷移できませんでした");
  }

  /*
   * フォールバック: 「i」経路で到達できなかった作品を、温まっている
   * このタブから location.assign で1回だけ直接開く。遷移先ページの
   * 継続処理が抽出・記録・一覧への復帰を担うため、ここでは訪問中
   * マーク (失敗理由の種別つき) を保存して遷移するだけにする。
   */
  async function tourFallback(job, item, menuReason) {
    job.inflight = {
      work_id: String(item.work_id),
      via: "assign",
      menuReason: menuReason || "",
    };
    job.listUrl = location.href;
    await saveTourJob(job);
    C.updateOverlay(
      "「" + (item.title || item.work_id) + "」を直接開いて再試行します…"
    );
    location.assign(item.detail_url || K.detailUrlFor(item.work_id));
    return "navigated";
  }

  /*
   * 作品ページ側の継続処理。ツアーの訪問中マークがある場合だけ動く:
   * 描画を待って抽出・適用し、結果を記録して一覧へ戻る。
   * 「i」クリックがフルロード遷移だった場合と、フォールバックの
   * location.assign で着いた場合の共通処理。
   */
  async function continueTourOnItemPage(workId) {
    const job = await loadTourJob();
    if (!job || !job.inflight) return;
    if (!(await C.checkJob(TOUR_SOURCE, job.jobId))) {
      await saveTourJob(null);
      return;
    }
    C.state.jobId = job.jobId;
    const target = String(job.inflight.work_id);
    job.currentWorkId = target; // ハートビート用 (処理中の作品)
    startTourHeartbeat(job);
    try {
      C.checkStopConditions(document, location.href);
      if (target !== String(workId)) {
        // 想定と違う作品ページに着いた
        job.inflight = null;
        await recordTourResult(job, target, {
          ok: false,
          reason: "作品ページへ遷移できませんでした",
        });
      } else {
        const rendered = await waitForItemRender();
        job.inflight = null;
        if (!rendered) {
          await recordTourResult(job, target, {
            ok: false,
            reason: "作品情報が描画されませんでした",
          });
        } else {
          let applied;
          try {
            const entry = await extractItemEntry(workId);
            applied = await applyItemEntry(entry);
          } catch (e) {
            applied = {
              ok: false,
              reason: e && e.reason ? e.reason : (e && e.message) || String(e),
            };
          }
          await recordTourResult(job, target, applied);
        }
      }
    } catch (e) {
      // 停止条件などは、その作品の失敗として記録してツアーを続ける
      job.inflight = null;
      try {
        await recordTourResult(job, target, {
          ok: false,
          reason: e && e.reason ? e.reason : (e && e.message) || String(e),
        });
      } catch (e2) {
        /* 記録できなくても一覧への復帰は試みる */
      }
    }
    location.assign(job.listUrl || gridListUrl(job.page || 0));
  }

  /*
   * サイトのエラーページ (/error/...) に落ちた場合の復帰。
   * 訪問中だった作品を失敗として記録し、一覧へ戻る。
   * ツアー中でなければ何もしない。
   */
  async function recoverTourOnErrorPage() {
    const job = await loadTourJob();
    if (!job || !job.inflight) return;
    if (!(await C.checkJob(TOUR_SOURCE, job.jobId))) {
      await saveTourJob(null);
      return;
    }
    C.state.jobId = job.jobId;
    const target = String(job.inflight.work_id);
    startTourHeartbeat(job);
    job.inflight = null;
    await recordTourResult(job, target, {
      ok: false,
      reason: "サイトのエラーページに移動しました",
    });
    location.assign(job.listUrl || gridListUrl(job.page || 0));
  }

  // ツアー完了: 作品ごとの結果リストを付けて LC_DONE を送る
  async function finishTour(job) {
    stopTourHeartbeat();
    const agg = K.summariseTourResults(job.pending, job.results || {});
    const summary =
      "Komiflo 作品詳細ツアー完了: " +
      agg.okCount +
      "件成功、" +
      agg.failCount +
      "件失敗 (対象 " +
      agg.list.length +
      "件)";
    await saveTourJob(null);
    C.finishOverlay(summary, agg.okCount === 0 && agg.failCount > 0);
    C.saveResult({
      source: TOUR_SOURCE,
      ok: true,
      summary,
      results: agg.list,
      finishedAt: new Date().toLocaleString("ja-JP"),
    });
  }

  // ツアー自体の失敗 (キャンセル・停止条件・一覧が表示されない等)
  async function failTour(job, summary) {
    stopTourHeartbeat();
    if (job) await saveTourJob(null);
    C.finishOverlay(summary, true);
    C.saveResult({
      source: TOUR_SOURCE,
      ok: false,
      summary,
      finishedAt: new Date().toLocaleString("ja-JP"),
    });
  }

  let tourAdvancing = false;

  async function advanceTour() {
    if (tourAdvancing) return;
    tourAdvancing = true;
    const job = await loadTourJob();
    if (!job) {
      tourAdvancing = false;
      return;
    }
    // 再開は、ワーカーの登録簿でジョブが有効な場合だけ
    if (!(await C.checkJob(TOUR_SOURCE, job.jobId))) {
      await saveTourJob(null);
      tourAdvancing = false;
      return;
    }
    C.state.jobId = job.jobId;
    startTourHeartbeat(job);
    C.createOverlay("統合蔵書コレクター: Komiflo 作品詳細");
    try {
      C.checkStopConditions(document, location.href);
      // 一覧へ戻ってきた時点で訪問中マークが残っていたら、結果が
      // 記録済みなら掃除し、未記録なら失敗として記録する
      // (作品ページ側で処理できずに戻ってきたケース)。
      // ワーカーのウォッチドッグがエラーページ滞留を検出して一覧へ
      // 戻した場合は errorReturn フラグが立っており、失敗理由は
      // エラーページ行きとして記録する。
      if (job.inflight) {
        const inflightId = String(job.inflight.work_id);
        const wasErrorReturn = !!job.errorReturn;
        job.inflight = null;
        job.errorReturn = false;
        if ((job.results || {})[inflightId]) {
          await saveTourJob(job);
        } else if (
          !(await recordTourResult(job, inflightId, {
            ok: false,
            reason: wasErrorReturn
              ? "サイトのエラーページに移動しました"
              : "作品ページを表示できませんでした",
          }))
        ) {
          return;
        }
      } else if (job.errorReturn) {
        // 訪問中マークが無いのにフラグだけ残っていたら掃除する
        job.errorReturn = false;
        await saveTourJob(job);
      }
      const params = new URL(location.href).searchParams;
      if (params.get("th") === "thlist") {
        // ツアーはグリッド表示前提 (カードのメニューを使う) なので、
        // グリッド表示の一覧へ移ってから始める
        job.listUrl = gridListUrl(job.page || 0);
        await saveTourJob(job);
        location.href = job.listUrl;
        return;
      }
      const currentPage = parseInt(params.get("page") || "0", 10) || 0;
      if (currentPage < (job.page || 0)) {
        // 範囲外のページ指定で先頭へ戻された = 一覧の終端
        return finishTour(job);
      }
      if (currentPage !== (job.page || 0)) {
        job.page = currentPage;
        job.listUrl = location.href;
        await saveTourJob(job);
      }
      C.updateOverlay(
        "購入一覧 " + (currentPage + 1) + "ページ目を描画待ち…"
      );
      const hasItems = await waitForListRender();
      if (!hasItems) {
        if (
          (job.page || 0) === 0 &&
          Object.keys(job.results || {}).length === 0
        ) {
          return failTour(
            job,
            "購入一覧が表示されませんでした。ログイン状態と一覧ページを確認してください。"
          );
        }
        // 空のページは終端として扱う
        return finishTour(job);
      }
      // 一覧の描画が終わってから少し置いて、最初のメニュークリックに
      // 移る (waitForListRender でグリッドのカード (ビューアリンク) が
      // 揃うまでは待っているが、描画直後のクリックはサイト側の
      // 準備が追いつかず取りこぼされることがあるため)
      await C.sleep(TOUR_LIST_SETTLE_MS);
      // このページにある未処理の作品を順に訪問する
      while (true) {
        C.checkCancelled();
        const next = tourRemaining(job).find((it) => findAnchorFor(it.work_id));
        if (!next) break;
        C.updateOverlay(
          "「" + (next.title || next.work_id) + "」の詳細を開いています…"
        );
        const nav = await tourVisitItem(job, next);
        if (nav !== "done") return; // 遷移先で継続 / ジョブ消滅時は静かに畳む
        await C.pace(600);
        // 訪問のたびにジョブの生存を確認する (強制終了で状態が消えて
        // いたら、以後の保存で復活させないため)
        const cur = await loadTourJob();
        if (!cur || cur.jobId !== job.jobId) return;
      }
      if (tourRemaining(job).length === 0) {
        return finishTour(job);
      }
      // まだ残っている作品は後続ページにあるはずなので次ページへ。
      // ページネーションから最終ページが分かれば、そこで打ち切る
      // (残りは「購入一覧で見つかりませんでした」の失敗になる)。
      const pageHrefs = [];
      for (const a of document.querySelectorAll("a[href]")) {
        pageHrefs.push(a.getAttribute("href"));
      }
      const lastPage = K.maxListPage(pageHrefs);
      if (lastPage !== null && currentPage >= lastPage) {
        return finishTour(job);
      }
      if (currentPage + 1 > 200) return finishTour(job); // 安全上限
      job.page = currentPage + 1;
      job.listUrl = gridListUrl(job.page);
      await saveTourJob(job);
      await C.pace(600);
      location.href = job.listUrl;
    } catch (e) {
      tourAdvancing = false;
      if (e instanceof C.CancelError) {
        return failTour(job, "キャンセルされました。");
      }
      if (e instanceof C.StopError) {
        return failTour(job, "停止条件に遭遇したため中止しました: " + e.reason);
      }
      return failTour(
        job,
        "エラーで中止しました: " + (e && e.message ? e.message : String(e))
      );
    }
  }

  /* ================= 登録 ================= */

  // ページ読み込みのタイミングで継続処理を始めるための小物
  function resumeOnLoad(run) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", run);
    } else {
      run();
    }
  }

  if (location.pathname.startsWith(LIST_PATH)) {
    // 目録収集の開始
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
    // 作品詳細ツアーの開始 (対象作品リストは LC_START に載ってくる)
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== "LC_START" || msg.source !== TOUR_SOURCE) return;
      // ワーカー発行のジョブ ID を伴わない開始は受け付けない
      if (!msg.jobId || typeof msg.jobId !== "string") return;
      (async () => {
        const existing = await loadTourJob();
        if (existing && existing.jobId === msg.jobId) {
          // 同じジョブ ID の再送。ツアー実行中のページでは
          // advanceTour 側の多重起動ガードが働くため何もしない。
          // ワーカーが停滞復旧でタブを作り直した場合は、新しい
          // ページでこの再送が再開の引き金になる (保存済みの
          // ジョブ状態から続きを進める)。
          advanceTour();
          return;
        }
        const pending = [];
        for (const it of Array.isArray(msg.items) ? msg.items : []) {
          if (!it || !it.work_id) continue;
          pending.push({
            work_id: String(it.work_id),
            title: String(it.title || ""),
            detail_url: String(
              it.detail_url || K.detailUrlFor(it.work_id) || ""
            ),
          });
        }
        C.state.jobId = msg.jobId;
        const params = new URL(location.href).searchParams;
        const startPage = parseInt(params.get("page") || "0", 10) || 0;
        await saveTourJob({
          jobId: msg.jobId,
          pending,
          results: {},
          page: startPage,
          listUrl: location.href,
          inflight: null,
          errorReturn: false,
          currentWorkId: "",
          total: pending.length,
        });
        advanceTour();
      })();
    });
    // ページ遷移で再読み込みされた場合、ジョブがあれば継続する。
    // ツアーを先に見る (ツアーは一覧ページを何度も読み直すため。
    // 滞留したツアー状態は advanceTour 側の照合で掃除される)。
    (async () => {
      if (await loadTourJob()) {
        resumeOnLoad(() => advanceTour());
        return;
      }
      if (!(await loadJob())) return;
      resumeOnLoad(() => advanceCatalog());
    })();
  } else if (ITEM_RE.test(location.pathname)) {
    // ツアーの訪問中マークがあれば継続処理 (通常の作品ページでは何もしない)
    const m = location.pathname.match(ITEM_RE);
    (async () => {
      if (!(await loadTourJob())) return;
      resumeOnLoad(() => continueTourOnItemPage(m[1]));
    })();
  } else if (location.pathname.startsWith("/error/")) {
    // ツアー中にサイトのエラーページへ落ちたら一覧へ復帰する
    (async () => {
      if (!(await loadTourJob())) return;
      resumeOnLoad(() => recoverTourOnErrorPage());
    })();
  }
})();
