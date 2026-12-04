"""Paid Codex campaign across admitted arms, with a hard estimated-cost cap.

    python paid_campaign.py plan --output DIR --arms control,candidate,master,rtk,... --reps 2
    python paid_campaign.py run --output DIR --rehearsal          # no model calls, --network none
    python paid_campaign.py run --output DIR --auth PATH --budget-usd 100

Each attempt is five supervised Docker stages: workspace preparation and grading
in the grader image (which holds the truth), arm setup and the agent turn in the
agent image (which never sees it). Setup is always network-denied; only the paid
agent turn gets a provider route. The plan, images, native artifacts and scripts
are fingerprinted when planned and re-checked on every run, so a resumed campaign
cannot silently change what it measures.

Spending: every paid turn reserves RESERVATION_CREDITS before dispatch, and the
lifecycle ledger refuses a turn whose reservation would cross the cap. Measured
usage is priced with the rate card. An attempt with unknown usage is charged its
reservation and stops the segment; failures are never retried automatically.
A later `run` starts a new reviewed segment that skips every attempted key and
gets only the budget left after all earlier segments.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import random
import subprocess
import sys

from docker_stage import execute
from lifecycle import Lifecycle, nonnegative
from workspace_evidence import verify_archive

HERE = Path(__file__).resolve().parent
RIG = HERE.parent
RATE_CARD = RIG / 'campaigns/610-codex-board/rate-card.json'
LOCAL_TASKS = ['code-explain-scheduler-py', 'code-unknown-totals-py']
# Above the largest of the 170 measured 610 turns (4.98 credits) by a factor of 2.4.
RESERVATION_CREDITS = 12.0
# Standard Codex pricing: $2 / $0.10 / $10 per million tokens = 50 / 2.5 / 250 credits.
CREDITS_PER_USD = 25.0
AGENT_FILES = ['agent/arm_setup.py', 'agent/agent_turn.py', 'arms.py', 'audit_command.py', 'local_process.py', 'mock_codex.py']


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def image_id(image):
    return subprocess.check_output(['docker', 'image', 'inspect', image, '--format', '{{.Id}}'], text=True).strip()


def credits_for(usage, rates):
    keys = ['input_tokens', 'cached_input_tokens', 'output_tokens']
    if not isinstance(usage, dict) or any(type(usage.get(k)) is not int or usage[k] < 0 for k in keys):
        return None
    if usage['cached_input_tokens'] > usage['input_tokens']:
        return None
    return ((usage['input_tokens'] - usage['cached_input_tokens']) * rates['uncached'] +
            usage['cached_input_tokens'] * rates['cached'] + usage['output_tokens'] * rates['output']) / 1e6


def identities(args):
    files = {name: digest(HERE / name) for name in AGENT_FILES + ['task_stage.py', 'workspace_evidence.py',
                                                                  'docker_stage.py', 'lifecycle.py', 'paid_campaign.py']}
    return {'agentImage': image_id(args.agent_image), 'graderImage': image_id(args.grader_image),
            'fixtureVolume': args.fixture_volume, 'native': digest(Path(args.native) / 'verified.json'),
            'nativeBuilt': digest(Path(args.native_built) / 'verified.json'), 'files': files,
            'rateCard': json.loads(RATE_CARD.read_text())}


def order(arms, tasks, reps, seed):
    """Blocks of (rep, task) holding every arm, so a budget stop leaves whole paired blocks."""
    rows = []
    for rep in range(1, reps + 1):
        rng = random.Random(f'{seed}:{rep}')
        block_tasks = list(tasks)
        rng.shuffle(block_tasks)
        for task in block_tasks:
            block_arms = list(arms)
            rng.shuffle(block_arms)
            rows += [{'arm': arm, 'task': task, 'rep': rep, 'key': f'{arm}__{task}__r{rep}'} for arm in block_arms]
    return rows


def plan(args):
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    tasks = list(json.loads((HERE / '610-evidence-contract.json').read_text())['tasks']) + LOCAL_TASKS
    arms = args.arms.split(',')
    if len(set(arms)) != len(arms) or 'control' not in arms or 'candidate' not in arms:
        raise ValueError('Arms must be distinct and include control and candidate')
    if not args.budget_usd > 0:
        raise ValueError('The plan needs a positive --budget-usd')
    frozen = {'schema': 'paid-codex-campaign/1', 'createdUTC': datetime.now(timezone.utc).isoformat(),
              'arms': arms, 'tasks': tasks, 'repetitions': args.reps, 'seed': args.seed,
              'model': 'gpt-6.1-sol', 'effort': 'high', 'client': 'codex-cli 0.169.0',
              'reservationCredits': RESERVATION_CREDITS, 'creditsPerUSD': CREDITS_PER_USD,
              'budgetUSD': args.budget_usd,
              'images': {'agent': args.agent_image, 'grader': args.grader_image},
              'mounts': {'native': str(Path(args.native).resolve()), 'nativeBuilt': str(Path(args.native_built).resolve())},
              'identities': identities(args), 'order': order(arms, tasks, args.reps, args.seed)}
    (output / 'plan.json').write_text(json.dumps(frozen, indent=2) + '\n')
    print(json.dumps({'attempts': len(frozen['order']), 'arms': len(arms), 'tasks': len(tasks), 'reps': args.reps}))


def segments(output, prefix='segment'):
    """Paid segments are `segment-N`; rehearsals are `rehearsal-N` and never count as attempted or spent."""
    found = [p for p in output.glob(prefix + '-*') if p.is_dir() and p.name.split('-', 1)[1].isdigit()]
    return sorted(found, key=lambda p: int(p.name.split('-', 1)[1]))


def spent_before(output):
    """Known credits plus the reservation of every unknown-usage attempt, across earlier segments."""
    total, attempted = 0.0, set()
    for segment in segments(output):
        state = json.loads((segment / 'lifecycle.json').read_text())
        if state['active'] is not None:
            raise RuntimeError(f'{segment.name} has an interrupted attempt with unknown exposure; reconcile it first')
        for attempt in state['attempts']:
            attempted.add(attempt['key'].split(':')[0])
            total += attempt['credits'] if nonnegative(attempt.get('credits')) else attempt['reservation']
    return total, attempted


def run(args):
    output = Path(args.output).resolve()
    frozen = json.loads((output / 'plan.json').read_text())
    args.agent_image, args.grader_image = frozen['images']['agent'], frozen['images']['grader']
    args.native, args.native_built = frozen['mounts']['native'], frozen['mounts']['nativeBuilt']
    args.fixture_volume = frozen['identities']['fixtureVolume']
    current = identities(args)
    if current != frozen['identities']:
        changed = [k for k in current if current[k] != frozen['identities'].get(k)]
        raise ValueError(f'Campaign inputs changed since planning: {changed}')
    paid = not args.rehearsal
    if paid and not args.auth:
        raise ValueError('A paid run needs --auth')
    if not paid and args.auth:
        raise ValueError('A rehearsal never mounts credentials')
    rates = frozen['identities']['rateCard']['creditsPerMillion']
    spent, attempted = spent_before(output)
    cap = cap_credits(frozen, args.budget_usd) if paid else 0
    if paid and spent >= cap:
        raise RuntimeError('No budget left')
    prefix = 'segment' if paid else 'rehearsal'
    if not paid:
        # A rehearsal exercises the plan from the start; it never skips paid work.
        attempted = set()
    segment = output / f'{prefix}-{len(segments(output, prefix)) + 1}'
    ledger = Lifecycle(segment, cap - spent if paid else 0)
    rows_file = output / ('rows.jsonl' if paid else 'rehearsal-rows.jsonl')
    grader, agent = frozen['identities']['graderImage'], frozen['identities']['agentImage']
    uid = subprocess.check_output(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'id', grader, '-u'], text=True).strip()
    gid = subprocess.check_output(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'id', grader, '-g'], text=True).strip()
    common = ['docker', 'run', '--rm', '--network', 'none']
    frozen_mount = ['-v', f'{args.fixture_volume}:/frozen:ro']
    helper = ['-v', f'{HERE}:/qualification:ro']
    agent_mounts = []
    for name in AGENT_FILES:
        agent_mounts += ['-v', f'{HERE / name}:/agent/{Path(name).name}:ro']
    native = ['-v', f'{args.native}:/native:ro', '-v', f'{args.native_built}:/native-built:ro']
    hardening = ['--user', f'{uid}:{gid}', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp']
    # The login lives in a private runner-owned copy for the run (never under a
    # segment, so never in evidence); a refresh Codex makes is written back to
    # --auth at the end so the operator's own login stays valid.
    private_auth = output / 'private-auth'
    if paid:
        private_auth.mkdir(exist_ok=True)
        (private_auth / 'auth.json').write_bytes(Path(args.auth).read_bytes())
    todo = [row for row in frozen['order'] if row['key'] not in attempted]
    if args.max_attempts:
        todo = todo[:args.max_attempts]
    completed = 0
    live = []
    try:
        for index, row in enumerate(todo):
            key = row['key']
            if paid and not block_fits(todo, index, ledger):
                ledger.stop('Remaining budget cannot reserve the next whole paired block')
                print(json.dumps({'stopped': 'budget for the next whole block', 'completed': completed}), flush=True)
                break
            directory = segment / 'runs' / key
            prepared = directory / 'prepared'
            evidence = directory / 'agent'
            prepared.mkdir(parents=True)
            evidence.mkdir()
            suffix = hashlib.sha256(f'{output}\0{segment.name}\0{key}'.encode()).hexdigest()[:20]
            volumes = {'workspace': 'campaign-workspace-' + suffix, 'home': 'campaign-home-' + suffix}
            for volume in volumes.values():
                if subprocess.run(['docker', 'volume', 'inspect', volume], capture_output=True).returncode == 0:
                    raise ValueError('Attempt volume already exists')
                subprocess.run(['docker', 'volume', 'create', volume], check=True, capture_output=True)
                live.append(volume)
            stage = lambda phase, command, **kw: execute(ledger, segment, f'{key}:{phase}', 'agent' if phase == 'turn' else
                                                       ('grading' if phase.startswith('grade') else 'setup'), command, **kw)
            staging = ['--mount', f'type=volume,source={volumes["workspace"]},target=/staging']
            stage('own', common + staging + ['--mount', f'type=volume,source={volumes["home"]},target=/home-volume',
                  '--user', '0:0', '--entrypoint', 'chown', grader, f'{uid}:{gid}', '/staging', '/home-volume'])
            preparation = json.loads(stage('prepare', common + frozen_mount + helper + staging +
                ['-v', f'{prepared}:/prepared', '--entrypoint', 'python3', grader, '/qualification/task_stage.py',
                 'prepare', '--task', row['task'], '--workspace', '/staging/workspace']).strip().splitlines()[-1])
            workspace = ['--mount', f'type=volume,source={volumes["workspace"]},target=/workspace,volume-subpath=workspace']
            home = ['--mount', f'type=volume,source={volumes["home"]},target=/agent-home']
            setup = json.loads(stage('setup', common + hardening + workspace + home + agent_mounts + native +
                ['-w', '/workspace', '--entrypoint', 'python3', agent, '/agent/arm_setup.py', '--arm', row['arm']],
                timeout=600).strip().splitlines()[-1])
            (directory / 'setup.json').write_text(json.dumps(setup, indent=2) + '\n')
            timeout = int(preparation['timeoutSeconds'])
            turn_command = ['docker', 'run', '--rm', '--network', 'bridge' if paid else 'none', '--interactive'] + \
                hardening + workspace + home + agent_mounts + ['-v', f'{evidence}:/evidence', '-w', '/workspace']
            if paid:
                turn_command += ['-v', f'{private_auth}:/run/codex-auth']
            turn_command += ['--entrypoint', 'python3', agent, '/agent/agent_turn.py',
                             '--mode', 'paid' if paid else 'rehearsal', '--timeout', str(timeout)]

            def account(_logs):
                turn = json.loads((evidence / 'turn.json').read_text())
                return 0 if turn['syntheticUsage'] else credits_for(turn['usage'], rates)
            stage('turn', turn_command, input=(prepared / 'prompt.txt').read_bytes(), timeout=timeout + 120,
                  network='bridge' if paid else 'none', reservation=RESERVATION_CREDITS if paid else 0,
                  account=account if paid else None)
            turn = json.loads((evidence / 'turn.json').read_text())
            if not paid and not (turn['turnCompleted'] and turn['mockRequests']):
                # The mock always answers, so an incomplete rehearsal turn is a broken arm or pipeline.
                raise ValueError(f'Rehearsal turn did not complete against the mock: exit {turn["exitCode"]}')
            answer = evidence / 'answer.txt'
            (prepared / 'answer.txt').write_bytes(answer.read_bytes() if answer.exists() else b'')
            stage('retain', common + helper + staging + ['-v', f'{directory}:/evidence', '--entrypoint', 'python3', grader,
                  '/qualification/task_stage.py', 'capture', '--task', row['task'], '--workspace', '/staging/workspace'])
            archive = verify_archive(directory / 'retained')
            scores = []
            for repetition in [1, 2]:
                graded = json.loads(stage(f'grade{repetition}', common + frozen_mount + helper +
                    ['-v', f'{directory / "retained"}:/retained:ro', '-v', f'{prepared}:/prepared:ro', '--entrypoint',
                     'python3', grader, '/qualification/task_stage.py', 'grade', '--task', row['task']]).strip().splitlines()[-1])
                if graded['verifierSha256'] != preparation['verifierSha256'] or graded['workspaceArchiveSha256'] != archive['archiveSha256']:
                    raise ValueError('Grader or retained input identity changed')
                scores.append(graded['score'])
            if scores[0] != scores[1]:
                raise ValueError('Independent regrading disagrees')
            while live:
                subprocess.run(['docker', 'volume', 'rm', live.pop()], check=True, capture_output=True)
            credits = credits_for(turn['usage'], rates) if paid else 0
            hooks = [json.loads(line) for line in (evidence / 'hooks.jsonl').read_text().splitlines()] \
                if (evidence / 'hooks.jsonl').exists() else []
            record = {**row, 'segment': segment.name, 'score': scores[0], 'turnCompleted': turn['turnCompleted'],
                      'turnFailed': turn['turnFailed'], 'timedOut': turn['timedOut'], 'usage': turn['usage'],
                      'estimatedCredits': credits, 'syntheticUsage': turn['syntheticUsage'],
                      'agentSeconds': turn['seconds'], 'setupFailedSteps': setup['failedSteps'],
                      'hookCalls': len(hooks), 'hookFailures': sum(1 for h in hooks if h.get('exit_code')),
                      'workspaceArchiveSha256': archive['archiveSha256'], 'promptSha256': preparation['promptSha256']}
            with rows_file.open('a', encoding='utf-8') as stream:
                stream.write(json.dumps(record) + '\n')
            completed += 1
            print(json.dumps({'completed': completed, 'of': len(todo), 'key': key, 'score': scores[0],
                              'credits': credits, 'spent': spent + ledger_known(ledger)}), flush=True)
        if ledger.state == 'running':
            ledger.complete(report_admitted=True)
    except Exception as error:
        if ledger.state != 'stopped':
            ledger.stop(f'{type(error).__name__}: {error}')
        print(json.dumps({'stopped': str(error)[:500], 'completed': completed}), flush=True)
        return 2
    finally:
        # A failed attempt's volumes go too; its evidence is already under the segment.
        for volume in live:
            subprocess.run(['docker', 'volume', 'rm', '-f', volume], capture_output=True)
        if paid:
            refreshed = (private_auth / 'auth.json').read_bytes()
            if refreshed != Path(args.auth).read_bytes():
                Path(args.auth).write_bytes(refreshed)
            (private_auth / 'auth.json').unlink()
    return 0


def cap_credits(frozen, budget_usd=None):
    """The plan's cap in credits. The cap is the plan's for every segment; a resumed run cannot raise it."""
    if budget_usd is not None and budget_usd != frozen['budgetUSD']:
        raise ValueError(f'The plan fixed the budget at ${frozen["budgetUSD"]:g}; --budget-usd may only restate it')
    return frozen['budgetUSD'] * frozen['creditsPerUSD']


def block_fits(todo, index, ledger):
    """At the first row of a (rep, task) block, whether every remaining arm in it can still be reserved."""
    block = (todo[index]['rep'], todo[index]['task'])
    if index and (todo[index - 1]['rep'], todo[index - 1]['task']) == block:
        return True
    needed = sum(1 for r in todo[index:] if (r['rep'], r['task']) == block) * RESERVATION_CREDITS
    return ledger_committed(ledger) + needed <= ledger.limit


def ledger_committed(ledger):
    """What the ledger counts against its limit: known credits, reservations for the rest."""
    return sum(a['credits'] if nonnegative(a.get('credits')) else a['reservation'] for a in ledger.attempts)


def ledger_known(ledger):
    return sum(a['credits'] for a in ledger.attempts if nonnegative(a.get('credits')))


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('plan')
    p.add_argument('--output', required=True)
    p.add_argument('--arms', required=True)
    p.add_argument('--reps', type=int, default=2)
    p.add_argument('--seed', default='614-paid-v1')
    p.add_argument('--agent-image', default='thol-agent:v2')
    p.add_argument('--grader-image', default='thol-codex:614-grader-v2')
    p.add_argument('--fixture-volume', default='thol-614-fixtures-v2')
    p.add_argument('--native', required=True)
    p.add_argument('--native-built', required=True)
    p.add_argument('--budget-usd', type=float, required=True)
    r = sub.add_parser('run')
    r.add_argument('--output', required=True)
    r.add_argument('--rehearsal', action='store_true')
    r.add_argument('--auth')
    r.add_argument('--budget-usd', type=float)
    r.add_argument('--max-attempts', type=int)
    args = parser.parse_args()
    return plan(args) if args.command == 'plan' else run(args)


if __name__ == '__main__':
    sys.exit(main() or 0)
