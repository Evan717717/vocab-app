import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { utf8ToBase64 } from '../js/github.js';
import { clearWordLookupCaches } from '../js/word-lookup.js';
import {
  computeSentenceLineHash,
  createSentenceNotesManager,
} from '../js/sentence-notes.js';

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
    if (val === '') {
      // 模擬真實瀏覽器：移除包含目前焦點的節點時，activeElement 掉回 body
      if (this._doc && this._containsNode(this._doc.activeElement)) {
        this._doc.activeElement = this._doc.body;
      }
      this.children = [];
    }
  }
  _containsNode(target) {
    if (!target) return false;
    for (const c of this.children) {
      if (c === target || c._containsNode(target)) return true;
    }
    return false;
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
    const ev = {
      type: 'click',
      target: this,
      preventDefault() {},
      stopPropagation() { stopped = true; },
    };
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

function createFakeIndexedDB(initialShards = {}) {
  const dbStore = new Map(Object.entries(initialShards));
  return {
    open() {
      const req = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore() {},
          close() {},
          transaction() {
            const tx = { oncomplete: null, onerror: null, onabort: null };
            const store = {
              get(key) {
                const gReq = { result: null, onsuccess: null };
                queueMicrotask(() => {
                  gReq.result = dbStore.has(key) ? dbStore.get(key) : undefined;
                  gReq.onsuccess?.();
                  tx.oncomplete?.();
                });
                return gReq;
              },
              put(rec) {
                dbStore.set(rec.prefix, rec);
                queueMicrotask(() => tx.oncomplete?.());
              },
              clear() {
                dbStore.clear();
                queueMicrotask(() => tx.oncomplete?.());
              },
            };
            tx.objectStore = () => store;
            return tx;
          },
        };
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function collectText(node) {
  if (!node) return '';
  let out = node.textContent || '';
  for (const c of node.children || []) {
    out += (out ? '\n' : '') + collectText(c);
  }
  return out;
}

function makeWord(overrides = {}) {
  return {
    id: overrides.id || 'w1',
    word: overrides.word || 'subsidy',
    pos: overrides.pos || ['n.'],
    meaning: overrides.meaning || '補助金',
    example: overrides.example || '',
    similar: overrides.similar || '',
    note: overrides.note || '',
    detail: overrides.detail || '',
    level: overrides.level ?? 2,
    due: overrides.due !== undefined ? overrides.due : '2026-12-20',
    lastReviewed: overrides.lastReviewed ?? null,
    updatedAt: overrides.updatedAt || '2026-12-20T00:00:00.000Z',
  };
}

function makeGitHubGetResponse(words, sha = 'sha-1') {
  return {
    ok: true,
    status: 200,
    async json() {
      return { sha, encoding: 'base64', content: utf8ToBase64(JSON.stringify(words)) };
    },
  };
}

function makeGitHubPutResponse(newSha = 'sha-2') {
  return {
    ok: true,
    status: 200,
    async json() { return { content: { sha: newSha } }; },
  };
}

function createDiskDictFetch(extraHandler = null) {
  return async (url, opts) => {
    const urlStr = String(url);
    if (extraHandler) {
      const handled = await extraHandler(urlStr, opts);
      if (handled !== undefined) return handled;
    }
    if (urlStr.startsWith('./dict/')) {
      const rel = urlStr.replace(/^\.\//, '');
      const fullPath = path.join(repoRoot, rel);
      if (!fs.existsSync(fullPath)) return { ok: false, status: 404, async json() { return {}; } };
      return { ok: true, status: 200, async json() { return JSON.parse(fs.readFileSync(fullPath, 'utf8')); } };
    }
    if (urlStr.startsWith('./samples/words.sample.json')) {
      return { ok: true, status: 200, async json() { return JSON.parse(fs.readFileSync(path.join(repoRoot, 'samples/words.sample.json'), 'utf8')); } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };
}

async function flushMicrotasks(rounds = 15) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function createAppHarness({
  initialStorage = {},
  fetchImpl,
  fakeIdb = null,
} = {}) {
  clearWordLookupCaches();
  const storage = new FakeStorage();
  for (const [k, v] of Object.entries(initialStorage)) {
    storage.setItem(k, v);
  }

  const docObj = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    body: null,
    activeElement: null,
  };
  docObj.body = new FakeElement('body', '', docObj);
  docObj.activeElement = docObj.body;

  const elements = new Map();
  const makeEl = (id, tag = 'div') => {
    const e = new FakeElement(tag, id, docObj);
    elements.set(id, e);
    return e;
  };

  const allIds = [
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
    'back-meaning', 'back-example-section', 'back-example', 'back-example-translation',
    'back-translate-example-btn', 'back-speak-example-btn',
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
  for (const id of allIds) {
    const tag = id.endsWith('-btn') || id.endsWith('-toggle') ? 'button'
      : id.endsWith('-input') ? 'input'
      : id.endsWith('-form') ? 'form'
      : 'div';
    makeEl(id, tag);
  }

  for (const hiddenId of [
    'setup-view', 'loading-view', 'review-view', 'done-view', 'search-view', 'word-form-view',
    'settings-modal', 'word-lookup-panel', 'demo-banner', 'toast', 'card-back',
    'word-form-discard-banner', 'word-form-reset-banner', 'word-form-more-fields',
  ]) {
    elements.get(hiddenId).classList.add('hidden');
  }

  const backScroll = new FakeElement('div', '', docObj);
  backScroll.className = 'back-scroll';
  elements.get('flashcard').appendChild(elements.get('card-front'));
  elements.get('flashcard').appendChild(elements.get('card-back'));
  elements.get('card-back').appendChild(backScroll);
  backScroll.appendChild(elements.get('back-example-section'));
  elements.get('back-example-section').appendChild(elements.get('back-example'));
  elements.get('back-example-section').appendChild(elements.get('back-example-translation'));
  elements.get('review-view').appendChild(elements.get('flashcard'));
  elements.get('review-view').appendChild(elements.get('word-lookup-panel'));
  elements.get('word-lookup-panel').classList.add('lookup-panel');
  elements.get('word-lookup-panel').appendChild(elements.get('lookup-panel-title'));
  elements.get('word-lookup-panel').appendChild(elements.get('lookup-select-phrase-btn'));
  elements.get('word-lookup-panel').appendChild(elements.get('lookup-close-btn'));
  elements.get('word-lookup-panel').appendChild(elements.get('lookup-panel-body'));
  elements.get('back-example').classList.add('example-text');

  docObj.getElementById = (id) => elements.get(id) || null;
  docObj.createElement = (tag) => new FakeElement(tag, '', docObj);
  docObj.createDocumentFragment = () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } });
  docObj.addEventListener = () => {};

  globalThis.localStorage = storage;
  globalThis.fetch = fetchImpl || createDiskDictFetch();
  globalThis.document = docObj;
  if (fakeIdb) {
    globalThis.indexedDB = fakeIdb;
  } else {
    delete globalThis.indexedDB;
  }
  globalThis.window = {
    addEventListener: () => {},
    getSelection: () => ({ toString: () => '' }),
    matchMedia: () => ({ matches: false }),
    speechSynthesis: { speak(u) { u.onstart?.(); }, cancel() {}, getVoices: () => [] },
  };
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.lang = 'en-US'; this.rate = 1; }
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  globalThis.location = { protocol: 'https:' };

  importSeq += 1;
  await import(`../js/app.js?t011fix=${importSeq}`);
  await flushMicrotasks(15);

  return {
    el: (id) => elements.get(id),
    doc: docObj,
    backScroll,
    storage,
  };
}

// =========================================================================
// PR #20 必修 #1: 加入單字卡後（取消與儲存）回到原卡，保留拆句子、文法、整句翻譯與捲動位置
// =========================================================================
test('PR #20 必修 #1: 從段落面板加入單字卡，取消與儲存後皆保留拆句子、文法、整句翻譯與捲動位置', async () => {
  const app = await createAppHarness({
    initialStorage: {
      vocab_app_v1_meta: JSON.stringify({ mode: 'demo' }),
    },
  });

  // 翻到第一張範例卡背面（The farm gets a government subsidy.）
  await app.el('flashcard').click();
  await app.el('back-example').querySelector('.example-split-btn').click();
  await app.el('back-example').querySelector('.example-grammar-btn').click();
  await app.el('back-example').querySelector('.example-line-translate-btn').click();
  app.backScroll.scrollTop = 59;

  // 點第 3 段 -> 按「加入單字卡」-> 按「取消」
  const chunks = app.el('back-example').querySelectorAll('.example-chunk-btn');
  await chunks[2].click();
  await app.el('lookup-panel-body').querySelector('.lookup-add-btn').click();
  await app.el('word-form-cancel-btn').click();

  // 取消後：拆句子、文法、整句翻譯與捲動位置必須全部保留
  assert.equal(app.el('back-example').querySelectorAll('.example-chunk-btn').length, 3, '取消後應維持拆句子狀態');
  assert.equal(app.el('back-example').querySelector('.example-split-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(app.el('back-example').querySelector('.example-grammar-box').classList.contains('hidden'), false, '取消後應維持文法展開');
  assert.equal(app.el('back-example').querySelector('.example-line-translation').classList.contains('hidden'), false, '取消後應維持整句翻譯展開');
  assert.equal(app.backScroll.scrollTop, 59, '取消後應維持原本捲動位置');

  // 再點第 3 段 -> 按「加入單字卡」-> 按「儲存」
  await app.el('back-example').querySelectorAll('.example-chunk-btn')[2].click();
  await app.el('lookup-panel-body').querySelector('.lookup-add-btn').click();
  await app.el('word-form').dispatchEvent('submit');
  await flushMicrotasks(12);

  // 儲存後：拆句子、文法、整句翻譯與捲動位置也必須全部保留
  assert.equal(app.el('back-example').querySelectorAll('.example-chunk-btn').length, 3, '儲存後應維持拆句子狀態');
  assert.equal(app.el('back-example').querySelector('.example-grammar-box').classList.contains('hidden'), false, '儲存後應維持文法展開');
  assert.equal(app.el('back-example').querySelector('.example-line-translation').classList.contains('hidden'), false, '儲存後應維持整句翻譯展開');
  assert.equal(app.backScroll.scrollTop, 59, '儲存後應維持原本捲動位置');
});

// =========================================================================
// PR #20 必修 #2: 說明更新後（3 段改 2 段＋新 sha），重畫這一句、關舊面板並更新文法與整句翻譯
// =========================================================================
test('PR #20 必修 #2: 說明更新後（3 段改 2 段）重畫句子、關閉舊面板並更新已展開的文法與整句翻譯', async () => {
  const line = 'She turned down the generous offer.';
  const hash = computeSentenceLineHash(line);
  const prefix = hash.slice(0, 2);
  const words = [makeWord({ id: 'w1', word: 'offer', example: line, due: '2026-12-20' })];

  let version = 1;
  const fetchImpl = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('/contents/words.json')) {
      return makeGitHubGetResponse(words);
    }
    if (urlStr.endsWith('/contents/notes')) {
      return {
        ok: true,
        status: 200,
        async json() { return [{ name: `${prefix}.json`, sha: version === 1 ? 'sha-v1' : 'sha-v2' }]; },
      };
    }
    if (urlStr.endsWith(`/contents/notes/${prefix}.json`)) {
      const item = version === 1
        ? {
          en: line,
          phrases: [],
          chunks: [
            { en: 'She', zh: '她', type: 'grammar', why: '主詞' },
            { en: 'turned down', zh: '拒絕了', type: 'phrase', why: '片語' },
            { en: 'the generous offer.', zh: '這份優渥的提議。', type: 'grammar', why: '受詞' },
          ],
          grammar: ['舊版文法說明'],
          zh: '舊版整句翻譯。',
        }
        : {
          en: line,
          phrases: [],
          chunks: [
            { en: 'She turned down', zh: '她拒絕了', type: 'phrase', why: '新版第一段' },
            { en: 'the generous offer.', zh: '這份優渥提議。', type: 'grammar', why: '新版第二段' },
          ],
          grammar: ['新版文法說明'],
          zh: '新版整句翻譯。',
        };
      return { ok: true, status: 200, async json() { return { v: 1, items: { [hash]: item } }; } };
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'fake-token-fix2' },
    fetchImpl,
  });

  await app.el('flashcard').click();
  await flushMicrotasks(15);

  // 拆句子（3 段）、開文法、開整句翻譯、點第 2 段開啟面板
  await app.el('back-example').querySelector('.example-split-btn').click();
  await app.el('back-example').querySelector('.example-grammar-btn').click();
  await app.el('back-example').querySelector('.example-line-translate-btn').click();
  assert.equal(app.el('back-example').querySelectorAll('.example-chunk-btn').length, 3);
  await app.el('back-example').querySelectorAll('.example-chunk-btn')[1].click();
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), false);

  // 遠端改成 2 段＋新 sha，按同步
  version = 2;
  await app.el('sync-status-btn').click();
  await flushMicrotasks(20);

  // 驗證：舊面板應關閉、段落按鈕重畫為 2 段、已展開文法與整句翻譯換成新版
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), true, '說明更新後應關閉舊面板');
  const updatedChunks = app.el('back-example').querySelectorAll('.example-chunk-btn');
  assert.equal(updatedChunks.length, 2, '段落按鈕應重畫為新的 2 段');
  assert.equal(updatedChunks[1].textContent, 'the generous offer.');
  assert.match(collectText(app.el('back-example').querySelector('.example-grammar-box')), /新版文法說明/);
  assert.match(collectText(app.el('back-example').querySelector('.example-line-translation')), /新版整句翻譯/);

  // 再點新的第 2 段，面板內容與按鈕文字一致
  await updatedChunks[1].click();
  assert.equal(app.el('lookup-panel-title').textContent, 'the generous offer.');
  assert.match(collectText(app.el('lookup-panel-body')), /新版第二段/);
});

// =========================================================================
// PR #20 必修 #3: 網路很慢／永不回應時，本機已有的說明立刻顯示，不等請求逾時
// =========================================================================
test('PR #20 必修 #3: 網路卡住無回應時，本機已快取的說明應立刻出現不等逾時', async () => {
  const line = 'He called off the outdoor trip.';
  const hash = computeSentenceLineHash(line);
  const prefix = hash.slice(0, 2);
  const words = [makeWord({ id: 'w1', word: 'trip', example: line, due: '2026-12-20' })];

  const cachedShard = {
    prefix,
    sha: 'sha-cached',
    items: {
      [hash]: {
        en: line,
        phrases: [{ parts: ['called', 'off'], base: 'call off', zh: '取消' }],
        chunks: [
          { en: 'He called off', zh: '他取消了', type: 'phrase', why: '片語' },
          { en: 'the outdoor trip.', zh: '戶外旅行。', type: 'grammar', why: '受詞' },
        ],
        grammar: ['call off = 取消'],
        zh: '他取消了戶外旅行。',
      },
    },
  };

  // 模擬 notes/ 清單與分檔請求永不回應（超慢網路）
  const fetchImpl = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('/contents/words.json')) {
      return makeGitHubGetResponse(words);
    }
    if (urlStr.includes('/contents/notes')) {
      return new Promise(() => {}); // 永不回應
    }
    return undefined;
  });

  const startMs = Date.now();
  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'fake-token-fix3' },
    fetchImpl,
    fakeIdb: createFakeIndexedDB({ [prefix]: cachedShard }),
  });

  await app.el('flashcard').click();
  await flushMicrotasks(10);
  const elapsedMs = Date.now() - startMs;

  assert.ok(app.el('back-example').querySelector('.example-split-btn'), '本機已有說明應立刻顯示「拆句子」按鈕');
  assert.ok(elapsedMs < 2000, `不應等待網路逾時（實耗 ${elapsedMs}ms）`);
});

// =========================================================================
// PR #20 #4 & #6: 沒有說明的句子也用每行「整句翻譯」且只有 MyMemory 標機器翻譯；查單字後焦點留在面板內
// =========================================================================
test('PR #20 #4 & #6: 無說明行也顯示每行整句翻譯、寫好的中文不標機器翻譯、段落面板查單字焦點留在面板內', async () => {
  const line = 'Simple plain sentence without notes.';
  const words = [makeWord({ id: 'w1', word: 'plain', example: line, due: '2026-12-20' })];

  const fetchImpl = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('/contents/words.json')) {
      return makeGitHubGetResponse(words);
    }
    if (urlStr.includes('/contents/notes')) {
      return { ok: false, status: 404, async json() { return {}; } };
    }
    if (urlStr.includes('api.mymemory.translated.net')) {
      return {
        ok: true,
        status: 200,
        async json() { return { responseStatus: 200, responseData: { translatedText: '沒有說明的普通句子。' } }; },
      };
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'fake-token-fix46' },
    fetchImpl,
  });

  await app.el('flashcard').click();
  await flushMicrotasks(12);

  // #4: 沒有說明的句子也應顯示每行「整句翻譯」，且 MyMemory 結果才標「機器翻譯」
  const trBtn = app.el('back-example').querySelector('.example-line-translate-btn');
  assert.ok(trBtn, '沒有說明的句子也應有每行「整句翻譯」按鈕');
  await trBtn.click();
  await flushMicrotasks(12);
  const trText = collectText(app.el('back-example').querySelector('.example-line-translation'));
  assert.match(trText, /機器翻譯/);
  assert.match(trText, /沒有說明的普通句子/);

  // #4: 檢查 index.html 標題旁舊「翻譯」按鈕已隱藏避免重複入口
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  assert.match(html, /id="back-translate-example-btn"[^>]*class="[^"]*\bhidden\b/);

  // #6: 範例模式段落面板點「查單字」後，焦點不可掉到 body，必須留在面板內
  const demoApp = await createAppHarness({
    initialStorage: { vocab_app_v1_meta: JSON.stringify({ mode: 'demo' }) },
  });
  await demoApp.el('flashcard').click();
  await demoApp.el('back-example').querySelector('.example-split-btn').click();
  await demoApp.el('back-example').querySelectorAll('.example-chunk-btn')[2].click();

  const wordLookupBtn = demoApp.el('lookup-panel-body').querySelector('.lookup-chunk-word-btn');
  assert.ok(wordLookupBtn);
  wordLookupBtn.focus();
  await wordLookupBtn.click();
  await flushMicrotasks(15);

  assert.notEqual(demoApp.doc.activeElement, demoApp.doc.body, '焦點不可掉到頁面最外層 body');
  assert.ok(
    demoApp.doc.activeElement === demoApp.el('word-lookup-panel')
      || demoApp.doc.activeElement.closest('#word-lookup-panel') === demoApp.el('word-lookup-panel'),
    '焦點應留在查詢面板內',
  );
});
