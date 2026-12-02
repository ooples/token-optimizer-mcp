"""One Codex task turn in the arm HOME arm_setup.py prepared.

Paid mode reaches the provider with the operator's Codex login: the runner's
private copy is mounted at /run/codex-auth/, copied into the disposable HOME for
the turn only, and written back there if Codex refreshed it (a refresh may rotate
the refresh token, which would otherwise strand every later turn). Rehearsal mode requires Docker --network none and answers every
request from the loopback fixture in mock_codex.py, so it makes no model call.
Writes the transcript, answer, hook receipts and turn.json to /evidence.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

sys.path.insert(0, '/agent')
from mock_codex import provider_flags, serve  # noqa: E402

ROOT = Path('/agent-home')
EVIDENCE = Path('/evidence')
MODEL = 'gpt-6.1-sol'
EFFORT = 'high'
USAGE_KEYS = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']


def routed():
    return any(line.split()[1] == '00000000' for line in Path('/proc/net/route').read_text().splitlines()[1:] if line.split())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['paid', 'rehearsal'], required=True)
    parser.add_argument('--timeout', type=int, required=True)
    args = parser.parse_args()
    if [k for k in os.environ if k.endswith(('API_KEY', 'AUTH_TOKEN')) and os.environ[k]]:
        raise RuntimeError('Provider keys must not reach the agent environment')
    prompt = sys.stdin.buffer.read()
    env = dict(os.environ, **json.loads((ROOT / 'env.json').read_text()))
    codex_home = Path(env['CODEX_HOME'])
    auth = codex_home / 'auth.json'
    command = ['codex', 'exec', '--trust', '--json', '--dangerously-bypass-approvals-and-sandbox',
               '--dangerously-bypass-hook-trust', '-m', MODEL, '-c', f'model_reasoning_effort="{EFFORT}"',
               '-C', '/workspace', '-o', str(EVIDENCE / 'answer.txt')]
    server = None
    receipts = []
    if args.mode == 'rehearsal':
        if routed() or Path('/run/codex-auth').exists():
            raise RuntimeError('Rehearsal requires --network none and no credentials')
        server, receipts = serve('ls')
        command += provider_flags(server.server_port)
    else:
        if not routed():
            raise RuntimeError('A paid turn needs a provider route')
        shutil.copyfile('/run/codex-auth/auth.json', auth)
        os.chmod(auth, 0o600)
        original = auth.read_bytes()
    command.append('-')
    started = time.monotonic()
    turn = {'mode': args.mode, 'model': MODEL, 'effort': EFFORT, 'exitCode': None, 'timedOut': False}
    try:
        with (EVIDENCE / 'stdout.jsonl').open('wb') as stdout, (EVIDENCE / 'stderr.txt').open('wb') as stderr:
            try:
                done = subprocess.run(command, input=prompt, cwd='/workspace', env=env, stdout=stdout,
                                      stderr=stderr, timeout=args.timeout)
                turn['exitCode'] = done.returncode
            except subprocess.TimeoutExpired:
                turn['timedOut'] = True
    finally:
        # The login never outlives the turn, and never reaches the evidence.
        if args.mode == 'paid' and auth.exists() and auth.read_bytes() != original:
            staged = Path('/run/codex-auth/auth.json.tmp')
            staged.write_bytes(auth.read_bytes())
            staged.replace('/run/codex-auth/auth.json')
            turn['authRefreshed'] = True
        auth.unlink(missing_ok=True)
        if server:
            server.shutdown()
    turn['seconds'] = time.monotonic() - started
    events = []
    for line in (EVIDENCE / 'stdout.jsonl').read_text(encoding='utf-8', errors='replace').splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            continue
    usages = [e['usage'] for e in events if e.get('type') == 'turn.completed' and e.get('usage')]
    turn['turnCompleted'] = bool(usages)
    turn['turnFailed'] = any(e.get('type') == 'turn.failed' for e in events)
    turn['usage'] = {k: sum(u.get(k, 0) for u in usages) for k in USAGE_KEYS} if usages else None
    turn['syntheticUsage'] = args.mode == 'rehearsal'
    turn['mockRequests'] = receipts
    if (ROOT / 'hook-audit.jsonl').exists():
        shutil.copyfile(ROOT / 'hook-audit.jsonl', EVIDENCE / 'hooks.jsonl')
    (EVIDENCE / 'turn.json').write_text(json.dumps(turn, indent=2) + '\n')
    print(json.dumps({k: v for k, v in turn.items() if k != 'mockRequests'}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
