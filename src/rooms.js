'use strict';

// Private "rooms" (improvement #5): an access-code-gated space where a
// specific campaign/party/newsroom can keep its own running commentary next
// to the same public, verifiable IReV facts everyone else sees.
//
// This is intentionally just the access-gating + notes mechanic. No payment
// processing happens here — `is_paid` only records intent. Turning a room
// into a real paid tier means wiring a Nigerian payment gateway (Paystack or
// Flutterwave are the common choices) in front of room creation, which needs
// that provider's API keys from whoever runs this deployment.

const crypto = require('node:crypto');
const { db } = require('./db');

function generateAccessCode() {
  return crypto.randomBytes(6).toString('base64url').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

const insertRoom = db.prepare(`
  INSERT INTO private_rooms (id, name, access_code, is_paid, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
`);

function createRoom({ name, isPaid = false, createdBy = 'admin' } = {}) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('room name is required');
  const id = crypto.randomUUID();
  const accessCode = generateAccessCode();
  const now = new Date().toISOString();
  insertRoom.run(id, trimmed, accessCode, isPaid ? 1 : 0, createdBy, now);
  return { id, name: trimmed, accessCode, isPaid: !!isPaid, createdAt: now };
}

function listRooms() {
  return db.prepare('SELECT id, name, access_code, is_paid, created_by, created_at FROM private_rooms ORDER BY created_at DESC').all();
}

function getRoomByCode(accessCode) {
  return db.prepare('SELECT id, name, access_code, is_paid, created_by, created_at FROM private_rooms WHERE access_code = ?')
    .get(String(accessCode || '').trim().toUpperCase());
}

const insertRoomNote = db.prepare(`
  INSERT INTO private_room_notes (room_id, election_id, polling_unit_id, author, note, created_at) VALUES (?, ?, ?, ?, ?, ?)
`);

function addRoomNote(roomId, { electionId, pollingUnitId, author, note } = {}) {
  const trimmed = String(note || '').trim();
  if (!trimmed) throw new Error('note text is required');
  const now = new Date().toISOString();
  insertRoomNote.run(roomId, electionId || null, pollingUnitId || null, String(author || 'member').trim() || 'member', trimmed, now);
  return listRoomNotes(roomId);
}

function listRoomNotes(roomId) {
  return db.prepare('SELECT * FROM private_room_notes WHERE room_id = ? ORDER BY id DESC').all(roomId);
}

module.exports = { createRoom, listRooms, getRoomByCode, addRoomNote, listRoomNotes };
