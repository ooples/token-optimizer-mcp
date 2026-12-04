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

FROZEN_ANALYSIS = '610-codex-board/1'
ADMISSION_ONLY = 'evidence-admission/1'
# The published 610 campaign. Input paths may move, but these bytes identify its verdict.
FROZEN_DIGESTS = {
    'rows': '3db65dd25c3f955d9300e6832e546286cb68c259013c9c5ff402679f38db15f1',
    'contract': '69964954cda5433c87bc64861b11af7466b8d2ca10bddc311a2e0de9f67eb478',
    'hashes': 'a4dcda3e06cc0ec450481cc06c5bf5cbf4977b1c94cbdb0b3d54e2a1a716b54a',
}


def read_inputs(paths, analysis, manifest=None):
    if analysis not in (FROZEN_ANALYSIS, ADMISSION_ONLY):
        raise ValueError('Unsupported analysis')
    inputs = {}
    for key, frozen_digest in FROZEN_DIGESTS.items():
        data = paths[key].read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if manifest is not None and digest != manifest[key]['sha256']:
            raise ValueError(f'{key} digest differs from study manifest')
        if analysis == FROZEN_ANALYSIS and digest != frozen_digest:
            raise ValueError(f'{key} digest differs from frozen 610 publication')
        inputs[key] = json.loads(data)
    if inputs['contract'].get('schema') != 'task-benchmark-evidence/1':
        raise ValueError('Unsupported evidence contract schema')
    return inputs


def read_study(path, analysis=FROZEN_ANALYSIS):
    study = read(path)
    if study.get('schema') != 'task-benchmark-report-inputs/1' or study.get('analysis') != analysis:
        raise ValueError('Unsupported study schema or analysis')
    paths = {key: path.parent / study[key]['path'] for key in FROZEN_DIGESTS}
    return read_inputs(paths, analysis, study)


def report(rows, contract, evidence, hashes):
    admission = validate(rows, contract, evidence, hashes)
    return {'analysis': ADMISSION_ONLY, 'admission': admission, 'complete': admission['validated']}


def run_report(args):
    analysis = ADMISSION_ONLY if args.admission_only else FROZEN_ANALYSIS
    if args.study is not None:
        if any((args.rows, args.contract, args.hashes)):
            raise ValueError('A study manifest specifies its input paths')
        inputs = read_study(args.study, analysis)
    else:
        paths = {key: getattr(args, key) for key in FROZEN_DIGESTS}
        if not all(paths.values()):
            raise ValueError('Pass --study or all of --rows, --contract and --hashes')
        inputs = read_inputs(paths, analysis)

    result = report(evidence=args.evidence, **inputs)
    result['analysis'] = analysis
    if analysis == ADMISSION_ONLY or not result['complete']:
        return result
    frozen = Path(__file__).resolve().parents[1] / 'campaigns/610-codex-board/report.py'
    spec = importlib.util.spec_from_file_location('frozen610report', frozen)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return {**result, **module.analyse(inputs['rows'])}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--study', type=Path, help='Versioned manifest for the report inputs')
    parser.add_argument('--admission-only', action='store_true',
                        help='Validate evidence without publishing a historical verdict')
    for name in ['rows', 'contract', 'hashes']:
        parser.add_argument('--' + name, type=Path)
    for name in ['evidence', 'output']:
        parser.add_argument('--' + name, type=Path, required=True)
    args = parser.parse_args()
    # Replace any prior verdict even when an input is unreadable or malformed.
    # A failed invocation must never leave a stale passing report at --output.
    try:
        result = run_report(args)
    except Exception as error:
        result = {'admission': {'validated': False, 'errors': [str(error)]}, 'complete': False}
    args.output.write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'analysis': result.get('analysis'), 'admitted': result['admission']['validated'],
                      'complete': result['complete']}))
    raise SystemExit(0 if result['complete'] else 2)
