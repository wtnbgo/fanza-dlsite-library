"use strict";
/*
 * 統合蔵書ライブラリ — サービスワーカー
 *
 * 役割:
 * - コンテンツスクリプトの目録収集結果 (LC_IMPORT_ROWS) を IndexedDB へ取り込む
 * - chrome.alarms (1分間隔) で詳細収集を少しずつ進める。取得はログイン不要の
 *   公開ページのみで、ブラウザ自身の Cookie を使う (年齢確認は普段の
 *   ブラウジングで通過済みのことが多い)。解析はオフスクリーンドキュメントに
 *   委ねる。停止条件 (403/429・ログイン壁・CAPTCHA) に当たったら中断し、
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

async function fetchOnce(url) {
  let resp;
  try {
    resp = await fetch(url, {
      credentials: "include",
      headers: { "Accept-Language": "ja,en;q=0.5" },
    });
  } catch (e) {
    throw namedError("FetchError", "取得に失敗しました: " + url + ": " + e.message);
  }
  if (resp.status === 403 || resp.status === 429) {
    throw namedError("BlockedError", "HTTP " + resp.status + ": " + url);
  }
  if (resp.status === 404 || resp.status === 410) {
    throw namedError("NotFoundError", "HTTP " + resp.status + ": " + url);
  }
  if (!resp.ok) {
    throw namedError("FetchError", "HTTP " + resp.status + ": " + url);
  }
  return { finalUrl: resp.url, html: await resp.text() };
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

async function fetchPublicPage(url) {
  let res = await fetchOnce(url);
  assertFetchHost(res.finalUrl);
  if (enrich.isAgeCheckUrl(res.finalUrl)) {
    // ブラウザで「同意する」を押すのと同じ declared=yes の URL を1回辿る
    try {
      await fetchOnce(enrich.ageGateUrl(url));
    } catch (e) {
      if (e.name === "BlockedError") throw e;
      // ゲート側の失敗は致命的でない (本体の再取得結果で判定する)
    }
    res = await fetchOnce(url);
    assertFetchHost(res.finalUrl);
    if (enrich.isAgeCheckUrl(res.finalUrl)) {
      throw namedError("BlockedError", "年齢確認を通過できませんでした: " + url);
    }
  }
  const reason = enrich.blockedReason(res.finalUrl, res.html);
  if (reason) throw namedError("BlockedError", reason + ": " + url);
  return res;
}

/* ---- オフスクリーンでの解析 ---- */

async function ensureOffscreen() {
  const url = chrome.runtime.getURL("offscreen.html");
  let contexts = [];
  try {
    contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
  } catch (e) {
    /* getContexts が無い環境では作成を試みる */
  }
  if (contexts && contexts.length) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: [chrome.offscreen.Reason.DOM_PARSER],
    justification:
      "FANZA / DLsite の公開詳細ページの HTML を解析して拡張メタを取り出すため",
  });
}

async function parseViaOffscreen(source, html) {
  await ensureOffscreen();
  const resp = await chrome.runtime.sendMessage({
    type: "LC_PARSE_REQUEST",
    source,
    html,
  });
  if (!resp) throw namedError("FetchError", "パーサから応答がありません");
  if (!resp.ok) {
    throw namedError(resp.errorName || "FetchError", resp.message || "解析に失敗しました");
  }
  return resp.result;
}

/* ---- 詳細収集の1ステップ ---- */

let ticking = false;

async function enrichOne(store, settings, work) {
  const label = work.source + "/" + work.work_id + " 「" + work.title + "」";
  const url = enrich.detailUrlFor(work);
  try {
    if (!url) throw namedError("FetchError", "詳細 URL がありません");
    const { html } = await fetchPublicPage(url);
    const parsed = await parseViaOffscreen(work.source, html);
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
  await enrich.saveSettings(chrome.storage.local, settings);
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const settings = await enrich.loadSettings(chrome.storage.local);
    if (!settings.enabled || settings.suspended) return;
    if (settings.doneToday >= settings.dailyMax) return;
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

/* ---- 「開いて収集」ジョブランナー ----
 *
 * ポップアップのボタンから起動する。対象ページのタブが無ければ開き、
 * 読み込み完了を待ってからコンテンツスクリプトへ LC_START を送り、
 * コンテンツスクリプトが broadcast する LC_DONE (ソース + ジョブ ID +
 * 送信元タブで照合) を待って完了とする。同時に走るジョブは1つだけ。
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
const ITEM_STEP_TIMEOUT_MS = 2 * 60 * 1000; // 作品ページ1件の上限
const TAB_LOAD_TIMEOUT_MS = 60 * 1000;
const TAB_SETTLE_MS = 1500; // 読み込み完了後の描画待ち
const START_RETRY_COUNT = 15; // コンテンツスクリプト未注入へのリトライ回数
const JOB_STATUS_STALE_MS = 11 * 60 * 1000; // これより古い running は失効扱い

let jobRunning = false;
const doneWaiters = new Map(); // source -> { resolve, reject, timer, jobId, tabId }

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
  doneWaiters.delete(msg.result.source);
  clearTimeout(waiter.timer);
  waiter.resolve(msg.result);
});

function waitForDone(source, timeoutMs, label, expected) {
  const prev = doneWaiters.get(source);
  if (prev) {
    clearTimeout(prev.timer);
    prev.reject(namedError("StepError", label + " の待機が新しい待機に置き換わりました"));
  }
  let waiter;
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      doneWaiters.delete(source);
      reject(
        namedError(
          "StepError",
          label + " の収集がタイムアウトしました (制限時間内に完了しませんでした)。" +
            "タブの表示を確認してください"
        )
      );
    }, timeoutMs);
    waiter = {
      resolve,
      reject,
      timer,
      jobId: expected ? expected.jobId : null,
      tabId: expected ? expected.tabId : null,
    };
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
    doneWaiters.delete(source);
    clearTimeout(waiter.timer);
    waiter.reject(namedError("StepError", "ステップの開始に失敗しました"));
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

async function waitForTabComplete(tabId) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (e) {
    /* 取得できなければ onUpdated で待つ */
  }
  if (tab && tab.status === "complete") return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(namedError("StepError", "ページの読み込みがタイムアウトしました"));
    }, TAB_LOAD_TIMEOUT_MS);
    function listener(id, info) {
      if (id === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function findOrCreateTab(spec) {
  const tabs = await chrome.tabs.query({ url: spec.urlPattern });
  if (tabs && tabs.length) return tabs[0];
  return chrome.tabs.create({ url: spec.startUrl, active: true });
}

// コンテンツスクリプトの注入が終わっていない間は少し待って送り直す。
// 成功したら null、失敗したら最後のエラーを返す。
async function trySendStart(tabId, source, jobId) {
  let lastError = null;
  for (let i = 0; i < START_RETRY_COUNT; i++) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: "LC_START", source, jobId });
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

async function sendStart(tabId, source, label, jobId) {
  let lastError = await trySendStart(tabId, source, jobId);
  if (!lastError) return;
  if (isConnectionError(lastError)) {
    // 拡張機能を読み込む前から開かれていたタブにはコンテンツスクリプトが
    // 注入されておらず、受信側が存在しない。その場合はタブを一度だけ
    // リロードして注入し直し、読み込み完了を待ってから送り直す。
    try {
      await chrome.tabs.reload(tabId);
      await waitForTabComplete(tabId);
      await sleepMs(TAB_SETTLE_MS);
      lastError = await trySendStart(tabId, source, jobId);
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
  await waitForTabComplete(tab.id);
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

// Komiflo 作品ページ1件: 専用タブを開いて収集し、終わったら閉じる
async function runKomifloItemStep(item) {
  const label = "Komiflo 作品詳細 (" + item.work_id + ")";
  const tab = await chrome.tabs.create({ url: item.detail_url, active: true });
  const jobId = jobLib.newJobId();
  await jobRegistry.register("komiflo_item", jobId, tab.id);
  try {
    await waitForTabComplete(tab.id);
    // 開いた先が想定の作品ページであることを確認してから開始する
    // (URL は検証済み ID から組み立ててあるが、リダイレクト等で
    // 別ページに落ちていたら開始しない)
    let loadedUrl = "";
    try {
      const loaded = await chrome.tabs.get(tab.id);
      loadedUrl = (loaded && loaded.url) || "";
    } catch (e) {
      /* 取得できなければ不一致として扱う */
    }
    let pathname = "";
    try {
      pathname = new URL(loadedUrl).pathname;
    } catch (e) {
      /* そのまま不一致 */
    }
    if (
      pathname !== "/item/" + item.work_id &&
      pathname !== "/item/" + item.work_id + "/"
    ) {
      throw namedError(
        "StepError",
        label + " のページ URL が想定と異なります: " + (loadedUrl || "(取得できませんでした)")
      );
    }
    await sleepMs(TAB_SETTLE_MS);
    const done = waitForDone("komiflo_item", ITEM_STEP_TIMEOUT_MS, label, {
      jobId,
      tabId: tab.id,
    });
    try {
      await sendStart(tab.id, "komiflo_item", label, jobId);
      const result = await done;
      if (!result.ok) {
        throw namedError("StepError", result.summary || label + " の収集が失敗しました");
      }
      return result;
    } catch (e) {
      cancelDoneWaiter("komiflo_item");
      throw e;
    }
  } finally {
    await jobRegistry.clear("komiflo_item");
    // タイムアウト時もタブを閉じる (残ったスクリプトの遅延 LC_DONE を防ぐ)
    try {
      await chrome.tabs.remove(tab.id);
    } catch (e) {
      /* 既に閉じられている場合は何もしない */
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
    await runCatalogStep("komiflo", "購入一覧 (1/3)");
    await runCatalogStep("komiflo_receipt", "購入明細 (2/3)");
    const store = await getStore();
    const items = await store.listKomifloPendingDetails(60);
    let doneCount = 0;
    for (const item of items) {
      await setJobStatus({
        step: "作品詳細 (3/3)",
        message:
          "作品詳細 " + (doneCount + 1) + "/" + items.length +
          ": 「" + item.title + "」",
      });
      await runKomifloItemStep(item);
      doneCount += 1;
    }
    return (
      "Komiflo まとめて収集が完了しました (購入一覧・購入明細を取り込み、" +
      "作品詳細 " + doneCount + " 件を収集しました" +
      (items.length === 0 ? "。詳細の未収集はありませんでした" : "") + ")。"
    );
  });
}

/* ---- メッセージ ----
 *
 * 送信元の検証方針 (監査 F4 / Codex §2):
 * - 制御系 (概要取得・詳細収集の再開/即時実行・ジョブ開始) は拡張機能の
 *   ページ (ポップアップ / アプリ画面) からのみ受け付ける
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
});
