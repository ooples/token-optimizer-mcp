"""Install one campaign arm into a fresh Codex HOME. Runs with Docker --network none.

Mounted read-only at /agent beside arms.py, audit_command.py and local_process.py.
The HOME lives on /agent-home (a per-attempt volume the agent turn reuses) and the
task workspace on /workspace, so project-scoped installs land where the agent
works. Every hook a product installs is wrapped by audit_command.py, preserving
the vendor command; the agent turn later copies the receipts out.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys

sys.path.insert(0, '/agent')
from arms import CODEX_HOOK_TIMEOUT_SECONDS, INSTALL, SETUP_IS_PROBE, extract_native, prepare_home, product_env, setup_commands  # noqa: E402
from local_process import run as run_local  # noqa: E402

ROOT = Path('/agent-home')
HOME = ROOT / 'home'
BIN = ROOT / 'bin'
AUDIT = ROOT / 'hook-audit.jsonl'
WORKSPACE = Path('/workspace')
# First-party arms: the package directory each derived agent image installs.
FIRST_PARTY = {'candidate': Path('/opt/arms/candidate/node_modules/@ooples/token-optimizer-mcp'),
               'master': Path('/opt/arms/master/node_modules/@ooples/token-optimizer-mcp')}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def first_party(arm, env, steps):
    product = FIRST_PARTY[arm]
    hooks = HOME / '.codex' / 'hooks'
    command = ['node', str(product / 'src/scripts/install-client-hooks.mjs'), '--client', 'codex', '--dest', str(hooks)]
    done = run_local(command, env=env, text=True, timeout=120)
    steps.append({'command': command, 'returncode': done.returncode, 'stdout': done.stdout, 'stderr': done.stderr})
    if done.returncode:
        return
    manifest = json.loads((hooks / 'hooks.json').read_text())
    for groups in manifest['hooks'].values():
        for group in groups:
            for hook in group['hooks']:
                entry = hook['command'].split('/')[-1].rstrip('"')
                hook['command'] = f'node "{hooks / entry}"'
                hook.pop('commandWindows', None)
    (HOME / '.codex' / 'hooks.json').write_text(json.dumps(manifest, indent=2) + '\n')
    (HOME / '.codex' / 'AGENTS.md').write_bytes((product / 'src/integrations/AGENTS.md').read_bytes())
    env_file = ROOT / 'arm-env.json'
    package = json.loads((product / 'package.json').read_text())
    runtime = product.parents[2] / 'runtime'
    served = runtime / 'versions' / package['version'] / 'node_modules' / '@ooples' / 'token-optimizer-mcp'
    if json.loads((served / 'package.json').read_text())['version'] != package['version']:
        raise RuntimeError(f'{arm}: seeded runtime does not hold {package["version"]}')
    # The launcher serves the seeded copy of this arm; the pin forbids any refresh or install.
    arm_env = {'TOKEN_OPTIMIZER_HOME': str(HOME / '.token-optimizer'),
               'TOKEN_OPTIMIZER_STATE_DIR': str(HOME / '.token-optimizer' / 'hook-state'),
               'TOKEN_OPTIMIZER_RUNTIME': str(runtime),
               'TOKEN_OPTIMIZER_VERSION': package['version']}
    env_file.write_text(json.dumps(arm_env))
    # Codex starts MCP servers with a whitelisted environment, so the hooks get
    # arm_env through env.json and the server through its own env table.
    with (HOME / '.codex' / 'config.toml').open('a') as config:
        config.write('\n'.join(['[mcp_servers.token-optimizer]', 'command = "node"',
                                f'args = ["{product}/src/plugin/launch.mjs"]', 'required = true',
                                'startup_timeout_sec = 60', 'tool_timeout_sec = 120',
                                'env = { ' + ', '.join(f'{k} = {json.dumps(v)}' for k, v in arm_env.items()) + ' }'])
                     + '\n')
    provenance = product.parents[2] / 'provenance.json'
    steps.append({'package': package['name'], 'version': package['version'],
                  'provenance': json.loads(provenance.read_text()) if provenance.exists() else None})


def instrument():
    """Wrap every installed command hook with the audit recorder; return receipts."""
    receipts = []
    for scope in [HOME / '.codex', HOME / '.agents', WORKSPACE / '.codex', WORKSPACE / '.agents']:
        if not scope.exists():
            continue
        for path in sorted(scope.rglob('hooks.json')):
            original = digest(path)
            manifest = json.loads(path.read_text())
            for groups in manifest.get('hooks', {}).values():
                for group in groups:
                    for hook in group.get('hooks', []):
                        if hook.get('type') == 'command':
                            encoded = base64.b64encode(hook['command'].encode()).decode()
                            # The hook keeps its own timeout; Codex's default applies when it sets none.
                            limit = hook.get('timeout') or CODEX_HOOK_TIMEOUT_SECONDS
                            hook['command'] = (f'python3 /agent/audit_command.py {shlex.quote(encoded)} '
                                               f'{shlex.quote(str(AUDIT))} {float(limit):g}')
            path.write_text(json.dumps(manifest))
            receipts.append({'path': str(path), 'originalSha256': original, 'instrumentedSha256': digest(path)})
    return receipts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--arm', required=True)
    args = parser.parse_args()
    if any(line.split()[1] == '00000000' for line in Path('/proc/net/route').read_text().splitlines()[1:] if line.split()):
        raise RuntimeError('Arm setup must run with Docker --network none')
    HOME.mkdir(parents=True)
    built = extract_native(BIN)
    env = product_env(args.arm, HOME, BIN, os.environ)
    steps = []
    if args.arm in FIRST_PARTY:
        prepare_home('control', HOME, WORKSPACE, env)
        first_party(args.arm, env, steps)
    elif args.arm != 'control':
        if args.arm not in INSTALL and args.arm not in SETUP_IS_PROBE:
            raise ValueError('Unknown arm')
        prepare_home(args.arm, HOME, WORKSPACE, env)
        for command in setup_commands(args.arm, with_probes=False):
            try:
                done = run_local(command, cwd=WORKSPACE, env=env, text=True, timeout=180)
                steps.append({'command': command, 'returncode': done.returncode,
                              'stdout': done.stdout[-4000:], 'stderr': done.stderr[-4000:]})
            except (OSError, subprocess.TimeoutExpired) as error:
                steps.append({'command': command, 'error': str(error)})
    else:
        prepare_home('control', HOME, WORKSPACE, env)
    if args.arm == 'ponytail':
        env.pop('CLAUDE_PLUGIN_ROOT', None)
    failed = [s for s in steps if s.get('error') or s.get('returncode', 0)]
    receipt = {'arm': args.arm, 'steps': steps, 'failedSteps': len(failed),
               'hookInstrumentation': instrument(),
               'sourceBuiltArtifacts': [r for r in built if r['name'] == args.arm],
               'configuration': {str(p.relative_to(ROOT)): digest(p) for p in sorted(HOME.rglob('*'))
                                 if p.is_file() and p.suffix in ['.json', '.toml', '.md'] and p.stat().st_size < 200000},
               'network': 'none', 'modelCalls': 0}
    keep = {k: env[k] for k in ['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'PATH', 'CI',
                                 'TOKENADE_NO_AUTO_UPDATE', 'TOKENADE_ALLOW_ROOT', 'DO_NOT_TRACK'] if k in env}
    extra = ROOT / 'arm-env.json'
    if extra.exists():
        keep.update(json.loads(extra.read_text()))
    (ROOT / 'env.json').write_text(json.dumps(keep, indent=2))
    print(json.dumps(receipt))
    # A product that did not install is not the product under test.
    return 3 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
