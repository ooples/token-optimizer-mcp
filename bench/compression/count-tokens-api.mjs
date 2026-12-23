/**
 * Anthropic's `count_tokens`, as the token-count recorder calls it.
 *
 * Shared so that an offline report which cannot be served from the fixture --
 * alt-a/self-contained.mjs, whose competitor capture is not in the repository --
 * counts in exactly the currency the fixture is recorded in: the same model, the
 * same per-string definition (one user text block, less the measured envelope)
 * and the same retries. The credential is the caller's and is never printed.
 */

import { MODEL, digest } from './currency.mjs';

const ENDPOINT = 'https://api.anthropic.com/v1/messages/count_tokens';

/** A counter bound to one credential. `calls` reports how many requests it made. */
export function apiCounter(token) {
  let calls = 0;

  async function countRequest(text) {
    for (let attempt = 0; ; attempt += 1) {
      calls += 1;
      // A TRANSPORT FAILURE IS RETRYABLE TOO, and it used to escape this loop.
      // The retry below covers HTTP statuses only, so a connection aborted mid
      // write -- ECONNABORTED, which the comparator's six-figure payloads provoke
      // -- threw straight out of the recorder and ended the run with a stack
      // trace, after it had already spent every call before it. The payload size
      // is not the problem: the largest fixture counts fine on its own.
      let response;
      try {
        response = await fetch(ENDPOINT, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'oauth-2025-04-20',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model: MODEL,
            messages: [{ role: 'user', content: [{ type: 'text', text }] }],
          }),
        });
      } catch (error) {
        if (attempt >= 5)
          throw new Error(
            `count_tokens transport failure after ${attempt + 1} attempts on a ${text.length}-character payload: ${error.message}`
          );
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      if (response.ok) return (await response.json()).input_tokens;
      const body = (await response.text()).slice(0, 200);
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= 5)
        throw new Error(`count_tokens ${response.status}: ${body}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }

  /**
   * The envelope, derived rather than assumed.
   *
   * `count_tokens` prices a request, so a per-string count has to have the
   * request's own fixed cost taken off it. Repeating one word n times gives
   * `count = envelope + slope * n`, and two points solve it -- but only if the
   * relation really is linear, so every rung is checked against the fit and a
   * fixture is not written if any disagrees. (Measured 2026-10-03 on
   * claude-sonnet-4-5-20250929: 8, 9, 10, 11, 15, 23, 39, 71 -- slope 1,
   * envelope 7.)
   *
   * A LINEAR LADDER CAN STILL HAVE THE WRONG INTERCEPT, and the move to
   * claude-sonnet-5-5 showed it. The ladder used to be `' hello'` repeated, and
   * on that tokenizer a block that STARTS with whitespace pays one token more
   * than the same text later in the block: `' hello'` alone is 3 tokens and
   * each further copy 2. The rungs were perfectly linear (11, 13, 15, ... 137),
   * the fit said envelope 9, and every count in the fixture came out one token
   * short -- `'token'` read as 0 tokens and `'a'` as 0. Linearity cannot see a
   * one-off cost on the first rung, so two things now guard it: no ladder word
   * starts with whitespace (words are joined by single spaces instead), and two
   * unrelated words must give the same envelope or nothing is written.
   */
  const LADDER = [1, 2, 3, 4, 8, 16, 32, 64];
  const WORDS = ['hello', 'z'];
  const rungText = (word, n) => Array(n).fill(word).join(' ');

  async function ladderFor(word) {
    const rungs = [];
    for (const n of LADDER)
      rungs.push([n, await countRequest(rungText(word, n))]);
    const [first, last] = [rungs[0], rungs[rungs.length - 1]];
    const slope = (last[1] - first[1]) / (last[0] - first[0]);
    const envelope = first[1] - slope * first[0];
    const off = rungs.filter(([n, c]) => c !== envelope + slope * n);
    if (!Number.isInteger(slope) || !Number.isInteger(envelope) || off.length)
      throw new Error(
        `the envelope ladder for ${JSON.stringify(word)} is not linear, so a per-string count cannot be derived from it: ${JSON.stringify(rungs)}`
      );
    return { envelope, slope, ladder: rungs };
  }

  async function measureEnvelope() {
    const ladders = [];
    for (const word of WORDS) ladders.push(await ladderFor(word));
    const envelopes = [...new Set(ladders.map((l) => l.envelope))];
    if (envelopes.length !== 1)
      throw new Error(
        `the envelope ladders disagree (${WORDS.map((w, i) => `${JSON.stringify(w)} -> ${ladders[i].envelope}`).join(', ')}), so the request's fixed cost is not known and no count can be derived`
      );
    return ladders[0];
  }

  /** Whitespace-only text is priced at the margin, since the API refuses it bare. */
  let dot = 0;

  async function countString(text, envelope) {
    if (/\S/.test(text)) return (await countRequest(text)) - envelope;
    if (!dot) dot = await countRequest('.');
    return (await countRequest(`.${text}`)) - dot;
  }

  /** Three at a time: polite to the endpoint, and fast enough for a few hundred. */
  async function countAll(texts, envelope, onProgress) {
    const out = new Map();
    const queue = [...texts];
    const worker = async () => {
      for (;;) {
        const text = queue.pop();
        if (text === undefined) return;
        out.set(digest(text), await countString(text, envelope));
        onProgress(out.size);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return out;
  }

  return {
    countRequest,
    measureEnvelope,
    countString,
    countAll,
    get calls() {
      return calls;
    },
  };
}
