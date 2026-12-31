import type { Db } from './db';
import type { Logger } from './logger';

export const DEFAULT_RETENTION_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface RetentionResult {
  retentionDays: number;
  cutoffMs: number;
  conversationsDeleted: number;
  processedMessagesDeleted: number;
  outboundMessagesDeleted: number;
  contactsDeleted: number;
}

export function retentionCutoffMs(nowMs: number, retentionDays: number): number {
  if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0) {
    throw new Error('retentionDays must be a positive integer');
  }
  return nowMs - retentionDays * DAY_MS;
}

/**
 * Permanently deletes chat data older than the retention window. Appointments
 * are never deleted, and neither is the contact row of anyone who has one,
 * because the booking needs it.
 *
 * Message IDs and delivery statuses expire by their own age. A conversation
 * expires once neither it nor its customer has been active in the window; the
 * customer check matters for chats paused for staff, where inbound messages do
 * not update the conversation row. Only aggregate counts are returned so
 * callers can log safely.
 */
export function purgeExpiredChats(db: Db, nowMs: number, retentionDays: number): RetentionResult {
  const cutoffMs = retentionCutoffMs(nowMs, retentionDays);
  const tx = db.transaction((): RetentionResult => {
    const processedMessagesDeleted = db
      .prepare('DELETE FROM processed_messages WHERE received_at <= ?')
      .run(cutoffMs).changes;
    const outboundMessagesDeleted = db
      .prepare('DELETE FROM outbound_messages WHERE MAX(created_at, updated_at) <= ?')
      .run(cutoffMs).changes;
    const conversationsDeleted = db
      .prepare(
        `DELETE FROM conversations
         WHERE updated_at <= ?
           AND user_id IN (SELECT id FROM users WHERE MAX(updated_at, COALESCE(last_inbound_at, 0)) <= ?)`,
      )
      .run(cutoffMs, cutoffMs).changes;
    // Deleting a user cascades, so only remove contacts with nothing left to keep.
    const contactsDeleted = db
      .prepare(
        `DELETE FROM users
         WHERE MAX(updated_at, COALESCE(last_inbound_at, 0)) <= ?
           AND NOT EXISTS (SELECT 1 FROM appointments WHERE user_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM conversations WHERE user_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM processed_messages WHERE user_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM outbound_messages WHERE user_id = users.id)`,
      )
      .run(cutoffMs).changes;
    return {
      retentionDays,
      cutoffMs,
      conversationsDeleted,
      processedMessagesDeleted,
      outboundMessagesDeleted,
      contactsDeleted,
    };
  });
  return tx();
}

export interface RetentionJobOptions {
  db: Db;
  logger: Logger;
  retentionDays: number;
  intervalMs?: number;
  now?: () => number;
}

export interface RetentionJob {
  stop(): void;
  runNow(): RetentionResult | null;
}

/**
 * Runs the purge once at startup and then on an unref'd interval. Failures are
 * logged without identifiers and never crash the server.
 */
export function startRetentionJob(options: RetentionJobOptions): RetentionJob {
  const {
    db,
    logger,
    retentionDays,
    intervalMs = RETENTION_INTERVAL_MS,
    now = () => Date.now(),
  } = options;
  let stopped = false;

  const runNow = (): RetentionResult | null => {
    if (stopped) return null;
    try {
      const result = purgeExpiredChats(db, now(), retentionDays);
      logger.info('retention_purge_completed', {
        retentionDays: result.retentionDays,
        cutoff: new Date(result.cutoffMs).toISOString(),
        conversationsDeleted: result.conversationsDeleted,
        processedMessagesDeleted: result.processedMessagesDeleted,
        outboundMessagesDeleted: result.outboundMessagesDeleted,
        contactsDeleted: result.contactsDeleted,
      });
      return result;
    } catch (error: any) {
      logger.error('retention_purge_failed', { error: error?.name ?? 'Error' });
      return null;
    }
  };

  runNow();
  const timer = setInterval(runNow, intervalMs);
  timer.unref?.();

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
    runNow,
  };
}
