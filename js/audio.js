/**
 * 錄音發音模組（T-006 / D-004）
 * - 從私人 vocab-data 以 Contents API（Accept: application/vnd.github.raw+json）讀取預錄美式女聲（af_heart）
 * - 使用 IndexedDB（退回 CacheStorage／記憶體）本機保存，上限 50 MB（LRU 淘汰），絕不寫入 localStorage
 * - 404 結果記到隔天，之後重新查詢以播到每日補錄的檔案
 * - 整個 App 共用單一 Audio 播放器；缺錄音、離線、權杖失效、限流、下載未完成或播放被拒時立即退回 Web Speech API
 */

import { DATA_OWNER, DATA_REPO } from './github.js';
import { getTodayDateStr } from './scheduler.js';
import { isSpeechSupported, speakText, stopSpeaking } from './speech.js';

export const AUDIO_VOICE = 'af_heart';
export const AUDIO_MIME_TYPE = 'audio/mpeg';
export const MAX_AUDIO_CACHE_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_CONCURRENT_AUDIO_FETCHES = 2;
export const PREFETCH_CARD_COUNT = 4; // 目前 1 張 + 接下來 3 張
export const DEFAULT_AUDIO_FETCH_TIMEOUT_MS = 15000;
export const AUDIO_IDB_NAME = 'vocab_app_audio_v1';
export const AUDIO_IDB_VERSION = 1;

const MAX_MEMORY_BLOBS = 40;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;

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

function sha256Hex(str) {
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

// ---------- 本機保存層（IndexedDB 為主，絕不寫入 localStorage） ----------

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
  idbFactory = typeof indexedDB !== 'undefined' ? indexedDB : null,
} = {}) {
  if (!idbFactory || typeof idbFactory.open !== 'function') {
    return createMemoryAudioStore({ maxBytes });
  }

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      try {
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
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          dbPromise = null;
          reject(req.error || new Error('IndexedDB open failed'));
        };
      } catch (err) {
        dbPromise = null;
        reject(err);
      }
    });
    return dbPromise;
  }

  return {
    async getAudio(hash, now = Date.now()) {
      try {
        const db = await openDb();
        return await new Promise((resolve) => {
          const tx = db.transaction(['audio', 'meta'], 'readwrite');
          const audioStore = tx.objectStore('audio');
          const metaStore = tx.objectStore('meta');
          let foundBuffer = null;

          const req = audioStore.get(hash);
          req.onsuccess = () => {
            const record = req.result;
            if (record && record.buffer) {
              foundBuffer = record.buffer;
              metaStore.put({ hash, size: record.buffer.byteLength || 0, lastUsedAt: now });
            }
          };

          tx.oncomplete = () => resolve(foundBuffer ? wrapAudioBlob(foundBuffer) : null);
          tx.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        });
      } catch {
        return null;
      }
    },

    async touchAudio(hash, now = Date.now()) {
      try {
        const db = await openDb();
        await new Promise((resolve) => {
          const tx = db.transaction(['meta'], 'readwrite');
          const metaStore = tx.objectStore('meta');
          const req = metaStore.get(hash);
          req.onsuccess = () => {
            if (req.result) {
              metaStore.put({ ...req.result, lastUsedAt: now });
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {
        // ignore
      }
    },

    async putAudio(hash, buffer, now = Date.now()) {
      const size = buffer ? buffer.byteLength : 0;
      if (!size || size > maxBytes) return;
      try {
        const db = await openDb();
        await new Promise((resolve) => {
          const tx = db.transaction(['audio', 'meta', 'notFound'], 'readwrite');
          const audioStore = tx.objectStore('audio');
          const metaStore = tx.objectStore('meta');
          const notFoundStore = tx.objectStore('notFound');

          audioStore.put({ hash, buffer });
          metaStore.put({ hash, size, lastUsedAt: now });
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
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {
        // 本機儲存空間不足或受限時靜默略過，絕不影響單字資料
      }
    },

    async isNotFound(hash, todayStr) {
      try {
        const db = await openDb();
        return await new Promise((resolve) => {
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
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        });
      } catch {
        return false;
      }
    },

    async markNotFound(hash, todayStr) {
      try {
        const db = await openDb();
        await new Promise((resolve) => {
          const tx = db.transaction(['notFound'], 'readwrite');
          tx.objectStore('notFound').put({ hash, date: todayStr });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {
        // ignore
      }
    },

    async clearAll() {
      try {
        const db = await openDb();
        await new Promise((resolve) => {
          const tx = db.transaction(['audio', 'meta', 'notFound'], 'readwrite');
          tx.objectStore('audio').clear();
          tx.objectStore('meta').clear();
          tx.objectStore('notFound').clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {
        // ignore
      }
    },

    async getStats() {
      try {
        const db = await openDb();
        return await new Promise((resolve) => {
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
          tx.onerror = () => resolve({ count: 0, totalBytes: 0 });
          tx.onabort = () => resolve({ count: 0, totalBytes: 0 });
        });
      } catch {
        return { count: 0, totalBytes: 0 };
      }
    },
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
  maxConcurrent = MAX_CONCURRENT_AUDIO_FETCHES,
  timeoutMs = DEFAULT_AUDIO_FETCH_TIMEOUT_MS,
  getToday = getTodayDateStr,
  nowFn = () => Date.now(),
  fetchImpl = null,
} = {}) {
  const audioStore = store || createIndexedDBAudioStore({ maxBytes });
  const memoryBlobs = new Map(); // hash -> Blob（按存取順序維護 LRU）
  const memoryNotFound = new Map(); // hash -> dateStr
  const inFlight = new Map(); // hash -> { controller, promise }
  let pendingQueue = []; // [{ hash, token }]
  let activeFetchCount = 0;

  let sharedAudio = null;
  let activeObjectUrl = null;
  let activeOnEnd = null;
  let playbackSeq = 0;
  let cacheEpoch = 0;
  let authFailedToken = null;
  let rateLimitUntil = 0;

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
    if (sharedAudio) {
      sharedAudio.onended = null;
      sharedAudio.onerror = null;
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

  function isNotFoundInMemory(hash, todayStr) {
    const dateStr = memoryNotFound.get(hash);
    if (!dateStr) return false;
    if (dateStr === todayStr) return true;
    memoryNotFound.delete(hash);
    return false;
  }

  function canFetchFromNetwork(token) {
    if (!token) return false;
    if (isBrowserOffline()) return false;
    if (authFailedToken && authFailedToken === token) return false;
    if (rateLimitUntil && nowFn() < rateLimitUntil) return false;
    return true;
  }

  function pumpFetchQueue() {
    while (activeFetchCount < maxConcurrent && pendingQueue.length > 0) {
      const next = pendingQueue.shift();
      if (!next) break;
      const { hash, token } = next;

      if (memoryBlobs.has(hash) || inFlight.has(hash)) {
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
    const epoch = cacheEpoch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeFetchCount += 1;

    const taskPromise = (async () => {
      try {
        const todayStr = getToday();
        // 先查本機持久保存與 404 紀錄，避免重複向 GitHub 下載
        const cachedBlob = await audioStore.getAudio(hash, nowFn());
        if (epoch !== cacheEpoch) return;
        if (cachedBlob) {
          setMemoryBlob(hash, cachedBlob);
          return;
        }

        const cachedNotFound = await audioStore.isNotFound(hash, todayStr);
        if (epoch !== cacheEpoch) return;
        if (cachedNotFound) {
          memoryNotFound.set(hash, todayStr);
          return;
        }

        if (!canFetchFromNetwork(token)) {
          return;
        }

        const result = await fetchAudioFromGitHub(hash, token, {
          timeoutMs,
          signal: controller?.signal,
          fetchImpl: fetchImpl || globalThis.fetch,
        });

        if (epoch !== cacheEpoch) return;

        if (result.ok && result.buffer && result.blob) {
          setMemoryBlob(hash, result.blob);
          await audioStore.putAudio(hash, result.buffer, nowFn());
        } else if (result.reason === 'not_found') {
          memoryNotFound.set(hash, todayStr);
          await audioStore.markNotFound(hash, todayStr);
        } else if (result.reason === 'auth_error') {
          authFailedToken = token;
        } else if (result.reason === 'rate_limit') {
          rateLimitUntil = nowFn() + RATE_LIMIT_COOLDOWN_MS;
        }
      } catch {
        // 預先下載失敗一律靜默略過，播放時會自動退回內建語音
      } finally {
        inFlight.delete(hash);
        activeFetchCount = Math.max(0, activeFetchCount - 1);
        pumpFetchQueue();
      }
    })();

    inFlight.set(hash, { controller, promise: taskPromise });
  }

  /**
   * 預先下載目前卡片與接下來 3 張的單字與例句（同時最多 2 個請求）。
   * 離線時仍會將本機已保存的錄音預熱進記憶體，讓點按時同步出聲。
   */
  function prefetchCards(cards, { token = '', mode = 'github', accent = 'en-US' } = {}) {
    if (mode !== 'github' || !token || accent !== 'en-US') {
      pendingQueue = [];
      return;
    }

    const slice = Array.isArray(cards) ? cards.slice(0, PREFETCH_CARD_COUNT) : [];
    const seen = new Set();
    const hashes = [];

    for (const card of slice) {
      if (!card) continue;
      for (const rawText of [card.word, card.example]) {
        const hash = computeAudioHash(rawText);
        if (hash && !seen.has(hash)) {
          seen.add(hash);
          hashes.push(hash);
        }
      }
    }

    if (hashes.length === 0) {
      pendingQueue = [];
      return;
    }

    const epoch = cacheEpoch;
    const nextQueue = [];
    for (const hash of hashes) {
      if (memoryBlobs.has(hash)) continue;
      if (isBrowserOffline()) {
        // 離線時只從本機保存預熱進記憶體，絕不發起網路請求
        audioStore.getAudio(hash, nowFn()).then((blob) => {
          if (epoch === cacheEpoch && blob) {
            setMemoryBlob(hash, blob);
          }
        }).catch(() => {});
        continue;
      }
      if (!inFlight.has(hash)) {
        nextQueue.push({ hash, token });
      }
    }

    pendingQueue = nextQueue;
    if (!isBrowserOffline()) {
      pumpFetchQueue();
    }
  }

  /**
   * 播放指定文字：已下載好時以共用播放器播錄音，否則立即退回 Web Speech API。
   * 絕不顯示錯誤訊息、絕不兩個聲音同時出現。
   */
  function speak(text, {
    lang = 'en-US',
    rate = 1.0,
    token = '',
    mode = 'github',
    onStart,
    onEnd,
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

    const playBlobNow = (blob) => {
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

      audio.onended = () => {
        if (seq === playbackSeq) {
          finishActiveOnEnd();
        }
      };
      audio.onerror = () => {
        if (seq === playbackSeq) {
          triggerSpeechFallback();
        }
      };

      try {
        const playResult = audio.play();
        if (playResult && typeof playResult.then === 'function') {
          playResult.then(() => {
            if (seq !== playbackSeq) {
              try {
                audio.pause?.();
              } catch {
                // ignore
              }
            }
          }).catch(() => {
            if (seq === playbackSeq) {
              triggerSpeechFallback();
            }
          });
        }
        return true;
      } catch {
        return triggerSpeechFallback();
      }
    };

    // 範例模式、無權杖、英式英文、或不支援 Audio 時一律用內建語音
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

    // 1. 已在記憶體快取中：同步於同一點擊事件直接觸發播放（符合 iOS Safari 手勢限制）
    const memBlob = getMemoryBlob(hash);
    if (memBlob) {
      audioStore.touchAudio(hash, nowFn()).catch(() => {});
      return playBlobNow(memBlob);
    }

    // 2. 尚未進記憶體：先快速查本機持久保存（離線也可用）；本機也沒有才立刻退回內建語音
    const epoch = cacheEpoch;
    audioStore.getAudio(hash, nowFn()).then((storedBlob) => {
      if (seq !== playbackSeq || epoch !== cacheEpoch) return;
      if (storedBlob) {
        setMemoryBlob(hash, storedBlob);
        playBlobNow(storedBlob);
        return;
      }
      // 尚未下載好（或 404 / 離線 / 權杖失效 / 限流）：立刻改用內建語音
      triggerSpeechFallback();
      // 若線上且未在下載佇列，順手排入背景下載供下次點擊使用（晚到的下載絕不會自動播放）
      if (canFetchFromNetwork(token) && !inFlight.has(hash) && !isNotFoundInMemory(hash, getToday())) {
        pendingQueue.unshift({ hash, token });
        pumpFetchQueue();
      }
    }).catch(() => {
      if (seq === playbackSeq) {
        triggerSpeechFallback();
      }
    });

    return true;
  }

  /**
   * 清除本機權杖時一併刪除本機保存的所有錄音與 404 紀錄，並取消進行中下載。
   */
  async function clearCache() {
    cacheEpoch += 1;
    stop();
    pendingQueue = [];
    for (const entry of inFlight.values()) {
      try {
        entry.controller?.abort();
      } catch {
        // ignore
      }
    }
    inFlight.clear();
    memoryBlobs.clear();
    memoryNotFound.clear();
    authFailedToken = null;
    rateLimitUntil = 0;
    await audioStore.clearAll();
  }

  return {
    prefetchCards,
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
