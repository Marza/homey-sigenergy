'use strict';
const { measureCpu } = require('../operation-cpu');
const { createHash } = require('node:crypto');
const { validNetworkRows, mergeNetworkRows } = require('./network-energy');
const { HOUR, PriceError, fetchHistoryPrices } = require('./tibber-history-fetch');
const { historyWindow, retryPriceHours } = require('./tibber-history-window');
const { getEnergyWindowStart } = require('./energy-history');
const { observedCosts, contractHash } = require('./observed-costs');
const { validateCostContract } = require('./cost-model');
const { TibberDayFiles, FORMAT } = require('./tibber-day-files');
const OPTIONS = 'tibberHistoryPriceOptions';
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
function needsRecovery(state, revision) {
  return (
    state?.revision === revision &&
    (state.recoveryPending === true || !['ok', 'waiting-for-energy'].includes(state.status))
  );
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
  constructor(
    homey,
    { fetchImpl = fetch, now = () => Date.now(), directory = '/userdata/tibber-history' } = {},
  ) {
    this.homey = homey;
    this.archive = new TibberDayFiles(homey.settings, directory);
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
  write(key, value) {
    if (this.stopped) throw new PriceError('stopped');
    this.homey.settings.set(key, value);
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
  readCache(revision = this.session()?.revision, now = this.now(), root = this.archive.root()) {
    if (!revision || this.archive.metadata(root)?.revision !== revision) return null;
    return safeCache(this.archive.read(root), revision, now);
  }
  savedSyncState(root) {
    const state = this.archive.state(root);
    // Older releases persisted this marker. After restart it has no live request.
    return state?.status === 'fetching' ? null : state;
  }
  prepareSync() {
    const s = this.session(),
      now = this.now(),
      options = this.homey.settings.get(OPTIONS);
    if (this.stopped || !s?.homeId || options?.revision !== s.revision || !options.confirmed)
      return null;
    const stored = this.archive.root();
    const state = this.savedSyncState(stored);
    const cpu = this.homey.app?.memoryLog?.cpu;
    const needsNetworkMigration =
      stored?.format !== FORMAT &&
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
      this.archive.saveState(
        {
          revision: s.revision,
          status: 'waiting-for-energy',
          recoveryPending: needsRecovery(state, s.revision),
          lastAttemptAt: now,
          nextAttemptAt: now + HOUR,
        },
        cpu,
        'checkSyncWriteUs',
      );
      return null;
    }
    const indexed =
      stored?.format === FORMAT &&
      stored.cache.revision === s.revision &&
      stored.cache.fetchedAt <= now;
    const meta = indexed ? stored.cache : safeCache(stored, s.revision, now);
    const plan = historyWindow(
      meta,
      from,
      to,
      now,
      indexed ? (t) => this.archive.completeHour(stored, t) : undefined,
    );
    if (!plan.ranges.length) {
      // A restore can narrow local history without opening a new price hour.
      const success = successState(s.revision, now, meta.fetchedAt, true);
      if (needsRecovery(state, s.revision)) success.recoveryPending = true;
      if (!indexed || meta.firstHour < from || meta.lastHour >= to || meta.retryPriceHours.length) {
        const oldCache = this.readCache(s.revision, now, stored);
        const retained = (r) => r.t >= from && r.t < to;
        this.archive.publish(
          {
            ...oldCache,
            rows: oldCache.rows.filter(retained),
            networkEnergy: oldCache.networkEnergy.filter(retained),
            retryPriceHours: [],
          },
          oldCache,
          success,
          cpu,
          'check',
        );
      } else {
        this.archive.saveState(success, cpu, 'checkSyncWriteUs');
      }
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
          this.archive.saveState(
            {
              revision: s.revision,
              status: e instanceof PriceError ? e.code : 'history-fetch-failed',
              lastAttemptAt: now,
              nextAttemptAt: now + (e.retryMs || HOUR),
            },
            cpu,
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
    const previous = this.readCache(s.revision, now);
    const previousState = this.savedSyncState();
    const cpu = this.homey.app?.memoryLog?.cpu;
    cpu?.add('receivedHours', new Set([...rows, ...network].map((r) => r.t)).size);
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
    if (!safeCache(cache, s.revision, now)) throw new PriceError('invalid-history');
    const complete =
      !cache.retryPriceHours.length &&
      cache.rows.length === (to - from) / HOUR &&
      cache.rows.every((r) => r.consumption && r.production);
    this.archive.publish(
      cache,
      previous,
      successState(s.revision, now, now, complete),
      cpu,
      'response',
    );
    this.recordResult(complete, previousState, s.revision);
  }
  recordResult(complete, previous, revision) {
    if (!complete || needsRecovery(previous, revision)) {
      this.homey.app?.dataDiagnostics?.record(
        'prices',
        complete ? 'prices-updated' : 'prices-partial',
      );
    }
  }
  status() {
    const s = this.session(),
      options = this.homey.settings.get(OPTIONS),
      root = this.archive.root(),
      state = this.activeFetch ?? this.savedSyncState(root);
    const meta = this.archive.metadata(root);
    const cache =
      root?.format === FORMAT
        ? meta?.revision === s?.revision && meta?.fetchedAt <= this.now()
          ? meta
          : null
        : safeCache(root, s?.revision, this.now());
    return {
      configured: !!s,
      homeSelected: !!s?.homeId,
      confirmed: !!s && options?.revision === s.revision && !!options.confirmed,
      priceHours:
        cache?.priceHours ??
        (cache?.rows.filter(
          (r) => Number.isFinite(r.consumption?.price) || Number.isFinite(r.production?.price),
        ).length ||
          0),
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
      this.readCache(s?.revision),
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
