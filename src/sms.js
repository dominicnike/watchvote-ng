'use strict';

const { db } = require('./db');
const { PARTIES, SMS_INCIDENT_CODES, INCIDENT_TYPES } = require('./config');
const reports = require('./reports');

const SMS_HELP = [
  'ARR <PU> <HHMM> [MAT OK|NO]            e.g. ARR 24-10-01-001 0730 MAT OK',
  'OPEN <PU> <HHMM> [BVAS OK|FAIL]        e.g. OPEN 24-10-01-001 0845 BVAS OK',
  'CLOSE <PU> <HHMM>                      e.g. CLOSE 24-10-01-001 1430',
  `INC <PU> <TYPE> <1-3> <description>    TYPE: ${Object.keys(SMS_INCIDENT_CODES).join('|')}`,
  'RES <PU> REG <n> ACC <n> REJ <n> <PARTY> <n> ...  e.g. RES 24-10-01-001 REG 800 ACC 410 REJ 5 APC 150 LP 200 PDP 55',
];

function normalisePhone(phone) {
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.startsWith('234')) return `+${digits}`;
  if (digits.startsWith('0')) return `+234${digits.slice(1)}`;
  return digits;
}

function findObserverByPhone(phone) {
  return db.prepare('SELECT * FROM observers WHERE phone = ?').get(normalisePhone(phone)) || null;
}

function toTime(hhmm) {
  if (!/^\d{4}$/.test(hhmm || '')) throw new reports.ValidationError(`Time must be HHMM, e.g. 0845 (got "${hhmm || ''}")`);
  const t = `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new reports.ValidationError(`Invalid time "${hhmm}"`);
  return t;
}

// Parses a coded SMS into a report request: { kind: 'checklist'|'incident'|'result', body }.
function parseSms(text) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  const cmd = (tokens[0] || '').toUpperCase();
  const pu = tokens[1];
  const upper = tokens.map((t) => t.toUpperCase());
  if (!cmd || cmd === 'HELP') throw new reports.ValidationError('HELP');
  if (!pu) throw new reports.ValidationError('Missing polling unit code');

  switch (cmd) {
    case 'ARR': {
      const answers = { arrived_at: toTime(tokens[2]) };
      if (upper[3] === 'MAT' && upper[4]) answers.materials_complete = upper[4] === 'OK' ? 'yes' : 'no';
      return { kind: 'checklist', body: { pu_code: pu, phase: 'arrival', answers } };
    }
    case 'OPEN': {
      const answers = { opened_at: toTime(tokens[2]) };
      if (upper[3] === 'BVAS' && upper[4]) answers.bvas_working = upper[4] === 'OK' ? 'yes' : 'no';
      return { kind: 'checklist', body: { pu_code: pu, phase: 'opening', answers } };
    }
    case 'CLOSE':
      return { kind: 'checklist', body: { pu_code: pu, phase: 'closing', answers: { closed_at: toTime(tokens[2]) } } };
    case 'INC': {
      const type = SMS_INCIDENT_CODES[upper[2]] || (INCIDENT_TYPES[upper[2]] ? upper[2] : null);
      if (!type) throw new reports.ValidationError(`Unknown incident code "${tokens[2] || ''}". Use ${Object.keys(SMS_INCIDENT_CODES).join(', ')}`);
      return { kind: 'incident', body: { pu_code: pu, type, severity: Number(tokens[3]), description: tokens.slice(4).join(' ') } };
    }
    case 'RES': {
      const body = { pu_code: pu, votes: {} };
      const fields = { REG: 'registered', ACC: 'accredited', REJ: 'rejected', TV: 'total_valid' };
      for (let i = 2; i < tokens.length; i += 2) {
        const key = upper[i];
        const value = tokens[i + 1];
        if (value === undefined) throw new reports.ValidationError(`Missing number after ${tokens[i]}`);
        if (fields[key]) body[fields[key]] = value;
        else if (PARTIES.includes(key)) body.votes[key] = value;
        else throw new reports.ValidationError(`Unknown field "${tokens[i]}"`);
      }
      return { kind: 'result', body };
    }
    default:
      throw new reports.ValidationError(`Unknown command "${tokens[0]}". Send HELP for formats`);
  }
}

function logMessage(channel, from, text, ok, reply) {
  db.prepare('INSERT INTO sms_messages (channel, from_phone, text, ok, reply, received_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(channel, from || null, text || null, ok ? 1 : 0, reply, new Date().toISOString());
}

function handleSms(from, text) {
  let reply;
  let ok = false;
  const observer = findObserverByPhone(from);
  try {
    if (!observer) throw new reports.ValidationError('This phone number is not registered as an accredited observer');
    const { kind, body } = parseSms(text);
    const create = { checklist: reports.createChecklist, incident: reports.createIncident, result: reports.createResult }[kind];
    const out = create(observer, body, 'sms');
    ok = true;
    reply = `WatchVote: ${kind} received (ref ${kind[0].toUpperCase()}${out.id}).` +
      (out.flags.length ? ` Check: ${out.flags.join('; ')}` : ' Thank you.');
  } catch (err) {
    if (!(err instanceof reports.ValidationError)) throw err;
    reply = err.message === 'HELP' ? `WatchVote formats:\n${SMS_HELP.join('\n')}` : `WatchVote error: ${err.message}`;
  }
  logMessage('sms', from, text, ok, reply);
  return { ok, reply };
}

const USSD_INCIDENTS = ['VIOLENCE', 'VOTE_BUYING', 'INTIMIDATION', 'BALLOT_SNATCHING', 'BVAS_FAILURE', 'MISSING_MATERIALS', 'OTHER'];

// Africa's Talking-style USSD: `text` holds all answers so far joined by "*". Replies start with CON (continue) or END.
function handleUssd({ phoneNumber, text }) {
  const observer = findObserverByPhone(phoneNumber);
  const parts = String(text || '').split('*').filter((p) => p !== '');
  let reply;
  let ok = false;
  const hhmm = new Date().toTimeString().slice(0, 5);

  if (!observer) {
    reply = 'END This phone is not registered as an accredited observer.';
  } else if (parts.length === 0) {
    reply = `CON WatchVote - PU ${observer.pu_code}\n1. Report incident\n2. Polling unit opened\n3. Polling unit closed`;
  } else if (parts[0] === '1') {
    if (parts.length === 1) {
      reply = 'CON Incident type:\n' + USSD_INCIDENTS.map((t, i) => `${i + 1}. ${INCIDENT_TYPES[t]}`).join('\n');
    } else if (parts.length === 2) {
      reply = USSD_INCIDENTS[Number(parts[1]) - 1] ? 'CON Severity:\n1. Low\n2. Medium\n3. High' : 'END Invalid choice.';
    } else {
      const type = USSD_INCIDENTS[Number(parts[1]) - 1];
      const severity = Number(parts[2]);
      if (!type || ![1, 2, 3].includes(severity)) {
        reply = 'END Invalid choice.';
      } else {
        const out = reports.createIncident(observer, { type, severity, description: 'Reported via USSD' }, 'ussd');
        ok = true;
        reply = `END Incident reported. Ref I${out.id}. Stay safe.`;
      }
    }
  } else if (parts[0] === '2' || parts[0] === '3') {
    const phase = parts[0] === '2' ? 'opening' : 'closing';
    const answers = phase === 'opening' ? { opened_at: hhmm } : { closed_at: hhmm };
    const out = reports.createChecklist(observer, { phase, answers }, 'ussd');
    ok = true;
    reply = `END PU ${phase === 'opening' ? 'opening' : 'closing'} recorded at ${hhmm}. Ref C${out.id}.`;
  } else {
    reply = 'END Invalid choice.';
  }
  if (reply.startsWith('END')) logMessage('ussd', phoneNumber, text, ok, reply);
  return reply;
}

module.exports = { SMS_HELP, parseSms, handleSms, handleUssd, normalisePhone };
