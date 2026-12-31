import type { AppConfig } from './config';
import { getConversation, recordOutbound, type Db } from './db';
import type { Logger } from './logger';
import { isWithinCustomerWindow } from './time';
import type { OutgoingMessage, User } from './types';
import { WhatsAppApiError, type OutgoingRecipient, type WhatsAppTransport } from './whatsapp';

export interface CustomerMessenger {
  sendReply(user: User, message: OutgoingMessage, nowMs: number): Promise<void>;
}

/**
 * Enforces Meta's 24-hour customer service window. Replies are free-form only
 * while the window is open; otherwise only an approved template is sent.
 */
export class MessagingService implements CustomerMessenger {
  constructor(
    private readonly db: Db,
    private readonly transport: WhatsAppTransport,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  async sendReply(user: User, message: OutgoingMessage, nowMs: number): Promise<void> {
    const recipient: OutgoingRecipient = { waId: user.waId, bsuid: user.bsuid };
    const template = this.config.whatsapp.outsideWindowTemplate;

    if (isWithinCustomerWindow(user.lastInboundAt, nowMs)) {
      try {
        const sent =
          typeof message === 'string'
            ? await this.transport.sendText(recipient, message)
            : await this.transport.sendInteractive(recipient, message);
        recordOutbound(this.db, { wamid: sent.wamid, userId: user.id, kind: 'reply' }, nowMs);
        return;
      } catch (error) {
        // 131047 means Meta considers the window closed even if our clock says otherwise.
        // Fall back to an approved template; every other error is propagated.
        if (!(error instanceof WhatsAppApiError) || error.code !== 131047) throw error;
        this.logger.warn('freeform_rejected_window_closed_falling_back_to_template', {
          userId: user.id,
          code: error.code,
        });
      }
    } else {
      this.logger.info('freeform_suppressed_outside_customer_window', {
        userId: user.id,
        template: template.name,
      });
    }

    const sent = await this.transport.sendTemplate(recipient, template.name, template.language, []);
    recordOutbound(this.db, { wamid: sent.wamid, userId: user.id, kind: 'outside_window_template' }, nowMs);
  }
}

export function recipientForUser(user: User): OutgoingRecipient {
  return { waId: user.waId, bsuid: user.bsuid };
}

export function languageForUser(db: Db, userId: number, nowMs: number): string {
  return getConversation(db, userId, nowMs).language;
}
