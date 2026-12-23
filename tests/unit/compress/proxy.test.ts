import { describe, it, expect, afterEach, afterAll, jest } from '@jest/globals';
import { createServer, request as httpRequest, type Server } from 'node:http';
import {
  bodyLimitFor,
  compressBody,
  defaultUpstreamServes,
  proxyEnabled,
  startProxy,
  upstreamIsDefault,
  upstreamIsSafe,
  requestPath,
  knowledgeEnabled,
  keepToolsFromEnv,
  deferToolsEnabled,
} from '../../../src/proxy/server.js';
import { netSavingEnabled } from '../../../src/proxy/server.js';
import { anchorStore } from '../../../src/compress/anchor.js';
import { resolveTuning } from '../../../packages/core/src/compress/options.js';
import { rehydrate } from '../../../packages/core/src/compress/rehydrate.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_KEEP_RELEVANT } from '../../../src/compress/tools.js';
import { variedRows } from './varied-rows.js';

// SIZED TO THE WORK, NOT JEST'S DEFAULT. These tests spawn git or write
// packs; the slowest took 2.5 s alone, and under a full parallel
// run on a Windows machine with endpoint protection the same I/O went past
// 5 s, with the failing test changing between runs.
jest.setTimeout(20_000);

/**
 * A project root with no graph in it.
 *
 * `startProxy` falls back to `process.cwd()` when no root is given, so without
 * this every test below would load THIS repository's findings and inject them --
 * and the assertions about how many bytes reach the wire would then depend on how
 * much the developer's graph happens to hold. That is how the two wire tests came
 * to pass in CI, where a fresh clone has no graph, and fail on a working machine.
 */
const EMPTY_PROJECT = mkdtempSync(join(tmpdir(), 'proxy-no-graph-'));

/**
 * The proxy, against a real upstream rather than a mock.
 *
 * The request that goes on the wire is the thing under test, so these run a
 * stand-in HTTP server and assert what it actually received -- the same
 * standard the harvest dialect tests are held to. A mock would let the proxy
 * pass while sending something the provider would reject.
 */

const rows = (n: number) =>
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      id: `doc_${i}`,
      score: 0.5,
      title:
        'A reasonably long result title so the payload has some bulk to it',
      metadata: { author: 'Someone', category: 'technical' },
    }))
  );

const bodyOf = (messages: unknown) =>
  Buffer.from(JSON.stringify({ messages }), 'utf8');
/**
 * A sink that works, and one that does not.
 *
 * The proxy's real sink returns an empty string when the write fails, and an
 * empty string is not a path. Both cases are exercised: with a home for the
 * content the engines elide, without one they must keep it.
 */
let spilled: string[] = [];
const spill = (content: string, hint: string): string => {
  spilled.push(content);
  return `/spill/${spilled.length}-${hint}`;
};
const noSpill = (_content: string, _hint: string): string => '';

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.map((s) => new Promise<void>((r) => s.close(() => r())))
  );
  servers = [];
  spilled = [];
});

afterAll(() => {
  // The empty project directory is this suite's, so it goes when the suite does.
  rmSync(EMPTY_PROJECT, { recursive: true, force: true });
});

/** A stand-in provider that records what it was sent. */
function upstream(
  handler?: (body: string) => {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
  }
) {
  const seen: {
    body?: string;
    headers?: Record<string, unknown>;
    url?: string;
  } = {};
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.body = raw;
      seen.headers = req.headers;
      seen.url = req.url;
      const reply = handler?.(raw) ?? {};
      res.writeHead(reply.status ?? 200, {
        'content-type': 'application/json',
        ...(reply.headers ?? {}),
      });
      res.end(reply.body ?? '{"ok":true}');
    });
  });
  servers.push(server);
  return new Promise<{ url: string; seen: typeof seen }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, seen });
    });
  });
}

it('forwards Anthropic tool-search references and beta headers unchanged', async () => {
  const reference = { type: 'tool_reference', tool_name: 'mcp__wiki_query' };
  const response = JSON.stringify({ content: [reference] });
  const provider = await upstream(() => ({ body: response }));
  const proxy = await startProxy({
    projectRoot: EMPTY_PROJECT,
    upstream: provider.url,
    knowledge: false,
  });
  servers.push(proxy.server);
  const payload = {
    tools: [
      { type: 'tool_search_tool_regex_20251119', name: 'tool_search' },
      {
        name: 'mcp__wiki_query',
        description: 'Query knowledge',
        defer_loading: true,
        input_schema: { type: 'object' },
      },
    ],
    messages: [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'search-1',
            name: 'tool_search',
            input: { pattern: 'wiki' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'search-1',
            content: [reference],
          },
        ],
      },
    ],
  };
  const reply = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'anthropic-beta': 'advanced-tool-use-2025-11-20',
    },
    body: JSON.stringify(payload),
  });
  expect(await reply.text()).toBe(response);
  const sent = JSON.parse(provider.seen.body!);
  expect(sent.messages).toEqual(payload.messages);
  expect(sent.tools).toEqual(payload.tools);
  // The client's betas pass through unchanged (clearing, which adds its own, is opt-in).
  expect(provider.seen.headers?.['anthropic-beta']).toBe(
    'advanced-tool-use-2025-11-20'
  );
});

describe('proxyEnabled', () => {
  it('is on by default with an explicit opt-out', () => {
    expect(proxyEnabled({})).toBe(true);
    expect(proxyEnabled({ TOKEN_OPTIMIZER_PROXY: ' OFF ' })).toBe(false);
    expect(proxyEnabled({ TOKEN_OPTIMIZER_PROXY: '1' })).toBe(true);
    expect(proxyEnabled({ TOKEN_OPTIMIZER_PROXY: 'true' })).toBe(true);
  });

  it('yields to the kill switch even when asked for', () => {
    expect(
      proxyEnabled({ TOKEN_OPTIMIZER_PROXY: '1', TOKEN_OPTIMIZER_MODE: 'off' })
    ).toBe(false);
  });
});

describe('compressBody', () => {
  it('compresses a large provider request', () => {
    const body = bodyOf([
      { role: 'user', content: [{ type: 'text', text: rows(80) }] },
    ]);
    const out = compressBody(body, spill);
    expect(out.summary.compressed).toBe(true);
    expect(out.body.length).toBeLessThan(body.length);
  });

  it('keeps rows it has nowhere to spill, and still minifies', () => {
    // A failed sink is reported as an empty string. Eliding against it would
    // leave a marker naming a row count and offering no way back -- the
    // dangling reference this whole design exists to avoid. The rows survive,
    // and the lossless half of the work is still done.
    // VARIED ROWS. `rows(80)` is folded losslessly by the array templater, so
    // the engine never reaches an elision and never asks the sink -- which
    // would leave the spill-failure path below unexercised, the exact blind
    // spot the counter under test exists to close.
    const payload = JSON.stringify(variedRows(80));
    const body = bodyOf([
      { role: 'user', content: [{ type: 'text', text: payload }] },
    ]);

    // THE ATTEMPT IS THE POINT, and asserting only "the rows survive" did not check
    // for it. `rows(80)` is already compact, so the content comes back unchanged
    // whether the spill failed and the engine declined -- the behaviour under test --
    // or the engine never reached an elision at all. The second case would pass while
    // the spill-failure path went entirely unexercised, so the call is counted.
    let asked = 0;
    const failingSpill = (content: string, hint: string) => {
      asked += 1;
      return noSpill(content, hint);
    };

    const out = compressBody(body, failingSpill);
    const sent = JSON.parse(out.body.toString('utf8'));

    expect(asked).toBeGreaterThan(0);
    // EVERY ROW SURVIVES, recovered through the decoder rather than by requiring
    // the text back unchanged. `rows(80)` used to come back byte for byte because
    // the array templater refused a row holding an object at all; it now encodes
    // this shape losslessly without any sink, so byte-equality would demand the
    // old inability rather than the property named above. What must not happen is
    // an elision against the failed sink -- a marker naming rows with no way back --
    // and decoding to the original payload is exactly the proof that none was made.
    // WITH THE KEY THIS CALL MINTED, which is why `compressBody` returns one per
    // compressed block. Handed none the decoder honours no marker at all and
    // this assertion would fail for the wrong reason -- on a body that is in
    // fact perfectly invertible.
    expect(
      rehydrate(sent.messages[0].content[0].text, out.stamps[0] ?? null)
    ).toBe(payload);
  });

  // FAIL OPEN, every branch.
  it('forwards a body that is not JSON untouched', () => {
    const body = Buffer.from('x'.repeat(9000), 'utf8');
    const out = compressBody(body, noSpill);
    expect(out.body).toBe(body);
    expect(out.summary.reason).toBe('body is not JSON');
  });

  it('forwards JSON with no messages array untouched', () => {
    const body = Buffer.from(
      JSON.stringify({ prompt: 'x'.repeat(9000) }),
      'utf8'
    );
    expect(compressBody(body, noSpill).summary.reason).toBe(
      'no messages array'
    );
  });

  it('leaves a small body alone', () => {
    const body = bodyOf([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ]);
    expect(compressBody(body, noSpill).summary.reason).toBe(
      'below the size floor'
    );
  });

  it('never sends more than it was given', () => {
    // Incompressible bulk: the result must be the original, not a larger
    // rewrite. "Compression increasing prompt size" is a real defect class.
    const noise = Array.from({ length: 9000 }, (_, i) =>
      String.fromCharCode(33 + (i % 90))
    ).join('');
    const body = bodyOf([
      { role: 'user', content: [{ type: 'text', text: noise }] },
    ]);
    const out = compressBody(body, noSpill);
    expect(out.body.length).toBeLessThanOrEqual(body.length);
  });

  // THE CLIENT'S CACHED PREFIX IS KEPT UNLESS REWRITING IT PAYS ON THIS TURN.
  // With no anchor store nothing says what later turns will do, so the cache
  // is broken only when the rewrite removes at least `breakEvenRewriteShare(0)`
  // of the prefix -- 92%, where a 1.25x write of what is left costs less than
  // the 0.1x read of the original. Both sides of that line are pinned, under
  // the library tuning: the proxy's default also moves whole blocks out, which
  // removes far more than 92% of any block it moves and would hide the line.
  const LIBRARY = resolveTuning();
  const withCachedFirst = (cached: string, fresh: string) =>
    bodyOf([
      {
        role: 'user',
        content: [
          { type: 'text', text: cached, cache_control: { type: 'ephemeral' } },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: fresh }] },
    ]);

  it('keeps the cached prefix when rewriting it would not pay on this turn', () => {
    // The engine takes about 86% off these rows, which is short of the line.
    const cached = JSON.stringify(variedRows(40));
    // NOT VACUOUS: uncached, the same block does shrink, so keeping it below
    // is a decision rather than an engine that had nothing to do.
    const alone = JSON.parse(
      compressBody(
        bodyOf([{ role: 'user', content: [{ type: 'text', text: cached }] }]),
        spill,
        undefined,
        undefined,
        LIBRARY
      ).body.toString('utf8')
    );
    expect(alone.messages[0].content[0].text.length).toBeLessThan(
      cached.length
    );

    const out = compressBody(
      withCachedFirst(cached, rows(80)),
      spill,
      undefined,
      undefined,
      LIBRARY
    );
    const sent = JSON.parse(out.body.toString('utf8'));
    expect(sent.messages[0].content[0].text).toBe(cached);
    expect(sent.messages[1].content[0].text.length).toBeLessThan(
      rows(80).length
    );
  });

  it('rewrites the cached prefix when that is cheaper even at a cache write', () => {
    // Uniform rows template down by about 94%, past the line.
    const cached = rows(80);
    const out = compressBody(
      withCachedFirst(cached, rows(80)),
      spill,
      undefined,
      undefined,
      LIBRARY
    );
    const sent = JSON.parse(out.body.toString('utf8'));
    const now: string = sent.messages[0].content[0].text;
    expect(now).not.toBe(cached);
    expect(now.length * 1.25).toBeLessThan(cached.length * 0.1);
  });
});

describe('the proxy on the wire', () => {
  it('forwards the compressed body and returns the upstream response', async () => {
    const { url, seen } = await upstream();
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      upstream: url,
    });
    servers.push(server);

    const payload = JSON.stringify({
      messages: [{ role: 'user', content: [{ type: 'text', text: rows(80) }] }],
    });
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'sk-test-secret',
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(seen.url).toBe('/v1/messages');
    expect(seen.body!.length).toBeLessThan(payload.length);
  });

  it('forwards credentials verbatim, without storing them', async () => {
    const { url, seen } = await upstream();
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      upstream: url,
    });
    servers.push(server);

    await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'sk-test-secret',
      },
      body: JSON.stringify({
        messages: [
          { role: 'user', content: [{ type: 'text', text: rows(80) }] },
        ],
      }),
    });

    expect(seen.headers!['x-api-key']).toBe('sk-test-secret');
  });

  // Alternative A #3463.
  it('preserves response headers, including Location', async () => {
    // Their issue is a proxy losing Location on the way back. Headers are
    // copied rather than reconstructed for exactly this reason.
    const { url } = await upstream(() => ({
      status: 302,
      headers: { location: 'https://example.test/moved', 'x-trace': 'abc123' },
    }));
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      upstream: url,
    });
    servers.push(server);

    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
      redirect: 'manual',
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://example.test/moved');
    expect(response.headers.get('x-trace')).toBe('abc123');
  });

  it('reports an upstream failure instead of hanging', async () => {
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      projectRoot: EMPTY_PROJECT,
      upstream: 'http://127.0.0.1:1',
    });
    servers.push(server);

    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    expect(response.status).toBe(502);
    expect(await response.text()).toContain('upstream request failed');
  });

  it('summarises sizes without ever seeing a payload', async () => {
    const { url } = await upstream();
    const summaries: unknown[] = [];
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      projectRoot: EMPTY_PROJECT,
      upstream: url,
      onSummary: (s) => summaries.push(s),
    });
    servers.push(server);

    await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'user', content: [{ type: 'text', text: rows(80) }] },
        ],
      }),
    });

    expect(summaries).toHaveLength(1);
    const summary = summaries[0] as Record<string, unknown>;
    expect(summary.compressed).toBe(true);
    expect(Number(summary.beforeBytes)).toBeGreaterThan(
      Number(summary.afterBytes)
    );
    // The summary carries sizes and a path, never content.
    expect(JSON.stringify(summary)).not.toContain('doc_0');
  });

  it('binds loopback only', async () => {
    const { server } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      upstream: 'http://127.0.0.1:1',
    });
    servers.push(server);
    const address = server.address();
    expect(typeof address === 'object' && address ? address.address : '').toBe(
      '127.0.0.1'
    );
  });
});

describe('the upstream a proxy will talk to', () => {
  it('refuses cleartext to anywhere but this machine', () => {
    // Every request through here carries the user's provider key in a header,
    // forwarded verbatim. An http upstream puts that key on the wire in the
    // clear, and the override that sets it is one environment variable.
    expect(upstreamIsSafe('http://api.example.com')).toBe(false);
    expect(upstreamIsSafe('http://10.0.0.5:8080')).toBe(false);
    expect(upstreamIsSafe('ftp://example.com')).toBe(false);
    expect(upstreamIsSafe('not a url')).toBe(false);
  });

  it('allows https anywhere, and http on loopback', () => {
    // Loopback has to stay allowed: the stand-in provider in this very file
    // runs on 127.0.0.1, and so does anyone debugging with a local recorder.
    expect(upstreamIsSafe('https://api.anthropic.com')).toBe(true);
    expect(upstreamIsSafe('http://127.0.0.1:8123')).toBe(true);
    expect(upstreamIsSafe('http://localhost:8123')).toBe(true);
    expect(upstreamIsSafe('http://[::1]:8123')).toBe(true);
  });

  it('refuses to start against an unsafe upstream instead of leaking quietly', async () => {
    // The one place in this file that does NOT fail open. Carrying on would
    // send credentials in cleartext, and doing that quietly is the harm.
    await expect(
      startProxy({
        projectRoot: EMPTY_PROJECT,
        upstream: 'http://api.example.com',
      })
    ).rejects.toThrow(/refusing to forward credentials/);
  });
});

describe('hop-by-hop headers', () => {
  /**
   * Sent with `node:http`, not `fetch`.
   *
   * undici treats `Connection` and `Transfer-Encoding` as forbidden header
   * names and drops them, so a fetch-based test cannot construct the request
   * that exposes the bug -- it would pass against the broken code too. The
   * whole point here is a client that really does send chunked framing.
   */
  const sendChunked = (
    port: number,
    body: string,
    headers: Record<string, string>
  ) =>
    new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/messages',
          headers: { 'content-type': 'application/json', ...headers },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve());
        }
      );
      req.on('error', reject);
      req.end(body);
    });

  it('does not forward transfer-encoding alongside its own content-length', async () => {
    // A chunked client request carries `transfer-encoding: chunked`. The body
    // is rewritten here, so content-length must be set -- and sending both is
    // two conflicting framing headers, which a strict upstream rejects.
    const { url, seen } = await upstream();
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      upstream: url,
    });
    servers.push(server);

    await sendChunked(
      port,
      JSON.stringify({
        messages: [
          { role: 'user', content: [{ type: 'text', text: rows(80) }] },
        ],
      }),
      {
        'transfer-encoding': 'chunked',
        connection: 'keep-alive, x-custom-hop',
        'x-custom-hop': 'should not survive',
      }
    );

    expect(seen.headers!['transfer-encoding']).toBeUndefined();
    expect(seen.headers!['content-length']).toBeDefined();
    // A header the client named in `Connection` is single-hop by its own say-so.
    expect(seen.headers!['x-custom-hop']).toBeUndefined();
  });
});

describe('the destination is ours to choose', () => {
  it('refuses a request target that names its own host', () => {
    // HTTP allows an absolute-form target, and a proxy is what that form
    // exists for -- so it arrives here legitimately shaped. `new URL(req.url,
    // upstream)` ignores the base entirely and resolves to the host in the
    // target, which would send the provider key to whoever asked.
    expect(requestPath('http://elsewhere.example/v1/messages')).toBeNull();
    expect(requestPath('https://elsewhere.example/v1/messages')).toBeNull();
    // Protocol-relative: same theft, our scheme.
    expect(requestPath('//elsewhere.example/v1/messages')).toBeNull();
    // A backslash reads as a slash to several parsers.
    expect(requestPath('/\\elsewhere.example/v1/messages')).toBeNull();
  });

  it('accepts an ordinary path and query', () => {
    expect(requestPath('/v1/messages')).toBe('/v1/messages');
    expect(requestPath('/v1/messages?beta=true')).toBe(
      '/v1/messages?beta=true'
    );
    expect(requestPath(undefined)).toBe('/');
  });

  it('sends credentials to the configured upstream and nowhere else', async () => {
    // The end-to-end version: a stand-in attacker and a stand-in provider,
    // and an absolute-form target aimed at the attacker. The key must not
    // arrive there, and the proxy must say why rather than forward it.
    const attacker = await upstream();
    const provider = await upstream();
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      upstream: provider.url,
    });
    servers.push(server);

    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          // Absolute form, aimed away from the configured upstream.
          path: `${attacker.url}/v1/messages`,
          headers: {
            'content-type': 'application/json',
            'x-api-key': 'sk-test-secret',
          },
        },
        (res) => {
          expect(res.statusCode).toBe(400);
          res.resume();
          res.on('end', () => resolve());
        }
      );
      req.on('error', reject);
      req.end(
        JSON.stringify({
          messages: [
            { role: 'user', content: [{ type: 'text', text: rows(80) }] },
          ],
        })
      );
    });

    expect(attacker.seen.headers).toBeUndefined();
    expect(attacker.seen.body).toBeUndefined();
  });
});

describe('how many tool definitions stay loaded', () => {
  it('keeps the measured default when the variable is absent or blank', () => {
    // A campaign deferred 14 of 26 definitions at this setting and never
    // triggered a single tool search, so the default is the value evidence
    // supports rather than an arbitrary one.
    expect(keepToolsFromEnv({})).toBe(DEFAULT_KEEP_RELEVANT);
    expect(keepToolsFromEnv({ TOKEN_OPTIMIZER_PROXY_KEEP_TOOLS: '   ' })).toBe(
      DEFAULT_KEEP_RELEVANT
    );
  });

  it('takes the value asked for, including nothing kept at all', () => {
    expect(keepToolsFromEnv({ TOKEN_OPTIMIZER_PROXY_KEEP_TOOLS: '12' })).toBe(
      12
    );
    // Zero is a real setting -- defer every large definition -- and must not
    // be confused with unset, which is what a falsy check would do.
    expect(keepToolsFromEnv({ TOKEN_OPTIMIZER_PROXY_KEEP_TOOLS: '0' })).toBe(0);
  });

  it('falls back rather than throwing on a value that makes no sense', () => {
    // A typo in an environment variable must not take a session down, and a
    // NaN reaching the ranker would defer an arbitrary set of tools.
    for (const bad of ['five', '-1', '2.5', 'Infinity']) {
      expect(keepToolsFromEnv({ TOKEN_OPTIMIZER_PROXY_KEEP_TOOLS: bad })).toBe(
        DEFAULT_KEEP_RELEVANT
      );
    }
  });
});

describe('the cached-knowledge block', () => {
  it('is on by default with an independent opt-out', () => {
    expect(knowledgeEnabled({})).toBe(true);
    expect(knowledgeEnabled({ TOKEN_OPTIMIZER_PROXY: '1' })).toBe(true);
    expect(knowledgeEnabled({ TOKEN_OPTIMIZER_PROXY_KNOWLEDGE: '0' })).toBe(
      false
    );
    expect(knowledgeEnabled({ TOKEN_OPTIMIZER_PROXY: '0' })).toBe(false);
    expect(knowledgeEnabled({ TOKEN_OPTIMIZER_PROXY_KNOWLEDGE: '1' })).toBe(
      true
    );
  });

  it('yields to the kill switch', () => {
    expect(
      knowledgeEnabled({
        TOKEN_OPTIMIZER_PROXY_KNOWLEDGE: '1',
        TOKEN_OPTIMIZER_MODE: 'off',
      })
    ).toBe(false);
  });

  it('adds nothing to the wire when no findings are supplied', () => {
    // The default path, and it has to stay byte-for-byte what it was before
    // this feature existed.
    const body = bodyOf([
      { role: 'user', content: [{ type: 'text', text: rows(80) }] },
    ]);
    const out = compressBody(body, spill);
    const sent = JSON.parse(out.body.toString('utf8'));
    expect(sent.system).toBeUndefined();
    expect(out.summary.injectedChars).toBeUndefined();
  });

  it('declines to inject without an anchor store, which is what knows it is free', () => {
    // The cache-stability argument rests entirely on the anchor decision:
    // without a store there is no way to tell whether rewriting the prefix is
    // already paid for, and no way to replay the same block next turn.
    const body = Buffer.from(
      JSON.stringify({
        system: 'You are a coding agent.',
        messages: [
          { role: 'user', content: [{ type: 'text', text: rows(80) }] },
        ],
      }),
      'utf8'
    );
    const out = compressBody(body, spill, undefined, [
      { key: 'k', claim: 'a finding nobody will see', confidence: 0.95 },
    ]);
    const sent = JSON.parse(out.body.toString('utf8'));
    expect(sent.system).toBe('You are a coding agent.');
  });

  it('puts supplied findings in the system prompt and charges for them', () => {
    const body = Buffer.from(
      JSON.stringify({
        system: 'You are a coding agent.',
        messages: [
          { role: 'user', content: [{ type: 'text', text: rows(80) }] },
        ],
      }),
      'utf8'
    );
    const out = compressBody(body, spill, anchorStore(), [
      {
        key: 'k',
        type: 'failure',
        claim: 'npm install bumps zod and breaks tsc; use npm ci',
        confidence: 0.95,
        // The cached prefix takes verified findings only -- a claim there is
        // re-read every turn, so the bar is higher than for the wiki itself.
        confidenceLabel: 'verified',
      },
    ]);
    const sent = JSON.parse(out.body.toString('utf8'));

    expect(String(sent.system)).toContain('npm ci');
    // Charged, not hidden. A summary that reported only the byte reduction
    // beside a deliberate addition would be a false report.
    expect(out.summary.injectedChars).toBeGreaterThan(0);
  });

  it("never puts findings in a subagent's system prompt, so it cannot flap between turns", () => {
    // A subagent's conversation key is its siblings' too; the block rode on its
    // first request and on none after, re-writing its whole context on call 2.
    const finding = {
      key: 'k',
      type: 'failure',
      claim: 'npm install bumps zod and breaks tsc; use npm ci',
      confidence: 0.95,
      confidenceLabel: 'verified',
    };
    const system = [
      {
        type: 'text',
        text: 'x-anthropic-billing-header: cc_is_subagent=true;',
      },
      { type: 'text', text: 'You are a coding agent.' },
    ];
    const anchors = anchorStore();
    const turn = (messages: unknown[]) =>
      JSON.parse(
        compressBody(
          Buffer.from(JSON.stringify({ system, messages }), 'utf8'),
          spill,
          anchors,
          [finding]
        ).body.toString('utf8')
      ) as { system: unknown };
    const first = turn([
      { role: 'user', content: [{ type: 'text', text: rows(80) }] },
    ]);
    const second = turn([
      { role: 'user', content: [{ type: 'text', text: rows(80) }] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'go on' },
    ]);
    expect(JSON.stringify(first.system)).not.toContain('npm ci');
    expect(second.system).toEqual(first.system);
  });
});

describe('what the proxy refuses to buffer or forward', () => {
  it('answers 413 rather than buffering an unbounded body', async () => {
    // ANY LOCAL PROCESS CAN STREAM AT A LOOPBACK LISTENER, and `Buffer.concat` over a
    // stream nobody bounded is an out-of-memory kill with no error to act on. The limit
    // is lowered here rather than sending 64MB, which is the same code path.
    const { url } = await upstream();
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      projectRoot: EMPTY_PROJECT,
      upstream: url,
      maxBodyBytes: 4096,
    });
    servers.push(server);

    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(20_000),
    });

    expect(response.status).toBe(413);
    expect(await response.text()).toContain('exceeds 4096 bytes');
  });

  it('still forwards a body under the limit', async () => {
    // The control: a limit that rejected everything would pass the test above.
    //
    // INJECTION STAYS ON HERE, deliberately. This asserted the body arrived byte for byte, which
    // held only while this repository's own graph had nothing worth injecting: the moment a finding
    // was recorded, the proxy added a `system` block and the comparison failed on a developer
    // machine while CI, with an empty graph, stayed green.
    //
    // Turning injection off would have fixed the symptom and removed the only place where injection
    // being on by default is exercised at all. What this test is the control for is the SIZE LIMIT
    // -- a limit that rejected everything would pass the 413 case above -- so it asserts what that
    // actually requires: the request got through, and the caller's own content arrived intact.
    const { url, seen } = await upstream();
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      projectRoot: EMPTY_PROJECT,
      upstream: url,
      maxBodyBytes: 4096,
    });
    servers.push(server);

    const body = JSON.stringify({
      messages: [{ role: 'user', content: 'hi' }],
    });
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

    expect(response.status).toBe(200);
    const forwarded = JSON.parse(seen.body);
    expect(forwarded.messages).toEqual(JSON.parse(body).messages);
  });

  it('will not raise the ceiling past the built-in one', () => {
    // Lowering is a deployment choice; raising would opt back into the unbounded case.
    expect(bodyLimitFor({ maxBodyBytes: Number.MAX_SAFE_INTEGER })).toBe(
      bodyLimitFor({})
    );
    expect(bodyLimitFor({ maxBodyBytes: 4096 })).toBe(4096);
    expect(bodyLimitFor({ maxBodyBytes: 0 })).toBe(bodyLimitFor({}));
    expect(bodyLimitFor({ maxBodyBytes: -1 })).toBe(bodyLimitFor({}));
  });
});

describe('the default upstream is a guess, and guesses are fenced', () => {
  it('serves the routes Anthropic actually has', () => {
    // Asserted as a predicate rather than end to end, because proving `/v1/messages`
    // gets through under the DEFAULT upstream would mean letting a test reach
    // api.anthropic.com.
    expect(defaultUpstreamServes('/v1/messages')).toBe(true);
    expect(defaultUpstreamServes('/v1/messages/batches')).toBe(true);
    expect(defaultUpstreamServes('/v1/complete')).toBe(true);
    expect(defaultUpstreamServes('/v1/models')).toBe(true);
    // Claude Code's startup connectivity probe, which Anthropic answers 200.
    expect(defaultUpstreamServes('/api/hello')).toBe(true);
    expect(defaultUpstreamServes('/api/hello?x=1')).toBe(true);
    // Exact path only: nothing else under /api/ is admitted with it.
    expect(defaultUpstreamServes('/api/helloworld')).toBe(false);
    expect(defaultUpstreamServes('/api/oauth/token')).toBe(false);
  });

  it('does not serve another provider s routes', () => {
    // A COPILOT TOKEN DELIVERED TO ANTHROPIC is what the default would otherwise do:
    // sixteen clients can be pointed here through their own base-URL variable, and each
    // request carries its own provider s key.
    expect(defaultUpstreamServes('/chat/completions')).toBe(false);
    expect(defaultUpstreamServes('/v1/chat/completions')).toBe(false);
    expect(
      defaultUpstreamServes('/v1beta/models/gemini-pro:generateContent')
    ).toBe(false);
    expect(defaultUpstreamServes('/')).toBe(false);
  });

  it('knows when it is guessing', () => {
    const saved = process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM;
    try {
      delete process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM;
      expect(upstreamIsDefault({})).toBe(true);
      expect(upstreamIsDefault({ upstream: 'https://example.test' })).toBe(
        false
      );
      process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM = 'https://example.test';
      expect(upstreamIsDefault({})).toBe(false);
    } finally {
      if (saved === undefined)
        delete process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM;
      else process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM = saved;
    }
  });

  it('refuses a foreign route when nobody named the provider', async () => {
    const saved = process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM;
    delete process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM;
    try {
      const { server, port } = await startProxy({ projectRoot: EMPTY_PROJECT });
      servers.push(server);

      const response = await fetch(
        `http://127.0.0.1:${port}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer gho_secret',
          },
          body: JSON.stringify({ messages: [] }),
        }
      );

      expect(response.status).toBe(421);
      const text = await response.text();
      expect(text).toContain('TOKEN_OPTIMIZER_PROXY_UPSTREAM');
      // The refusal must not echo the credential it just declined to forward.
      expect(text).not.toContain('gho_secret');
    } finally {
      if (saved !== undefined)
        process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM = saved;
    }
  });

  it('leaves an explicitly configured upstream alone', async () => {
    // The fence applies to a GUESS. An operator who named the provider has said which
    // one it is, and every route is then theirs to serve.
    const { url, seen } = await upstream();
    const { server, port } = await startProxy({
      projectRoot: EMPTY_PROJECT,
      upstream: url,
    });
    servers.push(server);

    const response = await fetch(`http://127.0.0.1:${port}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });

    expect(response.status).toBe(200);
    expect(seen.url).toBe('/chat/completions');
  });
});

describe('tool deferral defaults', () => {
  // DEFAULT-ON, decided on the campaign: 11 of 16 THOL tasks cheaper than
  // control with deferral against 4 of 16 without it, at identical scores.
  //
  // Pinned because the DEFAULT is the whole value here. The capability shipped
  // gated behind TOKEN_OPTIMIZER_PROXY_DEFER_TOOLS, nothing set it, and so the
  // ledger recorded deferral on 0 of 351 live requests -- a feature that works
  // and never runs is indistinguishable from one that does not work.
  //
  const enabled = (value: string | undefined) =>
    deferToolsEnabled({ TOKEN_OPTIMIZER_PROXY_DEFER_TOOLS: value });

  it('is on when the variable is unset or empty', () => {
    expect(enabled(undefined)).toBe(true);
    expect(enabled('')).toBe(true);
  });

  it('is off only when explicitly disabled', () => {
    for (const v of ['0', 'false', 'no', 'off', 'OFF', 'False']) {
      expect(enabled(v)).toBe(false);
    }
  });

  it('stays on for any other value, including affirmative ones', () => {
    for (const v of ['1', 'true', 'yes', 'on', 'anything']) {
      expect(enabled(v)).toBe(true);
    }
  });
});

describe('the net-saving switch', () => {
  // OFF BY DEFAULT ON PURPOSE. The cached-knowledge block is a deliberate
  // purchase -- bytes on this request against tool calls on the next few -- so
  // turning it into a hard no-growth rule would change what the proxy does for
  // everyone. It is a switch so that anyone measuring us can hold it either way.
  const PRIOR_NET = process.env.TOKEN_OPTIMIZER_PROXY_NET_SAVING;
  afterEach(() => {
    if (PRIOR_NET === undefined)
      delete process.env.TOKEN_OPTIMIZER_PROXY_NET_SAVING;
    else process.env.TOKEN_OPTIMIZER_PROXY_NET_SAVING = PRIOR_NET;
  });

  it('is off when unset, and off for anything that is not a yes', () => {
    expect(netSavingEnabled({})).toBe(false);
    for (const raw of ['', '0', 'off', 'false', 'no', 'maybe', 'ON1'])
      expect(netSavingEnabled({ TOKEN_OPTIMIZER_PROXY_NET_SAVING: raw })).toBe(
        false
      );
  });

  it('reads the spellings of yes, whatever the case or padding', () => {
    for (const raw of ['1', 'on', 'true', 'yes', ' YES ', 'On'])
      expect(netSavingEnabled({ TOKEN_OPTIMIZER_PROXY_NET_SAVING: raw })).toBe(
        true
      );
  });

  it('never hands upstream more bytes than it was given, once armed', () => {
    // A payload that compresses badly is where the block can overshoot, so the
    // guard is checked on one: prose with no repeated structure to template.
    const prose = Array.from(
      { length: 40 },
      (_, i) =>
        `Paragraph ${i} of unrelated prose with no repeated shape at all, ${i * 7}.`
    ).join(' ');
    const body = bodyOf([
      { role: 'user', content: [{ type: 'text', text: prose }] },
    ]);
    const findings = Array.from({ length: 6 }, (_, i) => ({
      claim:
        `established conclusion ${i} worth carrying forward, ` +
        'x'.repeat(200),
      key: `k${i}`,
      type: 'finding',
      confidence: 0.9,
      origin: 'human',
      pinned: true,
      // VERIFIED AND GLOBAL, because `knowledgeBlock` keeps nothing else
      // (knowledge.ts:237) and would return null -- no block would reach the
      // wire, and the positive control below would then pass vacuously.
      confidenceLabel: 'verified',
      scope: 'global',
    }));

    // AN ANCHOR STORE IS WHAT LETS THE BLOCK BE INJECTED AT ALL: knowledge is
    // only added on a turn the prefix is already free (strategy.ts:698), and
    // with no store there is no such turn -- the summary came back
    // `compression did not pay` and nothing was ever added. A fresh store per
    // arm keeps both on their first turn.
    delete process.env.TOKEN_OPTIMIZER_PROXY_NET_SAVING;
    const unguarded = compressBody(body, noSpill, anchorStore(), findings);
    process.env.TOKEN_OPTIMIZER_PROXY_NET_SAVING = '1';
    const guarded = compressBody(body, noSpill, anchorStore(), findings);

    expect(guarded.body.length).toBeLessThanOrEqual(body.length);
    // AND THE GUARD IS WHAT DID IT: if the unguarded arm had not grown the body
    // the assertion above would hold on its own and prove nothing.
    expect(unguarded.body.length).toBeGreaterThan(body.length);
  });
});

/**
 * THE ONE FIELD THAT TURNS A LEDGER ROW INTO MONEY. Every other number the
 * summary carries is a size, and the provider's price catalog is keyed by
 * model -- so a row without one can report tokens avoided and never a dollar
 * figure. It is read from the parsed request, which means a refusal reached
 * AFTER the parse must still carry it: those rows are exactly the ones an
 * operator asks the cost of.
 */
describe('the model on the summary', () => {
  it('names the model of a request it compressed', () => {
    const body = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-5',
        messages: [
          { role: 'user', content: [{ type: 'text', text: rows(80) }] },
        ],
      }),
      'utf8'
    );
    const out = compressBody(body, spill);
    expect(out.summary.compressed).toBe(true);
    expect(out.summary.model).toBe('claude-sonnet-5');
  });

  it('names the model actually sent when a read-only subagent is routed down', () => {
    const body = Buffer.from(
      JSON.stringify({
        model: 'claude-opus-5-5',
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=2.1.302; cc_is_subagent=true;',
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: rows(80) },
              { type: 'text', text: 'This is a read-only audit of X.' },
            ],
          },
        ],
      }),
      'utf8'
    );
    // Routing is opt-in; turned on here for the ledger's sake, and whatever
    // the runner had set is restored after.
    const before = process.env.TOKEN_OPTIMIZER_PROXY_READONLY_ROUTE;
    try {
      process.env.TOKEN_OPTIMIZER_PROXY_READONLY_ROUTE = 'down';
      const out = compressBody(body, spill);
      expect(JSON.parse(out.body.toString('utf8')).model).toBe(
        'claude-sonnet-5-5'
      );
      expect(out.summary.model).toBe('claude-sonnet-5-5');
      // Off by default: the client's model goes out and is what the ledger prices.
      delete process.env.TOKEN_OPTIMIZER_PROXY_READONLY_ROUTE;
      const plain = compressBody(body, spill);
      expect(JSON.parse(plain.body.toString('utf8')).model).toBe(
        'claude-opus-5-5'
      );
    } finally {
      if (before === undefined)
        delete process.env.TOKEN_OPTIMIZER_PROXY_READONLY_ROUTE;
      else process.env.TOKEN_OPTIMIZER_PROXY_READONLY_ROUTE = before;
    }
  });

  it('names the model of a request it declined after parsing it', () => {
    const body = Buffer.from(
      JSON.stringify({ model: 'claude-sonnet-5', prompt: 'x'.repeat(9000) }),
      'utf8'
    );
    const out = compressBody(body, noSpill);
    expect(out.summary.reason).toBe('no messages array');
    expect(out.summary.model).toBe('claude-sonnet-5');
  });

  it('claims no model when the body never parsed', () => {
    const out = compressBody(Buffer.from('x'.repeat(9000), 'utf8'), noSpill);
    expect(out.summary.model).toBeUndefined();
    // THE CONTROL for the two assertions above: a parsed body that names no
    // model is also left without one, so the field is read rather than guessed.
    const anonymous = Buffer.from(
      JSON.stringify({ prompt: 'x'.repeat(9000) }),
      'utf8'
    );
    expect(compressBody(anonymous, noSpill).summary.model).toBeUndefined();
  });
});

describe('slimmed tool definitions go out on every turn (review on #523)', () => {
  it('strips $schema even on a turn that compresses nothing', () => {
    // Every tool is core, so nothing is deferred; nothing in the messages is
    // compressible. The tools array opens the cached prefix, so the slimmed
    // form must not flip back to the client's bytes on such a turn.
    // Real-sized definitions, so removing `$schema` alone is far below the
    // proxy's minimum saving share and a turn takes the decline branch.
    const words = (seed: number) =>
      Array.from(
        { length: 3000 },
        (_, i) => `w${(i * 7919 + seed * 104729) % 100003}`
      ).join(' ');
    const tool = (name: string) => ({
      name,
      description: words(name.length),
      input_schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {},
      },
    });
    const body = Buffer.from(
      JSON.stringify({
        model: 'claude',
        tools: [tool('Read'), tool('Bash'), tool('Edit')],
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'hi' },
          { role: 'user', content: 'go on' },
        ],
      }),
      'utf8'
    );
    // Turn after turn of one conversation, with the anchor store the running
    // proxy keeps: every turn must send the same slimmed tools bytes.
    const store = anchorStore();
    const turn = (n: number) => {
      const messages = [{ role: 'user', content: 'hello' }];
      for (let i = 0; i < n; i++)
        messages.push(
          { role: 'assistant', content: `step ${i}` },
          { role: 'user', content: `go on ${i}` }
        );
      return Buffer.from(
        JSON.stringify({ ...JSON.parse(body.toString('utf8')), messages }),
        'utf8'
      );
    };
    const toolsSent = [1, 2, 3, 4, 5, 6].map((n) => {
      const out = compressBody(turn(n), spill, store);
      return JSON.stringify(JSON.parse(out.body.toString('utf8')).tools);
    });
    for (const t of toolsSent) expect(t).toBe(toolsSent[0]);
    expect(toolsSent[0]).not.toContain('$schema');
    expect(
      JSON.parse(toolsSent[0]).map((t: { name: string }) => t.name)
    ).toEqual(['Read', 'Bash', 'Edit']);
  });
});

it('answers a sibling first request that passed the cold gate', async () => {
  // A fully read request auto-destroys, so a disconnect check on `req.destroyed`
  // dropped every request after the gate unanswered.
  const provider = await upstream(() => ({ body: '{"ok":"gate"}' }));
  const proxy = await startProxy({
    projectRoot: EMPTY_PROJECT,
    upstream: provider.url,
    knowledge: false,
  });
  servers.push(proxy.server);
  const reply = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'shared context' },
            { type: 'text', text: 'the task' },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(5000),
  });
  expect(await reply.text()).toBe('{"ok":"gate"}');
  expect(provider.seen.body).toContain('the task');
});

it('carries the repository pack, marker moved onto it, identically on every turn', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { gitEnv } = await import('../../../src/proxy/repo-pack.js');
  const repo = mkdtempSync(join(tmpdir(), 'proxy-pack-repo-'));
  // Scrubbed: a GIT_DIR from a hook-driven run would override `-C`.
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', repo, ...args], {
      env: gitEnv(),
    });
  git('init', '-q', '-b', 'master');
  writeFileSync(join(repo, 'a.ts'), 'export function a() {}\n');
  git('add', '-A');
  git(
    '-c',
    'user.email=t@example.com',
    '-c',
    'user.name=t',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'init'
  );
  const bodies: string[] = [];
  const provider = await upstream((raw) => {
    bodies.push(raw);
    return {};
  });
  const proxy = await startProxy({
    projectRoot: EMPTY_PROJECT,
    upstream: provider.url,
    knowledge: false,
    repoPack: {
      dir: mkdtempSync(join(tmpdir(), 'proxy-pack-store-')),
      roots: async () => [repo],
    },
  });
  servers.push(proxy.server);
  const turn = (messages: unknown[]) =>
    fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{ name: 'Read', input_schema: { type: 'object' } }],
        system: [
          {
            type: 'text',
            text: ` - Primary working directory: ${repo}\n - Is a git repository: true\n`,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages,
      }),
    }).then((r) => r.text());
  await turn([{ role: 'user', content: 'Fix it.' }]);
  await turn([
    { role: 'user', content: 'Fix it.' },
    { role: 'assistant', content: 'Looking.' },
    { role: 'user', content: 'Go on.' },
  ]);
  const systems = bodies.map(
    (b) =>
      (JSON.parse(b) as { system: { text: string; cache_control?: unknown }[] })
        .system
  );
  expect(systems[0]).toHaveLength(2);
  expect(systems[0][0].cache_control).toBeUndefined();
  expect(systems[0][1].text).toMatch(/^# Repository pack: /);
  expect(systems[0][1].cache_control).toEqual({ type: 'ephemeral' });
  expect(systems[1][1].text).toBe(systems[0][1].text);
  rmSync(repo, { recursive: true, force: true });
});

it("puts a subagent's task-path pack after the shared prefix, identically each turn", async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { gitEnv } = await import('../../../src/proxy/repo-pack.js');
  const repo = mkdtempSync(join(tmpdir(), 'proxy-task-pack-'));
  // Scrubbed: a GIT_DIR from a hook-driven run would override `-C`.
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', repo, ...args], {
      env: gitEnv(),
    });
  git('init', '-q', '-b', 'master');
  writeFileSync(join(repo, 'a.ts'), 'export function a() {}\n');
  git('add', '-A');
  git(
    '-c',
    'user.email=t@example.com',
    '-c',
    'user.name=t',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'init'
  );
  const bodies: string[] = [];
  const provider = await upstream((raw) => {
    bodies.push(raw);
    return {};
  });
  const proxy = await startProxy({
    projectRoot: EMPTY_PROJECT,
    upstream: provider.url,
    knowledge: false,
    repoPack: {
      dir: mkdtempSync(join(tmpdir(), 'proxy-task-pack-store-')),
      taskPlacement: true,
      roots: async () => [repo],
    },
  });
  servers.push(proxy.server);
  const task = `Fix the bug in ${repo} and report.`;
  const listing = {
    type: 'text',
    text: 'deferred tools and skills '.repeat(200),
    cache_control: { type: 'ephemeral' },
  };
  const turn = (later: unknown[]) =>
    fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{ name: 'Read', input_schema: { type: 'object' } }],
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=2.1.302; cc_is_subagent=true;',
          },
          {
            type: 'text',
            text: ` - Primary working directory: ${tmpdir()}\n - Is a git repository: false\n`,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'shared leading context '.repeat(200) },
              { type: 'text', text: task },
            ],
          },
          // The listing stays at messages[1] on every turn (captured).
          { role: 'system', content: [listing] },
          ...later,
        ],
      }),
    }).then((r) => r.text());
  await turn([]);
  await turn([
    { role: 'assistant', content: 'Looking.' },
    { role: 'user', content: 'Go on.' },
  ]);
  type Sent = {
    messages: {
      role: string;
      content: { text?: string; cache_control?: unknown }[];
    }[];
  };
  const sent = bodies.map((b) => JSON.parse(b) as Sent);
  for (const s of sent) {
    // An order the API accepts: a system turn precedes an assistant turn or ends the array.
    const roles = s.messages.map((m) => m.role);
    expect(
      roles.every(
        (r, i) =>
          r !== 'system' ||
          i === roles.length - 1 ||
          roles[i + 1] === 'assistant'
      )
    ).toBe(true);
    // The pack sits just before the task, after the sibling marker.
    const first = s.messages[0].content;
    expect(first[first.length - 1].text).toBe(task);
    expect(first[first.length - 2].text).toMatch(/^# Repository pack: /);
    expect(first[first.length - 3].cache_control).toEqual({
      type: 'ephemeral',
    });
  }
  const pack = (s: Sent) =>
    s.messages[0].content[s.messages[0].content.length - 2].text;
  expect(pack(sent[1])).toBe(pack(sent[0]));
  rmSync(repo, { recursive: true, force: true });
});

it('asks the provider to clear old tool results, after the client’s own edits, under its beta', async () => {
  const provider = await upstream(() => ({}));
  const proxy = await startProxy({
    projectRoot: EMPTY_PROJECT,
    upstream: provider.url,
    knowledge: false,
    repoPack: false,
    clearToolUses: true,
  });
  servers.push(proxy.server);
  await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'anthropic-beta': 'interleaved-thinking-2025-05-14',
    },
    body: JSON.stringify({
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      context_management: {
        edits: [{ type: 'clear_thinking_20251015', keep: 'all' }],
      },
      messages: [{ role: 'user', content: 'go' }],
    }),
  }).then((r) => r.text());
  const sent = JSON.parse(provider.seen.body) as {
    context_management: { edits: { type: string }[] };
  };
  expect(sent.context_management.edits.map((e) => e.type)).toEqual([
    'clear_thinking_20251015',
    'clear_tool_uses_20250919',
  ]);
  expect(String(provider.seen.headers?.['anthropic-beta'])).toBe(
    'interleaved-thinking-2025-05-14,context-management-2025-06-27'
  );
});

it("puts a subagent's assigned issue just before its task, identically on every turn", async () => {
  const bodies: string[] = [];
  const provider = await upstream((raw) => {
    bodies.push(raw);
    return {};
  });
  const proxy = await startProxy({
    projectRoot: EMPTY_PROJECT,
    upstream: provider.url,
    knowledge: false,
    repoPack: false,
    prefetch: {
      dir: mkdtempSync(join(tmpdir(), 'proxy-prefetch-')),
      gh: async (args) =>
        args[1].includes('/comments')
          ? '[]'
          : JSON.stringify({
              title: 'Adam ignores decay',
              state: 'open',
              body: 'Repro here.',
            }),
    },
  });
  servers.push(proxy.server);
  const task = 'Item: ISSUE ooples/AiDotNet #1159 (bug). Fix it.';
  const turn = (later: unknown[]) =>
    fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{ name: 'Read', input_schema: { type: 'object' } }],
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=2.1.302; cc_is_subagent=true;',
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'shared leading context '.repeat(200) },
              { type: 'text', text: task },
            ],
          },
          ...later,
        ],
      }),
    }).then((r) => r.text());
  await turn([]);
  await turn([
    { role: 'assistant', content: 'Looking.' },
    { role: 'user', content: 'Go on.' },
  ]);
  const firsts = bodies.map(
    (b) =>
      (JSON.parse(b) as { messages: { content: { text?: string }[] }[] })
        .messages[0].content
  );
  for (const c of firsts) {
    expect(c[c.length - 1].text).toBe(task);
    expect(c[c.length - 2].text).toMatch(
      /^# Prefetched for this task:[\s\S]*ooples\/AiDotNet#1159 \(issue, open\): Adam ignores decay/
    );
  }
  expect(firsts[1][firsts[1].length - 2].text).toBe(
    firsts[0][firsts[0].length - 2].text
  );
});

describe('the worker output budget', () => {
  const send = async (system: unknown[], env: Record<string, string> = {}) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      const provider = await upstream(() => ({}));
      const proxy = await startProxy({
        projectRoot: EMPTY_PROJECT,
        upstream: provider.url,
        knowledge: false,
        repoPack: false,
        prefetch: false,
      });
      servers.push(proxy.server);
      await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          system,
          output_config: { effort: 'high' },
          messages: [{ role: 'user', content: 'go' }],
        }),
      }).then((r) => r.text());
      return JSON.parse(provider.seen.body) as {
        system: { text: string }[];
        output_config: { effort: string };
      };
    } finally {
      process.env = saved;
    }
  };
  const sub = [{ type: 'text', text: 'billing: cc_is_subagent=true;' }];
  const terse = (s: { system: { text: string }[] }) =>
    s.system.some((b) => b.text.startsWith('Answer directly.'));

  it('steers a subagent to terse output, without touching its effort', async () => {
    const sent = await send(sub);
    expect(terse(sent)).toBe(true);
    expect(sent.output_config.effort).toBe('high');
  });

  it('leaves the main session alone, and turns off on request', async () => {
    expect(terse(await send([{ type: 'text', text: 'main session' }]))).toBe(
      false
    );
    expect(
      terse(await send(sub, { TOKEN_OPTIMIZER_PROXY_WORKER_TERSE: '0' }))
    ).toBe(false);
  });
});
