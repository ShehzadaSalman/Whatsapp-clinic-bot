import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  Appointment,
  AppointmentStatus,
  Conversation,
  ConversationMode,
  Flow,
  Language,
  OutboundRecord,
  Question,
  User,
} from './types';

export type Db = Database.Database;

export interface Identity {
  waId?: string | null;
  bsuid?: string | null;
  parentBsuid?: string | null;
}

export interface NewAppointment {
  userId: number;
  patientName: string;
  service?: string | null;
  reason: string;
  startsAt: number;
  endsAt: number;
}

export class SlotTakenError extends Error {
  constructor() {
    super('The requested slot is already booked');
    this.name = 'SlotTakenError';
  }
}

export class AppointmentNotActiveError extends Error {
  constructor() {
    super('The appointment is no longer active');
    this.name = 'AppointmentNotActiveError';
  }
}

export function openDatabase(dbPath: string): Db {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (dbPath !== ':memory:') db.pragma('journal_mode = WAL');
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wa_id TEXT,
      bsuid TEXT,
      parent_bsuid TEXT,
      last_inbound_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wa_id ON users(wa_id) WHERE wa_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_bsuid ON users(bsuid) WHERE bsuid IS NOT NULL;

    CREATE TABLE IF NOT EXISTS conversations (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'ur', 'roman_ur')),
      mode TEXT NOT NULL DEFAULT 'bot' CHECK (mode IN ('bot', 'human')),
      flow_json TEXT,
      handover_reason TEXT,
      handover_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      patient_name TEXT NOT NULL,
      reason TEXT NOT NULL,
      starts_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_appointments_user ON appointments(user_id, status, starts_at);
    CREATE INDEX IF NOT EXISTS idx_appointments_slot ON appointments(starts_at, status);
    -- The database, not application code, is the final guard against double-booking.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_one_booked_per_slot
      ON appointments(starts_at) WHERE status = 'booked';

    CREATE TABLE IF NOT EXISTS processed_messages (
      message_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      received_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_processed_user ON processed_messages(user_id);

    CREATE TABLE IF NOT EXISTS outbound_messages (
      wamid TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      status_rank INTEGER NOT NULL,
      error_code INTEGER,
      error_title TEXT,
      error_details TEXT,
      fbtrace_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_outbound_user ON outbound_messages(user_id);
  `);
  // Columns added after the first release; existing databases keep their rows.
  addColumnIfMissing(db, 'conversations', 'last_question', 'TEXT');
  addColumnIfMissing(db, 'conversations', 'failed_attempts', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'conversations', 'profile_name', 'TEXT');
  addColumnIfMissing(db, 'appointments', 'service', 'TEXT');
}

function addColumnIfMissing(db: Db, table: string, column: string, definition: string): void {
  const columns = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function rowToUser(row: any): User {
  return {
    id: row.id,
    waId: row.wa_id,
    bsuid: row.bsuid,
    parentBsuid: row.parent_bsuid,
    lastInboundAt: row.last_inbound_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Finds a user by either identifier and fills in any newly-learned identifier. */
export function findOrCreateUser(db: Db, identity: Identity, nowMs: number): User {
  const waId = identity.waId?.replace(/\D/g, '') || null;
  const bsuid = identity.bsuid?.trim() || null;
  const parentBsuid = identity.parentBsuid?.trim() || null;
  if (!waId && !bsuid) throw new Error('At least one customer identifier is required');

  const tx = db.transaction((): User => {
    let row: any = null;
    if (waId) row = db.prepare('SELECT * FROM users WHERE wa_id = ?').get(waId);
    if (!row && bsuid) row = db.prepare('SELECT * FROM users WHERE bsuid = ?').get(bsuid);

    if (!row) {
      const info = db
        .prepare(
          `INSERT INTO users (wa_id, bsuid, parent_bsuid, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(waId, bsuid, parentBsuid, nowMs, nowMs);
      row = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(info.lastInsertRowid));
      return rowToUser(row);
    }

    // A user may start with a BSUID and later share a phone number (or vice versa).
    // Never steal an identifier already attached to a different user record.
    let nextWaId = row.wa_id ?? waId;
    let nextBsuid = row.bsuid ?? bsuid;
    const nextParent = parentBsuid ?? row.parent_bsuid;
    const taken = db.prepare('SELECT id FROM users WHERE wa_id = ? AND id != ?').get(nextWaId, row.id);
    const takenBsuid = db.prepare('SELECT id FROM users WHERE bsuid = ? AND id != ?').get(nextBsuid, row.id);
    if (taken) {
      // Fall back to updating only the alternate identifier.
      nextWaId = row.wa_id;
    }
    if (takenBsuid) {
      nextBsuid = row.bsuid;
    }
    if (nextWaId !== row.wa_id || nextBsuid !== row.bsuid || nextParent !== row.parent_bsuid) {
      db.prepare(
        'UPDATE users SET wa_id = ?, bsuid = ?, parent_bsuid = ?, updated_at = ? WHERE id = ?',
      ).run(nextWaId, nextBsuid, nextParent, nowMs, row.id);
    }
    return rowToUser(db.prepare('SELECT * FROM users WHERE id = ?').get(row.id));
  });

  return tx();
}

export function touchLastInbound(db: Db, userId: number, nowMs: number): void {
  db.prepare('UPDATE users SET last_inbound_at = ?, updated_at = ? WHERE id = ?').run(nowMs, nowMs, userId);
}

export function getUserById(db: Db, userId: number): User | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  return row ? rowToUser(row) : null;
}

export function findUserByWaId(db: Db, waId: string): User | null {
  const row = db.prepare('SELECT * FROM users WHERE wa_id = ?').get(waId);
  return row ? rowToUser(row) : null;
}

function rowToConversation(row: any): Conversation {
  let flow: Flow | null = null;
  if (row.flow_json) {
    try {
      flow = JSON.parse(row.flow_json) as Flow;
    } catch {
      flow = null;
    }
  }
  return {
    userId: row.user_id,
    language: row.language as Language,
    mode: row.mode as ConversationMode,
    flow,
    lastQuestion: row.last_question as Question | null,
    failedAttempts: row.failed_attempts,
    profileName: row.profile_name,
    handoverReason: row.handover_reason,
    handoverAt: row.handover_at,
    updatedAt: row.updated_at,
  };
}

export function getConversation(db: Db, userId: number, nowMs: number): Conversation {
  let row = db.prepare('SELECT * FROM conversations WHERE user_id = ?').get(userId);
  if (!row) {
    db.prepare(
      `INSERT INTO conversations (user_id, language, mode, flow_json, updated_at)
       VALUES (?, 'en', 'bot', NULL, ?)`,
    ).run(userId, nowMs);
    row = db.prepare('SELECT * FROM conversations WHERE user_id = ?').get(userId);
  }
  return rowToConversation(row);
}

export function saveConversation(
  db: Db,
  userId: number,
  patch: {
    language?: Language;
    mode?: ConversationMode;
    flow?: Flow | null;
    lastQuestion?: Question | null;
    failedAttempts?: number;
    profileName?: string | null;
  },
  nowMs: number,
): Conversation {
  getConversation(db, userId, nowMs);
  const fields: string[] = ['updated_at = ?'];
  const values: Array<string | number | null> = [nowMs];
  if (patch.language !== undefined) {
    fields.push('language = ?');
    values.push(patch.language);
  }
  if (patch.mode !== undefined) {
    fields.push('mode = ?');
    values.push(patch.mode);
  }
  if (patch.flow !== undefined) {
    fields.push('flow_json = ?');
    values.push(patch.flow ? JSON.stringify(patch.flow) : null);
  }
  if (patch.lastQuestion !== undefined) {
    fields.push('last_question = ?');
    values.push(patch.lastQuestion);
  }
  if (patch.failedAttempts !== undefined) {
    fields.push('failed_attempts = ?');
    values.push(patch.failedAttempts);
  }
  if (patch.profileName !== undefined) {
    fields.push('profile_name = ?');
    values.push(patch.profileName);
  }
  values.push(userId);
  db.prepare(`UPDATE conversations SET ${fields.join(', ')} WHERE user_id = ?`).run(...values);
  return getConversation(db, userId, nowMs);
}

export function pauseForHuman(
  db: Db,
  userId: number,
  reason: string,
  nowMs: number,
): Conversation {
  getConversation(db, userId, nowMs);
  db.prepare(
    `UPDATE conversations
     SET mode = 'human', flow_json = NULL, last_question = NULL, failed_attempts = 0,
         handover_reason = ?, handover_at = ?, updated_at = ?
     WHERE user_id = ?`,
  ).run(reason, nowMs, nowMs, userId);
  return getConversation(db, userId, nowMs);
}

export function resumeBot(db: Db, userId: number, nowMs: number): Conversation {
  getConversation(db, userId, nowMs);
  db.prepare(
    `UPDATE conversations
     SET mode = 'bot', flow_json = NULL, last_question = NULL, failed_attempts = 0,
         handover_reason = NULL, handover_at = NULL, updated_at = ?
     WHERE user_id = ?`,
  ).run(nowMs, userId);
  return getConversation(db, userId, nowMs);
}

/**
 * Records an inbound message ID. Returns false when it was already processed
 * (Meta retry or duplicate webhook delivery).
 */
export function claimMessage(db: Db, messageId: string, userId: number, nowMs: number): boolean {
  const info = db
    .prepare('INSERT OR IGNORE INTO processed_messages (message_id, user_id, received_at) VALUES (?, ?, ?)')
    .run(messageId, userId, nowMs);
  return info.changes > 0;
}

function rowToAppointment(row: any): Appointment {
  return {
    id: row.id,
    userId: row.user_id,
    patientName: row.patient_name,
    service: row.service,
    reason: row.reason,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status as AppointmentStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listUpcomingAppointments(db: Db, userId: number, nowMs: number): Appointment[] {
  const rows = db
    .prepare(
      `SELECT * FROM appointments
       WHERE user_id = ? AND status = 'booked' AND starts_at > ?
       ORDER BY starts_at ASC`,
    )
    .all(userId, nowMs);
  return rows.map(rowToAppointment);
}

/** Names this customer has booked for before, most recent first. */
export function listPatientNames(db: Db, userId: number, limit: number): string[] {
  const rows = db
    .prepare(
      `SELECT patient_name FROM appointments WHERE user_id = ?
       GROUP BY patient_name ORDER BY MAX(id) DESC LIMIT ?`,
    )
    .all(userId, limit) as Array<{ patient_name: string }>;
  return rows.map((row) => row.patient_name);
}

export function getAppointment(db: Db, id: number): Appointment | null {
  const row = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
  return row ? rowToAppointment(row) : null;
}

export function listBookedStartTimes(db: Db, fromMs: number, toMs: number, excludeId?: number): Set<number> {
  const rows = excludeId
    ? db
        .prepare(
          `SELECT starts_at FROM appointments
           WHERE status = 'booked' AND starts_at >= ? AND starts_at < ? AND id != ?`,
        )
        .all(fromMs, toMs, excludeId)
    : db
        .prepare(
          `SELECT starts_at FROM appointments WHERE status = 'booked' AND starts_at >= ? AND starts_at < ?`,
        )
        .all(fromMs, toMs);
  return new Set(rows.map((row: any) => row.starts_at as number));
}

export function createAppointment(db: Db, input: NewAppointment, nowMs: number): Appointment {
  const tx = db.transaction((): Appointment => {
    const conflict = db
      .prepare(`SELECT id FROM appointments WHERE starts_at = ? AND status = 'booked'`)
      .get(input.startsAt);
    if (conflict) throw new SlotTakenError();
    try {
      const info = db
        .prepare(
          `INSERT INTO appointments
             (user_id, patient_name, service, reason, starts_at, ends_at, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'booked', ?, ?)`,
        )
        .run(
          input.userId,
          input.patientName,
          input.service ?? null,
          input.reason,
          input.startsAt,
          input.endsAt,
          nowMs,
          nowMs,
        );
      return getAppointment(db, Number(info.lastInsertRowid))!;
    } catch (error: any) {
      if (String(error?.code).startsWith('SQLITE_CONSTRAINT')) throw new SlotTakenError();
      throw error;
    }
  });
  return tx();
}

/** Moves an active appointment, atomically checking both the old row and new slot. */
export function rescheduleAppointment(
  db: Db,
  appointmentId: number,
  newStartsAt: number,
  newEndsAt: number,
  nowMs: number,
): Appointment {
  const tx = db.transaction((): Appointment => {
    const current = getAppointment(db, appointmentId);
    if (!current || current.status !== 'booked' || current.startsAt <= nowMs) {
      throw new AppointmentNotActiveError();
    }
    const conflict = db
      .prepare(`SELECT id FROM appointments WHERE starts_at = ? AND status = 'booked' AND id != ?`)
      .get(newStartsAt, appointmentId);
    if (conflict) throw new SlotTakenError();
    try {
      db.prepare(
        `UPDATE appointments SET starts_at = ?, ends_at = ?, updated_at = ? WHERE id = ? AND status = 'booked'`,
      ).run(newStartsAt, newEndsAt, nowMs, appointmentId);
    } catch (error: any) {
      if (String(error?.code).startsWith('SQLITE_CONSTRAINT')) throw new SlotTakenError();
      throw error;
    }
    return getAppointment(db, appointmentId)!;
  });
  return tx();
}

export function cancelAppointment(db: Db, appointmentId: number, nowMs: number): Appointment {
  const tx = db.transaction((): Appointment => {
    const current = getAppointment(db, appointmentId);
    if (!current || current.status !== 'booked') throw new AppointmentNotActiveError();
    db.prepare(`UPDATE appointments SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(
      nowMs,
      appointmentId,
    );
    return getAppointment(db, appointmentId)!;
  });
  return tx();
}

export const STATUS_RANK: Record<string, number> = {
  sent: 1,
  delivered: 2,
  read: 3,
  played: 3,
  failed: 4,
};

export function recordOutbound(
  db: Db,
  input: { wamid: string; userId: number | null; kind: string },
  nowMs: number,
): void {
  // A delivery status webhook can race ahead of the send API response; keep
  // the status already recorded in that case, but attach the owner/kind.
  db.prepare(
    `INSERT INTO outbound_messages
       (wamid, user_id, kind, status, status_rank, created_at, updated_at)
     VALUES (?, ?, ?, 'accepted', 0, ?, ?)
     ON CONFLICT(wamid) DO UPDATE SET
       user_id = COALESCE(outbound_messages.user_id, excluded.user_id),
       kind = CASE WHEN outbound_messages.kind = 'unknown' THEN excluded.kind ELSE outbound_messages.kind END,
       updated_at = excluded.updated_at`,
  ).run(input.wamid, input.userId, input.kind, nowMs, nowMs);
}

export interface StatusUpdate {
  wamid: string;
  status: string;
  errorCode?: number | null;
  errorTitle?: string | null;
  errorDetails?: string | null;
  fbtraceId?: string | null;
}

export interface StatusUpdateResult {
  applied: boolean;
  record: OutboundRecord;
}

function rowToOutbound(row: any): OutboundRecord {
  return {
    wamid: row.wamid,
    userId: row.user_id,
    kind: row.kind,
    status: row.status,
    statusRank: row.status_rank,
    errorCode: row.error_code,
    errorTitle: row.error_title,
    errorDetails: row.error_details,
    fbtraceId: row.fbtrace_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getOutbound(db: Db, wamid: string): OutboundRecord | null {
  const row = db.prepare('SELECT * FROM outbound_messages WHERE wamid = ?').get(wamid);
  return row ? rowToOutbound(row) : null;
}

/**
 * Applies a status webhook. Statuses may be late or out of order, so we keep
 * the furthest-along status. `failed` is terminal and is never overwritten by
 * a late `sent`/`delivered`/`read`.
 */
export function applyStatusUpdate(db: Db, update: StatusUpdate, nowMs: number): StatusUpdateResult {
  const tx = db.transaction((): StatusUpdateResult => {
    let existing = getOutbound(db, update.wamid);
    if (!existing) {
      db.prepare(
        `INSERT OR IGNORE INTO outbound_messages
           (wamid, user_id, kind, status, status_rank, created_at, updated_at)
         VALUES (?, NULL, 'unknown', 'accepted', 0, ?, ?)`,
      ).run(update.wamid, nowMs, nowMs);
      existing = getOutbound(db, update.wamid)!;
    }

    const incomingRank = STATUS_RANK[update.status];
    if (incomingRank === undefined) {
      return { applied: false, record: existing };
    }

    // Failed is sticky; never downgrade a more advanced status.
    if (existing.status === 'failed') return { applied: false, record: existing };
    if (update.status !== 'failed' && incomingRank <= existing.statusRank) {
      return { applied: false, record: existing };
    }
    if (update.status === 'failed' && existing.statusRank >= STATUS_RANK.failed) {
      return { applied: false, record: existing };
    }

    db.prepare(
      `UPDATE outbound_messages
       SET status = ?, status_rank = ?, error_code = ?, error_title = ?, error_details = ?,
           fbtrace_id = COALESCE(?, fbtrace_id), updated_at = ?
       WHERE wamid = ?`,
    ).run(
      update.status,
      incomingRank,
      update.status === 'failed' ? (update.errorCode ?? null) : null,
      update.status === 'failed' ? (update.errorTitle ?? null) : null,
      update.status === 'failed' ? (update.errorDetails ?? null) : null,
      update.fbtraceId ?? null,
      nowMs,
      update.wamid,
    );
    return { applied: true, record: getOutbound(db, update.wamid)! };
  });
  return tx();
}

export interface DeletionCounts {
  userId: number;
  users: number;
  conversations: number;
  appointments: number;
  processedMessages: number;
  outboundMessages: number;
}

/** Permanently deletes one person and every row linked to them. */
export function deleteUserData(db: Db, userId: number): DeletionCounts {
  const tx = db.transaction((): DeletionCounts => {
    const counts = {
      userId,
      users: 0,
      conversations: (db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE user_id = ?').get(userId) as any).n,
      appointments: (db.prepare('SELECT COUNT(*) AS n FROM appointments WHERE user_id = ?').get(userId) as any).n,
      processedMessages: (db.prepare('SELECT COUNT(*) AS n FROM processed_messages WHERE user_id = ?').get(userId) as any)
        .n,
      outboundMessages: (db.prepare('SELECT COUNT(*) AS n FROM outbound_messages WHERE user_id = ?').get(userId) as any).n,
    };
    counts.users = db.prepare('DELETE FROM users WHERE id = ?').run(userId).changes;
    return counts;
  });
  return tx();
}

export function maskIdentifier(value: string | null | undefined): string {
  if (!value) return '-';
  const text = value.replace(/\D/g, '') || value;
  if (text.length <= 4) return '***';
  return `${text.slice(0, 2)}${'*'.repeat(Math.min(6, text.length - 4))}${text.slice(-2)}`;
}
