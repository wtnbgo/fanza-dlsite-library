"use strict";
/*
* extension/lib/dlsite.js の純粋ロジックテスト (Node)。
*
* テキスト由来タイトルの整形 (cleanTitleText) を検証する。
* 末尾に種別ラベルが独立したセグメントとして付いた場合だけ
* 取り除き、それ以外はタイトルを一切変更しないことが契約。
* あわせて、区切りなし連結への対処 (pickTitleLeaf /
* stripEvidencedSegments) も検証する。どちらも 2026-12-07 に
* 実地で確認された混入例 (同人: [種別][タイトル][サークル名]、
* DLsite: [タイトル][サークル名][種別]) が契約の中心。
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

test("cleanTitleText: 先頭のサークル名セグメントを取り除く", () => {
  assert.equal(
    D.cleanTitleText("かみか堂 セックススマートフォン", "かみか堂"),
    "セックススマートフォン"
  );
  // サークル名自体が空白を含む場合もトークン列として判定する
  assert.equal(
    D.cleanTitleText("Circle Name 作品タイトル", "Circle Name"),
    "作品タイトル"
  );
  // スラッシュ区切り (前後の空白なし)
  assert.equal(D.cleanTitleText("かみか堂/作品タイトル", "かみか堂"), "作品タイトル");
  // 括弧セグメント
  assert.equal(D.cleanTitleText("[かみか堂] 作品タイトル", "かみか堂"), "作品タイトル");
  assert.equal(
    D.cleanTitleText("【かみか堂】作品タイトル", "かみか堂"),
    "作品タイトル"
  );
});

test("cleanTitleText: 末尾のサークル名セグメントを取り除く", () => {
  assert.equal(
    D.cleanTitleText("セックススマートフォン かみか堂", "かみか堂"),
    "セックススマートフォン"
  );
  assert.equal(D.cleanTitleText("作品タイトル/かみか堂", "かみか堂"), "作品タイトル");
  assert.equal(D.cleanTitleText("作品タイトル （かみか堂）", "かみか堂"), "作品タイトル");
});

test("cleanTitleText: サークル名と種別ラベルが両方付いた場合も取り除く", () => {
  // 先頭サークル名 + 末尾種別
  assert.equal(
    D.cleanTitleText("かみか堂 セックススマートフォン ゲーム", "かみか堂"),
    "セックススマートフォン"
  );
  // 末尾に サークル名 → 種別 の順で並んだ場合も両方落とす
  assert.equal(
    D.cleanTitleText("セックススマートフォン かみか堂 ゲーム", "かみか堂"),
    "セックススマートフォン"
  );
  // 種別が括弧セグメントの場合
  assert.equal(
    D.cleanTitleText("かみか堂 セックススマートフォン [ゲーム]", "かみか堂"),
    "セックススマートフォン"
  );
});

test("cleanTitleText: 区切りなく続くサークル名はタイトル本文として保持する", () => {
  // creator がタイトルの一部として地続きになっている場合は変更しない
  assert.equal(D.cleanTitleText("ひやしまくらんち", "ひやしまくら"), "ひやしまくらんち");
  assert.equal(
    D.cleanTitleText("かみか堂の日常", "かみか堂"),
    "かみか堂の日常"
  );
  // creator 単独だけの文字列はタイトルそのものとして保持する
  assert.equal(D.cleanTitleText("かみか堂", "かみか堂"), "かみか堂");
  // creator が空なら種別ラベルの整形だけが効く (従来動作)
  assert.equal(D.cleanTitleText("作品タイトル ゲーム", ""), "作品タイトル");
  assert.equal(D.cleanTitleText("作品タイトル ゲーム", null), "作品タイトル");
});

test("stripCreatorSegment: 同人向けにもそのまま使える (種別ラベルは落とさない)", () => {
  assert.equal(
    D.stripCreatorSegment("ひやしまくら どうやら僕は", "ひやしまくら"),
    "どうやら僕は"
  );
  assert.equal(
    D.stripCreatorSegment("どうやら僕は ひやしまくら", "ひやしまくら"),
    "どうやら僕は"
  );
  // 種別らしい語が末尾にあっても、creator でなければ落とさない
  assert.equal(
    D.stripCreatorSegment("どうやら僕は コミック", "ひやしまくら"),
    "どうやら僕は コミック"
  );
});

test("pickTitleLeaf: 同人の実例 ([種別][タイトル][サークル名] が別リーフ)", () => {
  const leaves = [
    "コミック",
    "どうやら僕は「性欲があることが異常すぎて死ぬほど心配される世界線」にやってきたらしい",
    "ひやしまくら",
  ];
  assert.equal(
    D.pickTitleLeaf(leaves, {
      creator: "ひやしまくら",
      typeLabels: ["コミック", "ゲーム", "動画", "ボイス", "CG"],
    }),
    "どうやら僕は「性欲があることが異常すぎて死ぬほど心配される世界線」にやってきたらしい"
  );
});

test("pickTitleLeaf: DLsite の実例 ([タイトル][サークル名][マンガ・CG] が別リーフ)", () => {
  const leaves = ["小野塚先輩はわるいひと", "駄菓子屋", "マンガ・CG"];
  // 種別リーフは基本ラベルの「・」連結も含めて収集する
  assert.deepEqual(D.collectTypeLeaves(leaves, D.TITLE_TYPE_LABELS), ["マンガ・CG"]);
  assert.equal(
    D.pickTitleLeaf(leaves, {
      creator: "駄菓子屋",
      typeLabels: D.collectTypeLeaves(leaves, D.TITLE_TYPE_LABELS),
    }),
    "小野塚先輩はわるいひと"
  );
});

test("pickTitleLeaf: 日付・割引・価格リーフは長くても選ばない", () => {
  const leaves = ["2025/12/01", "50%OFF", "¥1,980", "日常ものがたり", "かみか堂"];
  assert.equal(
    D.pickTitleLeaf(leaves, { creator: "かみか堂", typeLabels: [] }),
    "日常ものがたり"
  );
  // 候補がチップしかなければ空を返す (フォールバック側に委ねる)
  assert.equal(
    D.pickTitleLeaf(["2025年12月1日", "ダウンロード"], { creator: "", typeLabels: [] }),
    ""
  );
  assert.equal(D.pickTitleLeaf([], { creator: "", typeLabels: [] }), "");
});

test("stripEvidencedSegments: 同人の実例 (区切りなし [種別][タイトル][サークル名])", () => {
  assert.equal(
    D.stripEvidencedSegments(
      "コミックどうやら僕は「性欲があることが異常すぎて死ぬほど心配される世界線」にやってきたらしいひやしまくら",
      { creator: "ひやしまくら", headLabels: ["コミック"] }
    ),
    "どうやら僕は「性欲があることが異常すぎて死ぬほど心配される世界線」にやってきたらしい"
  );
});

test("stripEvidencedSegments: DLsite の実例 (区切りなし [タイトル][サークル名][種別])", () => {
  assert.equal(
    D.stripEvidencedSegments("小野塚先輩はわるいひと駄菓子屋マンガ・CG", {
      creator: "駄菓子屋",
      tailLabels: ["マンガ・CG"],
    }),
    "小野塚先輩はわるいひと"
  );
});

test("stripEvidencedSegments: 裏付けのない文字列は落とさない", () => {
  // 種別チップがカードに無い場合、タイトル末尾の「ゲーム」は保持する
  assert.equal(
    D.stripEvidencedSegments("放課後ゲーム", { creator: "", tailLabels: [] }),
    "放課後ゲーム"
  );
  assert.equal(
    D.stripEvidencedSegments("学園ゲーム", { creator: "駄菓子屋", tailLabels: [] }),
    "学園ゲーム"
  );
  // サークル名がタイトル本文の一部として続く場合は保持する
  assert.equal(
    D.stripEvidencedSegments("ひやしまくらの日常", { creator: "ひやしまくら" }),
    "ひやしまくらの日常"
  );
  assert.equal(
    D.stripEvidencedSegments("僕のひやしまくら", { creator: "ひやしまくら" }),
    "僕のひやしまくら"
  );
  assert.equal(
    D.stripEvidencedSegments("ひやしまくらんち", { creator: "ひやしまくら" }),
    "ひやしまくらんち"
  );
  // サークル名がタイトル中央にあるだけなら触らない
  assert.equal(
    D.stripEvidencedSegments("日常ひやしまくら物語", { creator: "ひやしまくら" }),
    "日常ひやしまくら物語"
  );
  // ラベル単独・creator 単独だけの文字列はそのまま返す
  assert.equal(
    D.stripEvidencedSegments("コミック", { creator: "", headLabels: ["コミック"] }),
    "コミック"
  );
  assert.equal(
    D.stripEvidencedSegments("ひやしまくら", { creator: "ひやしまくら" }),
    "ひやしまくら"
  );
  assert.equal(D.stripEvidencedSegments("", { creator: "x" }), "");
  assert.equal(D.stripEvidencedSegments(null, { creator: "x" }), "");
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
