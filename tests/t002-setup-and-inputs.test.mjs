import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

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
    this.listeners = new Map();
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.type = '';
    this.checked = false;
    this.disabled = false;
    this.offsetWidth = 0;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  appendChild(child) {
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
  }
  click() {
    return this.dispatchEvent('click');
  }
  closest() {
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

function flushPromises() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function createMockFetch({ words = [], failWithStatus = null, failWithNetworkError = false } = {}) {
  const rawText = JSON.stringify(words, null, 1);
  return async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('/contents/words.json')) {
      if (failWithNetworkError) {
        throw new TypeError('Failed to fetch (simulated offline)');
      }
      if (failWithStatus) {
        return {
          ok: false,
          status: failWithStatus,
          async json() {
            return { message: failWithStatus === 401 ? 'Bad credentials' : `HTTP ${failWithStatus}` };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            sha: 'sha-mock-1',
            encoding: 'base64',
            content: utf8ToBase64(rawText),
          };
        },
      };
    }
    return {
      ok: false,
      status: 404,
      async json() {
        return { message: `Unhandled URL: ${urlStr}` };
      },
    };
  };
}

async function mountApp({
  fetchImpl,
  initialDateIso = '2027-01-10T10:00:00.000Z',
  token = '',
  mode = 'github',
} = {}) {
  const savedGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    location: globalThis.location,
    Date: globalThis.Date,
  };

  const RealDate = globalThis.Date;
  const currentMs = RealDate.parse(initialDateIso);
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentMs);
      else super(...args);
    }
    static now() {
      return currentMs;
    }
  }
  FakeDate.UTC = RealDate.UTC;
  FakeDate.parse = RealDate.parse;
  globalThis.Date = FakeDate;

  const storage = new FakeStorage();
  if (token) storage.setItem('vocab_app_v1_token', token);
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
  globalThis.localStorage = storage;

  const elementIds = [
    'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'settings-open-btn', 'progress-track', 'progress-fill', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token',
    'setup-error', 'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-level', 'front-due', 'front-word', 'front-pos', 'front-speak-btn',
    'back-word', 'back-pos', 'back-level', 'back-speak-word-btn',
    'back-meaning', 'back-example-section', 'back-example', 'back-speak-example-btn',
    'back-similar-section', 'back-similar',
    'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-summary', 'done-undo-btn', 'done-sync-btn',
    'settings-modal', 'settings-close-btn',
    'settings-mode-label', 'settings-pending-label', 'settings-last-sync-label',
    'settings-token-input', 'settings-toggle-token',
    'settings-save-token-btn', 'settings-sync-now-btn',
    'settings-demo-btn', 'settings-clear-token-btn',
    'setting-accent', 'setting-rate', 'setting-sound', 'setting-animations',
    'settings-reset-intervals-btn', 'intervals-grid',
  ];

  const elements = new Map();
  for (const id of elementIds) {
    const el = new FakeElement('div', id);
    if (['setup-view', 'loading-view', 'review-view', 'done-view', 'settings-modal', 'toast', 'undo-btn', 'done-undo-btn', 'setup-error'].includes(id)) {
      el.classList.add('hidden');
    }
    elements.set(id, el);
  }
  // 與 index.html 初始狀態一致
  elements.get('remaining-badge').textContent = '載入中…';
  elements.get('progress-track').setAttribute('aria-valuenow', '0');

  const docListeners = new Map();
  const winListeners = new Map();

  globalThis.document = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  globalThis.window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getSelection() {
      return { toString: () => '' };
    },
  };
  globalThis.location = { protocol: 'https:' };
  globalThis.fetch = fetchImpl || createMockFetch();

  await import(`../js/app.js?t002=${++importSeq}`);
  await flushPromises();

  function getActiveView() {
    for (const id of ['setup-view', 'loading-view', 'review-view', 'done-view']) {
      if (!elements.get(id).classList.contains('hidden')) return id;
    }
    return null;
  }

  return {
    elements,
    getActiveView,
    cleanup() {
      globalThis.document = savedGlobals.document;
      globalThis.window = savedGlobals.window;
      globalThis.localStorage = savedGlobals.localStorage;
      globalThis.fetch = savedGlobals.fetch;
      globalThis.location = savedGlobals.location;
      globalThis.Date = savedGlobals.Date;
    },
  };
}

function parseCssFontSizePx(value) {
  const trimmed = value.trim();
  const pxMatch = trimmed.match(/^([0-9.]+)px$/);
  if (pxMatch) return Number(pxMatch[1]);
  const remMatch = trimmed.match(/^([0-9.]+)rem$/);
  if (remMatch) return Number(remMatch[1]) * 16;
  return null;
}

function extractCssBlockFontSize(css, selectorPattern) {
  const regex = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`, 'm');
  const match = css.match(regex);
  if (!match) return null;
  const fsMatch = match[1].match(/font-size\s*:\s*([^;]+);/);
  return fsMatch ? parseCssFontSizePx(fsMatch[1]) : null;
}

test('T-002 AC-01: 所有輸入欄位與選單（含未來新增的 input/select/textarea）字級 >= 16px，且未禁止縮放', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  const viewportMatch = html.match(/<meta\s+name="viewport"\s+content="([^"]+)"/i);
  assert.ok(viewportMatch, '應存在 viewport meta 標籤');
  assert.doesNotMatch(viewportMatch[1], /maximum-scale/i, '不得使用 maximum-scale 禁止縮放');
  assert.doesNotMatch(viewportMatch[1], /user-scalable\s*=\s*no/i, '不得使用 user-scalable=no 禁止縮放');

  const css = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');

  // 通用規則涵蓋未來新增的 input、select、textarea
  const baseRuleMatch = css.match(/input\s*,\s*select\s*,\s*textarea\s*\{([^}]*)\}/m);
  assert.ok(baseRuleMatch, 'styles.css 應有通用的 input, select, textarea 字級規則');
  const baseFsMatch = baseRuleMatch[1].match(/font-size\s*:\s*([^;]+);/);
  assert.ok(baseFsMatch, '通用 input, select, textarea 規則應指定 font-size');
  const basePx = parseCssFontSizePx(baseFsMatch[1]);
  assert.ok(basePx !== null && basePx >= 16, `通用 input/select/textarea 字級應 >= 16px，實際為 ${baseFsMatch[1]}`);

  // 既有三個欄位樣式也必須 >= 16px
  for (const [label, pattern] of [
    ['.text-input', '\\.text-input'],
    ['.select-input', '\\.select-input'],
    ['.interval-item input', '\\.interval-item\\s+input'],
  ]) {
    const px = extractCssBlockFontSize(css, pattern);
    assert.ok(px !== null && px >= 16, `${label} 字級應 >= 16px，實際為 ${px}px`);
  }
});

test('T-002 AC-03: 沒有權杖時開啟，頂部顯示「單字複習」、進度條 0%、aria-valuenow="0"', async () => {
  const app = await mountApp({ token: '', mode: 'github' });
  try {
    assert.equal(app.getActiveView(), 'setup-view');
    assert.equal(app.elements.get('remaining-badge').textContent, '單字複習');
    assert.equal(app.elements.get('progress-fill').style.width, '0%');
    assert.equal(app.elements.get('progress-track').getAttribute('aria-valuenow'), '0');
  } finally {
    app.cleanup();
  }
});

test('T-002 AC-04: 已連線且今日已完成 → 設定 → 清除本機權杖，頂部切回「單字複習」且進度條 0%', async () => {
  const futureWords = [
    {
      id: 'w100',
      word: 'resilient',
      pos: ['adj.'],
      meaning: '有韌性的',
      example: '',
      similar: '',
      note: '',
      detail: '',
      images: [],
      level: 4,
      due: '2027-01-20',
      lastReviewed: '2027-01-09',
      legacyErrorDate: null,
      createdAt: null,
      updatedAt: '2027-01-09T00:00:00Z',
      notionId: null,
    },
  ];
  const app = await mountApp({
    token: 'mock-valid-token',
    mode: 'github',
    fetchImpl: createMockFetch({ words: futureWords }),
  });
  try {
    // 清除權杖前應為今日已完成、進度 100%
    assert.equal(app.getActiveView(), 'done-view');
    assert.equal(app.elements.get('remaining-badge').textContent, '今日已完成');
    assert.equal(app.elements.get('progress-fill').style.width, '100%');
    assert.equal(app.elements.get('progress-track').getAttribute('aria-valuenow'), '100');

    // 開啟設定並清除本機權杖
    await app.elements.get('settings-open-btn').click();
    await app.elements.get('settings-clear-token-btn').click();

    assert.equal(app.getActiveView(), 'setup-view');
    assert.equal(app.elements.get('remaining-badge').textContent, '單字複習');
    assert.equal(app.elements.get('progress-fill').style.width, '0%');
    assert.equal(app.elements.get('progress-track').getAttribute('aria-valuenow'), '0');
  } finally {
    app.cleanup();
  }
});

test('T-002 AC-05: 有權杖、沒有快取、GitHub 讀取失敗時開啟，頂部「單字複習」、進度條 0% 並顯示錯誤原因', async () => {
  const app = await mountApp({
    token: 'mock-expired-token',
    mode: 'github',
    fetchImpl: createMockFetch({ failWithStatus: 401 }),
  });
  try {
    assert.equal(app.getActiveView(), 'setup-view');
    assert.equal(app.elements.get('remaining-badge').textContent, '單字複習');
    assert.equal(app.elements.get('progress-fill').style.width, '0%');
    assert.equal(app.elements.get('progress-track').getAttribute('aria-valuenow'), '0');
    assert.equal(app.elements.get('setup-error').classList.contains('hidden'), false);
    assert.ok(app.elements.get('setup-error').textContent.length > 0, '應顯示錯誤原因');
  } finally {
    app.cleanup();
  }
});

test('T-002 AC-06: 已連線且沒有到期單字，仍顯示「今日已完成」、進度條 100%', async () => {
  const app = await mountApp({
    token: 'mock-valid-token',
    mode: 'github',
    fetchImpl: createMockFetch({ words: [] }),
  });
  try {
    assert.equal(app.getActiveView(), 'done-view');
    assert.equal(app.elements.get('remaining-badge').textContent, '今日已完成');
    assert.equal(app.elements.get('progress-fill').style.width, '100%');
    assert.equal(app.elements.get('progress-track').getAttribute('aria-valuenow'), '100');
  } finally {
    app.cleanup();
  }
});
