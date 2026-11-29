'use strict';
const { excludedDate } = require('./tariff-calendar');
const { validateTariff, tariffKey } = require('./tariff-config');

// Advisory tariff calculation. A quarter-hour record is an energy integral,
// not a demand peak. Only complete, contiguous local clock hours are eligible.
const formatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
});
const WEEKDAYS = { mån: 1, tis: 2, ons: 3, tor: 4, tors: 4, fre: 5, lör: 6, sön: 0 };
function localParts(ms) {
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    month: `${parts.year}-${parts.month}`,
    monthNumber: Number(parts.month),
    minute: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: WEEKDAYS[parts.weekday],
  };
}
function activeAt(ms, tariff) {
  return activeParts(localParts(ms), tariff, validateTariff(tariff));
}
function activeParts(p, tariff, { from, to }) {
  return (
    (!tariff.months || tariff.months.includes(p.monthNumber)) &&
    tariff.weekdays.includes(p.weekday) &&
    (tariff.calendar !== 'se-telge' || !excludedDate(p.date)) &&
    p.minute >= from &&
    p.minute < to
  );
}
function calculateDemandCharge(slots, tariff, month, { nowMs = Date.now(), meterHours } = {}) {
  const window = validateTariff(tariff);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Invalid month');
  if (!Number.isFinite(nowMs)) throw new Error('Invalid calculation time');
  // Enumerate real UTC hours then filter by Stockholm date. Repeated autumn
  // clock hours stay separate; the missing spring hour is never invented.
  const [year, number] = month.split('-').map(Number);
  const expected = new Map(),
    elapsed = new Set();
  for (
    let t = Date.UTC(year, number - 1, 1) - 86400000;
    t < Date.UTC(year, number, 1) + 86400000;
    t += 3600000
  ) {
    const local = localParts(t);
    if (local.month !== month || !activeParts(local, tariff, window)) continue;
    expected.set(t, local.date);
    if (t + 3600000 <= nowMs) elapsed.add(t);
  }
  const hours = new Map(),
    duplicates = new Set(),
    seen = new Set();
  let excludedIncomplete = 0;
  for (const slot of slots || []) {
    if (!Number.isFinite(slot?.t) || slot.t + 900000 > nowMs) continue;
    const start = Math.floor(slot.t / 3600000) * 3600000;
    // Tariff boundaries are validated as whole Stockholm hours. The same
    // enumerated UTC hour covers its four quarters, including on DST days.
    if (!expected.has(start)) continue;
    if (seen.has(slot.t)) duplicates.add(start);
    seen.add(slot.t);
    if (
      slot.t % 900000 !== 0 ||
      !Number.isFinite(slot.gridWh) ||
      !Number.isFinite(slot.coverageMs) ||
      slot.coverageMs < 14 * 60000 ||
      slot.coverageMs > 900000
    ) {
      excludedIncomplete++;
      continue;
    }
    const index = (slot.t - start) / 900000;
    if (!hours.has(start)) hours.set(start, new Map());
    hours.get(start).set(index, slot.gridWh);
  }
  const candidates = [];
  for (const [start, quarters] of hours) {
    if (
      !elapsed.has(start) ||
      duplicates.has(start) ||
      quarters.size !== 4 ||
      ![0, 1, 2, 3].every((i) => quarters.has(i))
    ) {
      excludedIncomplete += 4 - quarters.size;
      continue;
    }
    candidates.push({
      t: start,
      date: expected.get(start),
      kw: Math.max(0, [...quarters.values()].reduce((sum, wh) => sum + wh, 0) / 1000),
    });
  }
  if (meterHours !== undefined) {
    if (!Array.isArray(meterHours) || (slots || []).length)
      throw new Error('Cannot mix meter hours and inverter quarters');
    const seenHours = new Set();
    for (const row of meterHours) {
      if (
        !Number.isSafeInteger(row?.t) ||
        row.t % 3600000 ||
        !Number.isFinite(row.importWh) ||
        row.importWh < 0 ||
        seenHours.has(row.t)
      )
        throw new Error('Invalid meter hour');
      seenHours.add(row.t);
      if (elapsed.has(row.t))
        candidates.push({ t: row.t, date: expected.get(row.t), kw: row.importWh / 1000 });
    }
  }
  candidates.sort((a, b) => b.kw - a.kw || a.t - b.t);
  const selected = [],
    days = new Set();
  for (const peak of candidates) {
    if (tariff.distinctDays && days.has(peak.date)) continue;
    selected.push(peak);
    days.add(peak.date);
    if (selected.length === tariff.peakCount) break;
  }
  const averageKw =
    selected.length === tariff.peakCount
      ? selected.reduce((sum, p) => sum + p.kw, 0) / selected.length
      : null;
  const missingHours = elapsed.size - candidates.length;
  const coverage = {
    expectedHours: expected.size,
    elapsedHours: elapsed.size,
    completeHours: candidates.length,
    missingHours,
    pendingHours: expected.size - elapsed.size,
    status: missingHours === 0 && elapsed.size === expected.size ? 'complete' : 'partial',
  };
  return {
    coverage,
    measurementBasis: meterHours !== undefined ? 'tibber-meter-import' : 'inverter-net',
    month,
    peakCount: tariff.peakCount,
    tariffKey: tariffKey(tariff),
    status: averageKw === null ? 'insufficient-data' : 'provisional',
    averageKw,
    estimatedSek: averageKw === null ? null : averageKw * tariff.rateSekPerKw,
    selectedPeaks: selected,
    eligibleHours: candidates.length,
    excludedIncomplete,
    note:
      meterHours !== undefined
        ? 'Importerad timvis mätarenergi från Tibber. Preliminär månadsreferens, inte batterisimulering eller verifierad faktura.'
        : 'Preliminärt för observerade timmar. Luckor och återstående timmar kan ändra topparna. Nettoenergi från växelriktaren är inte nätbolagets debiteringsmätning.',
  };
}
module.exports = { localParts, activeAt, calculateDemandCharge, validateTariff };
