"use strict";
/*
 * FANZA同人 (www.dmm.co.jp/dc/-/mylibrary/) 収集
 *
 * 購入済み一覧は画面左の細いカラムのみ (中央のストア表示は対象外)。
 * カラム内は遅延読み込みのため、最下部までスクロール → 待ち → 再計測を、
 * 「複数回スクロールしても増えない」まで繰り返す (1回で終端と判断しない)。
 * 各項目: サムネイル、形式ラベル、タイトル、サークル名、購入日 (日付見出しで
 * グループ化)、リンク (product_id=d_XXXXXX が work_id)。
 */
(function () {
  const C = window.__lcCore;
  if (!C) return;
  const SOURCE = "fanza_doujin";

  const PRODUCT_ID_RE = /product_id=(d_\d+)/i;
  // 形式ラベル (長いものから照合する)
  const FORMAT_LABELS = [
    "コミック・一部AI",
    "ゲーム・一部AI",
    "コミック・AI",
    "CG・AI",
    "コミック",
    "ゲーム",
    "動画",
    "ボイス",
    "CG",
  ];

  function itemAnchors() {
    const out = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href") || "";
      if (PRODUCT_ID_RE.test(href)) out.push(a);
    }
    return out;
  }

  // アイテムリンク群を含むスクロール可能なカラムを探す
  function findScrollContainer() {
    const anchors = itemAnchors();
    if (!anchors.length) return document.scrollingElement || document.documentElement;
    let node = anchors[0];
    let best = null;
    while (node && node !== document.body) {
      if (node.scrollHeight > node.clientHeight + 50 && node.clientHeight > 100) {
        best = node;
        break;
      }
      node = node.parentElement;
    }
    return best || document.scrollingElement || document.documentElement;
  }

  function matchFormat(text) {
    if (!text) return "";
    for (const label of FORMAT_LABELS) {
      if (text.includes(label)) return label;
    }
    return "";
  }

  function coverFallback(workId, format) {
    if (/^コミック/.test(format)) {
      return "https://pics.dmm.co.jp/digital/comic/" + workId + "/" + workId + "jp-001.jpg";
    }
    if (/^ゲーム/.test(format)) {
      return "https://pics.dmm.co.jp/digital/game/" + workId + "/" + workId + "jp-001.jpg";
    }
    if (/^ボイス/.test(format)) {
      return "https://doujin-assets.dmm.co.jp/digital/voice/" + workId + "/" + workId + "pr.jpg";
    }
    if (format) {
      // CG / CG・AI / 動画 など
      return "https://doujin-assets.dmm.co.jp/digital/cg/" + workId + "/" + workId + "pr.jpg";
    }
    return "";
  }

  // 要素内に含まれるアイテム ID の種類数 (重複リンクは1件として数える)
  function countItemIds(node) {
    if (!node.querySelectorAll) return 1;
    const ids = new Set();
    for (const link of node.querySelectorAll("a[href]")) {
      const mm = (link.getAttribute("href") || "").match(PRODUCT_ID_RE);
      if (mm) ids.add(mm[1].toLowerCase());
    }
    return ids.size;
  }

  /*
   * アイテムコンテナを決める。祖先を遡るが、別のアイテムを含む
   * 階層へは決して入らない (入った時点で打ち切り、その手前を使う)。
   * 共有コンテナまで遡ると、最初のアイテムのサークル名が他の
   * アイテムへ伝播する (DLsite 収集で実際に起きた 2026-12-07 の
   * 事故と同型のため、こちらも同じ防御に揃える)。
   */
  function singleItemContainer(a) {
    let container = a;
    for (let i = 0; i < 12 && container.parentElement; i++) {
      const hasImg = container.querySelector && container.querySelector("img");
      const hasLabel = container.querySelector && container.querySelector('[class*="icon"], [class*="label"], [class*="type"], [class*="format"]');
      if (hasImg || hasLabel) break;
      const parent = container.parentElement;
      if (countItemIds(parent) > 1) break;
      container = parent;
    }
    return container;
  }

  // コンテナ内のリーフテキスト (テキストノード) を文書順に集める。
  // カードの子要素はそれぞれ独立したテキストノード列になるため、
  // アンカー全体の textContent (区切りなし連結) と違い、要素単位で
  // 形式ラベル/タイトル/サークル名を分離できる
  function leafTextsOf(container) {
    const out = [];
    if (!container || !document.createTreeWalker) return out;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") {
          return NodeFilter.FILTER_REJECT;
        }
        return node.nodeValue && node.nodeValue.trim()
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    });
    let n;
    while ((n = walker.nextNode())) {
      out.push(n.nodeValue.replace(/\s+/g, " ").trim());
    }
    return out;
  }

  function extractItems(rows) {
    for (const a of itemAnchors()) {
      const href = a.getAttribute("href") || "";
      const m = href.match(PRODUCT_ID_RE);
      if (!m) continue;
      // 接頭辞の大文字小文字ゆれ (D_… 等) で Map キーが分かれないよう小文字に
      // 統一する (lib/model.js の normaliseWorkId と同じ規則。数字部は不変)
      const workId = m[1].toLowerCase();
      if (rows.has(workId)) continue;

      // アイテムコンテナ (この作品だけを含む階層まで遡る)
      const container = singleItemContainer(a);
      const img = container.querySelector ? container.querySelector("img") : null;

      // サークル名: コンテナ内のサークル系リンク、または circle 系要素
      // (タイトル整形で混入セグメントの判定に使うため、タイトルより先に取る)
      let creator = "";
      const circleEl = container.querySelector
        ? container.querySelector('[class*="circle"], [class*="maker"]')
        : null;
      if (circleEl) creator = circleEl.textContent.trim();
      if (!creator && container.querySelectorAll) {
        for (const link of container.querySelectorAll("a")) {
          const lh = link.getAttribute("href") || "";
          if (/circle|maker/.test(lh)) {
            creator = link.textContent.trim();
            if (creator) break;
          }
        }
      }

      // タイトル: サムネイルの alt を最優先。次にカード内のリーフ
      // テキストから選ぶ (lib/dlsite.js の pickTitleLeaf: 形式ラベル・
      // サークル名・日付等を除いた最長リーフ)。アンカーの textContent
      // は [形式ラベル][タイトル][サークル名] と区切りなしに連結して
      // しまうため、要素単位で分離できるリーフ選定をアンカー文言より
      // 先に試す。最後の手段として title 属性 / リンクテキストを使い、
      // その場合は同一カード内で裏付けのある文字列 (このアイテム
      // 自身のサークル名と、独立リーフとして実在した形式ラベル) だけ
      // を端から落としてから、従来のセグメント単位の除去
      // (stripCreatorSegment) にかける (alt はそのまま使う。
      // DLsite の種別ラベル除去は同人には適用しない)。
      // ただし最終タイトルには、出所を問わず先頭の割引バッジ
      // (「【50%OFF】」の形) の除去を必ずかける (バッジは alt にも
      // 混入するため。stripDiscountBadgePrefix)
      const D = window.__lcDlsite || {};
      const stripCreator = D.stripCreatorSegment ||
        ((s) => String(s || "").trim());
      const leaves = leafTextsOf(container);
      const leafFormat = FORMAT_LABELS.find((l) => leaves.includes(l)) || "";
      const evidenced = (s) =>
        D.stripEvidencedSegments
          ? D.stripEvidencedSegments(s, {
              creator,
              headLabels: leafFormat ? [leafFormat] : [],
            })
          : s;
      let title = "";
      if (img && img.getAttribute("alt")) title = img.getAttribute("alt").trim();
      if (!title && D.pickTitleLeaf) {
        title = D.pickTitleLeaf(leaves, { creator, typeLabels: FORMAT_LABELS });
      }
      if (!title) title = stripCreator(evidenced(a.getAttribute("title") || ""), creator);
      if (!title) title = stripCreator(evidenced(a.textContent || ""), creator);
      if (title && D.stripDiscountBadgePrefix) {
        title = D.stripDiscountBadgePrefix(title);
      }

      const containerText = container.textContent || "";
      const format = matchFormat(containerText);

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
      if (!cover || /now_printing|noimage|no_image/.test(cover)) {
        cover = coverFallback(workId, format) || cover;
      }

      const purchaseDate = C.findPrecedingDate(a, document.body);
      const detailUrl =
        "https://www.dmm.co.jp/dc/-/mylibrary/detail/=/product_id=" + workId + "/";

      rows.set(workId, {
        source: SOURCE,
        work_id: workId,
        title,
        creator,
        category: format,
        purchase_date: purchaseDate,
        cover_url: cover,
        detail_url: detailUrl,
      });
    }
  }

  async function collect() {
    C.checkStopConditions(document, location.href);
    const rows = new Map();
    const container = findScrollContainer();
    const isWindow = container === document.scrollingElement || container === document.documentElement;

    let stableRounds = 0;
    let lastCount = -1;
    // 遅延読み込み: 最下部までスクロール → 読み込み待ち → 再計測。
    // 増えなかった回が3回続くまで終端と判断しない。
    for (let round = 0; round < 300; round++) {
      C.checkCancelled();
      extractItems(rows);
      C.reportProgress(SOURCE, "読み込み中… 現在 " + rows.size + "件", rows.size);
      if (rows.size === lastCount) {
        stableRounds += 1;
        if (stableRounds >= 3) break;
      } else {
        stableRounds = 0;
        lastCount = rows.size;
      }
      if (isWindow) {
        window.scrollTo(0, document.body.scrollHeight);
      } else {
        container.scrollTop = container.scrollHeight;
      }
      // 追加読み込みの描画を待つ (ポーリングで増加を検知しつつ最大約3秒)
      const before = rows.size;
      for (let waited = 0; waited < 3000; waited += 300) {
        await C.sleep(300);
        C.checkCancelled();
        extractItems(rows);
        if (rows.size > before) break;
      }
      await C.pace(500);
    }

    const list = Array.from(rows.values());
    if (list.length === 0) {
      throw new C.StopError("作品が1件も取れませんでした。左カラムの一覧が表示されているか確認してください。");
    }
    C.downloadCsv(SOURCE, list);
    const imp = await C.importRows(list);
    const dates = list.map((r) => r.purchase_date).filter(Boolean).sort();
    const range = dates.length ? " (購入日: " + dates[dates.length - 1] + " 〜 " + dates[0] + ")" : "";
    return (
      "完了: FANZA同人 " + list.length + "件を CSV に保存しました" + range +
      "。購入日の範囲が自分の蔵書の最古日まで届いているか確認してください。届いていない場合は部分取得として扱い、投入しないでください。" +
      C.importSummary(imp)
    );
  }

  C.listenForStart(SOURCE, "FANZA同人", collect);
})();
