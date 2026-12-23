import { describe, it, expect } from '@jest/globals';
import {
  compressJsonArray,
  positionList,
} from '../../../packages/core/src/compress/json-fragments.js';
import { compressBlock } from '../../../packages/core/src/compress/router.js';
import {
  expandJsonRecordsByPosition,
  rehydrate,
} from '../../../packages/core/src/compress/rehydrate.js';

/**
 * THREE EXACT REWRITES OF THE BY-POSITION ENCODING, EACH CHECKED ON FACTS.
 *
 * A mixed-shape array -- a log where the error records carry an `exception`
 * object the others lack, a table whose rows come from several tables -- is
 * encoded as one template per shape plus the positions each shape fills. Three
 * things in that encoding were spelled out on every row although the text
 * already determined them:
 *
 *  - an `id` that counts ALL records is not a run within one shape (0,1,2,4,..)
 *    but it is an exact function of the record's position;
 *  - a shape that fills most of a run listed every position, `0,1,2,...,345`;
 *  - a string column kept its quotes in every cell and every dictionary member,
 *    where the row writer then escaped each of them.
 *
 * These matter when there is no read-back: nothing leaves the request, so the
 * only way to send fewer tokens is to state the same content more exactly.
 * Each test below asserts the output still decodes to the input byte for byte
 * AND that the facts a reader needs are legible in the compressed text itself.
 */

/** A log array where errors interrupt the INFO shape and every id counts all. */
function mixedLog(n: number): { text: string; errors: string[] } {
  const errors: string[] = [];
  const rows = Array.from({ length: n }, (_, i) => {
    const base = {
      id: 500 + i,
      timestamp: `2025-01-06T00:${String(i % 60).padStart(2, '0')}:00Z`,
      level: ['INFO', 'DEBUG', 'WARNING'][i % 3],
      message: `Health check passed for ${['api', 'cache', 'queue', 'db'][i % 4]}`,
      trace_id: `trace_${((i * 2654435761) >>> 0).toString(16).padStart(8, '0')}`,
    };
    if (i % 17 === 5) {
      // Irregular on purpose: no rule can generate these, so they have to be
      // carried as text, and the test can ask whether they still are.
      const message = [
        `Connection failed to users: timeout after ${(i * 7919) % 5000}ms`,
        `CRITICAL: Database connection pool exhausted on shard ${(i * 31) % 7}`,
        `Failed to process request ${(i * 104729) % 99991}: Not found`,
      ][i % 3];
      errors.push(message);
      return {
        ...base,
        level: 'ERROR',
        message,
        exception: { type: 'TimeoutError', retry: i % 2 === 0 },
      };
    }
    return base;
  });
  return { text: JSON.stringify(rows), errors };
}

describe('by-position runs, ranges and bare string columns', () => {
  it('rebuilds a mixed-shape log exactly and keeps every error legible', () => {
    const { text, errors } = mixedLog(240);
    const out = compressJsonArray(text);
    expect(out.lossless).toBe(true);
    expect(out.text).toContain('by position');
    expect(expandJsonRecordsByPosition(out.text, out.stamp ?? null)).toBe(text);

    // FACTS, NOT ONLY SIZE: each error message is readable in the request as
    // written -- in a row or a dictionary -- without decoding anything.
    for (const message of errors) expect(out.text).toContain(message);
    expect(out.text).toContain('TimeoutError');
  });

  it('states an id that counts every record as a position rule', () => {
    const { text } = mixedLog(240);
    const out = compressJsonArray(text);
    // `500+1p`: the id is 500 plus the record's position, for both shapes.
    expect(out.text).toMatch(/\d+=500\+1p/);
    // The ids are gone from the rows; the decoder regenerates every one.
    const decoded = JSON.parse(
      expandJsonRecordsByPosition(out.text, out.stamp ?? null)
    ) as { id: number }[];
    expect(decoded.map((r) => r.id)).toEqual(
      Array.from({ length: 240 }, (_, i) => 500 + i)
    );
  });

  it('writes contiguous positions as ranges', () => {
    const { text } = mixedLog(240);
    const out = compressJsonArray(text);
    const header = out.text.split('\n').find((l) => l.startsWith('[rows at '));
    expect(header).toBeDefined();
    expect(header).toMatch(/^\[rows at \d+-\d+,/);
    expect(positionList([0, 1, 2, 4, 6, 7, 8, 9])).toBe('0-2,4,6-9');
    expect(positionList([3, 5])).toBe('3,5');
  });

  it('keeps a string column without its quotes, and still exact', () => {
    const { text } = mixedLog(240);
    const out = compressJsonArray(text);
    // The level dictionary names its members bare; the quotes are template text.
    expect(out.text).toMatch(/dict [^\n]*"INFO"/);
    expect(out.text).not.toContain('\\"INFO\\"');
    expect(expandJsonRecordsByPosition(out.text, out.stamp ?? null)).toBe(text);
  });

  it('does not strip a quote that is escaped content', () => {
    // Every value ends in an escaped quote: the final `"` is not the column's.
    const rows = Array.from({ length: 30 }, (_, i) => ({
      k: i,
      say: `he said \\"x${i % 4}\\"`,
      other: i % 5 === 0 ? { nested: true } : undefined,
    }));
    const text = JSON.stringify(rows);
    const out = compressJsonArray(text);
    expect(out.lossless).toBe(true);
    expect(expandJsonRecordsByPosition(out.text, out.stamp ?? null)).toBe(text);
  });

  it('round-trips through the router inside a conversation', () => {
    const { text, errors } = mixedLog(300);
    const conversation = JSON.stringify([
      { role: 'user', content: 'Which requests timed out?' },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: text }],
      },
    ]);
    const out = compressBlock(conversation, {
      query: 'Which requests timed out?',
    });
    expect(out.lossless).toBe(true);
    expect(out.elisions.every((e) => e.recoverAt === null)).toBe(true);
    expect(out.text.length).toBeLessThan(conversation.length * 0.6);
    const outer = JSON.parse(rehydrate(out.text, out.stamp ?? null)) as {
      content: unknown;
    }[];
    const block = (outer[1].content as { content: string }[])[0];
    expect(rehydrate(block.content, out.stamp ?? null)).toBe(text);
    // The timed-out requests are answerable from the compressed request alone:
    // each message appears as written, or as the JSON string encoding of it
    // (inside a tool result that is itself a string), which escapes both
    // backslashes and quotes.
    for (const message of errors)
      expect(
        out.text.includes(message) ||
          out.text.includes(JSON.stringify(message).slice(1, -1))
      ).toBe(true);
  });

  it('refuses a reversed range rather than guessing', () => {
    const { text } = mixedLog(240);
    const out = compressJsonArray(text);
    const damaged = out.text.replace(
      /^\[rows at (\d+)-(\d+),/m,
      (_m, a, b) => `[rows at ${b}-${a},`
    );
    expect(damaged).not.toBe(out.text);
    expect(() =>
      expandJsonRecordsByPosition(damaged, out.stamp ?? null)
    ).toThrow();
  });

  it('refuses a malformed position rule rather than reading it', () => {
    // A changed but VALID constant is a different rule, not a malformed one;
    // the exact round-trip tests above are what pin the arithmetic.
    const { text } = mixedLog(240);
    const out = compressJsonArray(text);
    const damaged = out.text.replace(/(\d+)=500\+1p/, '$1=500+p');
    expect(damaged).not.toBe(out.text);
    expect(() =>
      expandJsonRecordsByPosition(damaged, out.stamp ?? null)
    ).toThrow(/unreadable/);
  });

  // Both of these exhausted the heap before they were refused: the first never
  // advanced past 2^53, the second allocated a billion positions before the
  // short body was noticed. Each must now be refused before it allocates.
  it('refuses a position past the safe-integer range', () => {
    const { text } = mixedLog(240);
    const out = compressJsonArray(text);
    const damaged = out.text.replace(
      /^(\[rows at )[^;\]]+/m,
      '$19007199254740992'
    );
    expect(damaged).not.toBe(out.text);
    expect(() =>
      expandJsonRecordsByPosition(damaged, out.stamp ?? null)
    ).toThrow(/position/);
  });

  it('refuses a range wider than the rows that follow it', () => {
    const { text } = mixedLog(240);
    const out = compressJsonArray(text);
    const damaged = out.text.replace(/^(\[rows at )[^;\]]+/m, '$10-1000000000');
    expect(damaged).not.toBe(out.text);
    expect(() =>
      expandJsonRecordsByPosition(damaged, out.stamp ?? null)
    ).toThrow(/more positions than rows/);
  });

  it('keeps a numeric string column literal when its run is not exact in doubles', () => {
    // Adjacent differences are equal, but first + step * 3 rounds: the decoder
    // would write 6000000000000004 for 6000000000000003.
    const ids = [
      '-9000000000000000',
      '-3999999999999999',
      '1000000000000002',
      '6000000000000003',
    ];
    const padding = 'p'.repeat(1000);
    const text = JSON.stringify([
      ...ids.map((id) => ({ id, padding })),
      { tail: true },
    ]);
    const out = compressJsonArray(text, undefined, 4);
    expect(out.text).not.toMatch(/5000000000000001/);
    if (out.text !== text)
      expect(rehydrate(out.text, out.stamp ?? null)).toBe(text);
  });
});
