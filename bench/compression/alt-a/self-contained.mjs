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
 * Usage:
 *   node bench/compression/alt-a/self-contained.mjs <out-dir> [--json out.json] [--only a,b]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { compressBlock } from '../../../dist/compress/router.js';
import { imageSize } from '../../../dist/compress/images.js';

const require = createRequire(import.meta.url);
const { get_encoding } = require('tiktoken');
const enc = get_encoding('o200k_base');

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

const PIXELS_PER_TOKEN = 750;
const BASE64_RUN = /[A-Za-z0-9+/]{1000,}={0,2}/g;
const tokens = (text) => {
  let imaged = 0;
  const stripped = text.replace(BASE64_RUN, (run) => {
    const size = imageSize(run);
    if (!size) return run;
    imaged += Math.ceil((size.width * size.height) / PIXELS_PER_TOKEN);
    return '';
  });
  return enc.encode(stripped, 'all').length + imaged;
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

const rows = [];
for (const [name, text] of Object.entries(payloads)) {
  if (only && !only.includes(name)) continue;
  const row = theirs[name];
  if (!row) throw new Error(`theirs.json has no row for ${name}`);
  const inTok = tokens(text);

  const out = compressBlock(text, { query: queryOf(text), stamp: '100000001' });
  const leaked = out.elisions.filter((e) => e.recoverAt !== null);
  if (leaked.length)
    throw new Error(
      `${name}: ${leaked.length} elision(s) point outside the request`
    );
  const oursTok = tokens(out.text);

  let best = null;
  let bestInline = null;
  for (const [label, armText] of Object.entries(row.armTexts)) {
    const before = row.armBeforeTexts?.[label] ?? text;
    const ratio = tokens(armText) / tokens(before);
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
console.log(`\nwins ${wins}/${rows.length} (a tie is a loss)`);
const out = arg('--json');
if (out) writeFileSync(out, JSON.stringify(rows, null, 2));
