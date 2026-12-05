'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n == null ? '-' : Number(n).toLocaleString());

async function api(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function renderTotals(totals) {
  $('#totals').innerHTML = `
    <div class="stat"><div class="v">${totals.states_synced}</div><div class="l">States synced</div></div>
    <div class="stat"><div class="v">${fmt(totals.pu_uploaded)}/${fmt(totals.pu_expected)}</div><div class="l">Polling units uploaded</div></div>
    <div class="stat"><div class="v">${totals.coverage_pct}%</div><div class="l">National coverage</div></div>
    <div class="stat ${totals.duplicate_groups ? 'alert' : ''}"><div class="v">${fmt(totals.duplicate_groups)}</div><div class="l">Duplicate-image groups</div></div>
  `;
}

function renderStates(states) {
  $('#states-card').classList.remove('hidden');
  $('#states-list').innerHTML = states.length
    ? states.map((s) => `
      <div class="bar-row" style="grid-template-columns:160px 1fr 190px">
        <div>${esc(s.state_name || 'Unknown')}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, s.coverage_pct)}%"></div></div>
        <div style="font-size:.85rem">
          ${s.coverage_pct}% · ${fmt(s.pu_uploaded)}/${fmt(s.pu_expected)} PUs
          ${s.duplicate_groups ? ` · <span style="color:var(--red)">⚠ ${s.duplicate_groups} dup. groups</span>` : ''}
          ${s.leading_party ? ` · 🏆 ${esc(s.leading_party)} leads (${s.leading_party_pct}%, ${fmt(s.results_pu_processed)} PUs OCR-read)` : ''}
          <br>
          <a href="real-results.html?election=${encodeURIComponent(s.id)}" target="_blank">results ↗</a>
          · <a href="archive.html?election=${encodeURIComponent(s.id)}" target="_blank">archive ↗</a>
        </div>
      </div>`).join('')
    : '<p class="muted">No states synced yet for this category. An admin can sync one from the situation-room dashboard.</p>';
}

async function loadCoverage(type) {
  if (!type) { $('#states-card').classList.add('hidden'); $('#totals').innerHTML = ''; return; }
  const data = await api(`/api/real-irev/national-coverage?type=${encodeURIComponent(type)}`).catch((err) => { alert(err.message); return null; });
  if (!data) return;
  renderTotals(data.totals);
  renderStates(data.states);
}

async function start() {
  const types = await api('/api/real-irev/election-types').catch(() => []);
  $('#type-select').insertAdjacentHTML('beforeend', types.map((t) => `<option value="${esc(t._id)}">${esc(t.name)}</option>`).join(''));
  const params = new URLSearchParams(location.search);
  const preselect = params.get('type');
  if (preselect) { $('#type-select').value = preselect; loadCoverage(preselect); }
  $('#type-select').addEventListener('change', () => loadCoverage($('#type-select').value));
}

start();
