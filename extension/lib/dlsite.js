"use strict";
/*
* 統合蔵書ライブラリ — DLsite 固有の純粋ロジック
*
* コレクター (content/dlsite.js) が Play のライブラリ画面から読む
* タイトルの整形だけを置く (DOM に依存しない純粋関数)。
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

/*
* テキスト由来タイトルの整形。末尾に種別ラベルが「独立した
* セグメント」として付いている場合だけ取り除く:
* - 空白区切りの末尾トークンがラベルそのもの
* - 末尾の / [ラベル] / （ラベル） セグメント
* それ以外は一切変更しない (タイトル本文中のジャンル語や、
* 区切りなく続く語は正規のタイトルとして保持する)。除去は
* 1セグメントだけに留める。
*/
function cleanTitleText(text) {
let t = String(text || "").replace(/\s+/g, " ").trim();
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

return { TITLE_TYPE_LABELS, cleanTitleText};
});
