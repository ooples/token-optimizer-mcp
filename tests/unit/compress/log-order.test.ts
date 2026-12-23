import { describe, it, expect } from '@jest/globals';
import { resolveTuning } from '../../../packages/core/src/compress/options.js';
import { compressLog } from '../../../packages/core/src/compress/log.js';
import { expandLog } from '../../../packages/core/src/compress/expand-log.js';

describe('lossless log order and whitespace', () => {
  it('checks every UTC tick across midnight and rejects a damaged cadence', () => {
    const lines = Array.from(
      { length: 140 },
      (_, i) =>
        new Date(Date.UTC(2026, 11, 31, 23, 58, 2 * i))
          .toISOString()
          .replace('.000Z', 'Z') +
        ' INFO scheduler heartbeat acknowledged by peer'
    );
    const input = lines.join('\n');
    const tuning = resolveTuning({ compactLogTimestamps: true });
    const out = compressLog(input, { tuning });
    expect(out.text).toContain('repeat 139×2s=278s');
    expect(compressLog(input).text).not.toContain('[... repeat ');
    expect(expandLog(out.text, out.stamp)).toBe(input);
    for (const change of [0, 1, 3, 1.5]) {
      expect(() =>
        expandLog(out.text.replace('×2s', '×' + change + 's'), out.stamp)
      ).toThrow();
    }
    lines[110] = lines[109];
    const missed = compressLog(lines.join('\n'), { tuning });
    expect(missed.text).not.toContain('[... repeat ');
    expect(expandLog(missed.text, missed.stamp)).toBe(lines.join('\n'));
  });

  it('shares timestamp edges without inferring the order or cadence of polls', () => {
    const lines = Array.from({ length: 180 }, (_, i) => {
      const seconds = (i * 47) % 120;
      const stamp = new Date(
        Date.UTC(2026, 11, 23, 12, 15, seconds)
      ).toISOString();
      return `[${stamp}]  INFO health check passed`;
    });
    const input = lines.join('\r\n') + '\r\n';
    const out = compressLog(input, {
      tuning: resolveTuning({ compactLogTimestamps: true }),
    });
    expect(compressLog(input).text).not.toContain('"middles"');
    expect(out.lossless).toBe(true);
    expect(out.text.length).toBeLessThan(input.length / 4);
    expect(out.text).toContain('"lead":"[2026-12-23T12:1"');
    expect(out.text).toContain('"tail":".000Z]  "');
    expect(expandLog(out.text, out.stamp)).toBe(input);
    const damaged = out.text.replace(/"middles":\["[^"]*",/, '"middles":[');
    expect(() => expandLog(damaged, out.stamp)).toThrow();
  });

  it('does not overlap shared edges on the shortest timestamp', () => {
    const body = 'INFO queued and waiting for a free slot in the worker pool';
    const input = [
      body,
      '2026-12-23T12:00:00.0Z ' + body,
      ...Array.from(
        { length: 60 },
        (_, i) => `2026-12-23T12:00:00.0${i}Z ${body}`
      ),
    ].join('\n');
    const out = compressLog(input, {
      tuning: resolveTuning({ compactLogTimestamps: true }),
    });
    expect(out.text).toContain('"middles":["","0","1"');
    expect(expandLog(out.text, out.stamp)).toBe(input);
  });

  it('still expands the original full timestamp list', () => {
    const input = ['10:01:00 ', '10:01:01 ', '10:01:02 ']
      .map((prefix) => prefix + 'INFO ' + 'ready '.repeat(40))
      .join('\n');
    const out = compressLog(input);
    const list = '"copies":["10:01:01 ","10:01:02 "]';
    expect(out.text).toContain(list);
    for (const malformed of ['"copies":"ab"', '"copies":[1,2]']) {
      expect(() =>
        expandLog(out.text.replace(list, malformed), out.stamp)
      ).toThrow();
    }
    expect(expandLog(out.text, out.stamp)).toBe(input);
  });

  it('does not wrap input that already resembles its template encoding', () => {
    const input =
      'INFO ready with a long repeated status\n'.repeat(20) +
      'INFO #  [4 occurrences, positions=[1,2,3,4]; # = 1 | 2 | 3 | 4]';
    expect(compressLog(input).text).toBe(input);
  });

  it('round-trips mixed runs, scattered copies and templates across generated sequences', () => {
    let seed = 74931;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let trial = 0; trial < 50; trial++) {
      const lines = Array.from({ length: 80 }, () => {
        const n = random();
        const prefix = ['', '12:00:00 ', '[12:00:01]  ', '  12:00:02 '][n % 4];
        const body =
          n % 5 === 0
            ? `ERROR operation ${n % 11} failed after retry ${n % 7} with a detailed explanation`
            : `INFO service ${n % 3} ready with a sufficiently detailed status`;
        return prefix + body + ['', '  ', '\r'][n % 3];
      });
      const input = lines.join('\n');
      const out = compressLog(input);
      expect(out.lossless).toBe(true);
      expect(expandLog(out.text, out.stamp)).toBe(input);
    }
  });
  it('restores scattered copies around events with identical timestamps', () => {
    const repeated =
      '12:00:00 INFO ready for requests with a healthy connection pool  ';
    const input = [
      repeated,
      '12:00:00 ERROR first',
      repeated,
      '12:00:00 ERROR second',
      repeated,
      '12:00:00 WARN unique',
      repeated,
      '',
    ].join('\n');
    const out = compressLog(input);
    expect(out.text).toContain('copiesAtLines');
    expect(out.lossless).toBe(true);
    expect(expandLog(out.text, out.stamp)).toBe(input);
  });

  it('restores interleaved templates in order and retains literal hashes', () => {
    const lines = Array.from({ length: 8 }, (_, i) => [
      `12:00:00 ERROR request ${i} failed with a sufficiently detailed message`,
      `12:00:00 ERROR unrelated reason ${i + 100} has another sufficiently detailed message`,
    ]).flat();
    lines.splice(
      5,
      0,
      '12:00:00 ERROR issue #123 must not acquire placeholder semantics'
    );
    const input = lines.join('\n');
    const out = compressLog(input);
    expect(out.text).toContain('gaps=');
    expect(out.text).toContain('issue #123');
    expect(expandLog(out.text, out.stamp)).toBe(input);
  });

  it('retains mixed timestamp presence and exact prefix/body whitespace', () => {
    const body = 'INFO ready with a detailed status about the connection pool';
    const input = [
      `  [12:00:00]  ${body}`,
      body,
      `12:00:01 ${body}`,
      `12:00:02 ${body}  `,
      `12:00:03 ${body}\r`,
    ].join('\n');
    const out = compressLog(input);
    expect(out.lossless).toBe(true);
    expect(expandLog(out.text, out.stamp)).toBe(input);
  });
});
