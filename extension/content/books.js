"use strict";
/*
 * FANZAブックス (book.dmm.co.jp/shelf/) 収集
 *
 * 一覧は購入日の新しい順・20件/ページの番号式ページネーション。
 * ページネーション UI には href が無く JS 駆動で遷移するため、href からは
 * 次ページを辿れない。1ページ目を現在の DOM から取り、2ページ目以降は
 * URL の page パラメータ (?page=N) を組み立てて同一オリジンの
 * fetch + DOMParser で辿る。
 * 一覧で取れるのは表紙・タイトル・著者・商品リンクのみで、購入日は無いため空にする。
 * work_id は商品リンク /product/{数字}/{コード}/ のコード側。
 */
(function () {
  const C = window.__lcCore;
  if (!C) return;
  const SOURCE = "fanza_books";
  const PAGE_SIZE = 20; // 本棚は20件/ページ (総ページ数 = ceil(総件数 / 20))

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

  // 次ページの URL を組み立てる。ページネーション UI は href を持たない
  // JS 駆動のため、現在の URL の page パラメータを付け替える
  // (page 以外のクエリパラメータは保持する)。
  function buildPageUrl(baseUrl, pageNum) {
    const u = new URL(baseUrl);
    u.searchParams.set("page", String(pageNum));
    return u.href;
  }

  async function collect() {
    C.checkStopConditions(document, location.href);
    const rows = new Map();
    const total = readTotal(document);
    const expectedPages = total ? Math.ceil(total / PAGE_SIZE) : null;
    // 想定ページ数 + 余裕分で打ち切る (総件数不明時は絶対上限のみ)
    const pageCap = expectedPages ? Math.min(expectedPages + 5, 200) : 200;

    let noGrowth = 0;
    for (let page = 1; page <= pageCap; page += 1) {
      C.checkCancelled();
      const doc =
        page === 1 ? document : await C.fetchPage(buildPageUrl(location.href, page));
      const before = rows.size;
      extractPage(doc, rows);
      noGrowth = rows.size === before ? noGrowth + 1 : 0;
      const totalText = total ? " / 全" + total + "件" : "";
      C.reportProgress(SOURCE, page + "ページ目を取得… 累計 " + rows.size + "件" + totalText, rows.size);

      // 総件数に到達したら終了
      if (total && rows.size >= total) break;
      // 新規が増えないページが2回続いたら打ち切る。想定最終ページ以降の
      // 空ページでもこの条件で止まる。総件数不明時はこれが主たる終了条件で、
      // 総件数既知で想定より早く増えなくなった場合は構造変化とみなす。
      if (page > 1 && noGrowth >= 2) break;
      if (page < pageCap) await C.pace(600);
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
