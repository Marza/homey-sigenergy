'use strict';
const { optimize, Q } = require('./battery-plan');
const { calendar } = require('../pricing/coverage');
const { calculateMarginalPrices } = require('../pricing/cost-model');
const { readTimeline, contractAt } = require('../pricing/contract-timeline');
const { activeAt, localParts } = require('../demand-tariff');
const { batteryValues, diagnostics, backupAdvisory } = require('../source-status');
const { upcomingHouseholdPower } = require('./household-forecast');
const { planningHistory } = require('./battery-plan-history');

function phaseRoom(fuse, peak) {
  if (fuse === null) return Infinity;
  return Number.isFinite(fuse) && Number.isFinite(peak)
    ? (Math.max(0, fuse - peak) * 3 * 0.23) / 4
    : 0;
}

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
  const { measured, pv, ev, hasCharger, peakAmps, importPeakAmps } = planningHistory(
    homey,
    now,
    start,
    values.sourceConfig,
    get('gridPhaseCurrent')?.binding,
    get('solarMeasurementSource')?.since ?? -Infinity,
    slots,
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
  const fuse = limits?.mainFuseA ?? null;
  let missingPhase = false;
  const inputs = [];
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
    if (t < future || gap) continue;
    const minute = localParts(t).minute;
    const load = house.get(t);
    const solar =
      solarForecast?.get(t) ??
      (pv.has(minute) ? { solarWh: pv.get(minute), solarSource: 'history' } : null);
    const evWh = hasCharger ? (ev.has(minute) ? ev.get(minute) : null) : 0;
    const peak = peakAmps.get(minute);
    if (!entry) gap = 'contract';
    else if (buy === null || sell === null) gap = 'prices';
    else if (!Number.isFinite(load) || !solar || evWh === null) gap = 'load';
    else {
      if (fuse !== null && !Number.isFinite(peak)) missingPhase = true;
      inputs.push({
        t,
        buy,
        sell,
        phaseRoomKWh: phaseRoom(fuse, peak),
        phaseImportRoomKWh: phaseRoom(fuse, importPeakAmps.get(minute)),
        solar,
        netKWh: -load / 4 + (evWh - solar.solarWh) / 1000,
        wear: entry.contract.batteryWearSekPerKWh,
        peakWindow: entry.tariff.rateSekPerKw > 0 && activeAt(t, entry.tariff),
      });
    }
  }
  const backup = backupAdvisory(values, now, status.sigenergy);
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
    quarters,
    measured,
    missingPhase,
    chargeLimitKW: b.chargePowerLimitKW,
    tariffTargetKW,
    tariffReserveSoc,
    liveSoc: backup.batterySoc,
    plan: plan?.map((q, i) => ({ ...q, ...inputs[i].solar })) ?? [],
    reason: reason ?? gap,
  };
}
module.exports = { getBatteryPlan };
