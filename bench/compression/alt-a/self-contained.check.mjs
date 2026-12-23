/**
 * DOES THE SELF-CONTAINED SCORER REFUSE A CAPTURE THAT IS NOT A MEASUREMENT?
 *
 * `run-theirs.py` writes `theirs.json` before it exits for a degraded engine,
 * and a known-answer capture (`BENCH_KNOWN_ANSWER_ARMS`) replaces their arms
 * with arithmetic stubs. head-to-head.mjs refuses both; this scorer scored
 * them, so a pass-through after a timeout, or a stub, read as an ordinary win.
 *
 * Needs a build: the scorer imports dist/. Runs in the bench-proof job.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SCORER = fileURLToPath(new URL('./self-contained.mjs', import.meta.url));
let failed = 0;
const check = (pass, name, detail = '') => {
  if (!pass) failed += 1;
  console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${name}${!pass && detail ? ` -- ${detail}` : ''}`);
};

const healthy = { competitorWarnings: { degraded: [], advisory: [] } };
const degraded = {
  competitorWarnings: {
    degraded: [{ message: 'Kompress model not ready; requests will not be compressed', logger: 'alternative_a', count: 3 }],
    advisory: [],
  },
};

/** Score a capture whose only payload has no row, so a run that gets past the guards stops at once. */
function score(provenance, row) {
  const dir = mkdtempSync(join(tmpdir(), 'self-contained-check-'));
  try {
    writeFileSync(join(dir, 'payloads.json'), JSON.stringify({ only: 'x' }));
    writeFileSync(join(dir, 'theirs.json'), JSON.stringify({ __provenance__: provenance, only: row }));
    const out = join(dir, 'out.json');
    const result = spawnSync(process.execPath, [SCORER, dir, '--json', out], { encoding: 'utf8', timeout: 60_000 });
    if (result.status === 0) result.row = JSON.parse(readFileSync(out, 'utf8'))[0];
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const r = score({ ...healthy, stubArms: 'theirs' });
  check(r.status === 2 && /stub arms/.test(r.stderr), 'a known-answer (stub) capture is refused before scoring', r.stderr);
}
{
  const r = score(degraded);
  check(r.status === 2 && /Kompress model not ready/.test(r.stderr), 'a degraded capture is refused before scoring', r.stderr);
}
{
  // Control: a healthy capture passes both guards and reaches the payload loop.
  const r = score(healthy);
  check(/has no row for only/.test(r.stderr) && !/refusing/.test(r.stderr), 'control: a healthy capture is scored', r.stderr);
}

{
  const r = score(healthy, {
    armTexts: { wrapped: '', missing: '', prose: 'See <<ccr:hash,type,size>> and <<ccr:example>> for syntax. '.repeat(5), real: '<<ccr:abcdef123456>>' },
    armBeforeTexts: { wrapped: '[{"content":"x"}]', prose: 'x', real: 'x' },
  });
  check(r.row?.theirsArm === 'real' && r.row?.theirsReadBack && r.row?.theirsInlineArm === 'prose',
    'only matching inputs compete and only genuine markers require retrieval', r.stderr);
}
{
  const r = score(healthy, { armTexts: { wrapped: '' }, armBeforeTexts: { wrapped: '[1]' } });
  check(r.status !== 0 && /no arm has matching input/.test(r.stderr), 'a missing comparison cannot score a win', r.stderr);
}

if (failed) {
  console.log(`self-contained scorer: ${failed} check(s) failed`);
  process.exit(1);
}
console.log('self-contained scorer: capture guards hold');
