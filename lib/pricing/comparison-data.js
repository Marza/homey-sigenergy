'use strict';
const { calculationSlot, calculationSlots } = require('../history');
const Q = 900000;
function energyValid(s) {
  return (
    s?.schema === 2 &&
    s.coverageMs === Q &&
    s.directionalCoverageMs === Q &&
    Number.isFinite(s.gridWh) &&
    Number.isFinite(s.importWh) &&
    s.importWh >= 0 &&
    Number.isFinite(s.exportWh) &&
    s.exportWh >= 0 &&
    Math.abs(s.importWh - s.exportWh - s.gridWh) <= 1e-6
  );
}
function batteryValid(s) {
  return s?.essCoverageMs === Q && Number.isFinite(s?.essWh);
}
function evEnergyValid(s) {
  return (
    s?.schema === 2 &&
    (s.energyFieldCoverageMs?.evW ?? s.fieldCoverageMs?.evW) === Q &&
    Number.isFinite(s.evWh)
  );
}
function evacEnergyValid(s) {
  return (
    s?.schema === 2 &&
    (s.energyFieldCoverageMs?.evacW ?? s.fieldCoverageMs?.evacW) === Q &&
    Number.isFinite(s.evacWh) &&
    s.evacWh >= 0
  );
}
function* iterateComparableSlots(
  homey,
  { raw = false, slots, from = -Infinity, to = Infinity } = {},
) {
  const history = homey.app.history;
  const stream = !slots && typeof history?.iterateSlots === 'function';
  const rows = stream
    ? history.iterateSlots(from, to)
    : (slots ??
      (raw && history.getSlots
        ? history.getSlots(from, to)
        : history.getEnergySlots
          ? history.getEnergySlots(from, to)
          : calculationSlots(history)));
  if (!stream && (!Array.isArray(rows) || rows.length > 3072))
    throw Error('Invalid quarter history');
  for (const row of validatedSlots(rows, from, to))
    yield stream && !raw ? calculationSlot(row) : row;
}

function* validatedSlots(rows, from, to) {
  const seen = new Set();
  for (const row of rows) {
    if (
      !Number.isSafeInteger(row?.t) ||
      row.t < 0 ||
      row.t % Q ||
      seen.has(row.t) ||
      seen.size >= 3072
    )
      throw Error('Invalid quarter history');
    seen.add(row.t);
    if (row.t >= from && row.t < to) yield row;
  }
}
function readComparableSlots(homey, options) {
  try {
    return [...iterateComparableSlots(homey, options)];
  } catch {
    return null;
  }
}
// One local snapshot and one set of eligibility predicates for both inspection and replay.
// The API report deliberately excludes all raw readings, prices, terms, IDs and fingerprints.
module.exports = {
  energyValid,
  batteryValid,
  evEnergyValid,
  evacEnergyValid,
  readComparableSlots,
  iterateComparableSlots,
  validatedSlots,
};
