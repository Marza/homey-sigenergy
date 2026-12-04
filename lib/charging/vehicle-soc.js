'use strict';

const { MAX_AGE_MS, isFresh } = require('../source-status');
const ASSUMED_SOC = 10;
// Sigenergy V2.9 appendix 14. State 1 means the gun has not detected a car.
const detected = (state) => [2, 3, 5, 6, 10].includes(state);

function measuredSoc(reading, now) {
  if (
    !Number.isFinite(reading?.soc) ||
    reading.soc <= 0 ||
    reading.soc > 100 ||
    reading.errors?.soc ||
    (reading.socReadAt !== undefined && !isFresh(reading.socReadAt, MAX_AGE_MS.evdc, now))
  )
    return null;
  return reading.soc;
}

function estimatedSoc(reading, capacity) {
  const net = Number.isFinite(reading?.connectedNetKWh) ? reading.connectedNetKWh : 0;
  return Math.min(100, Math.max(0, ASSUMED_SOC + (100 * net) / capacity));
}

// Only credit meter movement observed on the current uninterrupted connection.
// The charger's session register can still contain the previous car's delivery.
function connectionEnergy(charger, reading, at) {
  const continuous =
    detected(charger.vehicleState) &&
    detected(reading.state) &&
    at >= charger.lastDcAt &&
    at - charger.lastDcAt <= MAX_AGE_MS.evdc;
  charger.lastDcAt = at;
  if (!continuous) {
    charger.dcMeters = null;
    // The raw capability may retain its last sample until the next SoC poll.
    // Invalidate that sample for planning across a connection boundary.
    charger.socReadAt = undefined;
  }
  const input = reading.totalChargedKWh,
    output = reading.totalDischargedKWh;
  if (!detected(reading.state) || ![input, output].every((n) => Number.isFinite(n) && n >= 0)) {
    charger.dcMeters = null;
    return 0;
  }
  let meters = charger.dcMeters;
  if (!meters || input < meters.lastIn || output < meters.lastOut) {
    meters = charger.dcMeters = { startIn: input, startOut: output };
  }
  meters.lastIn = input;
  meters.lastOut = output;
  return input - meters.startIn - (output - meters.startOut);
}
module.exports = { ASSUMED_SOC, detected, measuredSoc, estimatedSoc, connectionEnergy };
