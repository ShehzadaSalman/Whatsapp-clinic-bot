import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findOrCreateUser, getOutbound, touchLastInbound } from '../src/db';
import { WINDOW_MS } from '../src/time';
import { Harness, TEST_NOW, whatsappErrorBody } from './helpers';

describe('24-hour customer service window', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness();
  });

  afterEach(() => {
    h.close();
  });

  it('sends a free-form text reply inside the window', async () => {
    const user = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
    touchLastInbound(h.db, user.id, TEST_NOW - 60 * 60 * 1000);
    await h.messenger.sendReply({ ...user, lastInboundAt: TEST_NOW - 60 * 60 * 1000 }, 'Hello inside window', TEST_NOW);

    expect(h.whatsappBodies()).toHaveLength(1);
    expect(h.lastBody().type).toBe('text');
    expect(h.lastBody().text.body).toBe('Hello inside window');
    const record = getOutbound(h.db, 'wamid.out.1')!;
    expect(record.kind).toBe('reply');
  });

  it('never sends free-form text outside 24 hours; it sends the approved template instead', async () => {
    const user = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
    const oldInbound = TEST_NOW - WINDOW_MS - 1;
    touchLastInbound(h.db, user.id, oldInbound);

    await h.messenger.sendReply({ ...user, lastInboundAt: oldInbound }, 'This must not be sent as free-form', TEST_NOW);

    expect(h.whatsappBodies()).toHaveLength(1);
    const body = h.lastBody();
    expect(body.type).toBe('template');
    expect(body.template.name).toBe('clinic_update');
    expect(body.template.language).toEqual({ code: 'en_US' });
    expect(body.text).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('must not be sent');

    const record = getOutbound(h.db, 'wamid.out.1')!;
    expect(record.kind).toBe('outside_window_template');
    expect(h.logs.some((line) => line.includes('freeform_suppressed_outside_customer_window'))).toBe(true);
  });

  it('treats exactly 24 hours as outside the window', async () => {
    const user = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
    const boundary = TEST_NOW - WINDOW_MS;
    touchLastInbound(h.db, user.id, boundary);

    await h.messenger.sendReply({ ...user, lastInboundAt: boundary }, 'free-form?', TEST_NOW);
    expect(h.lastBody().type).toBe('template');
  });

  it('falls back to the approved template if Meta rejects free-form with 131047', async () => {
    const user = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
    touchLastInbound(h.db, user.id, TEST_NOW - 1000);
    h.fakeFetch.whatsappQueue.push({
      status: 400,
      body: whatsappErrorBody(131047, 'Re-engagement message', 'More than 24 hours have passed.'),
    });

    await h.messenger.sendReply({ ...user, lastInboundAt: TEST_NOW - 1000 }, 'Reply content', TEST_NOW);

    const bodies = h.whatsappBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[0].type).toBe('text');
    expect(bodies[1].type).toBe('template');
    expect(bodies[1].template.name).toBe('clinic_update');
    expect(h.logs.some((line) => line.includes('freeform_rejected_window_closed_falling_back_to_template'))).toBe(true);
    expect(getOutbound(h.db, 'wamid.out.1')!.kind).toBe('outside_window_template');
  });

  it('does not fall back for unrelated permanent send errors', async () => {
    const user = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
    touchLastInbound(h.db, user.id, TEST_NOW - 1000);
    h.fakeFetch.whatsappQueue.push({ status: 400, body: whatsappErrorBody(131026, 'Message undeliverable') });

    await expect(
      h.messenger.sendReply({ ...user, lastInboundAt: TEST_NOW - 1000 }, 'Reply content', TEST_NOW),
    ).rejects.toMatchObject({ code: 131026 });
    expect(h.whatsappBodies()).toHaveLength(1);
    expect(h.lastBody().type).toBe('text');
  });
});

describe('staff handover notifications', () => {
  it('sends a webhook without PII and uses the approved template when the staff WhatsApp window is closed', async () => {
    const h = new Harness({ staffWhatsappNumber: '923009999999' });
    try {
      const customer = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
      await h.notifier.notifyHandover(customer, 'human_requested', TEST_NOW);

      expect(h.fakeFetch.staffCalls()).toHaveLength(1);
      const staffCall = h.fakeFetch.staffCalls()[0];
      expect(staffCall.method).toBe('POST');
      expect(staffCall.headers.authorization).toBe('Bearer staff-secret-token');
      expect(staffCall.body).toMatchObject({
        event: 'human_handover_required',
        customerRef: `U${customer.id}`,
        reason: 'human_requested',
        autoRepliesPaused: true,
      });
      expect(JSON.stringify(staffCall.body)).not.toContain('923001234567');

      const body = h.lastBody();
      expect(body.to).toBe('923009999999');
      expect(body.type).toBe('template');
      expect(body.template.name).toBe('staff_handover');
      expect(body.template.components[0].parameters.map((p: any) => p.text)).toEqual([
        `U${customer.id}`,
        'human_requested',
      ]);
      expect(JSON.stringify(body)).not.toContain('923001234567');
    } finally {
      h.close();
    }
  });

  it('uses a free-form alert to staff when staff messaged the business within 24 hours', async () => {
    const h = new Harness({ staffWhatsappNumber: '923009999999' });
    try {
      const customer = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
      const staff = findOrCreateUser(h.db, { waId: '923009999999' }, TEST_NOW);
      touchLastInbound(h.db, staff.id, TEST_NOW - 60_000);

      await h.notifier.notifyHandover(customer, 'medical_advice', TEST_NOW);

      const body = h.lastBody();
      expect(body.to).toBe('923009999999');
      expect(body.type).toBe('text');
      expect(body.text.body).toContain(`U${customer.id}`);
      expect(body.text.body).toContain('medical_advice');
      expect(body.text.body).not.toContain('923001234567');
    } finally {
      h.close();
    }
  });

  it('logs a clear error when no staff channel is configured, without throwing', async () => {
    const h = new Harness({ staffWhatsappNumber: null, staffWebhookUrl: null });
    try {
      const customer = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
      await expect(h.notifier.notifyHandover(customer, 'uncertain', TEST_NOW)).resolves.toBeUndefined();
      expect(h.whatsappBodies()).toHaveLength(0);
      expect(h.fakeFetch.staffCalls()).toHaveLength(0);
      expect(h.logs.some((line) => line.includes('staff_notification_unconfigured'))).toBe(true);
    } finally {
      h.close();
    }
  });

  it('does not throw when the staff webhook fails', async () => {
    const h = new Harness();
    try {
      const customer = findOrCreateUser(h.db, { waId: '923001234567' }, TEST_NOW);
      h.fakeFetch.staffQueue.push({ status: 500, body: { error: 'down' } });
      await expect(h.notifier.notifyHandover(customer, 'uncertain', TEST_NOW)).resolves.toBeUndefined();
      expect(h.logs.some((line) => line.includes('staff_webhook_failed'))).toBe(true);
    } finally {
      h.close();
    }
  });
});
