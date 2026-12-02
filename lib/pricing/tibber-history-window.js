'use strict';

const { HOUR, MAX_RANGES } = require('./tibber-history-fetch');
const { validNetworkRows } = require('./network-energy');

// Keep the latest full pass and its outstanding price confirmations in the same
// published cache as the data. A failed request or an app restart cannot advance them.
function historyWindow(cache, from, to, now) {
  const fullAt = cache?.lastFullFetchAt;
  if (
    !Number.isSafeInteger(fullAt) ||
    fullAt < 0 ||
    fullAt > cache.fetchedAt ||
    now - fullAt >= 24 * HOUR ||
    !Array.isArray(cache.retryPriceHours) ||
    cache.retryPriceHours.length > 768 ||
    !cache.retryPriceHours.every((t) => Number.isSafeInteger(t) && t >= 0 && t % HOUR === 0) ||
    !validNetworkRows(cache.networkEnergy, cache.fetchedAt)
  )
    return { full: true, ranges: [{ from, to }] };

  const prices = new Set(
    cache.rows.filter((row) => row.consumption && row.production).map((row) => row.t),
  );
  for (const t of cache.retryPriceHours) prices.delete(t);
  const volumes = new Set(
    cache.networkEnergy
      .filter((row) => Number.isFinite(row.importWh) && Number.isFinite(row.exportWh))
      .map((row) => row.t),
  );
  const ranges = [];
  for (let t = from; t < to; t += HOUR) {
    if (prices.has(t) && volumes.has(t)) continue;
    const previous = ranges.at(-1);
    if (previous?.to === t) previous.to += HOUR;
    else ranges.push({ from: t, to: t + HOUR });
  }
  // Fragmented history must not cause a burst of one request per hole.
  // Prioritize recent gaps; the daily full pass always includes older holes.
  return { full: false, ranges: ranges.slice(-MAX_RANGES) };
}

function retryPriceHours(previous, rows, ranges, from, to) {
  const pending = new Set(previous.filter((t) => t >= from && t < to));
  for (const range of ranges) for (let t = range.from; t < range.to; t += HOUR) pending.add(t);
  for (const row of rows) if (row.consumption && row.production) pending.delete(row.t);
  return [...pending];
}

module.exports = { historyWindow, retryPriceHours };
