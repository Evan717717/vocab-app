/**
 * 錄音發音模組（T-006 / D-004）
 * - 從私人 vocab-data 以 Contents API（Accept: application/vnd.github.raw+json）讀取預錄美式女聲（af_heart）
 * - 使用 IndexedDB（逾時或受阻時這次開啟期間自動改用記憶體保存）本機保存，上限 50 MB（LRU 淘汰），錄音絕不寫入 localStorage
 * - 清除權杖若遇 IndexedDB 無法清除，只在 localStorage 記「待清除」布林標記，下次啟動讀取任何錄音前先補清
 * - 本機預熱與網路下載完全分開：本機預熱不受暫停、離線、權杖失效或 2 個並發下載名額限制
 * - 整個 App 共用單一 Audio 播放器；記憶體有錄音就同步播，沒有就顯示載入中並等錄音（T-019），確定沒有錄音才用手機語音
 */

import { DATA_OWNER, DATA_REPO } from './github.js';
import { getTodayDateStr } from './scheduler.js';
import { isSpeechSupported, speakText, stopSpeaking } from './speech.js';
import { extractExampleSentenceLines } from './word-lookup.js';

export const AUDIO_VOICE = 'af_heart';
export const AUDIO_MIME_TYPE = 'audio/mpeg';
export const MAX_AUDIO_CACHE_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_CONCURRENT_AUDIO_FETCHES = 2;
export const PREFETCH_CARD_COUNT = 4; // 目前 1 張 + 接下來 3 張
export const DEFAULT_AUDIO_FETCH_TIMEOUT_MS = 15000;
export const DEFAULT_IDB_TIMEOUT_MS = 2000;
export const DEFAULT_PLAY_START_TIMEOUT_MS = 3000;
export const DEFAULT_ERROR_COOLDOWN_MS = 60 * 1000;
export const DEFAULT_TRANSIENT_COOLDOWN_MS = 5000; // T-019：網路錯誤只短暫暫停背景下載
export const DEFAULT_USER_FETCH_TIMEOUT_MS = 20000; // T-019：使用者按下後每次嘗試的上限
export const DEFAULT_USER_WAIT_MS = 45000; // T-019：按下後最久等多久
export const DEFAULT_USER_RETRY_DELAY_MS = 1500;
export const USER_FETCH_ATTEMPTS = 3;
export const AUDIO_NOTICES = Object.freeze({
  offline: '目前沒有網路，這段錄音還沒下載',
  failed: '網路不穩，錄音沒抓到，再按一次重試',
  missing: '這段還沒有錄音，改用手機語音',
  auth: '權杖無效，抓不到錄音，請到設定檢查',
  busy: 'GitHub 暫時限制下載，請稍後再按',
  again: '錄音好了，再按一次播放',
});
// 8 個取樣的無聲 WAV：點按當下先播它，iPhone 才允許稍後抓到錄音再播
const SILENT_WAV = 'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAACAgICAgICAgA==';
export const AUDIO_IDB_NAME = 'vocab_app_audio_v2';
// T-017：錄音以同檔名重做後換新庫，舊庫整個刪除
export const LEGACY_AUDIO_IDB_NAME = 'vocab_app_audio_v1';
export const AUDIO_IDB_VERSION = 1;
export const AUDIO_PENDING_CLEAR_KEY = 'vocab_app_v1_audio_pending_clear';
export const AUDIO_PENDING_CLEAR_BEFORE_KEY = 'vocab_app_v1_audio_pending_clear_before';

const MAX_MEMORY_BLOBS = 64;

// ---------- 純 JS SHA-256（同步計算，確保點按時可於同一手勢內直接觸發播放） ----------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25))
        ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14))
        ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15))
        ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13))
        ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * 依定案規則正規化文字：去頭尾空白，將連續空白（含換行）換成單一空格，保留大小寫與標點。
 * @param {string} text
 * @returns {string}
 */
export function normalizeAudioText(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * 計算錄音檔名雜湊：正規化後取 UTF-8 SHA-256 十六進位小寫前 40 碼。
 * @param {string} text
 * @returns {string}
 */
export function computeAudioHash(text) {
  const normalized = normalizeAudioText(text);
  if (!normalized) return '';
  return sha256Hex(normalized).slice(0, 40);
}

/**
 * 組成 vocab-data 內的錄音檔相對路徑。
 * @param {string} hash
 * @returns {string}
 */
export function buildAudioRepoPath(hash) {
  const cleanHash = String(hash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(cleanHash)) {
    throw new Error('無效的錄音雜湊格式');
  }
  return `audio/${AUDIO_VOICE}/${cleanHash.slice(0, 2)}/${cleanHash}.mp3`;
}

/**
 * 組成 GitHub Contents API 網址（權杖絕不放入網址）。
 * @param {string} hash
 * @returns {string}
 */
export function buildAudioApiUrl(hash) {
  return `https://api.github.com/repos/${DATA_OWNER}/${DATA_REPO}/contents/${buildAudioRepoPath(hash)}`;
}

// ---------- 待清除標記（只存「是／否」，不存單字、錄音或權杖） ----------

function hasPendingAudioClear() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(AUDIO_PENDING_CLEAR_KEY) === '1';
  } catch {
    return false;
  }
}

function getPendingAudioClearBefore() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(AUDIO_PENDING_CLEAR_BEFORE_KEY);
    if (!raw) return null;
    const ts = Number(raw);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch {
    return null;
  }
}

function setPendingAudioClear(pending, clearBeforeMs = null) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (pending) {
      localStorage.setItem(AUDIO_PENDING_CLEAR_KEY, '1');
      if (Number.isFinite(clearBeforeMs) && clearBeforeMs > 0) {
        const existing = getPendingAudioClearBefore();
        const nextCutoff = existing ? Math.max(existing, clearBeforeMs) : clearBeforeMs;
        localStorage.setItem(AUDIO_PENDING_CLEAR_BEFORE_KEY, String(nextCutoff));
      }
    } else {
      localStorage.removeItem(AUDIO_PENDING_CLEAR_KEY);
      localStorage.removeItem(AUDIO_PENDING_CLEAR_BEFORE_KEY);
    }
  } catch {
    // ignore
  }
}

// ---------- 本機保存層（IndexedDB 為主，逾時或受阻改用記憶體保存，錄音絕不寫入 localStorage） ----------

function wrapAudioBlob(data) {
  if (typeof Blob === 'undefined') return null;
  if (data instanceof Blob) {
    return data.type === AUDIO_MIME_TYPE
      ? data
      : new Blob([data], { type: AUDIO_MIME_TYPE });
  }
  return new Blob([data], { type: AUDIO_MIME_TYPE });
}

function createMemoryAudioStore({ maxBytes = MAX_AUDIO_CACHE_BYTES } = {}) {
  const audioMap = new Map(); // hash -> { buffer: ArrayBuffer, size: number, lastUsedAt: number }
  const notFoundMap = new Map(); // hash -> dateStr

  function evictIfNeeded(keepHash) {
    let total = 0;
    for (const item of audioMap.values()) {
      total += item.size;
    }
    if (total <= maxBytes) return;
    const entries = Array.from(audioMap.entries())
      .filter(([h]) => h !== keepHash)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [h, item] of entries) {
      if (total <= maxBytes) break;
      audioMap.delete(h);
      total -= item.size;
    }
  }

  return {
    async getAudio(hash, now = Date.now()) {
      const entry = audioMap.get(hash);
      if (!entry) return null;
      entry.lastUsedAt = now;
      return wrapAudioBlob(entry.buffer);
    },
    async touchAudio(hash, now = Date.now()) {
      const entry = audioMap.get(hash);
      if (entry) entry.lastUsedAt = now;
    },
    async putAudio(hash, buffer, now = Date.now()) {
      const size = buffer ? buffer.byteLength : 0;
      if (!size || size > maxBytes) return;
      audioMap.set(hash, { buffer, size, lastUsedAt: now });
      notFoundMap.delete(hash);
      evictIfNeeded(hash);
    },
    async deleteAudio(hash) {
      audioMap.delete(hash);
    },
    async isNotFound(hash, todayStr) {
      const dateStr = notFoundMap.get(hash);
      if (!dateStr) return false;
      if (dateStr === todayStr) return true;
      notFoundMap.delete(hash);
      return false;
    },
    async markNotFound(hash, todayStr) {
      notFoundMap.set(hash, todayStr);
    },
    async clearAll() {
      audioMap.clear();
      notFoundMap.clear();
    },
    async getStats() {
      let totalBytes = 0;
      for (const item of audioMap.values()) totalBytes += item.size;
      return { count: audioMap.size, totalBytes };
    },
  };
}

export function createIndexedDBAudioStore({
  dbName = AUDIO_IDB_NAME,
  maxBytes = MAX_AUDIO_CACHE_BYTES,
  timeoutMs = DEFAULT_IDB_TIMEOUT_MS,
  idbFactory = typeof indexedDB !== 'undefined' ? indexedDB : null,
} = {}) {
  const memoryFallback = createMemoryAudioStore({ maxBytes });
  if (!idbFactory || typeof idbFactory.open !== 'function') {
    return memoryFallback;
  }

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_IDB_TIMEOUT_MS;

  let dbPromise = null;
  let useMemoryFallback = false;

  // 不等待結果也不擋播放；失敗或被其他分頁擋住時略過，下次啟動再試
  function deleteLegacyDb() {
    if (dbName !== AUDIO_IDB_NAME) return;
    try {
      const req = idbFactory.deleteDatabase?.(LEGACY_AUDIO_IDB_NAME);
      if (req) req.onerror = (event) => event?.preventDefault?.();
    } catch {
      // ignore
    }
  }

  deleteLegacyDb();

  function switchToMemoryFallback() {
    useMemoryFallback = true;
    dbPromise = null;
  }

  function runWithTimeout(executor, { switchOnFail = true } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (switchOnFail) switchToMemoryFallback();
        reject(new Error('IndexedDB timeout'));
      }, effectiveTimeout);

      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      try {
        executor(finishResolve, finishReject, () => settled);
      } catch (err) {
        finishReject(err);
      }
    });
  }

  function openRawDb({ switchOnFail = true } = {}) {
    return runWithTimeout((resolve, reject, isSettled) => {
      const req = idbFactory.open(dbName, AUDIO_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('audio')) {
          db.createObjectStore('audio', { keyPath: 'hash' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'hash' });
        }
        if (!db.objectStoreNames.contains('notFound')) {
          db.createObjectStore('notFound', { keyPath: 'hash' });
        }
      };
      req.onblocked = () => {
        if (switchOnFail) switchToMemoryFallback();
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
        if (switchOnFail) switchToMemoryFallback();
        reject(req.error || new Error('IndexedDB open failed'));
      };
    }, { switchOnFail });
  }

  function clearStoresOnDb(db, { switchOnFail = true } = {}) {
    return runWithTimeout((resolve, reject) => {
      const tx = db.transaction(['audio', 'meta', 'notFound'], 'readwrite');
      tx.objectStore('audio').clear();
      tx.objectStore('meta').clear();
      tx.objectStore('notFound').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IDB clearAll error'));
      tx.onabort = () => reject(new Error('IDB clearAll aborted'));
    }, { switchOnFail });
  }

  function purgeRecordsBeforeOnDb(db, clearBeforeMs, { switchOnFail = true } = {}) {
    if (!Number.isFinite(clearBeforeMs) || clearBeforeMs <= 0) {
      return clearStoresOnDb(db, { switchOnFail });
    }
    return runWithTimeout((resolve, reject) => {
      const tx = db.transaction(['audio', 'meta', 'notFound'], 'readwrite');
      const audioStore = tx.objectStore('audio');
      const metaStore = tx.objectStore('meta');
      const notFoundStore = tx.objectStore('notFound');

      const audioReq = audioStore.getAll();
      audioReq.onsuccess = () => {
        const rows = Array.isArray(audioReq.result) ? audioReq.result : [];
        for (const row of rows) {
          if (row && (row.storedAt ?? 0) <= clearBeforeMs) {
            audioStore.delete(row.hash);
          }
        }
      };

      const metaReq = metaStore.getAll();
      metaReq.onsuccess = () => {
        const rows = Array.isArray(metaReq.result) ? metaReq.result : [];
        for (const row of rows) {
          if (row && (row.storedAt ?? row.lastUsedAt ?? 0) <= clearBeforeMs) {
            metaStore.delete(row.hash);
            audioStore.delete(row.hash);
          }
        }
      };

      const nfReq = notFoundStore.getAll();
      nfReq.onsuccess = () => {
        const rows = Array.isArray(nfReq.result) ? nfReq.result : [];
        for (const row of rows) {
          if (row && (row.storedAt ?? 0) <= clearBeforeMs) {
            notFoundStore.delete(row.hash);
          }
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IDB purge error'));
      tx.onabort = () => reject(new Error('IDB purge aborted'));
    }, { switchOnFail });
  }

  function openDb() {
    if (useMemoryFallback) {
      return Promise.reject(new Error('IndexedDB fallback active'));
    }
    if (dbPromise) {
      if (!hasPendingAudioClear()) {
        return dbPromise;
      }
      return dbPromise.then(async (db) => {
        if (hasPendingAudioClear()) {
          const cutoff = getPendingAudioClearBefore();
          await purgeRecordsBeforeOnDb(db, cutoff, { switchOnFail: true });
          setPendingAudioClear(false);
        }
        return db;
      });
    }

    dbPromise = (async () => {
      const db = await openRawDb({ switchOnFail: true });
      // 若先前清除權杖時 IndexedDB 無法清除而留下「待清除」標記，
      // 必須在讀取任何錄音之前先補清舊紀錄（不刪之後新下載的錄音），成功後才移除標記。
      if (hasPendingAudioClear()) {
        const cutoff = getPendingAudioClearBefore();
        await purgeRecordsBeforeOnDb(db, cutoff, { switchOnFail: true });
        setPendingAudioClear(false);
      }
      return db;
    })();

    dbPromise.catch(() => {});
    return dbPromise;
  }

  return {
    async getAudio(hash, now = Date.now()) {
      if (useMemoryFallback) return memoryFallback.getAudio(hash, now);
      try {
        const db = await openDb();
        return await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['audio', 'meta'], 'readwrite');
          const audioStore = tx.objectStore('audio');
          const metaStore = tx.objectStore('meta');
          let foundBuffer = null;

          const req = audioStore.get(hash);
          req.onsuccess = () => {
            const record = req.result;
            if (record && record.buffer) {
              foundBuffer = record.buffer;
              metaStore.put({
                hash,
                size: record.buffer.byteLength || 0,
                lastUsedAt: now,
                storedAt: record.storedAt ?? now,
              });
            }
          };

          tx.oncomplete = () => resolve(foundBuffer ? wrapAudioBlob(foundBuffer) : null);
          tx.onerror = () => reject(tx.error || new Error('IDB getAudio error'));
          tx.onabort = () => reject(new Error('IDB getAudio aborted'));
        });
      } catch {
        return memoryFallback.getAudio(hash, now);
      }
    },

    async touchAudio(hash, now = Date.now()) {
      if (useMemoryFallback) return memoryFallback.touchAudio(hash, now);
      try {
        const db = await openDb();
        await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['meta'], 'readwrite');
          const metaStore = tx.objectStore('meta');
          const req = metaStore.get(hash);
          req.onsuccess = () => {
            if (req.result) {
              metaStore.put({ ...req.result, lastUsedAt: now });
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IDB touchAudio error'));
          tx.onabort = () => reject(new Error('IDB touchAudio aborted'));
        });
      } catch {
        await memoryFallback.touchAudio(hash, now);
      }
    },

    async putAudio(hash, buffer, now = Date.now()) {
      const size = buffer ? buffer.byteLength : 0;
      if (!size || size > maxBytes) return;
      if (useMemoryFallback) return memoryFallback.putAudio(hash, buffer, now);
      try {
        const clearBefore = getPendingAudioClearBefore();
        const storedAt = clearBefore && now <= clearBefore ? clearBefore + 1 : now;
        const db = await openDb();
        await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['audio', 'meta', 'notFound'], 'readwrite');
          const audioStore = tx.objectStore('audio');
          const metaStore = tx.objectStore('meta');
          const notFoundStore = tx.objectStore('notFound');

          audioStore.put({ hash, buffer, storedAt });
          metaStore.put({ hash, size, lastUsedAt: now, storedAt });
          notFoundStore.delete(hash);

          const allReq = metaStore.getAll();
          allReq.onsuccess = () => {
            const allMeta = Array.isArray(allReq.result) ? allReq.result : [];
            let total = 0;
            for (const item of allMeta) {
              total += Number(item?.size) || 0;
            }
            if (total > maxBytes) {
              const victims = allMeta
                .filter((item) => item && item.hash !== hash)
                .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
              for (const victim of victims) {
                if (total <= maxBytes) break;
                audioStore.delete(victim.hash);
                metaStore.delete(victim.hash);
                total -= Number(victim.size) || 0;
              }
            }
          };

          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IDB putAudio error'));
          tx.onabort = () => reject(new Error('IDB putAudio aborted'));
        });
      } catch {
        await memoryFallback.putAudio(hash, buffer, now);
      }
    },

    async deleteAudio(hash) {
      if (useMemoryFallback) return memoryFallback.deleteAudio(hash);
      try {
        const db = await openDb();
        await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['audio', 'meta'], 'readwrite');
          tx.objectStore('audio').delete(hash);
          tx.objectStore('meta').delete(hash);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IDB deleteAudio error'));
          tx.onabort = () => reject(new Error('IDB deleteAudio aborted'));
        });
      } catch {
        await memoryFallback.deleteAudio(hash);
      }
    },

    async isNotFound(hash, todayStr) {
      if (useMemoryFallback) return memoryFallback.isNotFound(hash, todayStr);
      try {
        const db = await openDb();
        return await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['notFound'], 'readwrite');
          const store = tx.objectStore('notFound');
          let matched = false;
          const req = store.get(hash);
          req.onsuccess = () => {
            const rec = req.result;
            if (rec && rec.date) {
              if (rec.date === todayStr) {
                matched = true;
              } else {
                store.delete(hash);
              }
            }
          };
          tx.oncomplete = () => resolve(matched);
          tx.onerror = () => reject(tx.error || new Error('IDB isNotFound error'));
          tx.onabort = () => reject(new Error('IDB isNotFound aborted'));
        });
      } catch {
        return memoryFallback.isNotFound(hash, todayStr);
      }
    },

    async markNotFound(hash, todayStr, now = Date.now()) {
      if (useMemoryFallback) return memoryFallback.markNotFound(hash, todayStr);
      try {
        const clearBefore = getPendingAudioClearBefore();
        const storedAt = clearBefore && now <= clearBefore ? clearBefore + 1 : now;
        const db = await openDb();
        await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['notFound'], 'readwrite');
          tx.objectStore('notFound').put({ hash, date: todayStr, storedAt });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IDB markNotFound error'));
          tx.onabort = () => reject(new Error('IDB markNotFound aborted'));
        });
      } catch {
        await memoryFallback.markNotFound(hash, todayStr);
      }
    },

    async clearAll(clearBefore = Date.now()) {
      await memoryFallback.clearAll();
      deleteLegacyDb();
      // 即使本次開啟已改用記憶體保存，仍必須嘗試清除真正的 IndexedDB 資料庫內容（AC-10）；
      // 若當下無法清除，記下「待清除」標記與時間點，下次補清只清舊錄音，不刪之後新下載的錄音（T-008 #23）。
      setPendingAudioClear(true, clearBefore);
      let tempDb = null;
      try {
        const db = useMemoryFallback || !dbPromise
          ? (tempDb = await openRawDb({ switchOnFail: false }))
          : await dbPromise;
        await clearStoresOnDb(db, { switchOnFail: false });
        setPendingAudioClear(false);
      } catch {
        // 保留待清除標記與時間點，待下次補清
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

    async getStats() {
      if (useMemoryFallback) return memoryFallback.getStats();
      try {
        const db = await openDb();
        return await runWithTimeout((resolve, reject) => {
          const tx = db.transaction(['meta'], 'readonly');
          let result = { count: 0, totalBytes: 0 };
          const req = tx.objectStore('meta').getAll();
          req.onsuccess = () => {
            const allMeta = Array.isArray(req.result) ? req.result : [];
            let totalBytes = 0;
            for (const item of allMeta) {
              totalBytes += Number(item?.size) || 0;
            }
            result = { count: allMeta.length, totalBytes };
          };
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error || new Error('IDB getStats error'));
          tx.onabort = () => reject(new Error('IDB getStats aborted'));
        });
      } catch {
        return memoryFallback.getStats();
      }
    },

    isUsingMemoryFallback: () => useMemoryFallback,
  };
}

// ---------- GitHub Contents API 讀取錄音 ----------

export async function fetchAudioFromGitHub(hash, token, {
  timeoutMs = DEFAULT_AUDIO_FETCH_TIMEOUT_MS,
  signal: externalSignal,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token || typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'unavailable' };
  }

  const url = buildAudioApiUrl(hash);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  let rejectTimeout = null;

  const onExternalAbort = () => {
    try {
      controller?.abort();
    } catch {
      // ignore
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      return { ok: false, reason: 'aborted' };
    }
    externalSignal.addEventListener?.('abort', onExternalAbort, { once: true });
  }

  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_AUDIO_FETCH_TIMEOUT_MS;

  timer = setTimeout(() => {
    timedOut = true;
    try {
      controller?.abort();
    } catch {
      // ignore
    }
    const err = new Error('Audio fetch timeout');
    err.name = 'TimeoutError';
    rejectTimeout(err);
  }, effectiveTimeout);

  try {
    const res = await Promise.race([
      fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.raw+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        cache: 'no-store',
        signal: controller?.signal,
      }),
      timeoutPromise,
    ]);

    if (!res) {
      return { ok: false, reason: 'network_error' };
    }

    if (res.status === 404) {
      return { ok: false, reason: 'not_found', status: 404 };
    }
    if (res.status === 401) {
      return { ok: false, reason: 'auth_error', status: 401 };
    }
    if (res.status === 403 || res.status === 429) {
      return { ok: false, reason: 'rate_limit', status: res.status };
    }
    if (!res.ok) {
      return { ok: false, reason: 'http_error', status: res.status };
    }

    // 回應 Content-Type 是 application/vnd.github.raw+json，必須取 arrayBuffer 並重包成 audio/mpeg Blob
    const buffer = await Promise.race([
      res.arrayBuffer(),
      timeoutPromise,
    ]);

    if (!buffer || buffer.byteLength === 0) {
      return { ok: false, reason: 'empty' };
    }

    const blob = wrapAudioBlob(buffer);
    return { ok: true, buffer, blob };
  } catch (err) {
    if (externalSignal?.aborted || err?.name === 'AbortError') {
      return { ok: false, reason: timedOut ? 'timeout' : 'aborted' };
    }
    if (timedOut || err?.name === 'TimeoutError') {
      return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'network_error' };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (externalSignal) {
      externalSignal.removeEventListener?.('abort', onExternalAbort);
    }
  }
}

// ---------- 播放器與預先下載管理器 ----------

function isBrowserOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function getAudioConstructor() {
  if (typeof window !== 'undefined' && typeof window.Audio === 'function') {
    return window.Audio;
  }
  if (typeof Audio === 'function') {
    return Audio;
  }
  return null;
}

export function isRecordedAudioSupported() {
  return Boolean(
    getAudioConstructor()
    && typeof Blob !== 'undefined'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function',
  );
}

export function isAnyPronunciationSupported() {
  return isSpeechSupported() || isRecordedAudioSupported();
}

export function createAudioManager({
  store = null,
  maxBytes = MAX_AUDIO_CACHE_BYTES,
  idbTimeoutMs = DEFAULT_IDB_TIMEOUT_MS,
  maxConcurrent = MAX_CONCURRENT_AUDIO_FETCHES,
  timeoutMs = DEFAULT_AUDIO_FETCH_TIMEOUT_MS,
  playStartTimeoutMs = DEFAULT_PLAY_START_TIMEOUT_MS,
  errorCooldownMs = DEFAULT_ERROR_COOLDOWN_MS,
  transientCooldownMs = Math.min(errorCooldownMs, DEFAULT_TRANSIENT_COOLDOWN_MS),
  userFetchTimeoutMs = DEFAULT_USER_FETCH_TIMEOUT_MS,
  userWaitMs = DEFAULT_USER_WAIT_MS,
  userRetryDelayMs = DEFAULT_USER_RETRY_DELAY_MS,
  getToday = getTodayDateStr,
  nowFn = () => Date.now(),
  fetchImpl = null,
} = {}) {
  const audioStore = store || createIndexedDBAudioStore({ maxBytes, timeoutMs: idbTimeoutMs });
  const memoryBlobs = new Map(); // hash -> Blob（按存取順序維護 LRU）
  const memoryNotFound = new Map(); // hash -> dateStr
  const badFileRetriedToday = new Map(); // hash -> dateStr（同一筆壞檔當天最多重抓一次）
  const inFlight = new Map(); // hash -> { controller, promise }
  let pendingQueue = []; // [{ hash, token }]（僅放本機沒有、需網路下載的項目）
  let activeFetchCount = 0;
  const userFetches = new Map(); // hash -> Promise（使用者正在等的下載，不受背景名額與暫停限制）
  let resumeTimer = null;

  let sharedAudio = null;
  let activeObjectUrl = null;
  let activeOnEnd = null;
  let playStartTimer = null;
  let playbackSeq = 0;
  let cacheEpoch = 0;
  let prefetchEpoch = 0;
  let authFailedToken = null;
  let rateLimitBackoffUntil = 0; // 403 / 429：收到 online 事件仍須等滿冷卻時間
  let transientBackoffUntil = 0; // 5xx / 逾時 / 斷線：收到 online 事件可解除

  function setMemoryBlob(hash, blob) {
    if (!blob) return;
    const mpegBlob = wrapAudioBlob(blob);
    if (!mpegBlob) return;
    if (memoryBlobs.has(hash)) {
      memoryBlobs.delete(hash);
    }
    memoryBlobs.set(hash, mpegBlob);
    while (memoryBlobs.size > MAX_MEMORY_BLOBS) {
      const oldestKey = memoryBlobs.keys().next().value;
      memoryBlobs.delete(oldestKey);
    }
  }

  function getMemoryBlob(hash) {
    const blob = memoryBlobs.get(hash);
    if (!blob) return null;
    memoryBlobs.delete(hash);
    memoryBlobs.set(hash, blob);
    return blob;
  }

  function getOrCreateSharedAudio() {
    if (sharedAudio) return sharedAudio;
    const AudioCtor = getAudioConstructor();
    if (!AudioCtor) return null;
    sharedAudio = new AudioCtor();
    return sharedAudio;
  }

  function clearPlayStartTimer() {
    if (playStartTimer !== null) {
      clearTimeout(playStartTimer);
      playStartTimer = null;
    }
  }

  function revokeActiveObjectUrl() {
    if (activeObjectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(activeObjectUrl);
      } catch {
        // ignore
      }
    }
    activeObjectUrl = null;
  }

  function resetSharedAudioElement() {
    clearPlayStartTimer();
    if (sharedAudio) {
      sharedAudio.onended = null;
      sharedAudio.onerror = null;
      sharedAudio.onpause = null;
      sharedAudio.onplay = null;
      try {
        sharedAudio.pause?.();
      } catch {
        // ignore
      }
      try {
        sharedAudio.currentTime = 0;
      } catch {
        // ignore
      }
      try {
        sharedAudio.src = '';
      } catch {
        // ignore
      }
    }
    revokeActiveObjectUrl();
  }

  function finishActiveOnEnd() {
    clearPlayStartTimer();
    const cb = activeOnEnd;
    activeOnEnd = null;
    if (typeof cb === 'function') {
      try {
        cb();
      } catch {
        // ignore
      }
    }
  }

  function stop() {
    playbackSeq += 1;
    resetSharedAudioElement();
    stopSpeaking();
    finishActiveOnEnd();
  }

  /**
   * 切換到範例模式、英式或無權杖時，立即清空等待中佇列並取消進行中下載。
   */
  function cancelPrefetch() {
    prefetchEpoch += 1;
    pendingQueue = [];
    clearTimeout(resumeTimer);
    resumeTimer = null;
    for (const entry of inFlight.values()) {
      try {
        entry.controller?.abort();
      } catch {
        // ignore
      }
    }
    inFlight.clear();
  }

  /**
   * 網路恢復（online 事件）：解除因斷線或逾時造成的暫停，403／429 的暫停仍須等滿時間。
   */
  function handleOnline() {
    transientBackoffUntil = 0;
  }

  function isNotFoundInMemory(hash, todayStr) {
    const dateStr = memoryNotFound.get(hash);
    if (!dateStr) return false;
    if (dateStr === todayStr) return true;
    memoryNotFound.delete(hash);
    return false;
  }

  function canQueueFetch(token) {
    if (!token) return false;
    if (isBrowserOffline()) return false;
    return !(authFailedToken && authFailedToken === token);
  }

  function backoffRemainingMs() {
    return Math.max(0, rateLimitBackoffUntil - nowFn(), transientBackoffUntil - nowFn());
  }

  function canFetchFromNetwork(token) {
    return canQueueFetch(token) && backoffRemainingMs() === 0;
  }

  // 暫停期間佇列保留，時間到再接著抓
  function scheduleResume() {
    if (resumeTimer !== null || pendingQueue.length === 0) return;
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      pumpFetchQueue();
    }, backoffRemainingMs() + 10);
    resumeTimer?.unref?.();
  }

  function enqueueNetworkFetch(hash, token, { front = false } = {}) {
    if (!hash || !token) return;
    if (memoryBlobs.has(hash) || inFlight.has(hash)) return;
    if (isNotFoundInMemory(hash, getToday())) return;
    if (!canQueueFetch(token)) return;
    if (pendingQueue.some((item) => item.hash === hash)) return;

    if (front) {
      pendingQueue.unshift({ hash, token });
    } else {
      pendingQueue.push({ hash, token });
    }
    pumpFetchQueue();
  }

  function pumpFetchQueue() {
    if (backoffRemainingMs() > 0) {
      scheduleResume();
      return;
    }
    while (activeFetchCount < maxConcurrent && pendingQueue.length > 0) {
      const next = pendingQueue.shift();
      if (!next) break;
      const { hash, token } = next;

      if (memoryBlobs.has(hash) || inFlight.has(hash) || userFetches.has(hash)) {
        continue;
      }

      const todayStr = getToday();
      if (isNotFoundInMemory(hash, todayStr)) {
        continue;
      }

      if (!canFetchFromNetwork(token)) {
        continue;
      }

      startSingleFetch(hash, token);
    }
  }

  function startSingleFetch(hash, token) {
    const cEpoch = cacheEpoch;
    const pEpoch = prefetchEpoch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeFetchCount += 1;

    const taskPromise = (async () => {
      try {
        if (cEpoch !== cacheEpoch || pEpoch !== prefetchEpoch) return;
        if (memoryBlobs.has(hash) || !canFetchFromNetwork(token)) return;

        const todayStr = getToday();
        const result = await fetchAudioFromGitHub(hash, token, {
          timeoutMs,
          signal: controller?.signal,
          fetchImpl: fetchImpl || globalThis.fetch,
        });

        if (cEpoch !== cacheEpoch || pEpoch !== prefetchEpoch) return;

        if (result.ok && result.buffer && result.blob) {
          setMemoryBlob(hash, result.blob);
          await audioStore.putAudio(hash, result.buffer, nowFn());
        } else if (result.reason === 'not_found') {
          memoryNotFound.set(hash, todayStr);
          await audioStore.markNotFound(hash, todayStr);
        } else if (result.reason === 'auth_error') {
          authFailedToken = token;
          pendingQueue = [];
        } else if (result.reason === 'rate_limit') {
          // 403 / 429：須等滿冷卻時間（不受 online 事件解除）
          rateLimitBackoffUntil = nowFn() + errorCooldownMs;
          pendingQueue = [];
        } else if (
          result.reason === 'http_error'
          || result.reason === 'timeout'
          || result.reason === 'network_error'
        ) {
          // 5xx、逾時或連線失敗：暫停冷卻，收到 online 事件可解除
          transientBackoffUntil = nowFn() + transientCooldownMs;
        }
      } catch {
        // 預先下載失敗一律靜默略過，播放時會自動退回內建語音
      } finally {
        if (inFlight.get(hash)?.promise === taskPromise) {
          inFlight.delete(hash);
        }
        activeFetchCount = Math.max(0, activeFetchCount - 1);
        if (cEpoch === cacheEpoch && pEpoch === prefetchEpoch) {
          pumpFetchQueue();
        }
      }
    })();

    inFlight.set(hash, { controller, promise: taskPromise });
  }

  /**
   * 預熱與預先下載目前卡片與接下來 3 張的單字與每一行例句（T-012 #6, #9）：
   * 1. 不再讀取整個例句欄的合併錄音，並略過純斜線分隔線。
   * 2. 本機預熱（IndexedDB → 記憶體）完全獨立，不受暫停、離線、權杖失效或 2 個下載名額限制。
   * 3. 目前這張卡優先：先完成目前卡片的本機檢查並優先排入網路下載佇列，再依序排入接下來 3 張。
   */
  function prefetchCards(cards, { token = '', mode = 'github', accent = 'en-US' } = {}) {
    if (mode !== 'github' || !token || accent !== 'en-US') {
      cancelPrefetch();
      return;
    }

    const slice = Array.isArray(cards) ? cards.slice(0, PREFETCH_CARD_COUNT) : [];
    const seen = new Set();
    const cardHashGroups = [];

    for (const card of slice) {
      if (!card) continue;
      const cardHashes = [];
      const texts = [card.word, ...extractExampleSentenceLines(card.example)];
      for (const rawText of texts) {
        const hash = computeAudioHash(rawText);
        if (hash && !seen.has(hash)) {
          seen.add(hash);
          cardHashes.push(hash);
        }
      }
      if (cardHashes.length > 0) {
        cardHashGroups.push(cardHashes);
      }
    }

    pendingQueue = [];
    if (cardHashGroups.length === 0) {
      return;
    }

    const cEpoch = cacheEpoch;
    const pEpoch = prefetchEpoch;

    // 階段一：本機預熱（IndexedDB → 記憶體）全部立即並行啟動，不受 2 個網路下載上限限制
    const checkHashLocal = async (hash) => {
      if (memoryBlobs.has(hash)) return { hash, needFetch: false };
      try {
        const cachedBlob = await audioStore.getAudio(hash, nowFn());
        if (cEpoch !== cacheEpoch || pEpoch !== prefetchEpoch) {
          return { hash, needFetch: false };
        }
        if (cachedBlob) {
          setMemoryBlob(hash, cachedBlob);
          return { hash, needFetch: false };
        }

        const todayStr = getToday();
        if (isNotFoundInMemory(hash, todayStr)) {
          return { hash, needFetch: false };
        }
        const cachedNotFound = await audioStore.isNotFound(hash, todayStr);
        if (cEpoch !== cacheEpoch || pEpoch !== prefetchEpoch) {
          return { hash, needFetch: false };
        }
        if (cachedNotFound) {
          memoryNotFound.set(hash, todayStr);
          return { hash, needFetch: false };
        }
        return { hash, needFetch: true };
      } catch {
        return { hash, needFetch: false };
      }
    };

    const groupCheckPromises = cardHashGroups.map((group) => Promise.all(group.map(checkHashLocal)));

    // 階段二：嚴格依卡片順序排入網路下載佇列，確保目前這張（第 0 組）永遠優先於後續 3 張
    (async () => {
      for (const groupPromise of groupCheckPromises) {
        const results = await groupPromise;
        if (cEpoch !== cacheEpoch || pEpoch !== prefetchEpoch) return;
        for (const item of results) {
          if (item && item.needFetch) {
            enqueueNetworkFetch(item.hash, token);
          }
        }
      }
    })();
  }

  function handleCorruptAudio(hash, token) {
    const todayStr = getToday();
    memoryBlobs.delete(hash);
    audioStore.deleteAudio(hash).catch(() => {});

    const alreadyRetriedToday = badFileRetriedToday.get(hash) === todayStr;
    if (alreadyRetriedToday) {
      // 同一筆壞檔當天已重抓過一次仍播不出來，記為當日不可用，隔天再試
      memoryNotFound.set(hash, todayStr);
      audioStore.markNotFound(hash, todayStr).catch(() => {});
      return;
    }

    badFileRetriedToday.set(hash, todayStr);
    enqueueNetworkFetch(hash, token, { front: true });
  }

  function userFetch(hash, token, timeout) {
    let task = userFetches.get(hash);
    if (task) return task;
    const cEpoch = cacheEpoch;
    task = (async () => {
      const result = await fetchAudioFromGitHub(hash, token, {
        timeoutMs: timeout,
        fetchImpl: fetchImpl || globalThis.fetch,
      });
      if (cEpoch !== cacheEpoch) return { ok: false, reason: 'aborted' };
      if (result.ok) {
        setMemoryBlob(hash, result.blob);
        transientBackoffUntil = 0;
        await audioStore.putAudio(hash, result.buffer, nowFn());
      } else if (result.reason === 'not_found') {
        const todayStr = getToday();
        memoryNotFound.set(hash, todayStr);
        await audioStore.markNotFound(hash, todayStr);
      } else if (result.reason === 'auth_error') {
        authFailedToken = token;
      } else if (result.reason === 'rate_limit') {
        rateLimitBackoffUntil = nowFn() + errorCooldownMs;
      }
      return result;
    })().catch(() => ({ ok: false, reason: 'network_error' }))
      .finally(() => userFetches.delete(hash));
    userFetches.set(hash, task);
    return task;
  }

  /**
   * 使用者按下後等錄音：依序看本機保存、進行中的背景下載、自己下載（失敗重試）。
   * 回傳 { blob } 或 { reason }；使用者已改按別的（isStale）就不再重試。
   */
  async function waitForRecording(hash, token, isStale) {
    const startedAt = Date.now();
    const stored = await audioStore.getAudio(hash, nowFn()).catch(() => null);
    if (stored) {
      setMemoryBlob(hash, stored);
      return { blob: getMemoryBlob(hash) };
    }
    if (await audioStore.isNotFound(hash, getToday()).catch(() => false)) {
      memoryNotFound.set(hash, getToday());
      return { reason: 'missing' };
    }
    pendingQueue = pendingQueue.filter((item) => item.hash !== hash);
    await inFlight.get(hash)?.promise;

    for (let attempt = 1; attempt <= USER_FETCH_ATTEMPTS; attempt += 1) {
      const ready = getMemoryBlob(hash);
      if (ready) return { blob: ready };
      if (isNotFoundInMemory(hash, getToday())) return { reason: 'missing' };
      if (isStale()) return { reason: 'stale' };
      if (isBrowserOffline()) return { reason: 'offline' };
      if (authFailedToken === token) return { reason: 'auth' };
      if (nowFn() < rateLimitBackoffUntil) return { reason: 'busy' };
      const remaining = userWaitMs - (Date.now() - startedAt);
      if (remaining <= 0) break;
      const result = await userFetch(hash, token, Math.min(userFetchTimeoutMs, remaining));
      if (result.ok) return { blob: result.blob };
      if (result.reason === 'not_found') return { reason: 'missing' };
      if (result.reason === 'auth_error') return { reason: 'auth' };
      if (result.reason === 'rate_limit') return { reason: 'busy' };
      if (attempt < USER_FETCH_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, userRetryDelayMs));
      }
    }
    return { reason: isBrowserOffline() ? 'offline' : 'failed' };
  }

  /**
   * 播放指定文字：
   * - 記憶體有錄音就同步播放。
   * - 應該有錄音但還沒抓到（T-019）：呼叫 onLoading 並等錄音，不改用手機語音；
   *   抓不到時用 onNotice 說明原因。確定沒有錄音（404）才用手機語音。
   * - expectRecording=false（單字庫沒有的字）維持立即用手機語音。
   * - 使用者改按別的或換卡（stop）後，晚到的錄音只保存、不播出。絕不兩個聲音同時出現。
   */
  function speak(text, {
    lang = 'en-US',
    rate = 1.0,
    token = '',
    mode = 'github',
    onStart,
    onEnd,
    onLoading,
    onNotice,
    expectRecording = true,
  } = {}) {
    const cleaned = normalizeAudioText(text);
    if (!cleaned) return false;

    stop();
    const seq = playbackSeq;
    const clampedRate = Math.min(Math.max(Number.isFinite(Number(rate)) ? Number(rate) : 1.0, 0.5), 1.5);
    let fellBack = false;

    const triggerSpeechFallback = () => {
      if (seq !== playbackSeq || fellBack) return false;
      fellBack = true;
      resetSharedAudioElement();
      finishActiveOnEnd();
      if (!isSpeechSupported()) {
        return false;
      }
      activeOnEnd = typeof onEnd === 'function' ? onEnd : null;
      const ok = speakText(cleaned, {
        lang,
        rate: clampedRate,
        onStart: () => {
          if (seq === playbackSeq && typeof onStart === 'function') {
            onStart();
          }
        },
        onEnd: () => {
          if (seq === playbackSeq) {
            finishActiveOnEnd();
          }
        },
      });
      if (!ok) {
        finishActiveOnEnd();
      }
      return ok;
    };

    let deferred = false;
    const notify = (key) => {
      if (typeof onNotice === 'function') onNotice(AUDIO_NOTICES[key], key);
    };
    const giveUp = (key) => {
      if (seq !== playbackSeq) return false;
      resetSharedAudioElement();
      finishActiveOnEnd();
      notify(key);
      return false;
    };
    // 等過錄音後播不出來就請使用者再按一次；點擊當下就有錄音卻播不出來（壞檔等）維持原本的手機語音
    const onPlayFailed = () => (deferred ? giveUp('again') : triggerSpeechFallback());

    const playBlobNow = (blob, hash) => {
      if (seq !== playbackSeq) return false;
      const audio = getOrCreateSharedAudio();
      if (!audio || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return triggerSpeechFallback();
      }

      const mpegBlob = wrapAudioBlob(blob);
      if (!mpegBlob) {
        return triggerSpeechFallback();
      }

      resetSharedAudioElement();
      activeObjectUrl = URL.createObjectURL(mpegBlob);
      audio.src = activeObjectUrl;
      try {
        audio.currentTime = 0;
      } catch {
        // ignore
      }
      audio.playbackRate = clampedRate;
      audio.defaultPlaybackRate = clampedRate;
      audio.preservesPitch = true;
      audio.webkitPreservesPitch = true;
      audio.mozPreservesPitch = true;

      activeOnEnd = typeof onEnd === 'function' ? onEnd : null;
      if (typeof onStart === 'function') {
        try {
          onStart();
        } catch {
          // ignore
        }
      }

      let playSettled = false;

      audio.onended = () => {
        playSettled = true;
        if (seq === playbackSeq) {
          finishActiveOnEnd();
        }
      };
      audio.onpause = () => {
        if (seq === playbackSeq) {
          finishActiveOnEnd();
        }
      };
      audio.onerror = () => {
        playSettled = true;
        if (seq === playbackSeq) {
          handleCorruptAudio(hash, token);
          onPlayFailed();
        }
      };

      const effectivePlayTimeout = Number.isFinite(playStartTimeoutMs) && playStartTimeoutMs > 0
        ? playStartTimeoutMs
        : DEFAULT_PLAY_START_TIMEOUT_MS;

      playStartTimer = setTimeout(() => {
        if (seq !== playbackSeq || playSettled) return;
        playSettled = true;
        resetSharedAudioElement();
        onPlayFailed();
      }, effectivePlayTimeout);

      try {
        const playResult = audio.play();
        if (playResult && typeof playResult.then === 'function') {
          playResult.then(() => {
            if (seq !== playbackSeq || playSettled) {
              // 逾時已退回或已換卡／停止，晚到的錄音絕不可再出聲
              try {
                audio.pause?.();
                audio.src = '';
              } catch {
                // ignore
              }
              return;
            }
            playSettled = true;
            clearPlayStartTimer();
          }).catch((err) => {
            if (seq !== playbackSeq || playSettled) return;
            playSettled = true;
            clearPlayStartTimer();
            const errName = err && typeof err.name === 'string' ? err.name : '';
            // 使用者手勢限制（NotAllowedError）或主動中止（AbortError）不可刪檔；解碼／格式錯誤才刪壞檔
            if (errName !== 'NotAllowedError' && errName !== 'AbortError') {
              handleCorruptAudio(hash, token);
            }
            onPlayFailed();
          });
        } else {
          playSettled = true;
          clearPlayStartTimer();
        }
        return true;
      } catch (err) {
        playSettled = true;
        clearPlayStartTimer();
        const errName = err && typeof err.name === 'string' ? err.name : '';
        if (errName !== 'NotAllowedError' && errName !== 'AbortError') {
          handleCorruptAudio(hash, token);
        }
        return onPlayFailed();
      }
    };

    // 範例模式、無權杖、英式英文、或不支援 Audio 時一律同步用內建語音
    const canUseRecorded = mode === 'github'
      && Boolean(token)
      && lang === 'en-US'
      && isRecordedAudioSupported();

    if (!canUseRecorded) {
      return triggerSpeechFallback();
    }

    const hash = computeAudioHash(cleaned);
    if (!hash) {
      return triggerSpeechFallback();
    }

    // 1. 點擊當下只看記憶體：已就緒就同步於同一點擊事件直接觸發播放（符合 iOS Safari 手勢限制）
    const memBlob = getMemoryBlob(hash);
    if (memBlob) {
      audioStore.touchAudio(hash, nowFn()).catch(() => {});
      return playBlobNow(memBlob, hash);
    }

    // 2. 單字庫沒有的字、或確定沒有錄音：同步用手機語音
    if (!expectRecording || isNotFoundInMemory(hash, getToday())) {
      const spoke = triggerSpeechFallback();
      if (expectRecording) notify('missing');
      if (!isNotFoundInMemory(hash, getToday())) {
        const cEpoch = cacheEpoch;
        audioStore.getAudio(hash, nowFn()).then((storedBlob) => {
          if (cEpoch !== cacheEpoch) return;
          if (storedBlob) setMemoryBlob(hash, storedBlob);
          else enqueueNetworkFetch(hash, token, { front: true });
        }).catch(() => {});
      }
      return spoke;
    }

    // 3. 等錄音。先在點擊當下用同一個播放器播無聲片段，iPhone 才允許稍後播出
    deferred = true;
    const audio = getOrCreateSharedAudio();
    try {
      audio.src = SILENT_WAV;
      audio.play()?.catch?.(() => {});
    } catch {
      // ignore
    }
    activeOnEnd = typeof onEnd === 'function' ? onEnd : null;
    if (typeof onLoading === 'function') onLoading();

    waitForRecording(hash, token, () => seq !== playbackSeq).then(({ blob, reason }) => {
      if (seq !== playbackSeq) return;
      if (blob) {
        playBlobNow(blob, hash);
      } else if (reason === 'missing') {
        notify('missing');
        triggerSpeechFallback();
      } else {
        giveUp(reason);
      }
    }).catch(() => giveUp('failed'));

    return true;
  }

  /**
   * 清除本機權杖時一併刪除本機保存的所有錄音與 404 紀錄，並取消進行中下載。
   */
  async function clearCache() {
    cacheEpoch += 1;
    cancelPrefetch();
    stop();
    memoryBlobs.clear();
    memoryNotFound.clear();
    badFileRetriedToday.clear();
    authFailedToken = null;
    rateLimitBackoffUntil = 0;
    transientBackoffUntil = 0;
    await audioStore.clearAll();
  }

  return {
    prefetchCards,
    cancelPrefetch,
    handleOnline,
    speak,
    stop,
    clearCache,
    getSharedAudio: () => sharedAudio,
    getStore: () => audioStore,
    clearMemoryOnlyForTest: () => {
      memoryBlobs.clear();
      memoryNotFound.clear();
    },
  };
}
