import { createHmac } from 'node:crypto';
import { generateWebhookSecret, signWebhookPayload } from './webhook-signer';

describe('webhook-signer', () => {
  it('generates whsec_-prefixed random secrets with sufficient entropy', () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);
    expect(b).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
  });

  it('signs "${timestamp}.${rawBody}" with HMAC-SHA256 and prefixes sha256=', () => {
    const secret = 'whsec_test_secret_123456';
    const ts = 1764062100123;
    const rawBody = JSON.stringify({ id: 'evt_1', type: 'vehicle_crossing' });

    const expected =
      'sha256=' +
      createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');

    expect(signWebhookPayload(secret, ts, rawBody)).toBe(expected);
  });
});
