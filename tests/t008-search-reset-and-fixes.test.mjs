import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SEARCH_BATCH_SIZE,
  buildSearchIndex,
  formatMeaningPreview,
  normalizeSearchText,
  searchWords,
} from '../js/search.js';
import { resetWordForReview } from '../js/word-form.js';
import {
  AUDIO_PENDING_CLEAR_BEFORE_KEY,
  AUDIO_PENDING_CLEAR_KEY,
  createIndexedDBAudioStore,
} from '../js/audio.js';
import { utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sampleWordsRaw = fs.readFileSync(path.resolve(repoRoot, 'samples/words.sample.json'), 'utf8');

let importSeq = 0;

function createGate() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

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

class FakeStyle {
  setProperty(name, value) {
    this[name] = String(value);
  }
  getPropertyValue(name) {
    return this[name] || '';
  }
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
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
  }
  get innerHTML() {
    return this._innerHTML;
  }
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
    for (const fn of list) {
      await fn(ev);
    }
    return ev;
  }
  click() {
    return this.dispatchEvent('click');
  }
  closest(selector) {
    const parts = selector.split(',').map((s) => s.trim());
    let cur = this;
    while (cur) {
      for (const p of parts) {
        if (p.startsWith('.') && cur.classList?.contains(p.slice(1))) return cur;
        if (!p.startsWith('.') && cur.tagName === p.toUpperCase()) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }
  focus() {}
  scrollIntoView() {}
}

class FakeStorage {
  constructor() {
    this._map = new Map();
    this.failKeys = new Set();
  }
  getItem(k) {
    return this._map.has(k) ? this._map.get(k) : null;
  }
  setItem(k, v) {
    if (this.failKeys.has(k) || this.failKeys.has('*')) {
      throw new Error('QuotaExceededError');
    }
    this._map.set(String(k), String(v));
  }
  removeItem(k) {
    this._map.delete(String(k));
  }
  clear() {
    this._map.clear();
  }
  entries() {
    return Array.from(this._map.entries());
  }
}

function makeWord(overrides = {}) {
  return {
    id: overrides.id || 'w1',
    word: overrides.word || 'subsidy',
    pos: overrides.pos || ['n.'],
    meaning: overrides.meaning ?? '補貼；津貼',
    example: overrides.example ?? 'The farm gets a government subsidy.',
    similar: overrides.similar ?? '',
    note: overrides.note ?? '',
    detail: overrides.detail ?? '',
    images: overrides.images ?? [],
    level: overrides.level ?? 3,
    due: overrides.due !== undefined ? overrides.due : '2026-12-20',
    lastReviewed: overrides.lastReviewed !== undefined ? overrides.lastReviewed : null,
    legacyErrorDate: overrides.legacyErrorDate ?? null,
    createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-20T00:00:00.000Z',
    notionId: overrides.notionId ?? null,
  };
}

function makeGitHubGetResponse(words, sha = 'sha-1') {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        sha,
        encoding: 'base64',
        content: utf8ToBase64(JSON.stringify(words)),
      };
    },
  };
}

function makeGitHubPutResponse(sha = 'sha-2') {
  return {
    ok: true,
    status: 200,
    async json() {
      return { content: { sha } };
    },
  };
}

async function bootApp({
  token = 'fake_test_token',
  initialWords = [],
  fetchImpl = null,
  online = true,
  preSeedStorage = null,
  nowDate = null,
} = {}) {
  const storage = new FakeStorage();
  if (token) storage.setItem('vocab_app_v1_token', token);
  if (typeof preSeedStorage === 'function') preSeedStorage(storage);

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
    'back-sense-reveal-btn', 'back-meaning', 'back-example-section', 'back-example', 'back-example-translation',
    'back-translate-example-btn', 'back-speak-example-btn',
    'back-similar-section', 'back-similar',
    'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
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
  for (const id of ids) {
    const tag = id.includes('input') ? 'input' : id.includes('btn') ? 'button' : 'div';
    const node = new FakeElement(tag, id);
    if (
      id.endsWith('-view')
      || [
        'demo-banner', 'bottom-nav', 'progress-segments', 'done-streak',
        'settings-modal', 'toast', 'setup-error', 'undo-btn', 'done-undo-btn',
        'word-form-discard-banner', 'word-form-reset-section', 'word-form-reset-banner',
        'word-form-error', 'word-form-more-fields', 'word-form-detail-group',
        'word-form-cancel-btn', 'search-status', 'search-empty-state', 'search-load-more-btn',
        'settings-demo-confirm-banner',
      ].includes(id)
    ) {
      node.classList.add('hidden');
    }
    elements.set(id, node);
  }

  // 建立正面與背面的捲動容器供 #19 測試
  const frontCenter = new FakeElement('div');
  frontCenter.className = 'front-center';
  elements.get('card-front').appendChild(frontCenter);
  const backScroll = new FakeElement('div');
  backScroll.className = 'back-scroll';
  elements.get('card-back').appendChild(backScroll);

  const docListeners = new Map();
  const winListeners = new Map();

  const remoteState = {
    words: initialWords.map((w) => ({ ...w })),
    sha: 'sha-1',
    puts: [],
    gets: 0,
    fetchLog: [],
  };

  const defaultFetch = async (url, init = {}) => {
    const urlStr = String(url);
    const method = (init.method || 'GET').toUpperCase();
    remoteState.fetchLog.push({ url: urlStr, method });

    if (urlStr.includes('samples/words.sample.json')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return JSON.parse(sampleWordsRaw);
        },
      };
    }

    if (urlStr.includes('/contents/words.json')) {
      if (method === 'GET') {
        remoteState.gets += 1;
        return makeGitHubGetResponse(remoteState.words, remoteState.sha);
      }
      if (method === 'PUT') {
        const body = JSON.parse(init.body);
        const decoded = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
        remoteState.puts.push(decoded);
        remoteState.words = decoded;
        remoteState.sha = `sha-${remoteState.puts.length + 1}`;
        return makeGitHubPutResponse(remoteState.sha);
      }
    }

    return { ok: false, status: 404, async json() { return {}; } };
  };

  const prevGlobals = {
    localStorage: globalThis.localStorage,
    document: globalThis.document,
    window: globalThis.window,
    navigator: globalThis.navigator,
    location: globalThis.location,
    fetch: globalThis.fetch,
    Date: globalThis.Date,
  };

  let fakeNowMs = nowDate ? Date.parse(`${nowDate}T10:00:00.000Z`) : null;
  const RealDate = Date;
  if (fakeNowMs !== null) {
    class FakeDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) {
          super(fakeNowMs);
        } else {
          super(...args);
        }
      }
      static now() {
        return fakeNowMs;
      }
    }
    globalThis.Date = FakeDate;
  }

  let isOnline = online;
  const documentElement = new FakeElement('html');

  globalThis.localStorage = storage;
  globalThis.document = {
    documentElement,
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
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
    matchMedia: () => ({ matches: false }),
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return isOnline;
      },
    },
  });
  globalThis.location = { protocol: 'https:' };
  globalThis.fetch = fetchImpl || defaultFetch;

  // 預設關閉動畫讓測試同步推進
  storage.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-GB',
    rate: 1,
    sound: false,
    animations: false,
  }));

  importSeq += 1;
  await import(`../js/app.js?t008=${importSeq}`);
  await new Promise((r) => setTimeout(r, 25));

  return {
    el: (id) => elements.get(id),
    frontCenter,
    backScroll,
    storage,
    remoteState,
    setOnline(v) {
      isOnline = Boolean(v);
    },
    setFakeDate(dateStr) {
      fakeNowMs = Date.parse(`${dateStr}T10:00:00.000Z`);
    },
    advanceMs(ms) {
      if (fakeNowMs !== null) fakeNowMs += ms;
    },
    async triggerVisibilityVisible() {
      globalThis.document.visibilityState = 'visible';
      for (const fn of docListeners.get('visibilitychange') || []) {
        await fn();
      }
      await new Promise((r) => setTimeout(r, 25));
    },
    async triggerOnline() {
      isOnline = true;
      for (const fn of winListeners.get('online') || []) {
        await fn();
      }
      await new Promise((r) => setTimeout(r, 25));
    },
    restore() {
      globalThis.localStorage = prevGlobals.localStorage;
      globalThis.document = prevGlobals.document;
      globalThis.window = prevGlobals.window;
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevGlobals.navigator });
      globalThis.location = prevGlobals.location;
      globalThis.fetch = prevGlobals.fetch;
      globalThis.Date = prevGlobals.Date;
    },
  };
}

// ---------- AC-01: 搜尋正規化、排序與 SPEC A4 ----------

test('T-008 AC-01: 搜尋正規化（大小寫、全形、彎引號、空白、中文）與五層排序、SPEC A4', () => {
  assert.equal(normalizeSearchText('  Ｄｏｎ’ｔ   ＧＩＶＥ   ＵＰ  '), "don't give up");
  assert.equal(normalizeSearchText('“ＳＵＢＳ”'), '"subs"');
  assert.equal(formatMeaningPreview('第一行\n  第二行  '), '第一行 第二行');

  const corpus = [
    makeWord({ id: 'w-mean', word: 'grant', meaning: '政府提供的 subsidy 補助', level: 5 }),
    makeWord({ id: 'w-other', word: 'unsubsidized', meaning: '無補貼的', level: 4 }),
    makeWord({ id: 'w-phrase-long', word: 'pay substantial subsidy', meaning: '支付大筆補貼', level: 6 }),
    makeWord({ id: 'w-phrase-short', word: 'get subs now', meaning: '現在拿到', level: 2 }),
    makeWord({ id: 'w-prefix-b', word: 'subsidy', meaning: '補貼；津貼', level: 3 }),
    makeWord({ id: 'w-prefix-a', word: 'subside', meaning: '平息', level: 1, due: null }),
    makeWord({ id: 'w-exact', word: 'SUBS', meaning: '潛艇（縮寫）', level: 8 }),
    makeWord({ id: 'w-quote', word: "don't give up", meaning: '不要放棄', level: 1, due: null }),
  ];

  const index = buildSearchIndex(corpus);

  // SPEC A4 + 排序：完全相同 → 開頭相同（短在前，再字母）→ 片語裡某字開頭（短在前）→ 其他位置包含 → 僅解釋包含
  const res = searchWords(index, '  ＳＵＢＳ  ', { indexed: true });
  assert.deepEqual(
    res.map((w) => w.id),
    ['w-exact', 'w-prefix-a', 'w-prefix-b', 'w-phrase-short', 'w-phrase-long', 'w-other', 'w-mean'],
  );
  assert.ok(res.some((w) => w.word === 'subsidy'), 'SPEC A4: 搜尋 subs 應包含 subsidy');
  assert.ok(res.some((w) => w.level === 1 && w.due === null), '應包含等級 1 且無排程的字');

  // 彎引號與全形
  const quoteRes = searchWords(index, 'Ｄｏｎ’ｔ  give', { indexed: true });
  assert.deepEqual(quoteRes.map((w) => w.id), ['w-quote']);

  // 中文解釋
  const zhRes = searchWords(index, '補貼', { indexed: true });
  assert.deepEqual(zhRes.map((w) => w.id), ['w-prefix-b', 'w-other', 'w-phrase-long']);
});

// ---------- AC-03 & AC-04 & AC-12: IME 選字中不搜尋、XSS 純文字、無網路請求與不落地 ----------

test('T-008 AC-03 / AC-04 / AC-12: IME 選字期間不更新、純文字防 XSS、不發請求且搜尋文字不落地', async () => {
  const xssWord = '<img src=x onerror=alert(1)>';
  const xssMeaning = '<script>alert("xss")</script> 測試解釋';
  const app = await bootApp({
    initialWords: [
      makeWord({ id: 'w1', word: 'subsidy', meaning: '補貼；津貼', level: 3 }),
      makeWord({ id: 'w2', word: xssWord, meaning: xssMeaning, level: 9, due: '2027-06-01' }),
    ],
  });

  try {
    await app.el('nav-search-btn').click();
    assert.equal(app.el('search-view').classList.contains('hidden'), false);
    assert.equal(app.el('search-total-count').textContent, '共 2 個單字');
    assert.equal(app.el('search-results-list').children.length, 0, '沒輸入時不列出全部');

    const fetchCountBefore = app.remoteState.fetchLog.length;

    // AC-03: 中文輸入法選字期間不更新
    const input = app.el('search-input');
    await input.dispatchEvent('compositionstart');
    input.value = 'ㄅㄨˇ';
    await input.dispatchEvent('input', { isComposing: true });
    assert.equal(app.el('search-results-list').children.length, 0, '選字期間不可更新結果');
    assert.equal(app.el('search-intro').classList.contains('hidden'), false);

    // 選字完成才更新
    input.value = '補貼';
    await input.dispatchEvent('compositionend');
    assert.equal(app.el('search-results-list').children.length, 1);
    assert.equal(app.el('search-status').textContent, '共找到 1 筆');

    // AC-04: 單字與解釋含 HTML 標籤時以純文字顯示
    input.value = '<img';
    await input.dispatchEvent('input');
    assert.equal(app.el('search-results-list').children.length, 1);
    const row = app.el('search-results-list').children[0];
    const body = row.children[1];
    const wordEl = body.children[0].children[0];
    const meaningEl = body.children[1];
    assert.equal(wordEl.textContent, xssWord);
    assert.equal(wordEl.innerHTML, '');
    assert.equal(meaningEl.textContent, xssMeaning);
    assert.equal(meaningEl.innerHTML, '');

    // AC-12: 搜尋不發請求、搜尋文字不存到本機儲存
    input.value = 'unique_never_persisted_query_999';
    await input.dispatchEvent('input');
    assert.equal(app.remoteState.fetchLog.length, fetchCountBefore, '搜尋期間不應發出任何網路請求');
    const serializedStorage = JSON.stringify(app.storage.entries());
    assert.ok(!serializedStorage.includes('unique_never_persisted_query_999'), '搜尋文字不可寫入 localStorage');

    // 找不到時顯示「找不到」＋「新增這個字」，已有草稿時不可覆蓋
    input.value = 'newword';
    await input.dispatchEvent('input');
    assert.equal(app.el('search-empty-state').classList.contains('hidden'), false);
    assert.equal(app.el('search-empty-text').textContent, '找不到「newword」');

    // 沒有草稿時帶到新增頁
    await app.el('search-add-word-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'newword');

    // 留在草稿，回搜尋再點「新增這個字」不可蓋掉既有草稿
    app.el('word-form-word').value = 'existing-draft';
    await app.el('word-form-word').dispatchEvent('input');
    await app.el('nav-search-btn').click();
    input.value = 'anotherword';
    await input.dispatchEvent('input');
    await app.el('search-add-word-btn').click();
    assert.equal(app.el('search-view').classList.contains('hidden'), false, '已有草稿時應提示而不蓋掉');
    assert.match(app.el('toast').textContent, /草稿/);
    await app.el('nav-add-btn').click();
    assert.equal(app.el('word-form-word').value, 'existing-draft', '既有草稿不可被蓋掉');
  } finally {
    app.restore();
  }
});

// ---------- AC-05 & AC-06: 搜尋編輯、保留輸入與捲動、不改今日順序與翻面、各類單字只寫入一次 ----------

test('T-008 AC-05 / AC-06: 搜尋編輯保留搜尋與捲動、不改今日卡片順序與翻面、各類單字皆正確存入待同步', async () => {
  const words = [
    makeWord({ id: 'w-cur', word: 'alpha', meaning: '第一張', level: 2, due: '2026-12-20' }),
    makeWord({ id: 'w-due2', word: 'bravo', meaning: '今日第二張', level: 3, due: '2026-12-20' }),
    makeWord({ id: 'w-future', word: 'charlie', meaning: '未到期', level: 8, due: '2027-05-01' }),
    makeWord({ id: 'w-lv1', word: 'delta', meaning: '等級一', level: 1, due: null }),
  ];

  const app = await bootApp({
    initialWords: words,
    nowDate: '2026-12-23',
  });

  try {
    // 今日停在第一張 alpha（正面、未翻面）
    assert.equal(app.el('front-word').textContent, 'alpha');
    assert.equal(app.el('card-front').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), true);

    // 切到搜尋頁，搜尋「a」，捲動到 180px
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'a';
    await app.el('search-input').dispatchEvent('input');
    assert.equal(app.el('search-results-list').children.length, 4);
    app.el('search-results-scroll').scrollTop = 180;

    // 1. 編輯未到期 charlie → 儲存
    const putsBefore = app.remoteState.puts.length;
    const charlieRow = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w-future');
    await charlieRow.click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-reset-section').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-reset-btn').textContent, '重來');

    app.el('word-form-meaning').value = '未到期（已修改）';
    await app.el('word-form').dispatchEvent('submit');
    await new Promise((r) => setTimeout(r, 25));

    // 回到搜尋頁，保留搜尋文字與捲動位置，顯示新內容
    assert.equal(app.el('search-view').classList.contains('hidden'), false);
    assert.equal(app.el('search-input').value, 'a');
    assert.equal(app.el('search-results-scroll').scrollTop, 180);
    assert.equal(app.remoteState.puts.length, putsBefore + 1, '只寫入一次');
    const updatedCharlie = app.remoteState.words.find((w) => w.id === 'w-future');
    assert.equal(updatedCharlie.meaning, '未到期（已修改）');

    // 2. 編輯等級 1 delta（取消 + 有未存修改切頁放棄確認）
    app.advanceMs(500);
    const deltaRow = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w-lv1');
    await deltaRow.click();
    assert.equal(app.el('word-form-reset-btn').textContent, '開始複習');
    app.el('word-form-meaning').value = '暫改不存';
    await app.el('nav-today-btn').click();
    assert.equal(app.el('word-form-discard-banner').classList.contains('hidden'), false, '有未存修改切頁應彈放棄確認');
    await app.el('word-form-discard-confirm-btn').click();
    // 確認後到達「今日」，卡片順序與翻面不變
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('front-word').textContent, 'alpha');
    assert.equal(app.el('card-front').classList.contains('hidden'), false);

    // 3. 回搜尋頁（搜尋文字與捲動仍保留），編輯目前卡片 alpha 與今日第二張 bravo
    await app.el('nav-search-btn').click();
    assert.equal(app.el('search-input').value, 'a');
    assert.equal(app.el('search-results-scroll').scrollTop, 180);

    app.advanceMs(500);
    const alphaRow = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w-cur');
    await alphaRow.click();
    app.el('word-form-meaning').value = '第一張（搜尋修改）';
    await app.el('word-form').dispatchEvent('submit');
    await new Promise((r) => setTimeout(r, 25));

    // 回今日：順序與翻面不變（仍是正面 alpha），翻面點開後看到新解釋
    await app.el('nav-today-btn').click();
    assert.equal(app.el('front-word').textContent, 'alpha');
    assert.equal(app.el('card-front').classList.contains('hidden'), false, '翻面狀態不可被改變');
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '第一張（搜尋修改）');

    // 4. 卡片背面開啟編輯：不可顯示「重來」按鈕
    await app.el('back-edit-btn').click();
    assert.equal(app.el('word-form-reset-section').classList.contains('hidden'), true, '從卡片開啟編輯不可顯示重來');
    await app.el('word-form-cancel-btn').click();
  } finally {
    app.restore();
  }
});

// ---------- AC-07 & AC-08: 重來（等級 9 未到期、今日到期、等級 1、取消、未存修改阻擋、清除單字復原紀錄） ----------

test('T-008 AC-07 / AC-08: 重來規則、進度總數、不計連續天數、未存修改阻擋與復原紀錄清理', async () => {
  const words = [
    makeWord({ id: 'w-due1', word: 'apple', meaning: '蘋果', level: 5, due: '2026-12-23', lastReviewed: '2026-12-10' }),
    makeWord({ id: 'w-due2', word: 'apricot', meaning: '杏子', level: 4, due: '2026-12-23', lastReviewed: '2026-12-10' }),
    makeWord({ id: 'w-due3', word: 'avocado', meaning: '酪梨', level: 6, due: '2026-12-23', lastReviewed: '2026-12-10' }),
    makeWord({ id: 'w-lv9', word: 'alacrity', meaning: '敏捷', level: 9, due: '2027-08-01', lastReviewed: '2026-12-01' }),
    makeWord({ id: 'w-lv1', word: 'amity', meaning: '友好', level: 1, due: null, lastReviewed: null }),
  ];

  const app = await bootApp({
    initialWords: words,
    nowDate: '2026-12-23',
  });

  try {
    // 起始今日有 3 張到期（apricot Lv.4, apple Lv.5, avocado Lv.6）
    assert.equal(app.el('remaining-badge').textContent, '今日剩 3 張');

    // 先對等級 9 未到期 alacrity 測：有未存修改時不可重來；取消後不變；確定後 level=2, due=明天, lastReviewed 不變, 連續天數不增加
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'a';
    await app.el('search-input').dispatchEvent('input');

    const lv9Row = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w-lv9');
    await lv9Row.click();

    // 有未存修改時按重來 → 提示先儲存或取消
    app.el('word-form-meaning').value = '改過的解釋';
    await app.el('word-form-reset-btn').click();
    assert.equal(app.el('word-form-reset-banner').classList.contains('hidden'), true);
    assert.match(app.el('word-form-error').textContent, /儲存|取消/);
    // 還原欄位後按重來 → 原處確認
    app.el('word-form-meaning').value = '敏捷';
    await app.el('word-form-reset-btn').click();
    assert.equal(app.el('word-form-reset-banner').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-reset-text').textContent, '等級 9 會變回等級 2，明天開始複習。');

    // 先按取消 → 完全不變
    await app.el('word-form-reset-cancel-btn').click();
    assert.equal(app.el('word-form-reset-banner').classList.contains('hidden'), true);
    assert.equal(app.remoteState.words.find((w) => w.id === 'w-lv9').level, 9);

    // 再按確定重來
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 25));

    const resetLv9 = app.remoteState.words.find((w) => w.id === 'w-lv9');
    assert.equal(resetLv9.level, 2);
    assert.equal(resetLv9.due, '2026-12-24');
    assert.equal(resetLv9.lastReviewed, '2026-12-01', 'lastReviewed 不可改變');
    assert.equal(resetLv9.meaning, '敏捷', '內容不可改變');
    assert.equal(app.el('streak-badge').classList.contains('hidden'), true, '重來不可增加連續天數');

    // 對等級 1 amity 按「開始複習」
    app.advanceMs(500);
    const lv1Row = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w-lv1');
    await lv1Row.click();
    assert.equal(app.el('word-form-reset-btn').textContent, '開始複習');
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 25));
    const resetLv1 = app.remoteState.words.find((w) => w.id === 'w-lv1');
    assert.equal(resetLv1.level, 2);
    assert.equal(resetLv1.due, '2026-12-24');
    assert.equal(resetLv1.lastReviewed, null);

    // 對今日到期 avocado 按重來 → 移出今日清單，剩餘 3 → 2 張
    app.advanceMs(500);
    const due3Row = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w-due3');
    await due3Row.click();
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');

    // AC-08: 回今日複習 apricot（升 Lv.5）再複習 apple（升 Lv.6），再從搜尋重來 apple（回 Lv.2），回今日按復原只復原 apricot，不把 apple 改回 Lv.5
    await app.el('nav-today-btn').click();
    app.advanceMs(500);
    assert.equal(app.el('front-word').textContent, 'apricot');
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'apple');
    await app.el('remember-btn').click();
    assert.equal(app.el('done-view').classList.contains('hidden'), false);

    await app.el('nav-search-btn').click();
    const appleRow = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w-due1');
    await appleRow.click();
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 25));

    // 回今日按復原 → 應復原 apricot，apple 維持 Lv.2
    await app.el('nav-today-btn').click();
    assert.equal(app.el('done-undo-btn').classList.contains('hidden'), false);
    await app.el('done-undo-btn').click();
    assert.equal(app.el('front-word').textContent, 'apricot', '其他字的復原仍正常');
    const finalApple = app.remoteState.words.find((w) => w.id === 'w-due1');
    assert.equal(finalApple.level, 2, '已重來的字不可被復原改回舊等級');
  } finally {
    app.restore();
  }
});

// ---------- AC-09: 本機存不進去；離線保留待同步、恢復後寫入 ----------

test('T-008 AC-09: 重來時本機存不進去顯示錯誤不改等級；離線編輯／重來恢復後寫入', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'sturdy', meaning: '堅固的', level: 8, due: '2027-06-01' }),
  ];

  const app = await bootApp({
    initialWords: words,
    nowDate: '2026-12-23',
  });

  try {
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'sturdy';
    await app.el('search-input').dispatchEvent('input');
    await app.el('search-results-list').children[0].click();

    // 模擬本機存不進去
    app.storage.failKeys.add('vocab_app_v1_pending');
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();
    assert.match(app.el('word-form-error').textContent, /本機儲存/);
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.remoteState.words[0].level, 8, '存不進去不可改等級');

    // 恢復儲存並改為離線狀態 → 重來應寫進待同步，恢復連線後自動同步
    app.storage.failKeys.clear();
    app.setOnline(false);
    const putsBefore = app.remoteState.puts.length;
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(app.remoteState.puts.length, putsBefore, '離線不可寫入 GitHub');
    assert.match(app.el('sync-status-text').textContent, /待同步 1/);

    await app.triggerOnline();
    assert.equal(app.remoteState.puts.length, putsBefore + 1, '恢復連線後應自動寫入');
    assert.equal(app.remoteState.words[0].level, 2);
    assert.equal(app.remoteState.words[0].due, '2026-12-24');
  } finally {
    app.restore();
  }
});

// ---------- AC-10 & AC-11: 停在搜尋頁收到同步與跨日不跳頁不清輸入；範例模式與真實單字庫互切隔離 ----------

test('T-008 AC-10 / AC-11: 停在搜尋頁同步與跨日不跳頁不清輸入；範例模式與單字庫互切不污染', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'pebble', meaning: '鵝卵石', level: 3, due: '2026-12-24' }),
  ];

  const app = await bootApp({
    initialWords: words,
    nowDate: '2026-12-23',
  });

  try {
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'peb';
    await app.el('search-input').dispatchEvent('input');
    assert.equal(app.el('search-results-list').children.length, 1);

    // 遠端新增一筆 pebble-like 單字，在搜尋頁手動同步 → 不跳頁、不清輸入、結果更新
    app.remoteState.words.push(
      makeWord({ id: 'w2', word: 'pebbled', meaning: '鋪滿卵石的', level: 4, due: '2026-12-24' }),
    );
    await app.el('sync-status-btn').click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(app.el('search-view').classList.contains('hidden'), false, '同步後不可跳離搜尋頁');
    assert.equal(app.el('search-input').value, 'peb', '不可清掉輸入');
    assert.equal(app.el('search-results-list').children.length, 2, '搜尋結果應即時更新');

    // 跨日到 2026-12-24（pebble 與 pebbled 到期）→ 停在搜尋頁不跳頁、不清輸入，回今日看到 2 張
    app.setFakeDate('2026-12-24');
    await app.triggerVisibilityVisible();
    assert.equal(app.el('search-view').classList.contains('hidden'), false, '跨日不可跳離搜尋頁');
    assert.equal(app.el('search-input').value, 'peb');

    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');

    // AC-11: 切到範例模式 → 清空搜尋文字，搜尋範例資料，修改範例不送 GitHub
    const putsBeforeDemo = app.remoteState.puts.length;
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 30));

    await app.el('nav-search-btn').click();
    assert.equal(app.el('search-input').value, '', '切換範例模式應清空搜尋文字');
    app.el('search-input').value = 'subs';
    await app.el('search-input').dispatchEvent('input');
    assert.equal(app.el('search-results-list').children.length, 1);
    await app.el('search-results-list').children[0].click();
    app.el('word-form-meaning').value = '範例修改';
    await app.el('word-form').dispatchEvent('submit');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(app.remoteState.puts.length, putsBeforeDemo, '範例修改不可送到 GitHub');

    // 切回自己的單字庫 → 不受範例污染
    await app.el('demo-exit-btn').click();
    await new Promise((r) => setTimeout(r, 30));
    await app.el('nav-search-btn').click();
    assert.equal(app.el('search-input').value, '');
    app.el('search-input').value = 'peb';
    await app.el('search-input').dispatchEvent('input');
    assert.equal(app.el('search-results-list').children.length, 2);
  } finally {
    app.restore();
  }
});

// ---------- AC-13: 順手修正 #19～#26 逐項驗證 ----------

test('T-008 AC-13 (#19 & #20): 換卡與復原歸零捲動（同卡翻面不重設）；備註表格左右滑不觸發忘了／記得', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'first', level: 2, due: '2026-12-20' }),
    makeWord({ id: 'w2', word: 'second', level: 3, due: '2026-12-20' }),
  ];
  const app = await bootApp({ initialWords: words, nowDate: '2026-12-23' });

  try {
    // 捲動第一張正面與背面
    app.frontCenter.scrollTop = 120;
    await app.el('flashcard').click(); // 翻到背面
    app.el('card-back').scrollTop = 90;
    app.backScroll.scrollTop = 150;

    // 同張卡翻回正面再翻回背面 → 不可重設捲動
    await app.el('flashcard').click();
    assert.equal(app.frontCenter.scrollTop, 120, '同張卡翻面不可重設正面捲動');
    await app.el('flashcard').click();
    assert.equal(app.backScroll.scrollTop, 150, '同張卡翻面不可重設背面捲動');

    // #20: 在備註表格上左右滑超過 90px → 不可判成忘了或記得
    const tableWrap = new FakeElement('div');
    tableWrap.className = 'md-table-wrap';
    const td = new FakeElement('td');
    tableWrap.appendChild(td);
    await app.el('flashcard').dispatchEvent('touchstart', {
      target: td,
      touches: [{ clientX: 250, clientY: 200 }],
    });
    await app.el('flashcard').dispatchEvent('touchmove', {
      target: td,
      touches: [{ clientX: 80, clientY: 200 }],
    });
    await app.el('flashcard').dispatchEvent('touchend', {
      target: td,
      changedTouches: [{ clientX: 80, clientY: 200 }],
    });
    assert.equal(app.el('front-word').textContent, 'first', '表格上左右滑不可觸發換卡');

    // #19: 換到下一張 → 正面與背面捲動都歸零
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'second');
    assert.equal(app.frontCenter.scrollTop, 0, '換卡正面捲動歸零');
    await app.el('flashcard').click();
    assert.equal(app.el('card-back').scrollTop, 0, '換卡後翻開背面捲動歸零');
    assert.equal(app.backScroll.scrollTop, 0, '換卡後翻開背面內容捲動歸零');

    // 捲動第二張後按復原 → 回到第一張時捲動歸零
    app.backScroll.scrollTop = 200;
    await app.el('undo-btn').click();
    assert.equal(app.el('front-word').textContent, 'first');
    assert.equal(app.frontCenter.scrollTop, 0, '復原時正面捲動歸零');
    await app.el('flashcard').click();
    assert.equal(app.backScroll.scrollTop, 0, '復原時背面捲動歸零');
  } finally {
    app.restore();
  }
});

test('T-008 AC-13 (#22): 有待同步資料時連續存兩次權杖，頂部不可停在「同步中…」', async () => {
  const firstSyncGate = createGate();
  let callIndex = 0;

  const words = [makeWord({ id: 'w1', word: 'syncword', level: 3, due: '2026-12-20' })];

  const app = await bootApp({
    initialWords: words,
    nowDate: '2026-12-23',
    preSeedStorage: (storage) => {
      storage.setItem('vocab_app_v1_words', JSON.stringify(words));
      storage.setItem('vocab_app_v1_pending', JSON.stringify({
        w1: { ...words[0], meaning: '本地修改', updatedAt: '2026-12-23T01:00:00.000Z' },
      }));
    },
    fetchImpl: async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (String(url).includes('/contents/words.json')) {
        if (method === 'GET') {
          callIndex += 1;
          if (callIndex === 1) {
            // 啟動背景同步先放行
            return makeGitHubGetResponse(words, 'sha-1');
          }
          if (callIndex === 2) {
            // 第一次儲存權杖卡住等待 gate
            await firstSyncGate.promise;
            return makeGitHubGetResponse(words, 'sha-1');
          }
          // 第二次儲存權杖立刻成功
          return makeGitHubGetResponse(words, 'sha-2');
        }
        if (method === 'PUT') {
          return makeGitHubPutResponse('sha-2');
        }
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  try {
    // 再次製造一筆 pending
    app.storage.setItem('vocab_app_v1_pending', JSON.stringify({
      w1: { ...words[0], meaning: '待同步修改', updatedAt: '2026-12-23T02:00:00.000Z' },
    }));

    // 連續儲存兩次權杖：第一次卡住持有 isSyncing，第二次先完成
    app.el('settings-token-input').value = 'token_first';
    const save1 = app.el('settings-save-token-btn').click();
    await new Promise((r) => setTimeout(r, 10));

    app.el('settings-token-input').value = 'token_second';
    const save2 = app.el('settings-save-token-btn').click();
    await save2;

    // 釋放第一次權杖的同步 → 頂部不可停在「同步中…」
    firstSyncGate.resolve();
    await save1;
    await new Promise((r) => setTimeout(r, 25));

    assert.notEqual(app.el('sync-status-text').textContent, '同步中…', '頂部不可停在「同步中…」');
  } finally {
    app.restore();
  }
});

test('T-008 AC-13 (#23): 清除權杖刪錄音失敗後，新下載的錄音在下次補清時不被刪，舊錄音仍被清掉', async () => {
  const storage = new FakeStorage();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = storage;

  // 建立可控失敗的假 IndexedDB
  const stores = new Map([
    ['audio', new Map()],
    ['meta', new Map()],
    ['notFound', new Map()],
  ]);
  let failClear = false;

  const fakeIdb = {
    open() {
      const req = { result: null, error: null, onupgradeneeded: null, onblocked: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        const db = {
          close() {},
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore(n) { if (!stores.has(n)) stores.set(n, new Map()); return {}; },
          transaction() {
            const tx = { oncomplete: null, onerror: null, onabort: null };
            let ops = 0;
            let done = false;
            const finish = () => {
              queueMicrotask(() => {
                queueMicrotask(() => {
                  if (ops === 0 && !done) {
                    done = true;
                    tx.oncomplete?.();
                  }
                });
              });
            };
            const wrap = (fn) => {
              ops += 1;
              const r = { result: undefined, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                try {
                  r.result = fn();
                  r.onsuccess?.({ target: r });
                } catch (e) {
                  tx.error = e;
                  done = true;
                  tx.onerror?.();
                  return;
                } finally {
                  ops -= 1;
                  finish();
                }
              });
              return r;
            };
            finish();
            return {
              set oncomplete(f) { tx.oncomplete = f; if (done && f) queueMicrotask(f); },
              get oncomplete() { return tx.oncomplete; },
              set onerror(f) { tx.onerror = f; },
              set onabort(f) { tx.onabort = f; },
              objectStore(name) {
                const map = stores.get(name);
                return {
                  get: (k) => wrap(() => map.get(k)),
                  put: (v) => wrap(() => { map.set(v.hash, v); }),
                  delete: (k) => wrap(() => { map.delete(k); }),
                  getAll: () => wrap(() => Array.from(map.values())),
                  clear: () => wrap(() => {
                    if (failClear) throw new Error('Simulated IDB clear failure');
                    map.clear();
                  }),
                };
              },
            };
          },
        };
        req.result = db;
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  try {
    const store1 = createIndexedDBAudioStore({ idbFactory: fakeIdb, timeoutMs: 200 });
    const oldBuf = new Uint8Array([1, 2, 3, 4]).buffer;
    const newBuf = new Uint8Array([5, 6, 7, 8]).buffer;

    // 寫入舊錄音（t = 1000）
    await store1.putAudio('hash_old', oldBuf, 1000);
    assert.equal(stores.get('audio').has('hash_old'), true);

    // 清除權杖時刪除失敗（t = 2000）
    failClear = true;
    await store1.clearAll(2000);
    assert.equal(storage.getItem(AUDIO_PENDING_CLEAR_KEY), '1');
    assert.equal(storage.getItem(AUDIO_PENDING_CLEAR_BEFORE_KEY), '2000');

    // 模擬之後在 t = 3000 寫入新權杖下載的新錄音（直接存進 IDB 或下次啟動前存在）
    stores.get('audio').set('hash_new', { hash: 'hash_new', buffer: newBuf, storedAt: 3000 });
    stores.get('meta').set('hash_new', { hash: 'hash_new', size: 4, lastUsedAt: 3000, storedAt: 3000 });

    // 下次啟動補清（IDB 恢復）
    failClear = false;
    const store2 = createIndexedDBAudioStore({ idbFactory: fakeIdb, timeoutMs: 200 });
    const gotNew = await store2.getAudio('hash_new', 4000);
    const gotOld = await store2.getAudio('hash_old', 4000);

    assert.ok(gotNew, '新下載的錄音不可被下次補清刪掉');
    assert.equal(gotOld, null, '舊錄音仍須被清掉');
    assert.equal(storage.getItem(AUDIO_PENDING_CLEAR_KEY), null);
    assert.equal(storage.getItem(AUDIO_PENDING_CLEAR_BEFORE_KEY), null);
  } finally {
    globalThis.localStorage = prevLS;
  }
});

test('T-008 AC-13 (#24 & #25): 範例載入失敗回原畫面；首次讀取失敗後存錯權杖不顯示已同步', async () => {
  // #24a: 從複習畫面切範例但範例檔 500 → 回到複習畫面並顯示原因
  const words = [makeWord({ id: 'w1', word: 'keepme', level: 3, due: '2026-12-20' })];
  const app1 = await bootApp({
    initialWords: words,
    nowDate: '2026-12-23',
    fetchImpl: async (url) => {
      if (String(url).includes('samples/words.sample.json')) {
        return { ok: false, status: 500, async json() { return []; } };
      }
      return makeGitHubGetResponse(words, 'sha-1');
    },
  });
  try {
    assert.equal(app1.el('review-view').classList.contains('hidden'), false);
    await app1.el('settings-open-btn').click();
    await app1.el('settings-demo-btn').click();
    await app1.el('settings-demo-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(app1.el('review-view').classList.contains('hidden'), false, '範例載入失敗應回到原畫面');
    assert.equal(app1.el('setup-view').classList.contains('hidden'), true, '不可停在首次設定畫面');
    assert.match(app1.el('toast').textContent, /500|失敗/);
  } finally {
    app1.restore();
  }

  // #24b + #25: 首次讀取失敗停在 setup-view → 再存錯誤權杖不可顯示「已同步」；從 setup-view 載入範例失敗留在 setup-view
  const app2 = await bootApp({
    token: 'bad_initial_token',
    nowDate: '2026-12-23',
    fetchImpl: async (url) => {
      if (String(url).includes('samples/words.sample.json')) {
        return { ok: false, status: 503, async json() { return []; } };
      }
      return { ok: false, status: 401, async json() { return { message: 'Bad credentials' }; } };
    },
  });
  try {
    assert.equal(app2.el('setup-view').classList.contains('hidden'), false);
    assert.notEqual(app2.el('sync-status-text').textContent, '已同步');

    // 再存一次錯誤權杖
    app2.el('settings-token-input').value = 'still_bad_token';
    await app2.el('settings-save-token-btn').click();
    await new Promise((r) => setTimeout(r, 30));

    assert.notEqual(app2.el('sync-status-text').textContent, '已同步', '首次讀取失敗後存錯權杖不可顯示已同步');
    assert.equal(app2.el('sync-status-btn').dataset.state, 'error');

    // 在 setup-view 點範例失敗 → 留在 setup-view
    await app2.el('setup-demo-btn').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(app2.el('setup-view').classList.contains('hidden'), false);
  } finally {
    app2.restore();
  }
});

test('T-008 AC-13 (#21 & #26) 與 resetWordForReview 純函式守衛', () => {
  const css = fs.readFileSync(path.resolve(repoRoot, 'styles.css'), 'utf8');
  const sw = fs.readFileSync(path.resolve(repoRoot, 'sw.js'), 'utf8');
  const html = fs.readFileSync(path.resolve(repoRoot, 'index.html'), 'utf8');

  // #21: .front-center 不再使用 ::before / ::after 佔用額外 12px flex gap
  assert.doesNotMatch(css, /\.front-center::before/);
  assert.doesNotMatch(css, /\.front-center::after/);

  // #26: sw.js 更新快取版本至 v7 以上並預先快取 search.js 與範例檔
  const swVerMatch = sw.match(/vocab-app-shell-v(\d+)/);
  assert.ok(swVerMatch && Number(swVerMatch[1]) >= 7, 'sw.js 快取版本應為 v7 或以上');
  assert.ok(sw.includes('./js/search.js'), 'sw.js 應預先快取 ./js/search.js');
  assert.ok(sw.includes('./samples/words.sample.json'), 'sw.js 應預先快取 ./samples/words.sample.json');

  // 底部導覽包含三個按鈕（今日 / 搜尋 / 新增）
  assert.ok(html.includes('id="nav-today-btn"'));
  assert.ok(html.includes('id="nav-search-btn"'));
  assert.ok(html.includes('id="nav-add-btn"'));

  // resetWordForReview 純函式
  const orig = makeWord({ id: 'w9', word: 'candid', level: 9, due: '2028-01-01', lastReviewed: '2026-12-01' });
  const res = resetWordForReview(orig, '2026-12-23', { nowIso: '2026-12-23T12:00:00.000Z' });
  assert.equal(res.level, 2);
  assert.equal(res.due, '2026-12-24');
  assert.equal(res.updatedAt, '2026-12-23T12:00:00.000Z');
  assert.equal(res.lastReviewed, '2026-12-01');
  assert.equal(res.word, 'candid');
});
