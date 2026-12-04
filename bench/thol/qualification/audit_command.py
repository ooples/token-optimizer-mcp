"""Record a vendor hook invoked by the real client; preserve its command/output.

The hook runs as Codex would run it: under the hook's own timeout (argv[3], the
manifest's `timeout` or Codex's default), and only the hook's exit is awaited.
Output goes to files rather than pipes, so a worker or daemon the hook starts in
the background neither blocks the receipt nor is killed when the hook succeeds.
Only a hook that overruns its timeout has its process group killed.
"""
import base64
import json
import os
import signal
import subprocess
import sys
import tempfile

command = base64.b64decode(sys.argv[1]).decode()
timeout = float(sys.argv[3])
payload = sys.stdin.read()
row = {'command': command, 'input': payload, 'timeoutSeconds': timeout}
with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
    try:
        process = subprocess.Popen(command, shell=True, stdin=subprocess.PIPE, stdout=stdout, stderr=stderr,
                                   start_new_session=True, env=os.environ)
        try:
            process.stdin.write(payload.encode())
            process.stdin.close()
        except BrokenPipeError:
            pass
        try:
            row['exit_code'] = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            row.update(exit_code=124, error=f'hook exceeded its {timeout:g} s timeout')
    except OSError as error:
        row.update(exit_code=124, error=str(error))
    stdout.seek(0)
    stderr.seek(0)
    row['stdout'] = stdout.read().decode(errors='replace')
    row['stderr'] = stderr.read().decode(errors='replace') + (row['error'] if 'error' in row else '')
file = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
try:
    os.write(file, (json.dumps(row) + '\n').encode())
finally:
    os.close(file)
sys.stdout.write(row['stdout'])
sys.stderr.write(row['stderr'])
raise SystemExit(row['exit_code'])
