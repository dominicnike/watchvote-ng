'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  token: localStorage.getItem('wv_token'),
  me: JSON.parse(localStorage.getItem('wv_me') || 'null'),
  config: JSON.parse(localStorage.getItem('wv_config') || 'null'),
  location: null,
  syncing: false,
};

// ---------- IndexedDB outbox (survives reloads and offline periods) ----------
const outbox = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('watchvote', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('outbox', { keyPath: 'client_id' });
      req.onsuccess = () => { this.db = req.result; resolve(this.db); };
      req.onerror = () => reject(req.error);
    });
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('outbox', mode);
      const out = fn(t.objectStore('outbox'));
      t.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      t.onerror = () => reject(t.error);
    });
  },
  put(item) { return this.tx('readwrite', (s) => s.put(item)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
  all() { return this.tx('readonly', (s) => s.getAll()); },
};

// ---------- helpers ----------
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function flash(html, kind = 'ok') {
  $('#flash').innerHTML = `<div class="msg ${kind}">${html}</div>`;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { $('#flash').innerHTML = ''; }, 8000);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- GPS ----------
function watchLocation() {
  const show = (text) => $$('[data-gps]').forEach((el) => { el.textContent = text; });
  if (!navigator.geolocation) return show('📍 GPS not available on this device');
  show('📍 Getting location…');
  navigator.geolocation.watchPosition(
    (pos) => {
      state.location = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy) };
      show(`📍 ${state.location.lat.toFixed(5)}, ${state.location.lng.toFixed(5)} (±${state.location.accuracy} m)`);
    },
    (err) => show(`📍 Location unavailable: ${err.message}. Reports will be sent without GPS.`),
    { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 }
  );
}

// ---------- media ----------
async function sha256Hex(buffer) {
  if (!crypto.subtle) return null;
  const hash = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Shrinks photos so they fit through weak connections; hash is taken of exactly what is uploaded.
async function shrinkImage(file, maxSide = 1600) {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    return blob || file;
  } catch {
    return file;
  }
}

async function readMedia(input) {
  const items = [];
  for (const file of input.files) {
    const blob = file.type.startsWith('image/') ? await shrinkImage(file) : file;
    if (blob.size > 15 * 1024 * 1024) throw new Error(`${file.name} is larger than 15 MB`);
    const buf = await blob.arrayBuffer();
    items.push({ name: file.name, mime: blob.type || file.type, data: toBase64(buf), sha256: await sha256Hex(buf) });
  }
  return items;
}

function previewThumbs(input, target) {
  input.addEventListener('change', () => {
    target.innerHTML = '';
    for (const f of input.files) {
      if (f.type.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = URL.createObjectURL(f);
        target.appendChild(img);
      } else {
        target.insertAdjacentHTML('beforeend', `<span class="badge">${esc(f.name)}</span>`);
      }
    }
  });
}

// ---------- queue + sync ----------
const KIND_LABEL = { checklists: 'Checklist', incidents: 'Incident', results: 'Result' };

async function enqueue(kind, payload, summary) {
  const item = {
    client_id: uuid(),
    kind,
    summary,
    created: new Date().toISOString(),
    error: null,
    payload: { ...payload, ...(state.location || {}), pu_code: state.me.pollingUnit.code, captured_at: new Date().toISOString() },
  };
  item.payload.client_id = item.client_id;
  await outbox.put(item);
  await renderOutbox();
  sync();
  return item;
}

async function sync() {
  if (state.syncing || !state.token) return;
  state.syncing = true;
  try {
    const items = (await outbox.all()).sort((a, b) => a.created.localeCompare(b.created));
    for (const item of items) {
      try {
        const out = await api(`/api/${item.kind}`, { method: 'POST', body: JSON.stringify(item.payload) });
        await outbox.del(item.client_id);
        const flags = out.flags?.length ? `<br>⚠️ ${out.flags.map(esc).join('<br>⚠️ ')}` : '';
        flash(`${KIND_LABEL[item.kind]} sent (ref #${out.id}).${flags}`, out.flags?.length ? 'warn' : 'ok');
      } catch (err) {
        if (err.status === 401) { logout(); break; }
        if (err.status && err.status < 500) {
          item.error = err.message;
          await outbox.put(item);
          continue;
        }
        break; // network/server problem: try again later
      }
    }
  } finally {
    state.syncing = false;
    renderOutbox();
  }
}

async function renderOutbox() {
  const items = await outbox.all();
  $('#outbox-count').textContent = items.length ? `(${items.length})` : '';
  $('#outbox-list').innerHTML = items.length
    ? items.map((i) => `<div class="outbox-item">
        <strong>${KIND_LABEL[i.kind]}</strong> - ${esc(i.summary)}<br>
        <span class="muted">Captured ${new Date(i.payload.captured_at).toLocaleTimeString()}</span>
        ${i.error ? `<div class="msg err">Rejected: ${esc(i.error)} <button class="small danger" data-del="${i.client_id}">Delete</button></div>` : '<span class="badge">waiting to send</span>'}
      </div>`).join('')
    : '<p class="muted">Everything has been sent ✔</p>';
  $$('[data-del]').forEach((b) => b.addEventListener('click', async () => { await outbox.del(b.dataset.del); renderOutbox(); }));
}

function updateNet() {
  const el = $('#net');
  el.textContent = navigator.onLine ? 'Online' : 'Offline - saving locally';
  el.classList.toggle('offline', !navigator.onLine);
}

// ---------- forms ----------
function renderPhases() {
  $('#phase').innerHTML = state.config.phases.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join('');
  renderQuestions();
}

function renderQuestions() {
  const phase = state.config.phases.find((p) => p.id === $('#phase').value);
  $('#questions').innerHTML = phase.questions.map((q) => {
    const id = `q-${q.id}`;
    if (q.type === 'yesno') {
      return `<label>${esc(q.label)}</label><div class="yesno">
        <label><input type="radio" name="${id}" value="yes"><span>Yes</span></label>
        <label><input type="radio" name="${id}" value="no"><span>No</span></label></div>`;
    }
    if (q.type === 'text') return `<label for="${id}">${esc(q.label)}</label><textarea id="${id}" name="${id}" rows="2"></textarea>`;
    const type = q.type === 'time' ? 'time' : 'number';
    return `<label for="${id}">${esc(q.label)}</label><input id="${id}" name="${id}" type="${type}" ${type === 'number' ? 'min="0" inputmode="numeric"' : ''}>`;
  }).join('');
  $$('#questions input[type=time]').forEach((el) => { el.value = new Date().toTimeString().slice(0, 5); });
}

function renderIncidentTypes() {
  $('#inc-type').innerHTML = '<option value="">Select…</option>' +
    Object.entries(state.config.incidentTypes).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
}

function renderParties() {
  $('#party-inputs').innerHTML = state.config.parties.map((p) =>
    `<div><label for="v-${p}">${p}</label><input id="v-${p}" data-party="${p}" type="number" min="0" inputmode="numeric" value="0"></div>`).join('');
  const check = () => {
    const sum = $$('[data-party]').reduce((s, el) => s + (Number(el.value) || 0), 0);
    const tv = Number($('#r-tv').value);
    const box = $('#sum-check');
    const msgs = [];
    if ($('#r-tv').value !== '' && sum !== tv) msgs.push(`Party votes add up to ${sum}, but total valid votes is ${tv}.`);
    const acc = Number($('#r-acc').value);
    if ($('#r-acc').value !== '' && tv + (Number($('#r-rej').value) || 0) > acc) msgs.push('Votes cast exceed accredited voters (over-voting).');
    box.innerHTML = msgs.length ? `${msgs.map(esc).join('<br>')}<br>If the EC8A really shows this, submit anyway. It will be flagged for review.` : '';
    box.classList.toggle('hidden', !msgs.length);
  };
  $('#results-form').addEventListener('input', check);
}

function bindForms() {
  $('#phase').addEventListener('change', renderQuestions);

  $('#checklist-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const phase = state.config.phases.find((p) => p.id === $('#phase').value);
    const answers = {};
    for (const q of phase.questions) {
      const name = `q-${q.id}`;
      const el = q.type === 'yesno' ? $(`input[name="${name}"]:checked`) : $(`[name="${name}"]`);
      if (el && el.value !== '') answers[q.id] = el.value;
    }
    if (!Object.keys(answers).length) return flash('Answer at least one question.', 'err');
    await enqueue('checklists', { phase: phase.id, answers }, phase.label);
    e.target.reset();
    renderQuestions();
    flash(`${phase.label} checklist saved.`);
  });

  previewThumbs($('#inc-media'), $('#inc-thumbs'));
  $('#incident-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const media = await readMedia($('#inc-media'));
      const type = $('#inc-type').value;
      const severity = Number($('input[name=severity]:checked').value);
      await enqueue('incidents', { type, severity, description: $('#inc-desc').value, media },
        `${state.config.incidentTypes[type]} (${state.config.severity[severity]})`);
      e.target.reset();
      $('#inc-thumbs').innerHTML = '';
      flash('Incident saved.');
    } catch (err) {
      flash(esc(err.message), 'err');
    }
  });

  previewThumbs($('#r-media'), $('#r-thumbs'));
  $('#results-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const votes = {};
      $$('[data-party]').forEach((el) => { if (Number(el.value) > 0) votes[el.dataset.party] = Number(el.value); });
      if (!Object.keys(votes).length) return flash('Enter votes for at least one party.', 'err');
      const media = await readMedia($('#r-media'));
      const payload = {
        registered: $('#r-reg').value === '' ? null : Number($('#r-reg').value),
        accredited: Number($('#r-acc').value),
        rejected: Number($('#r-rej').value) || 0,
        total_valid: Number($('#r-tv').value),
        votes,
        media,
      };
      await enqueue('results', payload, `Accredited ${payload.accredited}, valid ${payload.total_valid}`);
      e.target.reset();
      $('#r-thumbs').innerHTML = '';
      $('#sum-check').classList.add('hidden');
      flash('Result saved.');
    } catch (err) {
      flash(esc(err.message), 'err');
    }
  });

  $('#sync-now').addEventListener('click', sync);
  $('#logout').addEventListener('click', async () => {
    const pending = (await outbox.all()).length;
    if (pending && !confirm(`${pending} report(s) not yet sent will stay on this phone. Log out anyway?`)) return;
    logout();
  });

  $$('#tabs button').forEach((b) => b.addEventListener('click', () => {
    $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    $$('#app section').forEach((s) => s.classList.toggle('hidden', s.id !== `tab-${b.dataset.tab}`));
    if (b.dataset.tab === 'outbox') renderOutbox();
  }));
}

// ---------- auth + boot ----------
function logout() {
  if (state.token) fetch('/api/logout', { method: 'POST', headers: { Authorization: `Bearer ${state.token}` } }).catch(() => {});
  state.token = null;
  localStorage.removeItem('wv_token');
  localStorage.removeItem('wv_me');
  showLogin();
}

function showLogin() {
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
  $('#tabs').classList.add('hidden');
  $('#who').textContent = '';
}

function showApp() {
  const pu = state.me.pollingUnit;
  $('#who').textContent = `${state.me.name} (${state.me.code}) · PU ${pu.code} · ${pu.name}, ${pu.state}`;
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#tabs').classList.remove('hidden');
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-msg').innerHTML = '';
  try {
    const { token } = await api('/api/login', { method: 'POST', body: JSON.stringify({ code: $('#code').value, pin: $('#pin').value }) });
    state.token = token;
    localStorage.setItem('wv_token', token);
    state.me = await api('/api/me');
    localStorage.setItem('wv_me', JSON.stringify(state.me));
    showApp();
    sync();
  } catch (err) {
    $('#login-msg').innerHTML = `<div class="msg err">${esc(err.message)}</div>`;
  }
});

async function boot() {
  updateNet();
  window.addEventListener('online', () => { updateNet(); sync(); });
  window.addEventListener('offline', updateNet);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  try {
    state.config = await api('/api/config');
    localStorage.setItem('wv_config', JSON.stringify(state.config));
  } catch {
    if (!state.config) {
      document.body.insertAdjacentHTML('afterbegin', '<div class="msg err">Connect to the internet once to set up the app.</div>');
      return;
    }
  }
  renderPhases();
  renderIncidentTypes();
  renderParties();
  bindForms();
  watchLocation();
  await renderOutbox();

  if (state.token && state.me) {
    showApp();
    sync();
  } else {
    showLogin();
  }
  setInterval(sync, 15000);
}

boot();
