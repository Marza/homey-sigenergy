'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const {
  fetchHistoryPrices,
  normalizeHours,
  HOUR: H,
  PriceError,
} = require('../lib/pricing/tibber-history-fetch');
const { DataDiagnostics } = require('../lib/data-diagnostics');
const { OperationCpu } = require('../lib/operation-cpu');
const { TibberHistoryPrices, safeCache } = require('../lib/pricing/tibber-history-prices');
const { observedCosts, contractHash } = require('../lib/pricing/observed-costs');
const NOW = Date.parse('2026-06-10T12:00:00Z'),
  T = NOW - H,
  Q = H / 4;
const contract = () => ({
  schema: 2,
  currency: 'SEK',
  source: 'Synthetic contract',
  checkedOn: '2026-06-01',
  importPriceBasis: 'spot-ex-vat',
  importIncludesEnergyTax: false,
  energyTaxExVatSekPerKWh: 0.31,
  gridImportExVatSekPerKWh: 0.09,
  otherImportExVatSekPerKWh: 0.06,
  gridExportBenefitSekPerKWh: 0.04,
  gridExportFeeSekPerKWh: 0.01,
  vatRate: 0.25,
  batteryWearSekPerKWh: 0.12,
});
const slots = () =>
  Array.from({ length: 4 }, (_, i) => ({
    schema: 2,
    t: T + i * Q,
    coverageMs: Q,
    directionalCoverageMs: Q,
    importWh: 250,
    exportWh: 125,
    gridWh: 125,
  }));
function node(t = T, direction = 'consumption', price = direction === 'consumption' ? 1.2 : -0.2) {
  return {
    from: new Date(t).toISOString(),
    to: new Date(t + H).toISOString(),
    unitPrice: price,
    unitPriceVAT: direction === 'consumption' ? 0.24 : 0,
    currency: 'SEK',
    ...(direction === 'consumption'
      ? { consumption: 1, consumptionUnit: 'kWh', cost: price }
      : { production: 0.5, productionUnit: 'kWh', profit: price * 0.5 }),
  };
}
const home = (c = [node()], p = [node(T, 'production')]) => ({
  id: 'synthetic-home',
  consumption: { nodes: c },
  production: p === null ? null : { nodes: p },
});
const response = (data, status = 200, retry) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => retry },
  text: async () => JSON.stringify(data),
});
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const testRoot = fs.mkdtempSync(join(tmpdir(), 'tibber-price-tests-'));
test.after(() => fs.rmSync(testRoot, { recursive: true, force: true }));

// Recreate the settings layout left by the previous release.
function legacyCache(f) {
  const snapshot = f.service.readCache();
  f.data.tibberHistoryPriceSync = f.service.savedSyncState();
  f.data.tibberHistoryPriceCache = snapshot;
  return snapshot;
}
function fixture(fetchImpl) {
  let now = NOW;
  const data = {
    tibberToken: 'synthetic-token',
    tibberHomeId: 'synthetic-home',
    sourceConfig: { tibber: { revision: 'revision-a' } },
    costContract: contract(),
  };
  const homey = {
    settings: {
      get: (k) => data[k],
      set: (k, v) => {
        data[k] = v;
      },
    },
    app: { history: { getSlots: slots } },
  };
  const directory = fs.mkdtempSync(join(testRoot, 'archive-'));
  const service = new TibberHistoryPrices(homey, {
    directory,
    now: () => now,
    fetchImpl:
      fetchImpl ||
      (async (_url, opts) => {
        const { query } = JSON.parse(opts.body);
        return response({
          data: query.includes('homes {')
            ? { viewer: { homes: [{ id: 'synthetic-home' }] } }
            : { viewer: { home: home() } },
        });
      }),
  });
  return {
    homey,
    directory,
    data,
    service,
    setNow: (n) => {
      now = n;
    },
  };
}
const fetchOptions = () => ({
  token: 'synthetic-token',
  homeId: 'synthetic-home',
  from: T,
  to: NOW,
});
const tick = () => new Promise((r) => setImmediate(r));
test('fetch uses existing PAT and selected home with bounded GraphQL variables only', async () => {
  const calls = [];
  const rows = await fetchHistoryPrices({
    ...fetchOptions(),
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      const { query, variables } = JSON.parse(opts.body);
      if (!variables) return response({ data: { viewer: { homes: [{ id: 'synthetic-home' }] } } });
      assert.equal(variables.last, 1);
      assert.equal(Buffer.from(variables.before, 'base64').toString(), new Date(NOW).toISOString());
      assert.match(query, /production\(resolution: HOURLY/);
      return response({ data: { viewer: { home: home() } } });
    },
  });
  assert.equal(rows[0].production.price, -0.2);
  assert.equal(rows[0].consumption.price, 1.2);
  assert.equal(rows[0].consumption.vatAmount, 0.24);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.url, 'https://api.tibber.com/v1-beta/gql');
    assert.equal(c.opts.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(c.opts.redirect, 'error');
  }
});
test('32-day window pages into at most 744-hour queries without inventing missing hours', async () => {
  const counts = [];
  const result = await fetchHistoryPrices({
    ...fetchOptions(),
    from: NOW - 32 * 24 * H,
    fetchImpl: async (_url, o) => {
      const v = JSON.parse(o.body).variables;
      if (!v) return response({ data: { viewer: { homes: [{ id: 'synthetic-home' }] } } });
      counts.push(v.last);
      return response({ data: { viewer: { home: home([], []) } } });
    },
  });
  assert.deepEqual(counts, [744, 24]);
  assert.deepEqual(result, []);
});
test('normalizer preserves signed unit prices; VAT and missing production are not guessed', () => {
  assert.equal(normalizeHours(home(), 'synthetic-home', T, NOW)[0].production.price, -0.2);
  assert.equal(
    normalizeHours(home([node()], null), 'synthetic-home', T, NOW)[0].production,
    undefined,
  );
  assert.equal(
    normalizeHours(
      home([{ ...node(), unitPrice: null, currency: null }], []),
      'synthetic-home',
      T,
      NOW,
    )[0].consumption,
    undefined,
  );
  assert.equal(
    normalizeHours(home([node(T, 'consumption', -0.1)], []), 'synthetic-home', T, NOW)[0]
      .consumption.price,
    -0.1,
  );
  for (const change of [
    { unitPrice: '1.2' },
    { unitPrice: NaN },
    { unitPriceVAT: Infinity },
    { currency: 'EUR' },
    { consumption: -1 },
    { consumptionUnit: 'Wh' },
    { cost: Infinity },
    { cost: 99 },
    { from: '2026-02-30T00:00:00Z' },
    { from: '2026-06-10T11:15:00Z' },
    { to: new Date(NOW + H).toISOString() },
  ])
    assert.throws(() => normalizeHours(home([{ ...node(), ...change }]), 'synthetic-home', T, NOW));
  assert.throws(() => normalizeHours(home(), 'different-home', T, NOW), /invalid-home/);
  assert.throws(
    () => normalizeHours({ ...home(), consumption: null }, 'synthetic-home', T, NOW),
    /invalid-history/,
  );
  const duplicateHome = home([node(), node(T, 'consumption', 2)], []);
  assert.throws(
    () => normalizeHours(duplicateHome, 'synthetic-home', T - H, NOW),
    /conflicting-history/,
  );
  assert.equal(normalizeHours(home([node(), node()], []), 'synthetic-home', T - H, NOW).length, 1);
});
test('HTTP, GraphQL, JSON and network errors never echo private upstream messages', async () => {
  for (const [status, code] of [
    [401, 'authorization-required'],
    [429, 'rate-limited'],
    [500, 'upstream-unavailable'],
  ])
    await assert.rejects(
      fetchHistoryPrices({
        ...fetchOptions(),
        fetchImpl: async () => response({ private: 'secret' }, status, '120'),
      }),
      (e) => e.code === code && !e.message.includes('secret'),
    );
  await assert.rejects(
    fetchHistoryPrices({
      ...fetchOptions(),
      fetchImpl: async () => {
        throw Error('private-token');
      },
    }),
    /network-error/,
  );
  for (const body of [
    '{',
    'x'.repeat(2 * 1024 * 1024 + 1),
    JSON.stringify({ errors: [{ message: 'private-token' }] }),
  ])
    await assert.rejects(
      fetchHistoryPrices({
        ...fetchOptions(),
        fetchImpl: async () => ({ ok: true, text: async () => body }),
      }),
      (e) => !e.message.includes('private-token'),
    );
  await assert.rejects(
    fetchHistoryPrices({
      ...fetchOptions(),
      fetchImpl: async () => response({ data: { viewer: { homes: [] } } }),
    }),
    /invalid-home/,
  );
  for (const change of [
    { token: '' },
    { homeId: '../bad' },
    { from: T + 1 },
    { to: T },
    { from: NOW - 33 * 24 * H },
  ])
    await assert.rejects(fetchHistoryPrices({ ...fetchOptions(), ...change }));
});
test('service reuses configured credentials and bound single-home price cache; confirmation required', async () => {
  const f = fixture();
  assert.equal(f.service.status().configured, true);
  await f.service.sync();
  assert.equal(f.data.tibberHistoryPriceCache, undefined);
  assert.throws(() => f.service.confirm({}), /home-confirmation/);
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  assert.equal(f.service.status().priceHours, 1);
  assert.equal(f.data.tibberToken, 'synthetic-token');
  assert.doesNotMatch(
    JSON.stringify(f.service.status()),
    /synthetic-token|synthetic-home|revision-a/,
  );
  f.data.tibberHomeId = '';
  assert.equal(f.service.status().homeSelected, false);
  f.data.priceCache = {
    homeId: 'synthetic-home',
    selectedHomeId: null,
    configRevision: 'revision-a',
  };
  assert.equal(f.service.status().homeSelected, true);
  f.data.priceCache.configRevision = 'other';
  assert.equal(f.service.status().homeSelected, false);
  assert.throws(() => f.service.confirm({ confirmSamePlant: true }), /select-home/);
  f.data.tibberToken = '';
  assert.equal(f.service.status().configured, false);
});
test('sync serializes, preserves good cache on error and respects retry backoff', async () => {
  const f = fixture();
  f.service.confirm({ confirmSamePlant: true });
  await Promise.all([f.service.sync(), f.service.sync()]);
  const c = legacyCache(f);
  assert.equal(f.service.status().syncStatus, 'ok');
  await f.service.sync();
  assert.equal(f.data.tibberHistoryPriceCache, c);
  f.setNow(NOW + 24 * H);
  f.service.fetch = async () => {
    throw Error('private');
  };
  await f.service.sync();
  assert.equal(f.service.status().syncStatus, 'network-error');
  assert.equal(f.data.tibberHistoryPriceCache, c);
  f.homey.app.history.getSlots = () => [];
  f.setNow(NOW + 25 * H);
  await f.service.sync();
  assert.equal(f.service.status().syncStatus, 'waiting-for-energy');
});
test('a pending fetch overlays the saved result and persists only its terminal error and retry deadline', async () => {
  const f = fixture();
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  const saved = f.service.savedSyncState();
  const now = NOW + 2 * H;
  f.setNow(now);
  const gate = Promise.withResolvers();
  let requests = 0;
  f.service.fetch = async () => {
    requests++;
    return gate.promise;
  };
  const writes = [];
  const set = f.homey.settings.set;
  f.homey.settings.set = (key, value) => {
    if (key === 'tibberHistoryPriceCache') writes.push(value.sync.status);
    set(key, value);
  };
  const scheduled = f.service.sync('timer');
  const manual = f.service.sync();
  assert.equal(f.service.status().syncStatus, 'fetching');
  assert.equal(f.service.status().nextAttemptAt, now + H);
  assert.equal(f.service.savedSyncState(), saved);
  assert.deepEqual(writes, []);
  const freshService = () =>
    new TibberHistoryPrices(f.homey, {
      directory: f.directory,
      now: () => now,
      fetchImpl: f.service.fetch,
    });
  assert.equal(freshService().status().syncStatus, 'ok');

  gate.resolve(response(null, 429, '7200'));
  const [a, b] = await Promise.all([scheduled, manual]);
  assert.deepEqual(a, b);
  assert.equal(a.syncStatus, 'rate-limited');
  assert.equal(a.nextAttemptAt, now + 2 * H);
  assert.deepEqual(await freshService().sync('timer'), a);
  assert.deepEqual(writes, ['rate-limited']);
  assert.equal(requests, 1);
});

test('restart retries an interrupted fetch even with a legacy fetching marker', async () => {
  const f = fixture();
  f.service.confirm({ confirmSamePlant: true });
  const fetchImpl = f.service.fetch;
  const legacy = {
    revision: f.service.session().revision,
    status: 'fetching',
    lastAttemptAt: NOW,
    nextAttemptAt: NOW + H,
  };
  f.data.tibberHistoryPriceSync = legacy;
  assert.equal(f.service.status().syncStatus, null);
  assert.equal(f.service.status().nextAttemptAt, null);
  const gate = Promise.withResolvers();
  f.service.fetch = () => gate.promise;
  const interrupted = f.service.sync('timer');
  assert.equal(f.service.status().syncStatus, 'fetching');
  assert.equal(f.data.tibberHistoryPriceSync, legacy);
  f.service.stop();
  assert.equal(f.service.status().syncStatus, null);

  const restarted = new TibberHistoryPrices(f.homey, {
    directory: f.directory,
    fetchImpl,
    now: () => NOW,
  });
  assert.equal((await restarted.sync('timer')).syncStatus, 'ok');
  const completed = f.service.savedSyncState();
  gate.resolve(response(null, 429));
  await interrupted;
  assert.equal(f.service.savedSyncState(), completed);
});
test('a due sync reads the indexed start once and rounds a partial first hour down', async () => {
  const f = fixture();
  const events = [];
  const windows = [];
  f.homey.app.memoryLog = { record: (event) => events.push(event) };
  f.homey.app.history = {
    getIndexedQuarterStart(from, end) {
      windows.push([from, end]);
      return T + Q;
    },
    getSlots: () => assert.fail('indexed sync must not expand the archive'),
  };
  f.service.confirm({ confirmSamePlant: true });
  assert.equal((await f.service.sync()).syncStatus, 'ok');
  assert.equal(f.service.readCache().rows[0].t, T);
  await f.service.sync();
  assert.deepEqual(windows, [[NOW - 32 * 24 * H, NOW]]);
  assert.deepEqual(events, ['tibber-window-start', 'tibber-window-done']);
});
test('five-minute checks distinguish a fetch from backoff and exclude other CPU during network waits', async () => {
  let clock = NOW,
    used = 0;
  const minutes = [];
  const f = fixture(async (_url, options) => {
    await tick();
    used += 1_000_000;
    return {
      ok: true,
      async text() {
        await tick();
        used += 2_000_000;
        return JSON.stringify({
          data: {
            viewer: JSON.parse(options.body).variables
              ? { home: home() }
              : { homes: [{ id: 'synthetic-home' }] },
          },
        });
      },
    };
  });
  f.homey.app.memoryLog = {
    record() {},
    cpu: new OperationCpu(
      minutes,
      () => clock,
      () => ++used,
    ),
  };
  f.service.confirm({ confirmSamePlant: true });
  const [a, b] = await Promise.all([f.service.sync('timer'), f.service.sync()]);
  assert.deepEqual(a, b);
  assert.equal(a.syncStatus, 'ok');
  assert.equal(minutes[0].timerChecks, 1);
  assert.equal(minutes[0].manualChecks, undefined);
  assert.equal(minutes[0].fetches, 1);
  assert.equal(minutes[0].requestedHours, 1);
  assert.ok(minutes[0].responseUs > 0 && minutes[0].responseUs < 100);
  assert.ok(minutes[0].checkUs > 0 && minutes[0].checkUs < 100);
  assert.ok(Number.isFinite(minutes[0].waitMs));
  clock += 300000;
  f.setNow(clock);
  await f.service.sync('timer');
  assert.equal(minutes[1].timerChecks, 1);
  assert.ok(minutes[1].checkUs > 0);
  assert.equal(minutes[1].fetches, undefined);
  assert.equal(minutes[1].requestedHours, undefined);
  assert.equal(minutes[1].waitMs, undefined);
  assert.equal(minutes[1].responseUs, undefined);
  await f.service.sync();
  assert.equal(minutes[1].manualChecks, 1);
});
test('Tibber CPU attributes settings writes to their enclosing check or response', async (t) => {
  for (const failed of [false, true]) {
    await t.test(failed ? 'failed cache write' : 'successful publication', async () => {
      const { homey, service } = fixture();
      const minutes = [];
      let used = 0;
      const cpu = new OperationCpu(
        minutes,
        () => NOW,
        () => used,
      );
      homey.app.memoryLog = { cpu, record() {} };
      const journal = new DataDiagnostics(homey.settings, () => NOW, cpu);
      homey.app.dataDiagnostics = journal;
      const writeDay = service.archive.writeDay.bind(service.archive);
      service.archive.writeDay = (...args) => {
        used += 7000;
        if (failed) throw Error('unavailable');
        return writeDay(...args);
      };
      const set = homey.settings.set;
      homey.settings.set = (key, value) => {
        if (key === 'dataGapDiagnostics') used += 11000;
        if (['tibberHistoryPriceSync', 'tibberHistoryPriceCache'].includes(key)) used += 5000;
        set(key, value);
      };
      journal.record('app', 'app-started');
      service.confirm({ confirmSamePlant: true });
      const result = await service.sync();
      assert.equal(result.syncStatus, failed ? 'history-fetch-failed' : 'ok');
      const [row] = minutes;
      assert.equal(row.checkUs, 0);
      assert.equal(row.checkSyncWriteUs, undefined);
      assert.equal(row.checkCacheWriteUs, undefined);
      assert.equal(row.responseCacheWriteUs, 7000);
      assert.equal(row.responseJournalWriteUs, failed ? 11000 : undefined);
      assert.equal(row.responseSyncWriteUs, 5000);
      assert.equal(row.responseUs, failed ? 23000 : 12000);
      journal.record('grid', 'modbus-timeout');
      await service.sync();
      assert.equal(row.responseJournalWriteUs, failed ? 11000 : undefined);
      assert.equal(row.checkSyncWriteUs, undefined);
      assert.equal(row.responseUs, failed ? 23000 : 12000);
    });
  }
});
test('missing production retries hourly and never replaces it with a consumption price', async () => {
  const f = fixture(async (_u, o) =>
    response({
      data: JSON.parse(o.body).variables
        ? { viewer: { home: home([node()], null) } }
        : { viewer: { homes: [{ id: 'synthetic-home' }] } },
    }),
  );
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  assert.equal(f.service.status().syncStatus, 'partial');
  assert.equal(f.service.status().nextAttemptAt, NOW + H);
  assert.equal(f.service.ledger().totals, null);
  assert.equal(f.service.ledger().missingProductionHours, 1);
});
test('token/home changes and shutdown reject pending results and existing cache', async () => {
  let release;
  const f = fixture(async () => {
    await new Promise((r) => {
      release = r;
    });
    return response({ data: { viewer: { homes: [{ id: 'synthetic-home' }] } } });
  });
  f.service.confirm({ confirmSamePlant: true });
  const pending = f.service.sync();
  await tick();
  f.data.tibberToken = 'changed';
  assert.equal(f.service.status().syncStatus, null);
  release();
  await pending;
  assert.equal(f.data.tibberHistoryPriceCache, undefined);
  assert.equal(f.service.status().confirmed, false);
  const g = fixture();
  g.service.confirm({ confirmSamePlant: true });
  await g.service.sync();
  g.data.tibberHomeId = 'other-home';
  assert.equal(g.service.status().priceHours, 0);
  assert.equal(g.service.ledger().status, 'no-prices');
  g.service.stop();
  await g.service.sync();
  assert.throws(() => g.service.write('x', 1), /stopped/);
});
test('ledger groups only complete closed four-quarter hours and is always indicative', async () => {
  const f = fixture();
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  const r = f.service.ledger();
  assert.equal(r.status, 'indicative-hourly');
  assert.equal(r.matchedHours, 1);
  assert.equal(r.totals.importCostSek, 1.2);
  assert.equal(r.totals.exportRevenueSek, -0.1);
  assert.equal(r.financiallyComparable, false);
  assert.equal(r.priceResolution, 'HOURLY');
  f.homey.app.history.getSlots = () => slots().slice(1);
  assert.equal(f.service.ledger().totals, null);
  assert.equal(f.service.ledger().unusedEnergyQuarters, 3);
  f.homey.app.history.getSlots = () => [...slots(), { ...slots()[0], t: NOW }];
  assert.equal(f.service.ledger().matchedHours, 1);
  f.homey.app.history.getSlots = () => {
    throw Error();
  };
  assert.equal(f.service.ledger().status, 'energy-unavailable');
});
test('network additions apply purchase VAT only; supplier fees are never duplicated', async () => {
  const f = fixture();
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  assert.throws(() => f.service.options({ includeNetwork: true }), /network-confirmation/);
  assert.throws(() => f.service.options({ includeNetwork: 'yes' }), /invalid-options/);
  f.service.options({ includeNetwork: true, confirmSeparateNetworkComponents: true });
  assert.equal(f.service.ledger().status, 'dated-contract-required');
  f.data.demandTariff = {
    start: '00:00',
    end: '23:00',
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    peakCount: 1,
    distinctDays: false,
    rateSekPerKw: 50,
  };
  const { publishContract, timelineStatus } = require('../lib/pricing/contract-timeline');
  const state = timelineStatus(f.homey);
  publishContract(
    f.homey,
    {
      expectedRevision: state.revision,
      draftHash: state.draftHash,
      from: '2026-06-01',
      confirmEffectiveDate: true,
      confirmTradeComponents: true,
      includeNetwork: true,
    },
    NOW,
  );
  const full = f.service.ledger();
  assert.ok(Math.abs(full.totals.importCostSek - 1.7) < 1e-9);
  assert.ok(Math.abs(full.totals.exportRevenueSek + 0.085) < 1e-9);
  f.data.costContract.otherImportExVatSekPerKWh = 0.1;
  assert.equal(f.service.ledger().componentBasis, 'dated-contract-components');
  f.data.costContract = null;
  assert.equal(f.service.ledger().componentBasis, 'dated-contract-components');
  f.service.options({ includeNetwork: false });
  assert.equal(f.service.ledger().totals.importCostSek, 1.7);
  f.data.tibberHomeId = 'changed';
  assert.throws(() => f.service.options({ includeNetwork: false }), /home-confirmation/);
});
test('safe hourly cache rejects duplicates, malformed, future and cross-source values', () => {
  const c = {
    schema: 1,
    revision: 'r',
    fetchedAt: NOW,
    rows: [{ t: T, consumption: { price: 1 } }],
  };
  assert.equal(safeCache(c, 'r', NOW), c);
  for (const bad of [
    null,
    { ...c, schema: 2 },
    { ...c, revision: 'x' },
    { ...c, fetchedAt: NOW + 1 },
    { ...c, rows: [null] },
    { ...c, rows: [...c.rows, ...c.rows] },
    { ...c, rows: [{ t: T + 1 }] },
    { ...c, rows: [{ t: T, production: { price: NaN } }] },
  ])
    assert.equal(safeCache(bad, 'r', NOW), null);
  assert.ok(contractHash(contract()));
  assert.equal(new PriceError('x').retryMs, H);
});
test('missing hourly prices do not produce totals and private routes delegate to existing-connection service', async () => {
  const f = fixture(),
    s = f.service.session();
  const c = { revision: s.revision, fetchedAt: NOW, rows: [] };
  assert.equal(observedCosts(f.homey, s, c, null, NOW).missingPriceHours, 1);
  c.rows = [{ t: T, consumption: { price: NaN }, production: { price: 1 } }];
  assert.equal(observedCosts(f.homey, s, c, null, NOW).totals, null);
  const api = require('../api'),
    manifest = require('../app.json');
  f.homey.app.tibberHistoryPrices = f.service;
  for (const [name, method] of [
    ['getTibberHistoryPriceStatus', 'status'],
    ['confirmTibberHistoryHome', 'confirm'],
    ['configureTibberHistoryComponents', 'options'],
    ['refreshTibberHistoryPrices', 'sync'],
    ['getObservedCosts', 'ledger'],
  ]) {
    assert.equal(manifest.api[name].public, false);
    f.service[method] = (body) => ({ method, body });
    assert.equal((await api[name]({ homey: f.homey, body: { synthetic: true } })).method, method);
  }
  assert.equal(
    Object.keys(manifest.api).some((k) => /connectTibberData|disconnectTibberData/.test(k)),
    false,
  );
});

test('successful historical prices refresh after a new closed hour and upgrade old daily deadlines', async () => {
  let calls = 0;
  const f = fixture(async (_u, o) => {
    calls++;
    const v = JSON.parse(o.body).variables;
    if (!v) return response({ data: { viewer: { homes: [{ id: 'synthetic-home' }] } } });
    const end = Date.parse(Buffer.from(v.before, 'base64').toString());
    const times = Array.from({ length: v.last }, (_, i) => end - (v.last - i) * H);
    return response({
      data: {
        viewer: {
          home: home(
            times.map((t) => node(t)),
            times.map((t) => node(t, 'production')),
          ),
        },
      },
    });
  });
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  assert.equal(f.service.status().nextAttemptAt, NOW + H + 5 * 60000);
  f.service.savedSyncState().nextAttemptAt = NOW + 24 * H;
  assert.equal(f.service.status().nextAttemptAt, NOW + H + 5 * 60000);
  f.setNow(NOW + H + 4 * 60000);
  await f.service.sync();
  assert.equal(calls, 2);
  f.setNow(NOW + H + 5 * 60000);
  await Promise.all([f.service.sync(), f.service.sync()]);
  assert.equal(calls, 4);
  assert.equal(f.service.status().priceHours, 2);
  assert.equal(f.service.status().syncStatus, 'ok');
});
test('partial price replies preserve previously reported directions, accept corrections and obey rate limits', async () => {
  const f = fixture();
  const events = [];
  f.homey.app.dataDiagnostics = { record: (...args) => events.push(args) };
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  // Corrections to a previously complete hour arrive during a full reconciliation.
  f.data.tibberHistoryPriceCache.cache.lastFullFetchAt = NOW - 24 * H;
  f.setNow(NOW + H + 5 * 60000);
  f.service.fetch = async (_u, o) =>
    response({
      data: JSON.parse(o.body).variables
        ? { viewer: { home: home([node(T, 'consumption', 1.8), node(NOW)], null) } }
        : { viewer: { homes: [{ id: 'synthetic-home' }] } },
    });
  await f.service.sync();
  const rows = f.service.readCache().rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].consumption.price, 1.8);
  assert.equal(rows[0].production.price, -0.2);
  assert.equal(rows[1].production, undefined);
  assert.equal(f.service.status().syncStatus, 'partial');
  assert.ok(events.some((e) => e[1] === 'prices-partial'));
  f.setNow(NOW + 2 * H + 5 * 60000);
  f.service.fetch = async () => response({}, 429, '7200');
  await f.service.sync();
  assert.equal(f.service.status().nextAttemptAt, NOW + 4 * H + 5 * 60000);
  assert.ok(events.some((e) => e[1] === 'prices-rate-limited'));
  const snapshot = JSON.stringify(f.data.tibberHistoryPriceCache);
  f.setNow(NOW + 3 * H + 5 * 60000);
  await f.service.sync();
  assert.equal(JSON.stringify(f.data.tibberHistoryPriceCache), snapshot);
});

test('network energy is persisted from the existing connection, survives partial replies and migrates successful old price-only caches once', async () => {
  const f = fixture();
  f.service.confirm({ confirmSamePlant: true });
  await f.service.sync();
  const first = legacyCache(f);
  assert.deepEqual(first.networkEnergy, [{ t: T, importWh: 1000, exportWh: 500 }]);
  delete first.networkEnergy;
  let calls = 0;
  f.service.fetch = async (_u, o) => {
    calls++;
    return response({
      data: JSON.parse(o.body).variables
        ? { viewer: { home: home([node()], null) } }
        : { viewer: { homes: [{ id: 'synthetic-home' }] } },
    });
  };
  await f.service.sync();
  assert.equal(calls, 2);
  assert.deepEqual(f.service.readCache().networkEnergy, [{ t: T, importWh: 1000 }]);
  await f.service.sync();
  assert.equal(calls, 2);
  f.setNow(NOW + H);
  f.service.fetch = async (_u, o) =>
    response({
      data: JSON.parse(o.body).variables
        ? {
            viewer: {
              home: home([{ ...node(), consumption: 2, cost: 2.4 }], [node(T, 'production')]),
            },
          }
        : { viewer: { homes: [{ id: 'synthetic-home' }] } },
    });
  await f.service.sync();
  assert.equal(f.service.readCache().networkEnergy[0].importWh, 2000);
  assert.equal(f.service.readCache().networkEnergy[0].exportWh, 500);
  f.setNow(NOW + 2 * H);
  f.service.fetch = async (_u, o) =>
    response({
      data: JSON.parse(o.body).variables
        ? { viewer: { home: home([{ ...node(), consumption: null, cost: null }], null) } }
        : { viewer: { homes: [{ id: 'synthetic-home' }] } },
    });
  await f.service.sync();
  assert.equal(f.service.readCache().networkEnergy[0].importWh, 2000);
});

function historicalSource(hours, modify = () => {}) {
  const calls = [];
  const f = fixture(async (_url, options) => {
    const { variables } = JSON.parse(options.body);
    if (!variables) {
      calls.push('home');
      return response({ data: { viewer: { homes: [{ id: 'synthetic-home' }] } } });
    }
    const to = Date.parse(Buffer.from(variables.before, 'base64').toString());
    const from = to - variables.last * H;
    calls.push([from, to]);
    const payload = home([], []);
    for (let t = from; t < to; t += H) {
      payload.consumption.nodes.push(node(t));
      payload.production.nodes.push(node(t, 'production'));
    }
    modify(payload, from, to);
    return response({ data: { viewer: { home: payload } } });
  });
  const first = NOW - hours * H;
  f.homey.app.history.getIndexedQuarterStart = (cutoff) => Math.max(first, cutoff);
  f.service.confirm({ confirmSamePlant: true });
  return { ...f, calls, first };
}

test('hourly sync requests one new hour after restart and periodically reconciles late corrections', async () => {
  let corrected = false;
  const f = historicalSource(443, (p, from) => {
    if (corrected && from === f.first) p.consumption.nodes[0] = node(from, 'consumption', 1.8);
  });
  const cache = () => f.service.readCache(f.service.session().revision, Number.MAX_SAFE_INTEGER);
  await f.service.sync();
  assert.deepEqual(f.calls.splice(0), ['home', [f.first, NOW]]);
  corrected = true;
  let now = NOW + H + 5 * 60000;
  const restarted = new TibberHistoryPrices(f.homey, {
    directory: f.directory,
    fetchImpl: f.service.fetch,
    now: () => now,
  });
  await restarted.sync('timer');
  assert.deepEqual(f.calls.splice(0), ['home', [NOW, NOW + H]]);
  assert.equal(cache().rows.length, 444);
  assert.equal(cache().networkEnergy.length, 444);
  assert.equal(cache().lastFullFetchAt, NOW);
  assert.equal(cache().rows[0].consumption.price, 1.2);
  now = NOW + 24 * H + 5 * 60000;
  await restarted.sync('timer');
  assert.deepEqual(f.calls, ['home', [f.first, NOW + 24 * H]]);
  assert.equal(cache().rows[0].consumption.price, 1.8);
  assert.equal(cache().lastFullFetchAt, now);
  assert.equal(restarted.status().syncStatus, 'ok');
});

test('sparse price and volume holes are requested together under one home check; failures publish no partial batch', async () => {
  const f = historicalSource(12);
  await f.service.sync();
  const c = legacyCache(f);
  const t = f.first;
  delete c.rows[1].consumption;
  delete c.networkEnergy[2].exportWh;
  c.rows.splice(5, 1);
  // A full pass kept both cached prices after an upstream omission.
  c.retryPriceHours = [t + 8 * H];
  f.calls.length = 0;
  const fetch = f.service.fetch;
  f.service.fetch = async (...args) => {
    if (f.calls.length === 2) return response(null, 429, '3600');
    return fetch(...args);
  };
  f.setNow(NOW + H + 300000);
  await f.service.sync();
  assert.equal(f.service.status().syncStatus, 'rate-limited');
  assert.equal(f.data.tibberHistoryPriceCache, c);
  assert.deepEqual(f.calls.splice(0), ['home', [t + H, t + 3 * H]]);
  f.setNow(NOW + 2 * H + 300000);
  f.service.fetch = fetch;
  await f.service.sync();
  assert.deepEqual(f.calls, [
    'home',
    [t + H, t + 3 * H],
    [t + 5 * H, t + 6 * H],
    [t + 8 * H, t + 9 * H],
    [NOW, NOW + 2 * H],
  ]);
  assert.equal(f.service.status().syncStatus, 'ok');
  assert.deepEqual(f.service.readCache().retryPriceHours, []);
  assert.equal(f.service.readCache().rows.length, 14);
});

test('fragmented cache bounds requests, prunes expired data and reconciles deferred gaps', async () => {
  const hours = 32 * 24;
  const f = historicalSource(hours);
  await f.service.sync();
  const c = legacyCache(f);
  for (const i of [31, 33, 35, 37, 39, 41]) delete c.rows[i].production;
  f.calls.length = 0;
  f.setNow(NOW + H + 300000);
  await f.service.sync();
  assert.equal(f.calls.length, 5); // selected home plus four disjoint one-hour pages
  assert.ok(f.calls.slice(1).every(([from, to]) => to - from === H));
  const next = f.service.readCache();
  assert.equal(next.rows[0].t, f.first + H);
  assert.equal(next.networkEnergy[0].t, f.first + H);
  assert.equal(next.rows.length, hours);
  assert.equal(f.service.status().syncStatus, 'partial');
  f.setNow(NOW + 24 * H + 300000);
  await f.service.sync();
  assert.equal(f.service.status().syncStatus, 'ok');
  assert.equal(f.service.readCache().rows.length, hours);
});

test('an older cache initializes its full-pass timestamp on upgrade and a same-hour retry skips HTTP when complete', async () => {
  const f = historicalSource(5);
  await f.service.sync();
  const c = legacyCache(f);
  delete c.lastFullFetchAt;
  delete c.retryPriceHours;
  f.calls.length = 0;
  f.setNow(NOW + H + 300000);
  await f.service.sync();
  assert.deepEqual(f.calls.splice(0), ['home', [f.first, NOW + H]]);
  const updated = legacyCache(f);
  delete f.data.tibberHistoryPriceSync; // e.g. restart between cache and scheduling writes
  await f.service.sync();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.service.readCache(), updated);
  assert.equal(f.service.status().syncStatus, 'ok');
  delete f.data.tibberHistoryPriceCache.sync;
  f.homey.app.history.getIndexedQuarterStart = () => NOW;
  await f.service.sync();
  const narrowed = f.service.readCache();
  assert.deepEqual(f.calls, []);
  assert.equal(narrowed.fetchedAt, updated.fetchedAt);
  assert.deepEqual(
    narrowed.rows.map((r) => r.t),
    [NOW],
  );
  assert.deepEqual(
    narrowed.networkEnergy.map((r) => r.t),
    [NOW],
  );
});

test('day archive publishes only changed UTC days and skips routine success journal writes', async () => {
  let correct = false;
  const f = historicalSource(55, (payload, from) => {
    if (correct && from === f.first) payload.consumption.nodes[0] = node(from, 'consumption', 1.8);
  });
  const minutes = [];
  f.homey.app.memoryLog = {
    record() {},
    cpu: new OperationCpu(
      minutes,
      () => NOW,
      () => 0,
    ),
  };
  const events = [];
  f.homey.app.dataDiagnostics = { record: (_source, reason) => events.push(reason) };
  await f.service.sync();
  const root = () => f.data.tibberHistoryPriceCache;
  const initial = root();
  assert.equal(initial.format, 'tibber-days-v1');
  assert.equal(initial.rows, undefined);
  const bytes = minutes[0].dayFileBytes;
  assert.ok(bytes > 0);
  assert.equal(minutes[0].changedHours, 55);
  assert.equal(minutes[0].receivedHours, 55);
  const forceFull = () => {
    root().cache.lastFullFetchAt = NOW - 24 * H;
    root().sync = null;
  };
  forceFull();
  await f.service.sync();
  assert.deepEqual(root().days, initial.days);
  assert.equal(minutes[0].dayFileBytes, bytes);
  assert.equal(minutes[0].changedHours, 55);
  correct = true;
  forceFull();
  await f.service.sync();
  const changedDays = Object.keys(root().days).filter(
    (day) => root().days[day].hash !== initial.days[day].hash,
  );
  assert.deepEqual(changedDays, [String(Math.floor(f.first / (24 * H)))]);
  assert.equal(minutes[0].changedHours, 56);
  assert.equal(minutes[0].dayFileBytes, bytes + root().days[changedDays[0]].bytes);
  assert.deepEqual(events, []);
  const fetch = f.service.fetch;
  forceFull();
  f.service.fetch = async () => response({}, 429, '3600');
  await f.service.sync();
  assert.equal(root().sync.status, 'rate-limited');
  f.setNow(NOW + H);
  f.service.fetch = fetch;
  await f.service.sync();
  f.setNow(NOW + 2 * H + 300000);
  await f.service.sync();
  assert.deepEqual(events, ['prices-rate-limited', 'prices-updated']);
});

test('failed staging or index publication leaves the previous batch readable across restart', async () => {
  const f = historicalSource(52);
  await f.service.sync();
  const initial = legacyCache(f);
  const archive = f.service.archive;
  const writeDay = archive.writeDay.bind(archive);
  let writes = 0;
  archive.writeDay = (...args) => {
    if (++writes === 2) throw Error('disk full');
    return writeDay(...args);
  };
  f.setNow(NOW + H + 300000);
  assert.equal((await f.service.sync()).syncStatus, 'history-fetch-failed');
  assert.equal(f.data.tibberHistoryPriceCache, initial);
  archive.writeDay = writeDay;
  const restart = new TibberHistoryPrices(f.homey, {
    directory: f.directory,
    now: () => NOW + 2 * H + 300000,
    fetchImpl: f.service.fetch,
  });
  assert.deepEqual(restart.readCache(), initial);
  assert.equal((await restart.sync()).syncStatus, 'ok');
  const before = restart.readCache();
  f.setNow(NOW + 4 * H);
  const set = f.homey.settings.set;
  f.homey.settings.set = (key, value) => {
    if (value?.sync?.status === 'ok') throw Error('index unavailable');
    set(key, value);
  };
  assert.equal((await f.service.sync()).syncStatus, 'history-fetch-failed');
  assert.deepEqual(restart.readCache(), before);
  f.homey.settings.set = set;
  f.setNow(NOW + 5 * H);
  assert.equal((await f.service.sync()).syncStatus, 'ok');
  const days = f.data.tibberHistoryPriceCache.days;
  assert.equal(fs.readdirSync(f.directory).length, Object.keys(days).length);
});
