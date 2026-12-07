"use strict";
/*
 * FANZAブックス (book.dmm.co.jp/shelf/) 収集
 *
 * 一覧は購入日の新しい順・20件/ページの番号式ページネーション。
 * 本棚はクライアント側で描画されるため、fetch した HTML には商品
 * リンクが含まれず、fetch + DOMParser では1ページも取れない (実地で
 * 確認)。そのため DLsite / Komiflo と同じく、実際に ?page=N へタブ
 * 遷移して描画済み DOM から読む方式にする。ページネーション UI は
 * href を持たない JS 駆動なので、遷移先 URL は page パラメータを
 * 付け替えて組み立てる。
 * 進捗は拡張機能側ストレージ (chrome.storage.session) に保持して
 * 遷移をまたいで継続する。ページ自身のストレージには置かない
 * (サイト側スクリプトからジョブを偽造されないようにするため)。
 * 再開にはサービスワーカー発行のジョブ ID の照合を通す。
 * 一覧で取れるのは表紙・タイトル・著者・商品リンクのみで、購入日は
 * 無いため空にする。work_id は商品リンク /product/{数字}/{コード}/
 * のコード側。抽出は「全○件」カウンタから辿れる所蔵グリッド内に
 * 限る (グリッドを特定できない場合は文書全体にフォールバックする)。
 * 所蔵作品の判定は、商品リンクと所蔵マーカー (同じコードへの
 * レビュー作成リンク /review/add/{code}/ か、#tab3 付き商品リンク)
 * を別々に集め、コードの突き合わせで行う (判定は lib/books.js の
 * pairOwnedWorks)。v1.4.3 では両者が同じカード要素内にある前提で
 * 商品リンクから祖先を遡ったが、実ページではその前提が成り立たず
 * 0件になったため、この分離方式に改めた。ページ下部の「最近チェック
 * した作品」カルーセルのカードにはマーカーが無いため、未所蔵の
 * 宣伝タイルは拾わない (所蔵作品がカルーセルにも出る場合はグリッド
 * 側の商品情報が使われる)。マーカーが1つも見つからず所蔵が決まら
 * ない場合は、従来方式 (商品リンクを全件採用) に倒して取りこぼしを
 * 防ぎ、その旨を完了メッセージに残す。
 * 著者はリンクではなくプレーンテキストで出るため、クラス名やリンク
 * 先のヒューリスティクスでは取れない。所蔵マーカーのアンカーから
 * 祖先を遡り、タイトルを含む最小の部分木をカード相当とみなして、
 * その中のリーフテキストを文書順に走査して拾う (判定は lib/books.js
 * の creatorFromLeafTexts)。
 */
(function () {
  const C = window.__lcCore;
  const B = window.__lcBooks;
  if (!C || !B) return;
  const SOURCE = "fanza_books";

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

  // 商品リンク (/product/ を含むアンカー) の数。描画完了の目安に使う。
  // 判定は文書全体を対象にする (描画の安定を見るだけなので、グリッド
  // 外のリンクが混ざっても差し支えない)。
  function productAnchorCount() {
    let n = 0;
    for (const a of document.querySelectorAll('a[href*="/product/"]')) {
      if (B.productCodeFromHref(a.getAttribute("href") || "")) n += 1;
    }
    return n;
  }

  // ルート要素以下にある有効な商品リンクの数
  function countValidAnchors(root) {
    let n = 0;
    for (const a of root.querySelectorAll('a[href*="/product/"]')) {
      if (B.productCodeFromHref(a.getAttribute("href") || "")) n += 1;
    }
    return n;
  }

  // 「全○件」のカウンタを含むテキストノードの親要素を探す
  function findCounterElement(doc) {
    if (!doc.body) return null;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (/全\s*[\d,]+\s*件/.test(node.nodeValue || "")) {
        return node.parentElement;
      }
    }
    return null;
  }

  /*
   * 所蔵グリッドのルート要素を探す。カウンタ要素から祖先を遡り、
   * 有効な商品リンクを10件以上含む最初の要素をグリッドとみなす。
   * 抽出をこの範囲に限ることで、グリッド外の宣伝タイル (無料の
   * 立ち読み等) を所蔵作品として拾わない。カウンタや該当する祖先が
   * 見つからなければ null を返し、呼び出し側は文書全体を対象にする
   * (フォールバック)。
   */
  function findGridRoot(doc) {
    const counter = findCounterElement(doc);
    if (!counter) return null;
    let node = counter;
    for (let i = 0; i < 15 && node && node.nodeType === 1; i++) {
      if (countValidAnchors(node) >= 10) return node;
      node = node.parentElement;
    }
    return null;
  }

  /*
   * 本棚の描画が終わるまで待つ。商品リンクが出て、数が安定したら
   * 完了とする (遅れて流れ込む描画の途中で抽出しないため)。
   * リンクが1つも出ないままなら制限時間いっぱい待って false を返す
   * (空の本棚や、想定外のページでは抽出結果が0件として扱われる)。
   */
  async function waitForRender() {
    let last = -1;
    let stable = 0;
    for (let waited = 0; waited < 20000; waited += 400) {
      C.checkCancelled();
      const n = productAnchorCount();
      if (n > 0 && n === last) {
        stable += 1;
        if (stable >= 2) return true;
      } else {
        stable = 0;
        last = n;
      }
      await C.sleep(400);
    }
    return productAnchorCount() > 0;
  }

  // ルート内のリーフ要素 (子要素を持たない要素) のテキストを文書順に
  // 集める。各エントリは { text, isLink } (リンク内包かどうか)。
  function leafTextEntries(root) {
    const entries = [];
    if (!root.querySelectorAll) return entries;
    for (const el of root.querySelectorAll("*")) {
      if (el.children && el.children.length > 0) continue;
      const tag = el.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "IMG") continue;
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      entries.push({ text, isLink: !!el.closest("a") });
    }
    return entries;
  }

  /*
   * 抽出範囲内の商品リンクから商品マップを作る。コードの初出が優先
   * だが、タイトル・表紙が空のエントリは後の出現で補う (タイトル
   * だけのアンカーが画像アンカーより先に来る場合があるため)。
   * 戻り値: { products (出現順の配列), byCode (Map), anchors (有効な
   * 商品リンクの総数。重複を含む) }
   */
  function collectProducts(scope) {
    const products = [];
    const byCode = new Map();
    let anchors = 0;
    for (const a of scope.querySelectorAll('a[href*="/product/"]')) {
      const href = a.getAttribute("href") || "";
      // 商品コードの判定と小文字化は lib/books.js の productCodeFromHref
      // (アンダースコア入りコード dmmmg_3790 等を通し、数字を含まない
      // "volumes" のようなセグメントは弾く。lib/model.js の
      // normaliseWorkId と同じく小文字に統一し、ストア側でも同じ
      // 正規化がかかる二重防御)
      const code = B.productCodeFromHref(href);
      if (!code) continue;
      anchors += 1;

      const img = a.querySelector ? a.querySelector("img") : null;
      let title = "";
      if (img && img.getAttribute("alt")) title = img.getAttribute("alt").trim();
      if (!title) title = (a.getAttribute("title") || a.textContent || "").trim();
      let cover = "";
      if (img) {
        cover = img.getAttribute("data-src") || img.getAttribute("src") || "";
        if (cover) {
          try {
            cover = new URL(cover, location.href).href;
          } catch (e) {
            cover = "";
          }
        }
      }

      const existing = byCode.get(code);
      if (existing) {
        if (!existing.title && title) existing.title = title;
        if (!existing.cover_url && cover) existing.cover_url = cover;
        continue;
      }
      let detail = href;
      try {
        const u = new URL(href, location.href);
        u.hash = ""; // #tab3 等の断片は作品 URL には不要
        detail = u.href;
      } catch (e) {
        /* そのまま使う */
      }
      const entry = { code, title, cover_url: cover, detail_url: detail };
      byCode.set(code, entry);
      products.push(entry);
    }
    return { products, byCode, anchors };
  }

  /*
   * 文書全体から所蔵マーカーのアンカーをコード別に集める。所蔵の
   * 判定自体は pairOwnedWorks が href の一覧から行うので、ここでは
   * 著者抽出の起点になるアンカー要素 (コードごとに初出のもの) と、
   * 判定に渡す href の一覧を返す。
   * - レビュー作成リンク /review/add/{code}/ (優先)
   * - 「単行本一覧」リンク /product/{数字}/{code}/#tab3 (商品マップに
   *   あるコードのものだけ)
   * 「最近チェックした作品」カルーセルのカードにはどちらも無い。
   */
  function collectMarkerAnchors(doc, byCode) {
    const review = new Map();
    const tab3 = new Map();
    const hrefs = [];
    for (const a of doc.querySelectorAll("a[href]")) {
      const h = a.getAttribute("href") || "";
      hrefs.push(h);
      const rc = B.reviewCodeFromHref(h);
      if (rc) {
        if (!review.has(rc)) review.set(rc, a);
        continue;
      }
      if (h.includes("#tab3")) {
        const code = B.productCodeFromHref(h.split("#")[0]);
        if (code && byCode.has(code) && !tab3.has(code)) tab3.set(code, a);
      }
    }
    return { hrefs, review, tab3 };
  }

  // 部分木の中から著者を拾う。まず従来のヒューリスティクス (author 系
  // クラス / 著者系リンク) を試し、取れなければリーフテキスト走査で
  // 拾う (著者はプレーンテキストで出るため、通常は後者が効く)
  function creatorInSubtree(root, title) {
    let creator = "";
    const authorEl = root.querySelector
      ? root.querySelector('[class*="author"], [class*="artist"], [class*="creator"]')
      : null;
    if (authorEl) creator = authorEl.textContent.trim();
    if (!creator && root.querySelectorAll) {
      for (const link of root.querySelectorAll("a")) {
        const lh = link.getAttribute("href") || "";
        if (/author|artist/.test(lh)) {
          creator = link.textContent.trim();
          if (creator) break;
        }
      }
    }
    if (!creator) {
      creator = B.creatorFromLeafTexts(leafTextEntries(root), title);
    }
    return creator;
  }

  /*
   * 所蔵マーカーのアンカーから祖先を遡り、タイトルを正確に含む最小の
   * 部分木をカード相当とみなして著者を拾う。商品リンクとマーカーが
   * 近い祖先を共有しなくても、マーカー側から辿ればカードの情報
   * ブロックに届く想定。どの階層にもタイトルが無ければ4階層目の
   * 部分木で試し、それも無ければ "" を返す。
   */
  function creatorFromMarkerAnchor(anchor, title) {
    if (!anchor) return "";
    const wanted = String(title || "").replace(/\s+/g, " ").trim();
    let node = anchor;
    let level4 = null;
    for (let level = 0; level <= 12 && node && node.nodeType === 1; level += 1) {
      if (level === 4) level4 = node;
      if (wanted) {
        const texts = leafTextEntries(node).map((e) => e.text);
        if (texts.includes(wanted)) return creatorInSubtree(node, title);
      }
      node = node.parentElement;
    }
    if (level4) return creatorInSubtree(level4, title);
    return "";
  }

  function toRow(p, creator) {
    return {
      source: SOURCE,
      work_id: p.code,
      title: p.title,
      creator,
      category: "",
      purchase_date: "", // 一覧には無い (詳細ページの拡張メタ収集で埋める項目)
      cover_url: p.cover_url,
      detail_url: p.detail_url,
    };
  }

  /*
   * 現在の文書から作品行を取り出す。商品リンク (グリッド内) と
   * 所蔵マーカー (文書全体) を別々に集め、コードの突き合わせで
   * 所蔵作品を決めるため、カードの DOM 構造には依存しない。
   * 戻り値は { rows, diag }。diag は診断用の件数で、0件終了時の
   * メッセージにそのまま使える形にしてある。所蔵が1件も決まら
   * なければ従来方式 (商品を全件採用、著者なし) に倒し、
   * diag.fallback を立てる。行のマージは lib/books.js の mergeRows。
   */
  function extractPage(doc) {
    const scope = findGridRoot(doc) || doc;
    const collected = collectProducts(scope);
    const markers = collectMarkerAnchors(doc, collected.byCode);
    const pairing = B.pairOwnedWorks(collected.products, markers.hrefs);
    const diag = Object.assign(
      { productAnchors: collected.anchors },
      pairing.counts
    );
    const rows = [];
    if (pairing.fallback) {
      for (const p of collected.products) rows.push(toRow(p, ""));
      return { rows, diag };
    }
    for (const code of pairing.ownedCodes) {
      const p = collected.byCode.get(code);
      const anchor = markers.review.get(code) || markers.tab3.get(code);
      rows.push(toRow(p, creatorFromMarkerAnchor(anchor, p.title)));
    }
    return { rows, diag };
  }

  let advancing = false;

  async function advance() {
    if (advancing) return;
    advancing = true;
    const job = await loadJob();
    if (!job) {
      advancing = false;
      return;
    }
    // 再開は、ワーカーの登録簿でジョブが有効な場合だけ (ページ側から
    // 仕込まれた状態では決して再開しない)
    if (!(await C.checkJob(SOURCE, job.jobId))) {
      await saveJob(null);
      advancing = false;
      return;
    }
    C.state.jobId = job.jobId;
    C.createOverlay("統合蔵書コレクター: FANZAブックス");
    try {
      C.checkStopConditions(document, location.href);
      const currentPage = B.parsePageParam(location.href);
      const targetPage = job.nextPage || 1;
      if (currentPage !== targetPage) {
        // 処理すべきページと現在地がずれている (開始直後の遷移競合や
        // 手動のページ移動) 場合は、処理すべきページへ遷移し直す。
        // 続きは遷移先でスクリプトが再実行されて行う。
        C.updateOverlay("本棚 " + targetPage + "ページ目へ移動します…");
        await C.pace(500);
        location.href = B.buildPageUrl(location.href, targetPage);
        return;
      }
      C.updateOverlay("本棚 " + currentPage + "ページ目を描画待ち…");
      await waitForRender();
      const rows = job.rows || {};
      const before = Object.keys(rows).length;
      const extracted = extractPage(document);
      // 診断用の件数は最新のページのもので上書きし、フォールバックは
      // 1ページでも発生したら完了メッセージに残す
      job.diag = extracted.diag;
      if (extracted.diag.fallback) job.fallback = true;
      const added = B.mergeRows(rows, extracted.rows);
      job.rows = rows;
      const total = B.parseTotal(
        (document.body && document.body.textContent) || ""
      );
      if (total != null) job.total = total;
      const count = before + added;
      const noGrowth = added === 0 ? (job.noGrowth || 0) + 1 : 0;
      job.noGrowth = noGrowth;
      const totalText = job.total ? " / 全" + job.total + "件" : "";
      C.reportProgress(
        SOURCE,
        currentPage + "ページ目を取得… 累計 " + count + "件" + totalText,
        count
      );
      const decision = B.decideAfterPage({
        count,
        total: job.total != null ? job.total : null,
        currentPage,
        noGrowth,
      });
      if (decision.done) return finish(job);
      job.nextPage = decision.nextPage;
      await saveJob(job);
      await C.pace(600);
      location.href = B.buildPageUrl(location.href, decision.nextPage);
    } catch (e) {
      await saveJob(null);
      advancing = false;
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

  async function finish(job) {
    // 保存済みオブジェクトをそのまま転送せず、正規の列だけに作り直す
    const list = C.rebuildRows(Object.values(job.rows || {}), SOURCE);
    await saveJob(null);
    advancing = false;
    if (list.length === 0) {
      // 次の失敗が自己診断できるよう、最終ページの抽出診断 (商品
      // リンク数・コード種数・マーカー数) を文面に含める
      const d = job.diag || {};
      const summary =
        "作品が1件も取れませんでした（商品リンク" + (d.productAnchors || 0) +
        "件・コード" + (d.distinctCodes || 0) + "種・マーカー review " +
        (d.reviewMarkers || 0) + "件/tab3 " + (d.tab3Markers || 0) +
        "件）。ページ構造が変わっている可能性があります。";
      C.finishOverlay(summary, true);
      C.saveResult({ source: SOURCE, ok: false, summary, finishedAt: new Date().toLocaleString("ja-JP") });
      return;
    }
    C.downloadCsv(SOURCE, list);
    const imp = await C.importRows(list);
    const totalText = job.total ? " (総件数表示: " + job.total + "件)" : "";
    const fallbackNote = job.fallback
      ? "（所蔵マーカーが検出できなかったため従来方式で取得しました。宣伝タイルが混ざる場合があります）"
      : "";
    const summary =
      "完了: FANZAブックス " + list.length + "件を CSV に保存しました" + totalText +
      "。件数が総件数表示と一致するか確認してください。購入日は一覧に無いため空欄です。" +
      fallbackNote +
      C.importSummary(imp);
    C.finishOverlay(summary, false);
    C.saveResult({ source: SOURCE, ok: true, summary, finishedAt: new Date().toLocaleString("ja-JP") });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "LC_START" || msg.source !== SOURCE) return;
    // ワーカー発行のジョブ ID を伴わない開始は受け付けない
    if (!msg.jobId || typeof msg.jobId !== "string") return;
    (async () => {
      const existing = await loadJob();
      if (existing && existing.jobId === msg.jobId) return; // 実行中 (再送)
      C.state.jobId = msg.jobId;
      await saveJob({ jobId: msg.jobId, nextPage: 1, rows: {} });
      advance();
    })();
  });

  // ページ遷移で再読み込みされた場合、ジョブがあれば継続する
  (async () => {
    if (!(await loadJob())) return;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => advance());
    } else {
      advance();
    }
  })();
})();
