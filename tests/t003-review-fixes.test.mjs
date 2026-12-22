import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const samplePath = path.resolve(__dirname, '../samples/words.sample.json');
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
    this.listeners = new Map();
    this.textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.type = '';
    this.checked = false;
    this.disabled = false;
    this.offsetWidth = 0;
    this.scrollIntoViewCalls = 0;
    this.focusCalls = 0;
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
  scrollIntoView() {
    this.scrollIntoViewCalls += 1;
  }
  focus() {
    this.focusCalls += 1;
  }
  closest(selector) {
    if (selector === 'button' && this.tagName === 'BUTTON') return this;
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

function makeFakeWords() {
  return JSON.parse(sampleWordsRaw);
}

function createMockGitHub(initialWords = makeFakeWords()) {
  let words = JSON.parse(JSON.stringify(initialWords));
  let shaSeq = 1;
  let sha = 'sha-v1';
  let getGate = null;
  let putCount = 0;

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    const method = (options.method || 'GET').toUpperCase();

    if (urlStr.endsWith('samples/words.sample.json')) {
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
        if (getGate) {
          const gate = getGate;
          getGate = null;
          gate.resolveStarted();
          await gate.waitRelease;
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              sha,
              encoding: 'base64',
              content: utf8ToBase64(JSON.stringify(words, null, 1)),
            };
          },
        };
      }

      if (method === 'PUT') {
        const body = JSON.parse(options.body);
        if (body.sha !== sha) {
          return {
            ok: false,
            status: 409,
            async json() {
              return { message: 'sha mismatch' };
            },
          };
        }
        putCount += 1;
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

    return {
      ok: false,
      status: 404,
      async json() {
        return { message: `Unhandled URL: ${urlStr}` };
      },
    };
  };

  return {
    fetchImpl,
    getWords: () => JSON.parse(JSON.stringify(words)),
    setWords: (nextWords) => {
      words = JSON.parse(JSON.stringify(nextWords));
      shaSeq += 1;
      sha = `sha-v${shaSeq}`;
    },
    getPutCount: () => putCount,
    pauseNextGet: () => {
      let resolveStarted;
      let release;
      const started = new Promise((r) => { resolveStarted = r; });
      const waitRelease = new Promise((r) => { release = r; });
      getGate = { resolveStarted, waitRelease };
      return { started, release };
    },
  };
}

function flushPromises(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mountApp({
  mockGitHub,
  initialDateIso = '2027-01-10T10:00:00.000Z',
  token = 'test-fake-token',
  mode = 'github',
  storage: existingStorage = null,
  animations = false,
} = {}) {
  const savedGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    location: globalThis.location,
    Date: globalThis.Date,
    navigatorDescriptor: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };

  const RealDate = globalThis.Date;
  let currentMs = RealDate.parse(initialDateIso);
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

  const storage = existingStorage || new FakeStorage();
  if (!existingStorage) {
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
      animations,
    }));
  }
  globalThis.localStorage = storage;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true },
  });

  const elementIds = [
    'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'settings-open-btn', 'progress-track', 'progress-fill', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token',
    'setup-error', 'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-level', 'front-due', 'front-word', 'front-pos', 'front-speak-btn',
    'back-word', 'back-pos', 'back-level', 'back-edit-btn', 'back-speak-word-btn',
    'back-meaning', 'back-example-section', 'back-example', 'back-speak-example-btn',
    'back-similar-section', 'back-similar',
    'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-summary', 'done-undo-btn', 'done-sync-btn',
    'word-form-view', 'word-form-title', 'word-form-subtitle', 'word-form',
    'word-form-word', 'word-form-error',
    'word-form-more-toggle', 'word-form-more-toggle-text', 'word-form-more-fields',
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
    'setting-accent', 'setting-rate', 'setting-sound', 'setting-animations',
    'settings-reset-intervals-btn', 'intervals-grid',
  ];

  const hiddenByDefault = new Set([
    'setup-view', 'loading-view', 'review-view', 'done-view', 'word-form-view',
    'bottom-nav', 'settings-modal', 'toast', 'undo-btn', 'done-undo-btn',
    'setup-error', 'word-form-error', 'word-form-more-fields',
    'word-form-detail-group', 'word-form-discard-banner', 'word-form-cancel-btn',
    'card-back',
  ]);

  const elements = new Map();
  for (const id of elementIds) {
    const tag = id === 'word-form-word' ? 'input'
      : ['word-form-meaning', 'word-form-example', 'word-form-similar', 'word-form-note', 'word-form-detail'].includes(id) ? 'textarea'
      : id === 'word-form' ? 'form' : 'div';
    const el = new FakeElement(tag, id);
    if (hiddenByDefault.has(id)) {
      el.classList.add('hidden');
    }
    elements.set(id, el);
  }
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
  globalThis.fetch = mockGitHub.fetchImpl;

  importSeq += 1;
  await import(`../js/app.js?t003fix=${importSeq}`);
  await flushPromises();

  return {
    el: (id) => elements.get(id),
    storage,
    flush: flushPromises,
    advanceMs: (ms) => {
      currentMs += ms;
    },
    setInputValue: async (id, value) => {
      const node = elements.get(id);
      node.value = value;
      await node.dispatchEvent('input');
    },
    submitWordForm: async () => {
      await elements.get('word-form').dispatchEvent('submit');
      await flushPromises();
    },
    cleanup: () => {
      globalThis.document = savedGlobals.document;
      globalThis.window = savedGlobals.window;
      globalThis.localStorage = savedGlobals.localStorage;
      globalThis.fetch = savedGlobals.fetch;
      globalThis.location = savedGlobals.location;
      globalThis.Date = savedGlobals.Date;
      if (savedGlobals.navigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', savedGlobals.navigatorDescriptor);
      }
    },
  };
}

// ---------- 問題 1 ----------

test('Review #1a: 新增途中他機複習了目前卡片並同步，回到「今日」須顯示最新卡片正面，且包含同步後新到期的字', async () => {
  const initial = makeFakeWords().slice(0, 2); // subsidy (Lv.3), foible (Lv.6)
  const gh = createMockGitHub(initial);
  const app = await mountApp({ mockGitHub: gh });

  try {
    assert.equal(app.el('front-word').textContent, 'subsidy');
    // 翻面確認原本停在背面
    await app.el('flashcard').click();
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    // 切到「新增」
    await app.el('nav-add-btn').click();

    // 另一台裝置複習了 subsidy（變成未來到期），並把一個新到期的字 zeta 加到遠端
    const remote = gh.getWords();
    remote[0].level = 4;
    remote[0].due = '2027-01-15';
    remote[0].updatedAt = '2027-01-10T10:05:00.000Z';
    remote.push({
      id: 'remote999999', word: 'zeta', pos: ['n.'], meaning: '新到期字',
      example: '', similar: '', note: '', detail: '', images: [],
      level: 2, due: '2027-01-10', lastReviewed: null, legacyErrorDate: null,
      createdAt: '2027-01-09T00:00:00.000Z', updatedAt: '2027-01-10T10:05:00.000Z', notionId: null,
    });
    gh.setWords(remote);

    // 新增一個單字觸發同步
    app.advanceMs(6000);
    await app.setInputValue('word-form-word', 'newword');
    await app.submitWordForm();

    // 切回「今日」：應顯示新到期的 zeta（Lv.2 排在 Lv.6 foible 前面）且強制顯示正面
    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('front-word').textContent, 'zeta');
    assert.equal(app.el('card-front').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), true);
    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');
  } finally {
    app.cleanup();
  }
});

test('Review #1b: 編輯途中他機複習了目前卡片並同步，按「取消」回來須顯示新卡片正面（不可停在舊卡片背面）', async () => {
  const initial = makeFakeWords().slice(0, 2); // subsidy, foible
  const gh = createMockGitHub(initial);
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();

    // 他機複習了 subsidy
    const remote = gh.getWords();
    remote[0].level = 4;
    remote[0].due = '2027-01-15';
    remote[0].updatedAt = '2027-01-10T10:05:00.000Z';
    gh.setWords(remote);

    app.advanceMs(6000);
    await app.el('sync-status-btn').click();
    await app.flush();

    // 取消編輯回到複習畫面 → 應顯示 foible 的正面（不露答案）
    await app.el('word-form-cancel-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(app.el('card-front').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), true);
  } finally {
    app.cleanup();
  }
});

// ---------- 問題 2 ----------

test('Review #2: 編輯儲存或取消後 120ms 內誤按「記得」/「忘了」不生效；新增連點「儲存」不跳出「請輸入單字」', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 2a. 編輯儲存後 120ms 內誤按「記得」不可升級
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    await app.setInputValue('word-form-meaning', '更新解釋');
    await app.submitWordForm();

    app.advanceMs(120);
    await app.el('remember-btn').click();
    assert.equal(app.el('back-word').textContent, 'subsidy');
    assert.equal(app.el('remaining-badge').textContent, '今日剩 3 張');

    // 2b. 編輯取消後 120ms 內誤按「忘了」不可降級
    await app.el('back-edit-btn').click();
    await app.el('word-form-cancel-btn').click();
    app.advanceMs(120);
    await app.el('forgot-btn').click();
    assert.equal(app.el('back-word').textContent, 'subsidy');
    assert.equal(app.el('remaining-badge').textContent, '今日剩 3 張');

    // 超過冷卻期後正常操作可生效
    app.advanceMs(500);
    await app.el('remember-btn').click();
    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');

    // 2c. 新增時連點「儲存」（間隔 120ms）不可跳出「請輸入單字」
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'doubletap');
    await app.submitWordForm();
    app.advanceMs(120);
    await app.submitWordForm();
    assert.equal(app.el('word-form-error').classList.contains('hidden'), true);
    assert.equal(gh.getWords().filter((w) => w.word === 'doubletap').length, 1);
  } finally {
    app.cleanup();
  }
});

// ---------- 問題 3 ----------

test('Review #3a: 完成畫面按「立即同步並重新檢查」途中切到「新增」打字，同步完成不可切回今日', async () => {
  // 全部未來到期 → 開啟直接進入 done-view
  const futureWords = makeFakeWords().map((w) => ({ ...w, due: '2027-02-01' }));
  const gh = createMockGitHub(futureWords);
  const app = await mountApp({ mockGitHub: gh });

  try {
    assert.equal(app.el('done-view').classList.contains('hidden'), false);
    const getGate = gh.pauseNextGet();
    const syncClick = app.el('done-sync-btn').click();
    await getGate.started;

    // 同步途中點「新增」並打字
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'drafting');
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);

    // 同步完成後必須仍停在新增畫面且文字還在
    getGate.release();
    await syncClick;
    await app.flush();

    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'drafting');
  } finally {
    app.cleanup();
  }
});

test('Review #3b: 開啟動畫時按「記得」後立刻點「新增」，換卡動畫結束不可切回複習畫面', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh, animations: true });

  try {
    // 按「記得」觸發 190ms 換卡動畫
    await app.el('remember-btn').click();
    // 立刻點「新增」並輸入
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'midanim');

    // 等 190ms 動畫結束
    await app.flush(260);

    // 必須停在新增畫面
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'midanim');

    // 之後點「今日」應正確顯示下一張卡片 foible 的正面
    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(app.el('card-front').classList.contains('hidden'), false);
  } finally {
    app.cleanup();
  }
});

// ---------- 問題 4 ----------

test('Review #4: 單字庫已有兩個相同的字（don’t 與 Don\'t）時，只改例句不改單字欄可以正常儲存', async () => {
  const dupWords = [
    {
      id: 'dup000000001', word: 'don’t', pos: ['片語'], meaning: '不要 1',
      example: '', similar: '', note: '', detail: '', images: [],
      level: 2, due: '2027-01-10', lastReviewed: null, legacyErrorDate: null,
      createdAt: null, updatedAt: '2027-01-01T00:00:00Z', notionId: null,
    },
    {
      id: 'dup000000002', word: "Don't", pos: ['片語'], meaning: '不要 2',
      example: '', similar: '', note: '', detail: '', images: [],
      level: 3, due: '2027-01-10', lastReviewed: null, legacyErrorDate: null,
      createdAt: null, updatedAt: '2027-01-01T00:00:00Z', notionId: null,
    },
  ];
  const gh = createMockGitHub(dupWords);
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    await app.setInputValue('word-form-example', "Don't give up.");
    await app.submitWordForm();

    // 應成功儲存並回到卡片背面，不被另一筆重複單字擋住
    assert.equal(app.el('word-form-error').classList.contains('hidden'), true);
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(gh.getWords().find((w) => w.id === 'dup000000001').example, "Don't give up.");
  } finally {
    app.cleanup();
  }
});

// ---------- 問題 5 ----------

test('Review #5: 表單驗證錯誤時呼叫 scrollIntoView 並將焦點放回單字欄', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'subsidy');
    await app.submitWordForm();

    assert.equal(app.el('word-form-error').classList.contains('hidden'), false);
    assert.ok(app.el('word-form-error').scrollIntoViewCalls >= 1, '應捲動到錯誤訊息');
    assert.ok(app.el('word-form-word').focusCalls >= 1, '應將游標放回單字欄');
  } finally {
    app.cleanup();
  }
});

// ---------- 問題 6 ----------

test('Review #6: 新增草稿存在本機，App 重新載入後仍在、儲存成功後清除，且範例模式與 GitHub 模式草稿分開', async () => {
  const gh = createMockGitHub();
  const app1 = await mountApp({ mockGitHub: gh });

  try {
    // GitHub 模式輸入草稿
    await app1.el('nav-add-btn').click();
    await app1.el('word-form-more-toggle').click();
    await app1.setInputValue('word-form-word', 'persisted');
    await app1.setInputValue('word-form-meaning', '重開還在');

    const persistedStorage = app1.storage;
    app1.cleanup();

    // 重新載入 App → 點「新增」草稿仍在
    const app2 = await mountApp({ mockGitHub: gh, storage: persistedStorage });
    try {
      await app2.el('nav-add-btn').click();
      assert.equal(app2.el('word-form-word').value, 'persisted');
      assert.equal(app2.el('word-form-meaning').value, '重開還在');

      // 切到範例模式 → 不應看到 GitHub 草稿，可獨立存範例草稿
      await app2.el('settings-demo-btn').click();
      await app2.flush();
      await app2.el('nav-add-btn').click();
      assert.equal(app2.el('word-form-word').value, '');
      await app2.setInputValue('word-form-word', 'demo-draft');

      // 切回 GitHub 模式 → GitHub 草稿還在，不受範例草稿影響
      app2.el('settings-token-input').value = 'test-fake-token';
      await app2.el('settings-save-token-btn').click();
      await app2.flush();
      await app2.el('nav-add-btn').click();
      assert.equal(app2.el('word-form-word').value, 'persisted');
      assert.equal(app2.el('word-form-meaning').value, '重開還在');

      // 儲存成功後清除本機草稿，重開不再出現
      await app2.submitWordForm();
      const afterSaveStorage = app2.storage;
      app2.cleanup();

      const app3 = await mountApp({ mockGitHub: gh, storage: afterSaveStorage });
      try {
        await app3.el('nav-add-btn').click();
        assert.equal(app3.el('word-form-word').value, '');
        assert.equal(app3.el('word-form-meaning').value, '');
      } finally {
        app3.cleanup();
      }
    } finally {
      app2.cleanup();
    }
  } finally {
    app1.cleanup();
  }
});
