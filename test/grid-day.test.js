'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { pack } = require('../lib/packed-history');
const { GridDay } = require('../lib/energy/grid-day');
const { SigenergyReader } = require('../lib/modbus');
const { getGridDay } = require('../api');
const T = Date.parse('2026-11-21T23:55:00Z'),
  DAY = 86400000;

function tempDirectory(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'grid-hours-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('raw ten-second readings survive restart and yield observed extrema and means within 24 hours', async (t) => {
  const directory = tempDirectory(t);
  const settings = new Map();
  let now = T;
  const read = () => new GridDay(settings, () => now, directory);
  let store = read();
  const add = (offset, amps, frequencyHz = 50) => {
    now = T + offset;
    store.append('site', { amps, frequencyUnit: 1, frequencyHz }, now);
  };
  add(0, [0, 5, 15]);
  add(0, [100, 0, 0]);
  add(10000, [7, null, 0], null);
  add(20000, [2, 10, 5], 50.02);
  add(600000, [1, 11, 8]);
  store.flush();
  store = read();
  assert.deepEqual(store.report('site').bins[0], { t: T, count: 3, min: 0, max: 7, mean: 3 });
  assert.deepEqual(store.report('site', 'amps', 1).bins[0], {
    t: T,
    count: 2,
    min: 5,
    max: 10,
    mean: 7.5,
  });
  assert.throws(() => store.report('site', 'frequencyHz'), /mätserie/); // Older inverter samples never become gateway Hz.
  assert.equal(store.report('site').bins.length, 2);
  assert.equal(store.report('other').bins.length, 0);
  assert.equal(store.report('site', 'volts', 1).phaseCurrentSamples, 3);
  assert.equal(store.report('other', 'volts', 1).phaseCurrentSamples, 0);
  assert.throws(() => store.report('site', 'bad'), /mätserie/);
  settings.set('gridPhaseCurrent', { binding: 'site', profile: 'gateway', frequencyUnit: 1 });
  const result = await getGridDay({
    homey: { app: { gridDay: store }, settings },
    body: { metric: 'amps', phase: 0 },
  });
  assert.equal(result.profile, 'gateway');
  assert.equal(result.bins[0].max, 7);
  now = T + DAY + 10000;
  assert.equal(store.report('site').bins[0].count, 1);
  add(DAY + 10000, [3, 4, 5]);
  store.flush();
  store = read();
  assert.deepEqual(
    store.report('site').bins.map((b) => b.mean),
    [2, 1, 3],
  );
  now += DAY;
  store.flush();
  assert.deepEqual(read().report('site').bins, []);
  for (const name of fs.readdirSync(directory))
    assert.deepEqual(JSON.parse(gunzipSync(fs.readFileSync(join(directory, name)))), []);
});

test('grid mode and sampled grid alarms follow the source, actual timestamps and gaps', () => {
  const store = new GridDay(new Map(), () => T + 90000);
  const add = (s, gridMode, gridAlarms) =>
    store.append('site', { gridMode, gridAlarms }, T + s * 1000);
  add(0, 0, 0);
  add(10, 0, 0);
  add(20, 0, 16);
  add(30, 1, 16);
  add(40, 1, null);
  add(70, 2, 0);
  store.append('other', { gridMode: 0, gridAlarms: 32 }, T + 80000);
  const { events, bins } = store.report('site');
  assert.deepEqual(bins, []);
  assert.deepEqual(
    events.map((e) => [(e.at - T) / 1000, e.mode, e.alarms, e.resumed]),
    [
      [0, 0, 0, true],
      [20, 0, 16, false],
      [30, 1, 16, false],
      [40, 1, null, false],
      [70, 2, 0, true],
    ],
  );
});

test('unsupported voltage or power blocks leave current-only firmware usable', async () => {
  const r = new SigenergyReader({ host: 'example.invalid', unitId: 247 });
  r.read = async (addr) => {
    if (addr === 30004) return [1, 0, 0, 0, 0, 1];
    if (addr === 30292) return [0, 0, 0x7fff, 0xffff, 0, 150];
    throw Error('unsupported');
  };
  const d = await r.gatewayPhases();
  assert.deepEqual(d.amps, [0, null, 1.5]);
  assert.deepEqual(d.volts, [null, null, null]);
  assert.deepEqual(d.activeKW, [null, null, null]);
  assert.equal(d.gridMode, 1);
  assert.equal(d.gridAlarms, null);
});

test('the V2.9 temperature word and reserved words cannot masquerade as gateway phase voltages', async () => {
  const r = new SigenergyReader({ host: 'example.invalid', unitId: 247 });
  r.read = async (addr) =>
    addr === 30004
      ? [1, 0, 0, 0, 0, 0]
      : addr === 30286
        ? [121, 65535, 65535, 65535, 65535, 65535, 0, 613, 0, 584, 0, 420]
        : Array(12).fill(0);
  const data = await r.gatewayPhases();
  assert.deepEqual(data.volts, [null, null, null]);
  assert.deepEqual(data.amps, [6.13, 5.84, 4.2]);
});

test('a checkpoint keeps cold gateway payloads in storage and reports load them on demand', (t) => {
  const storage = new Map();
  let at = T;
  const grid = new GridDay(storage, () => at, tempDirectory(t));
  grid.append('site', { amps: [2, 0, 0] }, at);
  grid.flush();
  at += 3600000;
  grid.append('site', { amps: [3, 0, 0] }, at);
  const previous = grid.hours[Math.floor(T / 3600000) % 24];
  assert.equal(previous.rows, null);
  assert.equal(Object.hasOwn(previous, 'stored'), false);
  const reads = t.mock.method(grid.files, 'read');
  assert.deepEqual(
    grid.report('site').bins.map((b) => b.mean),
    [2, 3],
  );
  assert.deepEqual(
    reads.mock.calls.map((call) => call.arguments),
    [[23]],
  );
  assert.equal(previous.rows, null);
});

test('grid event order and extrema survive a wrapped hour and repeated reports', (t) => {
  const directory = tempDirectory(t);
  const hour = 3600000;
  const end = Date.UTC(2026, 10, 28, 12, 20);
  const times = [end - 24 * hour + 10000, end - 3600000, end - 10000, end];
  const raw = new Map();
  let now = times[0];
  const store = new GridDay(raw, () => now, directory);
  for (const [i, at] of times.entries()) {
    now = at;
    store.append('site', { amps: [i, 0, 0], gridMode: i % 2 }, at);
    store.flush();
  }
  for (const grid of [store, new GridDay(raw, () => now, directory)]) {
    const first = grid.report('site');
    assert.deepEqual(
      first.events.map((e) => e.at),
      times,
    );
    assert.equal(first.phaseCurrentSamples, 4);
    assert.equal(Math.max(...first.bins.map((b) => b.max)), 3);
    assert.deepEqual(grid.report('site'), first);
    assert.ok(grid.hours.filter((h) => h.rows?.length).length <= 1);
  }
});

test('migrate one cold hour per checkpoint, keep the file after interrupted cleanup and retry a failed commit', (t) => {
  const dir = tempDirectory(t);
  const now = Date.UTC(2026, 10, 21, 12);
  const row = (hour) => ({
    at: now - (12 - hour) * 3600000,
    binding: 'site',
    data: { amps: [hour, 0, 0] },
  });
  const raw = new Map([
    ['gridDayHour10', [row(10)]],
    ['gridDayHour11', pack([row(11)])],
  ]);
  const storage = { get: (k) => raw.get(k), set: (k, v) => raw.set(k, v) };
  const boot = () => new GridDay(storage, () => now, dir);
  let grid = boot();
  const original = grid.report('site');
  grid.flush();
  assert.equal(raw.get('gridDayHour10'), null);
  assert.equal(raw.get('gridDayHour11').encoding, 'gzip-json-v1');
  assert.deepEqual(boot().report('site'), original);
  const set = storage.set;
  storage.set = () => {
    throw Error('settings unavailable');
  };
  assert.throws(() => grid.flush(), /settings unavailable/);
  assert.equal(raw.get('gridDayHour11').encoding, 'gzip-json-v1');
  storage.set = set;
  grid = boot();
  assert.deepEqual(grid.report('site'), original);
  grid.flush();
  assert.equal(raw.get('gridDayHour11'), null);
  grid.append('site', row(12).data, now);
  const report = grid.report('site');
  const originalRename = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', () => {
    throw Error('disk failure');
  });
  assert.throws(() => grid.flush(), /Cannot commit gateway history hour 12/);
  assert.deepEqual(grid.report('site'), report);
  assert.deepEqual(boot().report('site'), original);
  rename.mock.mockImplementation(originalRename);
  storage.set = () => {
    throw Error('unexpected settings write');
  };
  grid.flush();
  assert.deepEqual(boot().report('site'), report);
  assert.equal(fs.readdirSync(dir).length, 3);
  assert.deepEqual(JSON.parse(gunzipSync(fs.readFileSync(grid.files.path(12)))), [row(12)]);
});
