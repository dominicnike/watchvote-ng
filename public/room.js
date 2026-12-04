'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let currentCode = null;

async function loadNotes() {
  const notes = await api(`/api/rooms/${encodeURIComponent(currentCode)}/notes`).catch((err) => { alert(err.message); return []; });
  $('#notes-list').innerHTML = notes.length
    ? notes.map((n) => `<div class="card" style="margin-bottom:8px">
        <p>${esc(n.note)}</p>
        <p class="muted" style="font-size:.8rem">— ${esc(n.author)}, ${new Date(n.created_at).toLocaleString()}
          ${n.election_id ? ` · election ${esc(n.election_id)}` : ''}${n.polling_unit_id ? ` · PU ${esc(n.polling_unit_id)}` : ''}</p>
      </div>`).join('')
    : '<p class="muted">No notes yet — be the first to post one.</p>';
}

async function enterRoom(code) {
  const room = await api(`/api/rooms/${encodeURIComponent(code)}`).catch((err) => { alert(err.message); return null; });
  if (!room) return;
  currentCode = room.access_code;
  $('#join-card').classList.add('hidden');
  $('#room-card').classList.remove('hidden');
  $('#room-name').textContent = room.name;
  $('#room-meta').textContent = `Access code ${room.access_code}${room.is_paid ? ' · paid room' : ''} · created ${new Date(room.created_at).toLocaleString()}`;
  history.replaceState(null, '', `room.html?code=${encodeURIComponent(room.access_code)}`);
  await loadNotes();
}

$('#join-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const code = $('#access-code').value.trim().toUpperCase();
  if (code) enterRoom(code);
});

$('#note-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const note = $('#note-text').value.trim();
  if (!note) return;
  await api(`/api/rooms/${encodeURIComponent(currentCode)}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      note,
      author: $('#note-author').value.trim() || undefined,
      electionId: $('#note-election').value.trim() || undefined,
      pollingUnitId: $('#note-pu').value.trim() || undefined,
    }),
  }).catch((err) => { alert(err.message); return null; });
  $('#note-text').value = '';
  await loadNotes();
});

(function boot() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  if (code) {
    $('#access-code').value = code.toUpperCase();
    enterRoom(code.toUpperCase());
  }
})();
