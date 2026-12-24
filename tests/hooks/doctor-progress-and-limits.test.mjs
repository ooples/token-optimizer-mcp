/** The doctor says what it is doing, and no check can hold it for ever. */
import { afterEach, beforeEach, expect, test } from '@jest/globals';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnose } from '../../src/hooks-core/doctor.mjs';

let root;
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'doctor-limits-'))));
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

test('a check that never answers is reported failed at its limit, by name', async () => {
  // A server that starts and then says nothing.
  mkdirSync(join(root, 'dist', 'server'), { recursive: true });
  writeFileSync(join(root, 'dist', 'server', 'index.js'), 'setInterval(() => {}, 1000);\n');
  cpSync(join(process.cwd(), 'package.json'), join(root, 'package.json'));
  const events = [];
  const started = Date.now();
  const result = await diagnose({
    root,
    workspace: join(root, 'w'),
    graphDir: join(root, 'g'),
    settingsPath: join(root, 'none.json'),
    checkTimeLimitMs: 1500,
    onProgress: (event) => events.push(event),
  });
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(result.failed.map((c) => `${c.name}: ${c.detail}`).join('\n')).toMatch(/MCP server: gave up after 2 s/);
  expect(events).toContainEqual({ name: 'MCP server', state: 'started' });
  expect(events).toContainEqual({ name: 'MCP server', state: 'finished', ms: expect.any(Number) });
}, 60_000);

test('the command prints progress on stderr before the report, and keeps stdout for the report', async () => {
  const order = [];
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'src', 'scripts', 'doctor.mjs')], {
      env: { ...process.env, HOME: root, USERPROFILE: root, TOKEN_OPTIMIZER_HOME: join(root, 'home'), TOKEN_OPTIMIZER_STATE_DIR: join(root, 'state'), TOKEN_OPTIMIZER_LOG_DIR: join(root, 'logs') },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.on('data', (d) => order.push(['out', String(d)]));
    child.stderr.on('data', (d) => order.push(['err', String(d)]));
    child.on('error', reject);
    child.on('close', resolve);
  });
  expect(order[0]).toEqual(['err', expect.stringMatching(/^\[doctor [\d.]+ s\] /)]);
  const text = (stream) => order.filter(([s]) => s === stream).map(([, t]) => t).join('');
  expect(text('err')).toMatch(/MCP server: done in/);
  expect(text('out')).toMatch(/checks passed/);
  expect(text('out')).not.toMatch(/\[doctor /);
}, 120_000);
