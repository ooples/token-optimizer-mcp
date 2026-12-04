/**
 * Antigravity CLI (agy) through its packaged entries, with the payloads its
 * hooks documentation specifies (https://antigravity.google/docs/hooks):
 * camelCase fields, `toolCall`, `lastUserInput` on PreInvocation, and
 * `continuationActive` on Stop.
 */

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const HOOKS = join(ROOT, 'src', 'integrations', 'antigravity', 'hooks');
const entry = (name) => join(HOOKS, `${name}.mjs`);

let workspace;
let env;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'agy-lifecycle-'));
  env = {
    ...process.env,
    TOKEN_OPTIMIZER_MODE: 'assist',
    TOKEN_OPTIMIZER_HOLDOUT: '0',
    TOKEN_OPTIMIZER_MCP_CAPABILITIES: 'wiki_write',
    TOKEN_OPTIMIZER_NUDGE_AFTER: '1',
    TOKEN_OPTIMIZER_HOME: join(workspace, '.home'),
    TOKEN_OPTIMIZER_STATE_DIR: join(workspace, '.state'),
    TOKEN_OPTIMIZER_WIKI_DIR: join(workspace, '.wiki'),
    TOKEN_OPTIMIZER_SHARED_DIR: join(workspace, '.shared'),
  };
  delete env.TOKEN_OPTIMIZER_HARVEST_TURN;
});

afterEach(() =>
  rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
);

function run(name, payload) {
  const result = spawnSync(process.execPath, [entry(name)], {
    cwd: workspace,
    env,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
  });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}

const common = (conversationId) => ({
  conversationId,
  transcriptPath: join(workspace, `${conversationId}.jsonl`),
  workspacePaths: [workspace],
  cwd: workspace,
  modelName: 'gemini-3.5-pro',
});

const edit = (conversationId, file) => ({
  ...common(conversationId),
  hookEventName: 'PostToolUse',
  stepIdx: 3,
  toolCall: {
    id: 'call-1',
    name: 'write_to_file',
    args: { TargetFile: file, CodeContent: 'export const selected = true;\n' },
  },
});

/** Every injected step must be a systemMessage; ephemeralMessage is deprecated. */
function systemText(output) {
  expect(Array.isArray(output.injectSteps)).toBe(true);
  for (const step of output.injectSteps) {
    expect(Object.keys(step)).toEqual(['systemMessage']);
    expect(typeof step.systemMessage.systemMessage).toBe('string');
  }
  return output.injectSteps.map((step) => step.systemMessage.systemMessage).join('\n');
}

describe('Antigravity CLI lifecycle', () => {
  test('SessionStart states the policy as a system message', () => {
    const output = run('session-start', { ...common('start'), hookEventName: 'SessionStart' });
    expect(systemText(output)).toMatch(/token/i);
  });

  test('PreInvocation classifies the prompt once, however many model calls the turn makes', async () => {
    const { loadState } = await import('../../src/hooks-core/policy.mjs');
    const payload = {
      ...common('classify'),
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      initialNumSteps: 0,
      lastUserInput: 'Fix the failing parser test in src/parse.ts',
    };
    const prior = process.env.TOKEN_OPTIMIZER_STATE_DIR;
    process.env.TOKEN_OPTIMIZER_STATE_DIR = env.TOKEN_OPTIMIZER_STATE_DIR;
    try {
      run('pre-invocation', payload);
      const { stateScope } = await import('../../src/hooks-core/policy.mjs');
      const scope = stateScope(payload, payload.transcriptPath);
      const first = loadState('classify', scope);
      expect(first.taskClass?.category).toBeTruthy();
      expect(first.promptKey).toMatch(/^[0-9a-f]{32}$/);

      run('pre-invocation', { ...payload, invocationNum: 2, initialNumSteps: 4 });
      expect(loadState('classify', scope).taskClass.gen).toBe(first.taskClass.gen);

      run('pre-invocation', { ...payload, invocationNum: 1, lastUserInput: 'Now explain the scheduler' });
      expect(loadState('classify', scope).taskClass.gen).toBeGreaterThan(first.taskClass.gen);
    } finally {
      if (prior === undefined) delete process.env.TOKEN_OPTIMIZER_STATE_DIR;
      else process.env.TOKEN_OPTIMIZER_STATE_DIR = prior;
    }
  });

  test('PreToolUse always answers the required decision', () => {
    const output = run('pre-tool', {
      ...common('decide'),
      hookEventName: 'PreToolUse',
      stepIdx: 1,
      toolCall: { id: 'c1', name: 'list_dir', args: { DirectoryPath: workspace } },
    });
    expect(['allow', 'deny']).toContain(output.decision);
  });

  test('the Stop harvest is held for the next PreInvocation, not a continued turn', () => {
    const file = join(workspace, 'decision.ts');
    writeFileSync(file, 'export const selected = false;\n');
    run('post-tool', edit('held', file));
    const stop = run('stop', {
      ...common('held'),
      hookEventName: 'Stop',
      executionNum: 1,
      terminationReason: 'model_stop',
      fullyIdle: true,
      continuationActive: false,
    });
    expect(stop.decision).not.toBe('continue');
    const next = run('pre-invocation', {
      ...common('held'),
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      lastUserInput: '',
    });
    expect(systemText(next)).toContain('wiki_write');
    // Delivered once.
    expect(
      run('pre-invocation', { ...common('held'), hookEventName: 'PreInvocation', invocationNum: 2 })
    ).toEqual({});
  });

  test('with TOKEN_OPTIMIZER_HARVEST_TURN=1 it continues once, and never while continuationActive', () => {
    env.TOKEN_OPTIMIZER_HARVEST_TURN = '1';
    const file = join(workspace, 'decision.ts');
    writeFileSync(file, 'export const selected = false;\n');
    run('post-tool', edit('turn', file));
    const stop = {
      ...common('turn'),
      hookEventName: 'Stop',
      executionNum: 1,
      fullyIdle: true,
    };
    expect(run('stop', { ...stop, continuationActive: true }).decision).not.toBe('continue');
    const continued = run('stop', { ...stop, continuationActive: false });
    expect(continued.decision).toBe('continue');
    expect(continued.reason).toContain('wiki_write');
  });

  test('the packaged hooks.json uses the documented named-hook format', () => {
    const config = JSON.parse(readFileSync(join(HOOKS, 'hooks.json'), 'utf8'));
    const hook = config['token-optimizer'];
    expect(hook.enabled).toBe(true);
    expect(Object.keys(hook).filter((k) => k !== 'enabled').sort()).toEqual(
      ['PostToolUse', 'PreInvocation', 'PreToolUse', 'SessionStart', 'Stop']
    );
    for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
      for (const handler of hook[event]) expect(handler.type).toBe('command');
    }
    for (const event of ['PreToolUse', 'PostToolUse']) {
      for (const group of hook[event]) {
        expect(() => new RegExp(group.matcher)).not.toThrow();
        expect(group.hooks[0].type).toBe('command');
      }
    }
    const pre = new RegExp(hook.PreToolUse[0].matcher);
    for (const tool of ['view_file', 'grep_search', 'run_command', 'write_to_file'])
      expect(pre.test(tool)).toBe(true);
    for (const [event, groups] of Object.entries(hook)) {
      if (event === 'enabled') continue;
      for (const group of groups)
        for (const handler of group.hooks ?? [group]) {
          const script = handler.command.match(/__HOOKS_DIR__\/([\w-]+\.mjs)/)?.[1];
          expect(script).toBeTruthy();
          expect(() => readFileSync(join(HOOKS, script))).not.toThrow();
        }
    }
  });
});
