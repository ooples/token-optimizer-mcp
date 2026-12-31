/**
 * What a tool-call hook may read, counted instead of timed.
 *
 * Every hook is a process of its own, so whatever it reads it reads on every
 * tool call. The real entry points run here against a store with a large graph
 * log, with the file system calls of the hook process recorded.
 */
import { afterAll, beforeEach, describe, expect, test } from '@jest/globals';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { INDEX_MIN_LOG_BYTES } from '../../src/hooks-core/findings-index.mjs';
import { SWEEP_LIMIT, sweepArtifacts } from '../../src/hooks-core/expand.mjs';
import { forTouch } from '../../src/hooks-core/inject.mjs';
import { queueInvalidation } from '../../src/hooks-core/pending.mjs';
import { indexFile } from '../../src/hooks-core/staleness.mjs';
import {
  findingsFor, load, loadFindings, nodeId, putEdge, putNode, putNodeWithEdges,
} from '../../src/hooks-core/wiki.mjs';
import { canonicalPath } from '../../src/hooks-core/paths.mjs';

const ROOT = process.cwd();
const work = mkdtempSync(join(tmpdir(), 'hook-io-'));
const saved = { ...process.env };
process.env.TOKEN_OPTIMIZER_HOME = join(work, 'home');
process.env.TOKEN_OPTIMIZER_HOLDOUT = '0';
afterAll(() => {
  for (const key of ['TOKEN_OPTIMIZER_HOME', 'TOKEN_OPTIMIZER_HOLDOUT']) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(work, { recursive: true, force: true });
});

let n = 0;
let project;
let dir;
let log;

/** Structure only: symbols and calls between them, as in a real graph. */
const structure = (bytes, tag = 's') => {
  let text = '';
  for (let i = 0; text.length < bytes; i += 1)
    text +=
      `${JSON.stringify({ t: 'n', v: 1, id: `${tag}${i}`, kind: 'symbol', key: `lib/x.mjs#${tag}${i}`, name: `${tag}${i}`, file: 'lib/x.mjs', at: 1 })}\n` +
      `${JSON.stringify({ t: 'e', v: 1, from: `${tag}${i}`, edge: 'calls', to: `${tag}0`, at: 1 })}\n`;
  return text;
};

const source = (name, body = 'return 1;') => {
  const path = join(project, name);
  writeFileSync(path, `export function alpha() {\n  ${body}\n}\n\nexport function beta() {\n  return 2;\n}\n`);
  return path;
};
const anchor = (key, to, rest = {}) =>
  putNodeWithEdges(
    dir,
    { kind: 'finding', key, type: 'finding', claim: `claim ${key}`, confidence: 0.9, ...rest },
    [{ edge: 'derived_from', to }]
  );
const fileId = (path) => nodeId('file', canonicalPath(path));
const symbolId = (path, name) =>
  [...load(dir).nodes.values()].find(
    (node) => node.kind === 'symbol' && node.file === canonicalPath(path) && node.name === name
  ).id;

beforeEach(() => {
  project = join(work, `p${(n += 1)}`);
  dir = join(project, '.token-optimizer', 'wiki');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(project, '.git'));
  log = join(dir, 'graph.jsonl');
  writeFileSync(log, structure(INDEX_MIN_LOG_BYTES + 200_000));
});

const RECORDER = `
const fs = require('node:fs');
const calls = [];
for (const name of ['readFileSync', 'openSync']) {
  const real = fs[name];
  fs[name] = function (path, ...rest) {
    if (typeof path === 'string') calls.push([name, path.split(/[\\\\/]/).pop(), rest[0]]);
    return real.call(this, path, ...rest);
  };
}
require('node:module').syncBuiltinESMExports();
process.on('exit', () => fs.writeFileSync(process.env.HOOK_CALLS, JSON.stringify(calls)));
`;

/** Runs a packaged Claude Code entry and returns its output and its reads. */
function hook(entry, payload, session = 'session-1') {
  const recorder = join(work, 'recorder.cjs');
  writeFileSync(recorder, RECORDER);
  const out = join(work, `calls-${(n += 1)}.json`);
  const home = join(work, 'home');
  mkdirSync(home, { recursive: true });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(TOKEN_OPTIMIZER|CLAUDE|JEST)/.test(key))
  );
  const run = spawnSync(
    process.execPath,
    ['--require', recorder, join(ROOT, 'src', 'plugin', 'hooks', entry)],
    {
      cwd: project,
      env: {
        ...env,
        HOME: home,
        USERPROFILE: home,
        TOKEN_OPTIMIZER_STATE_DIR: join(project, 'state'),
        TOKEN_OPTIMIZER_HOLDOUT: '0',
        TOKEN_OPTIMIZER_LOO: 'off',
        HOOK_CALLS: out,
      },
      input: JSON.stringify({ session_id: session, cwd: project, tool_use_id: `t${n}`, ...payload }),
      encoding: 'utf8',
      timeout: 60_000,
    }
  );
  expect(run.stderr).toBe('');
  const calls = JSON.parse(readFileSync(out, 'utf8'));
  return {
    stdout: run.stdout,
    times: (method, name) => calls.filter((c) => c[0] === method && c[1] === name && !/[wa]/.test(c[2] ?? '')).length,
  };
}

describe('a tool call does not parse the whole graph log', () => {
  const pre = 'pretooluse-router.mjs';
  const post = 'post-tool.mjs';

  test.each([
    ['Read', pre, (path) => ({ tool_name: 'Read', tool_input: { file_path: path, limit: 5 } })],
    ['Edit', pre, (path) => ({ tool_name: 'Edit', tool_input: { file_path: path, old_string: 'a', new_string: 'b' } })],
    ['Edit', post, (path) => ({
      tool_name: 'Edit',
      tool_input: { file_path: path, old_string: 'return 0', new_string: 'return 1' },
      tool_response: { filePath: path },
    })],
    ['Bash', pre, (path) => ({ tool_name: 'Bash', tool_input: { command: `cat ${canonicalPath(path)}` } })],
  ])('%s through %s, on a file without findings', (_tool, entry, payload) => {
    anchor('elsewhere', fileId(source('other.mjs')));
    const run = hook(entry, payload(source('plain.mjs')));
    expect(run.times('readFileSync', 'graph.jsonl')).toBe(0);
  });

  test('a file with a finding still gets it, and only its delivery costs a full read', () => {
    const path = source('known.mjs');
    indexFile(dir, path);
    anchor('k1', fileId(path));
    const payload = { tool_name: 'Read', tool_input: { file_path: path, limit: 5 } };
    const first = hook(pre, payload);
    expect(first.stdout).toContain('claim k1');
    expect(first.times('readFileSync', 'graph.jsonl')).toBe(1);
    const second = hook(pre, payload);
    expect(second.stdout).not.toContain('claim k1');
    expect(second.times('readFileSync', 'graph.jsonl')).toBe(0);
  });

  test('the forecast reads each event log once', () => {
    const transcript = join(project, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [40_000, 50_000, 60_000, 70_000]
        .map((read, i) => JSON.stringify({
          type: 'assistant',
          message: { id: `m${i}`, usage: { input_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: 0 } },
        }))
        .join('\n')
    );
    const event = `${JSON.stringify({ kind: 'inject', id: 'i', at: 1, anchor: 'a', tokens: 1 })}\n`;
    mkdirSync(join(project, 'src'));
    writeFileSync(join(dir, 'metrics.jsonl'), event);
    writeFileSync(join(dir, 'balance.jsonl'), event);
    const run = hook(pre, {
      tool_name: 'Read',
      tool_input: { file_path: source('plain.mjs'), limit: 5 },
      transcript_path: transcript,
      cwd: join(project, 'src'),
    });
    expect(run.times('openSync', 'metrics.jsonl')).toBe(1);
    expect(run.times('openSync', 'balance.jsonl')).toBe(1);
    expect(run.times('readFileSync', 'graph.jsonl')).toBe(0);
  });
});

describe('the index reports every finding a full read would find', () => {
  const missing = (paths) => {
    const graph = load(dir);
    const partial = loadFindings(dir);
    return paths.flatMap((path) => {
      const reported = new Set(partial.anchored(fileId(path), { peers: true }).map((f) => f.key));
      return findingsFor(graph, fileId(path)).map((f) => f.key).filter((key) => !reported.has(key));
    });
  };

  test('for a file, a symbol in it and an identical copy, indexed or appended later', () => {
    const a = source('a.mjs');
    const copy = source('copy.mjs');
    const b = source('b.mjs', 'return 3;');
    for (const path of [a, copy, b]) indexFile(dir, path);
    anchor('on-file', fileId(a));
    loadFindings(dir);

    // The symbol is described only in the part the index already covers.
    anchor('on-symbol', symbolId(b, 'beta'));
    expect(missing([a, copy, b])).toEqual([]);
    expect(loadFindings(dir).anchored(fileId(copy), { peers: true }).map((f) => f.key)).toEqual(['on-file']);
    expect(loadFindings(dir).anchored(fileId(copy))).toEqual([]);
    expect(loadFindings(dir).anchored(fileId(b)).map((f) => f.key)).toEqual(['on-symbol']);

    // A copy that no longer matches stops being one.
    source('copy.mjs', 'return 9;');
    indexFile(dir, copy);
    expect(loadFindings(dir).anchored(fileId(copy), { peers: true })).toEqual([]);
    expect(missing([a, copy, b])).toEqual([]);
  });

  test('the edges of a finding may be covered before the finding is', () => {
    const a = source('a.mjs');
    indexFile(dir, a);
    putEdge(dir, nodeId('finding', 'late'), 'derived_from', fileId(a));
    loadFindings(dir);
    putNode(dir, { kind: 'finding', key: 'late', claim: 'late' });
    expect(missing([a])).toEqual([]);
    expect(loadFindings(dir).anchored(fileId(a)).map((f) => f.key)).toEqual(['late']);
  });

  test('a task that touched a file is not a finding about it', () => {
    const a = source('a.mjs');
    indexFile(dir, a);
    putEdge(dir, putNode(dir, { kind: 'task', key: 't' }), 'derived_from', fileId(a));
    expect(loadFindings(dir).anchored(fileId(a))).toEqual([]);
  });
});

test('a queued write marks its findings through the index', () => {
  const path = source('a.mjs');
  const other = source('b.mjs');
  for (const file of [path, other]) indexFile(dir, file);
  anchor('stale-me', symbolId(path, 'alpha'));
  const before = readFileSync(path, 'utf8');
  source('a.mjs', 'return 7;');
  queueInvalidation(dir, { path, before, after: readFileSync(path, 'utf8') });
  forTouch(dir, loadFindings(dir), other, {});
  expect(load(dir).nodes.get(nodeId('finding', 'stale-me'))).toMatchObject({ stale: true });
});

describe('compaction', () => {
  const wiki = pathToFileURL(join(ROOT, 'src', 'hooks-core', 'wiki.mjs')).href;
  const marker = () => join(dir, 'graph.compact.json');
  const write = (preload = '') => {
    const script = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      ${preload}
      syncBuiltinESMExports();
      const { putNode } = await import(${JSON.stringify(wiki)});
      putNode(${JSON.stringify(dir)}, { kind: 'finding', key: 'mine', claim: 'mine' });`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TOKEN_OPTIMIZER_GRAPH_COMPACT_BYTES: '20000' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.stderr).toBe('');
    expect([...load(dir).nodes.values()].some((node) => node.key === 'mine')).toBe(true);
  };

  test.each(['.graph.lock', '.compact.lock'])('is left to the hook that holds %s', (lock) => {
    writeFileSync(join(dir, lock), '');
    write();
    expect(existsSync(marker())).toBe(false);
    rmSync(join(dir, lock));
    write();
    expect(existsSync(marker())).toBe(true);
    expect(existsSync(join(dir, '.compact.lock'))).toBe(false);
  });

  test('takes over from a killed one', () => {
    const lock = join(dir, '.compact.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(lock, old, old);
    write();
    write();
    expect(existsSync(marker())).toBe(true);
  });

  test('keeps what other hooks append while it runs', () => {
    write(`
      const real = fs.writeFileSync;
      fs.writeFileSync = (path, ...rest) => {
        real(path, ...rest);
        const log = String(path).replace(/\\.compact$/, '');
        if (log === String(path)) return;
        const record = log.endsWith('graph.jsonl')
          ? { t: 'n', v: 1, id: 'theirs', kind: 'finding', key: 'theirs', claim: 'theirs', at: 2 }
          : { t: 's', v: 1, id: 'theirs', snapshot: 'their text', at: 2 };
        fs.appendFileSync(log, JSON.stringify(record) + '\\n');
      };`);
    expect(existsSync(marker())).toBe(true);
    expect(load(dir, { snapshots: true }).nodes.get('theirs')).toMatchObject({
      claim: 'theirs', snapshot: 'their text',
    });
  });
});

test('one artifact sweep checks a bounded number of files, and repeated ones reach all', () => {
  const store = join(project, 'artifacts');
  mkdirSync(store);
  const old = new Date(Date.now() - 40 * 86_400_000);
  const total = SWEEP_LIMIT + 200;
  for (let i = 0; i < total; i += 1) {
    const path = join(store, `${i.toString(16).padStart(16, '0')}.txt`);
    appendFileSync(path, 'x');
    utimesSync(path, old, old);
  }
  const fresh = join(store, 'ffffffffffffffff.txt');
  writeFileSync(fresh, 'new');
  sweepArtifacts(store, '00ffffffff000000');
  expect(readdirSync(store).length).toBeGreaterThanOrEqual(total - SWEEP_LIMIT);
  sweepArtifacts(store, '0012345678000000');
  expect(readdirSync(store)).toEqual(['ffffffffffffffff.txt']);
  expect(statSync(fresh).size).toBe(3);
});
