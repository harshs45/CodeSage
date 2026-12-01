import crypto from 'crypto';

/**
 * GitHub webhooks support payloads up to 25 MB.
 * Requests exceeding this limit are rejected with HTTP 413 before processing.
 */
export const WEBHOOK_BODY_LIMIT = '25mb';

const SIGNATURE_HEADER_PATTERN = /^sha256=[0-9a-f]{64}$/i;

export function computeGitHubSignature(rawBody: Buffer, secret: string): string {
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

/**
 * Validates `x-hub-signature-256` against exact raw request bytes using
 * format validation, explicit byte-length checking, and `crypto.timingSafeEqual`.
 */
export function verifyGitHubSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  secret: string
): boolean {
  if (!secret || typeof signatureHeader !== 'string') {
    return false;
  }

  if (!SIGNATURE_HEADER_PATTERN.test(signatureHeader)) {
    return false;
  }

  const normalizedReceived = signatureHeader.toLowerCase();
  const expected = computeGitHubSignature(rawBody, secret);

  const receivedBuffer = Buffer.from(normalizedReceived, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');

  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
}
