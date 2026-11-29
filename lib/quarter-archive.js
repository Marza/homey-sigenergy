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

const FORMAT = 'quarter-hours-v1';
const LEGACY = 'quarter-days-v1';
const HOUR = 3600000;
const ROOT = 'historyState';
const dayKey = (date, bank) => 'quarterDay-' + date + '-' + bank;
const hourKey = (date, hour) => 'quarterHour-' + date + '-' + hour.start + '-' + hour.bank;
const digest = (data) => createHash('sha256').update(data).digest('hex');
const emptyMeta = () => ({ daily: [], legacyDaily: [], events: [] });

// A root publication commits the open quarter, meter checkpoints and the exact
// versions of closed days together. Stage changed days in the inactive bank first.
class QuarterArchive {
  constructor(settings, pack, unpack) {
    this.settings = settings;
    this.pack = pack;
    this.unpack = unpack;
  }
  head() {
    const root = this.settings.get(ROOT);
    return root?.encoding === FORMAT || root?.encoding === LEGACY ? root : null;
  }
  verifiedBlock(ref, key) {
    const value = this.settings.get(key);
    if (!value?.data || digest(value.data) !== ref.hash)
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
    // Verify published blocks one day at a time. Only the current quarter is
    // needed to resume minute means and counter coverage after a restart.
    for (const day of root.days) {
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
        const hash = digest(value.data);
        if (ref?.hash !== hash) {
          ref = { start, count: end - i, hash, bank: ref?.bank === 0 ? 1 : 0 };
          this.settings.set(hourKey(date, ref), value);
        }
      }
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
        hash = digest(value.data);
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
        hash = digest(value.data);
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
