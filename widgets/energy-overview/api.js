'use strict';
const {
  currentMonth,
  tariffKey,
  tariffForMonth,
  isTelgeWinter,
} = require('../../lib/tariff-config');
const { diagnostics, backupAdvisory, isFresh } = require('../../lib/source-status');
const { project, sourceDevice } = require('../../lib/energy/reporting');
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
// A dated Homey price stays in force until the next change. Only legacy
// undated profiles need the historical price references in docs/telge-tariff.md.
function telgePricing(result, config, meanKw) {
  let tariff;
  try {
    tariff = tariffForMonth(config, result.month);
  } catch {
    return { invoice: null };
  }
  if (
    result.tariffKey !== tariffKey(tariff) ||
    !isTelgeWinter(tariff) ||
    !tariff.months.includes(Number(result.month.slice(5))) ||
    !tariff.rateSekPerKw ||
    result.month < '2026-11'
  )
    return { invoice: null };
  const { rateSekPerKw, rateExVat, rateFrom } = tariff;
  if (result.month < '2027-01')
    return { invoice: rateSekPerKw === 125.1 ? invoiceEstimate(10010, meanKw) : null };
  if ((!rateFrom || rateFrom < '2027-01') && rateSekPerKw === 125.1)
    return { invoice: null, telgeRateUpdate: { previousYear: 2026, rateSekPerKw: 128.5 } };
  if (rateExVat !== undefined)
    return { invoice: invoiceEstimate(Math.round(rateExVat * 100), meanKw) };
  if (rateSekPerKw === 128.5) return { invoice: invoiceEstimate(10280, meanKw) };
  if (!rateFrom) return { invoice: null };
  const invoice = invoiceEstimate(Math.round((rateSekPerKw * 100) / 1.25), meanKw);
  if (invoice) invoice.derivedRate = true;
  return { invoice };
}
function invoiceEstimate(rateOrePerKw, meanKw) {
  if (
    !Number.isSafeInteger(rateOrePerKw) ||
    rateOrePerKw <= 0 ||
    !Number.isFinite(meanKw) ||
    meanKw < 0
  )
    return null;
  // Provisional: truncation also fits November 2026. Per-line VAT rounding is unverified.
  const watts = Math.round(meanKw * 1000);
  const line = watts * rateOrePerKw;
  if (!Number.isSafeInteger(line)) return null;
  const netOre = Math.round(line / 1000);
  return {
    basisKw: watts / 1000,
    rateExVat: rateOrePerKw / 100,
    netSek: netOre / 100,
    grossSek: Math.round(netOre * 1.25) / 100,
  };
}
function estimate(value, now, config) {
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
      ...telgePricing(
        result,
        config,
        result.status === 'insufficient-data' ? observedAverageKw : result.averageKw,
      ),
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
function plantReadings(homey, status, now) {
  if (!status.usable) return null;
  try {
    const sample = sourceDevice(homey, 'sigenergy-plant-247')?.getEnergySnapshot();
    if (!sample || !isFresh(sample.readAt, sample.maxAgeMs, now)) return null;
    return {
      readAt: sample.readAt,
      gridW: project('grid', sample, now)?.power ?? null,
      pvW: project('solar', sample, now)?.power ?? null,
      essW: project('battery', sample, now)?.power ?? null,
      soc: Number.isFinite(sample.soc) && sample.soc >= 0 && sample.soc <= 100 ? sample.soc : null,
    };
  } catch {
    // The parent device may not be ready during pairing or app startup.
    return null;
  }
}
function latestPower(status, reading) {
  return status.usable && !status.fieldErrors.powerW && Number.isFinite(reading?.powerW)
    ? reading.powerW
    : null;
}
// Widget-scoped, read-only snapshot. No arbitrary setting lookup or credentials.
function getOverview({ homey }, now = Date.now()) {
  const errors = [];
  const read = (key) => {
    try {
      return homey.settings.get(key);
    } catch {
      errors.push(key);
      return null;
    }
  };
  const sourceKeysByStatus = {
    sigenergy: ['sigenergyStatus', 'sigenergyError'],
    nibe: ['nibeHost', 'nibePort', 'nibeUnitId', 'nibeAddressOffset', 'nibeStatus', 'nibeError'],
    household: ['householdCounterStatus', 'householdCounterError'],
    evdc: ['lastEvdc', 'evdcError'],
    evac: ['lastEvac', 'evacError'],
  };
  const sourceKeys = ['sourceConfig', 'backupStatus', ...Object.values(sourceKeysByStatus).flat()];
  const sourceValues = Object.fromEntries(sourceKeys.map((key) => [key, read(key)]));
  const sources = diagnostics(sourceValues, now);
  // A failed status/error read invalidates the corresponding source.
  for (const [source, keys] of Object.entries(sourceKeysByStatus)) {
    if (errors.includes('sourceConfig') || keys.some((key) => errors.includes(key))) {
      sources[source] = {
        ...sources[source],
        usable: false,
        status: 'error',
        error: 'Status kunde inte läsas',
      };
    }
  }
  const config = read('demandTariff');
  let tariff = config;
  if (config?.ratePeriods !== undefined) {
    try {
      tariff = tariffForMonth(config, currentMonth(new Date(now)));
    } catch {
      errors.push('demandTariff');
      tariff = null;
    }
  }
  const meterState = read('tibberConsumptionArchive') || read('tibberConsumptionHistory');
  const meterEstimate = read('meterDemandEstimate');
  const consumptionSync = read('tibberConsumptionSync');
  const sync =
    consumptionSync?.configRevision &&
    consumptionSync.configRevision === sourceValues.sourceConfig?.tibber?.revision
      ? pick(consumptionSync, ['status', 'lastAttemptAt', 'lastSuccessAt'])
      : null;
  const values = {
    gridMode: backupAdvisory(sourceValues, now, sources.sigenergy).mode,
    meterDemandEstimate:
      meterState?.configRevision &&
      meterState.configRevision === sourceValues.sourceConfig?.tibber?.revision
        ? {
            ...estimate(meterEstimate, now, config),
            sync,
          }
        : sync
          ? { status: 'no-meter-history', sync }
          : null,
    plant: plantReadings(homey, sources.sigenergy, now),
    houseW: latestPower(sources.household, sourceValues.householdCounterStatus),
    dcW: latestPower(sources.evdc, sourceValues.lastEvdc),
    acW: latestPower(sources.evac, sourceValues.lastEvac),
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
    demandEstimate: estimate(read('demandEstimate'), now, config),
  };
  return {
    schema: 2,
    sources: { sigenergy: publicStatus(sources.sigenergy), nibe: publicStatus(sources.nibe) },
    values,
    errors,
  };
}
module.exports = { getOverview };
