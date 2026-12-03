'use strict';

const KEY = 'chargingConfig';
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY = 86400000;
const validTime = (time) => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
const percent = (n) => Number.isFinite(n) && n >= 0 && n <= 100;
const within = (n, max) => Number.isFinite(n) && n > 0 && n <= max;

function validateSchedule(s) {
  if (
    !s ||
    !percent(s.minimumSoc) ||
    !validTime(s.minimumDeadline) ||
    !within(s.usableBatteryKWh, 1000) ||
    !within(s.maxChargingPowerKW, 350) ||
    !within(s.chargingEfficiency, 1) ||
    ![1, 3].includes(s.phases ?? 1)
  )
    throw Error('Kontrollera bilens kapacitet, laddeffekt, verkningsgrad och dagliga minimimål.');
  for (const day of DAYS) {
    const row = s.dailyTargets?.[day];
    if (typeof row?.enabled !== 'boolean' || !validTime(row.time) || !percent(row.soc))
      throw Error('Ange en avresetid och ett laddmål mellan 0 och 100 % för varje veckodag.');
  }
}

// Reuse the pre-forecast chargingConfig in place, including its timezone and any
// unrelated saved fields. Reading a legacy or unconfigured Homey never writes.
function saveSchedule(settings, body) {
  const prior = settings.get(KEY);
  const {
    dailyTargets,
    minimumSoc,
    minimumDeadline,
    usableBatteryKWh,
    maxChargingPowerKW,
    chargingEfficiency,
    phases,
  } = body;
  const next = {
    ...prior,
    timezone: prior?.timezone ?? 'Europe/Stockholm',
    dailyTargets,
    minimumSoc,
    minimumDeadline,
    usableBatteryKWh,
    maxChargingPowerKW,
    chargingEfficiency,
    phases,
  };
  validateSchedule(next);
  settings.set(KEY, next);
}

// Convert local clock minutes on either side of a DST transition. Choose the
// first occurrence in autumn and the first valid clock minute after a spring gap.
let clock;
function localClock(zone) {
  if (clock?.resolvedOptions().timeZone !== zone)
    clock = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  return clock;
}
function wallMillis(clock, t) {
  return Date.parse(clock.format(t).replace(' ', 'T') + ':00Z');
}
function clockDeadline(midnight, time, clock) {
  const minute = 60000;
  const wall = midnight + (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) * minute;
  const before = wall - DAY,
    after = wall + DAY;
  const a = wall - (wallMillis(clock, before) - before);
  const b = wall - (wallMillis(clock, after) - after);
  if (a === b) return a;
  let lo = Math.min(a, b),
    hi = Math.max(a, b);
  if (wallMillis(clock, lo) === wall) return lo;
  if (wallMillis(clock, hi) === wall) return hi;
  while (hi - lo > minute) {
    const mid = Math.floor((lo + hi) / (2 * minute)) * minute;
    if (wallMillis(clock, mid) < wall) lo = mid;
    else hi = mid;
  }
  return hi;
}
function weeklyGoal(s, now, soc) {
  if (!s) return null;
  try {
    validateSchedule(s);
    const clock = localClock(s.timezone ?? 'Europe/Stockholm');
    const horizon = now + 2 * DAY;
    const first = Math.floor(wallMillis(clock, now) / DAY) * DAY;
    const last = Math.floor(wallMillis(clock, horizon) / DAY) * DAY;
    const due = [];
    for (let d = first; d <= last; d += DAY) {
      const day = s.dailyTargets[DAYS[new Date(d).getUTCDay()]];
      const at = day.enabled ? clockDeadline(d, day.time, clock) : null;
      const minimumAt = s.minimumSoc > 0 ? clockDeadline(d, s.minimumDeadline, clock) : null;
      if (at !== null)
        due.push({
          end: at,
          target: at === minimumAt ? Math.max(day.soc, s.minimumSoc) : day.soc,
          source: 'weekly',
        });
      if (minimumAt !== null && minimumAt !== at)
        due.push({ end: minimumAt, target: s.minimumSoc, source: 'minimum' });
    }
    const upcoming = due
      .filter((g) => g.end > now && g.end <= horizon)
      .sort((a, b) => a.end - b.end);
    // A satisfied daily minimum should not hide the next departure.
    const next =
      upcoming.find((g) => g.source === 'weekly' || !Number.isFinite(soc) || soc < g.target) ??
      upcoming[0];
    if (!next) return null;
    return {
      ...next,
      mode: 'soc',
      capacity: s.usableBatteryKWh,
      maxKW: s.maxChargingPowerKW,
      efficiency: s.chargingEfficiency,
      phases: s.phases ?? 1,
      departure: clock.format(next.end).replace(' ', 'T'),
    };
  } catch {
    // Invalid legacy settings must not interrupt the stationary battery planner.
    return null;
  }
}

module.exports = { KEY, saveSchedule, weeklyGoal };
