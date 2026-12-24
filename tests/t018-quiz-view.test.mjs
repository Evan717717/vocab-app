/**
 * T-018 審查 4、5：小考畫面的連點保護與「沒有可考的字」
 * 用最小的假 DOM，只使用自編假資料。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.capture = {};
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.textContent = '';
    this.value = '';
    const has = (n) => this.className.split(' ').includes(n);
    this.classList = {
      add: (n) => { if (!has(n)) this.className += ` ${n}`; },
      remove: (n) => { this.className = this.className.split(' ').filter((c) => c !== n).join(' '); },
    };
  }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(type, fn, capture) { (capture ? this.capture : this.listeners)[type] = fn; }
  setAttribute() {}
  removeAttribute() {}
  focus() {}
  scrollIntoView() {}
  remove() {}
  get firstElementChild() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; }
  all() { return this.children.flatMap((c) => (c instanceof Node ? [c, ...c.all()] : [])); }
  querySelectorAll() { return this.all().filter((n) => n.tag === 'button' || n.tag === 'input'); }
  find(cls) { return this.all().find((n) => n.className.split(' ').includes(cls)); }
}

globalThis.document = { createElement: (tag) => new Node(tag) };
const { createQuizView } = await import('../js/quiz-view.js');

const TODAY = '2026-12-24';
const makeWord = (id) => ({ id, word: `zorb${id}`, pos: ['n.'], meaning: `中文${id}`, example: '', lastReviewed: TODAY, level: 3 });

function setup(t) {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let words = [makeWord('a'), makeWord('b')];
  let exits = 0;
  const root = new Node('section');
  const view = createQuizView({
    root,
    getWords: () => words,
    getSenses: () => null,
    isSoundOn: () => false,
    shouldAnimate: () => false,
    onExit: () => { exits += 1; view.stop(); },
  });
  /** 模擬指標點擊：先過 capture 階段的保護 */
  const tap = (node) => {
    let blocked = false;
    root.capture.click({ detail: 1, preventDefault: () => { blocked = true; }, stopPropagation() {} });
    if (!blocked) node.listeners.click({ detail: 1 });
    return !blocked;
  };
  view.start(TODAY);
  return {
    root, tap, wait: (ms) => { now += ms; }, remove: () => { words = []; }, exits: () => exits,
  };
}

test('審查 5：間隔 200ms 的連點不會答掉第 1 題；停手後可以作答', (t) => {
  const s = setup(t);
  const option = s.root.find('quiz-option');
  s.wait(200);
  assert.equal(s.tap(option), false);
  s.wait(200);
  assert.equal(s.tap(option), false);
  s.wait(360);
  assert.equal(s.tap(option), true);
});

test('審查 5：一直連點最多擋 1.2 秒', (t) => {
  const s = setup(t);
  const option = s.root.find('quiz-option');
  let tries = 0;
  do { s.wait(200); tries += 1; } while (!s.tap(option) && tries < 20);
  assert.equal(tries, 6);
});

test('審查 4：字全被刪掉後按「再考一次」直接回今日完成', (t) => {
  const s = setup(t);
  s.wait(400);
  s.tap(s.root.find('quiz-option'));
  s.remove();
  s.wait(400);
  s.tap(s.root.find('quiz-next'));
  assert.equal(s.exits(), 0, '已作答過，先看成績');
  s.wait(400);
  s.tap(s.root.find('quiz-again'));
  assert.equal(s.exits(), 1);
  assert.equal(s.root.children.length, 0);
});
