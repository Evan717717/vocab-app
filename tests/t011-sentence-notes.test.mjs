import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { utf8ToBase64 } from '../js/github.js';
import { clearWordLookupCaches, tokenizeExampleLine } from '../js/word-lookup.js';
import {
  computeSentenceLineHash,
  createSentenceNotesManager,
  findNotePhrasesAtWord,
  validateSentenceNoteItem,
} from '../js/sentence-notes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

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
    this.scrollTop = 0;
    this.scrollHeight = 400;
    this.clientHeight = 200;
    this.scrollIntoViewCalls = [];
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
  focus() {}
  scrollIntoView(opts) { this.scrollIntoViewCalls.push(opts || true); }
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
    word: overrides.word || 'alpha',
    pos: overrides.pos || ['n.'],
    meaning: overrides.meaning || '測試單字',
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
      return {
        sha,
        encoding: 'base64',
        content: utf8ToBase64(JSON.stringify(words)),
      };
    },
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
      if (!fs.existsSync(fullPath)) {
        return { ok: false, status: 404, async json() { return {}; } };
      }
      return { ok: true, status: 200, async json() { return JSON.parse(fs.readFileSync(fullPath, 'utf8')); } };
    }
    if (urlStr.startsWith('./samples/words.sample.json')) {
      return { ok: true, status: 200, async json() { return JSON.parse(fs.readFileSync(path.join(repoRoot, 'samples/words.sample.json'), 'utf8')); } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function createAppHarness({
  initialStorage = {},
  fetchImpl,
  online = true,
} = {}) {
  clearWordLookupCaches();
  const storage = new FakeStorage();
  for (const [k, v] of Object.entries(initialStorage)) {
    storage.setItem(k, v);
  }

  const elements = new Map();
  const makeEl = (id, tag = 'div') => {
    const e = new FakeElement(tag, id);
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

  const backScroll = new FakeElement('div');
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

  const docListeners = new Map();
  globalThis.localStorage = storage;
  globalThis.fetch = fetchImpl || createDiskDictFetch();
  globalThis.document = {
    documentElement: { dataset: {} },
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
    addEventListener: () => {},
    getSelection: () => ({ toString: () => '' }),
    matchMedia: () => ({ matches: false }),
    speechSynthesis: {
      speak(u) { u.onstart?.(); },
      cancel() {},
      getVoices: () => [],
    },
  };
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.lang = 'en-US'; this.rate = 1; }
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: online },
    configurable: true,
    writable: true,
  });
  globalThis.location = { protocol: 'https:' };

  importSeq += 1;
  await import(`../js/app.js?t011=${importSeq}`);
  await flushMicrotasks(15);

  return {
    el: (id) => elements.get(id),
    backScroll,
    storage,
    setOnline: (val) => { globalThis.navigator.onLine = val; },
    async dispatchKeydown(key, target = elements.get('flashcard')) {
      const list = docListeners.get('keydown') || [];
      const ev = { key, target, preventDefault() {}, stopPropagation() {} };
      for (const fn of list) await fn(ev);
    },
  };
}

// =========================================================================
// AC-03: 隔開的片語與重複單字的位置比對
// =========================================================================
test('T-011 AC-03: 隔開的片語與同一個字出現兩次的位置比對', () => {
  const line = 'He put the meeting off because he gave up and gave in.';
  const tokens = tokenizeExampleLine(line);
  const note = validateSentenceNoteItem({
    en: line,
    phrases: [
      { parts: ['put', 'off'], base: 'put off', zh: '延期' },
      { parts: ['gave', 'up'], base: 'give up', zh: '放棄' },
      { parts: ['gave', 'in'], base: 'give in', zh: '屈服' },
    ],
    chunks: [],
    grammar: [],
    zh: '他把會議延期了。',
  }, line);
  assert.ok(note);

  // put (1) 與 off (4) 都對應 put off；中間的 the (2), meeting (3) 不對應
  assert.deepEqual(findNotePhrasesAtWord(tokens, note, 1).map((p) => p.base), ['put off']);
  assert.deepEqual(findNotePhrasesAtWord(tokens, note, 4).map((p) => p.base), ['put off']);
  assert.deepEqual(findNotePhrasesAtWord(tokens, note, 2), []);

  // 第一個 gave (7) 對應 give up，第二個 gave (10) 對應 give in
  assert.deepEqual(findNotePhrasesAtWord(tokens, note, 7).map((p) => p.base), ['give up']);
  assert.deepEqual(findNotePhrasesAtWord(tokens, note, 10).map((p) => p.base), ['give in']);
});

// =========================================================================
// AC-08: 格式驗證（en 不符、chunks 接起來不等於整句、HTML 純文字）
// =========================================================================
test('T-011 AC-08: 資料驗證略過壞欄位，合法欄位照常保留', () => {
  const line = 'The cat sat on the mat.';

  // en 不符 -> 整筆略過
  assert.equal(validateSentenceNoteItem({ en: 'Different sentence.', zh: '翻譯' }, line), null);

  // chunks 接起來不等於整句 -> 只略過 chunks，保留 grammar 與 zh
  const partial = validateSentenceNoteItem({
    en: line,
    phrases: [],
    chunks: [
      { en: 'The cat', zh: '貓', type: 'grammar', why: '主詞' },
      { en: 'on the floor.', zh: '在地上', type: 'grammar', why: '錯句' },
    ],
    grammar: ['<script>alert(1)</script> 過去式'],
    zh: '<b>貓坐在墊子上。</b>',
  }, line);
  assert.ok(partial);
  assert.equal(partial.chunks.length, 0, '不符整句的 chunks 應略過');
  assert.equal(partial.grammar.length, 1);
  assert.equal(partial.zh, '<b>貓坐在墊子上。</b>');
});

// =========================================================================
// AC-01, AC-02, AC-04, AC-05, AC-10, AC-12: 範例模式完整走一次（拆句子/點段/片語加入/文法/整句翻譯/鍵盤）
// =========================================================================
test('T-011 AC-01/02/04/05/10/12: 範例模式拆句子、點段、片語加入單字卡、文法與整句翻譯（零 GitHub/MyMemory 請求）', async () => {
  const externalUrls = [];
  const fetchImpl = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('api.github.com') || urlStr.includes('mymemory')) {
      externalUrls.push(urlStr);
      return { ok: false, status: 500, async json() { return {}; } };
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: {
      vocab_app_v1_meta: JSON.stringify({ mode: 'demo' }),
    },
    fetchImpl,
  });

  // 翻到第一張範例卡背面（She has great affection for her dog.）
  await app.el('flashcard').click();
  assert.equal(app.el('card-back').classList.contains('hidden'), false);

  // AC-01: 一開始只有英文，沒有切點、文法、中文
  assert.equal(app.el('back-example').querySelectorAll('.example-chunk-btn').length, 0);
  const splitBtn = app.el('back-example').querySelector('.example-split-btn');
  const grammarBtn = app.el('back-example').querySelector('.example-grammar-btn');
  const translateBtn = app.el('back-example').querySelector('.example-line-translate-btn');
  assert.ok(splitBtn && grammarBtn && translateBtn);
  assert.equal(splitBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(grammarBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(translateBtn.getAttribute('aria-expanded'), 'false');

  // 按「拆句子」-> 出現切點（chunks），不顯示中文，面板仍未開
  await splitBtn.click();
  assert.equal(splitBtn.getAttribute('aria-expanded'), 'true');
  const chunks = app.el('back-example').querySelectorAll('.example-chunk-btn');
  assert.equal(chunks.length, 3);
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), true);

  // 點第一段 -> 開面板，顯示中文、文法標籤與原因；不翻面
  await chunks[0].click();
  assert.equal(app.el('card-back').classList.contains('hidden'), false);
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), false);
  assert.equal(chunks[0].getAttribute('aria-pressed'), 'true');
  const text0 = collectText(app.el('lookup-panel-body'));
  assert.match(text0, /文法/);
  assert.match(text0, /主詞/);

  // AC-12: 面板開著按 ArrowRight 不可誤觸判定
  const curWordBefore = app.el('back-word').textContent;
  await app.dispatchKeydown('ArrowRight', chunks[0]);
  assert.equal(app.el('back-word').textContent, curWordBefore);

  // 點第三段（含片語 government subsidy）-> 切換面板內容並可加入單字卡（AC-04）
  await chunks[2].click();
  assert.equal(chunks[0].getAttribute('aria-pressed'), 'false');
  assert.equal(chunks[2].getAttribute('aria-pressed'), 'true');
  const text2 = collectText(app.el('lookup-panel-body'));
  assert.match(text2, /片語/);
  assert.match(text2, /government subsidy/);

  const addBtn = app.el('lookup-panel-body').querySelector('.lookup-add-btn');
  assert.ok(addBtn);
  await addBtn.click();
  assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
  assert.equal(app.el('word-form-word').value, 'government subsidy');
  assert.match(app.el('word-form-meaning').value, /政府補助/);
  assert.equal(app.el('word-form-example').value, 'The farm gets a government subsidy.');

  // 取消回到原卡背面
  await app.el('word-form-cancel-btn').click();
  assert.equal(app.el('review-view').classList.contains('hidden'), false);
  assert.equal(app.el('card-back').classList.contains('hidden'), false);

  // AC-05: 按「文法」與「整句翻譯」-> 有寫好的中文不呼叫 MyMemory
  const grammarBtn2 = app.el('back-example').querySelector('.example-grammar-btn');
  const translateBtn2 = app.el('back-example').querySelector('.example-line-translate-btn');
  await grammarBtn2.click();
  assert.equal(grammarBtn2.getAttribute('aria-expanded'), 'true');
  assert.equal(app.el('back-example').querySelector('.example-grammar-box').classList.contains('hidden'), false);

  await translateBtn2.click();
  assert.equal(translateBtn2.getAttribute('aria-expanded'), 'true');
  assert.match(collectText(app.el('back-example').querySelector('.example-line-translation')), /農場/);

  // 範例模式全程不應連線 GitHub 或 MyMemory
  assert.equal(externalUrls.length, 0);
});

// =========================================================================
// AC-06, AC-07, AC-08, AC-09: manifest sha 差異更新、不重讀未變更檔案、404/403/壞檔、離線可看、清除權杖清光
// =========================================================================
test('T-011 AC-07/08/09: manifest sha 判斷只重讀變更檔、404/403 靜默略過、離線可看、清除權杖清空', async () => {
  const lineA = 'He put the plan off for a week.';
  const hashA = computeSentenceLineHash(lineA);
  const prefixA = hashA.slice(0, 2);

  let mode = '404'; // 404 -> v1 -> v1-same -> v2-updated -> offline
  let shardFetchCount = 0;

  const fetchImpl = async (url) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/contents/notes')) {
      if (mode === '404') return { ok: false, status: 404, async json() { return {}; } };
      if (mode === '403') return { ok: false, status: 403, async json() { return {}; } };
      const sha = mode === 'v2-updated' ? 'sha-v2' : 'sha-v1';
      return {
        ok: true,
        status: 200,
        async json() { return [{ name: `${prefixA}.json`, sha }]; },
      };
    }
    if (urlStr.endsWith(`/contents/notes/${prefixA}.json`)) {
      shardFetchCount += 1;
      const zh = mode === 'v2-updated' ? '他把計畫延後了一週（新版）。' : '他把計畫延後了一週。';
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            v: 1,
            items: {
              [hashA]: {
                en: lineA,
                phrases: [{ parts: ['put', 'off'], base: 'put off', zh: '延後' }],
                chunks: [
                  { en: 'He put the plan off', zh: '他把計畫延後', type: 'phrase', why: 'put off 分離片語' },
                  { en: 'for a week.', zh: '一週。', type: 'grammar', why: '時間長度' },
                ],
                grammar: ['put ... off 表示延期'],
                zh,
              },
            },
          };
        },
      };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  const mgr = createSentenceNotesManager({ fetchImpl });

  // 1. notes/ 404 -> 沒有說明，不報錯，且不永久鎖死
  await mgr.refreshManifest('tok1');
  assert.equal(await mgr.getNoteForLine(lineA, { token: 'tok1' }), null);
  assert.equal(shardFetchCount, 0);

  // 2. 後來補上 notes/ v1 -> 重新 refreshManifest 後抓到新說明
  mode = 'v1';
  await mgr.refreshManifest('tok1');
  const note1 = await mgr.getNoteForLine(lineA, { token: 'tok1' });
  assert.ok(note1);
  assert.equal(note1.zh, '他把計畫延後了一週。');
  assert.equal(shardFetchCount, 1);

  // 3. 再次同步 sha 沒變 -> 不重讀分檔！
  mode = 'v1-same';
  await mgr.refreshManifest('tok1');
  const noteSame = await mgr.getNoteForLine(lineA, { token: 'tok1' });
  assert.equal(noteSame.zh, '他把計畫延後了一週。');
  assert.equal(shardFetchCount, 1, 'sha 未變更時不可重讀該檔');

  // 4. sha 更新為 v2 -> 重讀並拿到新版
  mode = 'v2-updated';
  await mgr.refreshManifest('tok1');
  const note2 = await mgr.getNoteForLine(lineA, { token: 'tok1' });
  assert.equal(note2.zh, '他把計畫延後了一週（新版）。');
  assert.equal(shardFetchCount, 2, 'sha 變更時應重讀該檔');

  // 5. 離線仍可看已快取的說明
  globalThis.navigator.onLine = false;
  const noteOffline = await mgr.getNoteForLine(lineA, { token: 'tok1' });
  assert.equal(noteOffline.zh, '他把計畫延後了一週（新版）。');

  // 6. 清除權杖 -> 本機與記憶體皆清空
  await mgr.clearCache();
  assert.equal(mgr.getNoteSync(lineA, 'github'), null);
  assert.equal(await mgr.getNoteForLine(lineA, { token: '' }), null);
});

// =========================================================================
// AC-06: 多行例句只有部分有說明、沒有說明的句子不顯示拆句子與文法
// =========================================================================
test('T-011 AC-06: 多行例句只有部分有說明，各自獨立按鈕與狀態', async () => {
  const line1 = 'She turned down the offer.';
  const line2 = 'No notes for this line.';
  const hash1 = computeSentenceLineHash(line1);
  const prefix1 = hash1.slice(0, 2);

  const words = [
    makeWord({
      id: 'w1',
      word: 'offer',
      example: `${line1}\n${line2}`,
      due: '2026-12-20',
    }),
  ];

  const fetchImpl = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('/contents/words.json')) {
      return makeGitHubGetResponse(words);
    }
    if (urlStr.endsWith('/contents/notes')) {
      return { ok: true, status: 200, async json() { return [{ name: `${prefix1}.json`, sha: 'sha-1' }]; } };
    }
    if (urlStr.endsWith(`/contents/notes/${prefix1}.json`)) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            v: 1,
            items: {
              [hash1]: {
                en: line1,
                phrases: [{ parts: ['turned', 'down'], base: 'turn down', zh: '拒絕' }],
                chunks: [
                  { en: 'She turned down', zh: '她拒絕了', type: 'phrase', why: 'turn down = 拒絕' },
                  { en: 'the offer.', zh: '這份提議。', type: 'grammar', why: '受詞' },
                ],
                grammar: ['turn down 過去式為 turned down'],
                zh: '她拒絕了這份提議。',
              },
            },
          };
        },
      };
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'fake-token-t011' },
    fetchImpl,
  });

  await app.el('flashcard').click();
  await flushMicrotasks(15);

  const lineBlocks = app.el('back-example').querySelectorAll('.example-line-block');
  assert.equal(lineBlocks.length, 2);

  // 第一行有拆句子、文法、整句翻譯
  assert.ok(lineBlocks[0].querySelector('.example-split-btn'));
  assert.ok(lineBlocks[0].querySelector('.example-grammar-btn'));
  assert.ok(lineBlocks[0].querySelector('.example-line-translate-btn'));

  // 第二行沒有說明 -> 不可顯示拆句子與文法
  assert.equal(lineBlocks[1].querySelector('.example-split-btn'), null);
  assert.equal(lineBlocks[1].querySelector('.example-grammar-btn'), null);

  // sw.js 應預先快取 sentence-notes.js 且絕不快取 api.github.com
  const sw = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  assert.ok(sw.includes('./js/sentence-notes.js'));
  assert.ok(sw.includes("url.hostname === 'api.github.com'"));
});
