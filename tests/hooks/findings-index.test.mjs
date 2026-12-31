/**
 * The findings index must never change an answer: whatever happens to it or to
 * the log, loadFindings returns what folding the whole log returns.
 */
import { afterAll, beforeEach, describe, expect, test } from '@jest/globals';
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  INDEX_FILE, INDEX_MAX_TAIL_BYTES, INDEX_MIN_LOG_BYTES, indexedView,
} from '../../src/hooks-core/findings-index.mjs';
import { load, loadFindings, putNode } from '../../src/hooks-core/wiki.mjs';

const work = mkdtempSync(join(tmpdir(), 'findings-index-'));
const savedHome = process.env.TOKEN_OPTIMIZER_HOME;
process.env.TOKEN_OPTIMIZER_HOME = join(work, 'home');
afterAll(() => {
  if (savedHome === undefined) delete process.env.TOKEN_OPTIMIZER_HOME;
  else process.env.TOKEN_OPTIMIZER_HOME = savedHome;
  rmSync(work, { recursive: true, force: true });
});

let n = 0;
let dir;
let log;
let index;

const line = (record) => `${JSON.stringify({ v: 1, ...record })}\n`;
const finding = (id, claim) => line({ t: 'n', id, kind: 'finding', key: id, claim, at: 1 });
const structure = (bytes) => {
  let text = '';
  for (let i = 0; text.length < bytes; i++)
    text += line({ t: 'n', id: `s${i}`, kind: 'symbol', key: `f.mjs#s${i}`, file: 'f.mjs', at: 1 });
  return text;
};
const LARGE = structure(INDEX_MIN_LOG_BYTES);

/** What the whole log says, read without the index. */
const truth = () => {
  const found = new Map();
  for (const [id, node] of load(dir).nodes) if (node.kind === 'finding') found.set(id, node);
  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
};
const answer = () => [...loadFindings(dir).nodes.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
const claims = () => answer().map((node) => node.claim);
const covered = () => JSON.parse(readFileSync(index, 'utf8').split('\n')[0]).covered;

beforeEach(() => {
  dir = join(work, `store-${++n}`, 'wiki');
  mkdirSync(dir, { recursive: true });
  log = join(dir, 'graph.jsonl');
  index = join(dir, INDEX_FILE);
  writeFileSync(log, finding('a', 'first') + LARGE + finding('b', 'second'));
});

describe('reading through the index', () => {
  test('the first read writes it, and the next one reads only what follows', () => {
    expect(claims()).toEqual(['first', 'second']);
    expect(covered()).toBe(statSync(log).size);

    // Proof that the covered part is not read again: the fold sees the tail only.
    appendFileSync(log, finding('c', 'third'));
    const seen = [];
    indexedView(log, { fold: (text) => seen.push(text), versions: [1], fileId: String });
    expect(seen.join('')).toBe(finding('c', 'third'));
  });

  test('an appended, rewritten or retired finding is seen at once', () => {
    loadFindings(dir);
    putNode(dir, { kind: 'finding', key: 'c', claim: 'third' });
    appendFileSync(log, finding('a', 'corrected'));
    appendFileSync(log, line({ t: 'n', id: 'b', kind: 'finding', key: 'b', claim: 'second', retired: true }));
    expect(claims()).toEqual(['corrected', 'second', 'third']);
    expect(answer()).toEqual(truth());
  });

  test('it is written again once the log has grown well past it', () => {
    loadFindings(dir);
    const before = covered();
    appendFileSync(log, structure(1000));
    loadFindings(dir);
    expect(covered()).toBe(before);
    appendFileSync(log, structure(INDEX_MAX_TAIL_BYTES) + finding('c', 'third'));
    expect(claims()).toEqual(['first', 'second', 'third']);
    expect(covered()).toBe(statSync(log).size);
    expect(answer()).toEqual(truth());
  });

  test('a small log gets no index', () => {
    writeFileSync(log, finding('a', 'first'));
    expect(claims()).toEqual(['first']);
    expect(existsSync(index)).toBe(false);
  });

  test('a line another session is still writing is read when it is complete', () => {
    const whole = finding('c', 'third');
    appendFileSync(log, whole.slice(0, 20));
    expect(claims()).toEqual(['first', 'second']);
    appendFileSync(log, whole.slice(20));
    expect(claims()).toEqual(['first', 'second', 'third']);
  });
});

describe('an index that cannot be trusted is ignored and replaced', () => {
  const replaced = () => {
    expect(answer()).toEqual(truth());
    const good = readFileSync(index, 'utf8');
    expect(answer()).toEqual(truth());
    expect(readFileSync(index, 'utf8')).toBe(good);
  };

  test('compaction replaced the log', () => {
    loadFindings(dir);
    const compacted = `${log}.compact`;
    writeFileSync(compacted, LARGE + finding('b', 'only this one') + structure(5000));
    renameSync(compacted, log);
    expect(claims()).toEqual(['only this one']);
    replaced();
  });

  test('the log was rewritten in place, shorter or at the same length', () => {
    loadFindings(dir);
    const text = readFileSync(log, 'utf8');
    writeFileSync(log, LARGE + finding('z', 'other'));
    expect(claims()).toEqual(['other']);
    writeFileSync(log, text);
    loadFindings(dir);
    // Between the two probes, so only the time of the write gives it away.
    const middle = text.slice(0, 500_000) + text.slice(500_000).replace('"kind":"symbol"', '"kind":"finding"').replace('"f.mjs"', '"f.mj"');
    writeFileSync(log, middle);
    expect(middle).toHaveLength(text.length);
    const later = new Date(Date.now() + 5000);
    utimesSync(log, later, later);
    replaced();
  });

  test.each([
    ['empty', () => writeFileSync(index, '')],
    ['cut in half', () => truncateSync(index, Math.floor(statSync(index).size / 2))],
    ['zero-filled', () => writeFileSync(index, Buffer.alloc(statSync(index).size))],
    ['altered', () => writeFileSync(index, readFileSync(index, 'utf8').replace('first', 'worst'))],
    ['of another format', () => writeFileSync(index, readFileSync(index, 'utf8').replace('"v":3', '"v":99'))],
    ['for other record versions', () => writeFileSync(index, readFileSync(index, 'utf8').replace('"versions":"1"', '"versions":"1,2"'))],
  ])('the index is %s', (_name, damage) => {
    loadFindings(dir);
    const good = readFileSync(index);
    damage();
    expect(readFileSync(index).equals(good)).toBe(false);
    expect(claims()).toEqual(['first', 'second']);
    replaced();
  });

  test('an interior edit followed by an append invalidates the old findings', () => {
    const prefix = structure(600_000);
    const suffix = structure(500_000);
    writeFileSync(log, prefix + finding('a', 'first') + suffix);
    expect(claims()).toEqual(['first']);
    writeFileSync(log, prefix + finding('a', 'fixed') + suffix);
    appendFileSync(log, finding('b', 'second'));
    expect(claims()).toEqual(['fixed', 'second']);
    replaced();
  });

  test('the store was copied and its log then changed', () => {
    loadFindings(dir);
    const old = dir;
    dir = join(work, `store-${++n}`, 'wiki');
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(old, INDEX_FILE), join(dir, INDEX_FILE));
    log = join(dir, 'graph.jsonl');
    index = join(dir, INDEX_FILE);
    writeFileSync(log, finding('q', 'elsewhere') + LARGE);
    expect(claims()).toEqual(['elsewhere']);
    replaced();
  });

  test('it cannot be written', () => {
    mkdirSync(index);
    expect(claims()).toEqual(['first', 'second']);
    expect(readdirSync(dir).filter((name) => name.startsWith(`${INDEX_FILE}.`))).toEqual([]);
  });
});

test('a writer killed before its rename leaves no harm, and its file is removed', () => {
  const abandoned = `${index}.1-deadbeef`;
  writeFileSync(abandoned, '{"v":1,"cover');
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(abandoned, old, old);
  const backup = `${index}.backup`;
  writeFileSync(backup, 'keep');
  utimesSync(backup, old, old);
  const live = `${index}.2-feedcafe`;
  writeFileSync(live, '{');
  expect(claims()).toEqual(['first', 'second']);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(readFileSync(backup, 'utf8')).toBe('keep');
});

test('several processes reading and appending at once lose nothing', async () => {
  const wiki = pathToFileURL(join(process.cwd(), 'src', 'hooks-core', 'wiki.mjs')).href;
  const script = `
    const { loadFindings, putNode } = await import(${JSON.stringify(wiki)});
    const [dir, who] = process.argv.slice(1);
    for (let i = 0; i < 12; i++) {
      const id = putNode(dir, { kind: 'finding', key: who + '-' + i, claim: 'x'.repeat(40_000) });
      if (!id) throw Error('not written');
      if (!loadFindings(dir).nodes.has(id)) throw Error('own finding missing: ' + id);
    }`;
  const run = (who) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, who], {
        env: { ...process.env, TOKEN_OPTIMIZER_GRAPH_COMPACT_BYTES: String(1 << 30) },
        windowsHide: true,
      });
      let err = '';
      child.stderr.on('data', (chunk) => (err += chunk));
      child.on('close', (code) => resolve({ code, err }));
    });
  for (const { code, err } of await Promise.all(['p', 'q', 'r', 's'].map(run)))
    expect({ code, err }).toEqual({ code: 0, err: '' });
  expect(claims()).toHaveLength(2 + 4 * 12);
  expect(answer()).toEqual(truth());
}, 60_000);
