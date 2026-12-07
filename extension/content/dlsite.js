"use strict";
/*
 * DLsite Play (play.dlsite.com) 収集
 *
 * ライブラリは全件1画面。カテゴリは「すべて」ビューのバッジから推測せず、
 * ?category=book|music|video|game のフィルタビューを直接列挙して確定させる。
 * Play は JS 描画のため、カテゴリごとに実際にページ遷移して描画を待ち、
 * 進捗は拡張機能側ストレージ (chrome.storage.session) に保持して遷移を
 * またいで継続する。ページ自身のストレージには置かない (サイト側
 * スクリプトからジョブを偽造されないようにするため)。再開には
 * サービスワーカー発行のジョブ ID の照合を通す。
 * 購入日はリスト表示の購入日見出し (グループ化) から取る。
 */
(function () {
  const C = window.__lcCore;
  if (!C) return;
  const SOURCE = "dlsite";
  const CATEGORIES = ["book", "music", "video", "game"];
  const WORK_RE = /\/work\/((?:RJ|VJ)[A-Za-z0-9]+)/i;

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

  function currentCategory() {
    const p = new URL(location.href).searchParams.get("category");
    return CATEGORIES.includes(p) ? p : null;
  }

  function categoryUrl(cat) {
    return "https://play.dlsite.com/?category=" + cat;
  }

  // 表紙 URL の生成規則 (実サンプルで検証済み):
  // ID 数値を1000単位で切り上げたフォルダ。RJ系は work/doujin、VJ系は work/professional。
  function coverUrl(workId) {
    const prefix = workId.slice(0, 2);
    const digits = workId.slice(2);
    const num = parseInt(digits, 10);
    if (isNaN(num)) return "";
    const folderNum = Math.ceil(num / 1000) * 1000;
    const folder = prefix + String(folderNum).padStart(digits.length, "0");
    const kind = prefix === "VJ" ? "professional" : "doujin";
    return (
      "https://img.dlsite.jp/modpub/images2/work/" + kind + "/" + folder + "/" + workId + "_img_main.jpg"
    );
  }

  function workAnchors() {
    const out = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href") || "";
      if (WORK_RE.test(href)) out.push(a);
    }
    return out;
  }

  // JS 描画が終わるまで待つ (作品リンクが出るか、0件表示が出るまで)
  async function waitForRender() {
    for (let waited = 0; waited < 20000; waited += 400) {
      C.checkCancelled();
      if (workAnchors().length > 0) return true;
      const text = (document.body && document.body.textContent) || "";
      if (/0\s*件|作品がありません|表示する作品がありません/.test(text)) return false;
      await C.sleep(400);
    }
    return workAnchors().length > 0;
  }

  // 要素内に含まれる作品 ID の種類数 (重複リンクは1件として数える)
  function countWorkIds(node) {
    if (!node.querySelectorAll) return 1;
    const ids = new Set();
    for (const link of node.querySelectorAll("a[href]")) {
      const mm = (link.getAttribute("href") || "").match(WORK_RE);
      if (mm) ids.add(mm[1].replace(/^[a-z]{2}/i, (p) => p.toUpperCase()));
    }
    return ids.size;
  }

  /*
   * 作品カードのコンテナを決める。祖先を遡るが、別の作品を含む
   * 階層へは決して入らない (入った時点で打ち切り、その手前を使う)。
   * 旧実装は「img を含む最初の祖先」まで無条件に遡っていたため、
   * ゲームカテゴリのリスト表示のように行内にサムネイルが無い
   * 構造では複数作品をまたぐ共有コンテナまで行き過ぎ、最初の
   * 作品のサークル名が全作品に伝播した (2026-12-07 の事故)。
   * カード境界が見つからずアンカー自身で止まる場合は、その範囲
   * で取れる項目だけを取り、サークル名は空のままにする
   * (他作品のものを借りない。作品ページからの詳細収集で直る)。
   */
  function singleWorkContainer(a) {
    let container = a;
    for (let i = 0; i < 12 && container.parentElement; i++) {
      if (container.querySelector && container.querySelector("img")) break;
      const parent = container.parentElement;
      if (countWorkIds(parent) > 1) break;
      container = parent;
    }
    return container;
  }

  function extractCategory(cat, rows) {
    for (const a of workAnchors()) {
      const href = a.getAttribute("href") || "";
      const m = href.match(WORK_RE);
      if (!m) continue;
      // 接頭辞 (RJ/VJ) の大文字小文字ゆれで行キーが分かれないよう大文字に
      // 統一する (lib/model.js の normaliseWorkId と同じ規則)
      const workId = m[1].replace(/^[a-z]{2}/i, (p) => p.toUpperCase());
      if (rows[workId]) continue;

      const container = singleWorkContainer(a);
      const img = container.querySelector ? container.querySelector("img") : null;

      // サークル名: circle/maker 系要素・リンクを優先し、無ければ行テキストから拾う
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

      // タイトル: サムネイルの alt を最優先し、次にリンクの title 属性、
      // 最後にリンクテキスト。テキスト由来のものは、末尾の種別ラベルと
      // このカード自身のサークル名が独立セグメントで混入することが
      // あるため、lib/dlsite.js の cleanTitleText で整形する
      // (alt はそのまま使う)
      const cleanTitle = (window.__lcDlsite && window.__lcDlsite.cleanTitleText) ||
        ((s) => String(s || "").trim());
      let title = "";
      if (img && img.getAttribute("alt")) title = img.getAttribute("alt").trim();
      if (!title) title = cleanTitle(a.getAttribute("title") || "", creator);
      if (!title) title = cleanTitle(a.textContent || "", creator);

      // 購入日: 行内にあればそれを、無ければ前の日付見出しから
      let purchaseDate = C.normaliseDate(container.textContent);
      if (!purchaseDate) purchaseDate = C.findPrecedingDate(a, document.body);

      rows[workId] = {
        source: SOURCE,
        work_id: workId,
        title,
        creator,
        category: cat,
        purchase_date: purchaseDate,
        cover_url: coverUrl(workId),
        detail_url: "https://play.dlsite.com/work/" + workId,
      };
    }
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
    C.createOverlay("統合蔵書コレクター: DLsite Play");
    try {
      C.checkStopConditions(document, location.href);
      const cat = CATEGORIES[job.index];
      if (!cat) return finish(job);
      if (currentCategory() !== cat) {
        C.updateOverlay("カテゴリ「" + cat + "」のページへ移動します…");
        await C.pace(500);
        location.href = categoryUrl(cat);
        return; // 遷移先でスクリプトが再実行され、続きから処理する
      }
      C.updateOverlay("カテゴリ「" + cat + "」を描画待ち…");
      const hasItems = await waitForRender();
      const rows = job.rows || {};
      const before = Object.keys(rows).length;
      if (hasItems) extractCategory(cat, rows);
      job.rows = rows;
      job.counts = job.counts || {};
      job.counts[cat] = Object.keys(rows).length - before;
      job.index += 1;
      await saveJob(job);
      C.updateOverlay(
        "カテゴリ「" + cat + "」: " + job.counts[cat] + "件 (累計 " + Object.keys(rows).length + "件)"
      );
      await C.pace(600);
      if (job.index < CATEGORIES.length) {
        location.href = categoryUrl(CATEGORIES[job.index]);
      } else {
        finish(job);
      }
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
      const summary = "作品が1件も取れませんでした。ライブラリが表示されているか確認してください。";
      C.finishOverlay(summary, true);
      C.saveResult({ source: SOURCE, ok: false, summary, finishedAt: new Date().toLocaleString("ja-JP") });
      return;
    }
    C.downloadCsv(SOURCE, list);
    const imp = await C.importRows(list);
    const c = job.counts || {};
    const summary =
      "完了: DLsite Play " + list.length + "件を CSV に保存しました" +
      " (book " + (c.book || 0) + " / game " + (c.game || 0) +
      " / music " + (c.music || 0) + " / video " + (c.video || 0) + ")" +
      "。Play 画面のカテゴリ別表示件数と、合計・内訳が一致するか確認してください。" +
      "一致しない場合は部分取得として扱い、投入しないでください。" +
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
      await saveJob({ jobId: msg.jobId, index: 0, rows: {}, counts: {} });
      advance();
    })();
  });

  // カテゴリ遷移で再読み込みされた場合、ジョブがあれば継続する
  (async () => {
    if (!(await loadJob())) return;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => advance());
    } else {
      advance();
    }
  })();
})();
