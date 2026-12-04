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
        <a class="btn" style="padding:6px 10px;font-size:.85rem" href="#" data-id="${esc(e.id)}">View details</a>
      </div>`).join('')
    : '<p class="muted">No elections synced yet. An admin can trigger a sync from the situation-room dashboard.</p>';

  $('#elections').querySelectorAll('[data-id]').forEach((a) => a.addEventListener('click', (ev) => { ev.preventDefault(); loadOverview(a.dataset.id); }));
}

async function loadOverview(electionId) {
  const overview = await api(`/api/real-irev/elections/${electionId}/overview`).catch((err) => { alert(err.message); return null; });
  if (!overview) return;
  const { election, lgas, duplicateFlags } = overview;

  $('#overview-card').classList.remove('hidden');
  $('#overview-title').textContent = election.full_name || election.id;
  $('#overview-stats').innerHTML = `
    <div class="stat"><div class="v">${fmt(election.pu_uploaded)}/${fmt(election.pu_expected)}</div><div class="l">Polling units uploaded</div></div>
    <div class="stat"><div class="v">${pct(election.pu_uploaded, election.pu_expected)}</div><div class="l">Coverage</div></div>
    <div class="stat ${duplicateFlags.length ? 'alert' : ''}"><div class="v">${duplicateFlags.reduce((n, g) => n + g.polling_units.length, 0)}</div><div class="l">Polling units with a duplicated image</div></div>`;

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
        — <a href="${esc(pu.document_url)}" target="_blank" rel="noopener">view uploaded document ↗</a></li>`).join('')}</ul>
    </div>`).join('');
}

(async function boot() {
  const elections = await api('/api/real-irev/elections').catch(() => []);
  renderElections(elections);
  const params = new URLSearchParams(location.search);
  if (params.get('election')) loadOverview(params.get('election'));
})();
