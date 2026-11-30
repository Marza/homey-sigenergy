'use strict';

const { SLOT_MS, SLOT_RETENTION, dateKey, dayBounds } = require('../history-format');
const {
  readComparableSlots,
  iterateComparableSlots,
  energyValid,
  batteryValid,
  evEnergyValid,
  evacEnergyValid,
} = require('../pricing/comparison-data');

const { SOURCES, LOADS, validFlow, emptyFlow, addFlow } = require('./meter-flow');

const { FIVE_MS, point: fiveMinutePoint } = require('./five-minute');
const { calculationSlot } = require('../history');
const { upcomingHouseholdPower } = require('./household-forecast');
const DAY_MS = 86400000;
const dayString = (value) => new Date(value).toISOString().slice(0, 10);
const dayNumber = (value) => Date.parse(value + 'T00:00:00Z');

function periodBounds(date, period) {
  const day = new Date(dayNumber(date));
  if (period === 'week') {
    const monday = day.valueOf() - ((day.getUTCDay() + 6) % 7) * DAY_MS;
    return [dayString(monday), dayString(monday + 7 * DAY_MS)];
  }
  if (period === 'month') {
    const start = date.slice(0, 7) + '-01';
    day.setUTCDate(1);
    day.setUTCMonth(day.getUTCMonth() + 1);
    return [start, dayString(day.valueOf())];
  }
  return [date, dayString(day.valueOf() + DAY_MS)];
}

function windowFor(date, period, now, allowTomorrow) {
  if (!Number.isSafeInteger(now) || !['day', 'week', 'month'].includes(period)) return null;
  const today = dateKey(now);
  const latest = allowTomorrow ? dayString(dayNumber(today) + DAY_MS) : today;
  const oldestTime = Math.ceil((now - SLOT_RETENTION * SLOT_MS) / SLOT_MS) * SLOT_MS;
  const earliest = dateKey(oldestTime);
  if (date === 'today') date = today;
  if (
    typeof date !== 'string' ||
    date < earliest ||
    date > latest ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date)
  )
    return null;
  const calendarTime = dayNumber(date);
  if (!Number.isFinite(calendarTime) || dayString(calendarTime) !== date) return null;
  const [first, last] = periodBounds(date, period);
  const { start } = dayBounds(first);
  const { start: end } = dayBounds(last);
  const elapsedEnd = Math.max(start, Math.min(end, Math.floor(now / SLOT_MS) * SLOT_MS));
  return {
    date,
    today,
    latest,
    earliest,
    period,
    start,
    end,
    elapsedEnd,
    expectedQuarters: (elapsedEnd - start) / SLOT_MS,
    previous: first > earliest ? dayString(dayNumber(first) - DAY_MS) : null,
    next: last <= latest ? last : null,
    oldestTime,
  };
}

function readWindow(homey, date, period, now, { raw = false, allowTomorrow = false } = {}) {
  const window = windowFor(date, period, now, allowTomorrow);
  if (!window) return { schema: 1, status: 'invalid-period' };
  const { oldestTime, ...range } = window;
  const options = { raw, from: Math.max(range.start, oldestTime), to: Math.min(range.end, now) };
  const rows = raw ? readComparableSlots(homey, options) : iterateComparableSlots(homey, options);
  return { schema: 1, status: rows ? 'ok' : 'unavailable', range, rows };
}

function channels(row) {
  const solar =
    (row.energyFieldCoverageMs?.pvW ?? row.fieldCoverageMs?.pvW) === SLOT_MS &&
    Number.isFinite(row.pvWh) &&
    row.pvWh >= 0;
  const house =
    row.householdCoverageMs === SLOT_MS && Number.isFinite(row.householdWh) && row.householdWh >= 0;
  return {
    grid: energyValid(row) ? row.gridWh : null,
    solar: solar ? row.pvWh : null,
    battery: batteryValid(row) ? -row.essWh : null,
    dc: evEnergyValid(row) ? -row.evWh : null,
    ac: evacEnergyValid(row) ? -row.evacWh : null,
    house: house ? -row.householdWh : null,
  };
}

function estimated(row, values) {
  const recovered = row.counterRecoveredChannels || [];
  return (
    (values.grid !== null && recovered.includes('grid')) ||
    (values.solar !== null && recovered.includes('solar')) ||
    (values.battery !== null && recovered.includes('battery')) ||
    (values.dc !== null && recovered.includes('ev')) ||
    (values.ac !== null && recovered.includes('evac')) ||
    (values.house !== null && row.householdEstimatedMs > 0)
  );
}

function getEnergyFlow(homey, { date, period } = {}, now = Date.now()) {
  const { rows, ...result } = readWindow(homey, date, period, now);
  if (!rows) return result;
  const wattHours = Object.fromEntries(
    ['grid', 'solar', 'battery', 'dc', 'ac', 'house'].map((key) => [
      key,
      { input: 0, output: 0, quarters: 0 },
    ]),
  );
  const flow = emptyFlow();
  let estimatedQuarters = 0;
  try {
    for (const row of rows) {
      if (row.meterFlow?.links && validFlow(row.meterFlow)) addFlow(flow, row.meterFlow);
      if (row.t >= result.range.elapsedEnd) continue;
      const values = channels(row);
      if (estimated(row, values)) estimatedQuarters++;
      for (const [key, value] of Object.entries(values)) {
        if (value === null) continue;
        const total = wattHours[key];
        total.quarters++;
        if (key === 'grid') {
          total.input += row.importWh;
          total.output += row.exportWh;
        } else {
          total.input += Math.max(0, value);
          total.output += Math.max(0, -value);
        }
      }
    }
  } catch {
    // A later damaged hour invalidates the entire period, including partial sums.
    return { ...result, status: 'unavailable' };
  }
  const totals = Object.fromEntries(
    Object.entries(wattHours).map(([key, { input, output, quarters }]) => [
      key,
      { inKWh: quarters ? input / 1000 : null, outKWh: quarters ? output / 1000 : null, quarters },
    ]),
  );
  let meters = null;
  if (flow.ms > 0) {
    const totals = {};
    const links = [];
    for (const [i, key] of SOURCES.entries())
      totals[key] = { inKWh: flow.input[i] / 1000, outKWh: 0 };
    for (const [j, key] of LOADS.entries()) {
      totals[key] ||= { inKWh: 0 };
      totals[key].outKWh = flow.output[j] / 1000;
      SOURCES.forEach((from, i) => {
        const kWh = flow.links[i * LOADS.length + j] / 1000;
        if (kWh > 0) links.push({ from, to: key, kWh });
      });
    }
    meters = {
      totals,
      links,
      ms: flow.ms,
      recoveredMs: flow.recoveredMs ?? 0,
      expectedMs: Math.min(now, result.range.end) - result.range.start,
    };
  }
  return { ...result, totals, estimatedQuarters, meters };
}

function getPowerHistory(homey, { date } = {}, now = Date.now()) {
  const { rows, ...result } = readWindow(homey, date, 'day', now, {
    raw: true,
    allowTomorrow: true,
  });
  if (!rows) return result;
  const byTime = new Map(rows.map((row) => [row.t, row]));
  const end = Math.min(now, result.range.end);
  const hasDetail = rows.some((row) => row.fiveMinute);
  const points = [];
  for (let t = result.range.start; t < end; t += SLOT_MS) {
    const row = byTime.get(t);
    // A wholly missing quarter can have counter evidence for individual bins
    // without any five-minute power samples. Keep older sampled quarters at their native resolution.
    const onlyRecovered =
      row?.counterRecovery &&
      !Object.values(row.fieldCoverageMs ?? {}).some((ms) => ms > 0) &&
      !row.householdCoverageMs &&
      Object.values(row.counterRecovery).some((r) => r.parts?.some((p) => p.bins));
    if (row?.fiveMinute || onlyRecovered || (!row && hasDetail)) {
      const effective = row?.counterRecovery ? calculationSlot(row) : null;
      for (let i = 0; i < 3 && t + (i + 1) * FIVE_MS <= end; i++)
        points.push(fiveMinutePoint(row ?? { t }, i, effective));
    } else if (t + SLOT_MS <= end) {
      const quarter = calculationSlot(row || {});
      const values = channels(quarter);
      const kw = Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, value === null ? null : value / 250]),
      );
      points.push({ t, durationMs: SLOT_MS, kw, estimated: estimated(quarter, values) });
    }
  }
  const forecast = upcomingHouseholdPower(
    homey.settings,
    result.range.start,
    result.range.end,
    now,
  );
  return { ...result, points, forecast, asOf: now };
}

module.exports = { getEnergyFlow, getPowerHistory };
