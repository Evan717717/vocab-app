import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIO_MIME_TYPE,
  computeAudioHash,
  createAudioManager,
  createIndexedDBAudioStore,
} from '../js/audio.js';
import {
  extractExampleSentenceLines,
  groupExampleLines,
  isExampleSeparatorLine,
} from '../js/word-lookup.js';
import { utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let importSeq = 0;

function createFakeMp3(seed = 1, size = 32) {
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

class FakeStyle {
  setProperty(name, value) { this[name] = String(value); }
  getPropertyValue(name) { return this[name] || ''; }
}

class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = new FakeStyle();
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
    this.offsetHeight = 300;
    this.scrollTop = 0;
    this.scrollHeight = 500;
    this.clientHeight = 200;
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(val) {
    this._innerHTML = String(val);
    if (val === '') this.children = [];
  }
  set className(val) {
    this.classList = new FakeClassList(String(val).split(/\s+/).filter(Boolean));
  }
  get className() {
    return Array.from(this.classList._set).join(' ');
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  appendChild(child) {
    if (child && child.isFragment) {
      for (const c of child.children) {
        c.parentElement = this;
        this.children.push(c);
      }
      child.children = [];
      return child;
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  querySelector(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const walk = (node) => {
      for (const c of node.children || []) {
        if (cls && c.classList?.contains(cls)) return c;
        if (!cls && c.tagName === selector.toUpperCase()) return c;
        const found = walk(c);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }
  querySelectorAll(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const out = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        if (cls && c.classList?.contains(cls)) out.push(c);
        else if (!cls && c.tagName === selector.toUpperCase()) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  async dispatchEvent(type, event = {}) {
    const list = this.listeners.get(type) || [];
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of list) await fn(ev);
    return ev;
  }
  async click() {
    if (this.disabled) return;
    let stopped = false;
    const ev = { type: 'click', target: this, preventDefault() {}, stopPropagation() { stopped = true; } };
    let cur = this;
    while (cur && !stopped) {
      const list = cur.listeners.get('click') || [];
      for (const fn of list) await fn(ev);
      cur = cur.parentElement;
    }
  }
  focus() {}
  scrollIntoView() {}
  closest(sel) {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
    let cur = this;
    while (cur) {
      for (const p of parts) {
        if (p.startsWith('#') && cur.id === p.slice(1)) return cur;
        if (p.startsWith('.') && cur.classList.contains(p.slice(1))) return cur;
        if (cur.tagName.toLowerCase() === p.toLowerCase()) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }
}

class FakeStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

function createFakeIndexedDB() {
  const dbs = new Map();
  return {
    open(name) {
      if (!dbs.has(name)) dbs.set(name, new Map());
      const stores = dbs.get(name);
      const req = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore(n) { if (!stores.has(n)) stores.set(n, new Map()); },
          close() {},
          transaction(storeNames) {
            const tx = { oncomplete: null, onerror: null, onabort: null };
            const getMap = (n) => {
              if (!stores.has(n)) stores.set(n, new Map());
              return stores.get(n);
            };
            let pending = 0;
            let finished = false;
            const scheduleComplete = () => {
              queueMicrotask(() => {
                if (pending === 0 && !finished) {
                  finished = true;
                  tx.oncomplete?.();
                }
              });
            };
            tx.objectStore = (n) => {
              const map = getMap(n);
              return {
                get(key) {
                  pending += 1;
                  const gReq = { result: undefined, onsuccess: null };
                  queueMicrotask(() => {
                    gReq.result = map.get(key);
                    gReq.onsuccess?.();
                    pending -= 1;
                    scheduleComplete();
                  });
                  return gReq;
                },
                getAll() {
                  pending += 1;
                  const gReq = { result: [], onsuccess: null };
                  queueMicrotask(() => {
                    gReq.result = Array.from(map.values());
                    gReq.onsuccess?.();
                    pending -= 1;
                    scheduleComplete();
                  });
                  return gReq;
                },
                put(rec) {
                  const key = rec.hash ?? rec.prefix ?? rec.key;
                  map.set(key, rec);
                  scheduleComplete();
                },
                delete(key) {
                  map.delete(key);
                  scheduleComplete();
                },
                clear() {
                  map.clear();
                  scheduleComplete();
                },
              };
            };
            if (!Array.isArray(storeNames)) storeNames = [storeNames];
            for (const n of storeNames) getMap(n);
            return tx;
          },
        };
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function createMockAudioEnv() {
  const instances = [];
  const playCalls = [];
  const speechCalls = [];
  let cancelCount = 0;
  const createdBlobs = [];
  const urlToBlob = new Map();
  let urlSeq = 0;

  class FakeAudio {
    constructor() {
      this.src = '';
      this.paused = true;
      this.currentTime = 0;
      this.playbackRate = 1;
      this.onended = null;
      this.onerror = null;
      this.onpause = null;
      this.onplay = null;
      instances.push(this);
    }
    play() {
      this.paused = false;
      playCalls.push({ src: this.src, blob: urlToBlob.get(this.src) || null });
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }

  class FakeSpeechSynthesisUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.rate = 1;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }

  const speechSynthesis = {
    getVoices() { return [{ lang: 'en-US', localService: true }]; },
    addEventListener() {},
    cancel() { cancelCount += 1; },
    speak(utt) {
      speechCalls.push({ text: utt.text, lang: utt.lang, rate: utt.rate });
      utt.onstart?.();
    },
  };

  return {
    FakeAudio,
    FakeSpeechSynthesisUtterance,
    speechSynthesis,
    instances,
    playCalls,
    speechCalls,
    getCancelCount: () => cancelCount,
    createdBlobs,
    createObjectURL(blob) {
      createdBlobs.push(blob);
      const u = `blob:fake-${++urlSeq}`;
      urlToBlob.set(u, blob);
      return u;
    },
    revokeObjectURL(u) { urlToBlob.delete(u); },
  };
}

function collectSentenceText(sentenceEl) {
  return (sentenceEl.children || []).map((c) => c.textContent).join('');
}

function makeWord(overrides = {}) {
  return {
    id: overrides.id || 'w1',
    word: overrides.word || 'harbor',
    pos: overrides.pos || ['n.'],
    meaning: overrides.meaning || '海港',
    example: overrides.example ?? '',
    similar: overrides.similar || '',
    note: overrides.note || '',
    detail: overrides.detail || '',
    images: [],
    level: overrides.level ?? 2,
    due: overrides.due ?? '2026-12-20',
    lastReviewed: null,
    legacyErrorDate: null,
    createdAt: null,
    updatedAt: overrides.updatedAt || '2026-12-20T00:00:00.000Z',
    notionId: null,
  };
}

async function mountApp({
  words = [],
  audioMap = new Map(),
  online = true,
  token = 'fake-t012-token',
  fakeIndexedDB = createFakeIndexedDB(),
} = {}) {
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
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const audioEnv = createMockAudioEnv();
  let isOnline = online;
  let storedWords = JSON.parse(JSON.stringify(words));
  const audioRequests = [];
  let inFlightAudio = 0;
  let maxConcurrentAudio = 0;

  const fetchImpl = async (url, opts = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/contents/words.json')) {
      if (opts.method === 'PUT') {
        const body = JSON.parse(opts.body);
        storedWords = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
        return { ok: true, status: 200, async json() { return { content: { sha: 'sha-put' } }; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { sha: 'sha-1', encoding: 'base64', content: utf8ToBase64(JSON.stringify(storedWords)) };
        },
      };
    }
    if (urlStr.includes('/contents/notes') || urlStr.includes('/contents/senses')) {
      return { ok: false, status: 404, async json() { return {}; } };
    }
    if (urlStr.includes('/contents/audio/af_heart/')) {
      const m = urlStr.match(/\/([0-9a-f]{40})\.mp3$/);
      const hash = m ? m[1] : '';
      audioRequests.push({ hash, url: urlStr });
      inFlightAudio += 1;
      if (inFlightAudio > maxConcurrentAudio) maxConcurrentAudio = inFlightAudio;
      try {
        const entry = audioMap.get(hash);
        if (entry && entry.gate) await entry.gate.promise;
        if (!entry) {
          return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
        }
        const bytes = entry instanceof Uint8Array ? entry : (entry.bytes || createFakeMp3(1));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
          async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
        };
      } finally {
        inFlightAudio -= 1;
      }
    }
    if (urlStr.startsWith('./dict/')) {
      const rel = urlStr.replace(/^\.\//, '');
      const full = path.join(repoRoot, rel);
      if (fs.existsSync(full)) {
        return { ok: true, status: 200, async json() { return JSON.parse(fs.readFileSync(full, 'utf8')); } };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const localStorage = new FakeStorage();
  if (token) localStorage.setItem('vocab_app_v1_token', token);
  localStorage.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-US',
    rate: 1.0,
    sound: false,
    animations: false,
  }));
  if (!online && storedWords.length > 0) {
    localStorage.setItem('vocab_app_v1_words', JSON.stringify(storedWords));
  }

  const elements = new Map();
  const ids = [
    'app', 'demo-banner', 'demo-exit-btn',
    'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'settings-open-btn', 'progress-track', 'progress-fill', 'progress-segments', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token',
    'setup-error', 'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-sky', 'front-plant', 'back-sky', 'back-plant',
    'front-level', 'front-due', 'front-word', 'front-pos', 'front-speak-btn',
    'back-word', 'back-pos', 'back-level', 'back-edit-btn', 'back-speak-word-btn',
    'back-meaning', 'back-example-section', 'back-example-header', 'back-example', 'back-example-translation',
    'back-translate-example-btn',
    'back-similar-section', 'back-similar',
    'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
    'word-lookup-panel', 'lookup-panel-title', 'lookup-select-phrase-btn', 'lookup-close-btn', 'lookup-panel-body',
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-garden', 'done-title', 'done-summary', 'done-streak', 'done-undo-btn', 'done-sync-btn',
    'search-view', 'search-input', 'search-status', 'search-results-scroll',
    'search-intro', 'search-total-count', 'search-results-list',
    'search-empty-state', 'search-empty-text', 'search-add-word-btn', 'search-load-more-btn',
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
    'word-form-reset-section', 'word-form-reset-btn',
    'word-form-reset-banner', 'word-form-reset-text',
    'word-form-reset-cancel-btn', 'word-form-reset-confirm-btn',
    'bottom-nav', 'nav-today-btn', 'nav-search-btn', 'nav-add-btn',
    'settings-modal', 'settings-close-btn',
    'settings-mode-label', 'settings-pending-label', 'settings-last-sync-label',
    'settings-token-input', 'settings-toggle-token',
    'settings-save-token-btn', 'settings-sync-now-btn',
    'settings-demo-btn', 'settings-clear-token-btn',
    'settings-demo-confirm-banner', 'settings-demo-cancel-btn', 'settings-demo-confirm-btn',
    'setting-accent', 'setting-rate', 'setting-sound', 'setting-animations',
    'settings-reset-intervals-btn', 'intervals-grid',
  ];
  for (const id of ids) elements.set(id, new FakeElement('div', id));
  const backScroll = new FakeElement('div', '');
  backScroll.className = 'back-scroll';
  elements.get('card-back').appendChild(backScroll);
  backScroll.appendChild(elements.get('back-example-section'));
  elements.get('flashcard').appendChild(elements.get('card-front'));
  elements.get('flashcard').appendChild(elements.get('card-back'));
  for (const id of ['setup-view', 'loading-view', 'review-view', 'done-view', 'search-view', 'word-form-view', 'settings-modal', 'toast', 'word-lookup-panel']) {
    elements.get(id).classList.add('hidden');
  }

  const docListeners = new Map();
  const winListeners = new Map();
  let visibilityState = 'visible';

  const documentMock = {
    documentElement: new FakeElement('html'),
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    get visibilityState() { return visibilityState; },
  };
  const windowMock = {
    Audio: audioEnv.FakeAudio,
    speechSynthesis: audioEnv.speechSynthesis,
    matchMedia: () => ({ matches: false }),
    getSelection: () => ({ toString: () => '' }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  globalThis.window = windowMock;
  globalThis.document = documentMock;
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchImpl;
  globalThis.location = { protocol: 'https:' };
  globalThis.Audio = audioEnv.FakeAudio;
  globalThis.SpeechSynthesisUtterance = audioEnv.FakeSpeechSynthesisUtterance;
  globalThis.indexedDB = fakeIndexedDB;
  URL.createObjectURL = audioEnv.createObjectURL;
  URL.revokeObjectURL = audioEnv.revokeObjectURL;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return isOnline; } },
  });

  const flush = async (ticks = 12) => {
    for (let i = 0; i < ticks; i += 1) await new Promise((r) => setTimeout(r, 6));
  };

  await import(new URL(`../js/app.js?t012m1=${++importSeq}`, import.meta.url).href);
  await flush();

  return {
    el: (id) => elements.get(id),
    audioEnv,
    flush,
    getAudioRequests: () => audioRequests,
    getMaxConcurrentAudio: () => maxConcurrentAudio,
    getStoredWords: () => storedWords,
    setOnline: (v) => { isOnline = Boolean(v); },
    cleanup() {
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
      if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    },
  };
}

// =========================================================================
// AC-01 & AC-02: 分隔線辨識、分組、不產生空組、行內斜線不切開
// =========================================================================
test('T-012 AC-01 & AC-02: 純斜線分隔線分組、無空組、行內 and/or 與 1/2 照原樣顯示', async () => {
  assert.equal(isExampleSeparatorLine('/'), true);
  assert.equal(isExampleSeparatorLine('／'), true);
  assert.equal(isExampleSeparatorLine('//'), true);
  assert.equal(isExampleSeparatorLine('  /  '), true);
  assert.equal(isExampleSeparatorLine('  ／／  '), true);
  assert.equal(isExampleSeparatorLine('Use and/or here.'), false);
  assert.equal(isExampleSeparatorLine('Mix 1/2 cup of water.'), false);
  assert.equal(isExampleSeparatorLine(''), false);

  // 開頭、結尾、連續分隔線不可產生空的組
  const grouped = groupExampleLines('/\n  ／  \nFirst line.\n//\n\nSecond line A.\nSecond line B.\n/\n///\nThird line with and/or and 1/2.\n／\n');
  assert.deepEqual(grouped, [
    ['First line.'],
    ['Second line A.', 'Second line B.'],
    ['Third line with and/or and 1/2.'],
  ]);

  // 畫面驗證：3 組時顯示「例句 1」「例句 2」「例句 3」，不顯示純斜線與多餘按鈕，且隱藏通用標題
  const wMulti = makeWord({
    id: 'w-multi',
    word: 'harbor',
    example: '/\nFirst line.\n//\nSecond line A.\nSecond line B.\n  ／  \nThird line with and/or and 1/2.\n/',
  });
  const wSingle = makeWord({
    id: 'w-single',
    word: 'beacon',
    example: '/\nOnly one sentence with and/or.\n//',
    due: '2026-12-21',
  });
  const app = await mountApp({ words: [wMulti, wSingle] });
  try {
    await app.el('flashcard').click();
    assert.equal(app.el('back-example-header').classList.contains('hidden'), true, '2 組以上隱藏原本「例句」標題');
    const groups = app.el('back-example').querySelectorAll('.example-group');
    assert.equal(groups.length, 3);
    assert.deepEqual(
      app.el('back-example').querySelectorAll('.example-group-label').map((n) => n.textContent),
      ['例句 1', '例句 2', '例句 3'],
    );
    // 第 2 組內有兩行
    assert.equal(groups[1].querySelectorAll('.example-line-block').length, 2);
    // 總共只有 4 個句子（沒有任何分隔線被顯示或產生按鈕）
    const sentences = app.el('back-example').querySelectorAll('.example-line-sentence');
    assert.equal(sentences.length, 4);
    assert.equal(collectSentenceText(sentences[3]), 'Third line with and/or and 1/2.');
    assert.equal(app.el('back-example').querySelectorAll('.example-speak-btn').length, 4);

    // 切到只有一組的卡片：顯示原本「例句」標題，不顯示「例句 1」
    await app.el('remember-btn').click();
    await app.flush(4);
    await app.el('flashcard').click();
    assert.equal(app.el('back-example-header').classList.contains('hidden'), false, '只有一組時顯示「例句」');
    assert.equal(app.el('back-example').querySelectorAll('.example-group').length, 0);
    assert.equal(collectSentenceText(app.el('back-example').querySelector('.example-line-sentence')), 'Only one sentence with and/or.');
  } finally {
    app.cleanup();
  }
});

// =========================================================================
// AC-03: 編輯有分隔線的字，不改例句就儲存 -> 例句內容逐字不變
// =========================================================================
test('T-012 AC-03: 編輯有分隔線的字，保留原始分隔線且不改例句時逐字不變', async () => {
  const rawExample = 'The old lantern lit the lane.\n/\nShe kept a spare lantern nearby.';
  const word = makeWord({ id: 'w-edit', word: 'lantern', meaning: '燈籠', example: rawExample });
  const app = await mountApp({ words: [word] });
  try {
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    assert.equal(app.el('word-form-example').value, rawExample, '編輯畫面應顯示含分隔線的原始例句');

    // 只改解釋，不改例句就儲存
    app.el('word-form-meaning').value = '燈籠；提燈';
    await app.el('word-form').dispatchEvent('submit');
    await app.flush(6);

    const saved = app.getStoredWords().find((w) => w.id === 'w-edit');
    assert.equal(saved.example, rawExample, '存檔後分隔線必須逐字保留');
    assert.equal(saved.meaning, '燈籠；提燈');
  } finally {
    app.cleanup();
  }
});

// =========================================================================
// AC-04, AC-05, AC-06: 每句各自播錄音、缺錄音/離線/下載中退回內建語音、不重疊、播放狀態正確
// =========================================================================
test('T-012 AC-04 & AC-06: 有錄音時各句播各自雜湊、不請求合併錄音、點別句/連點/翻面/換卡/切頁/開面板皆停止前一句', async () => {
  const l1 = 'Morning mist covered the wooden dock.';
  const l2 = 'Fishermen checked their nets before dawn.';
  const l3 = 'A small bell rang near the pier.';
  const fullEx = `${l1}\n/\n${l2}\n${l3}`;

  const hWord = computeAudioHash('dock');
  const h1 = computeAudioHash(l1);
  const h2 = computeAudioHash(l2);
  const h3 = computeAudioHash(l3);
  const hMerged = computeAudioHash(fullEx);

  const b1 = createFakeMp3(11, 32);
  const b2 = createFakeMp3(22, 48);
  const b3 = createFakeMp3(33, 64);

  const w1 = makeWord({ id: 'w1', word: 'dock', example: fullEx });
  const w2 = makeWord({ id: 'w2', word: 'pier', example: 'Waves hit the stone pier.', due: '2026-12-21' });

  const app = await mountApp({
    words: [w1, w2],
    audioMap: new Map([
      [hWord, createFakeMp3(1, 24)],
      [h1, b1],
      [h2, b2],
      [h3, b3],
    ]),
  });

  try {
    await app.flush(10);
    // 不得請求合併錄音或分隔線雜湊
    const requestedHashes = app.getAudioRequests().map((r) => r.hash);
    assert.ok(requestedHashes.includes(h1));
    assert.ok(requestedHashes.includes(h2));
    assert.ok(requestedHashes.includes(h3));
    assert.equal(requestedHashes.includes(hMerged), false, '不得請求整個例句欄的合併錄音');
    assert.equal(requestedHashes.includes(computeAudioHash('/')), false, '不得請求分隔線錄音');

    // index.html 不可再有重複的 #back-speak-example-btn
    const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    assert.equal(html.includes('back-speak-example-btn'), false, '應移除標題旁重複的唸例句按鈕');

    await app.el('flashcard').click();
    const speakBtns = app.el('back-example').querySelectorAll('.example-speak-btn');
    assert.equal(speakBtns.length, 3);

    // 依序點第 1、2、3 句 -> 各自播對應錄音且只有正在唸的那顆有 .speaking
    await speakBtns[0].click();
    assert.equal(app.audioEnv.playCalls.length, 1);
    assert.equal(app.audioEnv.playCalls[0].blob.size, 32);
    assert.equal(speakBtns[0].classList.contains('speaking'), true);
    assert.equal(speakBtns[1].classList.contains('speaking'), false);

    await speakBtns[1].click();
    assert.equal(app.audioEnv.playCalls.length, 2);
    assert.equal(app.audioEnv.playCalls[1].blob.size, 48);
    assert.equal(speakBtns[0].classList.contains('speaking'), false, '點另一句時前一句按鈕應取消播放狀態');
    assert.equal(speakBtns[1].classList.contains('speaking'), true);

    await speakBtns[2].click();
    assert.equal(app.audioEnv.playCalls.length, 3);
    assert.equal(app.audioEnv.playCalls[2].blob.size, 64);
    assert.equal(speakBtns[1].classList.contains('speaking'), false);
    assert.equal(speakBtns[2].classList.contains('speaking'), true);

    // 快速連點不重疊
    await speakBtns[2].click();
    assert.equal(app.audioEnv.instances.length, 1);
    assert.equal(speakBtns[2].classList.contains('speaking'), true);

    // 開查詢面板 -> 停止前一句且清除播放狀態
    const firstWordBtn = app.el('back-example').querySelector('.example-word-btn');
    await firstWordBtn.click();
    assert.equal(app.audioEnv.instances[0].paused, true);
    assert.equal(speakBtns[2].classList.contains('speaking'), false);

    // 關閉面板後再播，接著翻面 -> 停止並清除播放狀態
    await app.el('lookup-close-btn').click();
    await speakBtns[0].click();
    assert.equal(speakBtns[0].classList.contains('speaking'), true);
    await app.el('flashcard').click();
    assert.equal(app.audioEnv.instances[0].paused, true, '翻面時應停止發音');
    assert.equal(speakBtns[0].classList.contains('speaking'), false);

    // 翻回背面再播，切頁（到搜尋）-> 停止並清除狀態
    await app.el('flashcard').click();
    await speakBtns[1].click();
    assert.equal(speakBtns[1].classList.contains('speaking'), true);
    await app.el('nav-search-btn').click();
    assert.equal(app.audioEnv.instances[0].paused, true, '切頁時應停止發音');
    assert.equal(speakBtns[1].classList.contains('speaking'), false);

    // 回今日再播，接著換卡 -> 停止
    await app.el('nav-today-btn').click();
    await app.flush(4);
    await new Promise((r) => setTimeout(r, 420));
    const speakBtnsAfter = app.el('back-example').querySelectorAll('.example-speak-btn');
    await speakBtnsAfter[0].click();
    assert.equal(app.audioEnv.instances[0].paused, false);
    await app.el('remember-btn').click();
    assert.equal(app.audioEnv.instances[0].paused, true, '換卡時應停止發音');
  } finally {
    app.cleanup();
  }
});

// T-019（Evan 2026-12-31）：有錄音但還沒抓到時改為等錄音，不再立即用手機語音。
test('T-012 AC-05: 第 2 句無錄音（404）、離線、下載中 -> 只處理第 2 句：404 用內建語音、下載中等錄音、離線提示', async () => {
  const l1 = 'The bridge stood above the narrow creek.';
  const l2 = 'Travelers rested beneath the tall pines.';
  const h1 = computeAudioHash(l1);
  const h2 = computeAudioHash(l2);

  // 1) 第 2 句 404
  {
    const app = await mountApp({
      words: [makeWord({ id: 'w1', word: 'creek', example: `${l1}\n/\n${l2}` })],
      audioMap: new Map([[h1, createFakeMp3(1)]]),
    });
    try {
      await app.el('flashcard').click();
      const btns = app.el('back-example').querySelectorAll('.example-speak-btn');
      await btns[1].click();
      assert.equal(app.audioEnv.playCalls.filter((p) => !p.src.startsWith('data:')).length, 0);
      assert.equal(app.audioEnv.speechCalls.length, 1);
      assert.equal(app.audioEnv.speechCalls[0].text, l2, '只唸第 2 句');
    } finally {
      app.cleanup();
    }
  }

  // 2) 第 2 句下載中（尚未讀到）
  {
    const slowGate = createGate();
    const app = await mountApp({
      words: [makeWord({ id: 'w1', word: 'creek', example: `${l1}\n${l2}` })],
      audioMap: new Map([
        [h1, createFakeMp3(1)],
        [h2, { bytes: createFakeMp3(2), gate: slowGate }],
      ]),
    });
    try {
      await app.el('flashcard').click();
      const btns = app.el('back-example').querySelectorAll('.example-speak-btn');
      await btns[1].click();
      assert.equal(app.audioEnv.playCalls.filter((p) => !p.src.startsWith('data:')).length, 0);
      assert.equal(app.audioEnv.speechCalls.length, 0);
      slowGate.resolve();
      await app.flush(4);
      assert.equal(app.audioEnv.playCalls.filter((p) => !p.src.startsWith('data:')).length, 1, '下載完成後播第 2 句錄音');
      assert.equal(app.audioEnv.speechCalls.length, 0);
    } finally {
      app.cleanup();
    }
  }

  // 3) 離線無錄音
  {
    const app = await mountApp({
      words: [makeWord({ id: 'w1', word: 'creek', example: `${l1}\n${l2}` })],
      audioMap: new Map(),
      online: false,
    });
    try {
      await app.el('flashcard').click();
      const btns = app.el('back-example').querySelectorAll('.example-speak-btn');
      await btns[1].click();
      assert.equal(app.audioEnv.playCalls.filter((p) => !p.src.startsWith('data:')).length, 0);
      await app.flush(4);
      assert.equal(app.audioEnv.speechCalls.length, 0);
      assert.match(app.el('toast').textContent, /沒有網路/);
    } finally {
      app.cleanup();
    }
  }
});

// =========================================================================
// AC-07: 目前與接下來 3 張多行例句預讀：目前這張優先、並發 <= 2、不重複請求、上限有效
// =========================================================================
test('T-012 AC-07: 4 張多行例句卡預載順序優先目前這張、並發 <= 2、不重複請求、不預載第 5 張', async () => {
  const cards = [
    makeWord({ id: 'c1', word: 'alpha', example: 'Alpha line one.\n/\nAlpha line two.', due: '2026-12-10' }),
    makeWord({ id: 'c2', word: 'bravo', example: 'Bravo line one.\nBravo line two.', due: '2026-12-11' }),
    makeWord({ id: 'c3', word: 'charlie', example: 'Charlie line one.\nAlpha line one.', due: '2026-12-12' }),
    makeWord({ id: 'c4', word: 'delta', example: 'Delta line one.', due: '2026-12-13' }),
    makeWord({ id: 'c5', word: 'echo', example: 'Echo should not prefetch.', due: '2026-12-14' }),
  ];

  const reqOrder = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const store = createIndexedDBAudioStore({
    idbFactory: createFakeIndexedDB(),
    maxBytes: 100, // 驗證上限淘汰仍然有效
  });

  const manager = createAudioManager({
    store,
    fetchImpl: async (url) => {
      const m = String(url).match(/\/([0-9a-f]{40})\.mp3$/);
      const hash = m ? m[1] : '';
      reqOrder.push(hash);
      inFlight += 1;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      await new Promise((r) => setTimeout(r, 8));
      inFlight -= 1;
      const bytes = createFakeMp3(1, 40);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/vnd.github.raw+json' }),
        async arrayBuffer() { return bytes.buffer; },
      };
    },
  });

  manager.prefetchCards(cards, { token: 't', mode: 'github', accent: 'en-US' });
  await new Promise((r) => setTimeout(r, 250));

  const c1Hashes = [
    computeAudioHash('alpha'),
    computeAudioHash('Alpha line one.'),
    computeAudioHash('Alpha line two.'),
  ];
  const c5Hash = computeAudioHash('Echo should not prefetch.');

  // 目前這張（c1）的所有項目必須最先請求
  assert.deepEqual(reqOrder.slice(0, 3), c1Hashes, '目前這張卡的單字與每一行應最先下載');
  // 同時最多 2 個下載
  assert.ok(maxConcurrent <= 2, `並發下載數不應超過 2（實際 ${maxConcurrent}）`);
  // 不重複請求（c3 共用 Alpha line one.）
  assert.equal(new Set(reqOrder).size, reqOrder.length, '相同句子不可重複請求');
  // 第 5 張卡不可預載
  assert.equal(reqOrder.includes(c5Hash), false, '第 5 張卡不可預載');
  // 50 MB（此處測 100B）上限 LRU 淘汰仍有效
  const stats = await store.getStats();
  assert.ok(stats.totalBytes <= 100, `快取容量應遵守上限（實際 ${stats.totalBytes}）`);
  // 確認 extractExampleSentenceLines 排除分隔線
  assert.deepEqual(extractExampleSentenceLines('A.\n/\nB.'), ['A.', 'B.']);
});
