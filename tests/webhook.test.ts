import crypto from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Harness } from './helpers';

function sign(raw: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

function signedInboundPayload(text: string, id = 'wamid.in.signed'): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '1713486973899780',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ wa_id: '923001234567', profile: { name: 'Test Patient' } }],
              messages: [
                {
                  id,
                  from: '923001234567',
                  timestamp: '1767585600',
                  type: 'text',
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

describe('webhook verification and signatures', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness();
  });

  afterEach(() => {
    h.close();
  });

  it('GET /webhook echoes hub.challenge when mode and verify token match', async () => {
    const res = await request(h.app).get('/webhook').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': 'test-verify-token',
      'hub.challenge': 'challenge-12345',
    });
    expect(res.status).toBe(200);
    expect(res.text).toBe('challenge-12345');
  });

  it('GET /webhook rejects a wrong verify token and wrong mode', async () => {
    const wrongToken = await request(h.app).get('/webhook').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': 'wrong-token',
      'hub.challenge': 'challenge-12345',
    });
    expect(wrongToken.status).toBe(403);
    expect(wrongToken.text).not.toContain('challenge-12345');

    const wrongMode = await request(h.app).get('/webhook').query({
      'hub.mode': 'unsubscribe',
      'hub.verify_token': 'test-verify-token',
      'hub.challenge': 'challenge-12345',
    });
    expect(wrongMode.status).toBe(403);

    const missingChallenge = await request(h.app).get('/webhook').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': 'test-verify-token',
    });
    expect(missingChallenge.status).toBe(403);
  });

  it('accepts a valid X-Hub-Signature-256 over the exact raw body, then processes asynchronously', async () => {
    const raw = signedInboundPayload('hello');
    h.ai.enqueue({ intent: 'greeting', language: 'en' });

    const res = await request(h.app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${sign(raw, 'test-app-secret')}`)
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.text).toBe('EVENT_RECEIVED');

    await h.processor.waitForIdle();
    expect(h.ai.inputs).toHaveLength(1);
    expect(h.whatsappBodies()).toHaveLength(1);
    expect(h.lastBody().to).toBe('923001234567');
    expect(h.lastBody().type).toBe('interactive');
    expect(h.lastText()).toContain('Candibly Demo Clinic');
  });

  it('rejects a missing or wrong signature without calling AI or sending anything', async () => {
    const raw = signedInboundPayload('hello');

    const missing = await request(h.app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(missing.status).toBe(403);

    const wrong = await request(h.app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${sign(raw, 'not-the-app-secret')}`)
      .send(raw);
    expect(wrong.status).toBe(403);

    const malformed = await request(h.app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', 'sha256=not-hex')
      .send(raw);
    expect(malformed.status).toBe(403);

    await h.processor.waitForIdle();
    expect(h.ai.inputs).toHaveLength(0);
    expect(h.whatsappBodies()).toHaveLength(0);
  });

  it('rejects a body changed after signing (raw bytes matter)', async () => {
    const original = signedInboundPayload('hello');
    const tampered = signedInboundPayload('hello', 'wamid.in.evil');
    expect(tampered).not.toBe(original);

    const res = await request(h.app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${sign(original, 'test-app-secret')}`)
      .send(tampered);
    expect(res.status).toBe(403);
    await h.processor.waitForIdle();
    expect(h.ai.inputs).toHaveLength(0);
  });

  it('returns 400 for a correctly signed but invalid JSON body', async () => {
    const raw = '{"object": "whatsapp_business_account", ';
    const res = await request(h.app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${sign(raw, 'test-app-secret')}`)
      .send(raw);
    expect(res.status).toBe(400);
  });

  it('exposes a health check without secrets', async () => {
    const res = await request(h.app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});
