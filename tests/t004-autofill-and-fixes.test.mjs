import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';
import { hasEditableChanges, applyWordEdit, extractEditableSnapshot } from '../js/word-form.js';
import {
  clearLocalDictCache,
  computeAutofillPatch,
  fetchFreeDictionaryEntry,
  getDictShardKey,
  lookupLocalDict,
  parseFreeDictionaryResponse,
  sanitizeExampleSentence,
} from '../js/autofill.js';
import {
  cleanTranslationLines,
  extractMappedPos,
  shouldIncludeRow,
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
    this.innerHTMLWriteCount = 0;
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
    if (val !== '') {
      this.innerHTMLWriteCount += 1;
    } else {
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
    let defaultPrevented = false;
    let propagationStopped = false;
    const ev = {
      type,
      target: this,
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {
        propagationStopped = true;
      },
      get defaultPrevented() {
        return defaultPrevented;
      },
      get propagationStopped() {
        return propagationStopped;
      },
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
  scrollIntoView() {
    this.scrollIntoViewCalls += 1;
  }
  focus() {
    this.focusCalls += 1;
  }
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
    this.failKeys = new Set();
    this.failAllWrites = false;
  }
  getItem(k) {
    return this._map.has(k) ? this._map.get(k) : null;
  }
  setItem(k, v) {
    if (this.failAllWrites || this.failKeys.has(k)) {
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

function createLocalDictFetchResponder() {
  return (urlStr) => {
    const m = urlStr.match(/^\.\/dict\/([a-z_]+)\.json$/);
    if (!m) return null;
    const filePath = path.join(dictDir, `${m[1]}.json`);
    if (!fs.existsSync(filePath)) {
      return {
        ok: false,
        status: 404,
        async json() {
          return {};
        },
      };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    return {
      ok: true,
      status: 200,
      async json() {
        return JSON.parse(raw);
      },
    };
  };
}

function createMockNetwork({
  initialWords = makeFakeWords(),
  freeDictHandler = null,
} = {}) {
  let words = JSON.parse(JSON.stringify(initialWords));
  let shaSeq = 1;
  let sha = 'sha-v1';
  let putCount = 0;
  const requests = [];
  const dictResponder = createLocalDictFetchResponder();

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    const method = (options.method || 'GET').toUpperCase();
    requests.push({ url: urlStr, method, options });

    if (urlStr.startsWith('./dict/')) {
      const resp = dictResponder(urlStr);
      if (resp) return resp;
      return { ok: false, status: 404, async json() { return {}; } };
    }

    if (urlStr.startsWith('https://freedictionaryapi.com/')) {
      if (typeof freeDictHandler === 'function') {
        return freeDictHandler(urlStr, options);
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { word: '', entries: [] };
        },
      };
    }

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
          return { ok: false, status: 409, async json() { return { message: 'sha mismatch' }; } };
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

    throw new Error(`未預期的 fetch URL：${urlStr}`);
  };

  return {
    fetchImpl,
    getRequests: () => requests,
    getFreeDictRequests: () => requests.filter((r) => r.url.startsWith('https://freedictionaryapi.com/')),
    getDictRequests: () => requests.filter((r) => r.url.startsWith('./dict/')),
    getWords: () => words,
    setWords: (next) => {
      words = JSON.parse(JSON.stringify(next));
      shaSeq += 1;
      sha = `sha-v${shaSeq}`;
    },
    getPutCount: () => putCount,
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

  // 建立卡片內的父子關係，用於測試鍵盤事件與 closest()
  const flashcard = elements.get('flashcard');
  const cardFront = elements.get('card-front');
  const cardBack = elements.get('card-back');
  flashcard.appendChild(cardFront);
  flashcard.appendChild(cardBack);
  cardFront.appendChild(elements.get('front-speak-btn'));
  cardBack.appendChild(elements.get('back-edit-btn'));
  cardBack.appendChild(elements.get('back-speak-word-btn'));
  cardBack.appendChild(elements.get('back-speak-example-btn'));

  elements.get('word-form-more-toggle').setAttribute('aria-expanded', 'false');
  elements.get('setup-token-input').type = 'password';
  elements.get('settings-token-input').type = 'password';

  const docListeners = new Map();
  const winListeners = new Map();
  const document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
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
    async dispatchEvent(type, event = {}) {
      const list = docListeners.get(type) || [];
      let defaultPrevented = false;
      const ev = {
        type,
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {},
        get defaultPrevented() {
          return defaultPrevented;
        },
        ...event,
      };
      for (const fn of list) await fn(ev);
      return ev;
    },
  };

  const spokenTexts = [];
  const window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getSelection() {
      return { toString: () => '' };
    },
    speechSynthesis: {
      speak(utterance) {
        spokenTexts.push(utterance.text);
      },
      cancel() {},
      getVoices() {
        return [];
      },
    },
  };

  return { elements, document, window, spokenTexts };
}

async function mountApp({
  network,
  storage = new FakeStorage(),
  token = 'test-fake-token-only',
  online = true,
  todayIso = '2027-01-10T04:00:00.000Z',
} = {}) {
  clearLocalDictCache();
  const dom = createFakeDom();
  if (token !== null && !storage.getItem('vocab_app_v1_token')) {
    storage.setItem('vocab_app_v1_token', token);
  }
  if (!storage.getItem('vocab_app_v1_settings')) {
    storage.setItem('vocab_app_v1_settings', JSON.stringify({
      accent: 'en-US',
      rate: 1.0,
      sound: false,
      animations: false,
    }));
  }

  const orig = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    location: globalThis.location,
    Date: globalThis.Date,
    SpeechSynthesisUtterance: globalThis.SpeechSynthesisUtterance,
  };

  let currentNowMs = Date.parse(todayIso);
  const RealDate = orig.Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNowMs);
      else super(...args);
    }
    static now() {
      return currentNowMs;
    }
  }

  let isOnline = online;
  globalThis.Date = FakeDate;
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  globalThis.localStorage = storage;
  globalThis.fetch = network.fetchImpl;
  globalThis.location = { protocol: 'https:', origin: 'https://example.test' };
  globalThis.SpeechSynthesisUtterance = class FakeUtterance {
    constructor(text) {
      this.text = text;
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return isOnline;
      },
    },
  });

  importSeq += 1;
  await import(`../js/app.js?t004=${importSeq}`);
  await new Promise((r) => setTimeout(r, 30));

  return {
    el: (id) => dom.elements.get(id),
    document: dom.document,
    spokenTexts: dom.spokenTexts,
    storage,
    setOnline: (v) => { isOnline = Boolean(v); },
    advanceMs: (ms) => { currentNowMs += ms; },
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
      globalThis.Date = orig.Date;
      globalThis.SpeechSynthesisUtterance = orig.SpeechSynthesisUtterance;
      if (orig.navigator) Object.defineProperty(globalThis, 'navigator', orig.navigator);
    },
  };
}

// =====================================================================
// 純函式與建置規則測試
// =====================================================================

test('建置工具規則：換行轉換、移除專業標籤行（清空時保留）與詞性對應', () => {
  assert.deepEqual(
    cleanTranslationLines('vt. 温和, 缓和, 减轻\\n[医] 缓和, 减轻'),
    ['vt. 温和, 缓和, 减轻'],
  );
  assert.deepEqual(
    cleanTranslationLines('[计] 因特网'),
    ['[计] 因特网'],
  );
  assert.deepEqual(extractMappedPos('mitigate', ['vt. 温和']), ['v.']);
  assert.deepEqual(extractMappedPos('under', ['prep. 在...之下', 'a. 下面的', 'adv. 在下面']), ['pre.', 'adj.', 'adv.']);
  assert.deepEqual(extractMappedPos('because', ['conj. 因为']), ['con.']);
  assert.deepEqual(extractMappedPos('take off', ['vt. 脱下']), ['片語']);
  assert.deepEqual(extractMappedPos('wow', ['interj. 哇']), []);
  assert.equal(shouldIncludeRow({ translation: 'n. 测试', tag: 'cet4', collins: '', oxford: '', bnc: '0', frq: '0' }), true);
  assert.equal(shouldIncludeRow({ translation: 'n. 测试', tag: '', collins: '', oxford: '', bnc: '0', frq: '0' }), false);
  assert.equal(shouldIncludeRow({ translation: '', tag: 'cet4', collins: '5', oxford: '1', bnc: '1', frq: '1' }), false);
});

test('FreeDictionaryAPI 解析：過濾 Near-synonym 與年份引文、例句上限 3、同義詞上限 5 與繁體斜線擷取', () => {
  const parsed = parseFreeDictionaryResponse({
    word: 'mitigate',
    entries: [
      {
        partOfSpeech: 'verb',
        synonyms: ['mitigate', 'alleviate', 'ease', 'Alleviate', 'lessen', 'diminish', 'soften', 'extra'],
        senses: [
          {
            examples: [
              'Near-synonym: alleviate',
              'Synonym: lessen',
              '1795, George Washington, Seventh State of the Union Address: ...',
              'c. 1850, Author: Old citation.',
              '(1999) Journal of Testing',
              'We need measures to mitigate the risk.',
              'Good planning helps mitigate delays.',
              'Trees mitigate urban heat.',
              'Fourth sentence should be dropped.',
            ],
            translations: [
              { language: { code: 'cmn', name: 'Chinese Mandarin' }, word: '緩解 /缓解' },
              { language: { code: 'zh-Hant', name: 'Traditional Chinese' }, word: '減輕' },
              { language: { code: 'fr', name: 'French' }, word: 'atténuer' },
            ],
          },
        ],
      },
    ],
  }, 'mitigate');

  assert.deepEqual(parsed.examples, [
    'We need measures to mitigate the risk.',
    'Good planning helps mitigate delays.',
    'Trees mitigate urban heat.',
  ]);
  assert.equal(parsed.synonyms.length, 5);
  assert.equal(parsed.similarText, '相似詞：alleviate, ease, lessen, diminish, soften');
  assert.equal(parsed.fallbackMeaning, '緩解、減輕');
  assert.equal(sanitizeExampleSentence('Near-synonym: test'), null);
  assert.equal(sanitizeExampleSentence('2021, Author, Book Title'), null);
});

// =====================================================================
// AC-01 ~ AC-08 驗收測試
// =====================================================================

test('AC-01: 新增 mitigate 按自動填入 → 詞性 v.、繁體中文解釋、可選例句、同義詞、不填備註，按儲存才寫入', async () => {
  const network = createMockNetwork({
    freeDictHandler: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          word: 'mitigate',
          entries: [
            {
              partOfSpeech: 'verb',
              synonyms: ['alleviate', 'ease', 'lessen', 'diminish', 'soften', 'sixth'],
              senses: [
                {
                  examples: [
                    'Near-synonym: alleviate',
                    '1813, James Madison, Speech: ...',
                    'We took steps to mitigate the risk.',
                    'Planting trees helps mitigate heat.',
                    'Insurance can mitigate financial loss.',
                    'Extra fourth sentence.',
                  ],
                },
              ],
            },
          ],
        };
      },
    }),
  });

  const app = await mountApp({ network });
  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mitigate');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    // 詞性為 v.，解釋為臺灣繁體中文且不含簡體字或 [医]
    const pressedPos = app.el('word-form-pos-group').children
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.textContent);
    assert.deepEqual(pressedPos, ['v.']);
    const meaning = app.el('word-form-meaning').value;
    assert.ok(meaning.includes('緩和') && meaning.includes('減輕'), `預期繁體中文解釋，實際為：${meaning}`);
    assert.ok(!meaning.includes('缓') && !meaning.includes('轻') && !meaning.includes('[医]'));

    // 自動填入標示顯示
    assert.equal(app.el('word-form-pos-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-meaning-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-similar-autofill-badge').classList.contains('hidden'), false);

    // 相似詞最多 5 個且有「相似詞：」前綴；備註保持空白
    assert.equal(app.el('word-form-similar').value, '相似詞：alleviate, ease, lessen, diminish, soften');
    assert.equal(app.el('word-form-note').value, '');

    // 例句列 3 句但不自動填入
    assert.equal(app.el('word-form-example').value, '');
    assert.equal(app.el('word-form-example-picker').classList.contains('hidden'), false);
    const candidateBtns = app.el('word-form-example-list').children;
    assert.equal(candidateBtns.length, 3);
    assert.equal(candidateBtns[0].textContent, 'We took steps to mitigate the risk.');

    // 未按儲存前，尚未寫入 words 或 GitHub
    assert.equal(network.getPutCount(), 0);
    assert.equal(network.getWords().some((w) => w.word === 'mitigate'), false);

    // 點選第 2 句例句後才填入例句欄
    await candidateBtns[1].click();
    assert.equal(app.el('word-form-example').value, 'Planting trees helps mitigate heat.');
    assert.equal(app.el('word-form-example-autofill-badge').classList.contains('hidden'), false);

    // 按儲存後才寫入
    await app.submitWordForm();
    const saved = network.getWords().find((w) => w.word === 'mitigate');
    assert.ok(saved, '按儲存後應寫入新單字');
    assert.deepEqual(saved.pos, ['v.']);
    assert.equal(saved.meaning, meaning);
    assert.equal(saved.example, 'Planting trees helps mitigate heat.');
    assert.equal(saved.similar, '相似詞：alleviate, ease, lessen, diminish, soften');
    assert.equal(saved.note, '');
    assert.equal(network.getPutCount(), 1);
  } finally {
    app.cleanup();
  }
});

test('AC-02: 解釋已填再按自動填入 → 解釋不變，只補其他空白欄位（新增與編輯皆適用）', async () => {
  const network = createMockNetwork({
    freeDictHandler: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          word: 'mitigate',
          entries: [{
            partOfSpeech: 'verb',
            synonyms: ['alleviate', 'ease'],
            senses: [{ examples: ['Policies help mitigate damage.'] }],
          }],
        };
      },
    }),
  });

  const app = await mountApp({ network });
  try {
    // 新增畫面：先手填解釋與例句
    await app.el('nav-add-btn').click();
    await app.el('word-form-more-toggle').click();
    await app.setInputValue('word-form-word', 'mitigate');
    await app.setInputValue('word-form-meaning', '我自己的解釋');
    await app.setInputValue('word-form-example', 'My own sentence.');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    // 已填的解釋與例句絕不覆蓋，且不掛上自動填入標記
    assert.equal(app.el('word-form-meaning').value, '我自己的解釋');
    assert.equal(app.el('word-form-meaning-autofill-badge').classList.contains('hidden'), true);
    assert.equal(app.el('word-form-example').value, 'My own sentence.');
    assert.equal(app.el('word-form-example-picker').classList.contains('hidden'), true);

    // 空白的詞性與相似詞應被補上
    const pressedPos = app.el('word-form-pos-group').children
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.textContent);
    assert.deepEqual(pressedPos, ['v.']);
    assert.equal(app.el('word-form-similar').value, '相似詞：alleviate, ease');
    assert.equal(app.el('word-form-pos-autofill-badge').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-similar-autofill-badge').classList.contains('hidden'), false);

    // 編輯畫面：subsidy 已有 pos/meaning/example，但 similar 空白 → 只補 similar
    await app.el('nav-today-btn').click();
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    await app.el('word-form-autofill-btn').click();
    await app.flush();
    assert.equal(app.el('word-form-meaning').value, '補助金');
    assert.equal(app.el('word-form-example').value, 'The farm gets a government subsidy.');
    assert.equal(app.el('word-form-similar').value, '相似詞：alleviate, ease');
  } finally {
    app.cleanup();
  }
});

test('AC-03: 離線、404、429、逾時、壞資料 → 詞性與解釋照填，提示例句沒查到，表單不卡住', async () => {
  const cases = [
    { name: 'offline', online: false, handler: async () => { throw new Error('should not fetch'); } },
    { name: '404', online: true, handler: async () => ({ ok: false, status: 404, async json() { return {}; } }) },
    { name: '429', online: true, handler: async () => ({ ok: false, status: 429, async json() { return {}; } }) },
    {
      name: 'invalid_json',
      online: true,
      handler: async () => ({
        ok: true,
        status: 200,
        async json() {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    },
    {
      name: 'bad_shape',
      online: true,
      handler: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { unexpected: true };
        },
      }),
    },
  ];

  for (const c of cases) {
    const network = createMockNetwork({ freeDictHandler: c.handler });
    const app = await mountApp({ network, online: c.online });
    try {
      await app.el('nav-add-btn').click();
      await app.setInputValue('word-form-word', 'mitigate');
      await app.el('word-form-autofill-btn').click();
      await app.flush();

      const pressedPos = app.el('word-form-pos-group').children
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.textContent);
      assert.deepEqual(pressedPos, ['v.'], `[${c.name}] 內建字典詞性應照填`);
      assert.ok(app.el('word-form-meaning').value.includes('緩和'), `[${c.name}] 內建字典解釋應照填`);
      assert.equal(app.el('word-form-autofill-btn').disabled, false, `[${c.name}] 按鈕不可卡住`);
      assert.equal(app.el('word-form-autofill-status').classList.contains('hidden'), false);
      assert.match(app.el('word-form-autofill-status').textContent, /例句|查無|沒查到/, `[${c.name}] 應提示例句沒查到`);

      // 表單仍可正常儲存（離線時存在本機快取與待同步佇列；連線時同步至 mock GitHub）
      await app.submitWordForm();
      const cachedWords = JSON.parse(app.storage.getItem('vocab_app_v1_words') || '[]');
      assert.ok(cachedWords.some((w) => w.word === 'mitigate'), `[${c.name}] 表單應可正常儲存至本機`);
      if (c.online) {
        assert.ok(network.getWords().some((w) => w.word === 'mitigate'), `[${c.name}] 連線時應同步寫回`);
      } else {
        const pending = JSON.parse(app.storage.getItem('vocab_app_v1_pending') || '{}');
        assert.ok(Object.values(pending).some((w) => w.word === 'mitigate'), '[offline] 離線儲存應留在待同步佇列');
      }
    } finally {
      app.cleanup();
    }
  }

  // 獨立驗證逾時控制（使用短逾時快速驗證 AbortController 逾時回傳 timeout）
  const timeoutRes = await fetchFreeDictionaryEntry('mitigate', {
    timeoutMs: 30,
    isOffline: false,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }),
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.reason, 'timeout');
});

test('AC-04: 查 A（mitigate）途中改成 B（foible）→ 絕不出現 A 的資料', async () => {
  let resolveA;
  const startedA = new Promise((r) => {
    resolveA = r;
  });
  let releaseA;
  const gateA = new Promise((r) => {
    releaseA = r;
  });

  const network = createMockNetwork({
    freeDictHandler: async (urlStr) => {
      if (urlStr.includes('/mitigate')) {
        resolveA();
        await gateA;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              word: 'mitigate',
              entries: [{
                partOfSpeech: 'verb',
                synonyms: ['alleviate'],
                senses: [{ examples: ['Sentence from A (mitigate).'] }],
              }],
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            word: 'foible',
            entries: [{
              partOfSpeech: 'noun',
              synonyms: ['quirk'],
              senses: [{ examples: ['Sentence from B (foible).'] }],
            }],
          };
        },
      };
    },
  });

  const app = await mountApp({ network });
  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mitigate');
    const pendingA = app.el('word-form-autofill-btn').click();
    await startedA;

    // 查詢 A 途中把單字改成 B
    await app.setInputValue('word-form-word', 'foible');
    // 放行 A 的回應
    releaseA();
    await pendingA;
    await app.flush();

    // 表單絕不可出現 A 的任何資料
    assert.equal(app.el('word-form-meaning').value, '');
    assert.equal(app.el('word-form-similar').value, '');
    assert.equal(app.el('word-form-example-list').children.length, 0);
    const pressedPos = app.el('word-form-pos-group').children
      .filter((b) => b.getAttribute('aria-pressed') === 'true');
    assert.equal(pressedPos.length, 0);
  } finally {
    app.cleanup();
  }
});

test('AC-05: 檢查送出的請求 → 沒按按鈕 0 請求；按下後只送單字且無權杖／cookie；內建無解釋時才帶 translations=true 取繁體', async () => {
  const network = createMockNetwork({
    freeDictHandler: async (urlStr) => {
      if (urlStr.includes('/nonlocalword')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              word: 'nonlocalword',
              entries: [{
                partOfSpeech: 'noun',
                synonyms: ['term'],
                senses: [{
                  examples: ['A nonlocalword example.'],
                  translations: [
                    { language: { code: 'cmn', name: 'Chinese Mandarin' }, word: '專有名詞 /专有名词' },
                  ],
                }],
              }],
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            word: 'mitigate',
            entries: [{ partOfSpeech: 'verb', synonyms: ['ease'], senses: [{ examples: ['Mitigate risk.'] }] }],
          };
        },
      };
    },
  });

  const app = await mountApp({ network, token: 'test-fake-token-never-leak' });
  try {
    // 開啟 App、切到新增、打字途中、手動同步 → 對外部字典與 dict/ 皆為 0 次請求
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'mit');
    await app.setInputValue('word-form-word', 'mitigate');
    await app.el('sync-status-btn').click();
    await app.flush();

    assert.equal(network.getFreeDictRequests().length, 0, '沒按自動填入不可呼叫 FreeDictionaryAPI');
    assert.equal(network.getDictRequests().length, 0, '沒按自動填入不可下載 dict 分檔');

    // 按自動填入 mitigate（內建字典有解釋）
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    const apiReqs1 = network.getFreeDictRequests();
    assert.equal(apiReqs1.length, 1);
    assert.equal(apiReqs1[0].url, 'https://freedictionaryapi.com/api/v1/entries/en/mitigate');
    assert.equal(apiReqs1[0].options.credentials, 'omit');
    assert.equal(apiReqs1[0].options.referrerPolicy, 'no-referrer');
    assert.equal(apiReqs1[0].options.headers, undefined);
    assert.equal(apiReqs1[0].options.body, undefined);
    assert.ok(!JSON.stringify(apiReqs1[0]).includes('test-fake-token-never-leak'));

    // 按自動填入內建查無解釋的字 → 才附帶 translations=true 並取斜線前繁體
    await app.setInputValue('word-form-word', 'nonlocalword');
    await app.setInputValue('word-form-meaning', '');
    await app.setInputValue('word-form-similar', '');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    const apiReqs2 = network.getFreeDictRequests();
    assert.equal(apiReqs2.length, 2);
    assert.equal(apiReqs2[1].url, 'https://freedictionaryapi.com/api/v1/entries/en/nonlocalword?translations=true');
    assert.equal(app.el('word-form-meaning').value, '專有名詞');
  } finally {
    app.cleanup();
  }
});

test('AC-06: 回應含 HTML 或 script → 只顯示為純文字，不寫入 innerHTML', async () => {
  const xssExample = '<img src=x onerror=alert(1)> Click <script>alert(2)</script>';
  const xssSynonym = '<b>bold</b><script>bad()</script>';
  const xssTranslation = '<script>evil()</script>測試 /测试';

  const network = createMockNetwork({
    freeDictHandler: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          word: 'xssword',
          entries: [{
            partOfSpeech: 'noun',
            synonyms: [xssSynonym],
            senses: [{
              examples: [xssExample],
              translations: [{ language: { code: 'cmn', name: 'Chinese Mandarin' }, word: xssTranslation }],
            }],
          }],
        };
      },
    }),
  });

  const app = await mountApp({ network });
  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'xssword');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    // 驗證全部用 textContent / value 呈現，絕不把外部資料寫進 innerHTML
    assert.equal(app.el('word-form-meaning').value, '<script>evil()</script>測試');
    assert.equal(app.el('word-form-similar').value, `相似詞：${xssSynonym}`);
    assert.equal(app.el('word-form-example-list').innerHTMLWriteCount, 0);
    const btn = app.el('word-form-example-list').children[0];
    assert.equal(btn.textContent, xssExample);
    assert.equal(btn.innerHTMLWriteCount, 0);

    await btn.click();
    assert.equal(app.el('word-form-example').value, xssExample);
  } finally {
    app.cleanup();
  }
});

test('AC-07: 查不到的字（qwertzxc）→ 提示查無資料，仍可手動填寫並儲存', async () => {
  const network = createMockNetwork({
    freeDictHandler: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { word: 'qwertzxc', entries: [] };
      },
    }),
  });

  const app = await mountApp({ network });
  try {
    await app.el('nav-add-btn').click();
    await app.setInputValue('word-form-word', 'qwertzxc');
    await app.el('word-form-autofill-btn').click();
    await app.flush();

    assert.equal(app.el('word-form-autofill-status').classList.contains('hidden'), false);
    assert.match(app.el('word-form-autofill-status').textContent, /查無/);
    assert.equal(app.el('word-form-meaning').value, '');

    // 手動補解釋並儲存成功
    await app.setInputValue('word-form-meaning', '自訂意思');
    await app.submitWordForm();
    const saved = network.getWords().find((w) => w.word === 'qwertzxc');
    assert.ok(saved);
    assert.equal(saved.meaning, '自訂意思');
  } finally {
    app.cleanup();
  }
});

test('AC-08 & 來源標示: 單一字典分檔壓縮 <= 100 KB、開 App 不下載、sw.js 不預先快取、設定頁含來源與隱私說明', async () => {
  const files = fs.readdirSync(dictDir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length > 500, `預期超過 500 個分檔，實際 ${files.length}`);

  let maxGzipBytes = 0;
  let maxFile = '';
  let totalEntries = 0;
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dictDir, f));
    const gz = zlib.gzipSync(raw, { level: 9 }).length;
    if (gz > maxGzipBytes) {
      maxGzipBytes = gz;
      maxFile = f;
    }
    totalEntries += Object.keys(JSON.parse(raw.toString('utf8'))).length;
  }
  assert.ok(totalEntries >= 58000 && totalEntries <= 61000, `收錄詞數應約 5.9 萬，實際 ${totalEntries}`);
  assert.ok(
    maxGzipBytes <= 100 * 1024,
    `最大分檔 ${maxFile} 壓縮後 ${(maxGzipBytes / 1024).toFixed(2)} KB 超過 100 KB 上限`,
  );

  // 授權全文存在
  const licensePath = path.join(dictDir, 'LICENSE-ECDICT.txt');
  assert.ok(fs.existsSync(licensePath));
  const licenseText = fs.readFileSync(licensePath, 'utf8');
  assert.match(licenseText, /MIT License/);
  assert.match(licenseText, /Permission is hereby granted, free of charge/);

  // sw.js 不預先快取 dict/
  const swText = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  assert.ok(!swText.includes('./dict/'), 'sw.js 不可把 dict/ 放進預先快取清單');

  // index.html 設定畫面最下方含來源、授權與隱私說明
  const htmlText = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  assert.match(htmlText, /ECDICT/);
  assert.match(htmlText, /MIT/);
  assert.match(htmlText, /Wiktionary/);
  assert.match(htmlText, /CC BY-SA 4\.0/);
  assert.match(htmlText, /FreeDictionaryAPI\.com/);
  assert.match(htmlText, /按自動填入時，會把這個單字送到 FreeDictionaryAPI\.com 查例句/);

  // 開啟 App 時不下載任何 dict/*.json
  const network = createMockNetwork();
  const app = await mountApp({ network });
  try {
    assert.equal(network.getDictRequests().length, 0);
    assert.equal(network.getFreeDictRequests().length, 0);
  } finally {
    app.cleanup();
  }

  // 直接驗證內建字典查表模組
  clearLocalDictCache();
  const localHit = await lookupLocalDict('mitigate', { fetchImpl: network.fetchImpl });
  assert.equal(localHit.found, true);
  assert.equal(localHit.shard, getDictShardKey('mitigate'));
  assert.deepEqual(localHit.pos, ['v.']);
  assert.ok(localHit.meaning.includes('緩和'));
});

// =====================================================================
// T-004 第 5 節：4 個順手修正回歸測試
// =====================================================================

test('順手修正 #1: 本機儲存空間已滿（saveAddDraft 失敗）時，新增內容切到「今日」再回來仍保留記憶體草稿', async () => {
  const storage = new FakeStorage();
  const network = createMockNetwork();
  const app = await mountApp({ network, storage });

  try {
    await app.el('nav-add-btn').click();
    await app.el('word-form-more-toggle').click();
    await app.setInputValue('word-form-word', 'first');

    // 模擬本機儲存空間已滿（寫入草稿失敗）
    storage.failKeys.add('vocab_app_v1_add_draft');

    await app.setInputValue('word-form-word', 'inmemory');
    await app.setInputValue('word-form-meaning', '空間滿了也要留著');

    // 切到「今日」再切回「新增」
    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);

    await app.el('nav-add-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'inmemory');
    assert.equal(app.el('word-form-meaning').value, '空間滿了也要留著');
  } finally {
    app.cleanup();
  }
});

test('順手修正 #2: 既有資料含 \\r\\n 時，未修改不被當成有修改（取消不跳確認、儲存不寫入）', async () => {
  const crlfWords = makeFakeWords();
  crlfWords[0].meaning = '第一行\r\n第二行';
  crlfWords[0].example = 'Line one.\r\nLine two.';
  crlfWords[0].note = '筆記一\r\n筆記二';

  // 純函式驗證
  const snap = extractEditableSnapshot(crlfWords[0]);
  const lfForm = {
    ...snap,
    meaning: '第一行\n第二行',
    example: 'Line one.\nLine two.',
    note: '筆記一\n筆記二',
  };
  assert.equal(hasEditableChanges(snap, lfForm), false);
  const editRes = applyWordEdit(crlfWords[0], snap, lfForm, '2027-01-10T05:00:00Z');
  assert.equal(editRes.changed, false);

  // 畫面流程驗證（模擬瀏覽器 textarea 把 \r\n 轉成 \n）
  const network = createMockNetwork({ initialWords: crlfWords });
  const app = await mountApp({ network });
  try {
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    app.el('word-form-meaning').value = '第一行\n第二行';
    app.el('word-form-example').value = 'Line one.\nLine two.';
    app.el('word-form-note').value = '筆記一\n筆記二';

    // 按「取消」不可跳出放棄確認橫幅，直接回到背面
    await app.el('word-form-cancel-btn').click();
    assert.equal(app.el('word-form-discard-banner').classList.contains('hidden'), true);
    assert.equal(app.el('review-view').classList.contains('hidden'), false);

    // 再進編輯直接按「儲存」不可寫入 GitHub
    await app.el('back-edit-btn').click();
    app.el('word-form-meaning').value = '第一行\n第二行';
    app.el('word-form-example').value = 'Line one.\nLine two.';
    app.el('word-form-note').value = '筆記一\n筆記二';
    await app.submitWordForm();
    assert.equal(network.getPutCount(), 0);
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
  } finally {
    app.cleanup();
  }
});

test('順手修正 #3: 編輯途中從設定按「立即同步」，儲存後回到同一張背面且本次完成數不歸零', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network });

  try {
    // 先複習第 1 張（subsidy），本次完成數變為 1（1/3 = 33%）
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(app.el('progress-track').getAttribute('aria-valuenow'), '33');

    // 翻開第 2 張（foible）背面並進入編輯
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);

    // 編輯途中打開設定並按「立即同步」
    await app.el('settings-open-btn').click();
    await app.el('settings-sync-now-btn').click();
    await app.flush();
    await app.el('settings-close-btn').click();

    // 仍在編輯畫面，改完例句後儲存
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    await app.setInputValue('word-form-example', 'Updated after settings sync.');
    await app.submitWordForm();

    // 回到同一張（foible）的背面
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);
    assert.equal(app.el('card-front').classList.contains('hidden'), true);
    assert.equal(app.el('back-word').textContent, 'foible');
    assert.equal(app.el('back-example').textContent, 'Updated after settings sync.');

    // 本次完成數未歸零（仍為 1 / 3 = 33%）
    assert.equal(app.el('progress-track').getAttribute('aria-valuenow'), '33');

    // 再完成剩下兩張，確認第 2 張進度為 67%（sessionReviewed 未歸零），完成後進度 100% 且顯示今日完成 3 個字
    app.advanceMs(500);
    await app.el('remember-btn').click();
    assert.equal(app.el('progress-track').getAttribute('aria-valuenow'), '67');
    await app.el('remember-btn').click();
    assert.equal(app.el('done-view').classList.contains('hidden'), false);
    assert.equal(app.el('progress-track').getAttribute('aria-valuenow'), '100');
    assert.equal(app.el('done-summary').textContent, '3 個字，記得 3 個，0 個明天再見。');
  } finally {
    app.cleanup();
  }
});

test('順手修正 #4: 電腦鍵盤選到卡片內的按鈕按 Enter，應執行該按鈕而不是翻面', async () => {
  const network = createMockNetwork();
  const app = await mountApp({ network });

  try {
    // 目前在正面
    assert.equal(app.el('card-front').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), true);

    // 焦點在正面「發音」按鈕上按 Enter（先冒泡到 flashcard，再冒泡到 document）
    const speakBtn = app.el('front-speak-btn');
    const evCard = await app.el('flashcard').dispatchEvent('keydown', { key: 'Enter', target: speakBtn });
    const evDoc = await app.document.dispatchEvent('keydown', { key: 'Enter', target: speakBtn });
    assert.equal(evCard.defaultPrevented, false, 'flashcard 不可攔截內部按鈕的 Enter');
    assert.equal(evDoc.defaultPrevented, false, 'document 不可攔截內部按鈕的 Enter');
    // 不可翻面
    assert.equal(app.el('card-front').classList.contains('hidden'), false);
    assert.equal(app.el('card-back').classList.contains('hidden'), true);

    // 焦點在 flashcard 本身按 Enter → 正常翻到背面（只翻一次）
    const evFlip = await app.el('flashcard').dispatchEvent('keydown', { key: 'Enter', target: app.el('flashcard') });
    assert.equal(evFlip.defaultPrevented, true);
    assert.equal(evFlip.propagationStopped, true);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    // 焦點在背面「編輯」按鈕上按 Enter → 不應翻回正面，且不攔截預設行為
    const editBtn = app.el('back-edit-btn');
    const evEditCard = await app.el('flashcard').dispatchEvent('keydown', { key: 'Enter', target: editBtn });
    const evEditDoc = await app.document.dispatchEvent('keydown', { key: 'Enter', target: editBtn });
    assert.equal(evEditCard.defaultPrevented, false);
    assert.equal(evEditDoc.defaultPrevented, false);
    assert.equal(app.el('card-back').classList.contains('hidden'), false);
    // 模擬瀏覽器原生 Enter 觸發按鈕 click → 開啟編輯畫面
    await editBtn.click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
  } finally {
    app.cleanup();
  }
});
