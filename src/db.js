'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { NAMES, buildPollingUnits } = require('./seed-data');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
// Our own permanent copy of INEC's real IReV result documents, downloaded the
// first time each one is seen. INEC's own storage (e.g. an S3 bucket) can be
// deleted or moved at any time, breaking the public link -- this is our
// durable archive so evidence doesn't disappear when that happens.
const ARCHIVE_DIR = path.join(DATA_DIR, 'irev-archive');
fs.mkdirSync(ARCHIVE_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'watchvote.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS polling_units (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  lga TEXT NOT NULL,
  ward TEXT NOT NULL,
  lat REAL,
  lng REAL,
  registered_voters INTEGER
);
CREATE TABLE IF NOT EXISTS observers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  phone TEXT UNIQUE,
  pu_code TEXT REFERENCES polling_units(code)
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  observer_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS checklists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT UNIQUE,
  observer_id INTEGER REFERENCES observers(id),
  pu_code TEXT NOT NULL REFERENCES polling_units(code),
  phase TEXT NOT NULL,
  answers TEXT NOT NULL,
  lat REAL, lng REAL, accuracy REAL,
  captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  channel TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT UNIQUE,
  observer_id INTEGER REFERENCES observers(id),
  pu_code TEXT NOT NULL REFERENCES polling_units(code),
  type TEXT NOT NULL,
  severity INTEGER NOT NULL,
  description TEXT,
  lat REAL, lng REAL, accuracy REAL,
  captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unverified',
  flags TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT UNIQUE,
  observer_id INTEGER REFERENCES observers(id),
  pu_code TEXT NOT NULL REFERENCES polling_units(code),
  registered INTEGER,
  accredited INTEGER NOT NULL,
  rejected INTEGER NOT NULL DEFAULT 0,
  total_valid INTEGER NOT NULL,
  votes TEXT NOT NULL,
  lat REAL, lng REAL, accuracy REAL,
  captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  channel TEXT NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  original_name TEXT,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  client_sha256 TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sms_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  from_phone TEXT,
  text TEXT,
  ok INTEGER NOT NULL,
  reply TEXT,
  received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT,
  at TEXT NOT NULL
);
-- Snapshots of INEC's own PUBLIC result pages (e.g. IReV), fetched like any visitor's
-- browser would, so changes over time (new uploads, edits, outages) can be flagged.
CREATE TABLE IF NOT EXISTS irev_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_label TEXT NOT NULL,
  url TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  http_status INTEGER,
  content_hash TEXT,
  byte_length INTEGER,
  excerpt TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS irev_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_label TEXT NOT NULL,
  url TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
-- Real data ingested from INEC's own public IReV result portal/API — the same
-- election/state/LGA/ward/polling-unit result documents a browser sees there,
-- with no login. See src/irev-data.js.
CREATE TABLE IF NOT EXISTS real_irev_elections (
  id TEXT PRIMARY KEY,
  election_type TEXT,
  full_name TEXT,
  state_name TEXT,
  election_date TEXT,
  pu_expected INTEGER,
  pu_uploaded INTEGER,
  last_synced_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS real_irev_polling_units (
  id TEXT PRIMARY KEY,
  election_id TEXT NOT NULL REFERENCES real_irev_elections(id),
  pu_code TEXT,
  pu_name TEXT,
  lga_name TEXT,
  ward_name TEXT,
  state_name TEXT,
  document_url TEXT,
  document_hash TEXT,
  document_bytes INTEGER,
  archived_path TEXT,
  archived_content_type TEXT,
  archived_at TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS real_irev_document_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  polling_unit_id TEXT NOT NULL REFERENCES real_irev_polling_units(id),
  document_url TEXT,
  document_hash TEXT,
  captured_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_real_irev_pu_election ON real_irev_polling_units(election_id);
CREATE INDEX IF NOT EXISTS idx_real_irev_pu_hash ON real_irev_polling_units(election_id, document_hash);
CREATE INDEX IF NOT EXISTS idx_real_irev_history_pu ON real_irev_document_history(polling_unit_id);
-- Reviewer notes on a real polling unit's document trail (item #3): a human,
-- tribunal-usable annotation trail layered on top of the hash/history facts.
CREATE TABLE IF NOT EXISTS real_irev_reviewer_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  polling_unit_id TEXT NOT NULL REFERENCES real_irev_polling_units(id),
  author TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_real_irev_notes_pu ON real_irev_reviewer_notes(polling_unit_id);
-- Best-effort, OCR-extracted vote figures read off INEC's own scanned result
-- sheet (EC8A) image for one polling unit. INEC's public API never publishes
-- parsed vote figures -- only the photo of the sheet -- so this is the only
-- way to compute a "winner". It is explicitly experimental: OCR of a
-- handwritten/photographed form can misread digits, so every row carries a
-- confidence score and a needs_review flag rather than being presented as
-- an official result. See src/irev-ocr.js.
CREATE TABLE IF NOT EXISTS real_irev_pu_results (
  polling_unit_id TEXT PRIMARY KEY REFERENCES real_irev_polling_units(id),
  election_id TEXT NOT NULL REFERENCES real_irev_elections(id),
  party_votes TEXT NOT NULL,
  total_votes INTEGER NOT NULL DEFAULT 0,
  ocr_confidence REAL,
  needs_review INTEGER NOT NULL DEFAULT 0,
  review_reason TEXT,
  extracted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_real_irev_pu_results_election ON real_irev_pu_results(election_id);
-- Private "rooms" (item #5): an access-code-gated space a campaign/party can
-- use to keep their own running commentary on the same public IReV facts.
-- No payment processing lives here yet -- is_paid just marks intent so a
-- payment gateway (e.g. Paystack/Flutterwave) can be wired on top later.
CREATE TABLE IF NOT EXISTS private_rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  access_code TEXT UNIQUE NOT NULL,
  is_paid INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS private_room_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES private_rooms(id),
  election_id TEXT,
  polling_unit_id TEXT,
  author TEXT,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_private_room_notes_room ON private_room_notes(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_irev_snapshots_url ON irev_snapshots(url, fetched_at);
CREATE INDEX IF NOT EXISTS idx_checklists_pu ON checklists(pu_code);
CREATE INDEX IF NOT EXISTS idx_incidents_pu ON incidents(pu_code);
CREATE INDEX IF NOT EXISTS idx_results_pu ON results(pu_code);
CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner_type, owner_id);
`);

// Older deployments created real_irev_polling_units before document
// archiving existed; add the missing columns in place rather than losing
// already-synced data by recreating the table.
function ensureColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
ensureColumn('real_irev_polling_units', 'archived_path', 'TEXT');
ensureColumn('real_irev_polling_units', 'archived_content_type', 'TEXT');
ensureColumn('real_irev_polling_units', 'archived_at', 'TEXT');

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPin(pin, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(String(pin), salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function audit(actor, action, details) {
  db.prepare('INSERT INTO audit_log (actor, action, details, at) VALUES (?, ?, ?, ?)')
    .run(actor, action, details ? JSON.stringify(details) : null, new Date().toISOString());
}

function seedBase() {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM polling_units').get();
  if (n > 0) return false;
  const units = buildPollingUnits();
  const insertPu = db.prepare(
    'INSERT INTO polling_units (code, name, state, lga, ward, lat, lng, registered_voters) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertObs = db.prepare('INSERT INTO observers (code, name, pin_hash, phone, pu_code) VALUES (?, ?, ?, ?, ?)');
  const demoPinHash = hashPin('1234');
  db.exec('BEGIN');
  try {
    units.forEach((u, i) => {
      insertPu.run(u.code, u.name, u.state, u.lga, u.ward, u.lat, u.lng, u.registered_voters);
      const num = String(i + 1).padStart(3, '0');
      insertObs.run(`OBS${num}`, NAMES[i % NAMES.length], demoPinHash, `+2348000000${num}`, u.code);
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return true;
}

seedBase();

module.exports = { db, DATA_DIR, UPLOAD_DIR, ARCHIVE_DIR, hashPin, verifyPin, audit };
