/**
 * 例句拆句、片語與文法說明模組（T-011）
 *
 * - 只讀存取私人 vocab-data 的 notes/<前2碼>.json（絕不寫入、絕不進 SW 快取）
 * - 雜湊算法同 T-006（computeAudioHash），但以例句的「每一行」為單位
 * - 開啟 App 與同步時先讀 notes/ 目錄清單，以各檔 sha 判斷只重讀新增或變更的檔案
 * - 不永久記住「沒有說明」；404/403/逾時/壞檔皆靜默略過，不影響複習與同步
 * - 本機保存於 IndexedDB（失敗時自動退回記憶體），清除權杖時一併刪除
 * - 範例模式使用內建假說明，絕不連線 vocab-data
 */

import { DATA_OWNER, DATA_REPO } from './github.js';
import { computeAudioHash, normalizeAudioText } from './audio.js';
import { normalizeDictKey } from './autofill.js';
import { extractExampleSentenceLines, tokenizeExampleLine } from './word-lookup.js';

export const NOTES_IDB_NAME = 'vocab_app_notes_v1';
export const NOTES_IDB_VERSION = 1;
export const NOTES_PENDING_CLEAR_KEY = 'vocab_app_v1_notes_pending_clear';
export const DEFAULT_NOTES_TIMEOUT_MS = 10000;
export const DEFAULT_NOTES_IDB_TIMEOUT_MS = 2000;
export const NOTES_PREFETCH_CARDS = 4;

const API_BASE = `https://api.github.com/repos/${DATA_OWNER}/${DATA_REPO}`;

/**
 * 計算單行例句的 40 碼 SHA-256 雜湊（與 T-006 同算法，但以單行為單位）。
 * @param {string} rawLine
 * @returns {string}
 */
export function computeSentenceLineHash(rawLine) {
  return computeAudioHash(rawLine);
}

/**
 * 驗證並清理單筆例句說明，只保留合法欄位；en 不符時回傳 null。
 * chunks 接起來不等於整句時只略過 chunks，保留其餘合法欄位（T-011 #11）。
 *
 * @param {unknown} rawItem
 * @param {string} rawLine
 * @returns {{
 *   en: string,
 *   phrases: Array<{ parts: string[], base: string, zh: string }>,
 *   chunks: Array<{ en: string, zh: string, type: 'phrase'|'grammar', why: string }>,
 *   grammar: string[],
 *   zh: string,
 * }|null}
 */
export function validateSentenceNoteItem(rawItem, rawLine) {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
    return null;
  }
  const expectedEn = normalizeAudioText(rawLine);
  const itemEn = typeof rawItem.en === 'string' ? normalizeAudioText(rawItem.en) : '';
  if (!expectedEn || !itemEn || itemEn !== expectedEn) {
    return null;
  }

  // 1. phrases
  const phrases = [];
  if (Array.isArray(rawItem.phrases)) {
    for (const p of rawItem.phrases) {
      if (!p || typeof p !== 'object') continue;
      const parts = Array.isArray(p.parts)
        ? p.parts.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
        : [];
      const base = typeof p.base === 'string' ? p.base.trim() : '';
      const zh = typeof p.zh === 'string' ? p.zh.trim() : '';
      if (parts.length > 0 && base) {
        phrases.push({ parts, base, zh });
      }
    }
  }

  // 2. chunks（至少 2 段且依序以單一空白接起來等於整句）
  let chunks = [];
  if (Array.isArray(rawItem.chunks) && rawItem.chunks.length >= 2) {
    const candidate = [];
    let valid = true;
    for (const c of rawItem.chunks) {
      if (!c || typeof c !== 'object') {
        valid = false;
        break;
      }
      const cEn = typeof c.en === 'string' ? normalizeAudioText(c.en) : '';
      const cZh = typeof c.zh === 'string' ? c.zh.trim() : '';
      const cWhy = typeof c.why === 'string' ? c.why.trim() : '';
      const cType = c.type === 'phrase' || c.type === 'grammar' ? c.type : null;
      if (!cEn || !cType) {
        valid = false;
        break;
      }
      candidate.push({ en: cEn, zh: cZh, type: cType, why: cWhy });
    }
    if (valid) {
      const joined = candidate.map((c) => c.en).join(' ');
      if (joined === expectedEn) {
        chunks = candidate;
      }
    }
  }

  // 3. grammar
  const grammar = Array.isArray(rawItem.grammar)
    ? rawItem.grammar.map((g) => (typeof g === 'string' ? g.trim() : '')).filter(Boolean)
    : [];

  // 4. zh
  const zh = typeof rawItem.zh === 'string' ? rawItem.zh.trim() : '';

  if (phrases.length === 0 && chunks.length === 0 && grammar.length === 0 && !zh) {
    return null;
  }

  return {
    en: expectedEn,
    phrases,
    chunks,
    grammar,
    zh,
  };
}

/**
 * 依 T-011 規則將 note.phrases 的 parts 由左往右比對整句單字（只比對完整單字、不重疊）。
 * 回傳每個片語對應到的 wordIndex 集合。
 *
 * @param {Array<object>} lineTokens - tokenizeExampleLine 的結果
 * @param {Array<{ parts: string[], base: string, zh: string }>} phrases
 * @returns {Array<{ phrase: { parts: string[], base: string, zh: string }, wordIndices: number[] }>}
 */
export function matchNotePhrasesToLineTokens(lineTokens, phrases) {
  if (!Array.isArray(lineTokens) || !Array.isArray(phrases) || phrases.length === 0) {
    return [];
  }
  const wordTokens = lineTokens.filter((t) => t.type === 'word');
  if (wordTokens.length === 0) return [];

  const usedWordIndices = new Set();
  const matched = [];

  for (const phrase of phrases) {
    const parts = Array.isArray(phrase?.parts) ? phrase.parts : [];
    if (parts.length === 0) continue;

    let cursor = 0;
    const pickedIndices = [];
    let allMatched = true;

    for (const part of parts) {
      const partWords = tokenizeExampleLine(part)
        .filter((t) => t.type === 'word')
        .map((t) => normalizeDictKey(t.text));
      if (partWords.length === 0) {
        allMatched = false;
        break;
      }

      let foundAt = -1;
      for (let i = cursor; i <= wordTokens.length - partWords.length; i += 1) {
        let ok = true;
        for (let j = 0; j < partWords.length; j += 1) {
          const tok = wordTokens[i + j];
          if (usedWordIndices.has(tok.wordIndex) || normalizeDictKey(tok.text) !== partWords[j]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          foundAt = i;
          break;
        }
      }

      if (foundAt < 0) {
        allMatched = false;
        break;
      }

      for (let j = 0; j < partWords.length; j += 1) {
        pickedIndices.push(wordTokens[foundAt + j].wordIndex);
      }
      cursor = foundAt + partWords.length;
    }

    if (allMatched && pickedIndices.length > 0) {
      for (const idx of pickedIndices) {
        usedWordIndices.add(idx);
      }
      matched.push({
        phrase,
        wordIndices: pickedIndices,
      });
    }
  }

  return matched;
}

/**
 * 找出包含指定 wordIndex 的事先寫好片語（供未拆開時點單字優先顯示）。
 *
 * @param {Array<object>} lineTokens
 * @param {object|null} noteItem
 * @param {number} clickedWordIndex
 * @returns {Array<{ parts: string[], base: string, zh: string }>}
 */
export function findNotePhrasesAtWord(lineTokens, noteItem, clickedWordIndex) {
  if (!noteItem || !Array.isArray(noteItem.phrases) || noteItem.phrases.length === 0) {
    return [];
  }
  const matches = matchNotePhrasesToLineTokens(lineTokens, noteItem.phrases);
  return matches
    .filter((m) => m.wordIndices.includes(clickedWordIndex))
    .map((m) => m.phrase);
}

/**
 * 找出與指定 chunk（在整句中對應的字範圍）重疊的事先寫好片語。
 *
 * @param {Array<object>} lineTokens
 * @param {object|null} noteItem
 * @param {number} chunkIndex
 * @returns {Array<{ parts: string[], base: string, zh: string }>}
 */
export function findNotePhrasesInChunk(lineTokens, noteItem, chunkIndex) {
  if (!noteItem || !Array.isArray(noteItem.chunks) || !noteItem.chunks[chunkIndex]) {
    return [];
  }
  if (!Array.isArray(noteItem.phrases) || noteItem.phrases.length === 0) {
    return [];
  }

  // 計算每個 chunk 對應的 wordIndex 範圍
  let wordOffset = 0;
  let chunkStart = -1;
  let chunkEnd = -1;
  for (let i = 0; i < noteItem.chunks.length; i += 1) {
    const count = tokenizeExampleLine(noteItem.chunks[i].en).filter((t) => t.type === 'word').length;
    if (i === chunkIndex) {
      chunkStart = wordOffset;
      chunkEnd = wordOffset + count - 1;
      break;
    }
    wordOffset += count;
  }
  if (chunkStart < 0 || chunkEnd < chunkStart) return [];

  const matches = matchNotePhrasesToLineTokens(lineTokens, noteItem.phrases);
  return matches
    .filter((m) => m.wordIndices.some((idx) => idx >= chunkStart && idx <= chunkEnd))
    .map((m) => m.phrase);
}

// ---------- 範例模式內建假說明（T-011 #8 / AC-10，純自編範例，絕不連線 vocab-data） ----------

export const DEMO_SENTENCE_NOTES_LIST = Object.freeze([
  {
    en: 'The farm gets a government subsidy.',
    phrases: [
      { parts: ['government', 'subsidy'], base: 'government subsidy', zh: '政府補助' },
    ],
    chunks: [
      { en: 'The farm', zh: '這座農場', type: 'grammar', why: '主詞：說明動作的主角是誰。' },
      { en: 'gets', zh: '獲得', type: 'grammar', why: '動詞：第三人稱單數現在式。' },
      { en: 'a government subsidy.', zh: '一筆政府補助。', type: 'phrase', why: '固定搭配：government subsidy 指政府補助金。' },
    ],
    grammar: [
      '主詞 The farm 是第三人稱單數，動詞 get 加 -s 成為 gets。',
      'government 在這裡當名詞修飾語，用來說明 subsidy 的來源。',
    ],
    zh: '這座農場獲得一筆政府補助。',
  },
  {
    en: 'Everyone has a few foibles.',
    phrases: [
      { parts: ['a', 'few'], base: 'a few', zh: '一些；幾個' },
    ],
    chunks: [
      { en: 'Everyone', zh: '每個人', type: 'grammar', why: '主詞：不定代名詞一律視為單數。' },
      { en: 'has', zh: '都有', type: 'grammar', why: '動詞：配合單數主詞 Everyone 使用 has。' },
      { en: 'a few foibles.', zh: '幾個小毛病。', type: 'phrase', why: '片語：a few 後接可數複數名詞，表示「幾個」。' },
    ],
    grammar: [
      'Everyone 雖然意思指「每個人」，文法上固定當單數主詞，動詞用 has。',
      'a few 用於可數複數名詞（foibles），表示肯定語氣的「一些」。',
    ],
    zh: '每個人都有幾個小毛病。',
  },
  {
    en: 'She has great affection for her dog.',
    phrases: [
      { parts: ['affection', 'for'], base: 'affection for', zh: '對……的喜愛' },
    ],
    chunks: [
      { en: 'She has', zh: '她懷有', type: 'grammar', why: '主詞與動詞：描述她擁有的情感。' },
      { en: 'great affection for', zh: '對……深深的喜愛', type: 'phrase', why: '片語搭配：affection 常用介系詞 for 接喜愛的對象。' },
      { en: 'her dog.', zh: '她的狗。', type: 'grammar', why: '受詞：介系詞 for 的對象。' },
    ],
    grammar: [
      'have affection for + 對象：常見搭配，表示「對……有深厚感情」。',
      'affection 在這裡是不可數名詞，不加冠詞 a，直接以 great 修飾。',
    ],
    zh: '她非常喜愛她的狗。',
  },
]);

const DEMO_NOTES_BY_HASH = new Map(
  DEMO_SENTENCE_NOTES_LIST.map((item) => [computeSentenceLineHash(item.en), item]),
);

export function getDemoSentenceNote(rawLine) {
  const hash = computeSentenceLineHash(rawLine);
  if (!hash) return null;
  const raw = DEMO_NOTES_BY_HASH.get(hash);
  return raw ? validateSentenceNoteItem(raw, rawLine) : null;
}

// ---------- 本機保存層（IndexedDB 為主，失敗自動退回記憶體） ----------

function hasPendingNotesClear() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(NOTES_PENDING_CLEAR_KEY) === '1';
  } catch {
    return false;
  }
}

function setPendingNotesClear(pending) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (pending) {
      localStorage.setItem(NOTES_PENDING_CLEAR_KEY, '1');
    } else {
      localStorage.removeItem(NOTES_PENDING_CLEAR_KEY);
    }
  } catch {
    // ignore
  }
}

function createMemoryNotesStore() {
  const shards = new Map(); // prefix -> { prefix, sha, items }
  return {
    async getShard(prefix) {
      return shards.get(prefix) || null;
    },
    async putShard(prefix, sha, items) {
      shards.set(prefix, { prefix, sha: sha || '', items: items || {} });
    },
    async clearAll() {
      shards.clear();
    },
  };
}

export function createIndexedDBNotesStore({
  dbName = NOTES_IDB_NAME,
  timeoutMs = DEFAULT_NOTES_IDB_TIMEOUT_MS,
  idbFactory = typeof indexedDB !== 'undefined' ? indexedDB : null,
} = {}) {
  const memoryFallback = createMemoryNotesStore();
  if (!idbFactory || typeof idbFactory.open !== 'function') {
    return memoryFallback;
  }

  let dbPromise = null;
  let useMemoryFallback = false;

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_NOTES_IDB_TIMEOUT_MS;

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
      const req = idbFactory.open(dbName, NOTES_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('shards')) {
          db.createObjectStore('shards', { keyPath: 'prefix' });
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
          try {
            req.result?.close?.();
          } catch {
            // ignore
          }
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
      const tx = db.transaction(['shards'], 'readwrite');
      tx.objectStore('shards').clear();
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
      if (!hasPendingNotesClear()) return dbPromise;
      return dbPromise.then(async (db) => {
        if (hasPendingNotesClear()) {
          await clearStoresOnDb(db, { switchOnFail: true });
          setPendingNotesClear(false);
        }
        return db;
      });
    }
    dbPromise = (async () => {
      const db = await openRawDb({ switchOnFail: true });
      if (hasPendingNotesClear()) {
        await clearStoresOnDb(db, { switchOnFail: true });
        setPendingNotesClear(false);
      }
      return db;
    })();
    dbPromise.catch(() => {});
    return dbPromise;
  }

  return {
    async getShard(prefix) {
      if (useMemoryFallback) return memoryFallback.getShard(prefix);
      try {
        const db = await openDb();
        return await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['shards'], 'readonly');
          let result = null;
          const req = tx.objectStore('shards').get(prefix);
          req.onsuccess = () => { result = req.result || null; };
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error || new Error('IDB getShard error'));
          tx.onabort = () => reject(new Error('IDB getShard aborted'));
        });
      } catch {
        return memoryFallback.getShard(prefix);
      }
    },

    async putShard(prefix, sha, items) {
      if (useMemoryFallback) return memoryFallback.putShard(prefix, sha, items);
      try {
        const db = await openDb();
        await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['shards'], 'readwrite');
          tx.objectStore('shards').put({ prefix, sha: sha || '', items: items || {} });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IDB putShard error'));
          tx.onabort = () => reject(new Error('IDB putShard aborted'));
        });
      } catch {
        await memoryFallback.putShard(prefix, sha, items);
      }
    },

    async clearAll() {
      await memoryFallback.clearAll();
      setPendingNotesClear(true);
      let tempDb = null;
      try {
        const db = useMemoryFallback || !dbPromise
          ? (tempDb = await openRawDb({ switchOnFail: false }))
          : await dbPromise;
        await clearStoresOnDb(db, { switchOnFail: false });
        setPendingNotesClear(false);
      } catch {
        // 保留待清除標記
      } finally {
        if (tempDb) {
          try {
            tempDb.close?.();
          } catch {
            // ignore
          }
        }
      }
    },
  };
}

// ---------- GitHub Contents API 讀取 notes/（只讀） ----------

async function fetchJsonWithTimeout(url, headers, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_NOTES_TIMEOUT_MS, signal: externalSignal } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'unavailable', data: null };
  }
  if (externalSignal?.aborted) {
    return { ok: false, reason: 'aborted', data: null };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  let rejectTimeout = null;

  const onOuterAbort = () => {
    try { controller?.abort(); } catch { /* ignore */ }
  };
  if (externalSignal) {
    externalSignal.addEventListener?.('abort', onOuterAbort, { once: true });
  }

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
    if (externalSignal?.aborted) return { ok: false, reason: 'aborted', data: null };
    if (timedOut || err?.name === 'TimeoutError') return { ok: false, reason: 'timeout', data: null };
    if (err?.name === 'AbortError') return { ok: false, reason: 'aborted', data: null };
    return { ok: false, reason: 'network_error', data: null };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener?.('abort', onOuterAbort);
    }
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
 * 建立例句說明管理器（管理 manifest sha 檢查、分檔快取、預讀與清除）。
 * @param {object} [options]
 */
export function createSentenceNotesManager({
  store = createIndexedDBNotesStore(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_NOTES_TIMEOUT_MS,
} = {}) {
  let epoch = 0;
  let manifestLoaded = false;
  let manifestMap = new Map(); // prefix (e.g. "a3") -> remote sha
  let inFlightManifest = null; // { epoch, token, promise }
  let clearPromise = Promise.resolve();
  const memoryShards = new Map(); // prefix -> { sha, items }
  const inFlightShards = new Map(); // prefix -> Promise

  function isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  /**
   * 讀取 vocab-data/notes/ 目錄清單以取得各分檔 sha（每次開啟或同步呼叫一次）。
   * 404 / 403 / 逾時皆靜默處理，不拋出錯誤。
   */
  async function refreshManifest(token) {
    if (!token || isOffline()) return { ok: false, reason: 'skipped' };
    const myEpoch = epoch;
    await clearPromise;
    if (myEpoch !== epoch) {
      return { ok: false, reason: 'stale' };
    }
    if (inFlightManifest && inFlightManifest.epoch === myEpoch && inFlightManifest.token === token) {
      return inFlightManifest.promise;
    }

    const promise = (async () => {
      try {
        const res = await fetchJsonWithTimeout(
          `${API_BASE}/contents/notes`,
          buildReadHeaders(token, false),
          { fetchImpl, timeoutMs },
        );
        if (myEpoch !== epoch) {
          return { ok: false, reason: 'stale' };
        }
        if (res.reason === 'not_found') {
          manifestLoaded = true;
          manifestMap = new Map();
          return { ok: true, empty: true };
        }
        if (!res.ok || !Array.isArray(res.data)) {
          return { ok: false, reason: res.reason };
        }

        const nextMap = new Map();
        for (const entry of res.data) {
          if (!entry || typeof entry !== 'object') continue;
          const name = typeof entry.name === 'string' ? entry.name.toLowerCase() : '';
          const sha = typeof entry.sha === 'string' ? entry.sha : '';
          const m = name.match(/^([0-9a-f]{2})\.json$/);
          if (m && sha) {
            nextMap.set(m[1], sha);
          }
        }
        manifestLoaded = true;
        manifestMap = nextMap;
        return { ok: true, count: nextMap.size };
      } finally {
        if (inFlightManifest && inFlightManifest.epoch === myEpoch && inFlightManifest.promise === promise) {
          inFlightManifest = null;
        }
      }
    })();

    inFlightManifest = { epoch: myEpoch, token, promise };
    return promise;
  }

  async function loadShard(prefix, token) {
    const cleanPrefix = String(prefix || '').toLowerCase();
    if (!/^[0-9a-f]{2}$/.test(cleanPrefix)) return null;

    const myEpoch = epoch;
    await clearPromise;
    if (myEpoch !== epoch) return null;

    const remoteSha = manifestLoaded ? (manifestMap.get(cleanPrefix) || null) : null;

    // 1. 檢查記憶體快取
    let cached = memoryShards.get(cleanPrefix) || null;
    // 2. 若記憶體沒有，讀本機 IndexedDB
    if (!cached) {
      const fromStore = await store.getShard(cleanPrefix);
      if (myEpoch !== epoch) return null;
      if (fromStore && fromStore.items && typeof fromStore.items === 'object') {
        cached = { sha: fromStore.sha || '', items: fromStore.items };
        memoryShards.set(cleanPrefix, cached);
      }
    }

    // 3. 若已取得目錄清單且目錄中沒有此分檔 -> 不必發請求
    if (manifestLoaded && !remoteSha) {
      return null;
    }

    // 4. 若本機已有快取且 sha 沒變（或清單未取得／離線／無權杖）-> 直接用快取，不重讀
    if (cached && ((remoteSha && cached.sha === remoteSha) || !manifestLoaded || isOffline() || !token)) {
      return cached.items;
    }

    // 若沒有權杖或離線，且沒有快取 -> 回傳 null
    if (!token || isOffline()) {
      return cached ? cached.items : null;
    }

    // 5. 避免同一分檔同時發出重複請求
    const inflightKey = `${myEpoch}:${cleanPrefix}:${remoteSha || ''}`;
    if (inFlightShards.has(inflightKey)) {
      return inFlightShards.get(inflightKey);
    }

    const fetchPromise = (async () => {
      try {
        const res = await fetchJsonWithTimeout(
          `${API_BASE}/contents/notes/${cleanPrefix}.json`,
          buildReadHeaders(token, true),
          { fetchImpl, timeoutMs },
        );
        if (myEpoch !== epoch) return null;
        if (!res.ok || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
          return cached ? cached.items : null;
        }
        const items = res.data.items && typeof res.data.items === 'object' && !Array.isArray(res.data.items)
          ? res.data.items
          : null;
        if (!items) {
          return cached ? cached.items : null;
        }
        const storedSha = remoteSha || '';
        const record = { sha: storedSha, items };
        memoryShards.set(cleanPrefix, record);
        await store.putShard(cleanPrefix, storedSha, items);
        return items;
      } catch {
        return cached ? cached.items : null;
      } finally {
        inFlightShards.delete(inflightKey);
      }
    })();

    inFlightShards.set(inflightKey, fetchPromise);
    return fetchPromise;
  }

  /**
   * 同步從記憶體取得單行說明（若已快取或範例模式）。
   */
  function getNoteSync(rawLine, mode = 'github') {
    if (mode === 'demo') {
      return getDemoSentenceNote(rawLine);
    }
    const hash = computeSentenceLineHash(rawLine);
    if (!hash) return null;
    const prefix = hash.slice(0, 2);
    const cached = memoryShards.get(prefix);
    if (!cached || !cached.items) return null;
    const rawItem = Object.prototype.hasOwnProperty.call(cached.items, hash)
      ? cached.items[hash]
      : null;
    return rawItem ? validateSentenceNoteItem(rawItem, rawLine) : null;
  }

  /**
   * 非同步取得單行說明（含本機快取與遠端按需讀取）。
   */
  async function getNoteForLine(rawLine, { token = '', mode = 'github' } = {}) {
    if (mode === 'demo') {
      return getDemoSentenceNote(rawLine);
    }
    const hash = computeSentenceLineHash(rawLine);
    if (!hash) return null;
    const prefix = hash.slice(0, 2);
    const items = await loadShard(prefix, token);
    if (!items || !Object.prototype.hasOwnProperty.call(items, hash)) {
      return null;
    }
    return validateSentenceNoteItem(items[hash], rawLine);
  }

  /**
   * 預先讀取目前與接下來幾張卡片的例句說明（不阻塞畫面）。
   * 階段一：先讀本機保存並立刻回呼顯示（不等網路逾時）。
   * 階段二：先讀到說明清單（manifest）再決定要重讀哪些分檔；沒變的分檔不重讀（T-012 #13）。
   *         若清單失敗（403/500/逾時），本機沒有的分檔仍照抓，本機已有的不重讀（PR #22 #5）。
   */
  async function prefetchCards(cards, { token = '', mode = 'github', onUpdated = null } = {}) {
    if (mode === 'demo' || !Array.isArray(cards) || cards.length === 0) return;
    const myEpoch = epoch;
    await clearPromise;
    if (myEpoch !== epoch) return;

    const prefixes = new Set();
    for (const card of cards.slice(0, NOTES_PREFETCH_CARDS)) {
      if (!card || !card.example) continue;
      for (const line of extractExampleSentenceLines(card.example)) {
        const hash = computeSentenceLineHash(line);
        if (hash) prefixes.add(hash.slice(0, 2));
      }
    }
    if (prefixes.size === 0) return;
    const prefixList = [...prefixes];

    // 階段一：先讀本機 IndexedDB 快取並立刻顯示，絕不等網路逾時
    let loadedAnyLocal = false;
    await Promise.all(prefixList.map(async (prefix) => {
      if (memoryShards.has(prefix)) {
        loadedAnyLocal = true;
        return;
      }
      try {
        const fromStore = await store.getShard(prefix);
        if (myEpoch !== epoch) return;
        if (fromStore && fromStore.items && typeof fromStore.items === 'object') {
          memoryShards.set(prefix, { sha: fromStore.sha || '', items: fromStore.items });
          loadedAnyLocal = true;
        }
      } catch {
        // ignore local read error
      }
    }));

    if (myEpoch !== epoch) return;
    if (loadedAnyLocal && typeof onUpdated === 'function') {
      onUpdated();
    }

    // 階段二：先取得說明目錄清單（manifest）再決定要重讀哪些分檔，沒變的分檔絕不重讀；
    // 若清單失敗，僅抓取本機尚無快取的分檔，保留本機已有的分檔不重讀
    if (!token || isOffline()) return;
    if (!manifestLoaded) {
      await refreshManifest(token);
      if (myEpoch !== epoch) return;
    }
    const targetPrefixes = manifestLoaded
      ? prefixList
      : prefixList.filter((p) => !memoryShards.has(p));
    if (targetPrefixes.length === 0) return;
    await Promise.all(targetPrefixes.map((p) => loadShard(p, token)));
    if (myEpoch === epoch && typeof onUpdated === 'function') {
      onUpdated();
    }
  }

  /**
   * 清除所有本機與記憶體中的說明快取（清除權杖或更換權杖時呼叫）。
   */
  async function clearCache() {
    epoch += 1;
    manifestLoaded = false;
    manifestMap = new Map();
    inFlightManifest = null;
    memoryShards.clear();
    inFlightShards.clear();
    const pending = store.clearAll().catch(() => {});
    clearPromise = pending;
    await pending;
  }

  return {
    refreshManifest,
    getNoteSync,
    getNoteForLine,
    prefetchCards,
    clearCache,
    isManifestLoaded: () => manifestLoaded,
  };
}
