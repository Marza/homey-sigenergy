'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { HouseholdForecast } = require('../lib/energy/household-forecast');
const { HistoryStore, SLOT_MS: Q } = require('../lib/history');
const { historySettings, pack, unpack } = require('../lib/packed-history');
const DAY = 96 * Q;

function fixture() {
  const values = new Map(),
    reads = [];
  const settings = {
    get: (key) => (reads.push(key), values.get(key)),
    set: (key, value) => values.set(key, value),
    unset: (key) => values.delete(key),
    getKeys: () => [...values.keys()],
  };
  const history = new HistoryStore(historySettings(settings));
  const archive = history.settings.archive;
  function publish(rows, now) {
    archive.write(
      {
        schema: 3,
        timezone: 'Europe/Stockholm',
        revision: (archive.head()?.revision ?? 0) + 1,
        updatedAt: new Date(now).toISOString(),
        slots: rows,
        daily: [],
        events: [],
        legacyDaily: [],
      },
      rows,
    );
  }
  return { history, archive, publish, reads, values };
}

test('all 96 household predictions and scores match raw history while only changed day indexes are read', () => {
  const f = fixture();
  const now = Date.parse('2026-10-28T12:00Z'); // includes the 25-hour Stockholm day
  const rows = Array.from({ length: 8 * 96 + 1 }, (_, i) => ({
    t: now - 8 * DAY + i * Q,
    householdCoverageMs: i % 21 === 0 ? Q - 1 : Q,
    householdWh: i % 11 === 0 ? 0 : (i * 13.25) % 700,
  }));
  f.publish(rows, now);
  const indexed = new HouseholdForecast(new Map(), f.history);
  const raw = new HouseholdForecast(new Map(), {
    iterateSlots: (a, b) => f.history.iterateSlots(a, b),
  });
  const hourReads = () => f.reads.filter((k) => k.startsWith('quarterHour-')).length;
  const dayReads = () => f.reads.filter((k) => k.startsWith('quarterDay-')).length;
  f.reads.length = 0;
  raw.refresh(now);
  assert.equal(hourReads(), 192);
  const expected = raw.report(now);
  assert.equal(expected.known, 96);
  f.reads.length = 0;
  assert.deepEqual(indexed.report(now), expected);
  assert.equal(dayReads(), 9);
  assert.equal(hourReads(), 0);

  const asOf = now + Q + 1000;
  // Skip a flush at the boundary. The last open checkpoint has now closed.
  const next = raw.report(asOf);
  f.reads.length = 0;
  assert.deepEqual(indexed.report(asOf), next);
  assert.equal(dayReads(), 0);
  assert.equal(hourReads(), 0);
  assert.equal(indexed.observations(asOf).get(now), rows.at(-1).householdWh);

  const repaired = rows[21];
  assert.ok(!indexed.observations(asOf).has(repaired.t));
  Object.assign(repaired, { householdCoverageMs: Q, householdWh: 123.75, householdRecoveredMs: Q });
  rows.push({ t: now + Q, householdWh: 18.5, householdCoverageMs: Q });
  f.publish(rows, now + 2 * Q);
  const observation = raw.observations(now + 2 * Q);
  const updated = raw.report(now + 2 * Q);
  f.reads.length = 0;
  assert.deepEqual(indexed.observations(now + 2 * Q), observation);
  assert.equal(observation.get(repaired.t), 123.75);
  assert.deepEqual(indexed.report(now + 2 * Q), updated);
  assert.equal(dayReads(), 2);
  assert.equal(hourReads(), 0);

  // The persisted projection survives a process restart and source data removed by restore disappears.
  const restarted = new HouseholdForecast(new Map(), new HistoryStore(historySettings(f.values)));
  assert.deepEqual(restarted.observations(now + 2 * Q), observation);
  f.publish(rows.slice(-2), now + 3 * Q);
  assert.deepEqual(indexed.observations(now + 3 * Q), raw.observations(now + 3 * Q));
  assert.equal(f.archive.householdDays.size, 1);
});

test('both older archive formats and shared meter rows give the same zeros, gaps and fractional Wh', () => {
  const f = fixture();
  const t = Date.parse('2026-03-29T00:00Z'); // spring clock change
  const rows = [
    { t, householdFromFlow: true, meterFlow: { ms: Q, output: [0, 0, 0] } },
    { t: t + Q, householdFromFlow: true, meterFlow: { ms: Q - 1, output: [0, 0, 19] } },
    { t: t + 3 * Q, householdCoverageMs: Q, householdWh: 1.75 },
  ];
  f.publish(rows, t + 4 * Q);
  const expected = new Map([
    [t, 0],
    [t + 3 * Q, 1.75],
  ]);
  const day = f.archive.head().days[0];
  const key = 'quarterDay-' + day.date + '-' + day.bank;
  const hours = unpack(f.values.get(key));
  function legacy(payload, hourly) {
    const value = pack(payload);
    day.hash = createHash('sha256').update(value.data).digest('hex');
    day.hourly = hourly;
    f.values.set(key, value);
  }
  legacy(
    hours.map(({ start, count, hash, bank }) => ({ start, count, hash, bank })),
    true,
  );
  assert.deepEqual(f.history.getHouseholdObservations(t, t + 4 * Q), expected);
  assert.ok(f.reads.some((k) => k.startsWith('quarterHour-')));
  f.reads.length = 0;
  assert.deepEqual(
    f.history.getHouseholdObservations(t + Q, t + 4 * Q),
    new Map([[t + 3 * Q, 1.75]]),
  );
  assert.ok(!f.reads.some((k) => k.startsWith('quarterHour-')));
  legacy(rows, false);
  assert.deepEqual(f.history.getHouseholdObservations(t, t + 4 * Q), expected);
});
