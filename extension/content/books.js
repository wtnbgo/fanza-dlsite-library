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
 * さらに所蔵作品の確定にはカード内の所蔵マーカー (同じコードへの
 * レビュー作成リンク /review/add/{code}/ か、#tab3 付き商品リンク)
 * を必須とする。ページ下部の「最近チェックした作品」カルーセルの
 * カードにはこのマーカーが無いため、未所蔵の宣伝タイルはもちろん、
 * カルーセル側のカードは (所蔵作品のものでも) ここでは拾わない
 * (グリッド側が文書順で先に来て拾う)。
 * 著者はリンクではなくプレーンテキストで出るため、クラス名やリンク
 * 先のヒューリスティクスでは取れない。カード内のリーフテキストを
 * 文書順に走査して拾う (判定は lib/books.js の creatorFromLeafTexts)。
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

  /*
   * 所蔵マーカー: そのコードの作品を所蔵している場合にだけカード内に
   * 現れるリンク。実地で確認したのは次の2種:
   * - レビュー作成リンク https://book.dmm.co.jp/review/add/{code}/
   * - 「単行本一覧」リンク /product/{数字}/{code}/#tab3
   * 「最近チェックした作品」カルーセルのカードにはどちらも無い。
   */
  function hasOwnershipMarker(root, code) {
    if (!root.querySelectorAll) return false;
    for (const a of root.querySelectorAll("a[href]")) {
      const h = a.getAttribute("href") || "";
      if (h.includes("/review/add/" + code + "/")) return true;
      if (h.includes("#tab3") && B.productCodeFromHref(h) === code) return true;
    }
    return false;
  }

  /*
   * 商品リンクから祖先を遡り、同じコードの所蔵マーカーを含む最小の
   * 部分木をカードのルートとする。マーカーが見つからなければ、その
   * リンクは所蔵カードのものではない (カルーセルの宣伝タイル等)
   * ので null を返して除外する。
   */
  function findCardRoot(anchor, code) {
    let node = anchor;
    for (let i = 0; i < 8 && node && node.nodeType === 1; i++) {
      if (hasOwnershipMarker(node, code)) return node;
      node = node.parentElement;
    }
    return null;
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

  // 現在の文書から作品行を取り出す (このページで初出のものだけ、
  // 先勝ち)。戻り値は行の配列で、マージは lib/books.js の mergeRows。
  // 抽出範囲は所蔵グリッド内のみ (グリッドが特定できなければ文書
  // 全体) とし、さらにカード単位で所蔵マーカーを必須とする。
  function extractPage(doc) {
    const out = [];
    const seen = new Set();
    const scope = findGridRoot(doc) || doc;
    const anchors = scope.querySelectorAll('a[href*="/product/"]');
    for (const a of anchors) {
      const href = a.getAttribute("href") || "";
      // 商品コードの判定と小文字化は lib/books.js の productCodeFromHref
      // (アンダースコア入りコード dmmmg_3790 等を通し、数字を含まない
      // "volumes" のようなセグメントは弾く。lib/model.js の
      // normaliseWorkId と同じく小文字に統一し、ストア側でも同じ
      // 正規化がかかる二重防御)
      const workId = B.productCodeFromHref(href);
      if (!workId) continue;
      if (seen.has(workId)) continue;

      // 所蔵マーカーのあるカードだけを所蔵作品として取り出す
      const card = findCardRoot(a, workId);
      if (!card) continue;
      seen.add(workId);

      const img = card.querySelector ? card.querySelector("img") : null;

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

      // 著者: まず従来のヒューリスティクス (author 系クラス / 著者系
      // リンク) を試し、取れなければカード内のリーフテキスト走査で
      // 拾う (著者はプレーンテキストで出るため、通常は後者が効く)
      let creator = "";
      const authorEl = card.querySelector
        ? card.querySelector('[class*="author"], [class*="artist"], [class*="creator"]')
        : null;
      if (authorEl) creator = authorEl.textContent.trim();
      if (!creator && card.querySelectorAll) {
        for (const link of card.querySelectorAll("a")) {
          if (link === a) continue;
          const lh = link.getAttribute("href") || "";
          if (/author|artist/.test(lh)) {
            creator = link.textContent.trim();
            if (creator) break;
          }
        }
      }
      if (!creator) {
        creator = B.creatorFromLeafTexts(leafTextEntries(card), title);
      }

      let detail = href;
      try {
        const u = new URL(href, location.href);
        u.hash = ""; // #tab3 等の断片は作品 URL には不要
        detail = u.href;
      } catch (e) {
        /* そのまま使う */
      }

      out.push({
        source: SOURCE,
        work_id: workId,
        title,
        creator,
        category: "",
        purchase_date: "", // 一覧には無い (詳細ページの拡張メタ収集で埋める項目)
        cover_url: cover,
        detail_url: detail,
      });
    }
    return out;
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
      const added = B.mergeRows(rows, extractPage(document));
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
      const summary = "作品が1件も取れませんでした。ページ構造が変わっている可能性があります。";
      C.finishOverlay(summary, true);
      C.saveResult({ source: SOURCE, ok: false, summary, finishedAt: new Date().toLocaleString("ja-JP") });
      return;
    }
    C.downloadCsv(SOURCE, list);
    const imp = await C.importRows(list);
    const totalText = job.total ? " (総件数表示: " + job.total + "件)" : "";
    const summary =
      "完了: FANZAブックス " + list.length + "件を CSV に保存しました" + totalText +
      "。件数が総件数表示と一致するか確認してください。購入日は一覧に無いため空欄です。" +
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
