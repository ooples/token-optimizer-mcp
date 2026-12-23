import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  SmartGrepTool,
  compactGrepMatches,
} from '../../src/tools/file-operations/smart-grep.js';
import { CacheEngine } from '../../src/core/cache-engine.js';
import { TokenCounter } from '../../src/core/token-counter.js';
import { MetricsCollector } from '../../src/core/metrics.js';

/**
 * An aggregation search must be answerable in one call, and a page must spend
 * its budget on hits rather than on repeated keys.
 *
 * THOL `code-settings-inventory-django` (#565) asks for every `settings.NAME`
 * read in Django: 577 hits. smart_grep sent each hit as
 * `{"file":..,"lineNumber":..,"line":..,"match":..}`. The 8,000-token budget ran
 * out at ~225 hits, so the model paged three times and the run cost 2.27x a
 * plain `grep -oh | sort -u`.
 */

const NAMES = 60;
const FILES = 40;
const LINES_PER_FILE = 30;

let dir: string;
let cache: CacheEngine;
let tool: SmartGrepTool;
const tokenCounter = new TokenCounter();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'grep-wire-'));
  mkdirSync(join(dir, 'pkg'), { recursive: true });
  for (let f = 0; f < FILES; f++) {
    const lines: string[] = [];
    for (let l = 0; l < LINES_PER_FILE; l++) {
      const a = `NAME_${(f * LINES_PER_FILE + l) % NAMES}`;
      // Every fifth line reads two settings; the second is a name no line
      // reads first, so only a per-occurrence aggregate can see it.
      lines.push(
        l % 5 === 0
          ? `        if settings.${a} and settings.SECOND_ONLY_${l % 3}:  # padding to look like real source code`
          : `        value = getattr(self, "x", None) or settings.${a}  # padding to look like real source code`
      );
    }
    writeFileSync(join(dir, 'pkg', `mod${f}.py`), lines.join('\n') + '\n');
  }
  cache = new CacheEngine(join(dir, 'cache'), 10);
  tool = new SmartGrepTool(cache, tokenCounter, new MetricsCollector());
});

afterAll(() => {
  try {
    cache.close?.();
  } catch {
    // temp dir goes anyway
  }
  rmSync(dir, { recursive: true, force: true });
});

const search = (pattern: string, extra: Record<string, unknown> = {}) =>
  tool.grep(pattern, {
    path: join(dir, 'pkg'),
    regex: true,
    limit: 3000,
    ...extra,
  });

describe('smart_grep aggregation', () => {
  it('lists every distinct matched text when the page cannot show every hit', async () => {
    const result = await search('settings\\.[A-Z][A-Z0-9_]+');

    expect(result.metadata.totalMatches).toBe(FILES * LINES_PER_FILE);
    expect(result.metadata.truncated).toBe(true);

    const distinct = result.distinct ?? [];
    const texts = distinct.map(([text]) => text);
    // Every first-read name, plus the names only ever read second on a line.
    expect(texts).toHaveLength(NAMES + 3);
    expect(texts).toContain('settings.SECOND_ONLY_2');
    // The counts are occurrences, so they sum to the occurrence total.
    const summed = distinct.reduce((n, [, count]) => n + count, 0);
    expect(summed).toBe(result.metadata.occurrences);
    // Each carries a real location the caller can open.
    for (const [, , at] of distinct) expect(at).toMatch(/^mod\d+\.py:\d+$/);
  });

  it('keeps hits plus summary within the one-response ceiling', async () => {
    const result = await search('settings\\.[A-Z][A-Z0-9_]+');
    expect(result.distinct).toBeDefined();
    const { matches, ...envelope } = result;
    const sent = tokenCounter.count(
      JSON.stringify({
        ...envelope,
        hits: compactGrepMatches(matches ?? []),
      })
    ).tokens;
    expect(sent).toBeLessThanOrEqual(8_000);
  });

  it('counts the summary in the reported token count', async () => {
    const result = await search('settings\\.[A-Z][A-Z0-9_]+');
    expect(result.distinct).toBeDefined();
    const sent = tokenCounter.count(
      JSON.stringify({
        hits: compactGrepMatches(result.matches ?? []),
        distinct: result.distinct,
      })
    ).tokens;
    expect(result.metadata.tokenCount).toBe(sent);
  });

  it('counts occurrences equal to the pattern, so case variants keep true counts', async () => {
    const caseDir = mkdtempSync(join(tmpdir(), 'grep-case-'));
    try {
      const lines: string[] = [];
      for (let i = 0; i < 400; i++) lines.push(i % 2 ? 'x = foo' : 'y = FOO');
      writeFileSync(join(caseDir, 'a.txt'), lines.join('\n') + '\n');
      const result = await tool.grep('foo', {
        path: caseDir,
        regex: true,
        caseSensitive: false,
        limit: 1,
      });
      expect(result.metadata.truncated).toBe(true);
      expect(result.distinct).toEqual([
        ['FOO', 200, 'a.txt:1'],
        ['foo', 200, 'a.txt:2'],
      ]);
    } finally {
      rmSync(caseDir, { recursive: true, force: true });
    }
  });

  it('drops the summary when the one hit left cannot share the budget with it', async () => {
    const bigDir = mkdtempSync(join(tmpdir(), 'grep-big-'));
    try {
      // The first hit carries 6 dense lines of context after it, each near the
      // 2,000-character line cap: alone it takes most of the budget.
      const lines = ['settings.HUGE = 1'];
      for (let i = 0; i < 6; i++)
        lines.push(
          '# ' + Array.from({ length: 300 }, (_, k) => `w${i}x${k}`).join(' ')
        );
      for (let i = 0; i < 300; i++) lines.push(`settings.N${i % 150}`);
      writeFileSync(join(bigDir, 'a.py'), lines.join('\n') + '\n');
      const result = await tool.grep('settings\\.[A-Z][A-Z0-9_]+', {
        path: bigDir,
        regex: true,
        limit: 3000,
        includeContext: true,
        contextAfter: 6,
      });
      const sent = tokenCounter.count(
        JSON.stringify({
          hits: compactGrepMatches(result.matches ?? []),
          ...(result.distinct ? { distinct: result.distinct } : {}),
        })
      ).tokens;
      expect(result.metadata.truncated).toBe(true);
      expect(result.matches?.[0]?.line).toBe('settings.HUGE = 1');
      expect(result.distinct).toBeUndefined();
      expect(sent).toBeLessThanOrEqual(8_000);
    } finally {
      rmSync(bigDir, { recursive: true, force: true });
    }
  });

  it('bounds a lone hit whose requested context exceeds the budget', async () => {
    const loneDir = mkdtempSync(join(tmpdir(), 'grep-lone-'));
    try {
      const dense = (i: number) =>
        '# ' + Array.from({ length: 200 }, (_, k) => `c${i}x${k}`).join(' ');
      const lines: string[] = [];
      for (let i = 0; i < 50; i++) lines.push(dense(i));
      lines.push('THE_ONLY_MATCH = 1');
      for (let i = 50; i < 100; i++) lines.push(dense(i));
      writeFileSync(join(loneDir, 'a.py'), lines.join('\n') + '\n');
      const result = await tool.grep('THE_ONLY_MATCH', {
        path: loneDir,
        includeContext: true,
        contextBefore: 50,
        contextAfter: 50,
      });
      const hit = result.matches?.[0];
      const sent = tokenCounter.count(
        JSON.stringify({ hits: compactGrepMatches(result.matches ?? []) })
      ).tokens;
      expect(result.matches).toHaveLength(1);
      expect(sent).toBeLessThanOrEqual(8_000);
      expect(result.metadata.truncated).toBe(true);
      // What was dropped is said, and what was kept is nearest the match.
      expect(hit?.contextOmitted).toBeGreaterThan(0);
      expect(
        (hit?.before?.length ?? 0) +
          (hit?.after?.length ?? 0) +
          (hit?.contextOmitted ?? 0)
      ).toBe(100);
      expect(hit?.before?.at(-1)).toBe(dense(49));
      expect(hit?.after?.[0]).toBe(dense(50));
      expect(
        compactGrepMatches(result.matches ?? [])['a.py'][0][2]
      ).toMatchObject({ contextOmitted: hit?.contextOmitted });
    } finally {
      rmSync(loneDir, { recursive: true, force: true });
    }
  });

  it('bounds a regex matching an entire long line without context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grep-long-line-'));
    try {
      const line = Array.from({ length: 7000 }, (_, i) => `w${i}x`).join(' ');
      writeFileSync(join(dir, 'one.txt'), line);
      const result = await tool.grep('.+', { path: dir, regex: true });
      expect(result.metadata.truncated).toBe(true);
      expect(result.matches).toHaveLength(1);
      expect(result.matches?.[0].line).toMatch(/characters omitted\]$/);
      const { matches, ...envelope } = result;
      expect(
        tokenCounter.count(
          JSON.stringify({
            ...envelope,
            hits: compactGrepMatches(matches ?? []),
          })
        ).tokens
      ).toBeLessThanOrEqual(8_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns complete aggregates when the hit page would be shortened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grep-long-aggregate-'));
    try {
      const line = Array.from({ length: 7000 }, (_, i) => `w${i}x`).join(' ');
      writeFileSync(join(dir, 'one.txt'), line);
      const opts = { path: dir, regex: true, limit: 1 };
      const counts = await tool.grep('.+', { ...opts, count: true });
      expect(counts.counts).toEqual({ 'one.txt': 1 });
      expect(counts.metadata.truncated).toBe(false);

      writeFileSync(join(dir, 'one.txt'), line + '\nanother match');
      const files = await tool.grep('.+', { ...opts, filesWithMatches: true });
      expect(files.files).toEqual(['one.txt']);
      expect(files.metadata.totalMatches).toBe(2);
      expect(files.metadata.truncated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accounts for the echoed pattern even when the matching line fits by itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grep-pattern-envelope-'));
    try {
      const pattern = Array.from({ length: 1800 }, (_, i) => `k${i}!`).join(
        ' '
      );
      writeFileSync(join(dir, 'one.txt'), pattern);
      const hits = { 'one.txt': [[1, pattern]] };
      expect(tokenCounter.count(JSON.stringify({ hits })).tokens).toBeLessThan(
        8_000
      );
      expect(
        tokenCounter.count(JSON.stringify({ pattern, hits })).tokens
      ).toBeGreaterThan(8_000);
      const result = await tool.grep(pattern, { path: dir });
      expect(result.matches).toHaveLength(1);
      const { matches, ...envelope } = result;
      expect(
        tokenCounter.count(
          JSON.stringify({
            ...envelope,
            hits: compactGrepMatches(matches ?? []),
          })
        ).tokens
      ).toBeLessThanOrEqual(8_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds no summary when every hit is already on the page', async () => {
    const result = await search('settings\\.NAME_7\\b');
    expect(result.metadata.truncated).toBe(false);
    expect(result.distinct).toBeUndefined();
  });

  it('adds no summary for a literal search, where every match is the pattern', async () => {
    const result = await search('padding to look', { regex: false });
    expect(result.distinct).toBeUndefined();
  });
});

describe('smart_grep wire shape', () => {
  it('groups hits by file as [line, text] pairs, keeping every hit', async () => {
    const result = await search('settings\\.[A-Z][A-Z0-9_]+');
    const matches = result.matches ?? [];
    const hits = compactGrepMatches(matches);

    const sent = Object.values(hits).flat();
    expect(sent).toHaveLength(matches.length);
    for (const [file, list] of Object.entries(hits)) {
      for (const [lineNumber, text] of list) {
        const original = matches.find(
          (m) => m.file === file && m.lineNumber === lineNumber
        );
        expect(original?.line).toBe(text);
      }
    }
  });

  it('fits more hits under the response budget than the record form did', async () => {
    const result = await search('settings\\.[A-Z][A-Z0-9_]+');
    const page = result.matches ?? [];
    const compact = tokenCounter.count(
      JSON.stringify({ hits: compactGrepMatches(page) })
    ).tokens;
    const records = tokenCounter.count(
      JSON.stringify({ matches: page })
    ).tokens;

    // Within budget as sent, and a page the record form could never have
    // carried: sized as records, the same hits are over the budget.
    expect(compact).toBeLessThanOrEqual(8_000);
    expect(records).toBeGreaterThan(8_000);
  });

  it('keeps the hits of a file whose name is an object-prototype key', () => {
    const hits = compactGrepMatches([
      { file: '__proto__', lineNumber: 1, line: 'a' },
      { file: 'constructor', lineNumber: 2, line: 'b' },
    ]);
    // Computed key: a literal `__proto__:` would set the prototype here too.
    const sent = JSON.parse(JSON.stringify(hits));
    expect(Object.keys(sent)).toEqual(['__proto__', 'constructor']);
    expect(sent['__proto__']).toEqual([[1, 'a']]);
    expect(sent.constructor).toEqual([[2, 'b']]);
  });

  it('shares context only inside the returned page and keeps all requested lines', async () => {
    const previous = process.env.TOKEN_OPTIMIZER_SHARE_GREP_CONTEXT;
    process.env.TOKEN_OPTIMIZER_SHARE_GREP_CONTEXT = '1';
    const result = await search('settings', {
      includeContext: true,
      contextBefore: 2,
      contextAfter: 2,
      includeColumn: true,
      offset: 3,
      limit: 20,
    }).finally(() => {
      if (previous === undefined)
        delete process.env.TOKEN_OPTIMIZER_SHARE_GREP_CONTEXT;
      else process.env.TOKEN_OPTIMIZER_SHARE_GREP_CONTEXT = previous;
    });
    const { matches = [], ...envelope } = result;
    expect(matches).toHaveLength(20);
    expect(result.metadata.contextNote).toMatch(/shared/);
    const hits = compactGrepMatches(matches, true);
    const page = hits[matches[0].file];
    const visible = new Map<number, string>();
    for (const [line, text, extra] of page) {
      const before = extra?.before ?? [];
      before.forEach((v, i) => visible.set(line - before.length + i, v));
      visible.set(line, text);
      extra?.after?.forEach((v, i) => visible.set(line + 1 + i, v));
    }
    expect(visible.size).toBe(24);
    for (const [i, match] of matches.entries()) {
      expect(match.before).toHaveLength(2);
      expect(match.after).toHaveLength(2);
      expect(page[i][2]?.columns).toEqual(match.columns ?? [match.column]);
      const expected = [...match.before!, match.line, ...match.after!];
      expected.forEach((value, j) =>
        expect(visible.get(match.lineNumber - 2 + j)).toBe(value)
      );
    }

    // Rendering one hit at a time reproduces the old repeated context.
    const repeated = {
      [matches[0].file]: matches.map((m) => compactGrepMatches([m])[m.file][0]),
    };
    const original = tokenCounter.count(
      JSON.stringify({
        ...envelope,
        metadata: { ...envelope.metadata, contextNote: undefined },
        hits: repeated,
      })
    ).tokens;
    const sent = tokenCounter.count(
      JSON.stringify({ ...envelope, hits })
    ).tokens;
    expect(sent).toBeLessThan(original / 2);
    expect(result.metadata.tokenCount).toBe(
      tokenCounter.count(JSON.stringify({ hits })).tokens
    );
  });

  it('keeps context when a nearby hit has different displayed text or belongs to another file', () => {
    const hits = compactGrepMatches(
      [
        {
          file: 'a.ts',
          lineNumber: 1,
          line: 'prefix...',
          after: ['first 2000 chars'],
        },
        {
          file: 'a.ts',
          lineNumber: 2,
          line: '...match...',
          before: ['prefix in full'],
          after: ['x'],
        },
        { file: 'b.ts', lineNumber: 3, line: 'x', before: ['...match...'] },
      ],
      true
    );
    expect(hits['a.ts'][0][2]?.after).toEqual(['first 2000 chars']);
    expect(hits['a.ts'][1][2]).toEqual({
      before: ['prefix in full'],
      after: ['x'],
    });
    expect(hits['b.ts'][0][2]?.before).toEqual(['...match...']);
  });

  it('leaves a short context overlap intact when the note would cost more', () => {
    const hits = compactGrepMatches(
      [
        { file: 'a.ts', lineNumber: 1, line: 'a', after: ['b'] },
        { file: 'a.ts', lineNumber: 2, line: 'b', before: ['a'] },
      ],
      true
    );
    expect(hits['a.ts']).toEqual([
      [1, 'a', { after: ['b'] }],
      [2, 'b', { before: ['a'] }],
    ]);
  });

  it('leaves a shared gap anchored to the previous hit', () => {
    const shared = 'a long shared line of context '.repeat(5);
    const hits = compactGrepMatches(
      [
        { file: 'a.ts', lineNumber: 2, line: 'hit A', after: ['left', shared] },
        {
          file: 'a.ts',
          lineNumber: 6,
          line: 'hit B',
          before: [shared, 'right'],
        },
      ],
      true
    );
    expect(hits['a.ts']).toEqual([
      [2, 'hit A', { after: ['left', shared] }],
      [6, 'hit B', { before: ['right'] }],
    ]);
  });

  it('keeps requested columns and context', () => {
    const hits = compactGrepMatches([
      {
        file: 'a.py',
        lineNumber: 3,
        line: 'x = 1',
        column: 0,
        before: ['# b'],
        after: [],
      },
    ]);
    expect(hits).toEqual({
      'a.py': [[3, 'x = 1', { columns: [0], before: ['# b'] }]],
    });
  });
});
