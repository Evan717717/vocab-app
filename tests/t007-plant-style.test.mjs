import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FLOWER_COLORS,
  clampPlantLevel,
  computeDoneGardenData,
  getPlantMetrics,
  pickFlowerColor,
  renderPlantSvg,
  renderSkySvg,
} from '../js/plant.js';
import { utf8ToBase64 } from '../js/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let importSeq = 0;

class FakeClassList {
  constructor(initial = []) {
    this._set = new Set(initial);
  }
  add(...names) {
    for (const n of names) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    if (force) {
      this._set.add(name);
      return true;
    }
    this._set.delete(name);
    return false;
  }
  contains(name) {
    return this._set.has(name);
  }
}

class FakeStyle {
  setProperty(name, value) {
    this[name] = String(value);
  }
  getPropertyValue(name) {
    return this[name] || '';
  }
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
    this.listeners = new Map();
    this.textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.type = '';
    this.checked = false;
    this.disabled = false;
    this.offsetWidth = 0;
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val);
    if (val === '') {
      this.children = [];
    }
  }
  set className(val) {
    this.classList = new FakeClassList(String(val).split(/\s+/).filter(Boolean));
  }
  get className() {
    return Array.from(this.classList._set).join(' ');
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  async dispatchEvent(type, event = {}) {
    const list = this.listeners.get(type) || [];
    const ev = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...event,
    };
    for (const fn of list) {
      await fn(ev);
    }
  }
  click() {
    return this.dispatchEvent('click');
  }
  closest() {
    return null;
  }
  focus() {}
  scrollIntoView() {}
}

class FakeStorage {
  constructor() {
    this._map = new Map();
  }
  getItem(k) {
    return this._map.has(k) ? this._map.get(k) : null;
  }
  setItem(k, v) {
    this._map.set(String(k), String(v));
  }
  removeItem(k) {
    this._map.delete(String(k));
  }
  clear() {
    this._map.clear();
  }
}

function makeWord(overrides = {}) {
  return {
    id: overrides.id || 'w1',
    word: overrides.word || 'subsidy',
    pos: overrides.pos || ['n.'],
    meaning: overrides.meaning || '補貼；津貼',
    example: overrides.example ?? 'The farm gets a government subsidy.',
    similar: overrides.similar ?? '',
    note: overrides.note ?? '',
    detail: overrides.detail ?? '',
    images: [],
    level: overrides.level ?? 3,
    due: overrides.due ?? '2027-01-10',
    lastReviewed: overrides.lastReviewed ?? '2027-01-08',
    legacyErrorDate: null,
    createdAt: null,
    updatedAt: overrides.updatedAt ?? '2027-01-08T00:00:00.000Z',
    notionId: null,
  };
}

function flushPromises(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockGitHubFetch(initialWords) {
  let remoteWords = initialWords.map((w) => ({ ...w }));
  let shaSeq = 1;
  return {
    setRemoteWords(next) {
      remoteWords = next.map((w) => ({ ...w }));
    },
    getRemoteWords() {
      return remoteWords.map((w) => ({ ...w }));
    },
    fetchImpl: async (url, init = {}) => {
      const urlStr = String(url);
      const method = (init.method || 'GET').toUpperCase();
      if (urlStr.includes('/contents/words.json')) {
        if (method === 'PUT') {
          const body = JSON.parse(init.body);
          const decoded = Buffer.from(body.content, 'base64').toString('utf8');
          remoteWords = JSON.parse(decoded);
          shaSeq += 1;
          return {
            ok: true,
            status: 200,
            async json() {
              return { content: { sha: `sha-${shaSeq}` } };
            },
          };
        }
        const raw = JSON.stringify(remoteWords);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              sha: `sha-${shaSeq}`,
              encoding: 'base64',
              content: utf8ToBase64(raw),
            };
          },
        };
      }
      return {
        ok: false,
        status: 404,
        async json() {
          return { message: 'Not Found' };
        },
      };
    },
  };
}

async function mountApp({
  words = [],
  initialDateIso = '2027-01-10T10:00:00.000Z',
  token = 'mock-valid-token',
  animations = false,
  reducedMotion = false,
  storage: providedStorage = null,
  mockGitHub = null,
} = {}) {
  const savedGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    location: globalThis.location,
    Date: globalThis.Date,
  };

  const RealDate = globalThis.Date;
  let currentMs = RealDate.parse(initialDateIso);
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentMs);
      else super(...args);
    }
    static now() {
      return currentMs;
    }
  }
  FakeDate.UTC = RealDate.UTC;
  FakeDate.parse = RealDate.parse;
  globalThis.Date = FakeDate;

  const storage = providedStorage || new FakeStorage();
  if (!providedStorage) {
    if (token) storage.setItem('vocab_app_v1_token', token);
    storage.setItem('vocab_app_v1_meta', JSON.stringify({
      lastSyncAt: null,
      mode: 'github',
      streakCount: 0,
      lastReviewDate: null,
    }));
    storage.setItem('vocab_app_v1_settings', JSON.stringify({
      accent: 'en-US',
      rate: 1.0,
      sound: false,
      animations,
    }));
  }
  globalThis.localStorage = storage;

  const ids = [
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
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-garden', 'done-title', 'done-summary', 'done-streak', 'done-undo-btn', 'done-sync-btn',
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
    'bottom-nav', 'nav-today-btn', 'nav-add-btn',
    'settings-modal', 'settings-close-btn',
    'settings-mode-label', 'settings-pending-label', 'settings-last-sync-label',
    'settings-token-input', 'settings-toggle-token',
    'settings-save-token-btn', 'settings-sync-now-btn',
    'settings-demo-btn', 'settings-clear-token-btn',
    'settings-demo-confirm-banner', 'settings-demo-cancel-btn', 'settings-demo-confirm-btn',
    'setting-accent', 'setting-rate', 'setting-sound', 'setting-animations',
    'settings-reset-intervals-btn', 'intervals-grid',
  ];

  const elements = new Map();
  for (const id of ids) {
    const el = new FakeElement('div', id);
    if ([
      'setup-view', 'loading-view', 'review-view', 'done-view', 'word-form-view',
      'settings-modal', 'toast', 'undo-btn', 'done-undo-btn', 'setup-error',
      'demo-banner', 'bottom-nav', 'progress-segments', 'done-streak',
    ].includes(id)) {
      el.classList.add('hidden');
    }
    elements.set(id, el);
  }
  elements.get('progress-track').setAttribute('aria-valuenow', '0');

  globalThis.document = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    addEventListener() {},
  };
  globalThis.window = {
    addEventListener() {},
    getSelection() {
      return { toString: () => '' };
    },
    matchMedia(query) {
      return {
        matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      };
    },
  };
  globalThis.location = { protocol: 'https:' };

  const gh = mockGitHub || createMockGitHubFetch(words);
  globalThis.fetch = gh.fetchImpl;

  await import(`../js/app.js?t007=${++importSeq}`);
  await flushPromises(30);

  return {
    el: (id) => elements.get(id),
    gh,
    storage,
    advanceMs(ms) {
      currentMs += ms;
    },
    cleanup() {
      globalThis.document = savedGlobals.document;
      globalThis.window = savedGlobals.window;
      globalThis.localStorage = savedGlobals.localStorage;
      globalThis.fetch = savedGlobals.fetch;
      globalThis.location = savedGlobals.location;
      globalThis.Date = savedGlobals.Date;
    },
  };
}

function extractPlantAttr(svgHtml, attr) {
  const re = new RegExp(`${attr}="([^"]*)"`);
  const match = String(svgHtml || '').match(re);
  return match ? match[1] : null;
}

function countOccurrences(str, substr) {
  return String(str || '').split(substr).length - 1;
}

test('T-007 AC-01: 等級 1～10 高度逐級增加、7～10 級有 1～4 朵花、異常值安全限制不報錯', () => {
  let prevHeight = 0;
  for (let lv = 1; lv <= 10; lv += 1) {
    const metrics = getPlantMetrics(lv);
    assert.equal(metrics.level, lv);
    assert.ok(metrics.stemHeight > prevHeight, `等級 ${lv} 高度應大於等級 ${lv - 1}`);
    prevHeight = metrics.stemHeight;

    const svg = renderPlantSvg(lv, 'linger');
    assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
    assert.equal(extractPlantAttr(svg, 'data-plant-level'), String(lv));
    assert.equal(extractPlantAttr(svg, 'aria-label'), `等級 ${lv} 的植物`);

    const expectedFlowers = lv >= 7 ? lv - 6 : 0;
    assert.equal(metrics.flowerCount, expectedFlowers);
    assert.equal(extractPlantAttr(svg, 'data-flower-count'), String(expectedFlowers));
    assert.equal(countOccurrences(svg, 'class="plant-flower"'), expectedFlowers);
  }

  // 異常值：0、負數、11、空值、NaN、非數字字串、無限大，皆不出錯並限制在 1～10
  for (const [input, expected] of [
    [0, 1],
    [-3, 1],
    [11, 10],
    [999, 10],
    [null, 1],
    [undefined, 1],
    ['', 1],
    [Number.NaN, 1],
    ['not-a-number', 1],
    [Infinity, 10],
    [-Infinity, 1],
  ]) {
    assert.equal(clampPlantLevel(input), expected, `clampPlantLevel(${String(input)}) 應為 ${expected}`);
    const svg = renderPlantSvg(input, 'test');
    assert.equal(extractPlantAttr(svg, 'data-plant-level'), String(expected));
  }

  // 惡意單字字串不產生 XSS
  const maliciousSvg = renderPlantSvg(8, '"><script>alert(1)</script>');
  assert.ok(!maliciousSvg.includes('<script>'), 'SVG 輸出絕不可包含未跳脫腳本');
  assert.ok(FLOWER_COLORS.includes(extractPlantAttr(maliciousSvg, 'data-flower-color')));
});

test('T-007 AC-02: 同一個字重畫多次與升級後花色完全不變', () => {
  const words = ['linger', 'sturdy', 'glimpse', 'reluctant', 'thrive', 'subsidy', 'foible', 'affection'];
  const observedColors = new Set();

  for (const w of words) {
    const baseColor = pickFlowerColor(w);
    assert.ok(FLOWER_COLORS.includes(baseColor), '花色必須來自設計規格色盤');
    observedColors.add(baseColor);

    // 重畫多次、不同大小寫與頭尾空白、不同等級（2 → 7 → 8 → 9 → 10）花色皆相同
    for (const lv of [1, 2, 5, 7, 8, 9, 10]) {
      const svg1 = renderPlantSvg(lv, w);
      const svg2 = renderPlantSvg(lv, `  ${w.toUpperCase()}  `);
      assert.equal(extractPlantAttr(svg1, 'data-flower-color'), baseColor);
      assert.equal(extractPlantAttr(svg2, 'data-flower-color'), baseColor);
    }
  }
  assert.ok(observedColors.size >= 3, '不同單字應依雜湊分布於多種花色而非固定單色');
});

test('T-007 AC-03: 記得、忘了、復原、編輯、同步更新後，植物與畫面上的等級一致', async () => {
  const w1 = makeWord({ id: 'w1', word: 'subsidy', level: 3, due: '2027-01-10' });
  const w2 = makeWord({ id: 'w2', word: 'foible', level: 7, due: '2027-01-10' });
  const w3 = makeWord({ id: 'w3', word: 'affection', level: 9, due: '2027-01-10' });
  const app = await mountApp({ words: [w1, w2, w3] });

  try {
    // 初始卡片：subsidy Lv. 3
    assert.equal(app.el('front-level').textContent, 'Lv. 3');
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-plant-level'), '3');
    assert.equal(extractPlantAttr(app.el('back-plant').innerHTML, 'data-plant-level'), '3');

    // 1. 按「記得」→ 切換到 foible Lv. 7（1 朵花）
    await app.el('remember-btn').click();
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(app.el('front-level').textContent, 'Lv. 7');
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-plant-level'), '7');
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-flower-count'), '1');

    // 2. 按「復原」→ 回到 subsidy Lv. 3
    await app.el('undo-btn').click();
    assert.equal(app.el('front-word').textContent, 'subsidy');
    assert.equal(app.el('front-level').textContent, 'Lv. 3');
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-plant-level'), '3');
    assert.equal(extractPlantAttr(app.el('back-plant').innerHTML, 'data-plant-level'), '3');

    // 3. 按「忘了」→ 推進到 foible Lv. 7；subsidy 在記憶體已降回 Lv. 2
    await app.el('forgot-btn').click();
    assert.equal(app.el('front-word').textContent, 'foible');
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-plant-level'), '7');

    // 4. 翻面並編輯單字文字 → 植物等級維持 7 且花色改為新單字的固定花色
    await app.el('flashcard').click();
    await app.el('back-edit-btn').click();
    app.el('word-form-word').value = 'reluctant';
    await app.el('word-form').dispatchEvent('submit');
    await flushPromises(30);
    assert.equal(app.el('back-word').textContent, 'reluctant');
    assert.equal(app.el('back-level').textContent, 'Lv. 7');
    assert.equal(extractPlantAttr(app.el('back-plant').innerHTML, 'data-plant-level'), '7');
    assert.equal(extractPlantAttr(app.el('back-plant').innerHTML, 'data-flower-color'), pickFlowerColor('reluctant'));
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-plant-level'), '7');

    // 5. 遠端同步更新目前卡片等級（他機已將 w2 升到 Lv. 10 且 w3 已完成，updatedAt 更新）→ 植物即時更新為 Lv. 10（4 朵花）
    const remoteList = app.gh.getRemoteWords().map((w) => {
      if (w.id === 'w2') {
        return { ...w, level: 10, due: '2027-01-10', updatedAt: '2027-01-10T12:00:00.000Z' };
      }
      if (w.id === 'w3') {
        return { ...w, due: '2027-02-01', updatedAt: '2027-01-10T12:00:00.000Z' };
      }
      return w;
    });
    app.gh.setRemoteWords(remoteList);
    await app.el('sync-status-btn').click();
    await flushPromises(30);
    assert.equal(app.el('front-word').textContent, 'reluctant');
    assert.equal(app.el('front-level').textContent, 'Lv. 10');
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-plant-level'), '10');
    assert.equal(extractPlantAttr(app.el('front-plant').innerHTML, 'data-flower-count'), '4');
    assert.equal(extractPlantAttr(app.el('back-plant').innerHTML, 'data-plant-level'), '10');
  } finally {
    app.cleanup();
  }
});

test('T-007 AC-08: 關閉動畫或系統減少動態效果時不套用動畫；開啟時每段動畫皆 <= 0.3 秒', async () => {
  const css = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');
  assert.ok(css.includes('html[data-animations="off"]'), 'styles.css 應支援關閉動畫設定');
  assert.ok(css.includes('prefers-reduced-motion: reduce'), 'styles.css 應支援系統減少動態效果');

  // 檢查所有 CSS 動畫與過渡時間變數／數值皆 <= 0.3s
  const timeMatches = [...css.matchAll(/(?:animation|transition|--anim-[a-z-]+)\s*:[^;]*?(\d+(?:\.\d+)?)(m?s)/g)];
  assert.ok(timeMatches.length > 0, '應能解析出動畫時間設定');
  for (const m of timeMatches) {
    const val = Number(m[1]);
    const ms = m[2] === 'ms' ? val : val * 1000;
    assert.ok(ms <= 300, `動畫或過渡時間不應超過 300ms，發現：${m[0]}`);
  }

  // 情境 A：設定關閉動畫 → 翻卡與換卡不加動畫 class
  const appOff = await mountApp({
    words: [makeWord({ id: 'a1', word: 'alpha' }), makeWord({ id: 'a2', word: 'beta' })],
    animations: false,
    reducedMotion: false,
  });
  try {
    await appOff.el('flashcard').click();
    assert.equal(appOff.el('flashcard').classList.contains('anim-flip'), false);
    await appOff.el('remember-btn').click();
    assert.equal(appOff.el('front-plant').classList.contains('plant-grow'), false);
    assert.equal(appOff.el('flashcard').classList.contains('anim-enter'), false);
  } finally {
    appOff.cleanup();
  }

  // 情境 B：設定開啟動畫但系統偏好減少動態效果 → 仍不加動畫 class
  const appReduce = await mountApp({
    words: [makeWord({ id: 'b1', word: 'alpha' }), makeWord({ id: 'b2', word: 'beta' })],
    animations: true,
    reducedMotion: true,
  });
  try {
    await appReduce.el('flashcard').click();
    assert.equal(appReduce.el('flashcard').classList.contains('anim-flip'), false);
    await appReduce.el('remember-btn').click();
    assert.equal(appReduce.el('front-plant').classList.contains('plant-grow'), false);
  } finally {
    appReduce.cleanup();
  }

  // 情境 C：設定開啟且系統未減少動態 → 翻卡套用 anim-flip，進場套用 plant-grow
  const appOn = await mountApp({
    words: [makeWord({ id: 'c1', word: 'alpha' }), makeWord({ id: 'c2', word: 'beta' })],
    animations: true,
    reducedMotion: false,
  });
  try {
    assert.equal(appOn.el('front-plant').classList.contains('plant-grow'), true);
    await appOn.el('flashcard').click();
    assert.equal(appOn.el('flashcard').classList.contains('anim-flip'), true);
  } finally {
    appOn.cleanup();
  }
});

test('T-007 AC-09: 20 張到期顯示分段進度條，21 張到期改成單一長條且進度正確', async () => {
  const words20 = Array.from({ length: 20 }, (_, i) => makeWord({
    id: `w20-${i + 1}`,
    word: `word${i + 1}`,
    due: '2027-01-10',
  }));
  const app20 = await mountApp({ words: words20 });
  try {
    assert.equal(app20.el('progress-track').dataset.style, 'segmented');
    assert.equal(app20.el('progress-segments').classList.contains('hidden'), false);
    assert.equal(app20.el('progress-segments').children.length, 20);
    assert.equal(app20.el('progress-segments').children.filter((c) => c.classList.contains('done')).length, 0);

    await app20.el('remember-btn').click();
    await app20.el('remember-btn').click();
    await app20.el('remember-btn').click();
    assert.equal(app20.el('progress-track').dataset.style, 'segmented');
    assert.equal(app20.el('progress-segments').children.length, 20);
    assert.equal(app20.el('progress-segments').children.filter((c) => c.classList.contains('done')).length, 3);
    assert.equal(app20.el('progress-track').getAttribute('aria-valuenow'), '15');
  } finally {
    app20.cleanup();
  }

  const words21 = Array.from({ length: 21 }, (_, i) => makeWord({
    id: `w21-${i + 1}`,
    word: `word${i + 1}`,
    due: '2027-01-10',
  }));
  const app21 = await mountApp({ words: words21 });
  try {
    assert.equal(app21.el('progress-track').dataset.style, 'bar');
    assert.equal(app21.el('progress-segments').classList.contains('hidden'), true);
    assert.equal(app21.el('progress-segments').children.length, 0);

    await app21.el('remember-btn').click();
    await app21.el('remember-btn').click();
    await app21.el('remember-btn').click();
    assert.equal(app21.el('progress-track').dataset.style, 'bar');
    assert.equal(app21.el('progress-fill').style.width, '14%');
    assert.equal(app21.el('progress-track').getAttribute('aria-valuenow'), '14');
  } finally {
    app21.cleanup();
  }
});

test('T-007 AC-10: 完成畫面取今日複習最高 5 盆與正確記得／忘了數（重開 App 仍一致）；未複習過時不顯示 0 個', async () => {
  // 7 個字今天到期（getDueWords 依等級由低到高排序：3, 4, 5, 6, 7, 8, 9）
  // 前 2 個按忘了（回 2）、後 5 個按記得（升為 6, 7, 8, 9, 10）
  const due7 = [
    makeWord({ id: 'd1', word: 'sprout', level: 3, due: '2027-01-10' }),
    makeWord({ id: 'd2', word: 'harbor', level: 4, due: '2027-01-10' }),
    makeWord({ id: 'd3', word: 'willow', level: 5, due: '2027-01-10' }),
    makeWord({ id: 'd4', word: 'pebble', level: 6, due: '2027-01-10' }),
    makeWord({ id: 'd5', word: 'clover', level: 7, due: '2027-01-10' }),
    makeWord({ id: 'd6', word: 'orchid', level: 8, due: '2027-01-10' }),
    makeWord({ id: 'd7', word: 'bonsai', level: 9, due: '2027-01-10' }),
  ];
  const gh = createMockGitHubFetch(due7);
  const app1 = await mountApp({ mockGitHub: gh });
  let savedStorage;
  try {
    await app1.el('forgot-btn').click();
    await app1.el('forgot-btn').click();
    for (let i = 0; i < 5; i += 1) {
      await app1.el('remember-btn').click();
    }
    await flushPromises(40);

    assert.equal(app1.el('done-view').classList.contains('hidden'), false);
    assert.equal(app1.el('done-title').textContent, '今天的單字都看完了');
    assert.equal(app1.el('done-summary').textContent, '7 個字，記得 5 個，2 個明天再見。');
    assert.equal(app1.el('done-garden').dataset.plantCount, '5');
    assert.equal(app1.el('done-garden').dataset.hasReviewed, 'true');

    // 檢查 5 盆植物依等級由高到低為 10, 9, 8, 7, 6
    const gardenLevels = [...app1.el('done-garden').innerHTML.matchAll(/data-plant-level="(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(gardenLevels, [10, 9, 8, 7, 6]);
    savedStorage = app1.storage;
  } finally {
    app1.cleanup();
  }

  // 重開 App（沿用同一遠端資料與 storage）：進完成畫面，盆栽與數字仍然完全正確
  const appReopen = await mountApp({ mockGitHub: gh, storage: savedStorage });
  try {
    assert.equal(appReopen.el('done-view').classList.contains('hidden'), false);
    assert.equal(appReopen.el('done-title').textContent, '今天的單字都看完了');
    assert.equal(appReopen.el('done-summary').textContent, '7 個字，記得 5 個，2 個明天再見。');
    assert.equal(appReopen.el('done-garden').dataset.plantCount, '5');
    const reopenLevels = [...appReopen.el('done-garden').innerHTML.matchAll(/data-plant-level="(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(reopenLevels, [10, 9, 8, 7, 6]);
  } finally {
    appReopen.cleanup();
  }

  // 當天沒有到期的字且今天沒複習過任何字
  const futureOnly = [
    makeWord({ id: 'f1', word: 'future', level: 5, due: '2027-01-20', lastReviewed: '2027-01-05' }),
  ];
  const appNone = await mountApp({ words: futureOnly });
  try {
    assert.equal(appNone.el('done-view').classList.contains('hidden'), false);
    assert.equal(appNone.el('done-title').textContent, '今天沒有要複習的字');
    assert.doesNotMatch(appNone.el('done-summary').textContent, /0\s*個/, '今天沒複習過時不可顯示 0 個');
    assert.equal(appNone.el('done-garden').dataset.plantCount, '1');
    assert.equal(appNone.el('done-garden').dataset.hasReviewed, 'false');
    assert.equal(countOccurrences(appNone.el('done-garden').innerHTML, '<svg'), 1);
  } finally {
    appNone.cleanup();
  }

  // 純函式單元驗證：未複習與全部記得皆不出現「0 個」
  const emptyData = computeDoneGardenData([], '2027-01-10');
  assert.equal(emptyData.title, '今天沒有要複習的字');
  assert.equal(emptyData.plants.length, 1);
  assert.doesNotMatch(emptyData.summary, /0\s*個/);

  const allRememberedData = computeDoneGardenData([
    makeWord({ id: 'r1', word: 'alpha', level: 4, lastReviewed: '2027-01-10' }),
    makeWord({ id: 'r2', word: 'beta', level: 6, lastReviewed: '2027-01-10' }),
    makeWord({ id: 'r3', word: 'gamma', level: 8, lastReviewed: '2027-01-10' }),
  ], '2027-01-10');
  assert.equal(allRememberedData.summary, '3 個字，全部記得。');
  assert.doesNotMatch(allRememberedData.summary, /0\s*個/);
});

test('T-007 AC-12 & 規格守衛: 無 light-dark()、SVG 類別專屬前綴不外洩、無殘留舊配色、無外部字型圖片、sw.js 快取已更新', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');
  const sw = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
  const skySvg = renderSkySvg();

  // 無 light-dark()（iOS 相容性要求）
  assert.doesNotMatch(css, /light-dark\s*\(/i, 'styles.css 不可使用 light-dark()');
  assert.doesNotMatch(html, /light-dark\s*\(/i, 'index.html 不可使用 light-dark()');

  // PR #14 審查修正守衛：placeholder 明確設色與 opacity:1、表格儲存格不拆字、焦點框不埋在天空下
  assert.match(css, /input::placeholder[\s\S]*?opacity:\s*1\s*;/, 'styles.css 應明確設定 ::placeholder 的 opacity: 1');
  assert.match(css, /\.markdown-body\s+th\s*,\s*\.markdown-body\s+td\s*\{[^}]*overflow-wrap:\s*normal/m, '表格儲存格不可套用 overflow-wrap: anywhere');
  assert.match(css, /\.flashcard:focus-visible::after/, '卡片焦點框應繪於天空上方');

  // 風景 SVG 無內嵌 <style> 或全域 .a~.e，皆使用 plant-sky-* 專屬前綴
  assert.doesNotMatch(skySvg, /<style/i, '風景 SVG 不可內嵌全域 <style>');
  assert.ok(skySvg.includes('plant-sky-sun-disc'));
  assert.ok(skySvg.includes('plant-sky-hill-far'));
  assert.ok(skySvg.includes('plant-sky-hill-mid'));
  assert.ok(skySvg.includes('plant-sky-hill-near'));

  // index.html meta 標籤
  assert.match(html, /theme-color"\s+content="#9fdcdf"\s+media="\(prefers-color-scheme:\s*light\)"/i);
  assert.match(html, /theme-color"\s+content="#0e2136"\s+media="\(prefers-color-scheme:\s*dark\)"/i);
  assert.match(html, /apple-mobile-web-app-status-bar-style"\s+content="default"/i);
  assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/i, '不可載入外部字型');
  assert.doesNotMatch(css, /@import\s+url|fonts\.googleapis\.com|url\(["']?https?:/i, '不可載入外部字型或圖片');

  // 無殘留舊配色
  for (const oldHex of ['#0F766E', '#CCFBF1', '#14B8A6', '#5EEAD4', '#10B981', '#F97316', '#3B82F6', '#F5F5F7', '#0B0F14', '#151B23']) {
    assert.ok(!css.toUpperCase().includes(oldHex), `styles.css 不應殘留舊配色 ${oldHex}`);
  }

  // sw.js 已更新快取版本（v6 以上）並加入 js/plant.js，且維持不快取 api.github.com 與 dict/
  const swVerMatch = sw.match(/vocab-app-shell-v(\d+)/);
  assert.ok(swVerMatch && Number(swVerMatch[1]) >= 6, 'sw.js 快取版本應為 v6 或以上');
  assert.ok(sw.includes('./js/plant.js'), 'sw.js 應預先快取 ./js/plant.js');
  assert.ok(sw.includes("url.hostname === 'api.github.com'"));
  assert.ok(!sw.includes('./dict/'));
});
