/** Local input-token budgets for #357. These do not measure session cost. */
import { afterAll, expect, test } from '@jest/globals';
import { createRequire } from 'node:module';
import {
  policyText,
  recordingGuidance,
} from '../../src/hooks-core/adapter.mjs';
import {
  batchingNudge,
  BATCH_NUDGE_AFTER,
  subagentBriefing,
} from '../../src/hooks-core/policy.mjs';

const { get_encoding } = createRequire(import.meta.url)('tiktoken');
process.env.TOKEN_OPTIMIZER_SHORT_GUIDANCE = '1';
const encoding = get_encoding('o200k_base');
afterAll(() => encoding.free());
const tokens = (text) => encoding.encode(text, 'all').length;

test('short-session routing retains the file threshold, search scope and retry rule', () => {
  process.env.TOKEN_OPTIMIZER_MODE = 'enforce';
  process.env.TOKEN_OPTIMIZER_LARGE_READ_BYTES = '32768';
  const routes = [
    'smart_read',
    'smart_grep',
    'smart_glob',
    'smart_edit',
    'smart_write',
  ];
  // Account only for the fixed block. The project-specific briefing is separate.
  const policy = policyText(true, routes, true, {
    deferDiscipline: true,
  }).split('\n\n## What we have learned about this project')[0];
  for (const tool of routes) expect(policy).toContain(tool);
  expect(policy.match(/~32 KB/g)).toHaveLength(3);
  expect(policy).toMatch(/rereads/);
  expect(policy).toMatch(/recursive shell searches/);
  expect(policy).toMatch(/unbounded file patterns/);
  expect(policy).toMatch(/retry the same target/);
  expect(tokens(policy)).toBeLessThanOrEqual(105); // previously 127
});

test('shorter guidance still covers bounded reads, batching, deferred tools and recording', () => {
  delete process.env.TOKEN_OPTIMIZER_REPO_ASK;
  const agent = subagentBriefing({ agent_id: 'budget' }, {});
  expect(agent).toContain('line ranges');
  expect(agent).toContain('limit results');
  expect(agent).toContain('ONE turn');
  expect(agent).toContain('ToolSearch');
  expect(agent).toContain('cached context');
  expect(agent).toContain('final report short');
  expect(tokens(agent)).toBeLessThanOrEqual(110); // previously 166
  const reminder = batchingNudge(
    { tool_name: 'Bash', tool_input: { command: 'git status' } },
    { singleRun: BATCH_NUDGE_AFTER - 1 }
  );
  expect(reminder).toContain('dependent ones in one script');
  expect(tokens(reminder)).toBeLessThanOrEqual(40); // previously 49
  const record = recordingGuidance();
  expect(record).toMatch(
    /rejected alternatives.*root causes.*working commands/
  );
  expect(tokens(record)).toBeLessThanOrEqual(43); // previously 49
});
