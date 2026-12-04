"""Compare each paid candidate's recorded latest version with what its source publishes now.

Read-only and credential-free: public GitHub release, npm and PyPI metadata. A paid
comparison must run the products' current integrations, so every drift found here
is requalified before dispatch rather than silently carried forward.
"""
import argparse
import json
from pathlib import Path
import re
import urllib.request

CANDIDATES = {'codex-candidate', 'codex-mcp-candidate', 'blocked'}


def fetch_json(url):
    request = urllib.request.Request(url, headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'qualification-drift'})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def latest_from(source, fetch=fetch_json):
    """The version a recorded `versionSource` publishes today, or raises."""
    github = re.match(r'https://github\.com/([^/]+/[^/]+)/releases/(latest|tag/(.+))$', source or '')
    if github:
        repo, kind, tag = github.group(1), github.group(2), github.group(3)
        if kind == 'latest':
            return fetch(f'https://api.github.com/repos/{repo}/releases/latest')['tag_name']
        # A tag-specific source names a release series by prefix (tokf-v0.2.54 -> tokf-v).
        prefix = re.match(r'(.*?)\d', tag).group(1)
        tags = [r['tag_name'] for r in fetch(f'https://api.github.com/repos/{repo}/releases?per_page=100')
                if r['tag_name'].startswith(prefix) and not r.get('prerelease') and not r.get('draft')]
        if not tags:
            raise ValueError(f'no {prefix}* release')
        return tags[0]
    if re.match(r'https://api\.github\.com/repos/[^/]+/[^/]+/commits\?per_page=1$', source or ''):
        return fetch(source)[0]['sha']
    if (source or '').startswith('https://registry.npmjs.org/'):
        return fetch(source)['version']
    if (source or '').startswith('https://pypi.org/pypi/'):
        return fetch(source)['info']['version']
    raise ValueError('unsupported version source')


def version_of(label):
    """The comparable part of a label: `tokf-v0.2.54` and `catalog-types-v0.2.54` are both 0.2.54."""
    match = re.search(r'\d+(?:\.\d+)+', str(label))
    return match.group(0) if match else str(label)


def drift(matrix, dispositions, fetch=fetch_json):
    rows = []
    decisions = dispositions['entries']
    for entry in matrix['entries']:
        if decisions[entry['name']]['decision'] not in CANDIDATES:
            continue
        # A source-pinned product is identified by its commit; the others by version.
        commits = 'commits?per_page=1' in (entry.get('versionSource') or '')
        recorded = entry.get('head') if commits else entry.get('latestPackage') or entry.get('release') or entry.get('pin')
        try:
            current, error = latest_from(entry.get('versionSource'), fetch), None
        except Exception as exc:  # recorded per product; one failure is not the whole check
            current, error = None, f'{type(exc).__name__}: {exc}'
        rows.append({'name': entry['name'], 'recorded': recorded, 'current': current,
                     'drifted': current is not None and version_of(current) != version_of(recorded),
                     'source': entry.get('versionSource'), 'error': error})
    return rows


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    here = Path(__file__).parent
    load = lambda name: json.loads((here / name).read_text(encoding='utf-8-sig'))
    rows = drift(load('current-matrix.json'), load('paid-dispositions.json'))
    args.output.write_text(json.dumps(rows, indent=2) + '\n', encoding='utf-8')
    for row in rows:
        if row['drifted'] or row['error']:
            print(f"{row['name']}: {row['recorded']} -> {row['current'] or row['error']}")
