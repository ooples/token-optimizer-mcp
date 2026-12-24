/**
 * Files the hooks grow must stay bounded, and must not slow the hooks down.
 *
 * Measured on one machine at 7.13.0: a session state file of 18 MB (read,
 * merged and rewritten several times per tool call), a project registry of
 * 32 MB, a metrics log of 217 MB and an evidence log of 160 MB.
 */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { spawn } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadState, saveState } from '../../src/hooks-core/policy.mjs';
import { repeatResponse, REPEAT_WINDOW } from '../../src/hooks-core/repeats.mjs';
import { recordSessionStart } from '../../src/hooks-core/runtime-switch.mjs';
import { readEvidence, readMetrics, record } from '../../src/hooks-core/metrics.mjs';
import { recordAgent, readLedger } from '../../src/hooks-core/agent-ledger.mjs';
import { registerProject, registeredProjects } from '../../src/hooks-core/projects.mjs';
import { readBounded } from '../../src/hooks-core/bounded-log.mjs';
import { writeHookEvent } from '../../src/hooks-core/observability.mjs';

const core = (name) => pathToFileURL(join(process.cwd(), 'src', 'hooks-core', name)).href;
const VARS = ['TOKEN_OPTIMIZER_STATE_DIR', 'TOKEN_OPTIMIZER_HOME', 'TOKEN_OPTIMIZER_PROJECT_REGISTRY', 'TOKEN_OPTIMIZER_LOG_DIR', 'TOKEN_OPTIMIZER_LOG_MAX_BYTES'];
let root;
let before;

beforeEach(() => {
  before = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));
  root = mkdtempSync(join(tmpdir(), 'bounded-'));
  process.env.TOKEN_OPTIMIZER_STATE_DIR = join(root, 'state');
  process.env.TOKEN_OPTIMIZER_HOME = join(root, 'home');
  process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY = join(root, 'home', 'projects.jsonl');
  process.env.TOKEN_OPTIMIZER_LOG_DIR = join(root, 'logs');
  mkdirSync(join(root, 'home'), { recursive: true });
});

afterEach(() => {
  for (const name of VARS)
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Runs `body` in `count` processes at once; each sees its index as `n`. */
async function inParallel(count, body) {
  const runs = Array.from({ length: count }, (_, n) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `const n = ${n};\n${body}`], {
        env: process.env,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    })
  );
  await Promise.all(runs);
}

describe('session state', () => {
  const call = (state, n) =>
    repeatResponse({
      tool: 'Bash',
      input: { command: `echo ${n}` },
      response: { stdout: `${n} `.repeat(4000) },
      call: n,
      state,
    });

  test('remembered outputs do not pile up across hook processes', () => {
    // A load and a save per call, because every hook is its own process: the
    // cap held inside one process and the merge with the file undid it.
    for (let n = 1; n <= 150; n++) {
      const state = loadState('long');
      state.toolCalls = n;
      call(state, n);
      saveState('long', state);
    }
    const stored = loadState('long').repeats;
    expect(Object.keys(stored).length).toBeLessThanOrEqual(REPEAT_WINDOW);
    expect(Object.values(stored).map((entry) => entry.call)).toContain(150);
  });

  test('a repeat inside the window is still answered after a reload', () => {
    for (const n of [1, 2, 3]) {
      const state = loadState('win');
      call(state, n);
      saveState('win', state);
    }
    const state = loadState('win');
    const again = repeatResponse({
      tool: 'Bash',
      input: { command: 'echo 1' },
      response: { stdout: '1 '.repeat(4000) },
      call: 4,
      state,
    });
    expect(again.stdout).toMatch(/identical to the output of this same command at your call #1/);
  });

  const DAY = 24 * 3600 * 1000;
  /** Writes `text` under the state root, last touched `days` ago. */
  const aged = (name, text, days) => {
    const path = join(process.env.TOKEN_OPTIMIZER_STATE_DIR, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
    const at = new Date(Date.now() - days * DAY);
    utimesSync(path, at, at);
    return path;
  };
  const RUNTIME = '{"version":"7.13.0","schema":1,"hooksDir":"/x","startedAt":1,"noted":false}';
  const STATE = '{"seen":{},"denied":{}}';

  test('a session still in use keeps the record of its version, however old', () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    const kept = [
      aged(`${uuid}.runtime.json`, RUNTIME, 40),
      // Used by its subagent today, though its own file is old.
      aged(`${uuid}.json`, STATE, 40),
    ];
    aged(`${uuid}-0123456789ab.json`, STATE, 0);
    // Coming back after a long pause.
    kept.push(aged('back.runtime.json', RUNTIME, 40), aged('back.json', STATE, 40));
    recordSessionStart('back', { version: '9', hooksDir: root });
    for (const path of kept) expect({ path, there: existsSync(path) }).toEqual({ path, there: true });
    expect(JSON.parse(readFileSync(kept[2], 'utf8')).version).toBe('7.13.0');
  });

  test('a session nobody used is removed whole', () => {
    const gone = [aged('old.runtime.json', RUNTIME, 40), aged('old.json', STATE, 40), aged('old-0123456789ab.json', STATE, 40), aged('old.json.77.0a1b2c3d.tmp', '', 40), aged('old.json.lock', '', 40)];
    recordSessionStart('new', { version: '9', hooksDir: root });
    expect(gone.filter((path) => existsSync(path))).toEqual([]);
  });

  test('files this tool did not write are never removed', () => {
    const foreign = ['package.json', 'notes.jsonl', 'work.tmp', 'build.lock', 'settings.json', 'other.runtime.json', 'package.json.bak', 'blackboard/board.json', 'loopguard/readme.jsonl'].map((name) => aged(name, '{"name":"theirs"}', 400));
    recordSessionStart('new', { version: '9', hooksDir: root });
    expect(foreign.filter((path) => !existsSync(path))).toEqual([]);
  });

  test('state nobody resumed is removed, live state is kept', () => {
    const dir = process.env.TOKEN_OPTIMIZER_STATE_DIR;
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    writeFileSync(join(dir, 'gone.json'), '{"seen":{}}');
    utimesSync(join(dir, 'gone.json'), old, old);
    mkdirSync(join(dir, 'blackboard'));
    writeFileSync(join(dir, 'blackboard', 'gone.jsonl'), '{"key":"k"}\n');
    utimesSync(join(dir, 'blackboard', 'gone.jsonl'), old, old);
    writeFileSync(join(dir, 'live.json'), '{}');
    recordSessionStart('s1', { version: '1', hooksDir: dir });
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(['live.json', 's1.runtime.json']));
    expect(existsSync(join(dir, 'gone.json'))).toBe(false);
    expect(readdirSync(join(dir, 'blackboard'))).toEqual([]);
  });
});

describe('append-only logs', () => {
  test('metrics and evidence rotate, and readers see across the rotation', () => {
    const dir = join(root, 'wiki');
    mkdirSync(dir, { recursive: true });
    const filler = `${JSON.stringify({ kind: 'tool-outcome', id: 'old', pad: 'x'.repeat(1000) })}\n`;
    for (const name of ['metrics.jsonl', 'evidence.jsonl'])
      writeFileSync(join(dir, name), filler.repeat(9000) + `${JSON.stringify({ kind: 'tool-outcome', id: `last-${name}` })}\n`);
    record(dir, { kind: 'tool-outcome', id: 'new' });
    for (const name of ['metrics.jsonl', 'evidence.jsonl'])
      expect(statSync(join(dir, name)).size).toBeLessThan(1000);
    expect(readMetrics(dir).map((e) => e.id).slice(-2)).toEqual(['last-metrics.jsonl', 'new']);
    expect(readEvidence(dir).map((e) => e.id).slice(-2)).toEqual(['last-evidence.jsonl', 'new']);
  });

  test('concurrent writers lose no record when the log rotates under them', async () => {
    const file = join(root, 'log.jsonl');
    await inParallel(4, `
      const { appendBounded } = await import(${JSON.stringify(core('bounded-log.mjs'))});
      for (let i = 0; i < 150; i++)
        appendBounded(${JSON.stringify(file)}, JSON.stringify({ n, i }) + '\\n', { maxBytes: 9000 });`);
    const rows = [`${file}.1`, file]
      .flatMap((path) => readFileSync(path, 'utf8').trim().split('\n'))
      .map((line) => JSON.parse(line));
    // 600 rows of ~15 bytes: one rotation, so both halves together hold them all.
    expect(new Set(rows.map((r) => `${r.n}:${r.i}`)).size).toBe(600);
  }, 60_000);

  test('a log rotated while it is being read is not counted twice', () => {
    // The rename between the reader's two opens, held still: both names lead to
    // the file the reader already has.
    const file = join(root, 'log.jsonl');
    writeFileSync(file, '{"n":1}\n{"n":2}\n');
    linkSync(file, `${file}.1`);
    expect(readBounded(file, 1000).text).toBe('{"n":1}\n{"n":2}\n');
  });

  test('the agent ledger rotates and still reads the older half', () => {
    const path = join(process.env.TOKEN_OPTIMIZER_HOME, 'agents.jsonl');
    writeFileSync(path, `${JSON.stringify({ at: Date.now(), agentId: 'old', pad: 'x'.repeat(9_000_000) })}\n${JSON.stringify({ at: Date.now(), agentId: 'recent' })}\n`);
    recordAgent({ at: Date.now(), agentId: 'new' });
    expect(statSync(path).size).toBeLessThan(1000);
    expect(readLedger().map((r) => r.agentId)).toEqual(['recent', 'new']);
  });

  test('a rotation lock left by a killed hook does not stop rotation for good', () => {
    process.env.TOKEN_OPTIMIZER_LOG_MAX_BYTES = '10';
    const dir = process.env.TOKEN_OPTIMIZER_LOG_DIR;
    const lock = join(dir, '.rotate.lock');
    mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 3600 * 1000);
    utimesSync(lock, old, old);
    for (let i = 0; i < 4; i++) writeHookEvent({ event: 'x', level: 'info' });
    expect(readdirSync(dir).filter((n) => n.startsWith('hook-events-')).length).toBeGreaterThan(1);
  });
});

describe('the project registry', () => {
  const repo = (name) => {
    const dir = join(root, name);
    mkdirSync(join(dir, '.git'), { recursive: true });
    return dir;
  };
  const register = (dir) =>
    `const { registerProject } = await import(${JSON.stringify(core('projects.mjs'))});
     registerProject({ root: ${JSON.stringify(dir)}, graphDir: ${JSON.stringify(join(dir, 'g'))}, client: 'c' });`;

  test('one checkout seen by many hook processes is one row', async () => {
    const dir = repo('a');
    for (let i = 0; i < 3; i++) await inParallel(1, register(dir));
    expect(readFileSync(process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 60_000);

  test('an overgrown registry is folded on the next write, keeping every project and its first sighting', () => {
    const file = process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY;
    const [a, b, c] = ['a', 'b', 'c'].map(repo);
    const first = registerProject({ root: a, graphDir: join(a, 'g'), client: 'x' });
    registerProject({ root: b, graphDir: join(b, 'g'), client: 'x' });
    const [rowA, rowB] = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const day = 24 * 3600 * 1000;
    const rows = [{ ...rowA, at: 1000 }];
    while (rows.length < 9000) rows.push({ ...rowA, at: first.lastSeenAt - day }, { ...rowB, at: first.lastSeenAt - day });
    writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n{"torn":`);
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
    expect(statSync(file).size).toBeGreaterThan(1024 * 1024);
    registerProject({ root: c, graphDir: join(c, 'g'), client: 'x' });
    expect(statSync(file).size).toBeLessThan(5000);
    const projects = registeredProjects();
    expect(projects.map((p) => p.name).sort()).toEqual(['a', 'b', 'c']);
    expect(projects.find((p) => p.name === 'a').firstSeenAt).toBe(1000);
  });

  test('compaction looks at no project directory, so an unreachable share cannot hold a tool hook', () => {
    const file = process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY;
    // TEST-NET-1: never answers. Each look at it took over 20 s, and the hook has 5.
    const share = '//192.0.2.1/share/repo';
    const row = { v: 1, id: 'project-share', name: 'repo', root: share, graphDir: `${share}/g`, client: 'x', at: Date.now() - 90 * 24 * 3600 * 1000 };
    writeFileSync(file, `${JSON.stringify(row)}\n`.repeat(8000));
    expect(statSync(file).size).toBeGreaterThan(1024 * 1024);
    const a = repo('a');
    const started = Date.now();
    registerProject({ root: a, graphDir: join(a, 'g'), client: 'x' });
    expect(Date.now() - started).toBeLessThan(5000);
    const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.v);
    // Kept: that it cannot be reached now does not mean it is gone.
    expect(rows.map((r) => r.root)).toContain(share);
    expect(rows).toHaveLength(2);
  }, 60_000);

  test('`since` leaves out what was last seen before it', () => {
    const a = repo('a');
    registerProject({ root: a, graphDir: join(a, 'g'), client: 'x' });
    expect(registeredProjects({ since: Date.now() - 60_000 })).toHaveLength(1);
    expect(registeredProjects({ since: Date.now() + 60_000 })).toHaveLength(0);
  });
});
