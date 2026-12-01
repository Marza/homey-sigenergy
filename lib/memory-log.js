'use strict';

const { randomUUID } = require('node:crypto');
const { memoryUsage, resourceUsage } = require('node:process');
const { OperationCpu } = require('./operation-cpu');
const { version } = require('../app.json');

const CURRENT = 'memoryLogCurrentV1';
const PREVIOUS = 'memoryLogPreviousV1';
const MINUTE = 60000;
const MINUTES = 120;
const EVENTS = 64;
const WARNINGS = 8;
const cpuFields = {
  'history-start': 'historyUs',
  'history-done': 'historyUs',
  'history-error': 'historyUs',
  'plan-start': 'planUs',
  'plan-done': 'planUs',
  'plan-error': 'planUs',
};
function available(read) {
  try {
    return read() ?? {};
  } catch {
    return {};
  }
}

function kib(bytes) {
  return Number.isFinite(bytes) && bytes >= 0 ? Math.round(bytes / 1024) : null;
}

function peakSample(previous, current) {
  if (previous[2] !== null || current[2] !== null) return (current[2] ?? -1) >= (previous[2] ?? -1);
  return (current[3] ?? -1) >= (previous[3] ?? -1);
}

function append(rows, value, limit) {
  rows.push(value);
  if (rows.length > limit) rows.shift();
}

// Closed sessions are copied only at
// startup; a failed rotation leaves the previous current session recoverable.
class MemoryLog {
  constructor(
    settings,
    clock = Date.now,
    measure = memoryUsage,
    {
      heap = () => require('node:v8').getHeapStatistics(),
      resources = resourceUsage,
      readCpu,
    } = {},
  ) {
    this.settings = settings;
    this.clock = clock;
    this.measure = measure;
    this.heap = heap;
    this.resources = resources;
    this.run = {
      id: randomUUID(),
      version,
      start: clock(),
      stopped: false,
      minutes: [],
      cpuMinutes: [],
      events: [],
      warnings: [],
    };
    this.cpu = new OperationCpu(this.run.cpuMinutes, clock, readCpu);
    this.cpuStarts = {};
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
    const field = cpuFields[event];
    const starting = field && event.endsWith('-start');
    try {
      if (field && !starting) {
        this.cpu.finish(field, this.cpuStarts[field]);
        delete this.cpuStarts[field];
      }
      if (event === 'cpuwarn') this.cpu.add('warnings');

      const at = this.clock();
      // Some Homey runtimes cannot supply current RSS, causing memoryUsage()
      // to throw before returning even the JS fields. Read V8 independently.
      const memory = available(this.measure);
      const rss = kib(memory.rss);
      const heap = rss === null ? available(this.heap) : {};
      const row = [
        at,
        event,
        rss,
        kib(memory.heapUsed) ?? kib(heap.used_heap_size),
        kib(memory.heapTotal) ?? kib(heap.total_heap_size),
        kib(memory.external) ?? kib(heap.external_memory),
        kib(memory.arrayBuffers),
      ];
      const warned = event === 'memwarn' || event === 'cpuwarn';
      if (warned) {
        for (const value of [warning?.count, warning?.limit])
          row.push(Number.isSafeInteger(value) && value >= 0 ? value : null);
      }
      // resourceUsage().maxRSS is already in KiB and is a lifetime high-water
      // mark. Keep it separate from current RSS and the existing warning slots.
      const peak = rss === null ? available(this.resources).maxRSS : null;
      if (Number.isFinite(peak) && peak >= 0) row[9] = peak;
      if (warned) append(this.run.warnings, row, WARNINGS);
      append(this.run.events, row, EVENTS);
      const samples = this.run.minutes;
      const last = samples.at(-1);
      // Select the whole sample at the highest observed RSS of the minute,
      // so all five values still describe the same instant.
      if (last && Math.floor(last[0] / MINUTE) === Math.floor(at / MINUTE)) {
        if (peakSample(last, row)) samples[samples.length - 1] = row;
      } else append(samples, row, MINUTES);
      if (event === 'stop') this.run.stopped = true;
      // A settings write serializes the app's other settings too. Batch routine
      // activity at the end of the minute's plan, but checkpoint a warning,
      // error, shutdown or a 16 MiB RSS rise from the last checkpoint immediately.
      const elapsed = at - this.savedAt;
      const routineDue =
        (event === 'plan-done' && elapsed >= MINUTE - 5000) || elapsed >= 2 * MINUTE;
      const increased =
        (Number.isFinite(this.savedRss) && rss !== null && rss - this.savedRss >= 16 * 1024) ||
        (Number.isFinite(this.savedPeak) &&
          Number.isFinite(peak) &&
          peak - this.savedPeak >= 16 * 1024);
      if (
        this.savedAt !== undefined &&
        !this.writeFailed &&
        !routineDue &&
        !warned &&
        !this.run.stopped &&
        !event.endsWith('-error') &&
        !increased
      )
        return;
      if (!this.ready) this.rotate();
      this.settings.set(CURRENT, JSON.stringify(this.run));
      this.savedAt = at;
      this.savedRss = rss;
      this.savedPeak = peak;
      this.writeFailed = false;
    } catch {
      // Telemetry must never stop polling or mask an error from the operation.
      this.writeFailed = true;
    } finally {
      if (starting) this.cpuStarts[field] = this.cpu.start();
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
