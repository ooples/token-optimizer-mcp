import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsManager } from '../../src/analytics/analytics-manager.js';
import { TokenCounter } from '../../src/core/token-counter.js';
import { getOptimizationReportTool } from '../../src/tools/analytics/get-optimization-report.js';

/** One report, once, in the form asked for; and hook compaction on its own line. */
let root: string;
const home = process.env.TOKEN_OPTIMIZER_HOME;
const tool = getOptimizationReportTool(
  new AnalyticsManager({
    query: async () => [],
    queryByDateRange: async () => [],
    count: async () => 0,
  } as unknown as ConstructorParameters<typeof AnalyticsManager>[0])
);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'report-formats-'));
  process.env.TOKEN_OPTIMIZER_HOME = root;
  process.env.TOKEN_OPTIMIZER_WIKI_DIR = join(root, 'wiki');
});
afterEach(() => {
  if (home === undefined) delete process.env.TOKEN_OPTIMIZER_HOME;
  else process.env.TOKEN_OPTIMIZER_HOME = home;
  delete process.env.TOKEN_OPTIMIZER_WIKI_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const row = (over: object) =>
  `${JSON.stringify({ at: Date.parse('2026-01-02T00:00:00Z'), sessionId: 's', client: 'claude-code', tool: 'Bash', before: 20480, after: 4096, ...over })}\n`;

describe('get_optimization_report formats', () => {
  it('the default is a short text, not the report twice', async () => {
    mkdirSync(join(root, 'wiki'), { recursive: true });
    const text = await tool({});
    expect(text).not.toMatch(/^\s*\{/);
    const counter = new TokenCounter();
    try {
      expect(counter.count(text).tokens).toBeLessThan(300);
    } finally {
      counter.free();
    }
  });

  it('json carries the figures and no rendered copy of them', async () => {
    const report = JSON.parse(await tool({ format: 'json' }));
    expect(report).toHaveProperty('summary.totalTokensSaved', 0);
    expect(report).not.toHaveProperty('formatted');
  });

  it.each(['summary', 'full'] as const)(
    '%s reports hook compaction in bytes, apart from verified savings',
    async (format) => {
      writeFileSync(join(root, 'compactions.jsonl'), row({}) + row({}));
      const text = await tool({ format });
      expect(text).toMatch(
        /Hook output compaction: 2 outputs, 40 KB -> 8 KB, 32 KB kept out of context \(claude-code 2\)/
      );
      expect(text).toMatch(/Verified saved\s*: 0/);
    }
  );

  it('says when nothing was recorded, and since when it could have been', async () => {
    expect(await tool({})).toMatch(/none recorded yet/);
    writeFileSync(join(root, 'compactions.jsonl'), row({}));
    expect(await tool({ startDate: '2026-02-01T00:00:00Z' })).toMatch(
      /none in this scope \(recorded since 2026-01-02/
    );
  });
});
