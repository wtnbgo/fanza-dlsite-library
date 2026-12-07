"use strict";
/*
* 統合蔵書ライブラリ — データモデル共通ロジック (純粋関数のみ)
*
* Python スタンドアロン版 (app/importer.py, app/queries.py) の振る舞いを
* そのまま移植したもの。ストレージには依存しない。
* ブラウザでは self.__lcModel、Node では module.exports として公開する。
*/
(function (root, factory) {
const api = factory();
if (typeof module!== "undefined" && module.exports) {
module.exports = api;
} else {
root.__lcModel = api;
}
})(typeof self!== "undefined"? self: this, function () {
const SOURCES = ["fanza_books", "fanza_doujin", "dlsite", "komiflo"];
const SOURCE_LABELS = {
fanza_books: "FANZAブックス",
fanza_doujin: "FANZA同人",
dlsite: "DLsite",
komiflo: "Komiflo",
};
const READ_STATUSES = ["未読", "読書中", "読了"];

const CANONICAL_COLUMNS = [
"source",
"work_id",
"title",
"creator",
"category",
"purchase_date",
"cover_url",
"detail_url",
];

// コレクターの生 CSV で使われる別名列 → 正規列
const ALIASES = {
category_collected: "category",
circle: "creator",
author: "creator",
};

const SESSION_PARAM_RE = /(session|token|sid|auth|passwd|password|secret|api[-_]?key)/i;

/*
 * work_id のソース別フォーマット。取り込み時と、URL を組み立てる前に
 * 必ずこのパターンで検証する (監査 F2)。ブックスの商品コードには
 * アンダースコアを含むもの (dmmmg_0408 等) が実在するため許可する。
 * 実在するコードはいずれも数字を含むため、ブックスは数字を必須とし、
 * 数字を含まないセグメント (シリーズページの "volumes" 等) を弾く。
 */
const WORK_ID_PATTERNS = {
fanza_books: /^[a-z0-9_]*\d[a-z0-9_]*$/,
fanza_doujin: /^d_\d+$/,
dlsite: /^(RJ|VJ|BJ)\d+$/,
komiflo: /^\d+$/,
};

function isValidWorkId(source, workId) {
if (!Object.prototype.hasOwnProperty.call(WORK_ID_PATTERNS, source)) return false;
return typeof workId === "string" && WORK_ID_PATTERNS[source].test(workId);
}

/*
 * 取り込みペイロードの上限 (監査 F7 / Codex §6)。検証は書き込み前に
 * 全行まとめて行い、上限超過のペイロードは部分書き込みせず弾く。
 */
const MAX_ROWS = 50000; // 1回の import で受け付ける行数
const MAX_IMPORT_BYTES = 20 * 1024 * 1024; // CSV / JSON テキストの上限
const MAX_TEXT_FIELD = 2000; // title / creator / category / series / extra 値
const MAX_NOTE_FIELD = 10000; // note (手書きメモ) は少し緩める
const MAX_URL_FIELD = 2000;
const MAX_TAGS = 200;
const MAX_EXTRA_KEYS = 50;

function workKey(source, workId) {
return source + "\u0000" + workId;
}

/*
* work_id の表記ゆれを正規形に直す。コレクターによっては大文字小文字や
* 接頭辞の形が違うだけの別表記が混ざり、(source, work_id) キーが分かれて
* 同一作品が二重レコードになるため、取り込み時に統一する。
* 直すのは空白・大文字小文字・接頭辞の形だけで、数字部分には触れない。
*/
function normaliseWorkId(source, workId) {
const id = String(workId == null? "": workId).trim();
if (!id) return id;
switch (source) {
case "dlsite": {
// RJ / VJ 等の2文字接頭辞 + 数字は接頭辞を大文字に統一する
const m = /^([A-Za-z]{2})(\d+)$/.exec(id);
return m? m[1].toUpperCase() + m[2]: id;
}
case "fanza_doujin": {
const m = /^d_(\d+)$/i.exec(id);
return m? "d_" + m[1]: id;
}
case "fanza_books":
// 商品コードは小文字に統一する
return id.toLowerCase();
case "komiflo":
// 作品 ID は数字のみ。数字以外を含む値は、数字だけを抜き出すと
// 別の ID に衝突しうるため加工せず、そのまま返して検証側
// (isValidWorkId) で弾く
return id;
default:
return id;
}
}

function nowIso() {
const d = new Date();
const p = (n) => String(n).padStart(2, "0");
const off = -d.getTimezoneOffset();
const sign = off >= 0? "+": "-";
const a = Math.abs(off);
return (
d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
"T" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) +
sign + p(Math.floor(a / 60)) + p(a % 60)
);
}

/* https 以外は null にし、ユーザー情報とセッション類のクエリパラメータを除去する */
function sanitiseUrl(url) {
if (!url) return null;
const text = String(url).trim();
if (!text || text.length > MAX_URL_FIELD) return null;
let parsed;
try {
parsed = new URL(text);
} catch (e) {
return null;
}
if (parsed.protocol!== "https:" ||!parsed.host) return null;
parsed.username = "";
parsed.password = "";
const kept = [];
for (const [k, v] of parsed.searchParams.entries()) {
if (!SESSION_PARAM_RE.test(k)) kept.push([k, v]);
}
parsed.search = "";
for (const [k, v] of kept) parsed.searchParams.append(k, v);
parsed.hash = "";
return parsed.toString();
}

/*
 * 表紙 URL のホスト許可リスト (監査 F10 / Codex §8)。各ソースの
 * 公式 CDN 以外のホストは表紙として読み込ませない (空にする)。
 * 詳細 URL と違い、表紙はアプリ画面で <img> として表示されるため、
 * 取り込みデータ由来の任意ホスト読み込みを防ぐ。
 */
const COVER_HOSTS = new Set([
"pics.dmm.co.jp",
"ebook-assets.dmm.co.jp",
"doujin-assets.dmm.co.jp",
"img.dlsite.jp",
"t.komiflo.com",
]);

/*
 * DMM 系 CDN の画像 URL には、一覧ページの <img> 用にサイズ指定
 * サフィックス (例: .../d_818978pl-100x75.jpg) が付くことがある。
 * サフィックスを外した URL が詳細ページで使われる原寸の表紙で、
 * サフィックス付きのまま保存するとアプリのグリッドで粗く表示
 * されてしまう (2026-12-07 実地確認: -100x75 を外すと 560px 幅の
 * pl.jpg が返る)。DMM 系ホストのパス末尾にある -{W}x{H} だけを
 * 取り除き、他ホストやサフィックス無しの URL はそのまま返す。
 */
const DMM_COVER_HOSTS = new Set([
"pics.dmm.co.jp",
"ebook-assets.dmm.co.jp",
"doujin-assets.dmm.co.jp",
]);
const COVER_SIZE_SUFFIX_RE = /-\d+x\d+(?=\.[a-z0-9]+$)/i;

function stripCoverSizeSuffix(url) {
if (!url) return url;
let parsed;
try {
parsed = new URL(String(url));
} catch (e) {
return url;
}
if (!DMM_COVER_HOSTS.has(parsed.host)) return url;
if (!COVER_SIZE_SUFFIX_RE.test(parsed.pathname)) return url;
parsed.pathname = parsed.pathname.replace(COVER_SIZE_SUFFIX_RE, "");
return parsed.toString();
}

function sanitiseCoverUrl(url) {
const cleaned = sanitiseUrl(url);
if (!cleaned) return null;
let host = "";
try {
host = new URL(cleaned).host;
} catch (e) {
return null;
}
if (!COVER_HOSTS.has(host)) return null;
return stripCoverSizeSuffix(cleaned);
}

function splitTags(value) {
if (value == null) return [];
if (Array.isArray(value)) {
return value.map((v) => String(v).trim()).filter((v) => v);
}
const text = String(value).trim();
if (!text) return [];
if (text.startsWith("[")) {
try {
const parsed = JSON.parse(text);
if (Array.isArray(parsed)) {
return parsed.map((v) => String(v).trim()).filter((v) => v);
}
} catch (e) {
/* JSON でなければ区切り文字で割る */
}
}
return text.split(/[|;]/).map((t) => t.trim()).filter((t) => t);
}

function parsePageCount(value) {
if (value == null || value === "") return null;
if (typeof value === "number") {
return Number.isFinite(value)? Math.trunc(value): null;
}
const text = String(value).trim();
if (/^[+-]?\d+$/.test(text)) return parseInt(text, 10);
return null;
}

/*
* コレクター出力 / import ペイロードの1行を正規形にする。
* 必須項目 (source, work_id) が無い行は null を返す。
*/
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normaliseRow(raw) {
if (!raw || typeof raw!== "object") return null;
const row = {};
for (const [k, v] of Object.entries(raw)) {
if (k == null) continue;
const rawKey = String(k).trim();
if (DANGEROUS_KEYS.has(rawKey)) continue;
const key = Object.prototype.hasOwnProperty.call(ALIASES, rawKey)
? ALIASES[rawKey]
: rawKey;
row[key] = v;
}
const source = String(row.source || "").trim();
const workId = normaliseWorkId(source, row.work_id);
if (!source ||!workId) return null;
// ソースが既知で、work_id がソース別フォーマットに合う行だけを通す
if (!isValidWorkId(source, workId)) return null;
const out = {
source,
work_id: workId,
title: String(row.title || "").trim(),
creator: String(row.creator || "").trim(),
category: String(row.category || "").trim(),
publisher: String(row.publisher || "").trim(),
label: String(row.label || "").trim(),
purchase_date: String(row.purchase_date || "").trim() || null,
cover_url: sanitiseCoverUrl(row.cover_url),
detail_url: sanitiseUrl(row.detail_url),
series: String(row.series || "").trim() || null,
release_date: String(row.release_date || "").trim() || null,
meta_tags: splitTags(row.meta_tags),
page_count: parsePageCount(row.page_count),
};
if (Object.prototype.hasOwnProperty.call(row, "user_tags")) out.user_tags = splitTags(row.user_tags);
// extra (出版社名・レーベル等のソース固有項目) は文字列の組だけ通す
if (row.extra && typeof row.extra === "object" && !Array.isArray(row.extra)) {
const extra = {};
for (const [k, v] of Object.entries(row.extra)) {
if (DANGEROUS_KEYS.has(String(k))) continue;
if (v != null && v!== "") extra[String(k)] = String(v);
}
if (Object.keys(extra).length) out.extra = extra;
}
for (const optional of ["read_status", "note", "enriched_at"]) {
if (Object.prototype.hasOwnProperty.call(row, optional) && row[optional]!= null && row[optional]!== "") {
out[optional] = String(row[optional]);
}
}
// 取り込み日 (added_at) と初回/最終確認日時は、移行用 export の往復で
// 保持できるよう任意項目として通す (Python 版の import はこれらを
// 使わないが、未知の項目として読み飛ばされるだけで壊れない)
for (const optional of ["added_at", "first_seen_at", "last_seen_at"]) {
if (Object.prototype.hasOwnProperty.call(row, optional) && row[optional]!= null && row[optional]!== "") {
out[optional] = String(row[optional]);
}
}
// フィールド長の上限を超える行は弾く (監査 F7)
const tooLong = (v, n) => typeof v === "string" && v.length > n;
if (
tooLong(out.title, MAX_TEXT_FIELD) ||
tooLong(out.creator, MAX_TEXT_FIELD) ||
tooLong(out.category, MAX_TEXT_FIELD) ||
tooLong(out.publisher, MAX_TEXT_FIELD) ||
tooLong(out.label, MAX_TEXT_FIELD) ||
tooLong(out.series, MAX_TEXT_FIELD) ||
tooLong(out.note, MAX_NOTE_FIELD) ||
out.meta_tags.length > MAX_TAGS ||
(out.user_tags && out.user_tags.length > MAX_TAGS) ||
(out.extra &&
(Object.keys(out.extra).length > MAX_EXTRA_KEYS ||
Object.values(out.extra).some((v) => tooLong(v, MAX_TEXT_FIELD))))
) {
return null;
}
return out;
}

/*
 * 実効日: 購入日があればそれ、無ければ取り込み日 (added_at)。
 * 購入日がサイト上に存在せず全件空になるソースでも、購入日ソートや
 * 詳細収集の対象順序で全件が末尾に沈まないようにするフォールバック。
 * あくまで並び順・収集順専用で、画面の購入日表示 (空のまま) や
 * 購入年フィルタ (purchase_date のみ対象) には使わない。
 */
function effectiveDate(work) {
return work.purchase_date || work.added_at || work.first_seen_at || null;
}

/* ---- CSV ---- */

/*
 * CSV セルのエスケープ。引用符処理に加え、表計算ソフトで数式として
 * 解釈されうる先頭 (= + - @、空白・タブ・改行の後のものも含む) には
 * シングルクォートを前置して無力化する (監査 F5 / Codex §1)。
 */
const FORMULA_LEAD_RE = /^[\s]*[=+\-@]/;

function csvEscape(value) {
let s = value == null? "": String(value);
if (FORMULA_LEAD_RE.test(s)) s = "'" + s;
if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
return s;
}

// RFC 4180 形式の CSV を行オブジェクトの配列にする (DictReader 相当)
function parseCsv(text) {
const src = String(text).replace(/^﻿/, "");
const rows = [];
let field = "";
let record = [];
let inQuotes = false;
let i = 0;
const pushField = () => {
record.push(field);
field = "";
};
const pushRecord = () => {
pushField();
rows.push(record);
record = [];
};
while (i < src.length) {
const ch = src[i];
if (inQuotes) {
if (ch === '"') {
if (src[i + 1] === '"') {
field += '"';
i += 2;
} else {
inQuotes = false;
i += 1;
}
} else {
field += ch;
i += 1;
}
} else if (ch === '"') {
inQuotes = true;
i += 1;
} else if (ch === ",") {
pushField();
i += 1;
} else if (ch === "\r") {
if (src[i + 1] === "\n") i += 1;
pushRecord();
i += 1;
} else if (ch === "\n") {
pushRecord();
i += 1;
} else {
field += ch;
i += 1;
}
}
if (field!== "" || record.length > 0) pushRecord();
// 末尾の空行を取り除く
while (rows.length && rows[rows.length - 1].every((v) => v === "")) rows.pop();
if (rows.length === 0) return [];
const header = rows[0].map((h) => String(h).trim());
const out = [];
for (const rec of rows.slice(1)) {
if (rec.every((v) => v === "")) continue;
const obj = {};
header.forEach((h, idx) => {
obj[h] = idx < rec.length? rec[idx]: "";
});
out.push(obj);
}
return out;
}

function buildCsv(header, records) {
const lines = [header.map(csvEscape).join(",")];
for (const rec of records) lines.push(rec.map(csvEscape).join(","));
return lines.join("\r\n") + "\r\n";
}

/* ---- 絞り込み・並び替え (queries.py の移植) ---- */

const SORT_KEYS = ["purchase_date", "title", "creator", "release_date", "added_date"];
const FILTER_KEYS = [
"q", "source", "category", "creator", "publisher", "label", "year",
"read_status", "user_tag", "meta_tag", "enriched", "shelf",
];
// 複数選択タグ (配列で保持する絞り込みキー)。単一タグの user_tag /
// meta_tag とは別に、タグ画面で選択したタグをすべて持つ作品だけに
// 絞る (AND)。空配列はタグで絞らない。
const FILTER_ARRAY_KEYS = ["user_tags", "meta_tags"];

function emptyFilters() {
const f = {};
for (const k of FILTER_KEYS) f[k] = "";
for (const k of FILTER_ARRAY_KEYS) f[k] = [];
return f;
}

// works: shelf_ids を含む作品オブジェクトの配列を想定する
function filterWorks(works, filters) {
const f = filters || {};
const q = (f.q || "").toLowerCase();
return works.filter((w) => {
if (q) {
const hit =
(w.title || "").toLowerCase().includes(q) ||
(w.creator || "").toLowerCase().includes(q) ||
(w.publisher || "").toLowerCase().includes(q) ||
(w.label || "").toLowerCase().includes(q);
if (!hit) return false;
}
if (f.source && w.source!== f.source) return false;
if (f.category && w.category!== f.category) return false;
if (f.creator && w.creator!== f.creator) return false;
if (f.publisher && w.publisher!== f.publisher) return false;
if (f.label && w.label!== f.label) return false;
if (f.year &&!(w.purchase_date || "").startsWith(f.year)) return false;
if (f.read_status && w.read_status!== f.read_status) return false;
if (f.enriched === "yes" &&!w.enriched_at) return false;
if (f.enriched === "no" && w.enriched_at) return false;
// "failed" は store.listWorks が付ける enrich_failed フラグで判定する
// (試行記録がある = 直近の詳細収集が完了しなかった作品)
if (f.enriched === "failed" &&!w.enrich_failed) return false;
if (f.user_tag &&!(w.user_tags || []).includes(f.user_tag)) return false;
if (f.meta_tag &&!(w.meta_tags || []).includes(f.meta_tag)) return false;
// 複数選択タグは AND: 選択したタグをすべて持つ作品だけが残る
if (Array.isArray(f.user_tags) && f.user_tags.length) {
const have = w.user_tags || [];
if (!f.user_tags.every((t) => have.includes(t))) return false;
}
if (Array.isArray(f.meta_tags) && f.meta_tags.length) {
const have = w.meta_tags || [];
if (!f.meta_tags.every((t) => have.includes(t))) return false;
}
if (f.shelf &&!(w.shelf_ids || []).map(String).includes(String(f.shelf))) return false;
return true;
});
}

function sortValue(work, sort) {
if (sort === "added_date") return work.added_at || work.first_seen_at || null;
if (sort === "purchase_date") return effectiveDate(work);
const v = work[sort];
return v === ""? null: v == null? null: v;
}

function sortWorks(works, sort, direction) {
const key = SORT_KEYS.includes(sort)? sort: "purchase_date";
const dir = direction === "asc"? 1: -1;
return works.slice().sort((a, b) => {
const av = sortValue(a, key);
const bv = sortValue(b, key);
if (av == null && bv!= null) return 1; // 日付なしは常に末尾
if (av!= null && bv == null) return -1;
if (av!= null && bv!= null) {
if (av < bv) return -1 * dir;
if (av > bv) return 1 * dir;
}
return (a.seq || 0) - (b.seq || 0);
});
}

/* ---- 重複検出 ---- */

const NORMALISE_DROP = /[\s　・:：/／\-—―~〜!！?？「」『』()（）\[\]]+/g;

function normaliseKey(title, creator) {
const text = (String(title || "") + "\u0000" + String(creator || ""))
.normalize("NFKC")
.toLowerCase();
return text.replace(NORMALISE_DROP, "");
}

function findDuplicates(works) {
const groups = new Map();
for (const w of works) {
const key = normaliseKey(w.title, w.creator);
if (!key.replace(/\u0000/g, "")) continue;
if (!groups.has(key)) groups.set(key, []);
groups.get(key).push(w);
}
const result = [];
for (const g of groups.values()) {
if (g.length > 1) result.push(g);
}
result.sort((a, b) => {
if (b.length!== a.length) return b.length - a.length;
return a[0].title < b[0].title? -1: a[0].title > b[0].title? 1: 0;
});
return result;
}

/* ---- 集計 ---- */

function taxonomy(works) {
const countBy = (lists) => {
const map = new Map();
for (const tags of lists) {
for (const t of tags) map.set(t, (map.get(t) || 0) + 1);
}
return Array.from(map.entries()).sort((a, b) => {
if (b[1]!== a[1]) return b[1] - a[1];
return a[0] < b[0]? -1: a[0] > b[0]? 1: 0;
});
};
const userTags = countBy(works.map((w) => w.user_tags || []));
const metaTags = countBy(works.map((w) => w.meta_tags || []));
const authorMap = new Map();
for (const w of works) {
if (!w.creator) continue;
if (!authorMap.has(w.creator)) {
authorMap.set(w.creator, { creator: w.creator, count: 0, per_source: {}});
}
const entry = authorMap.get(w.creator);
entry.count += 1;
entry.per_source[w.source] = (entry.per_source[w.source] || 0) + 1;
}
const authors = Array.from(authorMap.values()).sort((a, b) => {
if (b.count!== a.count) return b.count - a.count;
return a.creator < b.creator? -1: a.creator > b.creator? 1: 0;
});
return { user_tags: userTags, meta_tags: metaTags, authors};
}

return {
SOURCES,
SOURCE_LABELS,
READ_STATUSES,
CANONICAL_COLUMNS,
ALIASES,
WORK_ID_PATTERNS,
isValidWorkId,
MAX_ROWS,
MAX_IMPORT_BYTES,
MAX_TEXT_FIELD,
MAX_NOTE_FIELD,
MAX_URL_FIELD,
MAX_TAGS,
MAX_EXTRA_KEYS,
COVER_HOSTS,
sanitiseCoverUrl,
stripCoverSizeSuffix,
workKey,
normaliseWorkId,
nowIso,
sanitiseUrl,
splitTags,
parsePageCount,
normaliseRow,
parseCsv,
buildCsv,
csvEscape,
SORT_KEYS,
FILTER_KEYS,
FILTER_ARRAY_KEYS,
emptyFilters,
effectiveDate,
filterWorks,
sortWorks,
normaliseKey,
findDuplicates,
taxonomy,
};
});
