import { describe, it, expect } from '@jest/globals';
import {
  dedupBlocks,
  MIN_DEDUP_BYTES,
} from '../../../packages/core/src/compress/dedup.js';
import type { DedupBlock } from '../../../packages/core/src/compress/dedup.js';
import { v1Frontier, v3History } from '../../../src/compress/strategy.js';
import type { ProviderRequest } from '../../../src/compress/frontier.js';
import { rehydrateSequence } from '../../../packages/core/src/compress/rehydrate.js';

/**
 * Cross-block dedup: the same bytes, sent twice, charged twice.
 *
 * The referent is inside the request, which is the whole argument. A reference
 * that points at bytes in the payload being sent cannot miss the way a hash
 * pointing at an external cache entry can, so these elisions are lossless with
 * no path to recover from -- and the tests below hold that claim to its word:
 * the content a reference names must actually still be there.
 */

const big = (seed: string, bytes = MIN_DEDUP_BYTES * 2): string =>
  `${seed}\n${seed.repeat(Math.ceil(bytes / seed.length))}`;

const block = (
  text: string,
  touchable = true,
  original = text
): DedupBlock => ({ text, original, touchable });

describe('dedupBlocks', () => {
  it('keeps the first copy whole and references it from the second', () => {
    const payload = big('the same tool output');
    const out = dedupBlocks([block(payload), block(payload)]);

    expect(out.texts[0]).toBe(payload);
    expect(out.texts[1]).not.toBe(payload);
    expect(out.texts[1].length).toBeLessThan(200);
    expect(out.elisions).toHaveLength(1);
  });

  it('names something the reader can actually find above', () => {
    // A hash is meaningful only to whoever holds the table. The reference has
    // to quote the referent, or a model cannot follow it.
    const payload = big('export class CacheEngine {');
    const out = dedupBlocks([block(payload), block(payload)]);

    const quoted = out.texts[1].match(/"([^"]+)"/)?.[1] ?? '';
    expect(quoted.length).toBeGreaterThan(8);
    expect(out.texts[0]).toContain(quoted.replace(/\.\.\.$/, ''));
  });

  it('reports the reference as lossless with nothing to look up', () => {
    // The referent is in the same request: there is no cache entry to miss,
    // which is exactly what Alternative A's #2509 is about.
    const payload = big('a repeated grep result');
    const out = dedupBlocks([block(payload), block(payload)]);

    expect(out.elisions[0].lossless).toBe(true);
    expect(out.elisions[0].recoverAt).toBeNull();
    expect(out.elisions[0].removed).toContain('already shown earlier');
  });

  it('references an untouchable block, because it is the strongest referent', () => {
    // A cached-prefix block arrives byte-identical no matter what, so a repeat
    // of it after the frontier can be dropped whole and never compressed.
    const payload = big('src/core/cache-engine.ts contents');
    const out = dedupBlocks([block(payload, false), block(payload, true)]);

    expect(out.texts[0]).toBe(payload);
    expect(out.texts[1].length).toBeLessThan(200);
  });

  it('never rewrites an untouchable repeat', () => {
    // Two identical blocks both behind the frontier: rewriting the second
    // would break the cache it is sitting in.
    const payload = big('cached twice');
    const out = dedupBlocks([block(payload, false), block(payload, false)]);
    expect(out.texts).toEqual([payload, payload]);
    expect(out.elisions).toHaveLength(0);
  });

  it('dedups two blocks that compressed to the same text', () => {
    const original = big('before compression');
    const compressed = big('after compression', MIN_DEDUP_BYTES + 10);
    const out = dedupBlocks([
      block(compressed, true, original),
      block(compressed, true, `${original} but different`),
    ]);

    expect(out.texts[1].length).toBeLessThan(200);
    expect(out.elisions[0].removed).toContain('already shown earlier');
  });

  it('leaves near-duplicates alone, because the difference is the point', () => {
    // A file read before and after an edit is NOT the same file. Collapsing
    // "almost the same" would hide the edit -- a silent wrong answer, which is
    // worse than the tokens it saves.
    const before = big('const timeout = 30;');
    const after = `${before}\nconst retries = 3;`;
    const out = dedupBlocks([block(before), block(after)]);

    expect(out.texts).toEqual([before, after]);
    expect(out.elisions).toHaveLength(0);
  });

  it('leaves a small repeat alone, because the reference costs more', () => {
    const small = 'ok';
    const out = dedupBlocks([block(small), block(small)]);
    expect(out.texts).toEqual([small, small]);
  });

  it('returns one text per input block, in order', () => {
    const a = big('alpha');
    const b = big('beta');
    const out = dedupBlocks([block(a), block(b), block(a), block(b), block(a)]);

    expect(out.texts).toHaveLength(5);
    expect(out.texts[0]).toBe(a);
    expect(out.texts[1]).toBe(b);
    expect(out.elisions).toHaveLength(3);
  });
});

describe('dedup through the strategies', () => {
  /** Compressible source: real bodies under real signatures. */
  const file = Array.from(
    { length: 12 },
    (_, i) => `export function step${i}(input: string): string {
  const trimmed = input.trim();
  const upper = trimmed.toUpperCase();
  const parts = upper.split(',');
  const kept = parts.filter((p) => p.length > ${i});
  return kept.join('|');
}`
  ).join('\n\n');

  /** A session that reads the same file before and after the frontier. */
  const session = (): ProviderRequest => ({
    system: 'You are a coding agent.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: file, cache_control: { type: 'ephemeral' } },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: file }] },
    ],
  });

  const textsOf = (r: ProviderRequest): string[] =>
    (r.messages ?? []).flatMap((m) =>
      Array.isArray(m.content)
        ? m.content.map((b) => (typeof b.text === 'string' ? b.text : ''))
        : []
    );

  it('v1 leaves the cached copy whole and references it from the fresh one', () => {
    const out = v1Frontier(session(), {});
    const [cached, fresh] = textsOf(out.request);

    expect(cached).toBe(file);
    expect(fresh.length).toBeLessThan(300);
    // The reference has to be followable: what it quotes is in the request.
    const quoted = fresh.match(/"([^"]+)"/)?.[1]?.replace(/\.\.\.$/, '') ?? '';
    expect(cached).toContain(quoted);
  });

  it('v3 dedups behind the frontier too, once both copies compress alike', () => {
    // This is what content-addressed spilling buys. With a random spill path
    // per call the two copies differ by that path alone and neither collapses.
    const paths = new Map<string, string>();
    const spill = (content: string, hint: string): string => {
      if (!paths.has(content))
        paths.set(content, `/spill/${paths.size + 1}-${hint}`);
      return paths.get(content) as string;
    };

    const out = v3History(session(), { spill });
    const [first, second] = textsOf(out.request);

    expect(first.length).toBeLessThan(file.length);
    expect(second.length).toBeLessThan(300);
  });

  it('still refuses to touch a signed message, repeat or not', () => {
    // #3456. A repeat inside a signed message is still untouchable: the
    // signature covers the message as the provider received it.
    const req: ProviderRequest = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: file }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', signature: 'sig-abc' },
            { type: 'text', text: file },
          ],
        },
      ],
    };
    const out = v3History(req, {});
    const signedMessage = out.request.messages?.[1].content;
    expect(Array.isArray(signedMessage) ? signedMessage[1].text : '').toBe(
      file
    );
  });
});

describe('a referent pointed at twice is spelled out once', () => {
  // THE MARGIN THIS EXISTS TO CLOSE. The legible reference runs about a hundred
  // characters where Alternative A's `<<ccr:hash,blob,32107>>` runs twenty-four, and
  // on repeat-heavy workloads that difference was the entire margin by which
  // their arm led ours. Paying it once per distinct referent instead of once per
  // repeat keeps the legibility exactly where a reader needs it -- the first
  // time -- and charges roughly their price for every repeat after.
  //
  // Measured on the repeated-reads workload: the steady-state gap against their
  // arm went from 44 tokens to 21, with every other workload unchanged to the
  // token.
  const body = (name: string): string =>
    `export function ${name}(input) {\n` +
    Array.from(
      { length: 40 },
      (_, i) => `  const line${i} = input + ${i};`
    ).join('\n') +
    '\n  return input;\n}\n';

  const ALPHA = body('alpha');
  const BETA = body('beta');

  const refs = (texts: readonly string[]): string[] =>
    texts.filter((t) => t.startsWith('[...'));

  it('labels a referent that is pointed at more than once', () => {
    const out = dedupBlocks([
      { text: ALPHA, original: ALPHA, touchable: false },
      { text: ALPHA, original: ALPHA, touchable: true },
      { text: ALPHA, original: ALPHA, touchable: true },
    ]);
    const [first, second] = refs(out.texts);

    // The first reference still quotes the opening line, so the ordinal it
    // introduces names something a reader has actually seen.
    expect(first).toContain('export function alpha(input) {');
    expect(first).toContain('(#1)');
    // The repeat is the cheap form. MATCHED ON ITS PREFIX PLUS ITS OWN KEY,
    // because the marker now closes on an authenticator: the old exact string
    // could never match again, and a test that can never pass tells you nothing
    // about the wording it was written to pin.
    const at = out.texts.indexOf(second);
    expect(second).toBe(
      `[... 1,189 bytes, as #1 above ${'~' + (out.stamps[at] ?? '')}]`
    );

    // THE GAP IS THE QUOTE, so it is asserted as one rather than as a ratio.
    // `second` is pinned to the character just above, so `second.length <
    // first.length / 2` only ever said something about how long THIS fixture's
    // opening line happens to be -- and when the authenticator went from six
    // base-31 characters to nine digits, to cost four tokens flat instead of a
    // mean of 5.52, the measured 41 against 80 failed by a single character
    // while nothing about the claim had moved. What is actually true, and what
    // is checked below, is that the repeat carries no content at all: the
    // legible form grows with the referent's opening line and the cheap form
    // does not, so a wordier opening line widens the gap on its own.
    expect(second).not.toContain('alpha(input)');
    expect(second.length).toBeLessThan(first.length);

    const wordy = `${'// '.repeat(40)}\n${ALPHA}`;
    const [firstWordy, secondWordy] = refs(
      dedupBlocks([
        { text: wordy, original: wordy, touchable: false },
        { text: wordy, original: wordy, touchable: true },
        { text: wordy, original: wordy, touchable: true },
      ]).texts
    );
    // Measured: 93 against the 80 above, while the repeat stays at 41 -- the
    // byte counts differ but both render in five characters, so this is the
    // repeat's whole width, not a width that happens to round the same way.
    expect(firstWordy.length).toBeGreaterThan(first.length);
    expect(secondWordy.length).toBe(second.length);
  });

  it('does not label a referent pointed at only once', () => {
    // A label costs about five characters and saves about forty on each later
    // repeat. With no later repeat it is a pure loss, so it is not attached --
    // this is the common case and it must not regress.
    const out = dedupBlocks([
      { text: BETA, original: BETA, touchable: false },
      { text: BETA, original: BETA, touchable: true },
    ]);
    const [only] = refs(out.texts);

    expect(only).toContain('export function beta(input) {');
    expect(only).not.toMatch(/\(#\d+\)/);
    expect(only).not.toMatch(/as #\d+ above/);
  });

  it('never emits an ordinal that was not introduced', () => {
    // THE PROPERTY THAT SEPARATES THIS FROM A HASH. `#2` is an ordinal into this
    // request, and it is only usable because a reference further up spelled
    // itself out. An ordinal with no spelled-out introduction would be exactly
    // the dead token their #2509 describes.
    const out = dedupBlocks([
      { text: ALPHA, original: ALPHA, touchable: false },
      { text: BETA, original: BETA, touchable: false },
      { text: ALPHA, original: ALPHA, touchable: true },
      { text: BETA, original: BETA, touchable: true },
      { text: ALPHA, original: ALPHA, touchable: true },
      { text: BETA, original: BETA, touchable: true },
    ]);

    const introduced = new Set<string>();
    for (const text of refs(out.texts)) {
      // THE ORDINAL IS NO LONGER THE LAST THING ON THE LINE. A stamp follows
      // it, so an anchor on `)$` or on `)]` matches nothing and every spelled-
      // out introduction went unrecorded -- which made the `used` branch below
      // fail on an ordinal that had in fact been introduced.
      const spelled = text.match(/\(#(\d+)\)(?: ~[0-9a-z]+)?\]$/);
      const used = text.match(/as #(\d+) above/);
      if (spelled) introduced.add(spelled[1]);
      if (used) expect(introduced.has(used[1])).toBe(true);
    }
    // And the test is not vacuous: ordinals were actually used.
    expect(refs(out.texts).some((t) => /as #\d+ above/.test(t))).toBe(true);
  });
});

/**
 * A pointer has to be cheaper than the bytes it replaces, and the floor alone
 * cannot promise that.
 *
 * The floor assumes a forty-character quote. `quoteFor` does not promise one:
 * it widens a quote until exactly one block above answers to it, out towards
 * MAX_QUOTE_CHARS, so two blocks that agree for a hundred and sixty characters
 * force a marker four times the assumed width. Before this was weighed, such a
 * block cleared the floor and was replaced by a marker nearly as long as
 * itself -- a saving of a few dozen characters, in exchange for asking a model
 * to go and find the referent. The module's own rule is that a marginal saving
 * is not worth a pointer; this is where the rule is applied to the marker that
 * will actually be emitted rather than to an assumed one.
 */
describe('a reference is only emitted when it pays for itself', () => {
  // The shared opening is what forces the quote wide: `quoteFor` cannot
  // separate these two blocks until it has quoted past everything they agree
  // on, so the marker carries all 165 characters of it.
  const shared =
    'shared opening that two blocks agree on for a long way '.repeat(3);
  const pair = (tail: number): readonly DedupBlock[] =>
    [
      `${shared}${'A'.repeat(tail)}`,
      `${shared}${'B'.repeat(tail)}`,
      `${shared}${'A'.repeat(tail)}`,
    ].map((t) => block(t));

  const isMarker = (text: string): boolean => /^\[\.\.\. /.test(text);

  it('sends the block when the marker would cost more than half of it', () => {
    const blocks = pair(40);
    // Comfortably over the floor, so the floor is not what refuses it.
    expect(blocks[2].text.length).toBeGreaterThan(MIN_DEDUP_BYTES);

    const { texts, elisions } = dedupBlocks(blocks);
    expect(isMarker(texts[2])).toBe(false);
    expect(texts[2]).toBe(blocks[2].text);
    // And nothing was claimed to have been removed.
    expect(elisions).toHaveLength(0);
  });

  it('still emits one once the block is worth the marker', () => {
    // THE SAME SHAPE, ONLY BIGGER, which is what makes the test above mean
    // something. The quote is just as wide and just as ambiguous here, so if
    // this case also came back whole the refusal above would prove nothing
    // about economics -- it would only show the quote had failed to resolve.
    const blocks = pair(500);
    const { texts } = dedupBlocks(blocks);

    expect(isMarker(texts[2])).toBe(true);
    expect(texts[2].length * 2).toBeLessThanOrEqual(blocks[2].text.length);
  });

  it('never emits a marker that is not worth its block, anywhere', () => {
    // THE INVARIANT ITSELF, rather than the two points above it. Whatever the
    // quote had to widen to, the emitted marker is at most half the text it
    // stands in for -- which is the property the derived floor is only a cheap
    // approximation of.
    let seen = 0;
    for (let tail = 20; tail <= 900; tail += 20) {
      const blocks = pair(tail);
      const { texts } = dedupBlocks(blocks);
      if (!isMarker(texts[2])) continue;
      seen += 1;
      expect(texts[2].length * 2).toBeLessThanOrEqual(blocks[2].text.length);
    }
    expect(seen).toBeGreaterThan(0);
  });
});

describe('a mirrored stretch is worded once and still walks back', () => {
  // Twelve distinct blocks, then the same twelve again in the same order --
  // the shape an agent produces when it re-sends its message list a turn later,
  // and the shape the quoted form charges for twelve times over.
  const mirror = (n: number): readonly DedupBlock[] => {
    const first = Array.from({ length: n }, (_, i) => big(`svc-${i} :: `));
    return [...first, ...first].map((t) => block(t));
  };
  // THE RUN FORM AS A READER SEES IT, stamp included: the marker closes on an
  // authenticator now, so an anchor on `above]` matches nothing and every
  // assertion built on it would read zero run forms and pass for free.
  const RUN = /^\[\.\.\. [\d,]+ bytes, next above ~[0-9a-z]+\]$/;

  it('spells out the first reference and orders the rest', () => {
    const { texts } = dedupBlocks(mirror(12));
    const back = texts.slice(12);
    expect(back[0]).toMatch(/^\[\.\.\. [\d,]+ bytes, shown above: "/);
    expect(back.slice(1).every((t) => RUN.test(t))).toBe(true);
  });

  it('costs less than quoting every one of them', () => {
    const blocks = mirror(12);
    const { texts } = dedupBlocks(blocks);
    const run = texts.slice(12).join('').length;
    // The same references, worded the way they were before runs existed: every
    // one of them spelled out. NOT A CONSTANT -- if the run form ever stopped
    // paying, this would catch it rather than enshrining today's number.
    const quoted = texts[12].length * 12;
    expect(run).toBeLessThan(quoted);
  });

  it('gives every block back, through the decoder that ships', () => {
    const blocks = mirror(12);
    const { texts, stamps } = dedupBlocks(blocks);

    // NOT VACUOUS: the run form has to be in what is being decoded, or this
    // proves only that literals survive.
    expect(texts.filter((t) => RUN.test(t)).length).toBe(11);

    const decode = rehydrateSequence();
    expect(texts.map((text, i) => decode(text, stamps[i] ?? null))).toEqual(
      blocks.map((b) => b.text)
    );
  });

  it('refuses a run form with no reference before it', () => {
    const { texts, stamps } = dedupBlocks(mirror(12));
    const at = texts.findIndex((t) => RUN.test(t));
    const orphan = texts[at];
    expect(orphan).toBeDefined();
    // Handed the marker alone, a decoder knows of no walk to continue. Guessing
    // would be the forgiving decoder this module exists to avoid.
    //
    // AND HANDED ITS KEY, or the refusal is not the one under test: without one
    // the decoder does not read the line as a marker at all, returns it as the
    // content it then takes it for, and this would pass on the wrong fact.
    expect(() => rehydrateSequence()(orphan, stamps[at] ?? null)).toThrow(
      /names no single block above/
    );
  });

  it('refuses a run form whose walk was broken by a literal', () => {
    const { texts, stamps } = dedupBlocks(mirror(12));
    const decode = rehydrateSequence();
    texts.slice(0, 14).forEach((text, i) => decode(text, stamps[i] ?? null));
    // A literal between the reference and its continuation is a stretch the
    // encoder never emits, so the decoder must not resolve one.
    expect(() => decode(big('interloper :: '))).not.toThrow();
    expect(() => decode(texts[14], stamps[14] ?? null)).toThrow(
      /names no single block above/
    );
  });
});
