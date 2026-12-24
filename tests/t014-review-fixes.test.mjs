/**
 * PR #26（T-014）審查修正自動測試：F1～F5 與鍵盤焦點小項目
 *
 * 所有測試皆使用自編假資料與記憶體模擬 API，絕不連線真實 vocab-data。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { PENDING_REPORTS_KEY, createReportPayload } from '../js/reports.js';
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
      detail: ev.detail ?? 1,
      key: ev.key || '',
      touches: ev.touches || [],
      changedTouches: ev.changedTouches || [],
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; },
      stopImmediatePropagation() { this._stopped = true; this._immStopped = true; },
    };
    const pathNodes = [];
    let cur = this;
    while (cur) { pathNodes.push(cur); cur = cur.parentNode; }
    for (let i = pathNodes.length - 1; i >= 0; i -= 1) {
      const fns = pathNodes[i].listeners.get(`${ev.type}:cap`) || [];
      for (const fn of fns) { fn(event); if (event._immStopped) return; }
      if (event._stopped) return;
    }
    for (let i = 0; i < pathNodes.length; i += 1) {
      const fns = pathNodes[i].listeners.get(`${ev.type}:bub`) || [];
      for (const fn of fns) { fn(event); if (event._immStopped) return; }
      if (event._stopped) return;
    }
  }
  click({ detail = 1 } = {}) {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this, detail });
  }
  focus() {
    if (globalThis.document) globalThis.document.activeElement = this;
  }
  matchesSelector(sel) {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  closest(sel) {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
    let cur = this;
    while (cur) {
      if (parts.some((p) => cur.matchesSelector(p))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.matchesSelector(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

let seq = 0;

async function bootApp({
  initialStorage = {},
  fetchImpl,
  onLine = true,
  initialNowIso = null,
} = {}) {
  const RealDate = globalThis.Date;
  let fakeNowMs = initialNowIso ? RealDate.parse(initialNowIso) : null;

  class MockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0 && fakeNowMs !== null) {
        super(fakeNowMs);
      } else {
        super(...args);
      }
    }
    static now() {
      return fakeNowMs !== null ? fakeNowMs : RealDate.now();
    }
  }
  if (fakeNowMs !== null) {
    globalThis.Date = MockDate;
  }

  const byId = new Map();
  const make = (id, tag = 'div', cls = '') => {
    const node = new FakeElement(tag, id);
    if (cls) node.className = cls;
    byId.set(id, node);
    return node;
  };

  const allIds = [
    ['app', 'div'], ['demo-banner', 'div', 'hidden'], ['demo-exit-btn', 'button'],
    ['remaining-badge', 'span'], ['streak-badge', 'span', 'hidden'],
    ['sync-status-btn', 'button'], ['sync-status-text', 'span'],
    ['settings-open-btn', 'button'], ['progress-track', 'div'], ['progress-fill', 'div'],
    ['progress-segments', 'div', 'hidden'], ['toast', 'div', 'hidden'],
    ['setup-view', 'section', 'hidden'], ['setup-form', 'form'], ['setup-token-input', 'input'],
    ['setup-toggle-token', 'button'], ['setup-error', 'p', 'hidden'], ['setup-submit-btn', 'button'],
    ['setup-demo-btn', 'button'], ['loading-view', 'section', 'hidden'], ['loading-text', 'p'],
    ['review-view', 'section', 'hidden'], ['flashcard', 'article'],
    ['card-front', 'div'], ['card-back', 'div', 'hidden'],
    ['front-sky', 'div'], ['front-plant', 'div'], ['back-plant-stage', 'div'],
    ['back-sky', 'div'], ['back-plant', 'div'], ['back-pics', 'div', 'hidden'],
    ['front-level', 'span'], ['front-due', 'span'], ['front-word', 'h1'],
    ['front-sense-count', 'div', 'hidden'], ['front-pos', 'div'], ['front-speak-btn', 'button'],
    ['back-word', 'h2'], ['back-pos', 'div'], ['back-level', 'span'],
    ['back-report-btn', 'button'], ['back-edit-btn', 'button'], ['back-speak-word-btn', 'button'],
    ['back-reported-badge', 'div', 'hidden'],
    ['back-sense-nav', 'div', 'hidden'], ['back-sense-label', 'div'], ['back-sense-tabs', 'div'],
    ['back-sense-pos', 'div', 'hidden'], ['back-senses-pending-hint', 'div', 'hidden'],
    ['back-sense-reveal-btn', 'button', 'hidden'], ['back-meaning', 'p'],
    ['back-example-section', 'div', 'hidden'], ['back-example-header', 'div'],
    ['back-example', 'div'], ['back-example-translation', 'div', 'hidden'],
    ['back-translate-example-btn', 'button', 'hidden'],
    ['back-sense-next-wrap', 'div', 'hidden'], ['back-sense-next-btn', 'button'],
    ['back-similar-section', 'div', 'hidden'], ['back-similar', 'p'],
    ['back-note-section', 'div', 'hidden'], ['back-note', 'div'],
    ['back-detail-section', 'div', 'hidden'], ['back-detail', 'div'],
    ['word-lookup-panel', 'div', 'hidden'], ['lookup-panel-title', 'div'],
    ['lookup-select-phrase-btn', 'button', 'hidden'], ['lookup-close-btn', 'button'],
    ['lookup-panel-body', 'div'], ['undo-btn', 'button', 'hidden'], ['undo-label', 'span'],
    ['forgot-btn', 'button'], ['forgot-hint', 'span'], ['remember-btn', 'button'], ['remember-hint', 'span'],
    ['done-view', 'section', 'hidden'], ['done-garden', 'div'], ['done-title', 'h1'],
    ['done-summary', 'p'], ['done-streak', 'p', 'hidden'], ['done-undo-btn', 'button', 'hidden'],
    ['done-sync-btn', 'button'],
    ['search-view', 'section', 'hidden'], ['search-input', 'input'], ['search-status', 'p', 'hidden'],
    ['search-results-scroll', 'div'], ['search-intro', 'div'], ['search-total-count', 'p'],
    ['search-results-list', 'div'], ['search-empty-state', 'div', 'hidden'],
    ['search-empty-text', 'p'], ['search-add-word-btn', 'button'], ['search-load-more-btn', 'button', 'hidden'],
    ['word-form-view', 'section', 'hidden'], ['word-form-title', 'h1'], ['word-form-subtitle', 'span'],
    ['word-form', 'form'], ['word-form-word', 'input'], ['word-form-autofill-btn', 'button'],
    ['word-form-autofill-status', 'p', 'hidden'], ['word-form-error', 'div', 'hidden'],
    ['word-form-more-toggle', 'button'], ['word-form-more-toggle-text', 'span'],
    ['word-form-more-fields', 'div', 'hidden'], ['word-form-pos-autofill-badge', 'span', 'hidden'],
    ['word-form-meaning-autofill-badge', 'span', 'hidden'], ['word-form-example-autofill-badge', 'span', 'hidden'],
    ['word-form-similar-autofill-badge', 'span', 'hidden'], ['word-form-example-picker', 'div', 'hidden'],
    ['word-form-example-list', 'div'], ['word-form-pos-group', 'div'], ['word-form-meaning', 'textarea'],
    ['word-form-example', 'textarea'], ['word-form-similar', 'textarea'], ['word-form-note', 'textarea'],
    ['word-form-detail-group', 'div', 'hidden'], ['word-form-detail', 'textarea'],
    ['word-form-discard-banner', 'div', 'hidden'], ['word-form-discard-stay-btn', 'button'],
    ['word-form-discard-confirm-btn', 'button'], ['word-form-cancel-btn', 'button', 'hidden'],
    ['word-form-save-btn', 'button'], ['word-form-reset-section', 'div', 'hidden'],
    ['word-form-reset-btn', 'button'], ['word-form-reset-banner', 'div', 'hidden'],
    ['word-form-reset-text', 'p'], ['word-form-reset-cancel-btn', 'button'],
    ['word-form-reset-confirm-btn', 'button'],
    ['report-view', 'section', 'hidden'], ['report-title', 'h1'], ['report-cancel-btn', 'button'],
    ['report-discard-banner', 'div', 'hidden'], ['report-discard-stay-btn', 'button'],
    ['report-discard-confirm-btn', 'button'], ['report-scroll', 'div'], ['report-sections', 'div'],
    ['report-kinds-group', 'div'], ['report-comment', 'textarea'], ['report-comment-count', 'span'],
    ['report-submit-btn', 'button'],
    ['bottom-nav', 'nav', 'hidden'], ['nav-today-btn', 'button'], ['nav-search-btn', 'button'], ['nav-add-btn', 'button'],
    ['settings-modal', 'div', 'hidden'], ['settings-close-btn', 'button'],
    ['settings-mode-label', 'div'], ['settings-pending-label', 'div'], ['settings-last-sync-label', 'div'],
    ['settings-token-input', 'input'], ['settings-toggle-token', 'button'],
    ['settings-save-token-btn', 'button'], ['settings-sync-now-btn', 'button'],
    ['settings-demo-btn', 'button'], ['settings-clear-token-btn', 'button'],
    ['settings-demo-confirm-banner', 'div', 'hidden'], ['settings-demo-cancel-btn', 'button'],
    ['settings-demo-confirm-btn', 'button'], ['setting-accent', 'select'], ['setting-rate', 'select'],
    ['setting-sound', 'input'], ['setting-animations', 'input'],
    ['settings-reset-intervals-btn', 'button'], ['intervals-grid', 'div'],
  ];
  for (const [id, tag, cls] of allIds) make(id, tag, cls || '');

  const backScroll = new FakeElement('div');
  backScroll.className = 'back-scroll';
  backScroll.appendChild(byId.get('back-reported-badge'));
  backScroll.appendChild(byId.get('back-sense-nav'));
  backScroll.appendChild(byId.get('back-example'));
  byId.get('card-back').appendChild(byId.get('back-plant-stage'));
  byId.get('card-back').appendChild(byId.get('back-report-btn'));
  byId.get('card-back').appendChild(byId.get('back-edit-btn'));
  byId.get('card-back').appendChild(backScroll);
  byId.get('flashcard').appendChild(byId.get('card-front'));
  byId.get('flashcard').appendChild(byId.get('card-back'));
  byId.get('review-view').appendChild(byId.get('flashcard'));
  byId.get('review-view').appendChild(byId.get('remember-btn'));
  byId.get('review-view').appendChild(byId.get('forgot-btn'));
  byId.get('report-view').appendChild(byId.get('report-cancel-btn'));
  byId.get('report-view').appendChild(byId.get('report-discard-banner'));
  byId.get('report-view').appendChild(byId.get('report-sections'));
  byId.get('report-view').appendChild(byId.get('report-comment'));
  byId.get('report-view').appendChild(byId.get('report-submit-btn'));

  const docListeners = new Map();
  const winListeners = new Map();
  const bodyEl = new FakeElement('body');
  const localStorage = createMemoryStorage(initialStorage);
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchImpl;
  globalThis.document = {
    body: bodyEl,
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    activeElement: bodyEl,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    _emit: (type, ev = {}) => {
      for (const fn of docListeners.get(type) || []) fn(ev);
    },
  };
  globalThis.window = {
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    _emit: (type, ev = {}) => {
      for (const fn of winListeners.get(type) || []) fn(ev);
    },
    getSelection: () => ({ toString: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };
  let onlineFlag = onLine;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return onlineFlag; } },
  });
  globalThis.location = { protocol: 'https:', origin: 'https://example.test', pathname: '/vocab-app/' };
  globalThis.indexedDB = undefined;

  seq += 1;
  await import(`../js/app.js?t014fix=${seq}`);
  await flush(12);

  return {
    byId,
    localStorage,
    setNow(iso) {
      fakeNowMs = RealDate.parse(iso);
      globalThis.Date = MockDate;
    },
    advanceMs(ms) {
      if (fakeNowMs === null) fakeNowMs = RealDate.now();
      fakeNowMs += ms;
      globalThis.Date = MockDate;
    },
    restoreDate() {
      globalThis.Date = RealDate;
    },
    setOnline(val) {
      onlineFlag = Boolean(val);
      if (onlineFlag) globalThis.window._emit('online');
    },
  };
}

// ============================================================================
// F1：填到一半的回報不可被「設定→立即同步」、跨日回前景或「儲存權杖並同步」清掉
// ============================================================================

test('PR #26 F1: 設定立即同步、跨日回前景與儲存權杖並同步時不可清掉正在填的回報；跨日後卡片不在清單仍可送出並回到今日', async () => {
  let remoteWords = [
    {
      id: 'w-f1',
      word: 'clover',
      pos: ['n.'],
      meaning: '三葉草；幸運草',
      example: 'Clover grows in the field.',
      similar: '',
      note: '',
      detail: '',
      level: 3,
      due: '2026-12-24',
      lastReviewed: null,
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];
  const reportPuts = [];

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (url.endsWith('/contents/words.json') && method === 'GET') {
      return makeGhFileRes(remoteWords, 'sha-f1');
    }
    if (url.includes('/contents/reports/open/') && method === 'PUT') {
      reportPuts.push(url);
      return makeGhJsonRes({ content: { sha: 'sha-r1' } }, 201);
    }
    if (url.endsWith('/contents/reports/open') && method === 'GET') {
      return makeGhJsonRes([], 200);
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    initialStorage: {
      vocab_app_v1_token: 'tok-f1',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
    fetchImpl,
    initialNowIso: '2026-12-24T10:00:00+08:00',
  });

  try {
    app.byId.get('flashcard').click();
    app.byId.get('back-sense-reveal-btn').click({ detail: 0 });
    app.byId.get('back-report-btn').click();
    assert.equal(app.byId.get('report-view').classList.contains('hidden'), false);

    // 圈字、選原因、打字
    const meaningBlock = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === 'meaning');
    meaningBlock.querySelectorAll('.report-seg-btn')[0].click();
    app.byId.get('report-kinds-group').querySelectorAll('.report-kind-chip')[0].click();
    const commentEl = app.byId.get('report-comment');
    commentEl.value = '正在填寫的回報內容';
    commentEl.dispatchEvent({ type: 'input', target: commentEl });

    // 重現 A：設定 → 立即同步
    app.byId.get('settings-sync-now-btn').click();
    await flush(12);
    assert.equal(app.byId.get('report-view').classList.contains('hidden'), false, '設定立即同步不可跳離回報頁');
    assert.equal(commentEl.value, '正在填寫的回報內容', '設定立即同步不可清掉文字');

    // 儲存權杖並同步
    app.byId.get('settings-token-input').value = 'tok-f1-new';
    app.byId.get('settings-save-token-btn').click();
    await flush(12);
    assert.equal(app.byId.get('report-view').classList.contains('hidden'), false, '儲存權杖並同步不可跳離回報頁');
    assert.equal(commentEl.value, '正在填寫的回報內容');

    // 重現 B：切到背景 → 隔天切回（且遠端那張卡隔天已不到期）
    remoteWords = [{ ...remoteWords[0], due: '2027-01-15', updatedAt: '2026-12-25T01:00:00.000Z' }];
    globalThis.document.visibilityState = 'hidden';
    globalThis.document._emit('visibilitychange');
    app.setNow('2026-12-25T09:00:00+08:00');
    globalThis.document.visibilityState = 'visible';
    globalThis.document._emit('visibilitychange');
    await flush(15);

    assert.equal(app.byId.get('report-view').classList.contains('hidden'), false, '跨日回前景不可跳離回報頁');
    assert.equal(commentEl.value, '正在填寫的回報內容');

    // 送出後照常成功並正常回到今日畫面（done-view，因已無到期卡）
    app.byId.get('report-submit-btn').click();
    await flush(15);
    assert.equal(reportPuts.length, 1, '跨日後送出回報須正常 PUT');
    assert.equal(app.byId.get('done-view').classList.contains('hidden'), false, '卡片已不在清單時應正常回到今日完成畫面');
  } finally {
    app.restoreDate();
  }
});

// ============================================================================
// F2：按復原（以及復原後再複習）後同步，遠端改過的解釋與例句不可被蓋回舊的
// ============================================================================

test('PR #26 F2: 遠端改內容（updatedAt 較新/較舊/相同）→ 複習 → 復原（與復原後再複習）→ 同步，兩者都保留', async () => {
  const cases = [
    { label: '遠端較新', remoteUpdatedAt: '2026-12-24T12:00:00.000Z' },
    { label: '遠端較舊', remoteUpdatedAt: '2026-12-22T00:00:00.000Z' },
    { label: '遠端與基準相同', remoteUpdatedAt: '2026-12-20T00:00:00.000Z' },
  ];

  for (const { label, remoteUpdatedAt } of cases) {
    for (const reReview of [false, true]) {
      const baseWord = {
        id: 'w-f2',
        word: 'breeze',
        pos: ['n.'],
        meaning: '舊解釋',
        example: 'Old breeze example.',
        similar: '',
        note: '',
        detail: '',
        level: 3,
        due: '2026-12-24',
        lastReviewed: '2026-12-20',
        updatedAt: '2026-12-20T00:00:00.000Z',
      };
      let remoteWords = [JSON.parse(JSON.stringify(baseWord))];

      const fetchImpl = async (url, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        if (url.endsWith('/contents/words.json') && method === 'GET') {
          return makeGhFileRes(remoteWords, 'sha-1');
        }
        if (url.endsWith('/contents/words.json') && method === 'PUT') {
          const body = JSON.parse(init.body);
          remoteWords = JSON.parse(base64ToUtf8(body.content));
          return makeGhJsonRes({ content: { sha: 'sha-2' } }, 200);
        }
        return makeGhJsonRes({}, 404);
      };

      const app = await bootApp({
        initialStorage: {
          vocab_app_v1_token: 'tok-f2',
          vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
          vocab_app_v1_settings: JSON.stringify({ animations: false }),
        },
        fetchImpl,
        initialNowIso: '2026-12-24T10:00:00.000Z',
      });

      try {
        // 遠端改了解釋和例句
        remoteWords = [{
          ...baseWord,
          meaning: '新解釋（凌晨修正）',
          example: 'A cool breeze blew across the lake.',
          updatedAt: remoteUpdatedAt,
        }];

        // 本機先離線避免 1 張完成直接自動同步，複習 → 復原（或再複習一次）→ 上線同步
        app.setOnline(false);
        app.setNow('2026-12-24T10:05:00.000Z');
        app.byId.get('remember-btn').click();
        await flush(5);
        app.setNow('2026-12-24T10:06:00.000Z');
        app.byId.get('done-undo-btn').click();
        await flush(5);
        if (reReview) {
          app.setNow('2026-12-24T10:07:00.000Z');
          app.byId.get('forgot-btn').click();
          await flush(5);
        }

        app.setOnline(true);
        app.byId.get('sync-status-btn').click();
        await flush(15);

        const finalWord = remoteWords[0];
        assert.equal(finalWord.meaning, '新解釋（凌晨修正）', `${label} reReview=${reReview} 不可蓋掉遠端新解釋`);
        assert.equal(finalWord.example, 'A cool breeze blew across the lake.', `${label} reReview=${reReview} 不可蓋掉遠端新例句`);
        assert.equal(finalWord.level, reReview ? 2 : 3, `${label} reReview=${reReview} 複習等級須正確`);
      } finally {
        app.restoreDate();
      }
    }
  }
});

// ============================================================================
// F3：合併後仍可復原（保留遠端新內容），同步傳送中按復原亦成立；真他機再改仍受保護
// ============================================================================

test('PR #26 F3: 合併後按復原與同步傳送中按復原皆成功並保留遠端新內容；他機再改仍維持保護', async () => {
  // 子情境 A：遠端改內容 → 複習 → 同步（合併成功）→ 復原 → 同步
  for (const remoteUpdatedAt of ['2026-12-24T12:00:00.000Z', '2026-12-22T00:00:00.000Z', '2026-12-20T00:00:00.000Z']) {
    const baseWord = {
      id: 'w-f3a',
      word: 'harbor',
      pos: ['n.'],
      meaning: '舊解釋',
      example: 'Old harbor.',
      similar: '',
      note: '',
      detail: '',
      level: 3,
      due: '2026-12-24',
      lastReviewed: '2026-12-20',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    let remoteWords = [JSON.parse(JSON.stringify(baseWord))];

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (url.endsWith('/contents/words.json') && method === 'GET') {
        return makeGhFileRes(remoteWords, 'sha-1');
      }
      if (url.endsWith('/contents/words.json') && method === 'PUT') {
        remoteWords = JSON.parse(base64ToUtf8(JSON.parse(init.body).content));
        return makeGhJsonRes({ content: { sha: 'sha-2' } }, 200);
      }
      return makeGhJsonRes({}, 404);
    };

    const app = await bootApp({
      initialStorage: {
        vocab_app_v1_token: 'tok-f3',
        vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
        vocab_app_v1_settings: JSON.stringify({ animations: false }),
      },
      fetchImpl,
      initialNowIso: '2026-12-24T10:00:00.000Z',
    });

    try {
      remoteWords = [{
        ...baseWord,
        meaning: '新解釋',
        example: 'Boats rest in the harbor.',
        updatedAt: remoteUpdatedAt,
      }];

      // 複習 → 自動同步並合併
      app.setNow('2026-12-24T10:05:00.000Z');
      app.byId.get('remember-btn').click();
      await flush(15);
      assert.equal(remoteWords[0].level, 4);
      assert.equal(remoteWords[0].meaning, '新解釋');

      // 合併後按復原 -> 必須成功，不可誤報「已被其他裝置更新」
      app.setNow('2026-12-24T10:06:00.000Z');
      app.byId.get('done-undo-btn').click();
      await flush(5);
      assert.doesNotMatch(app.byId.get('toast').textContent, /已被其他裝置更新/, `remoteUpdatedAt=${remoteUpdatedAt} 合併後應可復原`);
      assert.equal(app.byId.get('review-view').classList.contains('hidden'), false);

      // 同步寫回復原結果，遠端新解釋與新例句保留
      app.byId.get('sync-status-btn').click();
      await flush(15);
      assert.equal(remoteWords[0].level, 3);
      assert.equal(remoteWords[0].meaning, '新解釋');
      assert.equal(remoteWords[0].example, 'Boats rest in the harbor.');
    } finally {
      app.restoreDate();
    }
  }

  // 子情境 B：遠端改內容 → 複習 → 同步傳送中按復原 → 兩次同步完成後等級還原且保留遠端新內容
  const baseB = {
    id: 'w-f3b',
    word: 'lantern',
    pos: ['n.'],
    meaning: '舊燈籠',
    example: 'Old lantern.',
    similar: '',
    note: '',
    detail: '',
    level: 3,
    due: '2026-12-24',
    lastReviewed: '2026-12-20',
    updatedAt: '2026-12-20T00:00:00.000Z',
  };
  let remoteB = [JSON.parse(JSON.stringify(baseB))];
  let releaseFirstPut = null;
  let putCountB = 0;

  const fetchB = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (url.endsWith('/contents/words.json') && method === 'GET') {
      return makeGhFileRes(remoteB, `sha-${putCountB + 1}`);
    }
    if (url.endsWith('/contents/words.json') && method === 'PUT') {
      putCountB += 1;
      const written = JSON.parse(base64ToUtf8(JSON.parse(init.body).content));
      if (putCountB === 1) {
        await new Promise((r) => { releaseFirstPut = r; });
      }
      remoteB = written;
      return makeGhJsonRes({ content: { sha: `sha-after-${putCountB}` } }, 200);
    }
    return makeGhJsonRes({}, 404);
  };

  const appB = await bootApp({
    initialStorage: {
      vocab_app_v1_token: 'tok-f3b',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
      vocab_app_v1_settings: JSON.stringify({ animations: false }),
    },
    fetchImpl: fetchB,
    initialNowIso: '2026-12-24T10:00:00.000Z',
  });

  try {
    remoteB = [{ ...baseB, meaning: '新燈籠', example: 'Bright lantern.', updatedAt: '2026-12-24T12:00:00.000Z' }];
    appB.setNow('2026-12-24T10:05:00.000Z');
    appB.byId.get('remember-btn').click(); // 觸發第一次自動同步（停在 PUT #1）
    await flush(10);
    assert.ok(releaseFirstPut, '第一次同步 PUT 應正在進行中');

    // 同步傳送中按復原
    appB.setNow('2026-12-24T10:06:00.000Z');
    appB.byId.get('done-undo-btn').click();
    await flush(5);

    // 放行第一次 PUT，接著再同步一次送出復原
    releaseFirstPut();
    await flush(15);
    appB.byId.get('sync-status-btn').click();
    await flush(15);

    assert.equal(remoteB[0].level, 3, '同步傳送中按復原後，最終等級應還原為 3');
    assert.equal(remoteB[0].meaning, '新燈籠', '同步傳送中按復原不可蓋掉遠端新解釋');
    assert.equal(remoteB[0].example, 'Bright lantern.');
    assert.doesNotMatch(appB.byId.get('toast').textContent, /已被其他裝置更新/);
  } finally {
    appB.restoreDate();
  }
});

// ============================================================================
// F4：權杖過期（403）後更換或清除權杖，未送出的回報必須保留並以新權杖補送
// ============================================================================

test('PR #26 F4: 403 留存的未送出回報在更換與清除權杖時保留，新權杖驗證後補送且不顯示已放棄', async () => {
  const word = {
    id: 'w-f4',
    word: 'pebble',
    pos: ['n.'],
    meaning: '鵝卵石',
    example: '',
    similar: '',
    note: '',
    detail: '',
    level: 2,
    due: '2026-12-24',
    lastReviewed: null,
    updatedAt: '2026-12-20T00:00:00.000Z',
  };
  const reportPuts = [];

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const auth = init.headers?.Authorization || '';
    if (url.endsWith('/contents/words.json') && method === 'GET') {
      return makeGhFileRes([word], 'sha-1');
    }
    if (url.includes('/contents/reports/open/') && method === 'PUT') {
      if (auth === 'Bearer tok-old') {
        return makeGhJsonRes({ message: 'Forbidden' }, 403);
      }
      reportPuts.push({ auth, url });
      return makeGhJsonRes({ content: { sha: 'sha-r' } }, 201);
    }
    if (url.endsWith('/contents/reports/open') && method === 'GET') {
      return makeGhJsonRes([], 200);
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    initialStorage: {
      vocab_app_v1_token: 'tok-old',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
    fetchImpl,
  });

  // 舊權杖送出回報 -> PUT 回 403 -> 留在本機
  app.byId.get('flashcard').click();
  app.byId.get('back-report-btn').click();
  app.byId.get('report-kinds-group').querySelectorAll('.report-kind-chip')[0].click();
  app.byId.get('report-submit-btn').click();
  await flush(15);
  assert.equal(JSON.parse(app.localStorage.getItem(PENDING_REPORTS_KEY) || '[]').length, 1);

  // 清除權杖 -> 仍保留未送出回報，且提示不說「已放棄」
  app.byId.get('settings-clear-token-btn').click();
  await flush(5);
  assert.equal(JSON.parse(app.localStorage.getItem(PENDING_REPORTS_KEY) || '[]').length, 1, '清除權杖不可丟掉未送出回報');
  assert.doesNotMatch(app.byId.get('toast').textContent, /已放棄/);

  // 存入新權杖 -> 驗證成功後自動補送，且不顯示「已放棄」
  app.byId.get('settings-token-input').value = 'tok-new';
  app.byId.get('settings-save-token-btn').click();
  await flush(18);
  assert.equal(reportPuts.length, 1, '更換新權杖後應補送保留的回報');
  assert.equal(reportPuts[0].auth, 'Bearer tok-new');
  assert.equal(JSON.parse(app.localStorage.getItem(PENDING_REPORTS_KEY) || '[]').length, 0);
  assert.doesNotMatch(app.byId.get('toast').textContent, /已放棄/);
});

// ============================================================================
// F5：從回報頁返回後 700ms 內忽略觸控（翻面／判定／回報／編輯），鍵盤操作不受影響
// ============================================================================

test('PR #26 F5: 從回報頁返回卡片後 700ms 內忽略觸控點擊，700ms 後恢復，且鍵盤操作立即可用', async () => {
  const words = [
    {
      id: 'w-f5-1', word: 'acorn', pos: ['n.'], meaning: '橡實', example: 'An acorn fell.',
      similar: '', note: '', detail: '', level: 2, due: '2026-12-24', lastReviewed: null, updatedAt: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'w-f5-2', word: 'birch', pos: ['n.'], meaning: '樺樹', example: '',
      similar: '', note: '', detail: '', level: 3, due: '2026-12-24', lastReviewed: null, updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];

  const app = await bootApp({
    initialStorage: {
      vocab_app_v1_token: 'tok-f5',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
      vocab_app_v1_settings: JSON.stringify({ animations: false }),
    },
    fetchImpl: async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (url.endsWith('/contents/words.json') && method === 'GET') return makeGhFileRes(words, 'sha-1');
      if (url.includes('/contents/reports/open/') && method === 'PUT') return makeGhJsonRes({}, 201);
      if (url.endsWith('/contents/reports/open') && method === 'GET') return makeGhJsonRes([], 200);
      return makeGhJsonRes({}, 404);
    },
    initialNowIso: '2026-12-24T10:00:00.000Z',
  });

  try {
    app.byId.get('flashcard').click();
    app.byId.get('back-report-btn').click();
    app.byId.get('report-kinds-group').querySelectorAll('.report-kind-chip')[0].click();
    app.byId.get('report-submit-btn').click();
    await flush(5);

    // 經過 500ms（>400ms 但 <700ms）：觸控點「記得」、翻面、編輯、回報都必須被忽略
    app.advanceMs(500);
    app.byId.get('remember-btn').click({ detail: 1 });
    assert.equal(app.byId.get('back-word').textContent, 'acorn', '500ms 內觸控點記得不可生效');
    app.byId.get('flashcard').click({ detail: 1 });
    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false, '500ms 內觸控不可翻回正面');
    app.byId.get('back-edit-btn').click({ detail: 1 });
    assert.equal(app.byId.get('word-form-view').classList.contains('hidden'), true, '500ms 內觸控不可開啟編輯');

    // 鍵盤操作（detail === 0）立即可用：例如用鍵盤按「回報」再按「取消」
    app.byId.get('back-report-btn').click({ detail: 0 });
    assert.equal(app.byId.get('report-view').classList.contains('hidden'), false, '鍵盤操作不受 700ms 限制');
    app.byId.get('report-cancel-btn').click({ detail: 1 });

    // 取消返回後 100ms 內觸控不可翻回正面
    app.advanceMs(100);
    app.byId.get('flashcard').click({ detail: 1 });
    assert.equal(app.byId.get('card-back').classList.contains('hidden'), false, '取消返回 100ms 內觸控不可翻回正面');

    // 超過 700ms 後恢復正常
    app.advanceMs(650);
    app.byId.get('remember-btn').click({ detail: 1 });
    assert.equal(app.byId.get('front-word').textContent, 'birch', '超過 700ms 後觸控恢復正常');
  } finally {
    app.restoreDate();
  }
});

// ============================================================================
// 一起修的小項目：鍵盤按「顯示」焦點移到「整段」，按「繼續填寫」焦點回到原處或「取消」
// ============================================================================

test('PR #26 小項目: 鍵盤按「顯示」焦點移到該區塊「整段」；按「繼續填寫」焦點不掉到 BODY', async () => {
  const word = {
    id: 'w-focus',
    word: 'willow',
    pos: ['n.'],
    meaning: '柳樹',
    example: 'A willow stands by the pond.',
    similar: '',
    note: '',
    detail: '',
    level: 2,
    due: '2026-12-24',
    lastReviewed: null,
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const app = await bootApp({
    initialStorage: {
      vocab_app_v1_token: 'tok-focus',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
      vocab_app_v1_example_translations: JSON.stringify([['A willow stands by the pond.', '一棵柳樹立在池塘邊。']]),
    },
    fetchImpl: async (url) => {
      if (url.endsWith('/contents/words.json')) return makeGhFileRes([word], 'sha-1');
      return makeGhJsonRes({}, 404);
    },
  });

  app.byId.get('flashcard').click();
  app.byId.get('back-report-btn').click();

  // 找到預設收合的 notes 區塊的「顯示」按鈕並點擊
  const notesBlock = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === 'notes');
  assert.ok(notesBlock, '應有預設收合的翻譯區塊');
  const showBtn = notesBlock.querySelector('.report-section-action-btn');
  assert.equal(showBtn.textContent, '顯示');
  showBtn.click({ detail: 0 });

  assert.notEqual(globalThis.document.activeElement, globalThis.document.body, '按「顯示」後焦點不可掉到 BODY');
  assert.equal(globalThis.document.activeElement.textContent, '整段', '按「顯示」後焦點應移到該區塊「整段」');

  // 選一個原因 -> 按取消跳放棄提示 -> 按「繼續填寫」 -> 焦點不掉到 BODY
  app.byId.get('report-kinds-group').querySelectorAll('.report-kind-chip')[0].click();
  app.byId.get('report-cancel-btn').focus();
  app.byId.get('report-cancel-btn').click({ detail: 0 });
  app.byId.get('report-discard-stay-btn').click({ detail: 0 });
  assert.notEqual(globalThis.document.activeElement, globalThis.document.body, '按「繼續填寫」後焦點不可掉到 BODY');
  assert.equal(globalThis.document.activeElement, app.byId.get('report-cancel-btn'));
});
