'use strict';

const { SLOT_MS: Q } = require('../history-format');
const { localParts } = require('../demand-tariff');
const { calculationSlot } = require('../history');
const { restoreHouseholdRow } = require('../household-quarters');
const {
  iterateComparableSlots,
  readComparableSlots,
  validatedSlots,
} = require('../pricing/comparison-data');
const { median } = require('./household-forecast');
const { validQuarter } = require('./phase-current');

const WEEK = 7 * 96 * Q;
const historyProfiles = new WeakMap();

// Store only the historical evidence the planner uses. Source selections, fuse limits
// and enabled chargers are applied when aggregating the rolling window.
function projectQuarter(row) {
  const r = calculationSlot(row);
  const coverage = r.energyFieldCoverageMs ?? r.fieldCoverageMs ?? {};
  const phases = row.phaseCurrent?.grid;
  const phaseOk = phases?.ms === Q && validQuarter(phases);
  return {
    t: row.t,
    minute: localParts(row.t).minute,
    pv: coverage.pvW === Q && Number.isFinite(r.pvWh) && r.pvWh >= 0 ? r.pvWh : null,
    dc: coverage.evW === Q && Number.isFinite(r.evWh) ? r.evWh : null,
    ac: coverage.evacW === Q && Number.isFinite(r.evacWh) ? r.evacWh : null,
    binding: phaseOk ? phases.binding : null,
    peaks: phaseOk ? phases.peakA : null,
    gridW: row.min?.gridW,
    chargeW: minimumGridCharge(row),
    soc: row.minuteMeans?.soc?.map((bin) => bin?.mean),
  };
}

// Use power extrema from observed samples. Recovered energy and quarter means
// cannot establish that the battery was charging when a phase peaked.
function minimumGridCharge(row) {
  const coverage = row.fieldCoverageMs;
  const grid = row.min?.gridW,
    ess = row.min?.essW,
    pv = row.max?.pvW;
  if (
    !['gridW', 'essW', 'pvW'].every((k) => coverage?.[k] === Q) ||
    ![grid, ess, pv].every(Number.isFinite) ||
    pv < 0
  )
    return 0;
  return Math.max(0, Math.min(grid, ess - pv));
}

function importPeak(sample, peaks, solarSince) {
  const raw = Math.max(...peaks);
  if (!sample.chargeW || sample.t < solarSince) return raw;
  const volts = 230; // Same balanced three-phase model as the fuse limit.
  const gridA = sample.gridW / volts;
  const sum = peaks.reduce((a, b) => a + b, 0);
  if (gridA > sum + 1e-9) return raw;
  return Math.max(
    ...peaks.map((peak) => {
      // At most the other two phase peaks can contribute to total active import.
      // Remove only the proven in-phase component, preserving reactive current.
      const active = Math.max(0, gridA - (sum - peak));
      const charge = Math.min(active, sample.chargeW / (3 * volts));
      return Math.sqrt(Math.max(0, peak ** 2 - 2 * active * charge + charge ** 2));
    }),
  );
}

function boundaryPeak(sample, adjacent, solarSince) {
  // A bracketing phase reading can belong to the neighbouring quarter. Both
  // phase summaries include it, but its power extrema belong to that neighbour.
  if (!adjacent) return Math.max(...sample.peaks);
  const shared = sample.peaks.map((peak, i) => Math.min(peak, adjacent.peaks[i]));
  return importPeak(adjacent, shared, solarSince);
}

function* projected(rows) {
  for (const row of rows) yield projectQuarter(row);
}

function* archiveSamples(archive, root, days, from, to) {
  const retained = root.days.filter((day) => day.last >= from && day.first < to);
  const dates = new Set(retained.map((day) => day.date));
  for (const date of days.keys()) if (!dates.has(date)) days.delete(date);
  for (const day of retained) {
    let entry = days.get(day.date);
    const first = Math.max(day.first, Math.ceil(from / Q) * Q);
    const end = Math.min(day.last + Q, to);
    if (!entry || entry.hash !== day.hash || first < entry.first || end > entry.end) {
      // The oldest day can be partial. Keep UTC quarter timestamps across clock changes.
      // Publish only after every requested block has passed the archive's integrity checks.
      const samples = [];
      for (const row of archive.dayRows(day, first, end))
        if (row.t >= first && row.t < end) samples.push(projectQuarter(restoreHouseholdRow(row)));
      entry = { hash: day.hash, first, end, samples };
      days.set(day.date, entry);
    }
    yield* entry.samples;
  }
  if (root.open && root.open.t >= from && root.open.t < to)
    yield projectQuarter(restoreHouseholdRow({ ...root.open }));
}

function appendSoc(points, t, bins, start, now) {
  if (t < start || t > now || !bins) return;
  for (const [i, soc] of bins.entries()) {
    const at = t + i * 300000;
    if (at <= now && Number.isFinite(soc)) points.push({ t: at, soc });
  }
}

function recordSample(samples, minute, wh) {
  if (!samples.has(minute)) samples.set(minute, []);
  samples.get(minute).push(wh);
}

function profile(samples, now, config, binding, solarSince, start, measuredTo) {
  const pv = new Map(),
    ev = new Map(),
    peakAmps = new Map(),
    importPeakAmps = new Map(),
    measured = [];
  const dc = config?.evdc?.enabled,
    ac = config?.evac?.enabled;
  const complete = new Map();
  for (const s of samples) {
    appendSoc(measured, s.t, s.soc, start, measuredTo);
    if (s.t + Q > now || s.t < now - WEEK) continue;
    if (binding && s.binding === binding) complete.set(s.t, s);
    if (s.t >= solarSince && s.pv !== null) recordSample(pv, s.minute, s.pv);
    if ((dc || ac) && (!dc || s.dc !== null) && (!ac || s.ac !== null))
      recordSample(ev, s.minute, (dc ? s.dc : 0) + (ac ? s.ac : 0));
  }
  for (const s of complete.values()) {
    const raw = Math.max(...s.peaks);
    const interior = importPeak(s, s.peaks, solarSince);
    const peak =
      interior === raw
        ? raw
        : Math.max(
            interior,
            boundaryPeak(s, complete.get(s.t - Q), solarSince),
            boundaryPeak(s, complete.get(s.t + Q), solarSince),
          );
    peakAmps.set(s.minute, Math.max(peakAmps.get(s.minute) ?? 0, raw));
    importPeakAmps.set(s.minute, Math.max(importPeakAmps.get(s.minute) ?? 0, peak));
  }
  for (const values of [pv, ev])
    for (const [minute, list] of values) values.set(minute, median(list));
  return { measured, pv, ev, peakAmps, importPeakAmps, hasCharger: Boolean(dc || ac) };
}

function planningHistory(homey, now, start, config, binding, solarSince, slots) {
  const history = homey.app.history;
  const archive = !slots && history?.settings?.archive;
  const root = archive && archive.head();
  const revision = root ? root.archiveRevision : history?.archiveRevision;
  const cacheable = revision !== undefined && !slots;
  const open = Math.floor(now / Q) * Q;
  const from = now - WEEK;
  const key = JSON.stringify([
    revision,
    open,
    Math.ceil(from / Q),
    start,
    binding,
    solarSince,
    config?.evdc?.enabled,
    config?.evac?.enabled,
  ]);
  let cache = cacheable && historyProfiles.get(history);
  if (cacheable && !cache) {
    cache = { days: new Map() };
    historyProfiles.set(history, cache);
  }
  let result = cache?.result;
  if (!result || cache.key !== key) {
    const to = cacheable ? open : now + 1;
    const measuredTo = cacheable ? open - 1 : now;
    try {
      const samples =
        root && cache
          ? validatedSlots(archiveSamples(archive, root, cache.days, from, to), from, to)
          : projected(iterateComparableSlots(homey, { raw: true, slots, from, to }));
      result = profile(samples, now, config, binding, solarSince, start, measuredTo);
      if (cache) Object.assign(cache, { key, result });
    } catch {
      if (cache) historyProfiles.delete(history);
      result = profile([], now, config, binding, solarSince, start, measuredTo);
    }
  }
  if (!cacheable) return result;
  const measured = [...result.measured];
  const live = readComparableSlots(homey, { raw: true, from: open, to: now + 1 }) ?? [];
  for (const row of live)
    appendSoc(
      measured,
      row.t,
      row.minuteMeans?.soc?.map((bin) => bin?.mean),
      open,
      now,
    );
  return { ...result, measured };
}
module.exports = { planningHistory };
