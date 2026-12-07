"use strict";
/*
 * 統合蔵書ライブラリ — サービスワーカー
 *
 * 役割:
 * - コンテンツスクリプトの目録収集結果 (LC_IMPORT_ROWS) を IndexedDB へ取り込む
 * - 詳細収集ジョブ (全ソース共通): 1つのタブを作品ページへ順に遷移
 *   させ、描画済みページ上のコンテンツスクリプトに1件ずつ抽出・適用
 *   させる (タブ順次遷移方式。旧来の chrome.alarms + fetch による
 *   バックグラウンド自動収集は廃止した)。ポップアップの
 *   「詳細収集を開始」と、アプリの作品詳細の「詳細を再取得」
 *   (1作品だけ強制実行) から起動する
 * - アプリ画面・ポップアップへの統計の受け渡し
 */
importScripts(
  "lib/model.js",
  "lib/komiflo.js",
  "lib/jobstate.js",
  "lib/parse.js",
  "lib/enrich.js",
  "lib/store.js",
  "lib/idb_backend.js"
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

/*
 * 出版社・レーベルの基本情報フィールドへの昇格修復 (旧形式では extra
 * に保持されていた値を publisher / label へ引き上げる)。修復パスと
 * 同じタイミングに走らせる。冪等 (ワーカーの寿命内では1回だけ実行)。
 */
let publisherLabelRepairPromise = null;
function runPublisherLabelRepair() {
  if (!publisherLabelRepairPromise) {
    publisherLabelRepairPromise = (async () => {
      try {
        const store = await getStore();
        const r = await store.repairPublisherLabelFields();
        if (r.updated > 0) {
          console.info(
            "[lc-fields] 出版社・レーベルを基本情報へ引き上げました: " + r.updated + "件"
          );
        }
      } catch (e) {
        console.error("[lc-fields]", e);
      }
    })();
  }
  return publisherLabelRepairPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  runPublisherLabelRepair();
});
chrome.runtime.onStartup.addListener(() => {
  runPublisherLabelRepair();
});
runPublisherLabelRepair();

/*
 * shelf_works の position 埋め戻し (本棚の手動レイアウトの土台)。
 * 修復パスと同じタイミングに走らせる。冪等で、連番が合って
 * いない行だけを書き換える (ワーカーの寿命内では1回だけ実行)。
 */
let shelfPositionRepairPromise = null;
function runShelfPositionRepair() {
  if (!shelfPositionRepairPromise) {
    shelfPositionRepairPromise = (async () => {
      try {
        const store = await getStore();
        const r = await store.repairShelfWorkPositions();
        if (r.updated > 0) {
          console.info(
            "[lc-shelves] 本棚の並び順 (position) を埋め戻しました: " + r.updated + "件"
          );
        }
      } catch (e) {
        console.error("[lc-shelves]", e);
      }
    })();
  }
  return shelfPositionRepairPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  runShelfPositionRepair();
});
chrome.runtime.onStartup.addListener(() => {
  runShelfPositionRepair();
});
runShelfPositionRepair();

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

// 強制終了ボタンから止められたかどうか (runJob の終了ステータスを
// "failed" ではなく "stopped" に振り分けるために使う)
let forceCancelRequested = false;

// 目録コレクターの LC_PROGRESS を lcJobStatus へ反映する際の重複除け
// (同人のスクロール収集など、同じ内容が繰り返し届くため)
let lastProgressKey = "";

/*
 * ジョブの開始・終了で lcJobStatus に書く形 (表示整形は
 * lib/jobstatus.js が担当する):
 * - 開始時: kind / state / startedAt を立て、カウンタ類はリセットする
 *   (前回ジョブの件数が残らないようにするため)。ok / failed / skipped
 *   は詳細収集系だけが数えるので、それ以外のジョブでは null にして
 *   「内訳なし (done = 収集済み件数)」と区別する
 * - 終了時: state (done / failed / stopped) と finishedAt を書く。
 *   カウンタ類は本体側の最後の書き込みがそのまま残る (マージのため)
 */
async function runJob(label, body, kind) {
  forceCancelRequested = false;
  lastProgressKey = "";
  const detailStyle = kind === "detail" || kind === "detail_one";
  await setJobStatus({
    running: true,
    state: "running",
    kind: kind || "",
    label,
    step: "",
    message: label + " を開始しました",
    startedAt: model.nowIso(),
    finishedAt: null,
    total: null,
    done: 0,
    ok: detailStyle ? 0 : null,
    failed: detailStyle ? 0 : null,
    skipped: detailStyle ? 0 : null,
    current: "",
  });
  try {
    const summary = await body();
    await setJobStatus({
      running: false,
      state: "done",
      step: "",
      current: "",
      message: summary,
      finishedAt: model.nowIso(),
    });
  } catch (e) {
    if (forceCancelRequested) {
      await setJobStatus({
        running: false,
        state: "stopped",
        step: "",
        current: "",
        message: "ジョブを強制終了しました",
        finishedAt: model.nowIso(),
      });
    } else {
      const message = (e && e.message) || String(e);
      await setJobStatus({
        running: false,
        state: "failed",
        step: "",
        current: "",
        message: "中止しました: " + message,
        finishedAt: model.nowIso(),
      });
    }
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
  // runJob 側の終了書き込みが state を "stopped" に振り分けるための印。
  // ワーカー再起動直後でメモリ上にジョブが無い場合は、この後の
  // setJobStatus がそのまま最終状態になる
  forceCancelRequested = true;
  for (const waiter of Array.from(doneWaiters.values())) {
    waiter.settle(
      null,
      namedError("StepError", "ジョブが強制終了されました")
    );
  }
  try {
    const jobState = jobLib.createJobState(chrome.storage.session);
    const sources = [...Object.keys(JOB_SOURCES), "komiflo_item", "detail"];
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
    state: "stopped",
    step: "",
    current: "",
    message: "ジョブを強制終了しました",
    finishedAt: model.nowIso(),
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
// extra は LC_START に載せる追加フィールド (詳細収集の対象作品など)。
// コレクター側は同じジョブ ID の再送を無視する / 作品単位で冪等に
// 振る舞うため、リトライで二重に開始されることはない。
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
 * 詳細収集 (全ソース共通、タブ順次遷移方式)
 *
 * 作品の詳細情報は、ワーカーがタブを1つ開いて作品ページへ順に
 * 遷移させ、描画済みページ上のコンテンツスクリプトに1件ずつ
 * 抽出・適用させる。1件が終わったら間を空けず次へ進む (放置して
 * 動かす前提で、速度より確実さを取る)。方式を全ソースで統一した
 * 理由は、取得経路ごとに挙動が違うことによる取りこぼし (公開
 * ページの HTML にしか無い項目と、ログイン後の表示でしか出ない
 * 項目の混在) を無くすため。描画済みページを読むため、ブックスの
 * 購入日 (購入済み欄) のようにログイン時の表示でしか出ない項目も
 * そのまま取れる。
 *
 * ソースごとの下準備:
 * - Komiflo: 他のソースと同じく作品ページへ直接遷移する。事前の
 *   温めはしない。ただし作品がサイトのエラーページに落ちた場合に
 *   限り、その作品だけ購入一覧を表示して温めてから入り直し、
 *   1回だけ再試行する (オンデマンド温め。再試行でも落ちたら
 *   失敗として記録し、次の作品では温め直さない)
 * - DMM (ブックス・同人): 年齢確認に落ちたら、ブラウザで
 *   「同意する」を押すのと同じ declared=yes の URL を1回辿って
 *   作品ページへ入り直す
 * - DLsite: そのまま作品ページへ遷移する
 *
 * ワーカーは各作品のステップを監視する (ウォッチドッグ)。実地では
 * サイト側のアラート "{}" → /error/404 のあとジョブが「収集中…」
 * のまま固まる事象があった (2026-12-07)。アラート表示中はページ側
 * JS が全て止まるため、ページ側だけに復旧を任せることはできない:
 * - タブが /error/... に一定時間留まれば、その作品を
 *   「サイトのエラーページに移動しました」の失敗として記録し、
 *   次の作品へ進む (次の遷移がエラーページを置き換える)
 * - ログイン壁の URL に一定時間留まれば停止条件としてジョブを
 *   中断する (部分結果は残す)
 * - 1件のステップが一定時間進まなければ (アラートで止まっている
 *   等)、その作品を「処理が中断されました」の失敗として記録し、
 *   タブを閉じて (アラートも消える) 新しいタブで残りの作品を
 *   続ける。再作成が上限に達したら部分結果でジョブを終える
 * 判断規則自体は lib/komiflo.js の tourWatchdogAction をそのまま
 * 使う (lastBeatAt にはステップ開始時刻を渡し、ステップ内の前進を
 * ハートビート代わりにする)。
 */
const DETAIL_JOB_SOURCE = "detail";
const KOMIFLO_LIST_URL = "https://store.komiflo.com/item/list/mycontents";

const DETAIL_STEP_TIMEOUT_MS = 180 * 1000; // 1件の LC_DONE 待ちの上限 (最終防波堤)
const DETAIL_SETTLE_MS = 800; // 作品ページ到着後、開始までの短い描画待ち
const DETAIL_WARMUP_SETTLE_MS = 3000; // Komiflo のオンデマンド温め後、作品ページへ移るまでの待ち
const DETAIL_ERROR_URL_MS = 10 * 1000; // エラーページ・ログイン壁に留まったら次へ進む/中断するまでの時間
const DETAIL_STALL_MS = 120 * 1000; // 1件がこの時間進まなければ停滞とみなす
const DETAIL_MAX_RECREATIONS = 2; // 停滞復旧でのタブ再作成の上限
const DETAIL_JOB_LIMIT = 500; // 1回のジョブで処理する対象の上限

// タブを開く (作り直す) ときの最初の遷移先。全ソースとも作品
// ページへ直接遷移する (Komiflo の事前の温めはしない)。DMM は
// 年齢確認ゲート経由 (着地は作品ページ)。
function detailWarmUrlFor(item) {
  if (item.source === "fanza_books" || item.source === "fanza_doujin") {
    return enrich.ageGateUrl(item.detail_url);
  }
  return item.detail_url;
}

// 最初の遷移の着地先 (読み込み完了の判定に使う)
function detailWarmLandingFor(item) {
  return item.detail_url;
}

/*
 * 停滞復旧: 固まったタブを閉じて (表示中のアラートも一緒に消える)、
 * 次の作品ページへ直接遷移する新しいタブを開き直す (Komiflo でも
 * 購入一覧での温め直しはしない)。登録簿は新しいタブへ付け替える。
 * 呼び出し側は、固まった作品を失敗として記録してから、次の作品が
 * ある場合にだけこれを呼ぶ。
 */
async function recreateDetailTab(sup, nextItem) {
  const oldTabId = sup.tabId;
  const newTab = await chrome.tabs.create({
    url: detailWarmUrlFor(nextItem),
    active: true,
  });
  sup.tabId = newTab.id;
  await jobRegistry.register(DETAIL_JOB_SOURCE, sup.jobId, newTab.id);
  if (oldTabId != null && oldTabId !== newTab.id) {
    try {
      await chrome.tabs.remove(oldTabId);
    } catch (e) {
      /* 既に閉じられている場合は何もしない */
    }
  }
  try {
    await waitForTabComplete(newTab.id, detailWarmLandingFor(nextItem));
  } catch (e) {
    /* 読み込み待ちが失敗しても、次の作品の遷移と開始で吸収する */
  }
  await sleepMs(TAB_SETTLE_MS);
}

// 対象リストと作品ごとの結果から、ソース別 + 合計のサマリを作る
function summariseDetailRun(items, resultsByKey) {
  const per = new Map(); // source -> {total, ok, fail, skip}
  let ok = 0;
  let fail = 0;
  let skip = 0;
  for (const item of items) {
    if (!per.has(item.source)) {
      per.set(item.source, { total: 0, ok: 0, fail: 0, skip: 0 });
    }
    const p = per.get(item.source);
    p.total += 1;
    const r = resultsByKey[item.key];
    if (r && r.ok) {
      p.ok += 1;
      ok += 1;
    } else if (r && r.skipped) {
      p.skip += 1;
      skip += 1;
    } else {
      p.fail += 1;
      fail += 1;
    }
  }
  const parts = [];
  for (const source of model.SOURCES) {
    const p = per.get(source);
    if (!p) continue;
    parts.push(
      model.SOURCE_LABELS[source] + " " + p.ok + "/" + p.total + "件成功"
    );
  }
  return {
    total: items.length,
    okCount: ok,
    failCount: fail,
    skipCount: skip,
    summary:
      "詳細収集: " + ok + "件成功、" + fail + "件失敗、" + skip +
      "件スキップ (対象 " + items.length + "件)" +
      (parts.length ? " [" + parts.join(" / ") + "]" : ""),
  };
}

/*
 * 復旧の上限到達・停止条件での終了処理: ここまでの部分結果に、
 * 未処理の作品を「処理が中断されました」の失敗として足して
 * サマリを組み立てる。
 */
function finishDetailRunInterrupted(items, resultsByKey, message) {
  const results = { ...resultsByKey };
  for (const item of items) {
    if (!results[item.key]) {
      results[item.key] = { ok: false, reason: "処理が中断されました" };
    }
  }
  const agg = summariseDetailRun(items, results);
  return {
    ...agg,
    interrupted: true,
    summary:
      message +
      "（成功" + agg.okCount + "件・失敗" + agg.failCount +
      "件・スキップ" + agg.skipCount + "件）",
  };
}

/*
 * 作品1件のステップを監視付きで実行する。タブを作品ページへ直接
 * 遷移させ、到着を確認して LC_START (単品モード) を送り、作品
 * ごとの LC_DONE を待つ。Komiflo の作品がエラーページに落ちた
 * 場合だけ、購入一覧で温めてからその作品を1回だけ再試行する。
 * 監視の判断は tourWatchdogAction に委ねる。
 * 戻り値:
 * - { kind: "done", result }: LC_DONE が届いた (result はコレクターの結果)
 * - { kind: "item-failed", reason }: この作品だけの失敗 (エラーページ
 *   滞留、年齢確認を通過できない、ページ側スクリプトへの接続失敗)。
 *   次の作品へ進んでよい
 * - { kind: "blocked", reason }: 停止条件 (ログイン壁)。ジョブを中断する
 * - { kind: "recreate" }: 停滞。この作品は失敗として記録し、タブを
 *   作り直してから次の作品へ進む
 * - { kind: "giveup" }: 再作成の上限到達。部分結果でジョブを終える
 * 待機自体のエラー (制限時間・タブ閉鎖・強制終了) はそのまま投げる。
 */
async function superviseDetailItemStep(sup, item) {
  const done = waitForDone(DETAIL_JOB_SOURCE, DETAIL_STEP_TIMEOUT_MS, "詳細収集", {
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
  let stepStart = Date.now();
  let started = false; // LC_START を送れたか
  let gated = false; // 年齢確認ゲートを辿ったか
  let warmedRetry = false; // Komiflo のオンデマンド温め+再試行を使ったか
  let errorSince = 0;
  let blockedSince = 0;
  let ageSince = 0;

  // 作品ページへ遷移する (既に着いている場合はそのまま)
  try {
    const cur = await chrome.tabs.get(sup.tabId);
    if (
      !(
        cur.status === "complete" &&
        enrich.detailUrlMatches(item.source, item.work_id, cur.url || "")
      )
    ) {
      await chrome.tabs.update(sup.tabId, { url: item.detail_url });
    }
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
    const url = tab.url || "";
    let pathname = "";
    try {
      pathname = new URL(url).pathname;
    } catch (e) {
      /* URL として解釈できなければ監視対象外として扱う */
    }
    // 年齢確認に落ちたら、同意ゲートを1回だけ辿って作品ページへ戻る
    if (enrich.isAgeCheckUrl(url)) {
      if (!gated) {
        gated = true;
        try {
          await chrome.tabs.update(sup.tabId, {
            url: enrich.ageGateUrl(item.detail_url),
          });
        } catch (e) {
          /* 遷移できなければ滞留として扱う */
        }
        continue;
      }
      if (!ageSince) ageSince = Date.now();
    } else {
      ageSince = 0;
    }
    if (gated && ageSince && Date.now() - ageSince > DETAIL_ERROR_URL_MS) {
      cancelDoneWaiter(DETAIL_JOB_SOURCE);
      return { kind: "item-failed", reason: "年齢確認を通過できませんでした" };
    }
    // ログイン壁は停止条件: 一定時間留まったらジョブを中断する
    const blocked = enrich.blockedReason(url, null);
    if (blocked) {
      if (!blockedSince) blockedSince = Date.now();
    } else {
      blockedSince = 0;
    }
    if (blocked && Date.now() - blockedSince > DETAIL_ERROR_URL_MS) {
      cancelDoneWaiter(DETAIL_JOB_SOURCE);
      return { kind: "blocked", reason: blocked };
    }
    const onErrorPage = pathname.startsWith("/error/");
    if (onErrorPage) {
      if (!errorSince) errorSince = Date.now();
    } else {
      errorSince = 0;
    }
    if (
      !started &&
      !onErrorPage &&
      !blocked &&
      tab.status === "complete" &&
      enrich.detailUrlMatches(item.source, item.work_id, url)
    ) {
      // 作品ページに着いて読み込みが終わったら、少し置いてから
      // 単品モードの収集を開始させる
      await sleepMs(DETAIL_SETTLE_MS);
      try {
        await sendStart(sup.tabId, DETAIL_JOB_SOURCE, "詳細収集", sup.jobId, {
          work: { source: item.source, work_id: item.work_id },
        });
        started = true;
      } catch (e) {
        cancelDoneWaiter(DETAIL_JOB_SOURCE);
        return {
          kind: "item-failed",
          reason: "ページ側スクリプトに接続できませんでした",
        };
      }
    }
    const action = komifloLib.tourWatchdogAction({
      now: Date.now(),
      lastBeatAt: stepStart,
      onErrorPage,
      errorSince,
      recreations: sup.recreations,
      maxRecreations: DETAIL_MAX_RECREATIONS,
      errorUrlMs: DETAIL_ERROR_URL_MS,
      stallMs: DETAIL_STALL_MS,
    });
    if (action === "recover-error") {
      if (item.source === "komiflo" && !warmedRetry) {
        // Komiflo のオンデマンド温め: エラーページに落ちた作品だけ、
        // 購入一覧を表示して温めてから作品ページへ入り直し、1回だけ
        // 再試行する。再試行でも落ちたら失敗として記録する (同じ
        // 作品で二度は温めない。次の作品はまた直接遷移から始める)
        warmedRetry = true;
        started = false;
        errorSince = 0;
        stepStart = Date.now(); // 再試行分に停滞判定の起点を移す
        try {
          await chrome.tabs.update(sup.tabId, { url: KOMIFLO_LIST_URL });
          await waitForTabComplete(sup.tabId, KOMIFLO_LIST_URL);
        } catch (e) {
          /* 読み込み待ちが失敗しても、作品ページへの遷移で吸収する */
        }
        await sleepMs(DETAIL_WARMUP_SETTLE_MS);
        try {
          await chrome.tabs.update(sup.tabId, { url: item.detail_url });
        } catch (e) {
          /* タブが消えている場合は待機側のタブ削除監視が settle する */
        }
        continue;
      }
      cancelDoneWaiter(DETAIL_JOB_SOURCE);
      return {
        kind: "item-failed",
        reason: "サイトのエラーページに移動しました",
      };
    }
    if (action === "recreate") {
      cancelDoneWaiter(DETAIL_JOB_SOURCE);
      return { kind: "recreate" };
    }
    if (action === "giveup") {
      cancelDoneWaiter(DETAIL_JOB_SOURCE);
      return { kind: "giveup" };
    }
  }
  if (error) throw error;
  return { kind: "done", result };
}

/*
 * 詳細収集の本体: タブを1つ開いて最初の作品ページから順に開いて
 * 1件ずつ収集し、作品ごとの結果を集計して返す。
 * URL を組み立てられない作品 (DLsite の BJ 等) はタブを開かずに
 * スキップとして数える。タブはこのステップが所有し、終了時
 * (完了・失敗・強制終了) に必ず閉じる (停滞復旧で作り直した場合は、
 * その時点のタブを閉じる)。作品ごとのステップは監視付きで上限が
 * あるため、ジョブ全体が無言で固まることはない (最終的には
 * 強制終了でも止められる)。
 * items: store.listPendingDetails の形 [{key, source, work_id, title, detail_url}]
 */
async function runDetailItemsStep(items, store) {
  const resultsByKey = {};
  const visitItems = [];
  for (const item of items) {
    if (item.detail_url) {
      visitItems.push(item);
    } else {
      resultsByKey[item.key] = {
        ok: false,
        skipped: true,
        reason: "詳細ページの URL を特定できませんでした",
      };
      // スキップも理由つきで失敗として記録する (どの作品がなぜ
      // 集められないかを後から特定できるように。試行回数が上限に
      // 達したら対象から外れる)
      await store.recordEnrichFailure(
        item.key,
        false,
        "詳細ページの URL を特定できませんでした"
      );
    }
  }
  // ポップアップ表示用の進捗カウンタ。総数は対象全件 (URL を組み立て
  // られずスキップになる作品も含む) で、スキップ分は最初から
  // 処理済みに数える
  const skipCount = items.length - visitItems.length;
  let okCount = 0;
  let failCount = 0;
  const progressPatch = (extra) => ({
    total: items.length,
    done: skipCount + okCount + failCount,
    ok: okCount,
    failed: failCount,
    skipped: skipCount,
    ...(extra || {}),
  });
  if (!visitItems.length) {
    await setJobStatus(progressPatch({ step: "詳細収集" }));
    return summariseDetailRun(items, resultsByKey);
  }
  await setJobStatus(
    progressPatch({
      step: "詳細収集",
      message: "詳細収集のタブを開いています…",
    })
  );
  const sup = {
    jobId: jobLib.newJobId(),
    tabId: null,
    recreations: 0,
  };
  const first = visitItems[0];
  const tab = await chrome.tabs.create({
    url: detailWarmUrlFor(first),
    active: true,
  });
  sup.tabId = tab.id;
  try {
    await jobRegistry.register(DETAIL_JOB_SOURCE, sup.jobId, tab.id);
    try {
      try {
        await waitForTabComplete(tab.id, detailWarmLandingFor(first));
      } catch (e) {
        /* 読み込み待ちが失敗しても、各作品の遷移と開始で吸収する */
      }
      await sleepMs(TAB_SETTLE_MS);
      for (let i = 0; i < visitItems.length; i++) {
        const item = visitItems[i];
        // 強制終了で登録簿が消えていたら、それ以上進めない
        // (待機が無い合間に強制終了された場合の取りこぼし防止)
        if (!(await jobRegistry.check(DETAIL_JOB_SOURCE, sup.jobId, sup.tabId))) {
          throw namedError("StepError", "ジョブが強制終了されました");
        }
        const itemTitle = item.title || item.work_id;
        await setJobStatus(
          progressPatch({
            step: "詳細収集",
            message:
              "詳細収集 " + (i + 1) + "/" + visitItems.length + ": " +
              model.SOURCE_LABELS[item.source] + " 「" + itemTitle + "」",
            current:
              model.SOURCE_LABELS[item.source] + " 「" +
              (String(itemTitle).length > 60
                ? String(itemTitle).slice(0, 60) + "…"
                : itemTitle) +
              "」",
          })
        );
        const step = await superviseDetailItemStep(sup, item);
        if (step.kind === "giveup") {
          return finishDetailRunInterrupted(
            items,
            resultsByKey,
            "サイト側のエラーで中断しました"
          );
        }
        if (step.kind === "blocked") {
          return finishDetailRunInterrupted(
            items,
            resultsByKey,
            "停止条件のため中断しました: " + step.reason
          );
        }
        if (step.kind === "done") {
          if (!step.result.ok) {
            throw namedError(
              "StepError",
              step.result.summary || "詳細収集が失敗しました"
            );
          }
          const entry = (step.result.results || []).find(
            (r) =>
              r &&
              r.source === item.source &&
              String(r.work_id) === String(item.work_id)
          );
          if (entry && entry.ok) {
            resultsByKey[item.key] = { ok: true, reason: "" };
            okCount += 1;
          } else {
            const reason = entry
              ? entry.reason || "収集に失敗しました"
              : "結果が返りませんでした";
            resultsByKey[item.key] = { ok: false, reason };
            failCount += 1;
            // 失敗は理由つきで試行として数える (販売停止等は即座に打ち切る)
            await store.recordEnrichFailure(
              item.key,
              !!(entry && entry.notFound),
              reason
            );
          }
        } else if (step.kind === "item-failed") {
          resultsByKey[item.key] = { ok: false, reason: step.reason };
          failCount += 1;
          await store.recordEnrichFailure(item.key, false, step.reason);
        } else if (step.kind === "recreate") {
          resultsByKey[item.key] = { ok: false, reason: "処理が中断されました" };
          failCount += 1;
          await store.recordEnrichFailure(item.key, false, "処理が中断されました");
          sup.recreations += 1;
          const nextItem = visitItems[i + 1] || null;
          if (nextItem) {
            await setJobStatus({
              step: "詳細収集",
              message:
                "詳細収集の応答が止まったため、タブを作り直して再開します (" +
                sup.recreations +
                "/" +
                DETAIL_MAX_RECREATIONS +
                ")…",
            });
            await recreateDetailTab(sup, nextItem);
          }
        }
        // この作品の結果をカウンタへ反映する (中断で戻る giveup /
        // blocked は、直前の作品開始時点のカウンタが最終表示になる)
        await setJobStatus(progressPatch({ step: "詳細収集" }));
      }
      return summariseDetailRun(items, resultsByKey);
    } finally {
      await jobRegistry.clear(DETAIL_JOB_SOURCE);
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

// 詳細収集ジョブ (対象は store.listPendingDetails: 未収集 + 期待項目が
// 欠けた収集済み)。1件の失敗でジョブ全体は止めず、作品ごとの結果を
// 集計して返す。
function startDetailJob() {
  runJob("詳細収集", async () => {
    const store = await getStore();
    const pending = await store.listPendingDetails(DETAIL_JOB_LIMIT + 1);
    if (!pending.length) return "詳細収集の対象はありません";
    const truncated = pending.length > DETAIL_JOB_LIMIT;
    const items = truncated ? pending.slice(0, DETAIL_JOB_LIMIT) : pending;
    const r = await runDetailItemsStep(items, store);
    return (
      r.summary +
      (truncated
        ? " (対象が多いため今回は " + DETAIL_JOB_LIMIT +
          " 件まで処理しました。残りは次回の実行で収集されます)"
        : "")
    );
  }, "detail");
}

// 1作品だけの詳細再取得 (アプリの作品詳細から)。対象判定 (未収集
// かどうか・試行上限) を無視して強制的に訪問する。
function startDetailOneJob(source, workId) {
  runJob("詳細の再取得", async () => {
    const store = await getStore();
    const work = await store.getWorkBySourceId(source, workId);
    if (!work) return "対象の作品が見つかりませんでした";
    const url = enrich.detailUrlFor(work);
    if (!url) {
      return "詳細ページの URL を特定できないため、再取得できませんでした";
    }
    const r = await runDetailItemsStep(
      [
        {
          key: work.key,
          source: work.source,
          work_id: work.work_id,
          title: work.title,
          detail_url: url,
        },
      ],
      store
    );
    return r.summary;
  }, "detail_one");
}

function startSourceJob(source) {
  const spec = JOB_SOURCES[source];
  runJob(spec.label + " の収集", async () => {
    const result = await runCatalogStep(source, spec.label);
    return result.summary;
  }, "catalog");
}

function startKomifloBundle() {
  runJob("Komiflo まとめて収集", async () => {
    await runCatalogStep("komiflo", "購入一覧 (1/2)");
    await runCatalogStep("komiflo_receipt", "購入明細 (2/2)");
    return (
      "Komiflo まとめて収集が完了しました (購入一覧・購入明細を取り込みました)。" +
      "作品詳細は「詳細収集」でまとめて収集できます。"
    );
  }, "komiflo_bundle");
}

/* ---- メッセージ ----
 *
 * 送信元の検証方針 (監査 F4 / Codex §2):
 * - 制御系 (概要取得・ジョブ開始・ジョブ強制終了) は拡張機能の
 *   ページ (ポップアップ / アプリ画面) からのみ受け付ける
 * - データ系 (取り込み・詳細適用・明細適用) は、対象ソースの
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
  komiflo_receipt: ["auth.komiflo.com"],
};

// 詳細収集の適用を受け付ける送信元ホスト (作品ソースごと)
const DETAIL_SOURCE_HOSTS = {
  fanza_books: ["book.dmm.co.jp"],
  fanza_doujin: ["www.dmm.co.jp"],
  dlsite: ["www.dlsite.com"],
  komiflo: ["store.komiflo.com"],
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

// 詳細適用の受け付け判定: 送信元ホストが作品ソースの詳細ページの
// ホストであること + 詳細ジョブの登録簿 (ジョブ ID + タブ) の照合
async function detailSenderOk(sender, sourceKey, jobId) {
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab) return false;
  if (!Object.prototype.hasOwnProperty.call(DETAIL_SOURCE_HOSTS, sourceKey)) {
    return false;
  }
  let host = "";
  try {
    host = new URL(sender.url || "").host;
  } catch (e) {
    return false;
  }
  if (!DETAIL_SOURCE_HOSTS[sourceKey].includes(host)) return false;
  return jobRegistry.check(DETAIL_JOB_SOURCE, jobId, sender.tab.id);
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
    // コレクターの途中経過をジョブステータスへ反映する
    // (ポップアップが開き直されても進捗が追えるようにするため)。
    // 送信元は対象ホストのコンテンツスクリプトに限る。
    if (!jobRunning || typeof msg.message !== "string" || !sender || !sender.tab) {
      return;
    }
    if (msg.source === DETAIL_JOB_SOURCE) {
      // 詳細収集中のページ側からの経過 (Komiflo の描画待ちなど)。
      // 件数カウンタはワーカー側のループが持つので、ここでは
      // メッセージだけを差し替える
      setJobStatus({ step: "詳細収集", message: msg.message });
      return;
    }
    // 目録コレクター: 送信元ホストを照合してから反映する。
    // count は「ここまでの収集済み件数」として報告されるソース
    // (ブックス / 同人 / DLsite / Komiflo 一覧) だけ done に写す。
    // Komiflo 明細の count はタイトル件数で意味が違うため写さない。
    // 総数はブックスだけが報告文に含める (全N件) ため、そこから拾う
    if (!contentSenderOk(sender, msg.source)) return;
    const patch = { message: msg.message };
    if (
      typeof msg.count === "number" &&
      isFinite(msg.count) &&
      (msg.source === "fanza_books" ||
        msg.source === "fanza_doujin" ||
        msg.source === "dlsite" ||
        msg.source === "komiflo")
    ) {
      patch.done = Math.max(0, Math.floor(msg.count));
    }
    if (msg.source === "fanza_books") {
      const tm = /全\s*([\d,]+)\s*件/.exec(msg.message);
      if (tm) patch.total = parseInt(tm[1].replace(/,/g, ""), 10);
    }
    const key =
      msg.source + "|" + patch.message + "|" +
      (patch.done != null ? patch.done : "") + "|" +
      (patch.total != null ? patch.total : "");
    if (key === lastProgressKey) return;
    lastProgressKey = key;
    setJobStatus(patch);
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

  if (msg.type === "LC_APPLY_DETAIL") {
    // 描画済み詳細ページのコンテンツスクリプトが集めた1作品分の詳細
    // (ブックス / 同人 / DLsite は lib/parse.js の解析結果、Komiflo は
    // DOM 抽出結果) を、その作品へ適用する
    (async () => {
      const entry = msg.entry;
      if (
        !entry ||
        typeof entry !== "object" ||
        !entry.source ||
        !entry.work_id ||
        !(await detailSenderOk(sender, entry.source, msg.jobId))
      ) {
        deny(sendResponse, "詳細の適用を受け付けられませんでした (送信元またはジョブが確認できません)");
        return;
      }
      const store = await getStore();
      const work = await store.getWorkBySourceId(
        String(entry.source),
        String(entry.work_id)
      );
      if (!work) {
        sendResponse({ ok: true, applied: 0, missing: 1 });
        return;
      }
      const result = await store.applyEnrichResult(work.key, entry);
      sendResponse({
        ok: true,
        applied: result && result.applied ? 1 : 0,
        missing: result && result.applied ? 0 : 1,
      });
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
      sendResponse({ ok: true, stats });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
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

  if (msg.type === "LC_RUN_DETAIL_ITEMS") {
    // ポップアップ / アプリ画面の「詳細収集を開始」。全ソース共通の
    // ジョブとして、未収集 + 期待項目が欠けた作品を1件ずつ収集する
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      if ((await jobBusy()) || !tryBeginJob()) {
        sendResponse({ ok: false, message: "別の収集が実行中です" });
        return;
      }
      startDetailJob();
      sendResponse({ ok: true, message: "詳細収集を開始しました" });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }

  if (msg.type === "LC_RUN_DETAIL_ONE") {
    // アプリの作品詳細の「詳細を再取得」。対象判定を無視して1作品だけ
    // 強制的に訪問する。他のジョブが実行中なら開始せず、その旨を返す
    (async () => {
      if (!isExtensionPageSender(sender)) {
        deny(sendResponse, "送信元が確認できません");
        return;
      }
      const source = String(msg.source || "");
      const workId = String(msg.work_id || "");
      if (!model.SOURCES.includes(source) || !model.isValidWorkId(source, workId)) {
        sendResponse({ ok: false, message: "対象の作品が指定されていません" });
        return;
      }
      if ((await jobBusy()) || !tryBeginJob()) {
        sendResponse({
          ok: false,
          message: "別の収集が実行中です。終わってから再実行してください",
        });
        return;
      }
      startDetailOneJob(source, workId);
      sendResponse({ ok: true, message: "詳細の再取得を開始しました" });
    })().catch((e) =>
      sendResponse({ ok: false, message: String((e && e.message) || e) })
    );
    return true;
  }
});
