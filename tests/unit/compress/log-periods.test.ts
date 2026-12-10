import { describe, expect, it } from '@jest/globals';
import { compressLogPeriods } from '../../../packages/core/src/compress/log-periods.js';
// Independent reconstruction uses only the emitted text, never original input.
// The shared decoder rather than a local copy: it knows this marker already, and
// unlike a private expander it REFUSES an unrecognised one instead of passing it
// through as a line of text.
import { rehydrate } from '../../../packages/core/src/compress/rehydrate.js';

const protectedLine = (line: string) => /ERROR|AssertionError/.test(line);

describe('exact periodic logs', () => {
  it.each([1, 2, 4, 5, 7, 8])(
    'restores period %i around rare events exactly',
    (period) => {
      const block = Array.from(
        { length: period },
        (_, i) => `2026-01-01T00:00:00Z INFO worker=${i} healthy  \r`
      );
      const rare =
        '2026-01-01T00:00:00Z ERROR correlation=unique failure=checksum\r';
      const input = [
        ...Array.from({ length: 13 }, () => block).flat(),
        rare,
        ...Array.from({ length: 11 }, () => block).flat(),
        '',
      ].join('\n');
      const result = compressLogPeriods(input, protectedLine)!;
      expect(result.lossless).toBe(true);
      expect(result.text.length).toBeLessThan(input.length / 2);
      expect(result.text).toContain(rare);
      expect(rehydrate(result.text, result.stamp)).toBe(input);
    }
  );

  it('leaves nonperiodic input alone', () => {
    expect(
      compressLogPeriods('INFO a\nINFO b\nINFO c\nINFO d', protectedLine)
    ).toBeNull();
  });

  it('folds around a marker-shaped line the log itself contained', () => {
    // THIS USED TO DECLINE THE WHOLE BLOCK, and the line that made it decline
    // is one anybody whose log we are asked to compress can write. Measured at
    // 20.0 points of reduction in `bench/compression/adversarial.mjs` -- a
    // denial the author of the content, not the operator, got to choose.
    //
    // The ambiguity the guard was written for is real but is about OUR markers:
    // folding a block this pass already folded. That case carries the pass's
    // stamp, and the guard now asks for it, so a planted copy is just a line.
    const planted =
      '[... previous 1 log lines repeat 9 more times, verbatim and in order]';
    const input = 'INFO long healthy heartbeat\n'.repeat(20) + planted;
    const result = compressLogPeriods(input, protectedLine);
    expect(result).not.toBeNull();
    if (result === null) return;

    // AND IT COMES BACK, which is the claim `toBeNull()` could never make:
    // the fold is honoured because it carries the stamp, the planted line is
    // returned as the bytes it arrived as, and the two do not collide.
    expect(result.lossless).toBe(true);
    expect(result.text).toContain(planted);
    expect(rehydrate(result.text, result.stamp)).toBe(input);
  });

  it('never folds repeated load-bearing lines or invents changing timestamps', () => {
    expect(
      compressLogPeriods('ERROR failed\n'.repeat(30), protectedLine)
    ).toBeNull();
    const input = Array.from(
      { length: 30 },
      (_, i) =>
        `2026-01-01T00:00:${String(i).padStart(2, '0')}Z INFO same event`
    ).join('\n');
    expect(compressLogPeriods(input, protectedLine)).toBeNull();
  });
});
