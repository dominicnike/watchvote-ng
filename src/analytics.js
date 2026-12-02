'use strict';

const { db } = require('./db');
const { PARTIES, PHASES } = require('./config');

const parse = (row, ...fields) => {
  for (const f of fields) if (row[f] != null) row[f] = JSON.parse(row[f]);
  return row;
};

function summary() {
  const one = (sql) => Object.values(db.prepare(sql).get())[0];
  const byType = db.prepare('SELECT type, COUNT(*) AS n FROM incidents GROUP BY type ORDER BY n DESC').all();
  const bySeverity = db.prepare('SELECT severity, COUNT(*) AS n FROM incidents GROUP BY severity').all();
  const byChannel = db.prepare(`
    SELECT channel, COUNT(*) AS n FROM (
      SELECT channel FROM checklists UNION ALL SELECT channel FROM incidents UNION ALL SELECT channel FROM results
    ) GROUP BY channel`).all();
  return {
    pollingUnits: one('SELECT COUNT(*) FROM polling_units'),
    observers: one('SELECT COUNT(*) FROM observers'),
    observersActive: one(`SELECT COUNT(DISTINCT observer_id) FROM (
      SELECT observer_id FROM checklists UNION ALL SELECT observer_id FROM incidents UNION ALL SELECT observer_id FROM results)
      WHERE observer_id IS NOT NULL`),
    pusReporting: one(`SELECT COUNT(DISTINCT pu_code) FROM (
      SELECT pu_code FROM checklists UNION ALL SELECT pu_code FROM incidents UNION ALL SELECT pu_code FROM results)`),
    pusOpened: one("SELECT COUNT(DISTINCT pu_code) FROM checklists WHERE phase IN ('opening','voting','closing')"),
    pusClosed: one("SELECT COUNT(DISTINCT pu_code) FROM checklists WHERE phase = 'closing'"),
    pusWithResults: one('SELECT COUNT(DISTINCT pu_code) FROM results'),
    checklists: one('SELECT COUNT(*) FROM checklists'),
    incidents: one('SELECT COUNT(*) FROM incidents'),
    incidentsUnverified: one("SELECT COUNT(*) FROM incidents WHERE status = 'unverified'"),
    incidentsHigh: one("SELECT COUNT(*) FROM incidents WHERE severity = 3 AND status NOT IN ('dismissed','resolved')"),
    resultsFlagged: one("SELECT COUNT(*) FROM results WHERE flags != '[]'"),
    smsReceived: one('SELECT COUNT(*) FROM sms_messages'),
    incidentsByType: byType,
    incidentsBySeverity: bySeverity,
    reportsByChannel: byChannel,
  };
}

function pollingUnitStatus() {
  const phaseOrder = PHASES.map((p) => p.id);
  const rows = db.prepare(`
    SELECT p.*,
      (SELECT GROUP_CONCAT(DISTINCT phase) FROM checklists c WHERE c.pu_code = p.code) AS phases,
      (SELECT COUNT(*) FROM results r WHERE r.pu_code = p.code) AS result_count,
      (SELECT COUNT(*) FROM incidents i WHERE i.pu_code = p.code) AS incident_count,
      (SELECT MAX(severity) FROM incidents i WHERE i.pu_code = p.code AND i.status NOT IN ('dismissed','resolved')) AS open_severity,
      (SELECT o.code || ' - ' || o.name FROM observers o WHERE o.pu_code = p.code LIMIT 1) AS observer
    FROM polling_units p ORDER BY p.code`).all();
  return rows.map((r) => {
    const phases = r.phases ? r.phases.split(',') : [];
    const last = phases.sort((a, b) => phaseOrder.indexOf(b) - phaseOrder.indexOf(a))[0] || null;
    return { ...r, phases, last_phase: last };
  });
}

function listIncidents({ status, type, state, severity, limit = 200 } = {}) {
  const where = [];
  const params = [];
  if (status) { where.push('i.status = ?'); params.push(status); }
  if (type) { where.push('i.type = ?'); params.push(type); }
  if (state) { where.push('p.state = ?'); params.push(state); }
  if (severity) { where.push('i.severity = ?'); params.push(Number(severity)); }
  params.push(Math.min(Number(limit) || 200, 1000));
  const rows = db.prepare(`
    SELECT i.*, p.name AS pu_name, p.state, p.lga, p.ward, o.code AS observer_code, o.name AS observer_name
    FROM incidents i JOIN polling_units p ON p.code = i.pu_code LEFT JOIN observers o ON o.id = i.observer_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY i.received_at DESC, i.id DESC LIMIT ?`).all(...params);
  return rows.map((r) => ({ ...parse(r, 'flags'), media: mediaFor('incident', r.id) }));
}

function mediaFor(ownerType, ownerId) {
  return db.prepare('SELECT id, mime, size, sha256, original_name FROM media WHERE owner_type = ? AND owner_id = ?')
    .all(ownerType, ownerId);
}

function listResults({ flaggedOnly = false, limit = 500 } = {}) {
  const rows = db.prepare(`
    SELECT r.*, p.name AS pu_name, p.state, p.lga, p.ward, o.code AS observer_code, o.name AS observer_name
    FROM results r JOIN polling_units p ON p.code = r.pu_code LEFT JOIN observers o ON o.id = r.observer_id
    ${flaggedOnly ? "WHERE r.flags != '[]'" : ''}
    ORDER BY r.received_at DESC, r.id DESC LIMIT ?`).all(Math.min(Number(limit) || 500, 5000));
  return rows.map((r) => ({ ...parse(r, 'votes', 'flags'), media: mediaFor('result', r.id) }));
}

function listChecklists({ limit = 500 } = {}) {
  return db.prepare(`
    SELECT c.*, p.name AS pu_name, p.state, p.lga, p.ward, o.code AS observer_code, o.name AS observer_name
    FROM checklists c JOIN polling_units p ON p.code = c.pu_code LEFT JOIN observers o ON o.id = c.observer_id
    ORDER BY c.received_at DESC, c.id DESC LIMIT ?`).all(Math.min(Number(limit) || 500, 5000))
    .map((r) => parse(r, 'answers'));
}

// Latest result per polling unit, plus a conflict flag when observers disagree on the numbers.
function latestResults() {
  const rows = db.prepare(`
    SELECT r.*, p.state, p.lga, p.ward, p.name AS pu_name, p.registered_voters
    FROM results r JOIN polling_units p ON p.code = r.pu_code
    WHERE r.id = (SELECT r2.id FROM results r2 WHERE r2.pu_code = r.pu_code ORDER BY r2.received_at DESC, r2.id DESC LIMIT 1)
  `).all().map((r) => parse(r, 'votes', 'flags'));
  const conflicts = new Set(db.prepare(`
    SELECT pu_code FROM results GROUP BY pu_code
    HAVING COUNT(DISTINCT votes || '|' || accredited || '|' || rejected) > 1`).all().map((r) => r.pu_code));
  return rows.map((r) => ({ ...r, conflict: conflicts.has(r.pu_code) }));
}

function collation(level = 'state', filters = {}) {
  const keys = { state: ['state'], lga: ['state', 'lga'], ward: ['state', 'lga', 'ward'], pu: ['state', 'lga', 'ward', 'pu_code'] }[level];
  if (!keys) throw new Error('level must be state, lga, ward or pu');
  const totals = db.prepare('SELECT state, lga, ward, COUNT(*) AS pus, SUM(registered_voters) AS reg FROM polling_units GROUP BY state, lga, ward').all();
  const groups = new Map();
  const keyOf = (r) => keys.map((k) => r[k]).join(' / ');
  const matches = (r) => Object.entries(filters).every(([k, v]) => !v || r[k] === v);

  const ensure = (r) => {
    const k = keyOf(r);
    if (!groups.has(k)) {
      const g = { key: k, pus_total: 0, pus_reported: 0, registered: 0, accredited: 0, rejected: 0, total_valid: 0, votes: {}, flagged: 0, conflicts: 0 };
      keys.forEach((kk) => { g[kk] = r[kk]; });
      PARTIES.forEach((p) => { g.votes[p] = 0; });
      groups.set(k, g);
    }
    return groups.get(k);
  };

  if (level === 'pu') {
    db.prepare('SELECT code AS pu_code, state, lga, ward FROM polling_units').all()
      .filter(matches).forEach((pu) => { ensure(pu).pus_total = 1; });
  } else {
    totals.filter(matches).forEach((t) => { ensure(t).pus_total += t.pus; });
  }

  for (const r of latestResults().filter(matches)) {
    const g = ensure(r);
    g.pus_reported += 1;
    g.registered += r.registered ?? r.registered_voters ?? 0;
    g.accredited += r.accredited;
    g.rejected += r.rejected;
    g.total_valid += r.total_valid;
    for (const [p, v] of Object.entries(r.votes)) g.votes[p] = (g.votes[p] || 0) + v;
    if (r.flags.length) g.flagged += 1;
    if (r.conflict) g.conflicts += 1;
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key)).map((g) => {
    const leader = Object.entries(g.votes).sort((a, b) => b[1] - a[1])[0];
    return { ...g, turnout: g.registered ? g.accredited / g.registered : null, leading: leader && leader[1] > 0 ? leader[0] : null };
  });
}

// Ratio estimator with a 95% confidence interval, treating each reporting polling unit as a sampled cluster.
function pvt(filters = {}) {
  const matches = (r) => Object.entries(filters).every(([k, v]) => !v || r[k] === v);
  const sample = latestResults().filter(matches).filter((r) => r.total_valid > 0);
  const n = sample.length;
  const totalPus = db.prepare('SELECT COUNT(*) AS n FROM polling_units').get().n;
  if (n < 2) return { n, totalPus, parties: [], turnout: null };

  const ratioEstimate = (num, den) => {
    const sumNum = num.reduce((s, x) => s + x, 0);
    const sumDen = den.reduce((s, x) => s + x, 0);
    const p = sumNum / sumDen;
    const meanDen = sumDen / n;
    const ss = num.reduce((s, x, i) => s + (x - p * den[i]) ** 2, 0);
    const fpc = totalPus > n ? 1 - n / totalPus : 0;
    const variance = (fpc * ss) / ((n - 1) * n * meanDen ** 2);
    const moe = 1.96 * Math.sqrt(variance);
    return { estimate: p, moe, lower: Math.max(0, p - moe), upper: Math.min(1, p + moe) };
  };

  const valid = sample.map((r) => r.total_valid);
  const parties = PARTIES.map((party) => ({ party, ...ratioEstimate(sample.map((r) => r.votes[party] || 0), valid) }))
    .filter((p) => p.estimate > 0)
    .sort((a, b) => b.estimate - a.estimate);
  const turnout = ratioEstimate(sample.map((r) => r.accredited), sample.map((r) => r.registered ?? r.registered_voters));
  return { n, totalPus, parties, turnout };
}

function smsLog(limit = 100) {
  return db.prepare('SELECT * FROM sms_messages ORDER BY id DESC LIMIT ?').all(limit);
}

// Ranked-by-state audit metrics, built only from reports this platform has actually collected
// (never from assumed/external data). Mirrors a "which states look most anomalous" style audit.
function auditByState() {
  const byState = new Map();
  const ensure = (state) => {
    if (!state) return null;
    if (!byState.has(state)) {
      byState.set(state, {
        state, pus_total: 0, pus_reported: 0, incidents: 0, incidents_high: 0,
        results: 0, flagged: 0, conflicts: 0,
      });
    }
    return byState.get(state);
  };

  db.prepare('SELECT state, COUNT(*) AS n FROM polling_units GROUP BY state').all()
    .forEach((r) => { ensure(r.state).pus_total = r.n; });

  db.prepare(`
    SELECT p.state AS state, COUNT(DISTINCT p.code) AS n FROM polling_units p
    WHERE p.code IN (SELECT pu_code FROM checklists UNION SELECT pu_code FROM incidents UNION SELECT pu_code FROM results)
    GROUP BY p.state`).all()
    .forEach((r) => { ensure(r.state).pus_reported = r.n; });

  db.prepare(`
    SELECT p.state AS state, COUNT(*) AS n, SUM(CASE WHEN i.severity = 3 THEN 1 ELSE 0 END) AS high
    FROM incidents i JOIN polling_units p ON p.code = i.pu_code GROUP BY p.state`).all()
    .forEach((r) => { const g = ensure(r.state); g.incidents = r.n; g.incidents_high = r.high || 0; });

  for (const r of latestResults()) {
    const g = ensure(r.state);
    if (!g) continue;
    g.results += 1;
    if (r.flags.length) g.flagged += 1;
    if (r.conflict) g.conflicts += 1;
  }

  return [...byState.values()].map((g) => ({
    ...g,
    pus_not_reporting: g.pus_total - g.pus_reported,
    non_reporting_rate: g.pus_total ? (g.pus_total - g.pus_reported) / g.pus_total : 0,
    flagged_rate: g.results ? g.flagged / g.results : 0,
    conflict_rate: g.results ? g.conflicts / g.results : 0,
  }));
}

module.exports = { summary, pollingUnitStatus, listIncidents, listResults, listChecklists, latestResults, collation, pvt, smsLog, auditByState, mediaFor };
