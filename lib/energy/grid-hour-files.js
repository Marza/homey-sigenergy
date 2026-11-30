'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const { MAX_STATE_BYTES } = require('../history-format');
const { unpack } = require('../packed-history');

const NAMESPACE = 'gridDayFileIdV1';
const legacyKey = (i) => 'gridDayHour' + i;

class GridHourFiles {
  constructor(settings, directory) {
    this.settings = settings;
    this.directory = directory;
    this.id = settings.get(NAMESPACE);
    if (this.id && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(this.id))
      throw Error('Invalid gateway archive identifier');
    this.legacy = new Set();
    for (let i = 0; i < 24; i++) {
      const value = settings.get(legacyKey(i));
      if (value && (!Array.isArray(value) || value.length)) this.legacy.add(i);
    }
  }

  path(i) {
    return join(this.directory, 'grid-' + this.id + '-' + i + '.gz');
  }

  read(i) {
    if (this.id) {
      try {
        const bytes = fs.readFileSync(this.path(i));
        const rows = JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_STATE_BYTES }));
        if (!Array.isArray(rows)) throw Error('Invalid grid history partition');
        return rows;
      } catch (error) {
        if (error.code !== 'ENOENT')
          throw Error('Cannot read gateway history hour ' + i, { cause: error });
      }
    }
    if (!this.legacy.has(i)) return [];
    const stored = this.settings.get(legacyKey(i));
    const rows = Array.isArray(stored) ? stored.slice() : unpack(stored);
    if (!Array.isArray(rows)) throw Error('Invalid legacy grid history partition');
    return rows;
  }

  write(i, rows) {
    if (!this.id) {
      const id = randomUUID();
      this.settings.set(NAMESPACE, id);
      this.id = id;
    }
    const file = this.path(i);
    const json = Buffer.from(JSON.stringify(rows));
    if (json.length > MAX_STATE_BYTES) throw Error('Grid history hour exceeds storage budget');
    const migrating = this.legacy.has(i);
    // One synchronous writer. A restart before rename sees the last complete hour.
    try {
      const staged = file + '.new';
      fs.writeFileSync(staged, gzipSync(json, { level: 1 }), { mode: 0o600, flush: true });
      if (
        migrating &&
        !gunzipSync(fs.readFileSync(staged), { maxOutputLength: MAX_STATE_BYTES }).equals(json)
      )
        throw Error('Incomplete migration');
      fs.renameSync(staged, file);
    } catch (error) {
      throw Error(
        'Cannot commit gateway history hour ' + i + (error.code ? ' (' + error.code + ')' : ''),
        { cause: error },
      );
    }
    if (migrating) {
      // After rename the file wins, even if the app stops before clearing the old key.
      this.settings.set(legacyKey(i), null);
      this.legacy.delete(i);
    }
  }
}

module.exports = { GridHourFiles };
