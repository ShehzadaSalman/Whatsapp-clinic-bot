import type { FetchLike } from './ai';
import type { Logger } from './logger';
import type { InteractiveMessage } from './types';

export interface OutgoingRecipient {
  waId?: string | null;
  bsuid?: string | null;
}

export interface SendResult {
  wamid: string;
}

export interface WhatsAppTransport {
  sendText(recipient: OutgoingRecipient, text: string): Promise<SendResult>;
  sendInteractive(recipient: OutgoingRecipient, message: InteractiveMessage): Promise<SendResult>;
  sendTemplate(
    recipient: OutgoingRecipient,
    name: string,
    language: string,
    bodyParams?: string[],
  ): Promise<SendResult>;
}

export interface WhatsAppClientConfig {
  token: string;
  phoneNumberId: string;
  apiVersion: string;
  maxRetries: number;
  retryBaseDelayMs: number;
}

export class WhatsAppApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly code: number | null,
    readonly subcode: number | null,
    readonly details: string | null,
    readonly traceId: string | null,
  ) {
    super(message);
    this.name = 'WhatsAppApiError';
  }
}

/** Errors that Meta documents as temporary / safe to retry. 131031 is never here. */
const RETRYABLE_CODES = new Set([1, 2, 4, 131000, 131016, 130429, 80007, 131056, 133004]);

export function isRetryableWhatsAppError(error: unknown): boolean {
  if (!(error instanceof WhatsAppApiError)) return true; // network failure, timeout, DNS
  if (error.code === 131031) return false;
  if (error.code !== null && RETRYABLE_CODES.has(error.code)) return true;
  return error.httpStatus === 429 || error.httpStatus >= 500;
}

/** Meta's documented limits. Exceeding any of them rejects the whole message. */
export const INTERACTIVE_LIMITS = {
  buttons: 3,
  buttonTitle: 20,
  buttonsBody: 1024,
  rows: 10,
  rowTitle: 24,
  rowDescription: 72,
  sectionTitle: 24,
  listBody: 4096,
} as const;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

export function interactivePayload(message: InteractiveMessage): Record<string, unknown> {
  if (message.type === 'buttons') {
    return {
      type: 'button',
      body: { text: clip(message.body, INTERACTIVE_LIMITS.buttonsBody) },
      action: {
        buttons: message.buttons.slice(0, INTERACTIVE_LIMITS.buttons).map(({ id, title }) => ({
          type: 'reply',
          reply: { id, title: clip(title, INTERACTIVE_LIMITS.buttonTitle) },
        })),
      },
    };
  }
  return {
    type: 'list',
    body: { text: clip(message.body, INTERACTIVE_LIMITS.listBody) },
    action: {
      button: clip(message.button, INTERACTIVE_LIMITS.buttonTitle),
      sections: [
        {
          title: clip(message.button, INTERACTIVE_LIMITS.sectionTitle),
          rows: message.rows.slice(0, INTERACTIVE_LIMITS.rows).map(({ id, title, description }) => ({
            id,
            title: clip(title, INTERACTIVE_LIMITS.rowTitle),
            ...(description ? { description: clip(description, INTERACTIVE_LIMITS.rowDescription) } : {}),
          })),
        },
      ],
    },
  };
}

export class WhatsAppClient implements WhatsAppTransport {
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: WhatsAppClientConfig,
    private readonly logger: Logger,
    options: { fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  sendText(recipient: OutgoingRecipient, text: string): Promise<SendResult> {
    const target = this.recipientFields(recipient);
    return this.sendWithRetry('text', {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...target,
      type: 'text',
      text: { body: text, preview_url: false },
    });
  }

  sendInteractive(recipient: OutgoingRecipient, message: InteractiveMessage): Promise<SendResult> {
    const target = this.recipientFields(recipient);
    return this.sendWithRetry('interactive', {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...target,
      type: 'interactive',
      interactive: interactivePayload(message),
    });
  }

  sendTemplate(
    recipient: OutgoingRecipient,
    name: string,
    language: string,
    bodyParams: string[] = [],
  ): Promise<SendResult> {
    const target = this.recipientFields(recipient);
    const template: Record<string, unknown> = { name, language: { code: language } };
    if (bodyParams.length > 0) {
      template.components = [
        {
          type: 'body',
          parameters: bodyParams.map((text) => ({ type: 'text', text })),
        },
      ];
    }
    return this.sendWithRetry('template', {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...target,
      type: 'template',
      template,
    });
  }

  private recipientFields(recipient: OutgoingRecipient): { to: string } | { recipient: string } {
    const waId = recipient.waId?.replace(/\D/g, '');
    if (waId) return { to: waId };
    const bsuid = recipient.bsuid?.trim();
    if (bsuid) return { recipient: bsuid };
    // This is a programming error, not something Meta can retry.
    throw new WhatsAppApiError('No recipient identifier available', 0, null, null, null, null);
  }

  private async sendWithRetry(kind: 'text' | 'interactive' | 'template', payload: Record<string, unknown>): Promise<SendResult> {
    const url = `https://graph.facebook.com/${this.config.apiVersion}/${this.config.phoneNumberId}/messages`;
    const maxRetries = Math.max(0, this.config.maxRetries);

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await this.sendOnce(url, payload);
      } catch (error) {
        const apiError = error instanceof WhatsAppApiError ? error : null;

        if (apiError?.code === 131031) {
          // Account restricted/disabled. Retrying cannot help and may worsen policy standing.
          this.logger.critical('whatsapp_131031_account_restricted', {
            kind,
            httpStatus: apiError.httpStatus,
            code: apiError.code,
            subcode: apiError.subcode,
            traceId: apiError.traceId,
            attempt: attempt + 1,
            retried: false,
            action: 'Check WhatsApp Manager > Account Health / Policy Enforcement; do not retry automatically',
          });
          throw apiError;
        }

        if (apiError) {
          this.logger.warn('whatsapp_send_failed', {
            kind,
            attempt: attempt + 1,
            httpStatus: apiError.httpStatus,
            code: apiError.code,
            subcode: apiError.subcode,
            traceId: apiError.traceId,
            retryable: isRetryableWhatsAppError(apiError),
          });
        } else {
          this.logger.warn('whatsapp_send_network_error', {
            kind,
            attempt: attempt + 1,
            error: (error as any)?.name ?? 'Error',
            retryable: true,
          });
        }

        if (!isRetryableWhatsAppError(error) || attempt >= maxRetries) {
          if (apiError && apiError.code !== 131031) {
            this.logger.error('whatsapp_send_gave_up', {
              kind,
              attempts: attempt + 1,
              code: apiError.code,
              subcode: apiError.subcode,
              traceId: apiError.traceId,
            });
          }
          throw error;
        }

        const delay = this.config.retryBaseDelayMs * 2 ** attempt;
        this.logger.info('whatsapp_send_retry_scheduled', { kind, attempt: attempt + 1, delayMs: delay });
        if (delay > 0) await this.sleep(delay);
      }
    }

    // Unreachable: the loop either returns or throws.
    throw new WhatsAppApiError('Send failed', 0, null, null, null, null);
  }

  private async sendOnce(url: string, payload: Record<string, unknown>): Promise<SendResult> {
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    const raw = await response.text();
    let data: any = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }

    if (!response.ok) {
      const error = data?.error ?? {};
      const code = typeof error.code === 'number' ? error.code : null;
      const subcode = typeof error.error_subcode === 'number' ? error.error_subcode : null;
      const details =
        typeof error.error_data?.details === 'string'
          ? error.error_data.details
          : typeof error.message === 'string'
            ? error.message
            : null;
      throw new WhatsAppApiError(
        typeof error.message === 'string' ? error.message : `WhatsApp API returned HTTP ${response.status}`,
        response.status,
        code,
        subcode,
        details,
        typeof error.fbtrace_id === 'string' ? error.fbtrace_id : null,
      );
    }

    const wamid = data?.messages?.[0]?.id;
    if (typeof wamid !== 'string' || !wamid) {
      throw new WhatsAppApiError('WhatsApp API response did not include a message id', response.status, null, null, null, null);
    }
    return { wamid };
  }
}
