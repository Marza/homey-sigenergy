'use strict';
const { optimize, Q } = require('./battery-plan');
const { calendar } = require('../pricing/coverage');
const { calculateMarginalPrices } = require('../pricing/cost-model');
const { readTimeline, contractAt } = require('../pricing/contract-timeline');
const { activeAt, localParts } = require('../demand-tariff');
const { batteryValues, diagnostics, backupAdvisory } = require('../source-status');
const { upcomingHouseholdPower } = require('./household-forecast');
const { planningHistory } = require('./battery-plan-history');

const { resolveGoal, readCar, remainingGoal } = require('../charging/evdc-goal');
const { chargePlan } = require('../charging/evdc-plan');
const { validAmps } = require('./phase-current');

function getBatteryPlan(homey, now = Date.now(), slots) {
  const get = (k) => homey.settings.get(k);
  const values = Object.fromEntries(
    [
      'sourceConfig',
      'tibberToken',
      'tibberHomeId',
      'priceCache',
      'sigenergyStatus',
      'sigenergyError',
      'backupStatus',
      'batteryTelemetry',
      'batteryTelemetryError',
    ].map((k) => [k, get(k)]),
  );
  const days = calendar(new Date(now)),
    start = days.today.start,
    end = days.tomorrow.end;
  const goal = resolveGoal(homey.settings, now);
  const phase = goal?.end > now && !goal.disconnected && get('gridPhaseCurrent');
  const phaseFresh =
    phase?.state === 'ok' && validAmps(phase.amps) && phase.at <= now && now - phase.at <= 30000;
  const { measured, pv, ev, acOnly, phasePeak, hasCharger } = planningHistory(
    homey,
    now,
    start,
    values.sourceConfig,
    get('solarMeasurementSource')?.since ?? -Infinity,
    slots,
    phase?.binding,
  );
  const prices = new Map();
  const status = diagnostics(values, now);
  const accepted = status.tibber.usable ? values.priceCache.prices : [];
  for (const p of accepted)
    for (let t = Date.parse(p.start); t < Date.parse(p.end); t += Q) prices.set(t, p);
  let timeline;
  try {
    timeline = readTimeline(homey);
  } catch {
    timeline = { entries: [] };
  }
  const quarters = [];
  const future = (Math.floor(now / Q) + 1) * Q;
  const house = new Map(
    upcomingHouseholdPower(homey.settings, future, end, now, { forBatteryPlan: true }).map((p) => [
      p.t,
      p.kw,
    ]),
  );
  const solarForecast = homey.app.solarForecast?.planningQuarters(now, days.today.end);
  const limits = get('householdImportLimits');
  const inputs = [];
  const carSlots = [];
  const backup = backupAdvisory(values, now, status.sigenergy);
  const car = goal?.end > now && !goal.disconnected && readCar(homey.settings, now);
  let vehiclePlan = goal && remainingGoal(goal, car, now);
  if (vehiclePlan && !vehiclePlan.reason) {
    if (backup.restricted) vehiclePlan.reason = 'grid';
    else if (!(
      Number.isInteger(limits?.mainFuseA) &&
      limits.mainFuseA > 0 &&
      limits.mainFuseA <= 1000 &&
      Number.isFinite(limits.importLimitKW) &&
      limits.importLimitKW > 0 &&
      limits.importLimitKW <= 1000
    ))
      vehiclePlan.reason = 'limits';
    else if (!phaseFresh) vehiclePlan.reason = 'phase';
  }
  let gap = null;
  for (let t = start; t < end; t += Q) {
    const entry = contractAt(timeline, t),
      p = prices.get(t);
    let buy = null,
      sell = null;
    if (entry && p) {
      const c = entry.contract;
      if (Number.isFinite(p.spot)) {
        const result = calculateMarginalPrices({
          settings: c,
          spotImportExVatSekPerKWh: p.spot,
          tibberImportInclVatSekPerKWh: p.price,
          tibberExportSekPerKWh: p.spot,
        });
        buy = result.importSekPerKWh;
        sell = result.exportSekPerKWh;
      } else if (c.importPriceBasis !== 'spot-ex-vat') {
        buy = calculateMarginalPrices({
          settings: c,
          tibberImportInclVatSekPerKWh: p.price,
          tibberExportSekPerKWh: 0,
        }).importSekPerKWh;
      }
    }
    quarters.push({ t, buy, sell });
    const vehicleQuarter = vehiclePlan && !vehiclePlan.reason && t + Q <= goal.end;
    if (t < future || (gap && !vehicleQuarter)) continue;
    const minute = localParts(t).minute;
    const load = house.get(t);
    const solar =
      solarForecast?.get(t) ??
      (pv.has(minute) ? { solarWh: pv.get(minute), solarSource: 'history' } : null);
    const evWh = hasCharger ? (ev.has(minute) ? ev.get(minute) : null) : 0;
    const peakWindow = !!entry && entry.tariff.rateSekPerKw > 0 && activeAt(t, entry.tariff);
    const known = Number.isFinite(load) && !!solar;
    const base = known ? -load / 4 - solar.solarWh / 1000 : null;
    const acWh = values.sourceConfig?.evac?.enabled ? acOnly.get(minute) : 0;
    let netKWh = known && evWh !== null ? base + evWh / 1000 : null;
    if (
      vehicleQuarter &&
      known &&
      Number.isFinite(acWh) &&
      entry &&
      buy !== null &&
      sell !== null
    ) {
      // Worst complete matching clock-quarter peak from the same meter in the past
      // week. Include the current peak for the next quarter. Grant no credit for
      // background EV load that may already be included in these measurements.
      let peak = phasePeak.get(minute);
      if (Number.isFinite(peak) && t === future) peak = Math.max(peak, ...phase.amps);
      const phaseKW = Number.isFinite(peak)
        ? Math.max(0, limits.mainFuseA - peak - 0.01) * goal.phases * 0.207 * 0.8
        : 0;
      netKWh = base + acWh / 1000;
      carSlots.push({
        t,
        buy,
        sell,
        base: netKWh,
        phaseKW,
        tariff: entry.tariff,
        peakWindow,
      });
    }
    if (gap) continue;
    if (!entry) gap = 'contract';
    else if (buy === null || sell === null) gap = 'prices';
    else if (netKWh === null) gap = 'load';
    else
      inputs.push({
        t,
        buy,
        sell,
        solar,
        peakWindow,
        wear: entry.contract.batteryWearSekPerKWh,
        netKWh,
      });
  }
  if (vehiclePlan && !vehiclePlan.reason) {
    const result = chargePlan(
      carSlots,
      goal,
      vehiclePlan.remaining,
      limits,
      get('meterDemandEstimate'),
    );
    const expected = Math.max(0, Math.floor((goal.end - future) / Q));
    vehiclePlan = {
      ...vehiclePlan,
      ...result,
      unknownQuarters: expected - carSlots.length,
      phaseBlocked: carSlots.filter((s) => s.phaseKW === 0).length,
    };
    for (const [i, q] of result.quarters.entries()) {
      // The stationary plan has a contiguous prefix. The vehicle can also use
      // later known quarters beyond a gap in that prefix.
      const input = inputs[(q.t - future) / Q];
      if (input && q.acKWh > 0) {
        input.netKWh += q.acKWh;
        input.additionalChargeKW = Math.max(0, carSlots[i].phaseKW - q.acKWh * 4);
      }
    }
  }
  const b = batteryValues(values.batteryTelemetry, status.battery);
  const importKW = limits?.importLimitKW;
  const tariffTargetKW = limits?.tariffTargetKW ?? 3;
  const tariffReserveSoc = limits?.tariffReserveSoc ?? 15;
  const battery = {
    tariffTargetKW,
    tariffReserveSoc,
    soc: backup.batterySoc,
    capacity: b.capacityKWh,
    low: b.dischargeCutoffSoc,
    high: b.chargeCutoffSoc,
    chargeKW: b.chargePowerLimitKW,
    dischargeKW: b.dischargePowerLimitKW,
    importKW,
  };
  let reason = backup.restricted
    ? 'grid'
    : !Number.isFinite(importKW) || importKW <= 0
      ? 'limit'
      : null;
  const plan = reason ? null : optimize(inputs, battery);
  if (!plan && !reason) reason = !inputs.length ? gap : 'battery';
  return {
    now,
    days,
    ...(vehiclePlan
      ? {
          vehiclePlan: {
            ...vehiclePlan,
            end: goal.end,
            target: goal.target,
            source: goal.source ?? 'once',
          },
        }
      : {}),
    quarters,
    measured,
    chargeLimitKW: b.chargePowerLimitKW,
    tariffTargetKW,
    tariffReserveSoc,
    liveSoc: backup.batterySoc,
    plan: plan?.map((q, i) => ({ ...q, ...inputs[i].solar })) ?? [],
    reason: reason ?? gap,
  };
}
module.exports = { getBatteryPlan };
