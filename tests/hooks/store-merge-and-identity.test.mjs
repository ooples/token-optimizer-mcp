/**
 * #546 review: a project with both a per-user and an in-repo store, and the
 * identity rules that let a moved repository find its store.
 */

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrate, readTombstone, recover } from '../../src/hooks-core/migrate.mjs';
import { projectStore, readState, storeId } from '../../src/hooks-core/maintenance.mjs';

const ROOT = process.cwd();
const quiet = () => ({ complete: true, found: [] });

let work;
let repo;
let env;
let id;
let dest;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'store-merge-'));
  repo = join(work, 'repo');
  env = { TOKEN_OPTIMIZER_HOME: join(work, 'home') };
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  id = storeId(join(repo, '.token-optimizer'));
  dest = join(work, 'home', 'projects', id, 'store');
  // The per-user store a current release wrote...
  mkdirSync(join(dest, 'wiki', 'artifacts'), { recursive: true });
  writeFileSync(
    join(dest, 'wiki', 'graph.jsonl'),
    `${JSON.stringify({ t: 'n', id: 'file:shared', at: 50, rid: 'r-new' })}\n${JSON.stringify({ t: 'n', id: 'file:only-new', at: 5, rid: 'r-x' })}\n`
  );
  writeFileSync(join(dest, 'wiki', 'artifacts', 'same.txt'), 'per-user copy');
  // ...and the in-repo store an older client created afterwards.
  mkdirSync(join(repo, '.token-optimizer', 'wiki', 'artifacts'), { recursive: true });
  writeFileSync(
    join(repo, '.token-optimizer', 'wiki', 'graph.jsonl'),
    [
      { t: 'n', id: 'file:shared', at: 10, rid: 'r-old' }, // older than the per-user copy
      { t: 'n', id: 'file:only-old', at: 7, rid: 'r-y' },
      { t: 'n', id: 'file:legacy', at: 8 }, // an older release wrote no rid
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n'
  );
  writeFileSync(join(repo, '.token-optimizer', 'wiki', 'metrics.jsonl'), '{"kind":"read","id":"m1"}\n');
  writeFileSync(join(repo, '.token-optimizer', 'wiki', 'artifacts', 'same.txt'), 'in-repo copy');
  writeFileSync(join(repo, '.token-optimizer', 'wiki', 'artifacts', 'other.txt'), 'only in repo');
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const graph = () =>
  readFileSync(join(dest, 'wiki', 'graph.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

describe('an in-repo store beside an existing per-user store', () => {
  test('is merged into it instead of refused', () => {
    const result = migrate(repo, { env, processes: quiet });
    expect(result.ok).toBe(true);
    expect(readTombstone(repo)?.movedTo).toBe(result.report.movedTo);
    const ids = graph().map((r) => r.id);
    // Both stores' records are present, each once.
    expect(ids.filter((x) => x === 'file:only-new')).toHaveLength(1);
    expect(ids.filter((x) => x === 'file:only-old')).toHaveLength(1);
    expect(ids.filter((x) => x === 'file:legacy')).toHaveLength(1);
    // The older in-repo record for a shared id did not come back after the newer one.
    expect(graph().filter((r) => r.id === 'file:shared').map((r) => r.at)).toEqual([50]);
    // A log only the in-repo store had is carried over.
    expect(readFileSync(join(dest, 'wiki', 'metrics.jsonl'), 'utf8')).toContain('"m1"');
    // Whole files: kept where the per-user store has one, added where it has none.
    expect(readFileSync(join(dest, 'wiki', 'artifacts', 'same.txt'), 'utf8')).toBe('per-user copy');
    expect(readFileSync(join(dest, 'wiki', 'artifacts', 'other.txt'), 'utf8')).toBe('only in repo');
  });

  test('a migrator killed mid-merge is completed by recovery, not rolled back', () => {
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { migrate } from ${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'hooks-core', 'migrate.mjs')).href)};
         migrate(${JSON.stringify(repo)}, {
           processes: () => ({ complete: true, found: [] }),
           faultAt: (at) => { if (at === 'merged') process.exit(137); },
         });`,
      ],
      { encoding: 'utf8', env: { ...process.env, ...env } }
    );
    expect(r.status).toBe(137);
    const done = recover(repo, { env });
    expect(done).toMatchObject({ recovered: true, completed: true });
    expect(readState(id, env).state).toBe('normal');
    expect(readTombstone(repo)?.movedTo).toBe(dest);
    // Running the merge again during recovery added nothing twice.
    const ids = graph().map((x) => x.id);
    expect(ids.filter((x) => x === 'file:only-old')).toHaveLength(1);
    expect(ids.filter((x) => x === 'file:legacy')).toHaveLength(1);
  });

  test('an error after the merge rolls back without deleting the per-user store', () => {
    // E.g. ENOSPC writing meta.json, thrown in the same process after the merge.
    const result = migrate(repo, {
      env,
      processes: quiet,
      faultAt: (at) => {
        if (at === 'renamed') throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      },
    });
    expect(result.ok).toBe(false);
    // The per-user store survives with its own records...
    expect(graph().some((r) => r.id === 'file:only-new')).toBe(true);
    // ...the in-repo store is back where it was...
    expect(statSync(join(repo, '.token-optimizer')).isDirectory()).toBe(true);
    // ...and a retry merges again without duplicating anything.
    expect(migrate(repo, { env, processes: quiet }).ok).toBe(true);
    const ids = graph().map((r) => r.id);
    expect(ids.filter((x) => x === 'file:only-old')).toHaveLength(1);
    expect(ids.filter((x) => x === 'file:only-new')).toHaveLength(1);
  });

  test("the migration keeps the store record's other fields", () => {
    const control = join(work, 'home', 'projects', id);
    writeFileSync(join(control, 'meta.json'), JSON.stringify({ root: repo, storeId: id, rootCommit: 'abc123' }));
    migrate(repo, { env, processes: quiet });
    const meta = JSON.parse(readFileSync(join(control, 'meta.json'), 'utf8'));
    expect(meta.rootCommit).toBe('abc123');
    expect(meta.manifest).toBeTruthy();
  });
});

// projectStore for `root` in a process whose PATH finds no git: the lookup fails to spawn, as a timeout leaves it
// unanswered. A child process, because the test's process.env is not the one child_process spawns with.
function withoutGit(root) {
  const url = pathToFileURL(join(ROOT, 'src', 'hooks-core', 'maintenance.mjs')).href;
  const run = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); m.projectStore(${JSON.stringify(root)}, ${JSON.stringify(env)});`],
    { encoding: 'utf8', env: { PATH: '', SystemRoot: process.env.SystemRoot ?? '' } }
  );
  expect(run.status).toBe(0);
}

describe('a store is only adopted by its own repository', () => {
  test('a subdirectory of another repository does not inherit its first commit', () => {
    const outer = join(work, 'outer');
    mkdirSync(outer, { recursive: true });
    const git = (...args) => spawnSync('git', args, { cwd: outer, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(outer, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'root');
    const sub = join(outer, 'packages', 'inner');
    mkdirSync(sub, { recursive: true });
    const store = projectStore(sub, env);
    const meta = JSON.parse(readFileSync(join(store, '..', 'meta.json'), 'utf8'));
    expect(meta.rootCommit ?? null).toBeNull();
    // The repository's own top level does record it.
    const top = projectStore(outer, env);
    expect(JSON.parse(readFileSync(join(top, '..', 'meta.json'), 'utf8')).rootCommit).toMatch(/^[0-9a-f]{40}/);
    expect(existsSync(join(sub, '.token-optimizer'))).toBe(false);
    expect(statSync(work).isDirectory()).toBe(true);
  });

  test('a repository opened through another spelling of its path still records its first commit', () => {
    // git reports the physical top level; the project may be reached through a symlink (or a Windows 8.3 short name,
    // as os.tmpdir() gives for a long user name), and is still that repository's own top level.
    const real = join(work, 'real');
    mkdirSync(real, { recursive: true });
    const git = (...args) => spawnSync('git', args, { cwd: real, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(real, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'root');
    const link = join(work, 'link');
    symlinkSync(real, link, 'junction');
    const store = projectStore(link, env);
    expect(JSON.parse(readFileSync(join(store, '..', 'meta.json'), 'utf8')).rootCommit).toMatch(/^[0-9a-f]{40}/);
  });

  test('removing the link a live repository was opened through does not hand its store to a clone', () => {
    const real = join(work, 'real');
    mkdirSync(real, { recursive: true });
    const git = (...args) => spawnSync('git', args, { cwd: real, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(real, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'root');
    const link = join(work, 'link');
    symlinkSync(real, link, 'junction');
    const store = projectStore(link, env);
    mkdirSync(join(store, 'wiki'), { recursive: true });
    writeFileSync(join(store, 'wiki', 'graph.jsonl'), '{"t":"n","id":"file:kept"}\n');
    // The link goes; the repository it pointed at does not.
    if (process.platform === 'win32') rmdirSync(link);
    else unlinkSync(link);
    expect(existsSync(real)).toBe(true);
    const clone = join(work, 'clone');
    spawnSync('git', ['clone', '-q', real, clone], { encoding: 'utf8' });
    const cloneStore = projectStore(clone, env);
    expect(cloneStore).not.toBe(store);
    expect(readFileSync(join(store, 'wiki', 'graph.jsonl'), 'utf8')).toContain('file:kept');
    expect(existsSync(join(cloneStore, 'wiki', 'graph.jsonl'))).toBe(false);
  });

  test('a link pointed at another checkout keeps the record on the repository it now opens', () => {
    const init = (dir) => {
      mkdirSync(dir, { recursive: true });
      const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(join(dir, 'a.txt'), 'a');
      git('add', 'a.txt');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'root');
    };
    const first = join(work, 'first');
    init(first);
    const second = join(work, 'second');
    spawnSync('git', ['clone', '-q', first, second], { encoding: 'utf8' });
    const link = join(work, 'link');
    const unlink = () => (process.platform === 'win32' ? rmdirSync(link) : unlinkSync(link));
    symlinkSync(first, link, 'junction');
    const store = projectStore(link, env);
    mkdirSync(join(store, 'wiki'), { recursive: true });
    writeFileSync(join(store, 'wiki', 'graph.jsonl'), '{"t":"n","id":"file:kept"}\n');
    // The link now opens the second checkout, and the first one is deleted.
    unlink();
    symlinkSync(second, link, 'junction');
    expect(projectStore(link, env)).toBe(store);
    rmSync(first, { recursive: true, force: true });
    // Then the link goes too: the second checkout is live, so a third clone does not take its store.
    unlink();
    const third = join(work, 'third');
    spawnSync('git', ['clone', '-q', second, third], { encoding: 'utf8' });
    expect(projectStore(third, env)).not.toBe(store);
    expect(readFileSync(join(store, 'wiki', 'graph.jsonl'), 'utf8')).toContain('file:kept');
  });

  test('a link pointed at another repository moves the record to that repository', () => {
    const init = (dir, text) => {
      mkdirSync(dir, { recursive: true });
      const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(join(dir, 'a.txt'), text);
      git('add', 'a.txt');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', text);
    };
    const a = join(work, 'a');
    const b = join(work, 'b');
    init(a, 'a');
    init(b, 'b');
    const firstCommit = (dir) =>
      spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
    const link = join(work, 'link');
    symlinkSync(a, link, 'junction');
    const store = projectStore(link, env);
    const metaPath = join(store, '..', 'meta.json');
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).rootCommit).toBe(firstCommit(a));
    if (process.platform === 'win32') rmdirSync(link);
    else unlinkSync(link);
    symlinkSync(b, link, 'junction');
    expect(projectStore(link, env)).toBe(store);
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).rootCommit).toBe(firstCommit(b));
  });

  test('a git lookup that cannot run is retried, and a retargeted record drops its old commit meanwhile', () => {
    const init = (dir, text) => {
      mkdirSync(dir, { recursive: true });
      const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(join(dir, 'a.txt'), text);
      git('add', 'a.txt');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', text);
    };
    const a = join(work, 'a');
    const b = join(work, 'b');
    init(a, 'a');
    init(b, 'b');
    const firstCommit = (dir) =>
      spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
    const link = join(work, 'link');
    symlinkSync(a, link, 'junction');
    const store = projectStore(link, env);
    const metaPath = join(store, '..', 'meta.json');
    const meta = () => JSON.parse(readFileSync(metaPath, 'utf8'));
    const recordedTarget = meta().physicalRoot;
    if (process.platform === 'win32') rmdirSync(link);
    else unlinkSync(link);
    symlinkSync(b, link, 'junction');
    withoutGit(link);
    // Not a confirmed answer: the old target stays recorded, so the lookup is asked again, and A's commit is gone.
    expect(meta().physicalRoot).toBe(recordedTarget);
    expect(meta().rootCommit).toBeNull();
    projectStore(link, env);
    expect(meta().rootCommit).toBe(firstCommit(b));
    expect(meta().physicalRoot).not.toBe(recordedTarget);
  });

  test('a lookup left pending is still asked after the link returns to its earlier target', () => {
    const init = (dir, text) => {
      mkdirSync(dir, { recursive: true });
      const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(join(dir, 'a.txt'), text);
      git('add', 'a.txt');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', text);
    };
    const a = join(work, 'a');
    const b = join(work, 'b');
    init(a, 'a');
    init(b, 'b');
    const firstCommit = (dir) =>
      spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
    const link = join(work, 'link');
    const point = (target) => {
      if (process.platform === 'win32') rmdirSync(link);
      else unlinkSync(link);
      symlinkSync(target, link, 'junction');
    };
    symlinkSync(a, link, 'junction');
    const store = projectStore(link, env);
    const metaPath = join(store, '..', 'meta.json');
    const meta = () => JSON.parse(readFileSync(metaPath, 'utf8'));
    point(b);
    withoutGit(link);
    expect(meta().rootCommit).toBeNull();
    // Back to A, whose path the record still names: the pending lookup is asked anyway, and settles.
    point(a);
    projectStore(link, env);
    expect(meta().rootCommit).toBe(firstCommit(a));
    expect(meta().rootCommitPending).toBeUndefined();
  });

  test('a git lookup that cannot run leaves the recorded commit alone on a first refresh', () => {
    const real = join(work, 'real');
    mkdirSync(real, { recursive: true });
    const git = (...args) => spawnSync('git', args, { cwd: real, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(real, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'root');
    const store = projectStore(real, env);
    const metaPath = join(store, '..', 'meta.json');
    const { physicalRoot, ...withoutTarget } = JSON.parse(readFileSync(metaPath, 'utf8'));
    expect(physicalRoot).toBeTruthy();
    expect(withoutTarget.rootCommit).toMatch(/^[0-9a-f]{40}/);
    writeFileSync(metaPath, JSON.stringify(withoutTarget));
    withoutGit(real);
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).rootCommit).toBe(withoutTarget.rootCommit);
  });
});
