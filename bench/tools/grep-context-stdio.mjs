/**
 * After npm run build, run node bench/tools/grep-context-stdio.mjs [checkout].
 * Compare the actual MCP content text using a fixed local tokenizer. Counts
 * include metadata and elapsed time, so a timing digit can change a count.
 * No provider or account credentials are needed.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { get_encoding } from 'tiktoken';

const root = resolve(
  process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url))
);
const probes = [
  ['src/server/mcp-server.ts', '^import '],
  ['src/tools/file-operations/smart-read.ts', 'metadata'],
  ['src/hooks-core/wiki.mjs', 'const '],
];
// Also exercise the ordinary no-context path, which must stay unchanged.
const cases = [
  ...probes.map(([file, pattern]) => ({ file, pattern, context: 2 })),
  { file: probes[0][0], pattern: probes[0][1], context: 0 },
];
const scratch = mkdtempSync(join(tmpdir(), 'grep-stdio-'));
const workspace = join(scratch, 'workspace');
const enc = get_encoding('cl100k_base');

async function run(mode) {
  const home = join(scratch, mode);
  mkdirSync(home);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'dist/server/index.js')],
    cwd: workspace,
    env: {
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      TOKEN_OPTIMIZER_HOME: join(home, '.token-optimizer'),
      TOKEN_OPTIMIZER_WIKI_DIR: join(home, 'wiki'),
      TOKEN_OPTIMIZER_CACHE_DIR: join(home, 'cache'),
      TOKEN_OPTIMIZER_PROXY_AUTOSTART: '0',
      TOKEN_OPTIMIZER_AUTO_REPAIR: '0',
      TOKEN_OPTIMIZER_SHARE_GREP_CONTEXT: mode,
    },
  });
  const client = new Client({ name: 'grep-context-bench', version: '1' });
  const pages = [];
  try {
    await client.connect(transport);
    assert(
      (await client.listTools()).tools.some((t) => t.name === 'smart_grep')
    );
    for (const { file, pattern, context } of cases) {
      const reply = await client.callTool({
        name: 'smart_grep',
        arguments: {
          path: workspace,
          files: [file],
          pattern,
          regex: true,
          limit: 40,
          includeContext: context > 0,
          contextBefore: context,
          contextAfter: context,
        },
      });
      assert(!reply.isError, reply.content[0]?.text);
      assert.equal(reply.content.length, 1);
      const text = reply.content[0].text;
      assert.equal(reply.content[0].type, 'text');
      pages.push({
        tokens: enc.encode(text, 'all').length,
        data: JSON.parse(text),
      });
    }
    return pages;
  } finally {
    await client.close();
  }
}

// Reconstruct the visible source by file and line. The hit set, line
// positions and text must agree with the source even if both arms are wrong.
function verify({ file, pattern, context }, page, enabled) {
  const source = readFileSync(join(workspace, file), 'utf8').split('\n');
  const regex = new RegExp(pattern, 'i');
  const expected = source.flatMap((line, i) =>
    regex.test(line) ? [i + 1] : []
  );
  const { metadata, hits, ...rest } = page;
  assert.equal(metadata.totalMatches, expected.length);
  assert.equal(metadata.returnedMatches, Math.min(40, expected.length));
  assert.equal(Boolean(metadata.contextNote), enabled && context > 0);
  assert.deepEqual(
    Object.keys(hits).map((f) => f.replaceAll('\\', '/')),
    [file]
  );
  const rows = Object.values(hits)[0];
  assert.deepEqual(
    rows.map((r) => r[0]),
    expected.slice(0, 40)
  );
  const visible = new Map();
  for (const [n, text, { before = [], after = [], ...extra } = {}] of rows) {
    assert.deepEqual(extra, {});
    assert(before.length <= context && after.length <= context);
    if (!enabled) {
      assert.deepEqual(
        before,
        source.slice(Math.max(0, n - 1 - context), n - 1)
      );
      assert.deepEqual(after, source.slice(n, n + context));
    }
    assert.equal(source[n - 1], text);
    [...before, text, ...after].forEach((v, i) => {
      const at = n - 1 - before.length + i;
      assert.equal(v, source[at]);
      visible.set(at, v);
    });
  }
  for (const [n] of rows) {
    const start = Math.max(0, n - 1 - context);
    const wanted = source.slice(start, n + context);
    assert.deepEqual(
      wanted.map((_, i) => visible.get(start + i)),
      wanted
    );
  }
  const { duration, contextNote, tokenCount, originalTokenCount, ...stable } =
    metadata;
  return { stable, rest };
}

try {
  for (const [file] of probes) {
    const target = join(workspace, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(
      target,
      readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')
    );
  }
  const before = await run('0');
  const after = await run('1');
  const rows = cases.map((query, i) => {
    const off = before[i],
      on = after[i];
    assert.deepEqual(
      verify(query, off.data, false),
      verify(query, on.data, true)
    );
    if (!query.context) assert.deepEqual(on.data.hits, off.data.hits);
    return {
      ...query,
      hits: on.data.metadata.returnedMatches,
      off: off.tokens,
      on: on.tokens,
    };
  });
  // Preserve the exact MCP text apart from timing, which varies between runs.
  if (process.env.BENCH_PAIRS) {
    const stable = ({ data }) =>
      JSON.stringify({ ...data, metadata: { ...data.metadata, duration: 0 } });
    writeFileSync(
      process.env.BENCH_PAIRS,
      JSON.stringify(
        Object.fromEntries(
          rows.map((_, i) => [
            'grep-' + i,
            [stable(before[i]), stable(after[i])],
          ])
        )
      )
    );
  }
  const contextRows = rows.filter((r) => r.context);
  const total = (arm) => contextRows.reduce((sum, row) => sum + row[arm], 0);
  console.log(
    JSON.stringify(
      {
        tokenizer: 'cl100k_base',
        rows,
        contextTotals: { off: total('off'), on: total('on') },
      },
      null,
      2
    )
  );
} finally {
  enc.free();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 4 });
}
