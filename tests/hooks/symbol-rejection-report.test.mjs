/**
 * A refused symbol write is the rejection its anchor reports (review on #613).
 *
 * indexFile used to write the file->symbol `contains` edge even after the store
 * refused the symbol node. The edge was then refused too ('endpoint was not
 * written') and replaced the symbol's own refusal as the latest rejection, so
 * the finding's store failure carried the edge's reason and no code.
 *
 * putNode is wrapped so that symbol nodes get a real store rejection, through
 * the same `rejected()` every store writer uses; file nodes are written.
 */

import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const real = await import('../../src/hooks-core/wiki.mjs');
const { rejected } = await import('../../src/hooks-core/store-write.mjs');

jest.unstable_mockModule('../../src/hooks-core/wiki.mjs', () => ({
  ...real,
  putNode: (dir, node) => {
    if (node.kind === 'symbol') {
      rejected({ store: dir, op: 'graph-append', reason: 'EBUSY: resource busy', quiet: true });
      return null;
    }
    return real.putNode(dir, node);
  },
}));

const { writeHarvested } = await import('../../src/hooks-core/harvest-write.mjs');

let project;
let dir;
beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'symbol-reject-'));
  dir = join(project, '.token-optimizer', 'wiki');
  writeFileSync(join(project, 'money.py'), 'class Money:\n    def from_float(cls, v):\n        return v\n');
});
afterAll(() => rmSync(project, { recursive: true, force: true }));

test("a refused symbol node, not its dependent edge, is the finding's store rejection", () => {
  const keys = writeHarvested(dir, [{
    type: 'finding', claim: 'The conversion rounds.', confidence: 0.9, confidenceLabel: 'verified',
    evidence: 'observed in the test', applicability: 'always',
    anchors: [`${join(project, 'money.py')}#Money.from_float`],
  }], { projectRoot: project });
  expect(keys).toHaveLength(0);
  expect(keys.storeRejected).toEqual([expect.objectContaining({ reason: 'EBUSY: resource busy' })]);
});
