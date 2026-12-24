import type { IncomingMessage } from 'node:http';

export interface Rejection {
  status: number;
  code: string;
  message: string;
}

const PROXY_HEADERS = ['forwarded', 'x-real-ip', 'cf-connecting-ip'];

export const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/**
 * Host, Origin and proxy checks for the main server (see "Host and Origin checks").
 * Returns null when the request may continue.
 */
export function checkMainRequest(req: IncomingMessage, port: number): Rejection | null {
  for (const h of Object.keys(req.headers)) {
    if (PROXY_HEADERS.includes(h) || h.startsWith('x-forwarded-'))
      return { status: 403, code: 'forbidden_proxy', message: 'The hub must not be reached through a proxy or tunnel' };
  }
  const host = (req.headers.host ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
    return { status: 403, code: 'forbidden_host', message: 'Unexpected Host header' };
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const allowed = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...DEV_ORIGINS];
    if (!allowed.includes(origin.toLowerCase()))
      return { status: 403, code: 'forbidden_origin', message: 'Unexpected Origin header' };
  }
  return null;
}
