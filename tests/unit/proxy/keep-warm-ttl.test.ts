/**
 * `ttlOf` reads the cache lifetime a request asks for without a backtracking
 * regex. It must agree with the regex it replaced on every input, and stay
 * fast on the input that made the regex quadratic.
 */
import * as fc from 'fast-check';
import { ttlOf } from '../../../src/proxy/keep-warm.js';

const HOUR = 60 * 60 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000;

const reference = (text: string): number =>
  /"cache_control":\{[^}]*"ttl":"1h"/.test(text) ? HOUR : FIVE_MINUTES;

const pieces = fc.constantFrom(
  '"cache_control":{',
  '"type":"ephemeral"',
  '"ttl":"1h"',
  '"ttl":"5m"',
  '}',
  '{',
  ',',
  'x',
  '"cache_control":'
);

describe('ttlOf', () => {
  it('agrees with the original regex', () => {
    fc.assert(
      fc.property(fc.array(pieces, { maxLength: 30 }), (parts) => {
        const text = parts.join('');
        expect(ttlOf(Buffer.from(text))).toBe(reference(text));
      }),
      { numRuns: 2000 }
    );
  });

  it('reads the lifetime from real markers', () => {
    const body = (ttl: string): Buffer =>
      Buffer.from(
        `{"system":[{"type":"text","text":"a","cache_control":{"type":"ephemeral","ttl":"${ttl}"}}]}`
      );
    expect(ttlOf(body('1h'))).toBe(HOUR);
    expect(ttlOf(body('5m'))).toBe(FIVE_MINUTES);
    expect(
      ttlOf(Buffer.from('{"cache_control":{"type":"ephemeral"},"ttl":"1h"}'))
    ).toBe(FIVE_MINUTES);
  });

  it('stays linear on many unclosed markers', () => {
    const text = '"cache_control":{'.repeat(200_000);
    const started = Date.now();
    expect(ttlOf(Buffer.from(text))).toBe(FIVE_MINUTES);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
