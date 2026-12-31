import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIO_MIME_TYPE,
  DEFAULT_ERROR_COOLDOWN_MS,
  DEFAULT_IDB_TIMEOUT_MS,
  DEFAULT_PLAY_START_TIMEOUT_MS,
  computeAudioHash,
  createAudioManager,
  createIndexedDBAudioStore,
} from '../js/audio.js';
import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sampleWordsRaw = fs.readFileSync(path.resolve(repoRoot, 'samples/words.sample.json'), 'utf8');

let importSeq = 0;

function createSilentFakeMp3Bytes(seed = 1, size = 32) {
  const bytes = new Uint8Array(size);
  bytes[0] = 0xff;
  bytes[1] = 0xfb;
  bytes[2] = 0x90;
  bytes[3] = seed & 0xff;
  return bytes;
}

function createGate() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

class FakeClassList {
  constructor(initial = []) { this._set = new Set(initial); }
  add(...names) { for (const n of names) this._set.add(n); }
  remove(...names) { for (const n of names) this._set.delete(n); }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) { this._set.delete(name); return false; }
      this._set.add(name); return true;
    }
    if (force) { this._set.add(name); return true; }
    this._set.delete(name); return false;
  }
  contains(name) { return this._set.has(name); }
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
  get innerHTML() { return this._innerHTML; }
  set innerHTML(val) {
    this._innerHTML = String(val);
    if (val === '') this.children = [];
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  /**
   * 同步派發事件（與瀏覽器 click 事件相同），回傳執行結果；
   * 可用來驗證 speechSynthesis.speak 或 audio.play 是否於點擊事件堆疊內同步呼叫。
   */
  dispatchEventSync(type, event = {}) {
    const list = this.listeners.get(type) || [];
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of list) {
      fn(ev);
    }
    return ev;
  }
  async dispatchEvent(type, event = {}) {
    const list = this.listeners.get(type) || [];
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
    const results = [];
    for (const fn of list) results.push(fn(ev));
    await Promise.all(results);
    return ev;
  }
  click() { return this.dispatchEvent('click'); }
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
  constructor() { this._map = new Map(); }
  getItem(k) { return this._map.has(k) ? this._map.get(k) : null; }
  setItem(k, v) { this._map.set(String(k), String(v)); }
  removeItem(k) { this._map.delete(String(k)); }
  clear() { this._map.clear(); }
}

function createFakeIndexedDB({ hangOpen = false, blockOpen = false } = {}) {
  const databases = new Map();

  function open(dbName) {
    const req = {
      result: null,
      error: null,
      onupgradeneeded: null,
      onblocked: null,
      onsuccess: null,
      onerror: null,
    };

    if (hangOpen) {
      // 故意不觸發任何事件，模擬卡住的 IndexedDB
      return req;
    }

    if (blockOpen) {
      queueMicrotask(() => {
        req.onblocked?.({ target: req });
      });
      return req;
    }

    queueMicrotask(() => {
      let stores = databases.get(dbName);
      const isNew = !stores;
      if (!stores) {
        stores = new Map();
        databases.set(dbName, stores);
      }

      const db = {
        close() {},
        objectStoreNames: { contains: (name) => stores.has(name) },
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
              if (completed && typeof fn === 'function') queueMicrotask(() => fn());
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
      if (isNew) req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });

    return req;
  }

  return { open };
}

function createAudioTestEnv({ playBehavior = null } = {}) {
  const instances = [];
  const playCalls = [];
  const speechCalls = [];
  let urlSeq = 0;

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
      this.pauseCount = 0;
      this.onended = null;
      this.onerror = null;
      this.onpause = null;
      this.onplay = null;
      instances.push(this);
    }
    play() {
      playCalls.push({ src: this.src, audio: this });
      if (typeof playBehavior === 'function') {
        return playBehavior(this, playCalls.length);
      }
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      this.pauseCount += 1;
    }
  }

  const speechSynthesis = {
    getVoices: () => [{ lang: 'en-US', localService: true }],
    addEventListener() {},
    cancel() {},
    speak(utterance) {
      speechCalls.push({ text: utterance.text, lang: utterance.lang, rate: utterance.rate, utterance });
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

  const prev = {
    window: globalThis.window,
    Audio: globalThis.Audio,
    SpeechSynthesisUtterance: globalThis.SpeechSynthesisUtterance,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
  };

  globalThis.Audio = FakeAudio;
  globalThis.SpeechSynthesisUtterance = FakeSpeechSynthesisUtterance;
  globalThis.window = { Audio: FakeAudio, speechSynthesis };
  URL.createObjectURL = () => `blob:review-${++urlSeq}`;
  URL.revokeObjectURL = () => {};

  return {
    FakeAudio,
    FakeSpeechSynthesisUtterance,
    speechSynthesis,
    instances,
    playCalls,
    speechCalls,
    restore() {
      globalThis.window = prev.window;
      globalThis.Audio = prev.Audio;
      globalThis.SpeechSynthesisUtterance = prev.SpeechSynthesisUtterance;
      URL.createObjectURL = prev.createObjectURL;
      URL.revokeObjectURL = prev.revokeObjectURL;
    },
  };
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

async function mountAppForReview({
  fetchImpl,
  audioEnv,
  fakeIndexedDB = createFakeIndexedDB(),
  token = 'test-token-review-valid',
  initialCachedWords = null,
  initialPending = null,
  online = true,
  waitForInit = true,
} = {}) {
  const localStorage = new FakeStorage();
  if (token) localStorage.setItem('vocab_app_v1_token', token);
  localStorage.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-US',
    rate: 1.0,
    sound: false,
    animations: false,
  }));
  if (initialCachedWords) localStorage.setItem('vocab_app_v1_words', JSON.stringify(initialCachedWords));
  if (initialPending) localStorage.setItem('vocab_app_v1_pending', JSON.stringify(initialPending));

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
        : id === 'setting-accent' || id === 'setting-rate' ? 'select' : 'div';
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

  const documentMock = {
    documentElement: new FakeElement('html'),
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener() {},
  };

  let isOnline = online;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    location: globalThis.location,
    indexedDB: globalThis.indexedDB,
  };

  globalThis.window = {
    speechSynthesis: audioEnv.speechSynthesis,
    Audio: audioEnv.FakeAudio,
    getSelection: () => ({ toString: () => '' }),
    addEventListener() {},
  };
  globalThis.document = documentMock;
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchImpl;
  globalThis.location = { protocol: 'https:' };
  globalThis.indexedDB = fakeIndexedDB;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return isOnline; } },
  });

  const flush = async (ticks = 10) => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  await import(new URL(`../js/app.js?t006rev=${++importSeq}`, import.meta.url).href);
  if (waitForInit) await flush();

  return {
    el: (id) => elements.get(id),
    localStorage,
    flush,
    setSelectValue: async (id, val) => {
      const node = elements.get(id);
      node.value = val;
      await node.dispatchEvent('change');
    },
    cleanup() {
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      globalThis.localStorage = prev.localStorage;
      globalThis.fetch = prev.fetch;
      globalThis.location = prev.location;
      globalThis.indexedDB = prev.indexedDB;
      if (navigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
      }
    },
  };
}

// ============================================================================
// 必修 1：點擊當下只看記憶體，沒有錄音時於同一點擊事件內同步觸發內建語音；有錄音時同步呼叫 play()
// ============================================================================

// T-019（Evan 2026-12-31）：有錄音但還沒抓到時改為等錄音，不再立即用手機語音。
test('PR #12 Review 必修 #1: 404 或尚未載入記憶體時，內建語音在點擊事件內同步觸發；已進記憶體時 audio.play() 亦同步觸發', async () => {
  const audioEnv = createAudioTestEnv();
  const fakeIdb = createFakeIndexedDB();
  const store = createIndexedDBAudioStore({ idbFactory: fakeIdb });
  const hash = computeAudioHash('subsidy');
  await store.putAudio(hash, createSilentFakeMp3Bytes(7).buffer, 100);

  try {
    const manager = createAudioManager({
      store,
      fetchImpl: async () => ({ ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } }),
    });

    // 情境 A：錄音只在 IndexedDB、還沒進記憶體 → 點擊當下先播無聲片段解鎖，讀到後播錄音，不用手機語音
    manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    assert.equal(audioEnv.playCalls.length, 1, '必須在點擊當下同步呼叫 audio.play() 解鎖');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(audioEnv.playCalls.length, 2, '讀到本機錄音後播出');
    assert.equal(audioEnv.speechCalls.length, 0);

    // 情境 B：現在記憶體已有錄音 → 下一次點擊必須同步呼叫 audio.play()
    manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    assert.equal(audioEnv.playCalls.length, 3, '記憶體已有錄音時，必須同步呼叫 audio.play()');
    assert.equal(audioEnv.speechCalls.length, 0, '不應呼叫內建語音');

    // 情境 C：404 單字 → 等查完才用手機語音；之後再按就在點擊當下同步觸發
    manager.speak('missingword', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(audioEnv.speechCalls.length, 1);
    manager.speak('missingword', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    assert.equal(audioEnv.speechCalls.length, 2, '已知沒有錄音時，點擊當下同步觸發');
  } finally {
    audioEnv.restore();
  }
});

// ============================================================================
// 必修 2：IndexedDB 卡住不回應或觸發 onblocked 時，逾時後改用記憶體保存，下載與播放照常
// ============================================================================

test('PR #12 Review 必修 #2: IndexedDB 開啟卡住或 onblocked 時，短逾時後改用記憶體保存，下載與播放照常', async () => {
  assert.equal(DEFAULT_IDB_TIMEOUT_MS, 2000, '預設 IDB 逾時應為 2 秒');

  for (const mode of ['hangOpen', 'blockOpen']) {
    const audioEnv = createAudioTestEnv();
    let fetchCount = 0;
    const fakeIdb = createFakeIndexedDB({
      hangOpen: mode === 'hangOpen',
      blockOpen: mode === 'blockOpen',
    });
    const store = createIndexedDBAudioStore({
      idbFactory: fakeIdb,
      timeoutMs: 40,
    });

    try {
      const manager = createAudioManager({
        store,
        fetchImpl: async () => {
          fetchCount += 1;
          const bytes = createSilentFakeMp3Bytes(3);
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
            async arrayBuffer() { return bytes.buffer; },
          };
        },
      });

      // 剛開啟時還沒下載好（離線也沒有網路問題時）：按下後等錄音，IDB 卡住不影響
      const fallbackNote = `${mode}: 按下後應抓到並播放錄音`;
      manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(audioEnv.speechCalls.length, 0, fallbackNote);
      assert.equal(audioEnv.playCalls.length, 2, fallbackNote);

      // 預載在 IDB 逾時／blocked 後應改用記憶體保存並正常向 GitHub 下載
      manager.prefetchCards([{ word: 'subsidy', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(store.isUsingMemoryFallback(), true, `${mode}: 應切換為記憶體保存`);
      assert.equal(fetchCount, 1, `${mode}: 應正常向 GitHub 下載錄音`);

      // 下一次點喇叭應直接播錄音
      manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
      assert.equal(audioEnv.playCalls.length, 3, `${mode}: 下載後應正常播放錄音`);
    } finally {
      audioEnv.restore();
    }
  }
});

// ============================================================================
// 必修 3：切到範例模式或英式後，立即清空佇列並取消進行中下載；切回後恢復
// ============================================================================

test('PR #12 Review 必修 #3: 切到範例模式或英式後立即取消預載且不再送請求；切回美式／自己單字庫後恢復', async () => {
  const words = [
    createWord('w1', 'alpha', 'Alpha sentence.', '2026-01-01'),
    createWord('w2', 'beta', 'Beta sentence.', '2026-01-02'),
    createWord('w3', 'gamma', 'Gamma sentence.', '2026-01-03'),
    createWord('w4', 'delta', 'Delta sentence.', '2026-01-04'),
  ];
  const audioGates = [];
  const audioReqs = [];
  const abortedSignals = [];

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    if (urlStr.endsWith('samples/words.sample.json')) {
      return { ok: true, status: 200, async json() { return JSON.parse(sampleWordsRaw); } };
    }
    if (urlStr.includes('/contents/words.json')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { sha: 's1', encoding: 'base64', content: utf8ToBase64(JSON.stringify(words, null, 1)) };
        },
      };
    }
    if (urlStr.includes('/contents/audio/af_heart/')) {
      audioReqs.push(urlStr);
      const gate = createGate();
      audioGates.push(gate);
      if (options.signal) {
        options.signal.addEventListener('abort', () => {
          abortedSignals.push(urlStr);
          gate.resolve();
        });
      }
      await gate.promise;
      if (options.signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      const bytes = createSilentFakeMp3Bytes(1);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
        async arrayBuffer() { return bytes.buffer; },
      };
    }
    throw new Error(`Unexpected URL: ${urlStr}`);
  };

  const audioEnv = createAudioTestEnv();
  const app = await mountAppForReview({ fetchImpl, audioEnv });

  try {
    // 啟動後最多只發起前 2 個並發請求（其餘 6 個在等待佇列）
    assert.equal(audioReqs.length, 2, '啟動後先送出 2 個並發請求');

    // 立刻切換到範例模式
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush(8);

    assert.equal(abortedSignals.length, 2, '切到範例模式時應取消進行中的 2 個下載');
    assert.equal(audioReqs.length, 2, '切到範例模式後不可再送出佇列中的其餘請求');

    // 切回自己的單字庫 → 恢復預載
    await app.el('demo-exit-btn').click();
    await app.flush(6);
    assert.ok(audioReqs.length > 2, '切回自己的單字庫後應恢復下載');

    // 接著切到英式英文 → 再次取消進行中下載並清空佇列
    const countAtUkSwitch = audioReqs.length;
    await app.setSelectValue('setting-accent', 'en-GB');
    await app.flush(8);
    assert.equal(audioReqs.length, countAtUkSwitch, '切到英式後不可再送出任何新請求');

    // 切回美式英文 → 恢復預載
    await app.setSelectValue('setting-accent', 'en-US');
    await app.flush(6);
    assert.ok(audioReqs.length > countAtUkSwitch, '切回美式後應恢復下載');
  } finally {
    for (const g of audioGates) g.resolve();
    app.cleanup();
    audioEnv.restore();
  }
});

// ============================================================================
// 一併修 1：壞檔不可永久保存（當天最多重抓一次）；NotAllowedError 不可刪檔
// ============================================================================

test('PR #12 Review 一併修 #1: 解碼壞檔刪記憶體與本機且當天最多重抓一次；NotAllowedError 不可刪檔', async () => {
  let fakeToday = '2026-12-23';
  let fetchCount = 0;
  let rejectKind = 'NotSupportedError';

  const audioEnv = createAudioTestEnv({
    playBehavior: () => {
      if (rejectKind) {
        const err = new Error(rejectKind);
        err.name = rejectKind;
        return Promise.reject(err);
      }
      return Promise.resolve();
    },
  });

  const fakeIdb = createFakeIndexedDB();
  const store = createIndexedDBAudioStore({ idbFactory: fakeIdb });

  try {
    const manager = createAudioManager({
      store,
      getToday: () => fakeToday,
      fetchImpl: async () => {
        fetchCount += 1;
        const bytes = createSilentFakeMp3Bytes(fetchCount);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
          async arrayBuffer() { return bytes.buffer; },
        };
      },
    });

    const hash = computeAudioHash('subsidy');

    // 1) 下載壞檔 → 播放發生 NotSupportedError → 刪記憶體與本機，並允許當天重抓一次
    manager.prefetchCards([{ word: 'subsidy', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCount, 1);

    manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(audioEnv.speechCalls.length, 1, '壞檔播放失敗應退回內建語音');
    assert.equal(fetchCount, 2, '同一筆壞檔當天應重抓一次');

    // 2) 重抓後依然壞檔 → 再次刪除且記為當日不可用，不可再重抓第二次
    manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fetchCount, 2, '同一筆壞檔當天最多重抓一次，不可無限重抓');
    assert.equal(await store.getAudio(hash), null, '壞檔不可永久留在本機');

    // 3) 隔天修復後可重新下載；若遇 NotAllowedError（手勢限制）絕不可刪檔
    fakeToday = '2026-12-24';
    rejectKind = 'NotAllowedError';
    manager.prefetchCards([{ word: 'subsidy', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCount, 3, '隔天應重新下載');

    manager.speak('subsidy', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(await store.getAudio(hash), 'NotAllowedError 絕不可刪除本機保存的錄音');
    assert.equal(fetchCount, 3, 'NotAllowedError 不可觸發重抓');
  } finally {
    audioEnv.restore();
  }
});

// ============================================================================
// 一併修 2：500、逾時或連線失敗後暫停一段時間再試
// ============================================================================

test('PR #12 Review 一併修 #2: 500／逾時／連線失敗後暫停冷卻，快速翻多張不狂送請求，冷卻後恢復', async () => {
  assert.equal(DEFAULT_ERROR_COOLDOWN_MS, 60 * 1000);

  const audioEnv = createAudioTestEnv();
  let fakeNow = 10000;
  let fetchCount = 0;
  let failServer = true;

  try {
    const manager = createAudioManager({
      store: createIndexedDBAudioStore({ idbFactory: createFakeIndexedDB() }),
      nowFn: () => fakeNow,
      errorCooldownMs: 5000,
      fetchImpl: async () => {
        fetchCount += 1;
        if (failServer) {
          return { ok: false, status: 500, async arrayBuffer() { return new ArrayBuffer(0); } };
        }
        const bytes = createSilentFakeMp3Bytes(1);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
          async arrayBuffer() { return bytes.buffer; },
        };
      },
    });

    // 模擬快速連續翻 15 張卡，伺服器持續回 500
    for (let i = 0; i < 15; i += 1) {
      manager.prefetchCards(
        [
          { word: `w${i}`, example: `ex${i}` },
          { word: `w${i + 1}`, example: `ex${i + 1}` },
        ],
        { token: 'tok', mode: 'github', accent: 'en-US' },
      );
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.ok(fetchCount <= 2, `500 錯誤後應暫停，15 張卡最多只應送出 <= 2 請求，實際 ${fetchCount}`);

    // 冷卻時間過後且伺服器恢復 → 應恢復下載
    fakeNow += 6000;
    failServer = false;
    manager.prefetchCards([{ word: 'recovered', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCount, 3, '冷卻結束後應恢復下載');
  } finally {
    audioEnv.restore();
  }
});

// ============================================================================
// 一併修 3：系統 pause 中斷恢復喇叭樣式；play() 永遠不結束時 3 秒內退回內建語音且晚到錄音不可再出聲
// ============================================================================

test('PR #12 Review 一併修 #3: pause 事件恢復喇叭樣式；play() 卡住逾時退回內建語音且晚到 resolve 立即靜音', async () => {
  assert.equal(DEFAULT_PLAY_START_TIMEOUT_MS, 3000, '預設 play() 逾時應為 3 秒');

  let playGate = null;
  const audioEnv = createAudioTestEnv({
    playBehavior: (audio) => {
      if (playGate) {
        return playGate.promise.then(() => { audio.paused = false; });
      }
      audio.paused = false;
      return Promise.resolve();
    },
  });

  const store = createIndexedDBAudioStore({ idbFactory: createFakeIndexedDB() });
  await store.putAudio(computeAudioHash('subsidy'), createSilentFakeMp3Bytes(1).buffer, 100);

  try {
    const manager = createAudioManager({
      store,
      playStartTimeoutMs: 40,
      fetchImpl: async () => ({ ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } }),
    });
    // 預熱進記憶體
    manager.prefetchCards([{ word: 'subsidy', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));

    // 1) 系統中斷觸發 pause 事件 → onEnd 應立即被呼叫恢復喇叭原狀
    let speaking = false;
    manager.speak('subsidy', {
      lang: 'en-US',
      rate: 1,
      token: 'tok',
      mode: 'github',
      onStart: () => { speaking = true; },
      onEnd: () => { speaking = false; },
    });
    assert.equal(speaking, true);
    audioEnv.instances[0].onpause?.();
    assert.equal(speaking, false, '系統觸發 pause 事件時應恢復喇叭原狀');

    // 2) play() 一直沒結果 → 逾時退回內建語音；晚到 resolve 必須立刻 pause 不可再出聲
    playGate = createGate();
    manager.speak('subsidy', {
      lang: 'en-US',
      rate: 1,
      token: 'tok',
      mode: 'github',
      onStart: () => { speaking = true; },
      onEnd: () => { speaking = false; },
    });
    assert.equal(audioEnv.speechCalls.length, 0);

    await new Promise((r) => setTimeout(r, 70));
    assert.equal(audioEnv.speechCalls.length, 1, 'play() 逾時後應退回內建語音');

    // 晚到的 play() promise 終於 resolve，必須立刻被 pause，不可再出聲
    playGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(audioEnv.instances[0].paused, true, '晚到的錄音不可再出聲');
    assert.equal(audioEnv.instances[0].src, '', '晚到的錄音應清除 src');
  } finally {
    audioEnv.restore();
  }
});

// ============================================================================
// 一併修 4（第 9 點補強）：背景同步中按「清除權杖」，頂部狀態立刻變「未連線」不停在「同步中…」
// ============================================================================

test('PR #12 Review 一併修 #4: 背景同步進行中按清除本機權杖，頂部狀態立刻變「未連線」，不可停在「同步中…」', async () => {
  const w1 = createWord('w1', 'subsidy', 'The farm gets a government subsidy.', '2026-01-01');
  const w1Pending = {
    ...w1,
    level: 4,
    due: '2027-06-01',
    lastReviewed: '2026-12-23',
    updatedAt: '2026-12-23T01:00:00.000Z',
  };
  const putGate = createGate();

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    const method = (options.method || 'GET').toUpperCase();
    if (urlStr.includes('/contents/words.json')) {
      if (method === 'GET') {
        return {
          ok: true,
          status: 200,
          async json() {
            return { sha: 's1', encoding: 'base64', content: utf8ToBase64(JSON.stringify([w1], null, 1)) };
          },
        };
      }
      if (method === 'PUT') {
        await putGate.promise;
        return { ok: true, status: 200, async json() { return { content: { sha: 's2' } }; } };
      }
    }
    return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
  };

  const audioEnv = createAudioTestEnv();
  const app = await mountAppForReview({
    fetchImpl,
    audioEnv,
    initialCachedWords: [w1],
    initialPending: { w1: w1Pending },
    waitForInit: false,
  });

  try {
    await app.flush(6);
    assert.equal(app.el('sync-status-btn').dataset.state, 'syncing', '背景寫入中應顯示同步中…');

    // 同步進行中按「清除本機權杖」
    await app.el('settings-clear-token-btn').click();
    await app.flush(4);

    assert.equal(app.el('setup-view').classList.contains('hidden'), false);
    assert.equal(app.el('sync-status-btn').dataset.state, 'idle', '清除權杖後不可停在 syncing');
    assert.equal(app.el('sync-status-text').textContent, '未連線', '清除權杖後頂部狀態應顯示未連線');

    // 晚到的 PUT 完成後仍維持未連線與設定畫面
    putGate.resolve();
    await app.flush(6);
    assert.equal(app.el('sync-status-btn').dataset.state, 'idle');
    assert.equal(app.el('setup-view').classList.contains('hidden'), false);
  } finally {
    putGate.resolve();
    app.cleanup();
    audioEnv.restore();
  }
});
