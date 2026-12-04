import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { summarizeHookDiagnostics } from '../../src/server/hook-diagnostics.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hook-diagnostics-'));
  process.env.TOKEN_OPTIMIZER_LOG_DIR = directory;
});

afterEach(() => {
  delete process.env.TOKEN_OPTIMIZER_LOG_DIR;
  rmSync(directory, { recursive: true, force: true });
});

const completed = (reason: string, id: string) =>
  JSON.stringify({
    event: 'hook.completed',
    timestamp: new Date().toISOString(),
    outcome: 'skipped',
    reason,
    client: 'cursor',
    hookEvent: 'pre-tool',
    invocationId: id,
  });

describe('hook diagnostics health', () => {
  it('counts a handoff to a project copy as skipped without degrading health', () => {
    const log = join(directory, 'hook-events-2026-12-04.jsonl');
    writeFileSync(log, `${completed('shadowed_by_project', 'a')}\n`);
    expect(summarizeHookDiagnostics()).toMatchObject({
      skipped: 1,
      healthStatus: 'healthy',
    });

    writeFileSync(
      log,
      `${completed('shadowed_by_project', 'a')}\n${completed('stdin_closed', 'b')}\n`
    );
    expect(summarizeHookDiagnostics()).toMatchObject({
      skipped: 2,
      healthStatus: 'degraded',
    });
  });
});
