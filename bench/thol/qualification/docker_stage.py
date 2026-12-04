"""Supervise one Docker stage under the lifecycle ledger and clean up its owned container.

Every stage is network-denied unless the caller passes `network='bridge'`, which
only the paid agent turn does. A paid stage reserves its worst-case exposure
before dispatch and reports its measured credits afterwards through `account`;
unknown usage (`account` returning None) stops further dispatch.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import time

NETWORKS = ('none', 'bridge')


def execute(ledger, output, key, phase, command, *, input=None, timeout=900, network='none',
            reservation=0, account=None):
    if network not in NETWORKS:
        raise ValueError('Unknown stage network')
    if command[:2] != ['docker', 'run'] or command.count('--network') != 1 or command[command.index('--network') + 1] != network:
        raise ValueError('A stage must name exactly its declared Docker network')
    if network != 'none' and (account is None or reservation <= 0):
        raise ValueError('A networked stage needs a positive reservation and usage accounting')
    if (ledger.directory / 'STOP').exists():
        ledger.stop('Operator stop marker present before dispatch')
        raise InterruptedError('Stop requested')
    logs = Path(output) / 'attempts' / key.replace(':', '__')
    logs.mkdir(parents=True, exist_ok=False)
    name = 'qualification-stage-' + hashlib.sha256((str(Path(output).resolve()) + key).encode()).hexdigest()[:20]
    owned = command[:2] + ['--name', name] + command[2:]
    (logs / 'command.json').write_text(json.dumps({'container': name, 'command': owned, 'timeoutSeconds': timeout,
                                                   'network': network, 'reservation': reservation}, indent=2))
    ledger.begin(key, phase, reservation)
    process = None
    try:
        with (logs / 'stdout.bin').open('wb') as stdout, (logs / 'stderr.bin').open('wb') as stderr:
            process = subprocess.Popen(owned, stdin=subprocess.PIPE if input is not None else None, stdout=stdout, stderr=stderr)
            deadline = time.monotonic() + timeout
            pending = input.encode('utf-8') if isinstance(input, str) else input
            while True:
                if (ledger.directory / 'STOP').exists():
                    raise InterruptedError('Operator stop requested')
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('Stage deadline reached')
                try:
                    process.communicate(input=pending, timeout=min(2, remaining))
                    break
                except subprocess.TimeoutExpired:
                    pending = None
                    ledger.save('Stage still running; heartbeat only, not a delivered chat update')
        credits = account(logs) if account else 0
        ledger.finish(credits, infrastructure_ok=process.returncode == 0)
        if process.returncode:
            raise RuntimeError((logs / 'stderr.bin').read_text(encoding='utf-8', errors='replace')[-3000:])
        return (logs / 'stdout.bin').read_text(encoding='utf-8')
    except Exception:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()
        if ledger.active is not None:
            # Interrupted paid work has unknown exposure; free stages cost nothing.
            ledger.finish(None if network != 'none' else 0, infrastructure_ok=False)
        raise
    finally:
        # Killing the Docker CLI alone does not guarantee its container stopped.
        subprocess.run(['docker', 'rm', '--force', name], capture_output=True, timeout=20)
