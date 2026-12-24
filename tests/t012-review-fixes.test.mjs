import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeAudioHash } from '../js/audio.js';
import { utf8ToBase64 } from '../js/github.js';
import { clearWordLookupCaches } from '../js/word-lookup.js';
import { computeWordSensesSrcHash } from '../js/senses.js';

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
    if (child && typeof child === 'object') {
      child.parentElement = this;
      this.children.push(child);
    }
    return child;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const event = {
      type: ev.type,
      target: ev.target || this,
      currentTarget: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...ev,
    };
    const arr = this.listeners.get(event.type) || [];
    for (const fn of [...arr]) fn(event);
    if (!event.propagationStopped && this.parentElement) {
      this.parentElement.dispatchEvent({ ...event, currentTarget: this.parentElement });
    }
    return !event.defaultPrevented;
  }
  click() { return this.dispatchEvent({ type: 'click', target: this }); }
  focus() { if (this._doc) this._doc.activeElement = this; }
  blur() { if (this._doc && this._doc.activeElement === this) this._doc.activeElement = null; }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children || []) {
        if (matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  getBoundingClientRect() { return { top: 0, bottom: 30, left: 0, right: 100, width: 100, height: 30 }; }
}

function matchesSelector(el, selector) {
  if (!el || !selector) return false;
  return selector.split(',').map((s) => s.trim()).filter(Boolean).some((sel) => {
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    if (sel.startsWith('.')) return el.classList && el.classList.contains(sel.slice(1));
    return el.tagName === sel.toUpperCase();
  });
}

function createFakeLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
}

function createFakeIndexedDB({ initialDbs = {} } = {}) {
  const dbs = new Map();
  for (const [dbName, storeMap] of Object.entries(initialDbs)) {
    const map = new Map();
    for (const [storeName, entries] of Object.entries(storeMap)) {
      map.set(storeName, new Map(Object.entries(entries)));
    }
    dbs.set(dbName, map);
  }
  return {
    open(dbName) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        const isNew = !dbs.has(dbName);
        if (isNew) dbs.set(dbName, new Map());
        const storeMap = dbs.get(dbName);
        const db = {
          objectStoreNames: { contains: (name) => storeMap.has(name) },
          createObjectStore: (name) => {
            if (!storeMap.has(name)) storeMap.set(name, new Map());
            return {};
          },
          close: () => {},
          transaction: () => {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: (name) => {
                if (!storeMap.has(name)) storeMap.set(name, new Map());
                const entries = storeMap.get(name);
                return {
                  get: (key) => {
                    const r = { result: entries.has(key) ? structuredClone(entries.get(key)) : undefined, onsuccess: null };
                    queueMicrotask(() => { r.onsuccess?.(); tx.oncomplete?.(); });
                    return r;
                  },
                  put: (val) => {
                    const key = val.prefix ?? val.key ?? val.hash;
                    entries.set(key, structuredClone(val));
                    queueMicrotask(() => { tx.oncomplete?.(); });
                    return {};
                  },
                  clear: () => {
                    entries.clear();
                    queueMicrotask(() => { tx.oncomplete?.(); });
                    return {};
                  },
                };
              },
            };
            return tx;
          },
        };
        req.result = db;
        if (isNew && typeof req.onupgradeneeded === 'function') req.onupgradeneeded();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function collectIdsFromIndexHtml() {
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  const ids = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]);
  return [...ids];
}

function buildFakeDom() {
  const byId = new Map();
  const doc = {
    activeElement: null,
    documentElement: new FakeElement('html', ''),
    body: new FakeElement('body', ''),
    listeners: new Map(),
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return new FakeElement(tag, '', doc); },
    createTextNode(text) { return { nodeType: 3, textContent: String(text) }; },
    createDocumentFragment() {
      return {
        isFragment: true,
        children: [],
        appendChild(c) { this.children.push(c); return c; },
      };
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    querySelectorAll(selector) {
      const out = [];
      for (const el of byId.values()) {
        if (matchesSelector(el, selector)) out.push(el);
      }
      return out;
    },
  };
  doc.documentElement._doc = doc;
  doc.body._doc = doc;

  for (const id of collectIdsFromIndexHtml()) {
    const tag = id.endsWith('-btn') ? 'button' : 'div';
    const el = new FakeElement(tag, id, doc);
    if (id.endsWith('-view')) el.classList.add('view');
    if (id.endsWith('-modal') || id.endsWith('-panel')) el.classList.add('hidden');
    byId.set(id, el);
  }

  // 建立卡片 DOM 階層，確保子元素點擊會正確冒泡至 #flashcard
  const flashcard = byId.get('flashcard');
  const cardFront = byId.get('card-front');
  const cardBack = byId.get('card-back');
  const backScroll = new FakeElement('div', '', doc);
  backScroll.classList.add('back-scroll');
  const backExampleSection = byId.get('back-example-section');
  const backExample = byId.get('back-example');
  backExample.classList.add('example-text');
  backExampleSection.appendChild(backExample);
  backScroll.appendChild(byId.get('back-sense-nav'));
  backScroll.appendChild(byId.get('back-sense-reveal-btn'));
  backScroll.appendChild(byId.get('back-meaning'));
  backScroll.appendChild(backExampleSection);
  backScroll.appendChild(byId.get('back-sense-next-wrap'));
  byId.get('back-sense-next-wrap').appendChild(byId.get('back-sense-next-btn'));
  cardBack.appendChild(backScroll);
  flashcard.appendChild(cardFront);
  flashcard.appendChild(cardBack);

  return { doc, byId, backScroll };
}

function makeGhJsonRes(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() { return obj; },
    async text() { return JSON.stringify(obj); },
  };
}

function makeGhWordsRes(words, sha = 'words-sha-1') {
  return makeGhJsonRes({
    sha,
    encoding: 'base64',
    content: utf8ToBase64(JSON.stringify(words)),
  });
}

async function flush(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function bootApp({ fetchImpl, initialToken = 'fake-token-pr22', initialIdb = {} } = {}) {
  clearWordLookupCaches();
  const { doc, byId, backScroll } = buildFakeDom();
  const ls = createFakeLocalStorage();
  if (initialToken) ls.setItem('vocab_app_v1_token', initialToken);
  ls.setItem('vocab_app_v1_settings', JSON.stringify({
    accent: 'en-US',
    rate: 1.0,
    sound: false,
    animations: false,
  }));
  const fakeIdb = createFakeIndexedDB({ initialDbs: initialIdb });

  globalThis.document = doc;
  globalThis.localStorage = ls;
  globalThis.indexedDB = fakeIdb;
  globalThis.fetch = fetchImpl;
  globalThis.speechSynthesis = {
    cancel() {},
    speak() {},
    getVoices() { return []; },
    addEventListener() {},
  };
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.lang = 'en-US'; this.rate = 0.95; }
  };
  globalThis.location = { protocol: 'https:', hostname: 'example.test' };
  globalThis.window = {
    location: globalThis.location,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => { cb(); return 1; },
    getSelection: () => ({ toString: () => '' }),
    speechSynthesis: globalThis.speechSynthesis,
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true, serviceWorker: { register: async () => ({}) } },
  });

  importSeq += 1;
  await import(`../js/app.js?pr22fix=${importSeq}`);
  await flush(18);
  return { doc, byId, ls, backScroll };
}

function makeFakeWord({
  id = 'w-pr22-1',
  word = 'harbor',
  pos = ['n.', 'v.'],
  meaning = '港口；心懷；庇護',
  example = 'Boats rest in the calm harbor.\n/\nThey harbor quiet hopes.\n/\nOld pines harbor forest owls.',
} = {}) {
  return {
    id,
    word,
    pos,
    meaning,
    example,
    similar: '',
    note: '',
    detail: '',
    level: 2,
    due: '2026-12-01',
    streak: 0,
    lapses: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

// ============================================================================
// PR #22 審查 #1：.example-word-btn 疊在 .example-sep 上方且點例句空隙不翻面
// ============================================================================
test('PR #22 審查 #1: .example-word-btn 具 position: relative 且點例句單字間空隙（.example-sep）不會翻回正面', async () => {
  const css = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');
  const wordBtnBlock = css.match(/\.example-word-btn\s*\{[^}]*\}/);
  assert.ok(wordBtnBlock, 'styles.css 應定義 .example-word-btn');
  assert.match(
    wordBtnBlock[0],
    /position\s*:\s*relative\s*;/,
    '.example-word-btn 必須有 position: relative 避免被後方 .example-sep 蓋住右緣 2px',
  );

  const card = makeFakeWord({
    id: 'w-gap-1',
    word: 'lantern',
    pos: ['n.'],
    meaning: '燈籠',
    example: 'A warm lantern lit the narrow path.',
  });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhWordsRes([card]);
    return makeGhJsonRes({ message: 'Not Found' }, 404);
  };

  const { byId } = await bootApp({ fetchImpl });
  byId.get('flashcard').click();
  await flush(6);
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '應在背面');

  // 點擊例句單字間的空白 span.example-sep，不可觸發翻回正面
  const sep = byId.get('back-example').querySelector('.example-sep');
  assert.ok(sep, '例句應包含單字間的 .example-sep');
  sep.click();
  await flush(3);
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '點在單字之間空隙不可翻回正面');

  // 點擊卡片上非例句區域（例如 #back-meaning）仍可正常翻面
  byId.get('back-meaning').click();
  await flush(3);
  assert.equal(byId.get('card-back').classList.contains('hidden'), true, '點例句區以外仍可正常翻面');
});

// ============================================================================
// PR #22 審查 #2：快速連點「看下一個意思」或「先看例句猜猜看…」不翻面也不跳過意思
// ============================================================================
test('PR #22 審查 #2: 快速連點「看下一個意思」與「先看例句猜猜看…」第二下被忽略，不翻面也不跳過意思，下次正常點可用', async () => {
  const ex1 = 'Boats rest in the calm harbor.';
  const ex2 = 'They harbor quiet hopes.';
  const ex3 = 'Old pines harbor forest owls.';
  const card = makeFakeWord({
    id: 'w-dbl-1',
    example: `${ex1}\n/\n${ex2}\n/\n${ex3}`,
  });
  const sensesData = {
    v: 1,
    items: {
      'w-dbl-1': {
        src: computeWordSensesSrcHash(card.meaning, card.example),
        senses: [
          { pos: ['n.'], zh: '港口', ex: [computeAudioHash(ex1)] },
          { pos: ['v.'], zh: '心懷', ex: [computeAudioHash(ex2)] },
          { pos: ['v.'], zh: '庇護', ex: [computeAudioHash(ex3)] },
        ],
      },
    },
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhWordsRes([card]);
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: 'sha-dbl' }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(sensesData);
    return makeGhJsonRes({ message: 'Not Found' }, 404);
  };

  const { byId } = await bootApp({ fetchImpl });
  byId.get('flashcard').click();
  await flush(6);
  assert.equal(byId.get('back-sense-label').textContent, '第 1 個意思，共 3 個');

  // 1. 快速連點兩下「看下一個意思」：不可跳到第 3 個意思
  byId.get('back-sense-next-btn').click();
  byId.get('back-sense-next-btn').click();
  await flush(3);
  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 3 個', '快速連點不可跳過第 2 個意思');
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '仍在背面');

  // 2. 連點「看下一個意思」第二下若落在卡片背面：不可翻回正面
  byId.get('back-meaning').click();
  await flush(2);
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '連點第二下落到卡片上不可翻面');

  // 3. 快速點「先看例句猜猜看…」後第二下落到卡片背面：不可翻回正面
  byId.get('back-sense-reveal-btn').click();
  assert.equal(byId.get('back-meaning').classList.contains('hidden'), false, '應已顯示中文');
  byId.get('back-meaning').click();
  await flush(2);
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '連點揭曉按鈕第二下落到卡片上不可翻面');

  // 4. 等過保護時間後，下一次正常點擊「看下一個意思」與翻面都正常運作
  await sleep(380);
  byId.get('back-sense-next-btn').click();
  await flush(3);
  assert.equal(byId.get('back-sense-label').textContent, '第 3 個意思，共 3 個');
  assert.equal(byId.get('back-sense-next-wrap').classList.contains('hidden'), true);

  // 最後一個意思按鈕剛消失，立刻第二下落到卡片上亦不可翻面
  byId.get('card-back').click();
  await flush(2);
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '最後一個意思按鈕消失後連點不可翻面');

  // 等過保護時間後，正常點擊卡片可翻回正面
  await sleep(380);
  byId.get('back-meaning').click();
  await flush(3);
  assert.equal(byId.get('card-back').classList.contains('hidden'), true, '保護期後正常點擊應可翻回正面');
});

// ============================================================================
// PR #22 審查 #3：開著「加入單字卡」或編輯時 senses 更新，返回後從第 1 個意思重來
// ============================================================================
test('PR #22 審查 #3: 加入單字卡或編輯途中 senses.json 順序變更，取消返回後從第 1 個意思重來；未變更則照舊還原', async () => {
  const ex1 = 'Boats rest in the calm harbor.';
  const ex2 = 'They harbor quiet hopes.';
  const card = makeFakeWord({
    id: 'w-order-1',
    meaning: '港口；心懷',
    example: `${ex1}\n/\n${ex2}`,
  });
  const srcHash = computeWordSensesSrcHash(card.meaning, card.example);

  let currentSha = 'sha-order-v1';
  let currentSenses = {
    v: 1,
    items: {
      'w-order-1': {
        src: srcHash,
        senses: [
          { pos: ['n.'], zh: '港口', ex: [computeAudioHash(ex1)] },
          { pos: ['v.'], zh: '心懷', ex: [computeAudioHash(ex2)] },
        ],
      },
    },
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhWordsRes([card]);
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: currentSha }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(currentSenses);
    if (u.includes('dict/')) {
      const full = path.join(repoRoot, u.replace(/^\.\//, ''));
      if (fs.existsSync(full)) return makeGhJsonRes(JSON.parse(fs.readFileSync(full, 'utf8')));
    }
    return makeGhJsonRes({ message: 'Not Found' }, 404);
  };

  const { byId } = await bootApp({ fetchImpl });
  byId.get('flashcard').click();
  await flush(6);

  // 切到第 2 個意思並看過中文「心懷」
  byId.get('back-sense-next-btn').click();
  byId.get('back-sense-reveal-btn').click();
  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 2 個');
  assert.equal(byId.get('back-meaning').textContent, '心懷');

  // 先驗證：senses 未變時，加入單字卡取消返回仍留在第 2 個意思且中文展開
  const wordBtn = byId.get('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent.toLowerCase() === 'quiet');
  assert.ok(wordBtn);
  wordBtn.click();
  await flush(8);
  byId.get('lookup-panel-body').querySelector('.lookup-add-btn').click();
  await flush(6);
  byId.get('word-form-cancel-btn').click();
  await flush(6);
  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 2 個', '配對未變應維持第 2 個意思');
  assert.equal(byId.get('back-meaning').textContent, '心懷');

  // 再進「加入單字卡」，期間同步到順序對調的 senses.json（心懷變第 1、港口變第 2）
  const wordBtn2 = byId.get('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent.toLowerCase() === 'quiet');
  wordBtn2.click();
  await flush(8);
  byId.get('lookup-panel-body').querySelector('.lookup-add-btn').click();
  await flush(6);

  currentSha = 'sha-order-v2';
  currentSenses = {
    v: 1,
    items: {
      'w-order-1': {
        src: srcHash,
        senses: [
          { pos: ['v.'], zh: '心懷', ex: [computeAudioHash(ex2)] },
          { pos: ['n.'], zh: '港口', ex: [computeAudioHash(ex1)] },
        ],
      },
    },
  };
  byId.get('sync-status-btn').click();
  await flush(12);

  // 按取消返回卡片 -> 配對資料已變更，應從新的第 1 個意思開始，且新的第 2 個意思必須蓋住！
  byId.get('word-form-cancel-btn').click();
  await flush(6);
  assert.equal(byId.get('back-sense-label').textContent, '第 1 個意思，共 2 個', '配對更新後返回應從第 1 個意思重新開始');
  assert.equal(byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '新的第 1 個意思應先蓋住');
  byId.get('back-sense-reveal-btn').click({ detail: 0 });
  assert.equal(byId.get('back-meaning').textContent, '心懷', '新的第 1 個意思應為心懷');

  // 切到新的第 2 個意思（港口），確認原本蓋住、沒有誤露解釋
  await sleep(380);
  byId.get('back-sense-next-btn').click();
  await flush(4);
  assert.equal(byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '新的第 2 個意思應蓋住');
  assert.equal(byId.get('back-meaning').classList.contains('hidden'), true, '新的第 2 個意思不可直接露出解釋');

  // 同樣測試編輯畫面：看過第 2 個意思 -> 開編輯 -> 期間同步換回 v1 -> 取消返回應回到第 1 個意思
  byId.get('back-sense-reveal-btn').click({ detail: 0 });
  assert.equal(byId.get('back-meaning').textContent, '港口');
  byId.get('back-edit-btn').click();
  await flush(6);

  currentSha = 'sha-order-v3';
  currentSenses = {
    v: 1,
    items: {
      'w-order-1': {
        src: srcHash,
        senses: [
          { pos: ['n.'], zh: '港口', ex: [computeAudioHash(ex1)] },
          { pos: ['v.'], zh: '心懷', ex: [computeAudioHash(ex2)] },
        ],
      },
    },
  };
  byId.get('sync-status-btn').click();
  await flush(12);
  byId.get('word-form-cancel-btn').click();
  await flush(6);
  assert.equal(byId.get('back-sense-label').textContent, '第 1 個意思，共 2 個', '編輯取消返回時若配對變更也應從第 1 個意思重來');
  assert.equal(byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '重來後第 1 個意思應先蓋住');
  byId.get('back-sense-reveal-btn').click({ detail: 0 });
  assert.equal(byId.get('back-meaning').textContent, '港口');
});

// ============================================================================
// PR #22 審查 #4：去搜尋／新增分頁再回今日，同一張卡保留目前意思與各句狀態
// ============================================================================
test('PR #22 審查 #4: 切到搜尋與新增分頁再回今日，保留目前意思、已看過解釋與拆句／文法／翻譯狀態；配對變更才重來', async () => {
  const ex1 = 'Boats rest in the calm harbor.';
  const ex2 = 'They harbor quiet hopes.';
  const ex3 = 'Old pines harbor forest owls.';
  const h2 = computeAudioHash(ex2);
  const p2 = h2.slice(0, 2);

  const card = makeFakeWord({
    id: 'w-nav-1',
    example: `${ex1}\n/\n${ex2}\n/\n${ex3}`,
  });
  const srcHash = computeWordSensesSrcHash(card.meaning, card.example);

  let sensesSha = 'sha-nav-v1';
  let sensesPayload = {
    v: 1,
    items: {
      'w-nav-1': {
        src: srcHash,
        senses: [
          { pos: ['n.'], zh: '港口', ex: [computeAudioHash(ex1)] },
          { pos: ['v.'], zh: '心懷', ex: [h2] },
          { pos: ['v.'], zh: '庇護', ex: [computeAudioHash(ex3)] },
        ],
      },
    },
  };

  const note2 = {
    en: ex2,
    phrases: [],
    chunks: [
      { en: 'They harbor', zh: '他們懷抱', type: 'grammar', why: '主詞與動詞' },
      { en: 'quiet hopes.', zh: '平靜的希望。', type: 'grammar', why: '受詞' },
    ],
    grammar: ['harbor 當動詞可接抽象名詞作受詞。'],
    zh: '他們心懷平靜的希望。',
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhWordsRes([card]);
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: sensesSha }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(sensesPayload);
    if (u.endsWith('/contents/notes')) return makeGhJsonRes([{ name: `${p2}.json`, sha: 'sha-nav-notes' }]);
    if (u.includes(`/contents/notes/${p2}.json`)) return makeGhJsonRes({ version: 1, items: { [h2]: note2 } });
    return makeGhJsonRes({ message: 'Not Found' }, 404);
  };

  const { byId } = await bootApp({ fetchImpl });
  byId.get('flashcard').click();
  await flush(8);

  // 切到第 2 個意思、看過解釋，並打開拆句子、文法、整句翻譯
  byId.get('back-sense-next-btn').click();
  await flush(4);
  byId.get('back-sense-reveal-btn').click();
  byId.get('back-example').querySelector('.example-split-btn').click();
  byId.get('back-example').querySelector('.example-grammar-btn').click();
  byId.get('back-example').querySelector('.example-line-translate-btn').click();
  await flush(4);

  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 3 個');
  assert.equal(byId.get('back-meaning').textContent, '心懷');
  assert.equal(byId.get('back-example').querySelector('.example-split-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(byId.get('back-example').querySelector('.example-grammar-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(byId.get('back-example').querySelector('.example-line-translate-btn').getAttribute('aria-expanded'), 'true');

  // 切去「搜尋」再切去「新增」，最後回「今日」
  byId.get('nav-search-btn').click();
  await flush(4);
  assert.equal(byId.get('search-view').classList.contains('hidden'), false);

  byId.get('nav-add-btn').click();
  await flush(4);
  assert.equal(byId.get('word-form-view').classList.contains('hidden'), false);

  byId.get('nav-today-btn').click();
  await flush(6);
  assert.equal(byId.get('review-view').classList.contains('hidden'), false);
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '回今日仍在背面');
  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 3 個', '不可回到第 1 個意思');
  assert.equal(byId.get('back-meaning').classList.contains('hidden'), false, '已看過的解釋應保持顯示');
  assert.equal(byId.get('back-meaning').textContent, '心懷');
  assert.equal(byId.get('back-example').querySelector('.example-split-btn').getAttribute('aria-expanded'), 'true', '拆句子狀態應保留');
  assert.equal(byId.get('back-example').querySelector('.example-grammar-btn').getAttribute('aria-expanded'), 'true', '文法狀態應保留');
  assert.equal(byId.get('back-example').querySelector('.example-line-translate-btn').getAttribute('aria-expanded'), 'true', '整句翻譯狀態應保留');

  // 若切到搜尋期間配對資料有變 -> 回今日才重來從第 1 個意思開始
  byId.get('nav-search-btn').click();
  await flush(4);
  sensesSha = 'sha-nav-v2';
  sensesPayload = {
    v: 1,
    items: {
      'w-nav-1': {
        src: srcHash,
        senses: [
          { pos: ['v.'], zh: '庇護', ex: [computeAudioHash(ex3)] },
          { pos: ['n.'], zh: '港口', ex: [computeAudioHash(ex1)] },
          { pos: ['v.'], zh: '心懷', ex: [h2] },
        ],
      },
    },
  };
  byId.get('sync-status-btn').click();
  await flush(12);

  byId.get('nav-today-btn').click();
  await flush(6);
  assert.equal(byId.get('back-sense-label').textContent, '第 1 個意思，共 3 個', '配對資料更新後回今日應從第 1 個意思重來');
  assert.equal(byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '重來後第 1 個意思應先蓋住');
  byId.get('back-sense-reveal-btn').click({ detail: 0 });
  assert.equal(byId.get('back-meaning').textContent, '庇護');
});

// ============================================================================
// PR #22 審查 #5：notes 目錄清單失敗（403/500/逾時）時，本機沒有的分檔仍照抓，已有的不重讀
// ============================================================================
test('PR #22 審查 #5: contents/notes 清單回 403/500 時，本機沒有的分檔仍照抓顯示拆句與文法；本機已有的分檔不重讀', async () => {
  const lineA = 'The bright lantern guided the traveler safely.';
  const lineB = 'Cold mist drifted over the silent valley.';
  const hashA = computeAudioHash(lineA);
  const hashB = computeAudioHash(lineB);
  const prefixA = hashA.slice(0, 2);
  const prefixB = hashB.slice(0, 2);
  assert.notEqual(prefixA, prefixB, '測試用兩句例句需落於不同分檔');

  const cardA = makeFakeWord({
    id: 'w-m5-a',
    word: 'lantern',
    pos: ['n.'],
    meaning: '燈籠',
    example: lineA,
  });
  const cardB = makeFakeWord({
    id: 'w-m5-b',
    word: 'valley',
    pos: ['n.'],
    meaning: '山谷',
    example: lineB,
  });

  const noteA = {
    en: lineA,
    phrases: [],
    chunks: [
      { en: 'The bright lantern', zh: '明亮的燈籠', type: 'grammar', why: '主詞' },
      { en: 'guided the traveler safely.', zh: '安全地指引旅人。', type: 'grammar', why: '動詞與受詞' },
    ],
    grammar: ['safely 修飾動詞 guided。'],
    zh: '明亮的燈籠安全地指引旅人。',
  };
  const noteB = {
    en: lineB,
    phrases: [],
    chunks: [
      { en: 'Cold mist drifted', zh: '冷霧飄移', type: 'grammar', why: '主詞與動詞' },
      { en: 'over the silent valley.', zh: '越過寂靜的山谷。', type: 'grammar', why: '介系詞片語' },
    ],
    grammar: ['drift over 表示緩慢飄過。'],
    zh: '冷霧飄過寂靜的山谷。',
  };

  let fetchedPrefixA = 0;
  let fetchedPrefixB = 0;

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhWordsRes([cardA, cardB]);
    // 模擬 contents/notes 目錄清單失敗（回 403）
    if (u.endsWith('/contents/notes')) {
      return makeGhJsonRes({ message: 'Forbidden' }, 403);
    }
    if (u.includes(`/contents/notes/${prefixA}.json`)) {
      fetchedPrefixA += 1;
      return makeGhJsonRes({ version: 1, items: { [hashA]: noteA } });
    }
    if (u.includes(`/contents/notes/${prefixB}.json`)) {
      fetchedPrefixB += 1;
      return makeGhJsonRes({ version: 1, items: { [hashB]: noteB } });
    }
    return makeGhJsonRes({ message: 'Not Found' }, 404);
  };

  // 本機只有 cardB 的分檔，沒有 cardA 的分檔
  const { byId } = await bootApp({
    fetchImpl,
    initialIdb: {
      vocab_app_notes_v1: {
        shards: {
          [prefixB]: { prefix: prefixB, sha: 'local-sha-b', items: { [hashB]: noteB } },
        },
      },
    },
  });

  // 翻到 cardA 背面：清單雖回 403，本機沒有的 prefixA 仍應照抓並顯示「拆句子」「文法」
  byId.get('flashcard').click();
  await flush(10);
  assert.ok(byId.get('back-example').querySelector('.example-split-btn'), '清單 403 時本機沒有的分檔仍應抓到並顯示拆句子');
  assert.ok(byId.get('back-example').querySelector('.example-grammar-btn'), '清單 403 時本機沒有的分檔仍應抓到並顯示文法');
  assert.equal(fetchedPrefixA, 1, '本機沒有的 prefixA 應發送 1 次請求');
  assert.equal(fetchedPrefixB, 0, '清單失敗時本機已有的 prefixB 不可重讀');
});
