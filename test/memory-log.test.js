'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryLog } = require('../lib/memory-log');
const api = require('../api');

function fixture() {
  const settings = new Map();
  let now = Date.UTC(2026, 10, 29, 10),
    rss = 100;
  const sample = () => ({
    rss: rss * 1024 ** 2,
    heapUsed: 32 * 1024 ** 2,
    heapTotal: 48 * 1024 ** 2,
    external: 10 * 1024 ** 2,
    arrayBuffers: 4 * 1024 ** 2,
  });
  return {
    settings,
    start: () => new MemoryLog(settings, () => now, sample),
    advance: (ms) => {
      now += ms;
    },
    rss: (value) => {
      rss = value;
    },
  };
}
test('a fresh process recovers the last checkpoint without running the shutdown hook', () => {
  const f = fixture(),
    first = f.start();
  first.record('history-start');
  f.rss(116);
  first.record('plan-start'); // immediate checkpoint, even before the first normal save
  first.record('plan-done'); // still buffered when the process disappears
  const next = f.start();
  const saved = api.getMemoryLog({ homey: { app: { memoryLog: next } } }).runs[1];
  assert.equal(saved.stopped, false);
  assert.deepEqual(
    saved.events.map((row) => row[1]),
    ['start', 'history-start', 'plan-start'],
  );
  assert.deepEqual(
    saved.minutes[0].slice(2),
    [116, 32, 48, 10, 4].map((m) => m * 1024),
  );
  next.record('stop');
  next.record('solar-done');
  const last = f.start();
  assert.deepEqual(
    last.report().runs.map((run) => run.stopped),
    [false, true, false],
  );
  assert.equal(last.report().runs[1].events.at(-1)[1], 'stop');
  assert.deepEqual(
    f
      .start()
      .report()
      .runs.slice(1)
      .map((run) => run.id),
    [last.run.id, next.run.id],
  );
});
test('routine sampling uses one settings write per minute and retains bounded evidence', () => {
  const f = fixture();
  let writes = 0;
  f.settings.set = (key, value) => {
    writes++;
    return Map.prototype.set.call(f.settings, key, value);
  };
  const log = f.start();
  for (let i = 0; i < 10; i++) log.record('cpuwarn', { count: i, limit: 10 });
  const before = writes;
  for (let i = 0; i < 1440; i++) {
    f.advance(60000);
    f.rss(104);
    log.record('history-start');
    log.record('history-done');
    f.rss(101);
    log.record('plan-start');
    log.record('plan-done');
  }
  assert.equal(writes - before, 1440);
  const archived = f.start().report().runs[1];
  assert.equal(archived.minutes.length, 120);
  assert.equal(archived.minutes.at(-1)[2], 104 * 1024);
  assert.equal(archived.cpuMinutes.length, 180);
  assert.equal(archived.events.length, 64);
  assert.equal(archived.warnings.length, 8);
  assert.deepEqual(archived.warnings[0].slice(7), [2, 10]);
  assert.ok(Buffer.byteLength(JSON.stringify(archived)) < 24 * 1024);
});
test('CPU totals survive restart, include failed work and exclude work between operations', () => {
  const settings = new Map();
  let time = 60000,
    us = 100;
  const log = new MemoryLog(
    settings,
    () => time,
    () => ({}),
    { readCpu: () => us },
  );
  log.record('history-start');
  us += 6500;
  log.record('history-done');
  us += 90000;
  log.record('history-start');
  us += 2500;
  log.record('history-error');
  log.record('plan-start');
  time += 60000;
  us += 13000;
  log.record('plan-done');
  log.record('cpuwarn', { count: 1, limit: 12 });
  const archived = new MemoryLog(settings).report().runs[1];
  assert.deepEqual(archived.cpuMinutes, [
    { at: 60000, historyUs: 9000 },
    { at: 120000, planUs: 13000, warnings: 1 },
  ]);
});
test('unavailable CPU measurement leaves timings absent and keeps warning evidence', () => {
  const log = new MemoryLog(
    new Map(),
    () => 60000,
    () => ({}),
    {
      readCpu: () => {
        throw Error('unavailable');
      },
    },
  );
  log.record('plan-start');
  log.record('plan-done');
  log.record('cpuwarn');
  assert.deepEqual(log.run.cpuMinutes, [{ at: 60000, warnings: 1 }]);
  assert.equal(log.writeFailed, false);
});
test('a failed archive write preserves the old session and retries on the next sample', () => {
  const f = fixture(),
    first = f.start();
  first.record('house-error');
  const set = f.settings.set.bind(f.settings);
  f.settings.set = () => {
    throw Error('synthetic store failure');
  };
  const second = f.start();
  assert.equal(second.report().writeFailed, true);
  assert.equal(second.report().runs[1].events.at(-1)[1], 'house-error');
  f.settings.set = set;
  second.record('history-start');
  assert.equal(second.report().writeFailed, false);
  assert.equal(f.start().report().runs[2].id, first.run.id);
});
test('rotation is idempotent when a process exits between updating the archive and current run', () => {
  const f = fixture(),
    first = f.start();
  const set = f.settings.set.bind(f.settings);
  f.settings.set = (key, value) => {
    if (key === 'memoryLogCurrentV1') throw Error();
    return set(key, value);
  };
  assert.equal(f.start().report().writeFailed, true);
  f.settings.set = set;
  assert.deepEqual(
    f
      .start()
      .report()
      .runs.slice(1)
      .map((r) => r.id),
    [first.run.id],
  );
});
test('invalid settings do not block a new session and reads tolerate storage failure', () => {
  const f = fixture();
  f.settings.set('memoryLogCurrentV1', 'broken');
  f.settings.set('memoryLogPreviousV1', '{}');
  const log = f.start();
  assert.equal(log.report().runs.length, 1);
  f.settings.get = () => {
    throw Error();
  };
  assert.equal(log.report().readFailed, true);
  assert.equal(log.report().runs[0].id, log.run.id);
});

test('Homey can lose process metrics while V8 heap and lifetime peak remain readable', () => {
  const settings = new Map();
  let used = 4 * 1024,
    peak = 120 * 1024,
    native = null;
  const measure = () => {
    if (!native) throw Error('uv_resident_set_memory');
    return native;
  };
  const options = {
    heap: () => ({ used_heap_size: used, total_heap_size: 8192, external_memory: 0 }),
    resources: () => ({ maxRSS: peak }),
  };
  const log = new MemoryLog(settings, () => 123, measure, options);
  assert.deepEqual(log.run.events[0].slice(2, 7), [null, 4, 8, 0, null]);
  used = 2048;
  log.record('plan-start');
  assert.equal(log.run.minutes[0][3], 4);
  peak += 16 * 1024;
  log.record('plan-done');
  const prior = JSON.parse(settings.get('memoryLogCurrentV1'));
  assert.equal(prior.events.at(-1)[9], 136 * 1024);
  assert.equal(prior.events.at(-1)[1], 'plan-done');
  native = { rss: 1000, heapUsed: 0 };
  log.record('memwarn', { count: 1, limit: 5 });
  native = null;
  log.record('stop');
  assert.equal(log.run.minutes[0][2], 1);
  const restored = new MemoryLog(settings).report().runs[1];
  assert.deepEqual(restored.warnings[0].slice(7, 9), [1, 5]);
  assert.deepEqual(restored.events.at(-1).slice(2, 7), [null, 2, 8, 0, null]);
  assert.equal(restored.stopped, true);
});
test('events and warnings survive restart with no readable memory source', () => {
  const settings = new Map();
  const unavailable = () => {
    throw Error('unavailable');
  };
  const log = new MemoryLog(settings, Date.now, unavailable, {
    heap: unavailable,
    resources: unavailable,
  });
  log.record('cpuwarn', { count: 2, limit: 7 });
  assert.equal(log.report().writeFailed, false);
  const previous = new MemoryLog(settings).report().runs[1];
  assert.deepEqual(
    previous.events.map((row) => row[1]),
    ['start', 'cpuwarn'],
  );
  assert.deepEqual(previous.warnings[0].slice(2), [null, null, null, null, null, 2, 7]);
});
