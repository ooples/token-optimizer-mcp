/**
 * Cache keep-warm for the proxy: the HTTP transport and the environment
 * switches around the scheduler in @ooples/token-optimizer-core (pipeline/keep-warm).
 *
 * The core scheduler performs no network I/O and arms no ping without a
 * sender. The proxy's `KeepWarm` supplies `httpSender` unless a test injects
 * its own, so the product behaves exactly as before: on unless
 * `TOKEN_OPTIMIZER_PROXY_KEEPWARM` turns it off.
 */
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import {
  DEFAULT_MAX_PINGS,
  KeepWarm as CoreKeepWarm,
  type KeepWarmSender,
} from '@ooples/token-optimizer-core/pipeline/keep-warm.js';

export * from '@ooples/token-optimizer-core/pipeline/keep-warm.js';

export function keepWarmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|no|off)$/i.test(
    String(env.TOKEN_OPTIMIZER_PROXY_KEEPWARM ?? '').trim()
  );
}

export function maxPingsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.TOKEN_OPTIMIZER_PROXY_KEEPWARM_PINGS);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_PINGS;
}

/** POSTs a ping and reads the JSON reply. */
export const httpSender: KeepWarmSender = (target, body) =>
  new Promise((resolve, reject) => {
    const url = new URL(target.path, target.upstream);
    const send = url.protocol === 'http:' ? httpRequest : httpsRequest;
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(target.headers)) {
      const key = k.toLowerCase();
      if (
        key === 'content-length' ||
        key === 'host' ||
        key === 'accept-encoding' ||
        key === 'connection'
      )
        continue;
      headers[k] = v;
    }
    headers['content-length'] = String(body.length);
    headers['accept'] = 'application/json';
    const req = send(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: url.pathname + url.search,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          let json: unknown = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.setTimeout(120_000, () =>
      req.destroy(new Error('keep-warm ping timed out'))
    );
    req.end(body);
  });

/** The proxy's keep-warm: the core scheduler with the HTTP sender by default. */
export class KeepWarm extends CoreKeepWarm {
  constructor(opts: ConstructorParameters<typeof CoreKeepWarm>[0] = {}) {
    super({ ...opts, sender: opts.sender ?? httpSender });
  }
}
