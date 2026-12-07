"use strict";
/*
* 統合蔵書ライブラリ — DLsite 固有の純粋ロジック
*
* コレクター (content/dlsite.js) が Play のライブラリ画面から読む
* タイトルの整形だけを置く (DOM に依存しない純粋関数)。
* stripCreatorSegment は FANZA同人のコレクター (content/doujin.js)
* からも共用する (manifest の同人エントリにもこの lib を載せる)。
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

return { TITLE_TYPE_LABELS, cleanTitleText, stripCreatorSegment};
});
