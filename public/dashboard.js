'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n == null ? '-' : Number(n).toLocaleString());
const pct = (x) => (x == null ? '-' : `${(x * 100).toFixed(1)}%`);
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

let token = localStorage.getItem('wv_admin');
let config;
let map;
let markers;
let stream;
let didFit = false;

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { showLogin(); throw new Error('Please log in'); }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function stateFilter() { return $('#state-filter').value; }

// ---------- renderers ----------
function renderStats(s) {
  const stat = (v, l, alert) => `<div class="stat ${alert ? 'alert' : ''}"><div class="v">${v}</div><div class="l">${l}</div></div>`;
  $('#stats').innerHTML = [
    stat(`${fmt(s.pusReporting)}/${fmt(s.pollingUnits)}`, 'Polling units reporting'),
    stat(`${fmt(s.observersActive)}/${fmt(s.observers)}`, 'Observers active'),
    stat(fmt(s.pusOpened), 'PUs opened'),
    stat(fmt(s.pusClosed), 'PUs closed'),
    stat(fmt(s.pusWithResults), 'PUs with results'),
    stat(fmt(s.incidents), 'Incidents'),
    stat(fmt(s.incidentsUnverified), 'Awaiting verification', s.incidentsUnverified > 0),
    stat(fmt(s.incidentsHigh), 'Open high-severity', s.incidentsHigh > 0),
    stat(fmt(s.resultsFlagged), 'Flagged results', s.resultsFlagged > 0),
    stat(fmt(s.smsReceived), 'SMS / USSD messages'),
  ].join('');

  const max = Math.max(1, ...s.incidentsByType.map((t) => t.n));
  $('#by-type').innerHTML = s.incidentsByType.length
    ? s.incidentsByType.map((t) => `<div class="bar-row" style="grid-template-columns:200px 1fr 40px">
        <span>${esc(config.incidentTypes[t.type] || t.type)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${(t.n / max) * 100}%;background:var(--amber)"></div></div>
        <strong>${t.n}</strong></div>`).join('')
    : '<p class="muted">No incidents yet.</p>';
  $('#by-channel').innerHTML = s.reportsByChannel.map((c) => `<span class="badge">${esc(c.channel)}: ${c.n}</span>`).join(' ') || '<p class="muted">No reports yet.</p>';
}

function puColor(pu) {
  if (pu.open_severity === 3) return '#c62828';
  if (pu.open_severity === 2) return '#e69500';
  if (pu.result_count > 0) return '#008751';
  if (['opening', 'voting', 'closing', 'collation'].includes(pu.last_phase)) return '#1565c0';
  if (pu.last_phase === 'arrival') return '#7fb3e6';
  return '#9aa5a0';
}

function renderMap(units) {
  if (!window.L) {
    $('#map').innerHTML = '<p class="muted" style="padding:12px">Map library could not load (no internet?).</p>';
    return;
  }
  if (!map) {
    map = L.map('map').setView([9.08, 8.68], 6);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap' }).addTo(map);
    markers = L.layerGroup().addTo(map);
  }
  markers.clearLayers();
  const shown = units.filter((u) => !stateFilter() || u.state === stateFilter());
  for (const u of shown) {
    if (u.lat == null) continue;
    const m = L.circleMarker([u.lat, u.lng], { radius: 7, color: '#fff', weight: 1.5, fillColor: puColor(u), fillOpacity: 0.95 });
    m.bindPopup(`<strong>${esc(u.name)}</strong><br>${esc(u.code)} · ${esc(u.lga)}, ${esc(u.state)}<br>
      Registered: ${fmt(u.registered_voters)}<br>Observer: ${esc(u.observer || '-')}<br>
      Stages reported: ${esc(u.phases.join(', ') || 'none')}<br>Results: ${u.result_count} · Incidents: ${u.incident_count}`);
    markers.addLayer(m);
  }
  const pts = shown.filter((u) => u.lat != null).map((u) => [u.lat, u.lng]);
  if (pts.length && (!didFit || stateFilter() !== renderMap.lastState)) {
    map.fitBounds(pts, { padding: [20, 20], maxZoom: 11 });
    didFit = true;
  }
  renderMap.lastState = stateFilter();
}

function mediaHtml(media) {
  return media.map((m) => {
    const src = `/api/media/${m.id}?token=${token}`;
    const title = `SHA-256: ${m.sha256}`;
    return m.mime.startsWith('image/')
      ? `<a href="${src}" target="_blank" title="${title}"><img src="${src}" alt="evidence"></a>`
      : `<a class="badge" href="${src}" target="_blank" title="${title}">${esc(m.mime.split('/')[0])} file</a>`;
  }).join('');
}

const ACTIONS = { verified: 'Verify', escalated: 'Escalate', resolved: 'Resolve', dismissed: 'Dismiss' };

function renderFeed(incidents) {
  $('#feed').innerHTML = incidents.length ? incidents.map((i) => `
    <div class="incident">
      <div class="head">
        <strong>${esc(config.incidentTypes[i.type] || i.type)}</strong>
        <span><span class="badge sev${i.severity}">${esc(config.severity[i.severity])}</span> <span class="badge ${esc(i.status)}">${esc(i.status)}</span></span>
      </div>
      <div class="muted">${esc(i.pu_name)} (${esc(i.pu_code)}) · ${esc(i.lga)}, ${esc(i.state)} · ${time(i.captured_at)} · ${esc(i.channel)} · ${esc(i.observer_code || '')}</div>
      ${i.description ? `<div>${esc(i.description)}</div>` : ''}
      ${i.flags.length ? `<div>${i.flags.map((f) => `<span class="badge flag">${esc(f)}</span>`).join(' ')}</div>` : ''}
      ${i.media.length ? `<div class="media-thumbs">${mediaHtml(i.media)}</div>` : ''}
      <div class="actions">
        ${Object.entries(ACTIONS).filter(([s]) => s !== i.status)
          .map(([s, label]) => `<button class="small secondary" data-inc="${i.id}" data-status="${s}">${label}</button>`).join('')}
      </div>
    </div>`).join('') : '<p class="muted">No incidents match.</p>';
  document.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    await api(`/api/incidents/${b.dataset.inc}`, { method: 'PATCH', body: JSON.stringify({ status: b.dataset.status }) });
    refresh();
  }));
}

function renderCollation(rows) {
  const level = $('#level').value;
  const keyCols = { state: ['state'], lga: ['state', 'lga'], ward: ['state', 'lga', 'ward'], pu: ['state', 'lga', 'ward', 'pu_code'] }[level];
  const parties = config.parties.filter((p) => rows.some((r) => r.votes[p] > 0));
  const head = `<tr>${keyCols.map((k) => `<th>${k.toUpperCase().replace('PU_CODE', 'PU')}</th>`).join('')}
    <th>PUs</th><th>Turnout</th><th>Valid</th><th>Rejected</th>${parties.map((p) => `<th>${p}</th>`).join('')}<th>Leading</th><th>Flags</th></tr>`;
  const body = rows.map((r) => {
    const top = r.leading;
    return `<tr>${keyCols.map((k) => `<td>${esc(r[k])}</td>`).join('')}
      <td>${r.pus_reported}/${r.pus_total}</td><td>${pct(r.turnout)}</td><td>${fmt(r.total_valid)}</td><td>${fmt(r.rejected)}</td>
      ${parties.map((p) => `<td${p === top ? ' style="font-weight:700;color:var(--green-dark)"' : ''}>${fmt(r.votes[p])}</td>`).join('')}
      <td>${esc(top || '-')}</td>
      <td>${r.flagged ? `<span class="badge flag">${r.flagged} flagged</span>` : ''} ${r.conflicts ? `<span class="badge flag">${r.conflicts} conflicting</span>` : ''}</td></tr>`;
  }).join('');
  $('#collation').innerHTML = `<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function renderPvt(p) {
  if (!p.parties.length) {
    $('#pvt').innerHTML = `<p class="muted">Need results from at least 2 polling units (have ${p.n}).</p>`;
    return;
  }
  const max = Math.max(...p.parties.map((x) => x.upper));
  const bar = (x) => `<div class="bar-row">
      <strong>${esc(x.party)}</strong>
      <div class="bar-track">
        <div class="bar-fill" style="width:${(x.estimate / max) * 100}%"></div>
        <div class="bar-ci" style="left:${(x.lower / max) * 100}%;width:${((x.upper - x.lower) / max) * 100}%"></div>
      </div>
      <span>${pct(x.estimate)} ± ${(x.moe * 100).toFixed(1)}</span></div>`;
  $('#pvt').innerHTML = `<p class="muted">Based on ${p.n} of ${p.totalPus} polling units. Turnout: <strong>${pct(p.turnout.estimate)}</strong> ± ${(p.turnout.moe * 100).toFixed(1)}</p>
    ${p.parties.map(bar).join('')}`;
}

function renderFlagged(results) {
  const rows = results.filter((r) => !stateFilter() || r.state === stateFilter());
  $('#flagged').innerHTML = rows.length ? `<table><thead><tr><th>PU</th><th>State</th><th>Time</th><th>Acc.</th><th>Valid</th><th>Issues</th><th>EC8A</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.pu_code)}</td><td>${esc(r.state)}</td><td>${time(r.captured_at)}</td><td>${fmt(r.accredited)}</td><td>${fmt(r.total_valid)}</td>
      <td style="text-align:left;white-space:normal">${r.flags.map((f) => `<span class="badge flag">${esc(f)}</span>`).join(' ')}</td>
      <td class="media-thumbs">${mediaHtml(r.media) || '-'}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No flagged results.</p>';
}

function renderChecklists(rows) {
  const filtered = rows.filter((r) => !stateFilter() || r.state === stateFilter()).slice(0, 100);
  const phaseLabel = Object.fromEntries(config.phases.map((p) => [p.id, p.label]));
  $('#checklists').innerHTML = `<table><thead><tr><th>PU</th><th>Stage</th><th>Time</th><th>Channel</th><th>Answers</th></tr></thead><tbody>
    ${filtered.map((c) => `<tr><td>${esc(c.pu_code)}</td><td>${esc(phaseLabel[c.phase] || c.phase)}</td><td>${time(c.captured_at)}</td><td>${esc(c.channel)}</td>
      <td style="text-align:left;white-space:normal">${Object.entries(c.answers).map(([k, v]) => `${esc(k.replace(/_/g, ' '))}: <strong${v === 'no' ? ' style="color:var(--red)"' : ''}>${esc(v)}</strong>`).join(' · ')}</td></tr>`).join('')}
    </tbody></table>`;
}

function renderSms(rows) {
  $('#sms').innerHTML = rows.length ? `<table><thead><tr><th>Time</th><th>Channel</th><th>From</th><th>Message</th><th>Reply</th></tr></thead><tbody>
    ${rows.map((m) => `<tr><td>${time(m.received_at)}</td><td>${esc(m.channel)}</td><td>${esc(m.from_phone)}</td>
      <td style="text-align:left;white-space:normal"><code>${esc(m.text)}</code></td>
      <td style="text-align:left;white-space:normal">${m.ok ? '✅' : '❌'} ${esc(m.reply)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No messages yet.</p>';
}

let lastAudit = [];
const AUDIT_LABELS = {
  flagged_rate: { title: 'Share of results flagged as anomalous, by state', unit: 'rate', count: 'flagged' },
  incidents_high: { title: 'High-severity incidents, by state', unit: 'count', count: 'incidents_high' },
  non_reporting_rate: { title: 'Polling units not yet reporting, by state', unit: 'rate', count: 'pus_not_reporting' },
  conflicts: { title: 'Conflicting observer submissions, by state', unit: 'count', count: 'conflicts' },
};
function renderAudit(rows) {
  const metric = $('#audit-metric').value;
  const meta = AUDIT_LABELS[metric];
  const sorted = [...rows].filter((r) => r.state).sort((a, b) => b[metric] - a[metric]);
  const max = Math.max(0.0001, ...sorted.map((r) => r[metric]));
  const value = (r) => (meta.unit === 'rate' ? pct(r[metric]) : fmt(r[metric]));
  $('#audit').innerHTML = `<h3 style="margin:4px 0 10px">${meta.title}</h3>` + (sorted.length
    ? sorted.map((r) => `<div class="bar-row" style="grid-template-columns:140px 1fr 110px">
        <span>${esc(r.state)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${(r[metric] / max) * 100}%;background:var(--red)"></div></div>
        <strong>${value(r)} <span class="muted">(${fmt(r[meta.count])}/${fmt(r.results || r.pus_total)})</span></strong>
      </div>`).join('')
    : '<p class="muted">No data yet.</p>');
}

function renderIrevWatch({ enabled, snapshots, alerts }) {
  const status = enabled
    ? '<p style="color:#2e7d32">Watching ON</p>'
    : '<p class="muted">Watching OFF — set <code>IREV_WATCH_ENABLED=1</code> on the server to start polling INEC\'s public pages.</p>';
  const snapRows = (snapshots || []).map((s) => `<tr>
      <td style="text-align:left">${esc(s.source_label)}</td>
      <td>${s.fetched_at ? time(s.fetched_at) : '—'}</td>
      <td>${s.http_status ?? (s.error ? '⚠️ ' + esc(s.error) : '—')}</td>
    </tr>`).join('');
  const alertRows = (alerts || []).length
    ? alerts.map((a) => `<tr><td>${time(a.created_at)}</td><td style="text-align:left">${esc(a.source_label)}</td><td>${esc(a.kind)}</td><td style="text-align:left;white-space:normal">${esc(a.detail || '')}</td></tr>`).join('')
    : '<tr><td colspan="4" class="muted">No alerts yet.</td></tr>';
  $('#irev-watch').innerHTML = `${status}
    <table><thead><tr><th>Public page</th><th>Last checked</th><th>Status</th></tr></thead><tbody>${snapRows}</tbody></table>
    <h3 style="margin-top:14px">Alerts</h3>
    <table><thead><tr><th>Time</th><th>Page</th><th>Kind</th><th>Detail</th></tr></thead><tbody>${alertRows}</tbody></table>`;
}

function renderRealIrevSyncStatus(s) {
  if (!s || s.status === 'not_started') { $('#irev-sync-status').textContent = ''; return; }
  if (s.status === 'started' || s.state === 'running') { $('#irev-sync-status').textContent = 'Syncing… this can take a while for a whole state (downloading & hashing every result image).'; return; }
  if (s.state === 'done') { $('#irev-sync-status').innerHTML = `Done: ${fmt(s.result.puUploaded)}/${fmt(s.result.puExpected)} polling units uploaded, ${fmt(s.result.puChanged)} changed since last sync, <strong>${fmt(s.result.duplicateDocuments)} polling units share a duplicated result image</strong>.`; return; }
  if (s.state === 'error') { $('#irev-sync-status').textContent = `Sync failed: ${s.error}`; }
}

async function loadRealIrevTypes() {
  const types = await api('/api/real-irev/election-types').catch(() => []);
  $('#irev-type').insertAdjacentHTML('beforeend', types.map((t) => `<option value="${esc(t._id)}">${esc(t.name)}</option>`).join(''));
}

$('#irev-type').addEventListener('change', async () => {
  const sel = $('#irev-election');
  sel.innerHTML = '<option value="">Election…</option>';
  if (!$('#irev-type').value) return;
  const elections = await api(`/api/real-irev/elections?type=${encodeURIComponent($('#irev-type').value)}`).catch(() => []);
  sel.insertAdjacentHTML('beforeend', elections.map((e) => `<option value="${esc(e._id)}">${esc(e.full_name)}</option>`).join(''));
});

$('#irev-sync').addEventListener('click', async () => {
  const electionId = $('#irev-election').value;
  if (!electionId) return;
  const maxWardsRaw = $('#irev-maxwards').value;
  const body = { electionId };
  if (maxWardsRaw) body.maxWards = Number(maxWardsRaw);
  const status = await api('/api/real-irev/sync', { method: 'POST', body: JSON.stringify(body) }).catch((err) => { $('#irev-sync-status').textContent = err.message; return null; });
  if (!status) return;
  renderRealIrevSyncStatus(status);
  const poll = setInterval(async () => {
    const s = await api(`/api/real-irev/sync/${electionId}`).catch(() => null);
    if (!s) return;
    renderRealIrevSyncStatus(s);
    if (s.state === 'done' || s.state === 'error') clearInterval(poll);
    if (s.state === 'done') loadPastElections();
  }, 5000);
});

function renderRealIrevOcrStatus(s) {
  if (!s || s.status === 'not_started') { $('#irev-ocr-status').textContent = ''; return; }
  if (s.status === 'started' || s.state === 'running') { $('#irev-ocr-status').textContent = 'Extracting votes… reads one result-sheet image at a time, can take a long while for a whole state.'; return; }
  if (s.state === 'done') { $('#irev-ocr-status').innerHTML = `Done: ${fmt(s.result.puProcessed)} polling units read (${fmt(s.result.puFailed)} could not be read), <strong>${fmt(s.result.puNeedsReview)} flagged for manual review</strong> (low OCR confidence or an unclear sheet). <a href="real-results.html" target="_blank">Open public results view ↗</a>`; return; }
  if (s.state === 'error') { $('#irev-ocr-status').textContent = `Extraction failed: ${s.error}`; }
}

$('#irev-ocr').addEventListener('click', async () => {
  const electionId = $('#irev-election').value;
  if (!electionId) { $('#irev-ocr-status').textContent = 'Pick an election above first.'; return; }
  const status = await api('/api/real-irev/ocr', { method: 'POST', body: JSON.stringify({ electionId }) }).catch((err) => { $('#irev-ocr-status').textContent = err.message; return null; });
  if (!status) return;
  renderRealIrevOcrStatus(status);
  const poll = setInterval(async () => {
    const s = await api(`/api/real-irev/ocr/${electionId}`).catch(() => null);
    if (!s) return;
    renderRealIrevOcrStatus(s);
    if (s.state === 'done' || s.state === 'error') clearInterval(poll);
  }, 8000);
});

// ---------- private rooms ----------
let pastElections = [];
let electionTypeNameById = new Map(); // _id or election_type_id -> human name

function categoryNameFor(e) {
  if (!e.election_type) return 'Uncategorised';
  return electionTypeNameById.get(e.election_type) || e.election_type;
}

function renderPastElections() {
  const stateSel = $('#past-elections-state').value;
  const typeSel = $('#past-elections-type').value;
  const yearSel = $('#past-elections-year').value;
  const filtered = pastElections.filter((e) => {
    if (stateSel && e.state_name !== stateSel) return false;
    if (typeSel && e.election_type !== typeSel) return false;
    if (yearSel) {
      const year = e.election_date ? String(new Date(e.election_date).getFullYear()) : 'Unknown year';
      if (year !== yearSel) return false;
    }
    return true;
  });
  if (!filtered.length) { $('#past-elections-list').innerHTML = '<p class="muted">No elections match those filters yet — use "Real INEC IReV data" below to sync one.</p>'; return; }

  // Group by state, then by year (from election_date), newest year first.
  const byState = new Map();
  filtered.forEach((e) => {
    const year = e.election_date ? new Date(e.election_date).getFullYear() : 'Unknown year';
    if (!byState.has(e.state_name)) byState.set(e.state_name, new Map());
    const byYear = byState.get(e.state_name);
    if (!byYear.has(year)) byYear.set(year, []);
    byYear.get(year).push(e);
  });

  const states = [...byState.keys()].sort((a, b) => String(a).localeCompare(String(b)));
  $('#past-elections-list').innerHTML = states.map((state) => {
    const byYear = byState.get(state);
    const years = [...byYear.keys()].sort((a, b) => String(b).localeCompare(String(a)));
    const yearBlocks = years.map((year) => `
      <div style="margin:6px 0 10px 12px">
        <div style="font-weight:600;font-size:.85rem">${esc(year)}</div>
        <ul style="margin:4px 0 0">
          ${byYear.get(year).map((e) => `<li>${esc(e.full_name || e.id)} <span class="badge">${esc(categoryNameFor(e))}</span>
            — <a href="real-results.html?election=${encodeURIComponent(e.id)}" target="_blank">results ↗</a>
            — <a href="archive.html?election=${encodeURIComponent(e.id)}" target="_blank">permanent archive ↗</a></li>`).join('')}
        </ul>
      </div>`).join('');
    return `<div><strong>${esc(state || 'Unknown state')}</strong>${yearBlocks}</div>`;
  }).join('');
}

async function loadPastElections() {
  pastElections = await api('/api/real-irev/elections').catch(() => []);
  if (!electionTypeNameById.size) {
    const types = await api('/api/real-irev/election-types').catch(() => []);
    types.forEach((t) => {
      if (t._id) electionTypeNameById.set(t._id, t.name);
      if (t.election_type_id) electionTypeNameById.set(t.election_type_id, t.name);
    });
  }
  if (!$('#past-elections-state').dataset.filled) {
    const states = [...new Set(pastElections.map((e) => e.state_name).filter(Boolean))].sort();
    $('#past-elections-state').insertAdjacentHTML('beforeend', states.map((s) => `<option>${esc(s)}</option>`).join(''));
    $('#past-elections-state').dataset.filled = '1';
  }
  if (!$('#past-elections-type').dataset.filled) {
    const typeIds = [...new Set(pastElections.map((e) => e.election_type).filter(Boolean))];
    const options = typeIds
      .map((id) => ({ id, name: electionTypeNameById.get(id) || id }))
      .sort((a, b) => a.name.localeCompare(b.name));
    $('#past-elections-type').insertAdjacentHTML('beforeend', options.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join(''));
    $('#past-elections-type').dataset.filled = '1';
  }
  if (!$('#past-elections-year').dataset.filled) {
    const years = [...new Set(pastElections.map((e) => e.election_date ? new Date(e.election_date).getFullYear() : 'Unknown year'))]
      .sort((a, b) => String(b).localeCompare(String(a)));
    $('#past-elections-year').insertAdjacentHTML('beforeend', years.map((y) => `<option value="${esc(y)}">${esc(y)}</option>`).join(''));
    $('#past-elections-year').dataset.filled = '1';
  }
  renderPastElections();
}
$('#past-elections-state').addEventListener('change', renderPastElections);
$('#past-elections-type').addEventListener('change', renderPastElections);
$('#past-elections-year').addEventListener('change', renderPastElections);

async function loadRooms() {
  const rooms = await api('/api/rooms').catch(() => []);
  $('#rooms-list').innerHTML = rooms.length
    ? `<table><thead><tr><th>Name</th><th>Access code</th><th>Paid</th><th>Created</th><th></th></tr></thead><tbody>
        ${rooms.map((r) => `<tr>
          <td style="text-align:left">${esc(r.name)}</td>
          <td><code>${esc(r.access_code)}</code></td>
          <td>${r.is_paid ? 'Yes' : '-'}</td>
          <td>${new Date(r.created_at).toLocaleString()}</td>
          <td><a class="btn" style="padding:4px 8px;font-size:.8rem" href="room.html?code=${encodeURIComponent(r.access_code)}" target="_blank">Open ↗</a></td>
        </tr>`).join('')}
      </tbody></table>`
    : '<p class="muted">No rooms yet.</p>';
}

$('#room-create').addEventListener('click', async () => {
  const name = $('#room-name').value.trim();
  if (!name) return;
  const isPaid = $('#room-paid').checked;
  await api('/api/rooms', { method: 'POST', body: JSON.stringify({ name, isPaid }) }).catch((err) => { alert(err.message); return null; });
  $('#room-name').value = '';
  $('#room-paid').checked = false;
  await loadRooms();
});

// ---------- data loading ----------
let refreshing = false;
let pending = false;
async function refresh() {
  if (refreshing) { pending = true; return; }
  refreshing = true;
  try {
    const st = encodeURIComponent(stateFilter());
    const incQuery = new URLSearchParams({ status: $('#inc-status').value, severity: $('#inc-sev').value, state: stateFilter() });
    const [summary, units, incidents, collation, pvt, flagged, checklists, smsLog, irevWatch, audit] = await Promise.all([
      api('/api/dashboard/summary'),
      api('/api/dashboard/polling-units'),
      api(`/api/dashboard/incidents?${incQuery}`),
      api(`/api/dashboard/collation?level=${$('#level').value}&state=${st}`),
      api(`/api/dashboard/pvt?state=${st}`),
      api('/api/dashboard/results?flagged=1'),
      api('/api/dashboard/checklists'),
      api('/api/dashboard/sms'),
      api('/api/dashboard/irev-watch'),
      api('/api/dashboard/audit'),
    ]);
    renderStats(summary);
    renderMap(units);
    renderFeed(incidents);
    renderCollation(collation);
    renderPvt(pvt);
    renderFlagged(flagged);
    renderChecklists(checklists);
    renderSms(smsLog);
    renderIrevWatch(irevWatch);
    lastAudit = audit;
    renderAudit(lastAudit);
    $('#updated').textContent = `updated ${new Date().toLocaleTimeString()}`;
    if (!$('#state-filter').dataset.filled) {
      const states = [...new Set(units.map((u) => u.state))].sort();
      $('#state-filter').insertAdjacentHTML('beforeend', states.map((s) => `<option>${esc(s)}</option>`).join(''));
      $('#state-filter').dataset.filled = '1';
    }
  } catch (err) {
    console.error(err);
  } finally {
    refreshing = false;
    if (pending) { pending = false; refresh(); }
  }
}

function connectStream() {
  if (stream) stream.close();
  stream = new EventSource(`/api/stream?token=${token}`);
  let timer;
  stream.onmessage = () => { clearTimeout(timer); timer = setTimeout(refresh, 800); };
  stream.onopen = () => { $('#live').textContent = '● Live'; $('#live').classList.remove('offline'); };
  stream.onerror = () => { $('#live').textContent = '○ Reconnecting…'; $('#live').classList.add('offline'); };
}

function setExportLinks() {
  document.querySelectorAll('[data-export]').forEach((a) => { a.href = `/api/export/${a.dataset.export}.csv?token=${token}`; });
}

function showLogin() {
  $('#login').classList.remove('hidden');
  if (stream) stream.close();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#password').value }) });
  const data = await res.json();
  if (!res.ok) { $('#login-msg').innerHTML = `<div class="msg err">${esc(data.error)}</div>`; return; }
  token = data.token;
  localStorage.setItem('wv_admin', token);
  $('#login').classList.add('hidden');
  start();
});

$('#logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
  localStorage.removeItem('wv_admin');
  token = null;
  showLogin();
});

['#state-filter', '#level', '#inc-status', '#inc-sev'].forEach((s) => $(s).addEventListener('change', refresh));
$('#audit-metric').addEventListener('change', () => renderAudit(lastAudit));

async function start() {
  setExportLinks();
  connectStream();
  loadRealIrevTypes();
  loadPastElections();
  loadRooms();
  await refresh();
}

(async function boot() {
  config = await (await fetch('/api/config')).json();
  $('#inc-status').insertAdjacentHTML('beforeend', config.incidentStatuses.map((s) => `<option value="${s}">${s}</option>`).join(''));
  if (!token) return showLogin();
  start();
  setInterval(refresh, 60000);
})();
