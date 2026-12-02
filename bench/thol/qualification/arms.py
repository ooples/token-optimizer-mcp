"""How each field product is installed into a fresh Codex HOME.

Shared by the network-denied qualification probe (probe.py) and the paid
campaign's arm setup (agent/arm_setup.py), so a product is measured exactly as
it was qualified. Nothing here reads credentials or touches the network.
"""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile

# Codex's own limit for a command hook that sets no `timeout`; the audit wrapper keeps either.
CODEX_HOOK_TIMEOUT_SECONDS = 600

# Version/help probes run before installation during qualification only.
PROBES = {
    'cartoon': [['--version'], ['--help'], ['setup', '--help']],
    'lm-resizer': [['--version'], ['init-native-hooks', '--help'], ['install', '--help']],
    'trs': [['--version'], ['init', '--help']],
    'tokf': [['--version'], ['hook', 'install', '--help']],
    'memphis': [['--version'], ['init', '--help']],
    'token-optimizer': [['--version'], ['--help']],
    'talk-tight': [['add', '/opt/qualification-vendor/talk-tight', '--skill', 'talk-tight', '-a', 'codex', '--yes', '-g']],
    'rtk': [['--version'], ['init', '--help']],
    'squeez': [['--version'], ['setup', '--help']],
    'edgee': [['--version'], ['--help']],
    'lean-ctx': [['--version'], ['onboard', '--help']],
    'codegraph': [['--version'], ['install', '--help']],
    'graphify': [['--version'], ['install', '--help']],
    'headroom': [['--version'], ['wrap', '--help']],
    'code-review-graph': [['--version'], ['install', '--help']],
    'tokenade': [['--version'], ['install', '--help']],
    'cto': [['--version'], ['init', '--help']],
    'tokenjuice': [['--version'], ['help']],
    'claude-mem': [['--help']],
    'caveman': [['--help']],
    'ponytail': [['plugin', 'marketplace', 'add', '/opt/qualification-vendor/ponytail', '--json'],
                 ['plugin', 'add', 'ponytail@ponytail', '--json']],
    'token-saving-hooks-codex': [['--global']],
}

# The documented Codex installation of each product.
INSTALL = {
    'rtk': [['init', '-g', '--codex']],
    'squeez': [['setup', '--host=codex']],
    'lean-ctx': [['onboard', '--agents', 'codex', '--yes']],
    'codegraph': [['install', '--target', 'codex', '--location', 'global', '--yes', '--init']],
    'graphify': [['install', '--project', '--platform', 'codex']],
    'code-review-graph': [['install', '--platform', 'codex', '--yes'], ['build']],
    'tokenade': [['install', '--only', 'codex', '--yes']],
    'tokenjuice': [['install', 'codex']],
    'cto': [['init', '--yes', '--hooks']],
    'claude-mem': [['install', '--ide', 'codex-cli', '--setup', 'defer', '--no-auto-start']],
    'caveman': [['--only', 'codex', '--with-init']],
    'tokf': [['hook', 'install', '--tool', 'codex', '--global']],
    'memphis': [['init', '.', '--agent', 'codex', '--ticketing', 'none']],
    'lm-resizer': [['init-native-hooks', '--client', 'codex', '--json'],
                   ['install', '--client', 'codex', '--scope', 'global']],
    'token-optimizer': [['install']],
    'trs': [['init', 'codex', '--global']],
}

EXECUTABLES = {
    'talk-tight': ['skills'],
    'memphis': ['pyra'],
    'caveman': ['node', '/opt/qualification-vendor/caveman/installer/install.js'],
    'ponytail': ['codex'],
    'token-saving-hooks-codex': ['node', '/opt/qualification-vendor/token-saving-hooks-codex/setup.js'],
}

# Products whose whole documented Codex setup is their probe list (plugins, skills).
SETUP_IS_PROBE = {'talk-tight', 'ponytail', 'token-saving-hooks-codex'}


def extract_native(binary_dir, native=Path('/native'), built=Path('/native-built')):
    """Copy every digest-checked native artifact into binary_dir; return source-built receipts."""
    binary_dir.mkdir(parents=True, exist_ok=True)
    for artifact in json.loads((native / 'verified.json').read_text()):
        path = native / artifact['file']
        if hashlib.sha256(path.read_bytes()).hexdigest() != artifact['sha256']:
            raise ValueError('Native artifact digest changed')
        executable = artifact.get('executable', artifact['name'])
        if path.name.endswith(('.tar.gz', '.tgz')):
            with tarfile.open(path) as archive:
                member = next(m for m in archive.getmembers() if m.isfile() and Path(m.name).name == executable)
                (binary_dir / executable).write_bytes(archive.extractfile(member).read())
        else:
            shutil.copyfile(path, binary_dir / executable)
        (binary_dir / executable).chmod(0o755)
    receipts = []
    if (built / 'verified.json').exists():
        receipts = json.loads((built / 'verified.json').read_text())
        for artifact in receipts:
            path = built / artifact['file']
            if hashlib.sha256(path.read_bytes()).hexdigest() != artifact['sha256']:
                raise ValueError('Source-built artifact digest changed')
            shutil.copyfile(path, binary_dir / artifact['name'])
            (binary_dir / artifact['name']).chmod(0o755)
    return receipts


def product_env(product, home, binary_dir, base):
    """The environment a product is installed and run under, rooted at home."""
    env = dict(base, HOME=str(home), CODEX_HOME=str(home / '.codex'),
               CLAUDE_CONFIG_DIR=str(home / '.claude'), XDG_CONFIG_HOME=str(home / '.config'),
               PATH=str(binary_dir) + ':' + base['PATH'], CI='1',
               TOKENADE_NO_AUTO_UPDATE='1', TOKENADE_ALLOW_ROOT='0', DO_NOT_TRACK='1', NPM_CONFIG_OFFLINE='true')
    if product == 'ponytail':
        env['CLAUDE_PLUGIN_ROOT'] = '/opt/qualification-vendor/ponytail'
    if product in ['caveman', 'ponytail']:
        env['GIT_ALLOW_PROTOCOL'] = 'file:https'
    return env


def prepare_home(product, home, workspace, env):
    """Pre-installation state the documented installers expect."""
    (home / '.codex').mkdir(parents=True, exist_ok=True)
    (home / '.claude').mkdir(parents=True, exist_ok=True)
    if product == 'token-optimizer':
        # The documented auto-installer detects Codex through AGENTS.md.
        (home / '.codex/AGENTS.md').write_text('# Local Codex fixture\n')
    if product in ['caveman', 'ponytail']:
        upstream = {'caveman': 'JuliusBrussee/caveman', 'ponytail': 'DietrichGebert/ponytail'}[product]
        subprocess.run(['git', 'config', '--global', f'url.file:///opt/qualification-git/{product}.insteadOf',
                        'https://github.com/' + upstream], env=env, check=True)
        subprocess.run(['git', 'config', '--global', '--add', f'url.file:///opt/qualification-git/{product}.insteadOf',
                        'https://github.com/' + upstream + '.git'], env=env, check=True)
        subprocess.run(['git', 'config', '--global', '--add', 'safe.directory',
                        f'/opt/qualification-git/{product}'], env=env, check=True)


def setup_commands(product, *, with_probes):
    """Commands, in order, that install product (optionally after its probes)."""
    steps = (PROBES.get(product, []) if with_probes or product in SETUP_IS_PROBE else []) + INSTALL.get(product, [])
    return [EXECUTABLES.get(product, [product]) + args for args in steps]
