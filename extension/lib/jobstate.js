"use strict";
/*
 * 統合蔵書コレクター — コレクタージョブ状態 (拡張機能側ストレージ)
 *
 * DLsite / Komiflo コレクターはページ遷移をまたいで収集を継続するため、
 * 進捗 (ジョブ) を保持する必要がある。以前はページ自身の sessionStorage
 * に置いていたため、サイト側のスクリプトがジョブを偽造して任意の行を
 * 取り込ませることができた (監査 F1 / Codex §2 High)。
 *
 * ここではジョブ状態を chrome.storage.session (ページからは到達できない
 * 拡張機能側ストレージ) に置き、開始・再開にはサービスワーカーが発行
 * したジョブ ID を必須とする:
 * - ワーカーは LC_START を送る前にジョブ ID を登録簿 (lcActiveJobs) へ
 *   登録し、LC_START メッセージに載せる
 * - コレクターは LC_START のジョブ ID をジョブ状態に保存し、ページ
 *   遷移後の再開時に LC_JOB_CHECK で登録簿と照合する
 * - ワーカーは LC_DONE / 取り込み系メッセージをジョブ ID と送信元
 *   タブで照合してから受け付ける
 *
 * storage area は chrome.storage.session 互換の
 * { get(key), set(object), remove(key) } (いずれも Promise) を想定する。
 * ブラウザでは self.__lcJobState、Node では module.exports として公開する。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcJobState = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  const JOB_KEY_PREFIX = "lcCollectorJob:";
  const ACTIVE_KEY = "lcActiveJobs";

  function newJobId() {
    const c = typeof crypto !== "undefined" ? crypto : null;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
    const buf = new Uint8Array(16);
    if (c && typeof c.getRandomValues === "function") {
      c.getRandomValues(buf);
    } else {
      for (let i = 0; i < buf.length; i++) {
        buf[i] = Math.floor(Math.random() * 256);
      }
    }
    return (
      "job-" +
      Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")
    );
  }

  // コレクター側: ソースごとのジョブ状態の保存・読み出し・削除
  function createJobState(area) {
    const keyFor = (source) => JOB_KEY_PREFIX + source;
    return {
      keyFor,
      async save(source, job) {
        await area.set({ [keyFor(source)]: job });
      },
      async load(source) {
        const got = await area.get(keyFor(source));
        const job = got ? got[keyFor(source)] : null;
        return job && typeof job === "object" ? job : null;
      },
      async clear(source) {
        await area.remove(keyFor(source));
      },
    };
  }

  /*
   * ワーカー側: 有効ジョブの登録簿。{source: {jobId, tabId}} を保持し、
   * 再開可否 (LC_JOB_CHECK) と完了・取り込みの照合に使う。
   */
  function createJobRegistry(area) {
    async function readAll() {
      const got = await area.get(ACTIVE_KEY);
      const all = got ? got[ACTIVE_KEY] : null;
      return all && typeof all === "object" ? all : {};
    }
    return {
      async register(source, jobId, tabId) {
        const all = await readAll();
        all[source] = { jobId, tabId: tabId == null ? null : tabId };
        await area.set({ [ACTIVE_KEY]: all });
      },
      async check(source, jobId, tabId) {
        if (!jobId || typeof jobId !== "string") return false;
        const all = await readAll();
        const rec = Object.prototype.hasOwnProperty.call(all, source)
          ? all[source]
          : null;
        if (!rec || rec.jobId !== jobId) return false;
        if (tabId != null && rec.tabId != null && rec.tabId !== tabId) {
          return false;
        }
        return true;
      },
      async clear(source) {
        const all = await readAll();
        if (Object.prototype.hasOwnProperty.call(all, source)) {
          delete all[source];
          await area.set({ [ACTIVE_KEY]: all });
        }
      },
    };
  }

  // 保存済みジョブが、ワーカー発行のジョブ ID と一致するか (再開の条件)
  function jobMatches(job, jobId) {
    return (
      !!job &&
      typeof jobId === "string" &&
      jobId !== "" &&
      job.jobId === jobId
    );
  }

  return {
    JOB_KEY_PREFIX,
    ACTIVE_KEY,
    newJobId,
    createJobState,
    createJobRegistry,
    jobMatches,
  };
});
