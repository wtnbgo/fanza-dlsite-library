"use strict";
/*
 * 統合蔵書ライブラリ — サービスワーカー
 *
 * 役割:
 * - コンテンツスクリプトの目録収集結果 (LC_IMPORT_ROWS) を IndexedDB へ取り込む
 * - chrome.alarms (1分間隔) で詳細収集を少しずつ進める。取得はログイン不要の
 *   公開ページのみで、ブラウザ自身の Cookie を使う (年齢確認は普段の
 *   ブラウジングで通過済みのことが多い)。解析は lib/parse.js をワーカー内で
 *   直接呼ぶ。停止条件 (403/429・ログイン壁・CAPTCHA) に当たったら中断し、
 *   アプリ画面から手動で再開するまで止める
 * - アプリ画面・ポップアップへの統計と設定の受け渡し
 */
importScripts(
  "lib/model.js",
  "lib/komiflo.js",
  "lib/jobstate.js",
  "lib/store.js",
  "lib/idb_backend.js",
  "lib/parse.js",
  "lib/enrich.js"
);

const model = self.__lcModel;
const enrich = self.__lcEnrich;
const komifloLib = self.__lcKomiflo;
const jobLib = self.__lcJobState;

/*
 * コレクターのジョブ状態は chrome.storage.session に置く。既定では
 * コンテンツスクリプトから読めないため、拡張機能の文脈 (コンテンツ
 * スクリプト含む) からのみアクセスできるようレベルを広げる。
 * ページ自身のスクリプトからは chrome.storage 自体に到達できない。
 */
try {
  const p = chrome.storage.session.setAccessLevel({
    accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS",
  });
  if (p && typeof p.catch === "function") p.catch(() => {});
} catch (e) {
  /* 未対応環境では何もしない (ジョブの再開だけが効かなくなる) */
}

// ワーカー発行ジョブの登録簿 (ジョブ ID + 実行タブの照合用)
const jobRegistry = jobLib.createJobRegistry(chrome.storage.session);

let storePromise = null;
function getStore() {
  if (!storePromise) {
    storePromise = Promise.resolve(
      self.__lcStore.createStore(self.__lcIdbBackend.createIdbBackend())
    );
  }
  return storePromise;
}

function namedError(name, message) {
  const e = new Error(message);
  e.name = name;
  return e;
}

/* ---- 公開ページの取得 (年齢確認ゲート対応) ---- */

const FETCH_TIMEOUT_MS = 60 * 1000; // 応答が無いまま固まるのを防ぐ上限

async function fetchOnce(url, counter) {
  // 日次上限はリクエスト総数で数える (監査 F8): 実際に fetch する
  // たびに呼び出し元のカウンタを進める
  if (counter) counter.requests = (counter.requests || 0) + 1;
  let resp;
  // fetch にタイムアウトが無いと、応答しない接続で詳細収集 tick が
  // 永久に止まり (ticking が戻らない)、以後の収集が全て止まる。
  // 中断は通常の取得失敗 (FetchError) として扱う。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let html;
  try {
    resp = await fetch(url, {
      credentials: "include",
      headers: { "Accept-Language": "ja,en;q=0.5" },
      signal: controller.signal,
    });
    // 本文の読み込みまで同じタイマーの対象にする
    html = await resp.text();
  } catch (e) {
    throw namedError("FetchError", "取得に失敗しました: " + url + ": " + e.message);
  } finally {
    clearTimeout(timer);
  }
  // 401 (認証壁) と 503 (混雑・メンテナンス) も停止条件として扱う
  if (
    resp.status === 401 ||
    resp.status === 403 ||
    resp.status === 429 ||
    resp.status === 503
  ) {
    throw namedError("BlockedError", "HTTP " + resp.status + ": " + url);
  }
  if (resp.status === 404 || resp.status === 410) {
    throw namedError("NotFoundError", "HTTP " + resp.status + ": " + url);
  }
  if (!resp.ok) {
    throw namedError("FetchError", "HTTP " + resp.status + ": " + url);
  }
  return { finalUrl: resp.url, html };
}

/*
 * 詳細収集 fetch のリダイレクト先として許すホスト (監査 F2)。
 * credentials 付きで自動追従するため、想定外のホストへ飛ばされた
 * 場合は停止条件として扱う。
 */
const FETCH_ALLOWED_HOSTS = new Set([
  "www.dmm.co.jp",
  "book.dmm.co.jp",
  "accounts.dmm.co.jp",
  "www.dlsite.com",
  "login.dlsite.com",
]);

function assertFetchHost(url) {
  let host = "";
  try {
    host = new URL(url).host;
  } catch (e) {
    /* URL として解釈できない場合も想定外として扱う */
  }
  if (!FETCH_ALLOWED_HOSTS.has(host)) {
    throw namedError(
      "BlockedError",
      "想定外のホストへリダイレクトされました: " + url
    );
  }
}

async function fetchPublicPage(url, counter) {
  let res = await fetchOnce(url, counter);
  assertFetchHost(res.finalUrl);
  if (enrich.isAgeCheckUrl(res.finalUrl)) {
    // ブラウザで「同意する」を押すのと同じ declared=yes の URL を1回辿る
    try {
      await fetchOnce(enrich.ageGateUrl(url), counter);
    } catch (e) {
      if (e.name === "BlockedError") throw e;
      // ゲート側の失敗は致命的でない (本体の再取得結果で判定する)
    }
    res = await fetchOnce(url, counter);
    assertFetchHost(res.finalUrl);
    if (enrich.isAgeCheckUrl(res.finalUrl)) {
      throw namedError("BlockedError", "年齢確認を通過できませんでした: " + url);
    }
  }
  const reason = enrich.blockedReason(res.finalUrl, res.html);
  if (reason) throw namedError("BlockedError", reason + ": " + url);
  return res;
}

/*
 * ---- HTML の解析 ----
 * パーサ (lib/parse.js) は DOMParser を使わず文字列処理だけで完結する
 * ため、オフスクリーンドキュメントは使わずワーカー内で直接呼ぶ
 * (監査 F6: offscreen 権限の削除)。
 */

const parseLib = self.__lcParse;

async function parseDetailPage(source, html) {
  return parseLib.parseBySource(source, html);
}

/* ---- 詳細収集の1ステップ ---- */

let ticking = false;

async function enrichOne(store, settings, work) {
  const label = work.source + "/" + work.work_id + " 「" + work.title + "」";
  const url = enrich.detailUrlFor(work);
  const counter = { requests: 0 };
  try {
    if (!url) throw namedError("FetchError", "詳細 URL がありません");
    const { html } = await fetchPublicPage(url, counter);
    const parsed = await parseDetailPage(work.source, html);
    await store.applyEnrichResult(work.key, parsed);
    settings.doneToday += 1;
    settings.lastRunAt = model.nowIso();
    settings.lastMessage = "収集しました: " + label;
  } catch (e) {
    if (e.name === "BlockedError") {
      settings.suspended = true;
      settings.suspendReason = e.message;
      settings.suspendedAt = model.nowIso();
      settings.lastMessage = "停止条件のため収集を中断しました: " + e.message;
    } else if (e.name === "NotFoundError") {
      await store.recordEnrichFailure(work.key, true);
      settings.lastMessage = "販売停止等のため対象から外しました: " + label;
    } else {
      const r = await store.recordEnrichFailure(work.key, false);
      settings.lastMessage =
        "収集に失敗しました (" + r.attempts + "/" + enrich.MAX_ATTEMPTS + "): " +
        label + ": " + e.message;
    }
  }
  settings.requestsToday =
    (settings.requestsToday || 0) + counter.requests;
  await enrich.saveSettings(chrome.storage.local, settings);
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const settings = await enrich.loadSettings(chrome.storage.local);
    if (!settings.enabled || settings.suspended) return;
    if (settings.doneToday >= settings.dailyMax) return;
    // 日次上限はリクエスト総数でも判定する (年齢確認の往復や失敗分を含む)
    if ((settings.requestsToday || 0) >= settings.dailyMax) return;
    const store = await getStore();
    const work = await store.nextEnrichWork();
    if (!work) return;
    await enrichOne(store, settings, work);
  } catch (e) {
    console.error("[lc-enrich]", e);
  } finally {
    ticking = false;
  }
}

function ensureAlarm() {
  chrome.alarms.create(enrich.ALARM_NAME, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === enrich.ALARM_NAME) tick();
});

/*
 * 既存レコードの表紙 URL 修復 (DMM 系 CDN のサイズサフィックス除去)。
 * 正規化ルールが変わった拡張更新の直後にも行き渡るよう、インストール
 * /更新時・ブラウザ起動時・ワーカー起動時に走らせる。冪等で、変更の
 * ある行だけを書き換えるため繰り返し呼んでよい (ワーカーの寿命内
 * では1回だけ実行する)。
 */
let coverUpgradePromise = null;
function runCoverUpgrade() {
  if (!coverUpgradePromise) {
    coverUpgradePromise = (async () => {
      try {
        const store = await getStore();
        const r = await store.upgradeCoverUrls();
        if (r.updated > 0) {
          console.info("[lc-cover] 表紙 URL を原寸化しました: " + r.updated + "件");
        }
      } catch (e) {
        console.error("[lc-cover]", e);
      }
    })();
  }
  return coverUpgradePromise;
}

chrome.runtime.onInstalled.addListener(() => {
  runCoverUpgrade();
});
chrome.runtime.onStartup.addListener(() => {
  runCoverUpgrade();
});
runCoverUpgrade();

/*
 * Komiflo の「収集済み」マークの修復 (発売日・タグ・extra が全て
 * 空なのに enriched_at が付いた行を未収集に戻す)。表紙修復と同じ
 * タイミング (インストール/更新時・ブラウザ起動時・ワーカー起動時)
 * に走らせる。冪等で、対象の行だけを書き換える (ワーカーの寿命内
 * では1回だけ実行する)。
 */
let komifloRepairPromise = null;
function runKomifloEnrichedRepair() {
  if (!komifloRepairPromise) {
    komifloRepairPromise = (async () => {
      try {
        const store = await getStore();
        const r = await store.repairKomifloEnrichedMarks();
        if (r.updated > 0) {
          console.info(
            "[lc-komiflo] 詳細が空のまま収集済みになっていた " + r.updated + "件を未収集に戻しました"
          );
        }
      } catch (e) {
        console.error("[lc-komiflo]", e);
      }
    })();
  }
  return komifloRepairPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  runKomifloEnrichedRepair();
});
chrome.runtime.onStartup.addListener(() => {
  runKomifloEnrichedRepair();
});
runKomifloEnrichedRepair();

/* ---- 「開いて収集」ジョブランナー ----
 *
 * ポップアップのボタンから起動する。対象ページのタブが無ければ開き、
 * 既存タブを再利用する場合はそのタブをアクティブ化してウィンドウを
 * 前面に出す (別ウィンドウで進んで「進まない」ように見えるのを防ぐ)。
 * 読み込み完了を待ってからコンテンツスクリプトへ LC_START を送り、
 * コンテンツスクリプトが broadcast する LC_DONE (ソース + ジョブ ID +
 * 送信元タブで照合) を待って完了とする。同時に走るジョブは1つだけ。
 * ステップのタブが閉じられた場合は、タイムアウトを待たずに即座に
 * 中止する (読み込み待ち・LC_DONE 待ちの両方でタブの削除を監視)。
 * ジョブ ID はステップごとに発行して登録簿 (chrome.storage.session)
 * に載せ、コレクターの再開・取り込みもその ID で照合する。
 * 状態は chrome.storage.local の lcJobStatus に記録するので、
 * ポップアップを開き直しても進捗が分かる。
 * 停止条件の考え方は従来どおり: 認証情報は入力しない、CAPTCHA は解かない。
 * ログイン画面に落ちた場合はコンテンツスクリプト側が接続できない /
 * LC_DONE で失敗を返すことでジョブが止まる。加えてステップごとの
 * タイムアウトで、応答が無いまま固まることも防ぐ。
 */

const JOB_SOURCES = {
  fanza_books: {
    label: "FANZAブックス",
    startUrl: "https://book.dmm.co.jp/shelf/",
    urlPattern: "https://book.dmm.co.jp/shelf*",
  },
  fanza_doujin: {
    label: "FANZA同人",
    startUrl: "https://www.dmm.co.jp/dc/-/mylibrary/",
    urlPattern: "https://www.dmm.co.jp/dc/-/mylibrary*",
  },
  dlsite: {
    label: "DLsite Play",
    startUrl: "https://play.dlsite.com/",
    urlPattern: "https://play.dlsite.com/*",
  },
  komiflo: {
    label: "Komiflo 購入一覧",
    startUrl: "https://store.komiflo.com/item/list/mycontents",
    urlPattern: "https://store.komiflo.com/item/list/mycontents*",
  },
  komiflo_receipt: {
    label: "Komiflo 購入明細",
    startUrl: "https://auth.komiflo.com/settings/receipt/store",
    urlPattern: "https://auth.komiflo.com/settings/receipt/store*",
  },
};

const CATALOG_STEP_TIMEOUT_MS = 10 * 60 * 1000; // 目録・明細ステップの上限
const TAB_LOAD_TIMEOUT_MS = 60 * 1000;
const TAB_SETTLE_MS = 1500; // 読み込み完了後の描画待ち
const START_RETRY_COUNT = 15; // コンテンツスクリプト未注入へのリトライ回数
const JOB_STATUS_STALE_MS = 11 * 60 * 1000; // これより古い running は失効扱い

let jobRunning = false;
const doneWaiters = new Map(); // source -> waiter (settle / timer / jobId / tabId / onRemoved)

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/*
 * コンテンツスクリプトの LC_DONE を、待機中のステップへ振り分ける。
 * ソースだけでなく、ワーカーが発行したジョブ ID と、ジョブを実行
 * しているタブからの送信であることまで照合する (別タブの残留・
 * 偽造 DONE でステップが進まないようにするため)。
 */
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "LC_DONE" || !msg.result || !msg.result.source) return;
  const waiter = doneWaiters.get(msg.result.source);
  if (!waiter) return;
  if (waiter.jobId && msg.result.jobId !== waiter.jobId) return;
  if (
    waiter.tabId != null &&
    (!sender || !sender.tab || sender.tab.id !== waiter.tabId)
  ) {
    return;
  }
  waiter.settle(msg.result, null);
});

function waitForDone(source, timeoutMs, label, expected) {
  const prev = doneWaiters.get(source);
  if (prev) {
    prev.settle(
      null,
      namedError("StepError", label + " の待機が新しい待機に置き換わりました")
    );
  }
  let waiter;
  const promise = new Promise((resolve, reject) => {
    waiter = {
      jobId: expected ? expected.jobId : null,
      tabId: expected ? expected.tabId : null,
      settled: false,
      timer: null,
      onRemoved: null,
      // 解決・拒否のどちらで終わっても、タイマーとタブ監視を必ず解除する。
      // 既に settle 済みの場合は何もしない (二重 settle は無害)。
      settle(result, error) {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.onRemoved) {
          chrome.tabs.onRemoved.removeListener(waiter.onRemoved);
          waiter.onRemoved = null;
        }
        if (doneWaiters.get(source) === waiter) doneWaiters.delete(source);
        if (error) reject(error);
        else resolve(result);
      },
    };
    waiter.timer = setTimeout(() => {
      waiter.settle(
        null,
        namedError(
          "StepError",
          label + " の収集がタイムアウトしました (制限時間内に完了しませんでした)。" +
            "タブの表示を確認してください"
        )
      );
    }, timeoutMs);
    // 収集ページのタブが閉じられたら、タイムアウトを待たずに即座に中止する
    // (閉じられたタブからの LC_DONE は永遠に来ないため)
    if (waiter.tabId != null) {
      waiter.onRemoved = (removedTabId) => {
        if (removedTabId === waiter.tabId) {
          waiter.settle(
            null,
            namedError("StepError", "収集ページのタブが閉じられたため中止しました")
          );
        }
      };
      chrome.tabs.onRemoved.addListener(waiter.onRemoved);
    }
  });
  // 呼び出し側が await する前に reject されても未処理 rejection にしない
  promise.catch(() => {});
  doneWaiters.set(source, waiter);
  return promise;
}

// 開始に失敗したステップの待機を取り消す (タイムアウトまで残さない)
function cancelDoneWaiter(source) {
  const waiter = doneWaiters.get(source);
  if (waiter) {
    waiter.settle(null, namedError("StepError", "ステップの開始に失敗しました"));
  }
}

async function setJobStatus(patch) {
  let cur = {};
  try {
    const stored = await chrome.storage.local.get("lcJobStatus");
    cur = stored.lcJobStatus || {};
  } catch (e) {
    /* 読めなくてもジョブ自体は続ける */
  }
  const next = { ...cur, ...patch, updatedAt: model.nowIso() };
  try {
    await chrome.storage.local.set({ lcJobStatus: next });
  } catch (e) {
    /* 書けなくてもジョブ自体は続ける */
  }
  return next;
}

// サービスワーカー再起動直後など、メモリ上のフラグだけでは判定できない
// 場合に備え、保存済みステータスの鮮度も見る
async function jobBusy() {
  if (jobRunning) return true;
  try {
    const stored = await chrome.storage.local.get("lcJobStatus");
    const st = stored.lcJobStatus;
    if (st && st.running && st.updatedAt) {
      const age = Date.now() - new Date(st.updatedAt).getTime();
      if (age >= 0 && age < JOB_STATUS_STALE_MS) return true;
    }
  } catch (e) {
    /* 読めなければメモリ上の状態だけで判定する */
  }
  return false;
}

// 同期的にチェックして確保する (メッセージ処理の合間に割り込まれない)
function tryBeginJob() {
  if (jobRunning) return false;
  jobRunning = true;
  return true;
}

async function runJob(label, body) {
  await setJobStatus({
    running: true,
    label,
    step: "",
    message: label + " を開始しました",
  });
  try {
    const summary = await body();
    await setJobStatus({ running: false, step: "", message: summary });
  } catch (e) {
    const message = (e && e.message) || String(e);
    await setJobStatus({
      running: false,
      step: "",
      message: "中止しました: " + message,
    });
  } finally {
    jobRunning = false;
  }
}

/*
 * ポップアップからの強制終了 (LC_FORCE_CANCEL)。
 *
 * ワーカーが生きていれば、実行中ステップの待機 (doneWaiters) をすべて
 * 強制終了エラーで settle してジョブ本体を巻き戻す (最終ステータスは
 * runJob 側が running:false で書き直すため、ここの書き込みと競合しても
 * 終状態は running:false で一致する)。あわせてコレクターのジョブ状態
 * (lcCollectorJob:<source>) と登録簿 (lcActiveJobs) を
 * chrome.storage.session から消し、開いているページが遷移時にジョブを
 * 再開したり、残ったジョブ ID で完了・取り込みを照合通過したり
 * できないようにする。
 *
 * ワーカー再起動直後でメモリ上にジョブが無い場合も、保存済み
 * ステータスを running:false に書き換えてポップアップのブロックを
 * 即座に解除する (タブを閉じても拡張を再読み込みしても消えなかった
 * 「実行中」のまま固まる状態への対処。2026-12-07 実地報告)。
 */
async function forceCancelJob() {
  for (const waiter of Array.from(doneWaiters.values())) {
    waiter.settle(
      null,
      namedError("StepError", "ジョブが強制終了されました")
    );
  }
  try {
    const jobState = jobLib.createJobState(chrome.storage.session);
    const sources = [...Object.keys(JOB_SOURCES), "komiflo_item"];
    for (const source of sources) {
      await jobState.clear(source);
      await jobRegistry.clear(source);
    }
    // 登録簿はキーごと消して、想定外のソース分も残さない
    await chrome.storage.session.remove(jobLib.ACTIVE_KEY);
  } catch (e) {
    /* セッション側を消せなくてもステータスの解除は続ける */
  }
  await setJobStatus({
    running: false,
    step: "",
    message: "ジョブを強制終了しました",
  });
}

// 末尾スラッシュの有無だけが違う URL は同一ページとみなす
// (サーバー側の正規化で付いたり消えたりするため)
function samePageUrl(actual, expected) {
  if (!actual || !expected) return false;
  if (actual === expected) return true;
  const strip = (u) => (u.endsWith("/") ? u.slice(0, -1) : u);
  return strip(actual) === strip(expected);
}

async function waitForTabComplete(tabId, expectedUrl) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (e) {
    /* 取得できなければ onUpdated で待つ */
  }
  if (
    tab &&
    tab.status === "complete" &&
    (!expectedUrl || samePageUrl(tab.url, expectedUrl))
  ) {
    return;
  }
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(namedError("StepError", "ページの読み込みがタイムアウトしました"));
    }, TAB_LOAD_TIMEOUT_MS);
    function listener(id, info) {
      if (id !== tabId || info.status !== "complete") return;
      if (!expectedUrl) {
        finish(null);
        return;
      }
      // 遷移を指示した場合は、遷移先に着いてから完了とする (遷移前の
      // complete を拾って古いページで開始してしまう競合を防ぐ)。
      // 想定外の URL に落ちていたら完了とせず、タイムアウトで中止する。
      chrome.tabs
        .get(tabId)
        .then((t) => {
          if (t && samePageUrl(t.url, expectedUrl)) finish(null);
        })
        .catch(() => {});
    }
    // 読み込み待ちの間にタブが閉じられたら、タイムアウトを待たずに中止する
    function onRemoved(removedTabId) {
      if (removedTabId === tabId) {
        finish(namedError("StepError", "収集ページのタブが閉じられたため中止しました"));
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

async function findOrCreateTab(spec) {
  const tabs = await chrome.tabs.query({ url: spec.urlPattern });
  if (tabs && tabs.length) {
    const tab = tabs[0];
    // 既存タブの再利用時はユーザーの目の前に持ってくる。別ウィンドウで
    // 開かれたまま再利用すると、収集が進んでいることに気付けず
    // 「進まない」ように見えるため (実地報告)。
    // アクティブ化・フォーカスに失敗しても収集自体は続ける。
    try {
      await chrome.tabs.update(tab.id, { active: true });
    } catch (e) {
      /* フォアグラウンド化できなくても続行する */
    }
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (e) {
      /* フォアグラウンド化できなくても続行する */
    }
    return tab;
  }
  return chrome.tabs.create({ url: spec.startUrl, active: true });
}

// コンテンツスクリプトの注入が終わっていない間は少し待って送り直す。
// 成功したら null、失敗したら最後のエラーを返す。
// extra は LC_START に載せる追加フィールド (Komiflo 作品詳細の
// 対象作品 ID など)。コレクター側は同じジョブ ID の再送を無視する
// ため、リトライで二重に開始されることはない。
async function trySendStart(tabId, source, jobId, extra) {
  let lastError = null;
  for (let i = 0; i < START_RETRY_COUNT; i++) {
    try {
      await chrome.tabs.sendMessage(tabId, {
        type: "LC_START",
        source,
        jobId,
        ...(extra || {}),
      });
      return null;
    } catch (e) {
      lastError = e;
      await sleepMs(1000);
    }
  }
  return lastError;
}

// 「受信側が存在しない」系の接続エラーかどうか
function isConnectionError(e) {
  const m = String((e && e.message) || e || "");
  return /Receiving end does not exist|Could not establish connection/i.test(m);
}

async function sendStart(tabId, source, label, jobId, extra) {
  let lastError = await trySendStart(tabId, source, jobId, extra);
  if (!lastError) return;
  if (isConnectionError(lastError)) {
    // 拡張機能を読み込む前から開かれていたタブにはコンテンツスクリプトが
    // 注入されておらず、受信側が存在しない。その場合はタブを一度だけ
    // リロードして注入し直し、読み込み完了を待ってから送り直す。
    try {
      await chrome.tabs.reload(tabId);
      await waitForTabComplete(tabId);
      await sleepMs(TAB_SETTLE_MS);
      lastError = await trySendStart(tabId, source, jobId, extra);
    } catch (e) {
      /* リロードに失敗した場合は元の接続エラーをそのまま報告する */
    }
    if (!lastError) return;
  }
  throw namedError(
    "StepError",
    label + " のページ側スクリプトに接続できませんでした。" +
      "ログイン画面が表示されている場合は、先にブラウザでログインしてから再実行してください。" +
      (lastError ? " (" + lastError.message + ")" : "")
  );
}

// 目録・明細系の1ステップ: タブを開く (既存があれば使う) → LC_START → LC_DONE 待ち
async function runCatalogStep(source, stepLabel) {
  const spec = JOB_SOURCES[source];
  await setJobStatus({ step: stepLabel, message: spec.label + " のページを開いています…" });
  const tab = await findOrCreateTab(spec);
  // 再利用したタブが開始 URL と違うページ (クエリ違いも含む) にいる場合は、
  // 開始 URL へ遷移させてから始める。コレクターは現在のページを起点
  // (ブックスなら1ページ目) として DOM を読むため、違うページから
  // 始めると収集内容が壊れる (実地では本棚の最終ページ ?page=34 に
  // 残っていたタブを再利用して発生した)。
  let expectedUrl = null;
  if (tab.url && !samePageUrl(tab.url, spec.startUrl)) {
    try {
      await chrome.tabs.update(tab.id, { url: spec.startUrl });
      expectedUrl = spec.startUrl;
    } catch (e) {
      /* 遷移できなければ従来どおり現在のページで進める */
    }
  }
  await waitForTabComplete(tab.id, expectedUrl);
  await sleepMs(TAB_SETTLE_MS);
  // ジョブ ID を発行して登録簿に載せてから LC_START を送る。以後の
  // 再開・取り込み・完了通知はこの ID とタブで照合される。
  const jobId = jobLib.newJobId();
  await jobRegistry.register(source, jobId, tab.id);
  const done = waitForDone(source, CATALOG_STEP_TIMEOUT_MS, spec.label, {
    jobId,
    tabId: tab.id,
  });
  try {
    await sendStart(tab.id, source, spec.label, jobId);
    await setJobStatus({ step: stepLabel, message: spec.label + " を収集中…" });
    const result = await done;
    if (!result.ok) {
      throw namedError("StepError", result.summary || spec.label + " の収集が失敗しました");
    }
    return result;
  } catch (e) {
    cancelDoneWaiter(source);
    throw e;
  } finally {
    await jobRegistry.clear(source);
  }
}

/*
 * Komiflo 作品詳細は「1つのタブで作品ページを順に開く」方式で収集する。
 *
 * 作品ページ (/item/{id}) は SPA 描画 + bot 保護で fetch では読めず、
 * 詳細は表示後の API 読み込みで初めて描画される。そのため、ワーカー
 * がタブを1つ開いて作品ページへ順に遷移させ、描画済みページ上の
 * コンテンツスクリプト (content/komiflo.js の単品モード) に1件ずつ
 * 抽出・適用させ、作品ごとの LC_DONE を集める。
 *
 * 遷移の起点は必ず購入一覧にする: 新規タブで作品ページを直接開くと
 * 空ページ・404 になることが実地で分かっており、ストアのページを
 * 一度表示した同じタブから遷移するのが安定して開ける経路である
 * (2026-12-07 ユーザー実地確認)。以前は一覧ページ内のツアー
 * (カードのメニュー→「i」ボタン) で遷移していたが、作品 ID の
 * 体系違いが直った後は直接遷移で安定するため、この単純な方式に
 * 置き換えた。
 *
 * ワーカーは各作品のステップを監視する (ウォッチドッグ)。実地では
 * サイト側のアラート "{}" → /error/404 のあとジョブが「収集中…」
 * のまま固まる事象があった (2026-12-07)。アラート表示中はページ側
 * JS が全て止まるため、ページ側だけに復旧を任せることはできない:
 * - タブが /error/... に一定時間留まれば、その作品を
 *   「サイトのエラーページに移動しました」の失敗として記録し、
 *   次の作品へ進む (次の遷移がエラーページを置き換える)
 * - 1件のステップが一定時間進まなければ (アラートで止まっている
 *   等)、その作品を「処理が中断されました」の失敗として記録し、
 *   タブを閉じて (アラートも消える) 新しいタブを購入一覧で
 *   温め直してから残りの作品を続ける
 * - タブの再作成が上限に達したら、ここまでの部分結果でジョブを
 *   終える (ステップごとの制限時間と強制終了は従来どおり最終防波堤)
 * 判断規則自体は lib/komiflo.js の tourWatchdogAction をそのまま
 * 使う (lastBeatAt にはステップ開始時刻を渡し、ステップ内の前進を
 * ハートビート代わりにする)。
 */
const KOMIFLO_LIST_URL = "https://store.komiflo.com/item/list/mycontents";

const ITEM_STEP_TIMEOUT_MS = 180 * 1000; // 1件の LC_DONE 待ちの上限 (最終防波堤)
const ITEM_WARMUP_SETTLE_MS = 3000; // 一覧表示後、作品ページへ移るまでの追加の待ち
const ITEM_ERROR_URL_MS = 10 * 1000; // /error/ に留まったら失敗として次へ進むまでの時間
const ITEM_STALL_MS = 120 * 1000; // 1件がこの時間進まなければ停滞とみなす
const ITEM_MAX_RECREATIONS = 2; // 停滞復旧でのタブ再作成の上限

/*
 * 停滞復旧: 固まったタブを閉じて (表示中のアラートも一緒に消える)、
 * 新しいタブを購入一覧で開き直す (温め直し)。登録簿は新しいタブへ
 * 付け替える。呼び出し側は、固まった作品を失敗として記録してから
 * 次の作品へ進む。
 */
async function recreateKomifloItemTab(sup) {
  const oldTabId = sup.tabId;
  const newTab = await chrome.tabs.create({ url: KOMIFLO_LIST_URL, active: true });
  sup.tabId = newTab.id;
  await jobRegistry.register("komiflo_item", sup.jobId, newTab.id);
  if (oldTabId != null && oldTabId !== newTab.id) {
    try {
      await chrome.tabs.remove(oldTabId);
    } catch (e) {
      /* 既に閉じられている場合は何もしない */
    }
  }
  try {
    await waitForTabComplete(newTab.id, KOMIFLO_LIST_URL);
  } catch (e) {
    /* 読み込み待ちが失敗しても、次の作品の遷移と開始で吸収する */
  }
  await sleepMs(ITEM_WARMUP_SETTLE_MS);
}

/*
 * 復旧の上限に達した場合の終了処理: ここまでの部分結果に、処理中の
 * 作品と未処理の作品を「処理が中断されました」の失敗として足し、
 * 通常の LC_DONE と同じ形の結果を組み立てて返す。
 */
function finishKomifloItemsInterrupted(sup, items, resultsById) {
  const results = { ...(resultsById || {}) };
  for (const item of items) {
    const id = String(item.work_id);
    if (!results[id]) {
      results[id] = { ok: false, reason: "処理が中断されました" };
    }
  }
  const agg = komifloLib.summariseTourResults(items, results);
  return {
    source: "komiflo_item",
    ok: true,
    interrupted: true,
    summary:
      "サイト側のエラーで中断しました（成功" +
      agg.okCount +
      "件・失敗" +
      agg.failCount +
      "件）",
    results: agg.list,
    jobId: sup.jobId,
  };
}

/*
 * 作品1件のステップを監視付きで実行する。タブを作品ページへ遷移
 * させ、読み込み完了後に LC_START (単品モード) を送り、作品ごとの
 * LC_DONE を待つ。監視の判断は tourWatchdogAction に委ねる。
 * 戻り値:
 * - { kind: "done", result }: LC_DONE が届いた (result はコレクターの結果)
 * - { kind: "item-failed", reason }: この作品だけの失敗 (エラーページ
 *   滞留、ページ側スクリプトへの接続失敗)。次の作品へ進んでよい
 * - { kind: "recreate" }: 停滞。この作品は失敗として記録し、タブを
 *   作り直してから次の作品へ進む
 * - { kind: "giveup" }: 再作成の上限到達。部分結果でジョブを終える
 * 待機自体のエラー (制限時間・タブ閉鎖・強制終了) はそのまま投げる。
 */
async function superviseKomifloItemStep(sup, item) {
  const done = waitForDone("komiflo_item", ITEM_STEP_TIMEOUT_MS, "Komiflo 作品詳細", {
    jobId: sup.jobId,
    tabId: sup.tabId,
  });
  let settled = false;
  let result = null;
  let error = null;
  done.then(
    (r) => {
      settled = true;
      result = r;
    },
    (e) => {
      settled = true;
      error = e;
    }
  );
  const stepStart = Date.now();
  let started = false; // LC_START を送れたか
  let errorSince = 0;
  try {
    await chrome.tabs.update(sup.tabId, { url: item.detail_url });
  } catch (e) {
    /* タブが消えている場合は待機側のタブ削除監視が settle する */
  }
  while (!settled) {
    // 完了・強制終了への反応を鈍らせないよう、短い刻みで待つ
    for (let i = 0; i < 4 && !settled; i++) {
      await sleepMs(500);
    }
    if (settled) break;
    let tab = null;
    try {
      tab = await chrome.tabs.get(sup.tabId);
    } catch (e) {
      tab = null;
    }
    if (!tab) {
      // タブが消えている。待機側のタブ削除監視が settle するはず
      // なので、次のループで error として拾う (万一 settle しなく
      // てもステップの制限時間が最終防波堤になる)
      continue;
    }
    let pathname = "";
    try {
      pathname = new URL(tab.url || "").pathname;
    } catch (e) {
      /* URL として解釈できなければ監視対象外として扱う */
    }
    const onErrorPage = pathname.startsWith("/error/");
    if (onErrorPage) {
      if (!errorSince) errorSince = Date.now();
    } else {
      errorSince = 0;
    }
    if (!started && !onErrorPage && tab.status === "complete") {
      // 作品ページに着いて読み込みが終わったら、少し置いてから
      // 単品モードの収集を開始させる
      const expected = "/item/" + item.work_id;
      if (pathname === expected || pathname === expected + "/") {
        await sleepMs(TAB_SETTLE_MS);
        try {
          await sendStart(sup.tabId, "komiflo_item", "Komiflo 作品詳細", sup.jobId, {
            work_id: item.work_id,
          });
          started = true;
        } catch (e) {
          cancelDoneWaiter("komiflo_item");
          return {
            kind: "item-failed",
            reason: "ページ側スクリプトに接続できませんでした",
          };
        }
      }
    }
    const action = komifloLib.tourWatchdogAction({
      now: Date.now(),
      lastBeatAt: stepStart,
      onErrorPage,
      errorSince,
      recreations: sup.recreations,
      maxRecreations: ITEM_MAX_RECREATIONS,
      errorUrlMs: ITEM_ERROR_URL_MS,
      stallMs: ITEM_STALL_MS,
    });
    if (action === "recover-error") {
      cancelDoneWaiter("komiflo_item");
      return {
        kind: "item-failed",
        reason: "サイトのエラーページに移動しました",
      };
    }
    if (action === "recreate") {
      cancelDoneWaiter("komiflo_item");
      return { kind: "recreate" };
    }
    if (action === "giveup") {
      cancelDoneWaiter("komiflo_item");
      return { kind: "giveup" };
    }
  }
  if (error) throw error;
  return { kind: "done", result };
}

// Komiflo 作品詳細の1ステップ: タブを1つ開いて購入一覧で温め、
// 作品ページを順に開いて1件ずつ収集し、作品ごとの結果を集計して
// 返す。タブはこのステップが所有し、終了時 (完了・失敗・強制終了)
// に必ず閉じる (停滞復旧で作り直した場合は、その時点のタブを
// 閉じる)。作品ごとのステップは監視付きで上限があるため、ジョブ
// 全体が無言で固まることはない (最終的には強制終了でも止められる)。
async function runKomifloItemsStep(items) {
  await setJobStatus({
    step: "作品詳細",
    message: "Komiflo 購入一覧を開いています…",
  });
  const sup = {
    jobId: jobLib.newJobId(),
    tabId: null,
    recreations: 0,
  };
  const tab = await chrome.tabs.create({ url: KOMIFLO_LIST_URL, active: true });
  sup.tabId = tab.id;
  try {
    await jobRegistry.register("komiflo_item", sup.jobId, tab.id);
    try {
      await waitForTabComplete(tab.id, KOMIFLO_LIST_URL);
      await sleepMs(ITEM_WARMUP_SETTLE_MS);
      const resultsById = {};
      let interrupted = null;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const id = String(item.work_id);
        // 強制終了で登録簿が消えていたら、それ以上進めない
        // (待機が無い合間に強制終了された場合の取りこぼし防止)
        if (!(await jobRegistry.check("komiflo_item", sup.jobId, sup.tabId))) {
          throw namedError("StepError", "ジョブが強制終了されました");
        }
        await setJobStatus({
          step: "作品詳細",
          message:
            "Komiflo 作品詳細 " + (i + 1) + "/" + items.length + ": " +
            (item.title || id),
        });
        const step = await superviseKomifloItemStep(sup, item);
        if (step.kind === "giveup") {
          interrupted = finishKomifloItemsInterrupted(sup, items, resultsById);
          break;
        }
        if (step.kind === "done") {
          if (!step.result.ok) {
            throw namedError(
              "StepError",
              step.result.summary || "Komiflo 作品詳細の収集が失敗しました"
            );
          }
          const entry = (step.result.results || []).find(
            (r) => r && String(r.work_id) === id
          );
          resultsById[id] = entry
            ? { ok: !!entry.ok, reason: entry.reason || "" }
            : { ok: false, reason: "結果が返りませんでした" };
        } else if (step.kind === "item-failed") {
          resultsById[id] = { ok: false, reason: step.reason };
        } else if (step.kind === "recreate") {
          resultsById[id] = { ok: false, reason: "処理が中断されました" };
          sup.recreations += 1;
          await setJobStatus({
            step: "作品詳細",
            message:
              "Komiflo 作品詳細の応答が止まったため、タブを作り直して再開します (" +
              sup.recreations +
              "/" +
              ITEM_MAX_RECREATIONS +
              ")…",
          });
          await recreateKomifloItemTab(sup);
        }
      }
      if (interrupted) return interrupted;
      const agg = komifloLib.summariseTourResults(items, resultsById);
      return {
        source: "komiflo_item",
        ok: true,
        summary:
          "Komiflo 作品詳細: " +
          agg.okCount +
          "件成功、" +
          agg.failCount +
          "件失敗 (対象 " +
          agg.list.length +
          "件)",
        results: agg.list,
        jobId: sup.jobId,
      };
    } finally {
      await jobRegistry.clear("komiflo_item");
    }
  } finally {
    if (sup.tabId != null) {
      try {
        await chrome.tabs.remove(sup.tabId);
      } catch (e) {
        /* 既に閉じられている場合は何もしない */
      }
    }
  }
}

function startSourceJob(source) {
  const spec = JOB_SOURCES[source];
  runJob(spec.label + " の収集", async () => {
    const result = await runCatalogStep(source, spec.label);
    return result.summary;
  });
}

function startKomifloBundle() {
  runJob("Komiflo まとめて収集", async () => {
    await runCatalogStep("komiflo", "購入一覧 (1/2)");
    await runCatalogStep("komiflo_receipt", "購入明細 (2/2)");
    return (
      "Komiflo まとめて収集が完了しました (購入一覧・購入明細を取り込みました)。" +
      "作品詳細は「Komiflo 作品詳細を収集」ボタンから別途収集できます。"
    );
  });
}

/*
 * Komiflo 作品詳細の収集本体 (単独ジョブ用)。詳細が未収集の作品を、
 * 1つのタブで作品ページを順に開いて収集する (方式の理由は
 * runKomifloItemsStep のコメント参照)。1件の失敗でジョブ全体は
 * 止めず、ステップが返した作品ごとの結果を集計して返す。
 * まとめて収集から分離した理由は、実地で1件の固まりがジョブ全体を
 * 止めてしまったため (2026-12-07)。
 */
async function collectKomifloItemDetails() {
  const store = await getStore();
  const items = await store.listKomifloPendingDetails(60);
  if (items.length === 0) return { total: 0, okCount: 0, failCount: 0 };
  const result = await runKomifloItemsStep(items);
  // 結果リストを work_id → 結果 の対応に戻し、対象リストに対する
  // 集計を共通規則 (lib/komiflo.js) で行う。結果に無い作品は
  // 「購入一覧で見つかりませんでした」の失敗として数える。
  const byId = {};
  for (const r of result.results || []) {
    if (r && r.work_id) byId[String(r.work_id)] = r;
  }
  const agg = komifloLib.summariseTourResults(items, byId);
  return {
    total: items.length,
    okCount: agg.okCount,
    failCount: agg.failCount,
    // ウォッチドッグが復旧を諦めて部分結果で終えた場合は、その旨の
    // メッセージをジョブの最終表示として使う
    interruptedSummary: result.interrupted ? result.summary || "" : "",
  };
}

function startKomifloItemsJob() {
  runJob("Komiflo 作品詳細", async () => {
    const r = await collectKomifloItemDetails();
    if (r.total === 0) {
      return "詳細未収集の Komiflo 作品はありません";
    }
    if (r.interruptedSummary) return r.interruptedSummary;
    return (
      "Komiflo 作品詳細: " + r.okCount + "件取り込み、" + r.failCount + "件失敗" +
      (r.failCount > 0 ? " (失敗した作品は次回の実行で再試行されます)" : "")
    );
  });
}

/* ---- メッセージ ----
 *
 * 送信元の検証方針 (監査 F4 / Codex §2):
 * - 制御系 (概要取得・詳細収集の再開/即時実行・ジョブ開始・ジョブ
 *   強制終了) は拡張機能のページ (ポップアップ / アプリ画面) からのみ
 *   受け付ける
 * - データ系 (取り込み・拡張メタ適用・明細適用) は、対象ソースの
 *   ホストで動くコンテンツスクリプトからのみ受け付け、さらに
 *   ワーカー発行ジョブの登録簿 (ジョブ ID + タブ) と照合する
 * - LC_JOB_CHECK はコレクターの再開可否の照合に応える
 * Web ページや他拡張からは externally_connectable が無いため到達しない。
 */

const EXT_PAGE_PREFIX = chrome.runtime.getURL("");

function isExtensionPageSender(sender) {
  return (
    !!sender &&
    sender.id === chrome.runtime.id &&
    typeof sender.url === "string" &&
    sender.url.startsWith(EXT_PAGE_PREFIX)
  );
}

// データ系メッセージを受け付ける送信元ホスト (メッセージ種別ごとのキー)
const DATA_SOURCE_HOSTS = {
  fanza_books: ["book.dmm.co.jp"],
  fanza_doujin: ["www.dmm.co.jp"],
  dlsite: ["play.dlsite.com"],
  komiflo: ["store.komiflo.com"],
  komiflo_item: ["store.komiflo.com"],
  komiflo_receipt: ["auth.komiflo.com"],
};

function contentSenderOk(sender, sourceKey) {
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab) return false;
  if (!Object.prototype.hasOwnProperty.call(DATA_SOURCE_HOSTS, sourceKey)) {
    return false;
  }
  let host = "";
  try {
    host = new URL(sender.url || "").host;
  } catch (e) {
    return false;
  }
  return DATA_SOURCE_HOSTS[sourceKey].includes(host);
}

// 送信元タブ + 登録簿 (ジョブ ID) まで含めたデータ系の受け付け判定
async function dataSenderOk(sender, sourceKey, jobId) {
  if (!contentSenderOk(sender, sourceKey)) return false;
  return jobRegistry.check(sourceKey, jobId, sender.tab.id);
}

function deny(sendResponse, message) {
  sendResponse({ ok: false, message });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "LC_JOB_CHECK") {
    // コレクターの再開可否: 送信元タブとジョブ ID が登録簿と一致するか
    (async () => {
      if (!sender || !sender.tab) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      const ok = await jobRegistry.check(msg.source, msg.jobId, sender.tab.id);
      sendResponse({ ok });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === "LC_PROGRESS") {
    // Komiflo 作品詳細ジョブの途中経過をジョブステータスへ反映する
    // (ポップアップが開き直されても進捗が追えるようにするため。
    // ポップアップ自身も LC_PROGRESS を直接受けて表示する)。
    // 送信元は対象ホストのコンテンツスクリプトに限る。
    if (
      jobRunning &&
      msg.source === "komiflo_item" &&
      typeof msg.message === "string" &&
      contentSenderOk(sender, "komiflo_item")
    ) {
      setJobStatus({ step: "作品詳細", message: msg.message });
    }
    return;
  }

  if (msg.type === "LC_IMPORT_ROWS") {
    (async () => {
      const rows = Array.isArray(msg.rows) ? msg.rows : [];
      const sources = new Set(
        rows.map((r) => (r && typeof r === "object" ? r.source : null))
      );
      if (
        rows.length === 0 ||
        sources.size !== 1 ||
        !(await dataSenderOk(sender, rows[0].source, msg.jobId))
      ) {
        deny(sendResponse, "取り込みを受け付けられませんでした (送信元またはジョブが確認できません)");
        return;
      }
      const store = await getStore();
      const result = await store.importRows(rows, {
        note: "拡張機能の目録収集から取り込み",
        kind: "import",
      });
      sendResponse({ ok: true, ...result });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_APPLY_ENRICHMENT") {
    // 描画済みページのコンテンツスクリプトが集めた詳細 (Komiflo 作品ページ等)
    (async () => {
      const entries = Array.isArray(msg.entries) ? msg.entries : [];
      const ok =
        entries.length > 0 &&
        entries.every((e) => e && e.source === "komiflo") &&
        (await dataSenderOk(sender, "komiflo_item", msg.jobId));
      if (!ok) {
        deny(sendResponse, "詳細の適用を受け付けられませんでした (送信元またはジョブが確認できません)");
        return;
      }
      const store = await getStore();
      const result = await store.applyEnrichment(entries, msg.note || "");
      sendResponse({ ok: true, ...result });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_APPLY_RECEIPT_DATES") {
    // Komiflo 購入明細のタイトル→日付を komiflo 作品の購入日に適用する
    (async () => {
      if (!(await dataSenderOk(sender, "komiflo_receipt", msg.jobId))) {
        deny(sendResponse, "購入日の適用を受け付けられませんでした (送信元またはジョブが確認できません)");
        return;
      }
      const store = await getStore();
      const result = await store.applyReceiptDates(msg.pairs || []);
      sendResponse({ ok: true, ...result });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_GET_OVERVIEW") {
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      const store = await getStore();
      const stats = await store.stats();
      const settings = await enrich.loadSettings(chrome.storage.local);
      sendResponse({ ok: true, stats, settings });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_ENRICH_RESUME") {
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      const settings = await enrich.loadSettings(chrome.storage.local);
      settings.suspended = false;
      settings.suspendReason = "";
      settings.lastMessage = "手動で再開しました";
      await enrich.saveSettings(chrome.storage.local, settings);
      sendResponse({ ok: true });
      tick();
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_ENRICH_RUN_NOW") {
    if (!isExtensionPageSender(sender)) {
      deny(sendResponse, "送信元が確認できません");
      return;
    }
    tick().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "LC_FORCE_CANCEL") {
    // ポップアップの「ジョブを強制終了」。固まったジョブの解除が目的なので、
    // 実行中ジョブの有無にかかわらず受け付ける (ワーカー再起動直後の
    // stale な保存済みステータスもここで解除できる)
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      await forceCancelJob();
      sendResponse({ ok: true, message: "ジョブを強制終了しました" });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_RUN_SOURCE") {
    // ポップアップの「開いて収集」。応答は開始可否のみで、
    // ジョブ本体はバックグラウンドで進む (進捗は lcJobStatus)
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      const source = msg.source;
      if (!Object.prototype.hasOwnProperty.call(JOB_SOURCES, source) || source === "komiflo_receipt") {
        sendResponse({ ok: false, message: "不明なソースです: " + source });
        return;
      }
      if ((await jobBusy()) || !tryBeginJob()) {
        sendResponse({ ok: false, message: "別の収集が実行中です" });
        return;
      }
      startSourceJob(source);
      sendResponse({
        ok: true,
        message: JOB_SOURCES[source].label + " の収集を開始しました",
      });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_RUN_KOMIFLO_BUNDLE") {
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      if ((await jobBusy()) || !tryBeginJob()) {
        sendResponse({ ok: false, message: "別の収集が実行中です" });
        return;
      }
      startKomifloBundle();
      sendResponse({ ok: true, message: "Komiflo まとめて収集を開始しました" });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_RUN_KOMIFLO_ITEMS") {
    // ポップアップの「Komiflo 作品詳細を収集」。まとめて収集とは別の
    // 単独ジョブとして、未収集の作品詳細だけを1件ずつ収集する
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      if ((await jobBusy()) || !tryBeginJob()) {
        sendResponse({ ok: false, message: "別の収集が実行中です" });
        return;
      }
      startKomifloItemsJob();
      sendResponse({ ok: true, message: "Komiflo 作品詳細の収集を開始しました" });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }
});
