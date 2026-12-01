'use strict';

const { cpuUsage, resourceUsage } = require('node:process');
const MINUTE = 60000;
const RETENTION = 180;

function processMicros() {
  try {
    const { user, system } = cpuUsage();
    return user + system;
  } catch {
    const { userCPUTime, systemCPUTime } = resourceUsage();
    return userCPUTime + systemCPUTime;
  }
}

class OperationCpu {
  constructor(minutes, clock, read = processMicros) {
    this.minutes = minutes;
    this.clock = clock;
    this.read = read;
  }
  start() {
    try {
      const us = this.read();
      return Number.isSafeInteger(us) && us >= 0 ? us : null;
    } catch {
      return null;
    }
  }
  finish(key, start) {
    if (!Number.isSafeInteger(start)) return;
    const end = this.start();
    if (end !== null && end >= start) this.add(key, end - start);
  }
  add(key, value = 1) {
    const at = Math.floor(this.clock() / MINUTE) * MINUTE;
    let row = this.minutes.at(-1);
    if (row?.at !== at) {
      row = { at };
      this.minutes.push(row);
      if (this.minutes.length > RETENTION) this.minutes.shift();
    }
    row[key] = (row[key] ?? 0) + value;
  }
}

// Only bracket synchronous work. Other Homey callbacks can run across an await.
function measureCpu(cpu, key, work) {
  const start = cpu?.start();
  try {
    return work();
  } finally {
    cpu?.finish(key, start);
  }
}

module.exports = { OperationCpu, measureCpu };
