import { anySignal, timeoutSignal } from './util';

/**
 * Network access for generated code. The policy (which hosts, which methods,
 * which headers, how much) is decided here, the same on every platform. Only
 * the last step, actually sending the request, belongs to the platform: that
 * is the `Egress` function.
 */

export interface EgressRequest {
  url: URL;
  method: 'GET' | 'POST';
  /** Already filtered: never cookies, authorization or hop-by-hop headers. */
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** Stop reading and fail beyond this many bytes of body. */
  maxBytes: number;
}

export interface EgressResponse {
  status: number;
  text: string;
  location?: string;
}

/**
 * Sends one request that has already passed the runtime's checks. It must not
 * follow redirects, send credentials or cookies, or read more than `maxBytes`,
 * and it should refuse private addresses when the platform can tell (servers
 * can, by checking addresses as the socket connects; browsers cannot).
 */
export type Egress = (req: EgressRequest) => Promise<EgressResponse>;

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface FetchResult {
  status: number;
  ok: boolean;
  text: string;
  location?: string;
}

export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const FETCH_TIMEOUT_MS = 10_000;

/** Addresses that are not on the public internet, so a capability may never reach them. */
export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase().replace(/^\[|\]$/g, '');
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return (
      v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || /^fe[89ab]/.test(v) ||
      v.startsWith('ff') || v.startsWith('64:ff9b:') || v.startsWith('100::') || v.startsWith('2001:db8') ||
      v.startsWith('2001:0db8') || v.startsWith('2002:')
    );
  }
  const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

const isIpLiteral = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_HEADER = /^(cookie|authorization|proxy-|host$|connection$|transfer-encoding$|content-length$|keep-alive$|upgrade$|te$|trailer$)/i;

/**
 * The only way out of the sandbox to the network: HTTPS on the standard port,
 * to a host the capability declared, never to a numeric, local or private
 * address, with no credentials, a size cap and a time limit.
 */
export async function guardedFetch(
  hosts: string[],
  url: string,
  init: FetchInit = {},
  opts: { egress?: Egress; signal?: AbortSignal } = {},
): Promise<FetchResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${url}" is not a valid address`);
  }
  if (parsed.protocol !== 'https:') throw new Error('only https addresses are allowed');
  if (parsed.username || parsed.password) throw new Error('addresses with credentials are not allowed');
  if (parsed.port && parsed.port !== '443') throw new Error('only the standard https port is allowed');
  const host = parsed.hostname.toLowerCase();
  if (!hosts.includes(host)) throw new Error(`this capability has not declared access to ${host}`);
  if (isIpLiteral(host)) throw new Error('numeric addresses are not allowed');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`${host} is not a public address`);
  }
  const method = (init.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') throw new Error('only GET and POST are allowed');
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) {
    if (TOKEN.test(k) && !FORBIDDEN_HEADER.test(k)) headers[k.toLowerCase()] = String(v).replace(/[\r\n]/g, ' ');
  }
  const res = await (opts.egress ?? fetchEgress)({
    url: parsed,
    method,
    headers,
    body: method === 'POST' && init.body !== undefined ? String(init.body) : undefined,
    signal: anySignal([timeoutSignal(FETCH_TIMEOUT_MS), opts.signal]),
    maxBytes: MAX_RESPONSE_BYTES,
  });
  return {
    status: res.status,
    ok: res.status >= 200 && res.status < 300,
    text: res.text,
    ...(res.location ? { location: res.location } : {}),
  };
}

/**
 * Egress through the platform's standard `fetch`, for platforms with nothing
 * better (browsers, workers, edge runtimes). It cannot see which address a name
 * resolves to; browsers' own private-network protections and the checks in
 * `guardedFetch` are what keep requests off local networks there.
 */
export const fetchEgress: Egress = async (req) => {
  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    redirect: 'manual',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: req.signal,
  } as RequestInit);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > req.maxBytes) {
      await reader.cancel();
      throw new Error('the response was larger than 1 MB');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) (all.set(c, o), (o += c.length));
  return {
    status: res.status,
    text: new TextDecoder().decode(all),
    location: res.headers.get('location') ?? undefined,
  };
};
