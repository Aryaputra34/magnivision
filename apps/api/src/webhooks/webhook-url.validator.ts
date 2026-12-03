import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type WebhookUrlPolicy = {
  allowPrivateLan: boolean;
  allowLoopback: boolean;
};

export type UrlValidationResult =
  { ok: true; url: URL } | { ok: false; reason: string };

type LookupAddress = { address: string; family: number };
export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<LookupAddress[]>;

const BLOCKED_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

/**
 * Validates a webhook URL against scheme, credential, hostname, and literal-IP SSRF rules.
 * Metadata and link-local ranges are always blocked; private LAN and loopback require explicit opt-in.
 */
export function validateWebhookUrl(
  rawUrl: string,
  policy: WebhookUrlPolicy,
): UrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Invalid URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Only http:// and https:// URLs are allowed' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'URL must not contain embedded credentials' };
  }

  const host = stripIpv6Brackets(parsed.hostname.toLowerCase()).replace(
    /\.+$/,
    '',
  );
  if (!host) {
    return { ok: false, reason: 'URL must include a hostname' };
  }

  if (BLOCKED_HOSTNAMES.has(host)) {
    return { ok: false, reason: 'Cloud metadata hostnames are not allowed' };
  }

  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!policy.allowLoopback) {
      return { ok: false, reason: 'Loopback addresses are not allowed' };
    }
    return { ok: true, url: parsed };
  }

  if (isIP(host) !== 0) {
    const blocked = checkIpAddress(host, policy);
    if (blocked) return { ok: false, reason: blocked };
  }

  return { ok: true, url: parsed };
}

/**
 * Validates the URL and resolves its hostname via DNS to block DNS-rebinding attacks
 * pointing at loopback, link-local/metadata, or disallowed private LAN addresses.
 */
export async function assertSafeResolvedUrl(
  rawUrl: string,
  policy: WebhookUrlPolicy,
  lookupFn: DnsLookupFn = lookup,
): Promise<URL> {
  const checked = validateWebhookUrl(rawUrl, policy);
  if (!checked.ok) {
    throw new Error(checked.reason);
  }

  const host = stripIpv6Brackets(checked.url.hostname.toLowerCase()).replace(
    /\.+$/,
    '',
  );
  if (isIP(host) !== 0) {
    return checked.url;
  }

  const addresses = await lookupFn(host, { all: true });
  if (addresses.length === 0) {
    throw new Error(`Hostname "${host}" did not resolve to any address`);
  }

  for (const { address } of addresses) {
    const blocked = checkIpAddress(address, policy);
    if (blocked) {
      throw new Error(`Resolved address blocked: ${blocked}`);
    }
  }

  return checked.url;
}

/** Returns a rejection reason if `ip` is disallowed by `policy`, or `null` if permitted. */
export function checkIpAddress(
  ip: string,
  policy: WebhookUrlPolicy,
): string | null {
  const family = isIP(ip);
  if (family === 4) {
    const octets = parseIpv4(ip);
    return octets ? checkIpv4Octets(octets, policy) : 'Invalid IPv4 address';
  }
  if (family === 6) {
    const groups = parseIpv6(ip);
    if (!groups) return 'Invalid IPv6 address';
    return checkIpv6Groups(groups, policy);
  }
  return 'Invalid IP address';
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function checkIpv4Octets(
  [a, b]: [number, number, number, number],
  policy: WebhookUrlPolicy,
): string | null {
  if (a === 0) return 'Unspecified network address (0.0.0.0/8) is not allowed';
  if (a === 169 && b === 254) {
    return 'Link-local and metadata addresses (169.254.0.0/16) are not allowed';
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return 'Carrier-grade NAT / metadata addresses (100.64.0.0/10) are not allowed';
  }
  if (a >= 224) {
    return 'Multicast and reserved addresses are not allowed';
  }
  if (a === 127) {
    return policy.allowLoopback
      ? null
      : 'Loopback addresses (127.0.0.0/8) are not allowed';
  }
  const isPrivateLan =
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (isPrivateLan) {
    return policy.allowPrivateLan
      ? null
      : 'Private LAN addresses are not allowed (enable WEBHOOK_ALLOW_PRIVATE_LAN to allow)';
  }
  return null;
}

function parseIpv6(raw: string): number[] | null {
  // Strip optional zone id (e.g. fe80::1%eth0)
  const ip = raw.split('%')[0].toLowerCase();
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(token);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function checkIpv6Groups(g: number[], policy: WebhookUrlPolicy): string | null {
  const allZero = g.every((x) => x === 0);
  if (allZero) return 'Unspecified IPv6 address (::) is not allowed';

  const isLoopback =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 1;
  if (isLoopback) {
    return policy.allowLoopback
      ? null
      : 'Loopback address (::1) is not allowed';
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  const isIpv4Mapped =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff;
  if (isIpv4Mapped) {
    const octets: [number, number, number, number] = [
      g[6] >> 8,
      g[6] & 0xff,
      g[7] >> 8,
      g[7] & 0xff,
    ];
    return checkIpv4Octets(octets, policy);
  }

  // Link-local (fe80::/10)
  if ((g[0] & 0xffc0) === 0xfe80) {
    return 'Link-local IPv6 addresses (fe80::/10) are not allowed';
  }

  // Multicast (ff00::/8)
  if ((g[0] & 0xff00) === 0xff00) {
    return 'Multicast IPv6 addresses are not allowed';
  }

  // Unique Local Address (fc00::/7)
  if ((g[0] & 0xfe00) === 0xfc00) {
    return policy.allowPrivateLan
      ? null
      : 'Private LAN IPv6 addresses (fc00::/7) are not allowed (enable WEBHOOK_ALLOW_PRIVATE_LAN to allow)';
  }

  return null;
}
