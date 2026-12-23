import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { utf8ToBase64 } from '../js/github.js';
import {
  clearWordLookupCaches,
  findPhrasesAtWord,
  lookupManualPhraseRange,
  lookupSingleWord,
  tokenizeExampleLine,
} from '../js/word-lookup.js';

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
    this.focused = false;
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
  focus() { this.focused = true; }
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
  cloneNode(deep = false) {
    const clone = new FakeElement(this.tagName.toLowerCase(), this.id);
    clone.classList = new FakeClassList([...this.classList._set]);
    clone.textContent = this.textContent;
    clone._innerHTML = this._innerHTML;
    clone.attributes = { ...this.attributes };
    clone.dataset = { ...this.dataset };
    if (deep) {
      for (const c of this.children) clone.appendChild(c.cloneNode(true));
    }
    return clone;
  }
}

class FakeStorage {
  constructor() {
    this.map = new Map();
    this.failSetKeys = new Set();
  }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) {
    if (this.failSetKeys.has(k) || this.failSetKeys.has('*')) {
      throw new Error('QuotaExceededError');
    }
    this.map.set(k, String(v));
  }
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
    word: overrides.word || 'subsidy',
    pos: overrides.pos || ['n.'],
    meaning: overrides.meaning || '補助款；津貼',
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

function makeGitHubPutResponse(newSha = 'sha-2') {
  return {
    ok: true,
    status: 200,
    async json() {
      return { content: { sha: newSha } };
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
      const text = fs.readFileSync(fullPath, 'utf8');
      return { ok: true, status: 200, async json() { return JSON.parse(text); } };
    }
    if (urlStr.startsWith('./samples/words.sample.json')) {
      const text = fs.readFileSync(path.join(repoRoot, 'samples/words.sample.json'), 'utf8');
      return { ok: true, status: 200, async json() { return JSON.parse(text); } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };
}

async function flushMicrotasks(rounds = 10) {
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
  const makeEl = (id, tag = 'div', classes = []) => {
    const e = new FakeElement(tag, id);
    for (const c of classes) e.classList.add(c);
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

  // 建立必要的 DOM 階層（使 closest / scrollTop 運作）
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
  const winListeners = new Map();
  let speechCancelCount = 0;
  const spokenTexts = [];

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
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getSelection: () => ({ toString: () => '' }),
    matchMedia: () => ({ matches: false }),
    speechSynthesis: {
      speak(u) { spokenTexts.push(u.text); u.onstart?.(); },
      cancel() { speechCancelCount += 1; },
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
  await import(`../js/app.js?t010=${importSeq}`);
  await flushMicrotasks(12);

  return {
    el: (id) => elements.get(id),
    backScroll,
    storage,
    spokenTexts,
    getSpeechCancelCount: () => speechCancelCount,
    setOnline: (val) => { globalThis.navigator.onLine = val; },
    async dispatchKeydown(key, target = elements.get('flashcard')) {
      const list = docListeners.get('keydown') || [];
      const ev = { key, target, preventDefault() {}, stopPropagation() {} };
      for (const fn of list) await fn(ev);
    },
  };
}

// =========================================================================
// AC-01: 點單字（變化形、獨立意思、所有格、連字號、大小寫、彎引號、查無）
// =========================================================================
test('T-010 AC-01: 單字切分與查詢規則（went/studies/left/fired/children\'s/well-known/大寫/彎引號/查無）', async () => {
  clearWordLookupCaches();
  const fetchImpl = createDiskDictFetch();

  // 1. 切分：帶 '、’、- 算一個字，標點不可點
  const tokens = tokenizeExampleLine("Children’s well-known story, isn't it?");
  const words = tokens.filter((t) => t.type === 'word').map((t) => t.text);
  assert.deepEqual(words, ['Children’s', 'well-known', 'story', "isn't", 'it']);
  assert.equal(tokens.map((t) => t.text).join(''), "Children’s well-known story, isn't it?");

  // 2. went -> 原形 go
  const went = await lookupSingleWord('went', { fetchImpl });
  assert.equal(went.found, true);
  assert.equal(went.entries[0].word, 'go');

  // 3. studies -> 原形 study
  const studies = await lookupSingleWord('studies', { fetchImpl });
  assert.equal(studies.found, true);
  assert.equal(studies.entries[0].word, 'study');

  // 4. left -> 原形 leave 在前，獨立意思 left 在後
  const left = await lookupSingleWord('left', { fetchImpl });
  assert.equal(left.found, true);
  assert.equal(left.entries[0].word, 'leave');
  assert.equal(left.entries[1].word, 'left');

  // 5. fired -> 原形 fire 在前
  const fired = await lookupSingleWord('fired', { fetchImpl });
  assert.equal(fired.found, true);
  assert.equal(fired.entries[0].word, 'fire');

  // 6. children's 與 children’s -> 去掉 's 後還原 child
  const ch1 = await lookupSingleWord("children's", { fetchImpl });
  const ch2 = await lookupSingleWord('Children’s', { fetchImpl });
  assert.equal(ch1.entries[0].word, 'child');
  assert.equal(ch2.entries[0].word, 'child');

  // 7. well-known、大寫開頭
  const wk = await lookupSingleWord('Well-Known', { fetchImpl });
  assert.equal(wk.found, true);
  assert.equal(wk.entries[0].word, 'well-known');

  // 8. 查不到的字
  const miss = await lookupSingleWord('florbazoid', { fetchImpl });
  assert.equal(miss.ok, true);
  assert.equal(miss.found, false);
  assert.equal(miss.entries.length, 0);
});

// =========================================================================
// AC-02: 認出片語（變化形、不跨標點/跨行、最多 3 個且長的在前）
// =========================================================================
test('T-010 AC-02: 片語比對（gave up 兩字、不跨逗號、長短排序最多 3 個）', async () => {
  clearWordLookupCaches();
  const fetchImpl = createDiskDictFetch();

  // gave up：點 gave 或 up 都列出 give up
  const lineTokens = tokenizeExampleLine('She never gave up on her dream.');
  const gaveRes = await findPhrasesAtWord(lineTokens, 2, { fetchImpl });
  const upRes = await findPhrasesAtWord(lineTokens, 3, { fetchImpl });
  assert.ok(gaveRes.phrases.some((p) => p.word === 'give up'), '點 gave 應認出 give up');
  assert.ok(upRes.phrases.some((p) => p.word === 'give up'), '點 up 應認出 give up');

  // 跨逗號不比對
  const commaTokens = tokenizeExampleLine('She gave, up on the hill.');
  const commaRes = await findPhrasesAtWord(commaTokens, 1, { fetchImpl });
  assert.ok(!commaRes.phrases.some((p) => p.word === 'give up'), '跨逗號不可認出 give up');

  // 同時符合多組長短片語：最多 3 個、長的在前
  const multiTokens = tokenizeExampleLine('We look forward to seeing you.');
  const multiRes = await findPhrasesAtWord(multiTokens, 1, { fetchImpl });
  assert.ok(multiRes.phrases.length >= 1 && multiRes.phrases.length <= 3);
  assert.equal(multiRes.phrases[0].word, 'look forward to');
  for (let i = 1; i < multiRes.phrases.length; i += 1) {
    assert.ok(multiRes.phrases[i - 1].wordCount >= multiRes.phrases[i].wordCount);
  }
});

// =========================================================================
// AC-03, AC-04, AC-07, AC-13: 點字不翻面、左右滑照常、換卡/翻面/復原/同步收起面板、已在單字庫、鍵盤保護
// =========================================================================
test('T-010 AC-03/04/07/13: 點字開面板不翻面、慢速舊結果不覆蓋、已在單字庫、鍵盤方向鍵不誤觸', async () => {
  const words = [
    makeWord({
      id: 'w1',
      word: 'alpha',
      example: 'He went away and gave up quickly.',
      due: '2026-12-20',
    }),
    makeWord({
      id: 'w2',
      word: 'beta',
      example: 'She studies hard every day.',
      due: '2026-12-20',
    }),
    makeWord({
      id: 'w3',
      word: 'go',
      level: 1,
      due: null,
    }),
  ];

  const slowGate = createGate();
  let holdSlow = false;
  const diskFetch = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('/contents/words.json')) {
      return makeGitHubGetResponse(words);
    }
    if (holdSlow && urlStr.includes('dict/qu.json')) {
      await slowGate.promise;
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'fake-token-t010' },
    fetchImpl: diskFetch,
  });

  // 翻到背面
  await app.el('flashcard').click();
  assert.equal(app.el('card-back').classList.contains('hidden'), false);

  // 點 went：不翻回正面、開面板、因為 go 已在單字庫 Lv.1 所以顯示「已在單字庫，Lv. 1」
  const wordBtns = app.el('back-example').querySelectorAll('.example-word-btn');
  const wentBtn = wordBtns.find((b) => b.textContent === 'went');
  assert.ok(wentBtn);
  await wentBtn.click();
  await flushMicrotasks(12);

  assert.equal(app.el('card-back').classList.contains('hidden'), false, '點字不可翻面');
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), false, '應開啟查詢面板');
  assert.equal(wentBtn.getAttribute('aria-pressed'), 'true');
  const panelText = collectText(app.el('lookup-panel-body'));
  assert.match(panelText, /go away/, '應先認出片語 go away');
  assert.match(panelText, /go/);
  assert.match(panelText, /已在單字庫，Lv\. 1/);
  const entries = app.el('lookup-panel-body').querySelectorAll('.lookup-entry');
  const goEntry = entries.find((entry) => entry.querySelector('.lookup-entry-word')?.textContent === 'go');
  assert.ok(goEntry, '應列出原形 go');
  assert.equal(goEntry.querySelectorAll('.lookup-add-btn').length, 0, '已在單字庫的 go 不可顯示加入單字卡');

  // AC-13: 面板開啟時按 ArrowRight 不可誤觸「記得」
  await app.dispatchKeydown('ArrowRight', wentBtn);
  assert.equal(app.el('back-word').textContent, 'alpha', '方向鍵不可誤觸判定');

  // AC-13: Escape 關閉面板
  await app.dispatchKeydown('Escape', wentBtn);
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), true);

  // AC-04: 慢速請求途中翻面 -> 面板關閉、發音停止，慢速結果回來時不可覆蓋
  holdSlow = true;
  const quicklyBtn = wordBtns.find((b) => b.textContent === 'quickly');
  const cancelsBefore = app.getSpeechCancelCount();
  await quicklyBtn.click();
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), false);

  // 翻面（點空白處）
  await app.el('flashcard').click();
  assert.equal(app.el('card-back').classList.contains('hidden'), true);
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), true);
  assert.ok(app.getSpeechCancelCount() > cancelsBefore, '收起面板應停止發音');

  // 放行慢速請求，面板應仍保持關閉
  holdSlow = false;
  slowGate.resolve();
  await flushMicrotasks(12);
  assert.equal(app.el('word-lookup-panel').classList.contains('hidden'), true, '舊請求回來不可重開面板');

  // AC-03: 在例句上左右滑應觸發判定
  await app.el('flashcard').click(); // 翻回背面
  const gaveBtn = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'gave');
  await app.el('flashcard').dispatchEvent('touchstart', { target: gaveBtn, touches: [{ clientX: 20, clientY: 100 }] });
  await app.el('flashcard').dispatchEvent('touchmove', { target: gaveBtn, touches: [{ clientX: 140, clientY: 100 }] });
  await app.el('flashcard').dispatchEvent('touchend', { target: gaveBtn, changedTouches: [{ clientX: 140, clientY: 100 }] });
  await flushMicrotasks(5);
  // 應已切到下一張 beta（或動畫中待切換）
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(app.el('front-word').textContent, 'beta', '在例句上右滑應觸發記得並換卡');
});

// =========================================================================
// AC-05 & AC-06: 加入單字卡（回到原卡背面與捲動位置、不蓋掉新增頁草稿）
// =========================================================================
test('T-010 AC-05 & AC-06: 從面板加入單字卡不動新增頁草稿，儲存/取消後回到原卡背面與捲動位置', async () => {
  const words = [
    makeWord({
      id: 'w1',
      word: 'alpha',
      example: 'She gave up early.\nHe found a tranquil spot.',
      due: '2026-12-20',
    }),
  ];
  let putCount = 0;
  let lastPutWords = null;
  const fetchImpl = createDiskDictFetch(async (urlStr, opts) => {
    if (urlStr.includes('/contents/words.json') && (!opts || opts.method !== 'PUT')) {
      return makeGitHubGetResponse(words);
    }
    if (urlStr.includes('/contents/words.json') && opts && opts.method === 'PUT') {
      putCount += 1;
      const body = JSON.parse(opts.body);
      lastPutWords = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      return makeGitHubPutResponse();
    }
    return undefined;
  });

  const existingDraft = {
    word: 'draftword',
    pos: ['n.'],
    meaning: '原本草稿解釋',
    example: 'Draft example.',
    similar: '',
    note: '不要刪掉我',
    moreExpanded: true,
  };

  const app = await createAppHarness({
    initialStorage: {
      vocab_app_v1_token: 'fake-token-t010',
      vocab_app_v1_add_draft: JSON.stringify(existingDraft),
    },
    fetchImpl,
  });

  await app.el('flashcard').click();
  app.backScroll.scrollTop = 185;

  // 點 tranquil
  const tranquilBtn = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'tranquil');
  assert.ok(tranquilBtn);
  await tranquilBtn.click();
  await flushMicrotasks(12);

  const addBtn = app.el('lookup-panel-body').querySelector('.lookup-add-btn');
  assert.ok(addBtn);
  await addBtn.click();

  // 應開啟表單並預填原形、詞性、解釋與點到的那一行例句
  assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
  assert.equal(app.el('word-form-word').value, 'tranquil');
  assert.equal(app.el('word-form-example').value, 'He found a tranquil spot.');
  assert.ok(app.el('word-form-meaning').value.length > 0);

  // 直接取消 -> 不跳放棄確認，直接回同一張卡背面與原捲動位置
  await app.el('word-form-cancel-btn').click();
  assert.equal(app.el('review-view').classList.contains('hidden'), false);
  assert.equal(app.el('card-back').classList.contains('hidden'), false);
  assert.equal(app.backScroll.scrollTop, 185);

  // 再點一次 -> 修改後取消 -> 顯示放棄確認
  const tranquilBtn2 = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'tranquil');
  await tranquilBtn2.click();
  await flushMicrotasks(12);
  await app.el('lookup-panel-body').querySelector('.lookup-add-btn').click();
  app.el('word-form-note').value = '臨時筆記';
  await app.el('word-form-cancel-btn').click();
  assert.equal(app.el('word-form-discard-banner').classList.contains('hidden'), false, '改過後取消應出現放棄確認');

  // 繼續編輯並按儲存 -> 只新增一筆、只寫入一次、回到原卡背面與原捲動位置
  await app.el('word-form-discard-stay-btn').click();
  await app.el('word-form').dispatchEvent('submit');
  await flushMicrotasks(15);

  assert.equal(putCount, 1, '應只寫入 GitHub 一次');
  assert.equal(lastPutWords.length, 2, '應只新增一筆單字');
  const added = lastPutWords.find((w) => w.word === 'tranquil');
  assert.ok(added);
  assert.equal(added.level, 2);
  assert.equal(app.el('review-view').classList.contains('hidden'), false);
  assert.equal(app.el('card-back').classList.contains('hidden'), false);
  assert.equal(app.backScroll.scrollTop, 185);

  // AC-06: 驗證新增頁原有草稿完全未動
  const savedDraftAfter = JSON.parse(app.storage.getItem('vocab_app_v1_add_draft'));
  assert.equal(savedDraftAfter.word, 'draftword');
  assert.equal(savedDraftAfter.meaning, '原本草稿解釋');
  assert.equal(savedDraftAfter.note, '不要刪掉我');

  // AC-07: 剛新增未同步/已同步的 tranquil 再點一次，應顯示「已在單字庫，Lv. 2」
  const tranquilBtn3 = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'tranquil');
  await tranquilBtn3.click();
  await flushMicrotasks(12);
  assert.match(collectText(app.el('lookup-panel-body')), /已在單字庫，Lv\. 2/);
});

// =========================================================================
// AC-08: 手動選片語（往前、往後、超過 8 字、跨行、取消、查無時按了才送 MyMemory）
// =========================================================================
test('T-010 AC-08: 自己選片語（往前/往後/超 8 字/跨行/取消/沒按翻譯不送請求）', async () => {
  const words = [
    makeWord({
      id: 'w1',
      word: 'alpha',
      example: 'One two three four five six seven eight nine ten.\nSecond line here.',
      due: '2026-12-20',
    }),
  ];

  const myMemoryUrls = [];
  const fetchImpl = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('/contents/words.json')) {
      return makeGitHubGetResponse(words);
    }
    if (urlStr.includes('api.mymemory.translated.net')) {
      myMemoryUrls.push(urlStr);
      return {
        ok: true,
        status: 200,
        async json() {
          return { responseStatus: 200, responseData: { translatedText: '二三四' } };
        },
      };
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'fake-token-t010' },
    fetchImpl,
  });

  await app.el('flashcard').click();
  const btns = app.el('back-example').querySelectorAll('.example-word-btn');
  // 點 four (index 3) -> 按「選片語」
  await btns[3].click();
  await flushMicrotasks(10);
  await app.el('lookup-select-phrase-btn').click();

  // 跨行選（點第二行 Second，index 10）-> 錯誤訊息，不送請求
  await btns[10].click();
  assert.match(collectText(app.el('lookup-panel-body')), /不可跨行/);
  assert.equal(myMemoryUrls.length, 0);

  // 超過 8 字（先取消，改點 One index 0 -> 選片語 -> 點 ten index 9 = 10 字）
  await app.el('lookup-select-phrase-btn').click(); // 取消
  await flushMicrotasks(8);
  await btns[0].click();
  await flushMicrotasks(8);
  await app.el('lookup-select-phrase-btn').click();
  await btns[9].click();
  assert.match(collectText(app.el('lookup-panel-body')), /最多選 8 個字/);
  assert.equal(myMemoryUrls.length, 0);

  // 往前選（從 four index 3 往前點 two index 1 -> "two three four"）
  await app.el('lookup-select-phrase-btn').click(); // 取消
  await flushMicrotasks(8);
  await btns[3].click();
  await flushMicrotasks(8);
  await app.el('lookup-select-phrase-btn').click();
  await btns[1].click();
  await flushMicrotasks(12);

  // 查無此片語 -> 沒按翻譯前絕不送 MyMemory 請求
  assert.equal(myMemoryUrls.length, 0, '沒按翻譯前不可送出 MyMemory 請求');
  const trBtn = app.el('lookup-panel-body').querySelector('.lookup-translate-btn');
  assert.ok(trBtn, '字典查無片語時應顯示「翻譯這幾個字」按鈕');

  // 按了才送出，且請求只含選到的字
  await trBtn.click();
  await flushMicrotasks(12);
  assert.equal(myMemoryUrls.length, 1);
  assert.ok(decodeURIComponent(myMemoryUrls[0]).includes('q=two three four&'));
  assert.match(collectText(app.el('lookup-panel-body')), /機器翻譯，僅供參考/);
  assert.match(collectText(app.el('lookup-panel-body')), /二三四/);
});

// =========================================================================
// AC-09 & AC-10: 離線/字典失敗/儲存空間不足 + 範例模式不寫入 GitHub
// =========================================================================
test('T-010 AC-09 & AC-10: 離線與字典失敗有清楚訊息、範例模式加入不寫 GitHub', async () => {
  const githubCalls = [];
  const fetchImpl = createDiskDictFetch(async (urlStr) => {
    if (urlStr.includes('api.github.com')) {
      githubCalls.push(urlStr);
      return { ok: false, status: 500, async json() { return {}; } };
    }
    if (urlStr.includes('dict/fa.json') || urlStr.includes('dict/inflections/fa.json')) {
      throw new Error('NetworkError');
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: {
      vocab_app_v1_meta: JSON.stringify({ mode: 'demo' }),
    },
    fetchImpl,
  });

  // 範例模式翻到背面
  await app.el('flashcard').click();
  const farmBtn = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'farm');
  assert.ok(farmBtn);
  await farmBtn.click();
  await flushMicrotasks(12);
  assert.match(collectText(app.el('lookup-panel-body')), /暫時讀不到|離線/);

  // 範例模式點 government -> 加入單字卡 -> 只影響範例資料、不呼叫 GitHub
  const govBtn = app.el('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'government');
  await govBtn.click();
  await flushMicrotasks(12);
  const govEntry = app.el('lookup-panel-body').querySelectorAll('.lookup-entry')
    .find((entry) => entry.querySelector('.lookup-entry-word')?.textContent === 'government');
  assert.ok(govEntry);
  const addBtn = govEntry.querySelector('.lookup-add-btn');
  assert.ok(addBtn);
  await addBtn.click();
  await app.el('word-form').dispatchEvent('submit');
  await flushMicrotasks(10);

  assert.equal(githubCalls.length, 0, '範例模式不可呼叫 GitHub');
  const demoPending = JSON.parse(app.storage.getItem('vocab_app_v1_demo_pending'));
  assert.equal(Object.values(demoPending).some((w) => w.word === 'government'), true);
});

// =========================================================================
// AC-11: 字典大小上限、檔名規則、純文字防 XSS、sw.js 版本
// =========================================================================
test('T-010 AC-11: 字典分檔大小與上限檢查、無底線檔名、sw.js v9 且不預先快取 dict/', () => {
  const inflDir = path.join(repoRoot, 'dict/inflections');
  const phraseDir = path.join(repoRoot, 'dict/phrases');
  assert.ok(fs.existsSync(inflDir), 'dict/inflections 必須存在');
  assert.ok(fs.existsSync(phraseDir), 'dict/phrases 必須存在');

  let totalAddedBytes = 0;
  for (const dir of [inflDir, phraseDir]) {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length > 0);
    for (const f of files) {
      assert.ok(!f.startsWith('_'), `${dir}/${f} 不可底線開頭`);
      const stat = fs.statSync(path.join(dir, f));
      assert.ok(stat.size <= 300 * 1024, `${dir}/${f} 超過 300 KB (${stat.size})`);
      totalAddedBytes += stat.size;
    }
  }
  assert.ok(totalAddedBytes <= 6 * 1024 * 1024, `新增字典總量超過 6 MB (${totalAddedBytes})`);

  const sw = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  const ver = sw.match(/vocab-app-shell-v(\d+)/);
  assert.ok(ver && Number(ver[1]) >= 9, 'sw.js 快取版本應為 v9 以上');
  assert.ok(sw.includes('./js/word-lookup.js'), 'sw.js 應預先快取 word-lookup.js');
  assert.ok(!sw.includes('./dict/'), 'sw.js 不可預先快取 dict/');
});

// =========================================================================
// AC-14 (#18): 從搜尋改目前卡片拼法，寫入失敗後重試成功，今日卡片、順序和翻面不變
// =========================================================================
test('T-010 AC-14 (#18): 搜尋改目前卡片拼法，寫入失敗後重試成功，今日卡片順序與翻面不變', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'alpha', due: '2026-12-20' }),
    makeWord({ id: 'w2', word: 'beta', due: '2026-12-20' }),
  ];
  let failNextPut = true;
  const fetchImpl = createDiskDictFetch(async (urlStr, opts) => {
    if (urlStr.includes('/contents/words.json') && (!opts || opts.method !== 'PUT')) {
      return makeGitHubGetResponse(words);
    }
    if (urlStr.includes('/contents/words.json') && opts && opts.method === 'PUT') {
      if (failNextPut) {
        failNextPut = false;
        return { ok: false, status: 500, async json() { return { message: 'server error' }; } };
      }
      return makeGitHubPutResponse();
    }
    return undefined;
  });

  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'fake-token-t010' },
    fetchImpl,
  });

  // 翻到 alpha 背面
  await app.el('flashcard').click();
  assert.equal(app.el('back-word').textContent, 'alpha');
  assert.equal(app.el('card-back').classList.contains('hidden'), false);

  // 去搜尋改 alpha 拼法為 zebra（會排在 beta 後面）
  await app.el('nav-search-btn').click();
  app.el('search-input').value = 'alpha';
  await app.el('search-input').dispatchEvent('input');
  const row = app.el('search-results-list').children[0];
  await row.click();
  app.el('word-form-word').value = 'zebra';
  await app.el('word-form').dispatchEvent('submit');
  await flushMicrotasks(15); // 這次 PUT 會失敗

  // 回今日，此時卡片仍是 zebra 背面
  await app.el('nav-today-btn').click();
  assert.equal(app.el('back-word').textContent, 'zebra');
  assert.equal(app.el('card-back').classList.contains('hidden'), false);

  // 重試同步並成功 -> 卡片仍是 zebra 且維持背面（不被重排到 beta、不翻回正面）
  await app.el('sync-status-btn').click();
  await flushMicrotasks(15);
  assert.equal(app.el('back-word').textContent, 'zebra', '重試成功後目前卡片不可換成 beta');
  assert.equal(app.el('card-back').classList.contains('hidden'), false, '重試成功後不可翻回正面');
});

// =========================================================================
// AC-14 (#19): 首次讀取中切範例，又儲存無效的新權杖 -> 重新讀取自己的單字庫，不停在設定頁
// =========================================================================
test('T-010 AC-14 (#19): 首次讀取中切範例再存無效新權杖，重讀自己單字庫不停在設定頁', async () => {
  const words = [makeWord({ id: 'w1', word: 'alpha', due: '2026-12-20' })];
  const initialGate = createGate();
  const demoGate = createGate();
  let githubReadCount = 0;

  const fetchImpl = async (url, opts) => {
    const urlStr = String(url);
    const auth = opts?.headers?.Authorization || '';
    if (urlStr.includes('/contents/words.json')) {
      if (auth.includes('invalid-new-token')) {
        return { ok: false, status: 401, async json() { return { message: 'Bad credentials' }; } };
      }
      githubReadCount += 1;
      if (githubReadCount === 1) {
        await initialGate.promise;
      }
      return makeGitHubGetResponse(words);
    }
    if (urlStr.includes('words.sample.json')) {
      await demoGate.promise;
      return { ok: true, status: 200, async json() { return words; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const app = await createAppHarness({
    initialStorage: { vocab_app_v1_token: 'valid-original-token' },
    fetchImpl,
  });

  // 1. 首次讀取進行中，切範例（範例也卡在讀取中）
  await app.el('settings-open-btn').click();
  await app.el('settings-demo-btn').click();
  await app.el('settings-demo-confirm-btn').click();

  // 2. 等待範例期間，開設定儲存無效的新權杖
  await app.el('settings-open-btn').click();
  app.el('settings-token-input').value = 'invalid-new-token';
  await app.el('settings-save-token-btn').click();
  await flushMicrotasks(15);

  // 應自動用原權杖重讀自己的單字庫並進入複習畫面，不停在 setup-view
  assert.equal(app.el('review-view').classList.contains('hidden'), false, '應重讀並進入複習畫面');
  assert.equal(app.el('setup-view').classList.contains('hidden'), true, '不可停在首次設定頁');
  assert.equal(app.el('front-word').textContent, 'alpha');
  assert.equal(app.storage.getItem('vocab_app_v1_token'), 'valid-original-token');

  initialGate.resolve();
  demoGate.resolve();
  await flushMicrotasks(5);
});
