'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { QuarterFiles, FILE_FORMAT } = require('../lib/quarter-files');
const { HistoryStore, SLOT_MS: Q } = require('../lib/history');
const { historySettings, pack } = require('../lib/packed-history');
const { getOverview } = require('../widgets/energy-overview/api');

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'quarter-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = new Map(),
    writes = [];
  const settings = {
    get: (key) => data.get(key),
    set: (key, value) => {
      writes.push(key);
      data.set(key, value);
    },
    unset: (key) => data.delete(key),
    getKeys: () => [...data.keys()],
  };
  let now = Date.parse('2026-10-24T23:00:00Z');
  const make = (files) => new HistoryStore(historySettings(settings, files), () => now);
  const old = make();
  const advance = (n = 1) => {
    now += n * Q;
    return now;
  };
  return {
    dir,
    data,
    settings,
    old,
    writes,
    advance,
    now: () => now,
    boot: () => make(new QuarterFiles(settings, dir)),
  };
}

test('migrate a live archive across DST, read mixed storage, then keep settings free of checkpoint writes', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 32; i++) {
    f.old.append({ gridW: 40 + i }, f.advance());
    f.old.flush({ snapshot: false });
  }
  const expected = f.old.export();
  f.data.set('historySlots', [{ t: 0 }]);
  let store = f.boot();
  assert.deepEqual(store.export(), expected);
  store.flush({ snapshot: false, migrate: true });
  assert.deepEqual(f.data.get('historyState'), { encoding: FILE_FORMAT });
  const archive = store.settings.archive;
  const before = archive.files.legacy.size;
  archive.migrateFiles();
  assert.equal(archive.files.legacy.size, before - 4);
  assert.deepEqual(f.boot().export(), expected);
  while (archive.files.legacy.size) archive.migrateFiles();
  assert.deepEqual([...f.data.keys()].sort(), ['historyState', 'quarterFileIdV1']);
  assert.deepEqual(JSON.parse(gunzipSync(fs.readFileSync(archive.files.path('historySlots')))), [
    { t: 0 },
  ]);
  store = f.boot();
  assert.deepEqual(store.export(), expected);
  const homey = { app: { history: store }, settings: f.settings };
  assert.equal(getOverview({ homey }, f.now()).values.historyState.slots.at(-1).t, f.now());
  const hourly = fs
    .readdirSync(join(f.dir, 'quarters-' + f.data.get('quarterFileIdV1')))
    .filter((k) => k.startsWith('quarterHour-'));
  assert.ok(hourly.length >= 8);
  for (const name of hourly) {
    const rows = JSON.parse(
      gunzipSync(fs.readFileSync(join(f.dir, 'quarters-' + f.data.get('quarterFileIdV1'), name))),
    );
    assert.ok(rows.length >= 1 && rows.length <= 4);
    assert.ok(rows.every((r) => Math.floor(r.t / (4 * Q)) === Math.floor(rows[0].t / (4 * Q))));
  }
  f.writes.length = 0;
  store.append({ gridW: 42 }, f.advance());
  store.flush({ snapshot: false });
  const after = store.export();
  assert.equal(after.slots.length, expected.slots.length + 1);
  assert.deepEqual(f.boot().export(), after);
  store.import(after);
  assert.deepEqual(f.boot().export(), after);
  assert.deepEqual(f.writes, []);
});

test('manifest publication and legacy cleanup can fail independently and retry across restarts', (t) => {
  const f = fixture(t);
  f.old.append({ gridW: 100 }, f.now());
  f.old.flush();
  const before = f.old.export();
  let store = f.boot();
  const rawSet = f.settings.set;
  f.settings.set = (k, v) => {
    if (k === 'historyState') throw Error('switch interrupted');
    rawSet(k, v);
  };
  store.append({ gridW: 220 }, f.advance());
  assert.throws(() => store.flush({ snapshot: false }), /switch interrupted/);
  assert.equal(f.boot().getSlots().length, before.slots.length);
  f.settings.set = rawSet;
  store.flush({ snapshot: false });
  const expected = store.export();
  const archive = store.settings.archive;
  const remove = f.settings.unset;
  f.settings.unset = () => {
    throw Error('unset interrupted');
  };
  assert.throws(() => archive.migrateFiles(), /unset interrupted/);
  assert.deepEqual(f.boot().export(), expected);
  f.settings.unset = remove;
  while (archive.files.legacy.size) archive.migrateFiles();
  store = f.boot();
  const saved = store.read();
  store.setHouseholdSource('meter');
  store.observeHouseholdCounter('1000', f.now());
  const rename = fs.renameSync;
  const m = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('/historyState.gz')) throw Error('no space');
    return rename(from, to);
  });
  assert.throws(() => store.flush({ snapshot: false }), /Cannot commit/);
  assert.deepEqual(f.boot().read(), saved);
  m.mock.restore();
  store.flush({ snapshot: false });
  assert.equal(f.boot().read().householdCheckpoint.value, 1000);
});

test('idle checkpoints split old daily payloads; damaged committed blocks are reported', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) {
    f.old.append({ gridW: i }, f.advance());
    f.old.flush({ snapshot: false });
  }
  const root = f.data.get('historyState'),
    day = root.days[0];
  const rows = f.old.getSlots(day.first, day.last + 1);
  const value = pack(rows);
  root.encoding = 'quarter-days-v1';
  delete day.hourly;
  day.hash = createHash('sha256').update(value.data).digest('hex');
  f.data.set('quarterDay-' + day.date + '-' + day.bank, value);
  for (const k of f.data.keys()) if (k.startsWith('quarterHour-')) f.data.delete(k);
  const store = f.boot();
  const before = store.getSlots();
  f.advance(100);
  store.flush({ snapshot: false, migrate: true });
  const archive = store.settings.archive;
  while (archive.files.legacy.size) archive.migrateFiles();
  assert.ok(archive.head().days.every((day) => day.hourly));
  assert.deepEqual(f.boot().getSlots(), before);
  const file = fs
    .readdirSync(join(f.dir, 'quarters-' + f.data.get('quarterFileIdV1')))
    .find((k) => k.startsWith('quarterHour-'));
  fs.unlinkSync(join(f.dir, 'quarters-' + f.data.get('quarterFileIdV1'), file));
  assert.throws(() => f.boot().getSlots(), /damaged/);
  fs.unlinkSync(archive.files.path('historyState'));
  assert.throws(() => f.boot(), /Missing quarter archive manifest/);
});

test('failed file rollover leaves the complete old revision readable and the next retry expires old hours', (t) => {
  const f = fixture(t);
  const store = f.boot();
  store.append({ gridW: 17 }, f.now());
  store.flush({ snapshot: false });
  for (let i = 0; i < 4; i++) {
    store.append({ gridW: 20 + i }, f.advance());
    store.flush({ snapshot: false });
  }
  const before = store.read();
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('/historyState.gz')) throw Error('interrupted');
    return rename(from, to);
  });
  store.append({ gridW: 55 }, f.advance());
  assert.throws(() => store.flush({ snapshot: false }), /Cannot commit/);
  assert.deepEqual(f.boot().read(), before);
  fault.mock.restore();
  store.flush({ snapshot: false });
  assert.equal(f.boot().getSlots().length, before.slots.length + 1);
  const dir = join(f.dir, 'quarters-' + f.data.get('quarterFileIdV1'));
  const expired = fs.readdirSync(dir).filter((name) => name.startsWith('quarterHour-'));
  assert.ok(expired.length);
  store.append({ gridW: 42 }, f.advance(33 * 96));
  store.flush({ snapshot: false });
  assert.ok(expired.every((name) => !fs.existsSync(join(dir, name))));
  assert.equal(f.boot().getSlots().length, 1);
});

test('plain and packed single snapshots migrate on an idle minute and preserve the open counter', (t) => {
  for (const encode of [(value) => value, pack]) {
    const f = fixture(t);
    const original = new HistoryStore(f.settings, f.now);
    original.setHouseholdSource('plant');
    original.observeHouseholdCounter('5000', f.now());
    for (let i = 0; i < 5; i++) {
      original.append({ gridW: i }, f.advance());
      original.flush({ snapshot: false });
    }
    const before = original.export();
    const checkpoint = original.read().householdCheckpoint;
    f.data.set('historyState', encode(f.data.get('historyState')));
    const store = f.boot();
    store.flush({ snapshot: false, migrate: true });
    assert.deepEqual(f.data.get('historyState'), { encoding: FILE_FORMAT });
    assert.deepEqual(f.boot().export(), before);
    assert.deepEqual(f.boot().read().householdCheckpoint, checkpoint);
  }
});
