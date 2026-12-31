import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getOutbound } from '../src/db';
import { Harness } from './helpers';

describe('inbound dedupe, unsupported media, BSUID identity and status webhooks', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness();
  });

  afterEach(() => {
    h.close();
  });

  it('processes a retried inbound message ID only once (no duplicate reply)', async () => {
    const first = await h.text('hello', { intent: 'greeting', language: 'en' });
    expect(h.ai.inputs).toHaveLength(1);
    expect(h.whatsappBodies()).toHaveLength(1);

    const contacts = first.payload.entry![0].changes![0].value!.contacts!;
    await h.inbound(first.message, undefined, contacts);

    expect(h.ai.inputs).toHaveLength(1);
    expect(h.whatsappBodies()).toHaveLength(1);
    expect(h.logs.some((line) => line.includes('inbound_duplicate_ignored'))).toBe(true);
  });

  it('tolerates a missing phone number and sends using business-scoped recipient', async () => {
    await h.text('hello', { intent: 'greeting', language: 'en' }, { from: null, bsuid: 'PK.99887766', parentBsuid: 'PK.parent' });

    expect(h.ai.inputs).toHaveLength(1);
    const body = h.lastBody();
    expect(body.to).toBeUndefined();
    expect(body.recipient).toBe('PK.99887766');
    expect(body.to === undefined && body.recipient === undefined).toBe(false);
    expect(h.lastText()).toContain('Candibly Demo Clinic');

    const user = h.db.prepare('SELECT * FROM users').get() as any;
    expect(user.wa_id).toBeNull();
    expect(user.bsuid).toBe('PK.99887766');
    expect(user.parent_bsuid).toBe('PK.parent');
    expect(h.logs.some((line) => line.includes('PK.99887766'))).toBe(false);
  });

  it('reuses the same user when a BSUID-only customer writes again', async () => {
    await h.text('hello', { intent: 'greeting', language: 'en' }, { from: null, bsuid: 'PK.same.user' });
    await h.text('thanks', { intent: 'greeting', language: 'en' }, { from: null, bsuid: 'PK.same.user' });

    const users = h.db.prepare('SELECT * FROM users').all() as any[];
    expect(users).toHaveLength(1);
    expect(users[0].bsuid).toBe('PK.same.user');
    expect(h.whatsappBodies()).toHaveLength(2);
    expect(h.whatsappBodies().every((body) => body.recipient === 'PK.same.user' && body.to === undefined)).toBe(true);
  });

  it('politely asks for text when the customer sends an image, without invoking AI', async () => {
    await h.inbound(
      {
        id: h.nextMessageId(),
        from: h.defaultFrom,
        timestamp: '1767585600',
        type: 'image',
        image: { id: 'media-1', mime_type: 'image/jpeg' },
      },
      undefined,
      [{ wa_id: h.defaultFrom }],
    );

    expect(h.ai.inputs).toHaveLength(0);
    expect(h.whatsappBodies()).toHaveLength(1);
    expect(h.lastText()).toContain('only read text messages');
    expect(h.conversationFor().flow).toBeNull();
  });

  it('records a failed 131031 status with error code/details and never replies or retries it', async () => {
    await h.text('hello', { intent: 'greeting', language: 'en' });
    expect(h.whatsappBodies()).toHaveLength(1);
    const wamid = (h.db.prepare('SELECT wamid FROM outbound_messages').get() as any).wamid as string;
    expect(h.fakeFetch.staffCalls()).toHaveLength(0);

    await h.statuses([
      {
        id: wamid,
        status: 'failed',
        timestamp: '1767585660',
        recipient_id: h.defaultFrom,
        errors: [
          {
            code: 131031,
            title: 'Account restricted',
            message: 'This account is restricted from messaging.',
            error_data: { details: 'The WhatsApp account is restricted due to a policy violation.' },
          },
        ],
      },
    ]);

    // Status events never trigger a customer reply or a send retry.
    expect(h.whatsappBodies()).toHaveLength(1);
    expect(h.fakeFetch.staffCalls()).toHaveLength(0);

    const record = getOutbound(h.db, wamid)!;
    expect(record.status).toBe('failed');
    expect(record.errorCode).toBe(131031);
    expect(record.errorTitle).toBe('Account restricted');
    expect(record.errorDetails).toContain('policy violation');

    const critical = h.logs.find((line) => line.includes('whatsapp_status_failed_131031_account_restricted'));
    expect(critical).toBeDefined();
    expect(critical).toContain('CRITICAL');
    expect(critical).toContain('131031');
    expect(critical).toContain('"retried":false');

    // A late `sent` or `delivered` must never overwrite a failed status.
    await h.statuses([{ id: wamid, status: 'sent', timestamp: '1767585661' }]);
    await h.statuses([{ id: wamid, status: 'delivered', timestamp: '1767585662' }]);
    expect(getOutbound(h.db, wamid)!.status).toBe('failed');
    expect(h.whatsappBodies()).toHaveLength(1);
  });

  it('keeps the furthest-along delivery status when statuses arrive out of order', async () => {
    await h.text('hello', { intent: 'greeting', language: 'en' });
    const wamid = (h.db.prepare('SELECT wamid FROM outbound_messages').get() as any).wamid as string;

    await h.statuses([{ id: wamid, status: 'delivered', timestamp: '1767585610' }]);
    expect(getOutbound(h.db, wamid)!.status).toBe('delivered');

    await h.statuses([{ id: wamid, status: 'sent', timestamp: '1767585600' }]);
    expect(getOutbound(h.db, wamid)!.status).toBe('delivered');

    await h.statuses([{ id: wamid, status: 'read', timestamp: '1767585620' }]);
    expect(getOutbound(h.db, wamid)!.status).toBe('read');
    expect(getOutbound(h.db, wamid)!.statusRank).toBe(3);

    expect(h.whatsappBodies()).toHaveLength(1);
    expect(h.fakeFetch.staffCalls()).toHaveLength(0);
  });

  it('logs a non-131031 failed status with its error details and records an unknown wamid', async () => {
    await h.statuses([
      {
        id: 'wamid.unknown.status',
        status: 'failed',
        timestamp: '1767585600',
        errors: [
          {
            code: 131047,
            title: 'Re-engagement message',
            error_data: { details: 'More than 24 hours have passed since the recipient last replied.' },
          },
        ],
      },
    ]);

    expect(h.whatsappBodies()).toHaveLength(0);
    const line = h.logs.find((entry) => entry.includes('whatsapp_status_failed') && entry.includes('131047'));
    expect(line).toBeDefined();
    expect(line).toContain('More than 24 hours have passed');

    const record = getOutbound(h.db, 'wamid.unknown.status')!;
    expect(record.status).toBe('failed');
    expect(record.errorCode).toBe(131047);
    expect(record.userId).toBeNull();
  });
});
