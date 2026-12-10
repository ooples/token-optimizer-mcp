/**
 * The plugin's MCP server answers `initialize` well inside Claude Code's 30s connect budget, even
 * while the launch shim is upgrading the runtime to the plugin's own version.
 *
 * Observed 2026-12-04, and reproduced 2026-12-10 on Windows: after a plugin update (runtime 7.11.0,
 * plugin 7.12.0) Claude Code reported `CONNECT_TIMEOUT: connection timed out after 30000ms`. The
 * shim blocked for PLUGIN_UPGRADE_WAIT_MS (15s) waiting on an npm install before it spawned any
 * server, and the server then cold-started beside that install. Measured time to the `initialize`
 * reply: ~20s on an idle machine, past 30s in the real session. With the fix the shim serves the
 * installed runtime at once and the reply arrives in about a second.
 *
 * This drives the REAL shim and the REAL built server (dist/, linked in as the installed runtime),
 * with a fake npm whose install of the plugin version takes longer than the old wait.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { spawn } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
// LAUNCH_UNDER_TEST points the suite at another shim (the control arm).
const LAUNCH = process.env.LAUNCH_UNDER_TEST || join(REPO, 'src', 'plugin', 'launch.mjs');
const SERVER = join(REPO, 'dist', 'server', 'index.js');

// Claude Code's budget is 30s. The bound sits well under it and under the 15s the shim used to
// wait, so the old behaviour fails here however fast the machine; a warm reply takes about 1s.
const INITIALIZE_BOUND_MS = 10_000;
// Longer than the old wait, so a shim that waits for the install cannot pass by finishing it.
const NPM_INSTALL_MS = 20_000;

const FAKE_NPM = `
const delay = Number(process.env.FAKE_NPM_DELAY_MS || 0);
if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
process.stderr.write('npm error code ETARGET\\n');
process.exit(1);
`;

let root;
let runtime;
let bin;

beforeAll(() => {
  if (!existsSync(SERVER)) throw new Error(`build first: ${SERVER} is missing`);
  root = mkdtempSync(join(tmpdir(), 'to-handshake-'));
  runtime = join(root, 'runtime');
  // The installed runtime IS this checkout: a junction keeps the server's own entry-point check
  // (realpath of argv[1] against its module path) true, exactly as for a real install.
  const pkg = join(runtime, 'versions', '1.0.0', 'node_modules', '@ooples', 'token-optimizer-mcp');
  mkdirSync(dirname(pkg), { recursive: true });
  symlinkSync(REPO, pkg, 'junction');
  writeFileSync(join(runtime, 'current'), '1.0.0');
  writeFileSync(join(runtime, '.last-refresh'), String(Date.now()));

  bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'fake-npm.mjs'), FAKE_NPM);
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexec node "$(dirname "$0")/fake-npm.mjs" "$@"\n');
  chmodSync(join(bin, 'npm'), 0o755);
  writeFileSync(join(bin, 'npm.cmd'), '@node "%~dp0fake-npm.mjs" %*\r\n');
});

afterAll(() => {
  // The detached fake install may still be sleeping; never fail the suite on cleanup.
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* removed by the OS temp cleaner */
  }
});

/** A plugin root holding a copy of the shim and a plugin.json claiming `version`. */
function pluginWith(version) {
  const plugin = join(root, `plugin-${version}`);
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
  copyFileSync(LAUNCH, join(plugin, 'launch.mjs'));
  writeFileSync(
    join(plugin, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'token-optimizer', version })
  );
  return plugin;
}

/** Spawns the shim as the plugin's .mcp.json does and resolves with ms until the initialize reply. */
function timeToInitialize(pluginRoot) {
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const state = join(root, 'state');
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [join(pluginRoot, 'launch.mjs')], {
      cwd: root,
      env: {
        ...process.env,
        [pathKey]: `${bin}${delimiter}${process.env[pathKey] || ''}`,
        CLAUDE_PLUGIN_ROOT: pluginRoot,
        TOKEN_OPTIMIZER_RUNTIME: runtime,
        TOKEN_OPTIMIZER_VERSION: '',
        TOKEN_OPTIMIZER_REFRESH_INTERVAL_MS: '999999999999',
        TOKEN_OPTIMIZER_PLUGIN_UPGRADE_WAIT_MS: '15000',
        TOKEN_OPTIMIZER_STATE_DIR: join(state, 'state'),
        TOKEN_OPTIMIZER_LOG_DIR: join(state, 'logs'),
        TOKEN_OPTIMIZER_WIKI_DIR: join(state, 'wiki'),
        TOKEN_OPTIMIZER_SHARED_DIR: join(state, 'wiki'),
        FAKE_NPM_DELAY_MS: String(NPM_INSTALL_MS),
        npm_config_cache: join(root, 'empty-npm-cache'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`no initialize reply in 40s; stderr:\n${err}`));
    }, 40_000);
    child.stderr.on('data', (d) => {
      err += d;
    });
    child.stdout.on('data', (d) => {
      out += d;
      for (const line of out.split('\n')) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== 1) continue;
        const elapsed = Date.now() - started;
        clearTimeout(timer);
        child.once('exit', () => resolve({ elapsed, msg, stderr: err }));
        child.stdin.end(); // the server shuts down on stdin close, and the shim follows it
        setTimeout(() => child.kill(), 10_000).unref();
        return;
      }
    });
    child.on('error', reject);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'handshake-test', version: '1' } },
      }) + '\n'
    );
  });
}

describe('plugin MCP handshake latency', () => {
  test(
    'initialize is answered fast while the plugin version is still installing',
    async () => {
      const { elapsed, msg, stderr } = await timeToInitialize(pluginWith('99.0.0'));
      expect(msg.result?.serverInfo?.name).toBe('token-optimizer-mcp');
      expect(elapsed).toBeLessThan(INITIALIZE_BOUND_MS);
      expect(stderr).toMatch(/installing it in the background/);
    },
    60_000
  );

  test(
    'initialize is answered fast when the runtime already matches the plugin',
    async () => {
      const { elapsed, msg } = await timeToInitialize(pluginWith('1.0.0'));
      expect(msg.result?.serverInfo?.name).toBe('token-optimizer-mcp');
      expect(elapsed).toBeLessThan(INITIALIZE_BOUND_MS);
    },
    60_000
  );
});
