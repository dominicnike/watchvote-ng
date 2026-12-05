'use strict';

// Ingests INEC's own PUBLIC IReV result data and documents — the exact JSON API
// and polling-unit result-sheet images that https://www.inecelectionresults.ng/
// itself calls in a plain browser, with no login. We never touch any
// non-public/internal/"backend" system: everything here is reachable by anyone
// who opens IReV in a browser and clicks through Election -> State -> LGA ->
// Ward -> Polling unit.
//
// What this gives WatchVote NG that the old synthetic demo geography didn't:
//   - real election ids, real state/LGA/ward/polling-unit names and PU codes
//   - the real result-sheet (EC8A) image INEC itself published for each PU
//   - a SHA-256 hash of that image, so we can flag two different polling units
//     whose "result" is byte-for-byte the same uploaded picture — a concrete,
//     evidence-based signal of document reuse/duplication, with no guesswork
//     about intent and no access beyond what IReV already makes public.
//   - our own permanent archived copy of that image (see archiveDocument
//     below), because INEC's own storage can be deleted or moved later and
//     break the public link -- the evidence should not disappear with it.
// Reading the actual vote figures printed on the sheet (OCR) is a further,
// separate step not implemented here — see README for that roadmap item.

const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, ARCHIVE_DIR } = require('./db');

const API_BASE = 'https://dolphin-app-sleqh.ondigitalocean.app/api/v1';
const USER_AGENT = 'WatchVoteNG-IReVIngest/1.0 (+https://github.com/; public IReV API only, no login)';
const JSON_TIMEOUT_MS = 20000;
const DOC_TIMEOUT_MS = 20000;
const MAX_DOC_BYTES = 8 * 1024 * 1024; // guard against an unexpectedly huge response
const DOC_CONCURRENCY = 4; // be a polite client to INEC's public service

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, timeout: JSON_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) return reject(new Error(`IReV API HTTP ${res.statusCode} for ${url}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (err) { reject(new Error(`IReV API returned invalid JSON for ${url}: ${err.message}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`IReV API timed out for ${url}`)));
    req.on('error', reject);
  });
}

function extFromContentType(contentType, sourceUrl) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('pdf')) return '.pdf';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('png')) return '.png';
  if (ct.includes('gif')) return '.gif';
  // INEC's result-document host often serves a generic content-type (e.g.
  // "binary/octet-stream") even though the file itself is a real JPEG/PNG --
  // fall back to the URL's own extension before giving up, so we don't lose
  // the ability to OCR these documents later.
  const urlExt = String(sourceUrl || '').toLowerCase().split('?')[0].match(/\.(jpe?g|png|gif|pdf)$/);
  if (urlExt) return urlExt[1] === 'jpg' || urlExt[1] === 'jpeg' ? '.jpg' : `.${urlExt[1]}`;
  return '.bin';
}

// Downloads one INEC result document exactly once per polling unit and keeps
// our own permanent copy under ARCHIVE_DIR, alongside the SHA-256 hash we
// already compute for duplicate-document detection. INEC's own storage (an
// S3 bucket, in practice) can be deleted or moved later, breaking the public
// link -- archiving means WatchVote NG's own record of that document survives
// even then.
function archiveDocument(url, pollingUnitId) {
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': USER_AGENT }, timeout: DOC_TIMEOUT_MS }, (res) => {
      if (res.statusCode && res.statusCode >= 400) { res.resume(); return resolve(null); }
      const contentType = String(res.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
      const hash = crypto.createHash('sha256');
      const chunks = [];
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes > MAX_DOC_BYTES) { req.destroy(); return resolve(null); }
        hash.update(c);
        chunks.push(c);
      });
      res.on('end', () => {
        const sha256 = hash.digest('hex');
        const archivedPath = `${pollingUnitId.replace(/[^a-zA-Z0-9_-]/g, '_')}${extFromContentType(contentType, url)}`;
        try {
          fs.writeFileSync(path.join(ARCHIVE_DIR, archivedPath), Buffer.concat(chunks));
          resolve({ sha256, bytes, contentType, archivedPath });
        } catch {
          // Could not write to disk (e.g. out of space) -- still return the
          // hash so duplicate detection keeps working even without a copy.
          resolve({ sha256, bytes, contentType, archivedPath: null });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

const updateArchive = db.prepare(`
  UPDATE real_irev_polling_units
  SET document_hash = COALESCE(document_hash, ?), document_bytes = COALESCE(document_bytes, ?),
      archived_path = ?, archived_content_type = ?, archived_at = ?
  WHERE id = ?
`);

// Opportunistically archives a document the first time it's actually
// requested (covers polling units synced before archiving existed, or any
// document a sync run skipped). Returns null if the source link is already
// dead -- nothing we fetch after that point can recover it.
async function archiveNow(pollingUnitId, url) {
  const result = await archiveDocument(url, pollingUnitId);
  if (!result) return null;
  const now = new Date().toISOString();
  updateArchive.run(result.sha256, result.bytes, result.archivedPath, result.contentType, result.archivedPath ? now : null, pollingUnitId);
  return result;
}

// What a document-serving route needs: where our own archived copy lives (if
// any) and the original INEC URL to fall back to/redirect to otherwise.
function archivedDocumentInfo(pollingUnitId) {
  return db.prepare(`
    SELECT id, archived_path, archived_content_type, document_url FROM real_irev_polling_units WHERE id = ?
  `).get(pollingUnitId) || null;
}

// Small concurrency-limited map so we never hit IReV's public API/CDN with
// unbounded parallel requests.
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function extractWards(json, fallback) {
  const data = json && json.data;
  if (!Array.isArray(data)) return [];
  if (data.length && data[0] && Array.isArray(data[0].wards)) {
    return data.flatMap((lga) => (lga.wards || []).map((w) => ({ ...w, lga_name: lga.name, lga_code: lga.code })));
  }
  return data.map((w) => ({ ...w, lga_name: fallback && fallback.lga_name, lga_code: fallback && fallback.lga_code }));
}

async function listElectionTypes() {
  const json = await getJson(`${API_BASE}/election-types`);
  return json.data || [];
}

async function listElections(electionTypeId) {
  const json = await getJson(`${API_BASE}/elections?election_type=${encodeURIComponent(electionTypeId)}`);
  return json.data || [];
}

async function getElection(electionId) {
  const json = await getJson(`${API_BASE}/elections/${encodeURIComponent(electionId)}`);
  return json.data || null;
}

async function listLgasWithWards(electionId) {
  const json = await getJson(`${API_BASE}/elections/${encodeURIComponent(electionId)}/lga`);
  const data = json.data || [];
  // Each entry here is an election-scoped LGA aggregate (vote totals etc.), not
  // the LGA's own name/code — that only comes embedded on each polling unit's
  // `.lga` field, so we resolve lga_name lazily once we fetch a ward's PUs.
  return data.map((lga) => ({
    lga_ref: lga.lga,
    wards: (lga.wards || []).map((w) => ({ ward_mongo_id: w._id, ward_id: w.ward_id, ward_name: w.name, ward_code: w.code })),
  }));
}

async function listWardPollingUnits(electionId, wardMongoId) {
  const json = await getJson(`${API_BASE}/elections/${encodeURIComponent(electionId)}/pus?ward=${encodeURIComponent(wardMongoId)}`);
  return json.data || [];
}

const upsertElection = db.prepare(`
  INSERT INTO real_irev_elections (id, election_type, full_name, state_name, election_date, pu_expected, pu_uploaded, last_synced_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    election_type = excluded.election_type, full_name = excluded.full_name, state_name = excluded.state_name,
    election_date = excluded.election_date, pu_expected = excluded.pu_expected, pu_uploaded = excluded.pu_uploaded,
    last_synced_at = excluded.last_synced_at
`);

const selectPu = db.prepare('SELECT document_url, document_hash FROM real_irev_polling_units WHERE id = ?');
const upsertPu = db.prepare(`
  INSERT INTO real_irev_polling_units
    (id, election_id, pu_code, pu_name, lga_name, ward_name, state_name, document_url, document_hash, document_bytes,
     archived_path, archived_content_type, archived_at, first_seen_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    pu_code = excluded.pu_code, pu_name = excluded.pu_name, lga_name = excluded.lga_name, ward_name = excluded.ward_name,
    state_name = excluded.state_name, document_url = excluded.document_url, document_hash = excluded.document_hash,
    document_bytes = excluded.document_bytes,
    archived_path = COALESCE(excluded.archived_path, real_irev_polling_units.archived_path),
    archived_content_type = COALESCE(excluded.archived_content_type, real_irev_polling_units.archived_content_type),
    archived_at = COALESCE(excluded.archived_at, real_irev_polling_units.archived_at),
    updated_at = excluded.updated_at
`);
const insertHistory = db.prepare(`
  INSERT INTO real_irev_document_history (polling_unit_id, document_url, document_hash, captured_at) VALUES (?, ?, ?, ?)
`);

// Pulls one real election end-to-end: LGAs -> wards -> polling units -> result
// document, hashing each document so duplicate/reused result sheets can be
// flagged. `onProgress` lets a caller stream status for a long-running sync.
// `maxWards` bounds the walk to the first N wards — useful for a fast
// "quick test" sync of a large state before committing to a full run.
async function syncElection(electionId, { hashDocuments = true, onProgress, maxWards } = {}) {
  const now = new Date().toISOString();
  const [election, lgaList] = await Promise.all([getElection(electionId), listLgasWithWards(electionId)]);
  const state_name = (election && election.state && election.state.name) || null;
  const full_name = (election && election.full_name) || null;
  // INEC's election object has two different "type" fields: a plain integer
  // `election_type_id` (e.g. 2) and a nested `election_type` object whose
  // `_id` is the Mongo ObjectId used everywhere else (including the
  // `/election-types` list the national-patterns page's dropdown is built
  // from). We must store that ObjectId, not the bare integer, or category
  // filtering on the national-patterns page silently matches nothing.
  const election_type = (election && election.election_type && election.election_type._id) || null;
  const election_date = (election && election.election_date) || null;
  let puExpected = 0;
  let puUploaded = 0;
  let puChanged = 0;
  let duplicatesSeen = 0;
  let wardsVisited = 0;

  // Insert the election row up front (polling units have a foreign key to
  // it) and update its counts once the full walk is done.
  upsertElection.run(electionId, election_type, full_name, state_name, election_date, 0, 0, now);

  outer:
  for (const lga of lgaList) {
    for (const ward of lga.wards) {
      if (maxWards && wardsVisited >= maxWards) break outer;
      wardsVisited += 1;
      let pus;
      try {
        pus = await listWardPollingUnits(electionId, ward.ward_mongo_id);
      } catch (err) {
        onProgress && onProgress({ stage: 'ward_failed', ward: ward.ward_name, error: err.message });
        continue;
      }

      // The top-level `pu.lga` is just an id reference; the expanded LGA
      // name/code only lives on `pu.polling_unit.lga`, so pull it from there.
      const firstWithLga = pus.find((pu) => pu.polling_unit && pu.polling_unit.lga && pu.polling_unit.lga.name);
      const lgaName = firstWithLga ? firstWithLga.polling_unit.lga.name : null;

      const hashed = hashDocuments
        ? await mapLimited(pus, DOC_CONCURRENCY, async (pu) => {
            const url = pu.document && pu.document.url;
            if (!url) return null;
            return archiveDocument(url, `${electionId}:${pu._id}`);
          })
        : pus.map(() => null);

      pus.forEach((pu, i) => {
        const puCode = pu.pu_code || (pu.polling_unit && pu.polling_unit.pu_code);
        const puName = pu.name || (pu.polling_unit && pu.polling_unit.name);
        const docUrl = pu.document && pu.document.url ? pu.document.url : null;
        const docHash = hashed[i] ? hashed[i].sha256 : null;
        const docBytes = hashed[i] ? hashed[i].bytes : null;
        const archivedPath = hashed[i] ? hashed[i].archivedPath : null;
        const archivedContentType = hashed[i] ? hashed[i].contentType : null;
        const archivedAt = archivedPath ? now : null;
        const id = `${electionId}:${pu._id}`;

        puExpected += 1;
        if (docUrl) puUploaded += 1;

        const prior = selectPu.get(id);
        if (prior && (prior.document_url !== docUrl || (docHash && prior.document_hash !== docHash))) {
          insertHistory.run(id, prior.document_url || null, prior.document_hash || null, now);
          puChanged += 1;
        }
        upsertPu.run(id, electionId, puCode || null, puName || null, lgaName, ward.ward_name || null,
          state_name, docUrl, docHash, docBytes, archivedPath, archivedContentType, archivedAt, now, now);
      });

      onProgress && onProgress({ stage: 'ward_done', lga: lgaName, ward: ward.ward_name, pus: pus.length });
    }
  }

  upsertElection.run(electionId, election_type, full_name, state_name, election_date, puExpected, puUploaded, now);
  const dup = duplicateFlags(electionId);
  duplicatesSeen = dup.reduce((n, g) => n + g.polling_units.length, 0);
  return { electionId, puExpected, puUploaded, puChanged, duplicateDocuments: duplicatesSeen };
}

// Every group of >=2 polling units in the same election whose uploaded result
// image hashes to the exact same bytes — i.e. the same picture was published
// as the "result" for more than one polling unit. This is derived solely from
// hashing INEC's own publicly posted images; it flags document reuse, it does
// not itself prove who caused it or why.
function duplicateFlags(electionId) {
  const rows = db.prepare(`
    SELECT document_hash, pu_code, pu_name, lga_name, ward_name, document_url
    FROM real_irev_polling_units
    WHERE election_id = ? AND document_hash IS NOT NULL
  `).all(electionId);
  const byHash = new Map();
  for (const r of rows) {
    if (!byHash.has(r.document_hash)) byHash.set(r.document_hash, []);
    byHash.get(r.document_hash).push(r);
  }
  return Array.from(byHash.entries())
    .filter(([, group]) => group.length > 1)
    .map(([document_hash, group]) => ({ document_hash, polling_units: group }));
}

function listElectionSummaries() {
  return db.prepare('SELECT * FROM real_irev_elections ORDER BY last_synced_at DESC').all();
}

// Rolls up every synced election of one category (e.g. "Presidential
// election") across all 36 states + FCT so patterns can be compared
// state-by-state — same idea as Mundx's statewide/national archive view.
// Coverage facts (PUs expected/uploaded, duplicate-image flags) always come
// from the real sync; the per-state "leading party" figure is OCR-derived
// (see src/irev-ocr.js) and only appears once an admin has run extraction
// for that state, so it's always paired with how many PUs it's based on.
function nationalCoverage(electionType) {
  const irevOcr = require('./irev-ocr'); // lazy to avoid a load-order cycle
  const rows = db.prepare('SELECT * FROM real_irev_elections WHERE election_type = ? ORDER BY state_name').all(electionType);
  const states = rows.map((e) => {
    const dupes = duplicateFlags(e.id);
    const coveragePct = e.pu_expected > 0 ? (e.pu_uploaded / e.pu_expected) * 100 : 0;
    const tally = irevOcr.electionTally(e.id);
    return {
      id: e.id,
      state_name: e.state_name,
      full_name: e.full_name,
      election_date: e.election_date,
      pu_expected: e.pu_expected,
      pu_uploaded: e.pu_uploaded,
      coverage_pct: Math.round(coveragePct * 10) / 10,
      duplicate_groups: dupes.length,
      duplicate_pus: dupes.reduce((n, g) => n + g.polling_units.length, 0),
      last_synced_at: e.last_synced_at,
      leading_party: tally && tally.winner ? tally.winner.code : null,
      leading_party_pct: tally && tally.winner ? tally.winner.pct : null,
      results_pu_processed: tally ? tally.puProcessed : 0,
    };
  }).sort((a, b) => b.coverage_pct - a.coverage_pct);
  const totals = states.reduce((acc, s) => {
    acc.pu_expected += s.pu_expected;
    acc.pu_uploaded += s.pu_uploaded;
    acc.duplicate_groups += s.duplicate_groups;
    acc.duplicate_pus += s.duplicate_pus;
    return acc;
  }, { pu_expected: 0, pu_uploaded: 0, duplicate_groups: 0, duplicate_pus: 0 });
  totals.coverage_pct = totals.pu_expected > 0 ? Math.round((totals.pu_uploaded / totals.pu_expected) * 1000) / 10 : 0;
  totals.states_synced = states.length;
  return { election_type: electionType, states, totals };
}

function electionOverview(electionId) {
  const election = db.prepare('SELECT * FROM real_irev_elections WHERE id = ?').get(electionId);
  if (!election) return null;
  const byLga = db.prepare(`
    SELECT lga_name, COUNT(*) AS pu_total, SUM(document_url IS NOT NULL) AS pu_uploaded
    FROM real_irev_polling_units WHERE election_id = ? GROUP BY lga_name ORDER BY lga_name
  `).all(electionId);
  return { election, lgas: byLga, duplicateFlags: duplicateFlags(electionId) };
}

function listPollingUnits(electionId, { lgaName, q, limit = 500 } = {}) {
  if (q && q.trim()) {
    const like = `%${q.trim()}%`;
    return db.prepare(`
      SELECT * FROM real_irev_polling_units
      WHERE election_id = ? AND (pu_code LIKE ? OR pu_name LIKE ? OR ward_name LIKE ? OR lga_name LIKE ?)
      ORDER BY lga_name, ward_name, pu_code LIMIT ?
    `).all(electionId, like, like, like, like, limit);
  }
  if (lgaName) {
    return db.prepare(`
      SELECT * FROM real_irev_polling_units WHERE election_id = ? AND lga_name = ? ORDER BY ward_name, pu_code LIMIT ?
    `).all(electionId, lgaName, limit);
  }
  return db.prepare('SELECT * FROM real_irev_polling_units WHERE election_id = ? ORDER BY lga_name, ward_name, pu_code LIMIT ?').all(electionId, limit);
}

function documentHistory(pollingUnitId) {
  return db.prepare('SELECT * FROM real_irev_document_history WHERE polling_unit_id = ? ORDER BY id DESC').all(pollingUnitId);
}

const insertNote = db.prepare(`
  INSERT INTO real_irev_reviewer_notes (polling_unit_id, author, note, created_at) VALUES (?, ?, ?, ?)
`);
function addReviewerNote(pollingUnitId, author, note) {
  const trimmed = String(note || '').trim();
  if (!trimmed) throw new Error('note text is required');
  const now = new Date().toISOString();
  insertNote.run(pollingUnitId, String(author || 'admin').trim() || 'admin', trimmed, now);
  return listReviewerNotes(pollingUnitId);
}
function listReviewerNotes(pollingUnitId) {
  return db.prepare('SELECT * FROM real_irev_reviewer_notes WHERE polling_unit_id = ? ORDER BY id DESC').all(pollingUnitId);
}

// A single, tribunal-usable bundle for one polling unit: the current record,
// every prior document version (replacement history), and reviewer notes.
function pollingUnitDossier(pollingUnitId) {
  const pollingUnit = db.prepare('SELECT * FROM real_irev_polling_units WHERE id = ?').get(pollingUnitId);
  if (!pollingUnit) return null;
  return { pollingUnit, history: documentHistory(pollingUnitId), notes: listReviewerNotes(pollingUnitId) };
}

// Deterministic, URL-safe slug for a permanent archive page, e.g.
// "Governorship election - 2026-06-20 - EKITI" -> "governorship-election-2026-06-20-ekiti".
function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Resolves either a real IReV election id or its slug (item #4: permanent
// post-election archive pages get a stable, human-readable URL).
function findElectionBySlugOrId(slugOrId) {
  if (/^[a-f0-9]{24}$/i.test(slugOrId)) {
    const byId = db.prepare('SELECT * FROM real_irev_elections WHERE id = ?').get(slugOrId);
    if (byId) return byId;
  }
  const all = db.prepare('SELECT * FROM real_irev_elections').all();
  return all.find((e) => slugify(e.full_name) === slugOrId) || null;
}

// A permanent archive record for one election: overview stats, full LGA
// breakdown, duplicate flags, and the complete polling-unit list (capped) so
// the page stands on its own as a lasting public record, like Mundx's
// per-election archive pages.
function electionArchive(slugOrId) {
  const election = findElectionBySlugOrId(slugOrId);
  if (!election) return null;
  const overview = electionOverview(election.id);
  return { ...overview, slug: slugify(election.full_name), pollingUnits: listPollingUnits(election.id, { limit: 5000 }) };
}

module.exports = {
  API_BASE, listElectionTypes, listElections, listLgasWithWards, listWardPollingUnits,
  syncElection, duplicateFlags, listElectionSummaries, electionOverview, listPollingUnits, documentHistory,
  addReviewerNote, listReviewerNotes, pollingUnitDossier, slugify, findElectionBySlugOrId, electionArchive,
  archiveNow, archivedDocumentInfo, nationalCoverage,
};
