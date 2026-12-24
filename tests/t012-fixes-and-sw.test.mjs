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
    _dbs: dbs,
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
          transaction: (storeNames) => {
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
                    queueMicrotask(() => {
                      r.onsuccess?.();
                      tx.oncomplete?.();
                    });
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
        if (isNew && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded();
        }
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
    const el = new FakeElement('div', id, doc);
    if (id.endsWith('-view')) el.classList.add('view');
    if (id.endsWith('-modal') || id.endsWith('-panel')) el.classList.add('hidden');
    byId.set(id, el);
  }
  const backScroll = new FakeElement('div', '', doc);
  backScroll.classList.add('back-scroll');
  byId.get('card-back')?.appendChild(backScroll);

  return { doc, byId };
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

async function bootApp({ fetchImpl, initialToken = '', initialIdb = {}, storageOverrides = {} } = {}) {
  clearWordLookupCaches();
  const { doc, byId } = buildFakeDom();
  const ls = createFakeLocalStorage();
  if (initialToken) {
    ls.setItem('vocab_app_v1_token', initialToken);
  }
  for (const [k, v] of Object.entries(storageOverrides)) {
    ls.setItem(k, v);
  }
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
    speechSynthesis: globalThis.speechSynthesis,
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true, serviceWorker: { register: async () => ({}) } },
  });

  importSeq += 1;
  await import(`../js/app.js?t012fix=${importSeq}`);
  await flush(18);
  return { doc, byId, ls, fakeIdb };
}

function makeFakeWord({ id = 'w-fix-1', word = 'harbor', pos = ['n.', 'v.'], meaning = '港口；庇護', example = 'The old harbor stays calm at dusk.' } = {}) {
  return {
    id,
    word,
    pos,
    meaning,
    example,
    confusables: '',
    notes: '',
    extra: '',
    level: 2,
    due: '2026-12-01',
    streak: 0,
    lapses: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function getDeepText(node) {
  if (!node) return '';
  let out = node.textContent || '';
  for (const child of node.children || []) {
    out += getDeepText(child);
  }
  return out;
}

test('T-012 #12 (AC-10): 整句翻譯讀取中按加入單字卡並返回原卡後，改為收起不顯示空白展開；翻譯完成進快取則正常顯示', async () => {
  const sentence = 'The bright lantern guided the sailor home.';
  const card = makeFakeWord({
    id: 'w-tr-1',
    word: 'lantern',
    pos: ['n.'],
    meaning: '燈籠',
    example: sentence,
  });

  let myMemoryCalls = 0;
  let resolveSlowTranslate = null;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhWordsRes([card]);
    if (u.includes('/contents/notes') || u.includes('/contents/senses') || u.includes('/contents/audio')) {
      return makeGhJsonRes({ message: 'Not Found' }, 404);
    }
    if (u.includes('dict/')) {
      const full = path.join(repoRoot, u.replace(/^\.\//, ''));
      if (fs.existsSync(full)) return makeGhJsonRes(JSON.parse(fs.readFileSync(full, 'utf8')));
      return makeGhJsonRes({}, 404);
    }
    if (u.includes('mymemory.translated.net')) {
      myMemoryCalls += 1;
      const okRes = makeGhJsonRes({
        responseStatus: 200,
        responseData: { translatedText: '明亮的燈籠指引水手回家。' },
      });
      if (myMemoryCalls === 1) {
        return new Promise((resolve) => {
          resolveSlowTranslate = () => resolve(okRes);
        });
      }
      return okRes;
    }
    return makeGhJsonRes({}, 404);
  };

  const { byId } = await bootApp({ fetchImpl, initialToken: 'fake-token-tr' });

  // 翻到背面
  byId.get('flashcard').click();
  await flush(6);

  // 點整句翻譯（請求掛著還沒回來）
  const translateBtn = byId.get('back-example').querySelector('.example-line-translate-btn');
  assert.ok(translateBtn, '應有整句翻譯按鈕');
  translateBtn.click();
  await flush(3);
  assert.equal(translateBtn.getAttribute('aria-expanded'), 'true', '讀取中按鈕為展開');

  // 趁翻譯尚未完成，點例句單字「sailor」開啟查詢面板，再按「加入單字卡」
  const wordBtns = byId.get('back-example').querySelectorAll('.example-word-btn');
  const sailorBtn = wordBtns.find((b) => b.textContent.toLowerCase() === 'sailor');
  assert.ok(sailorBtn, '應能點到 sailor');
  sailorBtn.click();
  await flush(8);

  const quickAddBtn = byId.get('lookup-panel-body').querySelector('.lookup-add-btn');
  assert.ok(quickAddBtn, '應顯示加入單字卡按鈕');
  quickAddBtn.click();
  await flush(6);
  assert.ok(!byId.get('word-form-view').classList.contains('hidden'), '應進入快速新增畫面');

  // 取消返回原卡（此時翻譯仍未完成、快取中沒有翻譯）
  byId.get('word-form-cancel-btn').click();
  await flush(6);
  assert.ok(!byId.get('review-view').classList.contains('hidden'), '應返回原複習卡');

  const restoredTranslateBtn = byId.get('back-example').querySelector('.example-line-translate-btn');
  const restoredTranslateBox = byId.get('back-example').querySelector('.example-line-translation');
  assert.equal(restoredTranslateBtn.getAttribute('aria-expanded'), 'false', '未完成翻譯返回後必須收起（不可展開卻空白）');
  assert.equal(restoredTranslateBtn.textContent, '整句翻譯');
  assert.ok(restoredTranslateBox.classList.contains('hidden'), '翻譯框必須為隱藏');

  // 放行第一次掛起請求後，再次點擊整句翻譯應正常顯示翻譯結果
  resolveSlowTranslate?.();
  await flush(4);
  restoredTranslateBtn.click();
  await flush(8);
  assert.equal(restoredTranslateBtn.getAttribute('aria-expanded'), 'true');
  assert.ok(getDeepText(restoredTranslateBox).includes('明亮的燈籠指引水手回家'));
});

test('T-012 #13 (AC-10): 重開 App 時先顯示本機說明，且先讀 notes 清單再比對 sha，未變不重讀、變更後同步只重讀一次', async () => {
  const line = 'The quiet bridge crosses a shallow river.';
  const lineHash = computeAudioHash(line);
  const prefix = lineHash.slice(0, 2);
  const card = makeFakeWord({
    id: 'w-notes-1',
    word: 'shallow',
    pos: ['adj.'],
    meaning: '淺的',
    example: line,
  });

  const localNoteV1 = {
    en: line,
    phrases: [],
    chunks: [
      { en: 'The quiet bridge', zh: '安靜的橋', type: 'grammar', why: '主詞' },
      { en: 'crosses a shallow river.', zh: '橫跨一條淺河。', type: 'grammar', why: '動詞與受詞' },
    ],
    grammar: ['本機舊版文法說明'],
    zh: '安靜的橋橫跨一條淺河。',
  };
  const remoteNoteV2 = {
    ...localNoteV1,
    grammar: ['遠端新版文法說明'],
  };

  let remoteShardSha = 'shard-sha-v1';
  let releaseManifest = null;
  const requestOrder = [];
  let shardFetchCount = 0;

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhWordsRes([card]);
    if (u.endsWith('/contents/notes')) {
      requestOrder.push('manifest');
      if (releaseManifest === 'HOLD') {
        return new Promise((resolve) => {
          releaseManifest = () => resolve(makeGhJsonRes([{ name: `${prefix}.json`, sha: remoteShardSha }]));
        });
      }
      return makeGhJsonRes([{ name: `${prefix}.json`, sha: remoteShardSha }]);
    }
    if (u.includes(`/contents/notes/${prefix}.json`)) {
      requestOrder.push(`shard:${prefix}`);
      shardFetchCount += 1;
      return makeGhJsonRes({ version: 1, items: { [lineHash]: remoteNoteV2 } });
    }
    if (u.includes('/contents/senses') || u.includes('/contents/audio')) {
      return makeGhJsonRes({ message: 'Not Found' }, 404);
    }
    return makeGhJsonRes({}, 404);
  };

  // 掛起第一次 manifest 請求，驗證本機快取仍立刻顯示且不會偷先讀分檔
  releaseManifest = 'HOLD';
  const { byId } = await bootApp({
    fetchImpl,
    initialToken: 'fake-token-notes',
    initialIdb: {
      vocab_app_notes_v1: {
        shards: {
          [prefix]: { prefix, sha: 'shard-sha-v1', items: { [lineHash]: localNoteV1 } },
        },
      },
    },
  });

  // 翻面：此時 manifest 還在等待，但本機說明必須已立刻可用（顯示「拆句子」與「文法」按鈕）
  byId.get('flashcard').click();
  await flush(6);
  const splitBtn = byId.get('back-example').querySelector('.example-split-btn');
  const grammarBtn = byId.get('back-example').querySelector('.example-grammar-btn');
  assert.ok(splitBtn, 'manifest 尚未回傳時，本機已有的說明就應立刻顯示拆句子按鈕');
  assert.ok(grammarBtn, 'manifest 尚未回傳時，本機已有的說明就應立刻顯示文法按鈕');
  assert.equal(shardFetchCount, 0, 'manifest 回傳前絕不可發送分檔請求');

  // 放行 manifest（sha 仍為 shard-sha-v1，未變更）
  assert.equal(typeof releaseManifest, 'function');
  releaseManifest();
  releaseManifest = null;
  await flush(10);

  assert.equal(requestOrder[0], 'manifest', '第一個 notes 請求必須是目錄清單');
  assert.equal(shardFetchCount, 0, 'sha 沒變的分檔絕不可重讀');

  // 模擬遠端更新 sha 為 shard-sha-v2，手動按同步後應重讀該分檔一次並更新文法內容
  remoteShardSha = 'shard-sha-v2';
  byId.get('sync-status-btn').click();
  await flush(12);
  assert.equal(shardFetchCount, 1, 'sha 變更後應只重讀該分檔 1 次');

  const updatedGrammarBtn = byId.get('back-example').querySelector('.example-grammar-btn');
  updatedGrammarBtn.click();
  await flush(4);
  const grammarBox = byId.get('back-example').querySelector('.example-grammar-box');
  assert.ok(grammarBox, '應顯示文法說明區');
  assert.ok(getDeepText(grammarBox).includes('遠端新版文法說明'), '畫面應顯示更新後的遠端文法說明');
});

test('T-012 #14 (AC-10): 更換權杖後且新權杖網路很慢時，不顯示舊權杖留下的例句說明與意思配對', async () => {
  const line = 'The wooden ferry crossed the misty bay.';
  const lineHash = computeAudioHash(line);
  const prefix = lineHash.slice(0, 2);

  const cardA = makeFakeWord({
    id: 'w-shared-id',
    word: 'ferry',
    pos: ['n.', 'v.'],
    meaning: '渡輪；運送',
    example: `${line}\n/\nThey ferry fresh fruit every dawn.`,
  });
  const line2Hash = computeAudioHash('They ferry fresh fruit every dawn.');
  const srcHash = computeWordSensesSrcHash(cardA.meaning, cardA.example);

  const oldNote = {
    en: line,
    phrases: [],
    chunks: [
      { en: 'The wooden ferry', zh: '木造渡輪', type: 'grammar', why: '主詞' },
      { en: 'crossed the misty bay.', zh: '越過起霧的海灣。', type: 'grammar', why: '動詞與受詞' },
    ],
    grammar: ['舊帳號的私人文法說明'],
    zh: '木造渡輪越過起霧的海灣。',
  };

  const oldSenses = {
    v: 1,
    items: {
      'w-shared-id': {
        src: srcHash,
        senses: [
          { pos: ['n.'], zh: '舊帳號意思一：渡輪', ex: [lineHash] },
          { pos: ['v.'], zh: '舊帳號意思二：運送', ex: [line2Hash] },
        ],
      },
    },
  };

  const pendingTokenBResolvers = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const auth = init?.headers?.Authorization || '';
    const isTokenB = auth.includes('fake-token-B');

    if (u.includes('/contents/words.json')) {
      return makeGhWordsRes([cardA], isTokenB ? 'words-sha-B' : 'words-sha-A');
    }
    if (isTokenB) {
      // 模擬新權杖的 notes 與 senses 網路非常慢（一直掛起不回傳）
      if (u.includes('/contents/notes') || u.includes('/contents/senses')) {
        return new Promise((resolve) => {
          pendingTokenBResolvers.push(() => resolve(makeGhJsonRes({ message: 'Not Found' }, 404)));
        });
      }
      return makeGhJsonRes({ message: 'Not Found' }, 404);
    }

    // Token A 正常回傳 notes 與 senses
    if (u.endsWith('/contents/notes')) {
      return makeGhJsonRes([{ name: `${prefix}.json`, sha: 'sha-A-notes' }]);
    }
    if (u.includes(`/contents/notes/${prefix}.json`)) {
      return makeGhJsonRes({ version: 1, items: { [lineHash]: oldNote } });
    }
    if (u.endsWith('/contents/senses')) {
      return makeGhJsonRes([{ name: 'senses.json', sha: 'sha-A-senses' }]);
    }
    if (u.includes('/contents/senses/senses.json')) {
      return makeGhJsonRes(oldSenses);
    }
    return makeGhJsonRes({ message: 'Not Found' }, 404);
  };

  const { byId } = await bootApp({ fetchImpl, initialToken: 'fake-token-A' });

  // 確認 Token A 已載入 senses（正面「共 2 個意思」）與 notes（背面有拆句子／文法）
  assert.equal(byId.get('front-sense-count').textContent, '共 2 個意思');
  byId.get('flashcard').click();
  await flush(6);
  byId.get('back-sense-reveal-btn').click();
  await flush(2);
  assert.ok(byId.get('back-meaning').textContent.includes('舊帳號意思一'), 'Token A 應顯示其配對意思');
  assert.ok(byId.get('back-example').querySelector('.example-split-btn'), 'Token A 應顯示其例句說明按鈕');

  // 在設定頁更換為 Token B（Token B 的 notes 與 senses 網路掛起）
  byId.get('settings-token-input').value = 'fake-token-B';
  byId.get('settings-save-token-btn').click();
  await flush(14);

  // Token B 正面不可殘留舊帳號的「共 2 個意思」
  assert.ok(byId.get('front-sense-count').classList.contains('hidden'), '更換權杖後不可殘留舊帳號的意思數量');

  // 翻到背面：不可殘留舊帳號的配對意思，也不可殘留舊帳號的拆句子／文法說明
  byId.get('flashcard').click();
  await flush(8);
  assert.ok(byId.get('back-sense-nav').classList.contains('hidden'), '更換權杖且新資料尚未到時不可顯示舊帳號的意思切換列');
  assert.ok(!byId.get('back-meaning').textContent.includes('舊帳號意思一'), '不可顯示舊帳號的意思文字');
  assert.equal(byId.get('back-example').querySelector('.example-split-btn'), null, '不可殘留舊帳號的拆句子按鈕');
  assert.equal(byId.get('back-example').querySelector('.example-grammar-btn'), null, '不可殘留舊帳號的文法按鈕');

  // 釋放掛起的請求讓測試立即結束
  for (const fn of pendingTokenBResolvers) fn();
  await flush(4);
});

test('T-012 #15: sw.js 快取版本升級至 v10 以上、納入 ./js/senses.js，且不快取 api.github.com', () => {
  const swText = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  const verMatch = swText.match(/const CACHE_NAME = 'vocab-app-shell-v(\d+)';/);
  assert.ok(verMatch && Number(verMatch[1]) >= 10, 'CACHE_NAME 應為 v10 或更新版本');
  assert.match(swText, /'\.\/js\/senses\.js'/);
  assert.match(swText, /url\.hostname === 'api\.github\.com'/);
  assert.doesNotMatch(swText, /'\.\/dict\//);
});
