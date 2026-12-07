"use strict";
/*
 * 統合蔵書ライブラリ — IndexedDB バックエンド
 *
 * lib/store.js が要求する backend 契約 (get/getAll/put/delete) の
 * IndexedDB 実装。データベースは拡張機能のオリジン (chrome-extension://…)
 * に属し、アプリページ・サービスワーカー・ポップアップで共有される。
 * データの実体は Chrome プロファイル内に保存される。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcIdbBackend = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  const DB_NAME = "lc-library";
  const DB_VERSION = 1;
  const STORES = {
    works: { keyPath: "key" },
    shelves: { keyPath: "id", autoIncrement: true },
    shelf_works: { keyPath: ["shelf_id", "work_key"] },
    sync_runs: { keyPath: "id", autoIncrement: true },
    enrich_attempts: { keyPath: "work_key" },
  };

  function createIdbBackend(indexedDBImpl) {
    const idb = indexedDBImpl || (typeof indexedDB !== "undefined" ? indexedDB : null);
    if (!idb) throw new Error("IndexedDB が使えません");
    let dbPromise = null;

    function open() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve, reject) => {
        const req = idb.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const [name, def] of Object.entries(STORES)) {
            if (!db.objectStoreNames.contains(name)) {
              db.createObjectStore(name, def);
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return dbPromise;
    }

    function request(storeName, mode, run) {
      return open().then(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, mode);
            const store = tx.objectStore(storeName);
            let req;
            try {
              req = run(store);
            } catch (e) {
              reject(e);
              return;
            }
            if (req) {
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            } else {
              tx.oncomplete = () => resolve(undefined);
              tx.onerror = () => reject(tx.error);
            }
          })
      );
    }

    return {
      get(storeName, key) {
        return request(storeName, "readonly", (s) => s.get(key)).then((v) =>
          v === undefined ? null : v
        );
      },
      getAll(storeName) {
        return request(storeName, "readonly", (s) => s.getAll());
      },
      put(storeName, value) {
        return request(storeName, "readwrite", (s) => s.put(value));
      },
      delete(storeName, key) {
        return request(storeName, "readwrite", (s) => s.delete(key));
      },
    };
  }

  return { createIdbBackend, DB_NAME, STORES };
});
