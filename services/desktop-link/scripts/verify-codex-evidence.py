"""Verify archived Codex engineering results without starting an Agent or model."""
import argparse
import hashlib
import itertools
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile


SNAPSHOT_STEMS = {
    ('direct', 1): 'direct/direct-after-turn-1',
    ('direct', 2): 'direct/direct-after-turn-2',
    ('bridge', 1): 'bridge/round-1',
    ('bridge', 2): 'bridge/round-2',
}


def contained(root, relative):
    path = (root / relative).resolve()
    path.relative_to(root)
    return path


def verify(root):
    manifest = json.loads((root / 'manifest.json').read_text(encoding='utf-8-sig'))
    files = manifest['files']
    paths = {entry['file'] for entry in files}
    if len(paths) != len(files):
        raise ValueError('Duplicate manifest entry')
    required = {'acceptance.json'}
    for stem in SNAPSHOT_STEMS.values():
        required.update((f'{stem}-intervals.py', f'{stem}-test_intervals.py'))
    if missing := required - paths:
        raise ValueError(f"Manifest missing evidence: {', '.join(sorted(missing))}")

    # Parse and replay the same bytes that passed the manifest checks.
    verified = {}
    for entry in files:
        path = entry['file']
        data = contained(root, path).read_bytes()
        if len(data) != entry['bytes'] or hashlib.sha256(data).hexdigest() != entry['sha256']:
            raise ValueError(f'Evidence changed: {path}')
        if path in required:
            verified[path] = data
    report = json.loads(verified['acceptance.json'].decode('utf-8-sig'))
    if not isinstance(report, dict) or report.get('schema') != 'islemind.desktop-link.codex-conformance.v1':
        raise ValueError('Unexpected Codex conformance report schema')
    compatibility = report.get('compatibility')
    if report.get('acceptedL2AndM1') is not False or compatibility != {
        'passedL2AndM1': 0, 'denominator': 24, 'corePassed': 0, 'coreDenominator': 8
    } or any(type(value) is not int for value in compatibility.values()):
        raise ValueError('This partial acceptance must not grant product compatibility')

    snapshots = report.get('engineeringSnapshots')
    if not isinstance(snapshots, list) or len(snapshots) != len(SNAPSHOT_STEMS):
        raise ValueError('Expected four engineering snapshots')
    remaining = SNAPSHOT_STEMS.copy()
    for snapshot in snapshots:
        if (not isinstance(snapshot, dict) or not isinstance(snapshot.get('layer'), str)
                or type(snapshot.get('round')) is not int):
            raise ValueError('Invalid engineering snapshot identity')
        identity = (snapshot['layer'], snapshot['round'])
        stem = remaining.pop(identity, None)
        if stem is None:
            raise ValueError(f'Unexpected or duplicate engineering snapshot: {identity}')
        if (snapshot.get('source') != f'{stem}-intervals.py'
                or snapshot.get('tests') != f'{stem}-test_intervals.py'):
            raise ValueError(f'Unexpected engineering snapshot paths: {identity}')
        if (any(type(snapshot.get(key)) is not int or snapshot[key] <= 0 for key in ('unitTests', 'oracleCases'))
                or type(snapshot.get('oracleMismatches')) is not int or snapshot['oracleMismatches'] != 0):
            raise ValueError(f'Invalid engineering snapshot counts: {identity}')

    results = []
    for snapshot in snapshots:
        with tempfile.TemporaryDirectory(prefix='islemind-evidence-verify-') as temporary:
            directory = Path(temporary)
            for key, name in (('source', 'intervals.py'), ('tests', 'test_intervals.py')):
                (directory / name).write_bytes(verified[snapshot[key]])
            checked = subprocess.run(
                [sys.executable, '-m', 'unittest', '-v'], cwd=directory,
                capture_output=True, text=True, encoding='utf-8', timeout=30,
            )
            output = checked.stdout + checked.stderr
            count = re.search(r'Ran (\d+) tests?\b', output)
            if checked.returncode or not count or int(count[1]) != snapshot['unitTests']:
                raise ValueError(f"Unittest verification failed for {snapshot['layer']} round {snapshot['round']}: {output}")
            # The reference uses intersection bounds, independently of the
            # implementation's pairwise comparisons and invalid-interval guard.
            namespace = {}
            exec(compile(verified[snapshot['source']], 'intervals.py', 'exec'), namespace)
            overlaps = namespace['overlaps']
            cases = 0
            mismatches = 0
            for a, b, c, d in itertools.product(range(-4, 5), repeat=4):
                if snapshot['round'] == 1 and (a >= b or c >= d):
                    continue
                cases += 1
                expected = a < b and c < d and max(a, c) < min(b, d)
                mismatches += bool(overlaps((a, b), (c, d))) != expected
            if cases != snapshot['oracleCases'] or mismatches:
                raise ValueError(f"Oracle failed for {snapshot['layer']} round {snapshot['round']}: {cases} cases, {mismatches} mismatches")
            results.append({
                'layer': snapshot['layer'], 'round': snapshot['round'],
                'unitTests': int(count[1]), 'testExitCode': checked.returncode,
                'oracleCases': cases, 'oracleMismatches': mismatches,
            })
    return {
        'artifactHashesVerified': len(files), 'snapshots': results,
        'agentOrModelStarted': False, 'acceptedL2AndM1': False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    print(json.dumps(verify(args.report.resolve()), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
