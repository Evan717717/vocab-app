import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIO_MIME_TYPE,
  buildAudioApiUrl,
  buildAudioRepoPath,
  computeAudioHash,
  createAudioManager,
  createIndexedDBAudioStore,
  normalizeAudioText,
} from '../js/audio.js';
import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sampleWordsRaw = fs.readFileSync(path.resolve(repoRoot, 'samples/words.sample.json'), 'utf8');
const indexHtmlRaw = fs.readFileSync(path.resolve(repoRoot, 'index.html'), 'utf8');
const swJsRaw = fs.readFileSync(path.resolve(repoRoot, 'sw.js'), 'utf8');

let importSeq = 0;

/**
 * 自製無聲假音檔（僅為極小的合成位元組序列，非真實錄音）。
 */
function createSilentFakeMp3Bytes(seed = 1, size = 32) {
  const bytes = new Uint8Array(size);
  // 模擬 MPEG frame sync header (0xFF 0xFB 0x90 0x00)
  bytes[0] = 0xff;
  bytes[1] = 0xfb;
  bytes[2] = 0x90;
  bytes[3] = seed & 0xff;
  return bytes;
}

// ---------- 輕量 DOM / Browser API Mock ----------

class FakeClassList {
  constructor(initial = []) {
    this._set = new Set(initial);
  }
  add(...names) {
    for (const n of names) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    if (force) {
      this._set.add(name);
      return true;
    }
    this._set.delete(name);
    return false;
  }
  contains(name) {
    return this._set.has(name);
  }
}

class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.type = '';
    this.title = '';
    this.checked = false;
    this.disabled = false;
    this.offsetWidth = 0;
    this.className = '';
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val);
    if (val === '') this.children = [];
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  async dispatchEvent(type, event = {}) {
    const list = this.listeners.get(type) || [];
    const ev = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...event,
    };
    const results = [];
    for (const fn of list) {
      results.push(fn(ev));
    }
    await Promise.all(results);
    return ev;
  }
  click() {
    return this.dispatchEvent('click');
  }
  scrollIntoView() {}
  focus() {}
  closest(selector) {
    const tags = selector.split(',').map((s) => s.trim().toUpperCase());
    let cur = this;
    while (cur) {
      if (tags.includes(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

class FakeStorage {
  constructor() {
    this._map = new Map();
  }
  getItem(k) {
    return this._map.has(k) ? this._map.get(k) : null;
  }
  setItem(k, v) {
    this._map.set(String(k), String(v));
  }
  removeItem(k) {
    this._map.delete(String(k));
  }
  clear() {
    this._map.clear();
  }
  keys() {
    return Array.from(this._map.keys());
  }
}

/**
 * 完整模擬 IndexedDB（支援多 objectStore、readwrite/readonly 交易、get/put/delete/getAll/clear），
 * 讓測試直接驗證真實 createIndexedDBAudioStore 與跨重開持久保存。
 */
function createFakeIndexedDB() {
  const databases = new Map(); // dbName -> Map<storeName, Map<key, value>>

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  }

  function open(dbName) {
    const req = {
      result: null,
      error: null,
      onupgradeneeded: null,
      onsuccess: null,
      onerror: null,
    };

    queueMicrotask(() => {
      let stores = databases.get(dbName);
      const isNew = !stores;
      if (!stores) {
        stores = new Map();
        databases.set(dbName, stores);
      }

      const db = {
        objectStoreNames: {
          contains: (name) => stores.has(name),
        },
        createObjectStore(name) {
          if (!stores.has(name)) stores.set(name, new Map());
          return {};
        },
        transaction() {
          const tx = { oncomplete: null, onerror: null, onabort: null };
          let pendingOps = 0;
          let completed = false;
          let completeCheckScheduled = false;

          const checkComplete = () => {
            if (completeCheckScheduled || completed) return;
            completeCheckScheduled = true;
            queueMicrotask(() => {
              queueMicrotask(() => {
                completeCheckScheduled = false;
                if (pendingOps === 0 && !completed) {
                  completed = true;
                  tx.oncomplete?.();
                }
              });
            });
          };

          const wrapOp = (fn) => {
            pendingOps += 1;
            const r = { result: undefined, error: null, onsuccess: null, onerror: null };
            queueMicrotask(() => {
              try {
                r.result = fn();
                r.onsuccess?.({ target: r });
              } catch (err) {
                r.error = err;
                r.onerror?.({ target: r });
              } finally {
                pendingOps -= 1;
                checkComplete();
              }
            });
            return r;
          };

          checkComplete();

          return {
            set oncomplete(fn) {
              tx.oncomplete = fn;
              if (completed && typeof fn === 'function') {
                queueMicrotask(() => fn());
              }
            },
            get oncomplete() { return tx.oncomplete; },
            set onerror(fn) { tx.onerror = fn; },
            get onerror() { return tx.onerror; },
            set onabort(fn) { tx.onabort = fn; },
            get onabort() { return tx.onabort; },
            objectStore(name) {
              const map = stores.get(name);
              if (!map) throw new Error(`Missing store: ${name}`);
              return {
                get: (key) => wrapOp(() => map.get(key)),
                put: (val) => wrapOp(() => { map.set(val.hash, val); return val.hash; }),
                delete: (key) => wrapOp(() => { map.delete(key); }),
                getAll: () => wrapOp(() => Array.from(map.values())),
                clear: () => wrapOp(() => { map.clear(); }),
              };
            },
          };
        },
      };

      req.result = db;
      if (isNew) {
        req.onupgradeneeded?.({ target: req });
      }
      req.onsuccess?.({ target: req });
    });

    return req;
  }

  return {
    open,
    _databases: databases,
  };
}

function createGate() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function createWord(id, word, example = '', due = '2026-01-01') {
  return {
    id,
    word,
    pos: ['n.'],
    meaning: `${word} 解釋`,
    example,
    similar: '',
    note: '',
    detail: '',
    images: [],
    level: 3,
    due,
    lastReviewed: null,
    legacyErrorDate: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    notionId: '',
  };
}

const realPlays = (env) => env.playCalls.filter((p) => !p.src.startsWith('data:'));

function createMockAudioEnv({ rejectPlay = false } = {}) {
  const instances = [];
  const playCalls = [];
  const createdBlobs = [];
  const revokedUrls = [];
  let urlSeq = 0;
  let shouldRejectPlay = rejectPlay;

  class FakeAudio {
    constructor() {
      this.src = '';
      this.currentTime = 0;
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.preservesPitch = true;
      this.webkitPreservesPitch = true;
      this.mozPreservesPitch = true;
      this.paused = true;
      this.onended = null;
      this.onerror = null;
      this.onplay = null;
      instances.push(this);
    }
    play() {
      const record = {
        src: this.src,
        playbackRate: this.playbackRate,
        preservesPitch: this.preservesPitch,
        rejected: shouldRejectPlay,
      };
      playCalls.push(record);
      if (shouldRejectPlay) {
        this.paused = true;
        return Promise.reject(Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' }));
      }
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }

  const speechCalls = [];
  let speechSpeaking = false;
  let speechCancelCount = 0;

  const speechSynthesis = {
    getVoices: () => [{ lang: 'en-US', localService: true }, { lang: 'en-GB', localService: true }],
    addEventListener() {},
    cancel() {
      speechCancelCount += 1;
      speechSpeaking = false;
    },
    speak(utterance) {
      speechSpeaking = true;
      speechCalls.push({
        text: utterance.text,
        lang: utterance.lang,
        rate: utterance.rate,
        utterance,
      });
      utterance.onstart?.();
    },
  };

  class FakeSpeechSynthesisUtterance {
    constructor(text) {
      this.text = text;
      this.lang = 'en-US';
      this.rate = 1;
      this.voice = null;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }

  const createObjectURL = (blob) => {
    const id = `blob:fake-audio-${++urlSeq}`;
    createdBlobs.push({ url: id, blob, type: blob?.type });
    return id;
  };
  const revokeObjectURL = (url) => {
    revokedUrls.push(url);
  };

  return {
    FakeAudio,
    FakeSpeechSynthesisUtterance,
    speechSynthesis,
    createObjectURL,
    revokeObjectURL,
    instances,
    playCalls,
    createdBlobs,
    revokedUrls,
    speechCalls,
    getSpeechCancelCount: () => speechCancelCount,
    isSpeechSpeaking: () => speechSpeaking,
    setRejectPlay: (v) => { shouldRejectPlay = Boolean(v); },
  };
}

function createMockNetwork({
  initialWords = null,
  audioMap = new Map(), // hash -> Uint8Array | { status, bytes?, gate? }
  validTokens = ['test-token-t006-valid'],
  wordsGetGate = null,
  wordsPutGate = null,
} = {}) {
  let words = JSON.parse(JSON.stringify(initialWords || [
    createWord('w1', 'subsidy', 'The farm gets a government subsidy.', '2026-01-01'),
    createWord('w2', 'foible', 'Everyone has a minor foible.', '2026-01-02'),
  ]));
  let shaSeq = 1;
  let sha = 'sha-v1';
  let wordsGetCount = 0;
  let wordsPutCount = 0;
  const audioRequests = [];
  let inFlightAudio = 0;
  let maxConcurrentAudio = 0;
  let activeWordsGetGate = wordsGetGate;
  let activeWordsPutGate = wordsPutGate;

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    const method = (options.method || 'GET').toUpperCase();
    const headers = options.headers || {};
    const authHeader = headers.Authorization || headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (urlStr.endsWith('samples/words.sample.json')) {
      return { ok: true, status: 200, async json() { return JSON.parse(sampleWordsRaw); } };
    }

    if (urlStr.includes('/repos/Evan717717/vocab-data/contents/words.json')) {
      if (method === 'GET') {
        wordsGetCount += 1;
        if (activeWordsGetGate) {
          const g = activeWordsGetGate;
          activeWordsGetGate = null;
          await g.promise;
        }
        if (!validTokens.includes(token)) {
          return {
            ok: false,
            status: 401,
            async json() { return { message: 'Bad credentials' }; },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { sha, encoding: 'base64', content: utf8ToBase64(JSON.stringify(words, null, 1)) };
          },
        };
      }
      if (method === 'PUT') {
        wordsPutCount += 1;
        if (activeWordsPutGate) {
          const g = activeWordsPutGate;
          activeWordsPutGate = null;
          await g.promise;
        }
        if (!validTokens.includes(token)) {
          return {
            ok: false,
            status: 401,
            async json() { return { message: 'Bad credentials' }; },
          };
        }
        const body = JSON.parse(options.body);
        words = JSON.parse(base64ToUtf8(body.content));
        sha = `sha-v${++shaSeq}`;
        return {
          ok: true,
          status: 200,
          async json() { return { content: { sha } }; },
        };
      }
    }

    if (urlStr.includes('/repos/Evan717717/vocab-data/contents/audio/af_heart/')) {
      const match = urlStr.match(/\/audio\/af_heart\/([0-9a-f]{2})\/([0-9a-f]{40})\.mp3$/);
      const hash = match ? match[2] : '';
      audioRequests.push({
        url: urlStr,
        method,
        headers: { ...headers },
        hash,
      });

      inFlightAudio += 1;
      if (inFlightAudio > maxConcurrentAudio) {
        maxConcurrentAudio = inFlightAudio;
      }

      try {
        const entry = audioMap.get(hash);
        if (entry && entry.gate) {
          await entry.gate.promise;
        }

        if (!validTokens.includes(token)) {
          return {
            ok: false,
            status: 401,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            async arrayBuffer() { return new ArrayBuffer(0); },
          };
        }

        if (!entry) {
          return {
            ok: false,
            status: 404,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            async arrayBuffer() { return new ArrayBuffer(0); },
          };
        }

        if (entry instanceof Uint8Array) {
          return {
            ok: true,
            status: 200,
            // AC-02: 假回應的 Content-Type 必須是 application/vnd.github.raw+json
            headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
            async arrayBuffer() {
              return entry.buffer.slice(entry.byteOffset, entry.byteOffset + entry.byteLength);
            },
          };
        }

        if (entry.status && entry.status !== 200) {
          return {
            ok: false,
            status: entry.status,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            async arrayBuffer() { return new ArrayBuffer(0); },
          };
        }

        const bytes = entry.bytes || createSilentFakeMp3Bytes(1);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
          async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          },
        };
      } finally {
        inFlightAudio -= 1;
      }
    }

    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  return {
    fetchImpl,
    getWords: () => JSON.parse(JSON.stringify(words)),
    getWordsGetCount: () => wordsGetCount,
    getWordsPutCount: () => wordsPutCount,
    getAudioRequests: () => audioRequests,
    getMaxConcurrentAudio: () => maxConcurrentAudio,
    setWordsGetGate: (g) => { activeWordsGetGate = g; },
    setWordsPutGate: (g) => { activeWordsPutGate = g; },
    setAudioEntry: (hash, val) => { audioMap.set(hash, val); },
  };
}

async function mountApp({
  network,
  audioEnv = createMockAudioEnv(),
  fakeIndexedDB = createFakeIndexedDB(),
  storage = null,
  token = 'test-token-t006-valid',
  online = true,
  initialMeta = null,
  initialSettings = null,
  initialCachedWords = null,
  initialPending = null,
  waitForInit = true,
} = {}) {
  const localStorage = storage || new FakeStorage();
  if (storage === null) {
    if (token) localStorage.setItem('vocab_app_v1_token', token);
    if (initialMeta) localStorage.setItem('vocab_app_v1_meta', JSON.stringify(initialMeta));
    if (initialSettings) {
      localStorage.setItem('vocab_app_v1_settings', JSON.stringify(initialSettings));
    } else {
      localStorage.setItem('vocab_app_v1_settings', JSON.stringify({
        accent: 'en-US',
        rate: 1.0,
        sound: false,
        animations: false,
      }));
    }
    if (initialCachedWords) {
      localStorage.setItem('vocab_app_v1_words', JSON.stringify(initialCachedWords));
    }
    if (initialPending) {
      localStorage.setItem('vocab_app_v1_pending', JSON.stringify(initialPending));
    }
  }

  const elements = new Map();
  const ids = [
    'app', 'demo-banner', 'demo-exit-btn',
    'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'settings-open-btn', 'progress-track', 'progress-fill', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token',
    'setup-error', 'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-level', 'front-due', 'front-word', 'front-pos', 'front-speak-btn',
    'back-word', 'back-pos', 'back-level', 'back-edit-btn', 'back-speak-word-btn',
    'back-meaning', 'back-example-section', 'back-example', 'back-example-translation',
    'back-translate-example-btn', 'back-speak-example-btn',
    'back-similar-section', 'back-similar',
    'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-summary', 'done-undo-btn', 'done-sync-btn',
    'word-form-view', 'word-form-title', 'word-form-subtitle', 'word-form',
    'word-form-word', 'word-form-autofill-btn', 'word-form-autofill-status', 'word-form-error',
    'word-form-more-toggle', 'word-form-more-toggle-text', 'word-form-more-fields',
    'word-form-pos-autofill-badge', 'word-form-meaning-autofill-badge',
    'word-form-example-autofill-badge', 'word-form-similar-autofill-badge',
    'word-form-example-picker', 'word-form-example-list',
    'word-form-pos-group', 'word-form-meaning', 'word-form-example',
    'word-form-similar', 'word-form-note',
    'word-form-detail-group', 'word-form-detail',
    'word-form-discard-banner', 'word-form-discard-stay-btn', 'word-form-discard-confirm-btn',
    'word-form-cancel-btn', 'word-form-save-btn',
    'bottom-nav', 'nav-today-btn', 'nav-add-btn',
    'settings-modal', 'settings-close-btn',
    'settings-mode-label', 'settings-pending-label', 'settings-last-sync-label',
    'settings-token-input', 'settings-toggle-token',
    'settings-save-token-btn', 'settings-sync-now-btn',
    'settings-demo-btn', 'settings-clear-token-btn',
    'settings-demo-confirm-banner', 'settings-demo-cancel-btn', 'settings-demo-confirm-btn',
    'setting-accent', 'setting-rate', 'setting-sound', 'setting-animations',
    'settings-reset-intervals-btn', 'intervals-grid',
  ];

  for (const id of ids) {
    const tag = id.includes('btn') ? 'button'
      : id.includes('input') ? 'input'
        : id === 'setting-accent' || id === 'setting-rate' ? 'select'
          : 'div';
    const node = new FakeElement(tag, id);
    if (
      ['setup-view', 'loading-view', 'review-view', 'done-view', 'word-form-view',
        'settings-modal', 'demo-banner', 'toast', 'setup-error', 'bottom-nav',
        'settings-demo-confirm-banner', 'word-form-discard-banner', 'word-form-error',
        'word-form-more-fields', 'word-form-detail-group', 'word-form-cancel-btn',
        'back-example-translation', 'undo-btn', 'done-undo-btn', 'streak-badge',
      ].includes(id)
    ) {
      node.classList.add('hidden');
    }
    elements.set(id, node);
  }

  const docListeners = new Map();
  const winListeners = new Map();
  let visibilityState = 'visible';

  const documentMock = {
    documentElement: new FakeElement('html'),
    get visibilityState() { return visibilityState; },
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    async dispatchEvent(type, ev = {}) {
      const list = docListeners.get(type) || [];
      for (const fn of list) {
        await fn({ type, preventDefault() {}, stopPropagation() {}, ...ev });
      }
    },
  };

  let isOnline = online;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    location: globalThis.location,
    Audio: globalThis.Audio,
    SpeechSynthesisUtterance: globalThis.SpeechSynthesisUtterance,
    indexedDB: globalThis.indexedDB,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
  };

  const windowMock = {
    speechSynthesis: audioEnv.speechSynthesis,
    Audio: audioEnv.FakeAudio,
    getSelection: () => ({ toString: () => '' }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    async dispatchEvent(type, ev = {}) {
      const list = winListeners.get(type) || [];
      for (const fn of list) {
        await fn({ type, ...ev });
      }
    },
  };

  globalThis.window = windowMock;
  globalThis.document = documentMock;
  globalThis.localStorage = localStorage;
  globalThis.fetch = network.fetchImpl;
  globalThis.location = { protocol: 'https:' };
  globalThis.Audio = audioEnv.FakeAudio;
  globalThis.SpeechSynthesisUtterance = audioEnv.FakeSpeechSynthesisUtterance;
  globalThis.indexedDB = fakeIndexedDB;
  URL.createObjectURL = audioEnv.createObjectURL;
  URL.revokeObjectURL = audioEnv.revokeObjectURL;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() { return isOnline; },
    },
  });

  const flush = async (ticks = 12) => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  const appUrl = new URL(`../js/app.js?t006=${++importSeq}`, import.meta.url).href;
  await import(appUrl);
  if (waitForInit) {
    await flush();
  }

  return {
    el: (id) => elements.get(id),
    localStorage,
    audioEnv,
    fakeIndexedDB,
    flush,
    setOnline: (v) => { isOnline = Boolean(v); },
    setVisibility: async (stateVal) => {
      visibilityState = stateVal;
      await documentMock.dispatchEvent('visibilitychange');
    },
    dispatchPageHide: async () => {
      await windowMock.dispatchEvent('pagehide');
    },
    setInputValue: async (id, val) => {
      const node = elements.get(id);
      node.value = val;
      await node.dispatchEvent('input');
    },
    setSelectValue: async (id, val) => {
      const node = elements.get(id);
      node.value = val;
      await node.dispatchEvent('change');
    },
    submitWordForm: async () => {
      await elements.get('word-form').dispatchEvent('submit');
    },
    cleanup: () => {
      globalThis.window = prevGlobals.window;
      globalThis.document = prevGlobals.document;
      globalThis.localStorage = prevGlobals.localStorage;
      globalThis.fetch = prevGlobals.fetch;
      globalThis.location = prevGlobals.location;
      globalThis.Audio = prevGlobals.Audio;
      globalThis.SpeechSynthesisUtterance = prevGlobals.SpeechSynthesisUtterance;
      globalThis.indexedDB = prevGlobals.indexedDB;
      URL.createObjectURL = prevGlobals.createObjectURL;
      URL.revokeObjectURL = prevGlobals.revokeObjectURL;
      if (navigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
      }
    },
  };
}

// ============================================================================
// AC-01: 兩組驗算值 + 頭尾空白與換行正規化 + 大小寫與標點保留
// ============================================================================

test('AC-01: 兩組驗算值與空白/換行正規化、大小寫與標點保留皆符合規格', () => {
  assert.equal(computeAudioHash('subsidy'), '15fc7418ed949dd6e2d1354751cc7c75672ae497');
  assert.equal(
    computeAudioHash('The farm gets a government subsidy.'),
    'dec8ee5faac017d2c480ece237e01b8074524ea4',
  );

  // 頭尾空白、連續空格、Tab 與換行皆折成單一空格
  assert.equal(
    normalizeAudioText('  \n\tThe   farm\ngets\r\n  a\tgovernment   subsidy.  \n'),
    'The farm gets a government subsidy.',
  );
  assert.equal(
    computeAudioHash('  \n\tThe   farm\ngets\r\n  a\tgovernment   subsidy.  \n'),
    'dec8ee5faac017d2c480ece237e01b8074524ea4',
  );
  assert.equal(computeAudioHash('  subsidy \n '), '15fc7418ed949dd6e2d1354751cc7c75672ae497');

  // 大小寫與標點保留，雜湊應不同
  assert.notEqual(computeAudioHash('Subsidy'), computeAudioHash('subsidy'));
  assert.notEqual(computeAudioHash('subsidy.'), computeAudioHash('subsidy'));

  // 路徑與 API URL 規則
  const h = computeAudioHash('subsidy');
  assert.equal(buildAudioRepoPath(h), 'audio/af_heart/15/15fc7418ed949dd6e2d1354751cc7c75672ae497.mp3');
  assert.equal(
    buildAudioApiUrl(h),
    'https://api.github.com/repos/Evan717717/vocab-data/contents/audio/af_heart/15/15fc7418ed949dd6e2d1354751cc7c75672ae497.mp3',
  );
});

// ============================================================================
// AC-02: 有錄音時點單字與例句喇叭播錄音、不呼叫內建語音、Blob 為 audio/mpeg（含本機讀回）
// ============================================================================

function findFirstExampleSpeakBtn(root) {
  if (!root) return null;
  for (const child of root.children || []) {
    if (
      String(child.className || '').split(/\s+/).includes('example-speak-btn')
      || child.classList?.contains?.('example-speak-btn')
    ) {
      return child;
    }
    const nested = findFirstExampleSpeakBtn(child);
    if (nested) return nested;
  }
  return null;
}

test('AC-02: 有錄音時播錄音不呼叫內建語音；Blob 類型為 audio/mpeg（含從本機讀回），假回應 Content-Type 為 raw+json', async () => {
  const wordHash = computeAudioHash('subsidy');
  const exHash = computeAudioHash('The farm gets a government subsidy.');
  const audioMap = new Map([
    [wordHash, createSilentFakeMp3Bytes(1, 48)],
    [exHash, createSilentFakeMp3Bytes(2, 64)],
  ]);
  const fakeIndexedDB = createFakeIndexedDB();
  const network = createMockNetwork({ audioMap });
  const app = await mountApp({ network, fakeIndexedDB });

  try {
    // 點正面單字喇叭
    await app.el('front-speak-btn').click();
    await app.flush(4);
    assert.equal(app.audioEnv.instances.length, 1, '整個 App 共用單一播放器');
    assert.equal(app.audioEnv.playCalls.length, 1);
    assert.equal(app.audioEnv.speechCalls.length, 0, '不應呼叫內建語音');
    assert.equal(app.audioEnv.createdBlobs[0].type, AUDIO_MIME_TYPE);

    // 點背面第 1 句例句發音按鈕（T-012 #5 改為每句各自發音）
    const lineSpeakBtn = findFirstExampleSpeakBtn(app.el('back-example'));
    assert.ok(lineSpeakBtn, '應顯示例句發音按鈕');
    await lineSpeakBtn.click();
    await app.flush(4);
    assert.equal(app.audioEnv.instances.length, 1, '仍共用同一個播放器');
    assert.equal(app.audioEnv.playCalls.length, 2);
    assert.equal(app.audioEnv.speechCalls.length, 0);
    assert.equal(app.audioEnv.createdBlobs[1].type, AUDIO_MIME_TYPE);

    // 不可存進 localStorage
    const lsKeys = app.localStorage.keys();
    assert.equal(lsKeys.some((k) => k.includes('audio')), false, '錄音不可存入 localStorage');

    // 重新載入 App（清空記憶體、只留 IndexedDB 本機保存），離線讀回時 Blob 類型仍須為 audio/mpeg
    const savedStorage = app.localStorage;
    app.cleanup();

    const audioEnv2 = createMockAudioEnv();
    const network2 = createMockNetwork({ audioMap: new Map() });
    const app2 = await mountApp({
      network: network2,
      audioEnv: audioEnv2,
      fakeIndexedDB,
      storage: savedStorage,
      online: false,
    });
    try {
      await app2.el('front-speak-btn').click();
      await app2.flush(4);
      assert.equal(audioEnv2.playCalls.length, 1);
      assert.equal(audioEnv2.speechCalls.length, 0);
      assert.equal(audioEnv2.createdBlobs[0].type, AUDIO_MIME_TYPE);
      assert.equal(network2.getAudioRequests().length, 0, '從本機保存讀回不應發網路請求');
    } finally {
      app2.cleanup();
    }
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-03: 404、401、429、離線、下載太慢、播放被拒 → 改用內建語音，只有一個聲音，不顯示錯誤
// ============================================================================

// T-019（Evan 2026-12-31）：有錄音但還沒抓到時改為等錄音，不再立即用手機語音。
test('AC-03: 404、401、429、離線、下載太慢、播放被拒只有沒有錄音才用內建語音；其他情況說明原因且不重疊', async () => {
  const wHash = computeAudioHash('subsidy');

  // 1) 404
  {
    const network = createMockNetwork({ audioMap: new Map() });
    const app = await mountApp({ network });
    try {
      await app.el('front-speak-btn').click();
      await app.flush(4);
      assert.equal(realPlays(app.audioEnv).length, 0);
      assert.equal(app.audioEnv.speechCalls.length, 1);
      assert.equal(app.audioEnv.speechCalls[0].text, 'subsidy');
      assert.match(app.el('toast').textContent, /沒有錄音/);
    } finally {
      app.cleanup();
    }
  }

  // 2) 401（權杖失效）
  {
    const network = createMockNetwork({
      audioMap: new Map([[wHash, { status: 401 }]]),
    });
    const app = await mountApp({ network });
    try {
      await app.el('front-speak-btn').click();
      await app.flush(4);
      assert.equal(realPlays(app.audioEnv).length, 0);
      assert.equal(app.audioEnv.speechCalls.length, 0);
      assert.match(app.el('toast').textContent, /權杖/);
    } finally {
      app.cleanup();
    }
  }

  // 3) 429（限流）
  {
    const network = createMockNetwork({
      audioMap: new Map([[wHash, { status: 429 }]]),
    });
    const app = await mountApp({ network });
    try {
      await app.el('front-speak-btn').click();
      await app.flush(4);
      assert.equal(realPlays(app.audioEnv).length, 0);
      assert.equal(app.audioEnv.speechCalls.length, 0);
      assert.match(app.el('toast').textContent, /限制/);
    } finally {
      app.cleanup();
    }
  }

  // 4) 離線（無本機錄音）
  {
    const network = createMockNetwork({
      audioMap: new Map([[wHash, createSilentFakeMp3Bytes(1)]]),
    });
    const app = await mountApp({
      network,
      online: false,
      initialCachedWords: [createWord('w1', 'subsidy', 'The farm gets a government subsidy.')],
    });
    try {
      await app.el('front-speak-btn').click();
      await app.flush(4);
      assert.equal(realPlays(app.audioEnv).length, 0);
      assert.equal(app.audioEnv.speechCalls.length, 0);
      assert.match(app.el('toast').textContent, /沒有網路/);
    } finally {
      app.cleanup();
    }
  }

  // 5) 下載太慢 → 顯示載入中、不用內建語音；下載完成後播一次錄音
  {
    const slowGate = createGate();
    const network = createMockNetwork({
      audioMap: new Map([[wHash, { bytes: createSilentFakeMp3Bytes(1), gate: slowGate }]]),
    });
    const app = await mountApp({ network });
    try {
      await app.el('front-speak-btn').click();
      await app.flush(4);
      assert.equal(realPlays(app.audioEnv).length, 0);
      assert.equal(app.audioEnv.speechCalls.length, 0);
      assert.equal(app.el('front-speak-btn').classList.contains('loading'), true);

      slowGate.resolve();
      await app.flush(6);
      assert.equal(realPlays(app.audioEnv).length, 1);
      assert.equal(app.audioEnv.speechCalls.length, 0);
      assert.equal(app.el('front-speak-btn').classList.contains('loading'), false);
    } finally {
      app.cleanup();
    }
  }

  // 6) 播放被拒（audio.play() reject）→ 立刻退回內建語音且 audio 為暫停狀態、無錯誤提示
  {
    const network = createMockNetwork({
      audioMap: new Map([[wHash, createSilentFakeMp3Bytes(1)]]),
    });
    const audioEnv = createMockAudioEnv({ rejectPlay: true });
    const app = await mountApp({ network, audioEnv });
    try {
      await app.el('front-speak-btn').click();
      await app.flush(4);
      assert.equal(realPlays(audioEnv).length, 1);
      assert.equal(audioEnv.instances[0].paused, true, '被拒後 Audio 必須維持停止');
      assert.equal(audioEnv.speechCalls.length, 1, '應立刻退回內建語音');
      assert.equal(app.el('toast').classList.contains('hidden'), true);
    } finally {
      app.cleanup();
    }
  }
});

// ============================================================================
// AC-04: 播過一次後離線再播 → 仍播錄音
// ============================================================================

test('AC-04: 播過一次後離線再播（包含同次工作階段與重開 App），仍播放本機保存的錄音', async () => {
  const wordHash = computeAudioHash('subsidy');
  const exHash = computeAudioHash('The farm gets a government subsidy.');
  const fakeIndexedDB = createFakeIndexedDB();
  const network = createMockNetwork({
    audioMap: new Map([
      [wordHash, createSilentFakeMp3Bytes(5)],
      [exHash, createSilentFakeMp3Bytes(6)],
    ]),
  });
  const app = await mountApp({ network, fakeIndexedDB });

  try {
    const lineSpeakBtn = findFirstExampleSpeakBtn(app.el('back-example'));
    assert.ok(lineSpeakBtn, '應顯示例句發音按鈕');
    await app.el('front-speak-btn').click();
    await lineSpeakBtn.click();
    await app.flush(4);
    assert.equal(app.audioEnv.playCalls.length, 2);
    assert.equal(app.audioEnv.speechCalls.length, 0);

    // 離線再播
    app.setOnline(false);
    const reqCountBefore = network.getAudioRequests().length;
    await app.el('front-speak-btn').click();
    await lineSpeakBtn.click();
    await app.flush(4);
    assert.equal(app.audioEnv.playCalls.length, 4);
    assert.equal(app.audioEnv.speechCalls.length, 0);
    assert.equal(network.getAudioRequests().length, reqCountBefore);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-05: 先 404，隔天補上錄音 → 隔天會重查並播錄音
// ============================================================================

test('AC-05: 當天 404 紀錄不再重查；隔天補上錄音後會重新查詢並播放錄音', async () => {
  const hash = computeAudioHash('subsidy');
  let fakeToday = '2026-12-23';
  let hasAudioOnServer = false;
  let fetchCount = 0;

  const audioEnv = createMockAudioEnv();
  const prevAudio = globalThis.Audio;
  const prevWindow = globalThis.window;
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  globalThis.Audio = audioEnv.FakeAudio;
  globalThis.window = { Audio: audioEnv.FakeAudio, speechSynthesis: audioEnv.speechSynthesis };
  URL.createObjectURL = audioEnv.createObjectURL;
  URL.revokeObjectURL = audioEnv.revokeObjectURL;

  try {
    const fakeIdb = createFakeIndexedDB();
    const store = createIndexedDBAudioStore({ idbFactory: fakeIdb });
    const manager = createAudioManager({
      store,
      getToday: () => fakeToday,
      fetchImpl: async () => {
        fetchCount += 1;
        if (!hasAudioOnServer) {
          return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
        }
        const bytes = createSilentFakeMp3Bytes(9);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
          async arrayBuffer() { return bytes.buffer; },
        };
      },
    });

    // 第一天：404
    manager.prefetchCards([{ word: 'subsidy', example: '' }], { token: 't', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCount, 1);

    // 同一天再次預載不應重查
    manager.clearMemoryOnlyForTest();
    manager.prefetchCards([{ word: 'subsidy', example: '' }], { token: 't', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCount, 1, '同一天 404 紀錄應避免重複向 GitHub 查詢');

    // 隔天伺服器補上錄音
    fakeToday = '2026-12-24';
    hasAudioOnServer = true;
    manager.prefetchCards([{ word: 'subsidy', example: '' }], { token: 't', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCount, 2, '隔天應重新向 GitHub 查詢');

    manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 't', mode: 'github' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(audioEnv.playCalls.length, 1, '隔天應改播新補錄的錄音');
    assert.equal(audioEnv.speechCalls.length, 0);
    assert.equal(audioEnv.createdBlobs[0].type, AUDIO_MIME_TYPE);
  } finally {
    globalThis.Audio = prevAudio;
    globalThis.window = prevWindow;
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
  }
});

// ============================================================================
// AC-06: 快速連點、播放中換卡、切背景、慢速下載時換卡 → 不重疊、不播到別張卡
// ============================================================================

test('AC-06: 快速連點只播最後一次；換卡與切背景立即停止；慢速下載晚到不播到新卡片', async () => {
  const h1 = computeAudioHash('subsidy');
  const h1Ex = computeAudioHash('The farm gets a government subsidy.');
  const h2 = computeAudioHash('foible');
  const slowGate = createGate();

  const network = createMockNetwork({
    audioMap: new Map([
      [h1, createSilentFakeMp3Bytes(1)],
      [h1Ex, { bytes: createSilentFakeMp3Bytes(2), gate: slowGate }],
      [h2, createSilentFakeMp3Bytes(3)],
    ]),
  });
  const app = await mountApp({ network });

  try {
    // 快速連點兩次：舊的 objectUrl 會被釋放且只共用單一播放器
    await app.el('front-speak-btn').click();
    await app.el('front-speak-btn').click();
    await app.flush(4);
    assert.equal(app.audioEnv.instances.length, 1);
    assert.equal(app.audioEnv.revokedUrls.length, 1, '連點應停止並釋放前一次播放資源');
    assert.equal(app.audioEnv.instances[0].paused, false);

    // App 切到背景應停止播放
    await app.setVisibility('hidden');
    assert.equal(app.audioEnv.instances[0].paused, true, '切到背景應停止播放');

    // 重新播放後按「記得」換卡，應立即停止播放
    await app.setVisibility('visible');
    await app.el('front-speak-btn').click();
    assert.equal(app.audioEnv.instances[0].paused, false);

    await app.el('remember-btn').click();
    await app.flush(4);
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(app.audioEnv.instances[0].paused, true, '換卡時應停止舊卡片播放');

    // 第一張卡的慢速例句下載在換到第二張卡後才完成，絕不可在新卡片上自動播放
    const playsBefore = app.audioEnv.playCalls.length;
    slowGate.resolve();
    await app.flush(6);
    assert.equal(app.audioEnv.playCalls.length, playsBefore, '晚到的下載不可播到新卡片上');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-07: 編輯例句後點喇叭 → 不播舊句子
// ============================================================================

test('AC-07: 編輯例句後點喇叭，應依新句子查詢／播放，絕不播舊句子', async () => {
  const oldEx = 'The farm gets a government subsidy.';
  const newEx = 'The new policy reduced the export subsidy.';
  const oldHash = computeAudioHash(oldEx);
  const newHash = computeAudioHash(newEx);

  const network = createMockNetwork({
    audioMap: new Map([
      [computeAudioHash('subsidy'), createSilentFakeMp3Bytes(1)],
      [oldHash, createSilentFakeMp3Bytes(2)],
      [newHash, createSilentFakeMp3Bytes(3)],
    ]),
  });
  const app = await mountApp({ network });

  try {
    // 先播舊例句（讓舊例句進本機快取）
    const oldSpeakBtn = findFirstExampleSpeakBtn(app.el('back-example'));
    assert.ok(oldSpeakBtn, '應顯示舊例句發音按鈕');
    await oldSpeakBtn.click();
    await app.flush(4);
    const oldBlobUrl = app.audioEnv.playCalls[0].src;

    // 編輯例句並儲存
    await app.el('back-edit-btn').click();
    await app.setInputValue('word-form-example', newEx);
    await app.submitWordForm();
    await app.flush(8);

    assert.equal(app.el('back-example').textContent, newEx);
    assert.ok(
      network.getAudioRequests().some((r) => r.hash === newHash),
      '儲存新例句後應預先下載新例句錄音',
    );

    // 點例句喇叭應播新錄音，不是舊的
    const newSpeakBtn = findFirstExampleSpeakBtn(app.el('back-example'));
    assert.ok(newSpeakBtn, '應顯示新例句發音按鈕');
    await newSpeakBtn.click();
    await app.flush(4);
    const latestPlay = app.audioEnv.playCalls[app.audioEnv.playCalls.length - 1];
    assert.notEqual(latestPlay.src, oldBlobUrl);
    assert.equal(app.audioEnv.speechCalls.length, 0);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-08: 改語速（保持音高）、選英式（用內建語音＋設定說明）、範例模式（用內建語音、0 GitHub 請求）
// ============================================================================

test('AC-08: 語速套用並保持音高；英式用內建語音且設定有說明；範例模式用內建語音且 0 GitHub 請求', async () => {
  const wHash = computeAudioHash('subsidy');
  const network = createMockNetwork({
    audioMap: new Map([[wHash, createSilentFakeMp3Bytes(1)]]),
  });
  const app = await mountApp({ network });

  try {
    // 1) 改語速 0.75x 並檢查 preservesPitch
    await app.setSelectValue('setting-rate', '0.75');
    await app.el('front-speak-btn').click();
    await app.flush(4);
    assert.equal(app.audioEnv.playCalls[0].playbackRate, 0.75);
    assert.equal(app.audioEnv.playCalls[0].preservesPitch, true);

    // 2) 改語速 1.15x
    await app.setSelectValue('setting-rate', '1.15');
    await app.el('front-speak-btn').click();
    await app.flush(4);
    assert.equal(app.audioEnv.playCalls[1].playbackRate, 1.15);
    assert.equal(app.audioEnv.playCalls[1].preservesPitch, true);

    // 3) 選英式（en-GB）→ 改用內建語音
    const reqsBeforeUk = network.getAudioRequests().length;
    await app.setSelectValue('setting-accent', 'en-GB');
    await app.el('front-speak-btn').click();
    await app.flush(4);
    assert.equal(app.audioEnv.speechCalls.length, 1);
    assert.equal(app.audioEnv.speechCalls[0].lang, 'en-GB');
    assert.equal(app.audioEnv.speechCalls[0].rate, 1.15);
    assert.equal(network.getAudioRequests().length, reqsBeforeUk, '選英式不可再向 GitHub 讀錄音');

    // 設定頁口音旁有說明
    assert.match(indexHtmlRaw, /id="setting-accent-note"/);
    assert.match(indexHtmlRaw, /英式使用裝置內建語音/);
  } finally {
    app.cleanup();
  }

  // 4) 範例模式（無權杖）→ 一律內建語音、0 GitHub 錄音請求
  {
    const demoNetwork = createMockNetwork({ audioMap: new Map() });
    const demoApp = await mountApp({
      network: demoNetwork,
      token: '',
      initialMeta: { mode: 'demo', lastSyncAt: null, streakCount: 0, lastReviewDate: null },
    });
    try {
      await demoApp.el('front-speak-btn').click();
      await demoApp.flush(4);
      assert.equal(demoNetwork.getAudioRequests().length, 0, '範例模式不可向 GitHub 讀取錄音');
      assert.equal(demoApp.audioEnv.playCalls.length, 0);
      assert.equal(demoApp.audioEnv.speechCalls.length, 1);
    } finally {
      demoApp.cleanup();
    }
  }
});

// ============================================================================
// AC-09: 只讀 vocab-data、權杖只在標頭、最多預載 4 張、同時最多 2 個請求
// ============================================================================

test('AC-09: 只讀 vocab-data、權杖只在標頭（Accept raw+json）、只預載目前與接下來 3 張且並發 <= 2', async () => {
  const twentyWords = [];
  const audioMap = new Map();
  for (let i = 1; i <= 20; i += 1) {
    const w = `word${i}`;
    const ex = `Sentence number ${i}.`;
    twentyWords.push(createWord(`id-${i}`, w, ex));
    audioMap.set(computeAudioHash(w), createSilentFakeMp3Bytes(i));
    audioMap.set(computeAudioHash(ex), createSilentFakeMp3Bytes(i + 50));
  }

  const secretToken = 'test-token-t006-header-only';
  const network = createMockNetwork({
    initialWords: twentyWords,
    audioMap,
    validTokens: [secretToken],
  });
  const app = await mountApp({ network, token: secretToken });

  try {
    await app.flush(20);
    const reqs = network.getAudioRequests();
    assert.ok(reqs.length > 0 && reqs.length <= 8, `預期最多預載 4 張（<= 8 筆），實際 ${reqs.length}`);
    assert.ok(
      network.getMaxConcurrentAudio() <= 2,
      `同時請求數應 <= 2，實際 ${network.getMaxConcurrentAudio()}`,
    );

    for (const r of reqs) {
      assert.ok(
        r.url.startsWith('https://api.github.com/repos/Evan717717/vocab-data/contents/audio/af_heart/'),
        `僅可存取 vocab-data 錄音路徑：${r.url}`,
      );
      assert.equal(r.url.includes(secretToken), false, '權杖絕不可出現在網址');
      assert.equal(r.headers.Authorization, `Bearer ${secretToken}`, '權杖必須在 Authorization 標頭');
      assert.equal(r.headers.Accept, 'application/vnd.github.raw+json', 'Accept 標頭必須為 raw+json');
    }

    // 第 5 張以後的字不可被預載
    const fifthHash = computeAudioHash('word5');
    assert.equal(reqs.some((r) => r.hash === fifthHash), false, '不可一次下載整個單字庫');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-10 & LRU: 清除本機權杖刪除本機錄音；超過上限刪最久沒用的
// ============================================================================

test('AC-10: 清除本機權杖時一併刪除本機保存的錄音與 404 紀錄', async () => {
  const wHash = computeAudioHash('subsidy');
  const fakeIndexedDB = createFakeIndexedDB();
  const network = createMockNetwork({
    audioMap: new Map([[wHash, createSilentFakeMp3Bytes(1)]]),
  });
  const app = await mountApp({ network, fakeIndexedDB });

  try {
    const store = createIndexedDBAudioStore({ idbFactory: fakeIndexedDB });
    const before = await store.getStats();
    assert.ok(before.count >= 1, '預載後本機應有錄音紀錄');

    await app.el('settings-clear-token-btn').click();
    await app.flush(8);

    const after = await store.getStats();
    assert.equal(after.count, 0, '清除權杖後本機錄音應全數刪除');
    assert.equal(after.totalBytes, 0);
  } finally {
    app.cleanup();
  }
});

test('本機保存 LRU 上限淘汰：超過上限時刪除最久沒用的錄音', async () => {
  const fakeIndexedDB = createFakeIndexedDB();
  const store = createIndexedDBAudioStore({
    dbName: 'vocab_app_audio_lru_test',
    maxBytes: 30,
    idbFactory: fakeIndexedDB,
  });

  const hA = computeAudioHash('alpha');
  const hB = computeAudioHash('beta');
  const hC = computeAudioHash('gamma');

  await store.putAudio(hA, createSilentFakeMp3Bytes(1, 12).buffer, 100);
  await store.putAudio(hB, createSilentFakeMp3Bytes(2, 12).buffer, 200);
  // 重播 A，刷新 A 的最後使用時間（現在 B 是最久沒用的）
  const blobA = await store.getAudio(hA, 300);
  assert.equal(blobA.type, AUDIO_MIME_TYPE);

  // 寫入 C（12 bytes），總量 36 > 30，應淘汰 B，保留 A 與 C
  await store.putAudio(hC, createSilentFakeMp3Bytes(3, 12).buffer, 400);

  assert.ok(await store.getAudio(hA, 500), '最近使用過的 A 應保留');
  assert.equal(await store.getAudio(hB, 500), null, '最久沒用的 B 應被淘汰');
  assert.ok(await store.getAudio(hC, 500), '剛寫入的 C 應保留');
  const stats = await store.getStats();
  assert.equal(stats.count, 2);
  assert.equal(stats.totalBytes, 24);
});

// ============================================================================
// AC-13: 第 9 點三項順手修正（T-005 審查遺留）
// ============================================================================

test('AC-13 (1): 讀取單字庫途中在設定儲存錯誤權杖，原有效讀取不被丟棄並進入自己單字庫；在複習畫面存錯權杖則回到原畫面', async () => {
  const getGate = createGate();
  const network = createMockNetwork({ wordsGetGate: getGate });
  const app = await mountApp({ network, waitForInit: false });

  try {
    await app.flush(2);
    assert.equal(app.el('loading-view').classList.contains('hidden'), false, '初始讀取中應在 loading-view');

    // 首次讀取途中開設定輸入錯誤權杖並按儲存
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'wrong-token-401';
    await app.el('settings-save-token-btn').click();
    await app.flush(6);

    // 原權杖未被覆蓋
    assert.equal(app.localStorage.getItem('vocab_app_v1_token'), 'test-token-t006-valid');

    // 原先有效的讀取完成後，不應停在空的 setup-view 或 loading-view，應自動進入自己的單字庫
    getGate.resolve();
    await app.flush(8);
    assert.equal(app.el('loading-view').classList.contains('hidden'), true, '不可停在 loading-view');
    assert.equal(app.el('review-view').classList.contains('hidden'), false, '原權杖有效應回到自己的單字庫');
    assert.equal(app.el('front-word').textContent, 'subsidy');

    // 已在複習畫面時儲存錯誤權杖，失敗後應回到原本的 review-view（不可停在 loading-view）
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'wrong-token-401';
    await app.el('settings-save-token-btn').click();
    await app.flush(6);
    assert.equal(app.el('loading-view').classList.contains('hidden'), true);
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.localStorage.getItem('vocab_app_v1_token'), 'test-token-t006-valid');
  } finally {
    app.cleanup();
  }
});

test('AC-13 (2): 讀取途中按清除權杖，停在首次設定畫面，晚到的結果不可蓋掉它或顯示真實單字', async () => {
  const getGate = createGate();
  const network = createMockNetwork({ wordsGetGate: getGate });
  const app = await mountApp({ network, waitForInit: false });

  try {
    await app.flush(2);
    assert.equal(app.el('loading-view').classList.contains('hidden'), false);

    // 讀取途中按「清除本機權杖」
    await app.el('settings-clear-token-btn').click();
    await app.flush(4);
    assert.equal(app.el('setup-view').classList.contains('hidden'), false);
    assert.equal(app.localStorage.getItem('vocab_app_v1_token'), null);

    // 晚到的讀取結果回來，絕不可切回 review-view 或顯示真實單字
    getGate.resolve();
    await app.flush(8);

    assert.equal(app.el('setup-view').classList.contains('hidden'), false, '必須停在首次設定畫面');
    assert.equal(app.el('review-view').classList.contains('hidden'), true, '不可切到複習畫面');
    assert.equal(app.el('front-word').textContent, '', '不可顯示真實單字');
  } finally {
    app.cleanup();
  }
});

test('AC-13 (3): 啟動與返回時有待同步資料且寫入不回應 → 先顯示本機快取可複習、背景只寫入一次、新複習不被蓋掉', async () => {
  const w1 = createWord('w1', 'subsidy', 'The farm gets a government subsidy.', '2026-01-01');
  const w2 = createWord('w2', 'foible', 'Everyone has a minor foible.', '2026-01-02');
  const w3 = createWord('w3', 'affection', 'She felt deep affection.', '2026-01-03');
  const w1Pending = {
    ...w1,
    level: 4,
    due: '2027-06-01',
    lastReviewed: '2026-12-23',
    updatedAt: '2026-12-23T01:00:00.000Z',
  };

  // --- 情況 A：啟動時有待同步資料 + 本機快取 + PUT 一直沒有回應 ---
  {
    const putGate = createGate();
    const network = createMockNetwork({
      initialWords: [w1, w2, w3],
      wordsPutGate: putGate,
    });

    const app = await mountApp({
      network,
      initialCachedWords: [w1, w2, w3],
      initialPending: { w1: w1Pending },
      waitForInit: false,
    });

    try {
      await app.flush(8);

      // 不可卡在 loading-view，應立刻顯示快取（w1 已複習過，第一張應為 w2 foible）
      assert.equal(app.el('loading-view').classList.contains('hidden'), true, '不可卡在讀取畫面');
      assert.equal(app.el('review-view').classList.contains('hidden'), false, '應立刻進入複習畫面');
      assert.equal(app.el('front-word').textContent, 'foible');
      assert.equal(network.getWordsPutCount(), 1, '背景應發起一次 PUT 寫入');

      // 背景寫入期間使用者繼續複習 w2（按「記得」），並觸發同步，不可重複寫入
      await app.el('remember-btn').click();
      await app.flush(4);
      assert.equal(app.el('front-word').textContent, 'affection');

      await app.el('sync-status-btn').click();
      await app.flush(4);
      assert.equal(network.getWordsPutCount(), 1, '寫入進行中不可重複寫入');

      // 放行原本的 PUT，驗證 w1 已寫回 GitHub、w2 的新複習仍保留在 pending 與本機單字且不被蓋掉
      putGate.resolve();
      await app.flush(10);

      assert.equal(network.getWordsPutCount(), 1, '本次只寫入一次');
      const remoteW1 = network.getWords().find((w) => w.id === 'w1');
      assert.equal(remoteW1.level, 4, '待同步的 w1 應已正確寫入遠端');

      const remainingPending = JSON.parse(app.localStorage.getItem('vocab_app_v1_pending') || '{}');
      assert.equal(remainingPending.w1, undefined, '已同步的 w1 應移出待同步');
      assert.ok(remainingPending.w2, '背景寫入期間的新複習 w2 不可遺失');
      assert.equal(remainingPending.w2.level, 4, 'w2 的新等級不可被蓋掉');
      assert.equal(app.el('front-word').textContent, 'affection', '畫面應留在下一張 affection，不可把 w2 倒回');
    } finally {
      app.cleanup();
    }
  }

  // --- 情況 B：從範例模式返回時有待同步資料 + 本機快取 + PUT 一直沒有回應 ---
  {
    const putGate = createGate();
    const network = createMockNetwork({
      initialWords: [w1, w2, w3],
      wordsPutGate: putGate,
    });
    const app = await mountApp({
      network,
      initialCachedWords: [w1, w2, w3],
      initialPending: { w1: w1Pending },
      online: false, // 先離線啟動讓快取就緒且不觸發 PUT
    });

    try {
      // 切到範例模式
      await app.el('settings-open-btn').click();
      await app.el('settings-demo-btn').click();
      await app.el('settings-demo-confirm-btn').click();
      await app.flush(8);
      assert.equal(app.el('sync-status-btn').dataset.state, 'demo');

      // 恢復連線並按「回到我的單字庫」，此時 PUT 會卡住
      app.setOnline(true);
      await app.el('demo-exit-btn').click();
      await app.flush(8);

      assert.equal(app.el('loading-view').classList.contains('hidden'), true, '返回時不可卡在讀取畫面');
      assert.equal(app.el('review-view').classList.contains('hidden'), false, '返回時應先顯示快取可複習');
      assert.equal(app.el('front-word').textContent, 'foible');
      assert.equal(network.getWordsPutCount(), 1, '背景應只發起一次 PUT');

      // 放行 PUT
      putGate.resolve();
      await app.flush(10);
      assert.equal(network.getWordsPutCount(), 1);
      assert.equal(network.getWords().find((w) => w.id === 'w1').level, 4);
    } finally {
      app.cleanup();
    }
  }
});

// ============================================================================
// AC-11: sw.js 維持不快取 api.github.com 並納入 js/audio.js
// ============================================================================

test('AC-11 (sw.js): sw.js 維持不快取 api.github.com 並將 js/audio.js 列入 shell 快取', () => {
  assert.match(swJsRaw, /url\.hostname === 'api\.github\.com'/);
  assert.match(swJsRaw, /'\.\/js\/audio\.js'/);
});
