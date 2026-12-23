/** Loopback only. Exercise the four provider request shapes without contacting a model. */
import assert from 'node:assert/strict';
import { expandLog } from '../../packages/core/dist/compress/expand-log.js';
import { startProxy } from '../../dist/proxy/server.js';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get_encoding } from 'tiktoken';
const enc = get_encoding('o200k_base');
const lab = mkdtempSync(join(tmpdir(), 'to-replay-'));
const log = Array.from(
  { length: 140 },
  (_, i) =>
    new Date(Date.UTC(2026, 8, 21, 10, 0, i))
      .toISOString()
      .replace('.000Z', 'Z') + ' INFO scheduler heartbeat acknowledged by peer'
).join('\n');
const variants = {
  '/v1/messages': {
    model: 'claude-sonnet-4-5',
    max_tokens: 300,
    messages: [
      { role: 'user', content: 'Inspect scheduler status' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'a',
            name: 'Bash',
            input: { command: 'cat scheduler.log' },
          },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'a', content: log }],
      },
    ],
  },
  '/backend-api/codex/responses': {
    model: 'gpt-5',
    input: [
      { role: 'user', content: 'Inspect scheduler status' },
      {
        type: 'function_call',
        call_id: 'a',
        name: 'shell_command',
        arguments: '{}',
      },
      { type: 'function_call_output', call_id: 'a', output: log },
    ],
  },
  '/v1/chat/completions': {
    model: 'gpt-4o',
    messages: [
      { role: 'user', content: 'Inspect scheduler status' },
      {
        role: 'assistant',
        tool_calls: [
          {
            id: 'a',
            type: 'function',
            function: { name: 'shell_command', arguments: '{}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'a', content: log },
    ],
  },
  '/v1beta/models/gemini-2.5-flash:generateContent': {
    contents: [
      { role: 'user', parts: [{ text: 'Inspect scheduler status' }] },
      {
        role: 'model',
        parts: [{ functionCall: { name: 'run_shell_command', args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'run_shell_command',
              response: { output: log },
            },
          },
        ],
      },
    ],
  },
};
const seen = [];
const baseline = new Map();
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const b of req) chunks.push(b);
  seen.push(Buffer.concat(chunks).toString());
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{}');
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
try {
  for (const flag of ['0', '1']) {
    process.env.TOKEN_OPTIMIZER_COMPACT_LOG_TIMESTAMPS = flag;
    const proxy = await startProxy({
      upstream: 'http://127.0.0.1:' + upstream.address().port,
      knowledge: false,
      projectRoot: lab,
    });
    try {
      for (const [path, request] of Object.entries(variants)) {
        const body = JSON.stringify(request);
        const prior = seen.length;
        const response = await fetch('http://127.0.0.1:' + proxy.port + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        await response.text();
        const wire = seen.at(-1) ?? '';
        assert.equal(response.status, 200);
        assert.equal(seen.length, prior + 1);
        const size = enc.encode(wire, 'all').length;
        if (flag === '0') baseline.set(path, size);
        else {
          assert(size < baseline.get(path));
          const restored = JSON.parse(wire, (_, value) => {
            if (typeof value !== 'string' || !value.includes('[... repeat '))
              return value;
            const stamp = / ~([a-z0-9]+)\]/.exec(value)?.[1];
            assert(stamp);
            return expandLog(value, stamp);
          });
          assert.deepEqual(restored, request);
          console.log(path, baseline.get(path), size);
        }
      }
    } finally {
      proxy.server.close();
    }
  }
} finally {
  upstream.close();
  enc.free();
  rmSync(lab, { recursive: true, force: true });
}
