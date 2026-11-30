import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { type Egress, isPrivateAddress } from '../../core/kernel/net';

/**
 * Resolve a name for an outgoing connection and refuse it if any address is
 * private. Checking here, as the socket connects, rather than in advance means
 * a name cannot resolve to a public address for the check and a private one
 * for the connection (DNS rebinding).
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }).then(
    (addresses) => {
      if (!addresses.length) return callback(new Error(`${hostname} did not resolve`), '', 0);
      if (addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(new Error(`${hostname} is not a public address`), '', 0);
      }
      if (options.all) return (callback as any)(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    },
    (err) => callback(err, '', 0),
  );
};

/** Egress for servers: direct HTTPS connections, checked for private addresses as they connect. */
export const nodeEgress: Egress = (req) =>
  new Promise((resolve, reject) => {
    const body = req.body !== undefined ? Buffer.from(req.body) : undefined;
    const headers = { ...req.headers, ...(body ? { 'content-length': String(body.length) } : {}) };
    const r = request(req.url, { method: req.method, headers, lookup: publicLookup, signal: req.signal, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > req.maxBytes) {
          res.destroy();
          reject(new Error('the response was larger than 1 MB'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
          location: res.headers.location ? String(res.headers.location) : undefined,
        }),
      );
    });
    r.on('error', (e) => reject(req.signal.aborted ? new Error('the request timed out or was stopped') : e));
    r.end(body);
  });
