import { beforeEach, expect, it, jest } from '@jest/globals';

const targetStat =
  jest.fn<(...args: unknown[]) => Promise<{ isFile(): boolean }>>();
let stalled: Promise<void> | undefined;
let entries: {
  fullpath(): string;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}[];
jest.unstable_mockModule('glob', () => ({
  globIterate: async function* () {
    yield* entries;
    if (stalled) await stalled;
  },
}));
jest.unstable_mockModule('fs/promises', () => ({
  stat: targetStat,
  readdir: jest.fn(),
}));
const { boundedGlob, boundedGlobStream } =
  await import('../../../src/tools/shared/bounded-traversal.js');
beforeEach(() => {
  targetStat.mockReset();
  stalled = undefined;
  entries = [];
});

it('rejects special entries before they consume the file cap', async () => {
  entries = [
    {
      fullpath: () => '/tree/socket',
      isFile: () => false,
      isSymbolicLink: () => false,
    },
    {
      fullpath: () => '/tree/file',
      isFile: () => true,
      isSymbolicLink: () => false,
    },
  ];
  const result = await boundedGlob('*', { cwd: '/tree', nodir: true, cap: 1 });
  expect(result.items).toEqual(['file']);
  expect(targetStat).not.toHaveBeenCalled();
});

it('returns at the deadline while a symlink target remains pending', async () => {
  entries = [
    {
      fullpath: () => '/tree/link',
      isFile: () => false,
      isSymbolicLink: () => true,
    },
  ];
  let rejectTarget!: (error: Error) => void;
  targetStat.mockImplementation(
    () =>
      new Promise((_, reject) => {
        rejectTarget = reject;
      })
  );
  const result = await boundedGlob('*', {
    cwd: '/tree',
    nodir: true,
    deadlineMs: 20,
  });
  expect(result.items).toEqual([]);
  expect(result.truncatedBy).toBe('deadline');
  rejectTarget(new Error('late stat failure'));
  await new Promise((resolve) => setImmediate(resolve));
});

it.each(['collect', 'stream'])(
  'settles a pending directory read at the deadline (%s)',
  async (mode) => {
    let rejectRead!: (error: Error) => void;
    stalled = new Promise((_, reject) => {
      rejectRead = reject;
    });
    const options = { cwd: '/tree', deadlineMs: 20 };
    if (mode === 'collect') {
      const result = await boundedGlob('*', options);
      expect(result.truncatedBy).toBe('deadline');
      expect(result.items).toEqual([]);
    } else {
      const state = { truncated: false };
      const walk = boundedGlobStream('*', options, state);
      expect((await walk.next()).done).toBe(true);
      expect(state).toMatchObject({ truncated: true, truncatedBy: 'deadline' });
    }
    rejectRead(new Error('late read failure'));
    await new Promise((resolve) => setImmediate(resolve));
  }
);
