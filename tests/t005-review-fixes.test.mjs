import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_GITHUB_READ_TIMEOUT_MS,
  base64ToUtf8,
  fetchWordsFromGitHub,
  syncPendingToGitHub,
  utf8ToBase64,
} from '../js/github.js';
import { addDays, getTodayDateStr } from '../js/scheduler.js';
import { getCachedExampleTranslation } from '../js/storage.js';
import { decodeHtmlEntities, validateMyMemoryResponse } from '../js/translate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const samplePath = path.resolve(repoRoot, 'samples/words.sample.json');
const sampleWordsRaw = fs.readFileSync(samplePath, 'utf8');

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
    this.className = '';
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
}

function findDescendant(root, predicate) {
  if (!root) return null;
  if (predicate(root)) return root;
  for (const child of root.children || []) {
    const found = findDescendant(child, predicate);
    if (found) return found;
  }
  return null;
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

function makeFakeWords(override = []) {
  if (override.length > 0) return override;
  return [
    {
      id: 'rw-1',
      word: 'alpha',
      pos: ['n.'],
      meaning: '第一個',
      example: 'Line one.\nLine two.',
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
  ];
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

function createMockNetwork({
  initialWords = makeFakeWords(),
  githubGetHandler = null,
  myMemoryHandler = null,
} = {}) {
  let words = JSON.parse(JSON.stringify(initialWords));
  let shaSeq = 1;
  let sha = 'sha-v1';
  const myMemoryCalls = [];

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    const method = (options.method || 'GET').toUpperCase();

    if (urlStr.startsWith('https://api.mymemory.translated.net/get')) {
      myMemoryCalls.push({ url: urlStr, options });
      if (typeof myMemoryHandler === 'function') {
        return myMemoryHandler(urlStr, options);
      }
      const q = new URL(urlStr).searchParams.get('q') || '';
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

    if (urlStr.endsWith('samples/words.sample.json')) {
      return { ok: true, status: 200, async json() { return JSON.parse(sampleWordsRaw); } };
    }

    if (urlStr.includes('/repos/Evan717717/vocab-data/contents/words.json')) {
      if (method === 'GET') {
        if (typeof githubGetHandler === 'function') {
          const custom = await githubGetHandler(urlStr, options);
          if (custom !== undefined) return custom;
        }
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
        const body = JSON.parse(options.body);
        words = JSON.parse(base64ToUtf8(body.content));
        shaSeq += 1;
        sha = `sha-v${shaSeq}`;
        return { ok: true, status: 200, async json() { return { content: { sha } }; } };
      }
    }

    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  return { fetchImpl, getWords: () => JSON.parse(JSON.stringify(words)), getMyMemoryCalls: () => myMemoryCalls };
}

async function mountApp({
  network = createMockNetwork(),
  token = 'fake-review-token',
  mode = 'github',
  metaOverrides = {},
  storage = new FakeStorage(),
  onLine = true,
} = {}) {
  const prevGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    location: globalThis.location,
    navigator: globalThis.navigator,
  };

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
    ...metaOverrides,
  }));
  storage.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-US',
    rate: 1.0,
    sound: false,
    animations: false,
  }));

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
    ['back-sense-reveal-btn', 'button'], ['back-meaning', 'p'], ['back-example-section', 'div'], ['back-example', 'div'],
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

  elements.get('flashcard').appendChild(elements.get('card-front'));
  elements.get('flashcard').appendChild(elements.get('card-back'));
  elements.get('card-back').appendChild(elements.get('back-example-section'));
  elements.get('back-example-section').appendChild(elements.get('back-translate-example-btn'));
  elements.get('back-example-section').appendChild(elements.get('back-example-translation'));

  let onlineState = onLine;

  globalThis.document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener: () => {},
  };
  globalThis.window = {
    addEventListener: () => {},
    getSelection: () => ({ toString: () => '' }),
  };
  globalThis.localStorage = storage;
  globalThis.fetch = network.fetchImpl;
  globalThis.location = { protocol: 'https:' };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() { return onlineState; },
    },
  });

  importSeq += 1;
  await import(`../js/app.js?t005rev=${importSeq}`);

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
  const setOnline = (v) => { onlineState = Boolean(v); };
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

  return { el, storage, flush, getActiveView, setInputValue, submitWordForm, setOnline, cleanup };
}

// ============================================================================
// PR #10 Review #1: 範例模式不可洗掉真實連續天數；未來 lastReviewDate 視為無效從 1 開始
// ============================================================================

test('PR #10 Review #1: 範例模式複習不改寫真實連續天數；已寫入未來日期的裝置下次真實複習從 1 開始', async () => {
  const today = getTodayDateStr();
  const yesterday = addDays(today, -1);
  const network = createMockNetwork();

  const app = await mountApp({
    network,
    metaOverrides: {
      streakCount: 5,
      lastReviewDate: yesterday,
    },
  });

  try {
    assert.equal(app.el('streak-badge').classList.contains('hidden'), false);
    assert.equal(app.el('streak-badge').textContent, '連續 5 天');

    // 切到範例模式並複習一張卡
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();

    assert.equal(app.el('streak-badge').classList.contains('hidden'), true);
    await app.el('remember-btn').click();
    await app.flush();

    // 確認本機儲存中的真實連續天數與日期完全未被範例模式覆寫
    const metaDuringDemo = JSON.parse(app.storage.getItem('vocab_app_v1_meta'));
    assert.equal(metaDuringDemo.streakCount, 5);
    assert.equal(metaDuringDemo.lastReviewDate, yesterday);

    // 返回自己的單字庫 → 仍顯示原本的連續 5 天，且複習後正確變成連續 6 天
    await app.el('demo-exit-btn').click();
    await app.flush();
    assert.equal(app.el('streak-badge').classList.contains('hidden'), false);
    assert.equal(app.el('streak-badge').textContent, '連續 5 天');

    await app.el('remember-btn').click();
    await app.flush();
    const metaAfterReal = JSON.parse(app.storage.getItem('vocab_app_v1_meta'));
    assert.equal(metaAfterReal.streakCount, 6);
    assert.equal(metaAfterReal.lastReviewDate, today);
  } finally {
    app.cleanup();
  }

  // 已被寫入未來日期（如 2027-01-10）的裝置：不顯示錯誤天數，下次真實複習從 1 開始
  const futureDate = addDays(today, 30);
  const appFuture = await mountApp({
    network: createMockNetwork(),
    metaOverrides: {
      streakCount: 9,
      lastReviewDate: futureDate,
    },
  });
  try {
    assert.equal(appFuture.el('streak-badge').classList.contains('hidden'), true);
    await appFuture.el('remember-btn').click();
    await appFuture.flush();
    const repairedMeta = JSON.parse(appFuture.storage.getItem('vocab_app_v1_meta'));
    assert.equal(repairedMeta.streakCount, 1);
    assert.equal(repairedMeta.lastReviewDate, today);
    assert.equal(appFuture.el('streak-badge').textContent, '連續 1 天');
  } finally {
    appFuture.cleanup();
  }
});

// ============================================================================
// PR #10 Review #2: 從編輯畫面返回失敗時，編輯狀態與取消／儲存按鈕照常可用
// ============================================================================

test('PR #10 Review #2: 範例模式編輯途中返回失敗（離線無快取／GitHub 500），表單與取消、儲存仍正常運作', async () => {
  let failWith500 = false;
  const network = createMockNetwork({
    githubGetHandler: async () => {
      if (failWith500) {
        return { ok: false, status: 500, async json() { return { message: 'Server Error' }; } };
      }
      return undefined;
    },
  });
  const app = await mountApp({ network });

  try {
    // 進入範例模式並清掉 GitHub 本機快取
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();
    app.storage.removeItem('vocab_app_v1_words');

    // 翻面進入編輯 subsidy 並修改解釋
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    assert.equal(app.getActiveView(), 'word-form-view');
    await app.setInputValue('word-form-meaning', '修改後的補助解釋');

    // 1) 離線無快取按「回到我的單字庫」→ 失敗並留在編輯畫面
    app.setOnline(false);
    await app.el('demo-exit-btn').click();
    await app.flush();
    assert.equal(app.getActiveView(), 'word-form-view');
    assert.equal(app.el('word-form-meaning').value, '修改後的補助解釋');

    // 2) 連網但 GitHub 回 500 → 按「回到我的單字庫」失敗並留在編輯畫面
    app.setOnline(true);
    failWith500 = true;
    await app.el('demo-exit-btn').click();
    await app.flush();
    assert.equal(app.getActiveView(), 'word-form-view');
    assert.equal(app.el('word-form-meaning').value, '修改後的補助解釋');

    // 按「取消」應能觸發放棄修改確認（代表仍處於正常 edit 模式）
    await app.el('word-form-cancel-btn').click();
    assert.equal(app.el('word-form-discard-banner').classList.contains('hidden'), false);
    await app.el('word-form-discard-stay-btn').click();

    // 按「儲存」應成功更新範例單字並回到卡片背面（不可誤報單字已存在）
    await app.submitWordForm();
    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('word-form-error').classList.contains('hidden'), true);
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '修改後的補助解釋');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// PR #10 Review #3: 返回途中再點一次，忽略第二次點擊，失敗後回到原本畫面不卡讀取中
// ============================================================================

test('PR #10 Review #3: 從範例返回途中再點頂部狀態鈕，忽略重入且失敗後回到原本畫面', async () => {
  const gate = createGate();
  let getCount = 0;
  const network = createMockNetwork({
    githubGetHandler: async () => {
      getCount += 1;
      if (getCount === 1) return undefined; // 初始啟動成功
      gate.markStarted();
      await gate.wait();
      return { ok: false, status: 500, async json() { return { message: 'Boom' }; } };
    },
  });
  const app = await mountApp({ network });

  try {
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await app.flush();
    app.storage.removeItem('vocab_app_v1_words');

    assert.equal(app.getActiveView(), 'review-view');
    const firstExitPromise = app.el('demo-exit-btn').click();
    await gate.started;
    assert.equal(app.getActiveView(), 'loading-view');

    // 讀取途中再點一次頂部狀態鈕 → 應被忽略，不應發起第二次請求
    await app.el('sync-status-btn').click();
    assert.equal(getCount, 2);

    // 釋放第一次 500 回應 → 回到 review-view，不可卡在 loading-view
    gate.release();
    await firstExitPromise;
    await app.flush();

    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('sync-status-btn').dataset.state, 'demo');
    assert.equal(app.el('front-word').textContent, 'subsidy');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// PR #10 Review #4: GitHub GET（Contents / Blob / JSON）15 秒逾時；PUT 不逾時
// ============================================================================

test('PR #10 Review #4: GitHub GET（Contents、Blob 與讀取內容）具逾時保護且預設 15 秒，PUT 寫入不加逾時', async () => {
  assert.equal(DEFAULT_GITHUB_READ_TIMEOUT_MS, 15000);
  const prevFetch = globalThis.fetch;

  try {
    // 1) Contents GET 卡住 → 逾時並 abort
    let contentsAborted = false;
    globalThis.fetch = (_url, opts) => new Promise(() => {
      opts.signal?.addEventListener('abort', () => { contentsAborted = true; });
    });
    await assert.rejects(
      () => fetchWordsFromGitHub('fake-token', { timeoutMs: 35 }),
      /逾時/,
    );
    assert.equal(contentsAborted, true);

    // 2) Contents res.json() 卡住 → 逾時
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    });
    await assert.rejects(
      () => fetchWordsFromGitHub('fake-token', { timeoutMs: 35 }),
      /逾時/,
    );

    // 3) Blob GET 卡住 → 逾時並 abort
    let blobAborted = false;
    globalThis.fetch = (url, opts) => {
      if (String(url).includes('/contents/words.json')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          async json() { return { sha: 'blob-sha-1', encoding: 'none', content: '' }; },
        });
      }
      return new Promise(() => {
        opts.signal?.addEventListener('abort', () => { blobAborted = true; });
      });
    };
    await assert.rejects(
      () => fetchWordsFromGitHub('fake-token', { timeoutMs: 35 }),
      /逾時/,
    );
    assert.equal(blobAborted, true);

    // 4) syncPendingToGitHub 的 PUT 不加逾時：即使 PUT 比 readTimeoutMs 慢 3 倍仍應成功寫入
    const sample = makeFakeWords();
    let putSawSignal = false;
    globalThis.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              sha: 'sha-1',
              encoding: 'base64',
              content: utf8ToBase64(JSON.stringify(sample)),
            };
          },
        };
      }
      putSawSignal = Boolean(opts.signal);
      await new Promise((r) => setTimeout(r, 110));
      return { ok: true, status: 200, async json() { return { content: { sha: 'sha-2' } }; } };
    };
    const updated = { ...sample[0], level: 4, updatedAt: '2026-12-23T00:00:00.000Z' };
    const syncRes = await syncPendingToGitHub('fake-token', { [updated.id]: updated }, { readTimeoutMs: 35 });
    assert.equal(putSawSignal, false);
    assert.deepEqual(syncRes.syncedIds, ['rw-1']);
    assert.equal(syncRes.sha, 'sha-2');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// ============================================================================
// PR #10 Review #5: 例句翻譯部分失敗可收起；可重試失敗另有重試鈕；太長不提供重試
// ============================================================================

test('PR #10 Review #5: 部分成功時主按鈕為「收起翻譯」，可重試失敗另有「重試」鈕；僅太長失敗不提供重試', async () => {
  const longLine = 'L'.repeat(501);
  let failSecondLine = true;

  const words = [
    {
      ...makeFakeWords()[0],
      id: 'w-long-mix',
      word: 'mixlong',
      due: '2026-12-18',
      example: `Short valid sentence.\n${longLine}`,
    },
    {
      ...makeFakeWords()[0],
      id: 'w-err-mix',
      word: 'mixerr',
      due: '2026-12-19',
      example: 'Good first line.\nFlaky second line.',
    },
    {
      ...makeFakeWords()[0],
      id: 'w-only-long',
      word: 'onlylong',
      due: '2026-12-20',
      example: longLine,
    },
  ];

  const network = createMockNetwork({
    initialWords: words,
    myMemoryHandler: async (urlStr) => {
      const q = new URL(urlStr).searchParams.get('q') || '';
      if (q === 'Flaky second line.' && failSecondLine) {
        return { ok: false, status: 500, async json() { return {}; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            responseStatus: 200,
            quotaFinished: false,
            responseData: { translatedText: `翻：${q}` },
          };
        },
      };
    },
  });

  const app = await mountApp({ network });
  try {
    // 情境 A：第 1 行成功 + 第 2 行超過 500 bytes → 主按鈕「收起翻譯」、無「重試」按鈕、點主按鈕可收起
    await app.el('flashcard').click();
    await app.el('back-translate-example-btn').click();
    await app.flush();

    assert.equal(app.el('back-translate-example-btn').textContent, '收起翻譯');
    assert.equal(
      findDescendant(app.el('back-example-translation'), (n) => n.className === 'translation-retry-btn'),
      null,
    );
    await app.el('back-translate-example-btn').click();
    assert.equal(app.el('back-example-translation').classList.contains('hidden'), true);

    // 情境 B：第 1 行成功 + 第 2 行 500 失敗 → 主按鈕「收起翻譯」，另附「重試」鈕；點重試只重查失敗行並成功
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'mixerr');

    await app.el('flashcard').click();
    await app.el('back-translate-example-btn').click();
    await app.flush();

    assert.equal(app.el('back-translate-example-btn').textContent, '收起翻譯');
    const retryBtn = findDescendant(
      app.el('back-example-translation'),
      (n) => n.className === 'translation-retry-btn',
    );
    assert.ok(retryBtn, '部分可重試失敗時應提供額外的「重試」按鈕');

    const callsBeforeRetry = network.getMyMemoryCalls().length;
    failSecondLine = false;
    await retryBtn.click();
    await app.flush();

    // 第 1 行命中快取，只重查第 2 行（+1 請求）
    assert.equal(network.getMyMemoryCalls().length, callsBeforeRetry + 1);
    assert.match(collectText(app.el('back-example-translation')), /翻：Flaky second line\./);
    assert.equal(
      findDescendant(app.el('back-example-translation'), (n) => n.className === 'translation-retry-btn'),
      null,
    );

    // 情境 C：單行超過 500 bytes → 不可重試，主按鈕為「收起翻譯」，點擊可收起
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'onlylong');

    await app.el('flashcard').click();
    await app.el('back-translate-example-btn').click();
    await app.flush();

    assert.equal(app.el('back-translate-example-btn').textContent, '收起翻譯');
    await app.el('back-translate-example-btn').click();
    assert.equal(app.el('back-example-translation').classList.contains('hidden'), true);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// PR #10 Review #6: 解碼常見 HTML 實體後以純文字顯示並存入快取，絕不當 HTML 執行
// ============================================================================

test('PR #10 Review #6: 翻譯解碼常見 HTML 實體（含 &#39;、&quot;、&lt;img...&gt;）並以純文字顯示與快取', async () => {
  assert.equal(
    decodeHtmlEntities('Don&#39;t say &quot;hi&quot; &amp; &lt;img onerror=alert(1)&gt;&#x21;'),
    'Don\'t say "hi" & <img onerror=alert(1)>!',
  );

  const validated = validateMyMemoryResponse({
    responseStatus: 200,
    quotaFinished: false,
    responseData: { translatedText: 'It&#39;s &quot;safe&quot; &amp; &lt;b&gt;text&lt;/b&gt;' },
  });
  assert.equal(validated.ok, true);
  assert.equal(validated.text, 'It\'s "safe" & <b>text</b>');

  // 端到端檢查 UI 純文字呈現與本機快取
  const network = createMockNetwork({
    initialWords: [{
      ...makeFakeWords()[0],
      example: 'Single test sentence.',
    }],
    myMemoryHandler: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          responseStatus: 200,
          quotaFinished: false,
          responseData: {
            translatedText: '不要說 &quot;嗨&quot; &#39;測試&#39; &lt;img onerror=alert(1)&gt;',
          },
        };
      },
    }),
  });

  const app = await mountApp({ network });
  try {
    await app.el('flashcard').click();
    await app.el('back-translate-example-btn').click();
    await app.flush();

    const expected = '不要說 "嗨" \'測試\' <img onerror=alert(1)>';
    const lineEl = app.el('back-example-translation').children.find((c) => c.className === 'translation-line');
    assert.equal(lineEl.textContent, expected);
    assert.equal(lineEl.innerHTML, '');
    assert.equal(getCachedExampleTranslation('Single test sentence.'), expected);
  } finally {
    app.cleanup();
  }
});
