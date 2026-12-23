/**
 * Indexing one file is ONE append to the graph log, however many symbols it has.
 *
 * Observed 2026-12-10 on Windows: the PreToolUse hook took 11-48 s on a Read of a
 * 300-function Python file, because indexFile wrote each node, snapshot and
 * `contains` edge as its own locked append -- roughly a thousand open/append/close
 * cycles, each one slowed by real-time scanning -- and the hook was killed at its
 * timeout. Asserted as a count (logWriteCycles), not a wall clock, so the test
 * measures the defect rather than the machine.
 */

import { afterEach, beforeEach, expect, test } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { load, logWriteCycles, nodeId } from '../../src/hooks-core/wiki.mjs';
import { indexFile } from '../../src/hooks-core/staleness.mjs';
import { symbolKey } from '../../src/hooks-core/symbols.mjs';

const FUNCTIONS = 300;

let project;
let dir;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'index-batched-'));
  mkdirSync(join(project, '.git'), { recursive: true });
  dir = join(project, '.token-optimizer', 'wiki');
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

function rules() {
  const lines = [];
  for (let i = 0; i < FUNCTIONS; i++) {
    lines.push(`def rule_${i}(amount, rate):`, '    return round(amount * rate)', '');
  }
  return lines.join('\n');
}

test('a file with hundreds of symbols is indexed in one graph append', () => {
  const path = join(project, 'rules.py');
  const source = rules();
  writeFileSync(path, source);

  const before = logWriteCycles();
  const fileNode = indexFile(dir, path, source);
  expect(fileNode).toBeTruthy();
  expect(logWriteCycles() - before).toBe(1);

  // Everything still landed, in an order the fold accepts.
  const graph = load(dir);
  expect(graph.nodes.has(fileNode)).toBe(true);
  const last = nodeId('symbol', symbolKey(path, `rule_${FUNCTIONS - 1}`));
  expect(graph.nodes.has(last)).toBe(true);
  const contains = graph.edges.filter((e) => e.from === fileNode && e.edge === 'contains');
  expect(contains).toHaveLength(FUNCTIONS);
});

test('the snapshots of a batched index are all written', () => {
  const path = join(project, 'rules.py');
  const source = rules();
  writeFileSync(path, source);
  indexFile(dir, path, source);

  const sidecar = join(dir, 'snapshots.jsonl');
  expect(existsSync(sidecar)).toBe(true);
  const records = readFileSync(sidecar, 'utf8').trim().split('\n');
  // One for the file and one per function.
  expect(records.length).toBe(FUNCTIONS + 1);
});
