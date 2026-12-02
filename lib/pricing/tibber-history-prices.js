'use strict';
const { measureCpu } = require('../operation-cpu');
const { createHash } = require('node:crypto');
const { validNetworkRows, mergeNetworkRows } = require('./network-energy');
const { HOUR, PriceError, fetchHistoryPrices } = require('./tibber-history-fetch');
const { historyWindow, retryPriceHours } = require('./tibber-history-window');
const { getEnergyWindowStart } = require('./energy-history');
const { observedCosts, contractHash } = require('./observed-costs');
const { validateCostContract } = require('./cost-model');
const CACHE = 'tibberHistoryPriceCache',
  SYNC = 'tibberHistoryPriceSync',
  OPTIONS = 'tibberHistoryPriceOptions';
function safeCache(c, revision, now) {
  if (
    !c ||
    c.schema !== 1 ||
    c.revision !== revision ||
    !Number.isFinite(c.fetchedAt) ||
    c.fetchedAt > now ||
    !Array.isArray(c.rows) ||
    c.rows.length > 768
  )
    return null;
  const seen = new Set();
  for (const r of c.rows) {
    if (
      !Number.isSafeInteger(r?.t) ||
      r.t < 0 ||
      r.t % HOUR ||
      r.t + HOUR > c.fetchedAt ||
      seen.has(r.t)
    )
      return null;
    seen.add(r.t);
    for (const d of [r.consumption, r.production])
      if (d && (!Number.isFinite(d.price) || Math.abs(d.price) > 1e6)) return null;
  }
  return c;
}
// A successful window grows at the next hour; do not keep an old daily deadline.
function nextAttemptAt(state) {
  if (!Number.isFinite(state?.lastAttemptAt) || !Number.isFinite(state?.nextAttemptAt)) return null;
  return state.status === 'ok'
    ? Math.min(state.nextAttemptAt, (Math.floor(state.lastAttemptAt / HOUR) + 1) * HOUR + 5 * 60000)
    : state.nextAttemptAt;
}
function successState(revision, now, lastSuccessAt, complete) {
  return {
    revision,
    status: complete ? 'ok' : 'partial',
    lastAttemptAt: now,
    lastSuccessAt,
    nextAttemptAt: complete ? (Math.floor(now / HOUR) + 1) * HOUR + 5 * 60000 : now + HOUR,
  };
}
function mergeReportedPrices(old, rows, from, to) {
  const map = new Map(
    (old?.rows || []).filter((r) => r.t >= from && r.t < to).map((r) => [r.t, r]),
  );
  for (const row of rows) {
    const previous = map.get(row.t);
    map.set(row.t, {
      t: row.t,
      ...(previous?.consumption ? { consumption: previous.consumption } : {}),
      ...(previous?.production ? { production: previous.production } : {}),
      ...(row.consumption ? { consumption: row.consumption } : {}),
      ...(row.production ? { production: row.production } : {}),
    });
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}
class TibberHistoryPrices {
  constructor(homey, { fetchImpl = fetch, now = () => Date.now() } = {}) {
    this.homey = homey;
    this.fetch = fetchImpl;
    this.now = now;
    this.stopped = false;
    this.activeFetch = null;
  }
  session() {
    const token = String(this.homey.settings.get('tibberToken') || '').trim(),
      homeId = String(this.homey.settings.get('tibberHomeId') || '').trim();
    const revision = this.homey.settings.get('sourceConfig')?.tibber?.revision;
    const existing = this.homey.settings.get('priceCache');
    const resolvedHome =
      homeId ||
      (existing?.configRevision === revision && !existing.selectedHomeId ? existing.homeId : '');
    if (!token || !revision) return null;
    // Private fingerprint guards changes even before the app listener runs.
    return {
      token,
      homeId: resolvedHome,
      revision: createHash('sha256')
        .update(JSON.stringify([revision, token, homeId, resolvedHome]))
        .digest('hex'),
    };
  }
  current(revision) {
    return !this.stopped && this.session()?.revision === revision;
  }
  write(key, value, cpuField) {
    if (this.stopped) throw new PriceError('stopped');
    const cpu = cpuField && this.homey.app?.memoryLog?.cpu;
    measureCpu(cpu, cpuField, () => this.homey.settings.set(key, value));
  }
  confirm({ confirmSamePlant } = {}) {
    const s = this.session();
    if (!s?.homeId) throw new PriceError('select-home');
    if (confirmSamePlant !== true) throw new PriceError('home-confirmation-required');
    this.write(OPTIONS, { revision: s.revision, confirmed: true, includeNetwork: false });
    return this.status();
  }
  options({ includeNetwork, confirmSeparateNetworkComponents } = {}) {
    const s = this.session(),
      old = this.homey.settings.get(OPTIONS);
    if (!s || old?.revision !== s.revision || !old.confirmed)
      throw new PriceError('home-confirmation-required');
    if (typeof includeNetwork !== 'boolean') throw new PriceError('invalid-options');
    let hash = null;
    if (includeNetwork) {
      const c = validateCostContract(this.homey.settings.get('costContract'));
      if (
        confirmSeparateNetworkComponents !== true ||
        c.importPriceBasis !== 'spot-ex-vat' ||
        c.importIncludesEnergyTax
      )
        throw new PriceError('network-confirmation-required');
      hash = contractHash(c);
    }
    this.write(OPTIONS, { ...old, includeNetwork, costHash: hash });
    return this.status();
  }
  sync(trigger = 'manual') {
    if (this.syncing) return this.syncing;
    this.syncing = this.runSync(trigger);
    return this.syncing.finally(() => {
      this.syncing = null;
    });
  }
  savedSyncState() {
    const state = this.homey.settings.get(SYNC);
    // Older releases persisted this marker. After restart it has no live request.
    return state?.status === 'fetching' ? null : state;
  }
  prepareSync() {
    const s = this.session(),
      now = this.now(),
      options = this.homey.settings.get(OPTIONS);
    if (this.stopped || !s?.homeId || options?.revision !== s.revision || !options.confirmed)
      return null;
    const state = this.savedSyncState();
    const stored = this.homey.settings.get(CACHE);
    const needsNetworkMigration =
      state?.status === 'ok' &&
      stored?.networkEnergy === undefined &&
      safeCache(stored, s.revision, now);
    if (
      !needsNetworkMigration &&
      state?.revision === s.revision &&
      Number.isFinite(state.lastAttemptAt) &&
      state.lastAttemptAt <= now &&
      Number.isFinite(state.nextAttemptAt) &&
      nextAttemptAt(state) > now &&
      state.nextAttemptAt <= state.lastAttemptAt + 86400000
    )
      return null;
    const memoryLog = this.homey.app?.memoryLog;
    memoryLog?.record('tibber-window-start');
    const windowFrom = getEnergyWindowStart(this.homey, now),
      to = Math.floor(now / HOUR) * HOUR;
    memoryLog?.record('tibber-window-done');
    const from = Math.max(Math.floor((windowFrom ?? to) / HOUR) * HOUR, to - 32 * 24 * HOUR);
    if (from >= to) {
      this.write(
        SYNC,
        {
          revision: s.revision,
          status: 'waiting-for-energy',
          lastAttemptAt: now,
          nextAttemptAt: now + HOUR,
        },
        'checkSyncWriteUs',
      );
      return null;
    }
    const oldCache = safeCache(stored, s.revision, now);
    const plan = historyWindow(oldCache, from, to, now);
    if (!plan.ranges.length) {
      // A restore can narrow local history without opening a new price hour.
      const retained = (r) => r.t >= from && r.t < to;
      if (
        !oldCache.rows.every(retained) ||
        !oldCache.networkEnergy.every(retained) ||
        oldCache.retryPriceHours.length
      ) {
        this.write(
          CACHE,
          {
            ...oldCache,
            rows: oldCache.rows.filter(retained),
            networkEnergy: oldCache.networkEnergy.filter(retained),
            retryPriceHours: [],
          },
          'checkCacheWriteUs',
        );
      }
      this.write(SYNC, successState(s.revision, now, oldCache.fetchedAt, true), 'checkSyncWriteUs');
      return null;
    }
    return { s, now, from, to, ...plan };
  }
  async runSync(trigger) {
    const cpu = this.homey.app?.memoryLog?.cpu;
    cpu?.add(trigger === 'timer' ? 'timerChecks' : 'manualChecks');
    const window = measureCpu(cpu, 'checkUs', () => this.prepareSync());
    if (window) await this.fetchWindow(window, cpu);
    return measureCpu(cpu, 'checkUs', () => this.status());
  }
  async fetchWindow(window, cpu) {
    const { s, now, from, to, ranges } = window;
    cpu?.add('fetches');
    this.activeFetch = {
      revision: s.revision,
      status: 'fetching',
      lastAttemptAt: now,
      nextAttemptAt: now + HOUR,
    };
    try {
      let network = [];
      const rows = await fetchHistoryPrices({
        cpu,
        onNetworkEnergy: (rows) => {
          network = rows;
        },
        ranges,
        token: s.token,
        homeId: s.homeId,
        from,
        to,
        fetchImpl: async (...args) => {
          if (!this.current(s.revision)) throw new PriceError('configuration-changed');
          const response = await this.fetch(...args);
          if (!this.current(s.revision)) throw new PriceError('configuration-changed');
          return response;
        },
      });
      measureCpu(cpu, 'responseUs', () => this.saveResponse(window, rows, network));
    } catch (e) {
      measureCpu(cpu, 'responseUs', () => {
        if (this.current(s.revision)) {
          this.homey.app?.dataDiagnostics?.record(
            'prices',
            e.code === 'rate-limited'
              ? 'prices-rate-limited'
              : e.code === 'authorization-required'
                ? 'prices-authorization'
                : 'prices-request-failed',
          );
          this.write(
            SYNC,
            {
              revision: s.revision,
              status: e instanceof PriceError ? e.code : 'history-fetch-failed',
              lastAttemptAt: now,
              nextAttemptAt: now + (e.retryMs || HOUR),
            },
            'responseSyncWriteUs',
          );
        }
      });
    } finally {
      this.activeFetch = null;
    }
  }
  saveResponse({ s, now, from, to, ranges, full }, rows, network) {
    if (!this.current(s.revision)) return;
    const previous = safeCache(this.homey.settings.get(CACHE), s.revision, now);
    const cache = {
      schema: 1,
      revision: s.revision,
      fetchedAt: now,
      lastFullFetchAt: full ? now : previous?.lastFullFetchAt,
      retryPriceHours: retryPriceHours(
        full ? [] : (previous?.retryPriceHours ?? []),
        rows,
        ranges,
        from,
        to,
      ),
      rows: mergeReportedPrices(previous, rows, from, to),
      networkEnergy: mergeNetworkRows(
        validNetworkRows(previous?.networkEnergy, now) ? previous.networkEnergy : [],
        network,
        from,
        to,
      ),
    };
    if (
      !safeCache(cache, s.revision, now) ||
      Buffer.byteLength(JSON.stringify(cache)) > 2 * 1024 * 1024
    )
      throw new PriceError('invalid-history');
    this.write(CACHE, cache, 'responseCacheWriteUs');
    const complete =
      !cache.retryPriceHours.length &&
      cache.rows.length === (to - from) / HOUR &&
      cache.rows.every((r) => r.consumption && r.production);
    this.homey.app?.dataDiagnostics?.record(
      'prices',
      complete ? 'prices-updated' : 'prices-partial',
    );
    this.write(SYNC, successState(s.revision, now, now, complete), 'responseSyncWriteUs');
  }
  status() {
    const s = this.session(),
      options = this.homey.settings.get(OPTIONS),
      state = this.activeFetch ?? this.savedSyncState(),
      cache = safeCache(this.homey.settings.get(CACHE), s?.revision, this.now());
    return {
      configured: !!s,
      homeSelected: !!s?.homeId,
      confirmed: !!s && options?.revision === s.revision && !!options.confirmed,
      priceHours:
        cache?.rows.filter(
          (r) => Number.isFinite(r.consumption?.price) || Number.isFinite(r.production?.price),
        ).length || 0,
      fetchedAt: cache?.fetchedAt || null,
      syncStatus: state?.revision === s?.revision ? state?.status || null : null,
      nextAttemptAt: state?.revision === s?.revision ? nextAttemptAt(state) : null,
      includeNetwork: !!s && options?.revision === s.revision && !!options.includeNetwork,
    };
  }
  ledger() {
    const s = this.session(),
      options = this.homey.settings.get(OPTIONS);
    return observedCosts(
      this.homey,
      options?.confirmed && options.revision === s?.revision ? s : null,
      safeCache(this.homey.settings.get(CACHE), s?.revision, this.now()),
      options,
      this.now(),
    );
  }
  stop() {
    this.stopped = true;
    this.activeFetch = null;
  }
}
module.exports = { TibberHistoryPrices, safeCache };
