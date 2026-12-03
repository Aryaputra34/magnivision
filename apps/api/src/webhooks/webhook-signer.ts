import { createHmac, randomBytes } from 'node:crypto';

/** Generates a random webhook signing secret with a recognizable prefix. */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

/**
 * Computes the `X-Signature-256` header value per Spec 5.2:
 * `sha256=<hmac_sha256(secret, "${timestampMs}.${rawBody}")>`.
 */
export function signWebhookPayload(
  secret: string,
  timestampMs: number,
  rawBody: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampMs}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}
