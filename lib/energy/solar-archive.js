'use strict';

const { pack, unpack } = require('../packed-history');

const LEGACY = 'solarForecastIssuesV1';
const ROOT = 'solarForecastIndexV2';
const DAY = 86400000;
const WEEK = 7 * DAY;
const PREFIX = 'solarForecastDay-';
const dayKey = (at) => PREFIX + Math.floor(at / DAY);
const describe = ({ at, start, key, source }) => ({ at, start, key, source });

// The index and latest forecast are published together. An older forecast is
// appended to its day before publication; existing index entries remain valid
// if either write fails. Readers only return issues named by the committed index.
class SolarArchive {
  constructor(settings) {
    this.settings = settings;
  }
  state() {
    if (this.current) return this.current;
    const stored = this.settings.get(ROOT);
    if (stored) {
      this.clearLegacy();
      return (this.current = { past: stored.past, latest: unpack(stored.latest) });
    }

    const issues = unpack(this.settings.get(LEGACY)) ?? [];
    const latest = issues.at(-1);
    if (!latest) return { past: [], latest: null };
    const past = issues.slice(0, -1);
    const groups = Map.groupBy(past, (i) => dayKey(i.at));
    for (const [key, day] of groups) this.settings.set(key, pack(day));
    const state = this.commit(past.map(describe), latest);
    this.clearLegacy();
    return state;
  }
  clearLegacy() {
    // A stopped migration can leave the old key after the new index was committed.
    try {
      if (this.settings.unset && this.settings.get(LEGACY)) this.settings.unset(LEGACY);
    } catch {
      /* Retry cleanup on restart. */
    }
  }
  commit(past, latest) {
    this.settings.set(ROOT, { past, latest: pack(latest) });
    return (this.current = { past, latest });
  }
  append(issue) {
    const { past, latest } = this.state();
    if (latest && issue.at <= latest.at) throw Error('Solar forecast timestamp did not advance');
    const keep = past.filter((entry) => entry.at > issue.at - WEEK).slice(-166);
    if (latest && latest.at > issue.at - WEEK) {
      const key = dayKey(latest.at);
      const retained = new Set(past.filter((i) => dayKey(i.at) === key).map((i) => i.at));
      const day = retained.size ? this.readDay(key).filter((i) => retained.has(i.at)) : [];
      day.push({ ...latest, roofs: latest.roofs.map((r) => ({ ...r, wh: r.wh.slice(0, 96) })) });
      this.settings.set(key, pack(day));
      keep.push(describe(latest));
    }
    this.commit(keep, issue);
    if (this.settings.unset) {
      try {
        const live = new Set(keep.map((i) => dayKey(i.at)));
        // Unreferenced days are harmless. Retry cleanup on the next publication.
        for (const key of this.settings.getKeys?.() ?? new Set(past.map((i) => dayKey(i.at)))) {
          if (key.startsWith(PREFIX) && !live.has(key)) {
            this.settings.unset(key);
          }
        }
      } catch {
        /* The index is already committed. */
      }
    }
  }
  readDay(key) {
    const day = unpack(this.settings.get(key));
    if (!Array.isArray(day)) throw Error('Missing solar forecast day');
    return day;
  }
  // Scope the decoded day to the requesting report or adjustment.
  reader() {
    let previousKey, day;
    return (entry) => {
      if (entry.roofs) return entry;
      const key = dayKey(entry.at);
      if (key !== previousKey) {
        day = this.readDay(key);
        previousKey = key;
      }
      const issue = day.find((i) => i.at === entry.at);
      if (!issue) throw Error('Missing archived solar forecast');
      return issue;
    };
  }
}
module.exports = { SolarArchive, WEEK };
