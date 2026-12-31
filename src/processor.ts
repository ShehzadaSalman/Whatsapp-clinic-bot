import {
  applyStatusUpdate,
  claimMessage,
  findOrCreateUser,
  getConversation,
  pauseForHuman,
  saveConversation,
  touchLastInbound,
  type Db,
  type Identity,
} from './db';
import type { ConversationEngine } from './engine';
import type { Logger } from './logger';
import type { CustomerMessenger } from './messaging';
import type { StaffNotifier } from './staff';
import type { HandleResult, OutgoingMessage, User } from './types';

export interface WebhookContact {
  wa_id?: string;
  user_id?: string;
  parent_user_id?: string;
  profile?: { name?: string };
}

export interface WebhookMessage {
  id?: string;
  from?: string;
  from_user_id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  /** Sent when the customer taps a reply button or a list row. */
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
  };
}

export interface WebhookStatusError {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
}

export interface WebhookStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  recipient_id?: string;
  errors?: WebhookStatusError[];
  fbtrace_id?: string;
}

export interface WebhookValue {
  messaging_product?: string;
  contacts?: WebhookContact[];
  messages?: WebhookMessage[];
  statuses?: WebhookStatus[];
}

export interface WebhookChange {
  field?: string;
  value?: WebhookValue;
}

export interface WebhookEntry {
  id?: string;
  changes?: WebhookChange[];
}

export interface WebhookPayload {
  object?: string;
  entry?: WebhookEntry[];
}

export interface ProcessorDeps {
  db: Db;
  engine: ConversationEngine;
  messenger: CustomerMessenger;
  notifier: StaffNotifier;
  logger: Logger;
  now: () => number;
}

/** Profile names are free text; keep only ones that could be a person's name. */
function usableProfileName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  return /^\p{L}[\p{L}\p{M} .'’-]{1,59}$/u.test(name) ? name : null;
}

/**
 * Processes webhook payloads in the background. Enqueued payloads run in
 * arrival order; each webhook's messages are handled sequentially, which
 * keeps one customer's flow deterministic.
 */
export class WebhookProcessor {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ProcessorDeps) {}

  /** Fire-and-forget from the HTTP handler so Meta gets an immediate 200. */
  enqueue(payload: WebhookPayload): void {
    this.chain = this.chain.then(async () => {
      try {
        await this.processPayload(payload);
      } catch (error: any) {
        this.deps.logger.error('webhook_processing_failed', { error: error?.name ?? 'Error' });
      }
    });
  }

  /** Test helper: resolves once all enqueued payloads have been processed. */
  waitForIdle(): Promise<void> {
    return this.chain;
  }

  async processPayload(payload: WebhookPayload): Promise<void> {
    const nowMs = this.deps.now();
    const entries = Array.isArray(payload?.entry) ? payload.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        if (change?.field && change.field !== 'messages') {
          this.deps.logger.debug('webhook_change_ignored', { field: change.field });
          continue;
        }
        const value = change?.value ?? {};
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        const messages = Array.isArray(value.messages) ? value.messages : [];
        const contacts = Array.isArray(value.contacts) ? value.contacts : [];

        for (const status of statuses) this.processStatus(status, nowMs);
        for (const message of messages) {
          try {
            await this.processMessage(message, contacts, nowMs);
          } catch (error: any) {
            this.deps.logger.error('inbound_processing_failed', {
              messageId: typeof message?.id === 'string' ? message.id : null,
              error: error?.name ?? 'Error',
            });
          }
        }
      }
    }
  }

  private contactFor(message: WebhookMessage, contacts: WebhookContact[]): WebhookContact | undefined {
    const matched = contacts.find(
      (contact) =>
        (message.from && contact.wa_id === message.from) ||
        (message.from_user_id && contact.user_id === message.from_user_id),
    );
    if (matched) return matched;
    return contacts.length === 1 ? contacts[0] : undefined;
  }

  private async processMessage(
    message: WebhookMessage,
    contacts: WebhookContact[],
    nowMs: number,
  ): Promise<void> {
    const { db, engine, messenger, notifier, logger } = this.deps;
    const messageId = typeof message?.id === 'string' && message.id ? message.id : null;
    if (!messageId) {
      logger.warn('inbound_without_message_id_ignored');
      return;
    }

    const contact = this.contactFor(message, contacts);
    const identity: Identity = {
      waId: message.from ?? contact?.wa_id ?? null,
      bsuid: message.from_user_id ?? contact?.user_id ?? null,
      parentBsuid: contact?.parent_user_id ?? null,
    };
    if (!identity.waId && !identity.bsuid) {
      logger.warn('inbound_without_identity_ignored', { messageId });
      return;
    }

    let user: User = findOrCreateUser(db, identity, nowMs);
    if (!claimMessage(db, messageId, user.id, nowMs)) {
      logger.info('inbound_duplicate_ignored', { userId: user.id, messageId });
      return;
    }

    touchLastInbound(db, user.id, nowMs);
    user = { ...user, lastInboundAt: nowMs, updatedAt: nowMs };

    const conversation = getConversation(db, user.id, nowMs);
    if (conversation.mode === 'human') {
      logger.info('inbound_auto_reply_paused', { userId: user.id, handoverReason: conversation.handoverReason });
      return;
    }

    if (contact?.profile) {
      const profileName = usableProfileName(contact.profile.name);
      if (profileName !== conversation.profileName) saveConversation(db, user.id, { profileName }, nowMs);
    }

    const isText = message.type === 'text' && typeof message.text?.body === 'string';
    logger.info('inbound_message_received', {
      userId: user.id,
      messageId,
      type: typeof message.type === 'string' ? message.type : 'unknown',
      hasPhone: Boolean(user.waId),
      hasBsuid: Boolean(user.bsuid),
    });

    const optionId =
      message.type === 'interactive'
        ? (message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id)
        : undefined;

    let result: HandleResult;
    if (typeof optionId === 'string') {
      result = engine.handleTap(user, optionId, nowMs);
    } else if (isText) {
      result = await engine.handleText(user, message.text!.body!, nowMs);
    } else {
      result = engine.handleUnsupported(user, nowMs);
    }

    if (result.handover) {
      pauseForHuman(db, user.id, result.handover.reason, nowMs);
      const notify = notifier.notifyHandover(user, result.handover.reason, nowMs);
      await Promise.all([this.sendReplies(user, result.replies, nowMs), notify]);
      return;
    }

    await this.sendReplies(user, result.replies, nowMs);
  }

  private async sendReplies(user: User, replies: OutgoingMessage[], nowMs: number): Promise<void> {
    for (const message of replies) {
      try {
        await this.deps.messenger.sendReply(user, message, nowMs);
      } catch (error: any) {
        // Never log the reply text or the recipient. An outbound failure must
        // not stop later replies or prevent the handover pause/notification.
        this.deps.logger.error('reply_send_failed', {
          userId: user.id,
          code: error?.code ?? null,
          httpStatus: error?.httpStatus ?? null,
          error: error?.name ?? 'Error',
        });
      }
    }
  }

  /** Status webhooks are recorded, never replied to and never retried here. */
  private processStatus(status: WebhookStatus, nowMs: number): void {
    const { db, logger } = this.deps;
    if (typeof status?.id !== 'string' || !status.id || typeof status.status !== 'string' || !status.status) {
      logger.warn('status_without_id_or_state_ignored');
      return;
    }

    const firstError = Array.isArray(status.errors) ? status.errors[0] : undefined;
    const code = typeof firstError?.code === 'number' ? firstError.code : null;
    const title = typeof firstError?.title === 'string' ? firstError.title : null;
    const details =
      typeof firstError?.error_data?.details === 'string'
        ? firstError.error_data.details
        : typeof firstError?.message === 'string'
          ? firstError.message
          : null;

    const result = applyStatusUpdate(
      db,
      {
        wamid: status.id,
        status: status.status,
        errorCode: code,
        errorTitle: title,
        errorDetails: details,
        fbtraceId: typeof status.fbtrace_id === 'string' ? status.fbtrace_id : null,
      },
      nowMs,
    );

    if (status.status === 'failed') {
      if (code === 131031) {
        // Restricted/disabled account: never retry, surface loudly for a human.
        logger.critical('whatsapp_status_failed_131031_account_restricted', {
          code,
          title,
          details,
          fbtraceId: status.fbtrace_id ?? null,
          recorded: result.applied,
          retried: false,
          action: 'Check WhatsApp Manager > Account Health / Policy Enforcement. Do not retry this message.',
        });
      } else {
        logger.error('whatsapp_status_failed', {
          code,
          title,
          details,
          fbtraceId: status.fbtrace_id ?? null,
          errorCount: Array.isArray(status.errors) ? status.errors.length : 0,
          recorded: result.applied,
        });
      }
      return;
    }

    if (result.applied) {
      logger.info('whatsapp_status_updated', { status: status.status, statusRank: result.record.statusRank });
    } else {
      logger.debug('whatsapp_status_not_applied_stale_or_unknown', { status: status.status });
    }
  }
}
