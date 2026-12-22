import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_INTERVALS,
  addDays,
  getDueWords,
  mergeWords,
  reviewWord,
} from '../js/scheduler.js';
import { base64ToUtf8, utf8ToBase64 } from '../js/github.js';
import { renderMarkdown } from '../js/markdown.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const samplePath = path.resolve(__dirname, '../samples/words.sample.json');
const sampleWords = JSON.parse(fs.readFileSync(samplePath, 'utf8'));

function findSample(wordName) {
  const found = sampleWords.find((w) => w.word === wordName);
  assert.ok(found, `Expected "${wordName}" in samples/words.sample.json`);
  return structuredClone(found);
}

test('AC-01: subsidy (level 3, due 2027-01-08) on 2027-01-10 -> remember => level 4, due 2027-01-15', () => {
  const subsidy = findSample('subsidy');
  assert.equal(subsidy.level, 3);
  assert.equal(subsidy.due, '2027-01-08');

  const updated = reviewWord(subsidy, 'remember', '2027-01-10', {
    nowIso: '2027-01-10T09:00:00+08:00',
  });

  assert.equal(updated.level, 4);
  assert.equal(updated.due, '2027-01-15');
  assert.equal(updated.lastReviewed, '2027-01-10');
  assert.equal(updated.updatedAt, '2027-01-10T09:00:00+08:00');
  // 確認不修改原物件
  assert.equal(subsidy.level, 3);
});

test('AC-02: foible (level 6, due 2027-01-01) on 2027-01-10 -> forgot => level 2, due 2027-01-11', () => {
  const foible = findSample('foible');
  assert.equal(foible.level, 6);
  assert.equal(foible.due, '2027-01-01');

  const updated = reviewWord(foible, 'forgot', '2027-01-10', {
    nowIso: '2027-01-10T09:05:00+08:00',
  });

  assert.equal(updated.level, 2);
  assert.equal(updated.due, '2027-01-11');
  assert.equal(updated.lastReviewed, '2027-01-10');
});

test('AC-03: affection (level 10, due 2026-12-01) on 2027-01-10 -> remember => level 10, due 2028-10-10', () => {
  const affection = findSample('affection');
  assert.equal(affection.level, 10);
  assert.equal(affection.due, '2026-12-01');

  const updated = reviewWord(affection, 'remember', '2027-01-10', {
    nowIso: '2027-01-10T09:10:00+08:00',
  });

  assert.equal(updated.level, 10);
  assert.equal(updated.due, '2028-10-10');
  assert.equal(updated.lastReviewed, '2027-01-10');
});

test('getDueWords excludes level 1, due null, and future due dates, and sorts by level ascending', () => {
  const list = [
    ...structuredClone(sampleWords).reverse(),
    { id: 'lv1', word: 'dormant', level: 1, due: '2026-01-01' },
    { id: 'nullDue', word: 'unscheduled', level: 3, due: null },
    { id: 'future', word: 'tomorrow', level: 2, due: '2027-01-11' },
  ];

  const due = getDueWords(list, '2027-01-10');
  assert.deepEqual(
    due.map((w) => w.word),
    ['subsidy', 'foible', 'affection'],
  );
});

test('mergeWords resolves conflicts by latest updatedAt', () => {
  const remote = [
    { id: 'w1', word: 'alpha', level: 4, updatedAt: '2027-01-10T10:00:00Z' },
    { id: 'w2', word: 'beta', level: 5, updatedAt: '2027-01-10T12:00:00Z' },
  ];
  const localPending = {
    w1: { id: 'w1', word: 'alpha', level: 2, updatedAt: '2027-01-10T11:00:00Z' }, // local newer -> wins
    w2: { id: 'w2', word: 'beta', level: 3, updatedAt: '2027-01-10T11:30:00Z' },  // remote newer -> remote wins
  };

  const merged = mergeWords(remote, localPending);
  assert.equal(merged.find((w) => w.id === 'w1').level, 2);
  assert.equal(merged.find((w) => w.id === 'w2').level, 5);
});

test('addDays handles leap year 2028 accurately and DEFAULT_INTERVALS match SPEC', () => {
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2028-02-29', 1), '2028-03-01');
  assert.deepEqual(DEFAULT_INTERVALS, {
    2: 1,
    3: 2,
    4: 5,
    5: 11,
    6: 25,
    7: 56,
    8: 126,
    9: 284,
    10: 639,
  });
});

test('UTF-8 Base64 codec round-trips Traditional Chinese content cleanly', () => {
  const payload = JSON.stringify(sampleWords);
  const encoded = utf8ToBase64(payload);
  const decoded = base64ToUtf8(encoded);
  assert.equal(decoded, payload);
});

test('renderMarkdown escapes HTML and formats bold, highlight, and tables', () => {
  const md = '**粗體** 與 ==重點== <script>alert(1)</script>\n\n| A | B |\n|---|---|\n| 1 | 2 |';
  const html = renderMarkdown(md);
  assert.ok(html.includes('<strong>粗體</strong>'));
  assert.ok(html.includes('<mark>重點</mark>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('<table>'));
});
