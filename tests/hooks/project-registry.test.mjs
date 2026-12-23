import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  projectIdFor,
  registerProject,
  registeredProjects,
} from '../../src/hooks-core/projects.mjs';

let workspace;
let priorRegistry;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'project-registry-'));
  priorRegistry = process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY;
  process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY = join(workspace, 'projects.jsonl');
});

afterEach(() => {
  if (priorRegistry === undefined)
    delete process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY;
  else process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY = priorRegistry;
  rmSync(workspace, { recursive: true, force: true });
});

describe('machine project graph registry', () => {
  it('deduplicates one repository while retaining observed client coverage', () => {
    const root = join(workspace, 'repo');
    const graphDir = join(root, '.token-optimizer', 'wiki');
    mkdirSync(join(root, '.git'), { recursive: true });

    registerProject({ root, graphDir, client: 'codex' });
    registerProject({ root, graphDir, client: 'claude-code' });

    const projects = registeredProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0].id).toBe(projectIdFor(root));
    expect(projects[0].clients).toEqual(['claude-code', 'codex']);
  });

  it('probes each repeated path only once within a scan', () => {
    const root = join(workspace, 'repo');
    const graphDir = join(workspace, 'graphs');
    mkdirSync(root);
    mkdirSync(graphDir);
    writeFileSync(join(graphDir, 'graph.jsonl'), '');
    const row = { v: 1, id: projectIdFor(root), root, graphDir, client: 'discovery' };
    writeFileSync(process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY,
      (JSON.stringify(row) + '\n').repeat(300));
    // Instrument built-in exports in an isolated process, never in Jest's worker.
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const exists = fs.existsSync;
      let calls = 0;
      fs.existsSync = p => { calls++; return exists(p); };
      syncBuiltinESMExports();
      const { registeredProjects } = await import('./src/hooks-core/projects.mjs');
      calls = 0;
      console.log(JSON.stringify([registeredProjects().length, calls]));
    `], { encoding: 'utf8', windowsHide: true, env: { ...process.env } });
    expect(probe.status).toBe(0);
    const [count, probes] = JSON.parse(probe.stdout);
    expect(count).toBe(1);
    expect(probes).toBeLessThanOrEqual(3);
  });

  it('rechecks missing paths on each scan and preserves the client history', () => {
    const root = join(workspace, 'repo');
    const graphDir = join(workspace, 'graphs');
    const row = { v: 1, id: projectIdFor(root), root, graphDir };
    const lines = [
      { ...row, client: 'discovery', at: 1 },
      { ...row, client: 'codex', at: 2 },
      { ...row, client: 'claude-code', at: 4 },
      { ...row, client: 'codex', at: 3 },
      { ...row, id: 'invalid', client: 'other', at: 5 },
    ];
    writeFileSync(process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY,
      lines.map((r) => JSON.stringify(r)).join('\n'));
    expect(registeredProjects()).toEqual([]);
    mkdirSync(root);
    expect(registeredProjects()).toMatchObject([{
      clients: ['claude-code', 'codex'], firstSeenAt: 2, lastSeenAt: 4,
    }]);
    mkdirSync(graphDir);
    writeFileSync(join(graphDir, 'graph.jsonl'), '');
    expect(registeredProjects()).toMatchObject([{
      clients: ['claude-code', 'codex', 'discovery'], firstSeenAt: 1, lastSeenAt: 4,
    }]);
    rmSync(root, { recursive: true });
    expect(registeredProjects()).toEqual([]);
  });

  it('does not turn arbitrary unrooted hook payloads into dashboard sources', () => {
    const root = join(workspace, 'not-a-repository');
    mkdirSync(root, { recursive: true });
    expect(
      registerProject({
        root,
        graphDir: join(root, '.token-optimizer', 'wiki'),
        client: 'codex',
      })
    ).toBeNull();
    expect(registeredProjects()).toEqual([]);
  });
});
