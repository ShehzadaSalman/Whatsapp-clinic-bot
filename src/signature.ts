import crypto from 'node:crypto';

/**
 * Verifies Meta's X-Hub-Signature-256 header against the exact raw request
 * body, using a constant-time comparison.
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const match = signatureHeader.match(/^sha256=([0-9a-fA-F]{64})$/);
  if (!match) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  const received = Buffer.from(match[1], 'hex');
  if (received.length !== expected.length) return false;
  return crypto.timingSafeEqual(expected, received);
}
