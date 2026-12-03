// A separate Dart VM owns the real Rust runtime and SQLite handle. Exiting it
// tests a genuine cold open and lets the parent remove the fixture on Windows.
import 'dart:io';

import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart'
    show ExternalLibrary;
import 'package:rsfl/src/rust/api/backup.dart';
import 'package:rsfl/src/rust/api/chat.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

import 'agent_ffi_driver.dart';
import 'portable_ffi_driver.dart';
import 'workspace_agent_ffi_driver.dart';

const _model = 'workbuddy/host-fixture';
const _routedModel = 'workbuddy-ai/routed-fixture';
const _userAgent = 'IsleMind-fixture/1.0 (Android)';
const _key = 'synthetic-host-fixture-only';

void _check(bool condition, String message) {
  if (!condition) throw StateError(message);
}

Future<void> _rejected(Future<Object?> action, String code) async {
  try {
    await action;
  } catch (error) {
    _check(error.toString().contains(code), 'Wrong failure for $code');
    return;
  }
  throw StateError('Expected rejection: $code');
}

Future<void> _verifyRouting(String base, String id) async {
  final initial = await gatewayRouting(conversationId: id);
  await _rejected(
    discoverGateway(baseUrl: base, apiKey: _key, userAgent: 'bad\r\nvalue'),
    'user_agent',
  );
  await discoverGateway(
    baseUrl: base,
    apiKey: _key,
    userAgent: ' $_userAgent ',
  );
  await _rejected(selectGateway(baseUrl: base, modelId: _model), 'model');
  await selectGateway(baseUrl: base, modelId: _model, userAgent: _userAgent);
  _check(
    await gatewayUserAgent(baseUrl: base) == _userAgent,
    'Lost configured UA',
  );
  final isolated = '$base/other';
  _check(
    await gatewayUserAgent(baseUrl: isolated) == '',
    'UA crossed an API base',
  );
  _check(
    (await gatewayLibrary(baseUrl: isolated)).isEmpty,
    'Library crossed an API base',
  );
  final beforeRefresh = await gatewayRouting(conversationId: id);
  final previousDispatch = await gatewayDispatch(conversationId: id);
  await renameGatewayLibraryModel(baseUrl: base, modelId: _model, name: '常用别名');
  _check(
    (await gatewayDispatch(conversationId: id)).revision ==
        previousDispatch.revision,
    'Editing a display name changed dispatch eligibility',
  );
  await _rejected(
    saveGatewayLibraryModel(baseUrl: base, modelId: _model, name: '常用别名'),
    'model_already_listed',
  );
  await _rejected(
    refreshGatewayLibrary(
      baseUrl: isolated,
      connectionRevision: beforeRefresh.connectionRevision,
      apiKey: _key,
    ),
    'binding',
  );
  await refreshGatewayLibrary(
    baseUrl: base,
    connectionRevision: beforeRefresh.connectionRevision,
    apiKey: _key,
  );
  await _rejected(
    refreshGatewayLibrary(
      baseUrl: base,
      connectionRevision: beforeRefresh.connectionRevision,
      apiKey: _key,
    ),
    'binding',
  );
  final catalog = await gatewayLibrary(baseUrl: base);
  final alias = catalog.singleWhere((m) => m.id == _model);
  _check(
    alias.listed && !alias.manual && alias.name == '常用别名',
    'Refresh lost alias or exposed it as a manual supplement',
  );
  _check(
    catalog.any((m) => m.id == 'workbuddy/just-added' && m.listed) &&
        await defaultGatewayConnection() == beforeRefresh.defaultConnection,
    'Explicit catalog refresh did not update the list or changed the default',
  );
  final afterRefresh = await gatewayRouting(conversationId: id);
  await _rejected(
    refreshGatewayLibrary(
      baseUrl: base,
      connectionRevision: afterRefresh.connectionRevision,
      apiKey: _key,
    ),
    'network',
  );
  final afterFailure = await gatewayRouting(conversationId: id);
  final preserved = await gatewayLibrary(baseUrl: base);
  _check(
    afterFailure.connectionRevision == afterRefresh.connectionRevision &&
        preserved.length == catalog.length &&
        catalog.every(preserved.contains),
    'Failed refresh erased models or changed the binding',
  );
  await _rejected(
    useGatewayRoute(
      conversationId: id,
      connectionRevision: initial.connectionRevision,
    ),
    'route_changed',
  );

  final formerRoute = await saveGatewayRoute(
    name: '目录别名不授权',
    baseUrl: base,
    modelId: _model,
  );
  final pin = await gatewayRouting(conversationId: id);
  await useGatewayRoute(
    conversationId: id,
    connectionRevision: pin.connectionRevision,
    route: formerRoute,
  );
  final previous = await gatewayDispatch(conversationId: id);
  await refreshGatewayLibrary(
    baseUrl: base,
    connectionRevision: previous.revision,
    apiKey: _key,
  );
  final missing = await gatewayRouting(conversationId: id);
  _check(
    missing.selectedRoute == formerRoute &&
        missing.defaultConnection?.modelId == _model &&
        missing.effectiveConnection == null &&
        !(await gatewayLibrary(baseUrl: base)).any((m) => m.id == _model),
    'Delisted alias stayed routable or the conversation was rebound',
  );
  await _rejected(gatewayDispatch(conversationId: id), 'binding');
  await _rejected(
    sendChat(
      conversationId: id,
      text: 'must-not-send-delisted-alias',
      dispatch: previous,
      apiKey: _key,
    ),
    'binding',
  );
  await saveGatewayLibraryModel(baseUrl: base, modelId: _model, name: '');
  await setGatewayModelEnabled(baseUrl: base, modelId: _model, enabled: true);
  _check(
    (await gatewayDispatch(conversationId: id)).connection.modelId == _model,
    'Explicitly supplemented and enabled ID could not be used again',
  );
  await deleteGatewayRoute(route: formerRoute);

  await saveGatewayLibraryModel(
    baseUrl: base,
    modelId: _routedModel,
    name: '手动补录',
  );
  final manual = (await gatewayLibrary(baseUrl: base))
      .singleWhere((m) => m.id == _routedModel);
  _check(!manual.listed && manual.manual, 'Manual entry passed as discovered');
  await setGatewayModelEnabled(
    baseUrl: base,
    modelId: _routedModel,
    enabled: true,
  );
  final previousTurn = await sendChat(
    conversationId: id,
    text: 'host-before-route',
    dispatch: await gatewayDispatch(conversationId: id),
    apiKey: _key,
  );
  await _waitFor(previousTurn, (turn) => turn.phase == ChatPhase.completed);
  final route = await saveGatewayRoute(
    name: '备份审阅',
    baseUrl: base,
    modelId: _routedModel,
  );
  final snapshot = await gatewayRouting(conversationId: id);
  final binding = await useGatewayRoute(
    conversationId: id,
    connectionRevision: snapshot.connectionRevision,
    route: route,
  );
  _check(binding?.modelId == _routedModel, 'Saved route not selected');
  final holding = await gatewayDispatch(conversationId: id);
  final changed = await saveGatewayRoute(
    name: '已修改模板',
    baseUrl: base,
    modelId: _model,
    original: route,
  );
  final current = await gatewayRouting(conversationId: id);
  await _rejected(
    useGatewayRoute(
      conversationId: id,
      connectionRevision: current.connectionRevision,
      route: route,
    ),
    'route_changed',
  );
  await deleteGatewayRoute(route: changed);
  final turn = await sendChat(
    conversationId: id,
    text: 'host-route',
    dispatch: holding,
    apiKey: _key,
  );
  final result = await _waitFor(
    turn,
    (turn) => turn.phase == ChatPhase.completed,
  );
  _check(
    result.answer == '已走固定路由' && result.modelId == _routedModel,
    'Used default model',
  );
  final newView = await createConversation();
  _check(
    newView.conversationId != id &&
        (await gatewayConnection())?.modelId == _model,
    'Route leaked to new chat',
  );
  await selectConversation(conversationId: id);
  final restored = await gatewayRouting(conversationId: id);
  _check(
    restored.routes.isEmpty && restored.selectedRoute == route,
    'Template change altered the conversation',
  );
  final selection = await gatewayModelSelection(baseUrl: base);
  _check(!selection.explicit, 'A catalog refresh enabled curation');
  await saveGatewayModelSelection(
    baseUrl: base,
    connectionRevision: selection.connectionRevision,
    enabledModelIds: [_routedModel],
  );
  await _rejected(
    saveGatewayModelSelection(
      baseUrl: base,
      connectionRevision: selection.connectionRevision,
      enabledModelIds: [],
    ),
    'model_selection_stale',
  );
}

Future<ChatTurn> _waitFor(
  ChatTurn source,
  bool Function(ChatTurn) matches,
) async {
  final elapsed = Stopwatch()..start();
  do {
    final turn = await readChatTurn(
      conversationId: source.conversationId,
      turnId: source.id,
    );
    if (matches(turn)) return turn;
    if (turn.phase != ChatPhase.running) {
      throw StateError('Unexpected terminal phase ${turn.phase}/${turn.issue}');
    }
    await Future<void>.delayed(const Duration(milliseconds: 20));
  } while (elapsed.elapsed < const Duration(seconds: 6));
  throw StateError('Local gateway fixture did not reach the expected state');
}

Future<void> _verifyPortableRouteGroup(String base, String id) async {
  final bases = [base, '$base/z-first', '$base/a-last'];
  for (final address in bases) {
    await discoverGateway(baseUrl: address, apiKey: _key);
    await saveGatewayConnection(
      baseUrl: address,
      modelId: _model,
      makeDefault: address == '$base/a-last',
    );
  }
  final before = await gatewayRouting(conversationId: id);
  final route = await saveGatewayRouteGroup(
    name: 'Ordered route group fixture',
    modelId: _model,
    bases: bases,
    connectionRevision: before.connectionRevision,
  );
  final routing = await gatewayRouting(conversationId: id);
  await useGatewayRoute(
    conversationId: id,
    connectionRevision: routing.connectionRevision,
    route: route,
  );
  final returned = await exportSelectedChatBackup(conversationIds: [id]);
  final import = await previewChatBackup(bytes: returned.bytes);
  _check(await commitChatBackup(ticket: import.ticket) == 1, 'Missing copy');
  final copy = (await listConversations()).singleWhere((c) => c.id != id);
  await selectConversation(conversationId: copy.id);
  final pending = await gatewayRouting(conversationId: copy.id);
  _check(
    pending.selectedRoute == null &&
        pending.effectiveConnection?.baseUrl == bases.last,
    'A portable route was applied without review',
  );
  final preview = pending.importedRoute!;
  final alternates = preview.groupAlternates!;
  _check(
    preview.primary.localBaseUrl == base &&
        preview.standby == null &&
        alternates.length == 2 &&
        alternates[0].localBaseUrl == bases[1] &&
        alternates[1].localBaseUrl == bases[2] &&
        alternates.every((entry) => entry.available && entry.modelId == _model),
    'Bridge preview lost offered targets, status, or order',
  );
  final explicit = await useImportedGatewayRoute(
    conversationId: copy.id,
    connectionRevision: pending.connectionRevision,
    preview: preview,
  );
  final dispatch = await gatewayDispatch(conversationId: copy.id);
  _check(
    explicit.baseUrl == base &&
        dispatch.connection == explicit &&
        dispatch.standby == null,
    'Explicit review selected the wrong target or loaded a standby credential',
  );
}

Future<void> _verifyUserAgentEdit(String base, String id) async {
  final other = '$base/other';
  const otherKey = 'separate-synthetic-key';
  const otherUa = 'Separate-Connection/1';
  for (final (endpoint, key, ua, makeDefault) in [
    (base, _key, _userAgent, true),
    (other, otherKey, otherUa, false),
  ]) {
    await discoverGateway(baseUrl: endpoint, apiKey: key, userAgent: ua);
    await saveGatewayConnection(
      baseUrl: endpoint,
      modelId: _model,
      userAgent: ua,
      makeDefault: makeDefault,
      newCredential: GatewayCredentialSlot(
        id: await newGatewayCredentialId(),
        label: 'Fixture credential',
      ),
    );
  }
  final oldRouting = await gatewayRouting(conversationId: id);
  final route = await saveGatewayRoute(
    name: '固定模型',
    baseUrl: base,
    modelId: _model,
    connectionRevision: oldRouting.connectionRevision,
  );
  final binding = await useGatewayRoute(
    conversationId: id,
    connectionRevision: oldRouting.connectionRevision,
    route: route,
  );
  Future<void> send(String question) async {
    final turn = await sendChat(
      conversationId: id,
      text: question,
      dispatch: await gatewayDispatch(conversationId: id),
      apiKey: _key,
    );
    final deadline = Stopwatch()..start();
    while (deadline.elapsed < const Duration(seconds: 5)) {
      final current = await readChatTurn(conversationId: id, turnId: turn.id);
      if (current.phase != ChatPhase.running) {
        _check(current.phase == ChatPhase.completed, 'UA edit fixture failed');
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    throw StateError('UA edit fixture timed out');
  }

  await send('before-ua-edit');
  final saved = await gatewayCredentialSettings(baseUrl: base);
  final directory = await gatewayLibrary(baseUrl: base);
  bool sameCredentialSelection(GatewayCredentialSettings current) =>
      current.activeId == saved.activeId &&
      current.registered == saved.registered &&
      current.slots.length == saved.slots.length &&
      Iterable<int>.generate(saved.slots.length).every(
        (i) =>
            current.slots[i].id == saved.slots[i].id &&
            current.slots[i].label == saved.slots[i].label,
      );
  Future<bool> update(String ua, {String? revision}) => updateGatewayUserAgent(
    baseUrl: base,
    connectionRevision: revision ?? saved.revision,
    userAgent: ua,
    apiKey: _key,
  );
  _check(!await update(' $_userAgent '), 'Unchanged UA sent or mutated');
  await _rejected(update('invalid\r\nheader'), 'user_agent');
  await _rejected(update('Unlisted-Model/1'), 'user_agent_model');
  final rejected = await gatewayCredentialSettings(baseUrl: base);
  _check(
    rejected.revision == saved.revision &&
        sameCredentialSelection(rejected) &&
        await gatewayUserAgent(baseUrl: base) == _userAgent &&
        (await gatewayLibrary(baseUrl: base)).single == directory.single,
    'Failed validation changed credentials, UA, or directory',
  );
  _check(await update('Updated-Agent/2'), 'Verified UA was not saved');
  final changed = await gatewayCredentialSettings(baseUrl: base);
  final edited = await gatewayRouting(conversationId: id);
  _check(
    changed.revision != saved.revision &&
        sameCredentialSelection(changed) &&
        edited.selectedRoute == route &&
        edited.defaultConnection == binding &&
        edited.effectiveConnection == binding &&
        await gatewayUserAgent(baseUrl: other) == otherUa &&
        (await gatewayLibrary(baseUrl: other)).single.id == _model,
    'UA edit rebound a model, changed a credential, or touched another API path',
  );
  _check(
    (await gatewayLibrary(baseUrl: base)).any((row) => row.id == _routedModel),
    'Verified directory was not saved with the new UA',
  );
  await _rejected(update('Stale-Agent/1'), 'binding');
  await send('after-ua-edit');
  _check(await update('', revision: changed.revision), 'UA was not cleared');
  _check(
    sameCredentialSelection(await gatewayCredentialSettings(baseUrl: base)),
    'Clearing the UA changed credentials',
  );
  _check(await gatewayUserAgent(baseUrl: base) == '', 'Old UA was retained');
  await send('after-ua-clear');
  _check(
    (await selectConversation(conversationId: id)).turns.length == 3,
    'Updating the UA removed existing history',
  );
}

Future<void> main(List<String> args) async {
  final [stage, library, path, base] = args;
  await RustLib.init(externalLibrary: ExternalLibrary.open(library));
  final initial = await openChat(databasePath: path);
  if (stage == 'agent' || stage == 'agent-reopen') {
    await verifyAgent(
      base: base,
      model: _model,
      key: _key,
      ua: _userAgent,
      cold: stage == 'agent-reopen',
    );
    exit(0);
  }
  if (stage == 'workspace-agent' || stage == 'workspace-agent-reopen') {
    await verifyWorkspaceAgent(
      base: '$base/workspace',
      model: _model,
      key: _key,
      ua: _userAgent,
      cold: stage == 'workspace-agent-reopen',
    );
    exit(0);
  }
  if (stage == 'portable') {
    await verifyPortable(path, base, _model, _key);
    exit(0);
  }
  final first = initial.conversationId;
  if (stage == 'user-agent-edit') {
    await _verifyUserAgentEdit(base, first);
    exit(0);
  }
  if (stage == 'routing-portable') {
    await _verifyPortableRouteGroup(base, first);
    exit(0);
  }
  if (stage == 'routing') {
    await _verifyRouting(base, first);
    exit(0);
  }
  if (stage == 'routing-reopen') {
    final saved = await gatewayRouting(conversationId: first);
    final selection = await gatewayModelSelection(baseUrl: base);
    _check(
      saved.routes.isEmpty &&
          saved.selectedRoute?.name == '备份审阅' &&
          saved.effectiveConnection?.modelId == _routedModel &&
          initial.turns.last.modelId == _routedModel &&
          await gatewayUserAgent(baseUrl: base) == _userAgent,
      'Route, response, or UA lost on cold open',
    );
    _check(
      selection.explicit &&
          selection.models.singleWhere((model) => model.enabled).id ==
              _routedModel &&
          saved.defaultConnection?.modelId == _model,
      'Model selection lost or silently replaced the default model',
    );
    exit(0);
  }
  if (stage == 'reopen') {
    final bound = await gatewayConnection();
    _check(bound?.baseUrl == base && bound?.modelId == _model, 'Lost binding');
    _check(
      initial.turns.length == 1 &&
          initial.turns.single.answer == '只在 B' &&
          initial.draft == 'B 的次日草稿🌊' &&
          initial.runningConversationId == null,
      'Lost selected conversation or draft',
    );
    final all = await listConversations();
    _check(all.length == 2, 'Reopen created or lost a conversation');
    final a = await selectConversation(
      conversationId: all.singleWhere((c) => c.id != first).id,
    );
    final rows = a.turns;
    _check(
      rows.length == 3 && a.draft.isEmpty,
      'Reopen created or lost a turn',
    );
    for (final (index, question, answer, phase) in [
      (0, 'host-one', '答🌊', ChatPhase.completed),
      (1, 'host-stop', '可停止', ChatPhase.stopped),
      (2, 'host-crash', '已提交🌊', ChatPhase.interrupted),
    ]) {
      final row = await readChatTurn(
        conversationId: a.conversationId,
        turnId: rows[index].id,
      );
      _check(
        row.question == question &&
            row.answer == answer &&
            row.phase == phase &&
            row.modelId == _model &&
            row.conversationId == a.conversationId,
        'Incorrect saved turn $index',
      );
    }
    RustLib.dispose();
    return;
  }
  _check(stage == 'send' && initial.turns.isEmpty, 'Expected fresh fixture');
  _check(await gatewayConnection() == null, 'Unexpected pre-existing binding');
  final catalog = await discoverGateway(baseUrl: base, apiKey: _key);
  _check(
    catalog.length == 1 && catalog.single.id == _model,
    'Unexpected catalog',
  );
  await selectGateway(baseUrl: base, modelId: _model);
  Future<ChatTurn> send(
    String conversation,
    String text, {
    GatewayDispatch? prepared,
  }) async => sendChat(
    conversationId: conversation,
    text: text,
    dispatch: prepared ?? await gatewayDispatch(conversationId: conversation),
    apiKey: _key,
  );
  // Disconnect invalidates both the old dispatch and the discovered catalog.
  final obsolete = await gatewayDispatch(conversationId: first);
  await disconnectGateway();
  var rejected = false;
  try {
    await send(first, 'must-not-leave-the-phone', prepared: obsolete);
  } catch (_) {
    rejected = true;
  }
  _check(
    rejected && (await openChat(databasePath: path)).turns.isEmpty,
    'Unbound send',
  );
  await _rejected(selectGateway(baseUrl: base, modelId: _model), 'model');
  final fresh = await gatewayCredentialSettings(baseUrl: base);
  await discoverGateway(
    baseUrl: base,
    apiKey: _key,
    connectionRevision: fresh.revision,
  );
  final id = await newGatewayCredentialId();
  await saveGatewayConnection(
    baseUrl: base,
    modelId: _model,
    makeDefault: true,
    newCredential: GatewayCredentialSlot(id: id, label: 'Fixture key'),
  );
  final settings = await gatewayCredentialSettings(baseUrl: base);
  _check(settings.activeId == id && settings.registered, 'Lost named slot');
  rejected = false;
  try {
    await send(first, 'must-not-leave-the-phone', prepared: obsolete);
  } catch (_) {
    rejected = true;
  }
  _check(rejected, 'Reconnected to the same address with a stale dispatch');
  await saveChatDraft(conversationId: first, text: 'host-one');
  final finished = await send(first, 'host-one');
  final result = await _waitFor(
    finished,
    (turn) => turn.phase == ChatPhase.completed,
  );
  _check(result.answer == '答🌊', 'Wrong reply');
  final stopping = await send(first, 'host-stop');
  await _waitFor(stopping, (turn) => turn.answer == '可停止');
  final b = await createConversation();
  final second = b.conversationId;
  _check(
    b.turns.isEmpty && b.runningConversationId == first && b.draft.isEmpty,
    'Leaked A into B',
  );
  await saveChatDraft(conversationId: second, text: 'B 的草稿');
  final resumed = await selectConversation(conversationId: first);
  _check(
    resumed.turns.last.answer == '可停止' && resumed.draft.isEmpty,
    'Lost active reply on return',
  );
  final stopped = await stopChatTurn(
    conversationId: first,
    turnId: stopping.id,
  );
  _check(
    stopped.phase == ChatPhase.stopped && stopped.answer == '可停止',
    'Stop not persisted',
  );
  final back = await selectConversation(conversationId: second);
  _check(
    back.draft == 'B 的草稿' && back.runningConversationId == null,
    'Lost B draft or A kept running',
  );
  final inB = await send(second, 'host-B');
  await _waitFor(inB, (turn) => turn.phase == ChatPhase.completed);
  await saveChatDraft(conversationId: second, text: 'B 的次日草稿🌊');
  await selectConversation(conversationId: first);
  final active = await send(first, 'host-crash');
  await _waitFor(active, (turn) => turn.answer == '已提交🌊');
  await selectConversation(conversationId: second);
  // Deliberately do not stop, disconnect or dispose the still-active native turn.
  exit(0);
}
