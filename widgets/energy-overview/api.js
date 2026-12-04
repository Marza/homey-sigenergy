'use strict';
const { FORMAT: QUARTER_DAYS } = require('../../lib/quarter-archive');
const { FILE_FORMAT, QuarterFiles } = require('../../lib/quarter-files');
const { unpack, historySettings } = require('../../lib/packed-history');
const { currentMonth } = require('../../lib/tariff-config');
const { restoreHouseholdRow } = require('../../lib/household-quarters');
const { householdCoverage } = require('../../lib/data-quality');
const { diagnostics, backupAdvisory } = require('../../lib/source-status');
const pick = (value, keys) =>
  value && typeof value === 'object'
    ? Object.fromEntries(
        keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]),
      )
    : null;
function coverage(value) {
  return pick(value, [
    'expectedHours',
    'elapsedHours',
    'completeHours',
    'missingHours',
    'pendingHours',
    'status',
  ]);
}
function estimate(value, now = Date.now()) {
  const result = pick(value, [
    'month',
    'tariffKey',
    'status',
    'averageKw',
    'estimatedSek',
    'fetchedAt',
  ]);
  const peaks = value?.selectedPeaks;
  const validPeaks =
    Array.isArray(peaks) &&
    peaks.length <= 31 &&
    peaks.every((p) => Number.isFinite(p?.kw) && p.kw >= 0);
  const selectedPeakHours =
    validPeaks &&
    peaks.every(
      (p) =>
        Number.isSafeInteger(p.t) &&
        p.t >= 0 &&
        p.t % 3600000 === 0 &&
        p.t + 3600000 <= now &&
        currentMonth(new Date(p.t)) === value.month,
    ) &&
    new Set(peaks.map((p) => p.t)).size === peaks.length
      ? peaks.map((p) => ({ t: p.t, kw: p.kw }))
      : null;
  const selectedPeakCount = selectedPeakHours === null ? null : selectedPeakHours.length;
  const observedAverageKw = selectedPeakHours?.length
    ? selectedPeakHours.reduce((n, p) => n + p.kw, 0) / selectedPeakHours.length
    : null;
  return (
    result && {
      ...result,
      selectedPeakCount,
      selectedPeakHours,
      observedAverageKw,
      coverage: coverage(value.coverage),
    }
  );
}
function publicStatus(status) {
  return {
    ...pick(status, ['configured', 'enabled', 'status', 'usable', 'ageSeconds', 'reason']),
    error: status.error
      ? /ECONNREFUSED|connection refused/i.test(status.error)
        ? 'ECONNREFUSED'
        : /timeout|ETIMEDOUT/i.test(status.error)
          ? 'ETIMEDOUT'
          : /unreach/i.test(status.error)
            ? 'EHOSTUNREACH'
            : /illegal.*address|exception 2/i.test(status.error)
              ? 'Illegal register address'
              : 'Avläsningen misslyckades'
      : null,
    fieldErrors: {},
  };
}
function quarterReadings(row) {
  const fields = ['gridW', 'pvW', 'soc', 'essW', 'evacW', 'evW'];
  const result = { t: row.t, counts: pick(row.counts, fields), sum: pick(row.sum, fields) };
  // Compact archives share the house counter with the flow row.
  const house = row.householdFromFlow ? restoreHouseholdRow({ ...row }) : row;
  const duration = householdCoverage(house);
  return {
    ...result,
    houseW: duration ? (house.householdWh * 3600000) / duration : null,
    houseEstimated: !!duration && house.householdEstimatedMs > 0,
  };
}
// Widget-scoped, read-only snapshot. No arbitrary setting lookup or credentials.
function getOverview({ homey }, now) {
  const errors = [];
  const read = (key) => {
    try {
      const value = homey.settings.get(key);
      if (key !== 'historyState') return value;
      if (
        value?.encoding === QUARTER_DAYS ||
        value?.encoding === FILE_FORMAT ||
        value?.encoding === 'quarter-days-v1'
      ) {
        const archive =
          homey.app?.history?.settings?.archive ??
          historySettings(
            homey.settings,
            value.encoding === FILE_FORMAT
              ? new QuarterFiles(homey.settings, '/userdata')
              : undefined,
          ).archive;
        const root = archive.head();
        const latest = Math.max(root.open?.t ?? -Infinity, root.days.at(-1)?.last ?? -Infinity);
        return { schema: 3, slots: archive.rows(root, root.days, latest) };
      }
      return unpack(value);
    } catch {
      errors.push(key);
      return null;
    }
  };
  const sourceKeys = [
    'sourceConfig',
    'backupStatus',
    'sigenergyStatus',
    'sigenergyError',
    'nibeHost',
    'nibePort',
    'nibeUnitId',
    'nibeAddressOffset',
    'nibeStatus',
    'nibeError',
  ];
  const sourceValues = Object.fromEntries(sourceKeys.map((key) => [key, read(key)]));
  const sources = diagnostics(sourceValues, now ?? Date.now());
  if (errors.length)
    for (const key of ['sigenergy', 'nibe'])
      sources[key] = {
        ...sources[key],
        status: 'error',
        usable: false,
        error: 'Status kunde inte läsas',
      };
  const state = read('historyState');
  let slots = [];
  if (state === null || state === undefined) slots = read('historySlots') || [];
  else if (state.schema === 3 && Array.isArray(state.slots)) slots = state.slots;
  else errors.push('historyState');
  if (!Array.isArray(slots)) {
    slots = [];
    errors.push('historyState');
  }
  const latest = slots
    .filter((row) => Number.isFinite(row?.t))
    .reduce((last, row) => (!last || row.t > last.t ? row : last), null);
  const tariff = read('demandTariff');
  const meterState = read('tibberConsumptionArchive') || read('tibberConsumptionHistory');
  const meterEstimate = read('meterDemandEstimate');
  const consumptionSync = read('tibberConsumptionSync');
  const sync =
    consumptionSync?.configRevision &&
    consumptionSync.configRevision === sourceValues.sourceConfig?.tibber?.revision
      ? pick(consumptionSync, ['status', 'lastAttemptAt', 'lastSuccessAt'])
      : null;
  const values = {
    gridMode: backupAdvisory(sourceValues, now ?? Date.now(), sources.sigenergy).mode,
    meterDemandEstimate:
      meterState?.configRevision &&
      meterState.configRevision === sourceValues.sourceConfig?.tibber?.revision
        ? {
            ...estimate(meterEstimate, now ?? Date.now()),
            sync,
          }
        : sync
          ? { status: 'no-meter-history', sync }
          : null,
    historyState: {
      schema: 3,
      slots: latest ? [quarterReadings(latest)] : [],
      daily: [],
      events: [],
      legacyDaily: [],
    },
    nibeStatus: sourceValues.nibeStatus
      ? {
          readAt: sourceValues.nibeStatus.readAt,
          readings: pick(sourceValues.nibeStatus.readings, ['outdoorC']),
        }
      : null,
    demandTariff: pick(tariff, [
      'start',
      'end',
      'weekdays',
      'months',
      'peakCount',
      'distinctDays',
      'rateSekPerKw',
      'calendar',
    ]),
    demandEstimate: estimate(read('demandEstimate'), now ?? Date.now()),
  };
  if (errors.includes('historySlots')) errors.push('historyState');
  return {
    schema: 1,
    sources: { sigenergy: publicStatus(sources.sigenergy), nibe: publicStatus(sources.nibe) },
    values,
    errors,
  };
}
module.exports = { getOverview };
