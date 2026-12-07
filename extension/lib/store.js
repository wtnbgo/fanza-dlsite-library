"use strict";
/*
 * 統合蔵書ライブラリ — データ層 (ストレージ上の蔵書ストア)
 *
 * Python スタンドアロン版 (app/db.py + importer.py + queries.py +
 * enrich_worker.py のデータ操作) の振る舞いを IndexedDB 上に移植したもの。
 * 実際のストレージは backend オブジェクト越しに触る:
 *   backend.get(store, key) / getAll(store) / put(store, value) / delete(store, key)
 * ブラウザでは lib/idb_backend.js、テストではインメモリ実装を使う。
 *
 * ストア構成:
 *   works          key = source + "\u0000" + work_id。作品レコード全体を保持
 *   shelves        id 自動採番 {id, name, description, kind, query, layout,
 *                  books_per_row, created_at}。kind は "manual" (選んだ
 *                  作品を保持する通常本棚) / "search" (検索条件そのものを
 *                  保持し、所属が常にライブに決まる検索本棚)。query は
 *                  検索本棚だけが持つ {filters, sort, direction} で、
 *                  通常本棚は null。layout は "auto" / "manual" (本棚風
 *                  表示の並び方)。books_per_row は本棚表示の1段の冊数で、
 *                  0 は「自動 (幅で決める)」。どちらも表示設定なので
 *                  両種別の本棚が持つ。旧レコード (kind 等が無い) は
 *                  読み出し時に通常本棚として補完する
 *   shelf_works    key = [shelf_id, work_key] {shelf_id, work_key, position}
 *                  通常本棚だけが持ち、検索本棚には決して作らない
 *   sync_runs      id 自動採番 {id, kind, source, note, added, updated, created_at}
 *   enrich_attempts key = work_key
 *     {work_key, attempts, last_attempt_at, gave_up, last_reason}
 *     詳細収集が完了しなかった作品だけが残る (成功で削除)。
 *     last_reason は直近の失敗理由 (旧レコードには無い場合がある)
 *
 * 作品レコードの項目は Python 版 works テーブル + user_tags / meta_tags の
 * 配列を内包した形。加えて added_at (取り込み日) を保持する:
 * 初回 import 日時で、再 import では上書きしない。購入日が無い作品の
 * 並び順・収集順のフォールバック (model.effectiveDate) に使う。
 */
(function (root, factory) {
  const model =
    typeof module !== "undefined" && module.exports
      ? require("./model.js")
      : root.__lcModel;
  const komiflo =
    typeof module !== "undefined" && module.exports
      ? require("./komiflo.js")
      : root.__lcKomiflo;
  const enrichDep =
    typeof module !== "undefined" && module.exports
      ? require("./enrich.js")
      : root.__lcEnrich;
  const api = factory(model, komiflo, enrichDep);
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.__lcStore = api;
  }
})(typeof self !== "undefined" ? self : this, function (model, komiflo, enrichDep) {
  const MAX_ATTEMPTS = 5;
  const EXPORT_FORMAT = "fanza-dlsite-library/1";
  // 適用系ペイロードの件数上限 (監査 F7)
  const MAX_ENRICH_ENTRIES = 5000;
  const MAX_RECEIPT_PAIRS = 10000;

  function dedupe(list) {
    return Array.from(new Set(list || []));
  }

  // 再取り込みで既存値を空欄で消さないための判定 (空白のみも空とみなす)
  function nonEmptyString(v) {
    return typeof v === "string" && v.trim() !== "";
  }

  function tagListFrom(value) {
    if (Array.isArray(value)) {
      return dedupe(value.map((v) => String(v).trim()).filter((v) => v));
    }
    if (value == null) return [];
    return dedupe(
      String(value).split(",").map((v) => v.trim()).filter((v) => v)
    );
  }

  /*
   * 既存レコードへ取り込み行の目録項目をマージする (再 import の更新と、
   * Komiflo の work_id 移行で共用する意味論)。
   * 目録項目だけを更新し、既読状態・メモ・user_tags・本棚所属・
   * added_at・first_seen_at・enriched_at は既存レコードのものを保持する。
   * 文字列の目録項目は、コレクター側で空欄になった再取り込みで既存値を
   * 消さないよう、空でない値が来た時だけ上書きする (ブックスは著者が
   * 空欄で収集されるため、無条件上書きだと蓄積済みの著者が全件消えて
   * しまう)。購入日も、詳細収集で埋まった既存値を目録の再取り込み
   * (空欄) で消さないよう、値がある時だけ上書きする。
   */
  function mergeRowIntoExisting(existing, row, now) {
    const rec = { ...existing };
    if (nonEmptyString(row.title)) rec.title = row.title;
    if (nonEmptyString(row.creator)) rec.creator = row.creator;
    if (nonEmptyString(row.category)) rec.category = row.category;
    if (nonEmptyString(row.publisher)) rec.publisher = row.publisher;
    if (nonEmptyString(row.label)) rec.label = row.label;
    if (row.purchase_date != null) rec.purchase_date = row.purchase_date;
    if (nonEmptyString(row.cover_url)) rec.cover_url = row.cover_url;
    if (nonEmptyString(row.detail_url)) rec.detail_url = row.detail_url;
    if (row.series != null) rec.series = row.series;
    if (row.release_date != null) rec.release_date = row.release_date;
    if (row.page_count != null) rec.page_count = row.page_count;
    if (row.extra) rec.extra = { ...(rec.extra || {}), ...row.extra };
    rec.last_seen_at = now;
    if (row.meta_tags.length) rec.meta_tags = dedupe(row.meta_tags);
    return rec;
  }

  function createStore(backend) {
    let seqCounter = null;

    async function nextSeq() {
      if (seqCounter === null) {
        const all = await backend.getAll("works");
        seqCounter = all.reduce((m, w) => Math.max(m, w.seq || 0), 0);
      }
      seqCounter += 1;
      return seqCounter;
    }

    async function allWorks() {
      return backend.getAll("works");
    }

    async function shelfMembership() {
      const rows = await backend.getAll("shelf_works");
      const map = new Map();
      for (const r of rows) {
        if (!map.has(r.work_key)) map.set(r.work_key, []);
        map.get(r.work_key).push(r.shelf_id);
      }
      return map;
    }

    function withShelfIds(work, membership) {
      if (!work) return null;
      return { ...work, shelf_ids: membership.get(work.key) || [] };
    }

    async function getWork(key) {
      const work = await backend.get("works", key);
      if (!work) return null;
      return withShelfIds(work, await shelfMembership());
    }

    async function getWorkBySourceId(source, workId) {
      return getWork(model.workKey(source, model.normaliseWorkId(source, workId)));
    }

    /* ---- 同期履歴 ---- */

    async function recordSyncRun(kind, opts = {}) {
      await backend.put("sync_runs", {
        kind,
        source: opts.source != null ? opts.source : null,
        note: opts.note || "",
        added: opts.added || 0,
        updated: opts.updated || 0,
        created_at: model.nowIso(),
      });
    }

    async function listSyncRuns(limit = 30) {
      const runs = await backend.getAll("sync_runs");
      runs.sort((a, b) => (b.id || 0) - (a.id || 0));
      return runs.slice(0, limit);
    }

    /* ---- import / export ---- */

    /*
     * Komiflo の work_id 移行 (ID 体系の取り違えの修復)。
     * 旧コレクターはビューア ID (komiflo.com/comics/{id}) を work_id に
     * 使っていたため、既存行の ID と detail_url が別作品を指している。
     * 正しいストア作品 ID の行を取り込むとき、同タイトルの旧行が
     * ちょうど1件だけあれば、その行の保持データ (既読状態・メモ・
     * user_tags・本棚所属・added_at・購入日・拡張メタ) を新しい ID の
     * レコードへ引き継ぎ、旧行を削除する。一連の書き込みは
     * トランザクション内で行い、途中失敗で二重に残らないようにする。
     * 戻り値: 移行できたら true (旧行が既に消えていたら false)。
     */
    async function migrateKomifloWorkId(oldRow, row, key, now) {
      const apply = async (tx) => {
        const old = await tx.get("works", oldRow.key);
        if (!old) return false;
        const rec = mergeRowIntoExisting(old, row, now);
        rec.key = key;
        rec.work_id = row.work_id;
        // detail_url はペイロードの値がマージで優先される。ペイロードが
        // 空で旧行の誤った URL が残る場合は、正しい ID から組み立て直す
        if (!nonEmptyString(row.detail_url)) {
          const rebuilt = komiflo ? komiflo.detailUrlFor(row.work_id) : null;
          if (rebuilt) rec.detail_url = rebuilt;
        }
        // added_at / first_seen_at は古い方を残す
        if (row.added_at && (!rec.added_at || row.added_at < rec.added_at)) {
          rec.added_at = row.added_at;
        }
        if (
          row.first_seen_at &&
          (!rec.first_seen_at || row.first_seen_at < rec.first_seen_at)
        ) {
          rec.first_seen_at = row.first_seen_at;
        }
        await tx.put("works", rec);
        // 本棚所属を旧キーから新キーへ移す (既にある本棚では重複させない)
        const shelfRows = await tx.getAll("shelf_works");
        for (const r of shelfRows) {
          if (r.work_key !== oldRow.key) continue;
          await tx.delete("shelf_works", [r.shelf_id, oldRow.key]);
          const dup = await tx.get("shelf_works", [r.shelf_id, key]);
          if (!dup) {
            await tx.put("shelf_works", {
              shelf_id: r.shelf_id,
              work_key: key,
              position: r.position || 0,
            });
          }
        }
        await tx.delete("enrich_attempts", oldRow.key);
        await tx.delete("works", oldRow.key);
        return true;
      };
      if (typeof backend.transact === "function") {
        return backend.transact(
          ["works", "shelf_works", "enrich_attempts"],
          apply
        );
      }
      return apply(backend);
    }

    async function importRows(rawRows, opts = {}) {
      const note = opts.note || "";
      const kind = opts.kind || "import";
      if (!Array.isArray(rawRows)) {
        throw new Error("取り込みデータが配列ではありません");
      }
      if (rawRows.length > model.MAX_ROWS) {
        throw new Error(
          "取り込み件数が上限 (" + model.MAX_ROWS + "件) を超えています"
        );
      }
      /*
       * 書き込み前に全行を正規化・検証する (監査 F7 / Codex §6)。
       * 検証で落ちる行は skipped として数え、ペイロード自体が上限を
       * 超える場合は例外にして、途中まで書かれる部分書き込みを防ぐ。
       */
      const rows = [];
      let skipped = 0;
      for (const raw of rawRows) {
        const row = model.normaliseRow(raw);
        if (!row) {
          skipped += 1;
          continue;
        }
        rows.push(row);
      }
      let added = 0;
      let updated = 0;
      const now = model.nowIso();
      const sources = new Set();
      /*
       * Komiflo の work_id 移行の候補は、取り込み開始時点の komiflo
       * 作品のスナップショットから探す。取り込み途中で作られた行まで
       * 候補に含めると、同じバッチの中で移行が往復しかねないため、
       * 開始時点の状態だけを見る。
       */
      let komifloSnapshot = null;
      if (rows.some((r) => r.source === "komiflo")) {
        komifloSnapshot = (await backend.getAll("works")).filter(
          (w) => w.source === "komiflo"
        );
      }
      const migratedFrom = new Set();
      for (const row of rows) {
        sources.add(row.source);
        const key = model.workKey(row.source, row.work_id);
        const existing = await backend.get("works", key);
        if (!existing) {
          /*
           * Komiflo の ID 移行: この ID の行が無く、同タイトルで ID の
           * 違う既存行がちょうど1件だけある場合は、別作品ではなく
           * ID 体系の取り違えとみなし、その行を新しい ID へ移行する
           * (候補が0件・複数件なら通常の新規追加にする)。
           */
          let migrated = false;
          if (
            row.source === "komiflo" &&
            komifloSnapshot &&
            nonEmptyString(row.title)
          ) {
            const candidates = komifloSnapshot.filter(
              (w) =>
                w.work_id !== row.work_id &&
                !migratedFrom.has(w.key) &&
                String(w.title || "").trim() === row.title
            );
            if (candidates.length === 1) {
              migrated = await migrateKomifloWorkId(
                candidates[0],
                row,
                key,
                now
              );
              if (migrated) migratedFrom.add(candidates[0].key);
            }
          }
          if (migrated) {
            updated += 1;
            continue;
          }
          const rec = {
            key,
            seq: await nextSeq(),
            source: row.source,
            work_id: row.work_id,
            title: row.title,
            creator: row.creator,
            category: row.category,
            publisher: row.publisher || "",
            label: row.label || "",
            purchase_date: row.purchase_date,
            cover_url: row.cover_url,
            detail_url: row.detail_url,
            series: row.series,
            release_date: row.release_date,
            page_count: row.page_count,
            extra: row.extra ? { ...row.extra } : {},
            enriched_at: row.enriched_at != null ? row.enriched_at : null,
            read_status: row.read_status !== undefined ? row.read_status : "未読",
            note: row.note !== undefined ? row.note : "",
            user_tags: "user_tags" in row ? dedupe(row.user_tags) : [],
            meta_tags: dedupe(row.meta_tags),
            added_at: row.added_at || row.first_seen_at || now,
            first_seen_at: row.first_seen_at || now,
            last_seen_at: row.last_seen_at || now,
          };
          await backend.put("works", rec);
          added += 1;
        } else {
          await backend.put(
            "works",
            mergeRowIntoExisting(existing, row, now)
          );
          updated += 1;
        }
      }
      await recordSyncRun(kind, {
        source: sources.size ? Array.from(sources).sort().join(",") : null,
        note,
        added,
        updated,
      });
      return { added, updated, skipped };
    }

    /*
     * 既存レコードの表紙 URL を現在の sanitiseCoverUrl で正規化し直す
     * 一回きりの修復パス。DMM 系 CDN のサイズサフィックス付き URL
     * (一覧ページの小さいサムネイル) が保存されたままの行を、原寸の
     * 表紙 URL に書き換える。冪等: 変更がある行だけを put し、表紙
     * 以外の項目には触らない。正規化で null になる (許可リスト外に
     * なった等) 場合は既存値を消さずそのまま残す。
     * 戻り値: { scanned, updated }
     */
    async function upgradeCoverUrls() {
      const works = await allWorks();
      let updated = 0;
      for (const w of works) {
        if (!w.cover_url) continue;
        const next = model.sanitiseCoverUrl(w.cover_url);
        if (next && next !== w.cover_url) {
          await backend.put("works", { ...w, cover_url: next });
          updated += 1;
        }
      }
      return { scanned: works.length, updated };
    }

    /*
     * Komiflo の「収集済み」マーク (enriched_at) の一回きりの修復パス。
     * 旧コレクターは作品ページの描画完了判定に og:image を使って
     * いたため、詳細セクション (配信開始日・作品情報・タグ) が描画
     * される前に表紙だけを読み取り、発売日・タグ・extra が全て空の
     * まま enriched_at が付いた行が残った (2026-12-07 実地)。
     * そのような行 (komiflo かつ enriched_at あり、かつ release_date
     * 空・meta_tags 空・extra 空) は実際には何も収集できていない
     * ので、enriched_at を外して詳細未収集に戻す。冪等: 条件に
     * 当たらなくなった行には触らない。
     * 戻り値: { scanned, updated }
     */
    async function repairKomifloEnrichedMarks() {
      const works = await allWorks();
      let updated = 0;
      for (const w of works) {
        if (w.source !== "komiflo" || !w.enriched_at) continue;
        const noRelease = !w.release_date;
        const noTags = !w.meta_tags || w.meta_tags.length === 0;
        const noExtra = !w.extra || Object.keys(w.extra).length === 0;
        if (noRelease && noTags && noExtra) {
          await backend.put("works", { ...w, enriched_at: null });
          updated += 1;
        }
      }
      return { scanned: works.length, updated };
    }

    /*
     * 出版社・レーベルの基本情報フィールドへの昇格修復 (一回きり・冪等)。
     * 旧形式では Komiflo / ブックスの出版社とレーベルは extra の
     * 「出版社名」「出版社」「レーベル」「掲載誌・レーベル」に保持されて
     * いた。基本情報フィールド (publisher / label) が空で、extra に
     * 対応する値がある行は、その値をフィールドへ引き上げる (extra 側は
     * 互換のため残す。画面表示では二重に出さない)。フィールドに既に
     * 値がある行には触らない。
     * 戻り値: { scanned, updated }
     */
    const PUBLISHER_EXTRA_KEYS = ["出版社名", "出版社"];
    const LABEL_EXTRA_KEYS = ["レーベル", "掲載誌・レーベル"];

    async function repairPublisherLabelFields() {
      const works = await allWorks();
      let updated = 0;
      for (const w of works) {
        const extra = w.extra || {};
        const rec = { ...w };
        let changed = false;
        if (!rec.publisher) {
          for (const k of PUBLISHER_EXTRA_KEYS) {
            if (nonEmptyString(extra[k])) {
              rec.publisher = String(extra[k]);
              changed = true;
              break;
            }
          }
        }
        if (!rec.label) {
          for (const k of LABEL_EXTRA_KEYS) {
            if (nonEmptyString(extra[k])) {
              rec.label = String(extra[k]);
              changed = true;
              break;
            }
          }
        }
        if (changed) {
          await backend.put("works", rec);
          updated += 1;
        }
      }
      return { scanned: works.length, updated };
    }

    async function restoreShelves(shelves) {
      for (const shelf of shelves || []) {
        const name = String((shelf && shelf.name) || "").trim();
        if (!name) continue;
        // kind を持たない旧形式の export は通常本棚として復元する
        const kind = shelf.kind === "search" ? "search" : "manual";
        const all = await backend.getAll("shelves");
        let existing = null;
        for (const s of all) {
          if (s.name === name) {
            existing = normaliseShelfRow(s);
            break;
          }
        }
        if (kind === "search") {
          // 検索本棚は条件だけを復元する (所属作品は持たない)。
          // 同名の検索本棚があれば条件を上書きし、無ければ作る。
          // 同名の通常本棚がある場合はそちらを優先して何もしない
          if (existing && existing.kind === "search") {
            await setShelfQuery(existing.id, shelf.query);
          } else if (!existing) {
            await createShelf(name, shelf.description || "", [], {
              kind: "search",
              query: shelf.query,
              layout: shelf.layout,
              books_per_row: shelf.books_per_row,
            });
          }
          continue;
        }
        let shelfId = existing ? existing.id : null;
        if (shelfId === null) {
          shelfId = await createShelf(name, shelf.description || "", [], {
            layout: shelf.layout,
            books_per_row: shelf.books_per_row,
          });
        } else if (existing.kind === "search") {
          // 同名の検索本棚には作品を追加できない
          continue;
        }
        const keys = [];
        for (const pair of shelf.work_keys || []) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const src = String(pair[0]);
          const key = model.workKey(src, model.normaliseWorkId(src, pair[1]));
          if (await backend.get("works", key)) keys.push(key);
        }
        if (keys.length) await addWorksToShelf(shelfId, keys);
      }
    }

    /*
     * ライブラリの全データを削除する (完全リセット)。
     * 作品・本棚・本棚所属・同期履歴・詳細収集の試行記録を全て消し、
     * 蔵書を空の状態に戻す。コレクターの抽出ミスで誤ったデータが
     * 広く入ってしまった場合の復旧は、個別の修復パスを足すのでは
     * なく、コレクターを直してからこのリセットで空にして取り直す
     * のが原則 (COLLECTOR_GUIDE.md の復旧方針を参照)。
     * 戻り値: { counts: { ストア名: 削除件数 }, total }
     */
    const CLEARABLE_STORES = [
      "works",
      "shelves",
      "shelf_works",
      "sync_runs",
      "enrich_attempts",
    ];

    function clearKeyOf(storeName, row) {
      switch (storeName) {
        case "works":
          return row.key;
        case "shelves":
        case "sync_runs":
          return row.id;
        case "shelf_works":
          return [row.shelf_id, row.work_key];
        case "enrich_attempts":
          return row.work_key;
        default:
          return null;
      }
    }

    async function clearAllData() {
      const counts = {};
      const apply = async (tx) => {
        for (const name of CLEARABLE_STORES) {
          const rows = await tx.getAll(name);
          counts[name] = 0;
          for (const row of rows) {
            const key = clearKeyOf(name, row);
            if (key === null || key === undefined) continue;
            await tx.delete(name, key);
            counts[name] += 1;
          }
        }
      };
      if (typeof backend.transact === "function") {
        await backend.transact(CLEARABLE_STORES, apply);
      } else {
        await apply(backend);
      }
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return { counts, total };
    }

    /*
     * 1ソース分のデータを削除する。
     * そのソースの作品と、その作品の本棚所属・詳細収集の試行記録を
     * 消す。本棚そのもの・他ソースの作品・同期履歴 (履歴として残す)
     * には触らない。誤ったデータが1ソースに限られる場合の復旧用で、
     * 全削除 (clearAllData) と対になる。
     * 戻り値: { source, counts: { works, shelf_works, enrich_attempts }, total }
     */
    async function clearSourceData(source) {
      const src = String(source || "");
      if (!model.SOURCES.includes(src)) {
        throw new Error("未知のソースです: " + src);
      }
      const counts = { works: 0, shelf_works: 0, enrich_attempts: 0 };
      const apply = async (tx) => {
        const works = await tx.getAll("works");
        const keys = new Set();
        for (const w of works) {
          if (w.source === src) keys.add(w.key);
        }
        const shelfRows = await tx.getAll("shelf_works");
        for (const r of shelfRows) {
          if (!keys.has(r.work_key)) continue;
          await tx.delete("shelf_works", [r.shelf_id, r.work_key]);
          counts.shelf_works += 1;
        }
        for (const key of keys) {
          if (await tx.get("enrich_attempts", key)) {
            await tx.delete("enrich_attempts", key);
            counts.enrich_attempts += 1;
          }
          await tx.delete("works", key);
          counts.works += 1;
        }
      };
      const touched = ["works", "shelf_works", "enrich_attempts"];
      if (typeof backend.transact === "function") {
        await backend.transact(touched, apply);
      } else {
        await apply(backend);
      }
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return { source: src, counts, total };
    }

    function assertImportSize(text) {
      if (typeof text !== "string") {
        throw new Error("取り込みデータが文字列ではありません");
      }
      if (text.length > model.MAX_IMPORT_BYTES) {
        throw new Error(
          "取り込みデータが上限 (" +
            Math.floor(model.MAX_IMPORT_BYTES / 1024 / 1024) +
            "MB) を超えています"
        );
      }
    }

    async function importCsvText(text, note = "") {
      assertImportSize(text);
      return importRows(model.parseCsv(text), { note });
    }

    async function importJsonText(text, note = "") {
      assertImportSize(text);
      const data = JSON.parse(text);
      const rows = Array.isArray(data) ? data : data.works || [];
      if (
        data &&
        !Array.isArray(data) &&
        Array.isArray(data.shelves) &&
        data.shelves.length > 1000
      ) {
        throw new Error("本棚の数が上限 (1000) を超えています");
      }
      const result = await importRows(rows, { note });
      if (data && !Array.isArray(data) && data.shelves) {
        await restoreShelves(data.shelves);
      }
      return result;
    }

    async function exportWorks() {
      const works = await allWorks();
      const membership = await shelfMembership();
      works.sort((a, b) => {
        if (a.source !== b.source) return a.source < b.source ? -1 : 1;
        return a.work_id < b.work_id ? -1 : a.work_id > b.work_id ? 1 : 0;
      });
      return works.map((w) => withShelfIds(w, membership));
    }

    async function exportJson() {
      const works = await exportWorks();
      const shelves = await listShelves();
      const payload = {
        format: EXPORT_FORMAT,
        works: works.map((w) => ({
          source: w.source,
          work_id: w.work_id,
          title: w.title,
          creator: w.creator,
          category: w.category,
          publisher: w.publisher || "",
          label: w.label || "",
          purchase_date: w.purchase_date,
          cover_url: w.cover_url,
          detail_url: w.detail_url,
          series: w.series,
          release_date: w.release_date,
          page_count: w.page_count,
          extra:
            w.extra && Object.keys(w.extra).length ? { ...w.extra } : undefined,
          enriched_at: w.enriched_at,
          read_status: w.read_status,
          note: w.note,
          user_tags: (w.user_tags || []).slice().sort(),
          meta_tags: (w.meta_tags || []).slice().sort(),
          first_seen_at: w.first_seen_at,
          last_seen_at: w.last_seen_at,
          added_at: w.added_at || w.first_seen_at,
        })),
        shelves: [],
      };
      for (const shelf of shelves) {
        if (shelf.kind === "search") {
          // 検索本棚は条件を書き出し、所属作品は書き出さない
          // (所属は取り込み先でも条件からライブに決まる)
          payload.shelves.push({
            name: shelf.name,
            description: shelf.description,
            kind: "search",
            layout: shelf.layout,
            books_per_row: shelf.books_per_row,
            query: shelf.query,
            work_keys: [],
          });
          continue;
        }
        const members = await shelfWorks(shelf.id);
        payload.shelves.push({
          name: shelf.name,
          description: shelf.description,
          kind: "manual",
          layout: shelf.layout,
          books_per_row: shelf.books_per_row,
          work_keys: members.map((w) => [w.source, w.work_id]),
        });
      }
      return JSON.stringify(payload, null, 1);
    }

    async function exportCsv() {
      const works = await exportWorks();
      const header = model.CANONICAL_COLUMNS.concat([
        "series",
        "release_date",
        "meta_tags",
        "publisher",
        "label",
      ]);
      const records = works.map((w) =>
        model.CANONICAL_COLUMNS.map((c) => w[c] || "").concat([
          w.series || "",
          w.release_date || "",
          (w.meta_tags || []).join("|"),
          w.publisher || "",
          w.label || "",
        ])
      );
      return model.buildCsv(header, records);
    }

    /* ---- 一覧・集計 ---- */

    async function listWorks(filters, opts = {}) {
      const works = await exportWorks();
      // 詳細収集の失敗情報を各作品へ付ける (「収集失敗」絞り込みと
      // 一覧での失敗表示用)。試行記録がある = 直近の収集が完了
      // しなかった作品。export 用の形には含めない一時的な付加情報
      const failures = await enrichFailureMap();
      for (const w of works) {
        let failure = failures.get(w.key) || null;
        // 未充足の理由でも現在の期待項目が揃っている記録は解消済み
        if (failure && isEnrichFailureResolved(w, failure)) failure = null;
        w.enrich_failed = !!failure;
        w.enrich_failure = failure;
      }
      const filtered = model.filterWorks(works, filters || {});
      const total = filtered.length;
      const sorted = model.sortWorks(
        filtered,
        opts.sort || "purchase_date",
        opts.direction || "desc"
      );
      let page = sorted;
      if (opts.limit != null) {
        page = sorted.slice(opts.offset || 0, (opts.offset || 0) + opts.limit);
      }
      return { works: page, total };
    }

    async function facetValues(field) {
      const works = await allWorks();
      const set = new Set();
      for (const w of works) {
        const v = w[field];
        if (v != null && v !== "") set.add(v);
      }
      return Array.from(set).sort();
    }

    async function purchaseYears() {
      const works = await allWorks();
      const set = new Set();
      for (const w of works) {
        if (w.purchase_date) set.add(w.purchase_date.slice(0, 4));
      }
      return Array.from(set).sort().reverse();
    }

    async function taxonomy() {
      return model.taxonomy(await allWorks());
    }

    async function findDuplicates() {
      return model.findDuplicates(await exportWorks());
    }

    async function stats() {
      const works = await allWorks();
      const perSource = {};
      let enriched = 0;
      for (const w of works) {
        perSource[w.source] = (perSource[w.source] || 0) + 1;
        if (w.enriched_at) enriched += 1;
      }
      // 収集失敗 = 試行記録が残っている作品数 (成功で消えるため、
      // 残っているのは直近の収集が完了しなかった作品だけ)。
      // ただし未充足の理由で現在の期待項目が揃っている記録は
      // 解消済みとして数えない (一覧・詳細表示と同じ定義)
      const attempts = await backend.getAll("enrich_attempts");
      const workByKey = new Map(works.map((w) => [w.key, w]));
      let enrichFailed = 0;
      for (const row of attempts) {
        if (
          !isEnrichFailureResolved(
            workByKey.get(row.work_key),
            normaliseAttemptRow(row)
          )
        ) {
          enrichFailed += 1;
        }
      }
      return {
        total: works.length,
        per_source: perSource,
        enriched,
        enrich_failed: enrichFailed,
      };
    }

    /* ---- 本棚 ---- */

    /*
     * 検索本棚の条件 {filters, sort, direction} を正規形にする。
     * 絞り込みキーは既知のものだけを通し (未知のキーは捨てる)、
     * 並び替えは model.SORT_KEYS の範囲に収める。条件が壊れて
     * いても「条件なし」の検索本棚として扱える形に倒す。
     */
    function normaliseShelfQuery(query) {
      const out = {
        filters: model.emptyFilters(),
        sort: "purchase_date",
        direction: "desc",
      };
      if (!query || typeof query !== "object") return out;
      const src = query.filters && typeof query.filters === "object" ? query.filters : {};
      for (const k of model.FILTER_KEYS) {
        if (src[k] != null) out.filters[k] = String(src[k]);
      }
      for (const k of model.FILTER_ARRAY_KEYS) {
        if (Array.isArray(src[k])) {
          out.filters[k] = src[k].map((v) => String(v)).filter((v) => v);
        }
      }
      if (model.SORT_KEYS.includes(query.sort)) out.sort = query.sort;
      if (query.direction === "asc" || query.direction === "desc") {
        out.direction = query.direction;
      }
      return out;
    }

    /*
     * 本棚表示の1段の冊数の正規形。0 は「自動 (幅で決める)」で、
     * それ以外は正の整数だけを通す (壊れた値は 0 に倒す)。
     */
    function normaliseBooksPerRow(value) {
      const n = Number(value);
      return Number.isInteger(n) && n > 0 ? n : 0;
    }

    /*
     * 本棚レコードの正規形。kind / query / layout / books_per_row を
     * 持たない旧レコードは通常本棚 (kind "manual", query null,
     * layout "auto", books_per_row 0) として補完する (読み出し時の
     * 補完で、保存形式の移行はしない)。
     */
    function normaliseShelfRow(shelf) {
      if (!shelf) return null;
      const kind = shelf.kind === "search" ? "search" : "manual";
      return {
        ...shelf,
        description: shelf.description || "",
        kind,
        query: kind === "search" ? normaliseShelfQuery(shelf.query) : null,
        layout: shelf.layout === "manual" ? "manual" : "auto",
        books_per_row: normaliseBooksPerRow(shelf.books_per_row),
      };
    }

    async function getShelf(shelfId) {
      return normaliseShelfRow(await backend.get("shelves", shelfId));
    }

    async function listShelves() {
      const shelves = (await backend.getAll("shelves")).map(normaliseShelfRow);
      const rows = await backend.getAll("shelf_works");
      const counts = new Map();
      for (const r of rows) counts.set(r.shelf_id, (counts.get(r.shelf_id) || 0) + 1);
      // 検索本棚の件数は、保存した条件に今一致する作品数 (ライブ)
      if (shelves.some((s) => s.kind === "search")) {
        const works = await exportWorks();
        for (const s of shelves) {
          if (s.kind === "search") {
            counts.set(s.id, model.filterWorks(works, s.query.filters).length);
          }
        }
      }
      shelves.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return shelves.map((s) => ({ ...s, count: counts.get(s.id) || 0 }));
    }

    async function createShelf(name, description = "", workKeys = [], opts = {}) {
      const kind = opts.kind === "search" ? "search" : "manual";
      const id = await backend.put("shelves", {
        name,
        description: description || "",
        kind,
        query: kind === "search" ? normaliseShelfQuery(opts.query) : null,
        layout: opts.layout === "manual" ? "manual" : "auto",
        books_per_row: normaliseBooksPerRow(opts.books_per_row),
        created_at: model.nowIso(),
      });
      // 検索本棚には所属作品を持たせない
      if (kind === "manual" && workKeys && workKeys.length) {
        await addWorksToShelf(id, workKeys);
      }
      return id;
    }

    async function createSearchShelf(name, query, description = "") {
      return createShelf(name, description, [], { kind: "search", query });
    }

    // 検索本棚の条件を差し替える (通常本棚には何もしない)
    async function setShelfQuery(shelfId, query) {
      const shelf = await getShelf(shelfId);
      if (!shelf || shelf.kind !== "search") return;
      await backend.put("shelves", {
        ...shelf,
        query: normaliseShelfQuery(query),
      });
    }

    // 本棚風表示の並び方 ("auto" = 表示のみ / "manual" = 並べ替え可)
    async function setShelfLayout(shelfId, layout) {
      const shelf = await backend.get("shelves", shelfId);
      if (!shelf) return;
      await backend.put("shelves", {
        ...shelf,
        layout: layout === "manual" ? "manual" : "auto",
      });
    }

    // 本棚表示の1段の冊数 (0 = 自動 (幅で決める)。表示設定なので
    // 通常・検索どちらの本棚にも効く)
    async function setShelfBooksPerRow(shelfId, count) {
      const shelf = await backend.get("shelves", shelfId);
      if (!shelf) return;
      await backend.put("shelves", {
        ...shelf,
        books_per_row: normaliseBooksPerRow(count),
      });
    }

    async function addWorksToShelf(shelfId, workKeys) {
      // 検索本棚には所属作品を持たせない (所属は条件で決まる)
      const shelf = await getShelf(shelfId);
      if (shelf && shelf.kind === "search") return;
      const rows = await backend.getAll("shelf_works");
      let base = 0;
      for (const r of rows) {
        if (r.shelf_id === shelfId) base = Math.max(base, r.position || 0);
      }
      let i = 0;
      for (const key of workKeys || []) {
        const existing = await backend.get("shelf_works", [shelfId, key]);
        if (existing) continue;
        i += 1;
        await backend.put("shelf_works", {
          shelf_id: shelfId,
          work_key: key,
          position: base + i,
        });
      }
    }

    async function removeWorkFromShelf(shelfId, workKey) {
      await backend.delete("shelf_works", [shelfId, workKey]);
    }

    /*
     * 本棚の並び順を丸ごと差し替える (本棚風表示の手動レイアウト用)。
     * orderedWorkKeys の順に position を 1..N の連番で振り直す。
     * - 通常本棚以外 (検索本棚・存在しない本棚) には何もせず null を返す
     * - orderedWorkKeys にある所属外のキー (他棚・未知のキー) は無視する
     * - 現在の所属なのに orderedWorkKeys に無いキーは、現在の並びの
     *   まま末尾に残す (欠けた指定で所属が消えることはない)
     * 戻り値: 実際に書き込んだ並び (work_key の配列)
     */
    async function reorderShelfWorks(shelfId, orderedWorkKeys) {
      const shelf = await getShelf(shelfId);
      if (!shelf || shelf.kind === "search") return null;
      const rows = (await backend.getAll("shelf_works")).filter(
        (r) => r.shelf_id === shelfId
      );
      if (!rows.length) return [];
      // 現在の並び (position 昇順 → 取り込み順) を基準にする
      const works = await allWorks();
      const seqByKey = new Map(works.map((w) => [w.key, w.seq || 0]));
      const current = rows.slice().sort((a, b) => {
        const pa = a.position || 0;
        const pb = b.position || 0;
        if (pa !== pb) return pa - pb;
        const sa = seqByKey.get(a.work_key) || 0;
        const sb = seqByKey.get(b.work_key) || 0;
        if (sa !== sb) return sa - sb;
        return a.work_key < b.work_key ? -1 : a.work_key > b.work_key ? 1 : 0;
      });
      const memberKeys = new Set(current.map((r) => r.work_key));
      const ordered = [];
      const seen = new Set();
      for (const key of orderedWorkKeys || []) {
        if (!memberKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        ordered.push(key);
      }
      for (const r of current) {
        if (!seen.has(r.work_key)) ordered.push(r.work_key);
      }
      const rowByKey = new Map(current.map((r) => [r.work_key, r]));
      for (let i = 0; i < ordered.length; i++) {
        const row = rowByKey.get(ordered[i]);
        const want = i + 1;
        if (row.position !== want) {
          await backend.put("shelf_works", { ...row, position: want });
        }
      }
      return ordered;
    }

    async function updateShelf(shelfId, name, description) {
      const shelf = await backend.get("shelves", shelfId);
      if (!shelf) return;
      await backend.put("shelves", {
        ...shelf,
        name,
        description: description || "",
      });
    }

    async function deleteShelf(shelfId) {
      const rows = await backend.getAll("shelf_works");
      for (const r of rows) {
        if (r.shelf_id === shelfId) {
          await backend.delete("shelf_works", [r.shelf_id, r.work_key]);
        }
      }
      await backend.delete("shelves", shelfId);
    }

    async function shelfWorks(shelfId) {
      const shelf = await getShelf(shelfId);
      if (shelf && shelf.kind === "search") {
        // 検索本棚の所属は条件からライブに決まる (保存順ではなく
        // 条件に含まれる並び替えで返す)
        const works = await exportWorks();
        return model.sortWorks(
          model.filterWorks(works, shelf.query.filters),
          shelf.query.sort,
          shelf.query.direction
        );
      }
      const rows = (await backend.getAll("shelf_works")).filter(
        (r) => r.shelf_id === shelfId
      );
      const membership = await shelfMembership();
      const works = [];
      for (const r of rows) {
        const w = await backend.get("works", r.work_key);
        if (w) works.push({ work: withShelfIds(w, membership), position: r.position || 0 });
      }
      works.sort((a, b) => {
        if (a.position !== b.position) return a.position - b.position;
        return (a.work.seq || 0) - (b.work.seq || 0);
      });
      return works.map((x) => x.work);
    }

    /*
     * shelf_works の position 埋め戻し (一回きり・冪等)。
     * position を持たない行 (旧形式で作られた所属) に、現在の
     * 本棚順 (shelfWorks の並び: position 昇順 → 取り込み順) の
     * まま連番を振る。本棚風表示の手動レイアウト (段階2) が
     * position を前提にできるよう土台を揃えるための修復パスで、
     * 並び自体は変えない。既にその順位の連番が振られた行には
     * 触らない (2回目以降は updated 0 になる)。
     * 戻り値: { scanned, updated }
     */
    async function repairShelfWorkPositions() {
      const rows = await backend.getAll("shelf_works");
      const works = await allWorks();
      const seqByKey = new Map(works.map((w) => [w.key, w.seq || 0]));
      const byShelf = new Map();
      for (const r of rows) {
        if (!byShelf.has(r.shelf_id)) byShelf.set(r.shelf_id, []);
        byShelf.get(r.shelf_id).push(r);
      }
      let updated = 0;
      for (const shelfRows of byShelf.values()) {
        const ordered = shelfRows.slice().sort((a, b) => {
          const pa = a.position || 0;
          const pb = b.position || 0;
          if (pa !== pb) return pa - pb;
          const sa = seqByKey.get(a.work_key) || 0;
          const sb = seqByKey.get(b.work_key) || 0;
          if (sa !== sb) return sa - sb;
          return a.work_key < b.work_key ? -1 : a.work_key > b.work_key ? 1 : 0;
        });
        for (let i = 0; i < ordered.length; i++) {
          const want = i + 1;
          if (ordered[i].position !== want) {
            await backend.put("shelf_works", { ...ordered[i], position: want });
            updated += 1;
          }
        }
      }
      return { scanned: rows.length, updated };
    }

    /* ---- 作品の編集 ---- */

    async function setUserTags(key, tags) {
      const work = await backend.get("works", key);
      if (!work) return;
      await backend.put("works", { ...work, user_tags: tagListFrom(tags) });
    }

    async function setMetaTags(key, tags) {
      const work = await backend.get("works", key);
      if (!work) return;
      await backend.put("works", { ...work, meta_tags: tagListFrom(tags) });
    }

    // Python 版 web.py の _work_edit と同じ意味論:
    // fields に含まれる項目だけを更新し、URL は https に検証する
    async function updateWork(key, fields) {
      const work = await backend.get("works", key);
      if (!work) return null;
      const rec = { ...work };
      const has = (k) => Object.prototype.hasOwnProperty.call(fields, k);
      if (has("title")) rec.title = String(fields.title);
      if (has("creator")) rec.creator = String(fields.creator);
      if (has("category")) rec.category = String(fields.category);
      if (has("publisher")) rec.publisher = String(fields.publisher);
      if (has("label")) rec.label = String(fields.label);
      if (has("purchase_date")) {
        rec.purchase_date = String(fields.purchase_date || "") || null;
      }
      if (has("cover_url")) {
        rec.cover_url = model.sanitiseCoverUrl(String(fields.cover_url || ""));
      }
      if (has("detail_url")) {
        rec.detail_url = model.sanitiseUrl(String(fields.detail_url || ""));
      }
      if (has("read_status")) {
        rec.read_status = String(fields.read_status || rec.read_status);
      }
      if (has("note")) rec.note = String(fields.note);
      if (has("series")) rec.series = String(fields.series || "") || null;
      if (has("release_date")) {
        rec.release_date = String(fields.release_date || "") || null;
      }
      if (has("page_count")) {
        const v = String(fields.page_count);
        rec.page_count = /^\d+$/.test(v) ? parseInt(v, 10) : null;
      }
      if (fields.mark_enriched && !rec.enriched_at) {
        rec.enriched_at = model.nowIso();
      }
      if (has("user_tags")) rec.user_tags = tagListFrom(fields.user_tags);
      if (has("meta_tags")) rec.meta_tags = tagListFrom(fields.meta_tags);
      await backend.put("works", rec);
      return getWork(key);
    }

    /*
     * 同一ソース内の重複レコードを統合する。dropKey の作品を keepKey の
     * 作品へ寄せ、dropKey のレコードとその本棚所属を削除する。
     * 別ソース同士は統合しない (重複候補として別々に保持する方針)。
     *
     * マージ規則:
     *   目録項目 (タイトル・著者・購入日・表紙・シリーズ・発売日・
     *   ページ数 等) は keep の非空値を優先し、空なら drop で補う
     *   (詳細収集で埋まった項目が統合で消えないようにする)
     *   meta_tags / user_tags は和集合、extra はキー単位で keep 優先の合成
     *   既読状態は進んでいる方 (読了 > 読書中 > 未読)
     *   本棚所属は和集合 (drop の所属を keep へ移す)
     *   added_at / first_seen_at は古い方、last_seen_at は新しい方
     */
    async function mergeWorks(keepKey, dropKey) {
      // backend が複数ストアのトランザクションを提供する場合は、
      // 統合の書き込み一式をその中で行い、途中失敗で部分統合が
      // 残らないようにする (監査 Codex §6)
      if (typeof backend.transact === "function") {
        await backend.transact(
          ["works", "shelf_works", "enrich_attempts", "sync_runs"],
          (tx) => mergeWorksWith(tx, keepKey, dropKey)
        );
      } else {
        await mergeWorksWith(backend, keepKey, dropKey);
      }
      return getWork(keepKey);
    }

    async function mergeWorksWith(tx, keepKey, dropKey) {
      if (keepKey === dropKey) {
        throw new Error("同じ作品同士は統合できません");
      }
      const keep = await tx.get("works", keepKey);
      const drop = await tx.get("works", dropKey);
      if (!keep || !drop) {
        throw new Error("統合対象の作品が見つかりません");
      }
      if (keep.source !== drop.source) {
        throw new Error("別ソースの作品は統合できません");
      }
      const pick = (a, b) => {
        if (a != null && a !== "") return a;
        if (b != null && b !== "") return b;
        return a;
      };
      const statusRank = (s) => {
        const i = model.READ_STATUSES.indexOf(s);
        return i < 0 ? 0 : i;
      };
      const earlier = (a, b) => {
        if (!a) return b || null;
        if (!b) return a;
        return a < b ? a : b;
      };
      const later = (a, b) => {
        if (!a) return b || null;
        if (!b) return a;
        return a > b ? a : b;
      };
      const rec = { ...keep };
      for (const field of [
        "title",
        "creator",
        "category",
        "publisher",
        "label",
        "purchase_date",
        "cover_url",
        "detail_url",
        "series",
        "release_date",
        "page_count",
      ]) {
        rec[field] = pick(keep[field], drop[field]);
      }
      rec.meta_tags = dedupe([
        ...(keep.meta_tags || []),
        ...(drop.meta_tags || []),
      ]);
      rec.user_tags = dedupe([
        ...(keep.user_tags || []),
        ...(drop.user_tags || []),
      ]);
      rec.extra = { ...(drop.extra || {}), ...(keep.extra || {}) };
      rec.enriched_at = keep.enriched_at || drop.enriched_at || null;
      rec.read_status =
        statusRank(drop.read_status) > statusRank(keep.read_status)
          ? drop.read_status
          : keep.read_status;
      rec.note = keep.note ? keep.note : drop.note || "";
      rec.added_at = earlier(keep.added_at, drop.added_at);
      rec.first_seen_at = earlier(keep.first_seen_at, drop.first_seen_at);
      rec.last_seen_at = later(keep.last_seen_at, drop.last_seen_at);
      await tx.put("works", rec);

      // 本棚所属を drop から keep へ移す (既に所属する本棚では重複させない)
      const rows = await tx.getAll("shelf_works");
      for (const r of rows) {
        if (r.work_key !== dropKey) continue;
        await tx.delete("shelf_works", [r.shelf_id, dropKey]);
        const dup = await tx.get("shelf_works", [r.shelf_id, keepKey]);
        if (!dup) {
          await tx.put("shelf_works", {
            shelf_id: r.shelf_id,
            work_key: keepKey,
            position: r.position || 0,
          });
        }
      }
      await tx.delete("enrich_attempts", dropKey);
      await tx.delete("works", dropKey);
      await tx.put("sync_runs", {
        kind: "merge",
        source: keep.source,
        note: "重複統合: " + drop.work_id + " → " + keep.work_id,
        added: 0,
        updated: 1,
        created_at: model.nowIso(),
      });
    }

    /* ---- 拡張メタの適用 (収集結果の一括反映) ---- */

    async function applyEnrichment(entries, note = "") {
      if (!Array.isArray(entries)) {
        throw new Error("適用データが配列ではありません");
      }
      if (entries.length > MAX_ENRICH_ENTRIES) {
        throw new Error(
          "適用件数が上限 (" + MAX_ENRICH_ENTRIES + "件) を超えています"
        );
      }
      let applied = 0;
      let missing = 0;
      const now = model.nowIso();
      for (const entry of entries) {
        if (!entry || !entry.source || !entry.work_id) {
          missing += 1;
          continue;
        }
        // 異常に長い項目を持つエントリは適用しない
        const tooLong = (v) =>
          typeof v === "string" && v.length > model.MAX_TEXT_FIELD;
        if (
          tooLong(entry.series) ||
          tooLong(entry.release_date) ||
          tooLong(entry.purchase_date) ||
          tooLong(entry.category) ||
          tooLong(entry.publisher) ||
          tooLong(entry.label) ||
          tooLong(entry.cover_url) ||
          (entry.extra &&
            typeof entry.extra === "object" &&
            (Object.keys(entry.extra).length > model.MAX_EXTRA_KEYS ||
              Object.values(entry.extra).some((v) => tooLong(v)))) ||
          (entry.meta_tags != null &&
            model.splitTags(entry.meta_tags).length > model.MAX_TAGS)
        ) {
          missing += 1;
          continue;
        }
        const key = model.workKey(
          String(entry.source),
          model.normaliseWorkId(String(entry.source), entry.work_id)
        );
        const work = await backend.get("works", key);
        if (!work) {
          missing += 1;
          continue;
        }
        const rec = { ...work };
        if (entry.series) rec.series = String(entry.series);
        if (entry.release_date) rec.release_date = String(entry.release_date);
        if (entry.purchase_date) rec.purchase_date = String(entry.purchase_date);
        // カテゴリーはブックスの種別としてのみ適用する (目録では常に空)
        if (work.source === "fanza_books" && entry.category) {
          rec.category = String(entry.category);
        }
        // 出版社・レーベルは基本情報フィールドとして適用する
        if (entry.publisher) rec.publisher = String(entry.publisher);
        if (entry.label) rec.label = String(entry.label);
        if (entry.cover_url) {
          const u = model.sanitiseCoverUrl(String(entry.cover_url));
          if (u) rec.cover_url = u;
        }
        // extra (出版社名・レーベル・種類 等のソース固有項目) はマージする
        if (entry.extra && typeof entry.extra === "object") {
          rec.extra = { ...(rec.extra || {}) };
          for (const [k, v] of Object.entries(entry.extra)) {
            if (v != null && v !== "") rec.extra[String(k)] = String(v);
          }
        }
        let pageCount = entry.page_count;
        if (
          (pageCount == null || pageCount === "") &&
          entry.extra &&
          typeof entry.extra === "object"
        ) {
          pageCount = entry.extra["ページ数"];
        }
        const pc = model.parsePageCount(pageCount);
        if (pc != null) rec.page_count = pc;
        if (entry.meta_tags != null) {
          rec.meta_tags = model.splitTags(entry.meta_tags);
        }
        rec.enriched_at = now;
        await backend.put("works", rec);
        applied += 1;
      }
      await recordSyncRun("enrichment", {
        note: note || "拡張メタを適用",
        added: 0,
        updated: applied,
      });
      return { applied, missing };
    }

    /* ---- 詳細収集 (タブ順次遷移方式) の対象管理 ---- */

    /*
     * ソースごとに「詳細ページで取れるはずの基本項目」のうち、欠けて
     * いれば収集済みでも再訪問の対象にする項目。
     * - ブックス: 購入日・カテゴリー・出版社は詳細ページでしか
     *   取れない (目録では空)。レーベルは未定義の本が結構あるため
     *   必須扱いにしない (取れた場合だけ基本情報として取り込む)
     * - Komiflo: 出版社・レーベルは作品ページでしか取れない
     * 同人・DLsite は対象項目なし (enriched_at が付けば完了)。
     */
    const DETAIL_EXPECTED_FIELDS = {
      fanza_books: ["purchase_date", "category", "publisher"],
      komiflo: ["publisher", "label"],
    };

    // 期待項目の表示名 (未充足の失敗理由に使う)
    const DETAIL_FIELD_LABELS = {
      purchase_date: "購入日",
      category: "カテゴリー",
      publisher: "出版社",
      label: "レーベル",
    };

    function missingDetailFields(work) {
      const fields = DETAIL_EXPECTED_FIELDS[work.source] || [];
      return fields.filter((f) => !work[f]);
    }

    // 未充足の失敗理由の接頭辞 (applyEnrichResult が付ける文言)
    const MISSING_FIELDS_REASON_PREFIX = "期待項目が未充足: ";

    /*
     * 失敗記録が「期待項目の未充足」で、現在の作品が期待項目を
     * 全て満たしている場合は解消済みとみなす。期待項目の定義が
     * 変わって必須でなくなった項目 (例: ブックスのレーベル) だけが
     * 欠けていた記録は、作品がもう再収集の対象にならないため、
     * そのままでは「収集失敗」に残り続けてしまう。これは記録を
     * 消す修復ではなく、失敗として数えるかどうかの定義として
     * 一覧・統計・詳細表示の全てに同じ規則を適用する。ページ側の
     * エラー等の理由の記録は、期待項目が揃っていても失敗のまま。
     * 期待項目がまだ欠けている作品の未充足記録も失敗のまま。
     */
    function isEnrichFailureResolved(work, failure) {
      if (!work || !failure) return false;
      const reason = String(failure.last_reason || "");
      if (!reason.startsWith(MISSING_FIELDS_REASON_PREFIX)) return false;
      return missingDetailFields(work).length === 0;
    }

    // 詳細収集の対象かどうか。gaveUp した作品 (試行上限) は対象外。
    function isDetailPending(work, gaveUpKeys) {
      if (!work) return false;
      if (gaveUpKeys && gaveUpKeys.has(work.key)) return false;
      if (!work.enriched_at) return true;
      return missingDetailFields(work).length > 0;
    }

    // 詳細ページ URL は保存済み detail_url をそのまま使わず、検証済みの
    // work_id から組み立てる (lib/enrich.js)。組み立てられない作品
    // (DLsite の BJ 等) は null になり、ジョブ側でスキップとして数える。
    function detailUrlForWork(work) {
      if (enrichDep && typeof enrichDep.detailUrlFor === "function") {
        return enrichDep.detailUrlFor(work);
      }
      if (work.source === "komiflo" && komiflo) {
        return komiflo.detailUrlFor(work.work_id);
      }
      return null;
    }

    async function recordEnrichFailure(workKey, giveUpNow = false, reason = "") {
      const row = await backend.get("enrich_attempts", workKey);
      const attempts = (row ? row.attempts || 0 : 0) + 1;
      const gaveUp = giveUpNow || attempts >= MAX_ATTEMPTS ? 1 : 0;
      // 理由はジョブ側が付けた文言をそのまま残す (どの作品がなぜ
      // 失敗したかを後から特定できるように)。空なら前回の理由を
      // 引き継ぐ (理由なしの記録で既存の理由を消さない)
      const lastReason =
        String(reason || "").trim().slice(0, 300) ||
        (row ? row.last_reason || "" : "");
      await backend.put("enrich_attempts", {
        work_key: workKey,
        attempts,
        last_attempt_at: model.nowIso(),
        gave_up: gaveUp,
        last_reason: lastReason,
      });
      return { attempts, gave_up: !!gaveUp, last_reason: lastReason };
    }

    // 試行記録1件の公開形 (gave_up は真偽値、理由なしは "")
    function normaliseAttemptRow(row) {
      if (!row) return null;
      return {
        attempts: row.attempts || 0,
        last_attempt_at: row.last_attempt_at || null,
        gave_up: !!row.gave_up,
        last_reason: row.last_reason || "",
      };
    }

    // 作品1件の詳細収集の失敗情報。失敗記録が無い、または未充足の
    // 理由で現在の期待項目が揃っていて解消済みの場合は null
    async function enrichFailureFor(workKey) {
      const failure = normaliseAttemptRow(
        await backend.get("enrich_attempts", workKey)
      );
      if (!failure) return null;
      const work = await backend.get("works", workKey);
      if (isEnrichFailureResolved(work, failure)) return null;
      return failure;
    }

    // 全作品分の失敗情報 (work_key → 公開形)。一覧の「収集失敗」
    // 絞り込みと統計に使う
    async function enrichFailureMap() {
      const map = new Map();
      for (const row of await backend.getAll("enrich_attempts")) {
        map.set(row.work_key, normaliseAttemptRow(row));
      }
      return map;
    }

    /*
     * 作品ページ訪問1件分の収集結果を適用する (全ソース共通)。
     * parsed は lib/parse.js の結果、または Komiflo の DOM 抽出結果で、
     * 取れた項目だけが入っている (空の項目では既存値を消さない)。
     * 適用後もソース別の期待項目が欠けている作品は「訪問は完了したが
     * 未充足」として試行を1回数え、上限で打ち切れるようにする
     * (販売停止等で永遠に埋まらない作品が毎回対象に残らないため)。
     * 期待項目が揃えば試行記録を消す。
     */
    async function applyEnrichResult(workKey, parsed) {
      const work = await backend.get("works", workKey);
      if (!work) return { applied: false };
      const rec = { ...work };
      if (parsed.series != null) rec.series = parsed.series;
      if (parsed.release_date != null) rec.release_date = parsed.release_date;
      // 購入日は取れた場合のみ書き込む (空で既存値を消さない)
      if (parsed.purchase_date) rec.purchase_date = parsed.purchase_date;
      // カテゴリーはブックスの種別としてのみ適用する (目録では常に空)
      if (rec.source === "fanza_books" && parsed.category) {
        rec.category = parsed.category;
      }
      // 著者はブックスのみ、空欄の場合だけ詳細ページの「作家」で埋める
      // (販売終了カード等で本棚から著者が取れなかった作品の補完。
      // 既存の著者は決して上書きしない)
      if (rec.source === "fanza_books" && parsed.creator && !rec.creator) {
        rec.creator = String(parsed.creator);
      }
      // DLsite は作品ページのメーカー情報が正なので、取れた場合は
      // 既存の creator より優先して上書きする (Play 一覧のカード境界を
      // 誤ると他作品のメーカーが伝播するため。2026-12-07 の事故対応。
      // ブックスの「空欄だけ埋める」規則とは別扱い)
      if (rec.source === "dlsite" && parsed.creator) {
        rec.creator = String(parsed.creator);
      }
      // タイトルは DLsite / FANZA同人 のみ、作品ページのものを正として
      // 上書きする (一覧カードのテキストにはサークル名や種別が混入
      // するため。2026-12-07 の事故対応。ブックス・Komiflo は対象外で、
      // 一覧由来のタイトルをそのまま保持する)
      if (
        (rec.source === "dlsite" || rec.source === "fanza_doujin") &&
        parsed.title
      ) {
        const t = String(parsed.title).trim();
        if (t && t !== rec.title) rec.title = t;
      }
      // 出版社・レーベルは基本情報フィールドとして適用する
      if (parsed.publisher) rec.publisher = String(parsed.publisher);
      if (parsed.label) rec.label = String(parsed.label);
      // extra (Komiflo の種類・ファイル形式 等) はマージする
      if (parsed.extra && typeof parsed.extra === "object") {
        rec.extra = { ...(rec.extra || {}) };
        for (const [k, v] of Object.entries(parsed.extra)) {
          if (v != null && v !== "") rec.extra[String(k)] = String(v);
        }
      }
      let pageCount = parsed.page_count;
      if (
        (pageCount == null || pageCount === "") &&
        parsed.extra &&
        typeof parsed.extra === "object"
      ) {
        pageCount = parsed.extra["ページ数"];
      }
      const pc = model.parsePageCount(pageCount);
      if (pc != null) rec.page_count = pc;
      if (parsed.cover_url) {
        const u = model.sanitiseCoverUrl(String(parsed.cover_url));
        if (u) rec.cover_url = u;
      }
      rec.enriched_at = model.nowIso();
      if (parsed.meta_tags && parsed.meta_tags.length) {
        rec.meta_tags = dedupe(parsed.meta_tags);
      }
      await backend.put("works", rec);
      const missing = missingDetailFields(rec);
      if (missing.length > 0) {
        // 訪問は完了したが期待項目が埋まらなかった、も失敗として
        // 理由つきで記録する (何が欠けたかまで分かるように)
        const labels = missing.map((f) => DETAIL_FIELD_LABELS[f] || f);
        await recordEnrichFailure(
          workKey,
          false,
          MISSING_FIELDS_REASON_PREFIX + labels.join("、")
        );
      } else {
        await backend.delete("enrich_attempts", workKey);
      }
      return { applied: true };
    }

    /*
     * Komiflo 購入明細のタイトル→日付を、タイトル完全一致で komiflo 作品の
     * purchase_date に適用する。同タイトルが複数注文にあれば最も古い日付。
     * 明細に無い作品は購入日なしのまま (並び順は added_at で担保する)。
     */
    async function applyReceiptDates(pairs, note = "") {
      if (!komiflo) throw new Error("komiflo ライブラリが読み込まれていません");
      if (!Array.isArray(pairs)) {
        throw new Error("適用データが配列ではありません");
      }
      if (pairs.length > MAX_RECEIPT_PAIRS) {
        throw new Error(
          "適用件数が上限 (" + MAX_RECEIPT_PAIRS + "件) を超えています"
        );
      }
      const works = await allWorks();
      const plan = komiflo.matchReceiptDates(works, pairs);
      for (const u of plan.updates) {
        const work = await backend.get("works", u.key);
        if (work) {
          await backend.put("works", { ...work, purchase_date: u.purchase_date });
        }
      }
      await recordSyncRun("enrichment", {
        source: "komiflo",
        note: note || "Komiflo 購入明細から購入日を適用",
        added: 0,
        updated: plan.updates.length,
      });
      return {
        updated: plan.updates.length,
        matched: plan.matchedWorks,
        unmatchedTitles: plan.unmatchedTitles,
        undatedWorks: plan.undatedWorks,
      };
    }

    /*
     * 詳細収集ジョブの対象一覧 (全ソース共通)。
     * 未収集の作品に加え、収集済みでもソース別の期待項目
     * (ブックスの購入日・カテゴリー・出版社、Komiflo の
     * 出版社・レーベル) が欠けている作品も対象にする (新項目の追加
     * 時に既存の収集済み作品へ行き渡らせるため)。試行上限に達した
     * 作品は対象から外す。順序は実効日 (購入日 ?? 取り込み日) の
     * 新しい順。開く URL は保存済み detail_url をそのまま使わず、
     * 検証済みの work_id から組み立てる (監査 F3)。組み立てられない
     * 作品は detail_url が null になり、ジョブ側でスキップとして数える。
     */
    async function listPendingDetails(limit = 500) {
      const works = await allWorks();
      const attempts = await backend.getAll("enrich_attempts");
      const gaveUp = new Set(
        attempts.filter((a) => a.gave_up).map((a) => a.work_key)
      );
      const pending = works.filter((w) => isDetailPending(w, gaveUp));
      const sorted = model.sortWorks(pending, "purchase_date", "desc");
      return sorted.slice(0, Math.max(0, limit)).map((w) => ({
        key: w.key,
        source: w.source,
        work_id: w.work_id,
        title: w.title,
        detail_url: detailUrlForWork(w),
      }));
    }

    /*
     * Komiflo 分だけの対象一覧 (互換用)。意味論は listPendingDetails と
     * 同じで、Komiflo の期待項目 (出版社・レーベル) が欠けた収集済み
     * 作品も含む。
     */
    async function listKomifloPendingDetails(limit = 60) {
      const all = await listPendingDetails(Number.MAX_SAFE_INTEGER);
      return all
        .filter((x) => x.source === "komiflo")
        .slice(0, Math.max(0, limit))
        .map((x) => ({
          work_id: x.work_id,
          title: x.title,
          detail_url: x.detail_url,
        }));
    }

    async function enrichQueueStats() {
      const works = await allWorks();
      const attempts = await backend.getAll("enrich_attempts");
      return {
        // 未収集の件数には、期待項目が欠けた収集済み作品
        // (再収集対象) も含める
        unenriched: works.filter(
          (w) => !w.enriched_at || missingDetailFields(w).length > 0
        ).length,
        gave_up: attempts.filter((a) => a.gave_up).length,
        attempted: attempts.length,
      };
    }

    return {
      getWork,
      getWorkBySourceId,
      recordSyncRun,
      listSyncRuns,
      importRows,
      upgradeCoverUrls,
      repairKomifloEnrichedMarks,
      repairPublisherLabelFields,
      clearAllData,
      clearSourceData,
      importCsvText,
      importJsonText,
      restoreShelves,
      exportJson,
      exportCsv,
      listWorks,
      facetValues,
      purchaseYears,
      taxonomy,
      findDuplicates,
      stats,
      listShelves,
      getShelf,
      createShelf,
      createSearchShelf,
      setShelfQuery,
      setShelfLayout,
      setShelfBooksPerRow,
      reorderShelfWorks,
      repairShelfWorkPositions,
      addWorksToShelf,
      removeWorkFromShelf,
      updateShelf,
      deleteShelf,
      shelfWorks,
      setUserTags,
      setMetaTags,
      updateWork,
      mergeWorks,
      applyEnrichment,
      applyReceiptDates,
      listPendingDetails,
      listKomifloPendingDetails,
      missingDetailFields,
      recordEnrichFailure,
      enrichFailureFor,
      applyEnrichResult,
      enrichQueueStats,
    };
  }

  return { createStore, MAX_ATTEMPTS, EXPORT_FORMAT };
});
