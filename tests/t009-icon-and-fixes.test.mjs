import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let importSeq = 0;

function createGate() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length >= 24 && buf.subarray(0, 8).equals(sig), `${path.basename(filePath)} 必須是合法 PNG`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${path.basename(filePath)} 缺少 IHDR`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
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
    this._scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.scrollIntoViewCalls = [];
    this.enforceVisibleForScroll = false;
  }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) {
    if (this.enforceVisibleForScroll) {
      let cur = this;
      while (cur) {
        if (cur.classList?.contains('hidden')) return;
        cur = cur.parentElement;
      }
    }
    this._scrollTop = Number(v) || 0;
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
    const ev = { type: 'click', target: this, preventDefault() {}, stopPropagation() {} };
    let cur = this;
    while (cur) {
      const list = cur.listeners.get('click') || [];
      for (const fn of list) await fn(ev);
      cur = cur.parentElement;
    }
  }
  focus() {}
  scrollIntoView(opts) { this.scrollIntoViewCalls.push(opts || true); }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
      if (sel.startsWith('.') && cur.classList.contains(sel.slice(1))) return cur;
      if (cur.tagName.toLowerCase() === sel.toLowerCase()) return cur;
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
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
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
        content: utf8ToBase64(JSON.stringify(words)),
        encoding: 'base64',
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

async function bootApp({
  initialWords = [],
  token = 'fake-token-t009',
  nowMs = new Date('2026-12-23T09:00:00+08:00').getTime(),
  fetchImpl = null,
  waitAfterImportMs = 30,
} = {}) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    navigator: globalThis.navigator,
    location: globalThis.location,
    Date: globalThis.Date,
  };

  let currentNowMs = nowMs;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNowMs);
      else super(...args);
    }
    static now() { return currentNowMs; }
  }
  globalThis.Date = FakeDate;

  const storage = new FakeStorage();
  if (token) storage.setItem('vocab_app_v1_token', token);
  storage.setItem('vocab_app_v1_meta', JSON.stringify({ mode: 'github', lastSyncAt: null }));

  const elements = new Map();
  const ids = [
    'app', 'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'progress-track', 'progress-fill', 'progress-segments', 'demo-banner', 'demo-exit-btn', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token', 'setup-error',
    'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-sky', 'front-plant', 'back-sky', 'back-plant', 'done-garden',
    'front-level', 'front-due', 'front-word', 'front-pos', 'front-speak-btn',
    'back-word', 'back-level', 'back-pos', 'back-edit-btn', 'back-speak-word-btn',
    'back-meaning', 'back-example-section', 'back-example', 'back-speak-example-btn',
    'back-translate-example-btn', 'back-example-translation',
    'back-similar-section', 'back-similar', 'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-title', 'done-summary', 'done-streak', 'done-undo-btn', 'done-sync-btn',
    'search-view', 'search-input', 'search-status', 'search-results-scroll',
    'search-intro', 'search-total-count', 'search-results-list',
    'search-empty-state', 'search-empty-text', 'search-add-word-btn', 'search-load-more-btn',
    'bottom-nav', 'nav-today-btn', 'nav-search-btn', 'nav-add-btn',
    'word-form-view', 'word-form-title', 'word-form-subtitle', 'word-form',
    'word-form-word', 'word-form-autofill-btn', 'word-form-autofill-status',
    'word-form-error', 'word-form-more-toggle', 'word-form-more-toggle-text',
    'word-form-more-fields', 'word-form-pos-group', 'word-form-meaning', 'word-form-example',
    'word-form-example-picker', 'word-form-example-list',
    'word-form-similar', 'word-form-note', 'word-form-detail-group', 'word-form-detail',
    'word-form-pos-autofill-badge', 'word-form-meaning-autofill-badge',
    'word-form-example-autofill-badge', 'word-form-similar-autofill-badge',
    'word-form-discard-banner', 'word-form-discard-stay-btn', 'word-form-discard-confirm-btn',
    'word-form-cancel-btn', 'word-form-save-btn',
    'word-form-reset-section', 'word-form-reset-btn', 'word-form-reset-banner',
    'word-form-reset-text', 'word-form-reset-cancel-btn', 'word-form-reset-confirm-btn',
    'settings-open-btn', 'settings-modal', 'settings-close-btn',
    'settings-mode-label', 'settings-pending-label', 'settings-last-sync-label',
    'settings-token-input', 'settings-toggle-token', 'settings-save-token-btn',
    'settings-sync-now-btn', 'settings-demo-btn', 'settings-clear-token-btn',
    'settings-demo-confirm-banner', 'settings-demo-cancel-btn', 'settings-demo-confirm-btn',
    'setting-accent', 'setting-accent-note', 'setting-rate', 'setting-sound', 'setting-animations',
    'intervals-grid', 'settings-reset-intervals-btn',
  ];
  for (const id of ids) {
    const tag = id.includes('input') ? 'input'
      : id.includes('form') && !id.includes('view') && !id.includes('btn') ? 'form'
      : id.includes('btn') ? 'button' : 'div';
    const node = new FakeElement(tag, id);
    if (id.endsWith('-view') || id === 'settings-modal' || id === 'toast' || id === 'card-back') {
      node.classList.add('hidden');
    }
    elements.set(id, node);
  }

  const frontCenter = new FakeElement('div');
  frontCenter.classList.add('front-center');
  frontCenter.enforceVisibleForScroll = true;
  elements.get('card-front').appendChild(frontCenter);
  elements.get('review-view').appendChild(elements.get('card-front'));

  const backScroll = new FakeElement('div');
  backScroll.classList.add('back-scroll');
  backScroll.enforceVisibleForScroll = true;
  elements.get('card-back').appendChild(backScroll);
  elements.get('review-view').appendChild(elements.get('card-back'));

  const wordFormView = elements.get('word-form-view');
  wordFormView.scrollHeight = 720;
  wordFormView.enforceVisibleForScroll = true;

  const docListeners = new Map();
  const winListeners = new Map();

  globalThis.localStorage = storage;
  globalThis.document = {
    documentElement: new FakeElement('html'),
    visibilityState: 'visible',
    activeElement: null,
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel === '.front-center') return frontCenter;
      if (sel === '.back-scroll') return backScroll;
      return null;
    },
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  globalThis.location = { protocol: 'https:', hostname: 'localhost' };
  globalThis.window = {
    location: globalThis.location,
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true, serviceWorker: { register: async () => {} } },
  });

  let remoteWords = initialWords.map((w) => ({ ...w }));
  let remoteSha = 'sha-1';

  globalThis.fetch = fetchImpl || (async (url, opts = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/contents/words.json')) {
      if ((opts.method || 'GET').toUpperCase() === 'PUT') {
        const body = JSON.parse(opts.body);
        remoteWords = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
        remoteSha = `sha-${Date.now()}`;
        return makeGitHubPutResponse(remoteSha);
      }
      return makeGitHubGetResponse(remoteWords, remoteSha);
    }
    return { ok: false, status: 404, async json() { return {}; } };
  });

  importSeq += 1;
  await import(`../js/app.js?t009=${importSeq}`);
  await new Promise((r) => setTimeout(r, waitAfterImportMs));

  return {
    el: (id) => elements.get(id),
    storage,
    advanceMs(ms) { currentNowMs += ms; },
    setNowMs(ms) { currentNowMs = ms; },
    async triggerVisibilityVisible() {
      const fns = docListeners.get('visibilitychange') || [];
      for (const fn of fns) await fn();
    },
    restore() {
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      globalThis.localStorage = prev.localStorage;
      globalThis.fetch = prev.fetch;
      globalThis.location = prev.location;
      globalThis.Date = prev.Date;
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prev.navigator });
    },
  };
}

// =====================================================================
// AC-01 & AC-02: 圖示檔案、尺寸、類型、manifest、HTML、SW 快取與舊檔清除
// =====================================================================

test('T-009 AC-01 & AC-02: 所有引用圖示存在且類型與尺寸相符，無舊檔名殘留，sw.js 快取已更新至 v8', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  const manifestRaw = fs.readFileSync(path.join(repoRoot, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(manifestRaw);
  const sw = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');

  // 1. index.html 引用新圖示與 sizes="180x180"
  assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\.\/icons\/icon-sprout\.svg">/);
  assert.match(html, /<link\s+rel="apple-touch-icon"\s+sizes="180x180"\s+href="\.\/icons\/apple-touch-icon-sprout-180\.png">/);

  // 2. manifest.webmanifest 保留名稱與路徑，icons 分開列 any 與 maskable
  assert.equal(manifest.name, '單字記憶曲線');
  assert.equal(manifest.short_name, '單字複習');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');

  const expectedManifestIcons = [
    { src: './icons/icon-sprout-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: './icons/icon-sprout-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: './icons/icon-sprout-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    { src: './icons/icon-sprout.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ];
  assert.deepEqual(manifest.icons, expectedManifestIcons);
  for (const icon of manifest.icons) {
    assert.ok(!icon.purpose.includes(' '), `purpose 應分開列，不可合併：${icon.purpose}`);
  }

  // 3. 每個引用的圖示檔案皆存在，且實際類型與尺寸和宣告完全相符
  const pngSpecs = [
    { rel: 'icons/apple-touch-icon-sprout-180.png', w: 180, h: 180 },
    { rel: 'icons/icon-sprout-192.png', w: 192, h: 192 },
    { rel: 'icons/icon-sprout-512.png', w: 512, h: 512 },
    { rel: 'icons/icon-sprout-maskable-512.png', w: 512, h: 512 },
  ];
  for (const spec of pngSpecs) {
    const abs = path.join(repoRoot, spec.rel);
    assert.ok(fs.existsSync(abs), `缺少圖示檔案：${spec.rel}`);
    const dim = readPngDimensions(abs);
    assert.equal(dim.width, spec.w, `${spec.rel} 寬度應為 ${spec.w}`);
    assert.equal(dim.height, spec.h, `${spec.rel} 高度應為 ${spec.h}`);
  }

  const svgPath = path.join(repoRoot, 'icons/icon-sprout.svg');
  assert.ok(fs.existsSync(svgPath), '缺少 icons/icon-sprout.svg');
  const svgContent = fs.readFileSync(svgPath, 'utf8').trim();
  assert.ok(svgContent.includes('<svg') && svgContent.endsWith('</svg>'), 'icon-sprout.svg 應為合法 SVG');

  // 4. 舊圖示檔案已刪除，且應用程式碼無舊檔名殘留
  for (const oldIcon of ['icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png']) {
    assert.equal(fs.existsSync(path.join(repoRoot, oldIcon)), false, `舊圖示應已刪除：${oldIcon}`);
  }
  const filesToScan = [
    'index.html',
    'manifest.webmanifest',
    'sw.js',
    'styles.css',
    ...fs.readdirSync(path.join(repoRoot, 'js')).map((f) => path.join('js', f)),
  ];
  const oldRefPattern = /\b(icon\.svg|icon-192\.png|icon-512\.png)\b/;
  for (const rel of filesToScan) {
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.doesNotMatch(content, oldRefPattern, `${rel} 不應殘留舊圖示檔名`);
  }

  // 5. sw.js 快取版本升級至 v8 以上，快取清單包含 5 個新圖示且所有靜態資源皆存在
  const swVerMatch = sw.match(/vocab-app-shell-v(\d+)/);
  assert.ok(swVerMatch && Number(swVerMatch[1]) >= 8, 'sw.js 快取版本應為 v8 或以上');

  const assetsMatch = sw.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(assetsMatch, 'sw.js 應定義 SHELL_ASSETS');
  const assets = [...assetsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  for (const expectedAsset of [
    './icons/icon-sprout.svg',
    './icons/apple-touch-icon-sprout-180.png',
    './icons/icon-sprout-192.png',
    './icons/icon-sprout-512.png',
    './icons/icon-sprout-maskable-512.png',
  ]) {
    assert.ok(assets.includes(expectedAsset), `sw.js SHELL_ASSETS 應包含 ${expectedAsset}`);
  }

  for (const asset of assets) {
    if (asset === './') continue;
    const abs = path.join(repoRoot, asset.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(abs), `sw.js SHELL_ASSETS 引用的檔案不存在：${asset}`);
  }
});

// =====================================================================
// AC-05 第 5 點：每次開啟編輯表單都從最上面開始
// =====================================================================

test('T-009 AC-05 (#5): 從搜尋開 A 捲到底、取消後開 B（以及從今日開編輯），表單皆從最上面開始', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'alpha', meaning: '甲', level: 3, due: '2026-12-20' }),
    makeWord({ id: 'w2', word: 'beta', meaning: '乙', level: 4, due: '2026-12-20' }),
  ];
  const app = await bootApp({ initialWords: words });

  try {
    // 從搜尋開啟 alpha
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'a';
    await app.el('search-input').dispatchEvent('input');

    const rowA = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w1');
    await rowA.click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);

    // 捲到表單底部並按取消
    app.el('word-form-view').scrollTop = 580;
    assert.equal(app.el('word-form-view').scrollTop, 580);
    await app.el('word-form-cancel-btn').click();
    assert.equal(app.el('search-view').classList.contains('hidden'), false);

    // 過 400ms 連點保護後開啟 beta → 必須在顯示後歸零 scrollTop
    app.advanceMs(500);
    const rowB = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w2');
    await rowB.click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-word').value, 'beta');
    assert.equal(app.el('word-form-view').scrollTop, 0, '從搜尋開啟第二個字的編輯表單應從最上面開始');

    // 再捲到底，取消後回到今日卡片翻面點編輯 → 也必須從最上面開始
    app.el('word-form-view').scrollTop = 420;
    await app.el('word-form-cancel-btn').click();
    await app.el('nav-today-btn').click();
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    assert.equal(app.el('word-form-view').classList.contains('hidden'), false);
    assert.equal(app.el('word-form-view').scrollTop, 0, '從今日卡片開啟編輯表單也應從最上面開始');
  } finally {
    app.restore();
  }
});

// =====================================================================
// AC-05 第 6 點：第一次寫入未完成時，再從搜尋改一個字並回「今日」
// =====================================================================

test('T-009 AC-05 (#6): 第一次寫入未完成時再從搜尋改字並回今日，兩次寫入完成後目前卡片、順序與翻面皆不變；跨日與一般同步照原規則', async () => {
  const words = [
    makeWord({ id: 'w1', word: 'bbb', meaning: '卡片 B', level: 2, due: '2026-12-20' }),
    makeWord({ id: 'w2', word: 'ccc', meaning: '卡片 C', level: 2, due: '2026-12-20' }),
    makeWord({ id: 'w3', word: 'ddd', meaning: '卡片 D', level: 2, due: '2026-12-20' }),
  ];

  let remoteWords = words.map((w) => ({ ...w }));
  let remoteSha = 'sha-1';
  let putCount = 0;
  const firstPutGate = createGate();
  const secondPutGate = createGate();

  const app = await bootApp({
    initialWords: words,
    fetchImpl: async (url, opts = {}) => {
      const urlStr = String(url);
      if (urlStr.includes('/contents/words.json')) {
        if ((opts.method || 'GET').toUpperCase() === 'PUT') {
          putCount += 1;
          const thisPut = putCount;
          if (thisPut === 1) await firstPutGate.promise;
          if (thisPut === 2) await secondPutGate.promise;
          const body = JSON.parse(opts.body);
          remoteWords = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
          remoteSha = `sha-${thisPut + 1}`;
          return makeGitHubPutResponse(remoteSha);
        }
        return makeGitHubGetResponse(remoteWords, remoteSha);
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  try {
    // 1. 今日畫面目前是 bbb，翻到背面
    assert.equal(app.el('front-word').textContent, 'bbb');
    await app.el('flashcard').click();
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    // 2. 從搜尋先改 ddd → 觸發第一次寫入（卡在 firstPutGate）
    await app.el('nav-search-btn').click();
    app.el('search-input').value = 'd';
    await app.el('search-input').dispatchEvent('input');
    const rowD = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w3');
    await rowD.click();
    app.el('word-form-meaning').value = '卡片 D（第一次改）';
    await app.el('word-form').dispatchEvent('submit');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(putCount, 1, '第一次寫入應已送出且尚未完成');

    // 3. 第一次寫入還沒完成，再從搜尋把 ccc 改成 aaa（若重排會插到 bbb 前面）
    app.advanceMs(500);
    app.el('search-input').value = 'ccc';
    await app.el('search-input').dispatchEvent('input');
    const rowC = app.el('search-results-list').children.find((c) => c.dataset.wordId === 'w2');
    await rowC.click();
    app.el('word-form-word').value = 'aaa';
    await app.el('word-form').dispatchEvent('submit');
    await new Promise((r) => setTimeout(r, 20));

    // 4. 立刻回到「今日」，此時仍是 bbb 背面
    await app.el('nav-today-btn').click();
    assert.equal(app.el('review-view').classList.contains('hidden'), false);
    assert.equal(app.el('back-word').textContent, 'bbb');
    assert.equal(app.el('card-back').classList.contains('hidden'), false);

    // 5. 放行第一次寫入 → 會自動接續排隊的第二次寫入；此時卡片與翻面不變
    firstPutGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(putCount, 2, '排隊的第二次寫入應已送出');
    assert.equal(app.el('back-word').textContent, 'bbb', '第一次寫入完成後目前卡片不變');
    assert.equal(app.el('card-back').classList.contains('hidden'), false, '第一次寫入完成後仍保持背面');

    // 6. 放行第二次寫入（實際寫入 ccc→aaa）→ 目前卡片、順序與翻面仍須維持 bbb 背面
    secondPutGate.resolve();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(app.el('back-word').textContent, 'bbb', '第二次寫入完成後目前卡片仍必須是 bbb');
    assert.equal(app.el('card-back').classList.contains('hidden'), false, '第二次寫入完成後仍必須保持背面');

    // 7. 驗證「一般同步」照原規則：手動點立即同步後，照正常排序 aaa 會排到最前面
    await app.el('sync-status-btn').click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(app.el('front-word').textContent, 'aaa', '一般手動同步應照原規則依字母排序');
  } finally {
    app.restore();
  }
});

// =====================================================================
// AC-05 第 7 點：首次讀取中切範例，等待期間又儲存新權杖，接著範例載入失敗
// =====================================================================

test('T-009 AC-05 (#7): 首次讀取中切範例、等待期間存新權杖、接著範例失敗，以新權杖為準不可被舊權杖重讀作廢', async () => {
  const oldLoadGate = createGate();
  const demoGate = createGate();
  const newTokenGate = createGate();
  const oldWords = [makeWord({ id: 'old-1', word: 'old-word', level: 2, due: '2026-12-20' })];
  const newWords = [makeWord({ id: 'new-1', word: 'new-token-word', level: 3, due: '2026-12-20' })];

  let oldTokenCalls = 0;
  let newTokenCalls = 0;

  const app = await bootApp({
    token: 'old-token-t009',
    waitAfterImportMs: 5,
    fetchImpl: async (url, opts = {}) => {
      const urlStr = String(url);
      if (urlStr.includes('samples/words.sample.json')) {
        await demoGate.promise;
        return { ok: false, status: 500, async json() { return []; } };
      }
      if (urlStr.includes('/contents/words.json')) {
        const auth = opts.headers?.Authorization || opts.headers?.authorization || '';
        if (auth.includes('new-token-t009')) {
          newTokenCalls += 1;
          await newTokenGate.promise;
          return makeGitHubGetResponse(newWords, 'sha-new');
        }
        oldTokenCalls += 1;
        await oldLoadGate.promise;
        return makeGitHubGetResponse(oldWords, 'sha-old');
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  try {
    // 1. 首次讀取（old-token）進行中
    assert.equal(app.el('loading-view').classList.contains('hidden'), false);
    assert.equal(oldTokenCalls, 1);

    // 2. 切到範例模式（範例 fetch 尚未回應）
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 10));

    // 3. 等待範例期間，開啟設定並儲存新權杖（new-token）
    await app.el('settings-open-btn').click();
    app.el('settings-token-input').value = 'new-token-t009';
    const saveTokenPromise = app.el('settings-save-token-btn').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(newTokenCalls, 1);

    // 4. 範例載入失敗：不可觸發舊權杖重讀，也不可把新權杖作廢
    demoGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(oldTokenCalls, 1, '範例失敗時不可再用舊權杖重讀');

    // 5. 新權杖驗證成功：應以新權杖為準並載入新權杖的單字
    newTokenGate.resolve();
    await saveTokenPromise;
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(app.storage.getItem('vocab_app_v1_token'), 'new-token-t009', '本機權杖應更新為新權杖');
    assert.equal(app.el('review-view').classList.contains('hidden'), false, '應進入新權杖的複習畫面');
    assert.equal(app.el('front-word').textContent, 'new-token-word');
    assert.equal(app.el('sync-status-text').textContent, '已同步');

    oldLoadGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(app.el('front-word').textContent, 'new-token-word', '舊讀取晚到不可覆蓋新權杖資料');
  } finally {
    app.restore();
  }
});

// =====================================================================
// AC-05 第 8 點：首次讀取中連按兩次範例模式且都失敗，仍重讀自己的單字庫
// =====================================================================

test('T-009 AC-05 (#8): 首次讀取中連按兩次範例模式且都失敗，仍重讀自己的單字庫', async () => {
  const firstLoadGate = createGate();
  const demoGate1 = createGate();
  const demoGate2 = createGate();
  let demoCalls = 0;
  let githubGetCalls = 0;
  const words = [makeWord({ id: 'w1', word: 'still-recovered', level: 4, due: '2026-12-20' })];

  const app = await bootApp({
    token: 'own-token-t009',
    waitAfterImportMs: 5,
    fetchImpl: async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('samples/words.sample.json')) {
        demoCalls += 1;
        if (demoCalls === 1) await demoGate1.promise;
        if (demoCalls === 2) await demoGate2.promise;
        return { ok: false, status: 500, async json() { return []; } };
      }
      if (urlStr.includes('/contents/words.json')) {
        githubGetCalls += 1;
        if (githubGetCalls === 1) {
          await firstLoadGate.promise;
        }
        return makeGitHubGetResponse(words, 'sha-1');
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  try {
    assert.equal(app.el('loading-view').classList.contains('hidden'), false);
    assert.equal(githubGetCalls, 1);

    // 第一次按切換範例模式（尚未回應）
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 10));

    // 第二次按切換範例模式（兩次同時進行中）
    await app.el('settings-open-btn').click();
    await app.el('settings-demo-btn').click();
    await app.el('settings-demo-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(demoCalls, 2);

    // 兩次範例載入接連失敗
    demoGate1.resolve();
    await new Promise((r) => setTimeout(r, 20));
    demoGate2.resolve();
    await new Promise((r) => setTimeout(r, 40));

    // 應自動重讀自己的單字庫並成功進入複習畫面
    assert.equal(githubGetCalls, 2, '兩次範例失敗後應重新讀取自己的單字庫');
    assert.equal(app.el('review-view').classList.contains('hidden'), false, '應進入複習畫面而非卡在首次設定');
    assert.equal(app.el('front-word').textContent, 'still-recovered');
    assert.equal(app.el('sync-status-text').textContent, '已同步');

    firstLoadGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    app.restore();
  }
});
