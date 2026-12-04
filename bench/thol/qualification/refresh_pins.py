"""Move drifted paid candidates to what their sources publish now, recording every change.

Inputs: version_drift.py output. Updates current-matrix.json, native-assets.json,
additional-native-assets.json and the qualification Dockerfile's package pins.
Release assets are locked with the digest GitHub publishes for each asset; an asset
without a published digest is refused rather than trusted unverified. Requalification
on the new versions is a separate, required step: a refreshed pin is not admission.
"""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import urllib.parse

from version_drift import fetch_json, version_of

HERE = Path(__file__).parent


def relock(lock, tag, fetch):
    """The same assets, by name pattern, from release `tag`, each with its published digest."""
    # A registry version and its GitHub tag may differ by a leading "v".
    release, tried = None, []
    for candidate in dict.fromkeys([tag, 'v' + tag.lstrip('v'), tag.lstrip('v')]):
        try:
            release = fetch(f"https://api.github.com/repos/{lock['repo']}/releases/tags/{candidate}")
            tag = candidate
            break
        except Exception as error:  # the next spelling, or a refusal naming them all
            tried.append(f'{candidate}: {error}')
    if release is None:
        raise ValueError(f"{lock['name']}: no release for " + '; '.join(tried))
    published = {a['name']: a for a in release['assets']}
    old, new = version_of(lock['tag']), version_of(tag)
    assets = []
    for asset in lock['assets']:
        name = asset['name'].replace(old, new)
        found = published.get(name)
        if not found:
            raise ValueError(f"{lock['name']}: release {tag} has no asset {name}")
        if not str(found.get('digest') or '').startswith('sha256:'):
            raise ValueError(f"{lock['name']}: asset {name} has no published sha256 digest")
        assets.append({'name': name, 'url': found['browser_download_url'], 'digest': found['digest'], 'size': found['size']})
    return {**lock, 'tag': tag, 'assets': assets}


def recorded(before, absent):
    return {k: (None if v is absent else v) for k, v in before.items()}


def pin_pattern(entry, name, old_version):
    """The Dockerfile pin of exactly this product at old_version.

    A registry product is pinned as `<package>@<version>` or `<package>==<version>`,
    with the package taken from its version source. Any other product's line must
    name it as a whole token; a shared prefix (token-optimizer, tokenade) is not it.
    """
    source = entry.get('versionSource') or ''
    version = re.escape(old_version) + r'(?![\d.])'
    package = re.search(r'registry\.npmjs\.org/([^/]+)/', source) or re.search(r'pypi\.org/pypi/([^/]+)/', source)
    if package:
        spec = re.escape(urllib.parse.unquote(package.group(1)))
        return re.compile(rf'((?<![\w./-]){spec}(?:@|==)){version}')
    token = r'(?<![\w-])' + re.escape(name) + r'(?![\w-])'
    return re.compile(rf'(^(?=.*{token}).*?(?<![\d.])){version}', re.IGNORECASE)


def refresh(drift_rows, matrix, locks, dockerfile, fetch=fetch_json, now=None):
    now = now or datetime.now(timezone.utc).isoformat()
    changes = []
    entries = {e['name']: e for e in matrix['entries']}
    for row in drift_rows:
        if not row['drifted']:
            continue
        name, current = row['name'], row['current']
        entry = entries[name]
        moved = ['latestPackage', 'release', 'head', 'latestObserved', 'checkedAt', 'codexQualified']
        absent = object()
        before = {k: entry.get(k, absent) for k in moved}
        if entry.get('latestPackage'):
            entry['latestPackage'] = current
        elif 'commits?per_page=1' in (entry.get('versionSource') or ''):
            entry['head'] = current
        else:
            entry['release'] = current
        entry['latestObserved'] = current if 'commits' not in (entry.get('versionSource') or '') else f'source HEAD {current[:12]}'
        entry['checkedAt'] = now
        entry['codexQualified'] = False
        relocked = []
        try:
            updates = [(lock_list, index, relock(lock, current, fetch), lock_name)
                       for lock_name, lock_list in locks.items()
                       for index, lock in enumerate(lock_list) if lock['name'] == name]
        except ValueError as error:
            # Nothing of this product moves: a half-refreshed product is worse than a stale one.
            for key, value in before.items():
                if value is absent:
                    entry.pop(key, None)
                else:
                    entry[key] = value
            changes.append({'name': name, 'before': recorded(before, absent), 'after': current, 'error': str(error)})
            continue
        for lock_list, index, lock, lock_name in updates:
            lock_list[index] = lock
            relocked.append(lock_name)
        before = recorded(before, absent)
        old_version = version_of(before['latestPackage'] or before['release'] or '')
        new_version = version_of(current)
        docker_lines = []
        if old_version and old_version != new_version:
            pin = pin_pattern(entry, name, old_version)
            lines = dockerfile.split('\n')
            for i, line in enumerate(lines):
                if pin.search(line):
                    lines[i] = pin.sub(lambda m: m.group(1) + new_version, line)
                    docker_lines.append(lines[i].strip())
            dockerfile = '\n'.join(lines)
        changes.append({'name': name, 'before': before, 'after': current, 'relocked': relocked, 'dockerfile': docker_lines})
    return changes, dockerfile


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--drift', type=Path, required=True)
    parser.add_argument('--record', type=Path, required=True)
    args = parser.parse_args()
    read = lambda path: json.loads(path.read_text(encoding='utf-8-sig'))
    matrix = read(HERE / 'current-matrix.json')
    locks = {n: read(HERE / n) for n in ['native-assets.json', 'additional-native-assets.json']}
    dockerfile = (HERE / 'Dockerfile').read_text(encoding='utf-8')
    changes, dockerfile = refresh(read(args.drift), matrix, locks, dockerfile)
    (HERE / 'current-matrix.json').write_text(json.dumps(matrix, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    for n, data in locks.items():
        (HERE / n).write_text(json.dumps(data, indent=2) + '\n', encoding='utf-8')
    (HERE / 'Dockerfile').write_text(dockerfile, encoding='utf-8')
    args.record.write_text(json.dumps(changes, indent=2) + '\n', encoding='utf-8')
    for change in changes:
        if change.get('error'):
            print(change['name'], 'NOT REFRESHED:', change['error'][:300])
        else:
            print(change['name'], change['before'].get('latestPackage') or change['before'].get('release'), '->', change['after'],
                  'locks:', ','.join(change['relocked']) or '-', 'docker:', len(change['dockerfile']))
