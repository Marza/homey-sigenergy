'use strict';
const { QuarterArchive } = require('./quarter-archive');
const { gzipSync, gunzipSync } = require('node:zlib');
const { MAX_STATE_BYTES } = require('./history-format');

// Homey's settings manager serializes all settings on each set(). Keeping large
// measurement trees opaque avoids walking every old sample on each live poll.
function pack(value, binary = false) {
  const json = Buffer.from(JSON.stringify(value));
  if (json.length > MAX_STATE_BYTES) throw Error('History exceeds storage budget');
  const gzip = gzipSync(json, { level: 1 });
  return {
    encoding: 'gzip-json-v1',
    bytes: json.length,
    data: binary ? gzip : gzip.toString('base64'),
  };
}
function unpack(value) {
  if (!value || !Object.hasOwn(value, 'encoding')) return value;
  if (
    value.encoding !== 'gzip-json-v1' ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes <= 0 ||
    value.bytes > MAX_STATE_BYTES ||
    (typeof value.data !== 'string' && !Buffer.isBuffer(value.data))
  )
    throw Error('Invalid packed history');
  const gzip = Buffer.isBuffer(value.data) ? value.data : Buffer.from(value.data, 'base64');
  const raw = gunzipSync(gzip, { maxOutputLength: value.bytes });
  if (raw.length !== value.bytes) throw Error('Incomplete packed history');
  return JSON.parse(raw.toString('utf8'));
}
function historySettings(settings, files) {
  const archive = new QuarterArchive(
    files ?? settings,
    files ? (value) => pack(value, true) : pack,
    unpack,
    files,
  );
  return {
    archive,
    get(key) {
      return key === 'historyState' ? this.readHistoryState() : settings.get(key);
    },
    readHistoryState() {
      const root = archive.head();
      if (root) return archive.read(root);
      const stored = archive.settings.get('historyState');
      return stored && Object.hasOwn(stored, 'encoding') ? unpack(stored) : structuredClone(stored);
    },
  };
}
module.exports = { pack, unpack, historySettings };
