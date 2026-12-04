"""Verify archived UNKNOWN reconciliation evidence without starting a runtime."""
import argparse
import hashlib
import json
from pathlib import Path
import re


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(report, evidence):
    require(report['schema'] == 'islemind.desktop-link.unknown-reconciliation.v1', 'Wrong report schema')
    require(report['acceptedL2AndM1'] is False and report['engineeringTaskVerified'] is False,
            'Scoped fault evidence cannot grant engineering or full compatibility acceptance')
    require(report['compatibility'] == {
        'passedL2AndM1': 0, 'denominator': 24, 'corePassed': 0, 'coreDenominator': 8,
    }, 'Compatibility must remain unaccepted')
    before = evidence['before-fault-receipt.json']
    unknown = evidence['unknown-receipt.json']
    require(before['status'] in (2, 3, 4) and unknown['status'] == 9, 'Expected barrier followed by UNKNOWN')
    for key in ('commandId', 'commandDigest', 'targetDigest', 'sessionId'):
        require(before[key] == unknown[key], f'Original command binding changed: {key}')
    require(len(unknown['commandDigest']) == 32 and len(unknown['targetDigest']) == 32,
            'Expected complete command and target digests')
    require(unknown['blockerId'], 'Missing UNKNOWN blocker')
    active = evidence['before-fault-snapshot.json']
    fenced = evidence['fenced-snapshot.json']
    require(active['activeTurnId'] and active['sessionId'] == unknown['sessionId'], 'Fault was not in an active turn')
    require(fenced['sessionId'] == unknown['sessionId'] and fenced['unresolvedUnknownCount'] == 1
            and fenced['state'] == 5 and fenced['modelConfiguration']['status'] == 4,
            'Upstream loss did not fence the session')
    fault = evidence['fault-injection.json']
    marker = evidence['awaiting-fault.json']
    require(marker['ownerPid'] == fault['ownerPid'] and marker['commandId'] == unknown['commandId']
            and marker['sessionId'] == unknown['sessionId'], 'Fault process does not match its runner marker')
    require(fault['commandId'] == unknown['commandId'] and fault['barrierStatus'] == before['status'],
            'Fault injection is not bound to the original barrier')
    require(fault['codexSha256'] == report['runtime']['executableSha256'], 'Pinned Codex hash mismatch')
    for key in ('scopedToOwnedPinnedChild', 'exitObserved'):
        require(fault[key] is True, f'Fault evidence missing: {key}')
    require(len({fault[key] for key in ('ownerPid', 'adapterPid', 'codexPid')}) == 3,
            'Expected distinct runner, Adapter and Codex processes')
    require(fault['writeResubmitted'] is False, 'Fault test must not resend the original write')
    blockers = evidence['unknowns.json']['message']['unknownCommandsPage']['blockers']
    require(len(blockers) == 1, 'Expected exactly this test session blocker')
    for key in ('commandId', 'commandDigest', 'targetDigest', 'sessionId', 'blockerId'):
        require(blockers[0][key] == unknown[key], f'Unknown list binding changed: {key}')
    resolution = evidence['reconciliation-receipt.json']
    for key in ('commandId', 'commandDigest', 'targetDigest', 'blockerId'):
        require(resolution[key] == unknown[key], f'Audit binding changed: {key}')
    require(re.fullmatch('[0-9a-f]{32}', resolution['resolutionId']) is not None, 'Invalid audit ID')
    require(int(resolution['auditRevision']) > int(unknown['ledgerRevision']), 'Audit must have a new revision')
    decision = evidence['reconciliation-decision.json']
    require(decision['resolution'] in (1, 2, 3) and str(decision['reason']).strip(), 'Missing reviewed decision')
    require(resolution['resolution'] == decision['resolution'], 'Recorded decision differs from review')
    require(evidence['reconciliation-retry-receipt.json'] == resolution, 'Audit retry changed its receipt')
    require(evidence['original-receipt-after-reconciliation.json'] == unknown, 'Audit rewrote the execution receipt')
    for name in ('reconciled-snapshot.json', 'final-reconciliation-snapshot.json'):
        snapshot = evidence[name]
        require(snapshot['state'] == 6 and snapshot['unresolvedUnknownCount'] == 0
                and snapshot['modelConfiguration']['status'] == 4, f'Dead upstream revived: {name}')
        for key in ('sessionId', 'runtimeEpoch', 'agentInstanceId'):
            require(snapshot[key] == fenced[key], f'Audit replaced upstream identity: {key}')
        require(int(snapshot['controlRevision']) == int(resolution['auditRevision']), 'Audit revision lost')
    require(evidence['unknowns-after-reconciliation.json']['message']['unknownCommandsPage']['blockers'] == [],
            'Resolved blocker remains listed')
    outbox = evidence['outbox-comparison.json']
    for key in ('PendingCommands', 'Receipts'):
        require(outbox[f'before{key}'] == outbox[f'after{key}'], f'Closed-session probe changed outbox {key}')
    checks = evidence['reconciliation-checks.json']
    require(checks['originalCommandId'] == unknown['commandId']
            and checks['resolutionId'] == resolution['resolutionId']
            and int(checks['auditRevision']) == int(resolution['auditRevision']), 'Runner summary binding changed')
    for key in ('snapshotPushed', 'unknownListEmpty', 'auditRetryAfterReconnect', 'originalReceiptUnchanged',
                'deadSessionClosed', 'deadSessionSendRejectedLocally', 'outboxUnchanged'):
        require(checks[key] is True, f'Runner did not verify {key}')
    require(checks['writeResubmitted'] is False and checks['acceptedL2AndM1'] is False,
            'Runner evidence exceeds its scope')
    result = evidence['result.json']
    require(evidence['runner-exit.json']['exitCode'] == 0
            and result['sessionId'] == unknown['sessionId']
            and result['scope'] == 'upstream-loss-and-reviewed-reconciliation-only'
            and result['unknownReconciliationVerified'] is True and result['deadUpstreamRemainsClosed'] is True
            and result['engineeringTaskVerified'] is False and result['acceptedL2AndM1'] is False,
            'Fault-only runner did not complete its scoped checks')
    return {'sessionId': unknown['sessionId'], 'commandId': unknown['commandId'],
            'resolutionId': resolution['resolutionId'], 'resolution': resolution['resolution'],
            'originalStatus': unknown['status'], 'closedState': 6, 'acceptedL2AndM1': False}


def verify(root):
    manifest = json.loads((root / 'manifest.json').read_text(encoding='utf-8-sig'))
    entries = manifest['files']
    names = [entry['file'] for entry in entries]
    require(len(set(names)) == len(names), 'Duplicate evidence entry')
    actual = {path.relative_to(root).as_posix() for path in root.rglob('*') if path.is_file()}
    require(actual == set(names) | {'manifest.json'}, 'Manifest does not cover exactly the report files')
    for entry in entries:
        path = (root / entry['file']).resolve()
        path.relative_to(root)
        data = path.read_bytes()
        require(len(data) == entry['bytes'] and hashlib.sha256(data).hexdigest() == entry['sha256'],
                f"Evidence changed: {entry['file']}")
    report = json.loads((root / 'acceptance.json').read_text(encoding='utf-8-sig'))
    evidence = {path.name: json.loads(path.read_text(encoding='utf-8-sig'))
                for path in (root / 'real').glob('*.json')}
    result = validate(report, evidence)
    for platform in ('linux', 'windows'):
        for suite, count in (('bridge', 11), ('core', 19 if platform == 'windows' else 18)):
            log = (root / 'checks' / f'{platform}-{suite}-tests.log').read_text(encoding='utf-8-sig')
            require(f'test result: ok. {count} passed; 0 failed;' in log, f'{platform} {suite} did not pass')
        log = (root / 'checks' / f'{platform}-decision-handoff-tests.log').read_text(encoding='utf-8-sig')
        require('test result: ok. 2 passed; 0 failed;' in log, f'{platform} decision handoff did not pass')
    failed = json.loads((root / 'failed-attempt' / 'result.json').read_text(encoding='utf-8-sig'))
    require(failed['acceptedL2AndM1'] is False and 'EOF while parsing a value' in failed['failure'],
            'The original failed real run must remain visible')
    for name, message in (('before-fix.log', 'committed reconciliation was not pushed to the phone'),
                          ('after-snapshot-fix.log', 'refresh the unknown command list before confirming')):
        log = (root / 'checks' / name).read_text(encoding='utf-8-sig')
        require('test result: FAILED.' in log and message in log, f'Missing reproduced defect: {name}')
    return {**result, 'artifactHashesVerified': len(entries), 'agentOrModelStarted': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    print(json.dumps(verify(args.report.resolve()), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
