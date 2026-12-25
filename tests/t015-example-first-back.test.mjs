/**
 * T-015 自動測試：翻到背面先看例句，點了才顯示解釋（涵蓋 AC-01～AC-05、AC-07、AC-08 單元、#15、#16、#18～#21）
 *
 * 所有測試僅使用自編假資料與記憶體模擬 API，絕不連線真實 vocab-data。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { utf8ToBase64 } from '../js/github.js';
import { computeAudioHash } from '../js/audio.js';
import { computeWordSensesSrcHash } from '../js/senses.js';
import { buildReportSections } from '../js/reports.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  initialNowIso = '2026-12-24T10:00:00+08:00',
  onSpeak = null,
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
  make('settings-btn', 'button');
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
  make('settings-demo-btn', 'button');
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
  make('settings-save-token-btn', 'button');
  make('settings-clear-token-btn', 'button');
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
      if (!byId.has(id)) {
        byId.set(id, new FakeElement('div', id));
      }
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

  const preloadedImages = [];
  class FakeImage {
    constructor() {
      this._src = '';
      this._listeners = {};
    }
    addEventListener(type, fn) { this._listeners[type] = fn; }
    set src(val) {
      this._src = val;
      preloadedImages.push(val);
    }
    get src() { return this._src; }
  }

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
      speak(u) { if (onSpeak) onSpeak(u); },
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
  globalThis.Image = FakeImage;
  globalThis.speechSynthesis = windowObj.speechSynthesis;
  globalThis.SpeechSynthesisUtterance = windowObj.SpeechSynthesisUtterance;
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  globalThis.fetch = fetchImpl;

  await import(`../js/app.js?t015=${bootSeq}`);
  await flush(16);

  return {
    byId,
    backScroll,
    document,
    window: windowObj,
    storage,
    preloadedImages,
    advanceMs(ms) { nowMs += ms; },
    setNowIso(iso) { nowMs = Date.parse(iso); },
    cleanup() { globalThis.Date = RealDate; },
  };
}

function buildSensesEntry(word, defs) {
  return {
    src: computeWordSensesSrcHash(word.meaning || '', word.example || ''),
    senses: defs.map((d) => ({
      pos: d.pos || [],
      zh: d.zh,
      ex: (d.lines || []).map((l) => computeAudioHash(l)),
    })),
  };
}

// ============================================================================
// AC-01: 一個意思、三個意思、整理中、沒有例句、有意思沒例句、解釋空白
// ============================================================================

test('T-015 AC-01: 單一意思、三個意思、整理中、沒例句、多義無例句、解釋空白皆先蓋住，點開才顯示', async () => {
  const wSingle = {
    id: 'w-single', word: 'lantern', pos: ['n.'],
    meaning: '燈籠；提燈', example: 'She carried a bright lantern.',
    level: 2, due: '2026-12-20',
  };
  const ex1 = 'The hotel charges a small fee.';
  const ex3 = 'The cavalry charged across the field.';
  const wMulti = {
    id: 'w-multi', word: 'charge', pos: ['v.', 'n.'],
    meaning: '收費\n充電\n衝鋒', example: `${ex1}\n/\n${ex3}`,
    level: 2, due: '2026-12-21',
  };
  const wPending = {
    id: 'w-pending', word: 'bark', pos: ['n.', 'v.'],
    meaning: '樹皮；犬吠；小帆船', example: 'Rough bark covered the tree.\n/\nThe dog began to bark.',
    level: 2, due: '2026-12-22',
  };
  const wNoEx = {
    id: 'w-noex', word: 'zenith', pos: ['n.'],
    meaning: '頂點；全盛期', example: '',
    level: 2, due: '2026-12-23',
  };
  const wEmptyMeaning = {
    id: 'w-empty', word: 'quasar', pos: ['n.'],
    meaning: '   ', example: 'Astronomers observed a distant quasar.',
    level: 2, due: '2026-12-24',
  };
  const words = [wSingle, wMulti, wPending, wNoEx, wEmptyMeaning];
  const sensesData = {
    v: 1,
    items: {
      'w-multi': buildSensesEntry(wMulti, [
        { pos: ['v.'], zh: '收費', lines: [ex1] },
        { pos: ['v.'], zh: '充電', lines: [] }, // 多個意思中沒有例句的那一個
        { pos: ['v.'], zh: '衝鋒', lines: [ex3] },
      ]),
    },
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhFileRes(words, 'sha-ac01');
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: 'sha-s-ac01' }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(sensesData);
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-ac01',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    // 1. 一個意思（有例句）
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先看例句猜猜看，再點這裡看意思');
    assert.equal(app.byId.get('back-meaning').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-meaning').textContent, '');
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-meaning').textContent, '燈籠；提燈');

    // 2. 三個意思（第 1 蓋住；第 2 沒例句也先蓋住且按鈕文字不同；點開只影響目前意思）
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(4);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-label').textContent, '第 1 個意思，共 3 個');
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先看例句猜猜看，再點這裡看意思');
    assert.equal(app.byId.get('back-meaning').textContent, '');

    // 切到第 2 個意思（沒有例句）-> 仍先蓋住，按鈕文字改為「先想想看，再點這裡看意思」
    app.byId.get('back-sense-next-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-sense-label').textContent, '第 2 個意思，共 3 個');
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先想想看，再點這裡看意思');
    assert.equal(app.byId.get('back-meaning').textContent, '');

    // 點開第 2 個意思 -> 只影響第 2 個，切回第 1 個或第 3 個仍蓋住
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '充電');

    const tabs = app.byId.get('back-sense-tabs').querySelectorAll('button');
    tabs[0].click({ detail: 0 });
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '點開第 2 個意思不應打開第 1 個');
    assert.equal(app.byId.get('back-meaning').textContent, '');
    tabs[2].click({ detail: 0 });
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '點開第 2 個意思不應打開第 3 個');
    assert.equal(app.byId.get('back-meaning').textContent, '');

    // 3. 多個意思整理中 -> 先蓋住，點開後顯示全部解釋
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(4);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-senses-pending-hint').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先看例句猜猜看，再點這裡看意思');
    assert.equal(app.byId.get('back-meaning').textContent, '');
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '樹皮；犬吠；小帆船');

    // 4. 沒有例句的單字 -> 「先想想看，再點這裡看意思」
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(4);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-sense-reveal-btn').textContent, '先想想看，再點這裡看意思');
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '頂點；全盛期');

    // 5. 解釋空白的字 -> 先蓋住，點開顯示「（尚未填寫解釋）」
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(4);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-meaning').textContent, '');
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '（尚未填寫解釋）');
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-02: 小圖、相似詞、備註、延伸說明在點開前完全隱藏且不留 DOM；點開任一意思後全出現並留到卡結束
// ============================================================================

test('T-015 AC-02: 小圖、相似詞、備註、延伸說明點開前不留在 DOM，小圖照常預載且預留高度；點開後全部出現並留到換卡', async () => {
  const ex1 = 'The ship entered the calm harbor.';
  const ex2 = 'Never harbor resentment for too long.';
  const word = {
    id: 'w-rich',
    word: 'harbor',
    pos: ['n.', 'v.'],
    meaning: '港口\n心懷',
    example: `${ex1}\n/\n${ex2}`,
    similar: 'port / haven',
    note: '**記憶**：安全停泊的地方',
    detail: '也可當動詞表示懷有情緒。',
    level: 3,
    due: '2026-12-20',
  };
  const sensesData = {
    v: 1,
    items: {
      'w-rich': buildSensesEntry(word, [
        { pos: ['n.'], zh: '港口', lines: [ex1] },
        { pos: ['v.'], zh: '心懷', lines: [ex2] },
      ]),
    },
  };
  const picsData = {
    v: 1,
    items: { 'w-rich': { w: 'harbor', pics: ['sun', 'star'] } },
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhFileRes([word], 'sha-rich');
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: 'sha-s-r' }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(sensesData);
    if (u.endsWith('/contents/pictures')) return makeGhJsonRes([{ name: 'pictures.json', sha: 'sha-p-r' }]);
    if (u.endsWith('/contents/pictures/pictures.json')) return makeGhJsonRes(picsData);
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-ac02',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    app.byId.get('flashcard').click();
    await flush(4);

    // 點開前：植物區預留 has-pics 高度，但 #back-pics 隱藏且無 <img>，且不洩漏 picCount 或檔名
    assert.equal(app.byId.get('back-plant-stage').classList.contains('has-pics'), true, '植物區應預留高度避免點開時跳動');
    assert.equal(app.byId.get('back-plant-stage').dataset.picCount, undefined, '點開前不應寫出 picCount');
    assert.equal(app.byId.get('back-pics').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-pics').querySelectorAll('img').length, 0);
    // 小圖照常預載
    assert.ok(app.preloadedImages.some((src) => src.includes('sun.svg')), '小圖應照常預載');

    // 點開前：相似詞、備註、延伸說明連標題整個區塊隱藏，且內容已清空不留文字
    assert.equal(app.byId.get('back-similar-section').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-similar').textContent, '');
    assert.equal(app.byId.get('back-note-section').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-note').innerHTML, '');
    assert.equal(app.byId.get('back-detail-section').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-detail').innerHTML, '');

    // 點開第 1 個意思後：小圖與 3 個附屬區塊全部出現
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-pics').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-pics').querySelectorAll('img').length, 2);
    assert.equal(app.byId.get('back-similar-section').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-similar').textContent, 'port / haven');
    assert.equal(app.byId.get('back-note-section').classList.contains('hidden'), false);
    assert.ok(app.byId.get('back-note').innerHTML.includes('安全停泊的地方'));
    assert.equal(app.byId.get('back-detail-section').classList.contains('hidden'), false);
    assert.ok(app.byId.get('back-detail').innerHTML.includes('懷有情緒'));

    // 切到尚未點開的第 2 個意思：小圖與附屬區塊留到這張卡結束，第 2 個意思解釋仍蓋住
    app.byId.get('back-sense-next-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-meaning').textContent, '');
    assert.equal(app.byId.get('back-pics').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-pics').querySelectorAll('img').length, 2);
    assert.equal(app.byId.get('back-similar-section').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-note-section').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-detail-section').classList.contains('hidden'), false);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-03: 沒點開時使用發音、查字、存卡、拆句子、文法、整句翻譯皆正常，解釋仍蓋住
// ============================================================================

test('T-015 AC-03: 沒點開時使用發音、查字、存卡、拆句子、文法、整句翻譯都正常，且解釋維持蓋住', async () => {
  const line = 'The traveler carried a lantern.';
  const lineHash = computeAudioHash(line);
  const prefix = lineHash.slice(0, 2);
  const word = {
    id: 'w-tools',
    word: 'lantern',
    pos: ['n.'],
    meaning: '燈籠',
    example: line,
    level: 2,
    due: '2026-12-20',
  };
  const spoken = [];

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhFileRes([word], 'sha-tools');
    if (u.endsWith('/contents/notes')) return makeGhJsonRes([{ name: `${prefix}.json`, sha: 'sha-n1' }]);
    if (u.includes(`/contents/notes/${prefix}.json`)) {
      return makeGhJsonRes({
        version: 1,
        items: {
          [lineHash]: {
            en: line,
            zh: '旅人提著一盞燈籠。',
            phrases: [],
            chunks: [
              { en: 'The traveler', zh: '旅人', type: 'grammar', why: '主詞' },
              { en: 'carried a lantern.', zh: '提著一盞燈籠。', type: 'grammar', why: '動詞與受詞' },
            ],
            grammar: ['carried 為過去式動詞'],
          },
        },
      });
    }
    if (u.includes('/dict/')) {
      return makeGhJsonRes({ traveler: { p: ['n.'], m: '旅人' } });
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-ac03',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
    onSpeak: (u) => spoken.push(u.text),
  });

  try {
    app.byId.get('flashcard').click();
    await flush(6);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);

    // 1. 發音
    app.byId.get('back-speak-word-btn').click({ detail: 0 });
    await flush(4);
    assert.ok(spoken.includes('lantern'), '單字發音應正常');
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);

    // 2. 拆句子、文法、整句翻譯
    const splitBtn = app.byId.get('back-example').querySelector('.example-split-btn');
    const grammarBtn = app.byId.get('back-example').querySelector('.example-grammar-btn');
    const transBtn = app.byId.get('back-example').querySelector('.example-line-translate-btn');
    assert.ok(splitBtn && grammarBtn && transBtn, '例句工具按鈕應照常顯示');
    splitBtn.click({ detail: 0 });
    grammarBtn.click({ detail: 0 });
    transBtn.click({ detail: 0 });
    await flush(4);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '操作拆句/文法/翻譯後解釋仍應蓋住');
    assert.equal(app.byId.get('back-meaning').textContent, '');

    // 切回一般句子以便點字查詢
    splitBtn.click({ detail: 0 });
    await flush(2);

    // 3. 點字查詢與存卡（開 quick-add 再取消回來）
    const wordBtn = app.byId.get('back-example').querySelectorAll('.example-word-btn').find((b) => b.textContent === 'traveler');
    assert.ok(wordBtn);
    wordBtn.click({ detail: 0 });
    await flush(8);
    assert.equal(app.byId.get('word-lookup-panel').classList.contains('hidden'), false, '查詢面板應正常開啟');
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '開著查詢面板時解釋仍蓋住');

    const addBtn = app.byId.get('lookup-panel-body').querySelector('.lookup-add-btn');
    if (addBtn) {
      addBtn.click({ detail: 0 });
      await flush(4);
      assert.equal(app.byId.get('word-form-view').classList.contains('hidden'), false, '存卡表單應正常開啟');
      app.byId.get('word-form-cancel-btn').click({ detail: 0 });
      await flush(4);
      assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '從存卡返回後解釋仍蓋住');
    }
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-04: 沒點開就按忘了／記得、用快捷鍵 -> 照常判定，下一張重新蓋住
// ============================================================================

test('T-015 AC-04: 沒點開直接按忘了／記得與快捷鍵皆可判定，下一張重新蓋住', async () => {
  const words = [
    { id: 'w1', word: 'alpha', pos: ['n.'], meaning: '阿爾法', example: 'Alpha test.', level: 2, due: '2026-12-20' },
    { id: 'w2', word: 'bravo', pos: ['n.'], meaning: '布拉沃', example: 'Bravo team.', level: 3, due: '2026-12-21' },
    { id: 'w3', word: 'charlie', pos: ['n.'], meaning: '查理', example: 'Charlie unit.', level: 4, due: '2026-12-22' },
  ];
  const fetchImpl = async (url) => {
    if (String(url).includes('/contents/words.json')) return makeGhFileRes(words, 'sha-ac04');
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-ac04',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    // 卡片 1：翻到背面，不點開直接按「記得」
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(4);
    assert.equal(app.byId.get('front-word').textContent, 'bravo');

    // 卡片 2：翻到背面確認重新蓋住，不點開用鍵盤「1」（忘了）判定
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    assert.equal(app.byId.get('back-meaning').textContent, '');
    app.document.dispatchEvent({ type: 'keydown', key: '1', target: app.document.body });
    await flush(4);
    assert.equal(app.byId.get('front-word').textContent, 'charlie');

    // 卡片 3：翻到背面確認仍重新蓋住，點開後再按「2」（記得）
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);
    app.document.dispatchEvent({ type: 'keydown', key: '2', target: app.document.body });
    await flush(4);
    assert.equal(app.byId.get('done-view').classList.contains('hidden'), false);
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// AC-05: 第 8～10 點每種離開與返回、同步更新、編輯改解釋（數量變與不變）、換卡／復原／重開
// ============================================================================

test('T-015 AC-05: 第 8～10 點各種離開返回、背景同步、編輯改解釋（數量變與不變）、復原與重開狀態皆符合', async () => {
  const ex1 = 'One example sentence.';
  const ex2 = 'Two example sentences.';
  let remoteWords = [
    {
      id: 'w-one', word: 'pebble', pos: ['n.'],
      meaning: '小卵石', example: ex1,
      similar: 'stone', note: '備註 A', detail: '延伸 A',
      level: 2, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'w-two', word: 'crane', pos: ['n.'],
      meaning: '鶴\n起重機', example: `${ex1}\n/\n${ex2}`,
      level: 2, due: '2026-12-21', updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];
  let wordsSha = 'sha-v1';
  const sensesData = {
    v: 1,
    items: {
      'w-two': buildSensesEntry(remoteWords[1], [
        { pos: ['n.'], zh: '鶴', lines: [ex1] },
        { pos: ['n.'], zh: '起重機', lines: [ex2] },
      ]),
    },
  };

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/contents/words.json') && (!init || init.method !== 'PUT')) {
      return makeGhFileRes(remoteWords, wordsSha);
    }
    if (u.includes('/contents/words.json') && init?.method === 'PUT') {
      const body = JSON.parse(init.body);
      remoteWords = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      wordsSha = `sha-put-${Date.now()}`;
      return makeGhJsonRes({ content: { sha: wordsSha } });
    }
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: 'sha-s-ac05' }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(sensesData);
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-ac05',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    // --- 未點開狀態下的各種離開與返回 ---
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);

    // 翻回正面再翻過來 -> 仍蓋住
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);

    // 切到搜尋頁再回來 -> 仍蓋住
    app.byId.get('nav-search-btn').click({ detail: 0 });
    app.byId.get('nav-today-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);

    // 開回報頁再取消回來 -> 仍蓋住
    app.byId.get('back-report-btn').click({ detail: 0 });
    app.byId.get('report-cancel-btn').click({ detail: 0 });
    app.advanceMs(1000);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false);

    // 開編輯頁改解釋後儲存回來（意思數量維持 1）-> 未點開的仍維持蓋住！
    app.byId.get('back-edit-btn').click({ detail: 0 });
    app.byId.get('word-form-meaning').value = '小圓石（已編輯）';
    app.byId.get('word-form').dispatchEvent({ type: 'submit' });
    await flush(8);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '編輯解釋但數量未變，原本蓋住應維持蓋住');
    assert.equal(app.byId.get('back-meaning').textContent, '');

    // 背景同步帶回新解釋 -> 未點開的不可自己打開！
    remoteWords = remoteWords.map((w) => (w.id === 'w-one'
      ? { ...w, meaning: '遠端新解釋', updatedAt: '2026-12-24T12:00:00.000Z' }
      : w));
    wordsSha = 'sha-v2';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false, '背景同步不應把卡片翻回正面');
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '背景同步不可自己打開解釋');
    assert.equal(app.byId.get('back-meaning').textContent, '');

    // --- 點開狀態下的各種離開與返回 ---
    // PR #28 F1：停在背面時點開仍維持同版本，翻回正面再翻回來才一次換成新版並維持點開
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '小圓石（已編輯）');

    // 翻回正面再翻過來 -> 一次換成新版且維持點開
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-meaning').textContent, '遠端新解釋');

    // 切到搜尋頁再回來 -> 維持點開
    app.byId.get('nav-search-btn').click({ detail: 0 });
    app.byId.get('nav-today-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-meaning').textContent, '遠端新解釋');

    // 開回報頁再取消回來 -> 維持點開
    app.byId.get('back-report-btn').click({ detail: 0 });
    app.byId.get('report-cancel-btn').click({ detail: 0 });
    app.advanceMs(1000);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-meaning').textContent, '遠端新解釋');

    // 開編輯頁改解釋後儲存回來（意思數量維持 1）-> 維持點開並顯示新解釋
    app.byId.get('back-edit-btn').click({ detail: 0 });
    app.byId.get('word-form-meaning').value = '最新編輯解釋';
    app.byId.get('word-form').dispatchEvent({ type: 'submit' });
    await flush(8);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true, '已點開的編輯後數量未變應維持點開');
    assert.equal(app.byId.get('back-meaning').textContent, '最新編輯解釋');

    // 背景同步帶回新解釋 -> 已點開的不可重新蓋住，且停在背面維持同版本，翻面後換新
    remoteWords = remoteWords.map((w) => (w.id === 'w-one'
      ? { ...w, meaning: '遠端再次更新', updatedAt: '2026-12-24T13:00:00.000Z' }
      : w));
    wordsSha = 'sha-v3';
    app.byId.get('sync-status-btn').click({ detail: 0 });
    await flush(12);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true, '背景同步不可重蓋已點開的解釋');
    assert.equal(app.byId.get('back-meaning').textContent, '最新編輯解釋');
    app.byId.get('flashcard').click();
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-meaning').textContent, '遠端再次更新');

    // 換到下一張卡（w-two，2 個意思）-> 重新蓋住；點開第 1 個意思後去編輯改解釋（意思數量 2 -> 1）-> 全部重新蓋住
    app.advanceMs(1000);
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(6);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-label').textContent, '第 1 個意思，共 2 個');
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.byId.get('back-meaning').textContent, '鶴');

    app.byId.get('back-edit-btn').click({ detail: 0 });
    app.byId.get('word-form-meaning').value = '鶴；起重機；新解釋';
    app.byId.get('word-form').dispatchEvent({ type: 'submit' });
    await flush(8);
    assert.equal(app.byId.get('back-sense-nav').classList.contains('hidden'), true);
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '意思數量改變（2->1）應全部重新蓋住');
    assert.equal(app.byId.get('back-meaning').textContent, '');

    // 復原回上一張（w-one）-> 重新蓋住
    app.byId.get('undo-btn').click({ detail: 0 });
    await flush(6);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-word').textContent, 'pebble');
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '復原回上一張應重新蓋住');
    assert.equal(app.byId.get('back-meaning').textContent, '');
  } finally {
    app.cleanup();
  }

  // 重新開 App -> 重新蓋住
  const app2 = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-ac05',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });
  try {
    app2.byId.get('flashcard').click();
    assert.equal(app2.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '重新開 App 應重新蓋住');
  } finally {
    app2.cleanup();
  }
});

// ============================================================================
// AC-07: 回報頁分別檢查全部沒點開、點開一個（部分）、全部點開（第 13 點）
// ============================================================================

test('T-015 AC-07: 回報頁依點開狀態收合／展開解釋、記憶小圖、相似詞、備註與延伸說明', async () => {
  const ex1 = 'First example line.';
  const ex2 = 'Second example line.';
  const word = {
    id: 'w-rep',
    word: 'harbor',
    pos: ['n.', 'v.'],
    meaning: '港口\n心懷',
    example: `${ex1}\n/\n${ex2}`,
    similar: 'port',
    note: '備註文字',
    detail: '延伸文字',
    level: 2,
    due: '2026-12-20',
  };

  // 1) 純函式單元檢查 buildReportSections 三種狀態
  const secNone = buildReportSections(word, {
    pictures: ['sun'],
    hasUnseenSenses: true,
    hasNoRevealedSenses: true,
  });
  for (const field of ['meaning', 'picture', 'similar', 'note', 'detail']) {
    const s = secNone.find((x) => x.field === field);
    assert.ok(s, `應有 ${field} 區塊`);
    assert.equal(s.collapsedByDefault, true, `全部沒點開時 ${field} 應收合`);
    assert.ok(s.collapseHint.includes('先收合避免破題'), `${field} 應有「先收合避免破題」提示`);
  }

  const secPartial = buildReportSections(word, {
    pictures: ['sun'],
    hasUnseenSenses: true,
    hasNoRevealedSenses: false,
  });
  assert.equal(secPartial.find((x) => x.field === 'meaning').collapsedByDefault, true, '只點開部分意思時解釋應收合');
  for (const field of ['picture', 'similar', 'note', 'detail']) {
    assert.equal(secPartial.find((x) => x.field === field).collapsedByDefault, false, `只點開部分意思時 ${field} 應展開`);
  }

  const secAll = buildReportSections(word, {
    pictures: ['sun'],
    hasUnseenSenses: false,
    hasNoRevealedSenses: false,
  });
  for (const field of ['meaning', 'picture', 'similar', 'note', 'detail']) {
    assert.equal(secAll.find((x) => x.field === field).collapsedByDefault, false, `全部點開時 ${field} 應展開`);
  }

  // 2) App 整合檢查：全部沒點開 -> 點開第 1 個（部分）-> 點開第 2 個（全部）
  const sensesData = {
    v: 1,
    items: {
      'w-rep': buildSensesEntry(word, [
        { pos: ['n.'], zh: '港口', lines: [ex1] },
        { pos: ['v.'], zh: '心懷', lines: [ex2] },
      ]),
    },
  };
  const picsData = {
    v: 1,
    items: { 'w-rep': { w: 'harbor', pics: ['sun'] } },
  };
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/words.json')) return makeGhFileRes([word], 'sha-rep');
    if (u.endsWith('/contents/senses')) return makeGhJsonRes([{ name: 'senses.json', sha: 'sha-s-rep' }]);
    if (u.endsWith('/contents/senses/senses.json')) return makeGhJsonRes(sensesData);
    if (u.endsWith('/contents/pictures')) return makeGhJsonRes([{ name: 'pictures.json', sha: 'sha-p-rep' }]);
    if (u.endsWith('/contents/pictures/pictures.json')) return makeGhJsonRes(picsData);
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-ac07',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    const isFieldCollapsed = (field) => {
      const block = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === field);
      assert.ok(block, `回報頁應有 ${field}`);
      const btn = block.querySelector('.report-section-action-btn');
      return btn && btn.textContent === '顯示';
    };

    app.byId.get('flashcard').click();
    // 狀態 1：全部沒點開
    app.byId.get('back-report-btn').click({ detail: 0 });
    for (const f of ['meaning', 'picture', 'similar', 'note', 'detail']) {
      assert.equal(isFieldCollapsed(f), true, `全部沒點開時 ${f} 應收合`);
    }
    // 按「顯示」可展開
    const simBlock = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === 'similar');
    simBlock.querySelector('.report-section-action-btn').click({ detail: 0 });
    assert.equal(isFieldCollapsed('similar'), false, '按顯示後應展開');
    app.byId.get('report-cancel-btn').click({ detail: 0 });

    // 狀態 2：點開第 1 個意思（只點開部分意思）
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    app.byId.get('back-report-btn').click({ detail: 0 });
    assert.equal(isFieldCollapsed('meaning'), true, '只點開部分意思時只有解釋收合');
    for (const f of ['picture', 'similar', 'note', 'detail']) {
      assert.equal(isFieldCollapsed(f), false, `只點開部分意思時 ${f} 應展開`);
    }
    app.byId.get('report-cancel-btn').click({ detail: 0 });

    // 狀態 3：點開第 2 個意思（全部點開）
    app.byId.get('back-sense-next-btn').click({ detail: 0 });
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    app.byId.get('back-report-btn').click({ detail: 0 });
    for (const f of ['meaning', 'picture', 'similar', 'note', 'detail']) {
      assert.equal(isFieldCollapsed(f), false, `全部點開時 ${f} 應展開`);
    }
  } finally {
    app.cleanup();
  }
});

// ============================================================================
// #15, #16, #18, #19, #20, #21：350ms 連按保護、鍵盤焦點、範例模式、完成頁 700ms 保護、SW v13、SPEC
// ============================================================================

test('T-015 #15 & #16: 點開後 350ms 內連按不翻面/查字/編輯/判定（鍵盤除外），鍵盤點開焦點移到解釋文字', async () => {
  const words = [
    { id: 'w1', word: 'lantern', pos: ['n.'], meaning: '燈籠', example: 'Carry a lantern.', level: 2, due: '2026-12-20' },
    { id: 'w2', word: 'pebble', pos: ['n.'], meaning: '卵石', example: 'A smooth pebble.', level: 2, due: '2026-12-21' },
  ];
  const fetchImpl = async (url) => {
    if (String(url).includes('/contents/words.json')) return makeGhFileRes(words, 'sha-guard');
    return makeGhJsonRes({}, 404);
  };
  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-guard',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
  });

  try {
    app.byId.get('flashcard').click();
    // 觸控點開（detail: 1）
    app.byId.get('back-sense-reveal-btn').click({ detail: 1 });
    assert.equal(app.byId.get('back-meaning').textContent, '燈籠');

    // 100ms 後第二下（detail: 1）不可翻面、不可查字、不可開編輯、不可判定
    app.advanceMs(100);
    app.byId.get('flashcard').click({ detail: 1 });
    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false, '350ms 內不可翻面');
    app.byId.get('back-edit-btn').click({ detail: 1 });
    assert.equal(app.byId.get('word-form-view').classList.contains('hidden'), true, '350ms 內不可開編輯');
    app.byId.get('remember-btn').click({ detail: 1 });
    assert.equal(app.byId.get('front-word').textContent, 'lantern', '350ms 內不可判定');

    // 鍵盤操作（detail: 0）在 350ms 內不受影響
    app.byId.get('remember-btn').click({ detail: 0 });
    await flush(4);
    assert.equal(app.byId.get('front-word').textContent, 'pebble', '鍵盤操作在 350ms 內應立即可用');

    // 第 2 張卡：用鍵盤點開解釋 -> 焦點必須移到 #back-meaning，不可掉到 BODY
    app.byId.get('flashcard').click();
    app.byId.get('back-sense-reveal-btn').focus();
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.equal(app.document.activeElement, app.byId.get('back-meaning'), '鍵盤點開後焦點應移到解釋文字');
    assert.notEqual(app.document.activeElement, app.document.body);
  } finally {
    app.cleanup();
  }
});

test('T-015 #19: 從回報頁返回今日完成畫面後 700ms 內忽略完成頁按鈕觸控點擊，鍵盤與 700ms 後正常', async () => {
  let wordsFetchCount = 0;
  let remoteWords = [
    { id: 'w1', word: 'meadow', pos: ['n.'], meaning: '草地', example: 'Green meadow.', level: 2, due: '2026-12-24' },
  ];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/contents/words.json') && (!init || init.method !== 'PUT')) {
      wordsFetchCount += 1;
      return makeGhFileRes(remoteWords, `sha-${wordsFetchCount}`);
    }
    if (u.includes('/contents/reports/open/') && init?.method === 'PUT') {
      return makeGhJsonRes({ content: { sha: 'sha-r1' } }, 201);
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    fetchImpl,
    initialStorage: {
      vocab_app_v1_token: 'tok-done-guard',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
    initialNowIso: '2026-12-24T10:00:00+08:00',
  });

  try {
    app.byId.get('flashcard').click();
    app.byId.get('back-report-btn').click({ detail: 0 });
    assert.equal(app.byId.get('report-view').classList.contains('hidden'), false);

    // 模擬在回報頁途中跨日且遠端已無到期卡片
    remoteWords = [
      { id: 'w1', word: 'meadow', pos: ['n.'], meaning: '草地', example: 'Green meadow.', level: 3, due: '2027-01-10' },
    ];
    app.byId.get('settings-sync-now-btn').click({ detail: 0 });
    await flush(10);

    // 取消回報返回 -> 進入 done-view，啟動 700ms 保護
    const fetchesBeforeReturn = wordsFetchCount;
    app.byId.get('report-cancel-btn').click({ detail: 1 });
    await flush(6);
    assert.equal(app.byId.get('done-view').classList.contains('hidden'), false);

    // 200ms 內觸控點「立即同步並重新檢查」應被忽略
    app.advanceMs(200);
    app.byId.get('done-sync-btn').click({ detail: 1 });
    await flush(6);
    assert.equal(wordsFetchCount, fetchesBeforeReturn, '700ms 內點擊完成頁按鈕不可觸發同步');

    // 超過 700ms 後恢復正常
    app.advanceMs(600);
    app.byId.get('done-sync-btn').click({ detail: 1 });
    await flush(10);
    assert.ok(wordsFetchCount > fetchesBeforeReturn, '超過 700ms 後完成頁按鈕應恢復正常');
  } finally {
    app.cleanup();
  }
});

test('T-015 #18, #20, #21: 範例模式先蓋住點開才顯示、sw.js 版本號（圖快取不變）、docs/SPEC.md 已更新', async () => {
  const sampleJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'samples/words.sample.json'), 'utf8'));
  const fetchImpl = async (url) => {
    if (String(url).includes('words.sample.json')) return makeGhJsonRes(sampleJson);
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({ fetchImpl });
  try {
    app.byId.get('setup-demo-btn').click({ detail: 0 });
    await flush(10);
    app.byId.get('flashcard').click();
    assert.equal(app.byId.get('back-sense-reveal-btn').classList.contains('hidden'), false, '範例模式翻面應先蓋住');
    assert.equal(app.byId.get('back-meaning').textContent, '');
    assert.equal(app.byId.get('back-pics').querySelectorAll('img').length, 0);
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    assert.ok(app.byId.get('back-meaning').textContent.length > 0, '範例模式點開後應顯示解釋');
  } finally {
    app.cleanup();
  }

  const swText = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  assert.ok(Number(swText.match(/const CACHE_NAME = 'vocab-app-shell-v(\d+)';/)[1]) >= 14);
  assert.match(swText, /const PICS_CACHE_NAME = 'vocab-app-pics-v1';/);

  const specText = fs.readFileSync(path.join(repoRoot, 'docs/SPEC.md'), 'utf8');
  assert.ok(specText.includes('點一下翻面先顯示例句'), 'SPEC R-01 應反映先看例句、點了才顯示解釋');
  assert.ok(specText.includes('先看例句猜猜看，再點這裡看意思'), 'SPEC 卡片背面應反映新行為');
});
