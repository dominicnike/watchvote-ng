'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db, UPLOAD_DIR, ARCHIVE_DIR, verifyPin, audit } = require('./src/db');
const config = require('./src/config');
const reports = require('./src/reports');
const analytics = require('./src/analytics');
const sms = require('./src/sms');
const irevWatch = require('./src/irev-watch');
const irevData = require('./src/irev-data');
const irevOcr = require('./src/irev-ocr');
const rooms = require('./src/rooms');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const SMS_SECRET = process.env.SMS_SECRET || '';
const IREV_WATCH_ENABLED = process.env.IREV_WATCH_ENABLED === '1';
const IREV_WATCH_INTERVAL_MS = Number(process.env.IREV_WATCH_INTERVAL_MS) || 10 * 60 * 1000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};

// ---------- helpers ----------
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(text);
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > config.LIMITS.maxBodyBytes) { reject(new HttpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const type = req.headers['content-type'] || '';
      try {
        if (!raw) return resolve({});
        if (type.includes('application/x-www-form-urlencoded')) return resolve(Object.fromEntries(new URLSearchParams(raw)));
        return resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'Invalid request body'));
      }
    });
    req.on('error', reject);
  });
}

function getSession(req, url) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token');
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  if (s.role === 'observer') s.observer = db.prepare('SELECT * FROM observers WHERE id = ?').get(s.observer_id);
  return s;
}

function newSession(role, observerId = null) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, role, observer_id, created_at) VALUES (?, ?, ?, ?)')
    .run(token, role, observerId, new Date().toISOString());
  return token;
}

// Simple brute-force protection for logins.
const failures = new Map();
function checkLock(key) {
  const f = failures.get(key);
  if (f && f.count >= 5 && Date.now() - f.at < 5 * 60 * 1000) throw new HttpError(429, 'Too many failed attempts. Try again in 5 minutes.');
}
function recordFailure(key) {
  const f = failures.get(key) || { count: 0, at: 0 };
  failures.set(key, { count: f.count + 1, at: Date.now() });
}

function csv(rows, columns) {
  const esc = (v) => {
    if (v == null) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => esc(r[c])).join(','))].join('\r\n');
}

function exportCsv(kind) {
  if (kind === 'incidents') {
    return csv(analytics.listIncidents({ limit: 1000 }).map((r) => ({ ...r, media_sha256: r.media.map((m) => m.sha256).join(' ') })),
      ['id', 'received_at', 'captured_at', 'pu_code', 'pu_name', 'state', 'lga', 'ward', 'observer_code', 'channel', 'type', 'severity', 'status', 'description', 'lat', 'lng', 'flags', 'media_sha256']);
  }
  if (kind === 'results') {
    const rows = analytics.listResults({ limit: 5000 }).map((r) => {
      const out = { ...r, media_sha256: r.media.map((m) => m.sha256).join(' ') };
      config.PARTIES.forEach((p) => { out[p] = r.votes[p] ?? ''; });
      return out;
    });
    return csv(rows, ['id', 'received_at', 'captured_at', 'pu_code', 'pu_name', 'state', 'lga', 'ward', 'observer_code', 'channel',
      'registered', 'accredited', 'rejected', 'total_valid', ...config.PARTIES, 'lat', 'lng', 'flags', 'media_sha256']);
  }
  if (kind === 'checklists') {
    return csv(analytics.listChecklists({ limit: 5000 }),
      ['id', 'received_at', 'captured_at', 'pu_code', 'pu_name', 'state', 'lga', 'ward', 'observer_code', 'channel', 'phase', 'answers', 'lat', 'lng']);
  }
  if (kind === 'collation') {
    const rows = analytics.collation('pu').map((g) => {
      const out = { ...g };
      config.PARTIES.forEach((p) => { out[p] = g.votes[p]; });
      return out;
    });
    return csv(rows, ['state', 'lga', 'ward', 'pu_code', 'pus_reported', 'registered', 'accredited', 'rejected', 'total_valid', ...config.PARTIES, 'leading', 'flagged', 'conflicts']);
  }
  return null;
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return sendText(res, 404, 'Not found');
  }
  res.writeHead(200, { 'Content-Type': STATIC_TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

// ---------- routes ----------
const routes = [];
const route = (method, pattern, role, handler) => routes.push({ method, pattern, role, handler });

route('GET', /^\/api\/config$/, null, () => ({
  parties: config.PARTIES, incidentTypes: config.INCIDENT_TYPES, severity: config.SEVERITY,
  phases: config.PHASES, smsHelp: sms.SMS_HELP, incidentStatuses: reports.INCIDENT_STATUSES,
}));

route('POST', /^\/api\/login$/, null, ({ body }) => {
  const code = String(body.code || '').trim().toUpperCase();
  checkLock(`obs:${code}`);
  const observer = db.prepare('SELECT * FROM observers WHERE code = ?').get(code);
  if (!observer || !verifyPin(body.pin || '', observer.pin_hash)) {
    recordFailure(`obs:${code}`);
    throw new HttpError(401, 'Invalid observer code or PIN');
  }
  failures.delete(`obs:${code}`);
  audit(code, 'observer.login');
  return { token: newSession('observer', observer.id) };
});

route('POST', /^\/api\/admin\/login$/, null, ({ body }) => {
  checkLock('admin');
  const a = crypto.createHash('sha256').update(String(body.password || '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    recordFailure('admin');
    throw new HttpError(401, 'Invalid password');
  }
  failures.delete('admin');
  audit('admin', 'admin.login');
  return { token: newSession('admin') };
});

route('POST', /^\/api\/logout$/, 'any', ({ session }) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(session.token);
  return { ok: true };
});

route('GET', /^\/api\/me$/, 'observer', ({ session }) => {
  const o = session.observer;
  return { code: o.code, name: o.name, phone: o.phone, pollingUnit: reports.getPollingUnit(o.pu_code) };
});

route('GET', /^\/api\/polling-units$/, 'any', () =>
  db.prepare('SELECT code, name, state, lga, ward, lat, lng, registered_voters FROM polling_units ORDER BY code').all());

route('POST', /^\/api\/checklists$/, 'observer', ({ session, body }) => reports.createChecklist(session.observer, body, 'web'));
route('POST', /^\/api\/incidents$/, 'observer', ({ session, body }) => reports.createIncident(session.observer, body, 'web'));
route('POST', /^\/api\/results$/, 'observer', ({ session, body }) => reports.createResult(session.observer, body, 'web'));

// Inbound SMS webhook (Africa's Talking / Twilio style fields).
route('POST', /^\/api\/sms$/, 'gateway', ({ body }) => sms.handleSms(body.from || body.From, body.text || body.Body));
route('POST', /^\/api\/ussd$/, 'gateway', ({ body, res }) => {
  sendText(res, 200, sms.handleUssd({ phoneNumber: body.phoneNumber, text: body.text }));
});

route('GET', /^\/api\/dashboard\/summary$/, 'admin', () => analytics.summary());
route('GET', /^\/api\/dashboard\/polling-units$/, 'admin', () => analytics.pollingUnitStatus());
route('GET', /^\/api\/dashboard\/incidents$/, 'admin', ({ url }) => analytics.listIncidents(Object.fromEntries(url.searchParams)));
route('GET', /^\/api\/dashboard\/results$/, 'admin', ({ url }) => analytics.listResults({ flaggedOnly: url.searchParams.get('flagged') === '1' }));
route('GET', /^\/api\/dashboard\/checklists$/, 'admin', () => analytics.listChecklists({ limit: 200 }));
route('GET', /^\/api\/dashboard\/collation$/, 'admin', ({ url }) => {
  const level = url.searchParams.get('level') || 'state';
  if (!['state', 'lga', 'ward', 'pu'].includes(level)) throw new HttpError(400, 'level must be state, lga, ward or pu');
  return analytics.collation(level, { state: url.searchParams.get('state') || undefined });
});
route('GET', /^\/api\/dashboard\/pvt$/, 'admin', ({ url }) => analytics.pvt({ state: url.searchParams.get('state') || undefined }));
route('GET', /^\/api\/dashboard\/sms$/, 'admin', () => analytics.smsLog());
route('GET', /^\/api\/dashboard\/audit$/, 'admin', () => analytics.auditByState());

// Public-page watch: INEC's own published pages (e.g. IReV), fetched the same way
// a browser would, checked periodically for outages or content changes.
route('GET', /^\/api\/dashboard\/irev-watch$/, 'admin', () => ({
  enabled: IREV_WATCH_ENABLED,
  snapshots: irevWatch.latestSnapshots(),
  alerts: irevWatch.recentAlerts(50),
}));
route('POST', /^\/api\/dashboard\/irev-watch\/check-now$/, 'admin', async () => ({ results: await irevWatch.pollOnce() }));

// Real INEC IReV data — public, no login required, same as the IReV result
// portal itself. See src/irev-data.js for how this is fetched/derived.
const realIrevSyncStatus = new Map(); // electionId -> { state, startedAt, result, error }

route('GET', /^\/api\/real-irev\/election-types$/, null, () => irevData.listElectionTypes());
route('GET', /^\/api\/real-irev\/elections$/, null, async ({ url }) => {
  const typeId = url.searchParams.get('type');
  if (typeId) return irevData.listElections(typeId);
  return irevData.listElectionSummaries();
});
route('GET', /^\/api\/real-irev\/national-coverage$/, null, ({ url }) => {
  const type = url.searchParams.get('type');
  if (!type) throw new HttpError(400, 'type query param required');
  return irevData.nationalCoverage(type);
});
route('GET', /^\/api\/real-irev\/elections\/([a-f0-9]+)\/overview$/, null, ({ match }) => {
  const overview = irevData.electionOverview(match[1]);
  if (!overview) throw new HttpError(404, 'That election has not been synced yet. Ask an admin to sync it first.');
  return overview;
});
// Winner/vote-tally, OCR-extracted off INEC's own scanned result sheets (see
// src/irev-ocr.js). Public like every other real-irev route, but always
// returns the review/coverage counters alongside so a UI can't present a
// partial or unverified tally as a finished official result.
route('GET', /^\/api\/real-irev\/elections\/([a-f0-9]+)\/tally$/, null, ({ match }) => {
  const tally = irevOcr.electionTally(match[1]);
  if (!tally) throw new HttpError(404, 'That election has not been synced yet. Ask an admin to sync it first.');
  return tally;
});
route('GET', /^\/api\/real-irev\/elections\/([a-f0-9]+)\/polling-units$/, null, ({ match, url }) =>
  irevData.listPollingUnits(match[1], {
    lgaName: url.searchParams.get('lga') || undefined,
    q: url.searchParams.get('q') || undefined,
    limit: Math.min(Number(url.searchParams.get('limit')) || 500, 2000),
  }));
route('GET', /^\/api\/real-irev\/polling-units\/(.+)\/history$/, null, ({ match }) => irevData.documentHistory(match[1]));
route('GET', /^\/api\/real-irev\/polling-units\/(.+)\/dossier$/, null, ({ match }) => {
  const dossier = irevData.pollingUnitDossier(match[1]);
  if (!dossier) throw new HttpError(404, 'Polling unit not found');
  return dossier;
});
route('GET', /^\/api\/real-irev\/polling-units\/(.+)\/notes$/, null, ({ match }) => irevData.listReviewerNotes(match[1]));
route('POST', /^\/api\/real-irev\/polling-units\/(.+)\/notes$/, 'admin', ({ match, body }) =>
  irevData.addReviewerNote(match[1], body.author || 'admin', body.note || ''));

// Item #4: a permanent, shareable archive record for one election, resolved
// by either its real IReV id or a stable human-readable slug of its name.
route('GET', /^\/api\/real-irev\/archive\/([^/]+)$/, null, ({ match }) => {
  const archive = irevData.electionArchive(decodeURIComponent(match[1]));
  if (!archive) throw new HttpError(404, 'No archived election matches that id/slug.');
  return archive;
});

// Private rooms (item #5): access-code-gated spaces for a campaign/party to
// keep their own notes alongside the same public IReV facts. No billing is
// wired up here — see src/rooms.js for what "is_paid" does/doesn't do yet.
route('POST', /^\/api\/rooms$/, 'admin', ({ body }) => rooms.createRoom({ name: body.name, isPaid: !!body.isPaid, createdBy: 'admin' }));
route('GET', /^\/api\/rooms$/, 'admin', () => rooms.listRooms());
route('GET', /^\/api\/rooms\/([A-Z0-9]+)$/, null, ({ match }) => {
  const room = rooms.getRoomByCode(match[1]);
  if (!room) throw new HttpError(404, 'Invalid access code');
  return room;
});
route('GET', /^\/api\/rooms\/([A-Z0-9]+)\/notes$/, null, ({ match }) => {
  const room = rooms.getRoomByCode(match[1]);
  if (!room) throw new HttpError(404, 'Invalid access code');
  return rooms.listRoomNotes(room.id);
});
route('POST', /^\/api\/rooms\/([A-Z0-9]+)\/notes$/, null, ({ match, body }) => {
  const room = rooms.getRoomByCode(match[1]);
  if (!room) throw new HttpError(404, 'Invalid access code');
  return rooms.addRoomNote(room.id, { electionId: body.electionId, pollingUnitId: body.pollingUnitId, author: body.author, note: body.note });
});

route('POST', /^\/api\/real-irev\/sync$/, 'admin', ({ body }) => {
  const electionId = String(body.electionId || '').trim();
  if (!/^[a-f0-9]{24}$/i.test(electionId)) throw new HttpError(400, 'electionId must be a real IReV election id');
  const existing = realIrevSyncStatus.get(electionId);
  if (existing && existing.state === 'running') return { status: 'already_running', startedAt: existing.startedAt };
  const maxWards = body.maxWards ? Math.max(1, Math.min(2000, Number(body.maxWards))) : undefined;
  realIrevSyncStatus.set(electionId, { state: 'running', startedAt: new Date().toISOString() });
  irevData.syncElection(electionId, { maxWards })
    .then((result) => { realIrevSyncStatus.set(electionId, { state: 'done', startedAt: realIrevSyncStatus.get(electionId).startedAt, finishedAt: new Date().toISOString(), result }); audit('admin', 'real-irev.sync', result); })
    .catch((err) => { realIrevSyncStatus.set(electionId, { state: 'error', startedAt: realIrevSyncStatus.get(electionId).startedAt, finishedAt: new Date().toISOString(), error: err.message }); });
  return { status: 'started', electionId };
});
route('GET', /^\/api\/real-irev\/sync\/([a-f0-9]+)$/, null, ({ match }) => realIrevSyncStatus.get(match[1]) || { status: 'not_started' });

// OCR-extracts party vote figures off every already-synced result-sheet
// image for one election (see src/irev-ocr.js) so a winner can be computed.
// Admin-gated like sync itself: this is real CPU/time work (one image read
// at a time), not something any anonymous visitor should be able to kick
// off on demand.
const realIrevOcrStatus = new Map(); // electionId -> { state, startedAt, result, error }
route('POST', /^\/api\/real-irev\/ocr$/, 'admin', ({ body }) => {
  const electionId = String(body.electionId || '').trim();
  if (!/^[a-f0-9]{24}$/i.test(electionId)) throw new HttpError(400, 'electionId must be a real IReV election id');
  const existing = realIrevOcrStatus.get(electionId);
  if (existing && existing.state === 'running') return { status: 'already_running', startedAt: existing.startedAt };
  const limit = body.limit ? Math.max(1, Math.min(20000, Number(body.limit))) : undefined;
  realIrevOcrStatus.set(electionId, { state: 'running', startedAt: new Date().toISOString() });
  irevOcr.extractElectionResults(electionId, { limit })
    .then((result) => { realIrevOcrStatus.set(electionId, { state: 'done', startedAt: realIrevOcrStatus.get(electionId).startedAt, finishedAt: new Date().toISOString(), result }); audit('admin', 'real-irev.ocr', result); })
    .catch((err) => { realIrevOcrStatus.set(electionId, { state: 'error', startedAt: realIrevOcrStatus.get(electionId).startedAt, finishedAt: new Date().toISOString(), error: err.message }); });
  return { status: 'started', electionId };
});
route('GET', /^\/api\/real-irev\/ocr\/([a-f0-9]+)$/, null, ({ match }) => realIrevOcrStatus.get(match[1]) || { status: 'not_started' });

// Serves our own permanent copy of an INEC result document if we have one;
// otherwise tries to archive it on the spot (covers polling units synced
// before archiving existed); otherwise falls back to redirecting to INEC's
// original link, which may itself be dead by now.
const ARCHIVE_MIME = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.bin': 'application/octet-stream' };
route('GET', /^\/api\/real-irev\/polling-units\/(.+)\/document$/, null, async ({ match, res }) => {
  const pollingUnitId = decodeURIComponent(match[1]);
  let info = irevData.archivedDocumentInfo(pollingUnitId);
  if (!info) throw new HttpError(404, 'Polling unit not found');
  if (!info.archived_path && info.document_url) {
    await irevData.archiveNow(pollingUnitId, info.document_url);
    info = irevData.archivedDocumentInfo(pollingUnitId);
  }
  if (info.archived_path) {
    const filePath = path.join(ARCHIVE_DIR, info.archived_path);
    if (fs.existsSync(filePath)) {
      const ext = path.extname(info.archived_path).toLowerCase();
      const mime = info.archived_content_type || ARCHIVE_MIME[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
  }
  if (!info.document_url) throw new HttpError(404, 'No document is available for this polling unit.');
  res.writeHead(302, { Location: info.document_url });
  res.end();
});

route('PATCH', /^\/api\/incidents\/(\d+)$/, 'admin', ({ match, body }) => {
  if (!reports.setIncidentStatus(Number(match[1]), String(body.status || ''), 'admin')) throw new HttpError(404, 'Incident not found');
  return { ok: true };
});

route('GET', /^\/api\/export\/(incidents|results|checklists|collation)\.csv$/, 'admin', ({ match, res }) => {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  sendText(res, 200, exportCsv(match[1]), 'text/csv; charset=utf-8', {
    'Content-Disposition': `attachment; filename="watchvote-${match[1]}-${stamp}.csv"`,
  });
});

route('GET', /^\/api\/media\/(\d+)$/, 'admin', ({ match, res }) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(match[1]));
  if (!m) throw new HttpError(404, 'Media not found');
  res.writeHead(200, { 'Content-Type': m.mime, 'Content-Length': m.size, 'X-Content-SHA256': m.sha256, 'Cache-Control': 'private, max-age=3600' });
  fs.createReadStream(path.join(UPLOAD_DIR, m.filename)).pipe(res);
});

// Server-sent events: pushes a notification whenever a new report arrives.
route('GET', /^\/api\/stream$/, 'admin', ({ req, res }) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write('retry: 3000\n\n');
  const onUpdate = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  reports.events.on('update', onUpdate);
  req.on('close', () => { clearInterval(ping); reports.events.off('update', onUpdate); });
});

// ---------- server ----------
async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);

  const r = routes.find((x) => x.method === req.method && x.pattern.test(url.pathname));
  if (!r) return sendJson(res, 404, { error: 'Not found' });

  let session = null;
  if (r.role === 'gateway') {
    if (SMS_SECRET && url.searchParams.get('secret') !== SMS_SECRET) throw new HttpError(401, 'Invalid gateway secret');
  } else if (r.role) {
    session = getSession(req, url);
    if (!session) throw new HttpError(401, 'Please log in');
    if (r.role !== 'any' && session.role !== r.role) throw new HttpError(403, 'Not allowed');
  }
  const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
  const out = await r.handler({ req, res, url, body, session, match: url.pathname.match(r.pattern) });
  if (!res.headersSent) sendJson(res, 200, out);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Internal server error' : err.message });
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`WatchVote NG running at http://localhost:${PORT}`);
    console.log(`  Observer app:  http://localhost:${PORT}/observer.html  (demo: OBS001 / PIN 1234)`);
    console.log(`  Dashboard:     http://localhost:${PORT}/dashboard.html`);
    if (!process.env.ADMIN_PASSWORD) console.warn('  WARNING: using default admin password "admin". Set ADMIN_PASSWORD before real use.');
    if (IREV_WATCH_ENABLED) {
      console.log(`  Public-page watch: ON, checking INEC's public pages every ${Math.round(IREV_WATCH_INTERVAL_MS / 60000)} min`);
      irevWatch.start(IREV_WATCH_INTERVAL_MS);
    } else {
      console.log('  Public-page watch: OFF (set IREV_WATCH_ENABLED=1 to poll INEC\'s public pages for changes)');
    }
  });
}

module.exports = { server };
