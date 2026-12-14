/**
 * Edge cases in the extracted core's public pipeline APIs that the proxy never
 * reached but a core host can: each pins a boundary the core itself now holds.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { PassThrough } from 'node:stream';
import {
  tapUsage,
  scanUsage,
  type RequestUsage,
} from '@ooples/token-optimizer-core';
import {
  scanRequest,
  serialiseKeepingPrefix,
} from '@ooples/token-optimizer-core/pipeline/cached-prefix.js';
import {
  KeepWarm,
  type PingOutcome,
  type WarmTarget,
} from '@ooples/token-optimizer-core/pipeline/keep-warm.js';
import {
  ResponseDedup,
  replaceJsonText,
  responseJsonEnvelope,
} from '@ooples/token-optimizer-core/pipeline/response-dedup.js';
import { createTransformationLog } from '@ooples/token-optimizer-core/pipeline/transformations.js';
import type { AccountingRecord } from '@ooples/token-optimizer-core/accounting/accounting.js';

describe('tapUsage', () => {
  it('completes when the decoder fails before the source ends', async () => {
    const source = new PassThrough();
    source.resume();
    const done = new Promise<RequestUsage>((resolve) =>
      tapUsage(source, resolve, 'gzip')
    );
    source.write(Buffer.alloc(400, 7)); // not gzip: the decoder errors now
    await new Promise((r) => setTimeout(r, 50));
    source.end();
    const result = await Promise.race([
      done,
      new Promise<'hung'>((r) => setTimeout(() => r('hung'), 1000)),
    ]);
    expect(result).toEqual({});
  });
});

describe('usage parser', () => {
  it('reads usage from an SSE stream with CR-only line endings', () => {
    const usage: RequestUsage = {};
    scanUsage(': ping\r\rdata: {"usage":{"output_tokens":7}}\r\r', usage);
    expect(usage.output_tokens).toBe(7);
  });

  it('treats a CRLF split across writes as one line ending', () => {
    const usage: RequestUsage = {};
    const stream = new PassThrough();
    const done = new Promise<RequestUsage>((r) => tapUsage(stream, r));
    stream.resume();
    stream.write('data: {"usage":{"input_tokens":3}}\r');
    stream.write('\n\r\ndata: {"usage":{"output_tokens":7}}\r\n\r\n');
    stream.end();
    return done.then((u) => {
      Object.assign(usage, u);
      expect(usage).toEqual({ input_tokens: 3, output_tokens: 7 });
    });
  });

  it('resumes at the next SSE event after a depth rejection', () => {
    const usage: RequestUsage = {};
    const deep = '['.repeat(129) + ']'.repeat(129);
    scanUsage(
      `data: ${deep}\n\ndata: {"usage":{"output_tokens":7}}\n\n`,
      usage
    );
    expect(usage.output_tokens).toBe(7);
  });

  it('still rejects a whole plain-JSON document past the depth cap', () => {
    const usage: RequestUsage = {};
    scanUsage(
      `{"a":${'['.repeat(129)}${']'.repeat(129)},"usage":{"output_tokens":7}}`,
      usage
    );
    expect(usage.output_tokens).toBeUndefined();
  });
});

describe('cached-prefix', () => {
  it('does not report an unterminated request as scanned', () => {
    expect(scanRequest('{"messages":[1]')).toBeNull();
    expect(scanRequest('{"messages":[1],"x":2')).toBeNull();
    expect(scanRequest('{"messages":[1]} trailing')).toBeNull();
    expect(scanRequest('{"messages":[1],"x":{"y":[2]}}  ')).not.toBeNull();
  });

  it('serialises undefined values the way JSON.stringify does', () => {
    const original = '{"messages":[1]}';
    const a = serialiseKeepingPrefix(original, {
      messages: [1],
      optional: undefined,
    });
    expect(a).toBe('{"messages":[1]}');
    const b = serialiseKeepingPrefix(original, { messages: [1, undefined, 2] });
    expect(b).toBe('{"messages":[1,null,2]}');
    const c = serialiseKeepingPrefix(original, { messages: [1, , 3] });
    expect(c).toBe('{"messages":[1,null,3]}');
  });
});

describe('response dedup', () => {
  it('rejects an entry larger than the whole budget without evicting', () => {
    const dedup = new ResponseDedup();
    const text = 'x'.repeat(512);
    expect(() => dedup.replace(text, 'a'.repeat(2_096_641))).not.toThrow();
    const kept = 'y'.repeat(600);
    expect(dedup.replace(kept, 'first')).toBe(kept);
    expect(dedup.replace(text, 'b'.repeat(2_096_641))).toBe(text);
    // The earlier observation survived.
    expect(dedup.replace(kept, 'second')).toContain('first');
  });

  it('patches the top-level field by its decoded key, never a nested one', () => {
    const raw =
      '{"chunk_id":"a","wall_time_seconds":0.1,"exit_code":0,"\\u006futput":"old","nested":{"output":"other"}}';
    expect(responseJsonEnvelope(raw)).toBe('old');
    const out = replaceJsonText(raw, 'output', 'new');
    // Ambiguous by decoded key: left as it was rather than patching `nested`.
    expect(out).toBe(raw);
    const plain =
      '{"chunk_id":"b","wall_time_seconds":0.1,"exit_code":0,"\\u006futput":"old"}';
    expect(responseJsonEnvelope(plain)).toBe('old');
    expect(JSON.parse(replaceJsonText(plain, 'output', 'new')).output).toBe(
      'new'
    );
  });
});

describe('transformation log handles', () => {
  const rec = (n: number): AccountingRecord => ({
    ts: new Date(0).toISOString(),
    path: `/p?n=${n}`,
    status: 200,
    compressed: true,
    beforeBytes: 10,
    afterBytes: 5,
  });
  it('binds each handle to its insertion, even for a reused entry object', () => {
    const log = createTransformationLog(1);
    const entry = rec(1);
    const stale = log.record(entry);
    const current = log.record(entry);
    stale({ measured: false, reason: 'queue-full' });
    expect(log.recent()[0].tokens).toBeUndefined();
    current({ measured: false, reason: 'timeout' });
    expect(log.recent()[0].tokens).toEqual({
      measured: false,
      reason: 'timeout',
    });
  });
});

describe('keep-warm core boundary', () => {
  afterEach(() => jest.useRealTimers());
  const target = (ttlMs: number): WarmTarget => ({
    upstream: 'https://example.invalid',
    path: '/v1/messages',
    headers: {},
    body: Buffer.from(
      JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(50) }] })
    ),
    ttlMs,
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('rejects a maxPings that is not a nonnegative integer', () => {
    for (const bad of [NaN, -1, 1.5, Infinity])
      expect(() => new KeepWarm({ maxPings: bad })).toThrow(RangeError);
    expect(() => new KeepWarm({ maxPings: 0 })).not.toThrow();
    expect(() => new KeepWarm({})).not.toThrow();
  });

  it('waits until near expiry for a TTL past the Node timer range', async () => {
    jest.useFakeTimers();
    let sent = 0;
    const warm = new KeepWarm({
      minPrefixBytes: 1,
      maxPings: 1,
      sender: async () => {
        sent++;
        return { status: 200, json: { usage: { cache_read_input_tokens: 5 } } };
      },
    });
    const ttl = 30 * 24 * 60 * 60 * 1000;
    warm.seen('k', target(ttl));
    await jest.advanceTimersByTimeAsync(1000);
    expect(sent).toBe(0);
    await jest.advanceTimersByTimeAsync(ttl - 4 * 60 * 1000 - 2000);
    expect(sent).toBe(0);
    await jest.advanceTimersByTimeAsync(2000);
    expect(sent).toBe(1);
    warm.stop();
  });

  it('normalizes usage counts and stops on a nonpositive read', async () => {
    jest.useFakeTimers();
    const seen: PingOutcome[] = [];
    let sent = 0;
    const warm = new KeepWarm({
      minPrefixBytes: 1,
      maxPings: 5,
      onPing: (o) => seen.push(o),
      sender: async () => {
        sent++;
        return {
          status: 200,
          json: {
            usage: {
              cache_read_input_tokens: -1,
              cache_creation_input_tokens: '9',
              input_tokens: 2.5,
              output_tokens: NaN,
            },
          },
        };
      },
    });
    warm.seen('k', target(10_000));
    await jest.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(sent).toBe(1);
    expect(seen[0]).toMatchObject({
      cacheRead: 0,
      cacheWrite: 0,
      input: 0,
      output: 0,
    });
    expect(warm.size()).toBe(0);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(sent).toBe(1);
  });

  it('keeps observer failures out of the scheduler', async () => {
    jest.useFakeTimers();
    let sent = 0;
    for (const onPing of [
      () => {
        throw new Error('observer broke');
      },
      () => Promise.reject(new Error('async observer broke')),
    ]) {
      sent = 0;
      const warm = new KeepWarm({
        minPrefixBytes: 1,
        maxPings: 2,
        onPing: onPing as (o: PingOutcome) => void,
        sender: async () => {
          sent++;
          return {
            status: 200,
            json: { usage: { cache_read_input_tokens: 5 } },
          };
        },
      });
      warm.seen('k', target(10_000));
      await jest.advanceTimersByTimeAsync(10_000);
      await flush();
      expect(sent).toBe(1);
      expect(warm.size()).toBe(1); // re-armed for its second ping
      await jest.advanceTimersByTimeAsync(10_000);
      await flush();
      expect(sent).toBe(2);
      expect(warm.size()).toBe(0);
      warm.stop();
    }
  });

  it('a ping completing after its entry was replaced does not touch the newer lifetime', async () => {
    jest.useFakeTimers();
    let now = 0;
    let release: (() => void) | undefined;
    const warm = new KeepWarm({
      minPrefixBytes: 1,
      maxPings: 3,
      now: () => now,
      sender: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              status: 200,
              json: { usage: { cache_read_input_tokens: 5 } },
            });
        }),
    });
    warm.seen('k', target(600_000)); // 10 min TTL, margin 60s -> fires at 540s
    await jest.advanceTimersByTimeAsync(540_000);
    expect(release).toBeDefined();
    // A newer real turn replaces the entry with a 5-minute lifetime.
    now = 540_000;
    warm.seen('k', target(300_000));
    // The old ping completes late; it must not record its 10-minute TTL.
    release!();
    await flush();
    now = 540_000 + 300_000 + 60_001;
    expect(warm.expired('k')).toBe(true);
    warm.stop();
  });
});
