"use strict";
/*
 * テスト用インメモリ backend (lib/store.js の backend 契約の実装)。
 * IndexedDB の代わりに Map で保持し、自動採番ストアは連番を振る。
 * 値は structuredClone で複製し、参照共有による事故を防ぐ。
 */
const AUTO_STORES = new Set(["shelves", "sync_runs"]);

function keyOf(storeName, value) {
  switch (storeName) {
    case "works":
      return value.key;
    case "shelves":
    case "sync_runs":
      return value.id;
    case "shelf_works":
      return JSON.stringify([value.shelf_id, value.work_key]);
    case "enrich_attempts":
      return value.work_key;
    default:
      throw new Error("unknown store: " + storeName);
  }
}

function normaliseKey(storeName, key) {
  if (storeName === "shelf_works" && Array.isArray(key)) {
    return JSON.stringify(key);
  }
  return key;
}

function createMemoryBackend() {
  const stores = new Map();
  const counters = new Map();

  function table(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  }

  return {
    async get(storeName, key) {
      const v = table(storeName).get(normaliseKey(storeName, key));
      return v === undefined ? null : structuredClone(v);
    },
    async getAll(storeName) {
      return Array.from(table(storeName).values()).map((v) => structuredClone(v));
    },
    async put(storeName, value) {
      const v = structuredClone(value);
      if (AUTO_STORES.has(storeName) && (v.id == null || v.id === 0)) {
        const next = (counters.get(storeName) || 0) + 1;
        counters.set(storeName, next);
        v.id = next;
      }
      const key = keyOf(storeName, v);
      table(storeName).set(key, v);
      return key;
    },
    async delete(storeName, key) {
      table(storeName).delete(normaliseKey(storeName, key));
    },
  };
}

module.exports = { createMemoryBackend };
