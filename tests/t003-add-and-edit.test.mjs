import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';
import {
  POS_OPTIONS,
  applyWordEdit,
  cleanWordText,
  createNewWord,
  extractEditableSnapshot,
  findDuplicateWord,
  generateWordId,
  normalizeWordForCompare,
} from '../js/word-form.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const samplePath = path.resolve(__dirname, '../samples/words.sample.json');
const sampleWordsRaw = fs.readFileSync(samplePath, 'utf8');
const sampleWords = JSON.parse(sampleWordsRaw);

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
  closest(selector) {
    if (selector === 'button' && this.tagName === 'BUTTON') return this;
    return null;
  }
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
    if (this.failKeys.has(String(k)) || this.failKeys.has('*')) {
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

function makeFakeWords() {
  return JSON.parse(sampleWordsRaw);
}

function createMockGitHub(initialWords = makeFakeWords()) {
  let words = JSON.parse(JSON.stringify(initialWords));
  let shaSeq = 1;
  let sha = 'sha-v1';
  let offline = false;
  let putGate = null;
  let failPutAfterWrite = false;
  let putCount = 0;
  let lastCommitMessage = null;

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
      if (offline) {
        throw new TypeError('Failed to fetch (simulated offline)');
      }

      if (method === 'GET') {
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

        if (putGate) {
          const gate = putGate;
          putGate = null;
          gate.resolveStarted();
          await gate.waitRelease;
        }

        putCount += 1;
        lastCommitMessage = body.message;
        words = JSON.parse(base64ToUtf8(body.content));
        shaSeq += 1;
        sha = `sha-v${shaSeq}`;

        if (failPutAfterWrite) {
          failPutAfterWrite = false;
          throw new TypeError('Network dropped after server write');
        }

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
    setOffline: (flag) => {
      offline = Boolean(flag);
    },
    getPutCount: () => putCount,
    getLastCommitMessage: () => lastCommitMessage,
    failNextPutAfterWrite: () => {
      failPutAfterWrite = true;
    },
    pauseNextPut: () => {
      let resolveStarted;
      let release;
      const started = new Promise((r) => { resolveStarted = r; });
      const waitRelease = new Promise((r) => { release = r; });
      putGate = { resolveStarted, waitRelease };
      return { started, release };
    },
  };
}

function flushPromises() {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

async function mountApp({
  mockGitHub,
  initialDateIso = '2027-01-10T10:00:00.000Z',
  token = 'test-fake-token',
  mode = 'github',
  storage: existingStorage = null,
  online = true,
  settingsOverride = null,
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
      animations: false,
      ...(settingsOverride || {}),
    }));
  }
  globalThis.localStorage = storage;

  let isOnline = online;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return isOnline;
      },
    },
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
    'back-sense-reveal-btn', 'back-meaning', 'back-example-section', 'back-example', 'back-speak-example-btn',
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

  const inputTagIds = new Set([
    'setup-token-input', 'settings-token-input', 'word-form-word',
  ]);
  const textareaTagIds = new Set([
    'word-form-meaning', 'word-form-example', 'word-form-similar',
    'word-form-note', 'word-form-detail',
  ]);
  const buttonTagIds = new Set([
    'back-edit-btn', 'nav-today-btn', 'nav-add-btn', 'word-form-save-btn',
    'word-form-cancel-btn', 'word-form-more-toggle',
  ]);

  const elements = new Map();
  for (const id of elementIds) {
    let tag = 'div';
    if (inputTagIds.has(id)) tag = 'input';
    else if (textareaTagIds.has(id)) tag = 'textarea';
    else if (buttonTagIds.has(id)) tag = 'button';
    else if (id === 'word-form' || id === 'setup-form') tag = 'form';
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
  await import(`../js/app.js?t003=${importSeq}`);
  await flushPromises();

  const dispatchDoc = async (type, event = {}) => {
    const list = docListeners.get(type) || [];
    for (const fn of list) await fn({ type, preventDefault() {}, ...event });
    await flushPromises();
  };

  const dispatchWin = async (type, event = {}) => {
    const list = winListeners.get(type) || [];
    for (const fn of list) await fn({ type, ...event });
    await flushPromises();
  };

  return {
    el: (id) => elements.get(id),
    storage,
    flush: flushPromises,
    setDateIso: (iso) => {
      currentMs = RealDate.parse(iso);
    },
    advanceMs: (ms) => {
      currentMs += ms;
    },
    setOnline: async (flag) => {
      isOnline = Boolean(flag);
      if (isOnline) {
        await dispatchWin('online');
      }
    },
    setInputValue: async (id, value) => {
      const node = elements.get(id);
      node.value = value;
      await node.dispatchEvent('input');
    },
    clickPosOption: async (posLabel) => {
      const group = elements.get('word-form-pos-group');
      const btn = group.children.find((c) => c.textContent === posLabel);
      assert.ok(btn, `找不到詞性選項 ${posLabel}`);
      await btn.click();
    },
    submitWordForm: async () => {
      await elements.get('word-form').dispatchEvent('submit');
      await flushPromises();
    },
    triggerVisibilityVisible: async () => {
      globalThis.document.visibilityState = 'visible';
      await dispatchDoc('visibilitychange');
    },
    triggerKeydown: async (key, targetEl = null) => {
      await dispatchDoc('keydown', { key, target: targetEl || elements.get('word-form-word') });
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

// ---------- 純函式單元測試 ----------

test('純函式：重複檢查正規化、ID 產生與新單字欄位順序符合 SPEC', () => {
  assert.equal(normalizeWordForCompare('  Sub\u2019sidy   Plan  '), "sub'sidy plan");
  assert.equal(cleanWordText('  New   York  '), 'New York');
  // Unicode NFC 正規化（e + combining acute vs é）
  assert.equal(normalizeWordForCompare('cafe\u0301'), normalizeWordForCompare('caf\u00e9'));

  // 重複檢查包含 level 1 與 due 為 null 的字，並支援 excludeId
  const list = [
    { id: 'aaa111222333', word: 'dormant', level: 1, due: null },
    { id: 'bbb111222333', word: "don't", level: 3, due: '2027-01-10' },
  ];
  assert.equal(findDuplicateWord(list, ' DORMANT ')?.id, 'aaa111222333');
  assert.equal(findDuplicateWord(list, 'don’t')?.id, 'bbb111222333');
  assert.equal(findDuplicateWord(list, 'don’t', { excludeId: 'bbb111222333' }), null);

  // generateWordId：12 碼小寫 hex，碰撞時自動重試
  let callIdx = 0;
  const fakeRandom = (buf) => {
    buf.fill(callIdx === 0 ? 0xaa : 0xab);
    callIdx += 1;
    return buf;
  };
  const id = generateWordId(['aaaaaaaaaaaa'], { getRandomValues: fakeRandom });
  assert.equal(id, 'abababababab');
  assert.match(id, /^[0-9a-f]{12}$/);

  // createNewWord 欄位與順序與 SPEC 完全一致
  const created = createNewWord(
    { word: '  Gadget  ' },
    '2027-01-10',
    { nowIso: '2027-01-10T10:00:00.000Z' },
  );
  assert.deepEqual(Object.keys(created), [
    'id', 'word', 'pos', 'meaning', 'example', 'similar', 'note',
    'detail', 'images', 'level', 'due', 'lastReviewed',
    'legacyErrorDate', 'createdAt', 'updatedAt', 'notionId',
  ]);
  assert.match(created.id, /^[0-9a-f]{12}$/);
  assert.equal(created.word, 'Gadget');
  assert.deepEqual(created.pos, []);
  assert.equal(created.meaning, '');
  assert.equal(created.example, '');
  assert.equal(created.similar, '');
  assert.equal(created.note, '');
  assert.equal(created.detail, '');
  assert.deepEqual(created.images, []);
  assert.equal(created.level, 2);
  assert.equal(created.due, '2027-01-11');
  assert.equal(created.lastReviewed, null);
  assert.equal(created.legacyErrorDate, null);
  assert.equal(created.createdAt, '2027-01-10T10:00:00.000Z');
  assert.equal(created.updatedAt, '2027-01-10T10:00:00.000Z');
  assert.equal(created.notionId, null);

  // applyWordEdit：只覆蓋改過的欄位，保留最新等級與日期
  const originalSnap = extractEditableSnapshot({
    word: 'foible', pos: ['n.'], meaning: '小毛病', example: '', similar: '', note: '', detail: '',
  });
  const latestFromSync = {
    id: 'sample00002', word: 'foible', pos: ['n.'], meaning: '小毛病',
    example: '', similar: '', note: '他機補的備註', detail: '', images: ['a.png'],
    level: 7, due: '2027-03-07', lastReviewed: '2027-01-10',
    legacyErrorDate: null, createdAt: null, updatedAt: '2027-01-10T10:01:00.000Z', notionId: 'n1',
  };
  const noChange = applyWordEdit(latestFromSync, originalSnap, { ...originalSnap }, '2027-01-10T10:02:00.000Z');
  assert.equal(noChange.changed, false);

  const edited = applyWordEdit(
    latestFromSync,
    originalSnap,
    { ...originalSnap, example: 'New example sentence.' },
    '2027-01-10T10:02:00.000Z',
  );
  assert.equal(edited.changed, true);
  assert.equal(edited.word.example, 'New example sentence.');
  assert.equal(edited.word.level, 7);
  assert.equal(edited.word.due, '2027-03-07');
  assert.equal(edited.word.note, '他機補的備註');
  assert.deepEqual(edited.word.images, ['a.png']);
  assert.equal(edited.word.updatedAt, '2027-01-10T10:02:00.000Z');
});

// ---------- AC-01 & AC-02 ----------

test('AC-01 & AC-02: 只填 gadget 儲存 → level 2、due 2027-01-11（不受自訂間隔表影響），清空並留在新增頁', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({
    mockGitHub: gh,
    initialDateIso: '2027-01-10T10:00:00.000Z',
    settingsOverride: { intervals: { 2: 3 } },
  });

  try {
    // 步驟 1：點「新增」
    await app.el('nav-add-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    // 步驟 2：輸入單字
    await app.setInputValue('word-form-word', 'gadget');
    // 步驟 3：按「儲存」
    await app.submitWordForm();

    const remoteWords = gh.getWords();
    assert.equal(remoteWords.length, 4);
    const added = remoteWords.find((w) => w.word === 'gadget');
    assert.ok(added);
    assert.match(added.id, /^[0-9a-f]{12}$/);
    assert.equal(added.level, 2);
    assert.equal(added.due, '2027-01-11'); // 固定 +1 天，不看自訂的 3 天
    assert.deepEqual(added.pos, []);
    assert.equal(added.meaning, '');
    assert.equal(added.example, '');
    assert.equal(added.similar, '');
    assert.equal(added.note, '');
    assert.equal(added.detail, '');
    assert.deepEqual(added.images, []);
    assert.equal(added.lastReviewed, null);
    assert.equal(added.legacyErrorDate, null);
    assert.equal(added.notionId, null);
    assert.equal(added.createdAt, added.updatedAt);

    // 留在新增畫面、欄位清空、顯示提示
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, '');
    assert.match(app.el('toast').textContent, /已新增「gadget」，明天開始複習/);
    // commit 訊息不可含單字內容
    assert.ok(!gh.getLastCommitMessage().includes('gadget'));
  } finally {
    app.cleanup();
  }
});

// ---------- AC-03 & AC-04 ----------

test('AC-03 & AC-04: 重複單字（subsidy / Subsidy / SUBSIDY）與空白單字都不可建立，且保留其他欄位', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('nav-add-btn').click();
    await app.el('word-form-more-toggle').click();
    await app.setInputValue('word-form-meaning', '我打的解釋');

    // AC-04：只有空白
    await app.setInputValue('word-form-word', '   ');
    await app.submitWordForm();
    assert.equal(app.el('word-form-error').classList.contains('hidden'), false);
    assert.match(app.el('word-form-error').textContent, /請輸入單字/);
    assert.equal(gh.getWords().length, 3);
    assert.equal(app.el('word-form-meaning').value, '我打的解釋');

    // AC-03：三種大小寫與空白變化
    for (const variant of ['subsidy', ' Subsidy ', 'SUBSIDY']) {
      await app.setInputValue('word-form-word', variant);
      await app.submitWordForm();
      assert.equal(app.el('word-form-error').classList.contains('hidden'), false);
      assert.match(app.el('word-form-error').textContent, /已存在/);
      assert.match(app.el('word-form-error').textContent, /Lv\. 3/);
      assert.match(app.el('word-form-error').textContent, /2027-01-08/);
      assert.match(app.el('word-form-error').textContent, /補助金/);
      assert.equal(gh.getWords().length, 3);
      assert.equal(app.el('word-form-meaning').value, '我打的解釋');
    }
  } finally {
    app.cleanup();
  }
});

// ---------- AC-05 ----------

test('AC-05: 填滿所有欄位並選兩個詞性，解釋含換行與中文，寫回一致且其他單字完全未變', async () => {
  const initial = makeFakeWords();
  const gh = createMockGitHub(initial);
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('nav-add-btn').click();
    await app.el('word-form-more-toggle').click();

    await app.setInputValue('word-form-word', '  ephemeral  ');
    await app.clickPosOption('adj.');
    await app.clickPosOption('n.');
    await app.setInputValue('word-form-meaning', '短暫的\n朝生暮死的事物');
    await app.setInputValue('word-form-example', 'Fame is ephemeral.');
    await app.setInputValue('word-form-similar', 'transient / fleeting');
    await app.setInputValue('word-form-note', '**字根** hemera = 一天');
    await app.submitWordForm();

    const remote = gh.getWords();
    assert.equal(remote.length, 4);
    assert.deepEqual(remote.slice(0, 3), initial);

    const added = remote[3];
    assert.equal(added.word, 'ephemeral');
    assert.deepEqual(added.pos, ['adj.', 'n.']);
    assert.equal(added.meaning, '短暫的\n朝生暮死的事物');
    assert.equal(added.example, 'Fame is ephemeral.');
    assert.equal(added.similar, 'transient / fleeting');
    assert.equal(added.note, '**字根** hemera = 一天');
    assert.equal(added.detail, '');
  } finally {
    app.cleanup();
  }
});

// ---------- AC-06 ----------

test('AC-06: 離線新增 → 關閉 App 再開 → 恢復網路，單字還在並成功寫回一次', async () => {
  const gh = createMockGitHub();
  const app1 = await mountApp({ mockGitHub: gh });

  try {
    gh.setOffline(true);
    await app1.setOnline(false);

    await app1.el('nav-add-btn').click();
    await app1.setInputValue('word-form-word', 'resilient');
    await app1.submitWordForm();

    // 離線應顯示待同步且尚未寫到遠端
    assert.equal(app1.el('sync-status-btn').dataset.state, 'pending');
    assert.match(app1.el('sync-status-text').textContent, /待同步 1/);
    assert.equal(gh.getPutCount(), 0);
    assert.equal(gh.getWords().length, 3);

    const persistedStorage = app1.storage;
    app1.cleanup();

    // 關閉 App 再開（仍離線，從本機快取＋pending 載入）
    const app2 = await mountApp({
      mockGitHub: gh,
      storage: persistedStorage,
      online: false,
    });

    try {
      // 重複檢查應認得離線新增的字
      await app2.el('nav-add-btn').click();
      await app2.setInputValue('word-form-word', 'RESILIENT');
      await app2.submitWordForm();
      assert.match(app2.el('word-form-error').textContent, /已存在/);

      // 恢復網路 → 自動同步寫回一次
      gh.setOffline(false);
      await app2.setOnline(true);
      await app2.flush();

      assert.equal(gh.getPutCount(), 1);
      const remote = gh.getWords();
      assert.equal(remote.filter((w) => w.word === 'resilient').length, 1);
      assert.equal(app2.el('sync-status-btn').dataset.state, 'synced');
    } finally {
      app2.cleanup();
    }
  } finally {
    app1.cleanup();
  }
});

// ---------- AC-07 ----------

test('AC-07: 同步進行中按儲存 → 目前同步完成後自動再同步，最後顯示「已同步」', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 先複習一張並手動觸發同步，卡在 PUT
    await app.el('remember-btn').click();
    const putGate = gh.pauseNextPut();
    const firstSyncPromise = app.el('sync-status-btn').click();
    await putGate.started;

    // 同步進行中切到新增並儲存新字
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'catalyst');
    await app.submitWordForm();

    // 放行第一次同步 → 應自動緊接著執行第二次同步把 catalyst 寫回
    putGate.release();
    await firstSyncPromise;
    await app.flush();

    assert.equal(gh.getPutCount(), 2);
    assert.ok(gh.getWords().some((w) => w.word === 'catalyst'));
    assert.equal(app.el('sync-status-btn').dataset.state, 'synced');
    assert.equal(app.el('sync-status-text').textContent, '已同步');
  } finally {
    app.cleanup();
  }
});

// ---------- AC-08 ----------

test('AC-08: 快速連按兩次儲存與寫入成功但回應中斷後重試，都只有一筆（同一個 id）', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'lucid');

    // 模擬寫入成功但回應中斷
    gh.failNextPutAfterWrite();

    // 快速連續觸發兩次提交
    await Promise.all([
      app.el('word-form').dispatchEvent('submit'),
      app.el('word-form').dispatchEvent('submit'),
    ]);
    await app.flush();

    // 遠端已寫入 1 筆，但前端以為失敗而保留 pending
    assert.equal(gh.getWords().filter((w) => w.word === 'lucid').length, 1);
    const firstId = gh.getWords().find((w) => w.word === 'lucid').id;

    // 再次同步重試 → 仍只有同一筆（相同 id）
    await app.el('sync-status-btn').click();
    await app.flush();

    const matches = gh.getWords().filter((w) => w.word === 'lucid');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].id, firstId);
    assert.equal(app.el('sync-status-btn').dataset.state, 'synced');
  } finally {
    app.cleanup();
  }
});

// ---------- AC-09 ----------

test('AC-09: 本機儲存空間不足時顯示失敗、保留輸入內容、不可顯示「已新增」', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('nav-add-btn').click();
    await app.el('word-form-more-toggle').click();
    await app.setInputValue('word-form-word', 'quaint');
    await app.setInputValue('word-form-meaning', '古雅的');

    app.storage.failKeys.add('vocab_app_v1_pending');
    await app.submitWordForm();

    assert.equal(app.el('word-form-error').classList.contains('hidden'), false);
    assert.match(app.el('word-form-error').textContent, /儲存/);
    assert.ok(!app.el('toast').textContent.includes('已新增'));
    // 輸入內容完整保留
    assert.equal(app.el('word-form-word').value, 'quaint');
    assert.equal(app.el('word-form-meaning').value, '古雅的');
    assert.equal(gh.getPutCount(), 0);
  } finally {
    app.cleanup();
  }
});

// ---------- AC-10 ----------

test('AC-10: 輸入到一半遇到同步完成、跨日回到前景、切到「今日」再回來，輸入內容都在且不被切走，複習快捷鍵不作用', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh, initialDateIso: '2027-01-10T10:00:00.000Z' });

  try {
    await app.el('nav-add-btn').click();
    await app.el('word-form-more-toggle').click();
    await app.setInputValue('word-form-word', 'serene');
    await app.setInputValue('word-form-meaning', '寧靜的');

    // 1. 同步完成不切畫面、不清輸入
    await app.el('sync-status-btn').click();
    await app.flush();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'serene');
    assert.equal(app.el('word-form-meaning').value, '寧靜的');

    // 2. 在新增畫面按複習快捷鍵不可影響複習進度
    await app.triggerKeydown('2', app.el('word-form-word'));
    await app.triggerKeydown(' ', app.el('word-form-word'));
    assert.equal(app.el('remaining-badge').textContent, '今日剩 3 張');

    // 3. 跨日回到前景不切畫面、不清輸入
    app.setDateIso('2027-01-11T09:00:00.000Z');
    await app.triggerVisibilityVisible();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'serene');
    assert.equal(app.el('word-form-meaning').value, '寧靜的');

    // 4. 切到「今日」再切回「新增」，輸入內容還在
    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    await app.el('nav-add-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'serene');
    assert.equal(app.el('word-form-meaning').value, '寧靜的');
  } finally {
    app.cleanup();
  }
});

// ---------- AC-11 ----------

test('AC-11: 複習 1 張 → 新增一個字 → 回「今日」，剩餘張數正確且仍可復原剛才那張', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 原本 3 張，複習第 1 張（subsidy）
    assert.equal(app.el('front-word').textContent, 'subsidy');
    await app.el('remember-btn').click();
    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');
    assert.equal(app.el('front-word').textContent, 'foible');

    // 切「新增」新增一個字
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'novice');
    await app.submitWordForm();

    // 切回「今日」
    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(app.el('undo-btn').classList.contains('hidden'), false);

    // 仍可復原剛才那張（subsidy）
    await app.el('undo-btn').click();
    assert.equal(app.el('remaining-badge').textContent, '今日剩 3 張');
    assert.equal(app.el('front-word').textContent, 'subsidy');
  } finally {
    app.cleanup();
  }
});

// ---------- AC-12 ----------

test('AC-12: 範例模式新增後切回 GitHub 模式同步，GitHub 不會有該單字', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh, mode: 'demo', token: '' });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'demo-only-word');
    await app.submitWordForm();
    assert.equal(gh.getPutCount(), 0);

    // 在設定填入權杖切回 GitHub 模式
    app.el('settings-token-input').value = 'test-fake-token';
    await app.el('settings-save-token-btn').click();
    await app.flush();

    assert.equal(gh.getWords().some((w) => w.word === 'demo-only-word'), false);
  } finally {
    app.cleanup();
  }
});

// ---------- AC-14 ----------

test('AC-14: 編輯卡片補上例句後儲存 → 回到同一張背面並顯示例句，等級日期與其他單字不變，剩餘張數不變，保留自訂詞性', async () => {
  const initial = makeFakeWords();
  initial[0].pos = ['n.', 'custom-tag'];
  initial[0].example = '';
  const gh = createMockGitHub(initial);
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 翻到背面並點「編輯」
    await app.el('flashcard').click();
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    await app.el('back-edit-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-more-fields').classList.contains('hidden'), false);
    // 既有非常規詞性 custom-tag 必須顯示在選項中且已選取
    const customBtn = app.el('word-form-pos-group').children.find((b) => b.textContent === 'custom-tag');
    assert.ok(customBtn);
    assert.equal(customBtn.getAttribute('aria-pressed'), 'true');

    // 補上例句並儲存
    await app.setInputValue('word-form-example', 'The policy offers a subsidy.');
    await app.submitWordForm();

    // 回到同一張卡片的背面，立即顯示例句
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('card-front').classList.contains('hidden'), true);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);
    assert.equal(app.el('back-word').textContent, 'subsidy');
    assert.equal(app.el('back-example').textContent, 'The policy offers a subsidy.');
    assert.equal(app.el('remaining-badge').textContent, '今日剩 3 張');

    // 遠端資料：level、due、custom-tag 與其他單字完全不變
    const remote = gh.getWords();
    assert.equal(remote[0].example, 'The policy offers a subsidy.');
    assert.equal(remote[0].level, 3);
    assert.equal(remote[0].due, '2027-01-08');
    assert.deepEqual(remote[0].pos, ['n.', 'custom-tag']);
    assert.deepEqual(remote.slice(1), initial.slice(1));
  } finally {
    app.cleanup();
  }
});

// ---------- AC-15 ----------

test('AC-15: 編輯 → 記得 → 復原 → 同步：等級和日期還原，例句還在，GitHub 內容一致', async () => {
  const initial = makeFakeWords();
  initial[0].example = '';
  const gh = createMockGitHub(initial);
  const app = await mountApp({ mockGitHub: gh });

  try {
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    await app.setInputValue('word-form-example', 'Edited example kept after undo.');
    await app.submitWordForm();

    // 按「記得」升級到 Lv.4
    app.advanceMs(2000);
    await app.el('remember-btn').click();
    await app.flush();

    // 按「復原」
    app.advanceMs(2000);
    await app.el('undo-btn').click();

    // 同步
    await app.el('sync-status-btn').click();
    await app.flush();

    const remoteSubsidy = gh.getWords().find((w) => w.id === 'sample00001');
    assert.equal(remoteSubsidy.level, 3);
    assert.equal(remoteSubsidy.due, '2027-01-08');
    assert.equal(remoteSubsidy.example, 'Edited example kept after undo.');
  } finally {
    app.cleanup();
  }
});

// ---------- AC-16 ----------

test('AC-16: 編輯途中他機更新同一個字的等級並同步進來，再儲存例句 → 保留新等級和日期並加上例句', async () => {
  const initial = makeFakeWords();
  initial[0].example = '';
  const gh = createMockGitHub(initial);
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 打開編輯畫面
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    await app.setInputValue('word-form-example', 'Added while syncing.');

    // 另一台裝置把 subsidy 更新為 Lv.5, due 2027-01-21 並同步進本機
    const otherDevice = gh.getWords();
    otherDevice[0].level = 5;
    otherDevice[0].due = '2027-01-21';
    otherDevice[0].lastReviewed = '2027-01-10';
    otherDevice[0].updatedAt = '2027-01-10T10:05:00.000Z';
    gh.setWords(otherDevice);

    app.advanceMs(6000);
    await app.el('sync-status-btn').click();
    await app.flush();

    // 編輯畫面不可被切走，輸入例句仍在
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-example').value, 'Added while syncing.');

    // 儲存例句
    app.advanceMs(2000);
    await app.submitWordForm();

    const remoteSubsidy = gh.getWords().find((w) => w.id === 'sample00001');
    assert.equal(remoteSubsidy.level, 5);
    assert.equal(remoteSubsidy.due, '2027-01-21');
    assert.equal(remoteSubsidy.example, 'Added while syncing.');
  } finally {
    app.cleanup();
  }
});

// ---------- AC-17 ----------

test('AC-17: 編輯時把 foible 改成 subsidy 或清空單字，都不可儲存並顯示原因', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 跳到第二張 foible
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'foible');

    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();

    // 改成 subsidy（與其他單字重複）
    await app.setInputValue('word-form-word', 'subsidy');
    await app.submitWordForm();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.match(app.el('word-form-error').textContent, /已存在/);

    // 清空單字
    await app.setInputValue('word-form-word', '   ');
    await app.submitWordForm();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.match(app.el('word-form-error').textContent, /請輸入單字/);
  } finally {
    app.cleanup();
  }
});

// ---------- AC-18 ----------

test('AC-18: 編輯後取消（畫面內確認）與沒修改就儲存，資料不變且無寫入', async () => {
  const initial = makeFakeWords();
  const gh = createMockGitHub(initial);
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 1. 開啟編輯沒修改就儲存 → 不寫入、回到背面
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    await app.submitWordForm();
    assert.equal(gh.getPutCount(), 0);
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    // 2. 修改後按取消 → 顯示畫面內確認橫幅，先點「繼續編輯」留在表單，再按取消點「放棄修改」回背面
    await app.el('back-edit-btn').click();
    await app.setInputValue('word-form-meaning', '暫時亂改');
    await app.el('word-form-cancel-btn').click();
    assert.equal(app.el('word-form-discard-banner').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);

    await app.el('word-form-discard-stay-btn').click();
    assert.equal(app.el('word-form-discard-banner').classList.contains('hidden'), true);
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);

    await app.el('word-form-cancel-btn').click();
    await app.el('word-form-discard-confirm-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '補助金');
    assert.equal(gh.getPutCount(), 0);
    assert.deepEqual(gh.getWords(), initial);
  } finally {
    app.cleanup();
  }
});

// ---------- Section 8 順手修正 & 導覽列顯示規則 ----------

test('順手修正：清除本機權杖後改間隔或重設預設仍停在設定畫面，且設定畫面隱藏底部導覽列', async () => {
  const gh = createMockGitHub();
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 連線時導覽列顯示
    assert.equal(app.el('bottom-nav').classList.contains('hidden'), false);

    // 清除本機權杖 → 切回 setup-view，隱藏底部導覽列
    await app.el('settings-open-btn').click();
    await app.el('settings-clear-token-btn').click();
    assert.equal(app.el('setup-view').classList.contains('hidden'), false);
    assert.equal(app.el('review-view').classList.contains('hidden'), true);
    assert.equal(app.el('bottom-nav').classList.contains('hidden'), true);

    // 再打開設定按「重設預設」與改間隔天數 → 畫面仍停在 setup-view
    await app.el('settings-open-btn').click();
    await app.el('settings-reset-intervals-btn').click();
    assert.equal(app.el('setup-view').classList.contains('hidden'), false);
    assert.equal(app.el('review-view').classList.contains('hidden'), true);

    const lv2Wrap = app.el('intervals-grid').children[0];
    const lv2Input = lv2Wrap.children[1];
    lv2Input.value = '4';
    await lv2Input.dispatchEvent('change');
    assert.equal(app.el('setup-view').classList.contains('hidden'), false);
    assert.equal(app.el('review-view').classList.contains('hidden'), true);
  } finally {
    app.cleanup();
  }
});
