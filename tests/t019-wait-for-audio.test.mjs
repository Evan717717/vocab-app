import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioManager, computeAudioHash, AUDIO_NOTICES } from '../js/audio.js';

function setup({ reject = false } = {}) {
  const plays = [];
  const spoken = [];
  class FakeAudio {
    play() {
      plays.push(this.src);
      if (reject && !this.src.startsWith('data:')) {
        return Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
      }
      return Promise.resolve();
    }
    pause() {}
  }
  const saved = { window: globalThis.window, Utterance: globalThis.SpeechSynthesisUtterance };
  globalThis.window = {
    Audio: FakeAudio,
    speechSynthesis: { getVoices: () => [], cancel() {}, speak: (u) => spoken.push(u.text) },
  };
  globalThis.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
  return {
    spoken,
    real: () => plays.filter((src) => !src.startsWith('data:')),
    restore() {
      globalThis.window = saved.window;
      globalThis.SpeechSynthesisUtterance = saved.Utterance;
    },
  };
}

const ok = () => ({ ok: true, status: 200, async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer; } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const opts = (extra) => ({ token: 't', mode: 'github', lang: 'en-US', ...extra });

async function run(env, fetchImpl, extra = {}, managerExtra = {}) {
  const notices = [];
  const manager = createAudioManager({ fetchImpl, userRetryDelayMs: 5, ...managerExtra });
  manager.speak('alpha', opts({ onNotice: (_m, key) => notices.push(key), ...extra }));
  await wait(80);
  return { manager, notices };
}

test('T-019: 下載失敗會重試，成功後播錄音、不用手機語音', async () => {
  const env = setup();
  let calls = 0;
  try {
    await run(env, async () => {
      calls += 1;
      if (calls < 3) throw new Error('down');
      return ok();
    });
    assert.equal(calls, 3);
    assert.equal(env.real().length, 1);
    assert.equal(env.spoken.length, 0);
  } finally { env.restore(); }
});

test('T-019: 三次都失敗會結束載入、提示重試；再按一次立刻重抓（不受暫停限制）', async () => {
  const env = setup();
  let calls = 0;
  let ended = 0;
  try {
    const { manager, notices } = await run(env, async () => { calls += 1; throw new Error('down'); }, { onEnd: () => { ended += 1; } });
    assert.deepEqual(notices, ['failed']);
    assert.equal(ended, 1);
    assert.equal(env.spoken.length, 0);
    manager.speak('alpha', opts());
    await wait(80);
    assert.equal(calls, 6);
    assert.ok(AUDIO_NOTICES.failed);
  } finally { env.restore(); }
});

test('T-019: 等待中改按別的，晚到的錄音不播出', async () => {
  const env = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    const manager = createAudioManager({
      fetchImpl: async (url) => {
        if (url.includes(computeAudioHash('alpha'))) await gate;
        return ok();
      },
    });
    manager.speak('alpha', opts());
    await wait(10);
    manager.speak('beta', opts());
    await wait(20);
    release();
    await wait(20);
    assert.equal(env.real().length, 1);
  } finally { env.restore(); }
});

test('T-019: 手機擋下自動播放時請使用者再按一次，再按就同步播出', async () => {
  const env = setup({ reject: true });
  try {
    const { manager, notices } = await run(env, async () => ok());
    assert.deepEqual(notices, ['again']);
    assert.equal(env.spoken.length, 0);
    const before = env.real().length;
    manager.speak('alpha', opts());
    assert.equal(env.real().length, before + 1);
  } finally { env.restore(); }
});

test('T-019: 單字庫沒有的字維持立即用手機語音', () => {
  const env = setup();
  try {
    const manager = createAudioManager({ fetchImpl: async () => ok() });
    manager.speak('alpha', opts({ expectRecording: false }));
    assert.deepEqual(env.spoken, ['alpha']);
  } finally { env.restore(); }
});
