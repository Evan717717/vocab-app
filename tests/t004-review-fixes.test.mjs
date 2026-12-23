import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';
import {
  buildAutofillStatusMessage,
  clearLocalDictCache,
  getDictShardKey,
  lookupLocalDict,
  lookupWordAutofill,
} from '../js/autofill.js';
import {
  dedupeLineTerms,
  getDictShardKey as buildDictShardKey,
} from '../tools/build_dict.mjs';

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

function createMockNetwork({
  initialWords = JSON.parse(sampleWordsRaw),
  dictHandler = null,
  freeDictHandler = null,
} = {}) {
  let words = JSON.parse(JSON.stringify(initialWords));
  let shaSeq = 1;
  let sha = 'sha-v1';
  const freeDictCalls = [];

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    const method = (options.method || 'GET').toUpperCase();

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

    if (urlStr.includes('/contents/words.json')) {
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
        words = JSON.parse(base64ToUtf8(body.content));
        shaSeq += 1;
        sha = `sha-v${shaSeq}`;
        return { ok: true, status: 200, async json() { return { content: { sha } }; } };
      }
    }

    throw new Error(`Unexpected URL: ${urlStr}`);
  };

  return {
    fetchImpl,
    getWords: () => words,
    getFreeDictCalls: () => freeDictCalls,
  };
}

function createFakeDom() {
  const elements = new Map();
  const defs = [
    ['remaining-badge', 'span'], ['streak-badge', 'span', ['hidden']],
    ['sync-status-btn', 'button'], ['sync-status-text', 'span'],
    ['settings-open-btn', 'button'], ['progress-track', 'div'], ['progress-fill', 'div'],
    ['toast', 'div', ['hidden']],
    ['setup-view', 'section', ['hidden']], ['setup-form', 'form'], ['setup-token-input', 'input'],
    ['setup-toggle-token', 'button'], ['setup-error', 'p', ['hidden']],
    ['setup-submit-btn', 'button'], ['setup-demo-btn', 'button'],
    ['loading-view', 'section', ['hidden']], ['loading-text', 'p'],
    ['review-view', 'section', ['hidden']], ['flashcard', 'article'],
    ['card-front', 'div'], ['card-back', 'div', ['hidden']],
    ['front-level', 'span'], ['front-due', 'span'], ['front-word', 'h1'],
    ['front-pos', 'div'], ['front-speak-btn', 'button'],
    ['back-word', 'h2'], ['back-pos', 'div'], ['back-level', 'span'],
    ['back-edit-btn', 'button'], ['back-speak-word-btn', 'button'],
    ['back-meaning', 'p'], ['back-example-section', 'div', ['hidden']],
    ['back-example', 'div'], ['back-speak-example-btn', 'button'],
    ['back-similar-section', 'div', ['hidden']], ['back-similar', 'p'],
    ['back-note-section', 'div', ['hidden']], ['back-note', 'div'],
    ['back-detail-section', 'div', ['hidden']], ['back-detail', 'div'],
    ['undo-btn', 'button', ['hidden']], ['undo-label', 'span'],
    ['forgot-btn', 'button'], ['forgot-hint', 'span'],
    ['remember-btn', 'button'], ['remember-hint', 'span'],
    ['done-view', 'section', ['hidden']], ['done-summary', 'p'],
    ['done-undo-btn', 'button', ['hidden']], ['done-sync-btn', 'button'],
    ['word-form-view', 'section', ['hidden']], ['word-form-title', 'h1'],
    ['word-form-subtitle', 'span'], ['word-form', 'form'],
    ['word-form-word', 'input'],
    ['word-form-autofill-btn', 'button'],
    ['word-form-autofill-status', 'p', ['hidden']],
    ['word-form-error', 'div', ['hidden']],
    ['word-form-more-toggle', 'button'], ['word-form-more-toggle-text', 'span'],
    ['word-form-more-fields', 'div', ['hidden']],
    ['word-form-pos-autofill-badge', 'span', ['hidden']],
    ['word-form-meaning-autofill-badge', 'span', ['hidden']],
    ['word-form-example-autofill-badge', 'span', ['hidden']],
    ['word-form-similar-autofill-badge', 'span', ['hidden']],
    ['word-form-example-picker', 'div', ['hidden']],
    ['word-form-example-list', 'div'],
    ['word-form-pos-group', 'div'], ['word-form-meaning', 'textarea'],
    ['word-form-example', 'textarea'], ['word-form-similar', 'textarea'],
    ['word-form-note', 'textarea'], ['word-form-detail-group', 'div', ['hidden']],
    ['word-form-detail', 'textarea'],
    ['word-form-discard-banner', 'div', ['hidden']],
    ['word-form-discard-stay-btn', 'button'], ['word-form-discard-confirm-btn', 'button'],
    ['word-form-cancel-btn', 'button', ['hidden']], ['word-form-save-btn', 'button'],
    ['bottom-nav', 'nav', ['hidden']], ['nav-today-btn', 'button'], ['nav-add-btn', 'button'],
    ['settings-modal', 'div', ['hidden']], ['settings-close-btn', 'button'],
    ['settings-mode-label', 'div'], ['settings-pending-label', 'div'],
    ['settings-last-sync-label', 'div'], ['settings-token-input', 'input'],
    ['settings-toggle-token', 'button'], ['settings-save-token-btn', 'button'],
    ['settings-sync-now-btn', 'button'], ['settings-demo-btn', 'button'],
    ['settings-clear-token-btn', 'button'], ['setting-accent', 'select'],
    ['setting-rate', 'select'], ['setting-sound', 'input'], ['setting-animations', 'input'],
    ['settings-reset-intervals-btn', 'button'], ['intervals-grid', 'div'],
  ];

  for (const [id, tag, classes = []] of defs) {
    const el = new FakeElement(tag, id);
    if (classes.length) el.classList.add(...classes);
    elements.set(id, el);
  }
  elements.get('word-form-more-toggle').setAttribute('aria-expanded', 'false');

  const docListeners = new Map();
  const winListeners = new Map();
  const document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getSelection: () => ({ toString: () => '' }),
  };

  return { elements, document, window };
}

async function mountApp({ network, online = true } = {}) {
  clearLocalDictCache();
  const dom = createFakeDom();
  const storage = new FakeStorage();
  storage.setItem('vocab_app_v1_token', 'test-fake-token-review');
  storage.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-US', rate: 1.0, sound: false, animations: false,
  }));

  const orig = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    location: globalThis.location,
  };

  let isOnline = online;
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  globalThis.localStorage = storage;
  globalThis.fetch = network.fetchImpl;
  globalThis.location = { protocol: 'https:', origin: 'https://example.test' };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return isOnline; } },
  });

  importSeq += 1;
  await import(`../js/app.js?t004rev=${importSeq}`);
  await new Promise((r) => setTimeout(r, 30));

  return {
    el: (id) => dom.elements.get(id),
    setOnline: (v) => { isOnline = Boolean(v); },
    flush: (ms = 35) => new Promise((r) => setTimeout(r, ms)),
    async setInputValue(id, value) {
      const target = dom.elements.get(id);
      target.value = value;
      await target.dispatchEvent('input');
    },
    async submitWordForm() {
      await dom.elements.get('word-form').dispatchEvent('submit');
      await new Promise((r) => setTimeout(r, 35));
    },
    cleanup() {
      globalThis.document = orig.document;
      globalThis.window = orig.window;
      globalThis.localStorage = orig.localStorage;
      globalThis.fetch = orig.fetch;
      globalThis.location = orig.location;
      if (orig.navigator) Object.defineProperty(globalThis, 'navigator', orig.navigator);
    },
  };
}

function makeStandardFreeDictHandler() {
  const fixtures = {
    mitigate: {
      word: 'mitigate',
      entries: [{
        partOfSpeech: 'verb',
        synonyms: ['alleviate', 'ease'],
        senses: [{
          examples: [
            'We took steps to mitigate the risk.',
            'Trees help mitigate urban heat.',
          ],
        }],
      }],
    },
    abandon: {
      word: 'abandon',
      entries: [{
        partOfSpeech: 'verb',
        synonyms: ['forsake', 'desert'],
        senses: [{
          examples: [
            'They had to abandon the sinking ship.',
          ],
        }],
      }],
    },
  };
  return async (urlStr) => {
    for (const [k, data] of Object.entries(fixtures)) {
      if (urlStr.includes(`/en/${k}`)) {
        return { ok: true, status: 200, async json() { return data; } };
      }
    }
    return { ok: true, status: 200, async json() { return { word: '', entries: [] }; } };
  };
}

// =====================================================================
// Review #1: 重按「自動填入」與換字再按、切頁保留標示與未修改判斷
// =====================================================================

test('PR #8 Review #1a: 同一個字重按「自動填入」，值、標示、例句候選與已選狀態皆保留', async () => {
  const network = createMockNetwork({ freeDictHandler: makeStandardFreeDictHandler() });
  const app = await mountApp({ network });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mitigate');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    // 選第 2 句例句
    const firstCandidates = app.el('word-form-example-list').children;
    assert.equal(firstCandidates.length, 2);
    await firstCandidates[1].click();
    assert.equal(app.el('word-form-example').value, 'Trees help mitigate urban heat.');

    // 同一個字再按一次「自動填入」
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    // 值、4 個標示、例句候選與選中狀態全部保留
    const pressedPos = app.el('word-form-pos-group').children
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.textContent);
    assert.deepEqual(pressedPos, ['v.']);
    assert.ok(app.el('word-form-meaning').value.includes('緩和'));
    assert.equal(app.el('word-form-example').value, 'Trees help mitigate urban heat.');
    assert.equal(app.el('word-form-similar').value, '相似詞：alleviate, ease');

    assert.equal(app.el('word-form-pos-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-meaning-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-example-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-similar-autofill-badge').classList.contains('hidden'), false);

    assert.equal(app.el('word-form-example-picker').classList.contains('hidden'), false);
    const secondCandidates = app.el('word-form-example-list').children;
    assert.equal(secondCandidates.length, 2);
    assert.equal(secondCandidates[1].getAttribute('aria-pressed'), 'true');
  } finally {
    app.cleanup();
  }
});

test('PR #8 Review #1b: 換字只打字不動欄位；換字再按先清未修改的舊值再填新字，使用者改過的不覆蓋，新字查不到留空', async () => {
  const network = createMockNetwork({ freeDictHandler: makeStandardFreeDictHandler() });
  const app = await mountApp({ network });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mitigate');
    await app.el('word-form-autofill-btn').click();
    await app.flush();
    await app.el('word-form-example-list').children[0].click();

    const mitigateMeaning = app.el('word-form-meaning').value;
    assert.equal(app.el('word-form-example').value, 'We took steps to mitigate the risk.');

    // 只改單字成 abandon、還沒按按鈕前，不可動任何欄位
    await app.setInputValue('word-form-word', 'abandon');
    assert.equal(app.el('word-form-meaning').value, mitigateMeaning);
    assert.equal(app.el('word-form-example').value, 'We took steps to mitigate the risk.');
    assert.equal(app.el('word-form-similar').value, '相似詞：alleviate, ease');

    // 按自動填入 abandon → 舊字未修改的值全清並換成 abandon，例句回歸未選狀態
    await app.el('word-form-autofill-btn').click();
    await app.flush();
    assert.ok(!app.el('word-form-meaning').value.includes('緩和'), '不應殘留 mitigate 的解釋');
    assert.ok(app.el('word-form-meaning').value.includes('放棄'), `應為 abandon 的解釋，實際：${app.el('word-form-meaning').value}`);
    assert.equal(app.el('word-form-example').value, '', '舊字點選的例句應清掉');
    assert.equal(app.el('word-form-example-autofill-badge').classList.contains('hidden'), true);
    assert.equal(app.el('word-form-similar').value, '相似詞：forsake, desert');
    assert.equal(app.el('word-form-example-list').children[0].textContent, 'They had to abandon the sinking ship.');
    assert.equal(app.el('word-form-meaning-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-similar-autofill-badge').classList.contains('hidden'), false);

    // 選一個 abandon 例句，並手動修改解釋（變成使用者自己的內容）
    await app.el('word-form-example-list').children[0].click();
    await app.setInputValue('word-form-meaning', '我手寫的解釋');
    assert.equal(app.el('word-form-meaning-autofill-badge').classList.contains('hidden'), true);

    // 換成查無資料的字 qwertzxc 再按自動填入 → 未修改的詞性/例句/相似詞應留空，手寫解釋不動
    await app.setInputValue('word-form-word', 'qwertzxc');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    assert.equal(app.el('word-form-meaning').value, '我手寫的解釋', '使用者改過的解釋絕不可清空或覆蓋');
    const pressedPosAfter = app.el('word-form-pos-group').children
      .filter((b) => b.getAttribute('aria-pressed') === 'true');
    assert.equal(pressedPosAfter.length, 0, '新字查不到詞性應留空');
    assert.equal(app.el('word-form-example').value, '', '未修改的舊例句應留空');
    assert.equal(app.el('word-form-similar').value, '', '未修改的舊相似詞應留空');
  } finally {
    app.cleanup();
  }
});

test('PR #8 Review #1c: 切到「今日」再回「新增」時保留自動填入標示、例句候選與換字覆蓋判斷', async () => {
  const network = createMockNetwork({ freeDictHandler: makeStandardFreeDictHandler() });
  const app = await mountApp({ network });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mitigate');
    await app.el('word-form-autofill-btn').click();
    await app.flush();
    await app.el('word-form-example-list').children[0].click();

    // 切到「今日」再回「新增」
    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    await app.el('nav-add-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);

    // 標示與例句候選皆保留
    assert.equal(app.el('word-form-pos-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-meaning-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-example-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-similar-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-example-picker').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-example-list').children[0].getAttribute('aria-pressed'), 'true');

    // 此時換字成 abandon 再按「自動填入」，仍記得舊值是未修改的自動填入，會清掉並換成 abandon
    await app.setInputValue('word-form-word', 'abandon');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    assert.ok(app.el('word-form-meaning').value.includes('放棄'));
    assert.equal(app.el('word-form-example').value, '');
    assert.equal(app.el('word-form-similar').value, '相似詞：forsake, desert');

    // 儲存後寫入的是 abandon，絕非 mitigate
    await app.submitWordForm();
    const saved = network.getWords().find((w) => w.word === 'abandon');
    assert.ok(saved);
    assert.ok(saved.meaning.includes('放棄'));
    assert.equal(saved.similar, '相似詞：forsake, desert');
  } finally {
    app.cleanup();
  }
});

// =====================================================================
// Review #2: 字典分檔下載或讀取內容卡住時逾時、接上取消訊號，並照常查線上與恢復按鈕
// =====================================================================

test('PR #8 Review #2: lookupLocalDict 下載卡住、res.json() 卡住皆會逾時，並支援取消訊號且照常查線上', async () => {
  // 2a. fetch 永不回應 → 逾時回傳 timeout，lookupWordAutofill 仍查線上
  clearLocalDictCache();
  let onlineRequested = false;
  const res1 = await lookupWordAutofill('mitigate', {
    localTimeoutMs: 40,
    timeoutMs: 500,
    isOffline: false,
    fetchImpl: async (url) => {
      if (String(url).startsWith('./dict/')) {
        return new Promise(() => {}); // 永不回應
      }
      onlineRequested = true;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            word: 'mitigate',
            entries: [{
              partOfSpeech: 'verb',
              synonyms: ['ease'],
              senses: [{
                examples: ['Steps to mitigate damage.'],
                translations: [{ language: { code: 'cmn', name: 'Chinese Mandarin' }, word: '緩和 /缓和' }],
              }],
            }],
          };
        },
      };
    },
  });
  assert.equal(res1.local.ok, false);
  assert.equal(res1.local.reason, 'timeout');
  assert.equal(onlineRequested, true, '分檔逾時後仍須查線上');
  assert.equal(res1.online.ok, true);
  assert.equal(res1.meaning, '緩和');
  assert.deepEqual(res1.examples, ['Steps to mitigate damage.']);

  // 2b. HTTP 回應頭已回但 res.json() 卡住 → 同樣逾時
  clearLocalDictCache();
  const res2 = await lookupLocalDict('mitigate', {
    timeoutMs: 40,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}), // 讀取內容卡住
    }),
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.reason, 'timeout');

  // 2c. 外部 AbortSignal 取消分檔下載 → 立即回傳 aborted，不送線上請求
  clearLocalDictCache();
  const controller = new AbortController();
  let onlineCalledAfterAbort = false;
  const pending = lookupWordAutofill('mitigate', {
    localTimeoutMs: 5000,
    signal: controller.signal,
    isOffline: false,
    fetchImpl: async (url) => {
      if (String(url).startsWith('./dict/')) {
        return new Promise(() => {});
      }
      onlineCalledAfterAbort = true;
      return { ok: true, status: 200, async json() { return { entries: [] }; } };
    },
  });
  setTimeout(() => controller.abort(), 25);
  const res3 = await pending;
  assert.equal(res3.local.reason, 'aborted');
  assert.equal(onlineCalledAfterAbort, false);
});

test('PR #8 Review #2 (UI): 表單按自動填入遇分檔卡住時，按鈕不會永久停用，逾時後照常查線上並恢復按鈕', async () => {
  const network = createMockNetwork({
    dictHandler: async () => new Promise(() => {}), // 模擬 dict/mi.json 永不回應
    freeDictHandler: makeStandardFreeDictHandler(),
  });
  const app = await mountApp({ network });

  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mitigate');
    await app.el('word-form-autofill-btn').click();
    // 等待 4 秒內建字典逾時並完成線上查詢
    await app.flush(4200);

    assert.equal(app.el('word-form-autofill-btn').disabled, false, '按鈕必須恢復可點');
    assert.equal(app.el('word-form-autofill-btn').textContent, '自動填入');
    assert.equal(network.getFreeDictCalls().length, 1, '逾時後應照常呼叫線上字典');
    assert.equal(app.el('word-form-similar').value, '相似詞：alleviate, ease');
    assert.match(app.el('word-form-autofill-status').textContent, /內建字典暫時讀不到，請稍後再試/);
  } finally {
    app.cleanup();
  }
});

// =====================================================================
// Review #3: 沒查成時不可誤說「查無」，只有兩邊都正常回應且無資料才顯示「查無」
// =====================================================================

test('PR #8 Review #3: 內建或線上失敗（逾時/5xx/斷線/壞資料/離線無快取）皆不可說「查無」', () => {
  const emptyPatch = { patch: {}, filledFields: [], exampleCandidates: [], skippedExistingFields: [] };

  // 3a. 內建失敗（逾時／斷線／離線無快取／500）→ 必含「內建字典暫時讀不到，請稍後再試」，不可含「查無」
  for (const localReason of ['timeout', 'offline', 'network_error', 'http_error', 'invalid_data']) {
    const msg1 = buildAutofillStatusMessage(
      {
        word: 'mitigate',
        local: { ok: false, found: false, reason: localReason },
        online: { ok: false, reason: 'not_found' },
        hasAnyData: false,
      },
      emptyPatch,
    );
    assert.match(msg1.message, /內建字典暫時讀不到，請稍後再試/, `[local:${localReason}] 應提示內建字典暫時讀不到`);
    assert.ok(!msg1.message.includes('查無'), `[local:${localReason}] 不可說成查無，實際：${msg1.message}`);
  }

  // 3b. 內建正常無收錄，但線上 5xx / 斷線 / 壞資料 / 離線 / 逾時 / 429 → 不可說成「查無」
  for (const onlineReason of ['http_error', 'network_error', 'invalid_data', 'offline', 'timeout', 'rate_limited']) {
    const msg2 = buildAutofillStatusMessage(
      {
        word: 'unknownword',
        local: { ok: true, found: false, reason: 'not_found' },
        online: { ok: false, reason: onlineReason },
        hasAnyData: false,
      },
      emptyPatch,
    );
    assert.ok(!msg2.message.includes('查無'), `[online:${onlineReason}] 不可說成查無，實際：${msg2.message}`);
  }

  // 3c. 只有兩邊都正常回應且無資料，才顯示「查無」
  const msgNotFound = buildAutofillStatusMessage(
    {
      word: 'qwertzxc',
      local: { ok: true, found: false, reason: 'not_found' },
      online: { ok: false, reason: 'not_found' },
      hasAnyData: false,
    },
    emptyPatch,
  );
  assert.match(msgNotFound.message, /查無「qwertzxc」/);
});

// =====================================================================
// Review #4: 一般詞義轉換規則（8 個必驗單字 + 去重與特殊規則）
// =====================================================================

test('PR #8 Review #4: 8 個代表單字字典轉換結果符合一般詞義規則，且同列無重複詞', () => {
  const readWord = (word) => {
    const shard = getDictShardKey(word);
    const data = JSON.parse(fs.readFileSync(path.join(dictDir, `${shard}.json`), 'utf8'));
    return data[word];
  };

  const support = readWord('support');
  assert.ok(support && support[1].includes('支持'), `support 應含「支持」，實際：${support?.[1]}`);

  const procedure = readWord('procedure');
  assert.ok(procedure && procedure[1].includes('程序') && !procedure[1].includes('程式'), `procedure 應為「程序」，實際：${procedure?.[1]}`);

  const circulation = readWord('circulation');
  assert.ok(circulation && circulation[1].includes('循環') && !circulation[1].includes('迴圈'), `circulation 應為「循環」，實際：${circulation?.[1]}`);

  const documentEntry = readWord('document');
  assert.ok(documentEntry && documentEntry[1].includes('文件') && !documentEntry[1].includes('檔案'), `document 應為「文件」，實際：${documentEntry?.[1]}`);

  const item = readWord('item');
  assert.ok(item && item[1].includes('項目') && !item[1].includes('專案'), `item 應為「項目」，實際：${item?.[1]}`);

  const program = readWord('program');
  assert.ok(program && program[1].includes('程式'), `program 應維持「程式」，實際：${program?.[1]}`);
  assert.ok(program[1].includes('寫程式') && !program[1].includes('程式設計序'), `program 的「编程序」應轉成「寫程式」，實際：${program?.[1]}`);

  const software = readWord('software');
  assert.ok(software && software[1].includes('軟體'), `software 應維持「軟體」，實際：${software?.[1]}`);

  const file = readWord('file');
  assert.ok(file && file[1].includes('檔案'), `file 應維持「檔案」，實際：${file?.[1]}`);
  // 驗證 file 第一行同列不重複出現「檔案」
  const fileLine1 = file[1].split('\n')[0];
  assert.equal((fileLine1.match(/檔案/g) || []).length, 1, `file 第一行不可重複「檔案」，實際：${fileLine1}`);

  // 額外確認特殊詞與去重純函式
  const connect = readWord('connect');
  assert.ok(connect && connect[1].includes('連接') && connect[1].includes('聯繫'));
  const caveat = readWord('caveat');
  assert.ok(caveat && caveat[1].includes('程序'));
  const groundRule = readWord('ground rule');
  assert.ok(groundRule && groundRule[1].includes('程序'));
  const archive = readWord('archive');
  assert.ok(archive && archive[1].includes('檔案') && !archive[1].includes('檔案檔案'));

  assert.equal(dedupeLineTerms('n. 檔案, 公文箱, 檔案, 卷宗'), 'n. 檔案, 公文箱, 卷宗');
  assert.equal(dedupeLineTerms('v. 使(馬,鷹等)戴頭罩；給…加罩'), 'v. 使(馬,鷹等)戴頭罩；給…加罩');
});

// =====================================================================
// Review #5 & 一併修: dict/other.json（無底線開頭檔名）與候選按鈕高度 >= 44px
// =====================================================================

test('PR #8 Review #5 & 一併修: 字典無底線開頭分檔（改為 other.json）且例句候選按鈕 min-height >= 44px', async () => {
  assert.equal(getDictShardKey('a'), 'other');
  assert.equal(getDictShardKey('3d'), 'other');
  assert.equal(buildDictShardKey('a'), 'other');

  const dictFiles = fs.readdirSync(dictDir);
  assert.ok(!dictFiles.some((f) => f.startsWith('_')), 'dict/ 不可有底線開頭檔案（避免 Jekyll 略過）');
  assert.ok(dictFiles.includes('other.json'), 'dict/other.json 必須存在');

  // 實際可透過 lookupLocalDict 查到單字母詞條 'a'
  clearLocalDictCache();
  const hit = await lookupLocalDict('a', {
    fetchImpl: async (url) => readRealDictShard(String(url)),
  });
  assert.equal(hit.ok, true);
  assert.equal(hit.found, true);
  assert.equal(hit.shard, 'other');

  // CSS 候選按鈕高度至少 44px
  const cssText = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');
  const btnRuleMatch = cssText.match(/\.example-candidate-btn\s*\{[^}]*\}/);
  assert.ok(btnRuleMatch, 'styles.css 應包含 .example-candidate-btn 規則');
  const minHeightMatch = btnRuleMatch[0].match(/min-height:\s*(\d+)px/);
  assert.ok(minHeightMatch && Number(minHeightMatch[1]) >= 44, '例句候選按鈕 min-height 應至少 44px');
});
