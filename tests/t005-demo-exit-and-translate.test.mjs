import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';
import {
  MAX_TRANSLATION_CACHE_ENTRIES,
  getCachedExampleTranslation,
  loadExampleTranslationEntries,
  saveCachedExampleTranslation,
} from '../js/storage.js';
import {
  buildMyMemoryUrl,
  translateExampleText,
  translateSingleSentence,
} from '../js/translate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const samplePath = path.resolve(repoRoot, 'samples/words.sample.json');
const sampleWordsRaw = fs.readFileSync(samplePath, 'utf8');
const dictDir = path.resolve(repoRoot, 'dict');

let importSeq = 0;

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
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val);
    if (val === '') {
      this.children = [];
    }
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
    this.failOnKeys = new Set();
  }
  getItem(k) {
    return this._map.has(k) ? this._map.get(k) : null;
  }
  setItem(k, v) {
    if (this.failOnKeys.has(k)) {
      const err = new Error('QuotaExceededError');
      err.name = 'QuotaExceededError';
      throw err;
    }
    this._map.set(String(k), String(v));
  }
  removeItem(k) {
    this._map.delete(String(k));
  }
  clear() {
    this._map.clear();
  }
}

function collectText(el) {
  if (!el) return '';
  const parts = [];
  if (el.textContent) parts.push(el.textContent);
  for (const child of el.children || []) {
    const t = collectText(child);
    if (t) parts.push(t);
  }
  return parts.join('\n');
}

function readRealDictShard(urlStr) {
  const m = urlStr.match(/^\.\/dict\/([a-z0-9]+)\.json$/);
  if (!m) return null;
  const filePath = path.join(dictDir, `${m[1]}.json`);
  if (!fs.existsSync(filePath)) {
    return { ok: false, status: 404, async json() { return {}; } };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  return { ok: true, status: 200, async json() { return JSON.parse(raw); } };
}

function makeFakeRealWords() {
  return [
    {
      id: 'real-01',
      word: 'alpha',
      pos: ['n.'],
      meaning: '第一個字母',
      example: 'The cat sat on the warm mat.',
      similar: '',
      note: '',
      detail: '',
      images: [],
      level: 3,
      due: '2026-12-20',
      lastReviewed: null,
      legacyErrorDate: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      notionId: null,
    },
    {
      id: 'real-02',
      word: 'bravo',
      pos: ['n.'],
      meaning: '喝采',
      example: 'First sentence here.\nSecond sentence there.',
      similar: '',
      note: '',
      detail: '',
      images: [],
      level: 4,
      due: '2026-12-21',
      lastReviewed: null,
      legacyErrorDate: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      notionId: null,
    },
  ];
}

function createMockNetwork({
  initialWords = makeFakeRealWords(),
  myMemoryHandler = null,
  freeDictHandler = null,
  dictHandler = null,
  failGitHub = false,
} = {}) {
  let words = JSON.parse(JSON.stringify(initialWords));
  let shaSeq = 1;
  let sha = 'sha-v1';
  let githubPutCount = 0;
  let githubGetCount = 0;
  let githubFail = failGitHub;
  const myMemoryCalls = [];
  const freeDictCalls = [];

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    const method = (options.method || 'GET').toUpperCase();

    if (urlStr.startsWith('https://api.mymemory.translated.net/get')) {
      myMemoryCalls.push({ url: urlStr, options });
      if (typeof myMemoryHandler === 'function') {
        return myMemoryHandler(urlStr, options);
      }
      const parsed = new URL(urlStr);
      const q = parsed.searchParams.get('q') || '';
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            responseStatus: 200,
            quotaFinished: false,
            responseData: { translatedText: `中譯：${q}` },
          };
        },
      };
    }

    if (urlStr.startsWith('./dict/')) {
      if (typeof dictHandler === 'function') {
        const custom = await dictHandler(urlStr, options);
        if (custom !== undefined) return custom;
      }
      const real = readRealDictShard(urlStr);
      if (real) return real;
      return { ok: false, status: 404, async json() { return {}; } };
    }

    if (urlStr.startsWith('https://freedictionaryapi.com/')) {
      freeDictCalls.push({ url: urlStr, options });
      if (typeof freeDictHandler === 'function') {
        return freeDictHandler(urlStr, options);
      }
      return { ok: true, status: 200, async json() { return { word: '', entries: [] }; } };
    }

    if (urlStr.endsWith('samples/words.sample.json')) {
      return { ok: true, status: 200, async json() { return JSON.parse(sampleWordsRaw); } };
    }

    if (urlStr.includes('/repos/Evan717717/vocab-data/contents/words.json')) {
      if (githubFail) {
        throw new TypeError('Failed to fetch');
      }
      if (method === 'GET') {
        githubGetCount += 1;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              sha,
              encoding: 'base64',
              content: utf8ToBase64(JSON.stringify(words, null, 2)),
            };
          },
        };
      }
      if (method === 'PUT') {
        githubPutCount += 1;
        const body = JSON.parse(options.body);
        words = JSON.parse(base64ToUtf8(body.content));
        shaSeq += 1;
        sha = `sha-v${shaSeq}`;
        return {
          ok: true,
          status: 200,
          async json() {
            return { content: { sha } };
          },
        };
      }
    }

    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  return {
    fetchImpl,
    getWords: () => JSON.parse(JSON.stringify(words)),
    getGitHubPutCount: () => githubPutCount,
    getGitHubGetCount: () => githubGetCount,
    setGitHubFail: (v) => { githubFail = Boolean(v); },
    getMyMemoryCalls: () => myMemoryCalls,
    getFreeDictCalls: () => freeDictCalls,
  };
}

function createGate() {
  let resolveDone;
  let resolveStarted;
  const started = new Promise((r) => { resolveStarted = r; });
  const done = new Promise((r) => { resolveDone = r; });
  return {
    started,
    markStarted: () => resolveStarted(),
    wait: () => done,
    release: (val) => resolveDone(val),
  };
}

async function mountApp({
  network = createMockNetwork(),
  token = 'fake-test-token-t005',
  mode = 'github',
  storage = new FakeStorage(),
  onLine = true,
  preserveStorage = false,
} = {}) {
  const prevGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    location: globalThis.location,
    navigator: globalThis.navigator,
  };

  if (!preserveStorage) {
    if (token) {
      storage.setItem('vocab_app_v1_token', token);
    } else {
      storage.removeItem('vocab_app_v1_token');
    }
    storage.setItem('vocab_app_v1_meta', JSON.stringify({
      lastSyncAt: null,
      mode,
      streakCount: 0,
      lastReviewDate: null,
    }));
    storage.setItem('vocab_app_v1_settings', JSON.stringify({
      accent: 'en-US',
      rate: 1.0,
      sound: false,
      animations: false,
    }));
  }

  const elements = new Map();
  const defs = [
    ['app', 'div'], ['demo-banner', 'div'], ['demo-exit-btn', 'button'],
    ['remaining-badge', 'span'], ['streak-badge', 'span'],
    ['sync-status-btn', 'button'], ['sync-status-text', 'span'],
    ['settings-open-btn', 'button'], ['progress-track', 'div'], ['progress-fill', 'div'], ['toast', 'div'],
    ['setup-view', 'section'], ['setup-form', 'form'], ['setup-token-input', 'input'],
    ['setup-toggle-token', 'button'], ['setup-error', 'p'],
    ['setup-submit-btn', 'button'], ['setup-demo-btn', 'button'],
    ['loading-view', 'section'], ['loading-text', 'p'],
    ['review-view', 'section'], ['flashcard', 'article'], ['card-front', 'div'], ['card-back', 'div'],
    ['front-level', 'span'], ['front-due', 'span'], ['front-word', 'h1'],
    ['front-pos', 'div'], ['front-speak-btn', 'button'],
    ['back-word', 'h2'], ['back-pos', 'div'], ['back-level', 'span'],
    ['back-edit-btn', 'button'], ['back-speak-word-btn', 'button'],
    ['back-meaning', 'p'], ['back-example-section', 'div'], ['back-example', 'div'],
    ['back-example-translation', 'div'], ['back-translate-example-btn', 'button'],
    ['back-speak-example-btn', 'button'],
    ['back-similar-section', 'div'], ['back-similar', 'p'],
    ['back-note-section', 'div'], ['back-note', 'div'],
    ['back-detail-section', 'div'], ['back-detail', 'div'],
    ['undo-btn', 'button'], ['undo-label', 'span'],
    ['forgot-btn', 'button'], ['forgot-hint', 'span'],
    ['remember-btn', 'button'], ['remember-hint', 'span'],
    ['done-view', 'section'], ['done-summary', 'p'],
    ['done-undo-btn', 'button'], ['done-sync-btn', 'button'],
    ['word-form-view', 'section'], ['word-form-title', 'h1'], ['word-form-subtitle', 'span'],
    ['word-form', 'form'], ['word-form-word', 'input'],
    ['word-form-autofill-btn', 'button'], ['word-form-autofill-status', 'p'],
    ['word-form-error', 'div'],
    ['word-form-more-toggle', 'button'], ['word-form-more-toggle-text', 'span'],
    ['word-form-more-fields', 'div'],
    ['word-form-pos-autofill-badge', 'span'], ['word-form-meaning-autofill-badge', 'span'],
    ['word-form-example-autofill-badge', 'span'], ['word-form-similar-autofill-badge', 'span'],
    ['word-form-example-picker', 'div'], ['word-form-example-list', 'div'],
    ['word-form-pos-group', 'div'], ['word-form-meaning', 'textarea'],
    ['word-form-example', 'textarea'], ['word-form-similar', 'textarea'],
    ['word-form-note', 'textarea'], ['word-form-detail-group', 'div'],
    ['word-form-detail', 'textarea'], ['word-form-discard-banner', 'div'],
    ['word-form-discard-stay-btn', 'button'], ['word-form-discard-confirm-btn', 'button'],
    ['word-form-cancel-btn', 'button'], ['word-form-save-btn', 'button'],
    ['bottom-nav', 'nav'], ['nav-today-btn', 'button'], ['nav-add-btn', 'button'],
    ['settings-modal', 'div'], ['settings-close-btn', 'button'],
    ['settings-mode-label', 'div'], ['settings-pending-label', 'div'],
    ['settings-last-sync-label', 'div'], ['settings-token-input', 'input'],
    ['settings-toggle-token', 'button'], ['settings-save-token-btn', 'button'],
    ['settings-sync-now-btn', 'button'], ['settings-demo-btn', 'button'],
    ['settings-clear-token-btn', 'button'],
    ['settings-demo-confirm-banner', 'div'],
    ['settings-demo-cancel-btn', 'button'],
    ['settings-demo-confirm-btn', 'button'],
    ['setting-accent', 'select'], ['setting-rate', 'select'],
    ['setting-sound', 'input'], ['setting-animations', 'input'],
    ['settings-reset-intervals-btn', 'button'], ['intervals-grid', 'div'],
  ];
  for (const [id, tag] of defs) {
    elements.set(id, new FakeElement(tag, id));
  }

  for (const hiddenId of [
    'demo-banner', 'toast', 'setup-view', 'loading-view', 'review-view', 'done-view',
    'word-form-view', 'card-back', 'back-example-translation', 'settings-modal',
    'settings-demo-confirm-banner', 'word-form-autofill-status', 'word-form-more-fields',
    'word-form-example-picker', 'word-form-discard-banner',
    'word-form-pos-autofill-badge', 'word-form-meaning-autofill-badge',
    'word-form-example-autofill-badge', 'word-form-similar-autofill-badge',
  ]) {
    elements.get(hiddenId).classList.add('hidden');
  }

  // 建立父子階層以便 closest() 運作
  elements.get('flashcard').appendChild(elements.get('card-front'));
  elements.get('flashcard').appendChild(elements.get('card-back'));
  elements.get('card-back').appendChild(elements.get('back-example-section'));
  elements.get('back-example-section').appendChild(elements.get('back-translate-example-btn'));
  elements.get('back-example-section').appendChild(elements.get('back-example-translation'));

  const docListeners = new Map();
  const winListeners = new Map();

  let onlineState = onLine;

  globalThis.document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  globalThis.window = {
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getSelection: () => ({ toString: () => '' }),
  };
  globalThis.localStorage = storage;
  globalThis.fetch = network.fetchImpl;
  globalThis.location = { protocol: 'https:' };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return onlineState;
      },
    },
  });

  importSeq += 1;
  await import(`../js/app.js?t005=${importSeq}`);

  const flush = async (ticks = 12) => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  await flush();

  const el = (id) => elements.get(id);
  const getActiveView = () => {
    for (const id of ['setup-view', 'loading-view', 'review-view', 'done-view', 'word-form-view']) {
      if (!el(id).classList.contains('hidden')) return id;
    }
    return null;
  };
  const setInputValue = async (id, value) => {
    el(id).value = value;
    await el(id).dispatchEvent('input');
  };
  const submitWordForm = async () => {
    await el('word-form').dispatchEvent('submit');
    await flush();
  };
  const setOnline = (v) => {
    onlineState = Boolean(v);
  };
  const cleanup = () => {
    globalThis.document = prevGlobals.document;
    globalThis.window = prevGlobals.window;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.fetch = prevGlobals.fetch;
    globalThis.location = prevGlobals.location;
    if (prevGlobals.navigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: prevGlobals.navigator,
      });
    }
  };

  return {
    el,
    storage,
    flush,
    getActiveView,
    setInputValue,
    submitWordForm,
    setOnline,
    cleanup,
  };
}

// ============================================================================
// AC-01: 已連線 → 切換範例（含提示確認）→ 三種入口回到我的單字庫，頂部顯示「已同步」
// ============================================================================

test('AC-01: 已連線切換範例先顯示確認提示，範例橫幅跨複習/完成/新增/編輯皆可見，三入口皆可無須重輸權杖返回', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network });

  try {
    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('front-word').textContent, 'alpha');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), true);

    // 1) 開啟設定 → 按「切換範例資料」→ 先顯示畫面內確認提示，尚未切換
    await app.el('settings-open-btn').click();
    assert.equal(app.el('settings-demo-btn').textContent, '切換範例資料');
    await app.el('settings-demo-btn').click();
    assert.equal(app.el('settings-demo-confirm-banner').classList.contains('hidden'), false);
    assert.equal(app.el('front-word').textContent, 'alpha');

    // 點取消 → 留在原處
    await app.el('settings-demo-cancel-btn').click();
    assert.equal(app.el('settings-demo-confirm-banner').classList.contains('hidden'), true);
    assert.equal(app.el('sync-status-btn').dataset.state, 'synced');

    // 再按並點確認 → 進入範例模式
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();

    assert.equal(app.el('sync-status-btn').dataset.state, 'demo');
    assert.equal(app.el('sync-status-text').textContent, '範例模式');
    assert.equal(app.el('front-word').textContent, 'subsidy');
    // 範例固定提示列在複習畫面可見
    assert.equal(app.el('demo-banner').classList.contains('hidden'), false);

    // 切換到新增畫面 → 範例提示列仍可見
    await app.el('nav-add-btn').click();
    assert.equal(app.getActiveView(), 'word-form-view');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), false);

    // 回到複習 → 翻面進編輯畫面 → 範例提示列仍可見
    await app.el('nav-today-btn').click();
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    assert.equal(app.getActiveView(), 'word-form-view');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), false);

    // 取消編輯，做完 3 張範例卡進入完成畫面 → 範例提示列仍可見
    await app.el('word-form-cancel-btn').click();
    // 繞過 400ms reviewInputGuard
    await new Promise((r) => setTimeout(r, 420));
    await app.el('remember-btn').click();
    await app.el('remember-btn').click();
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.getActiveView(), 'done-view');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), false);

    // 入口 1：按固定提示列的「回到我的單字庫」
    await app.el('demo-exit-btn').click();
    await app.flush();
    assert.equal(app.el('sync-status-btn').dataset.state, 'synced');
    assert.equal(app.el('sync-status-text').textContent, '已同步');
    assert.equal(app.el('front-word').textContent, 'alpha');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), true);

    // 入口 2：再進範例模式 → 設定裡「切換範例資料」已改名為「回到我的單字庫」→ 點擊返回
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();
    assert.equal(app.el('sync-status-btn').dataset.state, 'demo');

    await app.el('settings-open-btn').click();
    assert.equal(app.el('settings-demo-btn').textContent, '回到我的單字庫');
    await app.el('settings-demo-btn').click();
    await app.flush();
    assert.equal(app.el('sync-status-btn').dataset.state, 'synced');
    assert.equal(app.el('front-word').textContent, 'alpha');

    // 入口 3：再進範例模式 → 點頂部「範例模式」狀態鈕返回
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();
    assert.equal(app.el('sync-status-btn').dataset.state, 'demo');

    await app.el('sync-status-btn').click();
    await app.flush();
    assert.equal(app.el('sync-status-btn').dataset.state, 'synced');
    assert.equal(app.el('front-word').textContent, 'alpha');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-02: 有未同步的真實結果 → 範例模式複習、新增 → 返回並同步 → 寫回一次且無範例資料
// ============================================================================

test('AC-02: 有未同步真實複習/新增/編輯 → 範例模式操作 → 返回後真實結果寫回一次，GitHub 無範例資料', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network });

  try {
    // 離線狀態下做真實複習（alpha: Lv.3 -> Lv.4）與真實新增（real-added）
    app.setOnline(false);
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.el('sync-status-btn').dataset.state, 'pending');

    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'realadded');
    await app.setInputValue('word-form-meaning', '真實新增字');
    await app.submitWordForm();
    assert.equal(network.getGitHubPutCount(), 0);

    // 切到範例模式並做範例複習與範例新增
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'subsidy');

    await app.el('remember-btn').click();
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'demoonlyword');
    await app.submitWordForm();

    // 恢復連線，按「回到我的單字庫」
    app.setOnline(true);
    await app.el('demo-exit-btn').click();
    await app.flush();

    assert.equal(app.el('sync-status-btn').dataset.state, 'synced');
    assert.equal(network.getGitHubPutCount(), 1);

    const remoteWords = network.getWords();
    const remoteAlpha = remoteWords.find((w) => w.id === 'real-01');
    assert.equal(remoteAlpha.level, 4);
    assert.equal(remoteWords.some((w) => w.word === 'realadded'), true);
    assert.equal(remoteWords.some((w) => w.word === 'demoonlyword'), false);
    assert.equal(remoteWords.some((w) => String(w.id).startsWith('sample')), false);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-03: 範例模式時重開 App（有權杖）→ 直接回到自己的單字庫；無權杖維持範例模式
// ============================================================================

test('AC-03: 有權杖時在範例模式重開 App 直接回自己單字庫；無權杖時維持範例模式', async () => {
  const network = createMockNetwork();
  const storage = new FakeStorage();

  // 先進入範例模式
  const app1 = await mountApp({ network, storage });
  try {
    await app1.el('settings-open-btn').click();
    await app1.el('settings-demo-btn').click();
    await app1.el('settings-demo-confirm-btn').click();
    await app1.flush();
    assert.equal(JSON.parse(storage.getItem('vocab_app_v1_meta')).mode, 'demo');
  } finally {
    app1.cleanup();
  }

  // 有權杖重開 App → 直接載入真實單字庫
  const app2 = await mountApp({ network, storage, preserveStorage: true });
  try {
    assert.equal(app2.el('sync-status-btn').dataset.state, 'synced');
    assert.equal(app2.el('front-word').textContent, 'alpha');
    assert.equal(app2.el('demo-banner').classList.contains('hidden'), true);
    assert.equal(JSON.parse(storage.getItem('vocab_app_v1_meta')).mode, 'github');
  } finally {
    app2.cleanup();
  }

  // 無權杖時在範例模式重開 App → 維持範例模式
  const storageNoToken = new FakeStorage();
  storageNoToken.setItem('vocab_app_v1_meta', JSON.stringify({
    lastSyncAt: null,
    mode: 'demo',
    streakCount: 0,
    lastReviewDate: null,
  }));
  const app3 = await mountApp({ network, storage: storageNoToken, preserveStorage: true });
  try {
    assert.equal(app3.el('sync-status-btn').dataset.state, 'demo');
    assert.equal(app3.el('front-word').textContent, 'subsidy');
  } finally {
    app3.cleanup();
  }
});

// ============================================================================
// AC-04: 離線時從範例模式返回 → 有快取載入快取；沒有快取說明原因並留在範例模式
// ============================================================================

test('AC-04: 離線從範例返回，有快取時載入本機快取；無快取時說明原因並留在範例模式', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network });

  try {
    // 已連線載入過（已有本機快取）→ 切範例 → 離線 → 返回
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'subsidy');

    app.setOnline(false);
    await app.el('demo-exit-btn').click();
    await app.flush();

    assert.equal(app.el('front-word').textContent, 'alpha');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), true);
    assert.match(app.el('toast').textContent, /快取/);

    // 再切回範例 → 清掉 GitHub 本機快取 → 離線按返回 → 說明原因並留在範例模式
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();

    app.storage.removeItem('vocab_app_v1_words');
    await app.el('demo-exit-btn').click();
    await app.flush();

    assert.equal(app.el('sync-status-btn').dataset.state, 'demo');
    assert.equal(app.el('front-word').textContent, 'subsidy');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), false);
    assert.match(app.el('toast').textContent, /離線.*快取.*範例模式/);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-05: 沒有權杖時試用範例再返回 → 回到設定畫面
// ============================================================================

test('AC-05: 沒有權杖時試用範例再按回到我的單字庫 → 回到首次設定畫面', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network, token: '', mode: 'github' });

  try {
    assert.equal(app.getActiveView(), 'setup-view');
    await app.el('setup-demo-btn').click();
    await app.flush();

    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), false);

    await app.el('demo-exit-btn').click();
    await app.flush();

    assert.equal(app.getActiveView(), 'setup-view');
    assert.equal(app.el('demo-banner').classList.contains('hidden'), true);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-06 & AC-07: 不按翻譯 0 請求；按→再按→再按：顯示/收起/顯示，僅 1 請求且不翻面；改例句不用舊快取
// ============================================================================

test('AC-06 & AC-07: 翻面不按翻譯 0 請求；點翻譯顯示/收起/重開僅送 1 請求且不翻面，離線也能看，改例句重查', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network });

  try {
    // 翻到背面，不按翻譯
    await app.el('flashcard').click();
    assert.equal(app.el('card-back').classList.contains('hidden'), false);
    assert.equal(app.el('back-example-translation').classList.contains('hidden'), true);
    assert.equal(network.getMyMemoryCalls().length, 0);

    // 第一次按翻譯 → 送出 1 次請求、顯示「機器翻譯」與翻譯文字、卡片沒翻回正面
    await app.el('back-translate-example-btn').click();
    await app.flush();

    assert.equal(network.getMyMemoryCalls().length, 1);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);
    assert.equal(app.el('back-example-translation').classList.contains('hidden'), false);
    const text1 = collectText(app.el('back-example-translation'));
    assert.match(text1, /機器翻譯/);
    assert.match(text1, /中譯：The cat sat on the warm mat\./);

    // 第二次按翻譯 → 收起，卡片仍維持背面
    await app.el('back-translate-example-btn').click();
    assert.equal(app.el('back-example-translation').classList.contains('hidden'), true);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    // 離線狀態下第三次按翻譯 → 使用本機快取直接顯示，仍只有 1 次請求
    app.setOnline(false);
    await app.el('back-translate-example-btn').click();
    await app.flush();
    assert.equal(network.getMyMemoryCalls().length, 1);
    assert.equal(app.el('back-example-translation').classList.contains('hidden'), false);
    assert.match(collectText(app.el('back-example-translation')), /中譯：The cat sat on the warm mat\./);

    // 編輯例句後重開翻譯 → 不使用舊翻譯，改查新句子
    app.setOnline(true);
    await app.el('back-edit-btn').click();
    await app.setInputValue('word-form-example', 'A brand new example sentence.');
    await app.submitWordForm();
    assert.equal(app.el('back-example-translation').classList.contains('hidden'), true);

    await app.el('back-translate-example-btn').click();
    await app.flush();
    assert.equal(network.getMyMemoryCalls().length, 2);
    assert.match(collectText(app.el('back-example-translation')), /中譯：A brand new example sentence\./);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-08: 兩行例句逐行翻譯且順序正確；超過 500 bytes 不送出並說明太長
// ============================================================================

test('AC-08: 兩行例句依序逐行翻譯；單行超過 500 bytes 不送出並說明句子太長', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network });

  try {
    // 跳到第二張卡（bravo，兩行例句）
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'bravo');

    await app.el('flashcard').click();
    await app.el('back-translate-example-btn').click();
    await app.flush();

    assert.equal(network.getMyMemoryCalls().length, 2);
    const lines = app.el('back-example-translation').children
      .filter((c) => c.className === 'translation-line')
      .map((c) => c.textContent);
    assert.deepEqual(lines, [
      '中譯：First sentence here.',
      '中譯：Second sentence there.',
    ]);
  } finally {
    app.cleanup();
  }

  // 單行超過 500 bytes 不送請求
  const calls = [];
  const longLine = 'A'.repeat(501);
  const res = await translateExampleText(`${longLine}\nShort line.`, {
    fetchImpl: async (url) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        async json() {
          return { responseStatus: 200, quotaFinished: false, responseData: { translatedText: '短句翻譯' } };
        },
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].ok, false);
  assert.equal(res.results[0].reason, 'too_long');
  assert.match(res.results[0].message, /500 bytes/);
  assert.equal(res.results[1].ok, true);
  assert.equal(res.results[1].text, '短句翻譯');
});

// ============================================================================
// AC-09: 查詢途中換卡 → 舊翻譯不會出現在新卡片
// ============================================================================

test('AC-09: 翻譯查詢途中換卡，舊翻譯被丟棄不會出現在新卡片上', async () => {
  const gate = createGate();
  const network = createMockNetwork({
    myMemoryHandler: async () => {
      gate.markStarted();
      await gate.wait();
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            responseStatus: 200,
            quotaFinished: false,
            responseData: { translatedText: '舊卡片的翻譯' },
          };
        },
      };
    },
  });
  const app = await mountApp({ network });

  try {
    await app.el('flashcard').click();
    const clickPromise = app.el('back-translate-example-btn').click();
    await gate.started;

    // 查詢途中按「記得」換到 bravo
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'bravo');

    // 翻到 bravo 背面，這時釋放舊卡片的翻譯回應
    await app.el('flashcard').click();
    gate.release();
    await clickPromise;
    await app.flush();

    assert.equal(app.el('back-example-translation').classList.contains('hidden'), true);
    assert.equal(collectText(app.el('back-example-translation')), '');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-10: 離線、429、額度用完、逾時、壞資料、回應含 HTML → 不把警告當翻譯、純文字、可重試
// ============================================================================

test('AC-10: 離線、429、quotaFinished、警告文字、逾時、壞資料、含 HTML 回應皆安全處理且可重試', async () => {
  // 1) HTTP 429
  const r429 = await translateSingleSentence('Hello world.', {
    fetchImpl: async () => ({ ok: false, status: 429, async json() { return {}; } }),
  });
  assert.equal(r429.ok, false);
  assert.equal(r429.reason, 'quota_exceeded');

  // 2) HTTP 200 但 quotaFinished: true 且 translatedText 放警告
  const rQuota = await translateSingleSentence('Hello world.', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          responseStatus: 200,
          quotaFinished: true,
          responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS' },
        };
      },
    }),
  });
  assert.equal(rQuota.ok, false);
  assert.equal(rQuota.reason, 'quota_exceeded');

  // 3) HTTP 200、responseStatus 200、quotaFinished null，但 translatedText 仍偷渡警告文字
  const rWarn = await translateSingleSentence('Hello world.', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          responseStatus: 200,
          quotaFinished: null,
          responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY.' },
        };
      },
    }),
  });
  assert.equal(rWarn.ok, false);
  assert.equal(rWarn.reason, 'quota_exceeded');

  // 4) responseStatus !== 200
  const rApiErr = await translateSingleSentence('Hello world.', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { responseStatus: 403, quotaFinished: false, responseData: { translatedText: 'BAD' } };
      },
    }),
  });
  assert.equal(rApiErr.ok, false);

  // 5) 逾時
  const rTimeout = await translateSingleSentence('Hello world.', {
    timeoutMs: 30,
    fetchImpl: () => new Promise(() => {}),
  });
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.reason, 'timeout');

  // 6) 壞資料（JSON 解析失敗）
  const rBad = await translateSingleSentence('Hello world.', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { throw new SyntaxError('Unexpected token'); },
    }),
  });
  assert.equal(rBad.ok, false);
  assert.equal(rBad.reason, 'bad_data');

  // 7) UI 測試：離線失敗 → 連網重試 → 回應含 HTML/script 只以純文字呈現
  let attempt = 0;
  const xssPayload = '<img src=x onerror=alert(1)><script>alert(2)</script>純文字翻譯';
  const network = createMockNetwork({
    myMemoryHandler: async () => {
      attempt += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            responseStatus: 200,
            quotaFinished: false,
            responseData: { translatedText: xssPayload },
          };
        },
      };
    },
  });
  const app = await mountApp({ network });
  try {
    await app.el('flashcard').click();
    app.setOnline(false);
    await app.el('back-translate-example-btn').click();
    await app.flush();
    assert.equal(attempt, 0);
    assert.match(collectText(app.el('back-example-translation')), /離線/);
    assert.equal(app.el('back-translate-example-btn').textContent, '重試翻譯');

    // 恢復連線後再按一次重試 → 顯示純文字（不使用 innerHTML 解析標籤）
    app.setOnline(true);
    await app.el('back-translate-example-btn').click();
    await app.flush();
    assert.equal(attempt, 1);
    const lineEl = app.el('back-example-translation').children.find((c) => c.className === 'translation-line');
    assert.equal(lineEl.textContent, xssPayload);
    assert.equal(lineEl.innerHTML, '');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-11: 請求隱私檢查、快取上限 300 句、快取空間滿不影響顯示與單字資料、設定來源說明
// ============================================================================

test('AC-11: 請求只含例句與 langpair、無權杖/email/cookie；快取上限 300 且寫不下不影響單字資料；設定含 MyMemory 說明', async () => {
  const secretToken = 'github_pat_fake_secret_value_for_test';
  const network = createMockNetwork();
  const app = await mountApp({ network, token: secretToken });

  try {
    await app.el('flashcard').click();
    await app.el('back-translate-example-btn').click();
    await app.flush();

    const calls = network.getMyMemoryCalls();
    assert.equal(calls.length, 1);
    const { url, options } = calls[0];
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.mymemory.translated.net');
    assert.equal(parsed.pathname, '/get');
    assert.deepEqual([...parsed.searchParams.keys()].sort(), ['langpair', 'q']);
    assert.equal(parsed.searchParams.get('q'), 'The cat sat on the warm mat.');
    assert.equal(parsed.searchParams.get('langpair'), 'en|zh-TW');
    assert.equal(parsed.searchParams.get('de'), null);
    assert.equal(url.includes(secretToken), false);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.headers, undefined);

    // 驗證快取上限 300 句（第 301 句會淘汰第 1 句）
    for (let i = 1; i <= MAX_TRANSLATION_CACHE_ENTRIES + 5; i += 1) {
      saveCachedExampleTranslation(`Sentence ${i}`, `翻譯 ${i}`);
    }
    const entries = loadExampleTranslationEntries();
    assert.equal(entries.length, MAX_TRANSLATION_CACHE_ENTRIES);
    assert.equal(getCachedExampleTranslation('Sentence 1'), null);
    assert.equal(getCachedExampleTranslation('Sentence 5'), null);
    assert.equal(getCachedExampleTranslation('Sentence 6'), '翻譯 6');
    assert.equal(getCachedExampleTranslation(`Sentence ${MAX_TRANSLATION_CACHE_ENTRIES + 5}`), `翻譯 ${MAX_TRANSLATION_CACHE_ENTRIES + 5}`);

    // 快取寫入遇 QuotaExceededError 時仍照常顯示翻譯，且不影響 vocab_app_v1_words
    const wordsBefore = app.storage.getItem('vocab_app_v1_words');
    app.storage.failOnKeys.add('vocab_app_v1_example_translations');
    await app.el('remember-btn').click();
    await app.flush();
    await app.el('flashcard').click();
    await app.el('back-translate-example-btn').click();
    await app.flush();

    assert.match(collectText(app.el('back-example-translation')), /中譯：First sentence here\./);
    assert.equal(app.storage.getItem('vocab_app_v1_words') !== null, true);
    assert.equal(Boolean(wordsBefore), true);
  } finally {
    app.cleanup();
  }

  // 檢查 index.html 設定頁含 MyMemory 與長期保存隱私說明，且 buildMyMemoryUrl 正確編碼
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  assert.match(html, /MyMemory/);
  assert.match(html, /按翻譯時，例句會送到 MyMemory，對方會長期保存送出的句子/);
  assert.equal(
    buildMyMemoryUrl('A & B = 100%?'),
    'https://api.mymemory.translated.net/get?q=A%20%26%20B%20%3D%20100%25%3F&langpair=en%7Czh-TW',
  );
});

// ============================================================================
// AC-15: 自動填入查詢途中切「今日」再回「新增」→ 不可殘留「正在查詢字典…」且按鈕可用
// ============================================================================

test('AC-15: 按自動填入後查詢途中切「今日」再回「新增」，無殘留「正在查詢字典…」且按鈕可用', async () => {
  const gate = createGate();
  const network = createMockNetwork({
    freeDictHandler: async () => {
      gate.markStarted();
      await gate.wait();
      return { ok: true, status: 200, async json() { return { word: 'mitigate', entries: [] }; } };
    },
  });
  const app = await mountApp({ network });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mitigate');
    const autofillPromise = app.el('word-form-autofill-btn').click();
    await gate.started;

    assert.equal(app.el('word-form-autofill-status').textContent, '正在查詢字典…');

    // 查詢途中切回「今日」再回「新增」
    await app.el('nav-today-btn').click();
    await app.el('nav-add-btn').click();

    assert.equal(app.el('word-form-autofill-status').textContent, '');
    assert.equal(app.el('word-form-autofill-status').classList.contains('hidden'), true);
    assert.equal(app.el('word-form-autofill-btn').disabled, false);
    assert.equal(app.el('word-form-autofill-btn').textContent, '自動填入');

    gate.release();
    await autofillPromise;
    await app.flush();
    assert.equal(app.el('word-form-autofill-status').textContent, '');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-16: 自動填入標示與未修改判斷隨草稿持久化；重開後換字清舊自動值、保留使用者修改；舊草稿一律當使用者輸入
// ============================================================================

test('AC-16: 自動填入 A → 重開 App → 改 B 再自動填入並儲存（清舊自動值、保留使用者改過的解釋、相容無 autofill 舊草稿）', async () => {
  const network = createMockNetwork({
    freeDictHandler: async (urlStr) => {
      if (urlStr.includes('/mitigate')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              word: 'mitigate',
              entries: [{
                partOfSpeech: 'verb',
                senses: [{
                  examples: ['Steps were taken to mitigate the damage.'],
                  synonyms: ['alleviate', 'lessen'],
                }],
              }],
            };
          },
        };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  // 情境 1：自動填入 mitigate → 重新整理 → 改成查無資料的 qwertzxc → 按自動填入 → 儲存
  const storage1 = new FakeStorage();
  const app1 = await mountApp({ network, storage: storage1 });
  try {
    await app1.el('nav-add-btn').click();
    await app1.setInputValue('word-form-word', 'mitigate');
    await app1.el('word-form-autofill-btn').click();
    await app1.flush();

    assert.ok(app1.el('word-form-meaning').value.length > 0);
    assert.match(app1.el('word-form-similar').value, /alleviate/);
    assert.equal(app1.el('word-form-meaning-autofill-badge').classList.contains('hidden'), false);
  } finally {
    app1.cleanup();
  }

  const app2 = await mountApp({ network, storage: storage1, preserveStorage: true });
  try {
    await app2.el('nav-add-btn').click();
    assert.equal(app2.el('word-form-word').value, 'mitigate');
    assert.equal(app2.el('word-form-meaning-autofill-badge').classList.contains('hidden'), false);

    // 換字為 qwertzxc 並按自動填入 → 舊字未改過的 pos/meaning/similar 全清掉
    await app2.setInputValue('word-form-word', 'qwertzxc');
    await app2.el('word-form-autofill-btn').click();
    await app2.flush();

    assert.equal(app2.el('word-form-meaning').value, '');
    assert.equal(app2.el('word-form-similar').value, '');
    await app2.submitWordForm();

    const savedB = network.getWords().find((w) => w.word === 'qwertzxc');
    assert.ok(savedB);
    assert.equal(savedB.meaning, '');
    assert.equal(savedB.similar, '');
    assert.deepEqual(savedB.pos, []);
  } finally {
    app2.cleanup();
  }

  // 情境 2：自動填入 mitigate → 使用者改過解釋 → 重新整理 → 改成 qwertzxc 再自動填入 → 使用者解釋保留，其餘自動值清掉
  const storage2 = new FakeStorage();
  const app3 = await mountApp({ network, storage: storage2 });
  try {
    await app3.el('nav-add-btn').click();
    await app3.setInputValue('word-form-word', 'mitigate');
    await app3.el('word-form-autofill-btn').click();
    await app3.flush();

    await app3.setInputValue('word-form-meaning', '我自訂的解釋');
    assert.equal(app3.el('word-form-meaning-autofill-badge').classList.contains('hidden'), true);
    assert.equal(app3.el('word-form-similar-autofill-badge').classList.contains('hidden'), false);
  } finally {
    app3.cleanup();
  }

  const app4 = await mountApp({ network, storage: storage2, preserveStorage: true });
  try {
    await app4.el('nav-add-btn').click();
    await app4.setInputValue('word-form-word', 'qwertzxc2');
    await app4.el('word-form-autofill-btn').click();
    await app4.flush();

    assert.equal(app4.el('word-form-meaning').value, '我自訂的解釋');
    assert.equal(app4.el('word-form-similar').value, '');
  } finally {
    app4.cleanup();
  }

  // 情境 3：讀取沒有 autofill 欄位的舊草稿 → 一律當成使用者輸入，換字按自動填入不可覆蓋
  const storage3 = new FakeStorage();
  storage3.setItem('vocab_app_v1_token', 'fake-test-token-t005');
  storage3.setItem('vocab_app_v1_meta', JSON.stringify({
    lastSyncAt: null,
    mode: 'github',
    streakCount: 0,
    lastReviewDate: null,
  }));
  storage3.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-US',
    rate: 1.0,
    sound: false,
    animations: false,
  }));
  storage3.setItem('vocab_app_v1_add_draft', JSON.stringify({
    word: 'legacyword',
    pos: ['n.'],
    meaning: '舊草稿手打解釋',
    example: '',
    similar: '',
    note: '',
    moreExpanded: true,
  }));

  const app5 = await mountApp({ network, storage: storage3, preserveStorage: true });
  try {
    await app5.el('nav-add-btn').click();
    assert.equal(app5.el('word-form-meaning').value, '舊草稿手打解釋');
    assert.equal(app5.el('word-form-meaning-autofill-badge').classList.contains('hidden'), true);

    await app5.setInputValue('word-form-word', 'mitigate');
    await app5.el('word-form-autofill-btn').click();
    await app5.flush();

    // 舊草稿原有的解釋與詞性皆保留，只補空白的相似詞
    assert.equal(app5.el('word-form-meaning').value, '舊草稿手打解釋');
    assert.match(app5.el('word-form-similar').value, /alleviate/);
  } finally {
    app5.cleanup();
  }
});
