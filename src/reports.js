'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { db, UPLOAD_DIR, audit } = require('./db');
const { PARTIES, INCIDENT_TYPES, PHASES, LIMITS } = require('./config');
const { validateResult, locationFlag } = require('./validate');

const events = new EventEmitter();
events.setMaxListeners(1000);

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/webm': 'weba', 'audio/ogg': 'ogg', 'audio/aac': 'aac',
};

function getPollingUnit(code) {
  return db.prepare('SELECT * FROM polling_units WHERE code = ?').get(String(code || '').trim()) || null;
}

function requirePollingUnit(body, observer) {
  const code = body.pu_code || observer?.pu_code;
  const pu = getPollingUnit(code);
  if (!pu) throw new ValidationError(`Unknown polling unit code: ${code || '(none)'}`);
  return pu;
}

function wholeNumber(value, name, required = true) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new ValidationError(`${name} is required`);
    return null;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new ValidationError(`${name} must be a whole number of 0 or more`);
  return n;
}

function parseGeo(body) {
  if (body.lat == null || body.lng == null || body.lat === '' || body.lng === '') {
    return { lat: null, lng: null, accuracy: null };
  }
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new ValidationError('Invalid GPS coordinates');
  }
  const accuracy = body.accuracy == null ? null : Number(body.accuracy);
  return { lat, lng, accuracy: Number.isFinite(accuracy) ? accuracy : null };
}

function parseCapturedAt(value, now) {
  if (!value) return now;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ValidationError('Invalid captured_at timestamp');
  // Don't trust device clocks that are far in the future.
  if (d.getTime() > Date.parse(now) + 10 * 60 * 1000) return now;
  return d.toISOString();
}

function findDuplicate(table, clientId) {
  if (!clientId) return null;
  return db.prepare(`SELECT id FROM ${table} WHERE client_id = ?`).get(String(clientId)) || null;
}

function decodeMedia(media) {
  if (media == null) return [];
  if (!Array.isArray(media)) throw new ValidationError('media must be an array');
  if (media.length > LIMITS.maxMediaItems) throw new ValidationError(`At most ${LIMITS.maxMediaItems} media files per report`);
  return media.map((m, i) => {
    const mime = String(m?.mime || '').toLowerCase();
    if (!MIME_EXT[mime]) throw new ValidationError(`Media #${i + 1}: unsupported type "${mime}"`);
    const buf = Buffer.from(String(m.data || ''), 'base64');
    if (buf.length === 0) throw new ValidationError(`Media #${i + 1}: empty file`);
    if (buf.length > LIMITS.maxMediaBytes) throw new ValidationError(`Media #${i + 1}: file too large`);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const clientSha = m.sha256 ? String(m.sha256).toLowerCase() : null;
    return { mime, buf, sha256, clientSha, name: m.name ? String(m.name).slice(0, 200) : null };
  });
}

function storeMedia(ownerType, ownerId, decoded, now) {
  const insert = db.prepare(
    `INSERT INTO media (owner_type, owner_id, filename, original_name, mime, size, sha256, client_sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const flags = [];
  for (const m of decoded) {
    const filename = `${ownerType}-${ownerId}-${m.sha256.slice(0, 16)}.${MIME_EXT[m.mime]}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), m.buf);
    insert.run(ownerType, ownerId, filename, m.name, m.mime, m.buf.length, m.sha256, m.clientSha, now);
    if (m.clientSha && m.clientSha !== m.sha256) {
      flags.push(`File "${m.name || filename}" changed between capture and upload (hash mismatch)`);
    }
  }
  return flags;
}

function inTransaction(fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function actorName(observer, channel) {
  return observer ? `${observer.code} (${channel})` : channel;
}

function createChecklist(observer, body, channel) {
  const dup = findDuplicate('checklists', body.client_id);
  if (dup) return { id: dup.id, duplicate: true, flags: [] };
  const now = new Date().toISOString();
  const pu = requirePollingUnit(body, observer);
  const phase = PHASES.find((p) => p.id === body.phase);
  if (!phase) throw new ValidationError(`Unknown phase: ${body.phase}`);

  const answers = {};
  const raw = body.answers || {};
  for (const q of phase.questions) {
    const v = raw[q.id];
    if (v === undefined || v === null || v === '') continue;
    if (q.type === 'yesno') {
      const s = String(v).toLowerCase();
      if (!['yes', 'no', 'true', 'false'].includes(s)) throw new ValidationError(`${q.label}: answer yes or no`);
      answers[q.id] = s === 'yes' || s === 'true' ? 'yes' : 'no';
    } else if (q.type === 'number') {
      answers[q.id] = wholeNumber(v, q.label);
    } else if (q.type === 'time') {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) throw new ValidationError(`${q.label}: use HH:MM`);
      answers[q.id] = String(v);
    } else {
      answers[q.id] = String(v).slice(0, 2000);
    }
  }
  if (Object.keys(answers).length === 0) throw new ValidationError('Answer at least one checklist question');

  const g = parseGeo(body);
  const capturedAt = parseCapturedAt(body.captured_at, now);
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO checklists (client_id, observer_id, pu_code, phase, answers, lat, lng, accuracy, captured_at, received_at, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(body.client_id || null, observer?.id ?? null, pu.code, phase.id, JSON.stringify(answers),
    g.lat, g.lng, g.accuracy, capturedAt, now, channel);
  const id = Number(lastInsertRowid);
  audit(actorName(observer, channel), 'checklist.create', { id, pu: pu.code, phase: phase.id });
  events.emit('update', { type: 'checklist', id, pu_code: pu.code });
  const loc = locationFlag(g, pu);
  return { id, duplicate: false, flags: loc ? [loc] : [] };
}

function createIncident(observer, body, channel) {
  const dup = findDuplicate('incidents', body.client_id);
  if (dup) return { id: dup.id, duplicate: true, flags: [] };
  const now = new Date().toISOString();
  const pu = requirePollingUnit(body, observer);
  const type = String(body.type || '').toUpperCase();
  if (!INCIDENT_TYPES[type]) throw new ValidationError(`Unknown incident type: ${body.type}`);
  const severity = Number(body.severity);
  if (![1, 2, 3].includes(severity)) throw new ValidationError('Severity must be 1 (low), 2 (medium) or 3 (high)');
  const description = body.description ? String(body.description).slice(0, 4000) : '';
  const g = parseGeo(body);
  const capturedAt = parseCapturedAt(body.captured_at, now);
  const media = decodeMedia(body.media);

  return inTransaction(() => {
    const flags = [];
    const loc = locationFlag(g, pu);
    if (loc) flags.push(loc);
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO incidents (client_id, observer_id, pu_code, type, severity, description, lat, lng, accuracy, captured_at, received_at, channel)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(body.client_id || null, observer?.id ?? null, pu.code, type, severity, description,
      g.lat, g.lng, g.accuracy, capturedAt, now, channel);
    const id = Number(lastInsertRowid);
    flags.push(...storeMedia('incident', id, media, now));
    db.prepare('UPDATE incidents SET flags = ? WHERE id = ?').run(JSON.stringify(flags), id);
    audit(actorName(observer, channel), 'incident.create', { id, pu: pu.code, type, severity });
    events.emit('update', { type: 'incident', id, pu_code: pu.code, severity });
    return { id, duplicate: false, flags };
  });
}

function createResult(observer, body, channel) {
  const dup = findDuplicate('results', body.client_id);
  if (dup) return { id: dup.id, duplicate: true, flags: [] };
  const now = new Date().toISOString();
  const pu = requirePollingUnit(body, observer);

  const votes = {};
  const rawVotes = body.votes || {};
  for (const key of Object.keys(rawVotes)) {
    const party = key.toUpperCase();
    if (!PARTIES.includes(party)) throw new ValidationError(`Unknown party: ${key}`);
    votes[party] = wholeNumber(rawVotes[key], `${party} votes`);
  }
  if (Object.keys(votes).length === 0) throw new ValidationError('Enter votes for at least one party');
  const partySum = Object.values(votes).reduce((s, v) => s + v, 0);

  const result = {
    registered: wholeNumber(body.registered, 'Registered voters', false),
    accredited: wholeNumber(body.accredited, 'Accredited voters'),
    rejected: wholeNumber(body.rejected, 'Rejected votes', false) ?? 0,
    total_valid: wholeNumber(body.total_valid, 'Total valid votes', false) ?? partySum,
    votes,
    ...parseGeo(body),
  };
  const capturedAt = parseCapturedAt(body.captured_at, now);
  const media = decodeMedia(body.media);

  return inTransaction(() => {
    const flags = validateResult(result, pu);
    if (channel === 'web' && media.length === 0) flags.push('No EC8A photo attached');
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO results (client_id, observer_id, pu_code, registered, accredited, rejected, total_valid, votes,
         lat, lng, accuracy, captured_at, received_at, channel)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(body.client_id || null, observer?.id ?? null, pu.code, result.registered, result.accredited, result.rejected,
      result.total_valid, JSON.stringify(votes), result.lat, result.lng, result.accuracy, capturedAt, now, channel);
    const id = Number(lastInsertRowid);
    flags.push(...storeMedia('result', id, media, now));
    db.prepare('UPDATE results SET flags = ? WHERE id = ?').run(JSON.stringify(flags), id);
    audit(actorName(observer, channel), 'result.create', { id, pu: pu.code });
    events.emit('update', { type: 'result', id, pu_code: pu.code });
    return { id, duplicate: false, flags };
  });
}

const INCIDENT_STATUSES = ['unverified', 'verified', 'escalated', 'resolved', 'dismissed'];

function setIncidentStatus(id, status, actor) {
  if (!INCIDENT_STATUSES.includes(status)) throw new ValidationError(`Status must be one of: ${INCIDENT_STATUSES.join(', ')}`);
  const { changes } = db.prepare('UPDATE incidents SET status = ? WHERE id = ?').run(status, id);
  if (!changes) return false;
  audit(actor, 'incident.status', { id, status });
  events.emit('update', { type: 'incident', id });
  return true;
}

module.exports = {
  events, ValidationError, INCIDENT_STATUSES, getPollingUnit,
  createChecklist, createIncident, createResult, setIncidentStatus,
};
