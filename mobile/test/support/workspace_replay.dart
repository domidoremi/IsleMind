import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

const workspaceQuote = 'Synthetic tide is at 16:20.';
const workspaceQuestion = 'Archive the synthetic tide reading.';
const offlineQuestion = 'Read the synthetic tide without saving.';
const workspaceAnswer = 'The synthetic tide is at 16:20 [1].';
const twoNoteQuestion = 'Propose one note for each synthetic ferry reading.';
const ferrySources = {
  'Ferry Alpha': 'Synthetic ferry Alpha departs at 08:15.',
  'Ferry Beta': 'Synthetic ferry Beta departs at 11:30.',
};
const firstNoteTitle = 'First approved fixture note';
const secondNoteTitle = 'Second fixture note';
const twoNoteAnswer = 'Both ferry readings were reviewed [1] [2].';
const renameQuestion = 'Suggest a better title for the synthetic trade log.';
const refuseRenameQuestion =
    'Suggest a better title for the synthetic manifest.';
const stopRenameQuestion = 'Suggest a better title for the synthetic roster.';
const interruptRenameQuestion =
    'Suggest a better title for the synthetic dispatch.';
const renameOriginalTitle = 'Trade log original';
const refuseRenameOriginalTitle = 'Cargo manifest original';
const stopRenameOriginalTitle = 'Dock roster original';
const interruptRenameOriginalTitle = 'Harbor dispatch original';
const _renameSources = {
  renameQuestion: renameOriginalTitle,
  refuseRenameQuestion: refuseRenameOriginalTitle,
  stopRenameQuestion: stopRenameOriginalTitle,
  interruptRenameQuestion: interruptRenameOriginalTitle,
};
const renameProposedTitle = 'Harbor inventory';
const renameBody = 'Synthetic inventory: 17 crates.\n  Check again at dawn.';
const _followUpQuestion = 'What changed in the synthetic tide schedule?';
const _oldTideSearch = 'RSFLTIDEOLD';
const _followUpSearch = 'RSFLTIDENEW';
const _oldTideTitle = 'Fixture Tide Previous';
const _newTideTitle = 'Fixture Tide Updated';
// The marker search returns a window of each imported LF-terminated document.
const _oldTideExcerpt = ' synthetic tide: 14:05. $_oldTideSearch.\n';
const _newTideExcerpt = ' synthetic tide: 16:20. $_followUpSearch.\n';
const _tideSources = {
  _oldTideTitle: _oldTideExcerpt,
  _newTideTitle: _newTideExcerpt,
};
const workspaceFixtureModel = 'workbuddy/host-fixture';
const workspaceFixtureKey = 'synthetic-host-fixture-only';
const workspaceFixtureUa = 'IsleMind-fixture/1.0 (Android)';

const workspaceFixtureCatalog = {
  'data': [
    {
      'id': workspaceFixtureModel,
      'native_endpoints': ['/v1/chat/completions'],
      'tool_call': true,
      'modalities': {
        'input': ['text'],
        'output': ['text'],
      },
    },
  ],
};

Future<void> workspaceReply(
  HttpRequest request,
  List<(String, int)> received, {
  bool saveSecond = false,
  bool batchReads = false,
  Map<String, List<int>>? followUpStages,
}) async {
  final res = request.response;
  final bytes = BytesBuilder(copy: false);
  await for (final chunk in request) {
    if (bytes.length + chunk.length > 65536) {
      throw const FormatException('Workspace fixture request exceeds 64 KiB');
    }
    bytes.add(chunk);
  }
  final data = jsonDecode(utf8.decode(bytes.takeBytes())) as Map;
  final messages = data['messages'] as List;
  final user = jsonDecode((messages[1] as Map)['content'] as String) as Map;
  final question = user['question'] as String;
  final twoNotes = question == twoNoteQuestion;
  final renameSource = _renameSources[question];
  final rename = renameSource != null;
  final followUp = followUpStages != null && question == _followUpQuestion;
  final available = user['available_sources'] as List;
  if ((!followUp &&
          question != workspaceQuestion &&
          question != offlineQuestion &&
          !rename &&
          !twoNotes) ||
      data['model'] != workspaceFixtureModel ||
      data['stream'] != true ||
      (!followUp && available.length != (twoNotes ? 2 : 1))) {
    throw StateError('Unexpected workspace prompt or destination');
  }
  if (rename && (available.single as Map)['title'] != renameSource) {
    throw StateError('Wrong document in the rename preview');
  }

  Map<String, Object> call(
    int index,
    String id,
    String name,
    Map<String, Object> args,
  ) => {
    'index': index,
    'id': id,
    'type': 'function',
    'function': {'name': name, 'arguments': jsonEncode(args)},
  };
  Map<String, Object> read(int number, {int index = 0}) => call(
    index,
    'read-$number',
    'read_workspace_excerpt',
    {'source_number': number},
  );
  Map<String, Object> invoke(Map<String, Object> call) => {
    'tool_calls': [call],
  };
  Map<String, Object> propose(int number, String title) => invoke(
    call(0, 'proposal-$number', 'propose_save_note', {
      'source_number': number,
      'title': title,
    }),
  );
  void checkRead(int number, int index) {
    final tool = messages[index] as Map;
    final result = jsonDecode(tool['content'] as String) as Map;
    final title = (available[number - 1] as Map)['title'];
    final expected = followUp
        ? _tideSources[title]
        : twoNotes
        ? ferrySources[title]
        : rename
        ? renameBody
        : workspaceQuote;
    if (expected == null ||
        tool['role'] != 'tool' ||
        tool['tool_call_id'] != 'read-$number' ||
        result['source_number'] != number ||
        result['excerpt'] != expected) {
      throw StateError('Wrong reviewed excerpt');
    }
  }

  void checkReadBatch() {
    final assistant = messages[2] as Map;
    final calls = assistant['tool_calls'] as List;
    if (assistant['role'] != 'assistant' || calls.length != 2) {
      throw StateError('Both read calls must be in one assistant message');
    }
    for (var index = 0; index < calls.length; index++) {
      final number = index + 1;
      final entry = calls[index] as Map;
      final function = entry['function'] as Map;
      final arguments = jsonDecode(function['arguments'] as String) as Map;
      if (entry['id'] != 'read-$number' ||
          function['name'] != 'read_workspace_excerpt' ||
          arguments.length != 1 ||
          arguments['source_number'] != number) {
        throw StateError('Unexpected read call in the batch');
      }
    }
  }

  void checkReceipt(int index, int number, String status) {
    final receipt = messages[index] as Map;
    final result = jsonDecode(receipt['content'] as String) as Map;
    if (receipt['tool_call_id'] != 'proposal-$number' ||
        result.length != 1 ||
        result['status'] != status) {
      throw StateError('The continuation got an invalid receipt');
    }
  }

  final tools = (data['tools'] as List? ?? const [])
      .map((entry) => (entry['function'] as Map)['name'])
      .toList();
  Map<String, Object> delta;
  if (followUp) {
    final titles = <String>[];
    for (final entry in available.cast<Map<String, dynamic>>()) {
      final title = entry['title'];
      if (title is! String ||
          !_tideSources.containsKey(title) ||
          titles.contains(title) ||
          entry['source_number'] != titles.length + 1 ||
          entry.length != 2) {
        throw StateError('Unexpected reviewed tide source');
      }
      titles.add(title);
    }
    if (titles.isEmpty) throw StateError('No tide source reviewed');
    final initial = titles.length == 1 && titles.single == _oldTideTitle;
    final comparison = titles.length == 2;
    final wire = jsonEncode(data);
    if ((!initial &&
            !comparison &&
            (wire.contains(_oldTideTitle) || wire.contains(_oldTideSearch))) ||
        (initial &&
            (wire.contains(_newTideTitle) || wire.contains(_followUpSearch))) ||
        (messages.length == 2 &&
            (wire.contains(_oldTideSearch) ||
                wire.contains(_followUpSearch)))) {
      throw StateError('An unrequested tide excerpt or title was sent');
    }
    const searchTool = 'suggest_workspace_search';
    switch (messages.length) {
      case 2 when tools.length == 1 && tools.single == 'read_workspace_excerpt':
        delta = comparison
            ? {
                'tool_calls': [read(1), read(2, index: 1)],
              }
            : invoke(read(1));
      case 4
          when !comparison && tools.length == 1 && tools.single == searchTool:
        checkRead(1, 3);
        delta = initial
            ? invoke(
                call(0, 'search-updated', searchTool, {
                  'query': _followUpSearch,
                }),
              )
            : {'content': 'Updated tide: 16:20 [1].'};
      case 5 when comparison && tools.length == 1 && tools.single == searchTool:
        checkReadBatch();
        checkRead(1, 3);
        checkRead(2, 4);
        final old = titles.indexOf(_oldTideTitle) + 1;
        final updated = titles.indexOf(_newTideTitle) + 1;
        delta = {
          'content':
              'Previous tide: 14:05 [$old]. Updated tide: 16:20 [$updated].',
        };
      default:
        throw StateError('Unexpected tide follow-up transcript or tools');
    }
    final stage = initial
        ? 'initial'
        : comparison
        ? 'comparison'
        : 'onlyNew';
    followUpStages.putIfAbsent(stage, () => []).add(messages.length);
  } else if (rename) {
    switch (messages.length) {
      case 2 when tools.length == 1 && tools.single == 'read_workspace_excerpt':
        delta = invoke(read(1));
      case 4
          when tools.contains('propose_rename_document') &&
              !tools.contains('propose_save_note'):
        checkRead(1, 3);
        delta = invoke(
          call(0, 'rename-proposal', 'propose_rename_document', {
            'source_number': 1,
            'title': renameProposedTitle,
          }),
        );
      default:
        throw StateError('Unexpected rename transcript or tools');
    }
  } else if (twoNotes) {
    final afterReads = batchReads ? 5 : 6;
    final afterFirst = afterReads + 2;
    final afterSecond = afterFirst + 2;
    if (messages.length >= 4) checkRead(1, 3);
    if (messages.length >= afterReads) checkRead(2, afterReads - 1);
    if (batchReads && messages.length >= afterReads) checkReadBatch();
    if (messages.length >= afterFirst) {
      checkReceipt(afterFirst - 1, 1, 'saved');
    }
    if (messages.length == afterFirst &&
        (tools.length != 1 || tools.single != 'propose_save_note')) {
      throw StateError('The second proposal has more than its permitted tool');
    }
    if (messages.length == afterSecond) {
      checkReceipt(afterSecond - 1, 2, saveSecond ? 'saved' : 'declined');
      if (tools.isNotEmpty) {
        throw StateError('Tools remain after two proposals');
      }
    }
    delta = switch (messages.length) {
      2 when batchReads => {
        'tool_calls': [read(1), read(2, index: 1)],
      },
      2 => invoke(read(1)),
      4 when !batchReads => invoke(read(2)),
      final length when length == afterReads => propose(1, firstNoteTitle),
      final length when length == afterFirst => propose(2, secondNoteTitle),
      final length when length == afterSecond => {'content': twoNoteAnswer},
      _ => throw StateError('Unexpected two-proposal transcript'),
    };
  } else {
    switch (messages.length) {
      case 2:
        delta = invoke(read(1));
      case 4:
        checkRead(1, 3);
        if (question == offlineQuestion) {
          received.add((question, messages.length));
          res.statusCode = HttpStatus.serviceUnavailable;
          return;
        }
        delta = propose(1, 'Synthetic proposed note');
      case 6 when question == workspaceQuestion:
        checkRead(1, 3);
        checkReceipt(5, 1, 'declined');
        if (tools.isNotEmpty) throw StateError('Refusal granted tools');
        delta = {'content': workspaceAnswer};
      default:
        throw StateError('Unexpected workspace transcript length');
    }
  }
  received.add((question, messages.length));
  res.headers.contentType = ContentType(
    'text',
    'event-stream',
    charset: 'utf-8',
  );
  final reason = delta.containsKey('tool_calls') ? 'tool_calls' : 'stop';
  final part = jsonEncode({
    'choices': [
      {'index': 0, 'delta': delta},
    ],
  });
  final end = jsonEncode({
    'choices': [
      {'index': 0, 'delta': <String, Object>{}, 'finish_reason': reason},
    ],
  });
  res.write('data: $part\n\ndata: $end\n\ndata: [DONE]\n\n');
}

Future<void> main(List<String> args) async {
  final port = args.isNotEmpty ? int.tryParse(args.first) : null;
  final options = args.skip(1).toSet();
  final saveSecond = options.contains('--save-second');
  final batchReads = options.contains('--batch-reads');
  final followUpStages = options.contains('--follow-up')
      ? <String, List<int>>{}
      : null;
  if (port == null ||
      port < 0 ||
      port > 65535 ||
      options.length != args.length - 1 ||
      options.any(
        (option) =>
            option != '--save-second' &&
            option != '--batch-reads' &&
            option != '--follow-up',
      )) {
    stderr.writeln(
      'Usage: dart test/support/workspace_replay.dart <port> '
      '[--save-second] [--batch-reads] [--follow-up]',
    );
    exitCode = 64;
    return;
  }
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, port);
  final received = <(String, int)>[];
  var catalog = 0, rejected = 0;
  stdout.writeln(
    'Synthetic Agent fixture listening on 127.0.0.1:${server.port}',
  );
  server.listen((request) async {
    final res = request.response;
    final isGet = request.method == 'GET';
    try {
      if (isGet && request.uri.path == '/stats') {
        res.headers.contentType = ContentType.json;
        res.write(
          jsonEncode({
            'catalog': catalog,
            'chat': received.length,
            'twoNoteStages': [
              for (final (question, length) in received)
                if (question == twoNoteQuestion) length,
            ],
            'renameStages': [
              for (final (question, length) in received)
                if (_renameSources.containsKey(question)) length,
            ],
            'followUpStages': ?followUpStages,
            'rejected': rejected,
          }),
        );
        return;
      }
      if (request.headers.value(HttpHeaders.authorizationHeader) !=
              'Bearer $workspaceFixtureKey' ||
          request.headers.value(HttpHeaders.userAgentHeader) !=
              workspaceFixtureUa) {
        throw StateError('Wrong fixture credential or User-Agent');
      }
      if (isGet && request.uri.path == '/v1/workspace/models') {
        catalog++;
        res.headers.contentType = ContentType.json;
        res.write(jsonEncode(workspaceFixtureCatalog));
      } else if (request.method == 'POST' &&
          request.uri.path == '/v1/workspace/chat/completions' &&
          received.length < 64) {
        await workspaceReply(
          request,
          received,
          saveSecond: saveSecond,
          batchReads: batchReads,
          followUpStages: followUpStages,
        );
      } else {
        throw StateError(
          'Unexpected fixture route or exhausted request budget',
        );
      }
    } catch (_) {
      rejected++;
      res.statusCode = HttpStatus.badRequest;
    } finally {
      await res.close();
    }
  });
}
