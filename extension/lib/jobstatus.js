"use strict";
/*
 * 統合蔵書コレクター — ジョブ状態 (lcJobStatus) の表示整形
 *
 * サービスワーカーが chrome.storage.local の lcJobStatus に記録する
 * ジョブ状態レコードを、ポップアップのステータス欄に表示できる形へ
 * 整える純粋関数群。レコードの形 (ワーカーが書く側):
 *
 *   {
 *     running: bool,            // 実行中か (従来からの正)
 *     state: "running" | "done" | "failed" | "stopped",
 *     kind: "catalog" | "komiflo_bundle" | "detail" | "detail_one",
 *     label: string,            // ジョブの表示名
 *     step: string,             // 工程名
 *     message: string,          // 最新 (終了時は最終) メッセージ
 *     startedAt: ISO string,    // 開始時刻
 *     finishedAt: ISO string | null, // 終了時刻
 *     updatedAt: ISO string,    // 最終更新時刻
 *     total: number | null,     // 対象総数 (不明なら null)
 *     done: number,             // 処理済み件数 (目録では収集済み件数)
 *     ok: number | null,        // 成功件数 (詳細収集系のみ。それ以外は null)
 *     failed: number | null,    // 失敗件数 (同上)
 *     skipped: number | null,   // スキップ件数 (同上)
 *     current: string           // 処理中の対象 (ソース + タイトル等)
 *   }
 *
 * 旧バージョンが書いたレコード (state / kind / カウンタ類が無い) も
 * 読めること: 無い項目は「不明」として扱い、表示は従来の
 * ラベル + メッセージ中心に degrade する。
 *
 * ブラウザでは self.__lcJobStatus、Node では module.exports として公開する。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcJobStatus = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  // ワーカー側のステップ上限 (10分) より少し長く取る。これより古い
  // running は、ワーカーが落ちて状態が残っただけとみなす
  const STALE_MS = 11 * 60 * 1000;

  const KIND_LABELS = {
    catalog: "目録収集",
    komiflo_bundle: "Komiflo まとめて収集",
    detail: "詳細収集",
    detail_one: "詳細の再取得",
  };

  const STATE_LABELS = {
    running: "実行中",
    done: "完了",
    failed: "失敗",
    stopped: "強制終了",
    stale: "中断の可能性",
    none: "",
  };

  function toCount(v) {
    return typeof v === "number" && isFinite(v) && v >= 0
      ? Math.floor(v)
      : null;
  }

  function toMs(iso) {
    if (!iso) return NaN;
    return new Date(iso).getTime();
  }

  // 進捗率 (0-100 の整数)。総数が分からなければ null
  function progressPercent(st) {
    if (!st) return null;
    const total = toCount(st.total);
    const done = toCount(st.done);
    if (total == null || total <= 0 || done == null) return null;
    return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
  }

  // 経過時間の表示 ("45秒" / "3分" / "3分5秒" / "1時間" / "1時間5分")
  function formatElapsed(ms) {
    if (typeof ms !== "number" || !isFinite(ms) || ms < 0) return "";
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return sec + "秒";
    const min = Math.floor(sec / 60);
    if (min < 60) {
      return min + "分" + (sec % 60 ? sec % 60 + "秒" : "");
    }
    const hr = Math.floor(min / 60);
    return hr + "時間" + (min % 60 ? min % 60 + "分" : "");
  }

  // 時刻だけ ("15:42:10")。読めなければ ""
  function formatClock(iso) {
    const ms = toMs(iso);
    if (isNaN(ms)) return "";
    return new Date(ms).toLocaleTimeString("ja-JP", { hour12: false });
  }

  // 日時 ("2026/12/07 15:42:10")。読めなければ ""
  function formatTime(iso) {
    const ms = toMs(iso);
    if (isNaN(ms)) return "";
    return new Date(ms).toLocaleString("ja-JP");
  }

  /*
   * 件数行の表示を作る。
   * - 詳細収集系 (ok / failed が記録されている): 処理済み・成功・失敗
   *   (・スキップ) の内訳
   * - 目録系 (done だけが記録されている): 収集済み件数 (総数が分かれば併記)
   * - どちらも無ければ ""
   */
  function countsText(st) {
    if (!st) return "";
    const total = toCount(st.total);
    const done = toCount(st.done);
    const ok = toCount(st.ok);
    const failed = toCount(st.failed);
    const skipped = toCount(st.skipped);
    if (ok != null || failed != null) {
      const parts = [];
      if (done != null) {
        parts.push(
          "処理済み " + done + (total != null ? "/" + total : "") + "件"
        );
      }
      if (ok != null) parts.push("成功 " + ok + "件");
      if (failed != null) parts.push("失敗 " + failed + "件");
      if (skipped != null && skipped > 0) {
        parts.push("スキップ " + skipped + "件");
      }
      return parts.join(" ・ ");
    }
    if (done != null) {
      return (
        "収集済み " + done + "件" +
        (total != null ? " / 全" + total + "件" : "")
      );
    }
    return "";
  }

  /*
   * レコード + 現在時刻から、ポップアップ表示用のモデルを作る。
   * 戻り値:
   *   state: "none" | "running" | "done" | "failed" | "stopped" | "stale"
   *     (stale は running のまま更新が止まった状態。実効的には実行中
   *     ではないので、呼び出し側はボタンを有効化してよい)
   *   stateLabel / kindLabel / stepText / countsText / current /
   *   message / timeText: 表示文字列 (無ければ "")
   *   percent: 進捗率または null (バーは percent があるときだけ出す)
   */
  function describe(st, nowMs) {
    const empty = {
      state: "none",
      stateLabel: "",
      kindLabel: "",
      stepText: "",
      percent: null,
      countsText: "",
      current: "",
      message: "",
      timeText: "",
    };
    if (!st || typeof st !== "object") return empty;
    if (!st.running && !st.state && !st.message && !st.label) return empty;

    const now = typeof nowMs === "number" ? nowMs : Date.now();
    const updatedMs = toMs(st.updatedAt);
    const stale =
      !!st.running && !isNaN(updatedMs) && now - updatedMs > STALE_MS;

    let state;
    if (st.running) {
      state = stale ? "stale" : "running";
    } else if (
      st.state === "done" ||
      st.state === "failed" ||
      st.state === "stopped"
    ) {
      state = st.state;
    } else {
      // 旧レコード (state 無し) は終了済みとして扱う
      state = "done";
    }

    let kindLabel = st.label || KIND_LABELS[st.kind] || "";
    const stepText =
      st.step && st.step !== st.label ? "工程: " + st.step : "";

    const startedMs = toMs(st.startedAt);
    const finishedMs = toMs(st.finishedAt);
    let timeText = "";
    if (state === "running" || state === "stale") {
      if (!isNaN(startedMs)) {
        timeText =
          "開始 " + formatClock(st.startedAt) +
          " ・ 経過 " + formatElapsed(now - startedMs);
      } else if (!isNaN(updatedMs)) {
        timeText = "最終更新 " + formatClock(st.updatedAt);
      }
    } else {
      const endIso = !isNaN(finishedMs) ? st.finishedAt : st.updatedAt;
      if (endIso) {
        timeText = "終了 " + formatTime(endIso);
        if (!isNaN(startedMs) && !isNaN(finishedMs)) {
          timeText += " ・ 所要 " + formatElapsed(finishedMs - startedMs);
        }
      }
    }

    return {
      state,
      stateLabel: STATE_LABELS[state] || "",
      kindLabel,
      stepText,
      percent: progressPercent(st),
      countsText: countsText(st),
      current:
        state === "running" || state === "stale" ? st.current || "" : "",
      message: st.message || "",
      timeText,
    };
  }

  return {
    STALE_MS,
    KIND_LABELS,
    STATE_LABELS,
    progressPercent,
    formatElapsed,
    formatClock,
    formatTime,
    countsText,
    describe,
  };
});
