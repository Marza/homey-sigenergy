'use strict';
const { diagnostics } = require('../source-status');
const { localParts } = require('../demand-tariff');
const { SLOT_MS: Q } = require('../history-format');

const { ASSUMED_SOC, detected, measuredSoc, estimatedSoc } = require('./vehicle-soc');
const week = require('./evdc-week');

const KEY = 'evdcChargeGoal';
const inRange = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;

// Resolve the date as entered in Stockholm even when the phone uses another zone.
// A skipped or repeated autumn/spring clock time needs an unambiguous alternative.
function departureTime(text, now) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:(00|15|30|45)$/.test(text)) return null;
  const utc = Date.parse(text + ':00Z');
  if (!Number.isFinite(utc)) return null;
  const matches = [1, 2]
    .map((h) => utc - h * 3600000)
    .filter((t) => {
      const { date, minute } = localParts(t);
      return (
        date === text.slice(0, 10) &&
        minute === Number(text.slice(11, 13)) * 60 + Number(text.slice(14))
      );
    });
  const t = matches[0];
  return matches.length === 1 && t >= (Math.floor(now / Q) + 2) * Q && t <= now + 192 * Q
    ? t
    : null;
}

function readCar(settings, now) {
  const values = Object.fromEntries(
    ['sourceConfig', 'lastEvdc', 'evdcError'].map((k) => [k, settings.get(k)]),
  );
  const telemetry = values.lastEvdc;
  const binding = values.sourceConfig?.evdc?.binding;
  if (
    !binding ||
    !diagnostics(values, now).evdc.usable ||
    !Number.isFinite(telemetry?.powerW) ||
    !Number.isInteger(telemetry.state)
  )
    return { reason: 'telemetry' };
  if (!detected(telemetry.state)) return { reason: 'vehicle', state: telemetry.state };
  return { binding, telemetry };
}

function configureGoal(settings, body, now = Date.now()) {
  if (body?.cancel === true) {
    settings.set(KEY, null);
    return;
  }
  const end = departureTime(body?.departure, now);
  if (!end)
    throw Error(
      'Välj en entydig svensk kvartstid inom 48 timmar och lämna minst en hel laddkvart.',
    );
  if (
    !inRange(body.maxKW, 0.1, 350) ||
    !inRange(body.efficiency, 0.5, 1) ||
    ![1, 3].includes(body.phases)
  )
    throw Error('Kontrollera högsta DC-effekt, verkningsgrad och fasfördelning.');
  const socGoal = body.mode === 'soc';
  if (
    !(socGoal
      ? inRange(body.target, 1, 100) && inRange(body.capacity, 1, 500)
      : body.mode === 'energy' && inRange(body.target, 0.01, 500))
  )
    throw Error('Ange laddenergi eller målnivå och användbar batterikapacitet.');
  const { binding, telemetry: c } = readCar(settings, now);
  if (!c || !inRange(c.sessionKWh, 0, 1e8) || !inRange(c.totalChargedKWh, 0, 1e8))
    throw Error('Anslut bilen och invänta aktuella EVDC-värden för laddmålet.');
  settings.set(KEY, {
    mode: body.mode,
    target: body.target,
    capacity: socGoal ? body.capacity : null,
    departure: body.departure,
    end,
    maxKW: body.maxKW,
    efficiency: body.efficiency,
    phases: body.phases,
    binding,
    session: c.sessionKWh,
    total: c.totalChargedKWh,
  });
}

function resolveGoal(settings, now) {
  const override = settings.get(KEY);
  if (override?.end > now && !override.disconnected) return override;
  const schedule = settings.get(week.KEY);
  if (!schedule) return override;
  const car = readCar(settings, now);
  const soc =
    car.telemetry &&
    (measuredSoc(car.telemetry, now) ?? estimatedSoc(car.telemetry, schedule.usableBatteryKWh));
  return week.weeklyGoal(schedule, now, soc);
}

function remainingGoal(goal, car, now) {
  if (goal.end <= now) return { reason: 'expired' };
  if (goal.disconnected) return { reason: 'session' };
  if (car.reason) return { reason: car.reason };
  const c = car.telemetry;
  const weekly = goal.source === 'weekly' || goal.source === 'minimum';
  let delivered = 0;
  if (!weekly) {
    if (
      car.binding !== goal.binding ||
      !inRange(c.totalChargedKWh, goal.total, 1e8) ||
      !inRange(c.sessionKWh, 0, 1e8)
    )
      return { reason: 'session' };
    delivered = c.totalChargedKWh - goal.total;
    // The lifetime counter spans scheduled pauses that reset the session counter.
    if (
      c.sessionKWh > delivered + 0.031 &&
      Math.abs(c.sessionKWh - goal.session - delivered) > 0.031
    )
      return { reason: 'session' };
  }
  const soc = measuredSoc(c, now);
  const assumed = goal.mode === 'soc' && soc === null;
  const basis = assumed ? estimatedSoc(c, goal.capacity) : soc;
  return {
    remaining: Math.max(
      0,
      goal.mode === 'soc' ? ((goal.target - basis) * goal.capacity) / 100 : goal.target - delivered,
    ),
    soc,
    ...(assumed ? { assumedStartSoc: ASSUMED_SOC, estimatedSoc: basis } : {}),
    powerKW: c.powerW / 1000,
    sessionKWh: c.sessionKWh,
  };
}
module.exports = { KEY, configureGoal, readCar, remainingGoal, resolveGoal, departureTime };
