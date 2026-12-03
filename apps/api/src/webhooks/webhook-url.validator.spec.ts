import {
  assertSafeResolvedUrl,
  validateWebhookUrl,
  type WebhookUrlPolicy,
} from './webhook-url.validator';

const strict: WebhookUrlPolicy = {
  allowPrivateLan: false,
  allowLoopback: false,
};

describe('webhook-url.validator', () => {
  it.each([
    'https://hooks.example.com/magnivision',
    'http://93.184.216.34:8080/webhook',
    'https://[2606:2800:220:1:248:1893:25c8:1946]/hook',
  ])('accepts public http(s) URL: %s', (url) => {
    expect(validateWebhookUrl(url, strict).ok).toBe(true);
  });

  it.each([
    ['non-http scheme (ftp)', 'ftp://example.com/hook'],
    ['file scheme', 'file:///etc/passwd'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['embedded credentials', 'https://user:pass@example.com/hook'],
    ['invalid URL', 'not-a-url'],
    ['localhost', 'http://localhost:8080/hook'],
    ['sub.localhost', 'http://api.localhost/hook'],
    ['IPv4 loopback', 'http://127.0.0.1:8080/hook'],
    ['IPv4 loopback 127.255.0.1', 'http://127.255.0.1/hook'],
    ['IPv6 loopback', 'http://[::1]:8080/hook'],
    ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]/hook'],
    ['AWS/GCP/Azure metadata IP', 'http://169.254.169.254/latest/meta-data/'],
    ['IPv4-mapped metadata IP', 'http://[::ffff:169.254.169.254]/latest'],
    ['Alibaba/CGNAT metadata', 'http://100.100.100.200/latest/meta-data/'],
    [
      'GCP metadata hostname',
      'http://metadata.google.internal/computeMetadata/v1/',
    ],
    ['IPv6 link-local', 'http://[fe80::1]/hook'],
    ['IPv4 unspecified', 'http://0.0.0.0/hook'],
    ['IPv6 unspecified', 'http://[::]/hook'],
    ['RFC1918 10/8 when private LAN disabled', 'http://10.0.0.5/hook'],
    ['RFC1918 172.16/12 when private LAN disabled', 'http://172.16.1.10/hook'],
    [
      'RFC1918 192.168/16 when private LAN disabled',
      'http://192.168.1.50/hook',
    ],
    [
      'IPv6 ULA fc00::/7 when private LAN disabled',
      'http://[fd12:3456::1]/hook',
    ],
    [
      'IPv4-mapped private LAN when disabled',
      'http://[::ffff:192.168.1.50]/hook',
    ],
  ])('rejects %s (%s)', (_label, url) => {
    const res = validateWebhookUrl(url, strict);
    expect(res.ok).toBe(false);
  });

  it('allows private LAN addresses only when allowPrivateLan=true, while still blocking metadata and loopback', () => {
    const lanPolicy: WebhookUrlPolicy = {
      allowPrivateLan: true,
      allowLoopback: false,
    };
    expect(
      validateWebhookUrl('http://192.168.10.20:9000/hook', lanPolicy).ok,
    ).toBe(true);
    expect(validateWebhookUrl('http://10.1.2.3/hook', lanPolicy).ok).toBe(true);
    expect(validateWebhookUrl('http://172.20.0.5/hook', lanPolicy).ok).toBe(
      true,
    );
    expect(validateWebhookUrl('http://[fd00::10]/hook', lanPolicy).ok).toBe(
      true,
    );

    expect(
      validateWebhookUrl('http://169.254.169.254/latest', lanPolicy).ok,
    ).toBe(false);
    expect(validateWebhookUrl('http://127.0.0.1:8080/hook', lanPolicy).ok).toBe(
      false,
    );
    expect(validateWebhookUrl('http://[::1]:8080/hook', lanPolicy).ok).toBe(
      false,
    );
  });

  it('allows loopback only when allowLoopback=true, while still blocking metadata', () => {
    const loopbackPolicy: WebhookUrlPolicy = {
      allowPrivateLan: false,
      allowLoopback: true,
    };
    expect(
      validateWebhookUrl('http://127.0.0.1:4000/hook', loopbackPolicy).ok,
    ).toBe(true);
    expect(
      validateWebhookUrl('http://[::1]:4000/hook', loopbackPolicy).ok,
    ).toBe(true);
    expect(
      validateWebhookUrl('http://localhost:4000/hook', loopbackPolicy).ok,
    ).toBe(true);
    expect(
      validateWebhookUrl('http://169.254.169.254/latest', loopbackPolicy).ok,
    ).toBe(false);
  });

  it('blocks DNS rebinding when a public hostname resolves to a disallowed IP', async () => {
    await expect(
      assertSafeResolvedUrl('https://rebind.example.com/hook', strict, () =>
        Promise.resolve([{ address: '169.254.169.254', family: 4 }]),
      ),
    ).rejects.toThrow(/Resolved address blocked/);

    await expect(
      assertSafeResolvedUrl('https://rebind.example.com/hook', strict, () =>
        Promise.resolve([
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ]),
      ),
    ).rejects.toThrow(/Resolved address blocked/);

    await expect(
      assertSafeResolvedUrl('https://safe.example.com/hook', strict, () =>
        Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
      ),
    ).resolves.toBeInstanceOf(URL);
  });
});
