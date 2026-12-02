'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'watchvote-test-'));
process.env.DATA_DIR = tmp;
process.env.ADMIN_PASSWORD = 'test-admin';

const { server } = require('../server');
const { parseSms } = require('../src/sms');
const { validateResult } = require('../src/validate');

let base;
before(() => new Promise((resolve) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); })));
after(() => {
  server.close();
  server.closeAllConnections?.();
});

async function call(method, url, body, token, form = false) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body) {
    headers['Content-Type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
    payload = form ? new URLSearchParams(body).toString() : JSON.stringify(body);
  }
  const res = await fetch(base + url, { method, headers, body: payload });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test('validateResult flags arithmetic errors, over-voting and distance from the polling unit', () => {
  const pu = { lat: 9.05, lng: 7.49, registered_voters: 800 };
  const flags = validateResult({ registered: 800, accredited: 100, rejected: 5, total_valid: 120, votes: { APC: 60, LP: 50 }, lat: 9.2, lng: 7.49 }, pu);
  assert.ok(flags.some((f) => f.includes('add up to 110')));
  assert.ok(flags.some((f) => f.startsWith('Over-voting')));
  assert.ok(flags.some((f) => f.includes('km away')));
  assert.deepEqual(validateResult({ registered: 800, accredited: 300, rejected: 5, total_valid: 290, votes: { APC: 140, LP: 150 }, lat: 9.05, lng: 7.49 }, pu), []);
});

test('parseSms understands result and incident codes and rejects bad input', () => {
  const r = parseSms('res 37-01-01-001 REG 800 ACC 300 REJ 4 APC 120 lp 170');
  assert.equal(r.kind, 'result');
  assert.deepEqual(r.body.votes, { APC: '120', LP: '170' });
  assert.equal(r.body.accredited, '300');
  const i = parseSms('INC 37-01-01-001 BUY 2 cash at the cubicle');
  assert.deepEqual(i.body, { pu_code: '37-01-01-001', type: 'VOTE_BUYING', severity: 2, description: 'cash at the cubicle' });
  assert.throws(() => parseSms('OPEN 37-01-01-001 2599'), /Invalid time/);
  assert.throws(() => parseSms('OPEN 37-01-01-001 8:30'), /HHMM/);
  assert.throws(() => parseSms('RES 37-01-01-001 XYZ 5'), /Unknown field/);
});

test('observer login, offline-safe idempotent submission, and dashboard collation', async () => {
  assert.equal((await call('POST', '/api/login', { code: 'OBS001', pin: '0000' })).status, 401);
  const { data: { token } } = await call('POST', '/api/login', { code: 'obs001', pin: '1234' });
  const me = (await call('GET', '/api/me', null, token)).data;
  const pu = me.pollingUnit;

  assert.equal((await call('GET', '/api/dashboard/summary', null, token)).status, 403);

  const photo = Buffer.from('fake-jpeg-bytes');
  const crypto = require('node:crypto');
  const result = {
    client_id: 'abc-123', registered: pu.registered_voters, accredited: 300, rejected: 4, total_valid: 290,
    votes: { APC: 120, LP: 170 }, lat: pu.lat, lng: pu.lng,
    media: [{ name: 'ec8a.jpg', mime: 'image/jpeg', data: photo.toString('base64'), sha256: crypto.createHash('sha256').update(photo).digest('hex') }],
  };
  const first = await call('POST', '/api/results', result, token);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.flags, []);
  const again = await call('POST', '/api/results', result, token);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.id, first.data.id);

  const bad = await call('POST', '/api/incidents', { type: 'NOPE', severity: 2 }, token);
  assert.equal(bad.status, 400);

  const admin = (await call('POST', '/api/admin/login', { password: 'test-admin' })).data.token;
  const collation = (await call('GET', '/api/dashboard/collation?level=state', null, admin)).data;
  const row = collation.find((r) => r.state === pu.state);
  assert.equal(row.pus_reported, 1);
  assert.equal(row.votes.LP, 170);
  assert.equal(row.leading, 'LP');

  const flagged = (await call('GET', '/api/dashboard/results?flagged=1', null, admin)).data;
  assert.equal(flagged.length, 0);
});

test('SMS and USSD gateways create reports for registered phones only', async () => {
  const ok = await call('POST', '/api/sms', { from: '08000000002', text: 'INC 37-01-01-002 VIOL 3 thugs at the PU' }, null, true);
  assert.equal(ok.data.ok, true);
  assert.match(ok.data.reply, /incident received/);

  const unknown = await call('POST', '/api/sms', { from: '+2349999999999', text: 'HELP' }, null, true);
  assert.equal(unknown.data.ok, false);

  const menu = await call('POST', '/api/ussd', { phoneNumber: '+2348000000003', text: '' }, null, true);
  assert.match(menu.data, /^CON /);
  const done = await call('POST', '/api/ussd', { phoneNumber: '+2348000000003', text: '1*2*2' }, null, true);
  assert.match(done.data, /^END Incident reported/);

  const admin = (await call('POST', '/api/admin/login', { password: 'test-admin' })).data.token;
  const incidents = (await call('GET', '/api/dashboard/incidents', null, admin)).data;
  assert.deepEqual(incidents.map((i) => i.channel).sort(), ['sms', 'ussd']);
});
