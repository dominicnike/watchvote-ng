'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n == null ? '-' : Number(n).toLocaleString());
const pct = (a, b) => (!b ? '-' : `${((a / b) * 100).toFixed(1)}%`);

async function api(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function renderElections(elections) {
  $('#elections').innerHTML = elections.length
    ? elections.map((e) => `
      <div class="card">
        <h2 style="font-size:1rem">${esc(e.full_name || e.id)}</h2>
        <p class="muted">${esc(e.state_name || '')}</p>
        <p>${fmt(e.pu_uploaded)}/${fmt(e.pu_expected)} polling units uploaded (${pct(e.pu_uploaded, e.pu_expected)})</p>
        <p class="muted" style="font-size:.8rem">Last synced: ${e.last_synced_at ? new Date(e.last_synced_at).toLocaleString() : '-'}</p>
        <p class="winner-hint" data-winner-for="${esc(e.id)}" style="font-size:.85rem"></p>
        <a class="btn" style="padding:6px 10px;font-size:.85rem" href="#" data-id="${esc(e.id)}">View details</a>
      </div>`).join('')
    : '<p class="muted">No elections synced yet. An admin can trigger a sync from the situation-room dashboard.</p>';

  $('#elections').querySelectorAll('[data-id]').forEach((a) => a.addEventListener('click', (ev) => { ev.preventDefault(); loadOverview(a.dataset.id); }));
  elections.forEach((e) => loadWinnerHint(e.id));
}

// A quick "Leading: PARTY (xx%)" line on each election card, so the winner
// is visible without opening "View details" — fetched lazily per card.
async function loadWinnerHint(electionId) {
  const tally = await api(`/api/real-irev/elections/${electionId}/tally`).catch(() => null);
  const el = document.querySelector(`[data-winner-for="${CSS.escape(electionId)}"]`);
  if (!el) return;
  if (!tally || !tally.winner || tally.puProcessed === 0) { el.textContent = ''; return; }
  el.innerHTML = `🏆 Leading: <strong>${esc(tally.winner.code)}</strong> (${tally.winner.pct}% of ${fmt(tally.totalVotes)} OCR-read votes)`;
}

let currentElectionId = null;

async function loadOverview(electionId) {
  const overview = await api(`/api/real-irev/elections/${electionId}/overview`).catch((err) => { alert(err.message); return null; });
  if (!overview) return;
  currentElectionId = electionId;
  const { election, lgas, duplicateFlags } = overview;

  $('#overview-card').classList.remove('hidden');
  $('#overview-title').textContent = election.full_name || election.id;
  $('#overview-stats').innerHTML = `
    <div class="stat"><div class="v">${fmt(election.pu_uploaded)}/${fmt(election.pu_expected)}</div><div class="l">Polling units uploaded</div></div>
    <div class="stat"><div class="v">${pct(election.pu_uploaded, election.pu_expected)}</div><div class="l">Coverage</div></div>
    <div class="stat ${duplicateFlags.length ? 'alert' : ''}"><div class="v">${duplicateFlags.reduce((n, g) => n + g.polling_units.length, 0)}</div><div class="l">Polling units with a duplicated image</div></div>`;

  $('#archive-link').href = `archive.html?election=${encodeURIComponent(electionId)}`;

  await loadTally(electionId);

  const tbody = $('#lga-table tbody');
  tbody.innerHTML = lgas.map((l) => `<tr>
      <td style="text-align:left">${esc(l.lga_name || '-')}</td>
      <td>${fmt(l.pu_total)}</td>
      <td>${fmt(l.pu_uploaded)}</td>
      <td>${pct(l.pu_uploaded, l.pu_total)}</td>
    </tr>`).join('');

  $('#dup-card').classList.toggle('hidden', duplicateFlags.length === 0);
  $('#dup-list').innerHTML = duplicateFlags.map((g) => `
    <div class="card" style="margin-bottom:10px">
      <p><strong>${g.polling_units.length} polling units share one image:</strong></p>
      <ul>${g.polling_units.map((pu) => `<li>${esc(pu.pu_code || '-')} — ${esc(pu.pu_name || '')} (${esc(pu.ward_name || '')}, ${esc(pu.lga_name || '')})
        — <a href="/api/real-irev/polling-units/${esc(encodeURIComponent(pu.id))}/document" target="_blank" rel="noopener">view uploaded document ↗</a>
        — <a href="#" data-dossier="${esc(pu.id)}">view dossier</a></li>`).join('')}</ul>
    </div>`).join('');

  $('#search-card').classList.remove('hidden');
  $('#pu-table tbody').innerHTML = '';
  wireDossierLinks();
}

async function loadTally(electionId) {
  const tally = await api(`/api/real-irev/elections/${electionId}/tally`).catch(() => null);
  if (!tally || !tally.winner || tally.puProcessed === 0) {
    $('#winner-card').classList.add('hidden');
    $('#winner-missing').classList.remove('hidden');
    return;
  }
  $('#winner-missing').classList.add('hidden');
  $('#winner-card').classList.remove('hidden');
  const { winner, parties, totalVotes, puProcessed, puNeedsReview, puExpected } = tally;
  $('#winner-headline').textContent = `${winner.code} leads with ${fmt(winner.votes)} votes (${winner.pct}%)` +
    (winner.runnerUp ? `, ${fmt(winner.marginVotes)} ahead of ${winner.runnerUp.code}` : '');
  $('#winner-review-note').textContent = ` Based on ${fmt(puProcessed)}/${fmt(puExpected)} polling units read so far` +
    (puNeedsReview ? `, ${fmt(puNeedsReview)} flagged for manual review.` : '.');
  const max = Math.max(0.0001, ...parties.map((p) => p.votes));
  $('#winner-bars').innerHTML = parties.map((p) => `
    <div class="bar-row" style="grid-template-columns:70px 1fr 140px">
      <span>${esc(p.code)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${(p.votes / max) * 100}%"></div></div>
      <strong>${fmt(p.votes)} <span class="muted">(${p.pct}%)</span></strong>
    </div>`).join('');
}

function wireDossierLinks() {
  document.querySelectorAll('[data-dossier]').forEach((a) => a.addEventListener('click', (ev) => { ev.preventDefault(); loadDossier(a.dataset.dossier); }));
}

async function searchPollingUnits(q) {
  if (!currentElectionId) return;
  const units = await api(`/api/real-irev/elections/${currentElectionId}/polling-units?q=${encodeURIComponent(q)}&limit=200`).catch((err) => { alert(err.message); return []; });
  $('#pu-table tbody').innerHTML = units.length
    ? units.map((pu) => `<tr>
        <td style="text-align:left">${esc(pu.pu_code || '-')}</td>
        <td style="text-align:left">${esc(pu.pu_name || '-')}</td>
        <td style="text-align:left">${esc(pu.ward_name || '-')}</td>
        <td style="text-align:left">${esc(pu.lga_name || '-')}</td>
        <td>${pu.document_url ? `<a href="/api/real-irev/polling-units/${esc(encodeURIComponent(pu.id))}/document" target="_blank" rel="noopener">view ↗</a>` : '<span class="muted">not uploaded</span>'}</td>
        <td><a href="#" data-dossier="${esc(pu.id)}">dossier</a></td>
      </tr>`).join('')
    : '<tr><td colspan="6" class="muted">No polling units matched that search.</td></tr>';
  wireDossierLinks();
}

async function loadDossier(pollingUnitId) {
  const dossier = await api(`/api/real-irev/polling-units/${encodeURIComponent(pollingUnitId)}/dossier`).catch((err) => { alert(err.message); return null; });
  if (!dossier) return;
  const { pollingUnit, history, notes } = dossier;
  $('#dossier-card').classList.remove('hidden');
  $('#dossier-title').textContent = `${pollingUnit.pu_code || ''} — ${pollingUnit.pu_name || ''}`;
  $('#dossier-body').innerHTML = `
    <p>${esc(pollingUnit.ward_name || '')}, ${esc(pollingUnit.lga_name || '')}</p>
    <p>${pollingUnit.document_url ? `<a href="/api/real-irev/polling-units/${esc(encodeURIComponent(pollingUnit.id))}/document" target="_blank" rel="noopener">Current uploaded document ↗</a>` : '<span class="muted">No document uploaded yet</span>'}</p>
    <h3 style="margin-top:12px">Document replacement history</h3>
    ${history.length ? `<ul>${history.map((h) => `<li>${new Date(h.captured_at).toLocaleString()} — document was replaced${h.document_url ? ` (previous document: <a href="${esc(h.document_url)}" target="_blank" rel="noopener">view ↗</a>)` : ' (previously had no document)'}</li>`).join('')}</ul>` : '<p class="muted">No replacements recorded — the document has not changed since it was first synced.</p>'}`;
  $('#dossier-notes').innerHTML = notes.length
    ? notes.map((n) => `<div class="card" style="margin-bottom:8px"><p>${esc(n.note)}</p><p class="muted" style="font-size:.8rem">— ${esc(n.author)}, ${new Date(n.created_at).toLocaleString()}</p></div>`).join('')
    : '<p class="muted">No reviewer notes yet.</p>';
  $('#dossier-card').scrollIntoView({ behavior: 'smooth' });
}

$('#pu-search-form').addEventListener('submit', (ev) => { ev.preventDefault(); searchPollingUnits($('#pu-search-q').value.trim()); });

(async function boot() {
  const elections = await api('/api/real-irev/elections').catch(() => []);
  renderElections(elections);
  const params = new URLSearchParams(location.search);
  if (params.get('election')) loadOverview(params.get('election'));
})();
