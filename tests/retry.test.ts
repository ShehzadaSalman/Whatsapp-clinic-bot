import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Logger } from '../src/logger';
import { WhatsAppApiError, WhatsAppClient } from '../src/whatsapp';
import { FakeFetch, whatsappErrorBody } from './helpers';

describe('WhatsApp send retries and 131031 handling', () => {
  let fake: FakeFetch;
  let logs: string[];
  let sleeps: number[];

  function makeClient(maxRetries = 3, retryBaseDelayMs = 0): WhatsAppClient {
    const logger = new Logger('debug', (line) => logs.push(line));
    return new WhatsAppClient(
      {
        token: 'secret-token',
        phoneNumberId: '1464380190100221',
        apiVersion: 'v25.0',
        maxRetries,
        retryBaseDelayMs,
      },
      logger,
      {
        fetchImpl: fake.fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
  }

  beforeEach(() => {
    fake = new FakeFetch();
    logs = [];
    sleeps = [];
  });

  afterEach(() => {
    // Tests assert no secret leaks through logs.
    expect(logs.join('\n')).not.toContain('secret-token');
  });

  it('retries an HTTP 500 temporary failure and succeeds', async () => {
    fake.whatsappQueue.push({ status: 500, body: whatsappErrorBody(131000, 'Something went wrong') });
    const client = makeClient(3, 25);

    const result = await client.sendText({ waId: '923001234567' }, 'hello');
    expect(result.wamid).toBe('wamid.out.1');
    expect(fake.whatsappBodies()).toHaveLength(2);
    expect(sleeps).toEqual([25]);
    expect(logs.some((line) => line.includes('whatsapp_send_retry_scheduled'))).toBe(true);
  });

  it('retries documented temporary error codes such as 130429', async () => {
    fake.whatsappQueue.push({ status: 400, body: whatsappErrorBody(130429, 'Rate limit hit') });
    const client = makeClient(3, 0);

    const result = await client.sendText({ waId: '923001234567' }, 'hello');
    expect(result.wamid).toBe('wamid.out.1');
    expect(fake.whatsappBodies()).toHaveLength(2);
  });

  it('retries a network failure and then succeeds', async () => {
    fake.whatsappQueue.push(new Error('socket hang up'));
    const client = makeClient(3, 0);

    const result = await client.sendText({ waId: '923001234567' }, 'hello');
    expect(result.wamid).toBe('wamid.out.1');
    expect(fake.whatsappBodies()).toHaveLength(2);
    expect(logs.some((line) => line.includes('whatsapp_send_network_error'))).toBe(true);
  });

  it('never retries error 131031 and logs it as critical', async () => {
    fake.whatsappQueue.push({
      status: 403,
      body: whatsappErrorBody(131031, 'Account restricted', 'Account is restricted from messaging.'),
    });
    const client = makeClient(3, 0);

    await expect(client.sendText({ waId: '923001234567' }, 'hello')).rejects.toBeInstanceOf(WhatsAppApiError);

    expect(fake.whatsappBodies()).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
    const critical = logs.find((line) => line.includes('whatsapp_131031_account_restricted'));
    expect(critical).toBeDefined();
    expect(critical).toContain('CRITICAL');
    expect(critical).toContain('"retried":false');
    expect(logs.some((line) => line.includes('whatsapp_send_retry_scheduled'))).toBe(false);
  });

  it('does not retry permanent errors such as 131026', async () => {
    fake.whatsappQueue.push({ status: 400, body: whatsappErrorBody(131026, 'Message undeliverable') });
    const client = makeClient(3, 0);

    await expect(client.sendText({ waId: '923001234567' }, 'hello')).rejects.toMatchObject({ code: 131026 });
    expect(fake.whatsappBodies()).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
    expect(logs.some((line) => line.includes('whatsapp_send_gave_up'))).toBe(true);
  });

  it('gives up after the fixed retry limit using exponential backoff', async () => {
    fake.whatsappQueue.push({ status: 503, body: whatsappErrorBody(1, 'Service unavailable') });
    fake.whatsappQueue.push({ status: 503, body: whatsappErrorBody(1, 'Service unavailable') });
    fake.whatsappQueue.push({ status: 503, body: whatsappErrorBody(1, 'Service unavailable') });
    const client = makeClient(2, 25);

    await expect(client.sendText({ waId: '923001234567' }, 'hello')).rejects.toBeInstanceOf(WhatsAppApiError);
    expect(fake.whatsappBodies()).toHaveLength(3); // initial attempt + 2 retries
    expect(sleeps).toEqual([25, 50]);
    expect(logs.filter((line) => line.includes('whatsapp_send_gave_up'))).toHaveLength(1);
  });

  it('builds BSUID recipient payloads for templates too', async () => {
    const client = makeClient();
    await client.sendTemplate({ bsuid: 'PK.template.user' }, 'staff_handover', 'en_US', ['U7', 'human_requested']);

    const body = fake.whatsappBodies()[0];
    expect(body.recipient).toBe('PK.template.user');
    expect(body.to).toBeUndefined();
    expect(body.type).toBe('template');
    expect(body.template).toEqual({
      name: 'staff_handover',
      language: { code: 'en_US' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'U7' },
            { type: 'text', text: 'human_requested' },
          ],
        },
      ],
    });
  });
});
