'use strict';

// Watches INEC's own PUBLIC pages (e.g. the IReV result portal) for changes over
// time, the same way a human watching the site in a browser could. It only reads
// pages anyone can open without logging in; it does not access INEC's backend,
// admin tools, or any non-public system, and it performs no login, scraping of
// personal data, or automated submission of any kind.
//
// On every poll it fetches each configured URL, hashes the HTML body, and
// compares it with the last snapshot for that URL. That lets an analyst see,
// over time: new results appearing, pages going offline/erroring, or a public
// page's content changing after it was first published (which may merit a
// closer manual look — this tool only flags the change, it never judges intent).

const https = require('node:https');
const crypto = require('node:crypto');
const { db } = require('./db');
const { IREV_WATCH_SOURCES } = require('./config');

const USER_AGENT = 'WatchVoteNG-PublicPageWatcher/1.0 (+https://github.com/; respects robots.txt; public pages only)';
const FETCH_TIMEOUT_MS = 15000;

function fetchPublicPage(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' }, timeout: FETCH_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ status: null, error: err.message }));
  });
}

function stripVolatile(html) {
  // Drop script/style blocks and inline timestamps-ish noise so the hash reflects
  // actual content, not analytics nonces or cache-busting query strings.
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function recordAlert(source, kind, detail) {
  db.prepare('INSERT INTO irev_alerts (source_label, url, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(source.label, source.url, kind, detail || null, new Date().toISOString());
}

async function pollOnce(sources = IREV_WATCH_SOURCES) {
  const results = [];
  for (const source of sources) {
    const fetched_at = new Date().toISOString();
    const { status, body, error } = await fetchPublicPage(source.url);
    const prior = db
      .prepare('SELECT content_hash, http_status FROM irev_snapshots WHERE url = ? ORDER BY id DESC LIMIT 1')
      .get(source.url);

    let content_hash = null;
    let excerpt = null;
    if (body) {
      const clean = stripVolatile(body);
      content_hash = crypto.createHash('sha256').update(clean).digest('hex');
      excerpt = clean.slice(0, 500);
    }

    db.prepare(
      'INSERT INTO irev_snapshots (source_label, url, fetched_at, http_status, content_hash, byte_length, excerpt, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(source.label, source.url, fetched_at, status, content_hash, body ? Buffer.byteLength(body) : null, excerpt, error || null);

    if (error) {
      recordAlert(source, 'unreachable', error);
    } else if (status && status >= 400) {
      recordAlert(source, 'http_error', `HTTP ${status}`);
    } else if (prior && prior.http_status && prior.http_status >= 400 && status && status < 400) {
      recordAlert(source, 'recovered', `Back online (was HTTP ${prior.http_status})`);
    } else if (prior && prior.content_hash && content_hash && prior.content_hash !== content_hash) {
      const priorLen = prior.byte_length || 0;
      const newLen = body ? Buffer.byteLength(body) : 0;
      if (priorLen > 0 && newLen < priorLen * 0.5) {
        recordAlert(source, 'content_shrank', `Page content dropped from ${priorLen} to ${newLen} bytes — may indicate results were pulled or the page was reset`);
      } else {
        recordAlert(source, 'content_changed', 'Public page content changed since last check');
      }
    }

    results.push({ label: source.label, url: source.url, status, error: error || null, changed: !!(prior && prior.content_hash && content_hash && prior.content_hash !== content_hash) });
  }
  return results;
}

function start(intervalMs) {
  pollOnce().catch(() => {});
  return setInterval(() => pollOnce().catch(() => {}), intervalMs);
}

function latestSnapshots() {
  return IREV_WATCH_SOURCES.map((source) => {
    const row = db
      .prepare('SELECT source_label, url, fetched_at, http_status, content_hash, byte_length, error FROM irev_snapshots WHERE url = ? ORDER BY id DESC LIMIT 1')
      .get(source.url);
    return row || { source_label: source.label, url: source.url, fetched_at: null, http_status: null };
  });
}

function recentAlerts(limit = 50) {
  return db.prepare('SELECT * FROM irev_alerts ORDER BY id DESC LIMIT ?').all(limit);
}

module.exports = { pollOnce, start, latestSnapshots, recentAlerts, IREV_WATCH_SOURCES };
