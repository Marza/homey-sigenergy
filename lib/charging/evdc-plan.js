'use strict';
const { SLOT_MS: Q } = require('../history-format');
const { localParts } = require('../demand-tariff');
const { tariffKey } = require('../tariff-config');
const H = 4 * Q;

// Incremental monthly fee. The retained top hours are sufficient to insert future
// candidates. For distinct-day tariffs keep one maximum per Stockholm date.
function demandGroups(rows, reference, target) {
  const groups = new Map(),
    keys = new Map();
  rows.forEach((s, i) => {
    if (!s.peakWindow) return;
    if (!keys.has(s.tariff)) keys.set(s.tariff, tariffKey(s.tariff));
    const key = keys.get(s.tariff);
    const local = localParts(s.t),
      id = local.month + key;
    if (!groups.has(id))
      groups.set(id, {
        tariff: s.tariff,
        hours: new Map(),
        prior:
          reference?.month === local.month && reference.tariffKey === key
            ? (reference.selectedPeaks ?? [])
            : [],
      });
    const group = groups.get(id),
      hour = Math.floor(s.t / H);
    if (!group.hours.has(hour))
      group.hours.set(hour, { t: hour * H, date: local.date, indexes: [] });
    group.hours.get(hour).indexes.push(i);
  });
  return function fee(imports) {
    let sek = 0;
    for (const { tariff, hours, prior } of groups.values()) {
      const maxima = new Map();
      for (const row of prior) maxima.set(tariff.distinctDays ? row.date : row.t, row.kw);
      for (const hour of hours.values()) {
        const k = tariff.distinctDays ? hour.date : hour.t;
        const kw = hour.indexes.reduce(
          (sum, i) => sum + imports[i],
          ((4 - hour.indexes.length) * target) / 4,
        );
        maxima.set(k, Math.max(maxima.get(k) ?? 0, kw));
      }
      const top = [...maxima.values()].sort((a, b) => b - a).slice(0, tariff.peakCount);
      sek += (top.reduce((a, b) => a + b, 0) * tariff.rateSekPerKw) / tariff.peakCount;
    }
    return sek;
  };
}

function chargePlan(rows, goal, remaining, limits, reference) {
  const target = limits.tariffTargetKW ?? 3;
  const caps = rows.map(
    (s) =>
      Math.max(
        0,
        Math.min(goal.maxKW / goal.efficiency, limits.importLimitKW - s.base * 4, s.phaseKW),
      ) / 4,
  );
  const baseImports = rows.map((s) => Math.max(0, s.base));
  const fee = demandGroups(rows, reference, target),
    baseFee = fee(baseImports);
  function evaluate(energy) {
    const imports = rows.map((s, i) => Math.max(0, s.base + energy[i]));
    const energySek = rows.reduce(
      (sum, s, i) =>
        sum +
        (imports[i] - baseImports[i]) * s.buy +
        (energy[i] - imports[i] + baseImports[i]) * s.sell,
      0,
    );
    const demandSek = fee(imports) - baseFee;
    return {
      energySek,
      demandSek,
      totalSek: energySek + demandSek,
      peakKW: Math.max(0, ...imports) * 4,
    };
  }
  const requested = remaining / goal.efficiency;
  const direct = [],
    segments = [];
  let left = requested;
  rows.forEach((s, i) => {
    direct[i] = Math.min(left, caps[i]);
    left -= direct[i];
    const solar = Math.min(caps[i], Math.max(0, -s.base));
    // Keep the solar portion before the import portion even with inverted prices.
    if (solar > 0) segments.push({ i, energy: solar, price: s.sell });
    if (caps[i] > solar)
      segments.push({
        i,
        energy: caps[i] - solar,
        price: Math.max(solar > 0 ? s.sell : -Infinity, s.buy),
      });
  });
  segments.sort((a, b) => a.price - b.price || a.i - b.i);
  const immediate = evaluate(direct);
  let best = immediate,
    allocation = direct;
  // Compare full-price dispatch with a range of soft peak caps. Revisit deferred
  // capacity so every candidate delivers the same feasible energy by departure.
  // A uniform cap produces a spread-out candidate when several tariff hours
  // have similar prices. Find the smallest feasible cap in kW (within 0.01).
  let low = 0,
    high = limits.importLimitKW;
  const feasible = Math.min(
    requested,
    caps.reduce((sum, kWh) => sum + kWh, 0),
  );
  while (high - low > 0.01) {
    const cap = (low + high) / 2;
    const available = rows.reduce(
      (sum, s, i) =>
        sum + (s.peakWindow ? Math.min(caps[i], Math.max(0, cap / 4 - s.base)) : caps[i]),
      0,
    );
    if (available < feasible) low = cap;
    else high = cap;
  }
  for (const soft of [0, target, high, Infinity]) {
    const energy = rows.map(() => 0);
    let needed = requested;
    for (const cap of [soft, Infinity]) {
      const offered = rows.map(() => 0);
      for (const s of segments) {
        if (needed <= 1e-10) break;
        offered[s.i] += s.energy;
        const allowed = rows[s.i].peakWindow ? Math.max(0, cap / 4 - rows[s.i].base) : Infinity;
        const take = Math.min(needed, Math.max(0, Math.min(offered[s.i], allowed) - energy[s.i]));
        energy[s.i] += take;
        needed -= take;
      }
    }
    const result = evaluate(energy);
    if (result.totalSek < best.totalSek - 1e-8) {
      best = result;
      allocation = energy;
    }
  }
  return {
    remaining,
    delivered: remaining - left * goal.efficiency,
    shortfall: left * goal.efficiency,
    best,
    immediate,
    quarters: rows.map((s, i) => ({
      t: s.t,
      acKWh: allocation[i],
      dcKWh: allocation[i] * goal.efficiency,
      importKW: Math.max(0, s.base + allocation[i]) * 4,
    })),
  };
}
module.exports = { chargePlan };
