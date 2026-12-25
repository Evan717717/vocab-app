/**
 * T-016：「遊戲過關」操作音效
 *
 * 只使用自編假資料與假的聲音 API，不連網。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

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

// ---------- 假的聲音 API：記下算了哪些音、播了哪一段 ----------

const rendered = []; // 每個 OfflineAudioContext 一筆
const played = [];
let rejectPlay = false;

class FakeParam {
  constructor() { this.events = []; }
  setValueAtTime(v, t) { this.events.push(['set', v, t]); }
  exponentialRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); }
}

class FakeOfflineContext {
  constructor(channels, length, sampleRate) {
    this.sampleRate = sampleRate;
    this.length = length;
    this.destination = {};
    this.tones = [];
    this.compressors = 0;
    rendered.push(this);
  }
  createDynamicsCompressor() { this.compressors += 1; return { connect() {} }; }
  createGain() { return { gain: new FakeParam(), connect() {} }; }
  createOscillator() {
    const osc = { type: 'sine', frequency: new FakeParam(), gain: null, startAt: null, stopAt: null };
    osc.connect = (gain) => { osc.gain = gain.gain; };
    osc.start = (t) => { osc.startAt = t; };
    osc.stop = (t) => { osc.stopAt = t; };
    this.tones.push(osc);
    return osc;
  }
  startRendering() {
    const data = new Float32Array(100).fill(0.5);
    queueMicrotask(() => this.oncomplete({ renderedBuffer: { getChannelData: () => data } }));
    return undefined; // 舊版 Safari 的行為
  }
}

// 依算出的順序給網址：0 忘了、1～8 記得各階、9 完成
let urlSeq = 0;
URL.createObjectURL = () => `blob:clip-${urlSeq++}`;

globalThis.Audio = class {
  constructor() { this.src = ''; this.paused = true; }
  play() {
    if (String(this.src).startsWith('blob:clip-')) played.push(Number(this.src.slice('blob:clip-'.length)));
    return rejectPlay ? Promise.reject(new Error('NotAllowedError')) : Promise.resolve();
  }
  pause() {}
  load() {}
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() {}
};

const FORGOT = 0;
const REMEMBER = (streak) => 1 + Math.min(streak, 7);
const COMPLETE = 9;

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

  windowObj.OfflineAudioContext = FakeOfflineContext;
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

  await import(`../js/app.js?t016=${bootSeq}`);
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

// ---------- 測試 ----------

const DAY = 24 * 60 * 60 * 1000; // 範例模式的日期固定至少是 2027-01-10，換日要跳過它

function fakeWords(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `sample-${i}`, word: `fakeword${i}`, pos: ['n.'], meaning: '假資料', example: '',
    similar: '', note: '', detail: '', level: 2, due: '2026-12-20', updatedAt: '2026-12-20T00:00:00.000Z',
  }));
}

async function bootDemo({ count = 30, sound = true } = {}) {
  played.length = 0;
  const words = fakeWords(count);
  const app = await bootApp({
    initialStorage: {
      vocab_app_v1_settings: JSON.stringify({ animations: false, sound }),
      vocab_app_v1_meta: JSON.stringify({ mode: 'demo' }),
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => structuredClone(words) }),
  });
  const press = async (id) => {
    app.advanceMs(1000);
    app.byId.get(id).click();
    await flush(4);
  };
  return {
    ...app,
    press,
    remember: () => press('remember-btn'),
    forgot: () => press('forgot-btn'),
    undo: () => press('undo-btn'),
    key: async (k) => {
      app.advanceMs(1000);
      app.document.dispatchEvent({ type: 'keydown', key: k, target: app.document.body });
      await flush(4);
    },
    take: () => played.splice(0),
  };
}

test('T-016 AC-01: 各音效的頻率、時間、音量與升高階梯', async () => {
  rendered.length = 0;
  urlSeq = 0;
  globalThis.window = { OfflineAudioContext: FakeOfflineContext };
  const sound = await import('../js/sound.js?synth');
  await sound.prepareSounds();
  assert.equal(rendered.length, 11); // T-018 加了第 11 段：拼字點擊聲
  assert.ok(rendered.every((c) => c.compressors === 1 && c.sampleRate === 44100));

  const summary = (ctx) => ctx.tones.map((o) => ({
    f: Math.round(o.frequency.events[0][1] * 100) / 100,
    at: Math.round((o.startAt - 0.01) * 1000) / 1000,
    d: Math.round((o.stopAt - 0.02 - o.startAt) * 1000) / 1000,
    v: Math.round(o.gain.events[1][1] * 1000) / 1000,
    type: o.type,
    slide: o.frequency.events[1]?.[1] ?? null,
  }));
  const coin = (f, at, d, v) => [
    { f, at, d, v: Math.round(v * 350) / 1000, type: 'square', slide: null },
    { f, at, d, v, type: 'triangle', slide: null },
  ];
  const round = (f) => Math.round(f * 100) / 100;

  const [forgot, ...rest] = rendered;
  assert.deepEqual(summary(forgot), [{ f: 300, at: 0, d: 0.2, v: 0.2, type: 'triangle', slide: 150 }]);
  [0, 2, 4, 7, 9, 12, 14, 16].forEach((s, i) => {
    const k = 2 ** (s / 12);
    assert.deepEqual(summary(rest[i]), [
      ...coin(round(987.77 * k), 0, 0.08, 0.14),
      ...coin(round(1318.5 * k), 0.07, 0.35, 0.16),
    ]);
  });
  const starts = [0, 0.09, 0.18, 0.27, 0.42, 0.51];
  assert.deepEqual(summary(rendered[9]), [
    ...[523, 659, 784, 1047, 784, 1047].flatMap((f, i) => coin(f, starts[i], i === 5 ? 0.7 : 0.13, 0.15)),
    ...[131, 196, 262].map((f, i) => ({ f, at: i * 0.25, d: 0.3, v: 0.15, type: 'triangle', slide: null })),
  ]);
  // 8ms 起音
  const attack = forgot.tones[0].gain.events[1][2] - forgot.tones[0].startAt;
  assert.ok(Math.abs(attack - 0.008) < 1e-9);
  urlSeq = 0; // 讓下面 app 的編號從 0 開始
});

test('T-016 AC-02: 連續記得升高、第 8 張起維持；忘了歸零；復原回到判定前次數（按鈕與鍵盤）', async () => {
  const app = await bootDemo();
  try {
    for (let i = 0; i < 10; i += 1) await app.remember();
    assert.deepEqual(app.take(), [0, 1, 2, 3, 4, 5, 6, 7, 7, 7].map(REMEMBER));

    await app.forgot();
    assert.deepEqual(app.take(), [FORGOT]);
    await app.undo(); // 復原「忘了」→ 回到 10
    assert.deepEqual(app.take(), [], '復原本身不出聲');
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(10)]);

    await app.forgot();
    await app.key('ArrowRight');
    await app.key('ArrowRight');
    await app.key('ArrowLeft');
    assert.deepEqual(app.take(), [FORGOT, REMEMBER(0), REMEMBER(1), FORGOT]);
  } finally { app.cleanup(); }
});

test('T-016 AC-02: 復原「記得」回到該張之前的次數', async () => {
  const app = await bootDemo();
  try {
    for (let i = 0; i < 3; i += 1) await app.remember();
    await app.undo();
    await app.undo();
    app.take();
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(1)]);
  } finally { app.cleanup(); }
});

test('T-016 AC-02: 重新開 App、換日、切換模式歸零', async () => {
  const first = await bootDemo();
  try {
    await first.remember();
    await first.remember();
  } finally { first.cleanup(); }

  const app = await bootDemo();
  try {
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(0)], '重新開 App');

    await app.remember();
    app.advanceMs(30 * DAY);
    app.take();
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(0)], '換日');
    await app.undo(); // 復原不把換日前的次數帶回來
    await app.undo();
    app.take();
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(0)], '復原換日前的紀錄');

    await app.remember();
    await app.press('demo-exit-btn'); // 範例 → 正式（沒有權杖，停在設定畫面）
    await app.press('setup-demo-btn'); // 再回範例
    await flush(14);
    app.take();
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(0)], '切換模式');
  } finally { app.cleanup(); }
});

test('T-016 AC-03: 最後一張只播完成音效，之後歸零；復原回到完成前次數', async () => {
  const app = await bootDemo({ count: 3 });
  try {
    await app.remember();
    await app.remember();
    app.take();
    await app.remember();
    assert.deepEqual(app.take(), [COMPLETE]);
    await app.press('done-undo-btn');
    await app.forgot();
    assert.deepEqual(app.take(), [COMPLETE], '最後一張按忘了也只播完成音效');
    await app.press('done-undo-btn');
    await app.press('done-undo-btn');
    app.take();
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(1)]);
  } finally { app.cleanup(); }
});

test('T-016 AC-04: 關閉音效不出聲；play() 被拒不出錯、判定照常', async () => {
  const muted = await bootDemo({ count: 2, sound: false });
  try {
    await muted.remember();
    await muted.remember();
    assert.deepEqual(muted.take(), []);
    assert.equal(muted.byId.get('done-view').classList.contains('hidden'), false);
  } finally { muted.cleanup(); }

  const app = await bootDemo({ count: 3 });
  rejectPlay = true;
  try {
    await app.remember();
    await app.forgot();
    await app.remember();
    assert.deepEqual(app.take(), [REMEMBER(0), FORGOT, COMPLETE]);
    assert.equal(app.byId.get('done-view').classList.contains('hidden'), false);
  } finally { rejectPlay = false; app.cleanup(); }
});

test('T-016 AC-04: 沒有 OfflineAudioContext 或算聲音失敗時安靜略過', async () => {
  played.length = 0;
  globalThis.window = {};
  const unsupported = await import('../js/sound.js?unsupported');
  await unsupported.prepareSounds();
  unsupported.playRememberSound(true, 3);
  unsupported.playForgotSound(true);
  unsupported.playCompleteSound(true);

  globalThis.window = { OfflineAudioContext: class { constructor() { throw new Error('nope'); } } };
  const broken = await import('../js/sound.js?broken');
  await broken.prepareSounds();
  broken.playRememberSound(true);
  assert.deepEqual(played, []);
});
