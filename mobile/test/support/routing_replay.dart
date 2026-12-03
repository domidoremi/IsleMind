import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

const _primary = 'workbuddy/qa-ua';
const _routed = 'workbuddy-ai/qa-route';
const _prompt = 'RSFL-QA-UA';
const _standbySeed = 'RSFL-QA-STANDBY-SEED';
const _standbyHistory = 'QA-STANDBY-PRIMARY-HISTORY';
const _standbyDecline = 'RSFL-QA-STANDBY-DECLINE';
const _standbyApprove = 'RSFL-QA-STANDBY-APPROVE';

bool _matchesChat(Object? body, String model, List<(String, String)> expected) {
  if (body is! Map<String, Object?> ||
      body.length != 4 ||
      body['model'] != model ||
      body['stream'] != true ||
      body['max_tokens'] is! int ||
      body['messages'] is! List<Object?>) {
    return false;
  }
  final messages = body['messages'] as List<Object?>;
  if (messages.length != expected.length) return false;
  for (final (index, (role, text)) in expected.indexed) {
    final message = messages[index];
    if (message is! Map<String, Object?> ||
        message.length != 2 ||
        message['role'] != role ||
        message['content'] != text) {
      return false;
    }
  }
  return true;
}

void _json(HttpResponse response, Object value) {
  response.headers.contentType = ContentType.json;
  response.write(jsonEncode(value));
}

void _reply(HttpResponse response, String answer) {
  response.headers.contentType = ContentType('text', 'event-stream');
  final event = jsonEncode({
    'choices': [
      {
        'index': 0,
        'delta': {'content': answer},
        'finish_reason': 'stop',
      },
    ],
  });
  response.write('data: $event\n\ndata: [DONE]\n\n');
}

Future<void> main(List<String> args) async {
  final port = args.length == 1 ? int.tryParse(args.single) : null;
  if (port == null || port < 0 || port > 65535) {
    stderr.writeln('Usage: dart test/support/routing_replay.dart <port>');
    exitCode = 64;
    return;
  }
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, port);
  final catalog = {'aBefore': 0, 'aMissing': 0, 'aAfter': 0, 'b': 0};
  final chat = {'aBefore': 0, 'aRoute': 0, 'aAfter': 0, 'b': 0};
  final standby = {'seed': 0, 'declinePrimary': 0, 'approvePrimary': 0, 'b': 0};
  var rejected = 0;
  stdout.writeln('Synthetic routing fixture: http://127.0.0.1:${server.port}');

  server.listen((request) async {
    final res = request.response;
    final path = request.uri.path;
    final ua = request.headers.value(HttpHeaders.userAgentHeader);
    final key = request.headers.value(HttpHeaders.authorizationHeader);
    final a = key == 'Bearer rsfl-route-a-only';
    final b = key == 'Bearer rsfl-route-b-only';
    try {
      if (request.uri.hasQuery) throw const FormatException();
      if (request.method == 'GET' && path == '/stats') {
        _json(res, {
          'catalog': catalog,
          'chat': chat,
          'standby': standby,
          'rejected': rejected,
        });
        return;
      }
      final directory = switch ((request.method, path, ua)) {
        ('GET', '/v1/ua-a/models', 'IsleMind-UA-A/1') when a => (
          'aBefore',
          [_primary, _routed],
        ),
        ('GET', '/v1/ua-a/models', 'IsleMind-UA-A/Missing') when a => (
          'aMissing',
          [_routed],
        ),
        ('GET', '/v1/ua-a/models', 'IsleMind-UA-A/2') when a => (
          'aAfter',
          [_primary],
        ),
        ('GET', '/v1/ua-b/models', 'IsleMind-UA-B/1') when b => (
          'b',
          [_primary],
        ),
        _ => null,
      };
      if (directory case (final counter, final ids)) {
        catalog.update(counter, (count) => count + 1);
        _json(res, {
          'data': [
            for (final id in ids)
              {
                'id': id,
                'native_endpoints': ['/v1/chat/completions'],
                'modalities': {
                  'input': ['text'],
                  'output': ['text'],
                },
              },
          ],
        });
        return;
      }
      final List<(String, String, String)> targets = switch ((
        request.method,
        path,
        ua,
      )) {
        ('POST', '/v1/ua-a/chat/completions', 'IsleMind-UA-A/1') when a => [
          (_primary, 'aBefore', 'QA-UA-A-BEFORE'),
          (_routed, 'aRoute', 'QA-UA-A-ROUTE'),
        ],
        ('POST', '/v1/ua-a/chat/completions', 'IsleMind-UA-A/2') when a => [
          (_primary, 'aAfter', 'QA-UA-A-AFTER'),
        ],
        ('POST', '/v1/ua-b/chat/completions', 'IsleMind-UA-B/1') when b => [
          (_primary, 'b', 'QA-UA-B'),
        ],
        _ => const [],
      };
      if (targets.isNotEmpty) {
        final bytes = BytesBuilder(copy: false);
        await for (final chunk in request) {
          if (bytes.length + chunk.length > 4096) throw const FormatException();
          bytes.add(chunk);
        }
        final body = jsonDecode(utf8.decode(bytes.takeBytes()));
        for (final (model, counter, answer) in targets) {
          if (!_matchesChat(body, model, const [('user', _prompt)])) continue;
          chat.update(counter, (count) => count + 1);
          _reply(res, answer);
          return;
        }
        if (targets.any((target) => target.$2 == 'aAfter')) {
          if (_matchesChat(body, _primary, const [('user', _standbySeed)])) {
            standby['seed'] = standby['seed']! + 1;
            _reply(res, _standbyHistory);
            return;
          }
          // Reject a test that skipped seeding primary history: the same probe
          // must see this history at A and no history at B.
          for (final (prompt, counter) in const [
            (_standbyDecline, 'declinePrimary'),
            (_standbyApprove, 'approvePrimary'),
          ]) {
            if (!_matchesChat(body, _primary, [
              ('user', _standbySeed),
              ('assistant', _standbyHistory),
              ('user', prompt),
            ])) {
              continue;
            }
            standby.update(counter, (count) => count + 1);
            res.statusCode = HttpStatus.serviceUnavailable;
            return;
          }
        }
        if (targets.any((target) => target.$2 == 'b') &&
            _matchesChat(body, _primary, const [('user', _standbyApprove)])) {
          standby['b'] = standby['b']! + 1;
          _reply(res, 'QA-STANDBY-B-APPROVED');
          return;
        }
      }
      throw const FormatException();
    } catch (_) {
      rejected++;
      res.statusCode = HttpStatus.badRequest;
    } finally {
      await res.close();
    }
  });
}
