"use strict";
/*
 * 統合蔵書ライブラリ — 詳細ページのパーサ (app/public_fetch.py の移植)
 *
 * 詳細ページの HTML 文字列から、拡張メタ
 * (発売日・ページ数・シリーズ・公式タグ) を抽出する純粋関数群。
 * DOM には依存しない (文字列処理のみ) ため、コンテンツスクリプト・
 * サービスワーカー・Node テストのどこでも同じコードが動く。
 * 拡張内蔵版の詳細収集は、タブで実際に開いた描画済みページの HTML を
 * コンテンツスクリプト (content/detail.js) からこのパーサへ渡す。
 *
 * - DMM (FANZA同人 / FANZAブックス): 作品情報は <dt>ラベル</dt><dd>値</dd>
 *   の並びで出るため、ラベル文字列で引く。ブックスの購入日は公開ページには
 *   出ないが、ログイン済みで取得した HTML に購入済みブロックが含まれて
 *   いれば、その「購入日」も抽出して結果に含める (公開ページでは含まれない)。
 *   ブックスの「カテゴリー」は種別 (category)、「出版社」は publisher、
 *   「掲載誌・レーベル」は label として返す (ブックスのみ)。
 * - DLsite: 作品ページの SSR ペイロード (devalue 形式) を解決する。
 *   発売日は release_date (Unix 時刻)、シリーズは title.title_name、
 *   ジャンルは genres の genre_name 群 (custom_genres は混入物なので使わない)。
 *   メーカー (creator) は work.maker.maker_name を第一とし、取れない
 *   場合は情報表のラベル (サークル名 / ブランド / メーカー / 社名) から拾う。
 *   タイトル (title) は work.work_name を第一とし、取れない場合は
 *   見出し要素 (h1.headline__title) から取る。
 *   page_count は構造化されていないため対象外。
 * - 同人のタイトル (title) は見出し (h1.productTitle__txt) から取る
 *   (<title> はサークル名とサイト名が付き、og:title は切られるため)。
 *
 * 項目が欠けていても例外にせず、取れた項目だけを返す。全項目が空の場合のみ
 * FetchError、販売停止等のページは NotFoundError を投げる。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcParse = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  class FetchError extends Error {
    constructor(message) {
      super(message);
      this.name = "FetchError";
    }
  }
  class BlockedError extends FetchError {
    constructor(message) {
      super(message);
      this.name = "BlockedError";
    }
  }
  class NotFoundError extends FetchError {
    constructor(message) {
      super(message);
      this.name = "NotFoundError";
    }
  }

  const CAPTCHA_MARKERS = [
    "g-recaptcha",
    "h-captcha",
    "recaptcha/api",
    "hcaptcha.com",
    "ロボットではありません",
  ];

  const NOT_FOUND_MARKERS = [
    "お探しのページは見つかりませんでした",
    "お探しのページが見つかりません",
    "ページが見つかりませんでした",
    // DMM で作品情報が撤去された作品の詳細ページに出る文言
    // (2026-12-07 FANZA同人で実地確認)。詳細表が無いページでのみ判定する
    "有効なコンテンツを見つけることができませんでした",
  ];

  /*
   * DLsite の販売終了・削除済み作品ページ (HTTP 404) の目印。
   * <title>エラー: この作品は現在販売されていません</title> と
   * 本文の見出しに出る文言で、汎用の NOT_FOUND_MARKERS には当たらず、
   * SSR ペイロードも無い (実ページ RJ021144 / VJ002318 で確認)。
   */
  const DLSITE_NOT_FOUND_MARKERS = ["この作品は現在販売されていません"];

  const JST_OFFSET_SEC = 9 * 3600;

  /* ---- 共通ヘルパー ---- */

  const NAMED_ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };

  function decodeEntities(text) {
    return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
      if (body.startsWith("#x") || body.startsWith("#X")) {
        const code = parseInt(body.slice(2), 16);
        return Number.isNaN(code) ? m : String.fromCodePoint(code);
      }
      if (body.startsWith("#")) {
        const code = parseInt(body.slice(1), 10);
        return Number.isNaN(code) ? m : String.fromCodePoint(code);
      }
      return body in NAMED_ENTITIES ? NAMED_ENTITIES[body] : m;
    });
  }

  function textOf(fragment) {
    const noComments = String(fragment || "").replace(/<!--[\s\S]*?-->/g, "");
    const noTags = noComments.replace(/<[^>]+>/g, " ");
    return decodeEntities(noTags).replace(/\s+/g, " ").trim();
  }

  const DATE_RE = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})/;

  function dateValue(text) {
    const m = DATE_RE.exec(String(text || ""));
    if (!m) return null;
    return (
      String(parseInt(m[1], 10)).padStart(4, "0") +
      "-" +
      String(parseInt(m[2], 10)).padStart(2, "0") +
      "-" +
      String(parseInt(m[3], 10)).padStart(2, "0")
    );
  }

  function emptyResult() {
    return { release_date: null, page_count: null, series: null, meta_tags: [] };
  }

  function requireAny(result, what) {
    if (
      result.release_date === null &&
      result.page_count === null &&
      result.series === null &&
      result.meta_tags.length === 0
    ) {
      throw new FetchError(what + ": 項目を抽出できませんでした");
    }
    return result;
  }

  /* ---- DMM ---- */

  function dmmInfoMap(html) {
    const info = {};
    // 遅延マッチの範囲を制限し、閉じタグの無い入力での二乗爆発を防ぐ
    const re = /<dt[^>]*>([\s\S]{0,2000}?)<\/dt>\s*<dd[^>]*>([\s\S]{0,50000}?)<\/dd>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const label = textOf(m[1]);
      if (label && !(label in info)) info[label] = m[2];
    }
    return info;
  }

  function anchorTexts(fragment) {
    const out = [];
    const re = /<a[^>]*>([\s\S]{0,5000}?)<\/a>/g;
    let m;
    while ((m = re.exec(fragment)) !== null) out.push(textOf(m[1]));
    return out;
  }

  /*
   * ログイン済みページの購入済みブロックから購入日を取り出す。
   * 「購入済み」マーカーの直後 (短い範囲) にある「購入日」の値だけを
   * 対象とし、無関係な箇所の「購入日」表記には反応しない。公開ページ
   * にはブロック自体が無いため、その場合は null を返す。
   */
  const PURCHASED_MARKER = "購入済み";
  const PURCHASE_LABEL = "購入日";
  const PURCHASE_WINDOW = 300;
  const PURCHASE_VALUE_WINDOW = 40;

  function purchaseDateIn(text) {
    let from = 0;
    for (;;) {
      const marker = text.indexOf(PURCHASED_MARKER, from);
      if (marker === -1) return null;
      const near = text.slice(marker, marker + PURCHASE_WINDOW);
      const label = near.indexOf(PURCHASE_LABEL);
      if (label !== -1) {
        const after = near.slice(
          label + PURCHASE_LABEL.length,
          label + PURCHASE_LABEL.length + PURCHASE_VALUE_WINDOW
        );
        const found =
          dateValue(after) ||
          dateValue(
            after.replace(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/, "$1/$2/$3")
          );
        if (found) return found;
      }
      from = marker + 1;
    }
  }

  function parseDmm(html) {
    const info = dmmInfoMap(html);
    if (Object.keys(info).length === 0) {
      if (NOT_FOUND_MARKERS.some((marker) => html.includes(marker))) {
        throw new NotFoundError("作品ページが見つかりません (DMM)");
      }
      throw new FetchError("作品情報の項目が見つかりませんでした (DMM)");
    }
    const result = emptyResult();
    if ("配信開始日" in info) {
      result.release_date = dateValue(textOf(info["配信開始日"]));
    }
    const purchaseDate = purchaseDateIn(textOf(html));
    if (purchaseDate) result.purchase_date = purchaseDate;
    if ("ページ数" in info) {
      const m = /(\d[\d,]*)/.exec(textOf(info["ページ数"]));
      if (m) result.page_count = parseInt(m[1].replace(/,/g, ""), 10);
    }
    if ("シリーズ名" in info) {
      result.series = textOf(info["シリーズ名"]) || null;
    }
    if ("ジャンル" in info) {
      let tags = anchorTexts(info["ジャンル"]).filter((t) => t);
      if (!tags.length) {
        tags = textOf(info["ジャンル"])
          .split(/[\s、,]+/)
          .filter((t) => t);
      }
      result.meta_tags = tags;
    }
    return requireAny(result, "DMM");
  }

  /*
   * 同人の作品タイトルは見出し (h1.productTitle__txt) が素のタイトル
   * そのものであるため、そこから取る。<title> は末尾に
   * 「(サークル名)｜FANZA同人」が付き、og:title は長いタイトルが
   * 「...」で切られるため使わない (フィクスチャ doujin_d_818978 で確認)。
   * クラスが変わった場合に備え、最初の h1 へのフォールバックも置く。
   */
  function doujinHeadingTitle(html) {
    const m =
      /<h1[^>]*class="[^"]*productTitle__txt[^"]*"[^>]*>([\s\S]{0,2000}?)<\/h1>/.exec(html) ||
      /<h1[^>]*>([\s\S]{0,2000}?)<\/h1>/.exec(html);
    if (!m) return null;
    return textOf(m[1]) || null;
  }

  function parseDoujin(html) {
    const result = parseDmm(html);
    // タイトルは作品ページの見出しが正 (マイライブラリ一覧のテキスト
    // にはサークル名が混入するため、詳細収集で上書きする)
    const title = doujinHeadingTitle(html);
    if (title) result.title = title;
    return result;
  }

  function parseBooks(html) {
    const result = parseDmm(html);
    // 「カテゴリー」はブックスの種別 (category) として返す。
    // 同人の種別はマイライブラリ一覧由来のため、ここでは扱わない。
    // 「出版社」と「掲載誌・レーベル」は基本情報の publisher / label
    // として返す (同人にはこの形の項目が無いため、ブックスのみ)。
    const info = dmmInfoMap(html);
    if ("カテゴリー" in info) {
      const category = textOf(info["カテゴリー"]);
      if (category) result.category = category;
    }
    if ("出版社" in info) {
      const publisher = textOf(info["出版社"]);
      if (publisher) result.publisher = publisher;
    }
    const labelText =
      ("掲載誌・レーベル" in info && textOf(info["掲載誌・レーベル"])) ||
      ("レーベル" in info && textOf(info["レーベル"])) ||
      "";
    if (labelText) result.label = labelText;
    // 「作家」は著者 (creator) として返す。本棚カードでは著者の位置に
    // 状態表示 (販売終了) やプレースホルダ (----) が出て著者が取れない
    // 作品があるため、その補完に使う (適用側はブックスの著者が空欄の
    // 場合だけ埋める。同人の種別と同様、ブックスのみの扱い)。
    if ("作家" in info) {
      const creator = textOf(info["作家"]);
      if (creator) result.creator = creator;
    }
    return result;
  }

  /* ---- DLsite ---- */

  const SPECIAL_FORMS = ["ShallowReactive", "Reactive", "Ref", "ShallowRef"];

  function scriptBodies(html) {
    const out = [];
    const re = /<script[^>]*>([\s\S]{0,1500000}?)<\/script>/g;
    let m;
    while ((m = re.exec(html)) !== null) out.push(m[1]);
    return out;
  }

  function isWorkElement(el) {
    return (
      el !== null &&
      typeof el === "object" &&
      !Array.isArray(el) &&
      "product_id" in el &&
      "release_date" in el
    );
  }

  function dlsitePayload(html) {
    for (const body of scriptBodies(html)) {
      const text = body.trim();
      if (!text.startsWith("[")) continue;
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        continue;
      }
      if (Array.isArray(data) && data.some(isWorkElement)) return data;
    }
    return null;
  }

  /*
   * devalue ペイロードの参照解決。共有参照をメモ化して線形時間で解く
   * (監査 F9 / Codex §6: メモ化なしでは DAG が 2^n に膨らむ)。
   * 循環参照は解決中集合で検出して null にし、深さと総ノード数にも
   * 上限を設けて、敵対的なページでも爆発しないようにする。
   */
  const MAX_RESOLVE_DEPTH = 100;
  const MAX_RESOLVE_NODES = 200000;

  function createResolver(payload) {
    const memo = new Map();
    const inProgress = new Set();
    let nodes = 0;
    function resolve(idx, depth) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= payload.length) return idx;
      if (memo.has(idx)) return memo.get(idx);
      if (inProgress.has(idx)) return null; // 循環参照
      if (depth > MAX_RESOLVE_DEPTH) {
        throw new FetchError("作品データの入れ子が深すぎます (DLsite)");
      }
      nodes += 1;
      if (nodes > MAX_RESOLVE_NODES) {
        throw new FetchError("作品データが大きすぎます (DLsite)");
      }
      const value = payload[idx];
      if (value === null || typeof value !== "object") {
        memo.set(idx, value);
        return value;
      }
      inProgress.add(idx);
      try {
        let out;
        if (Array.isArray(value)) {
          if (
            value.length &&
            typeof value[0] === "string" &&
            SPECIAL_FORMS.includes(value[0])
          ) {
            out = value.length > 1 ? resolve(value[1], depth + 1) : null;
          } else {
            out = value.map((v) =>
              Number.isInteger(v) ? resolve(v, depth + 1) : v
            );
          }
        } else {
          out = {};
          for (const [k, v] of Object.entries(value)) {
            const resolved = Number.isInteger(v) ? resolve(v, depth + 1) : v;
            if (k === "__proto__") {
              Object.defineProperty(out, k, {
                value: resolved,
                enumerable: true,
                writable: true,
                configurable: true,
              });
            } else {
              out[k] = resolved;
            }
          }
        }
        memo.set(idx, out);
        return out;
      } finally {
        inProgress.delete(idx);
      }
    }
    return resolve;
  }

  function seriesFromJsonLd(html) {
    for (const body of scriptBodies(html)) {
      const text = body.trim();
      if (!text.includes('"BreadcrumbList"')) continue;
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        continue;
      }
      const items = (data && data.itemListElement) || [];
      const names = items
        .filter((item) => item && typeof item === "object")
        .map((item) => String(item.name || "").trim());
      for (const name of names.slice(0, -1)) {
        if (name.endsWith("シリーズ") && name.length > "シリーズ".length) {
          return name.slice(0, -"シリーズ".length);
        }
      }
    }
    return null;
  }

  function genreTexts(fragment) {
    let texts = anchorTexts(fragment);
    if (!texts.length) texts = [textOf(fragment)];
    const tags = [];
    for (let text of texts) {
      text = text.replace(/^#+/, "").trim();
      if (!text) continue;
      if (text.length > 25 || text.includes("。") || text.includes("！") || text.includes("…")) {
        continue;
      }
      tags.push(text);
    }
    return tags;
  }

  function payloadGenreList(resolve, el, key) {
    const value = el[key];
    if (!Number.isInteger(value)) return [];
    const resolved = resolve(value, 0);
    if (!Array.isArray(resolved)) return [];
    const tags = [];
    for (const item of resolved) {
      if (typeof item === "string") {
        tags.push(item);
      } else if (item && typeof item === "object") {
        const name = item.name || item.genre_name;
        if (name) tags.push(String(name));
      }
    }
    return tags
      .map((t) => t.trim().replace(/^#+/, ""))
      .filter((t) => t && t.length <= 25 && !t.includes("。") && !t.includes("！"));
  }

  function dlsiteGenres(resolve, payload, html) {
    for (const el of payload) {
      if (el && typeof el === "object" && !Array.isArray(el) && "genres" in el) {
        const tags = payloadGenreList(resolve, el, "genres");
        if (tags.length) return tags;
      }
    }
    for (const el of payload) {
      if (!el || typeof el !== "object" || Array.isArray(el)) continue;
      for (const key of Object.keys(el)) {
        if (
          key.toLowerCase().includes("genre") &&
          key !== "genres" &&
          key !== "custom_genres"
        ) {
          const tags = payloadGenreList(resolve, el, key);
          if (tags.length) return tags;
        }
      }
    }
    const m = /<(?:th|dt)[^>]*>\s*ジャンル\s*<\/(?:th|dt)>\s*<(?:td|dd)[^>]*>([\s\S]{0,50000}?)<\/(?:td|dd)>/.exec(
      html
    );
    if (m) return genreTexts(m[1]);
    return [];
  }

  /*
   * 情報表 (th/dt + td/dd) からメーカー名を拾うフォールバック。
   * 現在の作品ページではメーカーは SSR ペイロード側に出るため
   * (フィクスチャ dlsite_RJ316880 で確認)、表に出る旧形式向け。
   */
  const DLSITE_MAKER_LABELS = ["サークル名", "ブランド", "メーカー", "社名"];

  function dlsiteMakerFromTable(html) {
    for (const label of DLSITE_MAKER_LABELS) {
      const re = new RegExp(
        "<(?:th|dt)[^>]*>\\s*" +
          label +
          "\\s*</(?:th|dt)>\\s*<(?:td|dd)[^>]*>([\\s\\S]{0,5000}?)</(?:td|dd)>"
      );
      const m = re.exec(html);
      if (m) {
        const text = textOf(m[1]);
        if (text) return text;
      }
    }
    return null;
  }

  function parseDlsite(html) {
    const payload = dlsitePayload(html);
    if (payload === null) {
      if (
        NOT_FOUND_MARKERS.some((marker) => html.includes(marker)) ||
        DLSITE_NOT_FOUND_MARKERS.some((marker) => html.includes(marker))
      ) {
        throw new NotFoundError("商品ページが存在しませんでした (DLsite)");
      }
      throw new FetchError("作品データ (SSR ペイロード) が見つかりませんでした");
    }
    const resolve = createResolver(payload);
    const workIdx = payload.findIndex(isWorkElement);
    const work = resolve(workIdx, 0);
    if (!work || typeof work !== "object" || Array.isArray(work)) {
      throw new FetchError("作品データを解決できませんでした (DLsite)");
    }
    const result = emptyResult();
    const rawDate = work.release_date;
    if (typeof rawDate === "number" && rawDate > 0) {
      const d = new Date((rawDate + JST_OFFSET_SEC) * 1000);
      result.release_date =
        String(d.getUTCFullYear()).padStart(4, "0") +
        "-" +
        String(d.getUTCMonth() + 1).padStart(2, "0") +
        "-" +
        String(d.getUTCDate()).padStart(2, "0");
    } else if (typeof rawDate === "string") {
      result.release_date = dateValue(rawDate);
    }
    // タイトルは SSR ペイロードの work.work_name が正 (Play 一覧の
    // テキストにはサークル名と種別が混入するため、詳細収集で上書き
    // する)。取れない場合は見出し要素 (h1.headline__title) から取る
    // (フィクスチャ dlsite_RJ316880 でどちらも素のタイトルを確認)
    if (typeof work.work_name === "string" && work.work_name.trim()) {
      result.title = work.work_name.trim();
    } else {
      const hm = /<h1[^>]*class="[^"]*headline__title[^"]*"[^>]*>([\s\S]{0,2000}?)<\/h1>/.exec(html);
      if (hm) {
        const headline = textOf(hm[1]);
        if (headline) result.title = headline;
      }
    }
    const title = work.title;
    if (title && typeof title === "object" && !Array.isArray(title)) {
      result.series = String(title.title_name || "").trim() || null;
    }
    if (result.series === null) {
      result.series = seriesFromJsonLd(html);
    }
    // メーカー (サークル名 / ブランド名) は作品ページのデータが正。
    // ペイロードの work.maker.maker_name を第一とし (フィクスチャ
    // dlsite_RJ316880 で maker_name = 「かみか堂」を確認)、取れない
    // 場合は情報表のラベルから拾う
    const maker = work.maker;
    if (maker && typeof maker === "object" && !Array.isArray(maker)) {
      const name = maker.maker_name;
      if (typeof name === "string" && name.trim()) {
        result.creator = name.trim();
      }
    }
    if (!result.creator) {
      const fromTable = dlsiteMakerFromTable(html);
      if (fromTable) result.creator = fromTable;
    }
    result.meta_tags = dlsiteGenres(resolve, payload, html);
    return requireAny(result, "DLsite");
  }

  const PARSERS = {
    fanza_doujin: parseDoujin,
    fanza_books: parseBooks,
    dlsite: parseDlsite,
  };

  // 敵対的なページでも解析が爆発しないよう、入力 HTML の長さに上限を設ける
  const MAX_HTML_LENGTH = 2 * 1024 * 1024;

  function parseBySource(source, html) {
    if (!Object.prototype.hasOwnProperty.call(PARSERS, source)) {
      throw new FetchError("未対応のソースです: " + source);
    }
    const text = String(html == null ? "" : html);
    if (text.length > MAX_HTML_LENGTH) {
      throw new FetchError(
        "ページの HTML が大きすぎます (" + text.length + " 文字)"
      );
    }
    return PARSERS[source](text);
  }

  return {
    FetchError,
    BlockedError,
    NotFoundError,
    CAPTCHA_MARKERS,
    NOT_FOUND_MARKERS,
    DLSITE_NOT_FOUND_MARKERS,
    MAX_HTML_LENGTH,
    MAX_RESOLVE_DEPTH,
    MAX_RESOLVE_NODES,
    parseDoujin,
    parseBooks,
    parseDlsite,
    parseBySource,
    PARSERS,
  };
});
