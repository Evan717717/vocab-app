import test from 'node:test';
import assert from 'node:assert/strict';

import { utf8ToBase64 } from '../js/github.js';

let importSeq = 0;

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
    this._scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.scrollIntoViewCalls = [];
    this.enforceVisibleForScroll = false;
  }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) {
    // 模擬真實瀏覽器行為：祖先 hidden（display: none）時設定 scrollTop 無效
    if (this.enforceVisibleForScroll) {
      let cur = this;
      while (cur) {
        if (cur.classList?.contains('hidden')) return;
        cur = cur.parentElement;
      }
    }
    this._scrollTop = Number(v) || 0;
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
  click() { return this.dispatchEvent('click'); }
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
  scrollIntoView(opts) {
    this.scrollIntoViewCalls.push(opts || {});
  }
}

class FakeStorage {
  constructor() { this._map = new Map(); }
  getItem(k) { return this._map.has(k) ? this._map.get(k) : null; }
  setItem(k, v) { this._map.set(String(k), String(v)); }
  removeItem(k) { this._map.delete(String(k)); }
  clear() { this._map.clear(); }
}

function makeWord(overrides = {}) {
  return {
    id: overrides.id || 'w1',
    word: overrides.word || 'bbb',
    pos: overrides.pos || ['n.'],
    meaning: overrides.meaning ?? '解釋',
    example: overrides.example ?? '',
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
      return { sha, encoding: 'base64', content: utf8ToBase64(JSON.stringify(words)) };
    },
  };
}

function makeGitHubPutResponse(sha = 'sha-2') {
  return {
    ok: true,
    status: 200,
    async json() { return { content: { sha } }; },
  };
}

async function bootApp({
  token = 'fake_test_token',
  initialWords = [],
  fetchImpl = null,
  nowDate = '2026-12-23',
  waitAfterImportMs = 25,
} = {}) {
  const storage = new FakeStorage();
  if (token) storage.setItem('vocab_app_v1_token', token);
  storage.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-GB',
    rate: 1,
    sound: false,
    animations: false,
  }));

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
    'back-meaning', 'back-example-section', 'back-example', 'back-example-translation',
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

  // 建立父子階層以便測試「display:none 時設定 scrollTop 無效」
  elements.get('review-view').appendChild(elements.get('flashcard'));
  elements.get('flashcard').appendChild(elements.get('card-front'));
  elements.get('flashcard').appendChild(elements.get('card-back'));
  const frontCenter = new FakeElement('div');
  frontCenter.className = 'front-center';
  frontCenter.enforceVisibleForScroll = true;
  elements.get('card-front').appendChild(frontCenter);
  const backScroll = new FakeElement('div');
  backScroll.className = 'back-scroll';
  backScroll.enforceVisibleForScroll = true;
  elements.get('card-back').appendChild(backScroll);

  const docListeners = new Map();
  const winListeners = new Map();

  const remoteState = {
    words: initialWords.map((w) => ({ ...w })),
    sha: 'sha-1',
    puts: [],
    gets: 0,
  };

  const defaultFetch = async (url, init = {}) => {
    const urlStr = String(url);
    const method = (init.method || 'GET').toUpperCase();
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
    return { ok: false, status: 500, async json() { return {}; } };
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

  let fakeNowMs = Date.parse(`${nowDate}T10:00:00.000Z`);
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length === 0 ? [fakeNowMs] : args)); }
    static now() { return fakeNowMs; }
  }
  globalThis.Date = FakeDate;

  globalThis.localStorage = storage;
  globalThis.document = {
    documentElement: new FakeElement('html'),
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
    value: { onLine: true },
  });
  globalThis.location = { protocol: 'https:' };
  globalThis.fetch = fetchImpl || defaultFetch;

  importSeq += 1;
  await import(`../js/app.js?t008rev=${importSeq}`);
  if (waitAfterImportMs > 0) {
    await new Promise((r) => setTimeout(r, waitAfterImportMs));
  }

  return {
    el: (id) => elements.get(id),
    frontCenter,
    backScroll,
    storage,
    remoteState,
    advanceMs(ms) { fakeNowMs += ms; },
    setFakeDate(dateStr) { fakeNowMs = Date.parse(`${dateStr}T10:00:00.000Z`); },
    async triggerVisibilityVisible() {
      globalThis.document.visibilityState = 'visible';
      for (const fn of docListeners.get('visibilitychange') || []) await fn();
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

test('PR #16 必修 1: 從搜尋修改同級單字拼法（ccc→aaa、bbb→yyy）後同步，今日目前卡片與翻面狀態不變', async () => {
  const words = [
    makeWord({ id: 'w-bbb', word: 'bbb', level: 3, due: '2026-12-20' }),
    makeWord({ id: 'w-ccc', word: 'ccc', level: 3, due: '2026-12-20' }),
    makeWord({ id: 'w-ddd', word: 'ddd', level: 3, due: '2026-12-20' }),
  ];
  const app = await bootApp({ initialWords: words });

  try {
    // 停在 bbb 背面
    assert.equal(app.el('front-word').textContent, 'bbb');
    await app.el('flashcard').click();
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    // 搜尋 ccc → 改成 aaa → 儲存（觸發連線同步）→ 回今日
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'ccc';
    await app.el('search-input').dispatchEvent('input');
    await app.el('search-results-list').children[0].click();
    app.el('word-form-word').value = 'aaa';
    await app.el('word-form').dispatchEvent('submit');
    await new Promise((r) => setTimeout(r, 30));

    await app.el('nav-today-btn').click();
    assert.equal(app.el('back-word').textContent, 'bbb', '仍是 bbb，不可換成 aaa');
    assert.equal(app.el('card-back').classList.contains('hidden'), false, '仍維持背面');

    // 再從搜尋把目前卡片 bbb 改成 yyy → 儲存（同步完成）→ 回今日
    await app.el('nav-search-btn').click();
    app.advanceMs(500);
    app.el('search-input').value = 'bbb';
    await app.el('search-input').dispatchEvent('input');
    await app.el('search-results-list').children[0].click();
    app.el('word-form-word').value = 'yyy';
    await app.el('word-form').dispatchEvent('submit');
    await new Promise((r) => setTimeout(r, 30));

    await app.el('nav-today-btn').click();
    assert.equal(app.el('back-word').textContent, 'yyy', '目前卡片仍為原本那張（顯示新拼法 yyy），不可換成 ccc');
    assert.equal(app.el('card-back').classList.contains('hidden'), false, '仍維持背面');
  } finally {
    app.restore();
  }
});

test('PR #16 必修 2: 選字期間同步完成或跨日回到前景，不可蓋掉搜尋框正在輸入的字，選完才更新結果', async () => {
  const putGate = createGate();
  const words = [
    makeWord({ id: 'w1', word: 'apple', meaning: '蘋果', level: 3, due: '2026-12-20' }),
    makeWord({ id: 'w2', word: 'apricot', meaning: '杏子', level: 3, due: '2026-12-24' }),
  ];
  let remoteWords = words.map((w) => ({ ...w }));

  const app = await bootApp({
    initialWords: words,
    fetchImpl: async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (String(url).includes('/contents/words.json')) {
        if (method === 'GET') return makeGitHubGetResponse(remoteWords, 'sha-1');
        if (method === 'PUT') {
          await putGate.promise;
          const body = JSON.parse(init.body);
          remoteWords = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
          return makeGitHubPutResponse('sha-2');
        }
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  try {
    await app.el('nav-search-btn').click();
    const input = app.el('search-input');
    input.value = 'a';
    await input.dispatchEvent('input');

    // 編輯 apple 並送出（PUT 卡在 putGate）
    await app.el('search-results-list').children[0].click();
    app.el('word-form-meaning').value = '紅蘋果';
    await app.el('word-form').dispatchEvent('submit');

    // 回到搜尋頁，開始注音選字「aㄌ」
    await input.dispatchEvent('compositionstart');
    input.value = 'aㄌ';
    await input.dispatchEvent('input', { isComposing: true });

    // 此時寫入完成觸發 refreshDueQueueAfterSync → renderSearchView
    putGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(input.value, 'aㄌ', '同步完成時不可覆寫選字中的搜尋框');

    // 跨日回到前景同樣不可覆寫選字中的搜尋框
    app.setFakeDate('2026-12-24');
    await app.triggerVisibilityVisible();
    assert.equal(input.value, 'aㄌ', '跨日回到前景時不可覆寫選字中的搜尋框');

    // 選字完成 → 更新結果並反映最新內容
    input.value = '紅蘋果';
    await input.dispatchEvent('compositionend');
    assert.equal(app.el('search-results-list').children.length, 1);
  } finally {
    app.restore();
  }
});

test('PR #16 必修 3 & 一併修 1: 按重來直接取代按鈕並捲動可見；連點兩下確定重來不會誤開搜尋列', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'alpha', level: 8, due: '2027-06-01' }),
    makeWord({ id: 'w2', word: 'alpinist', level: 4, due: '2027-06-01' }),
  ];
  const app = await bootApp({ initialWords: words });

  try {
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'alp';
    await app.el('search-input').dispatchEvent('input');
    await app.el('search-results-list').children[0].click();

    app.el('word-form-view').scrollHeight = 900;
    await app.el('word-form-reset-btn').click();

    // 必修 3: 直接取代「重來」按鈕位置，且呼叫 scrollIntoView 與捲到底
    assert.equal(app.el('word-form-reset-btn').classList.contains('hidden'), true);
    assert.equal(app.el('word-form-reset-banner').classList.contains('hidden'), false);
    assert.ok(app.el('word-form-reset-banner').scrollIntoViewCalls.length > 0);
    assert.equal(app.el('word-form-view').scrollTop, 900);

    // 按取消後恢復「重來」按鈕
    await app.el('word-form-reset-cancel-btn').click();
    assert.equal(app.el('word-form-reset-btn').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-reset-banner').classList.contains('hidden'), true);

    // 一併修 1: 按「確定重來」後 400ms 內立刻點搜尋列，不可誤開另一個字
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();
    assert.equal(app.el('search-view').classList.contains('hidden'), false);

    // 模擬連點第二下落在搜尋列上（0ms 後）
    await app.el('search-results-list').children[1].click();
    assert.equal(app.el('search-view').classList.contains('hidden'), false, '保護期內連點不可誤開另一個字');
    assert.equal(app.el('word-form-view').classList.contains('hidden'), true);

    // 超過保護期（500ms 後）正常可點開
    app.advanceMs(500);
    await app.el('search-results-list').children[1].click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
  } finally {
    app.restore();
  }
});

test('PR #16 必修 4: 目前卡片正面往下捲後從搜尋重來，回今日顯示新卡時必須在顯示後歸零正面捲動', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'a very long phrase that overflows front center', level: 3, due: '2026-12-20' }),
    makeWord({ id: 'w2', word: 'second long phrase card', level: 4, due: '2026-12-20' }),
  ];
  const app = await bootApp({ initialWords: words });

  try {
    // 卡片 1 正面往下捲 150px（目前可見，所以 scrollTop 生效）
    app.frontCenter.scrollTop = 150;
    assert.equal(app.frontCenter.scrollTop, 150);

    // 從搜尋將目前卡片 w1 重來 → 移出今日清單
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'long';
    await app.el('search-input').dispatchEvent('input');
    const w1Row = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w1');
    await w1Row.click();
    await app.el('word-form-reset-btn').click();
    await app.el('word-form-reset-confirm-btn').click();

    // 回今日 → review-view 先顯示再重設 scrollTop，因此即使 enforceVisibleForScroll=true 也會成功歸零
    await app.el('nav-today-btn').click();
    assert.equal(app.el('front-word').textContent, 'second long phrase card');
    assert.equal(app.frontCenter.scrollTop, 0, '新卡正面捲動必須成功歸零');
  } finally {
    app.restore();
  }
});

test('PR #16 一併修 2: 首次讀取進行中切範例且範例載入失敗，自動重新讀取自己的單字庫而不停在首次設定顯示已同步', async () => {
  const firstLoadGate = createGate();
  let getCount = 0;
  const words = [makeWord({ id: 'w1', word: 'recovered', level: 3, due: '2026-12-20' })];

  const app = await bootApp({
    initialWords: words,
    waitAfterImportMs: 5,
    fetchImpl: async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('samples/words.sample.json')) {
        return { ok: false, status: 500, async json() { return []; } };
      }
      if (urlStr.includes('/contents/words.json')) {
        getCount += 1;
        if (getCount === 1) {
          await firstLoadGate.promise;
        }
        return makeGitHubGetResponse(words, 'sha-1');
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  try {
    // 首次讀取仍在 loading-view
    assert.equal(app.el('loading-view').classList.contains('hidden'), false);

    // 切到範例模式，但範例檔 500 失敗 → 應自動重新讀取自己的單字庫並成功進入複習畫面
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(getCount, 2, '應重新發起讀取自己的單字庫');
    assert.equal(app.el('review-view').classList.contains('hidden'), false, '應成功載入並進入複習畫面');
    assert.equal(app.el('front-word').textContent, 'recovered');
    assert.equal(app.el('sync-status-text').textContent, '已同步');

    firstLoadGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    app.restore();
  }
});
