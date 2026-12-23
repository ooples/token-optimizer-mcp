import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { Socket, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy } from '../../../src/proxy/server.js';
import {
  CONNECT_RETRY_DELAYS_MS,
  CONNECT_TIMEOUT_MS,
  connectTimeoutFromEnv,
  transportReason,
  sendUpstream,
} from '../../../src/proxy/upstream-connect.js';

const MAX_ATTEMPTS = CONNECT_RETRY_DELAYS_MS.length + 1;
const ENV = [
  'TOKEN_OPTIMIZER_PROXY_ACCOUNTING',
  'TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS',
];

/** What Node raises when every address of a host failed: the message is empty. */
function everyAddressFailed(): Error {
  const inner = [
    Object.assign(new Error('connect ETIMEDOUT 192.0.2.1:443'), {
      code: 'ETIMEDOUT',
    }),
    Object.assign(new Error('connect ENETUNREACH 2001:db8::1:443'), {
      code: 'ENETUNREACH',
    }),
  ];
  return Object.assign(new AggregateError(inner), { code: 'ETIMEDOUT' });
}
const REASON =
  'ETIMEDOUT (connect ETIMEDOUT 192.0.2.1:443; ' +
  'connect ENETUNREACH 2001:db8::1:443)';

let saved: (string | undefined)[];
let directory: string;
let ledger: string;
let upstream: Server;
let upstreamPort: number;
let received: string[];
let handle: (req: IncomingMessage, res: ServerResponse) => void;
let proxy: Awaited<ReturnType<typeof startProxy>>;
/** The options of every connection opened to the fake upstream. */
let connects: Record<string, unknown>[];
/** How many of the next connections to the upstream fail before connecting. */
let failures: number;
/** How many of the next connections to the upstream never complete. */
let stalls: number;

const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

beforeEach(async () => {
  saved = ENV.map((name) => process.env[name]);
  for (const name of ENV) delete process.env[name];
  directory = await mkdtemp(join(tmpdir(), 'proxy-upstream-connect-'));
  ledger = join(directory, 'ledger.jsonl');
  process.env.TOKEN_OPTIMIZER_PROXY_ACCOUNTING = ledger;

  received = [];
  handle = (_req, res) => res.end('{"usage":{"input_tokens":1}}');
  upstream = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push(body);
      handle(req, res);
    });
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, '127.0.0.1', resolve)
  );
  upstreamPort = (upstream.address() as AddressInfo).port;

  connects = [];
  failures = 0;
  stalls = 0;
  const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
  jest.spyOn(Socket.prototype, 'connect').mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const options = args.flat()[0] as Record<string, unknown>;
    if (Number(options?.port) !== upstreamPort)
      return connect.apply(this, args);
    connects.push(options);
    if (stalls > 0) {
      stalls -= 1;
      this.connecting = true;
      return this;
    }
    if (failures === 0) return connect.apply(this, args);
    failures -= 1;
    this.connecting = true;
    setTimeout(() => this.destroy(everyAddressFailed()), 5);
    return this;
  } as never);

  proxy = await startProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await close(proxy.server);
  await close(upstream);
  ENV.forEach((name, i) => {
    if (saved[i] === undefined) delete process.env[name];
    else process.env[name] = saved[i];
  });
  await rm(directory, { recursive: true, force: true });
});

const post = (body = '{"once":true}') =>
  fetch(`http://127.0.0.1:${proxy.port}/v1/test`, { method: 'POST', body });

async function ledgerRows(): Promise<Record<string, unknown>[]> {
  await proxy.ledgerSettled();
  return (await readFile(ledger, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!done() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

test('the connection limit reaches the socket, and the environment sets it', async () => {
  await (await post()).text();
  expect(connects[0].autoSelectFamilyAttemptTimeout).toBe(CONNECT_TIMEOUT_MS);

  upstream.closeAllConnections();
  process.env.TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS = '7000';
  await (await post()).text();
  expect(connects.at(-1)?.autoSelectFamilyAttemptTimeout).toBe(7000);
});

test.each(['', ' ', 'soon', '0', '-1', '1.5', '2147483648'])(
  'an unusable limit %p falls back to the default',
  (raw) => {
    expect(
      connectTimeoutFromEnv({ TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS: raw })
    ).toBe(CONNECT_TIMEOUT_MS);
  }
);

test('a connection that was never established is retried, and sent once', async () => {
  failures = MAX_ATTEMPTS - 1;
  const response = await post();
  expect(response.status).toBe(200);
  await response.text();
  expect(connects).toHaveLength(MAX_ATTEMPTS);
  expect(received).toEqual(['{"once":true}']);
  const rows = await ledgerRows();
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe(200);
});

test('retries are bounded, and the reason reaches the client and the ledger', async () => {
  failures = Infinity;
  const response = await post();
  const reason = `${REASON} (after ${MAX_ATTEMPTS} connection attempts)`;
  expect(response.status).toBe(502);
  expect(await response.text()).toBe(
    `token-optimizer proxy: upstream request failed: ${reason}`
  );
  expect(connects).toHaveLength(MAX_ATTEMPTS);
  expect(received).toEqual([]);
  const rows = await ledgerRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    status: 0,
    transportError: 'ETIMEDOUT',
    transportReason: reason,
  });
});

test('a request that went out is never sent again', async () => {
  handle = (req) => req.socket.destroy();
  const response = await post();
  expect(response.status).toBe(502);
  expect(await response.text()).toContain('socket hang up');
  // Longer than every retry delay together.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(connects).toHaveLength(1);
  expect(received).toHaveLength(1);
});

test('a client that hung up stops the retries', async () => {
  failures = 1;
  const client = httpRequest({
    host: '127.0.0.1',
    port: proxy.port,
    path: '/v1/test',
    method: 'POST',
  });
  client.on('error', () => {});
  client.end('{}');
  await until(() => connects.length === 1);
  // Past the failure at 5 ms, inside the first retry delay.
  await new Promise((resolve) => setTimeout(resolve, 50));
  client.destroy();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(connects).toHaveLength(1);
  expect(received).toEqual([]);
  expect(await ledgerRows()).toHaveLength(1);
});

test('the reason is the message when there is one, else the code or the name', () => {
  expect(transportReason(new Error('socket hang up'))).toBe('socket hang up');
  expect(transportReason(everyAddressFailed())).toBe(REASON);
  expect(
    transportReason(Object.assign(new Error(''), { code: 'ECONNRESET' }))
  ).toBe('ECONNRESET');
  expect(transportReason(new TypeError(''))).toBe('TypeError');
});

test('a second error from the same attempt cannot enqueue another request', async () => {
  const requests: EventEmitter[] = [];
  const send = () => {
    const req = Object.assign(new EventEmitter(), { end() {}, destroy() {} });
    requests.push(req);
    return req as unknown as ClientRequest;
  };
  const report = jest.fn();
  const relay = sendUpstream(send, {}, Buffer.from('once'), jest.fn(), report);
  requests[0].emit('error', everyAddressFailed());
  requests[0].emit('error', new Error('late error'));
  await until(() => requests.length >= 2);
  requests[0].emit('error', new Error('stale error'));
  requests[1].emit('socket', { connecting: false });
  requests[1].emit('error', new Error('already connected'));
  requests[1].emit('error', new Error('second terminal error'));
  // Longer than every retry delay: a third request would have been made by now.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(requests).toHaveLength(2);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledWith(expect.any(Error), 2);
  relay.destroy();
});

test('the only address is given up at the limit, and the request is retried', async () => {
  process.env.TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS = '100';
  stalls = 1;
  const response = await post();
  expect(response.status).toBe(200);
  await response.text();
  expect(connects).toHaveLength(2);
  expect(received).toEqual(['{"once":true}']);
});

test('an only address that never connects is named in the 502', async () => {
  process.env.TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS = '100';
  stalls = Infinity;
  const response = await post();
  expect(response.status).toBe(502);
  expect(await response.text()).toContain(
    `connect ETIMEDOUT 127.0.0.1:${upstreamPort} (after ${MAX_ATTEMPTS} connection attempts)`
  );
  expect(received).toEqual([]);
});

test('the limit does not end a request whose connection was made in time', async () => {
  process.env.TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS = '100';
  handle = (_req, res) => setTimeout(() => res.end('{}'), 400);
  const response = await post();
  expect(response.status).toBe(200);
  await response.text();
  expect(connects).toHaveLength(1);
});

test('the last of several addresses gets the whole limit, and every error is kept', async () => {
  process.env.TOKEN_OPTIMIZER_PROXY_CONNECT_TIMEOUT_MS = '200';
  const socket = Object.assign(new EventEmitter(), { connecting: true });
  const request = Object.assign(new EventEmitter(), {
    end() {},
    destroy: jest.fn<(error?: Error) => void>(),
  });
  const relay = sendUpstream(
    () => request as unknown as ClientRequest,
    { hostname: 'upstream.test', port: 443 },
    Buffer.from(''),
    jest.fn(),
    jest.fn()
  );
  request.emit('socket', socket);
  // Name lookup is not limited.
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(request.destroy).not.toHaveBeenCalled();

  socket.emit('connectionAttempt', '192.0.2.1', 443, 4);
  await new Promise((resolve) => setTimeout(resolve, 100));
  socket.emit('connectionAttemptTimeout', '192.0.2.1', 443, 4);
  const restarted = performance.now();
  socket.emit('connectionAttempt', '2001:db8::1', 443, 6);
  await until(() => request.destroy.mock.calls.length > 0);
  expect(performance.now() - restarted).toBeGreaterThanOrEqual(195);
  expect(transportReason(request.destroy.mock.calls[0][0] as Error)).toBe(
    'ETIMEDOUT (connect ETIMEDOUT 192.0.2.1:443; ' +
      'connect ETIMEDOUT 2001:db8::1:443)'
  );
  relay.destroy();
});
