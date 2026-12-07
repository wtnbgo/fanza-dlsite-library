"use strict";
/*
* 統合蔵書ライブラリ — DLsite 固有の純粋ロジック
*
* コレクター (content/dlsite.js) が Play のライブラリ画面から読む
* タイトルの整形だけを置く (DOM に依存しない純粋関数)。
* stripCreatorSegment は FANZA同人のコレクター (content/doujin.js)
* からも共用する (manifest の同人エントリにもこの lib を載せる)。
* stripDiscountBadgePrefix は同人・ブックスとも共用する
* (manifest のブックスエントリにもこの lib を載せる)。
* ブラウザでは self.__lcDlsite、Node では module.exports として公開する。
*/
(function (root, factory) {
const api = factory();
if (typeof module!== "undefined" && module.exports) {
module.exports = api;
} else {
root.__lcDlsite = api;
}
})(typeof self!== "undefined"? self: this, function () {
/*
* DLsite Play の種別ラベル。テキスト由来のタイトル (リンクの
* title 属性 / リンクテキスト) には、末尾に種別ラベルが独立した
* セグメントとして混入することがある (2026-12-07 実地)。
* また、カードの子要素テキストが区切りなしに連結した文字列では
* [タイトル][サークル名][種別] の順で混入する (同日実地)。
* FANZA同人のカードでは [種別][タイトル][サークル名] の順。
* 区切りなしの混入への対処は pickTitleLeaf (リーフ単位の選定) と
* stripEvidencedSegments (同一カード内で裏付けのある文字列だけを
* 端から落とす) で行う。
*/
const TITLE_TYPE_LABELS = [
"ゲーム",
"マンガ",
"コミック",
"ボイス",
"音楽",
"動画",
"ノベル",
"イラスト",
"CG",
];

function normaliseText(text) {
return String(text || "").replace(/\s+/g, " ").trim();
}

const BRACKET_PAIRS = [
["【", "】"],
["[", "]"],
["（", "）"],
["(", ")"],
];

/*
* テキスト由来タイトルから、そのカード自身のサークル名 (creator) が
* 「独立したセグメント」として混入している場合に、そのセグメントを
* 取り除く純粋関数。除去は先頭・末尾それぞれ最大1セグメントで、
* 対象は次のいずれかで区切られた creator そのもの:
* - 空白区切りのトークン列 (creator 自体が空白を含む場合も含む)
* - スラッシュ区切りのセグメント (前後の空白の有無を問わない)
* - 括弧セグメント (隅付き括弧 / [ ] / 全角括弧 / ( ) で囲んだ形)
* creator がタイトル本文の一部として区切りなく続いている場合は
* 一切変更しない。除去でタイトルが空になる場合 (creator 単独だけの
* 文字列) も変更しない。DLsite / FANZA同人 共用。
*/
function stripCreatorSegment(text, creator) {
let t = normaliseText(text);
const c = normaliseText(creator);
if (!t || !c || t === c) return t;
// 括弧セグメント (先頭)
for (const [open, close] of BRACKET_PAIRS) {
const seg = open + c + close;
if (t.startsWith(seg)) {
const rest = t.slice(seg.length).trim();
if (rest) t = rest;
break;
}
}
// 括弧セグメント (末尾)
if (t !== c) {
for (const [open, close] of BRACKET_PAIRS) {
const seg = open + c + close;
if (t.endsWith(seg)) {
const rest = t.slice(0, t.length - seg.length).trim();
if (rest) t = rest;
break;
}
}
}
// スラッシュ / 空白区切りのセグメント (先頭・末尾)
t = stripCreatorHead(t, c);
t = stripCreatorTail(t, c);
return t;
}

// 先頭の creator セグメント (スラッシュ区切り / 空白区切り) を除く
function stripCreatorHead(t, c) {
if (t.includes("/")) {
const segs = t.split("/").map((s) => s.trim());
if (segs.length >= 2 && segs[0] === c) {
const rest = segs.slice(1).join("/").trim();
if (rest) return rest;
}
}
const cTokens = c.split(" ").length;
const tokens = t.split(" ");
if (tokens.length > cTokens && tokens.slice(0, cTokens).join(" ") === c) {
return tokens.slice(cTokens).join(" ").trim();
}
return t;
}

// 末尾の creator セグメント (スラッシュ区切り / 空白区切り) を除く
function stripCreatorTail(t, c) {
if (t.includes("/")) {
const segs = t.split("/").map((s) => s.trim());
if (segs.length >= 2 && segs[segs.length - 1] === c) {
const rest = segs.slice(0, -1).join("/").trim();
if (rest) return rest;
}
}
const cTokens = c.split(" ").length;
const tokens = t.split(" ");
if (tokens.length > cTokens && tokens.slice(tokens.length - cTokens).join(" ") === c) {
return tokens.slice(0, tokens.length - cTokens).join(" ").trim();
}
return t;
}

/*
* 末尾の種別ラベルセグメントを1つだけ取り除く:
* - 空白区切りの末尾トークンがラベルそのもの
* - 末尾の括弧セグメント ([ラベル] / （ラベル） 等)
* それ以外は一切変更しない (タイトル本文中のジャンル語や、
* 区切りなく続く語は正規のタイトルとして保持する)。
*/
function stripTypeLabel(t) {
if (!t) return "";
const bracket = /[\s]*[【\[（(]([^\[\]（）()]+)[】\]）)]$/.exec(t);
if (
bracket &&
TITLE_TYPE_LABELS.includes(bracket[1].trim()) &&
t.length > bracket[0].length
) {
return t.slice(0, t.length - bracket[0].length).trim();
}
const parts = t.split(" ");
if (parts.length >= 2 && TITLE_TYPE_LABELS.includes(parts[parts.length - 1])) {
parts.pop();
return parts.join(" ").trim();
}
return t;
}

/*
* テキスト由来タイトルの整形。混入しうるのは、そのカード自身の
* サークル名 (creator、第2引数) と末尾の種別ラベルで、どちらも
* 「独立したセグメント」として付いている場合だけ取り除く。
* creator と種別ラベルが両方付いている場合に備え、creator 除去 →
* 種別除去 → creator 除去の順に適用する (「タイトル creator 種別」
* の並びでは種別を先に落とさないと creator が末尾に残るため)。
* それ以外はタイトルを一切変更しない。
*/
function cleanTitleText(text, creator) {
let t = normaliseText(text);
if (!t) return "";
if (creator) {
t = stripCreatorSegment(t, creator);
t = stripTypeLabel(t);
t = stripCreatorSegment(t, creator);
return t;
}
return stripTypeLabel(t);
}

/*
* タイトル先頭の割引バッジを取り除く純粋関数。DMM の商品タイトル
* にはセール時に「【50%OFF】」のような割引バッジが先頭に付くこと
* があり、一覧のタイトル (alt / リンクテキスト) にもそのまま混入
* する (2026-12-07 ユーザー実地報告。同人で確認、ブックスでも
* 同じ形がありうる)。取り除くのは先頭の「【数字+%OFF】」の形
* だけ: 数字は半角・全角、% は % / ％ のどちらでもよい。バッジの
* 後ろの空白はあってもなくてもよい。重なっている場合は繰り返し
* 取り除く。【合本版】【新装版】のような他の括弧書きや、タイトル
* 途中の「50%OFF」表記は一切変更しない。バッジだけの文字列は
* 空にせずそのまま返す。DLsite / FANZA同人 / FANZAブックス共用
* で、最終タイトル (出所を問わない) に適用する。
*/
const DISCOUNT_BADGE_HEAD_RE = /^【\s*[0-9０-９]+\s*[%％]\s*(?:OFF|オフ)\s*】\s*/i;

function stripDiscountBadgePrefix(text) {
let t = normaliseText(text);
if (!t) return "";
for (;;) {
const m = DISCOUNT_BADGE_HEAD_RE.exec(t);
if (!m) return t;
const rest = t.slice(m[0].length).trim();
if (!rest) return t;
t = rest;
}
}

/*
* テキストが種別ラベルそのものか判定する。基本ラベルとの完全一致、
* または基本ラベルを「・」で連結した形 (例「マンガ・CG」) を
* ラベルとみなす。
*/
function isTypeLabelText(text, baseLabels) {
const t = normaliseText(text);
if (!t || !baseLabels || !baseLabels.length) return false;
if (baseLabels.includes(t)) return true;
if (t.includes("・")) {
const parts = t.split("・").map((s) => s.trim()).filter(Boolean);
if (parts.length >= 2 && parts.every((p) => baseLabels.includes(p))) return true;
}
return false;
}

// リーフ列の中から、種別ラベルとして現れているものを重複なく集める
function collectTypeLeaves(leafTexts, baseLabels) {
const out = [];
for (const raw of leafTexts || []) {
const t = normaliseText(raw);
if (t && isTypeLabelText(t, baseLabels) && !out.includes(t)) out.push(t);
}
return out;
}

const DATE_LEAF_RES = [
/^\d{4}[\/-]\d{1,2}[\/-]\d{1,2}/,
/^\d{4}年\d{1,2}月\d{1,2}日/,
/^\d{1,2}\/\d{1,2}$/,
/^\d+\s*(日前|時間前|分前)$/,
];
const DISCOUNT_LEAF_RE = /^[\d,]+\s*%\s*(OFF|off|オフ)?$/;
const PRICE_LEAF_RES = [/^[¥￥][\d,]+$/, /^[\d,]+\s*円$/, /^[\d,]+\s*(pt|ポイント)$/];
// UI ボタン等の文言 (単独リーフではタイトルになりえないもの)
const UI_LEAF_TEXTS = ["ダウンロード", "今すぐ読む", "詳細を見る", "お気に入り"];

// タイトルではありえないリーフ (日付・割引・価格・数字のみ・UI 文言)
function isNonTitleLeaf(t) {
if (!t) return true;
if (DATE_LEAF_RES.some((re) => re.test(t))) return true;
if (DISCOUNT_LEAF_RE.test(t)) return true;
if (/%/.test(t) && /(OFF|オフ)/i.test(t) && t.length <= 16) return true;
if (PRICE_LEAF_RES.some((re) => re.test(t))) return true;
if (/^[0-9０-９\s.,%％]+$/.test(t)) return true;
if (UI_LEAF_TEXTS.includes(t)) return true;
return false;
}

/*
* カード内のリーフテキスト列 (文書順) からタイトルを選ぶ純粋関数。
* 除外するのは: そのカード自身のサークル名と完全一致するリーフ、
* 種別ラベルそのもののリーフ (options.typeLabels に渡された集合)、
* 日付らしいリーフ、割引・価格バッジ、UI 文言。残った中で最も長い
* リーフをタイトルとする (同点は文書順で先のもの)。
* 区切りなし連結で混入する構造 ([種別][タイトル][サークル名] 等)
* でも、混入要素はそれぞれ独立したリーフなのでこの選定で外れる。
*/
function pickTitleLeaf(leafTexts, options) {
const opts = options || {};
const creator = normaliseText(opts.creator || "");
const typeSet = new Set((opts.typeLabels || []).map((s) => normaliseText(s)));
let best = "";
for (const raw of leafTexts || []) {
const t = normaliseText(raw);
if (!t) continue;
if (creator && t === creator) continue;
if (typeSet.has(t)) continue;
if (isNonTitleLeaf(t)) continue;
if (t.length > best.length) best = t;
}
return best;
}

// creator を端から落とす際の安全弁: 残りが助詞等で始まる/終わる場合は
// タイトル本文の一部 (例「サンプル堂の日常」「僕のサンプル堂」)
// とみなして落とさない。末尾側に「と」は含めない (「…ひと」のような
// 語尾を誤って守らないため)
const HEAD_STRIP_BLOCK_RE = /^[のにがはをへとやんっ、。！？!?「｢]/;
const TAIL_STRIP_BLOCK_RE = /[のにがはをへも]$/;

function stripHeadRaw(t, strs, blockRe) {
for (const s of strs) {
if (s && t.length > s.length && t.startsWith(s)) {
const rest = t.slice(s.length).trim();
if (!rest) continue;
if (blockRe && blockRe.test(rest)) continue;
return rest;
}
}
return t;
}

function stripTailRaw(t, strs, blockRe) {
for (const s of strs) {
if (s && t.length > s.length && t.endsWith(s)) {
const rest = t.slice(0, t.length - s.length).trim();
if (!rest) continue;
if (blockRe && blockRe.test(rest)) continue;
return rest;
}
}
return t;
}

/*
* 区切りなし連結テキスト用の整形。落とすのは、そのカード内で
* 独立した要素として実在することが裏付けられた文字列だけ:
* - options.creator: サークル名専用要素から取れたサークル名
*   (先頭・末尾のどちらからでも落とす。ただし残りが助詞等で
*   始まる/終わる場合はタイトル本文とみなして落とさない)
* - options.headLabels / options.tailLabels: 独立リーフとして
*   実在した種別ラベル (位置はソース側の構造で指定する:
*   FANZA同人は先頭、DLsite は末尾)
* 裏付けのない文字列は一切落とさない (チップの無いカードで
* タイトルが「ゲーム」で終わっていても保持する)。
* ラベルを落とすと creator が端に現れる場合があるため、
* 変化がなくなるまで数回繰り返す。
*/
function stripEvidencedSegments(text, options) {
const opts = options || {};
let t = normaliseText(text);
if (!t) return "";
const creator = normaliseText(opts.creator || "");
const byLenDesc = (arr) =>
(arr || []).map((s) => normaliseText(s)).filter(Boolean).sort((a, b) => b.length - a.length);
const headLabels = byLenDesc(opts.headLabels);
const tailLabels = byLenDesc(opts.tailLabels);
for (let pass = 0; pass < 4; pass++) {
const before = t;
t = stripHeadRaw(t, headLabels, null);
t = stripTailRaw(t, tailLabels, null);
if (creator) {
t = stripHeadRaw(t, [creator], HEAD_STRIP_BLOCK_RE);
t = stripTailRaw(t, [creator], TAIL_STRIP_BLOCK_RE);
}
if (t === before) break;
}
return t;
}

return {
TITLE_TYPE_LABELS,
cleanTitleText,
stripDiscountBadgePrefix,
stripCreatorSegment,
isTypeLabelText,
collectTypeLeaves,
pickTitleLeaf,
stripEvidencedSegments,
};
});
