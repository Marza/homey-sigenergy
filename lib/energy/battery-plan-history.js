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
const { validQuarter } = require('./phase-current');
const { median } = require('./household-forecast');

const WEEK = 7 * 96 * Q;
const historyProfiles = new WeakMap();

// Store the historical evidence needed for solar, EV and measured SoC profiles.
function projectQuarter(row) {
  const r = calculationSlot(row);
  const coverage = r.energyFieldCoverageMs ?? r.fieldCoverageMs ?? {};
  const phase = row.phaseCurrent?.grid;
  return {
    ...(phase?.ms === Q && validQuarter(phase)
      ? { binding: phase.binding, peakA: Math.max(...phase.peakA) }
      : {}),
    t: row.t,
    minute: localParts(row.t).minute,
    pv: coverage.pvW === Q && Number.isFinite(r.pvWh) && r.pvWh >= 0 ? r.pvWh : null,
    dc: coverage.evW === Q && Number.isFinite(r.evWh) ? r.evWh : null,
    ac: coverage.evacW === Q && Number.isFinite(r.evacWh) ? r.evacWh : null,
    soc: row.minuteMeans?.soc?.map((bin) => bin?.mean),
  };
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

function profile(samples, now, config, solarSince, start, measuredTo, binding) {
  const pv = new Map(),
    ev = new Map(),
    acOnly = new Map(),
    phasePeak = new Map(),
    measured = [];
  const dc = config?.evdc?.enabled,
    ac = config?.evac?.enabled;
  for (const s of samples) {
    appendSoc(measured, s.t, s.soc, start, measuredTo, binding);
    if (s.t + Q > now || s.t < now - WEEK) continue;
    if (binding && binding === s.binding)
      phasePeak.set(s.minute, Math.max(phasePeak.get(s.minute) ?? 0, s.peakA));
    if (binding && ac && s.ac !== null) recordSample(acOnly, s.minute, s.ac);
    if (s.t >= solarSince && s.pv !== null) recordSample(pv, s.minute, s.pv);
    if ((dc || ac) && (!dc || s.dc !== null) && (!ac || s.ac !== null))
      recordSample(ev, s.minute, (dc ? s.dc : 0) + (ac ? s.ac : 0));
  }
  for (const values of [pv, ev, acOnly])
    for (const [minute, list] of values) values.set(minute, median(list));
  return { measured, pv, ev, acOnly, phasePeak, hasCharger: Boolean(dc || ac) };
}

function planningHistory(homey, now, start, config, solarSince, slots, binding) {
  const history = homey.app.history;
  const archive = !slots && history?.settings?.archive;
  const root = archive && archive.head();
  const revision = root ? root.archiveRevision : history?.archiveRevision;
  const cacheable = revision !== undefined && !slots;
  const open = Math.floor(now / Q) * Q;
  const from = now - WEEK;
  const key = JSON.stringify([
    binding,
    revision,
    open,
    Math.ceil(from / Q),
    start,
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
      result = profile(samples, now, config, solarSince, start, measuredTo, binding);
      if (cache) Object.assign(cache, { key, result });
    } catch {
      if (cache) historyProfiles.delete(history);
      result = profile([], now, config, solarSince, start, measuredTo, binding);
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
