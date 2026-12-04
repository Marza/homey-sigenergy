'use strict';
const { attachWidgetApi, attachHistoryApi } = require('./widget-helper');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { nibeKey } = require('../lib/source-status');
function view(file) {
  const elements = new Map(),
    timers = [],
    failures = new Set();
  let now = Date.now();
  class Clock extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }
  const readAt = new Date(now - 1000).toISOString();
  const values = {
    sourceConfig: {
      sigenergy: { configured: true, enabled: true },
      evdc: { configured: true, enabled: false },
    },
    sigenergyStatus: { readAt },
    livePlant: {
      readAt: Date.parse(readAt),
      maxAgeMs: 30000,
      gridMode: 0,
      gridW: 2000,
      pvW: 1000,
      soc: 60,
      essW: -1200,
    },
    nibeHost: '192.0.2.30',
    nibeStatus: { readAt, readings: { outdoorC: -2 } },
    historyState: {
      timezone: 'Europe/Stockholm',
      schema: 3,
      slots: [
        {
          t: now - 1000,
          counts: { gridW: 1, pvW: 1, soc: 1, essW: 1 },
          sum: { gridW: 2000, pvW: 1000, soc: 60, essW: -1200 },
        },
      ],
      daily: [],
      events: [],
      legacyDaily: [],
    },
  };
  values.sourceConfig.nibe = { connectionKey: nibeKey(values) };
  const element = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        textContent: '',
        innerHTML: '',
        children: [],
        replaceChildren() {
          this.children = [];
        },
        appendChild(child) {
          this.children.push(child);
        },
      });
    return elements.get(id);
  };
  const document = {
    querySelectorAll: (selector) =>
      selector === '.battery-readings dd'
        ? Array.from(
            html.matchAll(/<dd id="(battery-[^"]+)" data-unit="([^"]+)"/g),
            ([, id, unit]) => Object.assign(element(id), { id, dataset: { unit } }),
          )
        : [],
    getElementById: element,
    createElement: () => ({ textContent: '' }),
  };
  const Homey = {
    get(key, callback) {
      callback(failures.has(key) ? new Error('Read failed') : null, values[key]);
    },
    set(key, value, callback) {
      if (failures.has(key)) callback(new Error('Save failed'));
      else {
        values[key] = value;
        callback(null);
      }
    },
    ready() {},
  };
  if (file.startsWith('widgets/')) attachWidgetApi(Homey, Clock, () => values.livePlant);
  else attachHistoryApi(Homey);
  const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const browserCopy = path.join(path.dirname(file), 'source-status.js');
  assert.match(html, /<script src="source-status.js"><\/script>/);
  const script =
    fs.readFileSync(path.join(__dirname, '../lib/widget-layout.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(__dirname, '../lib/tariff-config.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(__dirname, '../lib/pricing/coverage.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(__dirname, '..', browserCopy), 'utf8') +
    '\n' +
    [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  const context = vm.createContext({
    document,
    Homey,
    SettingsNavigation: require('../settings/navigation'),
    SettingsAssistant: require('../settings/settings-assistant'),
    Date: Clock,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: (callback) => timers.push(callback),
  });
  vm.runInContext(script, context);
  const widget = file.startsWith('widgets/');
  const refresh = widget
    ? () => timers[0]()
    : () => vm.runInContext('loadOverview(Homey);refreshDiagnostics(Homey)', context);
  if (widget) vm.runInContext('onHomeyReady(Homey)', context);
  else refresh();
  return {
    values,
    failures,
    refresh,
    run: (code) => vm.runInContext(code, context),
    text: (id) => element(id).textContent,
    element,
    advance: (ms) => {
      now += ms;
    },
  };
}
for (const [file, grid, outdoor] of [
  ['settings/index.html', 'gridPower', 'outdoorTemp'],
  ['widgets/energy-overview/public/index.html', 'grid', 'outdoor'],
]) {
  test(`${file}: success → failure → recovery → disabled clears cached readings`, () => {
    const v = view(file);
    assert.notEqual(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.match(v.text('batteryPower'), /Urladdar/);
    assert.match(v.text(outdoor), /[−-]2/);
    v.values.sigenergyError = 'timeout';
    v.values.nibeError = 'ECONNREFUSED';
    v.refresh();
    assert.equal(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.equal(v.text('batteryPower'), '–');
    assert.equal(v.text(outdoor), '–');
    assert.match(v.text(file.startsWith('widgets/') ? 'outdoorState' : 'nibeUpdated'), /nekades/);
    v.values.sigenergyError = null;
    v.values.nibeError = null;
    v.refresh();
    assert.notEqual(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.match(v.text('batteryPower'), /Urladdar/);
    assert.match(v.text(outdoor), /[−-]2/);
    v.values.sourceConfig.sigenergy.enabled = false;
    v.values.nibeHost = '';
    v.refresh();
    assert.equal(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.equal(v.text('batteryPower'), '–');
    assert.equal(v.text(outdoor), '–');
  });
  test(`${file}: stale, future, empty and failed history never retain previous figures`, () => {
    const v = view(file);
    v.advance(120000);
    v.refresh();
    assert.equal(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.equal(v.text('batteryPower'), '–');
    assert.equal(v.text(outdoor), '–');
    v.advance(-120000);
    v.values.sigenergyStatus.readAt = new Date(Date.now() + 600000).toISOString();
    v.refresh();
    assert.equal(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.equal(v.text('batteryPower'), '–');
    v.values.sigenergyStatus.readAt = new Date(Date.now() - 1000).toISOString();
    v.refresh();
    assert.notEqual(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.match(v.text('batteryPower'), /Urladdar/);
    v.failures.add(file.startsWith('widgets/') ? 'sigenergyStatus' : 'historyState');
    v.refresh();
    assert.equal(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.equal(v.text('batteryPower'), '–');
    v.failures.clear();
    v.refresh();
    assert.notEqual(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.match(v.text('batteryPower'), /Urladdar/);
    v.values.historyState.slots = [];
    v.values.livePlant = null;
    v.refresh();
    assert.equal(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.equal(v.text('batteryPower'), '–');
  });
  test(`${file}: failed settings reads and changed Nibe configuration hide cached values`, () => {
    const v = view(file);
    v.failures.add('sourceConfig');
    v.refresh();
    assert.equal(v.text(grid), '–');
    if (file.startsWith('widgets/')) assert.equal(v.text('batteryPower'), '–');
    assert.equal(v.text(outdoor), '–');
    v.failures.clear();
    v.values.nibePort = 503;
    v.refresh();
    assert.equal(v.text(outdoor), '–');
  });
}

test('settings exposes partial battery errors and omits failed limits from temperature context', () => {
  const v = view('settings/index.html');
  v.values.batteryTelemetry = {
    readAt: new Date(Date.now() - 1000).toISOString(),
    values: { chargePowerLimitKW: 2, dischargePowerLimitKW: 3 },
    errors: { dischargePowerLimitKW: 'Unsupported register' },
  };
  v.refresh();
  assert.equal(v.text('battery-chargePowerLimitKW'), '2 kW');
  assert.match(v.text('battery-outdoorC'), /^[−-]2 °C$/);
  assert.equal(v.text('battery-dischargePowerLimitKW'), 'Saknas');
  const rows = v
    .element('diagnosticRows')
    .children.map((p) => p.textContent)
    .join('\n');
  assert.match(rows, /Batteri: Delvis tillgänglig/);
  assert.match(rows, /dischargePowerLimitKW: Unsupported register/);
});

test('price view distinguishes complete, partial, cached-after-error, expired and legacy coverage', () => {
  const { calendar } = require('../lib/pricing/coverage');
  const v = view('settings/index.html'),
    now = Date.now(),
    days = calendar(new Date(now));
  const prices = Array.from(
    { length: (days.tomorrow.end - days.today.start) / 900000 },
    (_, i) => ({
      start: new Date(days.today.start + i * 900000).toISOString(),
      end: new Date(days.today.start + (i + 1) * 900000).toISOString(),
      price: i % 2 ? -0.5 : 0.5,
    }),
  );
  v.values.tibberToken = 'test';
  v.values.tibberHomeId = 'fixture';
  v.values.priceCache = {
    schema: 2,
    selectedHomeId: 'fixture',
    homeId: 'fixture',
    resolution: 'QUARTER_HOURLY',
    currency: 'SEK',
    fetchedAt: new Date(now - 1000).toISOString(),
    prices,
  };
  v.refresh();
  assert.equal(v.text('tomorrowStatus'), 'Komplett dygn');
  assert.match(v.element('priceChart').innerHTML, /<rect/);
  v.values.priceCache.prices = prices.filter(
    (p) =>
      Date.parse(p.start) < days.tomorrow.start + 900000 ||
      Date.parse(p.start) >= days.tomorrow.start + 3600000,
  );
  v.refresh();
  assert.equal(v.text('tomorrowStatus'), 'Delvis publicerat');
  assert.match(v.text('priceRange'), /1 luckor/);
  v.values.priceError = 'Tibber HTTP 503';
  v.refresh();
  assert.match(v.text('priceFreshness'), /Cachade|cachade/);
  assert.match(v.element('priceChart').innerHTML, /<rect/);
  v.values.priceError = null;
  v.advance(49 * 3600000);
  v.refresh();
  assert.doesNotMatch(v.element('priceChart').innerHTML, /<rect/);
  v.advance(-49 * 3600000);
  v.values.priceCache.schema = 1;
  v.refresh();
  assert.match(v.text('priceFreshness'), /Äldre priscache/);
  assert.doesNotMatch(v.element('priceChart').innerHTML, /<rect/);
});
test('saving Tibber explains actual refresh cadence, disablement and save failures', () => {
  const v = view('settings/index.html');
  v.run('bindTibberSettings(Homey)');
  v.element('tibberToken').value = ' test ';
  v.element('tibberHomeId').value = ' fixture ';
  v.element('saveTibber').onclick();
  assert.equal(v.values.tibberToken, 'test');
  assert.equal(v.values.tibberHomeId, 'fixture');
  assert.match(v.text('tibberMessage'), /fem minuter/);
  assert.doesNotMatch(v.text('tibberMessage'), /30-minuters/);
  v.element('tibberToken').value = '';
  v.element('saveTibber').onclick();
  assert.match(v.text('tibberMessage'), /avstängt/);
  v.failures.add('tibberHomeId');
  v.element('saveTibber').onclick();
  assert.equal(v.text('tibberMessage'), 'Save failed');
});

test('Nibe Diagnostics names failed sensors and retains zeroes until the poll goes stale', () => {
  const v = view('settings/index.html');
  const s = v.values.nibeStatus;
  s.readings = { outdoorC: 0, returnC: 21.5 };
  s.errors = { hotWaterC: 'unsupported', supplyC: 'invalid' };
  v.refresh();
  assert.equal(v.text('nibe-outdoorC'), '0 °C');
  assert.equal(v.text('nibe-returnC'), '21,5 °C');
  assert.equal(v.text('nibe-hotWaterC'), 'Register stöds inte');
  assert.equal(v.text('nibe-supplyC'), 'Ogiltigt mätvärde');
  v.advance(100000);
  v.refresh();
  assert.equal(v.text('nibe-outdoorC'), '–');
  assert.equal(v.text('nibe-hotWaterC'), '–');
});
