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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
function score(provenance) {
  const dir = mkdtempSync(join(tmpdir(), 'self-contained-check-'));
  try {
    writeFileSync(join(dir, 'payloads.json'), JSON.stringify({ only: 'x' }));
    writeFileSync(join(dir, 'theirs.json'), JSON.stringify({ __provenance__: provenance }));
    return spawnSync(process.execPath, [SCORER, dir], { encoding: 'utf8', timeout: 60_000 });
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

if (failed) {
  console.log(`self-contained scorer: ${failed} check(s) failed`);
  process.exit(1);
}
console.log('self-contained scorer: capture guards hold');
