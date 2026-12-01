'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { optimize, Q } = require('../lib/energy/battery-plan');
const { HouseholdForecast } = require('../lib/energy/household-forecast');
const { SolarForecast } = require('../lib/energy/solar-forecast');
const { getBatteryPlan } = require('../lib/energy/battery-plan-report');
const { normalizePrices } = require('../lib/pricing/tibber');
const { timelineStatus, publishContract } = require('../lib/pricing/contract-timeline');
const b = { soc: 45.4, low: 15, high: 80, capacity: 10, chargeKW: 4, dischargeKW: 4, importKW: 5 };
const slot = (buy, sell, netKWh = 0) => ({
  t: 0,
  buy,
  sell,
  netKWh,
  wear: 0.03,
  peakWindow: false,
});
test('buys low, sells high, retains exact opening energy; AC losses, wear and household load count', () => {
  const plan = optimize([slot(0.1, 0), slot(4, 3)], b);
  assert.deepEqual(
    plan.map((q) => q.action),
    ['buy', 'sell'],
  );
  assert.equal(plan.at(-1).endSoc, b.soc);
  assert.ok(Math.abs(plan[1].sellKWh / plan[0].buyKWh - 0.95 ** 2) < 1e-8);
  assert.deepEqual(
    optimize([slot(1, 0.9), slot(1, 0.9)], b).map((q) => q.action),
    ['hold', 'hold'],
  );
  assert.equal(optimize([slot(0.1, 0), slot(4, 0.1, 1)], b)[1].action, 'house');
  assert.equal(optimize([slot(0.1, 0, -1), slot(4, 0.1, 1)], b)[0].action, 'solar');
});
test('bounds and peak windows apply to grid charging, including negative prices', () => {
  const cap = optimize([slot(-2, -3, 1.1), slot(3, 2)], b);
  assert.ok(cap[0].buyKWh <= 0.15 + 1e-9);
  assert.ok(cap[0].buyKWh > 0);
  assert.equal(optimize([{ ...slot(-2, -3), peakWindow: true }, slot(3, 2)], b)[0].action, 'hold');
  assert.equal(optimize([slot(1, 0, 4)], b), null);
  assert.equal(optimize([slot(1, 0)], { ...b, low: 80 }), null);
});
test('an infeasible quarter prevents later quarters from reusing an older reachable state', () => {
  const ordinary = slot(1, 0, 0);
  const overloaded = slot(1, 0, 3); // Even full discharge cannot keep import below 5 kW.
  for (const horizon of [
    [ordinary, overloaded, ordinary],
    [ordinary, ordinary, overloaded, ordinary],
  ]) {
    assert.equal(optimize(horizon, b), null);
  }
});
function fixture(now = Date.parse('2026-11-22T10:01:00Z')) {
  const first = Math.ceil(now / Q) * Q;
  const stamped = new Date(now).toISOString();
  const slots = [
    { t: first - 96 * Q, fieldCoverageMs: { pvW: Q }, pvWh: 0 },
    { t: first - 95 * Q, fieldCoverageMs: { pvW: Q }, pvWh: 0 },
    { t: first - Q, minuteMeans: { soc: [{ mean: 42 }, null, null] } },
  ];
  const contract = {
    schema: 2,
    source: 'fixture',
    currency: 'SEK',
    checkedOn: '2026-01-01',
    importPriceBasis: 'spot-ex-vat',
    importIncludesEnergyTax: false,
    energyTaxExVatSekPerKWh: 0.36,
    gridImportExVatSekPerKWh: 0.056,
    otherImportExVatSekPerKWh: 0.0928,
    vatRate: 0.25,
    gridExportBenefitSekPerKWh: 0.056,
    gridExportFeeSekPerKWh: 0,
    batteryWearSekPerKWh: 0,
  };
  const entry = {
    contract,
    from: '2026-01-01',
    tariff: {
      start: '07:00',
      end: '20:00',
      weekdays: [1],
      peakCount: 5,
      rateSekPerKw: 100,
      distinctDays: true,
    },
    includeNetwork: true,
    tradeComponentsConfirmed: true,
    savedAt: stamped,
  };

  const data = {
    costContract: contract,
    demandTariff: entry.tariff,
    sourceConfig: { sigenergy: { configured: true, enabled: true }, tibber: { revision: 'one' } },
    sigenergyStatus: { readAt: stamped },
    backupStatus: {
      mode: 'on-grid',
      soc: b.soc,
      suspendEconomicOptimization: false,
      observedAt: stamped,
    },
    batteryTelemetry: {
      readAt: stamped,
      values: {
        capacityKWh: 10,
        dischargeCutoffSoc: 15,
        chargeCutoffSoc: 80,
        chargePowerLimitKW: 4,
        dischargePowerLimitKW: 4,
      },
    },
    householdForecastV1: { issues: [{ at: now, start: first, wh: Array(96).fill(0) }] },
    householdImportLimits: { importLimitKW: 5 },
    tibberToken: 'secret',
    priceCache: {
      schema: 2,
      resolution: 'QUARTER_HOURLY',
      currency: 'SEK',
      selectedHomeId: null,
      configRevision: 'one',
      fetchedAt: stamped,
      prices: [0, 1].map((i) => ({
        start: new Date(first + i * Q).toISOString(),
        end: new Date(first + (i + 1) * Q).toISOString(),
        price: 9,
        spot: i ? 3 : -1,
      })),
    },
  };
  const settings = {
    get: (k) => data[k],
    set: (k, v) => {
      data[k] = v;
    },
  };
  const { draftHash, revision } = timelineStatus({ settings });
  publishContract(
    { settings },
    {
      draftHash,
      expectedRevision: revision,
      from: entry.from,
      confirmEffectiveDate: true,
      confirmTradeComponents: true,
      includeNetwork: true,
    },
    now,
  );
  return {
    data,
    now,
    first,
    slots,
    report: (solarForecast) =>
      getBatteryPlan(
        {
          settings: { get: (k) => data[k] },
          app: { history: { getSlots: () => slots }, solarForecast },
        },
        now,
      ),
  };
}
test('report uses dated prices in both directions, covers available quarters and stops at first gap', () => {
  const { report, first, data } = fixture();
  const result = report();
  const price = result.quarters.find((q) => q.t === first);
  assert.ok(Math.abs(price.buy - 1.25 * (-1 + 0.5088)) < 1e-9);
  assert.equal(price.sell, -0.944);
  assert.deepEqual(
    result.plan.map((q) => q.action),
    ['buy', 'sell'],
  );
  assert.equal(result.reason, 'prices');
  assert.equal(result.measured[0].soc, 42);
  assert.ok(!JSON.stringify(result).includes('secret'));
  data.priceCache.configRevision = 'wrong';
  assert.equal(report().plan.length, 0);
  data.priceCache.configRevision = 'one';
  delete data.priceCache.prices[0].spot;
  assert.equal(report().quarters.find((q) => q.t === first).sell, null);
  data.backupStatus.mode = 'off-grid';
  assert.equal(report().reason, 'grid');
});
test('absent load, contract or battery data leaves prices and measured history independent of advice', () => {
  const { data, report } = fixture();
  data.householdForecastV1.issues = [];
  assert.equal(report().reason, 'load');
  delete data.costContractTimeline;
  assert.equal(report().reason, 'contract');
  assert.equal(report().measured.length, 1);
});
test('Tibber optional energy field preserves zero and negatives without changing cached purchase total', () => {
  const now = new Date('2026-11-22T12:00:00Z'),
    home = {
      currentSubscription: {
        priceInfo: {
          today: [{ startsAt: now.toISOString(), total: 0.15, energy: -0.1, currency: 'SEK' }],
          tomorrow: [],
        },
      },
    };
  assert.equal(normalizePrices(home, now)[0].spot, -0.1);
  home.currentSubscription.priceInfo.today[0].energy = 0;
  assert.equal(normalizePrices(home, now)[0].spot, 0);
  home.currentSubscription.priceInfo.today.push({
    ...home.currentSubscription.priceInfo.today[0],
    energy: 0.02,
  });
  assert.throws(() => normalizePrices(home, now), /Conflicting/);
});

test('binding the plan to a main fuse suppresses extra network trades without phase evidence', () => {
  const { data, report } = fixture();
  data.householdImportLimits.mainFuseA = 25;
  const result = report();
  assert.equal(result.missingPhase, true);
  assert.ok(result.plan.length > 0 && result.plan.every((q) => q.buyKWh === 0 && q.sellKWh === 0));
  const quarters = [
    { ...slot(0, 0), phaseRoomKWh: 0.25 },
    { ...slot(4, 3), phaseRoomKWh: 0.2 },
  ];
  const plan = optimize(quarters, b);
  assert.ok(plan[0].buyKWh > 0 && plan[0].buyKWh <= 0.25);
  assert.ok(plan[1].sellKWh > 0 && plan[1].sellKWh <= 0.2);
});

test('the report applies the household target only inside the effective Stockholm tariff window', () => {
  const sunday = fixture();
  assert.equal(sunday.report().tariffTargetKW, 3);
  assert.equal(sunday.report().tariffReserveSoc, 15);
  assert.ok(sunday.report().plan.every((q) => !q.peakWindow));
  const monday = fixture(Date.parse('2026-11-23T10:01:00Z'));
  monday.data.householdImportLimits.tariffTargetKW = 1.2;
  monday.data.householdImportLimits.tariffReserveSoc = 0;
  monday.data.householdForecastV1.issues[0].wh.fill(750);
  const result = monday.report();
  assert.equal(result.tariffTargetKW, 1.2);
  assert.equal(result.tariffReserveSoc, 0);
  assert.equal(result.plan.length, 2);
  assert.ok(
    result.plan.every((q) => q.peakWindow && q.gridImportKW <= 1.2 + 1e-9 && q.buyKWh === 0),
  );
});

test('precharges for an expensive peak even when the energy price alone favors waiting', () => {
  const s = { ...b, low: 20, soc: 20, importKW: 7, tariffTargetKW: 3 };
  const plan = optimize([slot(5, 0, 0.25), { ...slot(1, 0, 1.5), peakWindow: true }], s);
  assert.ok(plan[0].chargeKW > 0);
  assert.ok(plan[1].gridImportKW <= 3 + 1e-9);
  assert.equal(plan[1].action, 'house');
  const limited = optimize(
    [
      { ...slot(5, 0), phaseRoomKWh: 0 },
      { ...slot(1, 0, 1.5), peakWindow: true },
    ],
    s,
  );
  assert.equal(limited[0].buyKWh, 0);
  assert.equal(limited[1].gridImportKW, 6);
  // The battery cutoff and the household connection remain hard limits.
  assert.equal(limited[1].endSoc, s.low);
  assert.equal(optimize([{ ...slot(1, 0, 2), peakWindow: true }], s), null);
});

test('can draw opening energy to protect the target without a grid refill in the horizon', () => {
  const s = { ...b, tariffTargetKW: 3 };
  const [q] = optimize([{ ...slot(1, 0, 1), peakWindow: true }], s);
  assert.ok(q.gridImportKW <= 3 + 1e-9 && q.endSoc < s.soc && q.endSoc >= s.low);
});

test('tariff reserve encourages earlier charging and remains available to cover an unexpected peak', () => {
  const battery = { ...b, low: 2, soc: 6.5, capacity: 10, tariffTargetKW: 3, tariffReserveSoc: 15 };
  const peak = { ...slot(3, 0, 0.75), peakWindow: true };
  const slots = [slot(0.5, 0), slot(0.5, 0), peak, slot(4, 0, 1)];
  const plan = optimize(slots, battery);
  const unbuffered = optimize(slots, { ...battery, tariffReserveSoc: 0 });
  assert.ok(plan[2].endSoc >= 15 && plan[2].endSoc > unbuffered[2].endSoc);
  assert.ok(plan[3].endSoc < 15);
  const [unavoidable] = optimize([{ ...peak, netKWh: 1 }], { ...battery, soc: 15 });
  assert.ok(unavoidable.gridImportKW <= 3 && unavoidable.endSoc < 15);
  const limited = optimize([{ ...slots[0], phaseRoomKWh: 0 }, peak], battery);
  assert.equal(limited[0].buyKWh, 0);
  assert.ok(limited[1].endSoc < 15);
  const offPeak = [slot(0.5, 0), slot(4, 0, 0.5)];
  assert.deepEqual(
    optimize(offPeak, battery),
    optimize(offPeak, { ...battery, tariffReserveSoc: 0 }),
  );
});

test('concentrates equal-price grid charging within remaining import and BMS capacity', () => {
  const s = {
    ...b,
    soc: 20,
    low: 20,
    high: 90,
    capacity: 19,
    importKW: 17.3,
    chargeKW: 14.3,
    dischargeKW: 17,
  };
  const plan = optimize([slot(1, 0, 0.75), slot(1, 0, 0.75), slot(5, 0, 3.1)], s);
  assert.equal(plan.filter((q) => q.buyKWh > 0).length, 1);
  const q = plan.find((q) => q.buyKWh > 0);
  assert.ok(q.chargeKW > 12 && q.chargeKW <= 14.3 + 1e-9 && q.gridImportKW <= 17.3 + 1e-9);
  const netLimited = optimize([slot(1, 0, 2), slot(4, 0, 3)], s);
  assert.ok(netLimited[0].chargeKW > 8 && netLimited[0].chargeKW <= 9.3 + 1e-9);
});

test('planning combines EV demand and solar exactly once and identifies each quarter’s source', () => {
  const { data, slots, first, report } = fixture();
  data.householdForecastV1.issues[0].wh.fill(400);
  data.batteryTelemetry.values.chargePowerLimitKW = 0;
  data.batteryTelemetry.values.dischargePowerLimitKW = 0;
  data.sourceConfig.evdc = { enabled: true };
  data.sourceConfig.evac = { enabled: true };
  for (const r of slots.slice(0, 2)) {
    r.pvWh = 500;
    r.evWh = 100;
    r.evacWh = 200;
    Object.assign(r.fieldCoverageMs, { evW: Q, evacW: Q });
  }
  // Morning PV history is incomplete, but both chargers have a complete reading.
  slots[0].fieldCoverageMs.pvW = Q - 1;
  const firstQuarter = new Map([[first, { solarSource: 'adjusted', solarWh: 0 }]]);
  const solar = { planningQuarters: () => firstQuarter };
  const result = report(solar);
  assert.deepEqual(
    result.plan.map((q) => [q.solarSource, q.solarWh]),
    [
      ['adjusted', 0],
      ['history', 500],
    ],
  );
  assert.ok(Math.abs(result.plan[0].gridImportKW - 2.8) < 1e-8);
  assert.ok(Math.abs(result.plan[1].gridImportKW - 0.8) < 1e-8);
  firstQuarter.set(first, { solarSource: 'weather', solarWh: 600 });
  assert.ok(Math.abs(report(solar).plan[0].gridImportKW - 0.4) < 1e-8);
  slots[0].fieldCoverageMs.evacW = 10;
  assert.equal(report(solar).reason, 'load');
  assert.deepEqual(report(solar).plan, []);
  data.sourceConfig.evdc.enabled = data.sourceConfig.evac.enabled = false;
  slots.length = 0;
  assert.equal(report(solar).plan.length, 1);
  assert.equal(report(solar).reason, 'load');
});

test('historical fallback excludes PV from before a solar source change', () => {
  const { data, first, report } = fixture();
  data.solarMeasurementSource = { key: 'changed', since: first - Q };
  assert.equal(report().reason, 'load');
  assert.deepEqual(report().plan, []);
});

test('the advisory SoC plan stores forecast surplus for later household demand within fuse restrictions', () => {
  const { data, first, report } = fixture();
  data.householdForecastV1.issues[0].wh.fill(500);
  data.householdImportLimits.mainFuseA = 25;
  const forecast = new Map([[first, { solarSource: 'weather', solarWh: 1250 }]]);
  const weather = report({ planningQuarters: () => forecast });
  assert.deepEqual(
    weather.plan.map((q) => q.action),
    ['solar', 'house'],
  );
  assert.ok(weather.plan[0].endSoc > weather.plan[0].soc);
  assert.ok(weather.plan.every((q) => q.buyKWh === 0 && q.sellKWh === 0));
  forecast.set(first, { solarSource: 'adjusted', solarWh: 0 });
  assert.deepEqual(
    report({ planningQuarters: () => forecast }).plan.map((q) => q.action),
    ['hold', 'hold'],
  );
});

test('published day-ahead prices bring late tariff demand into the preceding night’s plan', () => {
  // Sunday 18:32 in Stockholm. Monday's 18:45–20:00 demand is outside a rolling 24-hour plan.
  const { data, first, now, slots, report } = fixture(Date.parse('2026-11-22T17:32Z'));
  const midnight = Date.parse('2026-11-22T23:00Z');
  const end = midnight + 96 * Q;
  const latePeak = first + 96 * Q;
  const tariffEnd = Date.parse('2026-11-23T19:00Z');
  const nightEnd = Date.parse('2026-11-23T06:00Z');
  const history = [];
  for (let t = midnight - 14 * 96 * Q; t < now - Q; t += Q) {
    const clock = new Date(t).toISOString().slice(11, 16);
    history.push({
      t,
      householdCoverageMs: Q,
      householdWh: clock >= '17:45' && clock < '19:00' ? 1250 : 0,
    });
  }
  delete data.householdForecastV1;
  new HouseholdForecast(
    { get: (k) => data[k], set: (k, v) => (data[k] = v) },
    { iterateSlots: () => history },
  ).refresh(now);
  data.backupStatus.soc = data.batteryTelemetry.values.dischargeCutoffSoc;
  slots.length = 0;
  slots.push(...history.slice(-96).map(({ t }) => ({ t, fieldCoverageMs: { pvW: Q }, pvWh: 0 })));
  const prices = Array.from({ length: (end - first) / Q }, (_, i) => {
    const t = first + i * Q;
    const spot = t < midnight ? 1 : 0.1;
    return {
      start: new Date(t).toISOString(),
      end: new Date(t + Q).toISOString(),
      price: spot,
      spot,
    };
  });
  const nightCharge = (plan) =>
    plan.filter((p) => p.t >= midnight && p.t < nightEnd).reduce((sum, p) => sum + p.buyKWh, 0);
  data.priceCache.prices = prices.filter((p) => Date.parse(p.start) < midnight);
  assert.equal(report().plan.at(-1).t + Q, midnight);
  data.priceCache.prices = prices.slice(0, 96);
  const short = report();
  assert.equal(short.plan.at(-1).t + Q, latePeak);
  data.priceCache.prices = prices;
  const full = report();
  assert.equal(full.reason, null);
  assert.equal(full.plan.at(-1).t + Q, end);
  assert.ok(nightCharge(full.plan) > nightCharge(short.plan) + 2);
  const peak = full.plan.filter((q) => q.t >= latePeak && q.t < tariffEnd);
  assert.equal(peak.length, 5);
  assert.ok(peak.every((q) => q.peakWindow && q.buyKWh === 0 && q.gridImportKW <= 3));

  data.priceCache.prices = prices.filter((_, i) => i !== 100);
  assert.equal(report().plan.at(-1).t + Q, first + 100 * Q);
  assert.equal(report().reason, 'prices');
  data.priceCache.prices = prices;
  data.householdForecastV1.planningTailWh[2] = null;
  assert.equal(report().plan.at(-1).t + Q, first + 98 * Q);
  assert.equal(report().reason, 'load');
});

test('a plan issued 45 minutes after weather still gets all 96 quarters without solar history', async () => {
  const { data, now, first, slots, report } = fixture();
  slots.length = 0;
  data.priceCache.prices = Array.from({ length: 96 }, (_, i) => ({
    ...data.priceCache.prices[0],
    start: new Date(first + i * Q).toISOString(),
    end: new Date(first + (i + 1) * Q).toISOString(),
  }));
  const issuedAt = now - 3 * Q;
  const settings = {
    get: (key) => data[key],
    set: (key, value) => {
      data[key] = value;
    },
  };
  const request = async (url) => {
    const count = Number(url.searchParams.get('forecast_minutely_15'));
    const stamp = Math.floor(issuedAt / Q) * Q;
    return {
      ok: true,
      json: async () => ({
        minutely_15_units: { global_tilted_irradiance: 'W/m²' },
        minutely_15: {
          time: Array.from({ length: count }, (_, i) => (stamp + i * Q) / 1000),
          global_tilted_irradiance: Array(count).fill(0),
        },
      }),
    };
  };
  const solar = new SolarForecast(
    settings,
    { getSlots: () => slots },
    { request, clock: () => issuedAt },
  );
  solar.configure({
    enabled: true,
    latitude: 59,
    longitude: 18,
    loss: 14,
    roofs: [{ name: 'Test', kwp: 4, tilt: 30, bearing: 180 }],
  });
  await solar.refresh();
  const { plan } = report(solar);
  assert.equal(plan.length, 96);
  assert.ok(plan.every((q) => q.solarSource === 'weather' && q.solarWh === 0));
  assert.equal(plan.at(-1).t, first + 95 * Q);
});

test('streamed plan matches array input and a failed later hour is retried on the same revision', () => {
  const { now, data, slots, report } = fixture();
  let damaged = true;
  const open = Math.floor(now / Q) * Q;
  const history = {
    archiveRevision: 1,
    *iterateSlots(from, to) {
      for (const row of slots) if (row.t >= from && row.t < to) yield row;
      if (damaged && from < open) throw Error('missing hour');
    },
  };
  const homey = { settings: { get: (k) => data[k] }, app: { history } };
  assert.equal(getBatteryPlan(homey, now).plan.length, 0);
  damaged = false;
  assert.deepEqual(getBatteryPlan(homey, now), report());
});

test('only observed sustained battery import frees phase capacity for charging', () => {
  const { planningHistory } = require('../lib/energy/battery-plan-history');
  const { localParts } = require('../lib/demand-tariff');
  const binding = 'ab'.repeat(12);
  const t = Date.parse('2026-11-25T02:00:00Z');
  const minute = localParts(t).minute;
  const row = (at, changes) => ({
    t: at,
    phaseCurrent: { grid: { binding, ms: Q, peakA: [16, 16, 16], ampMs: Array(3).fill(16 * Q) } },
    fieldCoverageMs: { essW: Q, gridW: Q, pvW: Q },
    min: { gridW: 11040, essW: 6900 },
    max: { pvW: 0 },
    ...changes,
  });
  const samples = [row(t - Q), row(t), row(t + Q)];
  function peaks(rows, since = -Infinity) {
    const profile = planningHistory(
      { app: { history: {} } },
      t + 2 * Q,
      t,
      {},
      binding,
      since,
      rows,
    );
    assert.equal(profile.peakAmps.get(minute), 16);
    return profile.importPeakAmps.get(minute);
  }
  assert.equal(peaks(samples), 6); // Balanced 10 A battery and 6 A other load.
  assert.equal(peaks(samples.map((r) => ({ ...r, max: { pvW: 3450 } }))), 11);
  for (const change of [
    { min: { gridW: 11040, essW: 0 }, evWh: 2400 },
    { min: { gridW: 11040, essW: -1000 } },
    { min: { gridW: -1000, essW: 6900 } },
    { max: { pvW: 7000 } },
    { max: {} },
    {
      fieldCoverageMs: { essW: Q - 1, gridW: Q, pvW: Q },
      energyFieldCoverageMs: { essW: Q, gridW: Q, pvW: Q },
    },
  ])
    assert.equal(peaks([samples[0], row(t, change), samples[2]]), 16);
  // A peak may be a bracketing measurement across the boundary.
  assert.equal(peaks(samples.slice(1)), 16);
  assert.equal(peaks(samples, t), 16);
  assert.equal(peaks([row(t - Q, { min: { gridW: 11040, essW: 0 } }), ...samples.slice(1)]), 16);
  assert.equal(peaks([row(t - Q, { phaseCurrent: {} }), ...samples.slice(1)]), 16);
  assert.equal(peaks([row(t - 96 * Q, { min: { gridW: 11040, essW: 0 } }), ...samples]), 16);
  // Total active power establishes only 8 A of active import on each 16 A phase.
  assert.ok(
    Math.abs(
      peaks(samples.map((r) => ({ ...r, min: { gridW: 9200, essW: 6900 } }))) - Math.sqrt(192),
    ) < 1e-9,
  );
  // When the other two phases alone can account for the import, keep the full peak.
  assert.equal(peaks(samples.map((r) => ({ ...r, min: { gridW: 6900, essW: 6900 } }))), 16);
});

test('additional import headroom can supply later household use while export stays bounded', () => {
  const cheap = { ...slot(0.1, 0), phaseImportRoomKWh: 1, phaseRoomKWh: 0 };
  const costly = { ...slot(4, 3), phaseImportRoomKWh: 1, phaseRoomKWh: 0 };
  assert.ok(optimize([cheap, { ...costly, netKWh: 1 }], b)[0].buyKWh > 0);
  assert.equal(optimize([cheap, costly], b)[1].sellKWh, 0);
});

test('rolling battery plans reuse unchanged Stockholm days and re-read repaired quarters', (ctx) => {
  const { HistoryStore } = require('../lib/history');
  const { historySettings } = require('../lib/packed-history');
  const db = new Map();
  const history = new HistoryStore(historySettings(db));
  const archive = history.settings.archive;
  const blocks = ctx.mock.method(archive, 'block');
  const dates = () =>
    blocks.mock.calls
      .map((c) => c.arguments[1])
      .filter((k) => k.startsWith('quarterDay-'))
      .map((k) => k.slice(11, 21));
  const hours = () =>
    blocks.mock.calls.filter((c) => c.arguments[1].startsWith('quarterHour-')).length;
  const midnight = Date.parse('2026-10-28T23:00:00Z'); // seven elapsed days include the repeated autumn hour
  const binding = 'ab'.repeat(12);
  const rows = Array.from({ length: 7 * 96 + 1 }, (_, i) => ({
    t: midnight + (i - 7 * 96) * Q,
    fieldCoverageMs: { pvW: Q, evW: Q, evacW: Q },
    pvWh: i % 96,
    evWh: i % 3 === 0 ? -100 : 100,
    evacWh: 150,
    phaseCurrent: { grid: { binding, ms: Q, peakA: [5, 9, 13], ampMs: [Q, 2 * Q, 3 * Q] } },
    minuteMeans: { soc: [{ mean: 40 }, null, { mean: 41 }] },
  }));
  function publish(now) {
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
  function plan(now, changes = {}) {
    const { data, first } = fixture(now);
    Object.assign(data.sourceConfig, { evdc: { enabled: true }, evac: { enabled: true } });
    data.householdImportLimits.mainFuseA = 25;
    data.gridPhaseCurrent = { binding };
    data.priceCache.prices = Array.from({ length: 96 }, (_, i) => ({
      ...data.priceCache.prices[i % 2],
      start: new Date(first + i * Q).toISOString(),
      end: new Date(first + (i + 1) * Q).toISOString(),
    }));
    Object.assign(data, changes);
    const homey = { app: { history }, settings: { get: (k) => data[k] } };
    const expected = getBatteryPlan(homey, now, rows);
    blocks.mock.resetCalls();
    const actual = getBatteryPlan(homey, now);
    assert.deepEqual(actual, expected);
    return actual;
  }
  publish(midnight);
  const initial = plan(midnight + 1000);
  assert.equal(initial.plan.length, 96);
  assert.equal(initial.missingPhase, false);
  assert.equal(hours(), 168);
  plan(midnight + 60000);
  assert.equal(hours(), 0);
  assert.ok(
    plan(midnight + 60000, { gridPhaseCurrent: { binding: 'cd'.repeat(12) } }).missingPhase,
  );
  assert.equal(hours(), 0);
  assert.equal(
    plan(midnight + 60000, { solarMeasurementSource: { since: midnight } }).reason,
    'load',
  );
  assert.equal(hours(), 0);
  const island = plan(midnight + 60000, {
    backupStatus: {
      mode: 'off-grid',
      soc: 40,
      observedAt: new Date(midnight + 60000).toISOString(),
    },
  });
  assert.equal(island.reason, 'grid');
  assert.equal(hours(), 0);

  rows.push({ ...rows.at(-1), t: midnight + Q });
  publish(midnight + Q);
  const next = plan(midnight + Q + 1000);
  assert.equal(next.plan.length, 96);
  assert.deepEqual(dates(), ['2026-10-29']);
  assert.equal(hours(), 1);

  const corrected = rows.find((r) => r.t === midnight - 2 * 96 * Q + 2 * Q);
  corrected.phaseCurrent = { grid: { ...corrected.phaseCurrent.grid, peakA: [5, 9, 25] } };
  publish(midnight + Q);
  const repaired = plan(midnight + Q + 1000);
  assert.deepEqual(dates(), ['2026-10-27']);
  assert.equal(hours(), 24);
  assert.ok(next.plan[0].buyKWh > 0);
  assert.equal(repaired.plan[0].buyKWh, 0);

  // Select a newly commissioned PV source with just one comparable quarter for the first slot.
  const recent = rows.find((r) => r.t === midnight - 96 * Q + 2 * Q);
  recent.fieldCoverageMs = { ...recent.fieldCoverageMs, pvW: Q - 10000 };
  recent.counterRecovery = {
    solar: {
      from: recent.t + 10000,
      to: recent.t + 20000,
      coverageMs: 10000,
      correctionWh: { pvWh: 20.25 },
      maxCollectionSkewMs: 2000,
    },
  };
  publish(midnight + Q);
  const metered = plan(midnight + Q + 1000, { solarMeasurementSource: { since: recent.t } });
  assert.equal(metered.plan[0].solarWh, recent.pvWh + 20.25);
  assert.deepEqual(dates(), ['2026-10-28']);
  assert.equal(hours(), 24);

  // A damaged newly published day must invalidate the plan until the block can be read again.
  corrected.pvWh++;
  publish(midnight + Q);
  const day = archive.head().days.find((d) => d.date === '2026-10-27');
  const indexKey = 'quarterDay-' + day.date + '-' + day.bank;
  const good = db.get(indexKey);
  db.delete(indexKey);
  const { data } = fixture(midnight + Q + 1000);
  assert.equal(
    getBatteryPlan({ app: { history }, settings: { get: (k) => data[k] } }, midnight + Q + 1000)
      .plan.length,
    0,
  );
  db.set(indexKey, good);
  assert.equal(plan(midnight + Q + 1000).plan.length, 96);
});
