import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeAudioHash } from '../js/audio.js';
import { utf8ToBase64 } from '../js/github.js';
import { clearWordLookupCaches } from '../js/word-lookup.js';
import {
  computeWordSensesSrcHash,
  createIndexedDBSensesStore,
  createSensesManager,
  normalizeSourceLines,
  shouldShowSensesPendingHint,
  validateWordSensesEntry,
} from '../js/senses.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let importSeq = 0;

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
  constructor(tagName = 'div', id = '', docRef = null) {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this._doc = docRef;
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
  focus() {
    if (this._doc) this._doc.activeElement = this;
  }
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
                  const key = rec.key ?? rec.hash ?? rec.prefix;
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

function makeWord(overrides = {}) {
  return {
    id: overrides.id || 'w1',
    word: overrides.word || 'charge',
    pos: overrides.pos || ['v.', 'n.'],
    meaning: overrides.meaning || '收費\n充電\n指控',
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

function buildSensesEntry(word, sensesDefs) {
  return {
    src: computeWordSensesSrcHash(word.meaning, word.example),
    senses: sensesDefs.map((s) => ({
      pos: s.pos || [],
      zh: s.zh,
      ex: (s.lines || []).map((line) => computeAudioHash(line)),
    })),
  };
}

async function mountApp({
  words = [],
  sensesState = null, // { status, sha, data, delayMs }
  mode = 'github',
  token = 'fake-t012-senses-token',
  online = true,
  failInflections = false,
  fakeIndexedDB = createFakeIndexedDB(),
  storage = null,
} = {}) {
  clearWordLookupCaches();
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

  let isOnline = online;
  let storedWords = JSON.parse(JSON.stringify(words));
  let speechCalls = [];
  let speechCancelCount = 0;
  let sensesListFetches = 0;
  let sensesFileFetches = 0;
  let githubRequests = [];
  const currentSenses = sensesState || { status: 404, sha: '', data: null };

  class FakeAudio {
    constructor() { this.paused = true; this.src = ''; }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  class FakeUtterance {
    constructor(text) { this.text = text; this.lang = ''; this.rate = 1; }
  }
  const speechSynthesis = {
    getVoices: () => [{ lang: 'en-US', localService: true }],
    addEventListener() {},
    cancel() { speechCancelCount += 1; },
    speak(u) { speechCalls.push(u.text); u.onstart?.(); },
  };

  const fetchImpl = async (url, opts = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('api.github.com')) {
      githubRequests.push(urlStr);
    }
    if (urlStr.startsWith('./samples/words.sample.json')) {
      return {
        ok: true,
        status: 200,
        async json() { return JSON.parse(fs.readFileSync(path.join(repoRoot, 'samples/words.sample.json'), 'utf8')); },
      };
    }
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
          return { sha: 'sha-words', encoding: 'base64', content: utf8ToBase64(JSON.stringify(storedWords)) };
        },
      };
    }
    if (urlStr.endsWith('/contents/senses')) {
      sensesListFetches += 1;
      if (currentSenses.delayMs) await new Promise((r) => setTimeout(r, currentSenses.delayMs));
      if (currentSenses.status && currentSenses.status !== 200) {
        return { ok: false, status: currentSenses.status, async json() { return {}; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return currentSenses.sha ? [{ name: 'senses.json', sha: currentSenses.sha }] : [];
        },
      };
    }
    if (urlStr.endsWith('/contents/senses/senses.json')) {
      sensesFileFetches += 1;
      if (currentSenses.fileStatus && currentSenses.fileStatus !== 200) {
        return { ok: false, status: currentSenses.fileStatus, async json() { return {}; } };
      }
      if (currentSenses.badJson) {
        return { ok: true, status: 200, async json() { throw new SyntaxError('bad json'); } };
      }
      return {
        ok: true,
        status: 200,
        async json() { return currentSenses.data; },
      };
    }
    if (urlStr.includes('/contents/notes') || urlStr.includes('/contents/audio/')) {
      return { ok: false, status: 404, async json() { return {}; }, async arrayBuffer() { return new ArrayBuffer(0); } };
    }
    if (urlStr.startsWith('./dict/')) {
      if (failInflections && urlStr.includes('/inflections/')) {
        return { ok: false, status: 500, async json() { return {}; } };
      }
      const full = path.join(repoRoot, urlStr.replace(/^\.\//, ''));
      if (fs.existsSync(full)) {
        return { ok: true, status: 200, async json() { return JSON.parse(fs.readFileSync(full, 'utf8')); } };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const localStorage = storage || new FakeStorage();
  if (!storage) {
    if (mode === 'demo') {
      localStorage.setItem('vocab_app_v1_meta', JSON.stringify({ mode: 'demo' }));
    } else if (token) {
      localStorage.setItem('vocab_app_v1_token', token);
    }
    localStorage.setItem('vocab_app_v1_settings', JSON.stringify({
      accent: 'en-US',
      rate: 1.0,
      sound: false,
      animations: false,
    }));
    if (!online && mode === 'github' && storedWords.length > 0) {
      localStorage.setItem('vocab_app_v1_words', JSON.stringify(storedWords));
    }
  }

  const elements = new Map();
  const docMock = {
    body: null,
    activeElement: null,
    documentElement: null,
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag, '', docMock),
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
    addEventListener() {},
    visibilityState: 'visible',
  };
  docMock.body = new FakeElement('body', 'body', docMock);
  docMock.documentElement = new FakeElement('html', 'html', docMock);
  docMock.activeElement = docMock.body;

  const ids = [
    'app', 'demo-banner', 'demo-exit-btn',
    'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'settings-open-btn', 'progress-track', 'progress-fill', 'progress-segments', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token',
    'setup-error', 'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-sky', 'front-plant', 'back-sky', 'back-plant',
    'front-level', 'front-due', 'front-word', 'front-sense-count', 'front-pos', 'front-speak-btn',
    'back-word', 'back-pos', 'back-level', 'back-edit-btn', 'back-speak-word-btn',
    'back-sense-nav', 'back-sense-label', 'back-sense-tabs', 'back-sense-pos',
    'back-senses-pending-hint', 'back-sense-reveal-btn',
    'back-meaning', 'back-example-section', 'back-example-header', 'back-example', 'back-example-translation',
    'back-translate-example-btn', 'back-sense-next-wrap', 'back-sense-next-btn',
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
  for (const id of ids) elements.set(id, new FakeElement('div', id, docMock));
  const backScroll = new FakeElement('div', '', docMock);
  backScroll.className = 'back-scroll';
  elements.get('card-back').appendChild(backScroll);
  backScroll.appendChild(elements.get('back-sense-nav'));
  backScroll.appendChild(elements.get('back-example-section'));
  backScroll.appendChild(elements.get('back-sense-next-wrap'));
  elements.get('flashcard').appendChild(elements.get('card-front'));
  elements.get('flashcard').appendChild(elements.get('card-back'));
  for (const id of [
    'setup-view', 'loading-view', 'review-view', 'done-view', 'search-view', 'word-form-view',
    'settings-modal', 'toast', 'word-lookup-panel', 'front-sense-count', 'back-sense-nav',
    'back-sense-pos', 'back-senses-pending-hint', 'back-sense-reveal-btn', 'back-sense-next-wrap',
  ]) {
    elements.get(id).classList.add('hidden');
  }

  globalThis.window = {
    Audio: FakeAudio,
    speechSynthesis,
    matchMedia: () => ({ matches: false }),
    getSelection: () => ({ toString: () => '' }),
    addEventListener() {},
  };
  globalThis.document = docMock;
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchImpl;
  globalThis.location = { protocol: 'https:' };
  globalThis.Audio = FakeAudio;
  globalThis.SpeechSynthesisUtterance = FakeUtterance;
  globalThis.indexedDB = fakeIndexedDB;
  URL.createObjectURL = () => 'blob:fake';
  URL.revokeObjectURL = () => {};
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return isOnline; } },
  });

  const flush = async (ticks = 14) => {
    for (let i = 0; i < ticks; i += 1) await new Promise((r) => setTimeout(r, 6));
  };

  await import(new URL(`../js/app.js?t012senses=${++importSeq}`, import.meta.url).href);
  await flush();

  return {
    el: (id) => elements.get(id),
    backScroll,
    doc: docMock,
    localStorage,
    flush,
    getSpeechCalls: () => speechCalls,
    getSpeechCancelCount: () => speechCancelCount,
    getSensesListFetches: () => sensesListFetches,
    getSensesFileFetches: () => sensesFileFetches,
    getGithubRequests: () => githubRequests,
    setSensesState: (patch) => Object.assign(currentSenses, patch),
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
// AC-13 & AC-14 & F & G: 3 個意思完整操作流程、狀態保留、切換停止發音與面板、目標字標示、共用區塊
// =========================================================================
test('T-012 AC-13, AC-14 & F/G: 3 個意思操作流程、揭曉保留、切換停音關面板捲頂、變化形目標字標示與失敗略過', async () => {
  const ex1 = 'The inn charges a modest fee.';
  const ex2 = 'Please charge the lantern overnight.';
  const ex3 = 'He faced a formal charge in court.';
  const w1 = makeWord({
    id: 'w-charge',
    word: 'charge',
    pos: ['v.', 'n.'],
    meaning: '收費\n充電\n指控',
    example: `${ex1}\n/\n${ex2}\n/\n${ex3}`,
    similar: 'fee / cost',
    note: '核心概念：承載重量或責任',
    detail: '延伸對照表',
  });
  const w2 = makeWord({
    id: 'w-next',
    word: 'lantern',
    pos: ['n.'],
    meaning: '燈籠',
    example: 'A warm lantern hung by the door.',
    due: '2026-12-21',
  });

  const sensesData = {
    v: 1,
    items: {
      'w-charge': buildSensesEntry(w1, [
        { pos: ['v.'], zh: '收費', lines: [ex1] },
        { pos: ['v.'], zh: '充電', lines: [ex2] },
        { pos: ['n.'], zh: '指控', lines: [ex3] },
      ]),
    },
  };

  const app = await mountApp({
    words: [w1, w2],
    sensesState: { status: 200, sha: 'sha-s1', data: sensesData },
  });

  try {
    // A: 正面顯示「共 3 個意思」
    assert.equal(app.el('front-sense-count').classList.contains('hidden'), false);
    assert.equal(app.el('front-sense-count').textContent, '共 3 個意思');

    // B: 翻到背面只顯示第 1 個意思（T-015：第 1 個意思與附屬區塊預設先蓋住，點開才顯示）
    await app.el('flashcard').click();
    await app.flush(6);
    assert.equal(app.el('back-sense-nav').classList.contains('hidden'), false);
    assert.equal(app.el('back-sense-label').textContent, '第 1 個意思，共 3 個');
    assert.equal(app.el('back-sense-tabs').querySelectorAll('.sense-tab-btn').length, 3);
    assert.equal(app.el('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.el('back-meaning').textContent, '');
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '收費');
    assert.equal(app.el('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.el('back-sense-next-wrap').classList.contains('hidden'), false);
    // G: 點開後易混淆、備註、延伸說明皆顯示
    assert.equal(app.el('back-similar-section').classList.contains('hidden'), false);
    assert.equal(app.el('back-note-section').classList.contains('hidden'), false);
    assert.equal(app.el('back-detail-section').classList.contains('hidden'), false);

    // F: 例句 1 中的變化形 "charges" 應標示 .target-word
    const wordBtns1 = app.el('back-example').querySelectorAll('.example-word-btn');
    const chargesBtn = wordBtns1.find((b) => b.textContent === 'charges');
    assert.ok(chargesBtn && chargesBtn.classList.contains('target-word'), '變化形 charges 應加上淡底色標示');

    // E: 播音 + 開查詢面板 + 捲動，再點「看下一個意思」-> 停音、關面板、捲回頂部、不翻面也不判定
    await app.el('back-example').querySelector('.example-speak-btn').click();
    const cancelBefore = app.getSpeechCancelCount();
    await wordBtns1[1].click(); // 開面板
    assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), false);
    app.backScroll.scrollTop = 180;

    await app.el('back-sense-next-btn').click();
    await app.flush(4);
    assert.equal(app.el('card-back').classList.contains('hidden'), false, '切換意思不可翻面');
    assert.equal(app.el('back-word').textContent, 'charge', '切換意思不可判定換卡');
    assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), true, '切換意思應關閉查詢面板');
    assert.equal(app.backScroll.scrollTop, 0, '切換意思應捲回最上面');
    assert.ok(app.getSpeechCancelCount() > cancelBefore, '切換意思應停止發音');

    // C: 第 2 個意思中文先蓋住，點了才顯示
    assert.equal(app.el('back-sense-label').textContent, '第 2 個意思，共 3 個');
    assert.equal(app.el('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.el('back-sense-reveal-btn').textContent, '先看例句猜猜看，再點這裡看意思');
    assert.equal(app.el('back-meaning').classList.contains('hidden'), true);

    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.el('back-meaning').classList.contains('hidden'), false);
    assert.equal(app.el('back-meaning').textContent, '充電');
    assert.equal(app.doc.activeElement, app.el('back-meaning'), '揭曉後焦點不可遺失');

    // D: 跳回第 1 個意思再切回第 2 個意思 -> 第 2 個意思中文保持顯示
    const tabs = app.el('back-sense-tabs').querySelectorAll('.sense-tab-btn');
    await tabs[0].click();
    assert.equal(app.el('back-sense-label').textContent, '第 1 個意思，共 3 個');
    const tabsAfter0 = app.el('back-sense-tabs').querySelectorAll('.sense-tab-btn');
    await tabsAfter0[1].click();
    assert.equal(app.el('back-meaning').classList.contains('hidden'), false, '看過的中文在離開卡片前應保持顯示');
    assert.equal(app.el('back-meaning').textContent, '充電');

    // 切到第 3 個（最後一個）意思 -> 不顯示「看下一個意思」，焦點不遺失
    await app.el('back-sense-next-btn').click();
    assert.equal(app.el('back-sense-label').textContent, '第 3 個意思，共 3 個');
    assert.equal(app.el('back-sense-next-wrap').classList.contains('hidden'), true, '最後一個意思不顯示「看下一個意思」');
    assert.equal(app.doc.activeElement.textContent, '3', '切到最後一個意思焦點留在數字按鈕上');
    assert.equal(app.el('back-similar-section').classList.contains('hidden'), false);

    // H: 整個字只判定一次，換卡後重設
    await app.el('remember-btn').click();
    await app.flush(4);
    assert.equal(app.el('front-word').textContent, 'lantern');
    assert.equal(app.el('front-sense-count').classList.contains('hidden'), true);
  } finally {
    app.cleanup();
  }

  // F 補充：變化形對照讀不到時，變化形不標示且不顯示錯誤
  const appFail = await mountApp({
    words: [w1],
    sensesState: { status: 200, sha: 'sha-s1', data: sensesData },
    failInflections: true,
  });
  try {
    await appFail.el('flashcard').click();
    await appFail.flush(6);
    const chargesBtn = appFail.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'charges');
    assert.ok(chargesBtn);
    assert.equal(chargesBtn.classList.contains('target-word'), false, '變化形對照讀不到時不可標示變化形');
    assert.equal(appFail.el('toast').classList.contains('hidden'), true, '對照失敗不可顯示錯誤');
  } finally {
    appFail.cleanup();
  }
});

// =========================================================================
// AC-15: 第 2 個意思加入單字卡再返回；編輯後取消；編輯解釋或例句後儲存
// =========================================================================
test('T-012 AC-15: 第 2 個意思加入單字卡返回、編輯取消保留原意思與狀態；編輯解釋或例句後立刻改為一般顯示', async () => {
  const ex1 = 'The inn charges a modest fee.';
  const ex2 = 'Please charge the lantern overnight.';
  const w1 = makeWord({
    id: 'w-c',
    word: 'charge',
    meaning: '收費\n充電',
    example: `${ex1}\n/\n${ex2}`,
  });
  const sensesData = {
    v: 1,
    items: {
      'w-c': buildSensesEntry(w1, [
        { pos: ['v.'], zh: '收費', lines: [ex1] },
        { pos: ['v.'], zh: '充電', lines: [ex2] },
      ]),
    },
  };

  const app = await mountApp({
    words: [w1],
    sensesState: { status: 200, sha: 'sha-ac15', data: sensesData },
  });

  try {
    await app.el('flashcard').click();
    await app.el('back-sense-next-btn').click();
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-sense-label').textContent, '第 2 個意思，共 2 個');
    assert.equal(app.el('back-meaning').textContent, '充電');

    // 1) 從第 2 個意思點字加入單字卡再取消返回 -> 回到第 2 個意思與已揭曉狀態
    const overnightBtn = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'overnight');
    await overnightBtn.click();
    await app.flush(6);
    const addBtn = app.el('lookup-panel-body').querySelector('.lookup-add-btn');
    assert.ok(addBtn);
    await addBtn.click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    await app.el('word-form-cancel-btn').click();
    assert.equal(app.el('back-sense-label').textContent, '第 2 個意思，共 2 個');
    assert.equal(app.el('back-meaning').textContent, '充電');

    // 2) 點編輯再取消 -> 回到第 2 個意思與已揭曉狀態
    await app.el('back-edit-btn').click();
    await app.el('word-form-cancel-btn').click();
    assert.equal(app.el('back-sense-label').textContent, '第 2 個意思，共 2 個');
    assert.equal(app.el('back-meaning').textContent, '充電');

    // 3) 編輯解釋後儲存 -> src 不符，立刻改用沒有配對的一般顯示（T-015 #10：意思數量改變重新蓋住，點開後顯示新解釋）
    await app.el('back-edit-btn').click();
    app.el('word-form-meaning').value = '收費；充電；新加意思';
    await app.el('word-form').dispatchEvent('submit');
    await app.flush(6);
    assert.equal(app.el('back-sense-nav').classList.contains('hidden'), true, '改過解釋後應立刻退回一般顯示');
    assert.equal(app.el('back-sense-reveal-btn').classList.contains('hidden'), false, '意思數量改變後應重新蓋住');
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '收費；充電；新加意思');
    assert.equal(app.el('back-example').querySelectorAll('.example-group').length, 2, '退回後例句依分隔線分組');
    assert.equal(app.el('back-senses-pending-hint').classList.contains('hidden'), false, '退回後 2 組例句應顯示「多個意思整理中」');
  } finally {
    app.cleanup();
  }
});

// =========================================================================
// AC-16: 驗證條件（只有 1 個意思、無資料、src 不符、雜湊不存在、漏掉、重複、zh 空白、HTML 當純文字）
// =========================================================================
test('T-012 AC-16: 各種無效配對資料與 1 個意思皆退回一般顯示且 HTML 一律當純文字', async () => {
  const w = makeWord({
    id: 'w-val',
    word: 'mint',
    meaning: '薄荷；造幣廠',
    example: 'Fresh mint grew by the fence.\n/\nCoins left the royal mint.',
  });
  const h1 = computeAudioHash('Fresh mint grew by the fence.');
  const h2 = computeAudioHash('Coins left the royal mint.');
  const goodSrc = computeWordSensesSrcHash(w.meaning, w.example);

  // normalizeSourceLines 檢查
  assert.equal(normalizeSourceLines('  a   b \r\n\n  c  '), 'a b\nc');

  // 1) src 不符
  assert.equal(validateWordSensesEntry({ src: '0'.repeat(40), senses: [{ pos: ['n.'], zh: '薄荷', ex: [h1, h2] }] }, w), null);
  // 2) 雜湊不存在
  assert.equal(validateWordSensesEntry({ src: goodSrc, senses: [{ pos: ['n.'], zh: '薄荷', ex: [h1, 'f'.repeat(40)] }] }, w), null);
  // 3) 例句漏掉
  assert.equal(validateWordSensesEntry({ src: goodSrc, senses: [{ pos: ['n.'], zh: '薄荷', ex: [h1] }] }, w), null);
  // 4) 例句重複使用
  assert.equal(validateWordSensesEntry({ src: goodSrc, senses: [{ pos: ['n.'], zh: '薄荷', ex: [h1] }, { pos: ['n.'], zh: '造幣廠', ex: [h1, h2] }] }, w), null);
  // 5) zh 空白
  assert.equal(validateWordSensesEntry({ src: goodSrc, senses: [{ pos: ['n.'], zh: '   ', ex: [h1] }, { pos: ['n.'], zh: '造幣廠', ex: [h2] }] }, w), null);
  // 6) 沒有例句的意思合法（ex: []）
  const validWithEmptyEx = validateWordSensesEntry({
    src: goodSrc,
    senses: [
      { pos: ['n.'], zh: '薄荷', ex: [h1] },
      { pos: ['n.'], zh: '造幣廠', ex: [h2] },
      { pos: ['adj.'], zh: '全新的', ex: [] },
    ],
  }, w);
  assert.ok(validWithEmptyEx && validWithEmptyEx.senses.length === 3);

  // 7) 只有 1 個意思 -> 照一般單字顯示，不出現意思數量或切換按鈕，也不顯示「多個意思整理中」
  const wOne = makeWord({
    id: 'w-one',
    word: 'cedar',
    meaning: '雪松',
    example: 'Cedar trees lined the trail.',
  });
  const wHtml = makeWord({
    id: 'w-html',
    word: 'script',
    meaning: '<b>劇本</b>\n<img src=x onerror=alert(1)>字體',
    example: 'She revised the film script.\n/\nThe stone bore an ancient script.',
    due: '2026-12-21',
  });
  const sensesData = {
    v: 1,
    items: {
      'w-one': buildSensesEntry(wOne, [{ pos: ['n.'], zh: '雪松', lines: ['Cedar trees lined the trail.'] }]),
      'w-html': buildSensesEntry(wHtml, [
        { pos: ['n.'], zh: '<b>劇本</b>', lines: ['She revised the film script.'] },
        { pos: ['n.'], zh: '<img src=x onerror=alert(1)>字體', lines: ['The stone bore an ancient script.'] },
      ]),
    },
  };
  const app = await mountApp({
    words: [wOne, wHtml],
    sensesState: { status: 200, sha: 'sha-ac16', data: sensesData },
  });
  try {
    await app.el('flashcard').click();
    assert.equal(app.el('front-sense-count').classList.contains('hidden'), true);
    assert.equal(app.el('back-sense-nav').classList.contains('hidden'), true);
    assert.equal(app.el('back-senses-pending-hint').classList.contains('hidden'), true);
    assert.equal(app.el('toast').classList.contains('hidden'), true);

    // 下一張含 HTML 文字：點開後一律用 textContent 純文字顯示，不寫入 innerHTML
    await app.el('remember-btn').click();
    await app.flush(4);
    await app.el('flashcard').click();
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '<b>劇本</b>');
    assert.equal(app.el('back-meaning').innerHTML, '');
  } finally {
    app.cleanup();
  }
});

// =========================================================================
// AC-17: 整理中提示規則與同步補上後自動切換成一次看一個（含查詢中延後套用）
// =========================================================================
test('T-012 AC-17: 只有 2 組以上例句或 3 段以上解釋才顯示整理中；同步補上後自動切換，查詢中延後到翻面套用', async () => {
  const wSimple = makeWord({ id: 'w1', word: 'pebble', meaning: '小卵石；石子', example: 'A smooth pebble sat on the path.' });
  const wTwoGroups = makeWord({ id: 'w2', word: 'crane', meaning: '鶴；起重機', example: 'A white crane flew overhead.\n/\nThe crane lifted the steel beam.', due: '2026-12-21' });
  const wThreeSegs = makeWord({ id: 'w3', word: 'bark', meaning: '樹皮；犬吠；小帆船', example: 'Rough bark covered the oak trunk.', due: '2026-12-22' });

  assert.equal(shouldShowSensesPendingHint(wSimple, { mode: 'github', hasValidSenses: false }), false);
  assert.equal(shouldShowSensesPendingHint(wTwoGroups, { mode: 'github', hasValidSenses: false }), true);
  assert.equal(shouldShowSensesPendingHint(wThreeSegs, { mode: 'github', hasValidSenses: false }), true);
  assert.equal(shouldShowSensesPendingHint(wTwoGroups, { mode: 'demo', hasValidSenses: false }), false, '範例模式不顯示整理中');

  // 1) 未在查詢或輸入時同步補上配對資料 -> 保留翻面狀態立刻改成一次看一個
  {
    const app = await mountApp({
      words: [wTwoGroups],
      sensesState: { status: 404, sha: '', data: null },
    });
    try {
      await app.el('flashcard').click();
      assert.equal(app.el('back-senses-pending-hint').classList.contains('hidden'), false);
      assert.equal(app.el('back-sense-nav').classList.contains('hidden'), true);

      app.setSensesState({
        status: 200,
        sha: 'sha-new',
        data: {
          v: 1,
          items: {
            w2: buildSensesEntry(wTwoGroups, [
              { pos: ['n.'], zh: '鶴', lines: ['A white crane flew overhead.'] },
              { pos: ['n.'], zh: '起重機', lines: ['The crane lifted the steel beam.'] },
            ]),
          },
        },
      });
      await app.el('sync-status-btn').click();
      await app.flush(8);
      assert.equal(app.el('card-back').classList.contains('hidden'), false, '更新配對後應保留已翻面狀態');
      // T-015 #8 & AC-06：停在背面時不當場切版面移動按鈕，翻回正面再翻面後套用一次看一個
      assert.equal(app.el('back-sense-nav').classList.contains('hidden'), true, '停在背面時同步補上配對不應當場改變版面');
      await app.el('flashcard').click();
      await app.el('flashcard').click();
      assert.equal(app.el('back-sense-nav').classList.contains('hidden'), false, '重新翻面後應套用一次看一個');
      assert.equal(app.el('back-sense-label').textContent, '第 1 個意思，共 2 個');
      assert.equal(app.el('back-senses-pending-hint').classList.contains('hidden'), true);
    } finally {
      app.cleanup();
    }
  }

  // 2) 背景配對資料抵達時使用者正開著查詢面板 -> 不打擾查詢，等重新翻面才套用
  {
    const app = await mountApp({
      words: [wTwoGroups],
      sensesState: {
        status: 200,
        sha: 'sha-slow',
        delayMs: 120,
        data: {
          v: 1,
          items: {
            w2: buildSensesEntry(wTwoGroups, [
              { pos: ['n.'], zh: '鶴', lines: ['A white crane flew overhead.'] },
              { pos: ['n.'], zh: '起重機', lines: ['The crane lifted the steel beam.'] },
            ]),
          },
        },
      },
    });
    try {
      // 在 120ms 延遲結束前翻面並開啟查詢面板
      await app.el('flashcard').click();
      await app.el('back-example').querySelector('.example-word-btn').click();
      assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), false);
      // 等背景 senses 讀取完成
      await new Promise((r) => setTimeout(r, 180));
      await app.flush(6);
      assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), false, '查詢中不應被背景更新打斷');
      assert.equal(app.el('back-sense-nav').classList.contains('hidden'), true, '查詢中不應立即套用');

      // 關閉查詢並重新翻面 -> 套用新配對資料
      await app.el('lookup-close-btn').click();
      await app.el('flashcard').click();
      assert.equal(app.el('front-sense-count').textContent, '共 2 個意思');
      await app.el('flashcard').click();
      assert.equal(app.el('back-sense-nav').classList.contains('hidden'), false);
      assert.equal(app.el('back-sense-label').textContent, '第 1 個意思，共 2 個');
    } finally {
      app.cleanup();
    }
  }
});

// =========================================================================
// AC-18: senses/ 404, 403, 逾時, 壞檔, 離線, sha 沒變不重讀, sha 更新重讀, 清除與更換權杖
// =========================================================================
test('T-012 AC-18: senses 讀取規則（404/403/逾時/壞檔/離線/sha 判斷/清除與更換權杖）', async () => {
  const w = makeWord({
    id: 'w-io',
    word: 'seal',
    meaning: '海豹\n封條',
    example: 'A grey seal swam past the boat.\n/\nCheck the wax seal on the box.',
  });
  const entryV1 = buildSensesEntry(w, [
    { pos: ['n.'], zh: '海豹', lines: ['A grey seal swam past the boat.'] },
    { pos: ['n.'], zh: '封條', lines: ['Check the wax seal on the box.'] },
  ]);
  const entryV2 = buildSensesEntry(w, [
    { pos: ['n.'], zh: '海豹（更新）', lines: ['A grey seal swam past the boat.'] },
    { pos: ['n.'], zh: '封條（更新）', lines: ['Check the wax seal on the box.'] },
  ]);

  let mode = '404';
  let fileFetches = 0;
  const fakeIdb = createFakeIndexedDB();
  const store = createIndexedDBSensesStore({ idbFactory: fakeIdb });
  const manager = createSensesManager({
    store,
    timeoutMs: 50,
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.endsWith('/contents/senses')) {
        if (mode === '404') return { ok: false, status: 404, async json() { return {}; } };
        if (mode === '403') return { ok: false, status: 403, async json() { return {}; } };
        if (mode === 'timeout') return new Promise(() => {});
        const sha = mode === 'v2' ? 'sha-2' : (mode === 'bad' ? 'sha-bad' : 'sha-1');
        return { ok: true, status: 200, async json() { return [{ name: 'senses.json', sha }]; } };
      }
      if (s.endsWith('/contents/senses/senses.json')) {
        fileFetches += 1;
        if (mode === 'bad') return { ok: true, status: 200, async json() { return { v: 99, items: 'broken' }; } };
        const items = mode === 'v2' ? { 'w-io': entryV2 } : { 'w-io': entryV1 };
        return { ok: true, status: 200, async json() { return { v: 1, items }; } };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  // 404 / 403 / timeout 都不拋錯
  assert.equal((await manager.refresh('tok')).ok, true);
  assert.equal(manager.getWordSensesSync(w, 'github'), null);
  mode = '403';
  assert.equal((await manager.refresh('tok')).ok, false);
  mode = 'timeout';
  assert.equal((await manager.refresh('tok')).reason, 'timeout');

  // v1 首次載入
  mode = 'v1';
  await manager.refresh('tok');
  assert.equal(fileFetches, 1);
  assert.equal(manager.getWordSensesSync(w, 'github').senses[0].zh, '海豹');

  // sha 沒變 -> 不重讀 senses.json
  await manager.refresh('tok');
  assert.equal(fileFetches, 1, 'sha 沒變不可重讀 senses.json');

  // 壞檔不覆蓋已有快取
  mode = 'bad';
  await manager.refresh('tok');
  assert.equal(manager.getWordSensesSync(w, 'github').senses[0].zh, '海豹');

  // sha 更新 -> 重讀並更新
  mode = 'v2';
  await manager.refresh('tok');
  assert.equal(manager.getWordSensesSync(w, 'github').senses[0].zh, '海豹（更新）');

  // 重開（新 manager 共用同一個 IDB）-> 離線也能讀本機資料
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  try {
    const managerOffline = createSensesManager({
      store: createIndexedDBSensesStore({ idbFactory: fakeIdb }),
      fetchImpl: () => { throw new Error('offline should not fetch'); },
    });
    await managerOffline.loadLocal();
    assert.equal(managerOffline.getWordSensesSync(w, 'github').senses[0].zh, '海豹（更新）');
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
  }

  // 清除權杖 -> 記憶體與 IDB 全部清空
  await manager.clearCache();
  assert.equal(manager.getWordSensesSync(w, 'github'), null);
  const afterClear = createSensesManager({ store: createIndexedDBSensesStore({ idbFactory: fakeIdb }) });
  await afterClear.loadLocal();
  assert.equal(afterClear.getWordSensesSync(w, 'github'), null, '清除後重開不可殘留舊配對資料');
});

// =========================================================================
// AC-20: 範例模式有 3 個意思假卡片可完整試用，零 GitHub 請求
// =========================================================================
test('T-012 AC-20: 範例模式內建 3 個意思的假卡片（affection）可完整試用且不連線 GitHub', async () => {
  const app = await mountApp({ mode: 'demo', token: '' });
  try {
    // 範例模式第 1 張 subsidy -> 第 2 張 foible -> 第 3 張 affection（3 個意思）
    assert.equal(app.el('front-word').textContent, 'subsidy');
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'foible');
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'affection');
    assert.equal(app.el('front-sense-count').classList.contains('hidden'), false);
    assert.equal(app.el('front-sense-count').textContent, '共 3 個意思');

    await app.el('flashcard').click();
    await app.flush(6);
    assert.equal(app.el('back-sense-label').textContent, '第 1 個意思，共 3 個');
    assert.equal(app.el('back-sense-reveal-btn').classList.contains('hidden'), false);
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '喜愛；深情');

    await app.el('back-sense-next-btn').click();
    await app.flush(6);
    assert.equal(app.el('back-sense-label').textContent, '第 2 個意思，共 3 個');
    assert.equal(app.el('back-sense-reveal-btn').classList.contains('hidden'), false);
    // 第 2 句的變化形 affections 應有淡底色標示
    const inflBtn = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'affections');
    assert.ok(inflBtn && inflBtn.classList.contains('target-word'));

    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '感情；愛慕之情');

    await app.el('back-sense-next-btn').click();
    assert.equal(app.el('back-sense-label').textContent, '第 3 個意思，共 3 個');
    assert.equal(app.el('back-sense-next-wrap').classList.contains('hidden'), true);

    // 範例模式全程零 GitHub 請求
    assert.equal(app.getGithubRequests().length, 0);
  } finally {
    app.cleanup();
  }
});
