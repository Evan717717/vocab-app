import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { base64ToUtf8, syncPendingToGitHub, utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const samplePath = path.resolve(__dirname, '../samples/words.sample.json');
const sampleWordsRaw = fs.readFileSync(samplePath, 'utf8');
const sampleWords = JSON.parse(sampleWordsRaw);

let importSeq = 0;

/**
 * 輕量級假 DOM，足以驅動 js/app.js 的所有事件與畫面狀態驗證。
 */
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

function makeFakeWords() {
  return [
    {
      id: 'w001',
      word: 'alpha',
      pos: ['n.'],
      meaning: '最初解釋 A',
      example: 'Alpha example.',
      similar: '',
      note: '',
      detail: '',
      images: [],
      level: 3,
      due: '2027-01-08',
      lastReviewed: null,
      legacyErrorDate: null,
      createdAt: null,
      updatedAt: '2027-01-01T00:00:00Z',
      notionId: null,
    },
    {
      id: 'w002',
      word: 'beta',
      pos: ['n.'],
      meaning: '最初解釋 B',
      example: 'Beta example.',
      similar: '',
      note: '',
      detail: '',
      images: [],
      level: 5,
      due: '2027-01-09',
      lastReviewed: null,
      legacyErrorDate: null,
      createdAt: null,
      updatedAt: '2027-01-01T00:00:00Z',
      notionId: null,
    },
  ];
}

/**
 * 建立模擬 GitHub Contents API 伺服器（純記憶體，僅用假資料）。
 */
function createMockGitHub(initialWords, { validTokens = ['valid-token-1'] } = {}) {
  let remoteText = JSON.stringify(initialWords, null, 1);
  let shaSeq = 1;
  let sha = `sha-${shaSeq}`;
  let offline = false;
  let putGate = null;
  const putHistory = [];
  const getHistory = [];

  let failNextPutAfterWriteFlag = false;

  const mock = {
    getWords() {
      return JSON.parse(remoteText);
    },
    getRawText() {
      return remoteText;
    },
    setWords(words) {
      remoteText = JSON.stringify(words, null, 1);
      sha = `sha-${++shaSeq}`;
    },
    setOffline(val) {
      offline = Boolean(val);
    },
    pauseNextPut() {
      let release;
      let startedResolve;
      const started = new Promise((r) => { startedResolve = r; });
      const gate = new Promise((r) => { release = r; });
      putGate = { gate, release, startedResolve };
      return { started, release };
    },
    failNextPutAfterWrite() {
      failNextPutAfterWriteFlag = true;
    },
    putHistory,
    getHistory,
    async fetch(url, options = {}) {
      const urlStr = String(url);
      if (urlStr.includes('samples/words.sample.json')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return structuredClone(sampleWords);
          },
        };
      }

      if (offline) {
        throw new TypeError('Failed to fetch (offline)');
      }

      const auth = options.headers?.Authorization || '';
      const token = auth.replace(/^Bearer\s+/i, '');
      if (!validTokens.includes(token)) {
        return {
          ok: false,
          status: 401,
          async json() {
            return { message: 'Bad credentials' };
          },
        };
      }

      const method = (options.method || 'GET').toUpperCase();
      if (method === 'GET' && urlStr.includes('/contents/words.json')) {
        getHistory.push({ token, sha });
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              sha,
              encoding: 'base64',
              content: utf8ToBase64(remoteText),
            };
          },
        };
      }

      if (method === 'PUT' && urlStr.includes('/contents/words.json')) {
        if (putGate) {
          const currentGate = putGate;
          putGate = null;
          currentGate.startedResolve();
          await currentGate.gate;
        }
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
        const decoded = base64ToUtf8(body.content);
        remoteText = decoded;
        sha = `sha-${++shaSeq}`;
        putHistory.push({
          token,
          message: body.message,
          rawText: decoded,
          words: JSON.parse(decoded),
          sha,
        });
        if (failNextPutAfterWriteFlag) {
          failNextPutAfterWriteFlag = false;
          throw new TypeError('Network connection lost after server write');
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { content: { sha } };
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
    },
  };

  return mock;
}

/**
 * 掛載假瀏覽器環境並載入全新的 app.js 實例。
 */
async function mountApp({
  mockGitHub,
  initialDateIso = '2027-01-10T10:00:00.000Z',
  token = 'valid-token-1',
  mode = 'github',
  storageSeed = {},
  existingStorage = null,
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
  let currentMs = RealDate.parse(initialDateIso);

  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) {
        super(currentMs);
      } else {
        super(...args);
      }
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
    // 關閉動畫以便 handleDecision 同步前進，避免 190ms setTimeout 競爭
    storage.setItem('vocab_app_v1_settings', JSON.stringify({
      accent: 'en-US',
      rate: 1.0,
      sound: false,
      animations: false,
    }));
    for (const [k, v] of Object.entries(storageSeed)) {
      storage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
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
    'back-sense-reveal-btn', 'back-meaning', 'back-example-section', 'back-example', 'back-speak-example-btn',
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

  const docListeners = new Map();
  const winListeners = new Map();

  const fakeDocument = {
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
    async dispatchEvent(type, ev = {}) {
      const list = docListeners.get(type) || [];
      await Promise.all(list.map((fn) => fn(ev)));
    },
  };

  const fakeWindow = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    async dispatchEvent(type, ev = {}) {
      const list = winListeners.get(type) || [];
      await Promise.all(list.map((fn) => fn(ev)));
    },
    getSelection() {
      return { toString: () => '' };
    },
  };

  globalThis.document = fakeDocument;
  globalThis.window = fakeWindow;
  globalThis.location = { protocol: 'https:' };
  globalThis.fetch = mockGitHub.fetch.bind(mockGitHub);

  await import(`../js/app.js?test=${++importSeq}`);
  // 等待 init() 內部的非同步讀取完成
  await flushPromises();

  function getActiveView() {
    for (const id of ['setup-view', 'loading-view', 'review-view', 'done-view']) {
      if (!elements.get(id).classList.contains('hidden')) return id;
    }
    return null;
  }

  return {
    el(id) {
      return elements.get(id);
    },
    storage,
    document: fakeDocument,
    window: fakeWindow,
    getActiveView,
    setNow(iso) {
      currentMs = RealDate.parse(iso);
    },
    advanceMs(ms) {
      currentMs += ms;
    },
    async flush() {
      await flushPromises();
    },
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

async function flushPromises(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

// ============================================================================
// 問題 1：同步後 / 同步進行中按「復原」要帶新 updatedAt 寫回；他機更新不覆蓋並提示
// ============================================================================

test('Issue 1a: 同步後按「復原最後一張」會帶新 updatedAt 放進待同步佇列，下次同步寫回遠端', async () => {
  const oneWord = [makeFakeWords()[0]]; // alpha, level 3, due 2027-01-08
  const gh = createMockGitHub(oneWord);
  const app = await mountApp({ mockGitHub: gh });

  try {
    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('front-word').textContent, 'alpha');

    // 最後一張按「記得」→ 觸發自動同步，遠端變成 level 4
    await app.el('remember-btn').click();
    await app.flush();

    assert.equal(app.getActiveView(), 'done-view');
    assert.equal(gh.getWords()[0].level, 4);
    const syncedUpdatedAt = gh.getWords()[0].updatedAt;

    // 時間前進 5 秒後按「復原最後一張」
    app.advanceMs(5000);
    await app.el('done-undo-btn').click();
    await app.flush();

    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('front-word').textContent, 'alpha');
    assert.equal(app.el('front-level').textContent, 'Lv. 3');
    // 應顯示待同步 1（不能顯示「已同步」）
    assert.equal(app.el('sync-status-btn').dataset.state, 'pending');

    // 按同步 → 遠端應寫回 level 3 且 updatedAt 比先前同步更新
    await app.el('sync-status-btn').click();
    await app.flush();

    const remoteAfterUndo = gh.getWords()[0];
    assert.equal(remoteAfterUndo.level, 3);
    assert.equal(remoteAfterUndo.due, '2027-01-08');
    assert.ok(Date.parse(remoteAfterUndo.updatedAt) > Date.parse(syncedUpdatedAt));
  } finally {
    app.cleanup();
  }
});

test('Issue 1b: 同步進行中按「復原最後一張」，復原結果保留在待同步佇列並於下次同步寫回', async () => {
  const oneWord = [makeFakeWords()[0]];
  const gh = createMockGitHub(oneWord);
  const app = await mountApp({ mockGitHub: gh });

  try {
    const putGate = gh.pauseNextPut();

    // 最後一張按「記得」→ 觸發自動同步，卡在 PUT 進行中
    await app.el('remember-btn').click();
    await putGate.started;

    // 同步進行中，時間前進 3 秒並按「復原最後一張」
    app.advanceMs(3000);
    await app.el('done-undo-btn').click();

    // 讓進行中的 PUT 完成（遠端寫入 level 4）
    putGate.release();
    await app.flush();

    assert.equal(gh.getWords()[0].level, 4);
    // 畫面仍應為待同步狀態（復原項目不能被剛完成的同步清掉）
    assert.equal(app.el('sync-status-btn').dataset.state, 'pending');

    // 再次同步 → 遠端應被復原回 level 3
    await app.el('sync-status-btn').click();
    await app.flush();

    assert.equal(gh.getWords()[0].level, 3);
    assert.equal(gh.getWords()[0].due, '2027-01-08');
  } finally {
    app.cleanup();
  }
});

test('Issue 1c: 復原前該字已被另一台裝置更新，同步時不覆蓋遠端並提示使用者', async () => {
  const oneWord = [makeFakeWords()[0]];
  const gh = createMockGitHub(oneWord);
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 本機按「記得」並自動同步（T = 10:00:00）
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(gh.getWords()[0].level, 4);

    // 另一台裝置在 10:00:10 把該字改成 level 2 且修改了解釋
    const otherDeviceWords = gh.getWords();
    otherDeviceWords[0].level = 2;
    otherDeviceWords[0].meaning = '另一台裝置的新解釋';
    otherDeviceWords[0].due = '2027-01-11';
    otherDeviceWords[0].updatedAt = '2027-01-10T10:00:10.000Z';
    gh.setWords(otherDeviceWords);

    // 本機在 10:00:20 按「復原最後一張」再同步
    app.setNow('2027-01-10T10:00:20.000Z');
    await app.el('done-undo-btn').click();
    await app.el('sync-status-btn').click();
    await app.flush();

    // 遠端不可被復原覆蓋，必須保留另一台裝置的版本
    const remoteFinal = gh.getWords()[0];
    assert.equal(remoteFinal.level, 2);
    assert.equal(remoteFinal.meaning, '另一台裝置的新解釋');
    assert.equal(remoteFinal.due, '2027-01-11');
    // 必須提示使用者
    assert.match(app.el('toast').textContent, /其他裝置|另一台|未覆蓋/);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// 問題 2：範例模式與 GitHub 模式完全隔離，範例資料絕不寫入 vocab-data
// ============================================================================

test('Issue 2: 範例模式複習後切回 GitHub 填入權杖並同步，遠端不會出現 sample00001', async () => {
  const realWords = makeFakeWords();
  const gh = createMockGitHub(realWords);
  const app = await mountApp({ mockGitHub: gh, token: '', mode: 'demo' });

  try {
    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('front-word').textContent, 'subsidy');

    // 在範例模式按「記得」
    await app.el('remember-btn').click();
    await app.flush();

    // 打開設定填入真實權杖並儲存同步
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'valid-token-1';
    await app.el('settings-save-token-btn').click();
    await app.flush();

    // 遠端絕不可包含 sample00001，且不應該把範例資料 PUT 到 GitHub
    const remoteIds = gh.getWords().map((w) => w.id);
    assert.ok(!remoteIds.includes('sample00001'), `Remote unexpectedly contains sample00001: ${remoteIds}`);
    assert.deepEqual(remoteIds, ['w001', 'w002']);
    // 切到 GitHub 模式後，復原按鈕不應出現範例模式的 subsidy
    assert.ok(app.el('undo-btn').classList.contains('hidden'));
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// 問題 3：切到範例模式並重置範例，不得刪掉還沒同步的真實複習結果
// ============================================================================

test('Issue 3: 離線複習真實單字 → 切範例模式做完並重設 → 切回 GitHub，真實待同步結果仍在並能寫回', async () => {
  const realWords = makeFakeWords();
  const gh = createMockGitHub(realWords);
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 離線並複習一張真實單字（alpha: Lv.3 -> Lv.4）
    gh.setOffline(true);
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.el('sync-status-btn').dataset.state, 'pending');

    // 切換到範例模式
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'subsidy');

    // 做完 3 張範例卡
    await app.el('remember-btn').click();
    await app.el('remember-btn').click();
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.getActiveView(), 'done-view');

    // 在範例模式完成頁按「立即同步並重新檢查」（會重置範例資料）
    await app.el('done-sync-btn').click();
    await app.flush();

    // 恢復連線，切回 GitHub 模式
    gh.setOffline(false);
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'valid-token-1';
    await app.el('settings-save-token-btn').click();
    await app.flush();

    // 原本離線複習的 alpha 必須還在並成功寫回 GitHub（Lv.4）
    const remoteAlpha = gh.getWords().find((w) => w.id === 'w001');
    assert.equal(remoteAlpha.level, 4);
    assert.equal(remoteAlpha.due, '2027-01-15');
    // 且沒有範例資料混進去
    assert.equal(gh.getWords().some((w) => w.id.startsWith('sample')), false);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// 問題 4：同步後更新待複習清單與目前卡片，不以舊卡片覆蓋另一台裝置修改
// ============================================================================

test('Issue 4: 同步後更新 dueQueue 與畫面卡片，移除不到期卡片，不覆蓋他機修改', async () => {
  const words = [
    ...makeFakeWords(),
    {
      id: 'w003',
      word: 'gamma',
      pos: ['n.'],
      meaning: '原本到期 C',
      example: '',
      similar: '',
      note: '',
      detail: '',
      images: [],
      level: 6,
      due: '2027-01-05',
      lastReviewed: null,
      legacyErrorDate: null,
      createdAt: null,
      updatedAt: '2027-01-01T00:00:00Z',
      notionId: null,
    },
  ];
  const gh = createMockGitHub(words);
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 複習 alpha → 目前畫面上應為 beta (Lv.5, 最初解釋 B)
    await app.el('remember-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'beta');
    assert.equal(app.el('front-level').textContent, 'Lv. 5');

    // 另一台裝置：把 beta 改成 Lv.2 且改了解釋；把 gamma 改成未來到期（不再到期）
    const remoteWords = gh.getWords();
    const remoteBeta = remoteWords.find((w) => w.id === 'w002');
    remoteBeta.level = 2;
    remoteBeta.meaning = '他機更新後的解釋 B';
    remoteBeta.updatedAt = '2027-01-10T10:05:00.000Z';
    const remoteGamma = remoteWords.find((w) => w.id === 'w003');
    remoteGamma.due = '2027-02-01';
    remoteGamma.updatedAt = '2027-01-10T10:05:00.000Z';
    gh.setWords(remoteWords);

    // 本機按同步
    app.setNow('2027-01-10T10:06:00.000Z');
    await app.el('sync-status-btn').click();
    await app.flush();

    // 畫面上的 beta 必須立刻更新為 Lv.2 與新解釋，且 gamma 已移除（今日剩 1 張）
    assert.equal(app.el('front-word').textContent, 'beta');
    assert.equal(app.el('front-level').textContent, 'Lv. 2');
    assert.equal(app.el('remaining-badge').textContent, '今日剩 1 張');
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '他機更新後的解釋 B');

    // 接著複習 beta（按「記得」→ Lv.2 升 Lv.3，且保留「他機更新後的解釋 B」）
    app.setNow('2027-01-10T10:07:00.000Z');
    await app.el('remember-btn').click();
    await app.flush();

    const finalBeta = gh.getWords().find((w) => w.id === 'w002');
    assert.equal(finalBeta.level, 3);
    assert.equal(finalBeta.meaning, '他機更新後的解釋 B');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// 問題 5：每次按記得／忘了用當下日期；回到前景且日期變了先同步並重建今日清單
// ============================================================================

test('Issue 5a: 1/10 開啟 App、隔兩天 1/12 直接按「忘了」，使用 2027-01-12 計算 due 與 lastReviewed', async () => {
  const gh = createMockGitHub([makeFakeWords()[0]]);
  const app = await mountApp({
    mockGitHub: gh,
    initialDateIso: '2027-01-10T22:00:00.000Z',
  });

  try {
    // 兩天後（沒有觸發任何重建清單）直接按「忘了」
    app.setNow('2027-01-12T08:00:00.000Z');
    await app.el('forgot-btn').click();
    await app.flush();

    const remoteAlpha = gh.getWords()[0];
    assert.equal(remoteAlpha.level, 2);
    assert.equal(remoteAlpha.lastReviewed, '2027-01-12');
    assert.equal(remoteAlpha.due, '2027-01-13');
  } finally {
    app.cleanup();
  }
});

test('Issue 5b: App 回到前景且日期已變，連線時先同步再重建清單；離線時用本機資料重建', async () => {
  const words = [
    {
      ...makeFakeWords()[0],
      level: 3,
      due: '2027-01-12', // 1/10 還沒到期，1/12 才到期
    },
  ];
  const gh = createMockGitHub(words);
  const app = await mountApp({
    mockGitHub: gh,
    initialDateIso: '2027-01-10T22:00:00.000Z',
  });

  try {
    // 1/10 沒有到期字 → done-view
    assert.equal(app.getActiveView(), 'done-view');

    // 遠端在 1/11 修改了 alpha 的解釋
    const updatedRemote = gh.getWords();
    updatedRemote[0].meaning = '隔天同步到的新解釋';
    updatedRemote[0].updatedAt = '2027-01-11T12:00:00.000Z';
    gh.setWords(updatedRemote);

    // 1/12 回到前景（visibilitychange -> visible）
    app.setNow('2027-01-12T08:00:00.000Z');
    app.document.visibilityState = 'visible';
    await app.document.dispatchEvent('visibilitychange');
    await app.flush();

    // 應該已同步最新資料並重建今日清單
    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('front-word').textContent, 'alpha');
    await app.el('back-sense-reveal-btn').click();
    assert.equal(app.el('back-meaning').textContent, '隔天同步到的新解釋');

    // 測試離線跨日回到前景（pageshow）：先把 alpha 改成明天（1/13）到期並離線
    await app.el('forgot-btn').click(); // due -> 2027-01-13
    await app.flush();
    assert.equal(app.getActiveView(), 'done-view');

    gh.setOffline(true);
    app.setNow('2027-01-13T08:00:00.000Z');
    await app.window.dispatchEvent('pageshow');
    await app.flush();

    // 離線也應用本機資料重建出 1/13 到期的 alpha
    assert.equal(app.getActiveView(), 'review-view');
    assert.equal(app.el('front-word').textContent, 'alpha');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// 問題 6：設定存錯權杖不覆蓋舊權杖、不卡在載入畫面、回到原畫面並顯示原因
// ============================================================================

test('Issue 6: 設定裡填入無效權杖（401）並儲存，保留舊權杖、回到原畫面並顯示錯誤原因', async () => {
  const gh = createMockGitHub(makeFakeWords(), { validTokens: ['valid-token-1'] });
  const app = await mountApp({ mockGitHub: gh, token: 'valid-token-1' });

  try {
    assert.equal(app.getActiveView(), 'review-view');

    // 開啟設定並填無效權杖
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'invalid-token-401';
    await app.el('settings-save-token-btn').click();
    await app.flush();

    // 舊權杖必須保留
    assert.equal(app.storage.getItem('vocab_app_v1_token'), 'valid-token-1');
    // 必須回到原畫面 review-view，不能卡在 loading-view
    assert.equal(app.getActiveView(), 'review-view');
    // 必須顯示錯誤原因
    assert.match(app.el('toast').textContent, /無效|過期|401|失敗/);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// 問題 7：寫回 words.json 用 1 格縮排、檔尾不加換行，只改一個字時 diff 只含該字
// ============================================================================

test('Issue 7: syncPendingToGitHub 寫回 words.json 使用 1 格縮排且檔尾無換行，單字修改僅影響該字行', async () => {
  const words = makeFakeWords();
  const gh = createMockGitHub(words);
  const originalRaw = gh.getRawText();
  assert.ok(!originalRaw.endsWith('\n'), '原始格式檔尾無換行');

  const savedFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch.bind(gh);

  try {
    const updatedAlpha = {
      ...words[0],
      level: 4,
      due: '2027-01-15',
      lastReviewed: '2027-01-10',
      updatedAt: '2027-01-10T10:00:00.000Z',
    };

    await syncPendingToGitHub('valid-token-1', { w001: updatedAlpha });

    const writtenRaw = gh.getRawText();
    // 檔尾不能有換行
    assert.equal(writtenRaw.endsWith('\n'), false, '檔尾不應加上換行');
    // 應與 1 格縮排 JSON 完全一致
    const expectedRaw = JSON.stringify([updatedAlpha, words[1]], null, 1);
    assert.equal(writtenRaw, expectedRaw);

    // 逐行 diff：只有 alpha 的 level/due/lastReviewed/updatedAt 4 行有變動，beta 的所有行完全不動
    const oldLines = originalRaw.split('\n');
    const newLines = writtenRaw.split('\n');
    assert.equal(oldLines.length, newLines.length);
    const changedLines = [];
    for (let i = 0; i < oldLines.length; i += 1) {
      if (oldLines[i] !== newLines[i]) {
        changedLines.push({ line: i + 1, before: oldLines[i], after: newLines[i] });
      }
    }
    assert.equal(changedLines.length, 4, `預期僅 4 個欄位行變動，實際變動 ${changedLines.length} 行`);
    assert.ok(changedLines.every((c) => /"(level|due|lastReviewed|updatedAt)"/.test(c.after)));
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ============================================================================
// 複審問題 A～D
// ============================================================================

function makeTwelveFakeWords() {
  return Array.from({ length: 12 }, (_, idx) => {
    const n = String(idx + 1).padStart(2, '0');
    return {
      id: `real${n}`,
      word: `word${n}`,
      pos: ['n.'],
      meaning: `測試解釋 ${n}`,
      example: `Example ${n}.`,
      similar: '',
      note: '',
      detail: '',
      images: [],
      level: 3,
      due: '2027-01-08',
      lastReviewed: null,
      legacyErrorDate: null,
      createdAt: null,
      updatedAt: '2027-01-01T00:00:00Z',
      notionId: null,
    };
  });
}

test('Issue A: 同步進行中複習第 11 張並切到範例模式，同步完成不污染遠端、不丟第 11 張、不覆蓋範例畫面', async () => {
  const twelveWords = makeTwelveFakeWords();
  const gh = createMockGitHub(twelveWords);
  const app = await mountApp({ mockGitHub: gh });

  try {
    const putGate = gh.pauseNextPut();

    // 連按 10 次「記得」觸發批次自動同步，PUT 暫停中
    for (let i = 0; i < 10; i += 1) {
      app.advanceMs(1000);
      await app.el('remember-btn').click();
    }
    await putGate.started;

    // 同步進行中再複習第 11 張（word11）
    assert.equal(app.el('front-word').textContent, 'word11');
    app.advanceMs(1000);
    await app.el('remember-btn').click();

    // 切換到範例模式並按一次「記得」（subsidy）
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.flush();
    assert.equal(app.el('front-word').textContent, 'subsidy');

    app.advanceMs(1000);
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'foible');

    // 讓進行中的 GitHub 同步完成
    putGate.release();
    await app.flush();

    // 檢查 1：範例畫面不可出現真實單字，仍維持範例模式與 foible
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(app.el('sync-status-btn').dataset.state, 'demo');

    // 切回 GitHub（「儲存權杖並同步」）
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'valid-token-1';
    await app.el('settings-save-token-btn').click();
    await app.flush();

    const remoteWords = gh.getWords();
    // 檢查 2：遠端沒有範例資料
    assert.equal(
      remoteWords.some((w) => String(w.id).startsWith('sample')),
      false,
      `遠端不應包含範例資料：${remoteWords.map((w) => w.id).join(', ')}`,
    );
    // 檢查 3：同步中複習的第 11 張（word11）結果仍在並已寫回遠端（Lv.3 -> Lv.4）
    const remoteWord11 = remoteWords.find((w) => w.id === 'real11');
    assert.equal(remoteWord11.level, 4);
    assert.equal(remoteWord11.due, '2027-01-15');
  } finally {
    app.cleanup();
  }
});

test('Issue B: 離線按「記得」→ 恢復網路並用「儲存權杖並同步」完成同步 → 按復原 → 同步寫回遠端', async () => {
  const gh = createMockGitHub(makeFakeWords());
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 離線對 alpha（Lv.3, due 2027-01-08）按「記得」
    gh.setOffline(true);
    app.advanceMs(1000);
    await app.el('remember-btn').click();
    await app.flush();

    // 恢復網路，透過設定「儲存權杖並同步」完成同步（遠端變成 Lv.4）
    gh.setOffline(false);
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'valid-token-1';
    await app.el('settings-save-token-btn').click();
    await app.flush();

    assert.equal(gh.getWords().find((w) => w.id === 'w001').level, 4);

    // 按復原 → 應放入待同步佇列，同步後遠端寫回 Lv.3
    app.advanceMs(5000);
    await app.el('undo-btn').click();
    assert.equal(app.el('sync-status-btn').dataset.state, 'pending');

    await app.el('sync-status-btn').click();
    await app.flush();

    const remoteAlpha = gh.getWords().find((w) => w.id === 'w001');
    assert.equal(remoteAlpha.level, 3);
    assert.equal(remoteAlpha.due, '2027-01-08');
  } finally {
    app.cleanup();
  }
});

test('Issue C: 伺服器已寫入但回應中斷後按「復原」，下次同步仍能寫回遠端', async () => {
  const gh = createMockGitHub([makeFakeWords()[0]]);
  const app = await mountApp({ mockGitHub: gh });

  try {
    // 模擬伺服器寫入成功，但回應途中斷線
    gh.failNextPutAfterWrite();

    app.advanceMs(1000);
    await app.el('remember-btn').click();
    await app.flush();

    // 伺服器實際上已經寫成 Lv.4，但前端收到連線失敗
    assert.equal(gh.getWords()[0].level, 4);
    assert.equal(app.el('sync-status-btn').dataset.state, 'error');

    // 使用者按「復原最後一張」並再次同步
    app.advanceMs(5000);
    await app.el('done-undo-btn').click();
    assert.equal(app.el('sync-status-btn').dataset.state, 'pending');

    await app.el('sync-status-btn').click();
    await app.flush();

    // 遠端必須被寫回原本的 Lv.3 與 due 2027-01-08
    const remoteAlpha = gh.getWords()[0];
    assert.equal(remoteAlpha.level, 3);
    assert.equal(remoteAlpha.due, '2027-01-08');
  } finally {
    app.cleanup();
  }
});

test('Issue D: 跨日後回到前景重建清單時清空 GitHub 復原紀錄，且復原不產生重複卡片', async () => {
  const gh = createMockGitHub(makeFakeWords()); // alpha (Lv.3, due 01-08), beta (Lv.5, due 01-09)
  const app = await mountApp({
    mockGitHub: gh,
    initialDateIso: '2027-01-10T22:00:00.000Z',
  });

  try {
    // 1/10 對 alpha 按「忘了」→ Lv.2, due 2027-01-11
    await app.el('forgot-btn').click();
    await app.flush();
    assert.equal(app.el('undo-btn').classList.contains('hidden'), false);

    // 1/11 回到前景（visibilitychange -> visible），alpha 與 beta 都到期（共 2 張）
    app.setNow('2027-01-11T08:00:00.000Z');
    app.document.visibilityState = 'visible';
    await app.document.dispatchEvent('visibilitychange');
    await app.flush();

    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');
    // 跨日重建清單後，GitHub 模式的復原紀錄必須已清空（按鈕隱藏）
    assert.equal(app.el('undo-btn').classList.contains('hidden'), true);

    // 就算嘗試點擊復原按鈕，也不得把舊 alpha 重複放回清單變成 3 張
    await app.el('undo-btn').click();
    assert.equal(app.el('remaining-badge').textContent, '今日剩 2 張');
  } finally {
    app.cleanup();
  }
});
