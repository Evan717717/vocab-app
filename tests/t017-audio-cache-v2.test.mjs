import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AUDIO_IDB_NAME,
  LEGACY_AUDIO_IDB_NAME,
  createIndexedDBAudioStore,
} from '../js/audio.js';

function fakeFactory({ deleteThrows = false } = {}) {
  const deleted = [];
  const opened = [];
  const requests = [];
  return {
    deleted,
    opened,
    requests,
    open(name) {
      opened.push(name);
      const req = {};
      queueMicrotask(() => req.onerror?.());
      return req;
    },
    deleteDatabase(name) {
      if (deleteThrows) throw new Error('blocked');
      deleted.push(name);
      const req = {};
      requests.push(req);
      return req;
    },
  };
}

test('T-017：新庫名稱為 v2，建立時刪除舊庫', () => {
  assert.equal(AUDIO_IDB_NAME, 'vocab_app_audio_v2');
  const factory = fakeFactory();
  createIndexedDBAudioStore({ idbFactory: factory });
  assert.deepEqual(factory.deleted, [LEGACY_AUDIO_IDB_NAME]);
});

test('T-017：刪舊庫丟出錯誤或沒有回應時，新庫照常使用', async () => {
  for (const factory of [fakeFactory({ deleteThrows: true }), fakeFactory()]) {
    const store = createIndexedDBAudioStore({ idbFactory: factory });
    await store.putAudio('a', new ArrayBuffer(4));
    assert.ok(await store.getAudio('a'));
    assert.deepEqual(factory.opened, [AUDIO_IDB_NAME]);
  }
});

test('T-017：清除錄音時再刪一次舊庫', async () => {
  const factory = fakeFactory();
  const store = createIndexedDBAudioStore({ idbFactory: factory });
  await store.clearAll();
  assert.deepEqual(factory.deleted, [LEGACY_AUDIO_IDB_NAME, LEGACY_AUDIO_IDB_NAME]);
});

test('T-017：App 快取版本已更新', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.ok(Number(sw.match(/vocab-app-shell-v(\d+)/)[1]) >= 15);
});
