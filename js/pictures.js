/**
 * 卡片背面記憶小圖資料模組（T-013）
 *
 * - 只讀存取私人 vocab-data 的 pictures/pictures.json（絕不寫入、絕不進 SW 快取）
 * - 先用本機 IndexedDB 資料立刻顯示，背景用 pictures/ 清單的 sha 判斷，沒變就不重讀
 * - 404、403、離線、逾時、壞檔皆靜默略過，不影響複習與同步
 * - 清除或更換權杖時一併刪除本機與記憶體快取
 * - 範例模式提供內建假卡片配對（2 張、1 張、0 張），絕不連線 vocab-data
 */

import { DATA_OWNER, DATA_REPO } from './github.js';

export const PICTURES_IDB_NAME = 'vocab_app_pictures_v1';
export const PICTURES_IDB_VERSION = 1;
export const PICTURES_STORE_KEY = 'pictures_v1';
export const PICTURES_PENDING_CLEAR_KEY = 'vocab_app_v1_pictures_pending_clear';
export const DEFAULT_PICTURES_TIMEOUT_MS = 10000;
export const DEFAULT_PICTURES_IDB_TIMEOUT_MS = 2000;

export const PIC_NAME_RE = /^[a-z0-9-]+$/;

const API_BASE = `https://api.github.com/repos/${DATA_OWNER}/${DATA_REPO}`;

/**
 * 規格定義之單字正規化：去頭尾空白、連續空白合成一個，區分大小寫。
 * @param {unknown} text
 * @returns {string}
 */
export function normalizePictureWord(text) {
  if (typeof text !== 'string') return '';
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * 檢查圖名是否合法（^[a-z0-9-]+$）。
 * @param {unknown} name
 * @returns {boolean}
 */
export function isValidPictureName(name) {
  return typeof name === 'string' && PIC_NAME_RE.test(name);
}

/**
 * 取得合法圖名的相對圖檔路徑；不合法回傳空字串。
 * @param {string} name
 * @returns {string}
 */
export function getPictureAssetUrl(name) {
  if (!isValidPictureName(name)) return '';
  return `./img/pics/${name}.svg`;
}

/**
 * 驗證單一單字的記憶小圖設定是否可用（T-013 第 1、2 點）：
 * 1. `w` 和目前單字相同（去頭尾空白、連續空白合成一個後比對，區分大小寫）
 * 2. `pics` 是陣列且有 1～2 個
 * 3. 每個圖名都符合 `^[a-z0-9-]+$`
 * 任一項不符回傳 null，整個字當成沒有圖，不顯示提示或錯誤。
 *
 * @param {unknown} rawEntry
 * @param {{ id?: string, word?: string }|null} word
 * @returns {{ w: string, pics: string[] }|null}
 */
export function validateWordPicturesEntry(rawEntry, word) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    return null;
  }
  if (!word || typeof word !== 'object') {
    return null;
  }

  const normalizedWord = normalizePictureWord(word.word);
  if (!normalizedWord) {
    return null;
  }

  if (typeof rawEntry.w !== 'string') {
    return null;
  }
  const normalizedEntryWord = normalizePictureWord(rawEntry.w);
  if (normalizedEntryWord !== normalizedWord) {
    return null;
  }

  if (!Array.isArray(rawEntry.pics) || rawEntry.pics.length < 1 || rawEntry.pics.length > 2) {
    return null;
  }

  const validatedPics = [];
  for (const pic of rawEntry.pics) {
    if (!isValidPictureName(pic)) {
      return null;
    }
    validatedPics.push(pic);
  }

  return {
    w: normalizedEntryWord,
    pics: validatedPics,
  };
}

// ---------- 範例模式內建假資料（T-013 第 16 點：2 張、1 張、0 張，絕不連線 GitHub） ----------

export const DEMO_PICTURES_ITEMS = Object.freeze({
  sample00003: Object.freeze({
    w: 'affection',
    pics: Object.freeze(['sparkling-heart', 'love-letter']),
  }),
  sample00001: Object.freeze({
    w: 'subsidy',
    pics: Object.freeze(['money-bag']),
  }),
  // sample00002 (foible) 刻意不放圖，驗證 0 張圖與既有畫面完全一致
});

export function getDemoWordPictures(word) {
  if (!word || !word.id) return [];
  const raw = Object.prototype.hasOwnProperty.call(DEMO_PICTURES_ITEMS, word.id)
    ? DEMO_PICTURES_ITEMS[word.id]
    : null;
  const validated = raw ? validateWordPicturesEntry(raw, word) : null;
  return validated ? validated.pics : [];
}

// ---------- 本機保存層（IndexedDB 為主，失敗自動退回記憶體） ----------

function hasPendingPicturesClear() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PICTURES_PENDING_CLEAR_KEY) === '1';
  } catch {
    return false;
  }
}

function setPendingPicturesClear(pending) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (pending) {
      localStorage.setItem(PICTURES_PENDING_CLEAR_KEY, '1');
    } else {
      localStorage.removeItem(PICTURES_PENDING_CLEAR_KEY);
    }
  } catch {
    // ignore
  }
}

function createMemoryPicturesStore() {
  let record = null;
  return {
    async getRecord() {
      return record;
    },
    async putRecord(sha, items) {
      record = { key: PICTURES_STORE_KEY, sha: sha || '', items: items || {} };
    },
    async clearAll() {
      record = null;
    },
  };
}

export function createIndexedDBPicturesStore({
  dbName = PICTURES_IDB_NAME,
  timeoutMs = DEFAULT_PICTURES_IDB_TIMEOUT_MS,
  idbFactory = typeof indexedDB !== 'undefined' ? indexedDB : null,
} = {}) {
  const memoryFallback = createMemoryPicturesStore();
  if (!idbFactory || typeof idbFactory.open !== 'function') {
    return memoryFallback;
  }

  let dbPromise = null;
  let useMemoryFallback = false;

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_PICTURES_IDB_TIMEOUT_MS;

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
      const req = idbFactory.open(dbName, PICTURES_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('pictures')) {
          db.createObjectStore('pictures', { keyPath: 'key' });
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
      const tx = db.transaction(['pictures'], 'readwrite');
      tx.objectStore('pictures').clear();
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
      if (!hasPendingPicturesClear()) return dbPromise;
      return dbPromise.then(async (db) => {
        if (hasPendingPicturesClear()) {
          await clearStoresOnDb(db, { switchOnFail: true });
          setPendingPicturesClear(false);
        }
        return db;
      });
    }
    dbPromise = (async () => {
      const db = await openRawDb({ switchOnFail: true });
      if (hasPendingPicturesClear()) {
        await clearStoresOnDb(db, { switchOnFail: true });
        setPendingPicturesClear(false);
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
          const tx = db.transaction(['pictures'], 'readonly');
          let result = null;
          const req = tx.objectStore('pictures').get(PICTURES_STORE_KEY);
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
          const tx = db.transaction(['pictures'], 'readwrite');
          tx.objectStore('pictures').put({ key: PICTURES_STORE_KEY, sha: sha || '', items: items || {} });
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
      setPendingPicturesClear(true);
      let tempDb = null;
      try {
        const db = useMemoryFallback || !dbPromise
          ? (tempDb = await openRawDb({ switchOnFail: false }))
          : await dbPromise;
        await clearStoresOnDb(db, { switchOnFail: false });
        setPendingPicturesClear(false);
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

// ---------- GitHub Contents API 讀取 pictures/（只讀） ----------

async function fetchJsonWithTimeout(url, headers, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_PICTURES_TIMEOUT_MS,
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
 * 建立記憶小圖資料與預載管理器。
 * @param {object} [options]
 */
export function createPicturesManager({
  store = createIndexedDBPicturesStore(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_PICTURES_TIMEOUT_MS,
  imageFactory = null,
} = {}) {
  let epoch = 0;
  let cachedRecord = null; // { sha: string, items: Record<string, object> } | null
  let localLoaded = false;
  let localLoadPromise = null;
  let clearPromise = Promise.resolve();
  let inFlightRefresh = null;

  const preloadedPics = new Set();
  const inFlightPreloads = new Map();

  function isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  function createImageInstance() {
    if (typeof imageFactory === 'function') {
      return imageFactory();
    }
    if (typeof Image === 'function') {
      return new Image();
    }
    return null;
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
   * 先載入本機快取並立刻通知（若有資料），再於背景用 pictures/ 目錄清單的 sha 判斷是否重讀。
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
          `${API_BASE}/contents/pictures`,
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
          (entry) => entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name.toLowerCase() === 'pictures.json',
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

        // sha 沒變就不重讀 pictures.json
        if (cachedRecord && cachedRecord.sha && cachedRecord.sha === remoteSha) {
          return { ok: true, unchanged: true };
        }

        const fileRes = await fetchJsonWithTimeout(
          `${API_BASE}/contents/pictures/pictures.json`,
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
   * 同步從記憶體（或範例模式內建資料）取得已通過完整驗證的記憶小圖名稱陣列（0～2 張）。
   */
  function getWordPicturesSync(word, mode = 'github') {
    if (!word || !word.id) return [];
    if (mode === 'demo') {
      return getDemoWordPictures(word);
    }
    if (!cachedRecord || !cachedRecord.items) return [];
    const raw = Object.prototype.hasOwnProperty.call(cachedRecord.items, word.id)
      ? cachedRecord.items[word.id]
      : null;
    const validated = raw ? validateWordPicturesEntry(raw, word) : null;
    return validated ? validated.pics : [];
  }

  /**
   * 預載目前與接下來 3 張卡（共最多 4 張）的記憶小圖。
   * 已載入或正在載入的圖不重複抓，絕不一次下載全部圖檔。
   */
  function prefetchCards(words, mode = 'github') {
    if (!Array.isArray(words) || words.length === 0) return [];
    const targetWords = words.slice(0, 4);
    const requested = [];

    for (const word of targetWords) {
      const pics = getWordPicturesSync(word, mode);
      for (const picName of pics) {
        if (preloadedPics.has(picName) || inFlightPreloads.has(picName)) {
          continue;
        }
        const url = getPictureAssetUrl(picName);
        if (!url) continue;
        const img = createImageInstance();
        if (!img) continue;

        inFlightPreloads.set(picName, img);
        requested.push(picName);

        const onDone = (succeeded) => {
          inFlightPreloads.delete(picName);
          if (succeeded) {
            preloadedPics.add(picName);
          }
        };

        if (typeof img.addEventListener === 'function') {
          img.addEventListener('load', () => onDone(true), { once: true });
          img.addEventListener('error', () => onDone(false), { once: true });
        } else {
          img.onload = () => onDone(true);
          img.onerror = () => onDone(false);
        }
        img.decoding = 'async';
        img.src = url;
      }
    }

    return requested;
  }

  /**
   * 標記某張圖已由畫面成功載入，避免後續重複預載。
   */
  function markPictureLoaded(picName) {
    if (isValidPictureName(picName)) {
      preloadedPics.add(picName);
    }
  }

  /**
   * T-014 #28：Service Worker 接管後，將接管前已載入過的小圖補進 vocab-app-pics-v1 快取，
   * 已在快取中的圖絕不重複下載。
   */
  async function backfillPicturesCache({
    cachesApi = typeof caches !== 'undefined' ? caches : null,
    baseHref = typeof location !== 'undefined' ? location.href : 'http://localhost/',
  } = {}) {
    if (!cachesApi || typeof cachesApi.open !== 'function' || typeof fetchImpl !== 'function') {
      return { checked: 0, added: 0 };
    }
    if (isOffline()) {
      return { checked: 0, added: 0 };
    }
    const candidates = new Set(preloadedPics);
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      try {
        for (const img of document.querySelectorAll('.back-pic-img')) {
          const name = img?.dataset?.picName;
          if (isValidPictureName(name) && img.complete && img.naturalWidth > 0) {
            candidates.add(name);
          }
        }
      } catch {
        // ignore
      }
    }
    if (candidates.size === 0) {
      return { checked: 0, added: 0 };
    }

    let checked = 0;
    let added = 0;
    try {
      const cache = await cachesApi.open('vocab-app-pics-v1');
      for (const picName of candidates) {
        const relUrl = getPictureAssetUrl(picName);
        if (!relUrl) continue;
        let fullUrl;
        try {
          fullUrl = new URL(relUrl, baseHref).href;
        } catch {
          continue;
        }
        checked += 1;
        const existing = await cache.match(fullUrl);
        if (existing) {
          continue;
        }
        try {
          const res = await fetchImpl(fullUrl);
          if (res && res.ok) {
            // 若 SW 尚未在 fetch 攔截寫入，直接補進快取（cache.put 為冪等）
            const stillMissing = !(await cache.match(fullUrl));
            if (stillMissing) {
              await cache.put(fullUrl, res.clone());
            }
            added += 1;
          }
        } catch {
          // 單張補快取失敗靜默略過
        }
      }
    } catch {
      // ignore
    }
    return { checked, added };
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
    getWordPicturesSync,
    prefetchCards,
    markPictureLoaded,
    backfillPicturesCache,
    clearCache,
    getCachedSha: () => (cachedRecord ? cachedRecord.sha : ''),
  };
}
