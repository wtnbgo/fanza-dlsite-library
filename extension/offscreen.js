"use strict";
/*
 * 統合蔵書ライブラリ — オフスクリーンドキュメント
 *
 * サービスワーカーには DOM が無いため、公開詳細ページの HTML 解析は
 * このドキュメントが担う。解析そのものは lib/parse.js の純粋関数
 * (文字列処理のみ) で行い、結果だけをサービスワーカーへ返す。
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== "LC_PARSE_REQUEST") return;
  try {
    const result = self.__lcParse.parseBySource(msg.source, msg.html);
    sendResponse({ ok: true, result });
  } catch (e) {
    sendResponse({
      ok: false,
      errorName: (e && e.name) || "FetchError",
      message: String((e && e.message) || e),
    });
  }
});
