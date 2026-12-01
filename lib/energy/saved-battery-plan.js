'use strict';
const { pack, unpack } = require('../packed-history');
const { Q } = require('./battery-plan');
const { calendar } = require('../pricing/coverage');

const KEY = 'savedBatteryPlanV1';

function readSavedPlan(settings, now) {
  const saved = unpack(settings.get(KEY));
  if (
    !Number.isSafeInteger(saved?.now) ||
    saved.now > now ||
    !Array.isArray(saved.plan) ||
    !Array.isArray(saved.quarters) ||
    !saved.quarters.every((q) => Number.isSafeInteger(q?.t)) ||
    !Array.isArray(saved.measured) ||
    !saved.measured.every((m) => Number.isSafeInteger(m?.t) && Number.isFinite(m.soc)) ||
    !saved.plan.length ||
    !saved.plan.every(
      (q, i) =>
        q?.t === (Math.floor(saved.now / Q) + 1 + i) * Q &&
        Number.isFinite(q.soc) &&
        Number.isFinite(q.endSoc),
    ) ||
    saved.plan.at(-1).t + Q <= now
  )
    return null;
  return saved;
}

function restoredReport(saved, now, live) {
  const plan = saved.plan.filter((q) => q.t + Q > now);
  if (!plan.length || saved.now > now) return null;
  if (!live) {
    const days = calendar(new Date(now));
    const prices = new Map(saved.quarters.map((q) => [q.t, q]));
    const quarters = [];
    for (let t = days.today.start; t < days.tomorrow.end; t += Q)
      quarters.push(prices.get(t) ?? { t, buy: null, sell: null });
    live = { now, days, quarters, measured: saved.measured, plan: [] };
  }
  return { ...live, savedPlan: { calculatedAt: saved.now, plan } };
}

function writeSavedPlan(settings, report) {
  if (report) {
    const { now, plan, quarters, measured } = report;
    settings.set(KEY, pack({ now, plan, quarters, measured }));
  } else if (settings.get(KEY)) settings.set(KEY, null);
}

module.exports = { readSavedPlan, restoredReport, writeSavedPlan };
