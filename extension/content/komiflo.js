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
 * 2. 作品ページ (/item/{数値ID}) の詳細収集 (単品モード)。
 *    詳細ページは SPA 描画 + bot 保護で fetch では読めないため、
 *    ワーカーの統一詳細収集ジョブが1つのタブを作品ページへ順に
 *    直接遷移させ、各ページで LC_START を受けたこの
 *    スクリプトが描画済みの DOM から読む。配信開始日・ページ数・
 *    出版社名 (publisher)・レーベル (label)・種類・ファイル形式・
 *    ジャンルタグ・表紙 (og:image、署名クエリを落とす) を取り、
 *    拡張メタとして内蔵アプリへ適用し、作品ごとの結果を LC_DONE
 *    で返す。配信開始日とページ数はページ下部の作品情報セクション
 *    にあり遅延描画されるため、抽出前に末尾までスクロールして
 *    描画を促してから読む。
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
      // オーバーレイ表示 + ワーカー経由でポップアップのジョブ状態にも
      // 累計件数を流す (reportProgress は内部で updateOverlay も行う)
      C.reportProgress(
        SOURCE,
        "購入一覧 " + (currentPage + 1) + "ページ目: " + pageIds.length +
        "件 (累計 " + Object.keys(rows).length + "件)",
        Object.keys(rows).length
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
  // 実ページのラベル要素は「配信開始日：」のように末尾コロン付きの
  // テキストで描画されるため、候補テキストは K.normaliseLabelText で
  // 正規化してから完全一致で比べる (値は兄弟要素に別にある)。
  function labelValue(label) {
    const candidates = [];
    for (const el of document.querySelectorAll("dt, th, span, div, p, li, td")) {
      if (K.normaliseLabelText(el.textContent) !== label) continue;
      candidates.push(el);
    }
    // 子要素の無い (リーフな) 要素を優先する
    candidates.sort((a, b) => a.children.length - b.children.length);
    for (const el of candidates) {
      const sib = el.nextElementSibling;
      if (sib) {
        const v = cleanText(sib);
        if (v && K.normaliseLabelText(v) !== label) return v;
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
          if (v && K.normaliseLabelText(v) !== label) return v;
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

  // 作品情報として拾う項目ラベル (extra に入る)。
  // 出版社名・レーベルは基本情報フィールド (publisher / label) として
  // 別に返すため、extra には入れない (描画判定の目印としては使う)。
  const DETAIL_EXTRA_LABELS = ["ページ数", "種類", "ファイル形式"];
  const DETAIL_GATE_LABELS = ["ページ数", "出版社名", "レーベル", "種類", "ファイル形式"];

  /*
   * 作品ページの詳細セクションが描画済みかどうか。
   * og:image は SPA のシェル HTML に最初から含まれ、作品ページへの
   * 遷移時にも詳細より先に更新されるため、描画の目印には絶対に
   * 使わない (発売日・タグが空のまま「収集済み」になる事故の原因。
   * 2026-12-07 実地)。詳細は API から後読みされるため、配信開始日
   * の値・作品情報の項目・タグリンクのいずれかが出て初めて
   * 描画済みとみなす。
   */
  function itemDetailRendered() {
    if (labelValue("配信開始日")) return true;
    if (document.querySelector('a[href*="tags="]')) return true;
    for (const label of DETAIL_GATE_LABELS) {
      if (labelValue(label)) return true;
    }
    return false;
  }

  const ITEM_SCROLL_STEP_MS = 350;
  const ITEM_SCROLL_MAX_MS = 12000;
  const ITEM_DATE_WAIT_MS = 8000;

  /*
   * ページ末尾まで段階的にスクロールし、下部の作品情報セクション
   * (配信開始日・ページ数など) の遅延描画を促す。配信開始日が出たら
   * 早期に抜ける。末尾に到達してそれ以上スクロールできない場合は、
   * 少し待ってから抜ける (描画待ちは呼び出し側で続ける)。
   */
  async function scrollThroughPage() {
    let waited = 0;
    while (waited < ITEM_SCROLL_MAX_MS) {
      C.checkCancelled();
      if (labelValue("配信開始日")) return;
      const before = window.scrollY;
      window.scrollBy(0, Math.floor(window.innerHeight * 0.9));
      await C.sleep(ITEM_SCROLL_STEP_MS);
      waited += ITEM_SCROLL_STEP_MS;
      const doc = document.documentElement;
      const atBottom =
        window.scrollY + window.innerHeight >= (doc.scrollHeight || 0) - 4;
      if (atBottom && window.scrollY === before) {
        await C.sleep(600);
        return;
      }
    }
  }

  /*
   * 描画完了を待つ。まず末尾までスクロールして下部セクションの
   * 描画を促し、配信開始日の値が出るまで待つ (上部の項目だけで
   * 「描画済み」と判定すると、配信開始日とページ数を取りこぼす)。
   * スクロールし切っても配信開始日が出ない作品は、従来の目印
   * (作品情報の項目・タグ) で判定する。
   */
  async function waitForItemRender() {
    await scrollThroughPage();
    for (let waited = 0; waited < ITEM_DATE_WAIT_MS; waited += 400) {
      C.checkCancelled();
      if (labelValue("配信開始日")) return true;
      await C.sleep(400);
    }
    if (labelValue("配信開始日")) return true;
    return itemDetailRendered();
  }

  /*
   * 描画済みの作品ページから拡張メタのエントリを組み立てる。
   * 発売日・タグ・作品情報が1つも取れなければ StopError (表紙だけ
   * では成功とみなさない。描画前に読むと表紙だけが取れてしまう)。
   */
  async function extractItemEntry(workId) {
    await expandTags();
    const og = document.querySelector('meta[property="og:image"]');
    const cover = og ? K.stripSignedUrl(og.getAttribute("content") || "") : null;

    const extra = {};
    for (const label of DETAIL_EXTRA_LABELS) {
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
    // 出版社名・レーベルは基本情報フィールドとして返す (extra には入れない)
    const publisher = labelValue("出版社名");
    if (publisher) entry.publisher = publisher;
    const label = labelValue("レーベル");
    if (label) entry.label = label;
    if (cover) entry.cover_url = cover;

    if (
      !entry.release_date &&
      !entry.meta_tags.length &&
      !Object.keys(extra).length &&
      !entry.publisher &&
      !entry.label
    ) {
      throw new C.StopError("詳細項目を1つも抽出できませんでした。描画が終わる前に読み取った可能性があります。");
    }
    return entry;
  }

  // エントリを内蔵アプリへ適用する。成否と失敗理由を返す。
  async function applyItemEntry(entry) {
    const resp = await C.applyDetail(entry, "Komiflo 作品ページから詳細収集");
    if (!resp) {
      return { ok: false, reason: "内蔵アプリへの適用ができませんでした" };
    }
    if (!resp.applied) {
      return { ok: false, reason: "内蔵アプリの蔵書に無いため適用できませんでした" };
    }
    return { ok: true, reason: "" };
  }

  /* ================= 作品詳細の単品収集 =================
   *
   * ワーカーの統一詳細収集ジョブが1つのタブを作品ページへ順に
   * 直接遷移させ、作品ごとに LC_START (source: "detail"、
   * work: {source: "komiflo", work_id} つき) を送ってくる。この
   * ページでは、詳細セクションの描画を待って抽出・適用し、作品
   * 1件分の結果を LC_DONE で返す。ジョブ状態はページ側に持たない
   * (進捗・結果の集計・タブの監視と復旧はすべてワーカー側の責務)。
   */

  const ITEM_SOURCE = "detail";

  let itemCollecting = false;

  function finishItemStep(result) {
    C.finishOverlay(result.summary, !result.ok);
    C.saveResult({
      source: ITEM_SOURCE,
      ok: result.ok,
      summary: result.summary,
      results: result.results || [],
      finishedAt: new Date().toLocaleString("ja-JP"),
    });
  }

  async function collectItemDetail(msg) {
    if (itemCollecting) return;
    itemCollecting = true;
    const workId = String((msg.work && msg.work.work_id) || msg.work_id || "");
    C.state.jobId = msg.jobId;
    // この作品だけの失敗 (ジョブは止めず、結果として返す)
    const itemFail = (reason) => ({
      ok: true,
      summary: "Komiflo 作品詳細: " + reason,
      results: [{ source: SOURCE, work_id: workId, ok: false, reason }],
    });
    try {
      C.createOverlay("統合蔵書コレクター: Komiflo 作品詳細");
      C.checkStopConditions(document, location.href);
      const m = location.pathname.match(ITEM_RE);
      if (!m || m[1] !== workId) {
        finishItemStep(itemFail("作品ページへ遷移できませんでした"));
        return;
      }
      if (!(await C.checkJob(ITEM_SOURCE, msg.jobId))) {
        // ワーカーの登録簿に無い開始 (取り消された開始など) では
        // 完了通知を送らずに静かに終わる
        C.removeOverlay();
        return;
      }
      C.reportProgress(ITEM_SOURCE, "作品ページの描画を待っています…", 0);
      const rendered = await waitForItemRender();
      if (!rendered) {
        finishItemStep(itemFail("作品情報が描画されませんでした"));
        return;
      }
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
      finishItemStep({
        ok: true,
        summary: applied.ok
          ? "Komiflo 作品詳細を取り込みました"
          : "Komiflo 作品詳細の取り込みに失敗しました: " + applied.reason,
        results: [
          {
            source: SOURCE,
            work_id: workId,
            ok: applied.ok,
            reason: applied.reason || "",
          },
        ],
      });
    } catch (e) {
      // 停止条件とキャンセルはジョブ全体を止める (LC_DONE は ok:false)
      if (e instanceof C.CancelError) {
        finishItemStep({ ok: false, summary: "キャンセルされました。" });
      } else if (e instanceof C.StopError) {
        finishItemStep({
          ok: false,
          summary: "停止条件に遭遇したため中止しました: " + e.reason,
        });
      } else {
        finishItemStep({
          ok: false,
          summary:
            "エラーで中止しました: " + (e && e.message ? e.message : String(e)),
        });
      }
    } finally {
      itemCollecting = false;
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
    // ページ遷移で再読み込みされた場合、目録ジョブがあれば継続する
    (async () => {
      if (!(await loadJob())) return;
      resumeOnLoad(() => advanceCatalog());
    })();
  } else if (ITEM_RE.test(location.pathname)) {
    // 作品詳細の単品収集: ワーカーが作品ページへ遷移させてから
    // LC_START (対象の work つき) を送ってくる。通常の作品ページ
    // 表示では何もしない (開始メッセージが来た場合だけ動く)。
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== "LC_START" || msg.source !== ITEM_SOURCE) return;
      // ワーカー発行のジョブ ID を伴わない開始は受け付けない
      if (!msg.jobId || typeof msg.jobId !== "string") return;
      if (msg.work && msg.work.source !== SOURCE) return;
      if (!msg.work && !msg.work_id) return;
      collectItemDetail(msg);
    });
  }
})();
