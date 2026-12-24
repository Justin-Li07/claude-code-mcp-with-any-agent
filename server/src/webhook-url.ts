import { lookup as dnsLookup, type LookupAddress, type LookupOneOptions, type LookupAllOptions } from 'node:dns';
import { isIP } from 'node:net';

/** True for loopback, private, link-local, carrier-grade NAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number, number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase().replace(/^\[|\]$/g, '');
    if (x === '::' || x === '::1') return true;
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(x)) return true; // mapped, hex form: treat as unsafe
    const first = parseInt(x.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || x.startsWith('64:ff9b:') || x.startsWith('2001:db8:');
  }
  return true;
}

function lookupAll(host: string): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) =>
    dnsLookup(host, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))),
  );
}

/** Checks a webhook URL when it is entered. Returns a plain problem, or null if it is fine. */
/**
 * The one address tests may use when local webhooks are allowed: http://127.0.0.1:<port>.
 * Anything else still gets the full checks.
 */
export function isTestLocalWebhook(u: URL): boolean {
  return u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port !== '' && !u.username && !u.password;
}

/**
 * Whether local test webhooks are allowed: only when both MOCK_AGENTS=1 and
 * TEST_ALLOW_LOCAL_WEBHOOKS=1 are set. Either one alone is not enough.
 */
export function localWebhooksAllowed(env: NodeJS.ProcessEnv): boolean {
  return env.MOCK_AGENTS === '1' && env.TEST_ALLOW_LOCAL_WEBHOOKS === '1';
}

export async function checkWebhookUrl(raw: string, allowUnsafe = false): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'webhookUrl is not a valid URL';
  }
  if (allowUnsafe && isTestLocalWebhook(u)) return null;
  if (u.protocol !== 'https:') return 'webhookUrl must use HTTPS';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return isPrivateAddress(host) ? 'webhookUrl must not point to a private or local address' : null;
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) return 'webhookUrl must not point to a private or local address';
  try {
    const addrs = await lookupAll(host);
    if (!addrs.length) return 'webhookUrl host does not resolve';
    if (addrs.some((a) => isPrivateAddress(a.address))) return 'webhookUrl must not point to a private or local address';
  } catch {
    return 'webhookUrl host does not resolve';
  }
  return null;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A `lookup` for http(s).request that refuses private addresses, so the check applies to the
 * address actually connected to (not just the one seen when the URL was entered).
 */
export function guardedLookup(allowUnsafe: boolean) {
  return (hostname: string, options: LookupOneOptions | LookupAllOptions, cb: LookupCb): void => {
    dnsLookup(hostname, { ...options, all: true }, (err, addrs: LookupAddress[]) => {
      if (err) return cb(err, '');
      const bad = !allowUnsafe && addrs.some((a) => isPrivateAddress(a.address));
      if (bad || !addrs.length) {
        const e = new Error('The webhook address is private or local, so the hub will not call it') as NodeJS.ErrnoException;
        e.code = 'EPRIVATEADDR';
        return cb(e, '');
      }
      if ((options as LookupAllOptions).all) return cb(null, addrs);
      cb(null, addrs[0]!.address, addrs[0]!.family);
    });
  };
}
