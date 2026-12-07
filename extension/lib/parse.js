"use strict";
/*
 * 統合蔵書ライブラリ — 公開ページのパーサ (app/public_fetch.py の移植)
 *
 * ログイン不要の公開詳細ページの HTML 文字列から、拡張メタ
 * (発売日・ページ数・シリーズ・公式タグ) を抽出する純粋関数群。
 * DOM には依存しない (文字列処理のみ) ため、オフスクリーンドキュメント・
 * サービスワーカー・Node テストのどこでも同じコードが動く。
 *
 * - DMM (FANZA同人 / FANZAブックス): 作品情報は <dt>ラベル</dt><dd>値</dd>
 *   の並びで出るため、ラベル文字列で引く。ブックスの購入日は公開ページに
 *   出ないので、結果には決して含めない。
 * - DLsite: 作品ページの SSR ペイロード (devalue 形式) を解決する。
 *   発売日は release_date (Unix 時刻)、シリーズは title.title_name、
 *   ジャンルは genres の genre_name 群 (custom_genres は混入物なので使わない)。
 *   page_count は構造化されていないため対象外。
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
  ];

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
    const re = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const label = textOf(m[1]);
      if (label && !(label in info)) info[label] = m[2];
    }
    return info;
  }

  function anchorTexts(fragment) {
    const out = [];
    const re = /<a[^>]*>([\s\S]*?)<\/a>/g;
    let m;
    while ((m = re.exec(fragment)) !== null) out.push(textOf(m[1]));
    return out;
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

  function parseDoujin(html) {
    return parseDmm(html);
  }

  function parseBooks(html) {
    return parseDmm(html);
  }

  /* ---- DLsite ---- */

  const SPECIAL_FORMS = ["ShallowReactive", "Reactive", "Ref", "ShallowRef"];

  function scriptBodies(html) {
    const out = [];
    const re = /<script[^>]*>([\s\S]*?)<\/script>/g;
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

  function resolveValue(payload, idx, path) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= payload.length) return idx;
    const value = payload[idx];
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      if (path && path.has(idx)) return null;
      const next = new Set(path || []);
      next.add(idx);
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = Number.isInteger(v) ? resolveValue(payload, v, next) : v;
      }
      return out;
    }
    if (Array.isArray(value)) {
      if (
        value.length &&
        typeof value[0] === "string" &&
        SPECIAL_FORMS.includes(value[0])
      ) {
        return value.length > 1 ? resolveValue(payload, value[1], path) : null;
      }
      if (path && path.has(idx)) return null;
      const next = new Set(path || []);
      next.add(idx);
      return value.map((v) =>
        Number.isInteger(v) ? resolveValue(payload, v, next) : v
      );
    }
    return value;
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

  function payloadGenreList(payload, el, key) {
    const value = el[key];
    if (!Number.isInteger(value)) return [];
    const resolved = resolveValue(payload, value, null);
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

  function dlsiteGenres(payload, html) {
    for (const el of payload) {
      if (el && typeof el === "object" && !Array.isArray(el) && "genres" in el) {
        const tags = payloadGenreList(payload, el, "genres");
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
          const tags = payloadGenreList(payload, el, key);
          if (tags.length) return tags;
        }
      }
    }
    const m = /<(?:th|dt)[^>]*>\s*ジャンル\s*<\/(?:th|dt)>\s*<(?:td|dd)[^>]*>([\s\S]*?)<\/(?:td|dd)>/.exec(
      html
    );
    if (m) return genreTexts(m[1]);
    return [];
  }

  function parseDlsite(html) {
    const payload = dlsitePayload(html);
    if (payload === null) {
      if (NOT_FOUND_MARKERS.some((marker) => html.includes(marker))) {
        throw new NotFoundError("作品ページが見つかりません (DLsite)");
      }
      throw new FetchError("作品データ (SSR ペイロード) が見つかりませんでした");
    }
    const workIdx = payload.findIndex(isWorkElement);
    const work = resolveValue(payload, workIdx, null);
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
    const title = work.title;
    if (title && typeof title === "object" && !Array.isArray(title)) {
      result.series = String(title.title_name || "").trim() || null;
    }
    if (result.series === null) {
      result.series = seriesFromJsonLd(html);
    }
    result.meta_tags = dlsiteGenres(payload, html);
    return requireAny(result, "DLsite");
  }

  const PARSERS = {
    fanza_doujin: parseDoujin,
    fanza_books: parseBooks,
    dlsite: parseDlsite,
  };

  function parseBySource(source, html) {
    const parser = PARSERS[source];
    if (!parser) throw new FetchError("未対応のソースです: " + source);
    return parser(html);
  }

  return {
    FetchError,
    BlockedError,
    NotFoundError,
    CAPTCHA_MARKERS,
    NOT_FOUND_MARKERS,
    parseDoujin,
    parseBooks,
    parseDlsite,
    parseBySource,
    PARSERS,
  };
});
