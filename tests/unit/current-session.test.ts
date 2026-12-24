import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import {
  readSessionPointer,
  sessionToOptimize,
} from '../../src/server/current-session.js';

/**
 * `optimize_session` answered "Unexpected end of JSON input" because the
 * pointer file of hooks that no longer exist was 0 bytes long. A missing,
 * empty or half-written log is an ordinary state, and is said in words.
 */
let root: string;
let data: string;
let cwd: string;
let wiki: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'current-session-'));
  data = join(root, 'data');
  cwd = join(root, 'repo');
  wiki = join(root, 'wiki');
  for (const dir of [data, cwd, wiki]) mkdirSync(dir, { recursive: true });
  process.env.TOKEN_OPTIMIZER_WIKI_DIR = wiki;
});

afterEach(() => {
  delete process.env.TOKEN_OPTIMIZER_WIKI_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const pointer = (text: string) =>
  writeFileSync(join(data, 'current-session.txt'), text);

describe('the legacy session pointer', () => {
  it.each([
    ['', /empty/],
    ['\uFEFF', /empty/],
    ['{"sessionId":"abc', /damaged/],
    ['null', /no valid session/],
    ['{"sessionId":"../../x"}', /no valid session/],
  ])('%j is explained, not thrown', (text, problem) => {
    pointer(text);
    expect(readSessionPointer(data)).toEqual({
      sessionId: null,
      problem: expect.stringMatching(problem),
    });
  });

  it('is read when it is whole, and may be missing', () => {
    expect(readSessionPointer(data).problem).toMatch(/no current-session/);
    pointer('\uFEFF{"sessionId":"abc-1"}');
    expect(readSessionPointer(data)).toEqual({
      sessionId: 'abc-1',
      problem: null,
    });
  });
});

describe('the session to optimize', () => {
  const read = async (sessionId: string, anchor: string, at: number) => {
    const metrics = await import(
      pathToFileURL(join(process.cwd(), 'src', 'hooks-core', 'metrics.mjs'))
        .href
    );
    // The hooks' own writer, so this breaks when its record changes shape.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(at);
    try {
      metrics.recordRead(wiki, { anchor, sessionId, bytes: 400_000 });
    } finally {
      clock.mockRestore();
    }
  };

  it('nothing recorded at all is an empty answer with a reason', async () => {
    pointer('');
    const out = await sessionToOptimize({ hooksDataPath: data, cwd });
    expect(out).toMatchObject({ source: 'none', operations: [] });
    expect(out.notes.join(' ')).toMatch(/is empty.*no file reads/);
  });

  it('comes from the shared hook activity when the pointer is empty', async () => {
    pointer('');
    await read('old', '/a.ts', 1000);
    await read('new', '/b.ts', 2000);
    const out = await sessionToOptimize({ hooksDataPath: data, cwd });
    expect(out).toMatchObject({ sessionId: 'new', source: 'hook-activity' });
    expect(out.operations).toEqual([
      expect.objectContaining({ metadata: '/b.ts', tokens: 100_000 }),
    ]);
    const named = await sessionToOptimize({
      sessionId: 'old',
      hooksDataPath: data,
      cwd,
    });
    expect(named.operations.map((o) => o.metadata)).toEqual(['/a.ts']);
  });

  it("is never one of the doctor's own probes", async () => {
    await read('real', '/a.ts', 1000);
    await read('doctor-4242-0a1b2c3d', '/probe-large.ts', 2000);
    const out = await sessionToOptimize({ hooksDataPath: data, cwd });
    expect(out.sessionId).toBe('real');
  });

  it('a half-written log line is skipped and counted', async () => {
    const log = join(data, 'session-log-abc.jsonl');
    writeFileSync(
      log,
      `${JSON.stringify({ type: 'tool_call', timestamp: 't', toolName: 'Read', estimatedTokens: 50, metadata: '/a' })}\n`
    );
    appendFileSync(log, '{"type":"tool_call","toolNa');
    const out = await sessionToOptimize({
      sessionId: 'abc',
      hooksDataPath: data,
      cwd,
    });
    expect(out.operations).toHaveLength(1);
    expect(out.notes.join(' ')).toMatch(/1 damaged line/);
  });

  it('still refuses an id that could shape a path', async () => {
    await expect(
      sessionToOptimize({ sessionId: '../x', hooksDataPath: data, cwd })
    ).rejects.toThrow('Invalid sessionId');
  });
});
