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

(async function boot() {
  const params = new URLSearchParams(location.search);
  const slugOrId = params.get('election');
  if (!slugOrId) {
    $('#archive-card').innerHTML = '<p>No election specified. Open this page from the <a href="real-results.html">live results page</a> via its "permanent archive" link.</p>';
    return;
  }

  const archive = await api(`/api/real-irev/archive/${encodeURIComponent(slugOrId)}`).catch((err) => { $('#archive-card').innerHTML = `<p class="muted">${esc(err.message)}</p>`; return null; });
  if (!archive) return;

  const { election, lgas, duplicateFlags, slug, pollingUnits } = archive;
  document.title = `WatchVote NG archive — ${election.full_name || election.id}`;
  $('#page-title').textContent = `📜 ${election.full_name || election.id}`;

  const archiveUrl = `${location.origin}${location.pathname}?election=${encodeURIComponent(slug)}`;
  const totalDup = duplicateFlags.reduce((n, g) => n + g.polling_units.length, 0);

  $('#archive-card').outerHTML = `
    <div class="card">
      <p class="muted">Permanent archive link (bookmark or share this — it never changes):</p>
      <p><a id="permalink" href="${esc(archiveUrl)}">${esc(archiveUrl)}</a></p>
      <p class="muted" style="font-size:.8rem">Archived on ${new Date().toLocaleString()} · Data sourced live from INEC's public IReV portal · Last synced ${election.last_synced_at ? new Date(election.last_synced_at).toLocaleString() : '-'}</p>
    </div>
    <div class="card">
      <div class="stats">
        <div class="stat"><div class="v">${fmt(election.pu_uploaded)}/${fmt(election.pu_expected)}</div><div class="l">Polling units uploaded</div></div>
        <div class="stat"><div class="v">${pct(election.pu_uploaded, election.pu_expected)}</div><div class="l">Coverage</div></div>
        <div class="stat ${totalDup ? 'alert' : ''}"><div class="v">${fmt(totalDup)}</div><div class="l">Polling units with a duplicated image</div></div>
      </div>
    </div>
    <div class="card">
      <h2>Coverage by LGA</h2>
      <div class="table-wrap"><table><thead><tr><th>LGA</th><th>Polling units</th><th>Uploaded</th><th>Coverage</th></tr></thead>
        <tbody>${lgas.map((l) => `<tr><td style="text-align:left">${esc(l.lga_name || '-')}</td><td>${fmt(l.pu_total)}</td><td>${fmt(l.pu_uploaded)}</td><td>${pct(l.pu_uploaded, l.pu_total)}</td></tr>`).join('')}</tbody>
      </table></div>
    </div>
    ${duplicateFlags.length ? `
    <div class="card">
      <h2>⚠️ Duplicate result images</h2>
      <div>${duplicateFlags.map((g) => `
        <div class="card" style="margin-bottom:10px">
          <p><strong>${g.polling_units.length} polling units share one image:</strong></p>
          <ul>${g.polling_units.map((pu) => `<li>${esc(pu.pu_code || '-')} — ${esc(pu.pu_name || '')} (${esc(pu.ward_name || '')}, ${esc(pu.lga_name || '')})
            — <a href="${esc(pu.document_url)}" target="_blank" rel="noopener">view document ↗</a></li>`).join('')}</ul>
        </div>`).join('')}</div>
    </div>` : ''}
    <div class="card">
      <h2>Complete polling-unit list (${fmt(pollingUnits.length)})</h2>
      <div class="table-wrap" style="max-height:500px;overflow:auto">
        <table><thead><tr><th>PU code</th><th>Polling unit</th><th>Ward</th><th>LGA</th><th>Document</th></tr></thead>
          <tbody>${pollingUnits.map((pu) => `<tr>
            <td style="text-align:left">${esc(pu.pu_code || '-')}</td>
            <td style="text-align:left">${esc(pu.pu_name || '-')}</td>
            <td style="text-align:left">${esc(pu.ward_name || '-')}</td>
            <td style="text-align:left">${esc(pu.lga_name || '-')}</td>
            <td>${pu.document_url ? `<a href="${esc(pu.document_url)}" target="_blank" rel="noopener">view ↗</a>` : '<span class="muted">not uploaded</span>'}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>
    </div>`;
})();
