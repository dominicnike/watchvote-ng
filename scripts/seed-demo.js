'use strict';

// Fills the database with a realistic simulated election day so the dashboard can be explored.
// Usage: npm run demo   (clears existing reports first; polling units and observers are kept)

const { db } = require('../src/db');
const reports = require('../src/reports');
const sms = require('../src/sms');
const { mulberry32 } = require('../src/seed-data');

const rand = mulberry32(42);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const jitter = (n) => n + (rand() - 0.5) * 0.004;

for (const t of ['media', 'checklists', 'incidents', 'results', 'sms_messages', 'audit_log']) db.exec(`DELETE FROM ${t}`);

// Use yesterday as "election day" so all timestamps are in the past.
const day = new Date(Date.now() - 24 * 3600 * 1000);
const at = (hh, mm) => {
  const d = new Date(day);
  d.setHours(hh, mm + Math.floor(rand() * 40), 0, 0);
  return d.toISOString();
};
const hm = (iso) => new Date(iso).toTimeString().slice(0, 5);

const PREFERENCE = {
  FCT: { LP: 0.45, APC: 0.3, PDP: 0.18, NNPP: 0.03, ADC: 0.04 },
  Lagos: { LP: 0.42, APC: 0.4, PDP: 0.12, NNPP: 0.02, APGA: 0.04 },
  Kano: { NNPP: 0.48, APC: 0.36, PDP: 0.1, LP: 0.04, SDP: 0.02 },
  Rivers: { APC: 0.32, PDP: 0.3, LP: 0.3, SDP: 0.04, YPP: 0.04 },
  Benue: { APC: 0.4, PDP: 0.28, LP: 0.28, ADC: 0.04 },
  Enugu: { LP: 0.78, PDP: 0.1, APC: 0.07, APGA: 0.05 },
};
// Generic fallback for any state not explicitly tuned above, so seeding never crashes
// and every one of the 36 states + FCT gets plausible demo results.
const DEFAULT_PREFERENCE = { APC: 0.36, PDP: 0.32, LP: 0.22, NNPP: 0.06, ADC: 0.04 };
const preferenceFor = (state) => PREFERENCE[state] || DEFAULT_PREFERENCE;

const units = db.prepare('SELECT * FROM polling_units').all();
const observers = db.prepare('SELECT * FROM observers').all();
const obsByPu = Object.fromEntries(observers.map((o) => [o.pu_code, o]));
const counts = { checklists: 0, incidents: 0, results: 0, sms: 0 };

for (const pu of units) {
  const obs = obsByPu[pu.code];
  if (rand() < 0.08) continue; // a few observers never report
  const geo = () => ({ lat: jitter(pu.lat), lng: jitter(pu.lng), accuracy: 8 + Math.round(rand() * 20) });

  const arrival = at(7, 15);
  reports.createChecklist(obs, { phase: 'arrival', captured_at: arrival, ...geo(), answers: {
    arrived_at: hm(arrival), officials_present: 3 + Math.floor(rand() * 3), materials_complete: rand() < 0.88 ? 'yes' : 'no',
    bvas_present: rand() < 0.95 ? 'yes' : 'no', security_present: rand() < 0.8 ? 'yes' : 'no', party_agents_present: 2 + Math.floor(rand() * 6),
  } }, 'web');
  counts.checklists++;

  if (rand() < 0.06) continue; // stuck at arrival (late opening)
  const opened = at(8, 30);
  reports.createChecklist(obs, { phase: 'opening', captured_at: opened, ...geo(), answers: {
    opened_at: hm(opened), bvas_working: rand() < 0.9 ? 'yes' : 'no', ballot_boxes_shown_empty: 'yes', secret_cubicle: rand() < 0.9 ? 'yes' : 'no',
  } }, 'web');
  counts.checklists++;

  const votingAt = at(11, 0);
  reports.createChecklist(obs, { phase: 'voting', captured_at: votingAt, ...geo(), answers: {
    voters_in_queue: Math.floor(rand() * 150), accredited_so_far: Math.floor(pu.registered_voters * rand() * 0.3),
    bvas_failures: rand() < 0.15 ? 'yes' : 'no', pwd_assisted: rand() < 0.85 ? 'yes' : 'no', secrecy_maintained: rand() < 0.9 ? 'yes' : 'no',
  } }, 'web');
  counts.checklists++;

  if (rand() < 0.22) {
    const type = pick(['VOTE_BUYING', 'VOTE_BUYING', 'BVAS_FAILURE', 'INTIMIDATION', 'VIOLENCE', 'MISSING_MATERIALS', 'BALLOT_SNATCHING', 'OFFICIAL_MISCONDUCT']);
    const severity = type === 'VIOLENCE' || type === 'BALLOT_SNATCHING' ? 3 : type === 'VOTE_BUYING' || type === 'INTIMIDATION' ? 2 : pick([1, 2]);
    const desc = {
      VOTE_BUYING: 'Party agents sharing cash and food items to voters near the voting cubicle.',
      BVAS_FAILURE: 'BVAS failed to capture fingerprints/faces for about 40 minutes.',
      INTIMIDATION: 'Group of young men stopping voters and asking who they will vote for.',
      VIOLENCE: 'Thugs attacked the polling unit; voters dispersed.',
      MISSING_MATERIALS: 'Result sheets and ink pads were insufficient.',
      BALLOT_SNATCHING: 'Ballot box carted away by armed men after counting began.',
      OFFICIAL_MISCONDUCT: 'Presiding officer refused to let observers watch the count.',
    }[type];
    reports.createIncident(obs, { type, severity, description: desc, captured_at: at(12, 0), ...geo() }, 'web');
    counts.incidents++;
  }

  if (rand() < 0.12) continue; // no result yet
  const closed = at(14, 30);
  reports.createChecklist(obs, { phase: 'closing', captured_at: closed, ...geo(), answers: {
    closed_at: hm(closed), queue_allowed: 'yes', counting_public: rand() < 0.92 ? 'yes' : 'no', agents_signed: rand() < 0.9 ? 'yes' : 'no',
    ec60e_posted: rand() < 0.85 ? 'yes' : 'no', irev_upload_observed: rand() < 0.7 ? 'yes' : 'no',
  } }, 'web');
  counts.checklists++;

  const accredited = Math.floor(pu.registered_voters * (0.22 + rand() * 0.25));
  const rejected = Math.floor(accredited * rand() * 0.04);
  let valid = accredited - rejected - Math.floor(rand() * 5);
  const votes = {};
  let assigned = 0;
  const pref = Object.entries(preferenceFor(pu.state));
  pref.forEach(([party, share], i) => {
    const v = i === pref.length - 1 ? valid - assigned : Math.max(0, Math.round(valid * share * (0.8 + rand() * 0.4)));
    votes[party] = Math.max(0, Math.min(v, valid - assigned));
    assigned += votes[party];
  });
  const anomaly = rand();
  let accreditedOnSheet = accredited;
  if (anomaly < 0.04) accreditedOnSheet = Math.floor(accredited * 0.8); // over-voting
  if (anomaly > 0.96) valid += 25; // arithmetic error on EC8A

  // About 1 in 6 results arrive by SMS from observers without data.
  if (rand() < 0.16) {
    const text = `RES ${pu.code} REG ${pu.registered_voters} ACC ${accreditedOnSheet} REJ ${rejected} ` +
      Object.entries(votes).map(([p, v]) => `${p} ${v}`).join(' ');
    sms.handleSms(obs.phone, text);
    counts.sms++;
  } else {
    reports.createResult(obs, {
      registered: pu.registered_voters, accredited: accreditedOnSheet, rejected, total_valid: valid, votes,
      captured_at: at(17, 0), ...geo(),
    }, 'demo');
  }
  counts.results++;
}

// A couple of failed SMS to show error handling, and a USSD incident.
sms.handleSms('+2348000000002', 'INC 99-99-99-999 BUY 2 cash');
sms.handleSms('+2349999999999', 'OPEN 37-01-01-001 0830 BVAS OK');
sms.handleUssd({ phoneNumber: '+2348000000005', text: '1*1*3' });
counts.sms += 3;

console.log('Demo election day created:', counts);
