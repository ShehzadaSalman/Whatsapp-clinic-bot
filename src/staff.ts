import type { FetchLike } from './ai';
import type { AppConfig } from './config';
import { findUserByWaId, getConversation, recordOutbound, type Db } from './db';
import type { Logger } from './logger';
import { isWithinCustomerWindow } from './time';
import type { User } from './types';
import type { WhatsAppTransport } from './whatsapp';

/**
 * Alerts staff that a conversation needs a human. It never includes message
 * contents or the customer's phone number. Failures are logged and swallowed:
 * a notification outage must never un-pause the bot or lose customer data.
 */
export class StaffNotifier {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly db: Db,
    private readonly transport: WhatsAppTransport,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    options: { fetchImpl?: FetchLike } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async notifyHandover(user: User, reason: string, nowMs: number): Promise<void> {
    const customerRef = `U${user.id}`;
    const language = getConversation(this.db, user.id, nowMs).language;
    const configured = Boolean(this.config.staff.whatsappNumber || this.config.staff.alertWebhookUrl);

    this.logger.warn('human_handover_triggered', {
      customerRef,
      reason,
      autoRepliesPaused: true,
      channelsConfigured: configured,
    });

    if (!configured) {
      this.logger.error('staff_notification_unconfigured', {
        customerRef,
        reason,
        message: 'Conversation is paused, but no staff channel is configured. Set STAFF_ALERT_WEBHOOK_URL and/or STAFF_WHATSAPP_NUMBER.',
      });
      return;
    }

    const jobs: Array<Promise<void>> = [];
    if (this.config.staff.alertWebhookUrl) jobs.push(this.sendWebhook(customerRef, reason, language, nowMs));
    if (this.config.staff.whatsappNumber) {
      jobs.push(this.sendStaffWhatsApp(user, customerRef, reason, language, nowMs));
    }
    await Promise.allSettled(jobs);
  }

  private async sendWebhook(customerRef: string, reason: string, language: string, nowMs: number): Promise<void> {
    const url = this.config.staff.alertWebhookUrl!;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.config.staff.alertWebhookToken) {
      headers.authorization = `Bearer ${this.config.staff.alertWebhookToken}`;
    }
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          event: 'human_handover_required',
          customerRef,
          reason,
          language,
          at: new Date(nowMs).toISOString(),
          autoRepliesPaused: true,
          note: 'Open WhatsApp Manager or the WhatsApp Business app to view and answer this chat.',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        this.logger.error('staff_webhook_failed', { customerRef, reason, httpStatus: response.status });
      } else {
        this.logger.info('staff_webhook_sent', { customerRef, reason, httpStatus: response.status });
      }
    } catch (error: any) {
      this.logger.error('staff_webhook_failed', { customerRef, reason, error: error?.name ?? 'Error' });
    }
  }

  private async sendStaffWhatsApp(
    user: User,
    customerRef: string,
    reason: string,
    language: string,
    nowMs: number,
  ): Promise<void> {
    const staffNumber = this.config.staff.whatsappNumber!;
    const recipient = { waId: staffNumber };
    const staffUser = findUserByWaId(this.db, staffNumber);
    const insideWindow = isWithinCustomerWindow(staffUser?.lastInboundAt ?? null, nowMs);
    const template = this.config.whatsapp.staffHandoverTemplate;

    try {
      if (insideWindow) {
        const text =
          `Human handover needed\nCustomer: ${customerRef}\nReason: ${reason}\n` +
          `Auto-replies are paused. Open WhatsApp Manager or the WhatsApp Business app to view and reply.`;
        const sent = await this.transport.sendText(recipient, text);
        recordOutbound(this.db, { wamid: sent.wamid, userId: staffUser?.id ?? null, kind: 'staff_alert_text' }, nowMs);
        this.logger.info('staff_whatsapp_alert_sent', { customerRef, reason, mode: 'text' });
      } else {
        const sent = await this.transport.sendTemplate(recipient, template.name, template.language, [
          customerRef,
          reason,
        ]);
        recordOutbound(
          this.db,
          { wamid: sent.wamid, userId: staffUser?.id ?? null, kind: 'staff_alert_template' },
          nowMs,
        );
        this.logger.info('staff_whatsapp_alert_sent', { customerRef, reason, mode: 'template' });
      }
    } catch (error: any) {
      this.logger.error('staff_whatsapp_alert_failed', {
        customerRef,
        reason,
        code: error?.code ?? null,
        httpStatus: error?.httpStatus ?? null,
      });
    }
  }
}
