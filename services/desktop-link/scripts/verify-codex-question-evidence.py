"""Verify the scoped Codex question report and replay its reviewed Python fix."""

import argparse
import hashlib
import itertools
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


REPORTS = Path(__file__).resolve().parents[1] / 'reports'
REPORT = REPORTS / 'codex-conformance-2026-11-28-question'
BASELINE = REPORTS / 'codex-conformance-2026-11-27' / 'android'
FILES = {'README.md', 'acceptance.json', 'agent-proposal.json', 'native-proof.json',
         'reviewer-application.json', 'runner-exit.json', 'runtime-identity.json'}
# Pin the specific source and tests that were reviewed before running code.
REVIEWED = {
    'before': {
        'intervals.py': 'c9fa021f43ed97ecdc76ba91f7d6ed440a7d425f5bd0f697d9e3d4c02e7fb9a6',
        'test_intervals.py': 'b3ffc309bf135733d8c6d0c5739c6746d44ab82c890623bfa34f5e7e247731f7',
    },
    'after': {
        'intervals.py': '01ce96ea4039caf0cccaff8036342a4ebbf94024947a82f8a5711ee84a6d389e',
        'test_intervals.py': '34e8dcdd24cf10d0596a582b0275afbd9c7ba2b202a3de063a0cf723e4a2a80a',
    },
}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(name):
    return json.loads((REPORT / name).read_text(encoding='utf-8-sig'))


def verify_manifest():
    files = read('manifest.json')['files']
    require(len(files) == len(FILES) and {e['file'] for e in files} == FILES,
            'Report manifest inventory changed')
    require({p.name for p in REPORT.iterdir()} == FILES | {'manifest.json'},
            'Unexpected file in public report')
    for entry in files:
        path = REPORT / entry['file']
        require(path.is_file() and path.resolve() == path, 'Unexpected report path')
        data = path.read_bytes()
        require((len(data), sha(data)) == (entry['bytes'], entry['sha256']),
                f'Report file changed: {path.name}')
    return len(files)


def replay(label, sources):
    require({name: sha(data) for name, data in sources.items()} == REVIEWED[label],
            f'Refusing to execute a changed source or test: {label}')
    with tempfile.TemporaryDirectory(prefix='islemind-question-verify-') as directory:
        for name, data in sources.items():
            (Path(directory) / name).write_bytes(data)
        checked = subprocess.run(
            [sys.executable, '-E', '-s', '-B', '-m', 'unittest', '-v'], cwd=directory,
            capture_output=True, text=True, encoding='utf-8', timeout=30,
        )
    output = checked.stdout + checked.stderr
    count = re.search(r'^Ran (\d+) tests?\b', output, re.MULTILINE)
    require(count is not None, f'Unittest produced no test count: {label}')
    baseline_failure = bool(re.search(r'^FAIL: test_adjacent\b', output, re.MULTILINE))
    require(baseline_failure == (label == 'before'), f'Unexpected adjacency result: {label}')
    namespace = {}
    exec(compile(sources['intervals.py'], 'intervals.py', 'exec'), namespace)
    overlaps = namespace['overlaps']
    cases = mismatches = 0
    for a, b, c, d in itertools.product(range(-4, 5), repeat=4):
        expected = a < b and c < d and max(a, c) < min(b, d)
        actual = overlaps((a, b), (c, d))
        cases += 1
        mismatches += type(actual) is not bool or actual != expected
    return {'testExitCode': checked.returncode, 'unitTests': int(count[1]),
            'oracleCases': cases, 'oracleMismatches': mismatches}


def verify():
    files = verify_manifest()
    report, proof = read('acceptance.json'), read('native-proof.json')
    binding, runner = proof['binding'], read('runner-exit.json')
    question = report['question']
    require(report['compatibility'] == {'denominator': 24, 'passedL2AndM1': 0,
            'coreDenominator': 8, 'corePassed': 0, 'requiredL2AndM1': 22}
            and all(report[k] is False for k in ('acceptedL2AndM1', 'productionReady',
                    'agentEditedFilesOrRanUnittest', 'chatModelCountsAsCompatibility'))
            and proof['acceptedL2AndM1'] is False
            and proof['agentToolExecutionVerified'] is False,
            'Report exceeds its partial acceptance scope')
    require(runner['exitCode'] == 0 and runner['timedOut'] is False
            and report['productThreadCount'] == report['productTurnCount'] == 1,
            'Unexpected runtime result')
    for target, fields in (
        (question['nativeSequence'], {'request': 'questionIndex', 'answer': 'answerWriteIndex',
         'resolved': 'resolvedIndex', 'exactOutput': 'exactFunctionCallOutputIndex',
         'terminal': 'terminalIndex'}),
        (question['ipcSequence'], {'answer': 'answerIpcCommandIndex',
         'controlApplied': 'answerIpcAppliedIndex'}),
    ):
        require(all(target[k] == binding[v] + 1 for k, v in fields.items()),
                'Trace sequence does not match the runner proof')
    require(question['nativeSequence']['proposal'] == proof['proposal']['sequence']
            and question['nativeSequence']['exactOutput'] < proof['proposal']['sequence']
            < question['nativeSequence']['terminal']
            and question['answerReceiptEqualAcrossReconnect'] is proof['reconnectUnchanged'] is True
            and binding['exactFullResponseMatched'] is binding['ipcControlApplied'] is True
            and report['model']['actualExecutionModel'] == 'NOT_REPORTED',
            'Question, proposal, or model evidence disagrees')

    proposal, applied = read('agent-proposal.json'), read('reviewer-application.json')
    names = REVIEWED['after']
    require(set(proposal) == set(names) | {'explanation'}, 'Unexpected proposal keys')
    canonical = json.dumps(proposal, ensure_ascii=False, sort_keys=True,
                           separators=(',', ':')).encode('utf-8')
    require(sha(canonical) == proof['proposal']['sha256']
            and sha((REPORT / 'agent-proposal.json').read_bytes()) == applied['appliedProposalFileSha256']
            and applied['appliedBy'] == 'host-reviewer'
            and applied['filesBefore'] == REVIEWED['before']
            and applied['filesAfter'] == REVIEWED['after'], 'Proposal or application receipt differs')
    snapshots = {
        'before': replay('before', {n: (BASELINE / f'before-{n}').read_bytes() for n in names}),
        'after': replay('after', {n: proposal[n].encode('utf-8') for n in names}),
    }
    for label, actual in snapshots.items():
        require(all(report['engineering'][label][k] == v for k, v in actual.items()),
                f'Engineering verification differs from the reported run: {label}')
    require(snapshots['before']['testExitCode'] == 1 and snapshots['before']['oracleMismatches'] > 0
            and snapshots['after'] == {'testExitCode': 0, 'unitTests': 9, 'oracleCases': 6561,
                                       'oracleMismatches': 0}, 'Engineering acceptance failed')
    return {'artifactHashesVerified': files, 'engineeringReplayed': snapshots,
            'nativeThreadId': binding['nativeQuestionThreadId'],
            'nativeTurnId': binding['nativeQuestionTurnId'], 'agentOrModelStarted': False,
            'privateOriginalCaptureReaudited': False, 'acceptedL2AndM1': False}


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    print(json.dumps(verify(), indent=2))


if __name__ == '__main__':
    main()
