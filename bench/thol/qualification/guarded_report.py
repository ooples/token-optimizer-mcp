"""Strict entry point for re-reporting the frozen 610 campaign.

The historical reporter remains unchanged. No verdict is emitted unless the
independent evidence admission succeeds. New campaign designs need their own
frozen analysis, calling this same admission function before statistical work.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path

from evidence_guard import read, validate


def read_study(path):
    study = read(path)
    if study.get('schema') != 'task-benchmark-report-inputs/1' or study.get('analysis') != '610-codex-board/1':
        raise ValueError('Unsupported study schema or analysis')
    inputs = {}
    for key in ('rows', 'contract', 'hashes'):
        entry = study[key]
        data = (path.parent / entry['path']).read_bytes()
        if hashlib.sha256(data).hexdigest() != entry['sha256']:
            raise ValueError(f'Frozen {key} digest differs from study manifest')
        inputs[key] = json.loads(data)
    if inputs['contract'].get('schema') != 'task-benchmark-evidence/1':
        raise ValueError('Unsupported evidence contract schema')
    return inputs


def report(rows, contract, evidence, hashes):
    admission = validate(rows, contract, evidence, hashes)
    if not admission['validated']:
        return {'admission': admission, 'complete': False}
    frozen = Path(__file__).resolve().parents[1] / 'campaigns/610-codex-board/report.py'
    spec = importlib.util.spec_from_file_location('frozen610report', frozen)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return {'admission': admission, **module.analyse(rows)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--study', type=Path, help='Versioned manifest for the frozen inputs')
    for name in ['rows', 'contract', 'hashes']:
        parser.add_argument('--' + name, type=Path)
    for name in ['evidence', 'output']:
        parser.add_argument('--' + name, type=Path, required=True)
    args = parser.parse_args()
    # Replace any prior verdict even when an input is unreadable or malformed.
    # A failed invocation must never leave a stale passing report at --output.
    try:
        if args.study is not None:
            if any((args.rows, args.contract, args.hashes)):
                raise ValueError('Pass either --study or all three explicit input paths')
            inputs = read_study(args.study)
        else:
            if not all((args.rows, args.contract, args.hashes)):
                raise ValueError('Pass --study or all of --rows, --contract and --hashes')
            inputs = {key: read(getattr(args, key)) for key in ('rows', 'contract', 'hashes')}
        result = report(evidence=args.evidence, **inputs)
    except Exception as error:
        result = {'admission': {'validated': False, 'errors': [str(error)]}, 'complete': False}
    args.output.write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'admitted': result['admission']['validated'], 'complete': result['complete']}))
    raise SystemExit(0 if result['complete'] else 2)
