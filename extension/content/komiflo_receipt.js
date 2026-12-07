"use strict";
/*
 * Komiflo 購入明細 (auth.komiflo.com/settings/receipt/store) 収集
 *
 * ストア側には購入日が表示されないため、購入日はここで復元する。
 * 注文一覧の各注文について詳細モーダルを開き、注文日と明細内の
 * 全作品タイトルを読み取る。注文日はモーダル内の
 * 「発行日：2026/12/06」「購入日：2026/12/06」に出る (一覧側は
 * 「12 / 6」の月 / 日のみで、年は区切り行にしか出ないため使わない)。
 * モーダルは <main> の外のオーバーレイ層で、role="dialog" や
 * モーダルらしいクラスが付かないため、見出し「領収書」から辿って
 * 特定する。閉じる操作は右上の文字なし × アイコンのみ。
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

  // shadow root の境界を越えて親を辿るためのヘルパー
  function parentOf(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode ? node.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  // node 以下の全文 (open な shadow root の中身を含む) を返す。
  // モーダルが shadow DOM 内にある場合、通常の textContent では
  // 境界の外から中身を読めないため、日付の判定にはこちらを使う。
  function deepText(node) {
    let text = "";
    const walk = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        text += n.textContent || "";
        return;
      }
      if (n.nodeType !== 1 && n.nodeType !== 9 && n.nodeType !== 11) return;
      if (n.shadowRoot) walk(n.shadowRoot);
      for (const child of n.childNodes) walk(child);
    };
    walk(node);
    return text;
  }

  // root 以下のリーフ要素 (子要素を持たない要素) のテキストを文書順に返す
  function leafTextsWithin(root) {
    const texts = [];
    for (const el of descendantsOf(root)) {
      if (el.children && el.children.length > 0) continue;
      const t = cleanText(el);
      if (t) texts.push(t);
    }
    return texts;
  }

  /*
   * 明細モーダルを探す。モーダルは <main> の外のオーバーレイ層で、
   * role="dialog" やモーダルらしいクラスが付かない (実地確認済み)
   * ため、セレクタでは特定できない。見出し「領収書」を含むリーフ
   * 要素から祖先を辿り、全テキストから注文日が取れて、タイトル
   * らしい (ノイズでない) 行が2行以上ある最小の部分木をモーダル
   * のルートとする。
   */
  function findReceiptModal() {
    for (const el of deepElements()) {
      if (el.children && el.children.length > 0) continue;
      if (!cleanText(el).includes("領収書")) continue;
      if (!isVisible(el)) continue;
      let node = el;
      for (let i = 0; i < 12 && node; i++) {
        if (K.extractReceiptDate(deepText(node))) {
          const lines = leafTextsWithin(node).filter(
            (t) => !K.isReceiptNoiseLine(t)
          );
          if (lines.length >= 2) return node;
        }
        node = parentOf(node);
      }
    }
    return null;
  }

  async function waitForModal() {
    for (let waited = 0; waited < 6000; waited += 300) {
      C.checkCancelled();
      const modal = findReceiptModal();
      if (modal) return modal;
      await C.sleep(300);
    }
    return null;
  }

  // モーダルから注文日と作品タイトルを読む。タイトルはリーフ要素の
  // テキストのうち、ノイズ行 (lib/komiflo.js の isReceiptNoiseLine)
  // でないものを重複なく集める (同じタイトルが複数行に繰り返される
  // ことがある)。
  function readModal(root) {
    const date = K.extractReceiptDate(deepText(root));
    const titles = [];
    for (const t of leafTextsWithin(root)) {
      if (t.length > 200) continue;
      if (K.isReceiptNoiseLine(t)) continue;
      if (!titles.includes(t)) titles.push(t);
    }
    return { date, titles };
  }

  /*
   * モーダルを閉じる。閉じる操作は右上の文字なし × アイコンだけで、
   * グリフが文字としての「×」とは限らない (アイコンフォント)。
   * 候補は「テキストが空か1文字のグリフで、クリックできる要素」
   * とし、close / icon 系のクラスを優先、次に文書順の逆順に試す。
   * クリックのたびにモーダルが消えたか確認する。全部外れたら
   * Escape キーを送る。閉じられたかを返す (呼び出し側は、閉じ
   * られなくても次の注文へ進む。次の「詳細」クリックでモーダルは
   * 差し替わることが実地で確認できている)。
   */
  async function closeModal(root) {
    const classMatched = [];
    const others = [];
    for (const el of descendantsOf(root)) {
      const t = cleanText(el);
      if (t && !/^[\s×✕✖xX]$/.test(t)) continue;
      // 表紙画像へのリンクなど、クリックで遷移する要素は候補にしない
      if (el.querySelector && el.querySelector("img")) continue;
      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      const cls = (el.getAttribute && el.getAttribute("class")) || "";
      const classMatch = /close|icon/i.test(cls);
      let cursorPointer = false;
      try {
        cursorPointer = window.getComputedStyle(el).cursor === "pointer";
      } catch (e) {
        /* スタイルが取れない要素は他の手がかりで判定する */
      }
      const clickable =
        tag === "a" ||
        tag === "button" ||
        (el.getAttribute && el.getAttribute("role") === "button") ||
        classMatch ||
        cursorPointer;
      if (!clickable) continue;
      (classMatch ? classMatched : others).push(el);
    }
    const candidates = [...classMatched.reverse(), ...others.reverse()];
    for (const el of candidates) {
      el.click();
      for (let waited = 0; waited < 2000; waited += 300) {
        if (!findReceiptModal()) return true;
        await C.sleep(300);
      }
    }
    for (const type of ["keydown", "keypress", "keyup"]) {
      document.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
        })
      );
    }
    for (let waited = 0; waited < 2000; waited += 300) {
      if (!findReceiptModal()) return true;
      await C.sleep(300);
    }
    return false;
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
      const read = readModal(modal);
      const date = read.date || rowDate;
      const titles = read.titles;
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
      // 閉じられなくても次の注文へ進む (次の「詳細」クリックで
      // モーダルは差し替わり、毎回 findReceiptModal で取り直す)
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
