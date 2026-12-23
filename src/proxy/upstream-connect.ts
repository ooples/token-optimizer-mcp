/**
 * Opening the connection to the provider, and saying why when it fails.
 *
 * Node tries each address of a host in turn and gives each one 250 ms by
 * default. On a machine without an IPv6 route, an IPv4 connect slower than that
 * is dropped, the IPv6 attempt fails at once, and the request dies with an
 * AggregateError whose message is EMPTY. One slow connect must not end an
 * agent's run, so the limit is longer here and a connection that was never
 * established is tried again.
 */

import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';

/** How long one address may take to connect before the next one is tried. */
export const CONNECT_TIMEOUT_MS = 5_000;

/** The wait before each further connection attempt; its length is the bound. */
export const CONNECT_RETRY_DELAYS_MS: readonly number[] = [250, 1_000];

/** The longest delay a Node timer accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS, or the default when it is unset or
 * unusable: a typo in an environment variable must not take a session down.
 */
export function connectTimeoutFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return CONNECT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > MAX_TIMER_MS)
    return CONNECT_TIMEOUT_MS;
  return n;
}

/**
 * The error's message, or its code and inner errors when the message is empty,
 * as it is on the AggregateError Node raises when every address failed.
 */
export function transportReason(error: Error): string {
  if (error.message) return error.message;
  const code = (error as NodeJS.ErrnoException).code;
  const inner = (error as { errors?: unknown }).errors;
  const causes = Array.isArray(inner)
    ? inner
        .map((cause) =>
          cause instanceof Error ? transportReason(cause) : String(cause)
        )
        .join('; ')
    : '';
  if (code && causes) return `${code} (${causes})`;
  return code || causes || error.name || 'unknown error';
}

type Send = (
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void
) => ClientRequest;

/**
 * Sends one request, opening the connection again if it was never established.
 *
 * NEVER SENDS A REQUEST TWICE. The provider bills per request, so the only
 * failure retried is one where the socket had not connected: Node holds the
 * request until then, so none of it can have left. Anything later, including a
 * failed TLS handshake or a reused keep-alive socket that was reset, is
 * reported as it is.
 *
 * `onError` is called at most once per attempt that is not retried, with the
 * number of connection attempts made. `destroy` also cancels a pending retry.
 */
export function sendUpstream(
  send: Send,
  options: RequestOptions,
  body: Buffer,
  onResponse: (response: IncomingMessage) => void,
  onError: (error: Error, attempts: number) => void
): { destroy(): void } {
  // Read by net.connect; not every version of Node's types lists it here.
  const connectOptions: RequestOptions & {
    autoSelectFamilyAttemptTimeout: number;
  } = { ...options, autoSelectFamilyAttemptTimeout: connectTimeoutFromEnv() };
  let attempts = 0;
  let destroyed = false;
  let request: ClientRequest;
  let cancelDeadline = (): void => {};
  let pending: { timer: NodeJS.Timeout; error: Error } | undefined;

  const attempt = (): void => {
    if (destroyed) return;
    pending = undefined;
    attempts += 1;
    let established = false;
    // A failed request can emit more than one error. Only its first error
    // may schedule a retry, even if a later one arrives during a new attempt.
    let failed = false;
    const connected = () => {
      established = true;
      cancelDeadline();
    };
    request = send(connectOptions, (response) => {
      if (failed || destroyed) {
        response.destroy();
        return;
      }
      connected();
      onResponse(response);
    });
    const current = request;
    current.once('socket', (socket) => {
      if (failed || destroyed || established) return;
      if (!socket.connecting) {
        connected();
        return;
      }
      // Node's family selection timer ends at the last address. Give each
      // new address its full interval and let Node's earlier timer advance
      // to the next address first, including its 10 ms minimum.
      const ms = Math.min(
        MAX_TIMER_MS,
        Math.max(10, connectOptions.autoSelectFamilyAttemptTimeout) + 1
      );
      let deadline: NodeJS.Timeout;
      const arm = () => {
        clearTimeout(deadline);
        deadline = setTimeout(() => {
          if (!failed && !destroyed && !established && socket.connecting) {
            current.destroy(
              Object.assign(new Error('upstream connect ETIMEDOUT'), {
                code: 'ETIMEDOUT',
              })
            );
          }
        }, ms);
      };
      cancelDeadline = () => {
        clearTimeout(deadline);
        socket.off('connectionAttempt', arm);
        socket.off('connect', connected);
      };
      socket.on('connectionAttempt', arm);
      socket.once('connect', connected);
      arm();
    });
    current.on('error', (error) => {
      if (failed) return;
      failed = true;
      cancelDeadline();
      const delay = CONNECT_RETRY_DELAYS_MS[attempts - 1];
      if (established || destroyed || delay === undefined) {
        onError(error, attempts);
        return;
      }
      pending = { timer: setTimeout(attempt, delay), error };
    });
    request.end(body);
  };
  attempt();

  return {
    destroy() {
      destroyed = true;
      cancelDeadline();
      request.destroy();
      if (!pending) return;
      clearTimeout(pending.timer);
      const { error } = pending;
      pending = undefined;
      onError(error, attempts);
    },
  };
}
