'use strict';

const { LIMITS } = require('./config');

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function locationFlag(report, pu) {
  if (!pu || report.lat == null || report.lng == null || pu.lat == null) return null;
  const km = haversineKm(report.lat, report.lng, pu.lat, pu.lng);
  return km > LIMITS.gpsToleranceKm ? `Submitted ${km.toFixed(1)} km away from the polling unit` : null;
}

// Consistency checks on a polling-unit result (EC8A), returning human-readable flags.
function validateResult(r, pu) {
  const flags = [];
  const partySum = Object.values(r.votes).reduce((s, v) => s + v, 0);
  if (partySum !== r.total_valid) {
    flags.push(`Party votes add up to ${partySum}, but total valid votes is ${r.total_valid}`);
  }
  const cast = r.total_valid + r.rejected;
  if (cast > r.accredited) {
    flags.push(`Over-voting: ${cast} votes cast but only ${r.accredited} accredited`);
  }
  if (r.registered != null && r.accredited > r.registered) {
    flags.push(`Accredited voters (${r.accredited}) exceed registered voters (${r.registered})`);
  }
  if (pu && pu.registered_voters && r.registered != null && r.registered !== pu.registered_voters) {
    flags.push(`Registered voters on sheet (${r.registered}) differ from register (${pu.registered_voters})`);
  }
  const reg = r.registered ?? pu?.registered_voters;
  if (reg && r.accredited / reg > LIMITS.highTurnout) {
    flags.push(`Unusually high turnout: ${Math.round((r.accredited / reg) * 100)}%`);
  }
  const loc = locationFlag(r, pu);
  if (loc) flags.push(loc);
  return flags;
}

module.exports = { haversineKm, locationFlag, validateResult };
