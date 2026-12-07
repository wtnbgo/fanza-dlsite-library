"use strict";
/*
* extension/lib/dlsite.js の純粋ロジックテスト (Node)。
*
* テキスト由来タイトルの整形 (cleanTitleText) を検証する。
* 末尾に種別ラベルが独立したセグメントとして付いた場合だけ
* 取り除き、それ以外はタイトルを一切変更しないことが契約。
*
* 実行 (リポジトリのルートから):
* node --test tests/extension/test_dlsite.js
*/
const test = require("node:test");
const assert = require("node:assert/strict");

const D = require("../../extension/lib/dlsite.js");

test("cleanTitleText: 空白区切りの末尾種別ラベルを取り除く", () => {
assert.equal(D.cleanTitleText("冒険者街の日常 ゲーム"), "冒険者街の日常");
assert.equal(D.cleanTitleText("放課後ドリル ボイス"), "放課後ドリル");
assert.equal(D.cleanTitleText("総集編 マンガ"), "総集編");
// 改行区切り (textContent 由来) も空白に畳んでから判定する
assert.equal(D.cleanTitleText("総集編\n動画"), "総集編");
});

test("cleanTitleText: 括弧セグメントの末尾種別ラベルを取り除く", () => {
assert.equal(D.cleanTitleText("冒険者街の日常"), "冒険者街の日常");
assert.equal(D.cleanTitleText("冒険者街の日常 [ボイス]"), "冒険者街の日常");
assert.equal(D.cleanTitleText("冒険者街の日常（音楽）"), "冒険者街の日常");
});

test("cleanTitleText: ラベルでないタイトルは変更しない", () => {
// 区切りなく続く語はタイトル本文
assert.equal(D.cleanTitleText("学園ゲーム"), "学園ゲーム");
assert.equal(D.cleanTitleText("マンガみたいな日常"), "マンガみたいな日常");
assert.equal(D.cleanTitleText("私の音楽室"), "私の音楽室");
// 途中の括弧セグメントはタイトル本文
assert.equal(D.cleanTitleText("日常その後"), "日常その後");
// ラベル以外の末尾括弧は保持する
assert.equal(D.cleanTitleText("日常"), "日常");
// ラベル単独だけの文字列はタイトルそのものとして保持する
assert.equal(D.cleanTitleText("ゲーム"), "ゲーム");
assert.equal(D.cleanTitleText(""), "");
// 空・空白のみ
assert.equal(D.cleanTitleText(""), "");
assert.equal(D.cleanTitleText(" "), "");
assert.equal(D.cleanTitleText(null), "");
});
