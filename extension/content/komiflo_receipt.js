"use strict";
/*
 * Komiflo 購入明細 (auth.komiflo.com/settings/receipt/store) 収集
 *
 * ストア側には購入日が表示されないため、購入日はここで復元する。
 * 注文一覧の各注文について詳細モーダルを開き、注文日と明細内の
 * 全作品タイトルを読み取る。注文日はモーダル内に
 * 「2026 年 12 月 6 日」の和文形式で出る (一覧側は「12 / 6」の
 * 月 / 日のみで、年は区切り行にしか出ないため使わない)。
 * タイトルはストア側と完全一致するため、{title, date} の列を
 * 内蔵アプリへ送り、タイトル完全一致で komiflo 作品の
 * purchase_date に適用する (同タイトルが複数注文にあれば最も
 * 古い日付。突き合わせ自体は lib/komiflo.js + lib/store.js)。
 *
 * 読み取り専用: モーダルの開閉とページ内の移動だけを行い、購入・
 * 設定変更・ダウンロードは行わない。明細にあって蔵書に無いタイトルや、
 * 明細に無い作品があっても異常ではない (結果に件数を出す)。
 */
(function () {
  const C = window.__lcCore;
  const K = window.__lcKomiflo;
  if (!C || !K) return;
  const SOURCE = "komiflo_receipt";
  const MAX_ORDERS = 200;

  function cleanText(el) {
    return el ? (el.textContent || "").replace(/\s+/g, " ").trim() : "";
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = window.getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden";
  }

  // node の子要素を文書順に集める。open な shadow root があれば、その
  // 中身もホスト要素の直後に辿る。明細ページの「詳細」やタブは
  // a / button とは限らず、素の div や shadow DOM 内にあることが
  // あるため、セレクタで絞らず全要素を走査する。
  function collectDeep(node, out) {
    for (const el of node.children) {
      out.push(el);
      if (el.shadowRoot) collectDeep(el.shadowRoot, out);
      collectDeep(el, out);
    }
  }

  // ページ内の全要素 (open な shadow root の中を含む) を文書順に返す
  function deepElements() {
    const out = [];
    collectDeep(document, out);
    return out;
  }

  // el の子孫要素 (shadow root の中を含む) を返す
  function descendantsOf(el) {
    const out = [];
    if (el.shadowRoot) collectDeep(el.shadowRoot, out);
    collectDeep(el, out);
    return out;
  }

  // matches のうち、子孫にもマッチがあるもの (中身を包んでいるだけの
  // 要素) を落とし、実際にクリックする最深の要素だけを残す
  function deepestOnly(matches) {
    const set = new Set(matches);
    return matches.filter((el) => !descendantsOf(el).some((d) => set.has(d)));
  }

  // 「詳細」を含む要素 (注文ごとの明細ボタン) を文書順に集める。
  // タグや role で絞らず、テキストに「詳細」を含む短い可視要素を
  // 対象にし、最深のものだけを残す。
  function detailTriggers() {
    const matches = [];
    for (const el of deepElements()) {
      if (!isVisible(el)) continue;
      const t = cleanText(el);
      if (t && t.length <= 12 && /詳細/.test(t)) matches.push(el);
    }
    return deepestOnly(matches);
  }

  // 「詳細」という文字自体がページ内の何か所に出てくるかを数える
  // (失敗時の診断用)。文字を含む要素のうち、子孫にも同じ文字を含む
  // 要素が無いもの = 文字の出どころだけを数える。0 なら、到達できる
  // DOM のどこにも文字が無い (closed な shadow root やフレームの
  // 中など) ことを意味する。
  function countDetailTextHits() {
    const withText = deepElements().filter((el) =>
      /詳細/.test(el.textContent || "")
    );
    return deepestOnly(withText).length;
  }

  // 一覧は SPA 描画で、ランナーが開始した時点ではまだ注文行が出ていない
  // ことがある。「詳細」ボタンが出るまでポーリングして待つ (目録系
  // コレクターの描画待ちと同じ方針)。待った時間は diag.waitedMs に
  // 加算する (失敗時の診断メッセージ用)。
  async function waitForTriggers(timeoutMs, diag) {
    for (let waited = 0; waited < timeoutMs; waited += 400) {
      C.checkCancelled();
      if (detailTriggers().length > 0) return true;
      await C.sleep(400);
      diag.waitedMs += 400;
    }
    return detailTriggers().length > 0;
  }

  // 「ストア」タブらしい要素 (テキストがちょうど「ストア」)。
  // 一覧には「読み放題」「ストア」のタブがあり、ストアの注文は
  // 「ストア」側にしか出ないため、フォールバックで切り替える。
  // 「詳細」と同じくタグで絞らず全要素から探し、最深のものを返す。
  function storeTabElement() {
    const matches = [];
    for (const el of deepElements()) {
      if (isVisible(el) && cleanText(el) === "ストア") matches.push(el);
    }
    const leaves = deepestOnly(matches);
    return leaves.length ? leaves[0] : null;
  }

  // トリガーを含む注文行 (日付らしいテキストを含む階層) を探す。
  // 一覧の日付は「12 / 6」(月 / 日のみ) のため、判定には年なし表記も
  // 含む日付らしさのパターンを使う (日付の取り出し自体はモーダル側)。
  function orderRowOf(trigger) {
    let node = trigger;
    for (let i = 0; i < 6 && node.parentElement; i++) {
      node = node.parentElement;
      if (K.containsDateish(node.textContent || "")) return node;
    }
    return trigger.parentElement || trigger;
  }

  // テキストから注文日を取り出し「YYYY-MM-DD」に正規化する (無ければ "")
  function dateIn(text) {
    return K.extractReceiptDate(text || "");
  }

  function findModal() {
    const candidates = document.querySelectorAll(
      '[role="dialog"], [class*="modal"], [class*="Modal"], [class*="dialog"], [class*="Dialog"]'
    );
    for (const el of candidates) {
      if (isVisible(el) && cleanText(el)) return el;
    }
    return null;
  }

  async function waitForModal() {
    for (let waited = 0; waited < 8000; waited += 300) {
      C.checkCancelled();
      const modal = findModal();
      if (modal) return modal;
      await C.sleep(300);
    }
    return null;
  }

  async function closeModal(modal) {
    let closed = false;
    for (const el of modal.querySelectorAll('a, button, [role="button"], span')) {
      const t = cleanText(el);
      if (t === "閉じる" || t === "×" || t === "✕" || /close/i.test(el.getAttribute("class") || "")) {
        el.click();
        closed = true;
        break;
      }
    }
    if (!closed) {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })
      );
    }
    for (let waited = 0; waited < 4000; waited += 300) {
      if (!findModal()) return;
      await C.sleep(300);
    }
  }

  // モーダル内のテキスト行から作品タイトルらしいものを拾う。
  // 価格・日付・ラベル・ボタン文言など、タイトルでない行を除外する。
  const NOT_TITLE_RE =
    /(¥|円|合計|小計|消費税|注文|購入日|お支払い|ポイント|クーポン|閉じる|タイトル|商品名|作品名|明細|領収|Komiflo|komiflo)/;
  function titlesInModal(modal) {
    const titles = [];
    const push = (text) => {
      const t = (text || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 200) return;
      // 注文日の行 (和文形式・スラッシュ形式とも) はタイトルではない
      if (K.containsReceiptDate(t) || NOT_TITLE_RE.test(t)) return;
      if (!titles.includes(t)) titles.push(t);
    };
    const items = modal.querySelectorAll(
      'li, [class*="item"], [class*="Item"], [class*="title"], [class*="Title"], tr'
    );
    for (const el of items) {
      if (el.children.length <= 3) push(el.textContent);
    }
    if (!titles.length) {
      // 構造から拾えなければ、モーダル全文を行に割って拾う
      for (const line of (modal.innerText || "").split("\n")) push(line);
    }
    return titles;
  }

  async function collect() {
    C.checkStopConditions(document, location.href);
    const pairs = [];
    let orders = 0;
    let skipped = 0;
    let modalMissing = 0;
    let emptyOrders = 0;

    // 開始直後は SPA の描画前で「詳細」ボタンが0件のことがあるため、
    // まず描画を待つ。それでも出なければ「読み放題」タブ側にいる
    // 可能性があるので、「ストア」タブへ切り替えてから再度待つ。
    const diag = { waitedMs: 0, storeTabClicked: false };
    C.reportProgress(SOURCE, "購入明細の表示を待っています…", 0);
    let hasTriggers = await waitForTriggers(20000, diag);
    if (!hasTriggers) {
      const tab = storeTabElement();
      if (tab) {
        diag.storeTabClicked = true;
        tab.click();
        await C.pace(900);
        hasTriggers = await waitForTriggers(20000, diag);
      }
    }

    for (let i = 0; i < MAX_ORDERS; i++) {
      C.checkCancelled();
      const triggers = detailTriggers();
      if (i >= triggers.length) break;
      const trigger = triggers[i];
      const row = orderRowOf(trigger);
      const rowDate = dateIn(row ? row.textContent : "");
      trigger.click();
      const modal = await waitForModal();
      if (!modal) {
        skipped += 1;
        modalMissing += 1;
        continue;
      }
      const date = dateIn(modal.textContent) || rowDate;
      const titles = titlesInModal(modal);
      if (date && titles.length) {
        for (const title of titles) pairs.push({ title, date });
        orders += 1;
      } else {
        skipped += 1;
        emptyOrders += 1;
      }
      C.reportProgress(
        SOURCE,
        "購入明細 " + (i + 1) + "件目を処理… (タイトル " + pairs.length + "件)",
        pairs.length
      );
      await closeModal(modal);
      await C.pace(900);
    }

    if (orders === 0) {
      // 失敗理由が次回の報告だけで分かるよう、観測した事実を入れる
      if (!hasTriggers) {
        const textHits = countDetailTextHits();
        throw new C.StopError(
          "購入明細の表示を約" + Math.round(diag.waitedMs / 1000) +
          "秒待ちましたが、「詳細」ボタンが1つも見つかりませんでした" +
          (diag.storeTabClicked ? " (「ストア」タブもクリックしました)" : "") +
          (textHits > 0
            ? " (「詳細」という文字を含む要素は " + textHits +
              " 件ありましたが、ボタンとして使えるものがありませんでした)"
            : " (ページ内に「詳細」という文字自体が見つかりませんでした)") +
          "。購入明細の一覧が表示されているか確認してください。"
        );
      }
      throw new C.StopError(
        "注文の詳細を1件も読めませんでした (試行 " + skipped + "件: " +
        "モーダルが開かなかった " + modalMissing + "件、" +
        "日付またはタイトルが空だった " + emptyOrders + "件)。" +
        "購入明細の一覧が表示されているか確認してください。"
      );
    }
    const resp = await C.applyReceiptDates(pairs);
    if (!resp) {
      throw new C.StopError("内蔵アプリへの適用ができませんでした。拡張機能を再読み込みしてから再実行してください。");
    }
    return (
      "完了: 購入明細 " + orders + "件の注文から " + pairs.length + "タイトルを読み、" +
      "蔵書の Komiflo 作品 " + resp.matched + "件にタイトルが一致、" +
      resp.updated + "件の購入日を更新しました。" +
      (resp.unmatchedTitles && resp.unmatchedTitles.length
        ? "明細にあって蔵書に無いタイトル " + resp.unmatchedTitles.length + "件。"
        : "") +
      (resp.undatedWorks
        ? "明細に無く購入日が空のままの作品 " + resp.undatedWorks + "件 (並び順は取り込み日で担保されます)。"
        : "") +
      (skipped ? "読み取れなかった注文 " + skipped + "件。" : "")
    );
  }

  C.listenForStart(SOURCE, "Komiflo 購入明細", collect);
})();
