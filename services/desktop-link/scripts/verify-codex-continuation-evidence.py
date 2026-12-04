"""Read-only checks for scoped Codex continuation evidence; never starts a runtime.

Add future model or Android validators to SCOPE_VALIDATORS. Each validator owns
its file allowlist and field relationships; the root manifest covers all scopes.
"""
import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tempfile


RUN_FILES = (
    'result.json', 'create-receipt.json', 'initial-snapshot.json',
    'before-fault-receipt.json', 'before-fault-snapshot.json', 'awaiting-fault.json',
    'fault-injection.json', 'unknown-receipt.json', 'unknowns.json',
    'fenced-snapshot.json', 'awaiting-reconciliation.json',
    'reconciliation-decision.json', 'reconciliation-receipt.json',
    'reconciliation-retry-receipt.json', 'reconciled-snapshot.json',
    'final-reconciliation-snapshot.json',
    'original-receipt-after-reconciliation.json',
    'unknowns-after-reconciliation.json', 'outbox-comparison.json',
    'reconciliation-checks.json',
)
BASE_FILES = (
    'real-runner-02-exit.json', 'real-runner-02.log', 'run-02-runtime.json',
    'tested-source-hashes.json', 'final-linux-bridge-tests.log',
    'windows-bridge-tests.log', 'linux-core-tests.log', 'windows-core-tests.log',
    'decision-handoff-tests.log', 'windows-decision-handoff-tests.log',
    'final-clippy.log', 'scoped-format-result.json',
    'handoff-windows-runner-build.log',
)
SOURCE_FILES = (
    'crates/core/src/authority.rs', 'crates/core/src/phone.rs',
    'crates/bridge/src/service.rs', 'crates/bridge/tests/offline_chain.rs',
    'crates/bridge/examples/codex_conformance.rs',
    'crates/bridge/src/session.rs', 'crates/adapter/src/host.rs',
)
CODEX_SHA256 = '3f42b12274b353ecb3ec555e6c8d0a43f6c6cb29c3a546179bc12dee4855deb6'
SCHEMA_SHA256 = '88f541c50da39797a301e606fc3b40ec6fa4f97926fb89bfdda2336780333a61'
RUNNER_SHA256 = 'e59e9c4610d22381eeabb255119132513a0b226d6b34b21fa77db123becb738a'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, f'Duplicate JSON key: {key}')
        result[key] = value
    return result


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'),
                      object_pairs_hook=unique_object,
                      parse_constant=lambda value: require(False, f'Invalid JSON constant: {value}'))


def safe_name(value):
    require(isinstance(value, str) and value, 'Expected a relative evidence path')
    path = PurePosixPath(value)
    require(path.parts and not path.is_absolute() and path.as_posix() == value
            and all(part not in ('.', '..') for part in path.parts)
            and not re.search(r'[\\:\x00-\x1f]', value),
            f'Unsafe evidence path: {value!r}')
    return path


def safe_path(root, relative):
    parts = safe_name(relative).parts
    path = root
    for part in parts:
        path = path / part
        info = path.lstat()
        require(not stat.S_ISLNK(info.st_mode)
                and not (getattr(info, 'st_file_attributes', 0) & 0x400),
                f'Linked or reparse evidence path: {relative}')
    path.resolve().relative_to(root)
    return path


def inventory(root):
    """Inspect before recursion so junctions and symlinks are never followed."""
    files = set()
    def visit(directory):
        for candidate in directory.iterdir():
            name = candidate.relative_to(root).as_posix()
            path = safe_path(root, name)
            if path.is_dir():
                visit(path)
            else:
                require(path.is_file(), f'Nonregular evidence file: {name}')
                files.add(name)
    visit(root)
    require(len({name.casefold() for name in files}) == len(files),
            'Case-colliding evidence paths')
    return files


def check_hashes(root, entries, expected=None):
    require(isinstance(entries, list), 'Manifest files must be an array')
    seen = set()
    for entry in entries:
        require(isinstance(entry, dict), 'Invalid manifest entry')
        name = entry['file']
        safe_name(name)
        require(name.casefold() not in seen, f'Duplicate manifest entry: {name}')
        seen.add(name.casefold())
        require(type(entry['bytes']) is int and entry['bytes'] >= 0,
                f'Invalid byte count: {name}')
        require(isinstance(entry['sha256'], str)
                and re.fullmatch('[0-9a-f]{64}', entry['sha256']),
                f'Invalid SHA-256: {name}')
        data = safe_path(root, name).read_bytes()
        require(len(data) == entry['bytes']
                and hashlib.sha256(data).hexdigest() == entry['sha256'],
                f'Evidence changed: {name}')
    if expected is not None:
        require({entry['file'] for entry in entries} == expected,
                'Manifest does not cover exactly the expected files')
    return len(entries)


def revision(value):
    require(isinstance(value, str) and re.fullmatch('0|[1-9][0-9]*', value),
            f'Invalid canonical revision: {value!r}')
    return int(value)


def identifier(value):
    require(isinstance(value, str) and re.fullmatch('[0-9a-f]{32}', value),
            f'Invalid identifier: {value!r}')
    return value


def digest(value, size=32):
    require(isinstance(value, list) and len(value) == size
            and all(type(byte) is int and 0 <= byte <= 255 for byte in value),
            f'Invalid {size}-byte digest or nonce')


def bind(left, right, keys, context):
    for key in keys:
        require(left[key] == right[key], f'{context}: {key} differs')


def command_receipt(receipt):
    for key in ('commandId', 'sessionId'):
        identifier(receipt[key])
    for key in ('bridgeIdentityEpoch', 'clientDeviceId', 'pairingEpoch'):
        if key in receipt:
            identifier(receipt[key])
    for key in ('commandDigest', 'targetDigest'):
        digest(receipt[key])
    revision(receipt['ledgerRevision'])
    for key in ('operation', 'status', 'rejectionCode', 'interruptOutcome'):
        require(type(receipt[key]) is int, f'Invalid receipt enum: {key}')
    if receipt['blockerId'] is not None:
        identifier(receipt['blockerId'])


def validate_unknown(evidence):
    before = evidence['before-fault-receipt.json']
    unknown = evidence['unknown-receipt.json']
    created = evidence['create-receipt.json']
    for receipt in (created, before, unknown):
        command_receipt(receipt)
    require(created['operation'] == 1 and created['status'] == 5
            and created['blockerId'] is None, 'Create did not complete')
    require(before['operation'] == 2 and before['status'] == 3
            and before['blockerId'] is None and unknown['status'] == 9,
            'Expected running Send barrier followed by UNKNOWN')
    require(all(receipt['rejectionCode'] == 0 for receipt in (created, before, unknown)),
            'Successful create/barrier/UNKNOWN receipts must not be rejections')
    binding = ('bridgeIdentityEpoch', 'clientDeviceId', 'pairingEpoch', 'sessionId')
    bind(created, before, binding, 'Create identity')
    bind(before, unknown, binding + ('operation', 'commandId', 'commandDigest', 'targetDigest'),
         'Original UNKNOWN binding')
    require(created['commandId'] != before['commandId'], 'Create and Send share command ID')
    identifier(unknown['blockerId'])

    names = ('initial-snapshot.json', 'before-fault-snapshot.json',
             'fenced-snapshot.json', 'reconciled-snapshot.json',
             'final-reconciliation-snapshot.json')
    initial, active, fenced, reconciled, final = (evidence[name] for name in names)
    for snapshot in (initial, active, fenced, reconciled, final):
        require(snapshot['sessionId'] == before['sessionId'], 'Snapshot session differs')
        bind(initial, snapshot, ('environmentId', 'projectId', 'agentProfileId',
                                'agentInstanceId', 'runtimeEpoch', 'capabilityRevision'),
             'Snapshot runtime identity')
        identifier(snapshot['agentInstanceId'])
        identifier(snapshot['runtimeEpoch'])
        for key in ('controlRevision', 'sessionRevision', 'scopeRevision'):
            revision(snapshot[key])
        digest(snapshot['modelConfiguration']['selectionDigest'])
        require(snapshot['pendingControlsComplete'] is True
                and snapshot['nextPendingControlsCursor'] == '', 'Incomplete controls snapshot')
        require(type(snapshot['pendingApprovalCount']) is int
                and type(snapshot['pendingQuestionCount']) is int
                and type(snapshot['unresolvedUnknownCount']) is int,
                'Invalid snapshot count types')
    require(initial['state'] == 2 and initial['activeTurnId'] is None
            and initial['controlRevision'] == created['ledgerRevision'], 'Invalid initial session')
    require(active['state'] == 3 and active['unresolvedUnknownCount'] == 0
            and active['pendingApprovalCount'] == 0 and active['pendingControls'] == []
            and active['modelConfiguration']['status'] == 1
            and active['controlRevision'] == before['ledgerRevision'], 'Invalid active barrier snapshot')
    identifier(active['activeTurnId'])
    require(fenced['state'] == 5 and fenced['unresolvedUnknownCount'] == 1,
            'UNKNOWN did not fence the session')
    for snapshot in (fenced, reconciled, final):
        require(snapshot['modelConfiguration']['status'] == 4
                and snapshot['activeTurnId'] == active['activeTurnId']
                and snapshot['pendingApprovalCount'] == 1
                and snapshot['pendingQuestionCount'] == 0
                and len(snapshot['pendingControls']) == 1,
                'Expected unavailable model with retained historical approval and turn reference')
        bind(active, snapshot, ('activeTurnModelBinding', 'activeTurnModelReport'),
             'Historical model evidence')
        require(snapshot['activeTurnModelReport']['kind'] == 1
                and snapshot['activeTurnModelReport']['modelDisplayId'] == ''
                and snapshot['activeTurnModelReport']['providerDisplayName'] == ''
                and snapshot['activeTurnModelReport']['fallbackReported'] is False,
                'Actual execution model must remain NOT_REPORTED')
    bind(active['activeTurnModelBinding'], active['modelConfiguration'],
         ('modelRevision', 'selectionDigest'), 'Active turn selection')
    require(active['activeTurnModelBinding']['requested'] == active['modelConfiguration']['selectors'],
            'Active turn requested selectors differ')
    require(fenced['pendingControls'] == reconciled['pendingControls'] == final['pendingControls'],
            'Historical pending approval changed')
    approval = fenced['pendingControls'][0]['control']['approval']
    digest(approval['contentDigest'])
    require(approval['presentationComplete'] is True
            and approval['containsRedactedSecret'] is False and approval['kind'] == 1,
            'Expected complete historical command approval evidence')
    require(revision(created['ledgerRevision']) < revision(before['ledgerRevision'])
            < revision(unknown['ledgerRevision']) < revision(fenced['controlRevision']),
            'Invalid dispatch/UNKNOWN/fence revision order')

    marker, fault = evidence['awaiting-fault.json'], evidence['fault-injection.json']
    bind(marker, unknown, ('commandId', 'sessionId'), 'Fault marker command')
    bind(marker, fault, ('commandId', 'ownerPid'), 'Fault controller owner')
    require(fault['barrierStatus'] == before['status']
            and fault['codexSha256'] == CODEX_SHA256, 'Fault target or barrier differs')
    pids = [fault[key] for key in ('ownerPid', 'adapterPid', 'codexPid')]
    require(all(type(pid) is int and pid > 0 for pid in pids)
            and len(set(pids)) == 3, 'Expected three distinct positive process IDs')
    require(fault['scopedToOwnedPinnedChild'] is True and fault['exitObserved'] is True
            and fault['writeResubmitted'] is False, 'Invalid scoped fault attestation')

    page = evidence['unknowns.json']['message']['unknownCommandsPage']
    require(len(page['blockers']) == 1 and page['nextPageCursor'] == ''
            and page['controlRevision'] == fenced['controlRevision'], 'Incomplete or stale unknown list')
    digest(page['requestNonce'], 16)
    blocker = page['blockers'][0]
    bind(blocker, unknown, ('commandId', 'commandDigest', 'targetDigest',
                           'sessionId', 'blockerId', 'operation'), 'Unknown list binding')
    bind(blocker, active, ('environmentId', 'projectId', 'agentProfileId'), 'Unknown target')

    awaiting = evidence['awaiting-reconciliation.json']
    bind(awaiting, unknown, ('commandId', 'blockerId', 'sessionId'), 'Review marker')
    require(awaiting['allowedResolutions'] == [1, 2, 3]
            and awaiting['decisionFile'] == 'reconciliation-decision.json'
            and awaiting['writeResubmitted'] is False, 'Invalid review handoff')
    decision, resolution = (evidence[name] for name in
                            ('reconciliation-decision.json', 'reconciliation-receipt.json'))
    require(type(decision['resolution']) is int and decision['resolution'] == 3
            and isinstance(decision['reason'], str) and decision['reason'].strip(),
            'Expected reviewed duplication-risk classification and a sidecar reason')
    reviewed = {'before-fault-receipt.json', 'before-fault-snapshot.json',
                'fault-injection.json', 'unknown-receipt.json', 'unknowns.json', 'fenced-snapshot.json'}
    require(isinstance(decision['reviewedEvidence'], list)
            and len(decision['reviewedEvidence']) == len(reviewed)
            and set(decision['reviewedEvidence']) == reviewed, 'Review evidence set differs')
    reviewed_at = datetime.fromisoformat(decision['reviewedAt'])
    started_at = datetime.fromisoformat(evidence['run-02-runtime.json']['startedAt'])
    require(reviewed_at.utcoffset() is not None and started_at.utcoffset() is not None
            and started_at < reviewed_at, 'Review timestamp precedes runner start or lacks offset')
    bind(resolution, unknown, ('commandId', 'commandDigest', 'targetDigest', 'blockerId'),
         'Resolution original binding')
    identifier(resolution['resolutionId'])
    require(resolution['resolutionId'] not in (unknown['commandId'], unknown['blockerId'])
            and type(resolution['resolution']) is int and resolution['resolution'] == 3,
            'Invalid separate audit resolution')
    require(revision(resolution['auditRevision']) == revision(fenced['controlRevision']) + 1,
            'Resolution does not advance the fence revision once')
    require(evidence['reconciliation-retry-receipt.json'] == resolution,
            'Reconnect retry changed the resolution receipt')
    require(evidence['original-receipt-after-reconciliation.json'] == unknown,
            'Resolution overwrote the original UNKNOWN receipt')
    for snapshot in (reconciled, final):
        require(snapshot['state'] == 6 and snapshot['unresolvedUnknownCount'] == 0
                and snapshot['controlRevision'] == resolution['auditRevision']
                and revision(snapshot['sessionRevision']) == revision(fenced['sessionRevision']) + 1,
                'Dead upstream did not stay closed after reconciliation')
    require(final == reconciled, 'Final reconnect snapshot changed reconciled state')
    cleared = evidence['unknowns-after-reconciliation.json']['message']['unknownCommandsPage']
    require(cleared['blockers'] == [] and cleared['nextPageCursor'] == ''
            and cleared['controlRevision'] == resolution['auditRevision'], 'Resolved blocker remains or page is stale')
    digest(cleared['requestNonce'], 16)

    outbox = evidence['outbox-comparison.json']
    for suffix in ('PendingCommands', 'Receipts'):
        require(isinstance(outbox[f'before{suffix}'], list)
                and outbox[f'before{suffix}'] == outbox[f'after{suffix}'],
                f'Closed-session send probe changed {suffix}')
    require(outbox['beforePendingCommands'] == [], 'Unexpected pending command at send probe')
    receipts = outbox['beforeReceipts']
    for receipt in receipts:
        command_receipt(receipt)
        bind(receipt, unknown, binding, 'Outbox identity')
    require(len({receipt['commandId'] for receipt in receipts}) == len(receipts),
            'Duplicate command IDs in outbox receipts')
    require([receipt for receipt in receipts if receipt['commandId'] == unknown['commandId']] == [unknown]
            and [receipt for receipt in receipts if receipt['commandId'] == created['commandId']] == [created],
            'Outbox lost or duplicated original UNKNOWN/create receipt')
    checks = evidence['reconciliation-checks.json']
    require(checks['originalCommandId'] == unknown['commandId'], 'Probe command differs')
    bind(checks, resolution, ('resolutionId', 'auditRevision'), 'Probe resolution')
    for key in ('snapshotPushed', 'unknownListEmpty', 'auditRetryAfterReconnect',
                'originalReceiptUnchanged', 'deadSessionClosed',
                'deadSessionSendRejectedLocally', 'outboxUnchanged'):
        require(checks[key] is True, f'Runner did not report {key}')
    require(checks['rejection'] == 'model must be confirmed'
            and checks['writeResubmitted'] is False and checks['acceptedL2AndM1'] is False,
            'Send probe exceeds local model-guard evidence')
    result = evidence['result.json']
    require(result['scope'] == 'upstream-loss-and-reviewed-reconciliation-only'
            and result['layer'] == 'native-core-noise-bridge-adapter-codex'
            and result['sessionId'] == unknown['sessionId'], 'Unexpected result scope or session')
    for key in ('unknownAfterBarrierVerified', 'unknownReconciliationVerified', 'deadUpstreamRemainsClosed'):
        require(result[key] is True, f'Scoped runner failed: {key}')
    for key in ('engineeringTaskVerified', 'androidRuntime', 'acceptedL2AndM1'):
        require(result[key] is False, f'Fault-only evidence overclaims: {key}')
    require(type(evidence['real-runner-02-exit.json']['exitCode']) is int
            and evidence['real-runner-02-exit.json']['exitCode'] == 0, 'Runner did not exit successfully')
    require(evidence['run-02-runtime.json']['runnerSha256'] == RUNNER_SHA256,
            'Executed runner hash differs')
    return {'sessionId': unknown['sessionId'], 'commandId': unknown['commandId'],
            'resolutionId': resolution['resolutionId'], 'resolution': 3,
            'originalStatus': 9, 'closedState': 6, 'historicalPendingApprovals': 1,
            'activeTurnReferenceRetained': True, 'actualExecutionModel': 'NOT_REPORTED'}


def verify_unknown(root):
    expected = set(RUN_FILES + BASE_FILES + ('UNKNOWN-SCOPE.md', 'provenance.json'))
    require(inventory(root) == expected, 'Unknown scope has missing or non-allowlisted files')
    provenance = read_json(root / 'provenance.json')
    require(provenance['schema'] == 'islemind.desktop-link.continuation-scope-provenance.v1'
            and provenance['archiveMethod'] == 'byte-identical-explicit-whitelist', 'Unknown archive provenance schema')
    for key in ('binaryArchived', 'sourceHashesProveFinalTree', 'fullParentProcessTreeArchived',
                'reviewReasonNativePersistence', 'pendingControlsCleared', 'acceptedL2AndM1'):
        require(provenance[key] is False, f'Provenance overclaims: {key}')
    require(provenance['sourceHashesHistorical'] is True
            and provenance['runnerBinaryDigestVerifiedBeforeArchive'] is True, 'Missing historical provenance boundary')
    require(provenance['runtime'] == {'codexVersion': '0.172.0', 'codexSha256': CODEX_SHA256,
                                    'schemaSha256': SCHEMA_SHA256, 'runnerSha256': RUNNER_SHA256},
            'Pinned runtime provenance differs')
    count = check_hashes(root, provenance['files'], set(RUN_FILES + BASE_FILES))
    for entry in provenance['files']:
        expected_source = ('run-02/' if entry['file'] in RUN_FILES else '') + entry['file']
        require(entry['source'] == expected_source, 'Unexpected source artifact mapping')
    evidence = {name: read_json(root / name) for name in RUN_FILES + BASE_FILES if name.endswith('.json')}
    hashes = evidence['tested-source-hashes.json']
    require(isinstance(hashes, list) and len(hashes) == len(SOURCE_FILES)
            and {entry['file'] for entry in hashes} == set(SOURCE_FILES), 'Historical source hash set differs')
    for entry in hashes:
        require(re.fullmatch('[0-9a-f]{64}', entry['sha256']), 'Invalid historical source hash')
    result = validate_unknown(evidence)
    suites = {'final-linux-bridge-tests.log': 11, 'windows-bridge-tests.log': 11,
              'linux-core-tests.log': 18, 'windows-core-tests.log': 19,
              'decision-handoff-tests.log': 2, 'windows-decision-handoff-tests.log': 2}
    for name, count_expected in suites.items():
        log = (root / name).read_text(encoding='utf-8-sig')
        summaries = re.findall(r'^test result: (\w+)\. (\d+) passed; (\d+) failed;', log, re.MULTILINE)
        require(summaries == [('ok', str(count_expected), '0')], f'Test summary differs: {name}')
    for name in ('final-clippy.log', 'handoff-windows-runner-build.log'):
        log = (root / name).read_text(encoding='utf-8-sig')
        require('Finished `dev` profile' in log and not re.search(r'^error(?:\[|:)', log, re.MULTILINE),
                f'Historical build/check did not complete: {name}')
    formatting = evidence['scoped-format-result.json']
    require(formatting['scope'] == 'five edited Rust files' and type(formatting['exitCode']) is int
            and formatting['exitCode'] == 0, 'Scoped historical formatting check failed')
    return {**result, 'scopeFiles': len(expected), 'sourceArtifactHashesVerified': count,
            'historicalTestCounts': suites, 'processOwnershipEvidence': 'controller-attestation-only',
            'reviewReasonEvidence': 'sidecar-only', 'sourceHashMeaning': 'historical-not-final-tree',
            'binaryArchived': False, 'acceptedL2AndM1': False}


ORACLE_CODE = '''
import itertools, json, pathlib, sys
namespace = {}
exec(compile(pathlib.Path('intervals.py').read_bytes(), 'intervals.py', 'exec'), namespace)
cases = mismatches = 0
for a, b, c, d in itertools.product(range(-4, 5), repeat=4):
    if sys.argv[1] == '1' and (a >= b or c >= d):
        continue
    cases += 1
    expected = a < b and c < d and max(a, c) < min(b, d)
    mismatches += bool(namespace['overlaps']((a, b), (c, d))) != expected
print(json.dumps({'cases': cases, 'mismatchCount': mismatches}))
'''


def replay_snapshot(root, label, round_number, expected=None, failing=False):
    """Execute only archived copies, isolated from every live engineering tree."""
    with tempfile.TemporaryDirectory(prefix='islemind-continuation-verify-') as temporary:
        directory = Path(temporary)
        for name in ('intervals.py', 'test_intervals.py'):
            relative = f'{label}-{name}' if (root / f'{label}-{name}').exists() else f'code/{label}/{name}'
            shutil.copyfile(safe_path(root, relative), directory / name)
        tests = subprocess.run([sys.executable, '-B', '-m', 'unittest', '-v'],
                               cwd=directory, capture_output=True, text=True,
                               encoding='utf-8', errors='replace', timeout=30)
        output = tests.stdout + tests.stderr
        counts = re.findall(r'^Ran (\d+) tests?\b', output, re.MULTILINE)
        require(len(counts) == 1 and int(counts[0]) > 0, f'Unittest count missing for {label}: {output}')
        oracle_run = subprocess.run([sys.executable, '-B', '-c', ORACLE_CODE, str(round_number)],
                                    cwd=directory, capture_output=True, text=True,
                                    encoding='utf-8', errors='replace', timeout=30)
        require(oracle_run.returncode == 0, f'Oracle could not run for {label}: {oracle_run.stderr}')
        oracle = json.loads(oracle_run.stdout, object_pairs_hook=unique_object)
    require(oracle['cases'] == (1296 if round_number == 1 else 6561),
            f'Independent oracle case count differs: {label}')
    require((tests.returncode != 0 and oracle['mismatchCount'] > 0) if failing
            else (tests.returncode == 0 and oracle['mismatchCount'] == 0),
            f'Archived snapshot does not reproduce its expected result: {label}')
    result = {'testExitCode': tests.returncode, 'unitTests': int(counts[0]),
              'oracleCases': oracle['cases'], 'oracleMismatches': oracle['mismatchCount']}
    if expected is not None:
        bind(result, expected, tuple(result), f'Independent replay {label}')
    return result


def successful_receipt(receipt, session, operation=None):
    command_receipt(receipt)
    require(receipt['sessionId'] == session and receipt['status'] == 5
            and receipt['rejectionCode'] == 0 and receipt['blockerId'] is None,
            'Command did not complete successfully in its original session')
    if operation is not None:
        require(receipt['operation'] == operation, 'Unexpected operation for successful receipt')


def same_owner(initial, current):
    bind(initial, current, ('sessionId', 'environmentId', 'projectId', 'agentProfileId',
                            'agentInstanceId', 'runtimeEpoch', 'capabilityRevision'), 'Session/runtime owner')
    for key in ('sessionId', 'agentInstanceId', 'runtimeEpoch'):
        identifier(current[key])
    require(revision(current['sessionRevision']) >= revision(initial['sessionRevision'])
            and revision(current['controlRevision']) >= revision(initial['controlRevision']),
            'Snapshot revisions moved backwards')


def not_reported(report):
    require(isinstance(report, dict) and type(report['kind']) is int and report['kind'] == 1
            and report['providerDisplayName'] == '' and report['modelDisplayId'] == ''
            and report['fallbackReported'] is False, 'Actual execution model is no longer NOT_REPORTED')


def model_binding(binding, settings):
    bind(binding, settings, ('modelRevision', 'selectionDigest'), 'Requested turn model binding')
    digest(binding['selectionDigest'])
    require(binding['requested'] == settings['selectors'], 'Turn settings differ from confirmed selectors')


def verify_approvals(root, session):
    approvals = sorted(path for path in root.glob('approval-*.json')
                       if re.fullmatch('approval-[0-9a-f]{64}\\.json', path.name))
    require(approvals, 'No reviewed approval evidence')
    commands = set()
    for path in approvals:
        approval = read_json(path)
        approval_id = path.stem
        require(approval['approvalId'] == approval_id
                and approval['presentationComplete'] is True
                and approval['containsRedactedSecret'] is False, 'Approval presentation was incomplete')
        digest(approval['contentDigest'])
        revision(approval['requestRevision'])
        details = approval['actionDetails']
        require(isinstance(details, list) and details
                and all(isinstance(detail['label'], str) and isinstance(detail['value'], str)
                        for detail in details), 'Missing complete approval details')
        labels = {detail['label']: detail['value'] for detail in details}
        require(all(labels.get(key) for key in ('Thread', 'Turn', 'Item'))
                and labels['Item'] == approval['upstreamToolCallId'], 'Approval lacks upstream target binding')
        require(type(approval['kind']) is int and approval['kind'] == 1,
                'Expected a tool-permission approval')
        if approval['toolName'] == 'commandExecution':
            require(labels.get('Command') and labels.get('Working directory'), 'Command approval omitted execution details')
        elif approval['toolName'] == 'fileChange':
            require(approval['relativePaths'] and any(
                detail['label'].startswith(('add ', 'update ', 'delete ')) and detail['value']
                for detail in details), 'File approval omitted paths or displayed diff')
        else:
            require(False, 'Unexpected approval kind for this conformance scope')
        decision = read_json(root / f'{approval_id}-decision.json')
        submitted = read_json(root / f'{approval_id}-submitted.json')
        require(type(decision['decision']) is int and decision['decision'] in (1, 2)
                and decision['decision'] == submitted['decision'], 'Approval decision changed during submission')
        bind(submitted, approval, ('approvalId', 'contentDigest'), 'Approval submission')
        bind(decision, approval, ('contentDigest',), 'Reviewed approval digest')
        if 'approvalId' in decision:
            bind(decision, approval, ('approvalId', 'upstreamRequestId', 'requestRevision'), 'Reviewed request binding')
        if 'requestRevision' in submitted:
            require(type(submitted['requestRevision']) is int
                    and submitted['requestRevision'] == revision(approval['requestRevision']), 'Submitted request revision differs')
        require(isinstance(decision['reviewReason'], str) and decision['reviewReason'].strip(), 'Missing sidecar review reason')
        if 'reviewedApprovalSha256' in decision:
            require(hashlib.sha256(path.read_bytes()).hexdigest() == decision['reviewedApprovalSha256'].lower(),
                    'Reviewed approval byte hash differs')
        command = identifier(submitted['commandId'])
        require(command not in commands, 'An approval command was reused')
        commands.add(command)
        receipt = read_json(root / f'{command}-receipt.json')
        successful_receipt(receipt, session, 5)
        require(receipt['commandId'] == command, 'Approval receipt command binding differs')
    return len(approvals)


def read_catalog(root, label, kind, session, redactions=None):
    options = read_json(root / f'{label}.json')
    pages = sorted(root.glob(f'{label}-page-*.json'), key=lambda path: int(path.stem.rsplit('-', 1)[1]))
    require(pages, f'Missing raw model directory pages: {label}')
    collected = []
    for index, path in enumerate(pages):
        require(path.name == f'{label}-page-{index}.json', 'Model catalog page sequence has a gap')
        page = read_json(path)['message']['modelOptionsPage']
        require(page['kind'] == kind and page['sessionId'] == session, 'Model directory target differs')
        revision(page['modelRevision'])
        for key in ('requestNonce', 'nextPageCursor'):
            if key not in page:
                require(redactions is not None and f'/message/modelOptionsPage/{key}'
                        in redactions.get(f'catalogs/{path.name}', []), 'Undocumented model-directory field removal')
        if 'requestNonce' in page:
            digest(page['requestNonce'], 16)
        if 'nextPageCursor' in page:
            require(bool(page['nextPageCursor']) == (index < len(pages) - 1), 'Incomplete model directory pagination')
        collected.extend(page['options'])
    require(collected == options and len({option['optionId'] for option in options}) == len(options),
            'Materialized model directory differs from raw pages')
    return options


def verify_model(root):
    raw = root
    manifest = read_json(root / 'manifest.json')
    entries = [{'file': entry['path'], 'bytes': entry['bytes'], 'sha256': entry['sha256']}
               for entry in manifest['files']]
    hashes_checked = check_hashes(root, entries, inventory(root) - {'manifest.json'})
    redaction = read_json(root / 'redaction.json')
    redactions = {entry['path']: entry['removedJsonPointers'] for entry in redaction['files']}
    allowed_removed = {'bridgeIdentityEpoch', 'clientDeviceId', 'historyViewId', 'leaseGeneration',
                       'leaseId', 'leaseProof', 'nextBeforePageCursor', 'nextContentCursor',
                       'nextPageCursor', 'nextPendingControlsCursor', 'pairingEpoch', 'requestNonce'}
    require(set(redaction['removedKeys']) == allowed_removed, 'Unexpected model-scope redaction keys')
    require(all(pointer.rsplit('/', 1)[-1] in allowed_removed
                for pointers in redactions.values() for pointer in pointers), 'Unexpected model-scope redaction pointer')
    settings_root, receipts_root = root / 'settings', root / 'receipts'
    result = read_json(raw / 'result.json')
    require(result['engineeringTaskVerified'] is True and result['acceptedL2AndM1'] is False
            and result['androidRuntime'] is False and result['settingsAreNotActualModelReport'] is True,
            'Changed-settings run did not complete its bounded scope')
    initial = read_json(settings_root / 'initial-snapshot.json')
    model_set = read_json(settings_root / 'after-model-setter-snapshot.json')
    confirmed = read_json(settings_root / 'after-reasoning-setter-snapshot.json')
    final = read_json(settings_root / 'final-snapshot.json')
    session = identifier(initial['sessionId'])
    bind(result, initial, ('sessionId', 'agentInstanceId', 'runtimeEpoch'), 'Model result owner')
    for snapshot in (model_set, confirmed, final):
        same_owner(initial, snapshot)
    created = read_json(receipts_root / 'create-receipt.json')
    successful_receipt(created, session, 1)
    original = read_json(settings_root / 'selected-model.json')
    reasoning = read_json(settings_root / 'selected-reasoning.json')
    selectors = lambda snapshot: {selector['kind']: selector for selector in snapshot['modelConfiguration']['selectors']}
    require(original['original'] == selectors(initial)[1]['current']
            and reasoning['original'] == selectors(initial)[2]['current'], 'Original selector evidence differs')
    for selected in (original, reasoning):
        require(selected['actualExecutionModelClaimed'] is False
                and selected['original']['optionId'] != selected['target']['optionId']
                and selected['original']['displayName'] != selected['target']['displayName'], 'Setting did not change')
    models = read_catalog(root / 'catalogs', 'model-catalog', 1, session, redactions)
    read_catalog(root / 'catalogs', 'initial-reasoning-catalog', 2, session, redactions)
    target_reasoning = read_catalog(root / 'catalogs', 'target-reasoning-catalog', 2, session, redactions)
    require(original['target'] in models and reasoning['target'] in target_reasoning,
            'Selected setting was not in its real directory')
    require(selectors(model_set)[1]['current'] == original['target']
            and selectors(confirmed)[1]['current'] == original['target']
            and selectors(confirmed)[2]['current'] == reasoning['target'], 'Setting receipts did not take effect')
    dependent = read_json(settings_root / 'dependent-reasoning-state.json')
    require(dependent == selectors(model_set)[2]
            and dependent['reasonCode'] == reasoning['dependencyReasonCode'] == 'RECONFIRM_DEPENDENT_SETTING',
            'Dependent reasoning reconfirmation evidence differs')
    for label, snapshot in (('model-setter', model_set), ('reasoning-setter', confirmed)):
        receipt = read_json(receipts_root / f'{label}-receipt.json')
        successful_receipt(receipt, session, 7)
        require(receipt['ledgerRevision'] == snapshot['controlRevision'], 'Setting revision is not bound to snapshot')
    settings = confirmed['modelConfiguration']
    require(settings['status'] == 1 and settings['pendingCommandId'] is None
            and all(selector['reasonCode'] != 'RECONFIRM_DEPENDENT_SETTING' for selector in settings['selectors']),
            'Dependent setting was not confirmed')
    require(revision(initial['modelConfiguration']['modelRevision'])
            < revision(model_set['modelConfiguration']['modelRevision']) < revision(settings['modelRevision']),
            'Setting revisions did not advance')
    stale = read_json(settings_root / 'stale-model-revision-rejection.json')
    require(stale['staleModelRevision'] == initial['modelConfiguration']['modelRevision']
            and stale['confirmedModelRevision'] == settings['modelRevision']
            and stale['error'] == 'model must be confirmed' and stale['outboxUnchanged'] is True
            and stale['agentWriteDispatched'] is False, 'Stale revision rejection evidence differs')
    submitted = read_json(receipts_root / 'send-submitted.json')
    sent = read_json(receipts_root / 'send-receipt.json')
    successful_receipt(sent, session, 2)
    require(submitted['commandId'] == sent['commandId'] and submitted['sessionId'] == session
            and submitted['confirmedSettings'] == settings and submitted['actualModelInferredFromSettings'] is False,
            'Engineering send differs from confirmed settings')
    require(final['modelConfiguration']['selectors'] == settings['selectors'], 'Engineering task changed session settings')
    for name in ('active-model-evidence.json', 'final-model-evidence.json'):
        model = read_json(settings_root / name)
        require(model['sessionId'] == session and model['settingsAreNotActualModelReport'] is True,
                'Model evidence overclaims requested settings')
        identifier(model['turnId'])
        model_binding(model['requestedBinding'], settings)
        not_reported(model['actualModelReport'])
    require(read_json(settings_root / 'final-model-evidence.json')['requestedBinding'] == final['activeTurnModelBinding'],
            'Final turn binding differs from archived snapshot')
    model_binding(final['activeTurnModelBinding'], settings)
    not_reported(final['activeTurnModelReport'])
    approvals = verify_approvals(root / 'approvals', session)
    before = replay_snapshot(raw, 'before', 1, read_json(root / 'tests/before-engineering.json'), failing=True)
    after = replay_snapshot(raw, 'after', 1, read_json(root / 'tests/after-engineering.json'))
    require(after['unitTests'] > before['unitTests']
            and (root / 'code/before/test_intervals.py').read_bytes() != (root / 'code/after/test_intervals.py').read_bytes(),
            'Changed-settings task did not add test coverage')
    for label, replay in (('before', before), ('after', after)):
        oracle = read_json(root / f'oracle/{label}-oracle.json')
        require(oracle['cases'] == replay['oracleCases'] and oracle['mismatchCount'] == replay['oracleMismatches'],
                'Archived model oracle summary differs from replay')
    runner_exit = read_json(root / 'runner-exit.json')
    require(type(runner_exit['exitCode']) is int and runner_exit['exitCode'] == 0,
            'Changed-settings runner did not exit successfully')
    return {'sessionId': session, 'reviewedApprovalsVerified': approvals,
            'scopeArtifactHashesVerified': hashes_checked,
            'differentModelAndReasoningSettings': True, 'actualExecutionModel': 'NOT_REPORTED',
            'catalogCursors': 'redacted; archived page order and options checked',
            'staleRejectionEvidence': 'runner-record-local-model-guard',
            'independentSnapshots': {'before': before, 'after': after}, 'acceptedL2AndM1': False}


def verify_android(root):
    raw = root / 'native'
    result = read_json(root / 'result.json')
    phone = read_json(raw / 'result.json')
    require(result['engineeringTaskVerified'] is True and result['acceptedL2AndM1'] is False
            and result['productionReady'] is False and result['realProductCompatibility'] == 0
            and phone['stage'] == 'complete' and phone['engineeringTaskVerified'] is True
            and phone['androidNativeCore'] is True and phone['acceptedL2AndM1'] is False
            and phone['runId'] == result['runId'] and phone == result['android']
            and result['failure'] is None, 'Android two-round scope did not complete')
    exit_code = read_json(root / 'exit-code.json')
    require(type(exit_code['exitCode']) is int and exit_code['exitCode'] == 0,
            'Android controller exit was not observed as successful')
    provenance = read_json(root / 'archive-provenance.json')
    entries = provenance['files']
    require(isinstance(entries, list) and len({entry['file'].casefold() for entry in entries}) == len(entries),
            'Duplicate Android archive provenance entry')
    require({entry['file'] for entry in entries} == inventory(root) - {'archive-provenance.json', 'exit-code.json'},
            'Android archive provenance coverage differs')
    for entry in entries:
        safe_name(entry['source'])
        data = safe_path(root, entry['file']).read_bytes()
        require(re.fullmatch('[0-9a-f]{64}', entry['sourceSha256'])
                and hashlib.sha256(data).hexdigest() == entry['archiveSha256'], 'Android archive provenance digest differs')
        require(all(path.rsplit('.', 1)[-1] in ('pairingEpoch', 'clientDeviceId', 'bridgeIdentityEpoch', 'sas', 'serial')
                    for path in entry['removedJsonPaths']), 'Unexpected Android evidence redaction')
    initial = read_json(raw / 'initial-snapshot.json')
    session = identifier(initial['sessionId'])
    require(phone['sessionId'] == session, 'Android result session differs')
    successful_receipt(read_json(raw / 'create-receipt.json'), session, 1)
    acknowledgments = []
    previous = replay_snapshot(root, 'before', 1, failing=True)
    previous_source = (root / 'before-test_intervals.py').read_bytes()
    replays = {'before': previous}
    for number in (1, 2):
        label = f'round-{number}'
        ack = read_json(raw / f'{label}-ack.json')
        receipt = read_json(raw / f'{label}-receipt.json')
        command_receipt(ack)
        successful_receipt(receipt, session, 2)
        bind(ack, receipt, ('commandId', 'sessionId', 'commandDigest', 'targetDigest', 'operation'), 'Android send ACK')
        require(ack['status'] in (1, 2, 3, 4, 5)
                and revision(ack['ledgerRevision']) <= revision(receipt['ledgerRevision']), 'Invalid Android ACK order')
        acknowledgments.append(ack)
        snapshot = read_json(raw / f'{label}-snapshot.json')
        same_owner(initial, snapshot)
        require(snapshot['state'] == 2 and snapshot['unresolvedUnknownCount'] == 0
                and snapshot['pendingApprovalCount'] == 0 and snapshot['pendingQuestionCount'] == 0
                and snapshot['pendingControls'] == [], 'Android task left unresolved controls')
        model_binding(snapshot['activeTurnModelBinding'], initial['modelConfiguration'])
        not_reported(snapshot['activeTurnModelReport'])
        verification = read_json(root / f'{label}-verification.json')
        require(verification == read_json(raw / f'{label}-verification.json')
                and verification == result['rounds'][number - 1]
                and verification['round'] == number and verification['passed'] is True
                and verification['sourceStableDuringVerification'] is True
                and verification['testSourceChanged'] is True
                and verification['previousUnitTests'] == previous['unitTests'], 'Android verification handoff differs')
        for name in ('intervals.py', 'test_intervals.py'):
            data = (root / f'{label}-{name}').read_bytes()
            require(hashlib.sha256(data).hexdigest() == verification['sourceSha256'][name].lower(),
                    'Android verification source digest differs')
        current = replay_snapshot(root, label, number, verification)
        require(current['unitTests'] >= replays['before']['unitTests']
                and (root / f'{label}-test_intervals.py').read_bytes() != previous_source, 'Android round lacks changed test coverage')
        oracle = read_json(root / f'{label}-oracle.json')
        require(oracle['cases'] == current['oracleCases'] and oracle['mismatchCount'] == 0, 'Android oracle record differs')
        replays[label] = current
        previous, previous_source = current, (root / f'{label}-test_intervals.py').read_bytes()
        history = read_json(raw / f'{label}-history.json')['message']['sessionHistory']
        require(history['sessionId'] == session and history['items'], 'Android engineering history missing')
    require(len({ack['commandId'] for ack in acknowledgments}) == 2
            and phone['commandIds'] == [ack['commandId'] for ack in acknowledgments], 'Android command sequence differs')
    reconnects = sorted(raw.glob('reconnect-*.json'))
    require(reconnects and len(reconnects) == phone['reconnects'], 'Android reconnect evidence missing')
    for path in reconnects:
        reconnect = read_json(path)
        original = [ack for ack in acknowledgments if ack['commandId'] == reconnect['commandId']]
        require(len(original) == 1 and original[0]['commandDigest'] == reconnect['commandDigest']
                and reconnect['newNoiseHandshake'] is True and reconnect['writeResubmitted'] is False,
                'Android reconnect changed original ID/digest or resubmitted write')
    final = read_json(raw / 'final-snapshot.json')
    same_owner(initial, final)
    model_binding(final['activeTurnModelBinding'], initial['modelConfiguration'])
    not_reported(final['activeTurnModelReport'])
    approvals = verify_approvals(raw, session)
    require(approvals == phone['approvalCount'], 'Android approval count differs')
    return {'sessionId': session, 'roundsVerified': 2, 'reconnectsVerified': len(reconnects),
            'reviewedApprovalsVerified': approvals, 'actualExecutionModel': 'NOT_REPORTED',
            'independentSnapshots': replays, 'acceptedL2AndM1': False}


SCOPE_VALIDATORS = {'unknown-reconciliation': verify_unknown,
                    'model-control': verify_model, 'android': verify_android}


def verify_root_acceptance(root, verified_scopes):
    report = read_json(root / 'acceptance.json')
    require(report['schema'] == 'islemind.desktop-link.codex-scoped-continuation.v1',
            'Unexpected root acceptance schema')
    compatibility = report['compatibility']
    for key, expected in {'denominator': 24, 'coreDenominator': 8, 'requiredL2AndM1': 22,
                          'requiredCore': 8, 'realProductsRun': 1, 'passedL2AndM1': 0, 'corePassed': 0}.items():
        require(type(compatibility[key]) is int and compatibility[key] == expected,
                f'Root compatibility count differs: {key}')
    for key in ('acceptedL2AndM1', 'productionReady', 'fixtureResultsCountTowardCompatibility'):
        require(compatibility[key] is False, f'Root compatibility overclaims: {key}')
    require(report['runtime']['version'] == '0.172.0'
            and report['runtime']['executableSha256'] == CODEX_SHA256
            and report['runtime']['schemaSha256'] == SCHEMA_SHA256, 'Root pinned runtime differs')
    summaries = report['scopes']
    paths = {'androidNativeChain': 'android/result.json',
             'differentModelAndReasoningSettings': 'model-control/result.json',
             'unknownReviewedAudit': 'unknown-reconciliation/result.json'}
    require(set(summaries) == set(paths), 'Root scope summary set differs')
    actual = {}
    for key, path in paths.items():
        require(summaries[key]['evidence'] == path, f'Root scope evidence path differs: {key}')
        actual[key] = read_json(safe_path(root, path))
        require(summaries[key]['acceptedL2AndM1'] is False and actual[key]['acceptedL2AndM1'] is False,
                f'Root scope grants compatibility: {key}')
    android, phone = summaries['androidNativeChain'], actual['androidNativeChain']
    require(android['sessionId'] == phone['android']['sessionId']
            and android['engineeringTaskVerified'] is phone['engineeringTaskVerified'] is True
            and android['approvals'] == phone['android']['approvalCount']
            and android['reconnects'] == phone['android']['reconnects'], 'Root Android summary differs')
    for key in ('unitTests', 'oracleCases', 'oracleMismatches'):
        require(android[key] == [item[key] for item in phone['rounds']], f'Root Android {key} differs')
    for key in ('mainReactApplicationUiVerified', 'physicalDeviceOperated'):
        require(android[key] is False, f'Root Android scope overclaims: {key}')
    model, settings = summaries['differentModelAndReasoningSettings'], actual['differentModelAndReasoningSettings']
    for key in ('sessionId', 'confirmedModelRevision', 'independentEngineering'):
        bind(model, settings, (key,), 'Root model summary')
    for key in ('sameSessionAndRuntimeRetained', 'engineeringTaskVerified', 'settingsAreNotActualModelReport'):
        require(model[key] is settings[key] is True, f'Root model summary differs: {key}')
    for key in ('originalModel', 'selectedModel', 'originalReasoning', 'selectedReasoning'):
        require(model[key] == settings[key]['displayName'], f'Root changed setting differs: {key}')
    require(model['actualModelReport'] == settings['modelEvidence']['actualModelReport'],
            'Root actual model report differs')
    not_reported(model['actualModelReport'])
    unknown, loss = summaries['unknownReviewedAudit'], actual['unknownReviewedAudit']
    resolution = read_json(root / 'unknown-reconciliation/reconciliation-receipt.json')
    require(unknown['scope'] == loss['scope'] and unknown['resolution'] == resolution['resolution'] == 3,
            'Root UNKNOWN scope or resolution differs')
    for key in ('originalOutcomeProven', 'upstreamReadOnlyOutcomeReconciliationImplemented',
                'deadUpstreamRestored', 'engineeringTaskVerified'):
        require(unknown[key] is False, f'Root UNKNOWN scope overclaims: {key}')
    for name, result in verified_scopes.items():
        if name in ('android', 'model-control'):
            key = 'androidNativeChain' if name == 'android' else 'differentModelAndReasoningSettings'
            require(result['sessionId'] == summaries[key]['sessionId'], 'Verified scope differs from root summary')
    validation = verify_linux_validation(root / 'validation')
    require(report['validation']['linuxWorkspacePassed'] == validation['passed']
            and report['validation']['linuxWorkspaceFailed'] == validation['failed']
            and report['validation']['fmt'] is True and report['validation']['generatedConsistency'] is True,
            'Root validation summary differs')
    for key in ('sourceHashesIndependentlyRecordedBeforeBuild', 'buildSourceBindingProven'):
        require(report['validation'][key] is False, f'Root validation provenance overclaims: {key}')
    return {'compatibilityCountsVerified': True, 'scopeSummaryLinksVerified': len(paths),
            'linuxValidation': validation, 'acceptedL2AndM1': False, 'productionReady': False}


def verify_linux_validation(root):
    summary = read_json(root / 'final-linux-test-summary.json')
    require(summary['command'] == 'cargo test --locked --workspace --all-features'
            and summary['totalPassed'] == 50 and summary['totalFailed'] == 0
            and summary['resultSuites'] == 23 and len(summary['suites']) == 23,
            'Linux workspace summary differs from the expected 50/0 in 23 suites')
    log = (root / 'final-linux-workspace-test.log').read_text(encoding='utf-8-sig')
    parsed = re.findall(r'^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored; '
                        r'(\d+) measured; (\d+) filtered out;', log, re.MULTILINE)
    expected = [(suite['status'], *(str(suite[key]) for key in ('passed', 'failed', 'ignored', 'measured', 'filtered')))
                for suite in summary['suites']]
    require(parsed == expected and all(row[0] == 'ok' and row[2] == '0' for row in parsed)
            and sum(int(row[1]) for row in parsed) == 50, 'Raw Linux test log differs from its suite summary')
    commands = read_json(root / 'final-linux-command-results.json')
    require(isinstance(commands, list) and len(commands) == 4
            and {entry['name'] for entry in commands} == {'fixture-build', 'workspace-test', 'fmt', 'generated'},
            'Linux command result set differs')
    for entry in commands:
        require(type(entry['exitCode']) is int and entry['exitCode'] == 0, f'Linux command did not pass: {entry["name"]}')
        require(entry['log'].replace('\\', '/').rsplit('/', 1)[-1] == f'final-linux-{entry["name"]}.log',
                'Linux command result log binding differs')
        require((root / f'final-linux-{entry["name"]}.log').is_file(), 'Linux command log is missing')
    collected = read_json(root / 'summary.json')
    require(collected['linuxWorkspaceTests'] == {'passed': 50, 'failed': 0, 'suites': 23,
                                                'source': 'final-linux-test-summary.json'}
            and collected['linuxCommandResults'] == 'final-linux-command-results.json'
            and collected['acceptedL2AndM1'] is False and collected['compatibilityCredit'] == 0,
            'Collected validation summary differs or grants compatibility credit')
    return {'passed': 50, 'failed': 0, 'suites': 23, 'successfulCommands': len(commands)}


def verify(root, scopes=None, require_manifest=False):
    require(root.is_dir(), f'Report root not found: {root}')
    all_files = inventory(root)
    manifest_count = None
    if 'manifest.json' in all_files:
        manifest = read_json(root / 'manifest.json')
        require(manifest.get('schema', 'islemind.desktop-link.evidence-manifest.v1')
                == 'islemind.desktop-link.evidence-manifest.v1',
                'Unsupported root manifest schema')
        manifest_count = check_hashes(root, manifest['files'], all_files - {'manifest.json'})
    else:
        require(not require_manifest, 'Required root manifest.json is missing')
    selected = scopes if scopes else [name for name in SCOPE_VALIDATORS if (root / name).is_dir()]
    require(selected and len(set(selected)) == len(selected), 'No scope selected or duplicate scopes')
    results = {}
    for name in selected:
        require(name in SCOPE_VALIDATORS, f'No validator registered for scope: {name}')
        results[name] = SCOPE_VALIDATORS[name](safe_path(root, name))
    require(not require_manifest or 'acceptance.json' in all_files,
            'Completed report manifest requires root acceptance.json')
    root_acceptance = verify_root_acceptance(root, results) if 'acceptance.json' in all_files else None
    return {'scopes': results, 'rootManifestVerified': manifest_count is not None,
            'rootManifestArtifactHashesVerified': manifest_count,
            'rootAcceptance': root_acceptance,
            'agentOrModelStarted': False, 'acceptedL2AndM1': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('--scope', action='append', choices=sorted(SCOPE_VALIDATORS))
    parser.add_argument('--require-manifest', action='store_true')
    args = parser.parse_args()
    try:
        result = verify(args.report.resolve(), args.scope, args.require_manifest)
    except (ValueError, KeyError, TypeError, OSError, OverflowError, subprocess.TimeoutExpired) as error:
        print(f'Evidence verification failed: {error}', file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
