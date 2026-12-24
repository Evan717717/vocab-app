import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeAudioHash } from '../js/audio.js';
import { utf8ToBase64 } from '../js/github.js';
import { computeWordSensesSrcHash } from '../js/senses.js';
import {
  DEMO_PICTURES_ITEMS,
  createPicturesManager,
  getPictureAssetUrl,
  normalizePictureWord,
  validateWordPicturesEntry,
} from '../js/pictures.js';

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

function matchesSelector(el, selector) {
  if (!el || !selector) return false;
  return selector.split(',').map((s) => s.trim()).filter(Boolean).some((sel) => {
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    if (sel.startsWith('.')) return el.classList && el.classList.contains(sel.slice(1));
    return el.tagName === sel.toUpperCase();
  });
}

/**
 * 支援 capture + bubble 兩階段事件派發的假 DOM 節點（用於驗證 T-013 #17 capture 攔截）。
 */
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
    this.bubbleListeners = new Map();
    this.captureListeners = new Map();
    this.textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.type = '';
    this.title = '';
    this.src = '';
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
  addEventListener(type, fn, options) {
    const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }
  removeEventListener(type, fn, options) {
    const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    const arr = map.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const ancestors = [];
    let cur = this.parentElement;
    while (cur) {
      ancestors.unshift(cur);
      cur = cur.parentElement;
    }
    const event = {
      type: ev.type,
      target: ev.target || this,
      currentTarget: null,
      detail: ev.detail !== undefined ? ev.detail : 1,
      defaultPrevented: false,
      propagationStopped: false,
      immediateStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() {
        this.propagationStopped = true;
        this.immediateStopped = true;
      },
      ...ev,
    };

    // 1. Capture 階段（祖先 -> 目標）
    for (const node of [...ancestors, this]) {
      if (event.propagationStopped) break;
      event.currentTarget = node;
      const arr = node.captureListeners.get(event.type) || [];
      for (const fn of [...arr]) {
        fn(event);
        if (event.immediateStopped) break;
      }
    }

    // 2. Target + Bubble 階段（目標 -> 祖先）
    if (!event.propagationStopped) {
      const bubblePath = [this, ...[...ancestors].reverse()];
      for (const node of bubblePath) {
        if (event.propagationStopped) break;
        event.currentTarget = node;
        const arr = node.bubbleListeners.get(event.type) || [];
        for (const fn of [...arr]) {
          fn(event);
          if (event.immediateStopped) break;
        }
      }
    }

    return !event.defaultPrevented;
  }
  click(extra = {}) {
    return this.dispatchEvent({ type: 'click', target: this, detail: 1, ...extra });
  }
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

function createFakeLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
}

function makeGhJsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
    headers: new Map(),
  };
}

function makeWordsContentRes(words, sha = 'words-sha-1') {
  return makeGhJsonRes({
    sha,
    encoding: 'base64',
    content: utf8ToBase64(JSON.stringify(words)),
  });
}

async function flush(n = 8) {
  for (let i = 0; i < n; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function bootApp({ fetchImpl, initialStorage = {}, onLine = true } = {}) {
  const byId = new Map();
  const doc = {
    body: new FakeElement('body', 'body'),
    documentElement: new FakeElement('html', 'html'),
    activeElement: null,
    visibilityState: 'visible',
    listeners: new Map(),
    getElementById(id) {
      if (!byId.has(id)) {
        const el = new FakeElement('div', id, doc);
        if (id.endsWith('-view') || id === 'settings-modal' || id === 'word-lookup-panel' || id === 'demo-banner') {
          el.classList.add('hidden');
        }
        byId.set(id, el);
      }
      return byId.get(id);
    },
    createElement(tag) { return new FakeElement(tag, '', doc); },
    createDocumentFragment() { return { isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }; },
    createTextNode(text) { return { nodeType: 3, textContent: String(text) }; },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };

  // 建立卡片 DOM 階層
  const flashcard = doc.getElementById('flashcard');
  const cardFront = doc.getElementById('card-front');
  const cardBack = doc.getElementById('card-back');
  const backPlantStage = doc.getElementById('back-plant-stage');
  backPlantStage.classList.add('plant-stage', 'plant-stage-back');
  const backSky = doc.getElementById('back-sky');
  const backPlant = doc.getElementById('back-plant');
  const backPics = doc.getElementById('back-pics');
  backPics.classList.add('back-pics', 'hidden');
  backPlantStage.appendChild(backSky);
  backPlantStage.appendChild(backPlant);
  backPlantStage.appendChild(backPics);

  const backScroll = new FakeElement('div', '', doc);
  backScroll.classList.add('back-scroll');
  flashcard.appendChild(cardFront);
  flashcard.appendChild(cardBack);
  cardBack.appendChild(backPlantStage);
  cardBack.appendChild(doc.getElementById('back-word'));
  cardBack.appendChild(doc.getElementById('back-speak-word-btn'));
  cardBack.appendChild(doc.getElementById('back-edit-btn'));
  cardBack.appendChild(backScroll);
  backScroll.appendChild(doc.getElementById('back-sense-nav'));
  doc.getElementById('back-sense-nav').appendChild(doc.getElementById('back-sense-label'));
  doc.getElementById('back-sense-nav').appendChild(doc.getElementById('back-sense-tabs'));
  backScroll.appendChild(doc.getElementById('back-sense-reveal-btn'));
  backScroll.appendChild(doc.getElementById('back-meaning'));
  backScroll.appendChild(doc.getElementById('back-example-section'));
  doc.getElementById('back-example-section').appendChild(doc.getElementById('back-example'));
  backScroll.appendChild(doc.getElementById('back-sense-next-wrap'));
  doc.getElementById('back-sense-next-wrap').appendChild(doc.getElementById('back-sense-next-btn'));

  const localStorage = createFakeLocalStorage();
  localStorage.setItem('vocab_app_v1_settings', JSON.stringify({ animations: false }));
  for (const [k, v] of Object.entries(initialStorage)) {
    localStorage.setItem(k, v);
  }

  const preloadedImages = [];
  class FakeImage {
    constructor() {
      this._src = '';
      this._listeners = new Map();
      preloadedImages.push(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    set src(val) {
      this._src = String(val);
      queueMicrotask(() => {
        for (const fn of this._listeners.get('load') || []) fn();
        if (typeof this.onload === 'function') this.onload();
      });
    }
    get src() { return this._src; }
  }

  const winListeners = new Map();
  globalThis.document = doc;
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchImpl;
  globalThis.Image = FakeImage;
  globalThis.window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getSelection: () => ({ toString: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    speechSynthesis: undefined,
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine },
  });
  globalThis.location = { protocol: 'https:', origin: 'https://example.test', pathname: '/vocab-app/' };
  globalThis.indexedDB = undefined;

  importSeq += 1;
  await import(`../js/app.js?t013=${importSeq}`);
  await flush(10);

  return { doc, byId, localStorage, preloadedImages };
}

// ============================================================================
// AC-01：資料驗證（0/1/2 張、無 id、w 不同、3 張、非法圖名、非陣列、v!=1、HTML）
// ============================================================================

test('T-013 AC-01: validateWordPicturesEntry 嚴格驗證各種合法與不合格資料', () => {
  const w = { id: 'w1', word: '  sample   term  ' };
  assert.equal(normalizePictureWord(w.word), 'sample term');

  // 合法：1 張、2 張、空白正規化相同
  assert.deepEqual(
    validateWordPicturesEntry({ w: 'sample term', pics: ['star'] }, w),
    { w: 'sample term', pics: ['star'] },
  );
  assert.deepEqual(
    validateWordPicturesEntry({ w: '  sample  term ', pics: ['sun', '1st-place-medal'] }, w),
    { w: 'sample term', pics: ['sun', '1st-place-medal'] },
  );

  // 不合法：0 張、3 張
  assert.equal(validateWordPicturesEntry({ w: 'sample term', pics: [] }, w), null);
  assert.equal(validateWordPicturesEntry({ w: 'sample term', pics: ['sun', 'star', 'coin'] }, w), null);

  // 不合法：w 不同或大小寫不同（區分大小寫）
  assert.equal(validateWordPicturesEntry({ w: 'Sample term', pics: ['star'] }, w), null);
  assert.equal(validateWordPicturesEntry({ w: 'other', pics: ['star'] }, w), null);
  assert.equal(validateWordPicturesEntry({ w: 123, pics: ['star'] }, w), null);

  // 不合法：圖名含大寫、/、..、空字串、空白、HTML
  for (const bad of ['Star', 'a/b', '../secret', '', ' ', 'a b', '<img src=x onerror=1>', 'star.svg']) {
    assert.equal(
      validateWordPicturesEntry({ w: 'sample term', pics: [bad] }, w),
      null,
      `非法圖名「${bad}」應整筆視為無圖`,
    );
    assert.equal(
      validateWordPicturesEntry({ w: 'sample term', pics: ['star', bad] }, w),
      null,
      `任一張非法圖名「${bad}」應使整個字視為無圖`,
    );
  }

  // 不合法：pics 不是陣列、entry 不是物件
  assert.equal(validateWordPicturesEntry({ w: 'sample term', pics: 'star' }, w), null);
  assert.equal(validateWordPicturesEntry({ w: 'sample term', pics: { 0: 'star' } }, w), null);
  assert.equal(validateWordPicturesEntry(null, w), null);
  assert.equal(validateWordPicturesEntry(['star'], w), null);

  // getPictureAssetUrl 防護
  assert.equal(getPictureAssetUrl('sparkling-heart'), './img/pics/sparkling-heart.svg');
  assert.equal(getPictureAssetUrl('../bad'), '');
  assert.equal(getPictureAssetUrl('BadCase'), '');
});

// ============================================================================
// AC-02：讀取規則（404/403/500/逾時/離線/壞檔/v!=1/sha 未變與更新）
// ============================================================================

test('T-013 AC-02: picturesManager 讀取、sha 快取與各種錯誤靜默略過', async () => {
  let fileFetchCount = 0;
  let currentSha = 'sha-v1';
  let listStatus = 200;
  let fileResponseMode = 'ok';
  let itemsPayload = {
    v: 1,
    items: {
      w1: { w: 'alpha', pics: ['star'] },
      wBad: { w: 'beta', pics: ['../evil'] },
    },
  };

  const memoryRecord = { val: null };
  const store = {
    async getRecord() { return memoryRecord.val; },
    async putRecord(sha, items) { memoryRecord.val = { sha, items }; },
    async clearAll() { memoryRecord.val = null; },
  };

  const fetchImpl = async (url, init) => {
    assert.equal(init.method, 'GET', 'picturesManager 只讀不寫');
    if (url.endsWith('/contents/pictures')) {
      if (listStatus === 'timeout') {
        return new Promise(() => {});
      }
      if (listStatus !== 200) {
        return makeGhJsonRes({ message: 'err' }, listStatus);
      }
      return makeGhJsonRes([{ name: 'pictures.json', sha: currentSha }]);
    }
    if (url.endsWith('/contents/pictures/pictures.json')) {
      fileFetchCount += 1;
      if (fileResponseMode === 'bad-json') {
        return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } };
      }
      if (fileResponseMode === 'bad-version') {
        return makeGhJsonRes({ v: 2, items: { w1: { w: 'alpha', pics: ['coin'] } } });
      }
      return makeGhJsonRes(itemsPayload);
    }
    return makeGhJsonRes({}, 404);
  };

  const mgr = createPicturesManager({ store, fetchImpl, timeoutMs: 40 });
  const r1 = await mgr.refresh('tok-1');
  assert.equal(r1.ok, true);
  assert.equal(r1.updated, true);
  assert.equal(fileFetchCount, 1);
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'w1', word: 'alpha' }), ['star']);
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'wBad', word: 'beta' }), []);
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'missing', word: 'gamma' }), []);

  // sha 沒變 -> 不重讀 pictures.json
  const r2 = await mgr.refresh('tok-1');
  assert.equal(r2.ok, true);
  assert.equal(r2.unchanged, true);
  assert.equal(fileFetchCount, 1);

  // 403 / 500 / 逾時 -> 靜默略過，保留既有快取
  for (const errStatus of [403, 500, 'timeout']) {
    listStatus = errStatus;
    const rErr = await mgr.refresh('tok-1');
    assert.equal(rErr.ok, false);
    assert.deepEqual(mgr.getWordPicturesSync({ id: 'w1', word: 'alpha' }), ['star']);
  }

  // 離線 -> 跳過網路，保留既有快取
  listStatus = 200;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  const rOff = await mgr.refresh('tok-1');
  assert.equal(rOff.reason, 'skipped');
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'w1', word: 'alpha' }), ['star']);
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });

  // sha 更新但回壞檔或 v != 1 -> 靜默略過，保留原本資料
  currentSha = 'sha-v2';
  fileResponseMode = 'bad-json';
  assert.equal((await mgr.refresh('tok-1')).ok, false);
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'w1', word: 'alpha' }), ['star']);

  fileResponseMode = 'bad-version';
  assert.equal((await mgr.refresh('tok-1')).reason, 'invalid_data');
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'w1', word: 'alpha' }), ['star']);

  // sha 更新為有效新檔 -> 套用新資料
  fileResponseMode = 'ok';
  itemsPayload = { v: 1, items: { w1: { w: 'alpha', pics: ['sun', 'coin'] } } };
  const rUpd = await mgr.refresh('tok-1');
  assert.equal(rUpd.updated, true);
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'w1', word: 'alpha' }), ['sun', 'coin']);

  // 404 -> 清空快取，回傳 empty
  listStatus = 404;
  const r404 = await mgr.refresh('tok-1');
  assert.equal(r404.ok, true);
  assert.equal(r404.empty, true);
  assert.deepEqual(mgr.getWordPicturesSync({ id: 'w1', word: 'alpha' }), []);
  assert.equal(memoryRecord.val, null);
});

// ============================================================================
// AC-03：清除權杖、更換權杖（含慢網路）不殘留舊資料
// ============================================================================

test('T-013 AC-03: 清除與更換權杖（含慢網路）不殘留舊帳號記憶小圖', async () => {
  const wordsA = [
    { id: 'wa1', word: 'lantern', pos: ['n.'], meaning: '燈籠', example: 'A bright lantern.', level: 2, due: '2026-01-01' },
  ];
  const wordsB = [
    { id: 'wa1', word: 'lantern', pos: ['n.'], meaning: '燈籠B', example: 'Another lantern.', level: 2, due: '2026-01-01' },
  ];
  const picsA = { v: 1, items: { wa1: { w: 'lantern', pics: ['star', 'sun'] } } };
  const pendingBResolvers = [];

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const auth = init.headers?.Authorization || '';
    if (auth.includes('tok-A')) {
      if (u.includes('/contents/words.json')) return makeWordsContentRes(wordsA, 'sha-wa');
      if (u.endsWith('/contents/pictures')) return makeGhJsonRes([{ name: 'pictures.json', sha: 'sha-pa' }]);
      if (u.endsWith('/contents/pictures/pictures.json')) return makeGhJsonRes(picsA);
      return makeGhJsonRes({}, 404);
    }
    if (auth.includes('tok-B')) {
      if (u.includes('/contents/words.json')) return makeWordsContentRes(wordsB, 'sha-wb');
      if (u.endsWith('/contents/pictures')) {
        return new Promise((resolve) => {
          pendingBResolvers.push(() => resolve(makeGhJsonRes({}, 404)));
        });
      }
      return makeGhJsonRes({}, 404);
    }
    return makeGhJsonRes({}, 404);
  };

  const { byId } = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-A',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  // 帳號 A 應顯示 2 張圖（T-015：點開解釋後顯示記憶小圖）
  byId.get('flashcard').click();
  await flush(4);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), true);
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 0);
  byId.get('back-sense-reveal-btn').click();
  await flush(2);
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 2);

  // 更換為帳號 B（B 的 pictures/ 網路很慢）-> 立刻不殘留 A 的圖
  byId.get('settings-token-input').value = 'tok-B';
  byId.get('settings-save-token-btn').click();
  await flush(10);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), false, '換權杖後不可殘留舊帳號小圖');
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 0);

  for (const fn of pendingBResolvers) fn();
  await flush(4);

  // 清除權杖 -> 回到設定頁且清空
  byId.get('settings-clear-token-btn').click();
  await flush(6);
  assert.equal(byId.get('setup-view').classList.contains('hidden'), false);
});

// ============================================================================
// AC-04 & AC-05：在背面時資料更新延後套用；編輯拼字/解釋、復原、搜尋返回
// ============================================================================

test('T-013 AC-04 & AC-05: 背面資料更新延後至重新翻面/換卡；編輯拼字、復原與搜尋返回圖正確', async () => {
  const words = [
    { id: 'w1', word: 'harbor', pos: ['n.'], meaning: '港口', example: 'The ship entered the harbor.', level: 3, due: '2026-01-01' },
    { id: 'w2', word: 'compass', pos: ['n.'], meaning: '指南針', example: 'Use a compass.', level: 4, due: '2026-01-01' },
  ];
  let releasePictures = null;
  const picsData = {
    v: 1,
    items: {
      w1: { w: 'harbor', pics: ['sun', 'star'] },
      w2: { w: 'compass', pics: ['coin'] },
    },
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeWordsContentRes(words, 'sha-w1');
    if (u.endsWith('/contents/pictures')) {
      return new Promise((resolve) => {
        releasePictures = () => resolve(makeGhJsonRes([{ name: 'pictures.json', sha: 'sha-p1' }]));
      });
    }
    if (u.endsWith('/contents/pictures/pictures.json')) return makeGhJsonRes(picsData);
    return makeGhJsonRes({}, 404);
  };

  const { byId } = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-test',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  // 先翻到背面（此時 pictures 尚未回來）
  byId.get('flashcard').click();
  await flush(4);
  assert.equal(byId.get('card-back').classList.contains('hidden'), false);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), false);

  // 背景 pictures 資料送達 -> 正在背面，版面不可當場改動
  assert.equal(typeof releasePictures, 'function');
  releasePictures();
  await flush(10);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), false, 'AC-04：在背面時資料更新不可當場改版面');
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 0);

  // 翻回正面再翻回背面 -> 套用新圖（T-015：點開解釋後顯示）
  byId.get('flashcard').click();
  await flush(3);
  byId.get('flashcard').click();
  await flush(3);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), true, 'AC-04：重新翻面後應套用');
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 0);
  byId.get('back-sense-reveal-btn').click({ detail: 0 });
  await flush(2);
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 2);

  // AC-05：編輯拼字改為不同 -> 不顯示圖
  byId.get('back-edit-btn').click();
  await flush(3);
  byId.get('word-form-word').value = 'harbors';
  byId.get('word-form').dispatchEvent({ type: 'submit' });
  await flush(6);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), false, 'AC-05：拼字不同就不顯示圖');

  // 改回原本拼字 -> 再顯示圖
  byId.get('back-edit-btn').click();
  await flush(3);
  byId.get('word-form-word').value = 'harbor';
  byId.get('word-form').dispatchEvent({ type: 'submit' });
  await flush(6);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), true, 'AC-05：拼字改回來應再顯示圖');
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 2);

  // 編輯解釋 -> 圖照常顯示
  byId.get('back-edit-btn').click();
  await flush(3);
  byId.get('word-form-meaning').value = '海港；避風港';
  byId.get('word-form').dispatchEvent({ type: 'submit' });
  await flush(6);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), true);

  // 切到搜尋再返回今日 -> 圖照常
  byId.get('nav-search-btn').click();
  await flush(3);
  byId.get('nav-today-btn').click();
  await flush(4);
  assert.equal(byId.get('back-plant-stage').classList.contains('has-pics'), true);
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 2);

  // 等過返回今日防誤觸保護（400ms）後，按記得切到下一張（w2 有 1 張圖），再按復原回到 w1（2 張圖）
  await sleep(450);
  byId.get('remember-btn').click();
  await flush(6);
  byId.get('flashcard').click();
  byId.get('back-sense-reveal-btn').click();
  await flush(2);
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 1);
  byId.get('undo-btn').click();
  await flush(6);
  byId.get('flashcard').click();
  byId.get('back-sense-reveal-btn').click();
  await flush(2);
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 2);
});

// ============================================================================
// AC-07 & AC-12 & #17：切意思圖不閃動、capture 階段攔截 350ms、鍵盤不受影響、立刻按記得正常
// ============================================================================

test('T-013 AC-07 & AC-12: 切意思圖不變、連按 350ms capture 攔截背面點擊、鍵盤與記得按鈕不受影響', async () => {
  const meaning = '意思一\n意思二\n意思三';
  const ex1 = 'First sentence here.';
  const ex2 = 'Second sentence here.';
  const ex3 = 'Third sentence here.';
  const example = `${ex1}\n/\n${ex2}\n/\n${ex3}`;
  const words = [
    { id: 'wm1', word: 'prism', pos: ['n.'], meaning, example, level: 2, due: '2025-12-01' },
    { id: 'wm2', word: 'pebble', pos: ['n.'], meaning: '鵝卵石', example: 'A smooth pebble.', level: 4, due: '2026-01-01' },
  ];
  const sensesData = {
    v: 1,
    items: {
      wm1: {
        src: computeWordSensesSrcHash(meaning, example),
        senses: [
          { pos: ['n.'], zh: '意思一', ex: [computeAudioHash(ex1)] },
          { pos: ['n.'], zh: '意思二', ex: [computeAudioHash(ex2)] },
          { pos: ['n.'], zh: '意思三', ex: [computeAudioHash(ex3)] },
        ],
      },
    },
  };
  const picsData = {
    v: 1,
    items: {
      wm1: { w: 'prism', pics: ['star', 'sparkles'] },
    },
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeWordsContentRes(words, 'sha-wm');
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: 'sha-s1' }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(sensesData);
    if (u.endsWith('/contents/pictures')) return makeGhJsonRes([{ name: 'pictures.json', sha: 'sha-p1' }]);
    if (u.endsWith('/contents/pictures/pictures.json')) return makeGhJsonRes(picsData);
    return makeGhJsonRes({}, 404);
  };

  const { byId } = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-multi',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  // 翻到背面並點開第 1 個意思（T-015：點開任一意思後顯示記憶小圖）
  byId.get('flashcard').click();
  await flush(4);
  assert.equal(byId.get('back-pics').querySelectorAll('img').length, 0);
  byId.get('back-sense-reveal-btn').click({ detail: 0 });
  await flush(2);
  const initialImgs = byId.get('back-pics').querySelectorAll('img');
  assert.equal(initialImgs.length, 2);
  assert.equal(initialImgs[0].getAttribute('alt'), '');
  assert.equal(initialImgs[0].getAttribute('src'), './img/pics/star.svg');

  // 滑鼠/觸控點「看下一個意思」（detail: 1）
  byId.get('back-sense-next-btn').click({ detail: 1 });
  await flush(2);
  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 3 個');
  assert.equal(byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '第 2 個意思應蓋住');

  // AC-07：切意思後圖 DOM 節點完全不變（不重建、不閃動）
  const afterSwitchImgs = byId.get('back-pics').querySelectorAll('img');
  assert.equal(afterSwitchImgs[0], initialImgs[0]);
  assert.equal(afterSwitchImgs[1], initialImgs[1]);

  // 350ms 內落在背面各處的滑鼠/觸控點擊全部被 capture 階段忽略
  byId.get('back-sense-reveal-btn').click({ detail: 1 });
  assert.equal(byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '350ms 內點遮罩按鈕應被忽略');
  byId.get('back-sense-next-btn').click({ detail: 1 });
  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 3 個', '350ms 內再點下一個意思不可跳第 3 個');
  const tabBtns = byId.get('back-sense-tabs').querySelectorAll('button');
  tabBtns[2].click({ detail: 1 });
  assert.equal(byId.get('back-sense-label').textContent, '第 2 個意思，共 3 個', '350ms 內點意思編號應被忽略');
  byId.get('back-plant-stage').click({ detail: 1 });
  assert.equal(byId.get('card-back').classList.contains('hidden'), false, '350ms 內點背面風景不可翻面');

  // AC-12：鍵盤操作（detail === 0）即使在 350ms 內也不受影響
  byId.get('back-sense-reveal-btn').click({ detail: 0 });
  assert.equal(byId.get('back-sense-reveal-btn').classList.contains('hidden'), true, '鍵盤揭曉應立即生效');
  byId.get('back-sense-next-btn').click({ detail: 0 });
  assert.equal(byId.get('back-sense-label').textContent, '第 3 個意思，共 3 個', '鍵盤連續切換應立即生效');

  // 過 350ms 後點圖/風景正常翻面
  await sleep(380);
  byId.get('back-pics').click({ detail: 1 });
  assert.equal(byId.get('card-back').classList.contains('hidden'), true, '點圖/風景應可翻面');
  byId.get('flashcard').click({ detail: 1 });
  assert.equal(byId.get('card-back').classList.contains('hidden'), false);

  // 回到第 1 個意思，滑鼠點「看下一個意思」後立刻按卡片外的「記得」-> 正常判定一次
  tabBtns[0].click({ detail: 1 });
  await sleep(380);
  byId.get('back-sense-next-btn').click({ detail: 1 });
  byId.get('remember-btn').click({ detail: 1 });
  await flush(6);
  assert.equal(byId.get('front-word').textContent, 'pebble', '連點後立刻按「記得」應正常前進一張');
});

// ============================================================================
// AC-13 & #13：範例模式 3 張卡（2/1/0 張圖，零外部請求）與預載上限（最多 4 張卡）
// ============================================================================

test('T-013 AC-13 & #13: 範例模式內建 2/1/0 張圖不連線 GitHub；預載只抓目前與接下來 3 張', async () => {
  const sampleJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'samples/words.sample.json'), 'utf8'));
  const externalUrls = [];

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('words.sample.json')) {
      return makeGhJsonRes(sampleJson);
    }
    externalUrls.push(u);
    return makeGhJsonRes({}, 404);
  };

  const { byId, preloadedImages } = await bootApp({ fetchImpl });
  byId.get('setup-demo-btn').click();
  await flush(10);

  assert.equal(externalUrls.length, 0, '範例模式不可連線 GitHub 或任何外部網址');

  // 走完 3 張範例卡，點開解釋後統計圖片張數應為 {2, 1, 0}
  const counts = [];
  for (let i = 0; i < 3; i += 1) {
    byId.get('flashcard').click();
    await flush(3);
    assert.equal(byId.get('back-pics').querySelectorAll('img').length, 0, '點開前不可顯示記憶小圖');
    byId.get('back-sense-reveal-btn').click({ detail: 0 });
    await flush(2);
    const imgs = byId.get('back-pics').querySelectorAll('img');
    counts.push(imgs.length);
    for (const img of imgs) {
      const picName = img.dataset.picName;
      assert.ok(fs.existsSync(path.join(repoRoot, 'img/pics', `${picName}.svg`)), `範例圖檔 ${picName}.svg 必須存在`);
    }
    byId.get('remember-btn').click();
    await flush(6);
  }
  assert.deepEqual(counts.sort((a, b) => a - b), [0, 1, 2], '範例模式 3 張卡應為 0、1、2 張圖各一張');
  assert.ok(preloadedImages.length <= 3, '範例模式只應預載這 3 張範例圖');

  // 單獨測試 prefetchCards：5 張卡只預載前 4 張，看過的不重抓
  const requestedUrls = [];
  const mgr = createPicturesManager({
    imageFactory: () => {
      const fake = {
        addEventListener(type, fn) {
          if (type === 'load') this._onLoad = fn;
        },
        set src(v) {
          requestedUrls.push(v);
          if (this._onLoad) this._onLoad();
        },
      };
      return fake;
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/contents/pictures')) {
        return makeGhJsonRes([{ name: 'pictures.json', sha: 'sha-pref' }]);
      }
      return makeGhJsonRes({
        v: 1,
        items: {
          c1: { w: 'w1', pics: ['star'] },
          c2: { w: 'w2', pics: ['sun'] },
          c3: { w: 'w3', pics: ['coin'] },
          c4: { w: 'w4', pics: ['gear'] },
          c5: { w: 'w5', pics: ['wrench'] },
        },
      });
    },
  });
  await mgr.refresh('tok-pref');
  const queue = [
    { id: 'c1', word: 'w1' },
    { id: 'c2', word: 'w2' },
    { id: 'c3', word: 'w3' },
    { id: 'c4', word: 'w4' },
    { id: 'c5', word: 'w5' },
  ];
  mgr.prefetchCards(queue, 'github');
  assert.deepEqual(requestedUrls, [
    './img/pics/star.svg',
    './img/pics/sun.svg',
    './img/pics/coin.svg',
    './img/pics/gear.svg',
  ], '只預載目前與接下來 3 張，不可抓第 5 張');

  // 進到第 2 張時，已看過/已預載的不重抓，只補抓第 5 張
  mgr.prefetchCards(queue.slice(1), 'github');
  assert.deepEqual(requestedUrls, [
    './img/pics/star.svg',
    './img/pics/sun.svg',
    './img/pics/coin.svg',
    './img/pics/gear.svg',
    './img/pics/wrench.svg',
  ], '看過的圖不可重複抓');
  assert.ok(DEMO_PICTURES_ITEMS.sample00003.pics.length === 2);
});

// ============================================================================
// #14、#15、#18：sw.js 快取版本 v11、獨立圖檔快取與設定頁 Fluent Emoji 授權
// ============================================================================

test('T-013 #14/#15/#18: sw.js 升至 v11 以上、獨立 vocab-app-pics-v1 快取，設定頁含 Fluent Emoji 來源', () => {
  const swText = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  const verMatch = swText.match(/const CACHE_NAME = 'vocab-app-shell-v(\d+)';/);
  assert.ok(verMatch && Number(verMatch[1]) >= 11, 'CACHE_NAME 須為 v11 以上');
  assert.match(swText, /const PICS_CACHE_NAME = 'vocab-app-pics-v1';/);
  assert.match(swText, /'\.\/js\/pictures\.js'/);
  assert.doesNotMatch(swText, /'\.\/img\/pics\//, '圖檔不可加入 SHELL_ASSETS');
  assert.match(swText, /keepCaches/);
  assert.match(swText, /PICS_CACHE_NAME/);

  const htmlText = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  assert.match(htmlText, /https:\/\/github\.com\/microsoft\/fluentui-emoji/);
  assert.match(htmlText, /\.\/img\/LICENSE-FLUENT-EMOJI\.txt/);
  assert.match(htmlText, /Fluent Emoji/);
  assert.match(htmlText, /© Microsoft Corporation/);
  assert.match(htmlText, /MIT 授權/);
});
