import path from 'node:path';
import type { AiClient, FetchLike } from '../src/ai';
import { createApp } from '../src/app';
import { loadClinicConfig, type AppConfig } from '../src/config';
import { getConversation, openDatabase, type Db } from '../src/db';
import { ConversationEngine } from '../src/engine';
import { Logger } from '../src/logger';
import { MessagingService } from '../src/messaging';
import {
  WebhookProcessor,
  type WebhookContact,
  type WebhookMessage,
  type WebhookPayload,
} from '../src/processor';
import { StaffNotifier } from '../src/staff';
import type { AiAnalysis, AiAnalyzeInput, HandleResult } from '../src/types';
import { WhatsAppClient } from '../src/whatsapp';

export const TEST_NOW = Date.UTC(2026, 0, 5, 4, 0, 0); // Mon 5 Jan 2026, 09:00 Asia/Karachi
export const TUESDAY_10AM = Date.UTC(2026, 0, 6, 5, 0, 0); // Tue 6 Jan 2026, 10:00 Asia/Karachi
export const TUESDAY_9AM = Date.UTC(2026, 0, 6, 4, 0, 0);

export type AiResponse =
  | Partial<AiAnalysis>
  | Error
  | ((input: AiAnalyzeInput) => Partial<AiAnalysis> | Error);

const BASE_ANALYSIS: Omit<AiAnalysis, 'language'> = {
  intent: 'other',
  name: null,
  service: null,
  reason: null,
  date: null,
  time: null,
  selected_slot: null,
  appointment_choice: null,
  reply: null,
  needs_handover: false,
  handover_reason: null,
  emergency: false,
  faq_topic: null,
};

export class FakeAi implements AiClient {
  readonly queue: AiResponse[] = [];
  readonly inputs: AiAnalyzeInput[] = [];

  enqueue(response: AiResponse): void {
    this.queue.push(response);
  }

  async analyze(input: AiAnalyzeInput): Promise<AiAnalysis> {
    this.inputs.push(input);
    const next = this.queue.shift();
    if (next === undefined) throw new Error('FakeAi queue is empty');
    const value = typeof next === 'function' ? next(input) : next;
    if (value instanceof Error) throw value;
    return { ...BASE_ANALYSIS, language: input.languageHint, ...value };
  }
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

export interface QueuedFetchResponse {
  status?: number;
  body?: any;
}

function response(status: number, body: any): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fake fetch that serves both the WhatsApp Graph API and the staff webhook. */
export class FakeFetch {
  readonly calls: FetchCall[] = [];
  readonly whatsappQueue: Array<QueuedFetchResponse | Error> = [];
  readonly staffQueue: Array<QueuedFetchResponse | Error> = [];
  private wamidCounter = 0;

  readonly fetchImpl: FetchLike = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let parsedBody: any = null;
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    this.calls.push({ url, method: init?.method ?? 'GET', headers, body: parsedBody });

    let queue: Array<QueuedFetchResponse | Error>;
    if (url.startsWith('https://graph.facebook.com/')) queue = this.whatsappQueue;
    else if (url.startsWith('https://staff.example.test/')) queue = this.staffQueue;
    else throw new Error(`Unexpected fetch URL in test: ${url}`);

    const queued = queue.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return response(queued.status ?? 200, queued.body ?? {});

    if (url.startsWith('https://graph.facebook.com/')) {
      return response(200, { messages: [{ id: `wamid.out.${++this.wamidCounter}` }] });
    }
    return response(200, { ok: true });
  }) as FetchLike;

  whatsappBodies(): any[] {
    return this.calls.filter((call) => call.url.startsWith('https://graph.facebook.com/')).map((call) => call.body);
  }

  staffCalls(): FetchCall[] {
    return this.calls.filter((call) => call.url.startsWith('https://staff.example.test/'));
  }
}

export class TestClock {
  constructor(public nowMs: number = TEST_NOW) {}
  now = (): number => this.nowMs;
  advance(ms: number): void {
    this.nowMs += ms;
  }
}

export function makeConfig(
  overrides: { staffWhatsappNumber?: string | null; staffWebhookUrl?: string | null; maxRetries?: number } = {},
): AppConfig {
  const clinic = loadClinicConfig(path.resolve(process.cwd(), 'clinic.config.json'));
  const staffWebhookUrl =
    overrides.staffWebhookUrl === undefined ? 'https://staff.example.test/handover' : overrides.staffWebhookUrl;
  return {
    port: 3000,
    host: '127.0.0.1',
    dbPath: ':memory:',
    logLevel: 'debug',
    retentionDays: 30,
    clinic,
    whatsapp: {
      token: 'test-whatsapp-token',
      phoneNumberId: '1464380190100221',
      wabaId: '1713486973899780',
      appSecret: 'test-app-secret',
      verifyToken: 'test-verify-token',
      apiVersion: 'v25.0',
      maxRetries: overrides.maxRetries ?? 3,
      retryBaseDelayMs: 0,
      outsideWindowTemplate: { name: 'clinic_update', language: 'en_US' },
      staffHandoverTemplate: { name: 'staff_handover', language: 'en_US' },
    },
    staff: {
      whatsappNumber: overrides.staffWhatsappNumber ?? null,
      alertWebhookUrl: staffWebhookUrl,
      alertWebhookToken: 'staff-secret-token',
    },
    ai: {
      provider: 'openai',
      apiKey: 'test-ai-key',
      model: 'test-model',
      baseUrl: 'https://ai.example.test/v1',
    },
  };
}

export interface HarnessOptions {
  ai?: FakeAi;
  /** Use a different analyzer for the engine while keeping the fake queue for other tests (e.g. LocalAiClient). */
  engineAi?: AiClient;
  staffWhatsappNumber?: string | null;
  staffWebhookUrl?: string | null;
  maxRetries?: number;
}

export class Harness {
  readonly db: Db;
  readonly config: AppConfig;
  readonly logs: string[] = [];
  readonly logger: Logger;
  readonly ai: FakeAi;
  readonly fakeFetch = new FakeFetch();
  readonly clock = new TestClock();
  readonly whatsapp: WhatsAppClient;
  readonly messenger: MessagingService;
  readonly notifier: StaffNotifier;
  readonly engine: ConversationEngine;
  readonly processor: WebhookProcessor;
  readonly app: ReturnType<typeof createApp>;
  readonly defaultFrom = '923001234567';
  private inboundCounter = 0;

  constructor(options: HarnessOptions = {}) {
    this.ai = options.ai ?? new FakeAi();
    this.config = makeConfig({
      staffWhatsappNumber: options.staffWhatsappNumber,
      staffWebhookUrl: options.staffWebhookUrl,
      maxRetries: options.maxRetries,
    });
    this.logger = new Logger('debug', (line) => this.logs.push(line));
    this.db = openDatabase(':memory:');
    this.whatsapp = new WhatsAppClient(
      {
        token: this.config.whatsapp.token,
        phoneNumberId: this.config.whatsapp.phoneNumberId,
        apiVersion: this.config.whatsapp.apiVersion,
        maxRetries: this.config.whatsapp.maxRetries,
        retryBaseDelayMs: 0,
      },
      this.logger,
      { fetchImpl: this.fakeFetch.fetchImpl, sleep: async () => undefined },
    );
    this.messenger = new MessagingService(this.db, this.whatsapp, this.config, this.logger);
    this.notifier = new StaffNotifier(this.db, this.whatsapp, this.config, this.logger, {
      fetchImpl: this.fakeFetch.fetchImpl,
    });
    this.engine = new ConversationEngine({
      db: this.db,
      ai: options.engineAi ?? this.ai,
      clinic: this.config.clinic,
      logger: this.logger,
    });
    this.processor = new WebhookProcessor({
      db: this.db,
      engine: this.engine,
      messenger: this.messenger,
      notifier: this.notifier,
      logger: this.logger,
      now: this.clock.now,
    });
    this.app = createApp({ config: this.config, processor: this.processor, logger: this.logger });
  }

  nextMessageId(): string {
    this.inboundCounter += 1;
    return `wamid.in.${this.inboundCounter}`;
  }

  async inbound(
    message: WebhookMessage,
    aiResponse?: AiResponse,
    contacts?: WebhookContact[],
  ): Promise<WebhookPayload> {
    if (aiResponse !== undefined) this.ai.enqueue(aiResponse);
    const payload: WebhookPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '1713486973899780',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                contacts: contacts ?? [],
                messages: [message],
              },
            },
          ],
        },
      ],
    };
    this.processor.enqueue(payload);
    await this.processor.waitForIdle();
    return payload;
  }

  async text(
    text: string,
    aiResponse?: AiResponse,
    options: { from?: string | null; bsuid?: string | null; parentBsuid?: string | null; id?: string } = {},
  ): Promise<{ message: WebhookMessage; payload: WebhookPayload }> {
    const from = options.from === undefined ? this.defaultFrom : options.from;
    const bsuid = options.bsuid ?? null;
    const contact: WebhookContact = {};
    if (from) contact.wa_id = from;
    if (bsuid) contact.user_id = bsuid;
    if (options.parentBsuid) contact.parent_user_id = options.parentBsuid;
    const message: WebhookMessage = {
      id: options.id ?? this.nextMessageId(),
      timestamp: String(Math.floor(this.clock.nowMs / 1000)),
      type: 'text',
      text: { body: text },
      ...(from ? { from } : {}),
      ...(bsuid ? { from_user_id: bsuid } : {}),
    };
    const payload = await this.inbound(message, aiResponse, [contact]);
    return { message, payload };
  }

  /** Simulates a tap on a reply button or list row, as Meta delivers it. */
  async tap(id: string, title = 'ignored title', options: { from?: string } = {}): Promise<void> {
    const from = options.from ?? this.defaultFrom;
    const kind = this.lastBody()?.interactive?.type === 'list' ? 'list_reply' : 'button_reply';
    await this.inbound(
      {
        id: this.nextMessageId(),
        from,
        type: 'interactive',
        interactive: { type: kind, [kind]: { id, title } },
      },
      undefined,
      [{ wa_id: from }],
    );
  }

  /** The options the customer can tap in the last message, buttons or list rows. */
  options(): Array<{ id: string; title: string; description?: string }> {
    const action = this.lastBody()?.interactive?.action;
    if (action?.buttons) return action.buttons.map((button: any) => button.reply);
    return action?.sections?.flatMap((section: any) => section.rows) ?? [];
  }

  optionId(title: string): string {
    const option = this.options().find((entry) => entry.title === title);
    if (!option) throw new Error(`No option titled ${title}: ${this.options().map((entry) => entry.title).join(', ')}`);
    return option.id;
  }

  async textOnly(message: WebhookMessage, contacts?: WebhookContact[]): Promise<WebhookPayload> {
    return this.inbound(message, undefined, contacts);
  }

  /** Payload with any statuses and no messages. */
  async statuses(statuses: any[], contacts?: WebhookContact[]): Promise<void> {
    const payload: WebhookPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '1713486973899780',
          changes: [
            {
              field: 'messages',
              value: { messaging_product: 'whatsapp', ...(contacts ? { contacts } : {}), statuses },
            },
          ],
        },
      ],
    };
    this.processor.enqueue(payload);
    await this.processor.waitForIdle();
  }

  async deliver(payload: WebhookPayload): Promise<void> {
    this.processor.enqueue(payload);
    await this.processor.waitForIdle();
  }

  whatsappBodies(): any[] {
    return this.fakeFetch.whatsappBodies();
  }

  lastBody(): any {
    const bodies = this.whatsappBodies();
    return bodies[bodies.length - 1];
  }

  lastText(): string {
    const body = this.lastBody();
    if (!body) return '';
    if (body.type === 'text') return body.text?.body ?? '';
    if (body.type === 'interactive') return body.interactive?.body?.text ?? '';
    if (body.type === 'template') return `[template:${body.template?.name}]`;
    return '';
  }

  conversationFor(waId: string = this.defaultFrom) {
    const row = this.db.prepare('SELECT id FROM users WHERE wa_id = ?').get(waId) as any;
    if (!row) throw new Error(`No user for ${waId}`);
    return getConversation(this.db, row.id, this.clock.nowMs);
  }

  async handleTextDirect(userId: number, text: string, aiResponse: AiResponse): Promise<HandleResult> {
    this.ai.enqueue(aiResponse);
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as any;
    const user = {
      id: row.id,
      waId: row.wa_id,
      bsuid: row.bsuid,
      parentBsuid: row.parent_bsuid,
      lastInboundAt: row.last_inbound_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return this.engine.handleText(user, text, this.clock.nowMs);
  }

  close(): void {
    this.db.close();
  }
}

export function whatsappErrorBody(code: number, message: string, details?: string): any {
  return {
    error: {
      message,
      type: 'OAuthException',
      code,
      error_subcode: 1234,
      fbtrace_id: 'TRACE123',
      error_data: details ? { details } : undefined,
    },
  };
}
