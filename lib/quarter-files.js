'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const { MAX_STATE_BYTES } = require('./history-format');

const ROOT = 'historyState';
const ID = 'quarterFileIdV1';
const FORMAT = 'quarter-files-v1';
const FROZEN = new Set(['historySlots', 'historyEvents', 'historyDaily']);
const BLOCK = /^quarter(?:Hour-\d{4}-\d{2}-\d{2}-\d+-[01]|Day-\d{4}-\d{2}-\d{2}-[01]|Meta-[01])$/;

class QuarterFiles {
  constructor(settings, directory) {
    this.settings = settings;
    this.directory = directory;
    this.id = settings.get(ID);
    this.published = settings.get(ROOT)?.encoding === FORMAT;
    if (this.id && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(this.id))
      throw Error('Invalid quarter archive identifier');
    this.legacy = new Set(
      (settings.getKeys?.() ?? [...(settings.keys?.() ?? [])]).filter(
        (k) => BLOCK.test(k) || FROZEN.has(k),
      ),
    );
  }
  path(key) {
    if (!this.id || (key !== ROOT && !BLOCK.test(key) && !FROZEN.has(key)))
      throw Error('Invalid quarter archive key');
    return join(this.directory, 'quarters-' + this.id, key + '.gz');
  }
  needsFirstCommit() {
    const stored = this.settings.get(ROOT);
    return stored?.encoding !== FORMAT && (Boolean(stored) || this.legacy.size > 0);
  }
  readFile(key) {
    if (!this.id) return null;
    try {
      return fs.readFileSync(this.path(key));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw Error('Cannot read quarter archive file', { cause: error });
    }
  }
  get(key) {
    if (key === ROOT) {
      const current = this.settings.get(ROOT);
      this.published = current?.encoding === FORMAT;
      if (!this.published) return current;
      const data = this.readFile(ROOT);
      if (!data) throw Error('Missing quarter archive manifest');
      const root = JSON.parse(gunzipSync(data, { maxOutputLength: MAX_STATE_BYTES }));
      if (root?.encoding !== 'quarter-hours-v1' || !Array.isArray(root.days) || !root.meta)
        throw Error('Invalid quarter archive manifest');
      return root;
    }
    if (!this.published) return this.settings.get(key);
    const data = this.readFile(key);
    if (data === null) return this.settings.get(key);
    return { encoding: 'gzip-json-v1', bytes: data.readUInt32LE(data.length - 4), data };
  }
  writeFile(key, data, verify = false) {
    if (!this.id) {
      const id = randomUUID();
      this.settings.set(ID, id);
      this.id = id;
    }
    const folder = join(this.directory, 'quarters-' + this.id);
    // Reuse a single staging file. Archive writers run synchronously in the app.
    const temp = join(folder, 'pending');
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, data, { mode: 0o600, flush: true });
      if (verify && !fs.readFileSync(temp).equals(data))
        throw Error('Incomplete quarter archive copy');
      fs.renameSync(temp, this.path(key));
    } catch (error) {
      throw Error('Cannot commit quarter archive file', { cause: error });
    }
  }
  set(key, value) {
    if (key === ROOT) {
      const first = this.settings.get(ROOT)?.encoding !== FORMAT;
      this.writeFile(ROOT, gzipSync(JSON.stringify(value), { level: 1 }), first);
      // The old settings manifest remains authoritative until all new blocks and
      // the new manifest are in place. Later revisions only rename the manifest.
      if (first) this.settings.set(ROOT, { encoding: FORMAT });
      this.published = true;
    } else this.writeFile(key, value.data);
  }
  getKeys() {
    const keys = new Set(this.legacy);
    if (this.id) {
      for (const file of fs.readdirSync(join(this.directory, 'quarters-' + this.id))) {
        if (file.endsWith('.gz')) keys.add(file.slice(0, -3));
      }
    }
    return keys;
  }
  unset(key) {
    fs.rmSync(this.path(key), { force: true });
  }
  migrate(hashForKey, digest) {
    if (!this.legacy.size || this.settings.get(ROOT)?.encoding !== FORMAT) return;
    // Each legacy unset serializes Homey's settings. Limit the work per minute.
    let remaining = 4;
    for (const key of this.legacy) {
      const expected = FROZEN.has(key) ? null : hashForKey(key);
      if (FROZEN.has(key)) {
        const value = this.settings.get(key);
        this.writeFile(key, gzipSync(JSON.stringify(value), { level: 1 }), true);
      } else if (expected) {
        const file = this.readFile(key);
        if (!file || digest(file, expected) !== expected) {
          const value = this.settings.get(key);
          if (!value || value.encoding !== 'gzip-json-v1' || typeof value.data !== 'string')
            throw Error('Invalid legacy quarter archive block');
          const data = Buffer.from(value.data, 'base64');
          if (
            digest(data, expected) !== expected ||
            gunzipSync(data, { maxOutputLength: MAX_STATE_BYTES }).length !== value.bytes
          )
            throw Error('Damaged legacy quarter archive block');
          this.writeFile(key, data, true);
        }
      }
      this.settings.unset(key);
      this.legacy.delete(key);
      if (--remaining === 0) break;
    }
  }
}
module.exports = { QuarterFiles, FILE_FORMAT: FORMAT };
