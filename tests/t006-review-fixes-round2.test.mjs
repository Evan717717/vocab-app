import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIO_PENDING_CLEAR_KEY,
  computeAudioHash,
  createAudioManager,
  createIndexedDBAudioStore,
} from '../js/audio.js';
import { utf8ToBase64 } from '../js/github.js';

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

/**
 * 可動態切換是否卡住（hang）的 FakeIndexedDB，方便模擬「逾時過一次 → 恢復 → 清除／重開」。
 */
function createControllableIndexedDB() {
  const databases = new Map();
  let hangOpen = false;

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

  return {
    open,
    setHangOpen(v) { hangOpen = Boolean(v); },
  };
}

function createAudioTestEnv() {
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
      this.onended = null;
      this.onerror = null;
      this.onpause = null;
      this.onplay = null;
    }
    play() {
      this.paused = false;
      playCalls.push({ src: this.src });
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  }

  const speechSynthesis = {
    getVoices: () => [{ lang: 'en-US', localService: true }],
    addEventListener() {},
    cancel() {},
    speak(utterance) {
      speechCalls.push({ text: utterance.text, lang: utterance.lang });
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
  URL.createObjectURL = () => `blob:r2-${++urlSeq}`;
  URL.revokeObjectURL = () => {};

  return {
    FakeAudio,
    FakeSpeechSynthesisUtterance,
    speechSynthesis,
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

async function mountAppRound2({
  fetchImpl,
  audioEnv,
  fakeIndexedDB = createControllableIndexedDB(),
  token = 'token-initial',
  online = true,
  waitForInit = false,
} = {}) {
  const localStorage = new FakeStorage();
  if (token) localStorage.setItem('vocab_app_v1_token', token);
  localStorage.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-US',
    rate: 1.0,
    sound: false,
    animations: false,
  }));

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

  const winListeners = new Map();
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
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    async dispatchEvent(type, ev = {}) {
      for (const fn of winListeners.get(type) || []) await fn({ type, ...ev });
    },
  };
  globalThis.document = {
    documentElement: new FakeElement('html'),
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener() {},
  };
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchImpl;
  globalThis.location = { protocol: 'https:' };
  globalThis.indexedDB = fakeIndexedDB;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return isOnline; } },
  });

  const flush = async (ticks = 8) => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  await import(new URL(`../js/app.js?t006r2=${++importSeq}`, import.meta.url).href);
  if (waitForInit) await flush();

  return {
    el: (id) => elements.get(id),
    localStorage,
    flush,
    setOnline: (v) => { isOnline = Boolean(v); },
    dispatchOnline: async () => {
      isOnline = true;
      await globalThis.window.dispatchEvent('online');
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
// 第二輪必修 1：本機預熱與網路下載分開（不受 500／401／429 暫停或 2 個卡住下載影響）
// ============================================================================

test('PR #12 Round 2 必修 #1: 網路暫停（500）或兩個下載卡住時，本機已存在的錄音仍會預熱進記憶體，第一次點就播錄音', async () => {
  const audioEnv = createAudioTestEnv();
  const fakeIdb = createControllableIndexedDB();
  const store = createIndexedDBAudioStore({ idbFactory: fakeIdb });

  // 預先在手機 IndexedDB 放入 2 筆已有錄音
  await store.putAudio(computeAudioHash('cached1'), createSilentFakeMp3Bytes(1).buffer, 100);
  await store.putAudio(computeAudioHash('cached2'), createSilentFakeMp3Bytes(2).buffer, 200);

  const hungGate1 = createGate();
  const hungGate2 = createGate();
  let mode = '500';

  try {
    const manager = createAudioManager({
      store,
      errorCooldownMs: 60000,
      fetchImpl: async (url) => {
        const s = String(url);
        if (mode === '500') {
          return { ok: false, status: 500, async arrayBuffer() { return new ArrayBuffer(0); } };
        }
        if (s.includes(computeAudioHash('hung1'))) {
          await hungGate1.promise;
        }
        if (s.includes(computeAudioHash('hung2'))) {
          await hungGate2.promise;
        }
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      },
    });

    // 情境 A：先讓新卡觸發 500 進入網路暫停期
    manager.prefetchCards([{ word: 'newcard500', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));

    // 暫停期間翻到已有本機錄音的 cached1 → 必須不受暫停影響立刻從 IndexedDB 預熱進記憶體
    manager.prefetchCards([{ word: 'cached1', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));

    manager.speak('cached1', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    assert.equal(audioEnv.playCalls.length, 1, '網路暫停期間，本機已有錄音第一次點就應播錄音');
    assert.equal(audioEnv.speechCalls.length, 0, '不應退回內建語音');

    // 情境 B：解除暫停，讓 2 個下載佔滿並發名額並卡住，再翻到 cached2
    mode = 'hung';
    manager.handleOnline();
    manager.prefetchCards(
      [{ word: 'hung1', example: 'hung2' }, { word: 'cached2', example: '' }],
      { token: 'tok', mode: 'github', accent: 'en-US' },
    );
    await new Promise((r) => setTimeout(r, 30));

    manager.speak('cached2', { lang: 'en-US', rate: 1, token: 'tok', mode: 'github' });
    assert.equal(audioEnv.playCalls.length, 2, '兩個下載都卡住時，本機已有錄音仍應完成預熱並第一次就播錄音');
    assert.equal(audioEnv.speechCalls.length, 0);
  } finally {
    hungGate1.resolve();
    hungGate2.resolve();
    audioEnv.restore();
  }
});

// ============================================================================
// 第二輪必修 2：IndexedDB 逾時過一次後，清除權杖仍刪掉真正資料庫；刪不了則記待清除標記、下次啟動前補清
// ============================================================================

test('PR #12 Round 2 必修 #2: IDB 逾時過一次後清除權杖仍會刪真庫；若當下仍卡住則記待清除標記於下次啟動先補清', async () => {
  const prevLS = globalThis.localStorage;
  const ls = new FakeStorage();
  globalThis.localStorage = ls;

  try {
    // --- 情況 A：原本有 8 筆錄音 → IDB 逾時一次切記憶體 → IDB 恢復 → 清除權杖 → 再重開應為 0 筆 ---
    {
      const idb = createControllableIndexedDB();
      const store1 = createIndexedDBAudioStore({ dbName: 'r2_clear_a', idbFactory: idb, timeoutMs: 30 });
      for (let i = 1; i <= 8; i += 1) {
        await store1.putAudio(computeAudioHash(`wordA${i}`), createSilentFakeMp3Bytes(i).buffer, i * 10);
      }
      assert.equal((await store1.getStats()).count, 8);

      // 重開並讓 IDB 逾時一次
      idb.setHangOpen(true);
      const store2 = createIndexedDBAudioStore({ dbName: 'r2_clear_a', idbFactory: idb, timeoutMs: 30 });
      assert.equal(await store2.getAudio(computeAudioHash('wordA1')), null);
      assert.equal(store2.isUsingMemoryFallback(), true);

      // IDB 恢復後按清除權杖
      idb.setHangOpen(false);
      await store2.clearAll();
      assert.equal(ls.getItem(AUDIO_PENDING_CLEAR_KEY), null, '真正清掉後不應留下待清除標記');

      // 再次重開確認 8 筆皆已刪除
      const store3 = createIndexedDBAudioStore({ dbName: 'r2_clear_a', idbFactory: idb, timeoutMs: 30 });
      assert.equal((await store3.getStats()).count, 0, '重開後真正資料庫應為 0 筆');
    }

    // --- 情況 B：清除權杖當下 IDB 仍卡住 → 記待清除標記 → 下次啟動讀取任何錄音前先補清並移除標記 ---
    {
      const idb = createControllableIndexedDB();
      const store1 = createIndexedDBAudioStore({ dbName: 'r2_clear_b', idbFactory: idb, timeoutMs: 30 });
      for (let i = 1; i <= 8; i += 1) {
        await store1.putAudio(computeAudioHash(`wordB${i}`), createSilentFakeMp3Bytes(i).buffer, i * 10);
      }

      // IDB 卡住時按清除權杖
      idb.setHangOpen(true);
      const store2 = createIndexedDBAudioStore({ dbName: 'r2_clear_b', idbFactory: idb, timeoutMs: 30 });
      await store2.clearAll();
      assert.equal(ls.getItem(AUDIO_PENDING_CLEAR_KEY), '1', '當下無法清除時應只記待清除布林標記');

      // 下次啟動 IDB 恢復正常 → 讀取任何錄音前必須先補清並移除標記
      idb.setHangOpen(false);
      const store3 = createIndexedDBAudioStore({ dbName: 'r2_clear_b', idbFactory: idb, timeoutMs: 30 });
      const readAttempt = await store3.getAudio(computeAudioHash('wordB1'));
      assert.equal(readAttempt, null, '下次啟動讀取任何錄音前必須已補清舊錄音');
      assert.equal((await store3.getStats()).count, 0);
      assert.equal(ls.getItem(AUDIO_PENDING_CLEAR_KEY), null, '補清成功後應移除待清除標記');
    }
  } finally {
    globalThis.localStorage = prevLS;
  }
});

// ============================================================================
// 第二輪必修 3：儲存權杖獨立序號與讀取／儲存／切換範例／清除權杖交錯情境
// ============================================================================

test('PR #12 Round 2 必修 #3: 首次讀取很慢 → 切範例或清除權杖 → 存錯誤權杖，皆回到目前模式畫面不停在 loading-view', async () => {
  // 情境 A：首次讀取很慢 → 切範例 → 存錯誤權杖 → 回到範例畫面
  {
    const initGate = createGate();
    const audioEnv = createAudioTestEnv();
    const fetchImpl = async (url, options = {}) => {
      const s = String(url);
      const token = (options.headers?.Authorization || '').replace(/^Bearer\s+/, '');
      if (s.endsWith('samples/words.sample.json')) {
        return { ok: true, status: 200, async json() { return JSON.parse(sampleWordsRaw); } };
      }
      if (s.includes('/contents/words.json')) {
        if (token === 'token-initial') {
          await initGate.promise;
          return { ok: true, status: 200, async json() { return { sha: 's1', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('w1', 'alpha')])) }; } };
        }
        return { ok: false, status: 401, async json() { return { message: 'Bad credentials' }; } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    };

    const app = await mountAppRound2({ fetchImpl, audioEnv, token: 'token-initial' });
    try {
      await app.flush(2);
      // 首次讀取很慢時切到範例模式
      await app.el('settings-open-btn').click();
      await app.el('settings-demo-btn').click();
      await app.el('settings-demo-confirm-btn').click();
      await app.flush(6);
      assert.equal(app.el('sync-status-btn').dataset.state, 'demo');

      // 在範例模式中存錯誤權杖
      await app.el('settings-open-btn').click();
      app.el('settings-token-input').value = 'bad-token';
      await app.el('settings-save-token-btn').click();
      await app.flush(6);

      assert.equal(app.el('loading-view').classList.contains('hidden'), true, '不可停在 loading-view');
      assert.equal(app.el('review-view').classList.contains('hidden'), false, '應回到範例模式的 review-view');
      assert.equal(app.el('sync-status-btn').dataset.state, 'demo');
    } finally {
      initGate.resolve();
      app.cleanup();
      audioEnv.restore();
    }
  }

  // 情境 B：首次讀取很慢 → 清除權杖 → 存錯誤權杖 → 回到 setup-view
  {
    const initGate = createGate();
    const audioEnv = createAudioTestEnv();
    const fetchImpl = async (url, options = {}) => {
      const s = String(url);
      const token = (options.headers?.Authorization || '').replace(/^Bearer\s+/, '');
      if (s.includes('/contents/words.json')) {
        if (token === 'token-initial') {
          await initGate.promise;
          return { ok: true, status: 200, async json() { return { sha: 's1', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('w1', 'alpha')])) }; } };
        }
        return { ok: false, status: 401, async json() { return { message: 'Bad credentials' }; } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    };

    const app = await mountAppRound2({ fetchImpl, audioEnv, token: 'token-initial' });
    try {
      await app.flush(2);
      await app.el('settings-clear-token-btn').click();
      await app.flush(4);
      assert.equal(app.el('setup-view').classList.contains('hidden'), false);

      await app.el('settings-open-btn').click();
      app.el('settings-token-input').value = 'bad-token';
      await app.el('settings-save-token-btn').click();
      await app.flush(6);

      assert.equal(app.el('loading-view').classList.contains('hidden'), true, '不可停在 loading-view');
      assert.equal(app.el('setup-view').classList.contains('hidden'), false, '無權杖時應回到 setup-view');
    } finally {
      initGate.resolve();
      app.cleanup();
      audioEnv.restore();
    }
  }
});

test('PR #12 Round 2 必修 #3: 存 B（慢）→ 存 C（快）不被 B 蓋回；存 B（慢）→ 切範例／清權杖，B 晚到成功或失敗皆作廢', async () => {
  // 1) 先存 B（慢），再存 C（快）→ 最後權杖與單字都是 C，不被 B 蓋回去
  {
    const gateB = createGate();
    const audioEnv = createAudioTestEnv();
    const fetchImpl = async (url, options = {}) => {
      const s = String(url);
      const token = (options.headers?.Authorization || '').replace(/^Bearer\s+/, '');
      if (s.includes('/contents/words.json')) {
        if (token === 'token-B') {
          await gateB.promise;
          return { ok: true, status: 200, async json() { return { sha: 'sb', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('wb', 'fromB')])) }; } };
        }
        if (token === 'token-C') {
          return { ok: true, status: 200, async json() { return { sha: 'sc', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('wc', 'fromC')])) }; } };
        }
        return { ok: true, status: 200, async json() { return { sha: 's0', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('w0', 'fromInit')])) }; } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    };

    const app = await mountAppRound2({ fetchImpl, audioEnv, waitForInit: true });
    try {
      // 存 B（慢）
      await app.el('settings-open-btn').click();
      app.el('settings-token-input').value = 'token-B';
      const saveBPromise = app.el('settings-save-token-btn').click();
      await app.flush(2);

      // 存 C（快）
      await app.el('settings-open-btn').click();
      app.el('settings-token-input').value = 'token-C';
      await app.el('settings-save-token-btn').click();
      await app.flush(6);
      assert.equal(app.localStorage.getItem('vocab_app_v1_token'), 'token-C');
      assert.equal(app.el('front-word').textContent, 'fromC');

      // B 晚到完成，絕不可覆蓋 C
      gateB.resolve();
      await saveBPromise;
      await app.flush(6);
      assert.equal(app.localStorage.getItem('vocab_app_v1_token'), 'token-C', '權杖不可被晚到的 B 蓋回');
      assert.equal(app.el('front-word').textContent, 'fromC', '畫面不可被晚到的 B 蓋回');
    } finally {
      gateB.resolve();
      app.cleanup();
      audioEnv.restore();
    }
  }

  // 2) 存有效權杖 B（慢）→ 切到範例 → B 晚到成功，不可拉回自己單字庫、不可存 B
  {
    const gateB = createGate();
    const audioEnv = createAudioTestEnv();
    const fetchImpl = async (url, options = {}) => {
      const s = String(url);
      const token = (options.headers?.Authorization || '').replace(/^Bearer\s+/, '');
      if (s.endsWith('samples/words.sample.json')) {
        return { ok: true, status: 200, async json() { return JSON.parse(sampleWordsRaw); } };
      }
      if (s.includes('/contents/words.json')) {
        if (token === 'token-B') {
          await gateB.promise;
          return { ok: true, status: 200, async json() { return { sha: 'sb', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('wb', 'fromB')])) }; } };
        }
        return { ok: true, status: 200, async json() { return { sha: 's0', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('w0', 'fromInit')])) }; } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    };

    const app = await mountAppRound2({ fetchImpl, audioEnv, waitForInit: true });
    try {
      await app.el('settings-open-btn').click();
      app.el('settings-token-input').value = 'token-B';
      const saveBPromise = app.el('settings-save-token-btn').click();
      await app.flush(2);

      // 切到範例模式
      await app.el('settings-open-btn').click();
      await app.el('settings-demo-btn').click();
      await app.el('settings-demo-confirm-btn').click();
      await app.flush(6);
      assert.equal(app.el('sync-status-btn').dataset.state, 'demo');

      // B 晚到成功：不可存 B、不可拉回 github 模式
      gateB.resolve();
      await saveBPromise;
      await app.flush(6);
      assert.equal(app.el('sync-status-btn').dataset.state, 'demo', '不可被晚到的儲存拉回自己單字庫');
      assert.equal(app.localStorage.getItem('vocab_app_v1_token'), 'token-initial', '作廢的儲存不可寫入權杖 B');
    } finally {
      gateB.resolve();
      app.cleanup();
      audioEnv.restore();
    }
  }

  // 3) 存 B（慢）→ 清除權杖 → B 晚到（成功）→ 停在 setup-view、無權杖、不跳提示
  {
    const gateB = createGate();
    const audioEnv = createAudioTestEnv();
    const fetchImpl = async (url, options = {}) => {
      const s = String(url);
      const token = (options.headers?.Authorization || '').replace(/^Bearer\s+/, '');
      if (s.includes('/contents/words.json')) {
        if (token === 'token-B') {
          await gateB.promise;
          return { ok: true, status: 200, async json() { return { sha: 'sb', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('wb', 'fromB')])) }; } };
        }
        return { ok: true, status: 200, async json() { return { sha: 's0', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('w0', 'fromInit')])) }; } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    };

    const app = await mountAppRound2({ fetchImpl, audioEnv, waitForInit: true });
    try {
      await app.el('settings-open-btn').click();
      app.el('settings-token-input').value = 'token-B';
      const saveBPromise = app.el('settings-save-token-btn').click();
      await app.flush(2);

      await app.el('settings-clear-token-btn').click();
      await app.flush(4);
      const toastAfterClear = app.el('toast').textContent;

      gateB.resolve();
      await saveBPromise;
      await app.flush(6);

      assert.equal(app.el('setup-view').classList.contains('hidden'), false, '必須停在首次設定畫面');
      assert.equal(app.localStorage.getItem('vocab_app_v1_token'), null, '不可存入已作廢的 B 權杖');
      assert.equal(app.el('toast').textContent, toastAfterClear, '作廢的儲存不可跳新提示');
    } finally {
      gateB.resolve();
      app.cleanup();
      audioEnv.restore();
    }
  }

  // 4) 存 B（慢）→ 切範例 → B 晚到失敗 → 停在範例模式、不跳提示、不蓋畫面
  {
    const gateB = createGate();
    const audioEnv = createAudioTestEnv();
    const fetchImpl = async (url, options = {}) => {
      const s = String(url);
      const token = (options.headers?.Authorization || '').replace(/^Bearer\s+/, '');
      if (s.endsWith('samples/words.sample.json')) {
        return { ok: true, status: 200, async json() { return JSON.parse(sampleWordsRaw); } };
      }
      if (s.includes('/contents/words.json')) {
        if (token === 'token-B-fail') {
          await gateB.promise;
          return { ok: false, status: 401, async json() { return { message: 'Bad credentials' }; } };
        }
        return { ok: true, status: 200, async json() { return { sha: 's0', encoding: 'base64', content: utf8ToBase64(JSON.stringify([createWord('w0', 'fromInit')])) }; } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    };

    const app = await mountAppRound2({ fetchImpl, audioEnv, waitForInit: true });
    try {
      await app.el('settings-open-btn').click();
      app.el('settings-token-input').value = 'token-B-fail';
      const saveBPromise = app.el('settings-save-token-btn').click();
      await app.flush(2);

      await app.el('settings-open-btn').click();
      await app.el('settings-demo-btn').click();
      await app.el('settings-demo-confirm-btn').click();
      await app.flush(6);
      const toastAfterDemo = app.el('toast').textContent;

      gateB.resolve();
      await saveBPromise;
      await app.flush(6);

      assert.equal(app.el('sync-status-btn').dataset.state, 'demo');
      assert.equal(app.el('review-view').classList.contains('hidden'), false);
      assert.equal(app.el('toast').textContent, toastAfterDemo, '作廢的儲存失敗時不可跳錯誤提示');
    } finally {
      gateB.resolve();
      app.cleanup();
      audioEnv.restore();
    }
  }
});

// ============================================================================
// 第二輪一併修：online 事件解除斷線／逾時暫停並重新預載，但 403／429 仍須等滿冷卻時間
// ============================================================================

test('PR #12 Round 2 一併修: online 事件解除斷線／逾時暫停並重新預載；403／429 仍須等滿時間', async () => {
  const audioEnv = createAudioTestEnv();
  let fakeNow = 10000;
  let mode = 'network_error';
  let fetchCount = 0;

  try {
    const manager = createAudioManager({
      store: createIndexedDBAudioStore({ idbFactory: createControllableIndexedDB() }),
      nowFn: () => fakeNow,
      errorCooldownMs: 60000,
      fetchImpl: async () => {
        fetchCount += 1;
        if (mode === 'network_error') {
          throw new TypeError('Failed to fetch');
        }
        if (mode === '429') {
          return { ok: false, status: 429, async arrayBuffer() { return new ArrayBuffer(0); } };
        }
        if (mode === '403') {
          return { ok: false, status: 403, async arrayBuffer() { return new ArrayBuffer(0); } };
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

    // 1) 斷線失敗進入暫停
    manager.prefetchCards([{ word: 'net1', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCount, 1);

    // 暫停期間不重送
    manager.prefetchCards([{ word: 'net2', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCount, 1);

    // 收到 online 事件 → 立刻解除斷線暫停並成功預載
    mode = 'ok';
    manager.handleOnline();
    manager.prefetchCards([{ word: 'net2', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCount, 2, 'online 事件應解除斷線造成的暫停');

    // 2) 429 限流進入暫停 → 收到 online 事件仍不可解除，須等滿時間
    mode = '429';
    manager.prefetchCards([{ word: 'rl1', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCount, 3);

    mode = 'ok';
    manager.handleOnline();
    manager.prefetchCards([{ word: 'rl2', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCount, 3, '429 的暫停不可因 online 事件提早解除');

    // 等滿冷卻時間後才恢復
    fakeNow += 61000;
    manager.prefetchCards([{ word: 'rl2', example: '' }], { token: 'tok', mode: 'github', accent: 'en-US' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCount, 4, '等滿冷卻時間後應恢復下載');
  } finally {
    audioEnv.restore();
  }
});
