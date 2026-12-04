'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { remainingGoal, resolveGoal } = require('../lib/charging/evdc-goal');
const { connectionEnergy, measuredSoc } = require('../lib/charging/vehicle-soc');
const now = Date.parse('2026-12-03T19:00Z');
const goal = { source: 'weekly', mode: 'soc', target: 60, capacity: 75, end: now + 3600000 };
const car = (patch) => ({ telemetry: { state: 5, powerW: 0, sessionKWh: 17.23, ...patch } });
test('percentage fallback is labelled, credits only observed net energy and yields to a fresh SoC', () => {
  for (const soc of [null, undefined, 0, -1, 101, NaN]) {
    const plan = remainingGoal(goal, car({ soc }), now);
    assert.deepEqual(
      [plan.soc, plan.assumedStartSoc, plan.estimatedSoc, plan.remaining],
      [null, 10, 10, 37.5],
    );
  }
  for (const [soc, remaining] of [
    [37, 17.25],
    [5, 41.25],
    [80, 0],
  ]) {
    const plan = remainingGoal(goal, car({ soc, connectedNetKWh: 6 }), now);
    assert.equal(plan.remaining, remaining);
    assert.equal(plan.soc, soc);
    assert.equal(plan.assumedStartSoc, undefined);
  }
  assert.equal(remainingGoal(goal, car({ soc: 0, connectedNetKWh: 3.75 }), now).remaining, 33.75);
  assert.equal(remainingGoal({ ...goal, target: 5 }, car({ soc: 0 }), now).remaining, 0);
  assert.equal(measuredSoc({ soc: 37, errors: { soc: 'Read error' } }, now), null);
  assert.equal(measuredSoc({ soc: 37, socReadAt: now - 120000 }, now), null);
  assert.equal(measuredSoc({ soc: 37, socReadAt: now - 10000 }, now), 37);
  assert.equal(remainingGoal(goal, { reason: 'vehicle' }, now).reason, 'vehicle');
});
test('a reconnect, missing meter, reset or long gap cannot credit an earlier charging session', () => {
  const charger = {};
  let t = now;
  function poll(state, input, output = 10) {
    const result = connectionEnergy(
      charger,
      { state, totalChargedKWh: input, totalDischargedKWh: output },
      t,
    );
    charger.vehicleState = state;
    t += 10000;
    return result;
  }
  assert.equal(poll(5, 400), 0);
  assert.equal(poll(3, 405), 5);
  assert.equal(poll(5, 406, 11), 5);
  assert.equal(poll(3, 402, 11), 0);
  assert.equal(poll(0, 402), 0);
  charger.socReadAt = t;
  assert.equal(poll(5, 402), 0);
  assert.equal(charger.socReadAt, undefined);
  assert.equal(measuredSoc({ soc: 90, socReadAt: charger.socReadAt ?? null }, t), null);
  assert.equal(poll(3, 409), 7);
  assert.equal(poll(3, undefined), 0);
  assert.equal(poll(3, 410), 0);
  t += 120000;
  assert.equal(poll(3, 430), 0);
});
test('weekly minimum selection and energy calculation share the same starting assumption', () => {
  const settings = new Map([
    ['sourceConfig', { evdc: { binding: 'one', enabled: true, configured: true } }],
    ['lastEvdc', { readAt: new Date(now).toISOString(), state: 5, powerW: 0, soc: 0 }],
    [
      'chargingConfig',
      {
        minimumSoc: 8,
        minimumDeadline: '06:00',
        usableBatteryKWh: 75,
        maxChargingPowerKW: 17,
        chargingEfficiency: 0.92,
        dailyTargets: Object.fromEntries(
          ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((k) => [
            k,
            { enabled: k === 'fri', soc: 60, time: '07:00' },
          ]),
        ),
      },
    ],
  ]);
  assert.equal(resolveGoal(settings, now).source, 'weekly');
  settings.get('chargingConfig').minimumSoc = 30;
  assert.equal(resolveGoal(settings, now).source, 'minimum');
  settings.get('lastEvdc').soc = 37;
  assert.equal(resolveGoal(settings, now).source, 'weekly');
});
