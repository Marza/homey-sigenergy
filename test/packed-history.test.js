'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { historySettings, pack, unpack } = require('../lib/packed-history');
const { HistoryStore } = require('../lib/history');
const { getHistoryOverview } = require('../api');

test('first commit packs a legacy snapshot atomically and keeps all committed quarters across restart', () => {
  const raw = new Map();
  const now = Date.now();
  const legacy = new HistoryStore(raw, () => now);
  legacy.append({ gridW: 200 }, now);
  legacy.flush();
  const before = legacy.export();
  const settings = historySettings(raw);
  const migrated = new HistoryStore(settings, () => now);
  migrated.event('test');
  const stored = raw.get('historyState');
  assert.equal(stored.encoding, 'quarter-hours-v1');
  assert.equal(stored.slots, undefined);
  assert.equal(settings.get('historyState').slots.length, 1);
  const restart = new HistoryStore(settings, () => now);
  assert.deepEqual(restart.export().slots, before.slots);
  assert.equal(
    getHistoryOverview({ homey: { app: { history: restart } } }).slotCount,
    before.slots.length,
  );
  raw.set('quarterMeta-' + stored.meta.bank, { ...pack({}), data: 'broken' });
  assert.throws(() => new HistoryStore(settings));
  assert.equal(raw.get('quarterMeta-' + stored.meta.bank).data, 'broken');
});
test('invalid encoding and oversized decoded lengths are rejected before use', () => {
  const value = pack({ n: 1 });
  assert.deepEqual(unpack(value), { n: 1 });
  for (const changes of [
    { encoding: 'unknown' },
    { bytes: 9e9 },
    { bytes: 1 },
    { bytes: value.bytes + 1 },
  ])
    assert.throws(() => unpack({ ...value, ...changes }));
});

test('a committed snapshot is detached and a later settings replacement remains visible', () => {
  const now = Date.now();
  const raw = new Map();
  const store = new HistoryStore(historySettings(raw), () => now);
  store.append({ gridW: 111 }, now);
  const next = store.flush();
  const saved = historySettings(raw).get('historyState');
  const expected = next.slots[0].sum.gridW;
  next.slots[0].sum.gridW = -1;
  assert.equal(store.getSlots()[0].sum.gridW, expected);
  const legacy = saved;
  legacy.slots[0].sum.gridW = 456;
  raw.set('historyState', legacy);
  const slots = store.getSlots();
  assert.equal(slots[0].sum.gridW, 456);
  slots[0].sum.gridW = 0;
  assert.equal(raw.get('historyState').slots[0].sum.gridW, 456);
});
