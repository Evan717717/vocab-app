/**
 * PR #28（T-015）審查修正自動測試：F1 與 F2
 *
 * 所有測試僅使用自編假資料與記憶體模擬 API，絕不連線真實 vocab-data。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';

function makeGhJsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function makeGhFileRes(obj, sha = 'sha-w1') {
  return makeGhJsonRes({
    sha,
    encoding: 'base64',
    content: utf8ToBase64(JSON.stringify(obj, null, 1)),
  });
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function flush(times = 10) {
  return new Promise((resolve) => {
    let left = times;
    const step = () => {
      if (left <= 0) resolve();
      else { left -= 1; setTimeout(step, 0); }
    };
    step();
  });
}

class FakeClassList {
  constructor(initial = []) { this._set = new Set(initial); }
  add(...names) { names.forEach((n) => this._set.add(n)); }
  remove(...names) { names.forEach((n) => this._set.delete(n)); }
  contains(name) { return this._set.has(name); }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) { this._set.delete(name); return false; }
      this._set.add(name); return true;
    }
    if (force) { this._set.add(name); return true; }
    this._set.delete(name); return false;
  }
}

class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.type = tagName === 'button' ? 'button' : '';
    this.scrollTop = 0;
    this.scrollHeight = 400;
    this.offsetHeight = 100;
    this.offsetWidth = 100;
    this.isConnected = true;
  }
  get className() { return Array.from(this.classList._set).join(' '); }
  set className(val) { this.classList = new FakeClassList(String(val || '').split(/\s+/).filter(Boolean)); }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(val) {
    this._textContent = String(val ?? '');
    this.children = [];
  }
  get innerHTML() { return this._innerHTML || ''; }
  set innerHTML(val) {
    this._innerHTML = String(val ?? '');
    for (const c of this.children) c.isConnected = false;
    this.children = [];
    this._textContent = '';
  }
  appendChild(child) {
    child.parentNode = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  addEventListener(type, fn, capture = false) {
    const key = `${type}:${capture ? 'cap' : 'bub'}`;
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
  }
  dispatchEvent(ev) {
    const event = {
      type: ev.type,
      target: ev.target || this,
      detail: ev.detail !== undefined ? ev.detail : 1,
      key: ev.key || '',
      metaKey: Boolean(ev.metaKey),
      ctrlKey: Boolean(ev.ctrlKey),
      isComposing: Boolean(ev.isComposing),
      touches: ev.touches || [],
      changedTouches: ev.changedTouches || [],
      defaultPrevented: false,
      _stopped: false,
      _stoppedImmediate: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; },
      stopImmediatePropagation() { this._stopped = true; this._stoppedImmediate = true; },
    };
    const pathNodes = [];
    let cur = this;
    while (cur) { pathNodes.unshift(cur); cur = cur.parentNode; }
    for (const node of pathNodes) {
      for (const fn of [...(node.listeners.get(`${event.type}:cap`) || [])]) {
        fn.call(node, event);
        if (event._stoppedImmediate) return;
      }
      if (event._stopped) return;
    }
    for (let i = pathNodes.length - 1; i >= 0; i -= 1) {
      const node = pathNodes[i];
      for (const fn of [...(node.listeners.get(`${event.type}:bub`) || [])]) {
        fn.call(node, event);
        if (event._stoppedImmediate) return;
      }
      if (event._stopped) return;
    }
  }
  click(extra = {}) {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', detail: extra.detail !== undefined ? extra.detail : 1, target: this });
  }
  focus() {
    if (FakeElement._doc) FakeElement._doc.activeElement = this;
  }
  scrollIntoView() {}
  _matchesSingle(sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('#')) return this.id === s.slice(1);
    if (s.startsWith('.')) return this.classList.contains(s.slice(1));
    return this.tagName.toLowerCase() === s.toLowerCase();
  }
  matches(selector) {
    return selector.split(',').some((s) => this._matchesSingle(s));
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.matches(selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

let bootSeq = 0;

async function bootApp({
  initialStorage = {},
  fetchImpl,
  initialNowIso = '2026-12-24T18:00:00+08:00',
  waitTicks = 14,
} = {}) {
  bootSeq += 1;
  let nowMs = Date.parse(initialNowIso);
  const RealDate = globalThis.Date;
  class MockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(nowMs);
      else super(...args);
    }
    static now() { return nowMs; }
    static parse(s) { return RealDate.parse(s); }
    static UTC(...a) { return RealDate.UTC(...a); }
  }
  globalThis.Date = MockDate;

  const byId = new Map();
  const make = (id, tag = 'div', classes = []) => {
    const e = new FakeElement(tag, id);
    classes.forEach((c) => e.classList.add(c));
    byId.set(id, e);
    return e;
  };

  const shell = make('app-shell', 'div', ['app-shell']);
  const topbar = make('topbar', 'header');
  make('app-brand', 'div');
  make('progress-fill', 'div');
  make('remaining-badge', 'span');
  make('sync-status-btn', 'button');
  make('sync-dot', 'span');
  make('sync-label', 'span');
  make('settings-open-btn', 'button');
  make('demo-banner', 'div', ['hidden']);
  make('demo-exit-btn', 'button');
  make('demo-switch-confirm', 'div', ['hidden']);
  make('demo-switch-cancel-btn', 'button');
  make('demo-switch-confirm-btn', 'button');
  make('bottom-nav', 'nav', ['hidden']);
  make('nav-today-btn', 'button');
  make('nav-search-btn', 'button');
  make('nav-add-btn', 'button');

  const setupView = make('setup-view', 'section', ['hidden']);
  make('setup-form', 'form');
  make('setup-token-input', 'input');
  make('setup-toggle-token', 'button');
  make('setup-submit-btn', 'button');
  make('setup-demo-btn', 'button');
  make('setup-error', 'p', ['hidden']);
  make('loading-view', 'section', ['hidden']);
  make('loading-text', 'p');

  const reviewView = make('review-view', 'section', ['hidden']);
  const flashcard = make('flashcard', 'article');
  const cardFront = make('card-front', 'div');
  const frontCenter = new FakeElement('div');
  frontCenter.classList.add('front-center');
  cardFront.appendChild(frontCenter);
  cardFront.appendChild(make('front-sky', 'div'));
  cardFront.appendChild(make('front-plant', 'div'));
  cardFront.appendChild(make('front-level', 'span'));
  cardFront.appendChild(make('front-due', 'span'));
  cardFront.appendChild(make('front-word', 'h1'));
  cardFront.appendChild(make('front-sense-count', 'div', ['hidden']));
  cardFront.appendChild(make('front-pos', 'div'));
  cardFront.appendChild(make('front-speak-btn', 'button'));

  const cardBack = make('card-back', 'div', ['hidden']);
  const backPlantStage = make('back-plant-stage', 'div');
  backPlantStage.appendChild(make('back-sky', 'div'));
  backPlantStage.appendChild(make('back-plant', 'div'));
  backPlantStage.appendChild(make('back-pics', 'div', ['hidden']));
  cardBack.appendChild(backPlantStage);

  const backHeader = new FakeElement('div');
  backHeader.appendChild(make('back-word', 'h2'));
  backHeader.appendChild(make('back-pos', 'div'));
  backHeader.appendChild(make('back-level', 'span'));
  backHeader.appendChild(make('back-report-btn', 'button'));
  backHeader.appendChild(make('back-edit-btn', 'button'));
  backHeader.appendChild(make('back-speak-word-btn', 'button'));
  cardBack.appendChild(backHeader);

  const backScroll = new FakeElement('div');
  backScroll.classList.add('back-scroll');
  backScroll.appendChild(make('back-reported-badge', 'div', ['hidden']));
  const senseNav = make('back-sense-nav', 'div', ['sense-nav', 'hidden']);
  senseNav.appendChild(make('back-sense-label', 'div'));
  senseNav.appendChild(make('back-sense-tabs', 'div'));
  backScroll.appendChild(senseNav);
  backScroll.appendChild(make('back-sense-pos', 'div', ['hidden']));
  backScroll.appendChild(make('back-senses-pending-hint', 'div', ['hidden']));
  backScroll.appendChild(make('back-sense-reveal-btn', 'button', ['sense-reveal-btn', 'hidden']));
  backScroll.appendChild(make('back-meaning', 'p', ['meaning-text']));
  const exSec = make('back-example-section', 'div', ['hidden']);
  exSec.appendChild(make('back-example-header', 'div'));
  exSec.appendChild(make('back-example', 'div', ['example-text']));
  exSec.appendChild(make('back-example-translation', 'div', ['hidden']));
  exSec.appendChild(make('back-translate-example-btn', 'button', ['hidden']));
  backScroll.appendChild(exSec);
  const nextWrap = make('back-sense-next-wrap', 'div', ['sense-next-wrap', 'hidden']);
  nextWrap.appendChild(make('back-sense-next-btn', 'button'));
  backScroll.appendChild(nextWrap);
  const simSec = make('back-similar-section', 'div', ['hidden']);
  simSec.appendChild(make('back-similar', 'p'));
  backScroll.appendChild(simSec);
  const noteSec = make('back-note-section', 'div', ['hidden']);
  noteSec.appendChild(make('back-note', 'div'));
  backScroll.appendChild(noteSec);
  const detailSec = make('back-detail-section', 'div', ['hidden']);
  detailSec.appendChild(make('back-detail', 'div'));
  backScroll.appendChild(detailSec);
  cardBack.appendChild(backScroll);

  flashcard.appendChild(cardFront);
  flashcard.appendChild(cardBack);
  reviewView.appendChild(flashcard);

  const lookupPanel = make('word-lookup-panel', 'div', ['lookup-panel', 'hidden']);
  lookupPanel.appendChild(make('lookup-panel-title', 'div'));
  lookupPanel.appendChild(make('lookup-select-phrase-btn', 'button', ['hidden']));
  lookupPanel.appendChild(make('lookup-close-btn', 'button'));
  lookupPanel.appendChild(make('lookup-panel-body', 'div'));
  reviewView.appendChild(lookupPanel);

  const actionDock = new FakeElement('div');
  actionDock.appendChild(make('undo-btn', 'button', ['hidden']));
  actionDock.appendChild(make('undo-label', 'span'));
  actionDock.appendChild(make('forgot-btn', 'button'));
  actionDock.appendChild(make('forgot-hint', 'span'));
  actionDock.appendChild(make('remember-btn', 'button'));
  actionDock.appendChild(make('remember-hint', 'span'));
  reviewView.appendChild(actionDock);

  const doneView = make('done-view', 'section', ['hidden']);
  doneView.appendChild(make('done-garden', 'div'));
  doneView.appendChild(make('done-title', 'h1'));
  doneView.appendChild(make('done-summary', 'p'));
  doneView.appendChild(make('done-streak', 'p', ['hidden']));
  doneView.appendChild(make('done-undo-btn', 'button', ['hidden']));
  doneView.appendChild(make('done-sync-btn', 'button'));

  const searchView = make('search-view', 'section', ['hidden']);
  make('search-input', 'input');
  make('search-count', 'p');
  make('search-results-scroll', 'div');
  make('search-results-list', 'div');
  make('search-empty', 'div', ['hidden']);
  make('search-empty-text', 'p');
  make('search-add-word-btn', 'button', ['hidden']);
  make('search-load-more-wrap', 'div', ['hidden']);
  make('search-load-more-btn', 'button');

  const formView = make('word-form-view', 'section', ['hidden']);
  make('word-form-title', 'h1');
  make('word-form-subtitle', 'span');
  make('word-form-discard-banner', 'div', ['hidden']);
  make('word-form-discard-stay-btn', 'button');
  make('word-form-discard-confirm-btn', 'button');
  make('word-form', 'form');
  make('word-form-word', 'input');
  make('word-form-autofill-btn', 'button');
  make('word-form-autofill-status', 'div', ['hidden']);
  make('word-form-more-toggle', 'button');
  make('word-form-more-fields', 'div');
  make('word-form-pos-group', 'div');
  make('word-form-meaning', 'textarea');
  make('word-form-example', 'textarea');
  make('word-form-similar', 'textarea');
  make('word-form-note', 'textarea');
  make('word-form-detail', 'textarea');
  make('word-form-error', 'p', ['hidden']);
  make('word-form-reset-section', 'div', ['hidden']);
  make('word-form-reset-btn', 'button');
  make('word-form-reset-banner', 'div', ['hidden']);
  make('word-form-reset-cancel-btn', 'button');
  make('word-form-reset-confirm-btn', 'button');
  make('word-form-cancel-btn', 'button');
  make('word-form-submit-btn', 'button');

  const reportView = make('report-view', 'section', ['hidden']);
  make('report-title', 'h1');
  make('report-cancel-btn', 'button');
  make('report-discard-banner', 'div', ['hidden']);
  make('report-discard-stay-btn', 'button');
  make('report-discard-confirm-btn', 'button');
  make('report-scroll', 'div');
  make('report-sections', 'div');
  make('report-kinds-group', 'div');
  make('report-comment', 'textarea');
  make('report-comment-count', 'span');
  make('report-submit-btn', 'button');

  make('settings-modal', 'div', ['hidden']);
  make('settings-backdrop', 'div');
  make('settings-close-btn', 'button');
  make('setting-accent', 'select').value = 'en-US';
  make('setting-rate', 'select').value = '1';
  make('setting-sound', 'input').checked = false;
  make('setting-animation', 'input').checked = false;
  make('intervals-grid', 'div');
  make('reset-intervals-btn', 'button');
  make('settings-mode-info', 'p');
  make('settings-sync-now-btn', 'button');
  make('settings-token-input', 'input');
  make('settings-toggle-token', 'button');
  make('settings-save-token-btn', 'button');
  make('settings-clear-token-btn', 'button');
  make('settings-demo-btn', 'button');
  make('toast', 'div', ['hidden']);

  shell.appendChild(topbar);
  shell.appendChild(setupView);
  shell.appendChild(reviewView);
  shell.appendChild(doneView);
  shell.appendChild(searchView);
  shell.appendChild(formView);
  shell.appendChild(reportView);

  const docListeners = new Map();
  const winListeners = new Map();
  const body = new FakeElement('body');
  const document = {
    documentElement: new FakeElement('html'),
    body,
    activeElement: body,
    visibilityState: 'visible',
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, new FakeElement('div', id));
      return byId.get(id);
    },
    querySelector(sel) {
      if (sel === '.app-shell') return shell;
      if (sel === '.back-scroll') return backScroll;
      return shell.querySelector(sel);
    },
    createElement(tag) { return new FakeElement(tag); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const event = {
        ...ev,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      for (const fn of docListeners.get(ev.type) || []) fn(event);
    },
  };
  FakeElement._doc = document;

  const storage = createMemoryStorage({
    vocab_app_v1_settings: JSON.stringify({ animations: false, sound: false }),
    ...initialStorage,
  });
  const windowObj = {
    location: { href: 'https://example.test/vocab-app/' },
    localStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getSelection: () => ({ toString: () => '' }),
    speechSynthesis: {
      cancel() {},
      speak() {},
      getVoices: () => [{ lang: 'en-US', name: 'US' }],
    },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
  };

  globalThis.window = windowObj;
  globalThis.document = document;
  globalThis.localStorage = storage;
  globalThis.Image = class { addEventListener() {} };
  globalThis.speechSynthesis = windowObj.speechSynthesis;
  globalThis.SpeechSynthesisUtterance = windowObj.SpeechSynthesisUtterance;
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  globalThis.fetch = fetchImpl;

  await import(`../js/app.js?t015fix=${bootSeq}`);
  await flush(waitTicks);

  return {
    byId,
    backScroll,
    document,
    window: windowObj,
    storage,
    advanceMs(ms) { nowMs += ms; },
    cleanup() { globalThis.Date = RealDate; },
  };
}

// ============================================================================
// F1a: 啟動同步完成前先翻到背面（未點開與已點開），同步帶回新解釋與新例句不可混搭版本
// ============================================================================

test('PR #28 F1a: 停在背面時同步（未點開）改解釋與例句，點開仍為同版舊解釋；翻回正面再翻面後整組換新並維持點開', async () => {
  const cachedA = {
    id: 'w-a', word: 'lantern', pos: ['n.'],
    meaning: '舊解釋：燈籠', example: 'Old lantern example sentence.',
    similar: 'old-sim', note: '舊備註', detail: '舊延伸',
    level: 2, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
  };
  const cachedB = {
    id: 'w-b', word: 'pebble', pos: ['n.'],
    meaning: '卵石', example: 'A smooth pebble.',
    level: 3, due: '2026-12-28', lastReviewed: '2026-12-24', updatedAt: '2026-12-24T01:00:00.000Z',
  };
  let remoteWords = [
    {
      ...cachedA,
      meaning: '新解釋：提燈',
      example: 'New lantern example sentence.',
      similar: 'new-sim',
      note: '新備註',
      detail: '新延伸',
      updatedAt: '2026-12-24T05:00:00.000Z',
    },
    {
      id: 'w-b', word: 'pebble', pos: ['n.'],
      meaning: '卵石', example: 'A smooth pebble.',
      level: 2, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];

  let releaseGet = null;
  let wordsSha = 'sha-f1a-1';
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/contents/words.json') && (!init || init.method !== 'PUT')) {
      return new Promise((resolve) => {
        releaseGet = () => resolve(makeGhFileRes(remoteWords, wordsSha));
      });
    }
    if (u.includes('/contents/words.json') && init?.method === 'PUT') {
      const body = JSON.parse(init.body);
      remoteWords = JSON.parse(base64ToUtf8(body.content));
      wordsSha = 'sha-f1a-put';
      return makeGhJsonRes({ content: { sha: wordsSha } });
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    waitTicks: 6,
    initialStorage: {
      vocab_app_v1_token: 'tok-f1a',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
      vocab_app_v1_words: JSON.stringify([cachedA, cachedB]),
      vocab_app_v1_pending: JSON.stringify({ 'w-b': cachedB }),
    },
  });

  try {
    // 同步尚未回來，先由本機快取顯示 w-a 並翻到背面
    assert.equal(app.byId.get('front-word').textContent, 'lantern');
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.ok(app.byId.get('back-example').textContent.includes('Old lantern example'));

    // 放行同步完成
    assert.equal(typeof releaseGet, 'function');
    releaseGet();
    await flush(16);

    // 仍在背面：尚未點開，點開後必須顯示與畫面上舊例句同版本的「舊解釋：燈籠」
    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '舊解釋：燈籠', '停在背面同步後點開不可新解釋配舊例句');
    assert.ok(app.byId.get('back-example').textContent.includes('Old lantern example'));
    assert.equal(app.byId.get('back-similar').textContent, 'old-sim');

    // 翻回正面再翻回背面 -> 一次換成新版（新解釋 + 新例句 + 新相似詞），且維持已點開
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('card-front').classList.contains('hidden'), false);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true, '已點開的翻面換版後仍維持點開');
    assert.equal(app.byId.get('back-meaning').textContent, '新解釋：提燈');
    assert.ok(app.byId.get('back-example').textContent.includes('New lantern example'));
    assert.equal(app.byId.get('back-similar').textContent, 'new-sim');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// F1b: 點開後同步（只改解釋、只改例句、兩者都改）＋無例句新增第一句例句
// ============================================================================

test('PR #28 F1b: 停在背面同步涵蓋只改解釋、只改例句、兩者都改與新增第一句例句，翻回正面後一次換新', async () => {
  let remoteWords = [
    {
      id: 'w-only', word: 'harbor', pos: ['n.'],
      meaning: '解釋 v1', example: 'Example v1 sentence.',
      level: 2, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'w-noex', word: 'zenith', pos: ['n.'],
      meaning: '頂點 v1', example: '',
      level: 3, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];
  let sha = 'sha-v1';
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/contents/words.json') && (!init || init.method !== 'PUT')) {
      return makeGhFileRes(remoteWords, sha);
    }
    if (u.includes('/contents/words.json') && init?.method === 'PUT') {
      const body = JSON.parse(init.body);
      remoteWords = JSON.parse(base64ToUtf8(body.content));
      sha = `sha-put-${Date.now()}`;
      return makeGhJsonRes({ content: { sha } });
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-f1b',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    // 翻到背面並先點開
    app.byId.get('flashcard').click();
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '解釋 v1');
    assert.ok(app.byId.get('back-example').textContent.includes('Example v1'));

    // 1) 只改解釋
    remoteWords = [
      { ...remoteWords[0], meaning: '解釋 v2', updatedAt: '2026-12-24T01:00:00.000Z' },
      remoteWords[1],
    ];
    sha = 'sha-v2';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    assert.equal(app.byId.get('back-meaning').textContent, '解釋 v1', '停在背面不可當場換成新解釋');
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-meaning').textContent, '解釋 v2', '翻回正面再翻面應換成解釋 v2');

    // 2) 只改例句
    remoteWords = [
      { ...remoteWords[0], example: 'Example v3 sentence.', updatedAt: '2026-12-24T02:00:00.000Z' },
      remoteWords[1],
    ];
    sha = 'sha-v3';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    assert.ok(app.byId.get('back-example').textContent.includes('Example v1'), '停在背面不可當場換例句');
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.ok(app.byId.get('back-example').textContent.includes('Example v3'), '翻回正面再翻面應換成例句 v3');

    // 3) 解釋與例句兩者都改
    remoteWords = [
      { ...remoteWords[0], meaning: '解釋 v4', example: 'Example v4 sentence.', updatedAt: '2026-12-24T03:00:00.000Z' },
      remoteWords[1],
    ];
    sha = 'sha-v4';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    assert.equal(app.byId.get('back-meaning').textContent, '解釋 v2');
    assert.ok(app.byId.get('back-example').textContent.includes('Example v3'));
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-meaning').textContent, '解釋 v4');
    assert.ok(app.byId.get('back-example').textContent.includes('Example v4'));

    // 4) 換到下一張 w-noex（原本無例句），停在背面未點開時同步新增第一句例句
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(6);
    assert.equal(app.byId.get('front-word').textContent, 'zenith');
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先想想看，再點這裡看意思');
    assert.equal(app.byId.get('back-example-section').classList.contains('hidden'), true);

    remoteWords = remoteWords.map((w) => (w.id === 'w-noex'
      ? { ...w, meaning: '頂點 v2', example: 'The sun reached its zenith.', updatedAt: '2026-12-24T04:00:00.000Z' }
      : w));
    sha = 'sha-v5';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    // 停在背面時維持原版（無例句、按鈕仍寫「先想想看」）
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先想想看，再點這裡看意思');
    assert.equal(app.byId.get('back-example-section').classList.contains('hidden'), true);

    // 翻回正面再翻回背面 -> 一次換成新版：例句出現、按鈕改為「先看例句猜猜看，再點這裡看意思」，仍維持蓋住
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先看例句猜猜看，再點這裡看意思');
    assert.equal(app.byId.get('back-example-section').classList.contains('hidden'), false);
    assert.ok(app.byId.get('back-example').textContent.includes('The sun reached its zenith.'));
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '頂點 v2');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// F1c: 停在背面同步後：按忘了／記得、開編輯存檔使用最新資料；開回報頁與 seen 為畫面舊版
// ============================================================================

test('PR #28 F1c: 停在背面同步後，回報頁與 seen 用畫面舊版；編輯存檔與記得／忘了使用遠端最新資料不寫回舊版', async () => {
  const initialWords = [
    {
      id: 'w-rep', word: 'meadow', pos: ['n.'],
      meaning: '舊草地解釋', example: 'Old meadow line.',
      note: '舊備註', level: 2, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'w-next', word: 'brook', pos: ['n.'],
      meaning: '小溪', example: 'Clear brook.',
      level: 3, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];
  let remoteWords = JSON.parse(JSON.stringify(initialWords));
  let sha = 'sha-c1';
  const reportPuts = [];
  const wordsPuts = [];

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/contents/words.json') && (!init || init.method !== 'PUT')) {
      return makeGhFileRes(remoteWords, sha);
    }
    if (u.includes('/contents/words.json') && init?.method === 'PUT') {
      const body = JSON.parse(init.body);
      const saved = JSON.parse(base64ToUtf8(body.content));
      wordsPuts.push(saved);
      remoteWords = saved;
      sha = `sha-put-${wordsPuts.length}`;
      return makeGhJsonRes({ content: { sha } });
    }
    if (u.includes('/contents/reports/open/') && init?.method === 'PUT') {
      const body = JSON.parse(init.body);
      reportPuts.push(JSON.parse(base64ToUtf8(body.content)));
      return makeGhJsonRes({ content: { sha: 'sha-r1' } }, 201);
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-f1c',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    // 1. 翻到背面並點開（顯示舊版）
    app.byId.get('flashcard').click();
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '舊草地解釋');

    // 2. 停在背面時遠端改為新版並同步
    remoteWords = [
      {
        ...remoteWords[0],
        meaning: '遠端最新草地解釋',
        example: 'Remote latest meadow line.',
        note: '遠端新備註',
        updatedAt: '2026-12-24T05:00:00.000Z',
      },
      remoteWords[1],
    ];
    sha = 'sha-c2';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    assert.equal(app.byId.get('back-meaning').textContent, '舊草地解釋', '畫面上仍維持舊版');

    // 3. 開回報頁並送出：回報頁內容與 seen 必須是畫面上看到的那個舊版本
    app.byId.get('back-report-btn').click({ detail: 0 });
    const meaningSec = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === 'meaning');
    assert.ok(meaningSec.textContent.includes('舊草地解釋'), '回報頁列出的內容應為畫面看到的版本');
    const exSec = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === 'example');
    assert.ok(exSec.textContent.includes('Old meadow line'), '回報頁例句應為畫面看到的版本');

    app.byId.get('report-kinds-group').querySelectorAll('.report-kind-chip')[0].click({ detail: 0 });
    app.byId.get('report-submit-btn').click({ detail: 0 });
    await flush(16);
    assert.equal(reportPuts.length, 1);
    assert.equal(reportPuts[0].seen.meaning, '舊草地解釋', '回報 seen.meaning 應為畫面看到的舊版');
    assert.equal(reportPuts[0].seen.example, 'Old meadow line.', '回報 seen.example 應為畫面看到的舊版');

    // 4. 再模擬一次停在背面同步到 v3 -> 開編輯存檔，應基於最新遠端資料，絕不寫回舊版
    remoteWords = [
      {
        ...remoteWords[0],
        meaning: '遠端 v3 草地解釋',
        example: 'Remote v3 meadow line.',
        updatedAt: '2026-12-24T06:00:00.000Z',
      },
      remoteWords[1],
    ];
    sha = 'sha-c3';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);

    app.byId.get('back-edit-btn').click({ detail: 0 });
    assert.equal(app.byId.get('word-form-meaning').value, '遠端 v3 草地解釋', '編輯頁應載入遠端最新資料');
    assert.equal(app.byId.get('word-form-example').value, 'Remote v3 meadow line.');
    app.byId.get('word-form-note').value = '本機補充備註';
    app.byId.get('word-form').dispatchEvent({ type: 'submit' });
    await flush(16);

    const savedAfterEdit = remoteWords.find((w) => w.id === 'w-rep');
    assert.equal(savedAfterEdit.meaning, '遠端 v3 草地解釋', '編輯存檔不可把舊解釋寫回遠端');
    assert.equal(savedAfterEdit.note, '本機補充備註');

    // 5. 再模擬一次停在背面同步到 v4 -> 直接按「記得」換下一張，同步後遠端保留 v4 解釋與新等級
    remoteWords = [
      {
        ...remoteWords[0],
        meaning: '遠端 v4 草地解釋',
        example: 'Remote v4 meadow line.',
        updatedAt: '2026-12-24T07:00:00.000Z',
      },
      remoteWords[1],
    ];
    sha = 'sha-c4';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    assert.equal(app.byId.get('back-meaning').textContent, '遠端 v3 草地解釋', '停在背面維持 v3 畫面');

    app.advanceMs(1000);
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(6);
    assert.equal(app.byId.get('front-word').textContent, 'brook', '應前進到下一張卡');

    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(16);
    const savedAfterReview = remoteWords.find((w) => w.id === 'w-rep');
    assert.equal(savedAfterReview.level, 3, '記得應升級');
    assert.equal(savedAfterReview.meaning, '遠端 v4 草地解釋', '複習同步不可把舊畫面解釋寫回遠端');
    assert.equal(savedAfterReview.example, 'Remote v4 meadow line.', '複習同步不可把舊畫面例句寫回遠端');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// F2: 設定頁按「立即同步」不翻回正面、不重新蓋住；清單換成別張卡才從正面開始
// ============================================================================

test('PR #28 F2: 設定頁按「立即同步」同卡維持背面與點開狀態（有更新依 F1）；換成別張卡才從正面開始', async () => {
  let remoteWords = [
    {
      id: 'w-1', word: 'lantern', pos: ['n.'],
      meaning: '燈籠 v1', example: 'Lantern v1.',
      level: 2, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'w-2', word: 'compass', pos: ['n.'],
      meaning: '指南針', example: 'Compass v1.',
      level: 3, due: '2026-12-21', updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];
  let sha = 'sha-f2-1';

  const fetchImpl = async (url) => {
    if (String(url).includes('/contents/words.json')) return makeGhFileRes(remoteWords, sha);
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-f2',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    // 1. 翻到背面 → 點開 → 開設定 → 按「立即同步」（遠端無變更）→ 關設定
    app.byId.get('flashcard').click();
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-meaning').textContent, '燈籠 v1');

    app.byId.get('settings-open-btn').click({ detail: 0 });
    app.byId.get('settings-sync-now-btn').click({ detail: 0 });
    await flush(14);
    app.byId.get('settings-close-btn').click({ detail: 0 });

    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false, '遠端無變更按立即同步不可翻回正面');
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true, '遠端無變更按立即同步不可重新蓋住');
    assert.equal(app.byId.get('back-meaning').textContent, '燈籠 v1');

    // 2. 遠端更新同一張卡內容 → 按設定頁「立即同步」→ 維持背面、點開與原版本（依 F1），翻面後換新
    remoteWords = [
      { ...remoteWords[0], meaning: '燈籠 v2', example: 'Lantern v2.', updatedAt: '2026-12-24T05:00:00.000Z' },
      remoteWords[1],
    ];
    sha = 'sha-f2-2';
    app.byId.get('settings-open-btn').click({ detail: 0 });
    app.byId.get('settings-sync-now-btn').click({ detail: 0 });
    await flush(14);
    app.byId.get('settings-close-btn').click({ detail: 0 });

    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false, '同卡更新按立即同步不可翻回正面');
    assert.equal(app.byId.get('back-meaning').textContent, '燈籠 v1', '停在背面時維持原本畫面版本');
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-meaning').textContent, '燈籠 v2');
    assert.ok(app.byId.get('back-example').textContent.includes('Lantern v2'));

    // 3. 遠端把第一張卡改成不到期（清單換成別張卡 w-2）→ 按設定頁「立即同步」→ 從正面開始並重新蓋住
    remoteWords = [
      { ...remoteWords[0], due: '2027-02-01', updatedAt: '2026-12-24T06:00:00.000Z' },
      remoteWords[1],
    ];
    sha = 'sha-f2-3';
    app.byId.get('settings-open-btn').click({ detail: 0 });
    app.byId.get('settings-sync-now-btn').click({ detail: 0 });
    await flush(14);
    app.byId.get('settings-close-btn').click({ detail: 0 });

    assert.equal(app.byId.get('front-word').textContent, 'compass');
    assert.equal(app.byId.get('card-front').classList.contains('hidden'), false, '換成別張卡應從正面開始');
    assert.equal(app.byId.get('card-back').classList.contains('hidden'), true);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '新卡應重新蓋住');
  } finally {
    app.cleanup();
  }
});
