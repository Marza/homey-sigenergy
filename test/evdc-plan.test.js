'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chargePlan } = require('../lib/charging/evdc-plan');
const {
  configureGoal,
  remainingGoal,
  departureTime,
  readCar,
  KEY,
} = require('../lib/charging/evdc-goal');
const { tariffKey } = require('../lib/tariff-config');
const Q = 900000,
  now = Date.parse('2026-01-05T05:10Z');
const tariff = {
  start: '07:00',
  end: '19:00',
  weekdays: [1, 2, 3, 4, 5],
  distinctDays: true,
  rateSekPerKw: 100,
  peakCount: 5,
};
const goal = { maxKW: 15.48, efficiency: 0.9 },
  limits = { importLimitKW: 17.3, tariffTargetKW: 3 };
const row = (i, patch) => ({
  t: Date.UTC(2026, 0, 5, 6) + i * Q,
  tariff,
  phaseKW: 16,
  base: 0.5,
  buy: 3,
  sell: 1,
  peakWindow: false,
  ...patch,
});
test('replays a 27.47 kWh energy target; respects DC power, losses, phase and total limits', () => {
  const rows = Array.from({ length: 16 }, (_, i) => row(i, { buy: i < 8 ? 4 : 1 }));
  const r = chargePlan(rows, goal, 27.47, limits, null);
  assert.equal(r.shortfall, 0);
  assert.ok(Math.abs(r.quarters.reduce((sum, q) => sum + q.dcKWh, 0) - 27.47) < 1e-8);
  assert.ok(
    r.quarters.every((q) => q.importKW <= 17.3 + 1e-9 && q.acKWh * 4 <= 16 && q.dcKWh * 4 <= 15.48),
  );
  assert.ok(r.immediate.totalSek > r.best.totalSek);
  const sparse = chargePlan(
    [row(0, { phaseKW: 0 }), row(1, { base: 6 }), row(2, { phaseKW: 2 })],
    goal,
    2,
    limits,
  );
  assert.equal(sparse.quarters[0].dcKWh, 0);
  assert.equal(sparse.quarters[1].dcKWh, 0);
  assert.ok(Math.abs(sparse.shortfall - 1.55) < 1e-9);
});
test('compares opportunity cost of surplus PV and incremental fee with prior distinct-day peaks', () => {
  const rows = Array.from({ length: 8 }, (_, i) =>
    row(i, i < 4 ? { peakWindow: true, base: 0, buy: 0.1 } : { base: -1, buy: 3, sell: 0.5 }),
  );
  const r = chargePlan(rows, { maxKW: 20, efficiency: 1 }, 4, limits);
  assert.equal(r.best.energySek, 2);
  assert.equal(r.best.demandSek, 0);
  assert.equal(r.immediate.demandSek, 80);
  const prior = {
    month: '2026-01',
    tariffKey: tariffKey(tariff),
    selectedPeaks: Array.from({ length: 5 }, (_, i) => ({
      date: '2026-01-0' + (i + 1),
      kw: 8,
      t: i,
    })),
  };
  const cheap = chargePlan(rows, { maxKW: 20, efficiency: 1 }, 4, limits, prior);
  assert.equal(cheap.best.demandSek, 0);
  assert.ok(Math.abs(cheap.best.totalSek - 0.4) < 1e-8);
  assert.equal(chargePlan([], goal, 0, limits).shortfall, 0);
});
test('one connected vehicle and anchored lifetime progress survive replans and meter-session restarts', () => {
  const settings = new Map([
    ['sourceConfig', { evdc: { enabled: true, configured: true, binding: 'one' } }],
    [
      'lastEvdc',
      {
        readAt: new Date(now).toISOString(),
        state: 5,
        powerW: 0,
        sessionKWh: 6,
        totalChargedKWh: 100,
        soc: 40,
      },
    ],
  ]);
  const body = {
    mode: 'energy',
    target: 5,
    departure: '2026-01-05T10:00',
    efficiency: 0.9,
    maxKW: 10,
    phases: 3,
  };
  configureGoal(settings, body, now);
  const g = settings.get(KEY),
    c = settings.get('lastEvdc');
  Object.assign(c, { sessionKWh: 2, totalChargedKWh: 102 });
  assert.equal(remainingGoal(g, readCar(settings, now), now).remaining, 3);
  assert.equal(remainingGoal(g, readCar(settings, now), g.end).reason, 'expired');
  assert.equal(
    remainingGoal({ ...g, disconnected: true }, readCar(settings, now), now).reason,
    'session',
  );
  c.totalChargedKWh = 98;
  assert.equal(remainingGoal(g, readCar(settings, now), now).reason, 'session');
  configureGoal(settings, { ...body, mode: 'soc', target: 70, capacity: 50 }, now);
  assert.equal(remainingGoal(settings.get(KEY), readCar(settings, now), now).remaining, 15);
  delete c.soc;
  assert.equal(remainingGoal(settings.get(KEY), readCar(settings, now), now).remaining, 30);
  configureGoal(settings, { ...body, mode: 'soc', target: 60, capacity: 75 }, now);
  assert.equal(remainingGoal(settings.get(KEY), readCar(settings, now), now).remaining, 37.5);
  c.state = 0;
  assert.equal(readCar(settings, now).reason, 'vehicle');
  assert.throws(() => configureGoal(settings, body, now));
  for (const patch of [
    { phases: 2 },
    { maxKW: -1 },
    { target: 0 },
    { mode: 'other' },
    { departure: 'bad' },
  ])
    assert.throws(() => configureGoal(settings, { ...body, ...patch }, now));
  configureGoal(settings, { cancel: true }, now);
  assert.equal(settings.get(KEY), null);
});
test('Stockholm departure rejects skipped, repeated, expired and non-quarter local times', () => {
  assert.equal(departureTime('2026-03-29T02:15', Date.parse('2026-03-28T12:00Z')), null);
  assert.equal(departureTime('2026-10-25T02:15', Date.parse('2026-10-24T12:00Z')), null);
  assert.equal(
    departureTime('2026-07-12T08:30', Date.parse('2026-07-11T12:00Z')),
    Date.parse('2026-07-12T06:30Z'),
  );
  assert.equal(departureTime('2026-01-04T10:00', now), null);
  assert.equal(departureTime('2026-01-05T08:05', now), null);
});

test('levels charge across billing hours and reports the extra fee on the same delivered energy', () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(i, { peakWindow: true, base: 0 }));
  const r = chargePlan(rows, { maxKW: 16, efficiency: 1 }, 8, limits);
  assert.ok(r.best.peakKW <= 4.01);
  assert.ok(r.immediate.demandSek - r.best.demandSek > 79);
  assert.equal(r.delivered, 8);
});
