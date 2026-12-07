"use strict";
/*
 * 詳細ページ (作品ページ) の詳細収集 — FANZAブックス / FANZA同人 / DLsite
 *
 * ワーカーの統一詳細収集ジョブが1つのタブを作品ページへ順に遷移させ、
 * 作品ごとに LC_START (source: "detail", work: {source, work_id}) を
 * 送ってくる。このスクリプトは描画済みページの HTML を
 * lib/parse.js のパーサへ渡し (ブックスの購入日・カテゴリー・出版社・
 * レーベルも、ログイン済みで描画されたページならここで取れる)、
 * 結果を LC_APPLY_DETAIL でワーカー経由で適用し、作品1件分の結果を
 * LC_DONE で返す。Komiflo の作品ページは content/komiflo.js の
 * 単品モードが同じプロトコルで担う。
 *
 * 進捗・結果の集計・タブの監視と復旧はすべてワーカー側の責務で、
 * このスクリプトはページ側にジョブ状態を持たない。
 */
(function () {
  const C = window.__lcCore;
  const P = window.__lcParse;
  if (!C || !P) return;

  const JOB_SOURCE = "detail";
  const PARSE_WAIT_MS = 20000; // 描画・解析のリトライ上限
  const PARSE_RETRY_MS = 500;

  // このページがどのソースの詳細ページかを URL から決める
  function sourceForLocation() {
    const host = location.host;
    const path = location.pathname;
    if (host === "book.dmm.co.jp" && path.startsWith("/product/")) {
      return "fanza_books";
    }
    if (host === "www.dmm.co.jp" && path.startsWith("/dc/doujin/-/detail/")) {
      return "fanza_doujin";
    }
    if (
      host === "www.dlsite.com" &&
      (path.startsWith("/maniax/work/") ||
        path.startsWith("/pro/work/") ||
        // 作品によっては maniax から新セクションへ移転している
        // (VR 作品は /aix/、アプリ作品は /app/ へ 301 リダイレクト)
        path.startsWith("/aix/work/") ||
        path.startsWith("/app/work/"))
    ) {
      return "dlsite";
    }
    return null;
  }

  const SOURCE = sourceForLocation();
  if (!SOURCE) return;

  /*
   * 現在のページが対象作品の詳細ページかどうか (ワーカー側の
   * lib/enrich.js detailUrlMatches と同じ規則)。
   */
  function pageMatches(workId) {
    const path = location.pathname;
    const id = String(workId || "");
    if (!id) return false;
    if (SOURCE === "fanza_books") {
      const m = /^\/product\/\d+\/([^/]+)\/$/.exec(path);
      return !!m && m[1].toLowerCase() === id.toLowerCase();
    }
    if (SOURCE === "fanza_doujin") {
      const m = /^\/dc\/doujin\/-\/detail\/=\/cid=([^/]+)\/?$/.exec(path);
      return !!m && m[1] === id;
    }
    // dlsite
    return path.endsWith("/work/=/product_id/" + id + ".html");
  }

  let collecting = false;

  function finishStep(result) {
    C.finishOverlay(result.summary, !result.ok);
    C.saveResult({
      source: JOB_SOURCE,
      ok: result.ok,
      summary: result.summary,
      results: result.results || [],
      finishedAt: new Date().toLocaleString("ja-JP"),
    });
  }

  async function collectDetail(msg) {
    if (collecting) return;
    collecting = true;
    const work = msg.work || {};
    const workId = String(work.work_id || "");
    C.state.jobId = msg.jobId;
    // この作品だけの失敗 (ジョブは止めず、結果として返す)
    const itemFail = (reason, notFound) => ({
      ok: true,
      summary: "詳細収集: " + reason,
      results: [
        {
          source: SOURCE,
          work_id: workId,
          ok: false,
          reason,
          notFound: !!notFound,
        },
      ],
    });
    try {
      C.createOverlay("統合蔵書コレクター: 詳細収集");
      C.checkStopConditions(document, location.href);
      if (work.source !== SOURCE || !pageMatches(workId)) {
        finishStep(itemFail("作品ページへ遷移できませんでした"));
        return;
      }
      if (!(await C.checkJob(JOB_SOURCE, msg.jobId))) {
        // ワーカーの登録簿に無い開始 (取り消された開始など) では
        // 完了通知を送らずに静かに終わる
        C.removeOverlay();
        return;
      }
      // 描画が済んでいない間は解析をリトライする (項目が1つも取れない
      // 間は FetchError になる)。販売停止等のページは NotFoundError で
      // 即座に失敗として返す。
      let parsed = null;
      for (let waited = 0; waited < PARSE_WAIT_MS; waited += PARSE_RETRY_MS) {
        C.checkCancelled();
        try {
          parsed = P.parseBySource(SOURCE, document.documentElement.outerHTML);
          break;
        } catch (e) {
          if (e && e.name === "NotFoundError") {
            finishStep(
              itemFail(
                e.message ||
                  "作品ページが見つかりませんでした (販売停止等の可能性があります)",
                true
              )
            );
            return;
          }
          if (e && /大きすぎます/.test(e.message || "")) {
            finishStep(itemFail("ページが大きすぎて解析できませんでした"));
            return;
          }
          await C.sleep(PARSE_RETRY_MS);
        }
      }
      if (!parsed) {
        finishStep(itemFail("詳細項目を抽出できませんでした"));
        return;
      }
      const entry = { source: SOURCE, work_id: workId, ...parsed };
      const resp = await C.applyDetail(entry, "作品ページから詳細収集");
      if (!resp || !resp.applied) {
        finishStep(itemFail("内蔵アプリへの適用ができませんでした"));
        return;
      }
      finishStep({
        ok: true,
        summary: "詳細を取り込みました",
        results: [{ source: SOURCE, work_id: workId, ok: true, reason: "" }],
      });
    } catch (e) {
      // 停止条件とキャンセルはジョブ全体を止める (LC_DONE は ok:false)
      if (e instanceof C.CancelError) {
        finishStep({ ok: false, summary: "キャンセルされました。" });
      } else if (e instanceof C.StopError) {
        finishStep({
          ok: false,
          summary: "停止条件に遭遇したため中止しました: " + e.reason,
        });
      } else {
        finishStep({
          ok: false,
          summary:
            "エラーで中止しました: " + (e && e.message ? e.message : String(e)),
        });
      }
    } finally {
      collecting = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "LC_START" || msg.source !== JOB_SOURCE) return;
    // ワーカー発行のジョブ ID を伴わない開始は受け付けない
    if (!msg.jobId || typeof msg.jobId !== "string") return;
    if (!msg.work || msg.work.source !== SOURCE) return;
    collectDetail(msg);
  });
})();
