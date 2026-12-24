/**
 * A lease or an artifact left behind by a killed process or a full disk must
 * not make a healthy store refuse writes, or serve half an output.
 */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlDir, liveLeases, refusalReason, storeId, withWriteLease } from '../../src/hooks-core/maintenance.mjs';
import { artifactPath, capture } from '../../src/hooks-core/expand.mjs';

let root;
let env;
let store;
const home = process.env.TOKEN_OPTIMIZER_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lease-'));
  process.env.TOKEN_OPTIMIZER_HOME = join(root, 'home');
  env = process.env;
  store = join(root, 'repo', '.token-optimizer', 'wiki');
});
afterEach(() => {
  if (home === undefined) delete process.env.TOKEN_OPTIMIZER_HOME;
  else process.env.TOKEN_OPTIMIZER_HOME = home;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const leases = () => join(controlDir(storeId(store), env), 'leases');

describe('write leases', () => {
  test('leases left by a dead process that had this pid do not refuse the write', () => {
    mkdirSync(leases(), { recursive: true });
    for (let n = 0; n < 200; n++) writeFileSync(join(leases(), `${process.pid}-${n}.lease`), '');
    expect(withWriteLease(store, () => 'written', env)).toMatchObject({ admitted: true, value: 'written' });
  });

  test('a lease of a dead process is removed when the leases are read', () => {
    mkdirSync(leases(), { recursive: true });
    writeFileSync(join(leases(), '999999999-1.lease'), '');
    expect(liveLeases(storeId(store), env)).toEqual([]);
    expect(readdirSync(leases())).toEqual([]);
  });

  test('a refusal says why, not only that the store failed', () => {
    expect(refusalReason({ state: 'failed', reason: 'lease: ENOSPC' })).toBe('store is failed (lease: ENOSPC)');
    expect(refusalReason({ state: 'draining' })).toBe('store is draining');
  });
});

test('an artifact a full disk cut short is written again, not served as the full output', () => {
  const text = 'line of output\n'.repeat(500);
  const ref = capture(store, text);
  const path = artifactPath(store, ref);
  writeFileSync(path, text.slice(0, 100));
  expect(capture(store, text)).toBe(ref);
  expect(readFileSync(path, 'utf8')).toBe(text);
});
