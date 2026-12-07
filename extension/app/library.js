"use strict";
/*
 * 統合蔵書ライブラリ — アプリ画面
 *
 * Python スタンドアロン版 (app/web.py) の画面構成を拡張機能ページに
 * 移植したもの。データは lib/store.js (IndexedDB) から読み書きする。
 * 文字列は必ず textContent / DOM 構築で描画し、サイト由来のテキストを
 * スクリプトとして解釈させない。
 */
const model = self.__lcModel;
const store = self.__lcStore.createStore(self.__lcIdbBackend.createIdbBackend());

const PREFS_KEY = "lcUiPrefs";

const state = {
  tab: "list",
  home: "list",
  filters: model.emptyFilters(),
  sort: "purchase_date",
  direction: "desc",
  view: "grid",
  page: 1,
  pageSize: 48,
  selected: new Set(),
  currentWorks: [],
  total: 0,
  shelfId: null,
  shelfView: "manage", // 本棚詳細の表示: "manage" (管理表示) / "shelf" (本棚表示)
  shelves: [],
  taxonomy: null, // 直近に取得したタグ集計 (一覧のタグ追加候補に使う)
};

// タグ画面での複数選択 (自分のタグ・公式タグをまたいで保持する)
const tagSelection = { user: new Set(), meta: new Set() };

/* ---- 小物 ---- */

function $(id) {
  return document.getElementById(id);
}

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(node.dataset, v);
      else node.setAttribute(k, v === true ? "" : v);
    }
  }
  for (const child of children.flat(9)) {
    if (child == null || child === false) continue;
    node.appendChild(
      typeof child === "string" || typeof child === "number"
        ? document.createTextNode(String(child))
        : child
    );
  }
  return node;
}

function flash(text, warn) {
  const box = $("flash");
  box.textContent = text || "";
  box.className = warn ? "flash warn" : "flash";
  box.hidden = !text;
  if (text) window.scrollTo({ top: 0, behavior: "smooth" });
}

function sourceLabel(source) {
  return model.SOURCE_LABELS[source] || source;
}

function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 5000);
}

function todayStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
}

/* ---- 設定 (表示・並び替え・絞り込みの保持) ---- */

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const prefs = JSON.parse(raw);
    if (prefs.filters) state.filters = { ...model.emptyFilters(), ...prefs.filters };
    if (prefs.sort) state.sort = prefs.sort;
    if (prefs.direction) state.direction = prefs.direction;
    if (prefs.view) state.view = prefs.view;
    if (prefs.pageSize) state.pageSize = prefs.pageSize;
    if (prefs.home === "shelves" || prefs.home === "list") state.home = prefs.home;
    // 最後に開いていた本棚とその表示モードを復元する
    if (typeof prefs.shelfId === "number") state.shelfId = prefs.shelfId;
    if (prefs.shelfView === "shelf" || prefs.shelfView === "manage") {
      state.shelfView = prefs.shelfView;
    }
  } catch (e) {
    /* 壊れた設定は無視する */
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        filters: state.filters,
        sort: state.sort,
        direction: state.direction,
        view: state.view,
        pageSize: state.pageSize,
        home: state.home,
        shelfId: state.shelfId,
        shelfView: state.shelfView,
      })
    );
  } catch (e) {
    /* 保存できなくても動作は続ける */
  }
}

/* ---- ヘッダ統計 ---- */

async function refreshHeaderStats() {
  const st = await store.stats();
  const per = model.SOURCES.map(
    (s) => sourceLabel(s) + " " + (st.per_source[s] || 0) + "件"
  ).join(" / ");
  $("hdr-stats").textContent =
    "全 " + st.total + " 件 (" + per + ") / 詳細収集済み " + st.enriched + " 件" +
    (st.enrich_failed ? " / 収集失敗 " + st.enrich_failed + " 件" : "");
}

/* ---- タブ切り替え ---- */

function switchTab(tab) {
  state.tab = tab;
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  for (const page of document.querySelectorAll(".tab-page")) {
    page.hidden = page.id !== "tab-" + tab;
  }
  if (tab === "list") renderList();
  else if (tab === "shelves") renderShelves();
  else if (tab === "tags") renderTags();
  else if (tab === "authors") renderAuthors();
  else if (tab === "dupes") renderDupes();
  else if (tab === "data") renderData();
}

/* ---- 一覧 ---- */

function setSelectOptions(select, values, allLabel, current) {
  select.innerHTML = "";
  select.appendChild(el("option", { value: "" }, allLabel));
  for (const v of values) {
    const opt = el(
      "option",
      { value: typeof v === "object" ? v.value : v },
      typeof v === "object" ? v.label : v
    );
    select.appendChild(opt);
  }
  select.value = current || "";
}

async function buildFilterOptions() {
  const [categories, creators, publishers, labels, years, tax, shelves] =
    await Promise.all([
      store.facetValues("category"),
      store.facetValues("creator"),
      store.facetValues("publisher"),
      store.facetValues("label"),
      store.purchaseYears(),
      store.taxonomy(),
      store.listShelves(),
    ]);
  const f = state.filters;
  setSelectOptions(
    $("f-source"),
    model.SOURCES.map((s) => ({ value: s, label: sourceLabel(s) })),
    "全ソース",
    f.source
  );
  setSelectOptions($("f-category"), categories, "全種別", f.category);
  setSelectOptions($("f-creator"), creators, "全著者・サークル", f.creator);
  setSelectOptions($("f-publisher"), publishers, "全出版社", f.publisher);
  setSelectOptions($("f-label"), labels, "全レーベル", f.label);
  setSelectOptions($("f-year"), years, "全購入年", f.year);
  setSelectOptions(
    $("f-read_status"),
    model.READ_STATUSES,
    "全既読状態",
    f.read_status
  );
  setSelectOptions(
    $("f-user_tag"),
    tax.user_tags.map(([t]) => t),
    "自分のタグなし",
    f.user_tag
  );
  setSelectOptions(
    $("f-meta_tag"),
    tax.meta_tags.map(([t]) => t),
    "公式タグなし",
    f.meta_tag
  );
  // 本棚フィルタで検索本棚を選んだ場合は、その条件を適用する
  // (送信ハンドラが種別を見て分岐できるよう一覧を保持しておく)
  state.shelves = shelves;
  // タグ集計は一覧のタグバー (追加候補) でも使うので保持しておく
  state.taxonomy = tax;
  setSelectOptions(
    $("f-shelf"),
    shelves.map((s) => ({
      value: String(s.id),
      label: s.kind === "search" ? s.name + " (検索本棚)" : s.name,
    })),
    "本棚で絞らない",
    f.shelf
  );
  // 作品の追加先にできるのは通常本棚だけ (検索本棚の所属は条件で決まる)
  setSelectOptions(
    $("add-to-shelf"),
    shelves
      .filter((s) => s.kind !== "search")
      .map((s) => ({ value: String(s.id), label: s.name })),
    "追加先の本棚"
  );
}

function readFilterForm() {
  // 複数選択タグ (user_tags / meta_tags) はフォームには無いので、
  // 現在の絞り込み状態から引き継ぐ (一覧のタグバーで付け外しする)
  const prev = state.filters;
  state.filters = {
    q: $("f-q").value.trim(),
    source: $("f-source").value,
    category: $("f-category").value,
    creator: $("f-creator").value,
    publisher: $("f-publisher").value,
    label: $("f-label").value,
    year: $("f-year").value,
    read_status: $("f-read_status").value,
    user_tag: $("f-user_tag").value,
    meta_tag: $("f-meta_tag").value,
    user_tags: Array.isArray(prev.user_tags) ? prev.user_tags.slice() : [],
    meta_tags: Array.isArray(prev.meta_tags) ? prev.meta_tags.slice() : [],
    enriched: $("f-enriched").value,
    shelf: $("f-shelf").value,
  };
}

function writeFilterForm() {
  const f = state.filters;
  $("f-q").value = f.q || "";
  $("f-enriched").value = f.enriched || "";
  // select 群は buildFilterOptions が現在の値で再構築する
}

function coverImg(work, cls) {
  if (!work.cover_url) {
    return el("img", { class: cls || "cover", alt: "", referrerpolicy: "no-referrer" });
  }
  return el("img", {
    class: cls || "cover",
    src: work.cover_url,
    alt: "",
    loading: "lazy",
    referrerpolicy: "no-referrer",
  });
}

function badges(work) {
  const out = [
    el("span", { class: "badge" }, sourceLabel(work.source)),
  ];
  if (work.read_status && work.read_status !== "未読") {
    out.push(el("span", { class: "badge read" }, work.read_status));
  }
  if (work.enriched_at) out.push(el("span", { class: "badge enriched" }, "詳細済"));
  return out;
}

/*
 * 「読む」リンクの遷移先。全ソース共通で detail_url (公式の作品ページ)
 * を使う。URL が無ければ空文字を返す。
 * 注: Komiflo は一時期ビューア (komiflo.com/comics/…) を指したが、
 * ビューアもサイト外からの直リンクでは開けないため detail_url に戻した。
 */
function readUrlFor(work) {
  if (!work) return "";
  return work.detail_url || "";
}

// 一覧 (カード/行) 用のコンパクトな「読む」リンク。カード自体のクリック
// (詳細を開く) と競合しないよう伝播を止める。URL が無ければ null。
function readLink(work) {
  const url = readUrlFor(work);
  if (!url) return null;
  return el(
    "a",
    {
      class: "btn read read-link",
      href: url,
      target: "_blank",
      rel: "noopener",
      onclick: (ev) => ev.stopPropagation(),
    },
    "読む"
  );
}

function metaLine(work) {
  const parts = [];
  if (work.creator) parts.push(work.creator);
  if (work.category) parts.push(work.category);
  // 購入日は空なら空のまま (取り込み日で代用表示しない)
  parts.push("購入日 " + (work.purchase_date || "—"));
  return parts.join(" / ");
}

function selectCheckbox(work) {
  const cb = el("input", {
    type: "checkbox",
    class: "sel",
    title: "選択",
  });
  cb.checked = state.selected.has(work.key);
  cb.addEventListener("click", (ev) => ev.stopPropagation());
  cb.addEventListener("change", () => {
    if (cb.checked) state.selected.add(work.key);
    else state.selected.delete(work.key);
    updateSelCount();
  });
  return cb;
}

function workCard(work) {
  const card = el(
    "div",
    { class: "card", onclick: () => openDetail(work.key) },
    selectCheckbox(work),
    coverImg(work),
    el("div", { class: "ttl" }, work.title || "(タイトルなし)"),
    el("div", { class: "meta" }, metaLine(work)),
    el("div", { class: "meta" }, badges(work)),
    readLink(work)
  );
  return card;
}

function workRow(work) {
  return el(
    "div",
    { class: "row-item", onclick: () => openDetail(work.key) },
    selectCheckbox(work),
    coverImg(work),
    el(
      "div",
      null,
      el("div", { class: "ttl" }, work.title || "(タイトルなし)"),
      el("div", { class: "meta" }, metaLine(work)),
      el("div", { class: "meta" }, badges(work))
    ),
    readLink(work)
  );
}

function updateSelCount() {
  $("sel-count").textContent = "選択中 " + state.selected.size + " 件";
}

/*
 * 一覧のタグ絞り込みバー (常時表示)。選択中タグを種別 (自分のタグ /
 * 公式タグ) ごとに分けてチップで示し、チップのクリックでそのタグ
 * だけを外す。各種別には追加用のセレクトも置き、一覧画面のまま
 * タグを足せる (候補は既存タグから選択済みを除いて出す)。
 * 「タグ選択をすべてクリア」でタグ選択ごと解除する (フォームの
 * 「条件をクリア」でも解除される)。付け外しはタグ画面の選択
 * (tagSelection) にも反映し、どちらの画面で選んでも同じ選択になる。
 */
function renderActiveTagBar() {
  const bar = $("active-tags");
  bar.innerHTML = "";
  bar.hidden = false;
  const tax = state.taxonomy || { user_tags: [], meta_tags: [] };
  const groups = [
    ["自分のタグ", state.filters.user_tags, "user_tags", tax.user_tags, tagSelection.user],
    ["公式タグ", state.filters.meta_tags, "meta_tags", tax.meta_tags, tagSelection.meta],
  ];
  const any = groups.some(([, tags]) => Array.isArray(tags) && tags.length);
  bar.appendChild(el("span", { class: "note" }, "タグで絞り込み (すべて含む作品):"));
  for (const [label, tags, key, allTags, selSet] of groups) {
    const selected = Array.isArray(tags) ? tags : [];
    const group = el("span", { class: "tag-group" });
    group.appendChild(el("span", { class: "tag-kind" }, label));
    for (const tag of selected) {
      group.appendChild(
        el(
          "button",
          {
            type: "button",
            class: "tag-chip",
            title: label + "「" + tag + "」を外す",
            onclick: () => {
              state.filters[key] = state.filters[key].filter((t) => t !== tag);
              selSet.delete(tag);
              state.page = 1;
              savePrefs();
              renderList();
            },
          },
          tag + " ×"
        )
      );
    }
    group.appendChild(tagAdder(label, key, allTags || [], selected, selSet));
    bar.appendChild(group);
  }
  if (any) {
    bar.appendChild(
      el(
        "button",
        {
          type: "button",
          class: "btn sub",
          onclick: () => {
            state.filters.user_tags = [];
            state.filters.meta_tags = [];
            tagSelection.user.clear();
            tagSelection.meta.clear();
            state.page = 1;
            savePrefs();
            renderList();
          },
        },
        "タグ選択をすべてクリア"
      )
    );
  }
}

/*
 * タグ追加コントロール (セレクト + 「追加」ボタン)。候補はその種別の
 * 既存タグ (件数つき) から選択済みを除いたもの。タグが1件も無い種別や
 * すべて選択済みの種別では、プレースホルダに理由を示して無効化する。
 */
function tagAdder(label, key, allTags, selected, selSet) {
  const remaining = allTags.filter(([t]) => !selected.includes(t));
  const wrap = el("span", { class: "tag-add" });
  const select = el("select", { title: label + "を追加" });
  if (!allTags.length) {
    select.appendChild(el("option", { value: "" }, label + "はありません"));
    select.disabled = true;
  } else if (!remaining.length) {
    select.appendChild(el("option", { value: "" }, "すべて選択済み"));
    select.disabled = true;
  } else {
    select.appendChild(el("option", { value: "" }, label + "を選ぶ"));
    for (const [tag, count] of remaining) {
      select.appendChild(el("option", { value: tag }, tag + " (" + count + ")"));
    }
  }
  const btn = el(
    "button",
    {
      type: "button",
      class: "btn sub",
      disabled: select.disabled ? true : null,
      onclick: () => {
        const tag = select.value;
        if (!tag) return;
        const cur = Array.isArray(state.filters[key]) ? state.filters[key] : [];
        if (!cur.includes(tag)) state.filters[key] = [...cur, tag];
        selSet.add(tag);
        state.page = 1;
        savePrefs();
        renderList();
      },
    },
    "追加"
  );
  wrap.appendChild(select);
  wrap.appendChild(btn);
  return wrap;
}

async function renderList() {
  await buildFilterOptions();
  writeFilterForm();
  renderActiveTagBar();
  $("sort-key").value = state.sort;
  $("sort-dir").value = state.direction;
  $("view-mode").value = state.view;
  $("page-size").value = String(state.pageSize);

  const { works, total } = await store.listWorks(state.filters, {
    sort: state.sort,
    direction: state.direction,
    limit: state.pageSize,
    offset: (state.page - 1) * state.pageSize,
  });
  state.currentWorks = works;
  state.total = total;
  const pages = Math.max(1, Math.ceil(total / state.pageSize));
  if (state.page > pages) state.page = pages;

  const root = $("works");
  root.innerHTML = "";
  root.className = "works " + state.view;
  if (!works.length) {
    root.appendChild(el("p", { class: "note" }, "該当する作品がありません。"));
  } else if (state.view === "list") {
    for (const w of works) root.appendChild(workRow(w));
  } else {
    for (const w of works) root.appendChild(workCard(w));
  }
  $("result-count").textContent = "全 " + total + " 件";
  $("page-info").textContent = state.page + " / " + pages + " ページ";
  $("page-prev").disabled = state.page <= 1;
  $("page-next").disabled = state.page >= pages;
  updateSelCount();
  refreshHeaderStats();
}

/* ---- 作品詳細 ---- */

function kv(label, value) {
  return el("div", null, el("strong", null, label + ": "), value == null || value === "" ? "—" : String(value));
}

// 作品詳細のタグ表示: チップをクリックすると、そのタグ1件だけの
// 複数選択として絞り込んだ一覧へ遷移する
function tagChipsKv(label, tags, kind) {
  if (!tags || !tags.length) return kv(label, "");
  const wrap = el("span", { class: "tag-cloud" });
  for (const tag of tags) {
    wrap.appendChild(
      el(
        "button",
        {
          type: "button",
          class: "tag-chip",
          onclick: () => {
            closeDetail();
            gotoListWith(kind === "user" ? { user_tag: tag } : { meta_tag: tag });
          },
        },
        tag
      )
    );
  }
  return el("div", null, el("strong", null, label + ": "), wrap);
}

async function openDetail(key) {
  const work = await store.getWork(key);
  if (!work) return;
  // 詳細収集の失敗情報 (失敗記録がある作品だけ)
  const failure = await store.enrichFailureFor(key);
  const shelves = await store.listShelves();
  const shelfNames = shelves
    .filter((s) => work.shelf_ids.includes(s.id))
    .map((s) => s.name);

  const root = $("detail-root");
  root.innerHTML = "";

  const readUrl = readUrlFor(work);
  const readBtn = readUrl
    ? el(
        "a",
        {
          class: "btn read",
          href: readUrl,
          target: "_blank",
          rel: "noopener",
        },
        "読む (公式サイト)"
      )
    : null;

  root.appendChild(el("h2", null, work.title || "(タイトルなし)"));
  if (work.cover_url) {
    root.appendChild(
      el("img", {
        class: "cover-lg",
        src: work.cover_url,
        alt: "",
        referrerpolicy: "no-referrer",
      })
    );
  }
  const info = el(
    "div",
    { class: "kv" },
    kv("著者・サークル", work.creator),
    kv("ソース", sourceLabel(work.source)),
    kv("種別", work.category),
    kv("購入日", work.purchase_date),
    kv("発売日", work.release_date),
    kv("シリーズ", work.series),
    kv("出版社", work.publisher),
    kv("レーベル", work.label),
    kv("ページ数", work.page_count),
    // ソース固有項目 (Komiflo の種類・ファイル形式 等)。
    // 専用項目で表示済みのキー (ページ数・出版社・レーベル系) は除く
    ...(work.extra
      ? Object.entries(work.extra)
          .filter(
            ([k, v]) =>
              !["ページ数", "出版社名", "出版社", "レーベル", "掲載誌・レーベル"].includes(k) &&
              v != null &&
              v !== ""
          )
          .map(([k, v]) => kv(k, v))
      : []),
    kv("既読状態", work.read_status),
    kv("拡張メタ", work.enriched_at ? "収集済み (" + work.enriched_at + ")" : "未収集"),
    ...(failure
      ? [
          kv("詳細収集の失敗", failure.last_reason || "（理由の記録なし）"),
          kv(
            "失敗の試行回数",
            failure.attempts +
              " 回" +
              (failure.gave_up
                ? " (試行上限に達したため自動収集の対象外)"
                : "")
          ),
          kv("最終試行", failure.last_attempt_at),
        ]
      : []),
    kv("取り込み日", work.added_at || work.first_seen_at),
    tagChipsKv("自分のタグ", work.user_tags, "user"),
    tagChipsKv("公式タグ", work.meta_tags, "meta"),
    kv("所属する本棚", shelfNames.join(", ")),
    kv("メモ", work.note)
  );
  root.appendChild(info);
  if (readBtn) root.appendChild(el("p", null, readBtn));

  // この作品だけの詳細再取得 (対象判定を無視して強制実行)。
  // ワーカーがタブを作品ページへ遷移させて収集し、終わったら
  // lcJobStatus の変化でこの詳細表示を描き直す
  const recollectBtn = el(
    "button",
    { class: "btn sub", type: "button" },
    "詳細を再取得"
  );
  recollectBtn.addEventListener("click", async () => {
    recollectBtn.disabled = true;
    let resp = null;
    try {
      resp = await chrome.runtime.sendMessage({
        type: "LC_RUN_DETAIL_ONE",
        source: work.source,
        work_id: work.work_id,
      });
    } catch (e) {
      /* 応答が無い場合は下で汎用メッセージを出す */
    }
    if (!resp || !resp.ok) {
      flash(
        (resp && resp.message) || "詳細の再取得を開始できませんでした",
        true
      );
      recollectBtn.disabled = false;
      return;
    }
    flash("詳細の再取得を開始しました。終わるまでお待ちください");
    watchDetailJobDone(work.key);
  });
  root.appendChild(el("p", null, recollectBtn));

  root.appendChild(el("h2", null, "編集"));
  root.appendChild(buildEditForm(work));
  $("detail-overlay").hidden = false;
}

function textField(form, label, name, value, size) {
  const input = el("input", { type: "text", name, value: value == null ? "" : String(value) });
  if (size) input.size = size;
  return el("p", null, el("label", { class: "f" }, label), input);
}

function buildEditForm(work) {
  const form = el("form", null);
  form.appendChild(textField(form, "タイトル", "title", work.title));
  form.appendChild(textField(form, "著者・サークル", "creator", work.creator));
  form.appendChild(textField(form, "種別", "category", work.category));
  form.appendChild(textField(form, "購入日 (YYYY-MM-DD)", "purchase_date", work.purchase_date));
  form.appendChild(textField(form, "表紙URL", "cover_url", work.cover_url));
  form.appendChild(textField(form, "詳細URL", "detail_url", work.detail_url));

  const readSel = el("select", { name: "read_status" });
  for (const s of model.READ_STATUSES) {
    const opt = el("option", { value: s }, s);
    if (work.read_status === s) opt.selected = true;
    readSel.appendChild(opt);
  }
  form.appendChild(el("p", null, el("label", { class: "f" }, "既読状態"), readSel));

  const noteArea = el("textarea", { name: "note", rows: "3" }, work.note || "");
  form.appendChild(el("p", null, el("label", { class: "f" }, "メモ"), noteArea));

  form.appendChild(textField(form, "自分のタグ (カンマ区切り)", "user_tags", (work.user_tags || []).join(", ")));
  form.appendChild(textField(form, "シリーズ", "series", work.series));
  form.appendChild(textField(form, "出版社", "publisher", work.publisher));
  form.appendChild(textField(form, "レーベル", "label", work.label));
  form.appendChild(textField(form, "発売日 (YYYY-MM-DD)", "release_date", work.release_date));
  form.appendChild(textField(form, "ページ数", "page_count", work.page_count));
  form.appendChild(textField(form, "公式タグ (カンマ区切り)", "meta_tags", (work.meta_tags || []).join(", ")));

  const mark = el("input", { type: "checkbox", name: "mark_enriched", value: "1" });
  form.appendChild(
    el("p", null, el("label", null, mark, " 拡張メタ収集済みとして記録する"))
  );
  form.appendChild(el("button", { class: "btn", type: "submit" }, "保存する"));

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    const fields = {};
    for (const name of [
      "title", "creator", "category", "purchase_date", "cover_url",
      "detail_url", "read_status", "note", "series", "publisher", "label",
      "release_date", "page_count",
    ]) {
      fields[name] = fd.get(name);
    }
    fields.user_tags = String(fd.get("user_tags") || "")
      .split(",").map((t) => t.trim()).filter((t) => t);
    fields.meta_tags = String(fd.get("meta_tags") || "")
      .split(",").map((t) => t.trim()).filter((t) => t);
    fields.mark_enriched = fd.get("mark_enriched") === "1";
    await store.updateWork(work.key, fields);
    flash("保存しました");
    await openDetail(work.key);
    if (state.tab === "list") renderList();
    refreshHeaderStats();
  });
  return form;
}

function closeDetail() {
  $("detail-overlay").hidden = true;
}

// 詳細再取得ジョブの完了を lcJobStatus の変化で待ち、詳細表示を
// 描き直す (モーダルを閉じていたら描き直しはしない)
function watchDetailJobDone(key) {
  const listener = (changes, area) => {
    if (area !== "local" || !changes.lcJobStatus) return;
    const st = changes.lcJobStatus.newValue;
    if (!st || st.running) return;
    chrome.storage.onChanged.removeListener(listener);
    flash(st.message || "詳細の再取得が終わりました");
    if (!$("detail-overlay").hidden) openDetail(key);
    if (state.tab === "list") renderList();
    refreshHeaderStats();
  };
  chrome.storage.onChanged.addListener(listener);
}

/* ---- 検索本棚 ---- */

function shelfById(id) {
  return state.shelves.find((s) => String(s.id) === String(id)) || null;
}

/*
 * 現在の一覧の条件 (絞り込み + 並び替え) を検索本棚の条件として
 * 取り出す。本棚フィルタが検索本棚を指している場合は、適用時に
 * 自己参照で空振りしないよう外す (検索本棚の所属は shelf_ids
 * では解決できないため)。
 */
function currentConditionsQuery() {
  const filters = { ...model.emptyFilters(), ...state.filters };
  filters.user_tags = Array.isArray(filters.user_tags) ? filters.user_tags.slice() : [];
  filters.meta_tags = Array.isArray(filters.meta_tags) ? filters.meta_tags.slice() : [];
  if (filters.shelf) {
    const target = shelfById(filters.shelf);
    if (target && target.kind === "search") filters.shelf = "";
  }
  return { filters, sort: state.sort, direction: state.direction };
}

// 検索本棚の保存条件を一覧へ適用する
function applySearchShelf(shelf) {
  if (!shelf || shelf.kind !== "search" || !shelf.query) return;
  const filters = { ...model.emptyFilters(), ...shelf.query.filters };
  filters.user_tags = Array.isArray(filters.user_tags) ? filters.user_tags.slice() : [];
  filters.meta_tags = Array.isArray(filters.meta_tags) ? filters.meta_tags.slice() : [];
  // 検索本棚への本棚フィルタは所属として解決できないため外す
  if (filters.shelf) {
    const target = shelfById(filters.shelf);
    if (target && target.kind === "search") filters.shelf = "";
  }
  state.filters = filters;
  state.sort = shelf.query.sort || "purchase_date";
  state.direction = shelf.query.direction || "desc";
  state.page = 1;
  savePrefs();
  switchTab("list");
}

async function saveCurrentAsSearchShelf(name) {
  const id = await store.createSearchShelf(name, currentConditionsQuery());
  flash("検索本棚「" + name + "」を保存しました");
  state.shelfId = id;
  bookshelfSel = null;
  switchTab("shelves");
}

const SORT_LABELS = {
  purchase_date: "購入日",
  title: "タイトル",
  creator: "著者・サークル",
  release_date: "発売日",
  added_date: "追加日",
};

// 検索本棚の条件を人が読める形に要約する
function describeQuery(query) {
  const f = (query && query.filters) || {};
  const parts = [];
  if (f.q) parts.push("キーワード「" + f.q + "」");
  if (f.source) parts.push("ソース: " + sourceLabel(f.source));
  if (f.category) parts.push("種別: " + f.category);
  if (f.creator) parts.push("著者・サークル: " + f.creator);
  if (f.publisher) parts.push("出版社: " + f.publisher);
  if (f.label) parts.push("レーベル: " + f.label);
  if (f.year) parts.push("購入年: " + f.year);
  if (f.read_status) parts.push("既読: " + f.read_status);
  if (f.user_tag) parts.push("自分のタグ: " + f.user_tag);
  if (f.meta_tag) parts.push("公式タグ: " + f.meta_tag);
  if (Array.isArray(f.user_tags) && f.user_tags.length) {
    parts.push("自分のタグ (すべて含む): " + f.user_tags.join(", "));
  }
  if (Array.isArray(f.meta_tags) && f.meta_tags.length) {
    parts.push("公式タグ (すべて含む): " + f.meta_tags.join(", "));
  }
  if (f.enriched === "yes") parts.push("詳細収集: 収集済み");
  else if (f.enriched === "no") parts.push("詳細収集: 未収集");
  else if (f.enriched === "failed") parts.push("詳細収集: 収集失敗");
  if (f.shelf) {
    const target = shelfById(f.shelf);
    parts.push("本棚: " + (target ? target.name : f.shelf));
  }
  const head = parts.length ? parts.join(" / ") : "条件なし (全件)";
  const sortLabel = SORT_LABELS[query && query.sort] || "購入日";
  return head + " / 並び替え: " + sortLabel + (query && query.direction === "asc" ? " 昇順" : " 降順");
}

/* ---- 本棚 ---- */

async function renderShelves() {
  // 開いている本棚と表示モードを保持する (次回起動時の復元用)
  savePrefs();
  bookshelfCtx = null;
  const root = $("shelves-root");
  root.innerHTML = "";
  if (state.shelfId != null) {
    await renderShelfDetail(root, state.shelfId);
    return;
  }
  root.appendChild(
    el("p", { class: "note" },
      "本棚の一覧です。通常本棚は蔵書一覧で作品を選択するか、絞り込み結果の全件から作れます。" +
      "検索本棚は検索条件そのものを保存する本棚で、所属する作品は条件からライブに決まります。")
  );
  // 検索本棚の作成 (一覧の現在の条件をそのまま保存する)
  const searchNameInput = el("input", { type: "text", placeholder: "検索本棚の名前" });
  root.appendChild(
    el("p", null,
      searchNameInput,
      " ",
      el("button", {
        class: "btn sub",
        onclick: async () => {
          await saveCurrentAsSearchShelf(searchNameInput.value.trim() || "検索本棚");
        },
      }, "現在の条件を検索本棚として保存")
    )
  );
  const shelves = await store.listShelves();
  state.shelves = shelves;
  if (!shelves.length) {
    root.appendChild(el("p", null, "まだ本棚がありません。"));
    return;
  }
  const list = el("div", { class: "shelf-list" });
  for (const s of shelves) {
    list.appendChild(
      el(
        "button",
        {
          class: "shelf-item",
          onclick: () => {
            state.shelfId = s.id;
            bookshelfSel = null;
            renderShelves();
          },
        },
        s.name + " ",
        s.kind === "search" ? el("span", { class: "badge search" }, "検索本棚") : null,
        el("span", { class: "cnt" }, "(" + s.count + " 件) " + (s.description || ""))
      )
    );
  }
  root.appendChild(list);
}

/* ---- 本棚表示 (本棚風) ---- */

const BOOK_W = 96; // 本1冊の幅 (px)。自動配置のときの基準にする
const BOOK_H = 140; // 本1冊の表紙の高さ (px)。幅に対する比率は固定
const BOOK_GAP = 8; // 本同士の間隔 (px)
const BOOKS_PER_ROW_CHOICES = [4, 5, 6, 8, 10, 12]; // 「1段の冊数」の選択肢

// 本棚表示の描画コンテキスト (ウィンドウリサイズ時の再分割に使う)
let bookshelfCtx = null; // { box, shelf, works, manual, selLabel, btnPrev, btnNext, btnOpen }
// 手動レイアウトで選択中の作品キー (ボタンでの移動用) とドラッグ中のキー
let bookshelfSel = null;
let bookshelfDragKey = null;

// 本棚詳細の表示切り替え (管理表示 / 本棚表示)
function shelfViewToggle() {
  const mk = (mode, label) =>
    el("button", {
      class: state.shelfView === mode ? "btn" : "btn sub",
      onclick: () => {
        if (state.shelfView === mode) return;
        state.shelfView = mode;
        bookshelfSel = null;
        renderShelves();
      },
    }, label);
  return el("p", { class: "shelf-view-toggle" },
    mk("manage", "管理表示"), " ", mk("shelf", "本棚表示"));
}

/*
 * 本棚表示の本体。works を棚板の行に分割して描く。行分割は
 * 本棚の books_per_row 設定 (0 = 自動でコンテナの実幅から決める)
 * に従い、リサイズ時は bookshelfCtx を使って layoutBookshelfRows
 * だけをやり直す。
 * manual = true のとき (通常本棚かつ layout "manual") だけ
 * ドラッグとボタンによる並べ替えができる。
 */
function renderBookshelfSection(root, shelf, works) {
  const manual = shelf.kind !== "search" && shelf.layout === "manual";
  if (shelf.kind === "search") {
    root.appendChild(el("p", { class: "note" },
      "検索本棚は常に自動レイアウトです (保存した条件の並び替え順に表示します)。"));
  } else {
    const layoutBtn = (mode, label) =>
      el("button", {
        class: shelf.layout === mode ? "btn" : "btn sub",
        onclick: async () => {
          if (shelf.layout === mode) return;
          await store.setShelfLayout(shelf.id, mode);
          bookshelfSel = null;
          flash(mode === "manual"
            ? "手動レイアウトに切り替えました (現在の並びがそのまま初期配置です)"
            : "自動レイアウトに切り替えました");
          renderShelves();
        },
      }, label);
    root.appendChild(el("p", { class: "shelf-view-toggle" },
      "レイアウト: ", layoutBtn("auto", "自動"), " ", layoutBtn("manual", "手動")));
    root.appendChild(el("p", { class: "note" }, manual
      ? "本をドラッグするか、本をクリックして選択し「前へ / 後ろへ」ボタンで並べ替えできます。本のダブルクリックで作品詳細を開きます。"
      : "自動レイアウトでは表示のみです。並べ替えするには手動レイアウトに切り替えてください。"));
  }
  // 1段の冊数は表示設定なので、通常・検索どちらの本棚にも出す
  root.appendChild(booksPerRowControl(shelf));

  const ctx = { shelf, works, manual, box: el("div", { class: "bookshelf" }) };
  if (manual) {
    ctx.selLabel = el("span", { class: "bs-sel-label" }, "選択中の本: なし");
    ctx.btnPrev = el("button", { class: "btn sub", onclick: () => moveSelectedBook(-1) }, "← 前へ");
    ctx.btnNext = el("button", { class: "btn sub", onclick: () => moveSelectedBook(1) }, "後ろへ →");
    ctx.btnOpen = el("button", {
      class: "btn sub",
      onclick: () => { if (bookshelfSel) openDetail(bookshelfSel); },
    }, "詳細を開く");
    root.appendChild(el("p", { class: "bs-toolbar" },
      ctx.selLabel, " ", ctx.btnPrev, " ", ctx.btnNext, " ", ctx.btnOpen));
  }
  bookshelfCtx = ctx;
  root.appendChild(ctx.box);
  layoutBookshelfRows();
  refreshBookshelfToolbar();
}

/*
 * 「1段の冊数」セレクタ。0 = 自動 (幅で決める)。表示設定として
 * 本棚レコードに保存し、その場で段組みをやり直す。選択肢に無い
 * 冊数 (取り込んだ値など) が保存されていれば、その値も選択肢に足す。
 */
function booksPerRowControl(shelf) {
  const current = shelf.books_per_row > 0 ? shelf.books_per_row : 0;
  const sel = el("select", {
    onchange: async (ev) => {
      const n = Number(ev.target.value) || 0;
      await store.setShelfBooksPerRow(shelf.id, n);
      shelf.books_per_row = n;
      if (bookshelfCtx && bookshelfCtx.shelf === shelf) layoutBookshelfRows();
    },
  });
  const choices = BOOKS_PER_ROW_CHOICES.slice();
  if (current > 0 && !choices.includes(current)) choices.push(current);
  choices.sort((a, b) => a - b);
  for (const n of [0, ...choices]) {
    const opt = el("option", { value: String(n) }, n === 0 ? "自動" : n + " 冊");
    if (n === current) opt.selected = true;
    sel.appendChild(opt);
  }
  return el("p", { class: "shelf-view-toggle" }, "1段の冊数: ", sel);
}

function refreshBookshelfToolbar() {
  const ctx = bookshelfCtx;
  if (!ctx || !ctx.manual) return;
  const idx = ctx.works.findIndex((w) => w.key === bookshelfSel);
  const sel = idx >= 0 ? ctx.works[idx] : null;
  ctx.selLabel.textContent = "選択中の本: " + (sel ? (sel.title || "(タイトルなし)") : "なし");
  ctx.btnPrev.disabled = !sel || idx <= 0;
  ctx.btnNext.disabled = !sel || idx >= ctx.works.length - 1;
  ctx.btnOpen.disabled = !sel;
}

// 選択中の本を delta (-1 / +1) だけ動かして保存する
async function moveSelectedBook(delta) {
  const ctx = bookshelfCtx;
  if (!ctx || !ctx.manual || !bookshelfSel) return;
  const keys = ctx.works.map((w) => w.key);
  const idx = keys.indexOf(bookshelfSel);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= keys.length) return;
  keys.splice(idx, 1);
  keys.splice(next, 0, bookshelfSel);
  await persistBookshelfOrder(keys);
}

// 並び順を保存し、保存後の所属で本棚表示を描き直す
async function persistBookshelfOrder(keys) {
  const ctx = bookshelfCtx;
  if (!ctx) return;
  await store.reorderShelfWorks(ctx.shelf.id, keys);
  ctx.works = await store.shelfWorks(ctx.shelf.id);
  layoutBookshelfRows();
  refreshBookshelfToolbar();
}

// コンテナ幅に合わせて行に分割し直す (リサイズ時にも呼ばれる)。
// 本棚に books_per_row (> 0) が設定されていれば、その冊数で段を組み、
// 本の幅を段がコンテナに収まる大きさに拡縮する。0 (自動) のときは
// 基準幅 BOOK_W で幅いっぱいに並べる
function layoutBookshelfRows() {
  const ctx = bookshelfCtx;
  if (!ctx || !ctx.box.isConnected) return;
  const rawWidth = ctx.box.clientWidth;
  if (rawWidth > 0 && rawWidth < BOOK_W + 20) return; // 隠れている等、幅が取れないときは現状維持
  const width = (rawWidth || 980) - 20; // .bs-books の左右 padding 分を差し引く
  const fixed = ctx.shelf.books_per_row > 0 ? ctx.shelf.books_per_row : 0;
  let perRow;
  let bookW;
  if (fixed > 0) {
    perRow = fixed;
    bookW = Math.max(1, Math.floor((width - (perRow - 1) * BOOK_GAP) / perRow));
  } else {
    perRow = Math.max(1, Math.floor((width + BOOK_GAP) / (BOOK_W + BOOK_GAP)));
    bookW = BOOK_W;
  }
  const coverH = Math.round((bookW * BOOK_H) / BOOK_W);
  ctx.box.innerHTML = "";
  if (!ctx.works.length) {
    ctx.box.appendChild(el("p", { class: "note" }, "この本棚には作品がありません。"));
    return;
  }
  for (let i = 0; i < ctx.works.length; i += perRow) {
    const row = el("div", { class: "bs-row" });
    const line = el("div", { class: "bs-books" });
    for (const w of ctx.works.slice(i, i + perRow)) {
      line.appendChild(bookshelfBook(w, ctx.manual, bookW, coverH));
    }
    row.appendChild(line);
    row.appendChild(el("div", { class: "bs-board" }));
    ctx.box.appendChild(row);
  }
}

// 本棚に立つ本1冊。手動レイアウト時はドラッグとクリック選択、
// それ以外はクリックで作品詳細を開く。bookW / coverH は段組み計算で
// 決まった大きさで、全冊に同じ値が渡る (箱の高さがそろう前提)
function bookshelfBook(work, manual, bookW, coverH) {
  const img = coverImg(work, "bs-cover");
  img.style.width = bookW + "px";
  img.style.height = coverH + "px";
  const book = el("div", {
    class: "bs-book" + (manual && work.key === bookshelfSel ? " selected" : ""),
    title: work.title || "",
    dataset: { key: work.key },
  },
    img,
    el("div", { class: "bs-title" }, work.title || "(タイトルなし)"));
  book.style.width = bookW + "px";
  if (manual) {
    book.draggable = true;
    book.addEventListener("click", () => {
      bookshelfSel = work.key;
      layoutBookshelfRows();
      refreshBookshelfToolbar();
    });
    book.addEventListener("dblclick", () => openDetail(work.key));
    book.addEventListener("dragstart", (ev) => {
      bookshelfDragKey = work.key;
      book.classList.add("dragging");
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = "move";
        try { ev.dataTransfer.setData("text/plain", work.key); } catch (e) { /* noop */ }
      }
    });
    book.addEventListener("dragend", () => {
      bookshelfDragKey = null;
      clearBookshelfDropMarks();
    });
    book.addEventListener("dragover", (ev) => {
      if (!bookshelfDragKey || bookshelfDragKey === work.key) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      const rect = book.getBoundingClientRect();
      const after = ev.clientX - rect.left >= rect.width / 2;
      book.classList.toggle("drop-after", after);
      book.classList.toggle("drop-before", !after);
    });
    book.addEventListener("dragleave", () => {
      book.classList.remove("drop-before", "drop-after");
    });
    book.addEventListener("drop", async (ev) => {
      ev.preventDefault();
      const dragged = bookshelfDragKey;
      const rect = book.getBoundingClientRect();
      const after = ev.clientX - rect.left >= rect.width / 2;
      clearBookshelfDropMarks();
      bookshelfDragKey = null;
      if (!dragged || dragged === work.key || !bookshelfCtx) return;
      const keys = bookshelfCtx.works.map((w) => w.key);
      const from = keys.indexOf(dragged);
      if (from < 0) return;
      keys.splice(from, 1);
      let to = keys.indexOf(work.key);
      if (to < 0) return;
      if (after) to += 1;
      keys.splice(to, 0, dragged);
      bookshelfSel = dragged;
      await persistBookshelfOrder(keys);
    });
  } else {
    book.addEventListener("click", () => openDetail(work.key));
  }
  return book;
}

function clearBookshelfDropMarks() {
  if (!bookshelfCtx) return;
  for (const node of bookshelfCtx.box.querySelectorAll(".bs-book")) {
    node.classList.remove("dragging", "drop-before", "drop-after");
  }
}

async function renderShelfDetail(root, shelfId) {
  const shelves = await store.listShelves();
  state.shelves = shelves;
  const shelf = shelves.find((s) => s.id === shelfId);
  if (!shelf) {
    state.shelfId = null;
    renderShelves();
    return;
  }
  if (shelf.kind === "search") {
    await renderSearchShelfDetail(root, shelf);
    return;
  }
  const works = await store.shelfWorks(shelfId);

  root.appendChild(
    el("p", null, el("button", {
      class: "btn sub",
      onclick: () => {
        state.shelfId = null;
        renderShelves();
      },
    }, "← 本棚一覧へ"))
  );
  root.appendChild(el("h2", null, shelf.name + " (" + works.length + " 件)"));
  if (shelf.description) root.appendChild(el("p", { class: "note" }, shelf.description));
  root.appendChild(shelfViewToggle());

  if (state.shelfView === "shelf") {
    renderBookshelfSection(root, shelf, works);
  } else {
    const grid = el("div", { class: "works grid" });
    if (!works.length) {
      grid.appendChild(el("p", { class: "note" }, "この本棚には作品がありません。"));
    }
    for (const w of works) {
      const card = workCard(w);
      card.appendChild(
        el("p", null, el("button", {
          class: "btn sub",
          onclick: async (ev) => {
            ev.stopPropagation();
            await store.removeWorkFromShelf(shelfId, w.key);
            flash("本棚から除去しました");
            renderShelves();
          },
        }, "本棚から除去"))
      );
      grid.appendChild(card);
    }
    root.appendChild(grid);
  }

  // 名前・説明の変更
  const nameInput = el("input", { type: "text", value: shelf.name });
  const descInput = el("input", { type: "text", value: shelf.description || "" });
  root.appendChild(el("h2", null, "本棚の編集"));
  root.appendChild(
    el("p", null,
      el("label", null, "名前 ", nameInput),
      " ",
      el("label", null, "説明 ", descInput),
      " ",
      el("button", {
        class: "btn",
        onclick: async () => {
          await store.updateShelf(shelfId, nameInput.value.trim() || shelf.name, descInput.value);
          flash("本棚を更新しました");
          renderShelves();
        },
      }, "保存する")
    )
  );
  root.appendChild(
    el("p", null, el("button", {
      class: "btn sub",
      onclick: async () => {
        if (!confirm("本棚「" + shelf.name + "」を削除しますか？ (作品自体は消えません)")) return;
        await store.deleteShelf(shelfId);
        state.shelfId = null;
        flash("本棚を削除しました");
        renderShelves();
      },
    }, "この本棚を削除する"))
  );
}

// 検索本棚の詳細: 保存した条件と、条件に今一致する作品 (ライブ) を
// 表示する。所属は保存されていないため作品の除去はできず、条件の
// 確認・一覧への適用・現在の条件での上書き・名前変更・削除を行う
async function renderSearchShelfDetail(root, shelf) {
  const works = await store.shelfWorks(shelf.id);

  root.appendChild(
    el("p", null, el("button", {
      class: "btn sub",
      onclick: () => {
        state.shelfId = null;
        renderShelves();
      },
    }, "← 本棚一覧へ"))
  );
  root.appendChild(
    el("h2", null,
      shelf.name + " ",
      el("span", { class: "badge search" }, "検索本棚"),
      " (" + works.length + " 件)")
  );
  if (shelf.description) root.appendChild(el("p", { class: "note" }, shelf.description));
  root.appendChild(shelfViewToggle());

  if (state.shelfView === "shelf") {
    // 本棚表示: 所属は条件からライブに決まり、並びは条件の並び替え順。
    // レイアウトは常に自動 (並べ替え UI は出さない)
    renderBookshelfSection(root, shelf, works);
    return;
  }
  root.appendChild(
    el("p", { class: "note" },
      "この本棚は作品ではなく検索条件を保存したものです。表示される作品は" +
      "現在の蔵書に条件を適用した結果で、取り込みに合わせて自動で増減します。")
  );
  root.appendChild(el("p", null, el("strong", null, "条件: "), describeQuery(shelf.query)));
  root.appendChild(
    el("p", null, el("button", {
      class: "btn",
      onclick: () => applySearchShelf(shelf),
    }, "この条件を一覧に適用する"))
  );

  const grid = el("div", { class: "works grid" });
  if (!works.length) {
    grid.appendChild(el("p", { class: "note" }, "条件に一致する作品がありません。"));
  }
  for (const w of works) grid.appendChild(workCard(w));
  root.appendChild(grid);

  // 名前・説明の変更
  const nameInput = el("input", { type: "text", value: shelf.name });
  const descInput = el("input", { type: "text", value: shelf.description || "" });
  root.appendChild(el("h2", null, "本棚の編集"));
  root.appendChild(
    el("p", null,
      el("label", null, "名前 ", nameInput),
      " ",
      el("label", null, "説明 ", descInput),
      " ",
      el("button", {
        class: "btn",
        onclick: async () => {
          await store.updateShelf(shelf.id, nameInput.value.trim() || shelf.name, descInput.value);
          flash("本棚を更新しました");
          renderShelves();
        },
      }, "保存する")
    )
  );
  root.appendChild(
    el("p", null, el("button", {
      class: "btn sub",
      onclick: async () => {
        await store.setShelfQuery(shelf.id, currentConditionsQuery());
        flash("検索条件を現在の条件で更新しました");
        renderShelves();
      },
    }, "条件を現在の条件で更新"))
  );
  root.appendChild(
    el("p", null, el("button", {
      class: "btn sub",
      onclick: async () => {
        if (!confirm("検索本棚「" + shelf.name + "」を削除しますか？ (作品自体は消えません)")) return;
        await store.deleteShelf(shelf.id);
        state.shelfId = null;
        flash("本棚を削除しました");
        renderShelves();
      },
    }, "この本棚を削除する"))
  );
}

/* ---- タグ / 作者 / 重複 ---- */

function gotoListWith(patch) {
  const p = { ...patch };
  // 単一タグ指定の入口 (作品詳細のタグ等) は、複数選択タグの
  // 1件だけの選択として扱う (一覧のタグバーで外せるようにする)
  if (p.user_tag) {
    p.user_tags = [p.user_tag];
    delete p.user_tag;
  }
  if (p.meta_tag) {
    p.meta_tags = [p.meta_tag];
    delete p.meta_tag;
  }
  state.filters = { ...model.emptyFilters(), ...p };
  state.page = 1;
  savePrefs();
  switchTab("list");
}

function updateTagActionBar() {
  const n = tagSelection.user.size + tagSelection.meta.size;
  $("tag-sel-count").textContent = "選択中 " + n + " 件";
  $("tag-search").disabled = n === 0;
  $("tag-clear").disabled = n === 0;
}

async function renderTags() {
  const tax = await store.taxonomy();
  const fill = (rootId, items, kind) => {
    const root = $(rootId);
    root.innerHTML = "";
    if (!items.length) {
      root.appendChild(el("span", { class: "note" }, "ありません"));
      return;
    }
    const selected = kind === "user" ? tagSelection.user : tagSelection.meta;
    for (const [tag, count] of items) {
      const chip = el(
        "button",
        {
          type: "button",
          class: "tag-chip" + (selected.has(tag) ? " selected" : ""),
          onclick: () => {
            if (selected.has(tag)) selected.delete(tag);
            else selected.add(tag);
            chip.classList.toggle("selected", selected.has(tag));
            updateTagActionBar();
          },
        },
        tag + " ",
        el("span", { class: "cnt" }, "(" + count + ")")
      );
      root.appendChild(chip);
    }
  };
  fill("user-tags", tax.user_tags, "user");
  fill("meta-tags", tax.meta_tags, "meta");
  updateTagActionBar();
}

function initTagActions() {
  $("tag-search").addEventListener("click", () => {
    if (!tagSelection.user.size && !tagSelection.meta.size) return;
    gotoListWith({
      user_tags: Array.from(tagSelection.user),
      meta_tags: Array.from(tagSelection.meta),
    });
  });
  $("tag-clear").addEventListener("click", () => {
    tagSelection.user.clear();
    tagSelection.meta.clear();
    renderTags();
  });
}

async function renderAuthors() {
  const tax = await store.taxonomy();
  const root = $("authors-root");
  root.innerHTML = "";
  if (!tax.authors.length) {
    root.appendChild(el("p", null, "著者・サークルがありません。"));
    return;
  }
  const list = el("div", { class: "author-list" });
  for (const a of tax.authors) {
    const per = Object.entries(a.per_source)
      .map(([s, n]) => sourceLabel(s) + " " + n)
      .join(" / ");
    list.appendChild(
      el(
        "button",
        {
          class: "author-item",
          onclick: () => gotoListWith({ creator: a.creator }),
        },
        a.creator + " ",
        el("span", { class: "cnt" }, "(" + a.count + " 件: " + per + ")")
      )
    );
  }
  root.appendChild(list);
}

/*
 * 重複グループの統合先を選ぶ: 詳細収集済みのものを優先し、次に購入日が
 * あるもの、最後に取り込み順 (seq) が早いもの。
 */
function pickDupeKeeper(group) {
  const rank = (w) => [
    w.enriched_at ? 0 : 1,
    w.purchase_date ? 0 : 1,
    w.seq || 0,
  ];
  return group
    .slice()
    .sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      for (let i = 0; i < ra.length; i++) {
        if (ra[i] !== rb[i]) return ra[i] - rb[i];
      }
      return 0;
    })[0];
}

async function renderDupes() {
  const groups = await store.findDuplicates();
  const root = $("dupes-root");
  root.innerHTML = "";
  root.appendChild(
    el("p", { class: "note" },
      "タイトル + 著者・サークルの正規化キーで重複所蔵の候補を表示します。同一ソース内の重複は1件に統合できます。別ソースの重複は、それぞれの購入記録として別々に保持します。")
  );
  if (!groups.length) {
    root.appendChild(el("p", null, "重複候補はありません。"));
    return;
  }
  for (const group of groups) {
    const sameSource = group.every((w) => w.source === group[0].source);
    const box = el("div", { class: "dupe-group" });
    if (sameSource) {
      box.appendChild(
        el("div", { class: "dupe-head" },
          el("span", { class: "badge" }, "同一ソース"),
          el("span", { class: "note" },
            "同じソース内の重複です。「統合する」で統合先に寄せて残りを削除します (既読状態・タグ・メモ・本棚所属は引き継がれます)。")
        )
      );
    } else {
      box.appendChild(
        el("div", { class: "dupe-head" },
          el("span", { class: "note" }, "別ソース（別々に保持）")
        )
      );
    }
    const keeper = sameSource ? pickDupeKeeper(group) : null;
    for (const w of group) {
      const isKeeper = keeper && w.key === keeper.key;
      const itemChildren = [
        coverImg(w),
        el(
          "div",
          null,
          el("div", { class: "ttl" }, w.title || "(タイトルなし)"),
          el("div", { class: "meta" }, metaLine(w)),
          el("div", { class: "meta" },
            sourceLabel(w.source) + " / " + w.work_id +
            (isKeeper ? " （統合先）" : ""))
        ),
      ];
      if (sameSource && !isKeeper) {
        const drop = w;
        const keep = keeper;
        itemChildren.push(
          el("button", {
            class: "btn sub merge-btn",
            onclick: async (ev) => {
              ev.stopPropagation();
              if (!confirm(
                "同一ソースの重複を統合します。\n" +
                "「" + drop.work_id + "」を「" + keep.work_id + "」に統合し、" +
                "「" + drop.work_id + "」のレコードを削除します。よろしいですか？"
              )) return;
              try {
                await store.mergeWorks(keep.key, drop.key);
                flash("統合しました: " + drop.work_id + " → " + keep.work_id);
              } catch (e) {
                flash("統合できませんでした: " + ((e && e.message) || e), true);
              }
              renderDupes();
            },
          }, "統合する")
        );
      }
      box.appendChild(
        el(
          "div",
          { class: "dupe-item", onclick: () => openDetail(w.key) },
          itemChildren
        )
      );
    }
    root.appendChild(box);
  }
}

/* ---- データ・設定 ---- */

const RUN_KIND_LABELS = {
  import: "取り込み完了",
  merge: "重複統合",
  refresh_request: "再取得依頼",
  enrichment_request: "拡張メタ収集依頼",
  enrichment: "拡張メタ適用",
};

async function syncStatus() {
  const runs = await store.listSyncRuns(200);
  const lastImport = runs.find((r) => r.kind === "import") || null;
  const pending =
    runs.find(
      (r) =>
        (r.kind === "refresh_request" || r.kind === "enrichment_request") &&
        (!lastImport || r.id > lastImport.id)
    ) || null;
  return { pending, lastImport };
}

async function renderData() {
  const st = await store.stats();
  $("data-stats").textContent =
    "現在の蔵書: 全 " + st.total + " 件 / 拡張メタ収集済み " + st.enriched + " 件";
  $("pref-home").value = state.home;

  const { pending, lastImport } = await syncStatus();
  const box = $("sync-status");
  box.innerHTML = "";
  if (pending) {
    const label = pending.kind === "refresh_request" ? "再取得" : "拡張メタ収集";
    box.appendChild(
      el("div", { class: "flash warn" },
        el("strong", null, "取得中: "),
        label + "の依頼が " + pending.created_at + " に記録されています。" +
          "コレクターの実行と取り込みが完了するまでこの表示になります。")
    );
  } else if (lastImport) {
    box.appendChild(
      el("div", { class: "flash" },
        el("strong", null, "最終取得: "),
        lastImport.created_at + " 完了 (追加 " + lastImport.added +
          " 件 / 更新 " + lastImport.updated + " 件)")
    );
  } else {
    box.appendChild(
      el("div", { class: "flash" }, el("strong", null, "最終取得: "),
        "まだ取得・取り込みが完了していません。")
    );
  }

  await renderEnrichPanel();

  const runs = await store.listSyncRuns(30);
  const root = $("sync-runs");
  root.innerHTML = "";
  if (!runs.length) {
    root.appendChild(el("p", { class: "note" }, "履歴はまだありません。"));
    return;
  }
  const table = el("table", { class: "runs" });
  table.appendChild(
    el("tr", null,
      el("th", null, "日時"), el("th", null, "種別"), el("th", null, "ソース"),
      el("th", null, "結果"), el("th", null, "メモ"))
  );
  for (const r of runs) {
    table.appendChild(
      el("tr", null,
        el("td", null, r.created_at),
        el("td", null, RUN_KIND_LABELS[r.kind] || r.kind),
        el("td", null, r.source || ""),
        el("td", null, "追加 " + r.added + " / 更新 " + r.updated),
        el("td", null, r.note || ""))
    );
  }
  root.appendChild(table);
}

async function renderEnrichPanel() {
  const root = $("enrich-panel");
  root.innerHTML = "";
  const queue = await store.enrichQueueStats();

  const box = el("div", { class: "enrich-box" });
  box.appendChild(
    el("div", null,
      "未収集 " + queue.unenriched + " 件 / 試行済み " + queue.attempted +
      " 件 / 対象外 (販売停止等) " + queue.gave_up + " 件")
  );
  box.appendChild(
    el("div", { class: "note" },
      "詳細収集は全ソース共通で、拡張機能が1つのタブを作品ページへ" +
      "順に遷移させ、描画済みページから収集します。未収集の作品に" +
      "加えて、出版社・レーベルなどの項目が欠けた収集済みの作品も" +
      "対象になります。放置して動かす前提で、終わるまで時間が" +
      "かかります。1作品だけなら作品詳細の「詳細を再取得」を" +
      "使ってください。")
  );

  const buttons = el("p", null);
  buttons.appendChild(
    el("button", {
      class: "btn",
      onclick: async () => {
        let resp = null;
        try {
          resp = await chrome.runtime.sendMessage({ type: "LC_RUN_DETAIL_ITEMS" });
        } catch (e) {
          /* 応答が無い場合は下で汎用メッセージを出す */
        }
        if (resp && resp.ok) {
          flash("詳細収集を開始しました (進捗はポップアップで確認できます)");
        } else {
          flash((resp && resp.message) || "詳細収集を開始できませんでした", true);
        }
      },
    }, "詳細収集を開始")
  );
  box.appendChild(buttons);
  root.appendChild(box);
}

/* ---- データタブの操作 ---- */

function initDataActions() {
  $("pref-home").addEventListener("change", () => {
    state.home = $("pref-home").value === "shelves" ? "shelves" : "list";
    savePrefs();
    flash(
      "次回アプリを開いたときは「" +
        (state.home === "shelves" ? "本棚" : "一覧") +
        "」画面で開きます"
    );
  });

  $("import-run").addEventListener("click", async () => {
    const file = $("import-file").files[0];
    let text = $("import-text").value;
    if (file) text = await file.text();
    if (!text || !text.trim()) {
      flash("取り込むデータがありません", true);
      return;
    }
    if (text.length > model.MAX_IMPORT_BYTES) {
      flash(
        "取り込みデータが上限 (" +
          Math.floor(model.MAX_IMPORT_BYTES / 1024 / 1024) +
          "MB) を超えています",
        true
      );
      return;
    }
    let format = $("import-format").value;
    if (format === "auto") {
      const name = file ? file.name.toLowerCase() : "";
      format =
        name.endsWith(".json") || text.trimStart().startsWith("{") || text.trimStart().startsWith("[")
          ? "json"
          : "csv";
    }
    try {
      const result =
        format === "json"
          ? await store.importJsonText(text, $("import-note").value)
          : await store.importCsvText(text, $("import-note").value);
      flash(
        "取り込み完了: 追加 " + result.added + " / 更新 " + result.updated +
          " / スキップ " + result.skipped
      );
      renderData();
      refreshHeaderStats();
    } catch (e) {
      flash("取り込みに失敗しました: " + e.message, true);
    }
  });

  $("export-json").addEventListener("click", async () => {
    downloadText(
      "library-export-" + todayStamp() + ".json",
      await store.exportJson(),
      "application/json;charset=utf-8"
    );
  });
  $("export-csv").addEventListener("click", async () => {
    downloadText(
      "library-export-" + todayStamp() + ".csv",
      await store.exportCsv(),
      "text/csv;charset=utf-8"
    );
  });

  $("req-refresh").addEventListener("click", async () => {
    await store.recordSyncRun("refresh_request", { note: "アプリから依頼" });
    flash("再取得依頼を記録しました");
    renderData();
  });
  $("req-enrich").addEventListener("click", async () => {
    await store.recordSyncRun("enrichment_request", { note: "アプリから依頼" });
    flash("拡張メタ収集依頼を記録しました");
    renderData();
  });

  $("enrich-apply").addEventListener("click", async () => {
    const text = $("enrich-text").value;
    if (!text.trim()) {
      flash("適用する JSON がありません", true);
      return;
    }
    try {
      const data = JSON.parse(text);
      const entries = Array.isArray(data) ? data : data.items || data.works || [];
      const result = await store.applyEnrichment(entries);
      flash("拡張メタを適用しました: 適用 " + result.applied + " 件 / 対象なし " + result.missing + " 件");
      renderData();
      refreshHeaderStats();
    } catch (e) {
      flash("適用に失敗しました: " + e.message, true);
    }
  });

  document.querySelectorAll("[data-clear-source]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const source = btn.getAttribute("data-clear-source");
      const label = sourceLabel(source);
      if (
        !confirm(
          label + " のデータをすべて削除しますか？\n" +
            "このソースの作品と、その本棚所属・詳細収集の状態が消えます。" +
            "本棚そのものと他のソースのデータは残ります。元に戻せません。"
        )
      ) {
        return;
      }
      try {
        const result = await store.clearSourceData(source);
        flash(label + " のデータを削除しました: 作品 " + result.counts.works + " 件");
        renderData();
        refreshHeaderStats();
      } catch (e) {
        flash("削除に失敗しました: " + e.message, true);
      }
    });
  });

  $("clear-all").addEventListener("click", async () => {
    if (
      !confirm(
        "ライブラリの全データを削除しますか？\n" +
          "作品・本棚・同期履歴・詳細収集の状態がすべて消え、元に戻せません。"
      )
    ) {
      return;
    }
    try {
      const result = await store.clearAllData();
      flash("全データを削除しました: " + result.total + " 件");
      renderData();
      refreshHeaderStats();
    } catch (e) {
      flash("削除に失敗しました: " + e.message, true);
    }
  });
}

/* ---- 一覧タブの操作 ---- */

function initListActions() {
  $("filters").addEventListener("submit", (ev) => {
    ev.preventDefault();
    // 本棚フィルタで検索本棚が選ばれていたら、所属で絞るのではなく
    // その保存条件を一覧へ適用する
    const chosen = shelfById($("f-shelf").value);
    if (chosen && chosen.kind === "search") {
      applySearchShelf(chosen);
      return;
    }
    readFilterForm();
    state.page = 1;
    savePrefs();
    renderList();
  });
  $("f-clear").addEventListener("click", () => {
    state.filters = model.emptyFilters();
    // タグ画面側の選択も同じ選択として扱うので一緒に解除する
    tagSelection.user.clear();
    tagSelection.meta.clear();
    state.page = 1;
    savePrefs();
    renderList();
  });
  $("sort-key").addEventListener("change", () => {
    state.sort = $("sort-key").value;
    state.page = 1;
    savePrefs();
    renderList();
  });
  $("sort-dir").addEventListener("change", () => {
    state.direction = $("sort-dir").value;
    state.page = 1;
    savePrefs();
    renderList();
  });
  $("view-mode").addEventListener("change", () => {
    state.view = $("view-mode").value;
    savePrefs();
    renderList();
  });
  $("page-size").addEventListener("change", () => {
    state.pageSize = parseInt($("page-size").value, 10) || 48;
    state.page = 1;
    savePrefs();
    renderList();
  });
  $("page-prev").addEventListener("click", () => {
    if (state.page > 1) {
      state.page -= 1;
      renderList();
    }
  });
  $("page-next").addEventListener("click", () => {
    const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
    if (state.page < pages) {
      state.page += 1;
      renderList();
    }
  });
  $("sel-page").addEventListener("click", () => {
    for (const w of state.currentWorks) state.selected.add(w.key);
    renderList();
  });
  $("sel-clear").addEventListener("click", () => {
    state.selected.clear();
    renderList();
  });
  $("shelf-from-sel").addEventListener("click", async () => {
    if (!state.selected.size) {
      flash("作品が選択されていません", true);
      return;
    }
    const name = $("new-shelf-name").value.trim() || "新しい本棚";
    const id = await store.createShelf(name, "", Array.from(state.selected));
    state.selected.clear();
    flash("本棚「" + name + "」を作成しました");
    state.shelfId = id;
    bookshelfSel = null;
    switchTab("shelves");
  });
  $("shelf-add-sel").addEventListener("click", async () => {
    const shelfId = parseInt($("add-to-shelf").value, 10);
    if (!shelfId || !state.selected.size) {
      flash("追加先の本棚と作品を選択してください", true);
      return;
    }
    await store.addWorksToShelf(shelfId, Array.from(state.selected));
    state.selected.clear();
    flash("本棚へ追加しました");
    renderList();
  });
  $("shelf-from-filter").addEventListener("click", async () => {
    readFilterForm();
    const { works, total } = await store.listWorks(state.filters, {});
    if (!total) {
      flash("絞り込み結果が0件です", true);
      return;
    }
    const name = $("filter-shelf-name").value.trim() || "絞り込み結果";
    const id = await store.createShelf(name, "", works.map((w) => w.key));
    flash("絞り込み全件 (" + total + " 件) から本棚「" + name + "」を作成しました");
    state.shelfId = id;
    bookshelfSel = null;
    switchTab("shelves");
  });
  $("shelf-as-search").addEventListener("click", async () => {
    readFilterForm();
    const name = $("search-shelf-name").value.trim() || "検索本棚";
    await saveCurrentAsSearchShelf(name);
  });
}

/* ---- 初期化 ---- */

function init() {
  loadPrefs();
  $("f-q").value = state.filters.q || "";
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  }
  $("detail-close").addEventListener("click", closeDetail);
  $("detail-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("detail-overlay")) closeDetail();
  });
  initListActions();
  initDataActions();
  initTagActions();
  // 本棚表示中は、ウィンドウ幅に合わせて棚板の行を組み直す
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state.tab === "shelves" && state.shelfView === "shelf") {
        layoutBookshelfRows();
      }
    }, 150);
  });
  switchTab(state.home === "shelves" ? "shelves" : "list");
}

init();
