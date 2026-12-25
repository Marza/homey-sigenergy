'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  vm = require('node:vm');
const { getOverview } = require('../widgets/energy-overview/api');
const { plantDrivers } = require('./widget-helper');
const now = Date.parse('2026-11-13T20:00Z');
function snapshot(values = {}, failures = [], plant = null) {
  return getOverview(
    {
      homey: {
        drivers: plantDrivers(() => plant),
        settings: {
          get(key) {
            if (failures.includes(key)) throw new Error('private failure');
            return values[key];
          },
          set() {
            throw new Error('Writes forbidden');
          },
        },
      },
    },
    now,
  );
}
test('widget manifest is registered without Compose and has only one read-only API', () => {
  const app = require('../app.json'),
    definition = require('../widgets/energy-overview/widget.compose.json');
  assert.equal(app.compatibility, '>=12.4.5');
  assert.deepEqual(app.widgets['energy-overview'], { id: 'energy-overview', ...definition });
  assert.deepEqual(definition.api, { getOverview: { method: 'GET', path: '/' } });
  assert.equal(definition.height, undefined);
  for (const mode of ['light', 'dark'])
    assert.deepEqual(
      [
        ...fs
          .readFileSync(path.join(__dirname, `../widgets/energy-overview/preview-${mode}.png`))
          .subarray(0, 8),
      ],
      [137, 80, 78, 71, 13, 10, 26, 10],
    );
});
test('snapshot excludes credentials, addresses, unknown fields and historical readings', () => {
  const secret = 'DO-NOT-EXPOSE';
  const r = snapshot({
    tibberToken: secret,
    tibberHomeId: secret,
    nibeHost: secret,
    sourceConfig: { sigenergy: { configured: true, enabled: true, private: secret } },
    sigenergyStatus: { readAt: new Date(now).toISOString() },
    historyState: {
      schema: 3,
      slots: [
        {
          t: now,
          counts: { gridW: 1, pvW: 1, soc: 1, essW: 2, secret },
          sum: { gridW: 2000, pvW: 500, soc: 70, essW: 4800, secret },
          secret,
        },
        { t: now - 900000, secret },
      ],
    },
    nibeStatus: { readAt: new Date(now).toISOString(), readings: { outdoorC: 3, secret }, secret },
    demandTariff: {
      start: '07:00',
      end: '20:00',
      weekdays: [1],
      peakCount: 5,
      distinctDays: true,
      rateSekPerKw: 100,
      secret,
    },
    demandEstimate: {
      month: '2026-11',
      averageKw: 3,
      estimatedSek: 300,
      secret,
      coverage: { missingHours: 1, secret },
    },
    tariffOptimization: {
      status: 'provisional',
      baseline: { month: '2026-11', secret },
      best: { simulatedDemandSek: 250, demandSavingSek: 50, secret },
    },
    optimizationRecommendation: {
      updatedAt: new Date(now).toISOString(),
      status: 'illustrative',
      capKW: 3,
      reservePercent: 20,
      reason: secret,
      secret,
    },
  });
  assert.equal(r.schema, 2);
  assert.equal(r.values.plant, null);
  assert.equal(r.values.historyState, undefined);
  assert.equal(r.values.nibeStatus.readings.outdoorC, 3);
  assert.equal(r.values.demandEstimate.estimatedSek, 300);
  assert.equal(r.values.tariffOptimization, undefined);
  assert.ok(!JSON.stringify(r).includes(secret));
  assert.ok(!JSON.stringify(r).includes('tibberToken'));
});
test('invoice pricing preserves historical rates and follows the exact Telge winter profile', () => {
  const { tariffKey } = require('../lib/tariff-config');
  const tariff = {
    start: '07:00',
    end: '20:00',
    weekdays: [1, 2, 3, 4, 5],
    months: [1, 2, 3, 11, 12],
    calendar: 'se-telge',
    distinctDays: true,
    peakCount: 5,
    rateSekPerKw: 125.1,
  };
  const invoice = (month, config = tariff, averageKw = 1.25) =>
    snapshot({
      demandTariff: config,
      demandEstimate: {
        month,
        tariffKey: tariffKey(config),
        status: 'provisional',
        averageKw,
      },
    }).values.demandEstimate.invoice;
  const next = { ...tariff, rateSekPerKw: 128.5 };
  for (const month of ['2026-11', '2026-12']) {
    assert.deepEqual(invoice(month), {
      basisKw: 1.25,
      rateExVat: 100.1,
      netSek: 125.13,
      grossSek: 156.41,
    });
    assert.equal(invoice(month, next), null);
  }
  for (const month of [
    '2027-01',
    '2027-02',
    '2027-03',
    '2027-11',
    '2027-12',
    '2028-01',
    '2035-12',
  ]) {
    assert.equal(invoice(month), null);
    assert.deepEqual(invoice(month, next), {
      basisKw: 1.25,
      rateExVat: 102.8,
      netSek: 128.5,
      grossSek: 160.63,
    });
  }
  for (const month of ['2026-03', '2026-10', '2027-04', '2027-10', '2028-04', '2027-1']) {
    assert.equal(invoice(month), null);
    assert.equal(invoice(month, next), null);
  }
  assert.equal(invoice('2026-12', { ...tariff, rateSekPerKw: 130 }), null);
  for (const change of [
    { rateSekPerKw: 102.8 },
    { calendar: 'none' },
    { peakCount: 3 },
    { distinctDays: false },
    { start: '08:00' },
    { months: undefined },
    { weekdays: [1, 2, 3, 4] },
  ])
    assert.equal(invoice('2027-01', { ...next, ...change }), null);
  // Synthetic discriminator: truncation to watts would give 4.234 kW.
  assert.deepEqual(invoice('2027-01', next, 4.2348), {
    basisKw: 4.235,
    rateExVat: 102.8,
    netSek: 435.36,
    grossSek: 544.2,
  });
  assert.equal(invoice('2027-01', next, 0).grossSek, 0);
  for (const kw of [-1, null, NaN, Infinity, Number.MAX_SAFE_INTEGER])
    assert.equal(invoice('2027-01', next, kw), null);
});
test('source and settings failures remain explicit', () => {
  const failed = snapshot({}, ['nibeHost', 'demandTariff']);
  assert.equal(failed.sources.sigenergy.usable, false);
  assert.equal(failed.sources.nibe.status, 'error');
  assert.ok(failed.errors.includes('demandTariff'));
  for (const [raw, expected] of [
    ['ECONNREFUSED private-host', 'ECONNREFUSED'],
    ['ETIMEDOUT private-host', 'ETIMEDOUT'],
    ['EHOSTUNREACH private-host', 'EHOSTUNREACH'],
    ['Illegal data address private-host', 'Illegal register address'],
    ['other private-host', 'Avläsningen misslyckades'],
  ]) {
    const r = snapshot({
      sourceConfig: { sigenergy: { configured: true, enabled: true } },
      sigenergyError: raw,
    });
    assert.equal(r.sources.sigenergy.error, expected);
    assert.ok(!JSON.stringify(r).includes('private-host'));
  }
});
test('most recent independent samples override quarter history and reject missing or expired readings', () => {
  const enabled = { configured: true, enabled: true };
  const time = new Date(now).toISOString();
  const values = {
    sourceConfig: { sigenergy: enabled, evdc: enabled, evac: enabled, household: enabled },
    sigenergyStatus: { readAt: time },
    householdCounterStatus: { readAt: time, powerW: 3100, averageKW: 1.6 },
    lastEvdc: { readAt: time, powerW: -500 },
    lastEvac: { readAt: time, powerW: 0 },
    historySlots: [{ t: now, counts: { gridW: 1 }, sum: { gridW: 9999 } }],
  };
  const plant = {
    readAt: now,
    maxAgeMs: 30000,
    gridMode: 0,
    gridW: -20,
    essW: 0,
    pvW: 2100,
    soc: 65.7,
    secret: 'private',
  };
  const live = snapshot(values, [], plant).values;
  assert.deepEqual(live.plant, { readAt: now, gridW: -20, essW: 0, pvW: 2100, soc: 65.7 });
  assert.deepEqual([live.houseW, live.dcW, live.acW], [3100, -500, 0]);
  assert.equal(snapshot(values, [], { ...plant, gridMode: 1 }).values.plant.gridW, null);
  assert.equal(snapshot(values, [], { ...plant, essW: null }).values.plant.soc, 65.7);
  for (const readAt of [now + 1, now - 30001])
    assert.equal(snapshot(values, [], { ...plant, readAt }).values.plant, null);
  values.lastEvdc.errors = { powerW: 'failed' };
  values.lastEvac.readAt = new Date(now - 100000).toISOString();
  values.householdCounterStatus.powerW = null;
  const missing = snapshot(values, [], plant).values;
  assert.deepEqual([missing.houseW, missing.dcW, missing.acW], [null, null, null]);
  values.lastEvac.readAt = time;
  assert.equal(snapshot(values, ['evacError'], plant).values.acW, null);
  assert.equal(snapshot(values, ['evacError'], plant).values.plant.gridW, -20);
});
function view() {
  const elements = new Map(),
    pending = [],
    timeouts = [],
    timers = [],
    heights = [];
  let ready = 0;
  const document = {
    body: { scrollHeight: 720 },
    getElementById(id) {
      if (!elements.has(id))
        elements.set(
          id,
          id === 'widget-content'
            ? { getBoundingClientRect: () => ({ height: 720 }) }
            : { textContent: '' },
        );
      return elements.get(id);
    },
  };
  const Homey = {
    api(method, url) {
      assert.equal(method, 'GET');
      assert.equal(url, '/');
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    ready(options) {
      ready++;
      heights.push(options.height);
    },
    setHeight(height) {
      heights.push(height);
      return Promise.resolve();
    },
  };
  const context = vm.createContext({
    Homey,
    document,
    setInterval: (fn) => timers.push(fn),
    setTimeout: (fn) => timeouts.push(fn),
    clearTimeout() {},
  });
  const directory = path.join(__dirname, '../widgets/energy-overview/public');
  const html = fs.readFileSync(path.join(directory, 'index.html'), 'utf8');
  for (const match of html.matchAll(/<script src="([^"]+)"><\/script>/g))
    if (!match[1].startsWith('/'))
      vm.runInContext(fs.readFileSync(path.join(directory, match[1]), 'utf8'), context);
  vm.runInContext(
    [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n'),
    context,
  );
  vm.runInContext('onHomeyReady(Homey)', context);
  return {
    pending,
    timeouts,
    timers,
    heights,
    elements,
    get ready() {
      return ready;
    },
  };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
test('widget renders measured battery direction, idle and missing power independently of SoC', async () => {
  const v = view();
  const values = {
    sourceConfig: { sigenergy: { configured: true, enabled: true } },
    sigenergyStatus: { readAt: new Date(now).toISOString() },
  };
  for (const [essW, text] of [
    [2400, 'Laddar 2,4 kW'],
    [-1600, 'Urladdar 1,6 kW'],
    [0, 'Vila 0 kW'],
    [null, '–'],
  ]) {
    const plant = { readAt: now, maxAgeMs: 30000, essW, soc: 65.7 };
    v.pending.at(-1).resolve(snapshot(values, [], plant));
    await flush();
    assert.equal(v.elements.get('batteryPower').textContent, text);
    assert.equal(v.elements.get('soc').textContent, '65,7 %');
    v.timers[0]();
  }
});
test('actual widget bridge needs no settings API, handles network failure/recovery and resizes', async () => {
  const v = view();
  assert.equal(v.ready, 0);
  v.pending[0].reject(new Error('network'));
  await flush();
  assert.equal(v.ready, 1);
  assert.match(v.elements.get('state').textContent, /Kunde inte läsa/);
  assert.equal(v.elements.get('soc').textContent, '–');
  assert.equal(v.elements.get('batteryPower').textContent, '–');
  v.timers[0]();
  v.pending[1].resolve(snapshot());
  await flush();
  assert.equal(v.ready, 1);
  assert.equal(v.elements.get('state').textContent, 'Ingen aktuell anläggningsavläsning');
  assert.ok(v.heights.every((h) => h === 722));
  v.timers[0]();
  v.pending[2].resolve({ schema: 9 });
  await flush();
  assert.match(v.elements.get('state').textContent, /Kunde inte läsa/);
});
test('late API responses cannot replace a newer refresh', async () => {
  const v = view();
  v.timers[0]();
  v.pending[1].resolve(snapshot());
  await flush();
  assert.equal(v.elements.get('state').textContent, 'Ingen aktuell anläggningsavläsning');
  v.pending[0].reject(new Error('old failure'));
  await flush();
  assert.equal(v.elements.get('state').textContent, 'Ingen aktuell anläggningsavläsning');
});

test('hung API requests time out and a late response cannot restore stale values', async () => {
  const v = view();
  v.timeouts[0]();
  assert.equal(v.ready, 1);
  assert.match(v.elements.get('state').textContent, /Kunde inte läsa/);
  v.pending[0].resolve(snapshot());
  await flush();
  assert.match(v.elements.get('state').textContent, /Kunde inte läsa/);
  v.timers[0]();
  v.pending[1].resolve(snapshot());
  await flush();
  assert.equal(v.elements.get('state').textContent, 'Ingen aktuell anläggningsavläsning');
});

test('widget omits arbitrary peak metadata and preserves zero/unknown selection counts', () => {
  for (const [peaks, count] of [
    [[], 0],
    [[{ kw: 1, date: 'PRIVATE_DATE' }], null],
    [undefined, null],
    [[{ kw: NaN }], null],
    [Array(32).fill({ kw: 1 }), null],
  ]) {
    const r = snapshot({ demandEstimate: { status: 'insufficient-data', selectedPeaks: peaks } });
    assert.equal(r.values.demandEstimate.selectedPeakCount, count);
    assert.ok(!JSON.stringify(r).includes('PRIVATE_DATE'));
    assert.equal(r.values.demandEstimate.selectedPeaks, undefined);
  }
});

test('peak details are bounded, sanitized, unique and closed; a partial mean never changes the fee', () => {
  const t = now - 3600000;
  for (const [peaks, valid] of [
    [[{ t, kw: 0, secret: 'PRIVATE_PEAK' }], true],
    [
      [
        { t, kw: 2 },
        { t: t - 86400000, kw: 4 },
      ],
      true,
    ],
    [[{ t: now, kw: 2 }], false],
    [[{ t: Date.parse('2026-10-31T21:00Z'), kw: 2 }], false],
    [[{ t: Date.parse('2026-10-31T23:00Z'), kw: 2 }], true],
    [[{ t: t + 1, kw: 2 }], false],
    [[{ t: -1, kw: 2 }], false],
    [
      [
        { t, kw: 2 },
        { t, kw: 4 },
      ],
      false,
    ],
    [[{ t, kw: -1 }], false],
    [[{ t, kw: NaN }], false],
  ]) {
    const r = snapshot({
      demandEstimate: {
        status: 'insufficient-data',
        month: '2026-11',
        averageKw: null,
        estimatedSek: null,
        selectedPeaks: peaks,
      },
    }).values.demandEstimate;
    assert.equal(r.selectedPeakCount, valid ? peaks.length : null);
    if (valid) {
      assert.equal(r.selectedPeakHours.length, peaks.length);
      assert.equal(r.observedAverageKw, peaks.reduce((n, p) => n + p.kw, 0) / peaks.length);
    } else {
      assert.equal(r.selectedPeakHours, null);
      assert.equal(r.observedAverageKw, null);
    }
    assert.equal(r.estimatedSek, null);
    assert.equal(r.averageKw, null);
    assert.ok(!JSON.stringify(r).includes('PRIVATE_PEAK'));
  }
});

test('real first-day tariff selection exposes the observed maximum before the five-day calculation is ready', () => {
  const { calculateDemandCharge } = require('../lib/demand-tariff');
  const tariff = {
    start: '07:00',
    end: '20:00',
    weekdays: [1, 2, 3, 4, 5],
    peakCount: 5,
    distinctDays: true,
    rateSekPerKw: 100,
  };
  const t = Date.parse('2026-11-13T09:00Z');
  const rows = [6, 3].flatMap((kw, h) =>
    [0, 1, 2, 3].map((i) => ({
      t: t + h * 3600000 + i * 900000,
      gridWh: kw * 250,
      coverageMs: 900000,
    })),
  );
  const result = calculateDemandCharge(rows, tariff, '2026-11', { nowMs: now });
  assert.equal(result.status, 'insufficient-data');
  assert.equal(result.averageKw, null);
  assert.equal(result.estimatedSek, null);
  const output = snapshot({ demandTariff: tariff, demandEstimate: result }).values.demandEstimate;
  assert.equal(output.selectedPeakCount, 1);
  assert.equal(output.observedAverageKw, 6);
  assert.deepEqual(output.selectedPeakHours, [{ t, kw: 6 }]);
  assert.equal(output.estimatedSek, null);
});
