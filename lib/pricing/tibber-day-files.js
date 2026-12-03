'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { measureCpu } = require('../operation-cpu');
const { validNetworkRows } = require('./network-energy');
const { HOUR } = require('./tibber-history-fetch');
const DAY = 24 * HOUR;
const hourBit = (t) => 1 << ((t % DAY) / HOUR);
const MAX_BYTES = 2 * 1024 * 1024;
const FORMAT = 'tibber-days-v1';
const CACHE = 'tibberHistoryPriceCache';
const SYNC = 'tibberHistoryPriceSync';
const fileName = (day, hash) => day + '-' + hash + '.json';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function hoursOf(cache, energy = cache?.networkEnergy ?? []) {
  const hours = new Map();
  for (const row of cache?.rows ?? []) hours.set(row.t, { price: row });
  for (const row of energy) {
    const hour = hours.get(row.t) ?? {};
    hour.energy = row;
    hours.set(row.t, hour);
  }
  return hours;
}

class TibberDayFiles {
  constructor(settings, directory) {
    this.settings = settings;
    this.directory = directory;
  }
  root() {
    return this.settings.get(CACHE);
  }
  state(root = this.root()) {
    return root?.format === FORMAT ? root.sync : this.settings.get(SYNC);
  }
  metadata(root) {
    return root?.format === FORMAT ? root.cache : root;
  }
  completeHour(root, t) {
    return Boolean(root.days[Math.floor(t / DAY)]?.complete & hourBit(t));
  }
  read(root) {
    if (root?.format !== FORMAT) return root;
    const { schema, revision, fetchedAt, lastFullFetchAt, retryPriceHours } = root.cache;
    const cache = {
      schema,
      revision,
      fetchedAt,
      lastFullFetchAt,
      retryPriceHours,
      rows: [],
      networkEnergy: [],
    };
    let total = 0;
    for (const [day, entry] of Object.entries(root.days)) {
      total += entry.bytes;
      if (
        !/^\d{1,9}$/.test(day) ||
        !/^[0-9a-f]{64}$/.test(entry.hash) ||
        !Number.isSafeInteger(entry.bytes) ||
        entry.bytes <= 0 ||
        total > MAX_BYTES
      )
        throw Error('Invalid Tibber archive index');
      const path = join(this.directory, fileName(day, entry.hash));
      if (fs.statSync(path).size !== entry.bytes) throw Error('Invalid Tibber archive size');
      const bytes = fs.readFileSync(path);
      if (digest(bytes) !== entry.hash) throw Error('Invalid Tibber archive checksum');
      const block = JSON.parse(bytes);
      cache.rows.push(...block.rows);
      cache.networkEnergy.push(...block.networkEnergy);
    }
    return cache;
  }
  writeDay(day, block) {
    const bytes = Buffer.from(JSON.stringify(block));
    if (bytes.length > MAX_BYTES) throw Error('Oversized Tibber archive day');
    const hash = digest(bytes);
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temp = join(this.directory, 'pending');
    fs.writeFileSync(temp, bytes, { mode: 0o600, flush: true });
    fs.renameSync(temp, join(this.directory, fileName(day, hash)));
    const priced = new Set(
      block.rows.filter((row) => row.consumption && row.production).map((row) => row.t),
    );
    let complete = 0;
    for (const row of block.networkEnergy) {
      if (priced.has(row.t) && Number.isFinite(row.importWh) && Number.isFinite(row.exportWh))
        complete |= hourBit(row.t);
    }
    return { hash, bytes: bytes.length, complete };
  }
  saveState(state, cpu, field) {
    const root = this.root();
    if (root?.format === FORMAT) {
      measureCpu(cpu, field, () => this.settings.set(CACHE, { ...root, sync: state }));
    } else {
      measureCpu(cpu, field, () => this.settings.set(SYNC, state));
    }
  }
  publish(cache, previous, state, cpu, stage) {
    const root = this.root();
    const oldDays =
      root?.format === FORMAT && root.cache.revision === cache.revision ? root.days : {};
    const before = hoursOf(
      previous,
      validNetworkRows(previous?.networkEnergy, previous?.fetchedAt) ? previous.networkEnergy : [],
    );
    const after = hoursOf(cache);
    const blocks = new Map();
    const dirty = new Set();
    let changed = 0;
    for (const t of new Set([...before.keys(), ...after.keys()])) {
      const day = Math.floor(t / DAY);
      const hour = after.get(t);
      if (!isDeepStrictEqual(hour, before.get(t))) {
        dirty.add(day);
        changed++;
      }
      if (!hour) continue;
      const block = blocks.get(day) ?? { rows: [], networkEnergy: [] };
      if (hour.price) block.rows.push(hour.price);
      if (hour.energy) block.networkEnergy.push(hour.energy);
      blocks.set(day, block);
    }
    const days = {};
    let written = 0;
    let total = 0;
    for (const [day, block] of blocks) {
      let entry = oldDays[day];
      if (!entry || dirty.has(day)) {
        block.rows.sort((a, b) => a.t - b.t);
        block.networkEnergy.sort((a, b) => a.t - b.t);
        entry = measureCpu(cpu, stage + 'CacheWriteUs', () => this.writeDay(day, block));
        written += entry.bytes;
      }
      days[day] = entry;
      total += entry.bytes;
    }
    const meta = {
      schema: cache.schema,
      revision: cache.revision,
      fetchedAt: cache.fetchedAt,
      lastFullFetchAt: cache.lastFullFetchAt,
      retryPriceHours: cache.retryPriceHours,
      firstHour: after.size ? Math.min(...after.keys()) : null,
      lastHour: after.size ? Math.max(...after.keys()) : null,
      priceHours: cache.rows.filter((r) => r.consumption || r.production).length,
    };
    const next = { format: FORMAT, cache: meta, days, sync: state };
    if (total + Buffer.byteLength(JSON.stringify(next)) > MAX_BYTES)
      throw Error('Oversized Tibber archive');
    measureCpu(cpu, stage + 'SyncWriteUs', () => this.settings.set(CACHE, next));
    if (stage === 'response') {
      cpu?.add('changedHours', changed);
      cpu?.add('dayFileBytes', written);
    }
    this.prune(days);
  }
  prune(days) {
    // Cleanup is retried after every commit, including after an interrupted batch.
    const live = new Set(Object.entries(days).map(([day, entry]) => fileName(day, entry.hash)));
    try {
      for (const name of fs.readdirSync(this.directory)) {
        if ((name === 'pending' || /^\d+-[0-9a-f]{64}\.json$/.test(name)) && !live.has(name))
          fs.unlinkSync(join(this.directory, name));
      }
    } catch {
      /* The published index is already complete. */
    }
  }
}

module.exports = { TibberDayFiles, FORMAT };
