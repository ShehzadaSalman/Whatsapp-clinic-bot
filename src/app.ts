import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { AppConfig } from './config';
import type { Logger } from './logger';
import type { WebhookPayload, WebhookProcessor } from './processor';
import { verifyWebhookSignature } from './signature';

export interface AppDependencies {
  config: Pick<AppConfig, 'whatsapp'>;
  processor: Pick<WebhookProcessor, 'enqueue'>;
  logger: Logger;
}

function safeTokenEqual(received: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(received).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Meta webhook verification. The challenge must be echoed as plain text.
  app.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const valid =
      mode === 'subscribe' &&
      typeof token === 'string' &&
      typeof challenge === 'string' &&
      safeTokenEqual(token, deps.config.whatsapp.verifyToken);
    if (!valid) {
      deps.logger.warn('webhook_verification_rejected');
      res.status(403).type('text/plain').send('Forbidden');
      return;
    }
    deps.logger.info('webhook_verified');
    res.status(200).type('text/plain').send(challenge);
  });

  // Keep the exact bytes: the HMAC is over the raw request body, not re-serialized JSON.
  app.post('/webhook', express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signature = req.get('x-hub-signature-256');
    if (!verifyWebhookSignature(raw, signature, deps.config.whatsapp.appSecret)) {
      deps.logger.warn('webhook_signature_rejected');
      res.status(403).type('text/plain').send('Invalid signature');
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      deps.logger.warn('webhook_invalid_json');
      res.status(400).type('text/plain').send('Invalid JSON');
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      deps.logger.warn('webhook_payload_not_object');
      res.status(400).type('text/plain').send('Invalid payload');
      return;
    }

    // Acknowledge immediately. Meta retries non-2xx responses for up to 7 days,
    // which would create duplicate message deliveries.
    res.status(200).type('text/plain').send('EVENT_RECEIVED');
    deps.processor.enqueue(payload as WebhookPayload);
  });

  // Never leak stack traces or request bodies (which contain personal data).
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    deps.logger.warn('http_request_error', { error: error?.type ?? error?.name ?? 'Error' });
    res.status(error?.status === 413 || error?.type === 'entity.too.large' ? 413 : 400).type('text/plain').send('Bad request');
  });

  return app;
}
