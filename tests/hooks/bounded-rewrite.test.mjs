/**
 * Bounding a command's output instead of refusing the command.
 *
 * THE ASSERTIONS RUN THE REWRITTEN COMMANDS. A rewrite is a silent mutation of
 * somebody's command, so the only assertion worth making is that the rewritten
 * form still MEANS the same thing -- same stdout content at the tail, same exit
 * status, stderr still captured. Pattern-matching the generated string would
 * pass just as well for a rewrite that breaks every command it touches.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  boundedRewrite,
  boundNotice,
  isOutputHeavy,
  DEFAULT_BOUND_BYTES,
} from '../../src/hooks-core/rewrite.mjs';

const BASH = process.env.TOKEN_OPTIMIZER_TEST_BASH || 'bash';

/**
 * Runs a command through bash exactly as the client's Bash tool would.
 *
 * STDERR IS CAPTURED, NOT INHERITED. Several fixtures below are commands the
 * shell is meant to refuse, and `execFileSync` sends a child's stderr to the
 * parent unless `stdio` says otherwise -- so a fully passing run printed
 * `bash: -c: line 1: syntax error near unexpected token ')'` into the CI log,
 * where it reads as a broken job and costs someone the triage. Capturing it
 * also makes the refusal assertable, which is what `stderr` below is for.
 */
function run(command, shellFlags = [], env = {}) {
  try {
    const stdout = execFileSync(BASH, [...shellFlags, '-c', command], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', status: 0 };
  } catch (error) {
    return {
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
      status: typeof error.status === 'number' ? error.status : -1,
    };
  }
}

describe('the rewritten command still means what it meant', () => {
  it('keeps a successful command successful, and its output intact', () => {
    const original = run('echo hello');
    const { command } = boundedRewrite('echo hello');

    const bounded = run(command);

    expect(original.status).toBe(0);
    expect(bounded.status).toBe(0);
    expect(bounded.stdout.trim()).toBe('hello');
  });

  it('PRESERVES A NON-ZERO EXIT, which is the whole reason pipefail is there', () => {
    // Without `set -o pipefail` the pipeline reports tail's status -- always 0 --
    // and every failing test run would read as a passing one. That is far worse
    // than any wasted tokens: the model would simply stop debugging.
    const original = run('echo boom; exit 3');
    expect(original.status).toBe(3);

    const { command } = boundedRewrite('echo boom; exit 3');
    const bounded = run(command);

    expect(bounded.status).toBe(3);
    expect(bounded.stdout).toContain('boom');
  });

  it.each([
    ['false | true', 0],
    ['true | false', 1],
    ['echo a | grep -q a', 0],
  ])('leaves %s exiting %i, as it does unwrapped', (command, expected) => {
    // `pipefail` is a SHELL option, not a property of one pipe, so enabling it
    // changed the meaning of any command that already contained a pipe:
    // `false | true` exits 0 normally and exited 1 once wrapped. Silently
    // changing a command's exit status is the same defect as masking one, just
    // in the other direction.
    expect(run(command).status).toBe(expected);
    expect(run(boundedRewrite(command).command).status).toBe(expected);
  });

  it('preserves the pipefail state the CALLER was already running under', () => {
    // The mirror of the leak above, and just as wrong. Under `bash -o pipefail`
    // a caller's `false | true` returns 1; hard-clearing the option inside the
    // subshell would hand them 0. Either direction is a silent change to an
    // exit status we were only supposed to be bounding the output of.
    const command = 'false | true';
    const underPipefail = (c) => run(c, ['-o', 'pipefail']).status;

    expect(underPipefail(command)).toBe(1);
    expect(underPipefail(boundedRewrite(command).command)).toBe(1);
  });

  it('hoists a shell option the command sets for itself', () => {
    // This used to be bounded, and to assert that the caller's own `set -o`
    // survived our reset because it ran inside the subshell after it. Both
    // halves were true and the conclusion was still wrong: unbounded, that
    // `set -o` ALSO applies to the caller's later calls, and from inside a
    // subshell it cannot. The command is now left alone rather than quietly
    // given a shorter reach, which is the stronger guarantee.
    //
    // The property the old test was reaching for -- that we neither impose
    // pipefail on a caller who did not ask for it nor take it from one who
    // did -- is covered by the two cases above.
    // Once refused outright, on the grounds that a `set` inside the subshell
    // would not reach the caller's later commands. True -- so the `set` is left
    // in the caller's shell and only what follows it is wrapped, which keeps
    // both halves of the guarantee instead of trading one for the other.
    const command = 'set -o pipefail; false | true';
    const bounded = boundedRewrite(command);

    expect(run(command).status).toBe(1);
    expect(bounded.command.startsWith('set -o pipefail;')).toBe(true);
    expect(run(bounded.command).status).toBe(1);
  });

  it('captures stderr, where a failing build says what went wrong', () => {
    const { command } = boundedRewrite('echo to-stderr 1>&2; exit 1');

    const bounded = run(command);

    expect(bounded.stdout).toContain('to-stderr');
    expect(bounded.status).toBe(1);
  });

  it('keeps BOTH ENDS, because the client itself truncates from the middle', () => {
    // Claude Code caps Bash output at 30,000 characters and cuts the MIDDLE,
    // keeping head and tail. A tail-only bound would be cheaper AND lose the
    // head -- where a failing jest run lists WHICH suites failed -- so it could
    // read as a cost win while being a regression for the model.
    const { command } = boundedRewrite('seq 1 2000', { maxBytes: 60 });

    const bounded = run(command);

    expect(bounded.stdout.startsWith('1\n2\n3')).toBe(true);
    expect(bounded.stdout.trimEnd().endsWith('2000')).toBe(true);
    expect(Buffer.byteLength(bounded.stdout, 'utf8')).toBeLessThanOrEqual(60);
  });

  it.each([
    ['well under the bound', 'printf abcdefghij', 10],
    ['between half and the bound', 'printf %.0sx $(seq 1 30)', 30],
  ])('returns output %s COMPLETE and untouched', (_why, command, expected) => {
    // The middle band is the one two earlier marker attempts got wrong. An
    // unconditional marker lied about every output that fitted; gating it on a
    // one-byte probe narrowed the lie to exactly this band, where head takes
    // its half and tail takes the whole remainder -- so nothing is dropped and
    // an omission was still announced.
    const { command: bounded } = boundedRewrite(command, { maxBytes: 40 });

    const plain = run(command);
    const result = run(bounded);

    expect(plain.stdout.length).toBe(expected);
    expect(result.stdout).toBe(plain.stdout);
  });

  it.each([
    ['a trailing comment', 'echo hi # explain'],
    ['a trailing semicolon', 'echo hi;'],
  ])('does not BREAK a working command ending in %s', (_why, command) => {
    // Both of these ran fine unwrapped and were syntax errors under the first
    // implementation, which closed the group with `; }`:
    //   echo hi # explain  ->  { echo hi # explain; }   `; }` is inside the
    //                          comment, so the group never closes
    //   echo hi;           ->  { echo hi;; }            `;;` is a syntax error
    // Breaking a command that would have worked is the worst thing this module
    // can do: the failure looks like the user's own command is at fault.
    const original = run(command);
    const bounded = run(boundedRewrite(command).command);

    expect(original.status).toBe(0);
    expect(bounded.status).toBe(0);
    expect(bounded.stdout).toContain('hi');
  });

  it('leaves output shorter than the bound completely untouched', () => {
    const { command } = boundedRewrite('echo short', { maxBytes: 8000 });

    const bounded = run(command);

    expect(bounded.stdout.trim()).toBe('short');
    // AND CLAIMS NOTHING. Nothing is injected into output that fitted, so the
    // model is never sent looking for a middle that does not exist -- which
    // would cost the turn this module exists to save.
    expect(bounded.stdout).not.toContain('omitted');
    expect(bounded.stdout).not.toContain('token-optimizer');
  });

  it('bounds a compound command as one unit, not just its last part', () => {
    // `{ a; b; } | tail` and `a; b | tail` are different commands. The braces
    // are what make the bound apply to everything the call produces.
    const { command } = boundedRewrite('seq 1 100; echo LAST', {
      maxBytes: 60,
    });

    const bounded = run(command);

    // `LAST` is produced by the SECOND command in the group; seeing it proves
    // the bound wrapped the whole call rather than only its last part.
    expect(bounded.stdout).toContain('LAST');
    // Bounded, not unbounded: the full sequence is ~292 bytes.
    expect(Buffer.byteLength(bounded.stdout, 'utf8')).toBeLessThan(200);
  });
});

describe('commands it refuses to touch', () => {
  // Each of these is a case where wrapping changes what the command MEANS.
  // Returning null leaves the call exactly as the author wrote it.
  it.each([
    ['a heredoc, whose body is data', "cat <<'EOF'\nhello\nEOF"],
    // Bash spells the delimiter several ways, and the first guard matched the
    // DELIMITER rather than the operator -- so the escaped form slipped past it
    // and was rewritten. Every one of these must be refused.
    [
      'an escaped heredoc delimiter',
      'cat <<' + String.fromCharCode(92) + 'EOF\nx\nEOF',
    ],
    ['a double-quoted delimiter', 'cat <<"EOF"\nx\nEOF'],
    ['a dash heredoc', 'cat <<-EOF\nx\nEOF'],
    ['a herestring', 'cat <<< "hello"'],
    ['a backgrounded process it no longer owns', 'npm run dev &'],
    ['output already redirected to a file', 'npm test > out.log'],
    ['an author-supplied bound', 'npm test | head -n 20'],
    ['a streaming or interactive command', 'tail -f server.log'],
    // Follow mode does not merely waste effort, it HANGS: the wrapper's own
    // `tail -c` cannot emit until EOF and follow mode never reaches EOF. The
    // flag need not come first and need not be short, and matching only
    // `tail -f` left all four of these to hang.
    ['tail -F', 'tail -F server.log'],
    ['a follow flag that is not first', 'tail -n 100 -f server.log'],
    ['the long follow flag', 'tail --follow server.log'],
    ['the long follow flag with a value', 'tail --follow=name server.log'],
    // Clustered short options: GNU tail accepts both, and a guard anchored on
    // `-f\b` matches neither because the word boundary fails against the next
    // letter in the cluster.
    ['a clustered follow flag', 'tail -fn 1 server.log'],
    ['two clustered follow flags', 'tail -fF server.log'],
  ])('leaves %s alone', (_why, command) => {
    expect(boundedRewrite(command)).toBeNull();
  });

  it.each([['tail -n 5 build.log'], ['tail -c 100 build.log']])(
    'still bounds %s, which is not follow mode',
    (command) => {
      // Guards against over-correction: the follow-mode check must not swallow
      // every use of `tail`, or an ordinary bounded read stops being bounded.
      expect(boundedRewrite(command)).not.toBeNull();
    }
  );

  it('still bounds a command containing && and ||, which are not backgrounding', () => {
    // The backgrounding guard must not swallow ordinary control operators.
    // Harmless operands on purpose: an earlier version used a real
    // `npm run build && npm test`, and the test DID run them and timed out.
    const rewritten = boundedRewrite('true && false || echo failed');

    expect(rewritten).not.toBeNull();
    expect(run(rewritten.command).stdout).toContain('failed');
  });

  it('does not bound an empty or non-string command', () => {
    expect(boundedRewrite('   ')).toBeNull();
    expect(boundedRewrite(undefined)).toBeNull();
  });
});

describe('the bound announces itself', () => {
  it('names the limit and a way out, because a silent rewrite gets distrusted', () => {
    // The spike's model noticed an unannounced rewrite and reported the output
    // as suspect rather than using it. A model that distrusts its output
    // re-runs the command, spending the turn this mechanism exists to save.
    const notice = boundNotice(DEFAULT_BOUND_BYTES);

    expect(notice).toContain(String(DEFAULT_BOUND_BYTES));
    expect(notice).toMatch(/TOKEN_OPTIMIZER_BOUND_BYTES/);
    // BOTH ends, not just the tail.
    expect(notice).toMatch(/beginning and its end/);
    // Stated as the POLICY, not as a claim about this particular output --
    // which is what lets it be true whether or not this command was cut.
    expect(notice).toMatch(/Shorter output is returned complete/);
  });
});

/* ------------------------------------------------------------------ *
 * The real router, end to end
 * ------------------------------------------------------------------ */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTER = join(
  HERE,
  '..',
  '..',
  'src',
  'plugin',
  'hooks',
  'pretooluse-router.mjs'
);

/** An empty graph, so no stored finding can influence the decision. */
const GRAPH = mkdtempSync(join(tmpdir(), 'bounded-graph-'));

afterAll(() => {
  try {
    rmSync(GRAPH, { recursive: true, force: true });
  } catch {
    /* windows can hold a handle briefly */
  }
});

/**
 * Marks a command as already run once in this session.
 *
 * The bound now applies only to a REPEAT -- cutting output the model has never
 * seen is what drove the turn inflation the benchmark measured. In production
 * the compactor's pipe stage writes this file when the command actually runs;
 * in a test the command never runs, so the state is seeded directly. The key
 * matches compactorFor() in the router.
 */
function markSeen(command, sessionId) {
  const key = createHash('sha256')
    .update(`${sessionId}\u0000${command}`)
    .digest('hex')
    .slice(0, 32);
  const path = join(tmpdir(), 'token-optimizer-compact', `${key}.seen`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'previous run output\n');
  return path;
}

/** Drives the shipped router exactly as the client does. */
function router(payload, env = {}, { seen = true } = {}) {
  const session = payload.session_id || 's-bound';
  // Most of these cases are about what the bound DOES, which now only happens
  // on a repeat, so they seed the state by default. `seen: false` exercises the
  // first run.
  if (seen && payload.tool_input?.command)
    markSeen(payload.tool_input.command, session);

  const result = spawnSync(process.execPath, [ROUTER], {
    input: JSON.stringify({
      session_id: session,
      cwd: process.cwd(),
      ...payload,
    }),
    encoding: 'utf8',
    env: {
      ...process.env,
      TOKEN_OPTIMIZER_MCP_CAPABILITIES:
        'smart_read,smart_write,smart_edit,smart_glob,smart_grep,wiki_write',
      TOKEN_OPTIMIZER_WIKI_DIR: GRAPH,
      TOKEN_OPTIMIZER_SHARED_DIR: GRAPH,
      ...env,
    },
  });
  // A CRASH IS NOT AN ALLOW. A router that dies before it writes anything
  // produces exactly the empty stdout a silent allow produces, so without this
  // every "leaves it alone" assertion below would pass against a router that
  // never started. This is not hypothetical: a stray escape in the router's
  // source turned it into a SyntaxError, and the only reason it was caught was
  // that a different check read stderr.
  if (result.status !== 0) {
    throw new Error(
      `router exited ${result.status}: ${result.stderr.trim().slice(0, 400)}`
    );
  }

  // A silent allow emits nothing at all. Spelled out with the same shape as
  // the parsed path so a caller cannot tell them apart by accident.
  if (!result.stdout.trim()) {
    return { decision: 'allow', reason: '', context: '', updatedInput: null };
  }
  const out = JSON.parse(result.stdout).hookSpecificOutput || {};
  return {
    decision:
      out.permissionDecision || (out.additionalContext ? 'advise' : 'allow'),
    reason: out.permissionDecisionReason || '',
    context: out.additionalContext || '',
    updatedInput: out.updatedInput || null,
  };
}

/**
 * Asserts that a rewritten command actually applies a bound.
 *
 * TWO STAGES ARE VALID, and which one is the default has already changed once.
 * The wrapper ends either in the shell's own `head -c`/`tail -c` or in the node
 * compactor, and pinning the assertion to one spelling made six tests fail for a
 * deliberate default change rather than for a defect. What every one of them
 * actually means is "this call was bounded", so that is what they say; the two
 * mechanisms are then pinned individually, below.
 */
const expectBounded = (command) => {
  expect(command).toEqual(
    expect.stringMatching(/head -c \d+|compact-stage\.mjs/)
  );
};

describe('the first run of a command is never bounded', () => {
  // UNIQUE PER SUITE RUN. The markers live in the OS temp directory and outlive
  // the process, so a fixed session id is already "seen" the second time the
  // suite runs -- these tests passed once and then failed for the rest of the
  // day until this was noticed.
  const fresh = (name) => `${name}-${process.pid}-${Date.now()}`;

  // Measured, with the product actually on: bounding output the model had not
  // yet seen took SEG_1 from 0.924 to 1.273 against control and the debug
  // segment's turns to 2.305 -- code-debug-pipeline-py went 22 turns to 31,
  // code-debug-ledger-py 15 to 24. The model could not see which test failed,
  // so it ran the command again, and the round trip cost more than the bytes
  // the bound saved.
  it('lets a first run through untouched', () => {
    const r = router(
      {
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        session_id: fresh('first-run'),
      },
      { TOKEN_OPTIMIZER_MODE: 'assist' },
      { seen: false }
    );

    expect(r.updatedInput).toBeNull();
  });

  it('bounds the same command once it has been run', () => {
    const r = router(
      {
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        session_id: fresh('second-run'),
      },
      { TOKEN_OPTIMIZER_MODE: 'assist' }
    );

    expect(r.updatedInput).not.toBeNull();
  });

  it('does not treat a DIFFERENT command as seen', () => {
    markSeen('npm test', fresh('other-cmd'));

    const r = router(
      {
        tool_name: 'Bash',
        tool_input: { command: 'npx jest' },
        session_id: fresh('other-cmd'),
      },
      { TOKEN_OPTIMIZER_MODE: 'assist' },
      { seen: false }
    );

    expect(r.updatedInput).toBeNull();
  });

  it('does not carry the state into a new session', () => {
    markSeen('npm test', fresh('session-a'));

    const r = router(
      {
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        session_id: fresh('session-b'),
      },
      { TOKEN_OPTIMIZER_MODE: 'assist' },
      { seen: false }
    );

    expect(r.updatedInput).toBeNull();
  });
});

describe('the shipped router bounds instead of refusing', () => {
  const SEARCH = {
    tool_name: 'Bash',
    tool_input: { command: 'grep -rn needle .' },
  };

  it('allows a recursive search WITH a rewritten command, where it used to deny', () => {
    // The whole point of the change: this exact call was a refusal, and a
    // refusal costs about one turn. Now it runs, bounded, for zero.
    const r = router(SEARCH, { TOKEN_OPTIMIZER_MODE: 'enforce' });

    expect(r.decision).toBe('allow');
    expect(r.updatedInput).not.toBeNull();
    expect(r.updatedInput.command).toContain('grep -rn needle .');
    expectBounded(r.updatedInput.command);
  });

  it('tells the model what it did, so the rewrite is not silent', () => {
    // The shell head-and-tail cannot mark a cut from inside the pipe, so the
    // policy is stated up front.
    const r = router(SEARCH, { TOKEN_OPTIMIZER_MODE: 'enforce', TOKEN_OPTIMIZER_COMPACT: 'off' });

    expect(r.updatedInput.command).not.toContain('compact-stage');
    expect(r.context).toMatch(/bounds this command/i);
    expect(r.context).toContain('TOKEN_OPTIMIZER_BOUND_BYTES');
  });

  it('says nothing up front when the compaction stage bounds it, which marks its own cuts', () => {
    // Replaying THOL #565, the ~460-character notice rode on bounded runs whose
    // output was a few hundred bytes. The stage marks a cut where it makes one
    // (compact.test.mjs), so untouched output needs no word.
    const r = router(SEARCH, { TOKEN_OPTIMIZER_MODE: 'enforce' });

    expect(r.updatedInput.command).toContain('compact-stage');
    expect(r.context ?? '').not.toMatch(/bounds this command/i);
  });

  it('leaves the command alone in assist, which was already letting it through', () => {
    // Bounding here would be a NEW behaviour, not a cheaper spelling of an old
    // one -- assist's contract is that the call proceeds untouched.
    const r = router(SEARCH, { TOKEN_OPTIMIZER_MODE: 'assist' });

    expect(r.updatedInput).toBeNull();
    expect(r.decision).toBe('allow');
  });

  it('never wraps a PowerShell tool command in the POSIX bound (2026-10-21)', () => {
    // `{ cmd\n} | { head -c; tail -c; }` is a parse error in PowerShell: a valid
    // `npx tsc --noEmit 2>&1 | Select-Object -First 8` failed because of us.
    const command = 'cd F:/x; npx tsc --noEmit 2>&1 | Select-Object -First 8';
    for (const mode of ['enforce', 'assist']) {
      const r = router({ tool_name: 'PowerShell', tool_input: { command } }, { TOKEN_OPTIMIZER_MODE: mode });
      expect(r.updatedInput?.command ?? command).toBe(command);
    }
    // The same command through the Bash tool is still bounded on a repeat.
    const bash = router({ tool_name: 'Bash', tool_input: { command: 'npx tsc --noEmit' } }, { TOKEN_OPTIMIZER_MODE: 'assist' });
    expectBounded(bash.updatedInput.command);
  });

  it("keeps the verdict's own guidance when it bounds instead of refusing", () => {
    // Bounding instead of refusing must not cost the guidance the refusal would
    // have carried. The reason names the optimizer tool that makes the NEXT
    // call cheaper; dropping it leaves a byte notice that teaches nothing, and
    // the model repeats the expensive call it was being steered away from.
    const r = router(
      { tool_name: 'Bash', tool_input: { command: 'grep -rn foo .' } },
      { TOKEN_OPTIMIZER_MODE: 'enforce' }
    );

    expectBounded(r.updatedInput.command);
    expect(r.context).toContain('smart_grep');
    // The bound's own notice joins it only where the bound cannot mark its cuts.
    const shell = router(
      { tool_name: 'Bash', tool_input: { command: 'grep -rn foo .' }, session_id: 's-shell' },
      { TOKEN_OPTIMIZER_MODE: 'enforce', TOKEN_OPTIMIZER_COMPACT: 'off' }
    );
    expect(shell.context).toContain('smart_grep');
    expect(shell.context).toContain('bounds this command');
  });

  it.each([['enforce'], ['assist']])(
    'bounds a test run in %s, where nothing was going to refuse it',
    (mode) => {
      // THE DEBUG-LOOP PATH. A test run produces no verdict, so it used to
      // reach the end of the router unbounded -- the bound only ran where a
      // refusal would otherwise have happened.
      //
      // assist is included deliberately: a bound is not a refusal, it costs no
      // turn, and gating it on enforcement would mean the posture we intend to
      // ship got none of the win it exists for.
      const r = router(
        { tool_name: 'Bash', tool_input: { command: 'npm test' } },
        { TOKEN_OPTIMIZER_MODE: mode }
      );

      expect(r.decision).toBe('allow');
      expect(r.updatedInput.command).toContain('npm test');
      expectBounded(r.updatedInput.command);
    }
  );

  it.each([
    ['on by default', {}, /compact-stage\.mjs/],
    // One variable turns the stage off and the shell form comes back, which is
    // the escape hatch if the compactor ever misbehaves in the field.
    [
      'off by env',
      { TOKEN_OPTIMIZER_COMPACT: '0' },
      /head -c \d+; if command -v gnutail >\/dev\/null; then gnutail -c (\d+); else tail -c \1; fi/,
    ],
  ])('uses the %s bounding stage', (_label, env, expected) => {
    const r = router(
      { tool_name: 'Bash', tool_input: { command: 'npm test' } },
      { TOKEN_OPTIMIZER_MODE: 'assist', ...env }
    );

    expect(r.updatedInput.command).toEqual(expect.stringMatching(expected));
  });

  it('leaves a test run alone when the optimizer is off', () => {
    const r = router(
      { tool_name: 'Bash', tool_input: { command: 'npm test' } },
      { TOKEN_OPTIMIZER_MODE: 'off' }
    );

    expect(r.updatedInput).toBeNull();
  });

  it('does not rewrite a command it cannot bound safely', () => {
    // A heredoc body is data; wrapping it in braces moves the terminator. The
    // router must fall back to its previous behaviour rather than mangle it.
    const r = router(
      {
        tool_name: 'Bash',
        tool_input: { command: "grep -rn needle . <<'EOF'\nbody\nEOF" },
      },
      { TOKEN_OPTIMIZER_MODE: 'enforce' }
    );

    expect(r.updatedInput).toBeNull();
  });
});

describe('colour is asked away at the source', () => {
  // Colour is not a rounding error and it does not go away on its own. With the
  // command IDENTICAL and only the invocation shape differing -- a direct node
  // spawn, a plain bash pipe, and this wrapper -- a failing jest run carried 348
  // ANSI sequences in all three. The convention that a tool drops colour when
  // stdout is not a terminal simply does not hold for jest. Asking for no colour
  // took that run from 7,301 bytes to 5,575 with its exit status intact.
  //
  // At the source rather than through a filter, because the bytes then never
  // exist and the byte budget holds real text -- and because the obvious filter
  // is dangerous: piping through sed measured the same saving while reporting
  // EXIT 0 for a run that failed with 1.
  const asked = (env) =>
    run(
      boundedRewrite('echo "[$NO_COLOR][$FORCE_COLOR]"').command,
      [],
      env
    ).stdout.trim();

  it('asks for no colour when the caller has no opinion', () => {
    expect(asked({})).toBe('[1][0]');
  });

  it.each([
    ['a caller who forces colour', { FORCE_COLOR: '3' }, '[1][3]'],
    [
      'an empty value, which the spec treats as no opinion',
      { FORCE_COLOR: '' },
      '[1][0]',
    ],
    // A default must not word-split on the way into `export`.
    ['a value containing a space', { NO_COLOR: 'a b' }, '[a b][0]'],
  ])('defers to %s', (_label, env, expected) => {
    expect(asked(env)).toBe(expected);
  });

  it('and none of it survives into the caller', () => {
    const after = run(
      [
        // Explicit caller values make this independent of the host's color flags.
        'NO_COLOR=caller FORCE_COLOR=caller',
        boundedRewrite('echo hi').command,
        'echo "[${NO_COLOR-unset}][${FORCE_COLOR-unset}]"',
      ].join('\n')
    ).stdout.trim();

    expect(after.split('\n').pop()).toBe('[caller][caller]');
  });
});

describe('the command cannot restructure the wrapper', () => {
  // The command used to be interpolated between our subshell delimiters, so it
  // could CLOSE them. Measured before the fix: `echo one ); echo INJECTED;
  // ( echo two` is a syntax error on its own -- exit 2, no output -- and the
  // bounded form completed successfully and ran the middle command. Turning a
  // command the shell refuses into one that runs is the worst thing this
  // wrapper could do, and it is a change in meaning even with nothing hostile
  // intended.
  it('rejects a structure-breaking command exactly as the bare shell does', () => {
    const command = 'echo one ); echo INJECTED; ( echo two';

    const bare = run(command);
    const bounded = run(boundedRewrite(command).command);

    // A line of its own means it ran. The word also appears inside bash's own
    // syntax-error text, which quotes the offending line, so a substring check
    // would pass for the wrong reason.
    const ran = (result) =>
      result.stdout
        .split('\n')
        .map((line) => line.trim())
        .includes('INJECTED');

    expect(bare.status).toBe(2);
    expect(bounded.status).toBe(2);
    expect(ran(bare)).toBe(false);
    expect(ran(bounded)).toBe(false);
    // WHY IT EXITED 2 MATTERS. Status 2 is also what a command that ran and
    // failed could return, so the bounded form could stop meaning what the
    // bare one means and still satisfy the two checks above. The shell saying
    // it could not parse the line is the thing being preserved.
    //
    // THE TWO STREAMS DIFFER BY DESIGN, which is why this reads both: the bare
    // shell writes the refusal to stderr, while the wrapper folds stderr into
    // the output it bounds, so the bounded form's refusal arrives on stdout.
    const refused = (result) =>
      `${result.stderr}${result.stdout}`.includes('syntax error');
    expect(refused(bare)).toBe(true);
    expect(refused(bounded)).toBe(true);
  });

  // Parens are why the character could not simply be banned: these all contain
  // one legitimately, and every one must survive being bounded.
  it.each([
    ['case a in a) echo CASE_OK;; esac', 'CASE_OK'],
    ['f() { echo FN_OK; }; f', 'FN_OK'],
    ['echo "a (b)"', 'a (b)'],
    ['(echo SUB_OK)', 'SUB_OK'],
    ["echo 'single quoted'", 'single quoted'],
    ['echo $(echo nested) $((1+1))', 'nested 2'],
  ])('%s still behaves as itself', (command, expected) => {
    const bounded = run(boundedRewrite(command).command);

    expect(bounded.status).toBe(0);
    expect(bounded.stdout).toContain(expected);
  });
});

describe('nothing survives the bounded command', () => {
  // The pipefail dance was written at the CALLER'S level. That fixed the leak
  // INTO the command and created its mirror on the other side: afterwards the
  // shell was left with pipefail ON and `_tok_pf` still defined, so the user's
  // NEXT commands changed meaning. Measured before the fix: following a bounded
  // command, `false | true` exited 1 where it exits 0.
  const probe = (callerFlags) =>
    run(
      [
        boundedRewrite('echo hi').command,
        'echo ===',
        'set +o | grep pipefail',
        'echo "_tok_pf=[${_tok_pf-<unset>}]"',
        'false | true; echo "status=$?"',
      ].join('\n'),
      callerFlags
    ).stdout.split('===')[1] || '';

  it('leaves a default shell exactly as it found it', () => {
    const after = probe([]);

    expect(after).toContain('set +o pipefail');
    expect(after).toContain('_tok_pf=[<unset>]');
    // The caller had pipefail off, so their own pipeline keeps its 0.
    expect(after).toContain('status=0');
  });

  it('leaves a shell that already had pipefail exactly as it found it', () => {
    // Clearing is the same bug mirrored: this caller's `false | true` is
    // SUPPOSED to be 1, and handing them 0 would be just as silent a change.
    const after = probe(['-o', 'pipefail']);

    expect(after).toContain('set -o pipefail');
    expect(after).toContain('_tok_pf=[<unset>]');
    expect(after).toContain('status=1');
  });

  it.each([
    ['echo ok', 0],
    ['echo bad; exit 7', 7],
    ['false | cat', 0],
  ])('and %s still exits %i through the extra subshell', (command, status) => {
    expect(run(boundedRewrite(command).command).status).toBe(status);
  });
});

describe('a command that only STARTS by changing the shell', () => {
  // Refusing these was correct and expensive. `cd X && npm test` is among the
  // most common things an agent writes, and it went through unbounded -- which
  // is exactly the debug output the bound exists to cap. The mutation and the
  // noisy command are two commands joined by an operator; only the second needs
  // wrapping, and the first has to stay in the caller's shell to persist.
  it.each([
    ['cd packages/api && npm test', 'cd packages/api &&'],
    ['set -euo pipefail; npm test', 'set -euo pipefail;'],
    ['export FOO=1; npm test', 'export FOO=1;'],
    ['cd a && cd b && make', 'cd a && cd b &&'],
    ['source venv/bin/activate && pytest -q', 'source venv/bin/activate &&'],
    ['builtin cd packages/api && npm test', 'builtin cd packages/api &&'],
  ])('bounds %s, with the prefix left outside', (command, prefix) => {
    const bounded = boundedRewrite(command);

    expect(bounded).not.toBeNull();
    expect(bounded.command.startsWith(prefix)).toBe(true);
    // The wrapper begins straight after it, so the prefix runs in the caller's
    // own shell rather than inside the subshell.
    expect(bounded.command.slice(prefix.length).trim().startsWith('(')).toBe(
      true
    );
  });

  it.each([
    ['cd /tmp\nnpm test'],
    ['export FOO=1\nnpm test'],
    ['cd a\ncd b\nmake'],
    ['cd packages/api && npm test'],
    ['set -euo pipefail; npm test'],
  ])('emits shell that actually parses: %j', (command) => {
    // A NEWLINE SEPARATOR IS WHITESPACE, and that is the whole bug. `&&`, `||`
    // and `;` survive the prefix's trim because they are not whitespace, so the
    // caller's `${prefix} ` join stays valid. A newline does not: `cd /tmp\nnpm
    // test` trimmed to `cd /tmp` and emitted `cd /tmp ( ... )`, a syntax error
    // on the one path whose entire promise is that bounding never changes what
    // the command does.
    //
    // ASSERTED AGAINST THE SHELL, not against a prefix string. Every other test
    // in this block checks that the output STARTS WITH some prefix and that a
    // `(` follows -- and `cd /tmp ( ...` satisfies both while being unrunnable.
    // Only bash itself can tell those apart.
    const bounded = boundedRewrite(command);
    expect(bounded).not.toBeNull();
    expect(() =>
      execFileSync(BASH, ['-n', '-c', bounded.command], { stdio: 'pipe' })
    ).not.toThrow();
  });

  it('a comment with an apostrophe does not hide the cd after it', () => {
    // The apostrophe in `API's` opened a quote that never closed, so the `cd`
    // was read as part of the comment and wrapped inside the subshell, where
    // it no longer moves the caller's working directory.
    const original = "# Run the API's tests\ncd /tmp && echo ran";
    const bounded = boundedRewrite(original);
    expect(bounded).not.toBeNull();
    expect(bounded.command.indexOf('cd /tmp')).toBeLessThan(bounded.command.indexOf('('));
    expect(() =>
      execFileSync(BASH, ['-n', '-c', bounded.command], { stdio: 'pipe' })
    ).not.toThrow();
    const bare = run(`${original}\npwd`).stdout.trim().split('\n').pop();
    const after = run(`${bounded.command}\npwd`).stdout.trim().split('\n').pop();
    expect(after).toBe(bare);
  });

  it.each([["cd /tmp # it's here\necho ran"], ['cd /tmp # note && echo ran']])(
    'a trailing comment on the cd never breaks the command: %j',
    (command) => {
      const bounded = boundedRewrite(command);
      if (bounded === null) return;
      expect(() =>
        execFileSync(BASH, ['-n', '-c', bounded.command], { stdio: 'pipe' })
      ).not.toThrow();
      expect(run(bounded.command).stdout).toContain('ran');
    }
  );

  it('leaves the working directory where the unbounded command would', () => {
    // The whole reason these were refused: this client's Bash tool persists the
    // cwd between calls, and a `cd` inside the subshell would not.
    const original = 'cd /tmp && echo ran';

    const bare = run(`${original}\npwd`).stdout.trim().split('\n').pop();
    const bounded = run(`${boundedRewrite(original).command}\npwd`)
      .stdout.trim()
      .split('\n')
      .pop();

    expect(bounded).toBe(bare);
  });

  it.each([
    ['set -o pipefail; false | true', 1],
    ['cd /tmp && exit 7', 7],
    ['cd /tmp && echo fine', 0],
    // `&&` still means "only if the first succeeded".
    ['cd /no/such/dir && echo never', 1],
    ['export A=1; sh -c "exit 3"', 3],
  ])('%s still exits %i', (command, status) => {
    expect(run(command).status).toBe(status);
    expect(run(boundedRewrite(command).command).status).toBe(status);
  });

  it('still bounds the output it was hoisted for', () => {
    // Big enough to exceed the bound, which is now the client's own 30,000 cap
    // rather than 8,000 -- below that we deliberately leave output alone,
    // because cutting harder than the host is what drove the model to re-run.
    const command =
      'cd /tmp && for i in $(seq 1 6000); do echo "line $i padding"; done';

    const bare = run(command).stdout.length;
    const bounded = run(boundedRewrite(command).command).stdout.length;

    expect(bare).toBeGreaterThan(30_000);
    expect(bounded).toBeLessThanOrEqual(30_000);
  });
});

describe('commands whose point is to change the shell itself', () => {
  // The wrapper runs the command in `( ... )` so the pipefail restore stays
  // local, and that same containment discards whatever the command meant to
  // set. This client's Bash tool persists the working directory between calls,
  // so a bounded `cd` leaves the NEXT command in the old directory with nothing
  // to explain it.
  it.each([
    ['npm test; cd ..'],
    // `builtin` and `command` both run a builtin in the CURRENT shell, so
    // these change the caller's directory exactly as a bare `cd` does while
    // sailing past a guard anchored on the word.
    // `set` and `shopt` were once left out of this list, on the grounds that
    // their scope is the command they precede. True, and beside the point:
    // unbounded, `set -e` ALSO outlives that command and applies to the
    // caller's later calls, and bounded it does not.
    ['FOO=1'],
    // The mutation is at the END, where hoisting cannot help without
    // reordering the command.
    ['npm test && export X=1'],
    // A group whose end the segment split cannot see.
    ['(cd a && npm test)'],
  ])('refuses to bound %s', (command) => {
    expect(boundedRewrite(command)).toBeNull();
  });

  it.each([
    // An assignment ATTACHED to a command never outlived that command anyway.
    ['CI=1 npm test'],
    // A `; cd` inside a quoted argument is data, not a statement.
    ["npm test -- -t 'stops; cd away'"],
    // And the words must be matched as commands, not found anywhere: these two
    // contain `cd` and `export` and mutate nothing.
    ['make cdrom'],
    ['grep -n export src/a.ts'],
    // The prefixes themselves mutate nothing, and `cd-report` is not `cd`.
    ['command npm test'],
    ['builtin echo hi; npm test'],
    ['cd-report && npm test'],
  ])('still bounds %s', (command) => {
    expect(boundedRewrite(command)).not.toBeNull();
  });
});

describe('the configured bound is the bound', () => {
  // Both stages used to get floor(maxBytes / 2) with a floor of 1, which
  // overshoots on any odd value and DOUBLES it at the bottom: a configured
  // bound of 1 byte emitted two.
  it.each([[1], [2], [3], [7], [100], [101], [8000]])(
    'emits at most %i bytes when %i is configured',
    (maxBytes) => {
      const producer = 'for i in $(seq 1 3000); do echo "line $i"; done';
      const bounded = boundedRewrite(producer, { maxBytes });

      const out = run(bounded.command);

      expect(out.stdout.length).toBeLessThanOrEqual(maxBytes);
    }
  );

  it.each([true, false])('selects the available tail with gnutail present=%s', (hasGnuTail) => {
    const bin = mkdtempSync(join(tmpdir(), 'bounded-tail-'));
    try {
      for (const tool of hasGnuTail ? ['tail', 'gnutail'] : ['tail']) {
        writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s' "${tool} $*"\n`, { mode: 0o755 });
      }
      const { command } = boundedRewrite(':', { maxBytes: 10 });
      // Keep the wrapper's other utilities available while excluding the host's tail binaries.
      const setup = [
        'head_bin=$(command -v head)',
        'grep_bin=$(command -v grep)',
        'head() { "$head_bin" "$@"; }',
        'grep() { "$grep_bin" "$@"; }',
        'cd "$TEST_TAIL_BIN" || exit 1',
        'PATH="$PWD"',
      ].join('\n');
      const result = run(setup + '\n' + command, [], { TEST_TAIL_BIN: bin.replaceAll('\\', '/') });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe((hasGnuTail ? 'gnutail' : 'tail') + ' -c 5');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('keeps the exit status when the tail stage has no bytes to take', () => {
    // A zero-byte tail cannot simply be dropped. A bare `head -c N` exits as
    // soon as it has its bytes and SIGPIPEs the producer, which under pipefail
    // reports 141 -- the status-masking this wrapper exists to avoid.
    const bounded = boundedRewrite('exit 3', { maxBytes: 1 });

    expect(run(bounded.command).status).toBe(3);
  });
});

describe('follow mode in commands that are not tail', () => {
  // For a streamer the wrapper is strictly WORSE than no wrapper: unwrapped the
  // model receives output until the client timeout, wrapped it receives nothing
  // and the timeout is spent anyway.
  it.each([
    ['journalctl -f'],
    ['journalctl --follow -u nginx'],
    ['docker logs -f web'],
    ['docker compose logs -f'],
    ['kubectl logs -f pod/api'],
    ['kubectl logs --follow deploy/api'],
    ['pm2 logs -f'],
    ['adb logcat -f'],
  ])('refuses to bound %s', (command) => {
    expect(boundedRewrite(command)).toBeNull();
  });

  it.each([
    // The same programs without the follow flag terminate, so they keep the bound.
    ['docker logs web'],
    ['kubectl logs pod/api'],
    ['journalctl -u nginx -n 500'],
  ])('still bounds %s', (command) => {
    expect(boundedRewrite(command)).not.toBeNull();
  });
});

describe('watch mode, which a bound would turn into a hang', () => {
  // A word-boundary pattern needs a word boundary AFTER the word, so it caught --watch and
  // missed --watchAll. That was harmless while only would-be refusals were
  // bounded; now that test runners are bounded on sight, a watch run reaches
  // the bound routinely, and `tail -c` cannot emit until an EOF that never comes.
  it.each([
    ['npm test -- --watch'],
    ['npx jest --watchAll'],
    ['npx jest --watch-all'],
    ['vitest -w'],
    ['vitest watch'],
  ])('refuses to bound %s', (command) => {
    expect(boundedRewrite(command)).toBeNull();
  });

  it.each([
    ['npm test -- -i'],
    ['vitest run'],
    // `watcher` is not `watch`: widening the guard must not cost the bound on
    // an ordinary run that merely names a file.
    ['npm test src/watcher.test.ts'],
  ])('still bounds %s', (command) => {
    expect(boundedRewrite(command)).not.toBeNull();
  });
});

describe('which commands are worth bounding at all', () => {
  // The bound shipped applied only where a REFUSAL would otherwise have
  // happened, and a test run is never refused -- so the family it was built for
  // never reached it. These are the runners that reach it now.
  it.each([
    ['npm test'],
    ['npx jest tests/hooks'],
    ['pytest -q'],
    ['cargo test'],
    ['go test ./...'],
    ['dotnet test'],
    ['npm run build'],
    ['make'],
    ['tsc --noEmit'],
    ['eslint src'],
    ['CI=1 npm test'],
    ['npm run build && npm test'],
    ['sudo make install'],
  ])('bounds %s', (command) => {
    expect(isOutputHeavy(command)).toBe(true);
  });

  it.each([
    ['git status'],
    ['cat README.md'],
    ['git show HEAD'],
    ['git log --oneline'],
    // THE THREE THAT A `\b` PATTERN GOT WRONG, and each would have been
    // silently truncated: the words appear in a string, in a filename, and as
    // an argument -- never as the command being run.
    ['echo "run npm test"'],
    ['ls src/jest-helpers.ts'],
    ['grep -n make Makefile'],
    ['cat Makefile'],
  ])('leaves %s alone', (command) => {
    expect(isOutputHeavy(command)).toBe(false);
  });
});
