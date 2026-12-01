'use strict';

const { createHash } = require('node:crypto');
const {
  bytes,
  dateKey,
  dailyFromSlots,
  SLOT_MS,
  SLOT_RETENTION,
  MAX_STATE_BYTES,
} = require('./history-format');

const {
  completeHouseholdWh,
  householdHour,
  householdObservations,
} = require('./household-quarters');

const FORMAT = 'quarter-hours-v1';
const LEGACY = 'quarter-days-v1';
const HOUR = 3600000;
const ROOT = 'historyState';
const dayKey = (date, bank) => 'quarterDay-' + date + '-' + bank;
const hourKey = (date, hour) => 'quarterHour-' + date + '-' + hour.start + '-' + hour.bank;
// Existing references hash the Base64 text. New file references hash gzip bytes directly.
function digest(data, expected) {
  const sha = createHash('sha256');
  if (Buffer.isBuffer(data) && (!expected || expected.startsWith('gz:')))
    return 'gz:' + sha.update(data).digest('hex');
  return sha.update(Buffer.isBuffer(data) ? data.toString('base64') : data).digest('hex');
}
const emptyMeta = () => ({ daily: [], legacyDaily: [], events: [] });

// A root publication commits the open quarter, meter checkpoints and the exact
// versions of closed days together. Stage changed days in the inactive bank first.
class QuarterArchive {
  constructor(settings, pack, unpack, files) {
    this.settings = settings;
    this.pack = pack;
    this.unpack = unpack;
    this.files = files;
    this.householdDays = new Map();
  }
  head() {
    const root = this.settings.get(ROOT);
    return root?.encoding === FORMAT || root?.encoding === LEGACY ? root : null;
  }
  needsMigration() {
    return (
      this.files && (this.files.needsFirstCommit() || this.head()?.days.some((day) => !day.hourly))
    );
  }
  migrateFiles() {
    if (!this.files?.legacy.size) return;
    const root = this.head();
    if (!root) return;
    this.files.migrate((key) => {
      if (key === 'quarterMeta-' + root.meta.bank) return root.meta.hash;
      const date = key.split('-').slice(1, 4).join('-');
      const day = root.days.find((d) => d.date === date);
      if (!day) return null;
      const indexKey = dayKey(date, day.bank);
      if (key === indexKey) return day.hash;
      if (!day.hourly || !key.startsWith('quarterHour-')) return null;
      const hour = this.block(day, indexKey).find((h) => hourKey(date, h) === key);
      return hour?.hash;
    }, digest);
  }
  verifiedBlock(ref, key) {
    const value = this.settings.get(key);
    if (!value?.data || digest(value.data, ref.hash) !== ref.hash)
      throw Error('Missing or damaged quarter history block');
    return value;
  }
  block(ref, key) {
    return this.unpack(this.verifiedBlock(ref, key));
  }
  *dayRows(day, from = -Infinity, to = Infinity) {
    const payload = this.block(day, dayKey(day.date, day.bank));
    if (!day.hourly) {
      yield* payload;
      return;
    }
    for (const hour of payload) {
      if (hour.start < to && hour.start + HOUR > from)
        yield* this.block(hour, hourKey(day.date, hour));
    }
  }
  firstClosedQuarter(root, from, end) {
    // Committed day bounds describe actual rows, even on days with gaps.
    // Reject a future timestamp just as the energy report does after a clock rollback.
    const validTime = (t) => Number.isSafeInteger(t) && t >= 0 && t <= end && t % SLOT_MS === 0;
    const open = root.open?.t;
    let first = null;
    if (root.open) {
      if (!validTime(open)) return null;
      if (open >= from && open < end) first = open;
    }
    let previous = -1;
    let count = root.open ? 1 : 0;
    for (const day of root.days) {
      if (
        !validTime(day.first) ||
        !validTime(day.last) ||
        day.first <= previous ||
        day.last < day.first ||
        !Number.isSafeInteger(day.count) ||
        day.count < 1
      )
        return null;
      previous = day.last;
      count += day.count;
      if (day.last < from || day.first >= end || (first !== null && day.first >= first)) continue;
      if (day.first >= from) {
        first = day.first;
      } else {
        // Only a day straddling retention needs a closer look. Stop at the first
        // actual quarter, since neither the cutoff nor the first hour need contain one.
        for (const row of this.dayRows(day, from, end)) {
          if (row.t >= from && row.t < end) {
            first = first === null ? row.t : Math.min(first, row.t);
            break;
          }
        }
      }
    }
    return count <= SLOT_RETENTION ? first : null;
  }
  householdDay(day) {
    const cached = this.householdDays.get(day.date);
    if (cached && cached.hash === day.hash) return cached.values;
    // A Stockholm civil day can span 92, 96 or 100 UTC quarters. NaN marks a gap.
    const count = (day.last - day.first) / SLOT_MS + 1;
    if (!Number.isInteger(count) || count < 1 || count > 100)
      throw Error('Invalid household day range');
    const values = new Float64Array(count).fill(NaN);
    const payload = this.block(day, dayKey(day.date, day.bank));
    if (day.hourly) {
      for (const hour of payload) {
        const wh =
          hour.householdWh ?? householdHour(this.block(hour, hourKey(day.date, hour)), hour.start);
        for (let i = 0; i < wh.length; i++) {
          if (wh[i] !== null) values[(hour.start - day.first) / SLOT_MS + i] = wh[i];
        }
      }
    } else {
      for (const [t, wh] of householdObservations(payload, day.first, day.last + SLOT_MS))
        values[(t - day.first) / SLOT_MS] = wh;
    }
    this.householdDays.set(day.date, { hash: day.hash, values });
    return values;
  }
  householdObservations(root, from, to) {
    const actual = new Map();
    const retained = new Set();
    for (const day of root.days) {
      if (day.last < from || day.first >= to) continue;
      retained.add(day.date);
      const values = this.householdDay(day);
      for (let i = 0; i < values.length; i++) {
        const t = day.first + i * SLOT_MS;
        if (t >= from && t < to && Number.isFinite(values[i])) actual.set(t, values[i]);
      }
    }
    for (const date of this.householdDays.keys())
      if (!retained.has(date)) this.householdDays.delete(date);
    // The last checkpoint can still be in the manifest just after a quarter boundary.
    if (root.open && root.open.t >= from && root.open.t < to) {
      const wh = completeHouseholdWh(root.open);
      if (wh !== null) actual.set(root.open.t, wh);
    }
    return actual;
  }
  *monthRows(root, month) {
    for (const day of root.days) if (day.date.startsWith(month + '-')) yield* this.dayRows(day);
    if (root.open) yield root.open;
  }
  meta(root) {
    return this.block(root.meta, 'quarterMeta-' + root.meta.bank);
  }
  rows(root, days = root.days, from = -Infinity, to = Infinity) {
    const rows = [];
    for (const day of days) {
      if (day.last < from || day.first >= to) continue;
      for (const row of this.dayRows(day, from, to))
        if (row.t >= from && row.t < to) rows.push(row);
    }
    if (root.open && root.open.t >= from && root.open.t < to) rows.push(structuredClone(root.open));
    return rows.sort((a, b) => a.t - b.t);
  }
  state(root, slots, meta) {
    return {
      ...structuredClone(root.header),
      ...meta,
      revision: root.revision,
      updatedAt: root.updatedAt,
      slots,
    };
  }
  startup(root, openT) {
    const slots = [];
    // The file archive verifies cold blocks on demand. Only the open quarter
    // and its meter checkpoints are needed to resume sampling.
    for (const day of root.days) {
      if (this.files && (day.first > openT || day.last < openT)) continue;
      const verified = this.verifiedBlock(day, dayKey(day.date, day.bank));
      if (day.hourly) {
        for (const hour of this.unpack(verified)) {
          const block = this.verifiedBlock(hour, hourKey(day.date, hour));
          if (hour.start <= openT && openT < hour.start + HOUR)
            slots.push(...this.unpack(block).filter((row) => row.t === openT));
        }
      } else if (day.first <= openT && openT <= day.last) {
        slots.push(...this.unpack(verified).filter((row) => row.t === openT));
      }
    }
    if (root.open?.t === openT) slots.push(structuredClone(root.open));
    return this.state(root, slots, this.meta(root));
  }
  read(root) {
    const state = this.state(root, this.rows(root), this.meta(root));
    if (root.live)
      state.daily = dailyFromSlots(state.slots, state.daily, Date.parse(root.updatedAt));
    return state;
  }
  update(times, now, hasEvents) {
    const root = this.head();
    if (!root) return null;
    const openT = Math.floor(now / SLOT_MS) * SLOT_MS;
    const changed = new Set();
    const changedHours = new Set();
    for (const t of times) {
      if (t !== openT) changed.add(dateKey(t));
      changedHours.add(Math.floor(t / HOUR) * HOUR);
    }
    changedHours.add(Math.floor(root.openT / HOUR) * HOUR);
    if (root.open && root.open.t !== openT) changed.add(dateKey(root.open.t));
    // When a late repair touches today's archive, daily totals need every
    // retained quarter of that day, including the open one.
    if (root.openT !== openT || changed.size || hasEvents) changed.add(dateKey(openT));
    const cutoff = now - SLOT_RETENTION * SLOT_MS;
    if (root.days.some((day) => day.first < cutoff)) changed.add(dateKey(openT));
    // Gradually split older daily payloads into hours even when the day stays cold.
    const legacyDay = this.files && root.days.find((day) => !day.hourly);
    if (legacyDay) changed.add(legacyDay.date);
    const selected = root.days.filter((day) => changed.has(day.date) || day.first < cutoff);
    const untouched = root.days.filter((day) => !selected.includes(day));
    const hotOnly = !hasEvents && root.openT === openT && !selected.length && !changed.size;
    const state = this.state(
      root,
      this.rows(root, selected),
      hotOnly ? emptyMeta() : this.meta(root),
    );
    return { root, untouched, hotOnly, state, changedHours };
  }
  fits(state, edit) {
    const otherBytes = edit.untouched.reduce((sum, d) => sum + d.logicalBytes, 0);
    const otherCount = edit.untouched.reduce((sum, d) => sum + d.count, 0);
    // Leave room for reconstructing today's summary on a hot-only checkpoint.
    return (
      state.slots.length + otherCount <= SLOT_RETENTION &&
      bytes(state) + otherBytes + (edit.hotOnly ? edit.root.meta.bytes : 0) + 2048 < MAX_STATE_BYTES
    );
  }
  stageHours(date, rows, old, changedHours, active) {
    const previous = old?.hourly ? this.block(old, dayKey(date, old.bank)) : [];
    const hours = [];
    for (let i = 0; i < rows.length;) {
      const start = Math.floor(rows[i].t / HOUR) * HOUR;
      let end = i + 1;
      while (end < rows.length && rows[end].t < start + HOUR) end++;
      let ref = previous.find((h) => h.start === start);
      if (!ref || !changedHours || changedHours.has(start) || ref.count !== end - i) {
        const value = this.pack(rows.slice(i, end));
        const hash = digest(value.data, ref?.hash);
        if (ref?.hash !== hash) {
          ref = { start, count: end - i, hash, bank: ref?.bank === 0 ? 1 : 0 };
          this.settings.set(hourKey(date, ref), value);
        }
      }
      // Publish the projection in the existing hashed day index, alongside its exact hour version.
      // Old indexes remain readable and gain projections when the day is next written.
      if (!ref.householdWh) ref = { ...ref, householdWh: householdHour(rows.slice(i, end), start) };
      active.add(hourKey(date, ref));
      hours.push(ref);
      i = end;
    }
    return this.pack(hours);
  }
  write(state, expanded, edit) {
    const previous = this.head();
    if (
      (previous && previous.revision !== state.revision - 1) ||
      (edit && previous?.revision !== edit.root.revision)
    )
      throw Error('Quarter history revision changed');
    const { slots, daily, events, legacyDaily, revision, updatedAt, ...header } = state;
    const openT = Math.floor(Date.parse(updatedAt) / SLOT_MS) * SLOT_MS;
    const days = [...(edit?.untouched ?? [])];
    const groups = new Map();
    const activeHours = new Set();
    let open = null;
    for (const [index, row] of slots.entries()) {
      if (row.t === openT) {
        open = row;
        continue;
      }
      const date = dateKey(row.t);
      if (!groups.has(date)) groups.set(date, { rows: [], logicalBytes: 0 });
      const group = groups.get(date);
      group.rows.push(row);
      group.logicalBytes += bytes(expanded[index]) + 1;
    }
    for (const [date, { rows, logicalBytes }] of groups) {
      const old = previous?.days.find((d) => d.date === date);
      const value = this.stageHours(date, rows, old, edit?.changedHours, activeHours),
        hash = digest(value.data, old?.hash);
      if (old?.date === date && old.hash === hash) {
        days.push(old);
        continue;
      }
      const bank = old?.bank === 0 ? 1 : 0;
      this.settings.set(dayKey(date, bank), value);
      days.push({
        hourly: true,
        date,
        bank,
        hash,
        first: rows[0].t,
        last: rows.at(-1).t,
        count: rows.length,
        logicalBytes,
      });
    }
    days.sort((a, b) => a.first - b.first);
    let meta = previous?.meta;
    if (!edit?.hotOnly) {
      const value = this.pack({ daily, events, legacyDaily }),
        hash = digest(value.data, meta?.hash);
      if (meta?.hash !== hash) {
        const bank = meta?.bank === 0 ? 1 : 0;
        this.settings.set('quarterMeta-' + bank, value);
        meta = { bank, hash, bytes: value.bytes };
      }
    }
    const root = {
      encoding: FORMAT,
      revision,
      updatedAt,
      header: structuredClone(header),
      openT,
      open: structuredClone(open),
      days,
      live: !!edit?.hotOnly,
      archiveRevision: edit?.hotOnly ? previous.archiveRevision : revision,
      meta,
    };
    this.settings.set(ROOT, root);
    if (!edit?.hotOnly) this.cleanup(root, previous, activeHours, edit?.untouched ?? []);
  }
  cleanup(root, previous, activeHours, untouched) {
    if (!this.settings.unset) return;
    const active = new Set(root.days.map((d) => dayKey(d.date, d.bank)));
    active.add('quarterMeta-' + root.meta.bank);
    const keepDates = new Set(untouched.filter((d) => d.hourly).map((d) => d.date));
    try {
      // A previous interrupted migration/import can also leave unpublished banks.
      const keys = this.settings.getKeys?.() ?? [
        ...(previous?.days ?? []).map((d) => dayKey(d.date, d.bank)),
        'quarterMeta-0',
        'quarterMeta-1',
      ];
      for (const k of keys) {
        const match = /^quarterHour-(\d{4}-\d{2}-\d{2})-\d+-[01]$/.exec(k);
        if (match && !keepDates.has(match[1]) && !activeHours.has(k)) this.settings.unset(k);
        if (/^quarter(?:Day-\d{4}-\d{2}-\d{2}|Meta)-[01]$/.test(k) && !active.has(k))
          this.settings.unset(k);
      }
    } catch {
      /* Cleanup can retry after the next closed-quarter commit. */
    }
  }
}
module.exports = { QuarterArchive, FORMAT };
