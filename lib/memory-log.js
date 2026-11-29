'use strict';

const { randomUUID } = require('node:crypto');
const { memoryUsage } = require('node:process');
const { version } = require('../app.json');

const CURRENT = 'memoryLogCurrentV1';
const PREVIOUS = 'memoryLogPreviousV1';
const MINUTE = 60000;
const MINUTES = 120;
const EVENTS = 64;
const WARNINGS = 8;
const metrics = ['rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers'];

function append(rows, value, limit) {
  rows.push(value);
  if (rows.length > limit) rows.shift();
}

// Closed sessions are copied only at
// startup; a failed rotation leaves the previous current session recoverable.
class MemoryLog {
  constructor(settings, clock = Date.now, measure = memoryUsage) {
    this.settings = settings;
    this.clock = clock;
    this.measure = measure;
    this.run = {
      id: randomUUID(),
      version,
      start: clock(),
      stopped: false,
      minutes: [],
      events: [],
      warnings: [],
    };
    this.ready = false;
    this.writeFailed = false;
    this.record('start');
  }
  read(key, fallback) {
    const encoded = this.settings.get(key);
    if (!encoded) return fallback;
    try {
      const value = JSON.parse(encoded);
      const validRun = (run) =>
        run &&
        typeof run.id === 'string' &&
        Number.isFinite(run.start) &&
        Array.isArray(run.minutes) &&
        Array.isArray(run.events) &&
        Array.isArray(run.warnings);
      if (key === CURRENT) return validRun(value) ? value : fallback;
      return Array.isArray(value) ? value.filter(validRun).slice(0, 2) : fallback;
    } catch {
      return fallback;
    }
  }
  rotate() {
    const old = this.read(CURRENT, null);
    if (old) {
      const previous = this.read(PREVIOUS, []).filter((run) => run.id !== old.id);
      this.settings.set(PREVIOUS, JSON.stringify([old, ...previous].slice(0, 2)));
    }
    this.ready = true;
  }
  record(event, warning) {
    if (this.run.stopped) return;
    try {
      const at = this.clock(),
        memory = this.measure();
      // Integer KiB keep samples small. The UI converts to MiB for display.
      const values = metrics.map((key) => Math.round(memory[key] / 1024));
      const row = [at, event, ...values];
      const warned = event === 'memwarn' || event === 'cpuwarn';
      if (warned) {
        for (const value of [warning?.count, warning?.limit])
          row.push(Number.isSafeInteger(value) && value >= 0 ? value : null);
        append(this.run.warnings, row, WARNINGS);
      }
      append(this.run.events, row, EVENTS);
      const samples = this.run.minutes;
      const last = samples.at(-1);
      // Select the whole sample at the highest observed RSS of the minute,
      // so all five values still describe the same instant.
      if (last && Math.floor(last[0] / MINUTE) === Math.floor(at / MINUTE)) {
        if (row[2] >= last[2]) samples[samples.length - 1] = row;
      } else append(samples, row, MINUTES);
      if (event === 'stop') this.run.stopped = true;
      // A settings write serializes the app's other settings too. Batch routine
      // activity at the end of the minute's plan, but checkpoint a warning,
      // error, shutdown or a 16 MiB RSS rise from the last checkpoint immediately.
      const elapsed = at - this.savedAt;
      const routineDue =
        (event === 'plan-done' && elapsed >= MINUTE - 5000) || elapsed >= 2 * MINUTE;
      if (
        this.savedAt !== undefined &&
        !this.writeFailed &&
        !routineDue &&
        !warned &&
        !this.run.stopped &&
        !event.endsWith('-error') &&
        row[2] < this.savedRss + 16 * 1024
      )
        return;
      if (!this.ready) this.rotate();
      this.settings.set(CURRENT, JSON.stringify(this.run));
      this.savedAt = at;
      this.savedRss = row[2];
      this.writeFailed = false;
    } catch {
      // Telemetry must never stop polling or mask an error from the operation.
      this.writeFailed = true;
    }
  }
  report() {
    // If startup rotation failed, the old current setting is still evidence.
    let previous = [];
    let readFailed = false;
    try {
      previous = this.read(PREVIOUS, []);
      if (!this.ready) {
        const old = this.read(CURRENT, null);
        if (old && !previous.some((run) => run.id === old.id)) previous.unshift(old);
      }
    } catch {
      readFailed = true;
    }
    return {
      writeFailed: this.writeFailed,
      readFailed,
      runs: [structuredClone(this.run), ...previous.slice(0, 2)],
    };
  }
}
module.exports = { MemoryLog };
