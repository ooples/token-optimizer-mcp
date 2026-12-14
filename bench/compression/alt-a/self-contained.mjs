/**
 * Our compressor with NO read-back against Alternative A's best arm, per workload.
 *
 * WHY A SEPARATE SCORER. head-to-head.mjs prices both arms with Anthropic's
 * count_tokens, recorded into a fixture keyed by the exact bytes; any change to
 * an engine's output is a miss there until someone with an API key re-records.
 * This scorer answers one narrower question offline, so a compressor change can
 * be measured on every edit: with no sink, so that nothing leaves the request
 * and nothing can be fetched back, does our block engine leave fewer tokens than
 * the smallest output any of their arms produced on the same bytes?
 *
 * THE CURRENCY IS A LOCAL BPE, NAMED. Tokens are o200k_base (tiktoken) with
 * base64 images priced by their pixels, exactly as head-to-head prices them.
 * It is not Anthropic's tokenizer; it is applied to both arms' real output, and
 * characters are printed beside it so a verdict that only one currency gives is
 * visible.
 *
 * THEIR SIDE IS AS run-theirs.py RECORDED IT: every arm's text and the text that
 * arm was handed, so their pipeline's message envelope is charged to neither
 * side. Their best is the smallest ratio across all arms, including arms whose
 * output leaves a retrieval marker in place of what it removed -- that is their
 * read-back, and the `theirs, inline` column is their best arm that left no such
 * marker, so where the two differ the reader can see what their store bought.
 *
 * OUR SIDE gets no sink. Every elision it makes must be recoverable from the
 * request itself (`recoverAt === null`); the run fails if one is not.
 *
 * `--currency anthropic` COUNTS IN THE PUBLISHED CURRENCY INSTEAD: Anthropic's
 * `count_tokens` for the model the fixture is pinned to, called live with the
 * same per-string definition the recorder uses (count-tokens-api.mjs). It needs
 * the credential the recorder needs and is the mode a published table is taken
 * in; the default stays offline so an edit can still be measured without one.
 *
 * Usage:
 *   node bench/compression/alt-a/self-contained.mjs <out-dir> [--json out.json] [--only a,b] [--currency o200k_base|anthropic]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { compressBlock } from '../../../dist/compress/router.js';
import { imageSize } from '../../../dist/compress/images.js';
import { stubbedCaptureRefusal } from '../capture-guard.mjs';
import { degradationRefusal } from '../competitor-health.mjs';

const dir = process.argv[2];
if (!dir) {
  console.error(
    'usage: self-contained.mjs <out-dir> [--json out.json] [--only a,b]'
  );
  process.exit(2);
}
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
};
const only = arg('--only')?.split(',').filter(Boolean) ?? null;
const currency = arg('--currency') ?? 'o200k_base';

/** Tokens in one piece of text, in the chosen currency. */
const countText = await (async () => {
  if (currency === 'o200k_base') {
    const require = createRequire(import.meta.url);
    const { get_encoding } = require('tiktoken');
    const enc = get_encoding('o200k_base');
    return async (text) => enc.encode(text, 'all').length;
  }
  if (currency === 'anthropic') {
    const { readOAuthToken } = await import('../../subscription/meter.mjs');
    const { apiCounter } = await import('../count-tokens-api.mjs');
    const { digest } = await import('../currency.mjs');
    const counter = apiCounter(readOAuthToken().token);
    const { envelope } = await counter.measureEnvelope();
    // Their arms repeat one another's text often; each distinct string once.
    const memo = new Map();
    return (text) => {
      if (text.length === 0) return Promise.resolve(0);
      const key = digest(text);
      if (!memo.has(key)) memo.set(key, counter.countString(text, envelope));
      return memo.get(key);
    };
  }
  console.error(`unknown --currency ${currency}: o200k_base or anthropic`);
  process.exit(2);
})();

const PIXELS_PER_TOKEN = 750;
const BASE64_RUN = /[A-Za-z0-9+/]{1000,}={0,2}/g;
const tokens = async (text) => {
  let imaged = 0;
  const stripped = text.replace(BASE64_RUN, (run) => {
    const size = imageSize(run);
    if (!size) return run;
    imaged += Math.ceil((size.width * size.height) / PIXELS_PER_TOKEN);
    return '';
  });
  return (await countText(stripped)) + imaged;
};

// Their retrieval markers, as their own prefix tracker matches them
// (`(?:hash=|<<ccr:)<hex>`). Either means something left the request.
const READ_BACK = /<<ccr:|hash=[0-9a-f]{12,64}(?![0-9a-f])/;

function queryOf(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  for (let i = parsed.length - 1; i >= 0; i--) {
    const m = parsed[i];
    if (m && m.role === 'user' && typeof m.content === 'string')
      return m.content;
  }
  return undefined;
}

const payloads = JSON.parse(readFileSync(join(dir, 'payloads.json'), 'utf8'));
const theirs = JSON.parse(readFileSync(join(dir, 'theirs.json'), 'utf8'));

// NOT EVERY theirs.json IS A MEASUREMENT. run-theirs.py writes the file before
// it exits for a degraded engine, and a known-answer capture swaps their arms
// for arithmetic stubs. Both are refused here, before anything is scored, as
// head-to-head.mjs refuses them -- otherwise a pass-through after a timeout, or
// a stub, prints as an ordinary win. Checked by self-contained.check.mjs.
const stubRefusal = stubbedCaptureRefusal(theirs, dir);
if (stubRefusal) {
  console.error(stubRefusal);
  process.exit(2);
}
const degraded = degradationRefusal(theirs.__provenance__ ?? null);
if (degraded) {
  console.error(`refusing ${dir}: ${degraded}`);
  process.exit(2);
}

const rows = [];
for (const [name, text] of Object.entries(payloads)) {
  if (only && !only.includes(name)) continue;
  const row = theirs[name];
  if (!row) throw new Error(`theirs.json has no row for ${name}`);
  const inTok = await tokens(text);

  const out = compressBlock(text, { query: queryOf(text), stamp: '100000001' });
  const leaked = out.elisions.filter((e) => e.recoverAt !== null);
  if (leaked.length)
    throw new Error(
      `${name}: ${leaked.length} elision(s) point outside the request`
    );
  const oursTok = await tokens(out.text);

  let best = null;
  let bestInline = null;
  const arms = await Promise.all(
    Object.entries(row.armTexts).map(async ([label, armText]) => {
      const before = row.armBeforeTexts?.[label] ?? text;
      return [
        label,
        armText,
        before,
        await tokens(armText),
        await tokens(before),
      ];
    })
  );
  for (const [label, armText, before, armTok, beforeTok] of arms) {
    const ratio = armTok / beforeTok;
    const charRatio = armText.length / before.length;
    const cand = {
      label,
      tok: Math.round(inTok * ratio),
      chars: Math.round(text.length * charRatio),
      readBack: READ_BACK.test(armText),
    };
    if (!best || cand.tok < best.tok) best = cand;
    if (!cand.readBack && (!bestInline || cand.tok < bestInline.tok))
      bestInline = cand;
  }
  rows.push({
    name,
    inTok,
    inChars: text.length,
    oursTok,
    oursChars: out.text.length,
    theirsTok: best.tok,
    theirsChars: best.chars,
    theirsArm: best.label,
    theirsReadBack: best.readBack,
    theirsInlineTok: bestInline?.tok ?? null,
    theirsInlineArm: bestInline?.label ?? null,
    win: oursTok < best.tok,
  });
}

const pct = (left, whole) => `${(100 * (1 - left / whole)).toFixed(1)}%`;
console.log(
  '| workload | tokens in | ours left | theirs left (arm) | theirs inline left | verdict |'
);
console.log('| --- | ---: | ---: | ---: | ---: | --- |');
for (const r of rows) {
  console.log(
    `| ${r.name} | ${r.inTok} | ${r.oursTok} (${pct(r.oursTok, r.inTok)}) | ${r.theirsTok} (${pct(r.theirsTok, r.inTok)}, ${r.theirsArm}${r.theirsReadBack ? ', read-back' : ''}) | ${r.theirsInlineTok ?? '-'} | ${r.win ? 'win' : 'LOSS'} |`
  );
}
const wins = rows.filter((r) => r.win).length;
console.log(
  `\nwins ${wins}/${rows.length} (a tie is a loss); currency ${currency}`
);
const out = arg('--json');
if (out) writeFileSync(out, JSON.stringify(rows, null, 2));
