/**
 * T-014 自動測試：在卡片上圈選問題並回報 + 欄位逐組合併 + E 節小項目
 *
 * 涵蓋：AC-01、AC-02、AC-03、AC-05、AC-06、AC-07、AC-08、AC-09、AC-10、
 *       AC-11、AC-12、AC-13、AC-16、#28（快取補進）、#29（sw.js v12）
 *
 * 嚴格遵守公開 repo 規則：所有測試單字皆為自編假資料，所有 API 皆為記憶體模擬。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REPORT_COMMIT_MESSAGE,
  REPORT_KINDS,
  REPORT_MAX_COMMENT_LENGTH,
  REPORT_RECENT_WINDOW_MS,
  PENDING_REPORTS_KEY,
  REPORT_STATUS_KEY,
  buildMarksFromSelection,
  buildReportSections,
  createReportPayload,
  createReportsManager,
  extractSeenSnapshot,
  parseWordIdFromReportFilename,
  splitFieldLines,
  tokenizeExampleLineForReport,
  tokenizeMeaningLine,
  tokenizeMixedLine,
} from '../js/reports.js';
import { mergeSingleWordWithBase, mergeWords } from '../js/scheduler.js';
import { base64ToUtf8, syncPendingToGitHub, utf8ToBase64 } from '../js/github.js';
import { createPicturesManager } from '../js/pictures.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function makeGhJsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function makeGhFileRes(obj, sha = 'sha-words-1') {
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
    _dump: () => Object.fromEntries(map.entries()),
  };
}

function flush(times = 8) {
  return new Promise((resolve) => {
    let left = times;
    const step = () => {
      if (left <= 0) resolve();
      else { left -= 1; setTimeout(step, 0); }
    };
    step();
  });
}

// ============================================================================
// 輕量假 DOM（供整合測試驗證 app.js 完整回報流程與同步）
// ============================================================================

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
    this.focused = false;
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
    this.children = [];
    this._textContent = '';
  }
  appendChild(child) {
    child.parentNode = this;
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
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this, detail: 1 });
  }
  focus() {
    this.focused = true;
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

let appImportSeq = 0;

async function bootApp({
  initialStorage = {},
  fetchImpl,
  onLine = true,
} = {}) {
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

  // 建立樹狀關係供 .back-scroll 查詢與冒泡
  const backScroll = new FakeElement('div');
  backScroll.className = 'back-scroll';
  backScroll.appendChild(byId.get('back-reported-badge'));
  backScroll.appendChild(byId.get('back-sense-nav'));
  byId.get('card-back').appendChild(byId.get('back-plant-stage'));
  byId.get('card-back').appendChild(byId.get('back-report-btn'));
  byId.get('card-back').appendChild(byId.get('back-edit-btn'));
  byId.get('card-back').appendChild(backScroll);
  byId.get('flashcard').appendChild(byId.get('card-front'));
  byId.get('flashcard').appendChild(byId.get('card-back'));
  byId.get('review-view').appendChild(byId.get('flashcard'));

  const docListeners = new Map();
  const winListeners = new Map();

  const localStorage = createMemoryStorage(initialStorage);
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchImpl;
  globalThis.document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    activeElement: null,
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
    value: {
      get onLine() { return onlineFlag; },
    },
  });
  globalThis.location = { protocol: 'https:', origin: 'https://example.test', pathname: '/vocab-app/' };
  globalThis.indexedDB = undefined;

  appImportSeq += 1;
  await import(`../js/app.js?t014=${appImportSeq}`);
  await flush(12);

  return {
    byId,
    backScroll,
    localStorage,
    setOnline(val) {
      onlineFlag = Boolean(val);
      if (onlineFlag) globalThis.window._emit('online');
    },
  };
}

// ============================================================================
// AC-01：區塊與切段（一般字、3 個意思未看過收合、無例句、分隔線不可點、長備註、無圖）
// ============================================================================

test('T-014 AC-01: buildReportSections 區塊順序、空區塊隱藏、未看過意思收合與分隔線不可點', () => {
  // 1. 3 個意思且有未看過的意思 + 多行例句含 `/` 與 `／` 分隔線 + 無圖 + 有備註與翻譯
  const multiWord = {
    id: 'fake-charge',
    word: 'kestrel',
    pos: ['n.', 'v.'],
    meaning: '收費；充電\n指控（正式）',
    example: 'They charge a small fee.\n/\nPlease charge the phone.\n／\nHe was charged with theft.',
    similar: 'fee / cost；費用',
    note: '常用於**商業**場合；注意詞性變化。',
    detail: '',
  };

  const sectionsUnseen = buildReportSections(multiWord, {
    pictures: [],
    hasUnseenSenses: true,
    getExampleNote: (line) => (
      line === 'They charge a small fee.'
        ? {
          zh: '他們收取小額費用。',
          chunks: [
            { en: 'They charge', zh: '他們收取' },
            { en: 'a small fee.', zh: '小額費用。' },
          ],
          grammar: ['charge + 名詞：收取某種費用'],
        }
        : null
    ),
  });

  const fields = sectionsUnseen.map((s) => s.field);
  assert.deepEqual(
    fields,
    ['word', 'pos', 'meaning', 'example', 'example', 'example', 'audio', 'similar', 'note', 'notes'],
    '無圖與無延伸說明時不可顯示 picture 與 detail 區塊；3 句例句各自一區且不含分隔線',
  );

  // 未看過意思時解釋先收合
  const meaningSec = sectionsUnseen.find((s) => s.field === 'meaning');
  assert.equal(meaningSec.collapsedByDefault, true);

  // 例句行號保留原始索引（0, 2, 4；1 與 3 是分隔線）
  const exSecs = sectionsUnseen.filter((s) => s.field === 'example');
  assert.deepEqual(exSecs.map((s) => s.lines[0].lineIndex), [0, 2, 4]);

  // 發音：單字(-1) + 3 句例句(0, 2, 4)，不含分隔線
  const audioSec = sectionsUnseen.find((s) => s.field === 'audio');
  assert.deepEqual(audioSec.items.map((i) => i.line), [-1, 0, 2, 4]);

  // 翻譯、拆句子與文法預設收合
  const notesSec = sectionsUnseen.find((s) => s.field === 'notes');
  assert.equal(notesSec.collapsedByDefault, true);
  assert.equal(notesSec.items.length, 4); // 1 translation + 2 chunks + 1 grammar

  // 2. 沒有例句、沒有詞性、沒有備註、有圖的一般字
  const simpleWord = {
    id: 'fake-simple',
    word: 'pebble',
    pos: [],
    meaning: '鵝卵石',
    example: '',
    similar: '',
    note: '',
    detail: '',
  };
  const simpleSecs = buildReportSections(simpleWord, { pictures: ['rock'], hasUnseenSenses: false });
  assert.deepEqual(simpleSecs.map((s) => s.field), ['word', 'meaning', 'picture', 'audio']);
  assert.equal(simpleSecs.find((s) => s.field === 'meaning').collapsedByDefault, false);

  // 分隔線直接 tokenizeExampleLineForReport 不可產生任何 seg
  assert.deepEqual(tokenizeExampleLineForReport('/').filter((t) => t.type === 'seg'), []);
  assert.deepEqual(tokenizeExampleLineForReport('  ／  ').filter((t) => t.type === 'seg'), []);
});

// ============================================================================
// AC-02：點選、取消、整段、相鄰合併、不相鄰分開；text === rawLine.slice(start, end)
// ============================================================================

test('T-014 AC-02: marks 的 text 嚴格等於原文該行 slice(start, end)（中英混合、括號、emoji、連續空白、CRLF）', () => {
  const trickyWord = {
    id: 'fake-tricky',
    word: 'lantern',
    pos: ['n.'],
    meaning: '收費；充電（快速）\r\n🔥  重點，提醒',
    example: '  "Hello,   world!"  (she said) — it\'s fine.\r\n\r\nSecond  line.',
    similar: 'subsidy ↔ grant / allowance；意思是補助（government support）😊',
    note: '**重點**：alpha   beta（測試）',
    detail: '第一行\r\n\r\n第三行',
  };

  const sections = buildReportSections(trickyWord, { pictures: ['star', 'coin'] });

  // 驗證所有切段拼接回原行且每段 rawLine.slice(start, end) === text
  for (const sec of sections) {
    if (sec.kind !== 'text') continue;
    for (const lineObj of sec.lines) {
      const rebuilt = lineObj.tokens.map((t) => t.text).join('');
      assert.equal(rebuilt, lineObj.rawLine, `field=${sec.field} line=${lineObj.lineIndex} 拼接必等於原行`);
      for (const tok of lineObj.tokens) {
        assert.equal(
          lineObj.rawLine.slice(tok.start, tok.end),
          tok.text,
          `field=${sec.field} token slice 必等於 text`,
        );
      }
    }
  }

  // 1. 相鄰合併（meaning 第 0 行：「收費」+「充電」中間有「；」，應合併為「收費；充電」）
  const meaningSec = sections.find((s) => s.field === 'meaning');
  const mLine0Segs = meaningSec.lines[0].tokens.filter((t) => t.type === 'seg');
  assert.deepEqual(mLine0Segs.map((t) => t.text), ['收費', '充電', '快速']);

  // 選第 0 行第 0、1（相鄰）並跳過第 2；另選第 1 行第 0、1（中間有「，」）
  const mLine1Segs = meaningSec.lines[1].tokens.filter((t) => t.type === 'seg');
  assert.deepEqual(mLine1Segs.map((t) => t.text), ['🔥  重點', '提醒']);
  const selected = new Set([mLine0Segs[0].id, mLine0Segs[1].id, mLine1Segs[0].id]);
  const marks1 = buildMarksFromSelection(sections, selected);
  assert.equal(marks1.length, 2);
  assert.deepEqual(marks1[0], { field: 'meaning', line: 0, start: 0, end: 5, text: '收費；充電' });
  assert.equal(marks1[1].text, '🔥  重點');
  const meaningRawLines = splitFieldLines(trickyWord.meaning);
  for (const mk of marks1) {
    assert.equal(meaningRawLines[mk.line].slice(mk.start, mk.end), mk.text);
  }
  // 不相鄰分開：第 0 行選第 0 與第 2（跳過第 1「充電」）
  const nonAdj = buildMarksFromSelection(sections, new Set([mLine0Segs[0].id, mLine0Segs[2].id]));
  assert.equal(nonAdj.length, 2);
  assert.equal(nonAdj[0].text, '收費');
  assert.equal(nonAdj[1].text, '快速');

  // 2. 例句含雙引號、連續空白、括號、獨立破折號、CRLF 空行（第 2 行行號為 2）
  const exSecs = sections.filter((s) => s.field === 'example');
  const ex0Segs = exSecs[0].lines[0].tokens.filter((t) => t.type === 'seg');
  const ex2Segs = exSecs[1].lines[0].tokens.filter((t) => t.type === 'seg');
  assert.equal(exSecs[1].lines[0].lineIndex, 2, 'CRLF 空行亦計入行號');

  // 選 "Hello," 與 "world!"" (相鄰，中間 3 個空白一起算) + 最後一個 "fine."（不相鄰）
  const selEx = new Set([ex0Segs[0].id, ex0Segs[1].id, ex0Segs[ex0Segs.length - 1].id, ...ex2Segs.map((t) => t.id)]);
  const exMarks = buildMarksFromSelection(sections, selEx);
  const exRawLines = splitFieldLines(trickyWord.example);
  assert.equal(exMarks.length, 3);
  assert.equal(exMarks[0].text, 'Hello,   world!"');
  assert.equal(exMarks[1].text, 'fine.');
  assert.equal(exMarks[2].line, 2);
  assert.equal(exMarks[2].text, 'Second  line.');
  for (const mk of exMarks) {
    assert.equal(exRawLines[mk.line].slice(mk.start, mk.end), mk.text);
  }

  // 3. 中英混合 + emoji（similar 全選 -> 合併成一筆且等於 slice）
  const simSec = sections.find((s) => s.field === 'similar');
  const simMarks = buildMarksFromSelection(sections, new Set(simSec.segmentIds));
  assert.equal(simMarks.length, 1);
  const simRawLines = splitFieldLines(trickyWord.similar);
  assert.equal(simRawLines[0].slice(simMarks[0].start, simMarks[0].end), simMarks[0].text);
  assert.ok(simMarks[0].text.includes('😊'));

  // 4. detail 含 CRLF 空行：第 2 行行號為 2
  const detailSec = sections.find((s) => s.field === 'detail');
  const detailMarks = buildMarksFromSelection(sections, new Set(detailSec.segmentIds));
  assert.deepEqual(detailMarks.map((m) => m.line), [0, 2]);
});

// ============================================================================
// AC-03、AC-05、AC-08、AC-16：回報頁 UI、送出格式、防連按、離開提示、同步不清空、範例模式
// ============================================================================

test('T-014 AC-03/AC-05/AC-08/AC-16: 回報頁送出條件、500 字上限、防連按、同步不清空、放棄提示與範例模式', async () => {
  const fakeWord = {
    id: 'w-meadow',
    word: 'meadow',
    pos: ['n.'],
    meaning: '草地；牧場',
    example: 'Sheep grazed in the meadow.',
    similar: 'field / pasture',
    note: '',
    detail: '',
    level: 3,
    due: '2026-01-01',
    lastReviewed: null,
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const putCalls = [];
  let remoteOpenList = [];

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (url.endsWith('/contents/words.json') && method === 'GET') {
      return makeGhFileRes([fakeWord], 'sha-1');
    }
    if (url.includes('/contents/reports/open/') && method === 'PUT') {
      const body = JSON.parse(init.body);
      putCalls.push({ url, body });
      const fname = url.split('/').pop();
      remoteOpenList = [{ name: fname }];
      return makeGhJsonRes({ content: { sha: 'sha-rep-1' } }, 201);
    }
    if (url.endsWith('/contents/reports/open') && method === 'GET') {
      return makeGhJsonRes(remoteOpenList, 200);
    }
    return makeGhJsonRes({}, 404);
  };

  const app = await bootApp({
    initialStorage: {
      vocab_app_v1_token: 'fake-token-a',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
    },
    fetchImpl,
  });

  // 翻面並捲動到 120
  app.byId.get('flashcard').click();
  app.backScroll.scrollTop = 120;
  assert.equal(app.byId.get('card-back').classList.contains('hidden'), false);
  assert.equal(app.byId.get('back-reported-badge').classList.contains('hidden'), true);

  // 開啟回報頁
  app.byId.get('back-report-btn').click();
  assert.equal(app.byId.get('report-view').classList.contains('hidden'), false);
  assert.equal(app.byId.get('report-title').textContent, '回報 meadow');

  // AC-03：什麼都沒選時不可按
  const submitBtn = app.byId.get('report-submit-btn');
  assert.equal(submitBtn.disabled, true);
  assert.equal(submitBtn.textContent, '送出回報');

  // 只選原因 -> 可按，標題維持「送出回報」
  const kindBtns = app.byId.get('report-kinds-group').querySelectorAll('.report-kind-chip');
  assert.equal(kindBtns.length, REPORT_KINDS.length);
  kindBtns[0].click();
  assert.equal(kindBtns[0].getAttribute('aria-pressed'), 'true');
  assert.equal(submitBtn.disabled, false);
  assert.equal(submitBtn.textContent, '送出回報');

  // 取消原因 -> 又不可按
  kindBtns[0].click();
  assert.equal(submitBtn.disabled, true);

  // 只打字超過 500 字 -> 截斷為 500 字且可按
  const commentEl = app.byId.get('report-comment');
  commentEl.value = 'a'.repeat(550);
  commentEl.dispatchEvent({ type: 'input', target: commentEl });
  assert.equal(commentEl.value.length, REPORT_MAX_COMMENT_LENGTH);
  assert.equal(app.byId.get('report-comment-count').textContent, '500 / 500');
  assert.equal(submitBtn.disabled, false);

  // AC-08：按取消或切分頁時顯示放棄提示；點繼續填寫留在原頁且內容不消失
  app.byId.get('report-cancel-btn').click();
  assert.equal(app.byId.get('report-discard-banner').classList.contains('hidden'), false);
  app.byId.get('report-discard-stay-btn').click();
  assert.equal(app.byId.get('report-discard-banner').classList.contains('hidden'), true);
  assert.equal(app.byId.get('report-view').classList.contains('hidden'), false);
  assert.equal(commentEl.value.length, 500);

  // AC-08：填到一半觸發背景同步，不可離開或清掉正在填的內容
  app.byId.get('sync-status-btn').click();
  await flush(12);
  assert.equal(app.byId.get('report-view').classList.contains('hidden'), false);
  assert.equal(commentEl.value.length, 500);

  // 清空文字並展開「解釋」（T-015 #13：未點開解釋時預設收合）後圈選兩段
  commentEl.value = '補充說明';
  commentEl.dispatchEvent({ type: 'input', target: commentEl });
  let meaningBlock = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === 'meaning');
  const expandMeaningBtn = meaningBlock.querySelector('.report-section-action-btn');
  if (expandMeaningBtn && expandMeaningBtn.textContent === '顯示') {
    expandMeaningBtn.click();
    meaningBlock = app.byId.get('report-sections').children.find((c) => c.dataset.reportField === 'meaning');
  }
  const segBtns = meaningBlock.querySelectorAll('.report-seg-btn');
  segBtns[0].click();
  segBtns[1].click();
  assert.equal(submitBtn.textContent, '送出回報（圈了 2 處）');
  kindBtns[1].click(); // not-split

  // AC-05：快速連按送出兩次，只送出一個 PUT
  submitBtn.click();
  submitBtn.click();
  await flush(15);

  assert.equal(putCalls.length, 1, '連按送出只可產生一個 PUT');
  const put = putCalls[0];
  assert.match(put.url, /\/contents\/reports\/open\/w-meadow_\d{8}T\d{6}Z_[a-z0-9]{6}\.json$/);
  assert.equal(put.body.message, REPORT_COMMIT_MESSAGE);
  assert.equal(put.body.sha, undefined, '新增檔案 PUT 不可帶 sha');
  const decoded = JSON.parse(base64ToUtf8(put.body.content));
  assert.equal(decoded.v, 1);
  assert.equal(decoded.wordId, 'w-meadow');
  assert.equal(decoded.word, 'meadow');
  assert.deepEqual(decoded.kinds, ['not-split']);
  assert.equal(decoded.comment, '補充說明');
  assert.deepEqual(decoded.marks, [{ field: 'meaning', line: 0, start: 0, end: 5, text: '草地；牧場' }]);
  assert.equal(decoded.seen.meaning, '草地；牧場');

  // 返回原卡背面、保留捲動位置、立即顯示「已回報，等待處理」、焦點回到「回報」
  assert.equal(app.byId.get('review-view').classList.contains('hidden'), false);
  assert.equal(app.byId.get('card-back').classList.contains('hidden'), false);
  assert.equal(app.backScroll.scrollTop, 120);
  assert.equal(app.byId.get('back-reported-badge').classList.contains('hidden'), false);
  assert.equal(app.byId.get('toast').textContent, '已記下，明天早上處理');
  assert.equal(globalThis.document.activeElement, app.byId.get('back-report-btn'));

  // AC-16：範例模式送出 -> 0 次連線、顯示提示、不保存
  let demoNetworkCalls = 0;
  const demoApp = await bootApp({
    initialStorage: { vocab_app_v1_meta: JSON.stringify({ mode: 'demo' }) },
    fetchImpl: async (url) => {
      if (url.includes('words.sample.json')) {
        return makeGhJsonRes([fakeWord]);
      }
      demoNetworkCalls += 1;
      return makeGhJsonRes({}, 500);
    },
  });
  demoApp.byId.get('flashcard').click();
  demoApp.byId.get('back-report-btn').click();
  demoApp.byId.get('report-kinds-group').querySelectorAll('.report-kind-chip')[0].click();
  demoApp.byId.get('report-submit-btn').click();
  await flush(10);
  assert.equal(demoNetworkCalls, 0);
  assert.equal(demoApp.byId.get('toast').textContent, '範例模式不會真的送出');
  assert.equal(demoApp.localStorage.getItem(PENDING_REPORTS_KEY), null);
});

// ============================================================================
// AC-06 & AC-07：離線存兩則重開補送、422/409/403/500/逾時/送達無回應
// ============================================================================

test('T-014 AC-06 & AC-07: 離線佇列重開依序補送、422 視為成功、409 重試一次、錯誤不遺失', async () => {
  const storage = createMemoryStorage();
  const wordA = { id: 'wA', word: 'alpha', pos: [], meaning: '甲', example: '', similar: '', note: '', detail: '', updatedAt: '' };
  const wordB = { id: 'wB', word: 'beta', pos: [], meaning: '乙', example: '', similar: '', note: '', detail: '', updatedAt: '' };

  const rep1 = createReportPayload({ word: wordA, kinds: ['other'], comment: 'r1', marks: [], now: new Date('2026-12-24T01:00:00Z'), randomSuffix: 'abc123' });
  const rep2 = createReportPayload({ word: wordB, kinds: ['other'], comment: 'r2', marks: [], now: new Date('2026-12-24T01:01:00Z'), randomSuffix: 'def456' });

  // 模擬離線存兩則
  const mgrOffline = createReportsManager({ storage, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(mgrOffline.enqueueReport(rep1), true);
  assert.equal(mgrOffline.enqueueReport(rep2), true);
  assert.equal(mgrOffline.getPendingReportCount(), 2);

  // 關掉 App 再重開（新建 manager 讀同一個 storage），依序送出：
  // rep1 先 409 重試後 201；rep2 回 422（模擬先前已送達但沒收到回應）-> 皆視為成功，且順序嚴格依序
  const callLog = [];
  let rep1Attempts = 0;
  let inFlightPuts = 0;
  let maxConcurrentPuts = 0;

  const mgrOnline = createReportsManager({
    storage,
    fetchImpl: async (url, init) => {
      assert.equal(init.method, 'PUT');
      inFlightPuts += 1;
      maxConcurrentPuts = Math.max(maxConcurrentPuts, inFlightPuts);
      await flush(2);
      inFlightPuts -= 1;
      callLog.push(url);
      if (url.includes(rep1.id)) {
        rep1Attempts += 1;
        return rep1Attempts === 1 ? makeGhJsonRes({ message: 'conflict' }, 409) : makeGhJsonRes({}, 201);
      }
      if (url.includes(rep2.id)) {
        return makeGhJsonRes({ message: 'already exists' }, 422);
      }
      return makeGhJsonRes({}, 500);
    },
  });

  const res = await mgrOnline.flushPendingReports('tok-1');
  assert.equal(res.sent, 2);
  assert.equal(res.remaining, 0);
  assert.equal(maxConcurrentPuts, 1, '補送須依序進行不可並行');
  assert.equal(callLog.length, 3); // rep1 409 -> rep1 201 -> rep2 422

  // 403 / 500 / timeout 不遺失
  for (const mode of [403, 500, 'timeout']) {
    const s2 = createMemoryStorage();
    const r = createReportPayload({ word: wordA, kinds: ['other'], comment: String(mode), marks: [], randomSuffix: 'zzz999' });
    const m = createReportsManager({
      storage: s2,
      timeoutMs: 25,
      fetchImpl: async () => {
        if (mode === 'timeout') return new Promise(() => {});
        return makeGhJsonRes({ message: 'err' }, mode);
      },
    });
    m.enqueueReport(r);
    const out = await m.flushPendingReports('tok-1');
    assert.equal(out.sent, 0);
    assert.equal(out.remaining, 1, `${mode} 時不可遺失未送出回報`);
  }
});

// ============================================================================
// AC-09：清除與更換權杖時保留未送出回報（PR #26 F4 規格澄清），僅清已回報清單快取，新權杖驗證後補送
// ============================================================================

test('T-014 AC-09: 清除與更換權杖時保留未送出回報並以新權杖補送，僅清已回報清單快取且不顯示已放棄', async () => {
  const fakeWord = {
    id: 'w-kestrel',
    word: 'kestrel',
    pos: ['n.'],
    meaning: '紅隼',
    example: '',
    similar: '',
    note: '',
    detail: '',
    level: 2,
    due: '2026-01-01',
    lastReviewed: null,
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const reportPutTokens = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const auth = init.headers?.Authorization || '';
    if (url.endsWith('/contents/words.json') && method === 'GET') {
      return makeGhFileRes([fakeWord], 'sha-1');
    }
    if (url.includes('/contents/reports/open/') && method === 'PUT') {
      reportPutTokens.push(auth);
      return makeGhJsonRes({}, 201);
    }
    if (url.endsWith('/contents/reports/open') && method === 'GET') {
      return makeGhJsonRes([], 200);
    }
    return makeGhJsonRes({}, 404);
  };

  // 1. 離線存一則回報 -> 清除權杖 -> 保留未送出回報、清除狀態快取、不提示已放棄
  const app = await bootApp({
    initialStorage: {
      vocab_app_v1_token: 'tok-A',
      vocab_app_v1_meta: JSON.stringify({ mode: 'github' }),
      [REPORT_STATUS_KEY]: JSON.stringify({ remoteOpenWordIds: ['w-old'], recentSent: {} }),
      [PENDING_REPORTS_KEY]: JSON.stringify([
        createReportPayload({ word: fakeWord, kinds: ['other'], comment: 'pending-1', marks: [], randomSuffix: 'aaa111' }),
      ]),
    },
    fetchImpl,
    onLine: false,
  });

  app.byId.get('settings-clear-token-btn').click();
  await flush(5);
  assert.equal(JSON.parse(app.localStorage.getItem(PENDING_REPORTS_KEY) || '[]').length, 1, '清除權杖須保留未送出回報');
  assert.equal(app.localStorage.getItem(REPORT_STATUS_KEY), null, '已回報清單快取應清除');
  assert.doesNotMatch(app.byId.get('toast').textContent, /已放棄/);

  // 2. 連線後填入新權杖 -> 驗證成功後自動補送，不提示已放棄
  app.setOnline(true);
  app.byId.get('settings-token-input').value = 'tok-B';
  app.byId.get('settings-save-token-btn').click();
  await flush(18);

  assert.deepEqual(reportPutTokens, ['Bearer tok-B']);
  assert.equal(JSON.parse(app.localStorage.getItem(PENDING_REPORTS_KEY) || '[]').length, 0);
  assert.doesNotMatch(app.byId.get('toast').textContent, /已放棄/);
});

// ============================================================================
// AC-10：已回報清單（有／沒有、404、403、逾時、10 分鐘保護、parseWordId）
// ============================================================================

test('T-014 AC-10: reports/open 清單讀取、404、403、逾時與 10 分鐘保護視窗', async () => {
  assert.equal(parseWordIdFromReportFilename('w_123_20261224T020000Z_ab12cd.json'), 'w_123');
  assert.equal(parseWordIdFromReportFilename('invalid.json'), null);

  let fakeNow = Date.parse('2026-12-24T10:00:00Z');
  let listMode = 'has-file';
  const storage = createMemoryStorage();

  const mgr = createReportsManager({
    storage,
    nowFn: () => fakeNow,
    timeoutMs: 25,
    fetchImpl: async (url, init) => {
      if (init.method === 'PUT') return makeGhJsonRes({}, 201);
      if (url.endsWith('/contents/reports/open')) {
        if (listMode === 'has-file') return makeGhJsonRes([{ name: 'w1_20261224T095500Z_abc123.json' }]);
        if (listMode === 'empty') return makeGhJsonRes([]);
        if (listMode === '404') return makeGhJsonRes({ message: 'Not Found' }, 404);
        if (listMode === '403') return makeGhJsonRes({ message: 'Forbidden' }, 403);
        if (listMode === 'timeout') return new Promise(() => {});
      }
      return makeGhJsonRes({}, 404);
    },
  });

  // 送出一則 w2（剛送出 0 分鐘）
  const r2 = createReportPayload({ word: { id: 'w2', word: 'two' }, kinds: ['other'], marks: [], randomSuffix: '111aaa' });
  mgr.enqueueReport(r2);
  await mgr.flushPendingReports('tok-1');
  assert.equal(mgr.hasOpenReport('w2'), true);

  // 清單只有 w1、沒有 w2，但 w2 才送出 2 分鐘 (<10 分鐘) -> w1 與 w2 都顯示已回報
  fakeNow += 2 * 60 * 1000;
  listMode = 'has-file';
  await mgr.refreshOpenReportsList('tok-1');
  assert.equal(mgr.hasOpenReport('w1'), true);
  assert.equal(mgr.hasOpenReport('w2'), true, '送出未滿 10 分鐘仍保留標示');

  // 403 與逾時 -> 維持原狀
  listMode = '403';
  await mgr.refreshOpenReportsList('tok-1');
  assert.equal(mgr.hasOpenReport('w1'), true);

  listMode = 'timeout';
  await mgr.refreshOpenReportsList('tok-1');
  assert.equal(mgr.hasOpenReport('w1'), true);

  // 經過 11 分鐘後收到 404 -> 視為全部處理完，w1 與 w2 皆移除標示
  fakeNow += REPORT_RECENT_WINDOW_MS + 60 * 1000;
  listMode = '404';
  const r404 = await mgr.refreshOpenReportsList('tok-1');
  assert.equal(r404.ok, true);
  assert.equal(mgr.hasOpenReport('w1'), false);
  assert.equal(mgr.hasOpenReport('w2'), false);
});

// ============================================================================
// AC-11、AC-12、AC-13：欄位逐組合併（第 D 節 #21～#24）
// ============================================================================

test('T-014 AC-11: 手機未同步複習 + 遠端改解釋/例句/詞性（遠端 updatedAt 較新、較舊、相同各一次）皆兩者保留', () => {
  const base = {
    id: 'w1',
    word: 'lantern',
    pos: ['n.'],
    meaning: '舊解釋',
    example: 'Old example.',
    similar: '',
    note: '',
    detail: '',
    level: 3,
    due: '2026-12-20',
    lastReviewed: '2026-12-18',
    updatedAt: '2026-12-18T10:00:00.000Z',
  };

  const localReviewed = {
    ...base,
    level: 4,
    due: '2026-12-29',
    lastReviewed: '2026-12-24',
    updatedAt: '2026-12-24T08:00:00.000Z',
  };

  const remoteTimestamps = [
    '2026-12-24T09:00:00.000Z', // 遠端較新
    '2026-12-23T08:00:00.000Z', // 遠端較舊
    '2026-12-18T10:00:00.000Z', // 與基準相同（批次整理未改 updatedAt）
  ];

  for (const remoteUpdatedAt of remoteTimestamps) {
    const remoteEdited = {
      ...base,
      pos: ['n.', 'v.'],
      meaning: '新解釋（已修正）',
      example: 'A bright lantern lit the path.',
      updatedAt: remoteUpdatedAt,
    };
    const [merged] = mergeWords([remoteEdited], { w1: localReviewed }, { w1: base });
    assert.equal(merged.level, 4, `remoteUpdatedAt=${remoteUpdatedAt} 須保留本機複習 level`);
    assert.equal(merged.due, '2026-12-29');
    assert.equal(merged.lastReviewed, '2026-12-24');
    assert.deepEqual(merged.pos, ['n.', 'v.'], '須保留遠端詞性修正');
    assert.equal(merged.meaning, '新解釋（已修正）', '須保留遠端解釋修正');
    assert.equal(merged.example, 'A bright lantern lit the path.', '須保留遠端例句修正');
    assert.ok(
      Date.parse(merged.updatedAt) > Date.parse(localReviewed.updatedAt)
      && Date.parse(merged.updatedAt) > Date.parse(remoteEdited.updatedAt),
      '合併結果的 updatedAt 必須嚴格晚於兩邊',
    );
  }
});

test('T-014 AC-12: 各自改不同欄位、同欄位衝突（較新／相同取本機）、兩邊複習與 409 重試', async () => {
  const base = {
    id: 'w1',
    word: 'kestrel',
    pos: ['n.'],
    meaning: '原解釋',
    example: 'Orig example.',
    note: '原備註',
    level: 3,
    due: '2026-12-20',
    lastReviewed: '2026-12-18',
    updatedAt: '2026-12-18T00:00:00.000Z',
  };

  // 1. 手機改備註、遠端改例句 -> 兩者保留
  const localNote = { ...base, note: '本機新備註', updatedAt: '2026-12-24T01:00:00.000Z' };
  const remoteEx = { ...base, example: 'Remote new example.', updatedAt: '2026-12-24T02:00:00.000Z' };
  const m1 = mergeSingleWordWithBase(remoteEx, localNote, base);
  assert.equal(m1.note, '本機新備註');
  assert.equal(m1.example, 'Remote new example.');

  // 2. 兩邊都改解釋：遠端較新取遠端；相同時間取本機
  const localMean = { ...base, meaning: '本機解釋', updatedAt: '2026-12-24T05:00:00.000Z' };
  const remoteMeanNewer = { ...base, meaning: '遠端較新解釋', updatedAt: '2026-12-24T06:00:00.000Z' };
  const remoteMeanTie = { ...base, meaning: '遠端同時間解釋', updatedAt: '2026-12-24T05:00:00.000Z' };
  assert.equal(mergeSingleWordWithBase(remoteMeanNewer, localMean, base).meaning, '遠端較新解釋');
  assert.equal(mergeSingleWordWithBase(remoteMeanTie, localMean, base).meaning, '本機解釋');

  // 3. 兩邊都複習：遠端較新取遠端整組；相同時間取本機整組
  const localRev = { ...base, level: 4, due: '2026-12-29', lastReviewed: '2026-12-24', updatedAt: '2026-12-24T05:00:00.000Z' };
  const remoteRevNewer = { ...base, level: 2, due: '2026-12-25', lastReviewed: '2026-12-24', updatedAt: '2026-12-24T06:00:00.000Z' };
  const remoteRevTie = { ...base, level: 2, due: '2026-12-25', lastReviewed: '2026-12-24', updatedAt: '2026-12-24T05:00:00.000Z' };
  assert.equal(mergeSingleWordWithBase(remoteRevNewer, localRev, base).level, 2);
  assert.equal(mergeSingleWordWithBase(remoteRevTie, localRev, base).level, 4);

  // 4. 409 重試時仍帶同一份 pendingBases 並正確合併
  const prevFetch = globalThis.fetch;
  let putAttempt = 0;
  let remoteWordsState = [{ ...base, example: 'Remote v1' }];
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (url.endsWith('/contents/words.json') && method === 'GET') {
      return makeGhFileRes(remoteWordsState, `sha-${putAttempt + 1}`);
    }
    if (url.endsWith('/contents/words.json') && method === 'PUT') {
      putAttempt += 1;
      if (putAttempt === 1) {
        remoteWordsState = [{ ...base, example: 'Remote v2 after conflict' }];
        return makeGhJsonRes({ message: 'conflict' }, 409);
      }
      const body = JSON.parse(init.body);
      const written = JSON.parse(base64ToUtf8(body.content));
      remoteWordsState = written;
      return makeGhJsonRes({ content: { sha: 'sha-final' } }, 200);
    }
    return makeGhJsonRes({}, 404);
  };
  try {
    const syncRes = await syncPendingToGitHub('tok-1', { w1: localNote }, { pendingBases: { w1: base } });
    assert.equal(putAttempt, 2);
    assert.equal(syncRes.words[0].note, '本機新備註');
    assert.equal(syncRes.words[0].example, 'Remote v2 after conflict');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('T-014 AC-13: 遠端與基準相同、遠端已刪除、新增的字、沒有基準的舊紀錄與復原皆與 main 一致', () => {
  const base = {
    id: 'w1',
    word: 'pebble',
    meaning: '石子',
    level: 2,
    due: '2026-12-20',
    lastReviewed: null,
    updatedAt: '2026-12-18T00:00:00.000Z',
  };
  const local = { ...base, level: 3, due: '2026-12-26', lastReviewed: '2026-12-24', updatedAt: '2026-12-24T01:00:00.000Z' };

  // 1. 遠端所有欄位與基準相同 -> 結果與不傳 base 完全相同
  assert.deepEqual(
    mergeWords([base], { w1: local }, { w1: base }),
    mergeWords([base], { w1: local }),
  );

  // 2. 遠端已沒有這個字 -> 補回本機版本（同 main）
  assert.deepEqual(
    mergeWords([], { w1: local }, { w1: base }),
    mergeWords([], { w1: local }),
  );

  // 3. 新增的字（無基準）-> 同 main
  const newWord = { id: 'w-new', word: 'sprout', meaning: '小苗', level: 2, due: '2026-12-25', updatedAt: '2026-12-24T02:00:00.000Z' };
  assert.deepEqual(
    mergeWords([base], { 'w-new': newWord }, {}),
    mergeWords([base], { 'w-new': newWord }),
  );

  // 4. 沒有基準的舊待同步紀錄 -> 整筆依 updatedAt 比較（同 main）
  const remoteNewer = { ...base, meaning: '遠端更新', updatedAt: '2026-12-24T09:00:00.000Z' };
  assert.deepEqual(
    mergeWords([remoteNewer], { w1: local }, {}),
    mergeWords([remoteNewer], { w1: local }),
  );
});

// ============================================================================
// #28、#29：SW 接管前已載入小圖補快取（不重抓已有的）、sw.js 升至 v12
// ============================================================================

test('T-014 #28 & #29: backfillPicturesCache 只補未快取的圖，且 sw.js 升至 v12 納入 reports.js', async () => {
  const cachedMap = new Map([
    ['https://example.test/vocab-app/img/pics/star.svg', { ok: true, status: 200 }],
  ]);
  const fakeCache = {
    async match(url) { return cachedMap.get(url) || undefined; },
    async put(url, res) { cachedMap.set(url, res); },
  };
  const fakeCachesApi = {
    async open(name) {
      assert.equal(name, 'vocab-app-pics-v1');
      return fakeCache;
    },
  };

  const fetchedUrls = [];
  const mgr = createPicturesManager({
    fetchImpl: async (url) => {
      fetchedUrls.push(url);
      return { ok: true, status: 200, clone() { return { ok: true, status: 200 }; } };
    },
  });

  mgr.markPictureLoaded('star'); // 已在快取 -> 不可重複下載
  mgr.markPictureLoaded('coin'); // 未在快取 -> 補進快取

  const res = await mgr.backfillPicturesCache({
    cachesApi: fakeCachesApi,
    baseHref: 'https://example.test/vocab-app/',
  });

  assert.equal(res.checked, 2);
  assert.equal(res.added, 1);
  assert.deepEqual(fetchedUrls, ['https://example.test/vocab-app/img/pics/coin.svg']);
  assert.ok(cachedMap.has('https://example.test/vocab-app/img/pics/coin.svg'));

  // #29：sw.js 升至 v12 以上，納入 ./js/reports.js，圖快取名稱不變
  const swText = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  const verMatch = swText.match(/const CACHE_NAME = 'vocab-app-shell-v(\d+)';/);
  assert.ok(verMatch && Number(verMatch[1]) >= 12, 'CACHE_NAME 應為 v12 以上');
  assert.match(swText, /const PICS_CACHE_NAME = 'vocab-app-pics-v1';/);
  assert.match(swText, /'\.\/js\/reports\.js'/);
});
