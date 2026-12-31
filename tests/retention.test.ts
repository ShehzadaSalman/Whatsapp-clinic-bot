import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import {
  applyStatusUpdate,
  claimMessage,
  createAppointment,
  findOrCreateUser,
  getConversation,
  getAppointment,
  getOutbound,
  getUserById,
  openDatabase,
  pauseForHuman,
  recordOutbound,
  touchLastInbound,
  type Db,
} from '../src/db';
import { Logger } from '../src/logger';
import { DAY_MS, purgeExpiredChats, startRetentionJob } from '../src/retention';
import { TEST_NOW } from './helpers';

const HOUR_MS = 60 * 60 * 1000;
const PHONE = '923001234567';

describe('automatic data retention', () => {
  let db: Db;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  /** A user with a conversation, a processed inbound message and an outbound status row. */
  function seedChat(waId: string, atMs: number): number {
    const user = findOrCreateUser(db, { waId }, atMs);
    claimMessage(db, `in.${waId}`, user.id, atMs);
    touchLastInbound(db, user.id, atMs);
    getConversation(db, user.id, atMs);
    recordOutbound(db, { wamid: `out.${waId}`, userId: user.id, kind: 'text' }, atMs);
    return user.id;
  }

  function book(userId: number, startsAt: number, nowMs: number) {
    return createAppointment(
      db,
      { userId, patientName: 'Sana Malik', reason: 'checkup', startsAt, endsAt: startsAt + HOUR_MS / 2 },
      nowMs,
    );
  }

  function count(table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }

  it('deletes chat data at 30 days, and not a millisecond earlier', () => {
    const userId = seedChat(PHONE, TEST_NOW);

    expect(purgeExpiredChats(db, TEST_NOW + 30 * DAY_MS - 1, 30)).toMatchObject({
      conversationsDeleted: 0,
      processedMessagesDeleted: 0,
      outboundMessagesDeleted: 0,
      contactsDeleted: 0,
    });
    expect(getUserById(db, userId)).not.toBeNull();

    expect(purgeExpiredChats(db, TEST_NOW + 30 * DAY_MS, 30)).toMatchObject({
      conversationsDeleted: 1,
      processedMessagesDeleted: 1,
      outboundMessagesDeleted: 1,
      contactsDeleted: 1,
    });
    for (const table of ['users', 'conversations', 'processed_messages', 'outbound_messages']) {
      expect(count(table)).toBe(0);
    }
  });

  it('never deletes appointments or the contact they belong to', () => {
    const userId = seedChat(PHONE, TEST_NOW);
    const appointment = book(userId, TEST_NOW + DAY_MS, TEST_NOW);

    expect(purgeExpiredChats(db, TEST_NOW + 365 * DAY_MS, 30)).toMatchObject({
      conversationsDeleted: 1,
      processedMessagesDeleted: 1,
      outboundMessagesDeleted: 1,
      contactsDeleted: 0,
    });
    expect(getAppointment(db, appointment.id)).toEqual(appointment);
    expect(getUserById(db, userId)?.waId).toBe(PHONE);
    for (const table of ['conversations', 'processed_messages', 'outbound_messages']) {
      expect(count(table)).toBe(0);
    }
  });

  it('keeps an active chat but drops its message records older than 30 days', () => {
    const now = TEST_NOW + 40 * DAY_MS;
    const userId = seedChat(PHONE, TEST_NOW);
    claimMessage(db, 'in.recent', userId, now - DAY_MS);
    touchLastInbound(db, userId, now - DAY_MS);

    expect(purgeExpiredChats(db, now, 30)).toMatchObject({
      conversationsDeleted: 0,
      processedMessagesDeleted: 1,
      outboundMessagesDeleted: 1,
      contactsDeleted: 0,
    });
    expect(db.prepare('SELECT message_id FROM processed_messages').all()).toEqual([{ message_id: 'in.recent' }]);
  });

  it('keeps a chat paused for staff while the customer is still writing', () => {
    const now = TEST_NOW + 40 * DAY_MS;
    const userId = seedChat(PHONE, TEST_NOW);
    pauseForHuman(db, userId, 'user_requested', TEST_NOW);
    touchLastInbound(db, userId, now - DAY_MS);

    purgeExpiredChats(db, now, 30);
    expect(getConversation(db, userId, now).mode).toBe('human');
  });

  it('deletes old delivery statuses that belong to no user', () => {
    applyStatusUpdate(db, { wamid: 'orphan.old', status: 'sent' }, TEST_NOW);
    applyStatusUpdate(db, { wamid: 'orphan.new', status: 'sent' }, TEST_NOW + 20 * DAY_MS);

    expect(purgeExpiredChats(db, TEST_NOW + 30 * DAY_MS, 30).outboundMessagesDeleted).toBe(1);
    expect(getOutbound(db, 'orphan.old')).toBeNull();
    expect(getOutbound(db, 'orphan.new')).not.toBeNull();
  });

  it('runs at startup, logs counts without identifiers, and stops cleanly', () => {
    seedChat(PHONE, TEST_NOW);
    const logs: string[] = [];
    const job = startRetentionJob({
      db,
      logger: new Logger('debug', (line) => logs.push(line)),
      retentionDays: 30,
      now: () => TEST_NOW + 31 * DAY_MS,
    });

    expect(count('users')).toBe(0);
    expect(logs.join('\n')).toContain('retention_purge_completed');
    expect(logs.join('\n')).not.toContain(PHONE);

    job.stop();
    expect(job.runNow()).toBeNull();
  });

  it('logs a failed purge instead of crashing the server', () => {
    const closed = openDatabase(':memory:');
    closed.close();
    const logs: string[] = [];
    const job = startRetentionJob({
      db: closed,
      logger: new Logger('debug', (line) => logs.push(line)),
      retentionDays: 30,
    });
    job.stop();
    expect(logs.join('\n')).toContain('retention_purge_failed');
  });

  it('defaults to 30 days and rejects invalid DATA_RETENTION_DAYS values', () => {
    const env = {
      WHATSAPP_TOKEN: 'token',
      WHATSAPP_PHONE_NUMBER_ID: '1464380190100221',
      WHATSAPP_WABA_ID: '1713486973899780',
      WHATSAPP_APP_SECRET: 'secret',
      WHATSAPP_VERIFY_TOKEN: 'verify',
      AI_PROVIDER: 'none',
    };
    expect(loadConfig(env).retentionDays).toBe(30);
    expect(loadConfig({ ...env, DATA_RETENTION_DAYS: '7' }).retentionDays).toBe(7);
    for (const value of ['0', '-1', 'abc']) {
      expect(() => loadConfig({ ...env, DATA_RETENTION_DAYS: value })).toThrow(/DATA_RETENTION_DAYS/);
    }
  });
});
