/**
 * 一字多義配對資料模組（T-012）
 *
 * - 只讀存取私人 vocab-data 的 senses/senses.json（絕不寫入、絕不進 SW 快取）
 * - 先用本機 IndexedDB 資料立刻顯示，背景用 senses/ 清單的 sha 判斷，沒變就不重讀
 * - 404、403、離線、逾時、壞檔皆靜默略過，不影響複習與同步
 * - 清除或更換權杖時一併刪除本機與記憶體快取
 * - 範例模式提供內建 3 個意思的假卡片配對資料，絕不連線 vocab-data
 */

import { DATA_OWNER, DATA_REPO } from './github.js';
import { computeAudioHash, sha256Hex } from './audio.js';
import { extractExampleSentenceLines, groupExampleLines } from './word-lookup.js';

export const SENSES_IDB_NAME = 'vocab_app_senses_v1';
export const SENSES_IDB_VERSION = 1;
export const SENSES_STORE_KEY = 'senses_v1';
export const SENSES_PENDING_CLEAR_KEY = 'vocab_app_v1_senses_pending_clear';
export const DEFAULT_SENSES_TIMEOUT_MS = 10000;
export const DEFAULT_SENSES_IDB_TIMEOUT_MS = 2000;

const API_BASE = `https://api.github.com/repos/${DATA_OWNER}/${DATA_REPO}`;

/**
 * 規格定義之 `lines(t)`：依換行拆開，每行去頭尾空白並把連續空白合成一個，
 * 去掉空行，再用 `\n` 接起來。
 * @param {string} text
 * @returns {string}
 */
export function normalizeSourceLines(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .join('\n');
}

/**
 * 計算單字解釋與例句的來源雜湊 `src`：
 * `lines(meaning) + "\n\n" + lines(example)` 的 UTF-8 SHA-256 前 40 碼小寫。
 * @param {string} meaning
 * @param {string} example
 * @returns {string}
 */
export function computeWordSensesSrcHash(meaning, example) {
  const payload = `${normalizeSourceLines(meaning)}\n\n${normalizeSourceLines(example)}`;
  return sha256Hex(payload).slice(0, 40);
}

/**
 * 驗證單一單字的配對資料是否可用（T-012）：
 * 1. `src` 相符（40 碼小寫 SHA-256）
 * 2. 每筆 `zh` 不是空白
 * 3. 每筆 `ex` 都找得到對應例句行，且每一行例句（分隔線除外）剛好用到一次
 * 任一項不符就回傳 null，整個字當成沒有配對資料，不顯示錯誤。
 *
 * @param {unknown} rawEntry
 * @param {{ id?: string, meaning?: string, example?: string }|null} word
 * @returns {{
 *   src: string,
 *   senses: Array<{ pos: string[], zh: string, ex: string[], lines: string[] }>,
 * }|null}
 */
export function validateWordSensesEntry(rawEntry, word) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    return null;
  }
  if (!word || typeof word !== 'object') {
    return null;
  }

  const rawSrc = typeof rawEntry.src === 'string' ? rawEntry.src : '';
  if (!/^[0-9a-f]{40}$/.test(rawSrc)) {
    return null;
  }

  const expectedSrc = computeWordSensesSrcHash(word.meaning || '', word.example || '');
  if (rawSrc !== expectedSrc) {
    return null;
  }

  if (!Array.isArray(rawEntry.senses) || rawEntry.senses.length === 0) {
    return null;
  }

  // 建立非分隔線例句行的雜湊佇列（支援重複例句行精確計數）
  const sentenceLines = extractExampleSentenceLines(word.example || '');
  const hashQueues = new Map();
  for (const line of sentenceLines) {
    const h = computeAudioHash(line);
    if (!h) return null;
    if (!hashQueues.has(h)) {
      hashQueues.set(h, []);
    }
    hashQueues.get(h).push(line);
  }

  const validatedSenses = [];
  let consumedCount = 0;

  for (const rawSense of rawEntry.senses) {
    if (!rawSense || typeof rawSense !== 'object' || Array.isArray(rawSense)) {
      return null;
    }

    const zh = typeof rawSense.zh === 'string' ? rawSense.zh.trim() : '';
    if (!zh) {
      return null;
    }

    if (rawSense.pos !== undefined && !Array.isArray(rawSense.pos)) {
      return null;
    }
    const pos = Array.isArray(rawSense.pos)
      ? rawSense.pos
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean)
      : [];

    if (!Array.isArray(rawSense.ex)) {
      return null;
    }

    const exHashes = [];
    const lines = [];
    for (const rawHash of rawSense.ex) {
      if (typeof rawHash !== 'string' || !/^[0-9a-f]{40}$/.test(rawHash)) {
        return null;
      }
      const queue = hashQueues.get(rawHash);
      if (!queue || queue.length === 0) {
        return null;
      }
      const matchedLine = queue.shift();
      exHashes.push(rawHash);
      lines.push(matchedLine);
      consumedCount += 1;
    }

    validatedSenses.push({ pos, zh, ex: exHashes, lines });
  }

  // 每一行例句（分隔線除外）必須剛好用到一次
  if (consumedCount !== sentenceLines.length) {
    return null;
  }

  return {
    src: rawSrc,
    senses: validatedSenses,
  };
}

/**
 * 判斷沒有可用配對資料的單字是否應顯示「多個意思整理中」（T-012 J）：
 * - 例句有 2 組以上，或解釋用 `；`、`;`、換行分成 3 段以上時顯示
 * - 有可用配對資料或範例模式不顯示
 *
 * @param {{ meaning?: string, example?: string }|null} word
 * @param {{ mode?: string, hasValidSenses?: boolean }} [options]
 * @returns {boolean}
 */
export function shouldShowSensesPendingHint(word, { mode = 'github', hasValidSenses = false } = {}) {
  if (!word || mode === 'demo' || hasValidSenses) {
    return false;
  }
  const exampleGroups = groupExampleLines(word.example || '');
  if (exampleGroups.length >= 2) {
    return true;
  }
  const meaningSegments = String(word.meaning || '')
    .split(/[；;\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return meaningSegments.length >= 3;
}

// ---------- 範例模式內建 3 個意思假資料（T-012 AC-20，絕不連線 vocab-data） ----------

const DEMO_AFFECTION_MEANING = '喜愛；深情\n感情；愛慕之情\n（醫學）疾病；病症';
const DEMO_AFFECTION_EX_1 = 'She has great affection for her dog.';
const DEMO_AFFECTION_EX_2 = 'He tried to win her affections with handwritten letters.';
const DEMO_AFFECTION_EX_3 = 'The patient suffered from a mild affection of the throat.';
const DEMO_AFFECTION_EXAMPLE = `${DEMO_AFFECTION_EX_1}\n/\n${DEMO_AFFECTION_EX_2}\n/\n${DEMO_AFFECTION_EX_3}`;

export const DEMO_SENSES_ITEMS = Object.freeze({
  sample00003: Object.freeze({
    src: computeWordSensesSrcHash(DEMO_AFFECTION_MEANING, DEMO_AFFECTION_EXAMPLE),
    senses: Object.freeze([
      Object.freeze({
        pos: Object.freeze(['n.']),
        zh: '喜愛；深情',
        ex: Object.freeze([computeAudioHash(DEMO_AFFECTION_EX_1)]),
      }),
      Object.freeze({
        pos: Object.freeze(['n.']),
        zh: '感情；愛慕之情',
        ex: Object.freeze([computeAudioHash(DEMO_AFFECTION_EX_2)]),
      }),
      Object.freeze({
        pos: Object.freeze(['n.']),
        zh: '（醫學）疾病；病症',
        ex: Object.freeze([computeAudioHash(DEMO_AFFECTION_EX_3)]),
      }),
    ]),
  }),
});

export function getDemoWordSenses(word) {
  if (!word || !word.id) return null;
  const raw = Object.prototype.hasOwnProperty.call(DEMO_SENSES_ITEMS, word.id)
    ? DEMO_SENSES_ITEMS[word.id]
    : null;
  return raw ? validateWordSensesEntry(raw, word) : null;
}

// ---------- 本機保存層（IndexedDB 為主，失敗自動退回記憶體） ----------

function hasPendingSensesClear() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(SENSES_PENDING_CLEAR_KEY) === '1';
  } catch {
    return false;
  }
}

function setPendingSensesClear(pending) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (pending) {
      localStorage.setItem(SENSES_PENDING_CLEAR_KEY, '1');
    } else {
      localStorage.removeItem(SENSES_PENDING_CLEAR_KEY);
    }
  } catch {
    // ignore
  }
}

function createMemorySensesStore() {
  let record = null;
  return {
    async getRecord() {
      return record;
    },
    async putRecord(sha, items) {
      record = { key: SENSES_STORE_KEY, sha: sha || '', items: items || {} };
    },
    async clearAll() {
      record = null;
    },
  };
}

export function createIndexedDBSensesStore({
  dbName = SENSES_IDB_NAME,
  timeoutMs = DEFAULT_SENSES_IDB_TIMEOUT_MS,
  idbFactory = typeof indexedDB !== 'undefined' ? indexedDB : null,
} = {}) {
  const memoryFallback = createMemorySensesStore();
  if (!idbFactory || typeof idbFactory.open !== 'function') {
    return memoryFallback;
  }

  let dbPromise = null;
  let useMemoryFallback = false;

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_SENSES_IDB_TIMEOUT_MS;

  function runWithTimeout(executor, { switchOnFail = true } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (switchOnFail) {
          useMemoryFallback = true;
          dbPromise = null;
        }
        reject(new Error('IndexedDB timeout'));
      }, effectiveTimeout);

      const ok = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      try {
        executor(ok, fail, () => settled);
      } catch (err) {
        fail(err);
      }
    });
  }

  function openRawDb({ switchOnFail = true } = {}) {
    return runWithTimeout((resolve, reject, isSettled) => {
      const req = idbFactory.open(dbName, SENSES_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('senses')) {
          db.createObjectStore('senses', { keyPath: 'key' });
        }
      };
      req.onblocked = () => {
        if (switchOnFail) {
          useMemoryFallback = true;
          dbPromise = null;
        }
        reject(new Error('IndexedDB blocked'));
      };
      req.onsuccess = () => {
        if (isSettled() || (switchOnFail && useMemoryFallback)) {
          try { req.result?.close?.(); } catch { /* ignore */ }
          return;
        }
        resolve(req.result);
      };
      req.onerror = () => {
        if (switchOnFail) {
          useMemoryFallback = true;
          dbPromise = null;
        }
        reject(req.error || new Error('IndexedDB open failed'));
      };
    }, { switchOnFail });
  }

  function clearStoresOnDb(db, { switchOnFail = true } = {}) {
    return runWithTimeout((resolve, reject) => {
      const tx = db.transaction(['senses'], 'readwrite');
      tx.objectStore('senses').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IDB clearAll error'));
      tx.onabort = () => reject(new Error('IDB clearAll aborted'));
    }, { switchOnFail });
  }

  function openDb() {
    if (useMemoryFallback) {
      return Promise.reject(new Error('IndexedDB fallback active'));
    }
    if (dbPromise) {
      if (!hasPendingSensesClear()) return dbPromise;
      return dbPromise.then(async (db) => {
        if (hasPendingSensesClear()) {
          await clearStoresOnDb(db, { switchOnFail: true });
          setPendingSensesClear(false);
        }
        return db;
      });
    }
    dbPromise = (async () => {
      const db = await openRawDb({ switchOnFail: true });
      if (hasPendingSensesClear()) {
        await clearStoresOnDb(db, { switchOnFail: true });
        setPendingSensesClear(false);
      }
      return db;
    })();
    dbPromise.catch(() => {});
    return dbPromise;
  }

  return {
    async getRecord() {
      if (useMemoryFallback) return memoryFallback.getRecord();
      try {
        const db = await openDb();
        return await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['senses'], 'readonly');
          let result = null;
          const req = tx.objectStore('senses').get(SENSES_STORE_KEY);
          req.onsuccess = () => { result = req.result || null; };
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error || new Error('IDB getRecord error'));
          tx.onabort = () => reject(new Error('IDB getRecord aborted'));
        });
      } catch {
        return memoryFallback.getRecord();
      }
    },

    async putRecord(sha, items) {
      if (useMemoryFallback) return memoryFallback.putRecord(sha, items);
      try {
        const db = await openDb();
        await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['senses'], 'readwrite');
          tx.objectStore('senses').put({ key: SENSES_STORE_KEY, sha: sha || '', items: items || {} });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IDB putRecord error'));
          tx.onabort = () => reject(new Error('IDB putRecord aborted'));
        });
      } catch {
        await memoryFallback.putRecord(sha, items);
      }
    },

    async clearAll() {
      await memoryFallback.clearAll();
      setPendingSensesClear(true);
      let tempDb = null;
      try {
        const db = useMemoryFallback || !dbPromise
          ? (tempDb = await openRawDb({ switchOnFail: false }))
          : await dbPromise;
        await clearStoresOnDb(db, { switchOnFail: false });
        setPendingSensesClear(false);
      } catch {
        // 保留待清除標記
      } finally {
        if (tempDb) {
          try { tempDb.close?.(); } catch { /* ignore */ }
        }
      }
    },
  };
}

// ---------- GitHub Contents API 讀取 senses/（只讀） ----------

async function fetchJsonWithTimeout(url, headers, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_SENSES_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'unavailable', data: null };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  let rejectTimeout = null;

  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try { controller?.abort(); } catch { /* ignore */ }
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      rejectTimeout(err);
    }, timeoutMs);
  }

  try {
    const res = await Promise.race([
      fetchImpl(url, {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: controller?.signal,
      }),
      timeoutPromise,
    ]);
    if (!res) return { ok: false, reason: 'network_error', data: null };
    if (res.status === 404) return { ok: false, reason: 'not_found', status: 404, data: null };
    if (res.status === 401) return { ok: false, reason: 'auth_error', status: 401, data: null };
    if (res.status === 403 || res.status === 429) return { ok: false, reason: 'rate_limit', status: res.status, data: null };
    if (!res.ok) return { ok: false, reason: 'http_error', status: res.status, data: null };

    const data = await Promise.race([res.json(), timeoutPromise]);
    return { ok: true, reason: 'ok', status: res.status, data };
  } catch (err) {
    if (timedOut || err?.name === 'TimeoutError') return { ok: false, reason: 'timeout', data: null };
    if (err?.name === 'AbortError') return { ok: false, reason: 'aborted', data: null };
    return { ok: false, reason: 'network_error', data: null };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function buildReadHeaders(token, raw = false) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/**
 * 建立一字多義配對資料管理器。
 * @param {object} [options]
 */
export function createSensesManager({
  store = createIndexedDBSensesStore(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_SENSES_TIMEOUT_MS,
} = {}) {
  let epoch = 0;
  let cachedRecord = null; // { sha: string, items: Record<string, object> } | null
  let localLoaded = false;
  let localLoadPromise = null;
  let clearPromise = Promise.resolve();
  let inFlightRefresh = null;

  function isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  /**
   * 從本機保存讀入記憶體，不等待網路。
   */
  async function loadLocal() {
    const myEpoch = epoch;
    await clearPromise;
    if (myEpoch !== epoch) return false;
    if (localLoaded) return Boolean(cachedRecord && cachedRecord.items);

    if (!localLoadPromise) {
      localLoadPromise = (async () => {
        try {
          const fromStore = await store.getRecord();
          if (myEpoch !== epoch) return false;
          localLoaded = true;
          if (fromStore && fromStore.items && typeof fromStore.items === 'object' && !Array.isArray(fromStore.items)) {
            cachedRecord = { sha: fromStore.sha || '', items: fromStore.items };
            return true;
          }
          return false;
        } catch {
          return false;
        } finally {
          if (myEpoch === epoch) {
            localLoadPromise = null;
          }
        }
      })();
    }
    return localLoadPromise;
  }

  /**
   * 先載入本機快取並立刻通知（若有資料），再於背景用 senses/ 目錄清單的 sha 判斷是否重讀。
   */
  async function refresh(token, { onUpdated = null } = {}) {
    const myEpoch = epoch;
    const hadRecordBefore = Boolean(cachedRecord);
    const loadedLocal = await loadLocal();
    if (myEpoch !== epoch) return { ok: false, reason: 'stale' };

    if (!hadRecordBefore && loadedLocal && typeof onUpdated === 'function') {
      onUpdated();
    }

    if (!token || isOffline()) {
      return { ok: false, reason: 'skipped' };
    }

    if (inFlightRefresh && inFlightRefresh.epoch === myEpoch && inFlightRefresh.token === token) {
      return inFlightRefresh.promise;
    }

    const promise = (async () => {
      try {
        const listRes = await fetchJsonWithTimeout(
          `${API_BASE}/contents/senses`,
          buildReadHeaders(token, false),
          { fetchImpl, timeoutMs },
        );
        if (myEpoch !== epoch) return { ok: false, reason: 'stale' };

        if (listRes.reason === 'not_found') {
          if (cachedRecord) {
            cachedRecord = null;
            await store.clearAll();
            if (myEpoch === epoch && typeof onUpdated === 'function') {
              onUpdated();
            }
          }
          return { ok: true, empty: true };
        }

        if (!listRes.ok || !Array.isArray(listRes.data)) {
          return { ok: false, reason: listRes.reason };
        }

        const fileEntry = listRes.data.find(
          (entry) => entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name.toLowerCase() === 'senses.json',
        );
        const remoteSha = fileEntry && typeof fileEntry.sha === 'string' ? fileEntry.sha : '';

        if (!remoteSha) {
          if (cachedRecord) {
            cachedRecord = null;
            await store.clearAll();
            if (myEpoch === epoch && typeof onUpdated === 'function') {
              onUpdated();
            }
          }
          return { ok: true, empty: true };
        }

        // sha 沒變就不重讀 senses.json
        if (cachedRecord && cachedRecord.sha && cachedRecord.sha === remoteSha) {
          return { ok: true, unchanged: true };
        }

        const fileRes = await fetchJsonWithTimeout(
          `${API_BASE}/contents/senses/senses.json`,
          buildReadHeaders(token, true),
          { fetchImpl, timeoutMs },
        );
        if (myEpoch !== epoch) return { ok: false, reason: 'stale' };

        if (!fileRes.ok || !fileRes.data || typeof fileRes.data !== 'object' || Array.isArray(fileRes.data)) {
          return { ok: false, reason: fileRes.reason || 'invalid_data' };
        }

        const { v, items } = fileRes.data;
        if (v !== 1 || !items || typeof items !== 'object' || Array.isArray(items)) {
          return { ok: false, reason: 'invalid_data' };
        }

        cachedRecord = { sha: remoteSha, items };
        await store.putRecord(remoteSha, items);
        if (myEpoch === epoch && typeof onUpdated === 'function') {
          onUpdated();
        }
        return { ok: true, updated: true };
      } catch {
        return { ok: false, reason: 'error' };
      } finally {
        if (inFlightRefresh && inFlightRefresh.epoch === myEpoch && inFlightRefresh.promise === promise) {
          inFlightRefresh = null;
        }
      }
    })();

    inFlightRefresh = { epoch: myEpoch, token, promise };
    return promise;
  }

  /**
   * 同步從記憶體（或範例模式內建資料）取得已通過完整驗證的單字意思列表。
   */
  function getWordSensesSync(word, mode = 'github') {
    if (!word || !word.id) return null;
    if (mode === 'demo') {
      return getDemoWordSenses(word);
    }
    if (!cachedRecord || !cachedRecord.items) return null;
    const raw = Object.prototype.hasOwnProperty.call(cachedRecord.items, word.id)
      ? cachedRecord.items[word.id]
      : null;
    return raw ? validateWordSensesEntry(raw, word) : null;
  }

  /**
   * 清除記憶體與本機保存中的所有配對資料（清除或更換權杖時呼叫）。
   */
  async function clearCache() {
    epoch += 1;
    cachedRecord = null;
    localLoaded = false;
    localLoadPromise = null;
    inFlightRefresh = null;
    const pending = store.clearAll().catch(() => {});
    clearPromise = pending;
    await pending;
  }

  return {
    loadLocal,
    refresh,
    getWordSensesSync,
    clearCache,
    getCachedSha: () => (cachedRecord ? cachedRecord.sha : ''),
  };
}
