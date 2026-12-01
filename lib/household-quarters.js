'use strict';
const { SLOT_MS: Q } = require('./history-format');
const { LOADS } = require('./energy/meter-flow');
const HOUSE_LOAD = LOADS.indexOf('house');

function restoreHouseholdRow(row) {
  if (row.householdFromFlow === true) {
    if (
      !Number.isFinite(row.meterFlow?.output?.[HOUSE_LOAD]) ||
      !Number.isInteger(row.meterFlow.ms)
    )
      throw Error('Missing shared household energy');
    row.householdWh = row.meterFlow.output[HOUSE_LOAD];
    row.householdCoverageMs = row.meterFlow.ms;
    delete row.householdFromFlow;
  }
  return row;
}

function completeHouseholdWh(row) {
  const { householdWh, householdCoverageMs } =
    row.householdFromFlow === true ? restoreHouseholdRow({ ...row }) : row;
  return householdCoverageMs === Q && Number.isFinite(householdWh) && householdWh >= 0
    ? householdWh
    : null;
}

// All four positions are absolute UTC quarters, including gaps and repeated local hours.
function householdHour(rows, start) {
  const wh = [null, null, null, null];
  let seen = 0;
  for (const row of rows) {
    const i = (row.t - start) / Q;
    if (!Number.isInteger(i) || i < 0 || i >= 4) continue;
    wh[i] = seen & (1 << i) ? null : completeHouseholdWh(row);
    seen |= 1 << i;
  }
  return wh;
}

function householdObservations(slots, from, to) {
  const actual = new Map(),
    seen = new Set();
  for (const row of slots) {
    const t = row?.t;
    if (!Number.isSafeInteger(t) || t % Q !== 0 || t >= to || t < from) continue;
    if (seen.has(t)) {
      actual.delete(t);
      continue;
    }
    seen.add(t);
    const wh = completeHouseholdWh(row);
    if (wh !== null) actual.set(t, wh);
  }
  return actual;
}
module.exports = { restoreHouseholdRow, completeHouseholdWh, householdHour, householdObservations };
