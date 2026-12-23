/**
 * Export the same log bytes for every engine, then score actual captured text.
 * Run after building. See bench/README.md for the capture commands.
 */
import { degradationRefusal } from './competitor-health.mjs';
import { offloadMarkers } from './offload.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { get_encoding } from 'tiktoken';
import { fixtures } from './fixtures.mjs';
import { compressBlock } from '../../packages/core/dist/compress/router.js';
import { resolveTuning } from '../../packages/core/dist/compress/options.js';
import { expandLog } from '../../packages/core/dist/compress/expand-log.js';

const dir = process.argv[2];
if (!dir) throw new Error('Provide a directory for this run');
const rows = (n, make) =>
  Array.from({ length: n }, (_, i) => make(i)).join('\n');
const clock = (i) =>
  new Date(Date.UTC(2026, 8, 21, 10, 0, i)).toISOString().replace('.000Z', 'Z');
const heartbeat = (i) =>
  clock(i) + ' INFO scheduler heartbeat acknowledged by peer';
const inputs = process.argv.includes('--pairs-only')
  ? {}
  : {
      heartbeat: rows(140, heartbeat),
      incident: rows(240, (i) =>
        i === 117
          ? clock(i) + ' ERROR database connection failed for job 921'
          : heartbeat(i)
      ),
      rollover: rows(180, (i) => heartbeat(3550 + i)),
      jitter: rows(140, (i) => heartbeat(i + (i % 7 === 0 ? -3 : 0))),
      short: rows(3, heartbeat),
      build: fixtures().find((f) => f.name === 'raw-build-log').request
        .messages[0].content[0].text,
    };
const path = (name) => join(dir, name + '.json');
// Optional adapter and MCP probes. Compare the same unshortened payload
// against their text compressor. This does not simulate host tool choice.
const pairs = Object.assign(
  {},
  ...process.argv
    .slice(3)
    .filter((f) => !f.startsWith('--'))
    .map((f) => JSON.parse(readFileSync(f, 'utf8')))
);
for (const [name, values] of Object.entries(pairs)) {
  assert(!Object.hasOwn(inputs, name) && /^(grep|hook)-/.test(name));
  assert(
    Array.isArray(values) &&
      values.length === 2 &&
      values.every((v) => typeof v === 'string')
  );
  inputs[name] = values[0];
}
if (process.argv.includes('--export')) {
  writeFileSync(path('inputs'), JSON.stringify(inputs));
  process.exit(0);
}

const read = (name) => JSON.parse(readFileSync(path(name), 'utf8'));
const headroom = read('out/theirs');
const fromCapture = read('out/payloads');
assert(Object.keys(inputs).length, 'No samples');
assert.deepEqual(fromCapture, inputs);
assert(!headroom.__provenance__.stubArms, 'Stubbed capture');
assert(
  headroom.__provenance__.kompressWarmup?.ready,
  'Headroom model is not ready'
);
const refusal = degradationRefusal(headroom.__provenance__);
if (refusal) throw new Error(refusal);
const enc = get_encoding('o200k_base');
const tokens = (text) => enc.encode(text, 'all').length;
try {
  const results = [];
  for (const [name, text] of Object.entries(inputs)) {
    const score = (compactLogTimestamps) => {
      const r = compressBlock(text, {
        stamp: '100000001',
        tuning: resolveTuning({ compactLogTimestamps }),
      });
      assert(r.lossless && r.elisions.every((e) => e.recoverAt === null));
      assert.equal(expandLog(r.text, r.stamp), text);
      return tokens(r.text);
    };
    const [off, on] = Object.hasOwn(pairs, name)
      ? pairs[name].map(tokens)
      : [score(false), score(true)];
    const rival = headroom[name];
    assert.deepEqual(rival.notes, {}, 'Failed Headroom paths on ' + name);
    const attempts = Object.entries(rival.armTexts)
      .filter(([key]) => rival.armBeforeTexts[key] === text)
      .map(([key, s]) => ({
        arm: key,
        n: tokens(s),
        readBack:
          offloadMarkers(s).length > 0 || /hash=[0-9a-f]{12,64}\b/.test(s),
      }))
      .sort((a, b) => a.n - b.n);
    assert(attempts.length, 'No matching competitor input for ' + name);
    const best = attempts[0];
    results.push({
      name,
      raw: tokens(text),
      off,
      on,
      headroom: best.n,
      arm: best.arm,
      readBack: best.readBack,
      headroomInline: attempts.find((a) => !a.readBack)?.n ?? null,
    });
  }
  console.log(JSON.stringify({ tokenizer: 'o200k_base', results }, null, 2));
} finally {
  enc.free();
}
