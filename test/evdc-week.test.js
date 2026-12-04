'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { saveSchedule, weeklyGoal, KEY } = require('../lib/charging/evdc-week');
const { resolveGoal, remainingGoal, configureGoal } = require('../lib/charging/evdc-goal');
const api = require('../api');
function schedule() {
  const cfg = {
    timezone: 'Europe/Stockholm',
    minimumSoc: 30,
    minimumDeadline: '07:00',
    usableBatteryKWh: 70,
    maxChargingPowerKW: 12,
    chargingEfficiency: 0.93,
    dailyTargets: {},
  };
  for (const d of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])
    cfg.dailyTargets[d] = {
      time: '07:00',
      soc: d === 'mon' ? 45 : 65,
      enabled: !['sat', 'sun'].includes(d),
    };
  return cfg;
}
const ms = Date.parse;
test('legacy weekday targets, weekend minimum, minute deadlines and unconfigured days', () => {
  const s = schedule(),
    now = ms('2026-12-06T18:00Z');
  assert.equal(weeklyGoal(s, now, 20).target, 45);
  assert.equal(weeklyGoal(s, now, 20).end, ms('2026-12-07T06:00Z'));
  assert.equal(weeklyGoal(s, now, 20).phases, 1);
  s.dailyTargets.mon.soc = 25;
  assert.equal(weeklyGoal(s, now, 80).target, 30);
  s.dailyTargets.mon.soc = 45;
  s.minimumDeadline = '06:03';
  assert.equal(weeklyGoal(s, now, 20).source, 'minimum');
  assert.equal(weeklyGoal(s, now, 35).source, 'weekly');
  assert.equal(weeklyGoal(s, ms('2026-12-04T20:00Z'), 10).source, 'minimum');
  s.minimumSoc = 0;
  assert.equal(weeklyGoal(s, ms('2026-12-04T20:00Z'), 10), null);
  s.dailyTargets.mon.time = '07:22';
  assert.equal(weeklyGoal(s, now, 10).end, ms('2026-12-07T06:22Z'));
  assert.equal(weeklyGoal(s, ms('2026-12-07T06:22Z'), 20).target, 65);
  assert.equal(weeklyGoal(null, now, 0), null);
});
test('recurring clock deadlines follow spring gaps and autumn repeats once', () => {
  const s = schedule();
  s.minimumSoc = 0;
  s.dailyTargets.sun = { time: '02:17', soc: 50, enabled: true };
  assert.equal(weeklyGoal(s, ms('2026-03-28T20:00Z'), 20).end, ms('2026-03-29T01:00Z'));
  assert.equal(weeklyGoal(s, ms('2026-10-24T20:00Z'), 20).end, ms('2026-10-25T00:17Z'));
  assert.equal(weeklyGoal(s, ms('2026-10-25T00:20Z'), 20).source, 'weekly');
  assert.equal(weeklyGoal(s, ms('2026-10-25T00:20Z'), 20).end, ms('2026-10-26T06:00Z'));
});
test('one-offs override the recurring schedule, with automatic resumption and no schedule writes', () => {
  const s = schedule(),
    now = ms('2026-12-06T18:00Z'),
    settings = new Map([[KEY, s]]);
  const next = resolveGoal(settings, now);
  assert.equal(next.target, 45);
  assert.deepEqual(remainingGoal(next, { reason: 'vehicle' }, now), { reason: 'vehicle' });
  assert.equal(remainingGoal(next, { telemetry: { soc: 35, powerW: 0 } }, now).remaining, 7);
  assert.equal(remainingGoal(next, { telemetry: { powerW: 0 } }, now).assumedStartSoc, 10);
  const override = { end: now + 3600000, mode: 'energy', target: 2 };
  settings.set('evdcChargeGoal', override);
  assert.equal(resolveGoal(settings, now), override);
  assert.equal(resolveGoal(settings, override.end).source, 'weekly');
  override.disconnected = true;
  assert.equal(resolveGoal(settings, now).target, 45);
  configureGoal(settings, { cancel: true }, now);
  assert.equal(resolveGoal(settings, now).target, 45);
  assert.equal(settings.get(KEY), s);
});
test('weekly API saves without a connected car, preserves old data and only valid schedules are written', () => {
  const settings = new Map([[KEY, { ...schedule(), extraField: 42 }]]),
    s = schedule();
  let refreshed = 0;
  const homey = { settings, app: { refreshBatteryPlan: () => refreshed++ } };
  s.dailyTargets.wed.time = '18:23';
  const r = api.configureEvdcPlan({ homey, body: { schedule: { ...s, phases: 3 } } });
  assert.equal(r.schedule.extraField, 42);
  assert.equal(r.schedule.phases, 3);
  assert.equal(refreshed, 1);
  assert.equal(api.getEvdcPlan({ homey }).schedule.dailyTargets.wed.time, '18:23');
  assert.equal(settings.has('evdcChargeGoal'), false);
  for (const bad of [
    { dailyTargets: {} },
    { minimumDeadline: '27:00' },
    { phases: 2 },
    { usableBatteryKWh: 0 },
  ]) {
    assert.throws(() => saveSchedule(settings, { ...s, ...bad }));
    assert.equal(settings.get(KEY), r.schedule);
  }
  assert.equal(weeklyGoal({ ...s, timezone: 'invalid' }, Date.now(), 0), null);
});
