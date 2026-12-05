'use strict';

// Reads the actual vote figures off INEC's own scanned result-sheet (EC8A)
// image for each polling unit, since INEC's public IReV API never publishes
// parsed vote figures — only the photo of the sheet itself (see irev-data.js
// header comment). This is the one feature that lets WatchVote NG show a
// "winner" at all, but it comes with a real accuracy cost: OCR-ing a
// handwritten/photographed form can misread digits, merge columns, or miss a
// party row entirely. Every extracted row is therefore kept alongside a
// confidence score and a needs_review flag, and every UI that shows a
// winner must say plainly that the figure is OCR-derived, not official.
const fs = require('node:fs');
const path = require('node:path');
const { db, ARCHIVE_DIR, DATA_DIR } = require('./db');

// tesseract.js downloads its WASM core + English language data from a CDN
// the first time it runs and otherwise caches it in the process's current
// working directory by default. Pointing that cache at DATA_DIR instead
// keeps it out of the app's source/working directory and makes it survive
// process restarts (it's only ever downloaded once per DATA_DIR).
const OCR_CACHE_DIR = path.join(DATA_DIR, 'ocr-cache');

// Parties actually contesting recent Nigerian elections, by the acronym
// INEC itself prints on a result sheet (EC8A) party column. Restricting
// matches to this known set (rather than "any capitalised word") keeps OCR
// noise (stray letters, headings) from being misread as a party.
const PARTY_CODES = [
  'APC', 'PDP', 'LP', 'NNPP', 'APGA', 'ADC', 'SDP', 'ADP', 'YPP', 'ZLP',
  'AAC', 'APM', 'PRP', 'NRM', 'BP', 'APP', 'AA', 'A',
];
// Longest-first so e.g. "APGA" matches before the shorter "A"/"AA".
const PARTY_PATTERN = new RegExp(`\\b(${[...PARTY_CODES].sort((a, b) => b.length - a.length).join('|')})\\b`, 'g');
const NUMBER_NEAR_PARTY = /\b(\d{1,3}(?:[,\s]\d{3})*|\d+)\b/;
const MIN_CONFIDENCE = 55; // tesseract's own 0-100 mean-confidence score
const MAX_VOTES_PER_PU = 2000; // sanity bound: a single PU realistically never records more votes than this

// INEC's document host sometimes serves a generic content-type (e.g.
// "binary/octet-stream") for what is actually a real JPEG/PNG, which left
// some already-archived files saved with a ".bin" extension. Rather than
// skip those as unreadable, sniff the first few bytes against known image
// magic numbers so they can still be OCR'd.
function isImageFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8);
    fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
    if (buf.slice(0, 3).toString('ascii') === 'GIF') return true; // GIF
    return false;
  } catch {
    return false;
  }
}

function cleanNumber(raw) {
  const n = Number(String(raw).replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

// Looks for each known party acronym and the first plausible vote count
// printed within a short distance after it on the same line. Returns the
// parties found plus a human-readable reason to flag for manual review
// whenever the read looks shaky, rather than silently guessing.
function parsePartyVotes(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const votes = {};
  const reasons = [];
  for (const line of lines) {
    PARTY_PATTERN.lastIndex = 0;
    let m;
    while ((m = PARTY_PATTERN.exec(line))) {
      const code = m[1];
      const rest = line.slice(m.index + code.length, m.index + code.length + 20);
      const numMatch = rest.match(NUMBER_NEAR_PARTY);
      if (!numMatch) continue;
      const n = cleanNumber(numMatch[1]);
      if (n == null || n > MAX_VOTES_PER_PU) continue;
      if (Object.prototype.hasOwnProperty.call(votes, code) && votes[code] !== n) {
        reasons.push(`conflicting reads for ${code} (${votes[code]} vs ${n})`);
        continue; // keep the first read, don't silently overwrite
      }
      votes[code] = n;
    }
  }
  const partyCount = Object.keys(votes).length;
  if (partyCount < 2) reasons.push(`only ${partyCount} party/vote pair(s) recognised`);
  return { votes, reasons };
}

let workerPromise = null;
async function getWorker() {
  if (!workerPromise) {
    // Lazily require so the rest of the app still works if tesseract.js
    // isn't installed/available (e.g. a minimal environment) — OCR routes
    // just fail clearly instead of crashing the whole server at boot.
    const { createWorker } = require('tesseract.js');
    fs.mkdirSync(OCR_CACHE_DIR, { recursive: true });
    workerPromise = createWorker('eng', 1, { cachePath: OCR_CACHE_DIR });
  }
  return workerPromise;
}

async function releaseWorker() {
  if (!workerPromise) return;
  const worker = await workerPromise;
  workerPromise = null;
  await worker.terminate().catch(() => {});
}

async function ocrImageFile(filePath) {
  const worker = await getWorker();
  const { data } = await worker.recognize(filePath);
  return { text: data.text || '', confidence: typeof data.confidence === 'number' ? data.confidence : 0 };
}

const upsertResult = db.prepare(`
  INSERT INTO real_irev_pu_results (polling_unit_id, election_id, party_votes, total_votes, ocr_confidence, needs_review, review_reason, extracted_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(polling_unit_id) DO UPDATE SET
    party_votes = excluded.party_votes, total_votes = excluded.total_votes, ocr_confidence = excluded.ocr_confidence,
    needs_review = excluded.needs_review, review_reason = excluded.review_reason, extracted_at = excluded.extracted_at
`);

// Runs OCR over every polling unit in one election that has an archived
// document image we can read locally, one at a time (OCR is CPU-heavy and
// this app typically runs on a small instance — sequential keeps memory
// bounded rather than fast). `onProgress` lets a caller stream status for
// what can be a very long-running job on a big state.
async function extractElectionResults(electionId, { onProgress, onlyMissing = true, limit } = {}) {
  const rows = db.prepare(`
    SELECT id, archived_path, archived_content_type FROM real_irev_polling_units
    WHERE election_id = ? AND archived_path IS NOT NULL
    ORDER BY id
  `).all(electionId);
  const already = onlyMissing
    ? new Set(db.prepare('SELECT polling_unit_id FROM real_irev_pu_results WHERE election_id = ?').all(electionId).map((r) => r.polling_unit_id))
    : new Set();
  const todo = rows.filter((r) => !already.has(r.id)).slice(0, limit || rows.length);

  let processed = 0;
  let needsReview = 0;
  let failed = 0;
  const now = () => new Date().toISOString();
  try {
    for (const row of todo) {
      const ext = path.extname(row.archived_path || '').toLowerCase();
      const filePath = path.join(ARCHIVE_DIR, row.archived_path);
      if (ext === '.pdf') { failed += 1; continue; } // can't OCR a PDF this way
      if (!fs.existsSync(filePath)) { failed += 1; continue; }
      if (!['.jpg', '.jpeg', '.png', '.gif'].includes(ext) && !isImageFile(filePath)) { failed += 1; continue; }
      try {
        const { text, confidence } = await ocrImageFile(filePath);
        const { votes, reasons } = parsePartyVotes(text);
        const totalVotes = Object.values(votes).reduce((a, b) => a + b, 0);
        const flagged = confidence < MIN_CONFIDENCE || reasons.length > 0;
        if (confidence < MIN_CONFIDENCE) reasons.push(`low OCR confidence (${Math.round(confidence)}/100)`);
        upsertResult.run(row.id, electionId, JSON.stringify(votes), totalVotes, confidence, flagged ? 1 : 0, reasons.join('; ') || null, now());
        processed += 1;
        if (flagged) needsReview += 1;
      } catch (err) {
        failed += 1;
        onProgress && onProgress({ stage: 'pu_failed', pollingUnitId: row.id, error: err.message });
        continue;
      }
      onProgress && onProgress({ stage: 'pu_done', processed, total: todo.length });
    }
  } finally {
    await releaseWorker();
  }
  return { electionId, puProcessed: processed, puNeedsReview: needsReview, puFailed: failed, puTotalCandidates: rows.length };
}

// Aggregates every stored per-polling-unit read into a single party tally
// and declares a winner — purely by summing what OCR extracted, so this
// is only ever as good as that extraction. Always carries the review/
// coverage counters alongside so a UI can show how much of the tally is
// still unverified or not yet processed at all.
function electionTally(electionId) {
  const election = db.prepare('SELECT * FROM real_irev_elections WHERE id = ?').get(electionId);
  if (!election) return null;
  const results = db.prepare('SELECT * FROM real_irev_pu_results WHERE election_id = ?').all(electionId);
  const totals = {};
  let needsReview = 0;
  for (const r of results) {
    if (r.needs_review) needsReview += 1;
    let votes;
    try { votes = JSON.parse(r.party_votes); } catch { votes = {}; }
    for (const [code, n] of Object.entries(votes)) totals[code] = (totals[code] || 0) + n;
  }
  const parties = Object.entries(totals)
    .map(([code, votes]) => ({ code, votes }))
    .sort((a, b) => b.votes - a.votes);
  const totalVotes = parties.reduce((n, p) => n + p.votes, 0);
  const winner = parties.length
    ? { ...parties[0], pct: totalVotes ? Math.round((parties[0].votes / totalVotes) * 1000) / 10 : 0,
        marginVotes: parties.length > 1 ? parties[0].votes - parties[1].votes : parties[0].votes,
        runnerUp: parties[1] || null }
    : null;
  return {
    electionId,
    parties: parties.map((p) => ({ ...p, pct: totalVotes ? Math.round((p.votes / totalVotes) * 1000) / 10 : 0 })),
    totalVotes,
    winner,
    puProcessed: results.length,
    puNeedsReview: needsReview,
    puExpected: election.pu_expected || 0,
    puUploaded: election.pu_uploaded || 0,
  };
}

module.exports = { parsePartyVotes, extractElectionResults, electionTally, PARTY_CODES };
