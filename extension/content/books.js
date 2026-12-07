"use strict";
/*
 * FANZAブックス (book.dmm.co.jp/shelf/) 収集
 *
 * 一覧は購入日の新しい順・番号式ページネーション。1ページ目を現在の DOM から、
 * 2ページ目以降を同一オリジンの fetch + DOMParser で辿る。
 * 一覧で取れるのは表紙・タイトル・著者・商品リンクのみで、購入日は無いため空にする。
 * work_id は商品リンク /product/{数字}/{コード}/ のコード側。
 */
(function () {
  const C = window.__lcCore;
  if (!C) return;
  const SOURCE = "fanza_books";

  const PRODUCT_RE = /\/product\/\d+\/([a-z0-9]+)\//i;

  // 1ページ分の文書から作品行を取り出す。rows は Map (work_id → 行)。
  function extractPage(doc, rows) {
    const anchors = doc.querySelectorAll('a[href*="/product/"]');
    for (const a of anchors) {
      const href = a.getAttribute("href") || "";
      const m = href.match(PRODUCT_RE);
      if (!m) continue;
      // コードの大文字小文字ゆれで Map キーが分かれて二重行にならないよう、
      // 抽出時点で小文字に統一する (lib/model.js の normaliseWorkId と同じ規則。
      // ストア側でも同じ正規化がかかる二重防御)
      const workId = m[1].toLowerCase();
      if (rows.has(workId)) continue;

      // 商品リンクを含むアイテムコンテナ (画像を含む階層まで遡る)
      let container = a;
      for (let i = 0; i < 6 && container.parentElement; i++) {
        if (container.querySelector && container.querySelector("img")) break;
        container = container.parentElement;
      }
      const img = container.querySelector ? container.querySelector("img") : null;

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

      // 著者: コンテナ内の author 系要素、または商品リンク以外の著者系リンク
      let creator = "";
      const authorEl = container.querySelector
        ? container.querySelector('[class*="author"], [class*="artist"], [class*="creator"]')
        : null;
      if (authorEl) creator = authorEl.textContent.trim();
      if (!creator && container.querySelectorAll) {
        for (const link of container.querySelectorAll("a")) {
          if (link === a) continue;
          const lh = link.getAttribute("href") || "";
          if (/author|artist|label|series/.test(lh)) {
            creator = link.textContent.trim();
            if (creator) break;
          }
        }
      }

      let detail = href;
      try {
        detail = new URL(href, location.href).href;
      } catch (e) {
        /* そのまま使う */
      }

      rows.set(workId, {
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
  }

  // 「全X件」の総件数表示を読む (取れなければ null)
  function readTotal(doc) {
    const text = (doc.body && doc.body.textContent) || "";
    const m = text.match(/全\s*([\d,]+)\s*件/);
    return m ? parseInt(m[1].replace(/,/g, ""), 10) : null;
  }

  // 次ページへの URL を探す。見つからなければ null。
  function findNextPageUrl(doc, currentUrl, visited) {
    const cur = new URL(currentUrl);
    const currentPage = parseInt(cur.searchParams.get("page") || "1", 10) || 1;
    let maxPage = currentPage;
    let plusOneUrl = null;

    for (const a of doc.querySelectorAll("a[href]")) {
      let u;
      try {
        u = new URL(a.getAttribute("href"), currentUrl);
      } catch (e) {
        continue;
      }
      if (u.origin !== cur.origin || u.pathname !== cur.pathname) continue;
      const label = (a.textContent || "").trim();
      if (a.getAttribute("rel") === "next" || /^(次へ|次ページ|›|»)/.test(label)) {
        if (!visited.has(u.href)) return u.href;
      }
      const p = u.searchParams.get("page");
      if (p !== null) {
        const n = parseInt(p, 10);
        if (!isNaN(n)) {
          if (n > maxPage) maxPage = n;
          if (n === currentPage + 1) plusOneUrl = u.href;
        }
      }
    }
    if (plusOneUrl && !visited.has(plusOneUrl)) return plusOneUrl;
    // ページ番号リンクから総ページ数が分かり、まだ続きがある場合のみ組み立てる
    if (maxPage > currentPage) {
      const next = new URL(currentUrl);
      next.searchParams.set("page", String(currentPage + 1));
      if (!visited.has(next.href)) return next.href;
    }
    return null;
  }

  async function collect() {
    C.checkStopConditions(document, location.href);
    const rows = new Map();
    const visited = new Set();
    const total = readTotal(document);

    let url = location.href;
    let page = 0;
    let noGrowth = 0;
    while (url) {
      C.checkCancelled();
      page += 1;
      const doc = page === 1 ? document : await C.fetchPage(url);
      visited.add(url);
      const before = rows.size;
      extractPage(doc, rows);
      noGrowth = rows.size === before ? noGrowth + 1 : 0;
      const totalText = total ? " / 全" + total + "件" : "";
      C.reportProgress(SOURCE, page + "ページ目を取得… 累計 " + rows.size + "件" + totalText, rows.size);

      if (total && rows.size >= total) break;
      // 新規が増えないページが2回続いたら構造変化とみて打ち切る (1回では判断しない)
      if (page > 1 && noGrowth >= 2) break;
      if (page >= 200) break; // 安全上限
      const next = findNextPageUrl(doc, url, visited);
      if (!next) break;
      url = next;
      await C.pace(600);
    }

    const list = Array.from(rows.values());
    if (list.length === 0) {
      throw new C.StopError("作品が1件も取れませんでした。ページ構造が変わっている可能性があります。");
    }
    C.downloadCsv(SOURCE, list);
    const imp = await C.importRows(list);
    const totalText = total ? " (総件数表示: " + total + "件)" : "";
    return (
      "完了: FANZAブックス " + list.length + "件を CSV に保存しました" + totalText +
      "。件数が総件数表示と一致するか確認してください。購入日は一覧に無いため空欄です。" +
      C.importSummary(imp)
    );
  }

  C.listenForStart(SOURCE, "FANZAブックス", collect);
})();
