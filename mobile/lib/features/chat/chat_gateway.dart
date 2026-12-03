import 'dart:async';

import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/gateway.dart' as native;

enum GatewayProblem { busy, discoverAgain, forgetKey, needConnection }

bool matchesModel(native.GatewayLibraryEntry model, String query) {
  final needle = query.trim().toLowerCase();
  return model.name.toLowerCase().contains(needle) ||
      model.id.toLowerCase().contains(needle);
}

/// Never pass through an exception, upstream response or arbitrary issue text.
String gatewayMessage(Object error) =>
    knownGatewayMessage(error) ?? '未能完成网关操作，请检查连接设置。';

String? knownGatewayMessage(Object error) {
  if (error is GatewayCredentialException) {
    return error.invalidInput
        ? '网关地址或密钥格式不正确，请检查后重试。'
        : '无法安全读取或保存本机密钥。请检查设备存储，或重新配置连接。';
  }
  final code = rustErrorCode(error) ?? error;
  return switch (code) {
    GatewayProblem.busy || 'busy' => '请等当前操作结束后再更改连接。',
    GatewayProblem.discoverAgain => '模型列表已失效或不适用于当前配置，请重新获取模型列表。',
    GatewayProblem.forgetKey => '密钥已停止使用，但未能从本机移除。请重试移除密钥。',
    GatewayProblem.needConnection => '请先连接模型；草稿不会自动发送。',
    'endpoint' => '网关地址不可用，请检查地址与连接协议。',
    'auth' => '网关未接受密钥，请在连接设置中核对或更换密钥。',
    'model' => '模型列表或所选模型不可用，请重新获取列表并选择。',
    'model_already_listed' => '此模型已在网关目录中。要改显示名称，请直接打开目录项。',
    'model_name' => '请填写不超过 80 个字符的单行模型名称。',
    'model_library_limit' => '此网关最多保存 100 条手动记录，请先移除不需要的条目。',
    'user_agent' => 'User-Agent 只能使用可打印的英文字符，最多 256 个字符，请移除换行后重试。',
    'user_agent_model' => '新目录未列出此连接原先选择的模型，未保存。若需同时更换模型，请在模型连接中重新获取并选择。',
    'connection_limit' => '最多保存 32 个网关，请先移除不用的连接。',
    'credential_label' => '请输入不超过 60 个字符的单行密钥名称，不要填写密钥本身。',
    'credential_limit' => '此网关最多保存 8 把本机密钥，请先移除不用的密钥。',
    'credential_stale' => '连接已更改，请重新打开密钥设置或重新获取模型。',
    'credential_slot' => '找不到这把密钥，请重新读取列表。',
    'credential_active' => '这把密钥正在使用，切换到其他凭据后才能移除。',
    'credential_missing' => '所选密钥在本机不可用，请添加新的密钥。',
    'credential_model' => '这把密钥的目录没有可选模型，或所选模型已无法核对。原设置未更改。',
    'model_disabled' => '此模型已停用，请在模型库启用，或选择其他模型。',
    'route_name' => '请填写不超过 60 个字符的单行方案名称。',
    'route_changed' => '方案已经更改或删除，请刷新后重新选择。',
    'route_unavailable' => '方案的模型不在当前网关可用列表中。请选择其他方案或使用默认模型。',
    'route_limit' => '最多保存 50 个方案，请先移除不用的方案。',
    'route_same_target' => '请选择与首选不同的备用目标。',
    'route_group_size' => '请选择 2 至 5 个不同的连接。',
    'route_consent_changed' => '备用连接已更新。请关闭自动切换并保存，再决定是否重新授权。',
    'standby_stale' => '此次备用请求已结束，没有重新发送。',
    'binding' => '模型连接已经改变，请核对当前选择。',
    'network' => '无法连接网关，请检查网络和网关地址。',
    'unavailable' => '网关暂时不可用，请稍后重试。',
    'timeout' => '网关未及时回应，请检查网络或稍后再试。',
    'rate' => '网关限制了请求，请检查可用额度或稍后再试。',
    'limit' => '数据超过大小或长度限制，请缩小请求范围后再试。',
    'stream' => '回复流提前中断或格式有误，已收到的文字仍可阅读。',
    _ => null,
  };
}

/// A discovered catalog belongs to one address and credential. Keep it only
/// while the settings route is open; never put a key in a notifier or DTO.
class ChatGateway {
  ChatGateway(this.credentials);
  final GatewayCredentials credentials;
  native.GatewayConnection? connection;
  native.GatewayConnection? defaultConnection;
  bool hasPendingRemoval = false;
  int _generation = 0;
  Timer? _expiry;
  Future<void> _previousLookup = Future<void>.value();
  ({
    String base,
    String key,
    bool entered,
    String userAgent,
    String revision,
    Set<String> ids,
  })?
  _catalog;

  Future<void> reload() async {
    final defaults = await native.defaultGatewayConnection();
    final effective = await native.gatewayConnection();
    defaultConnection = defaults;
    connection = effective;
    hasPendingRemoval =
        (await native.pendingGatewayCredentialRemovals()).isNotEmpty;
  }

  void endDiscovery() {
    _generation++;
    _expiry?.cancel();
    _expiry = null;
    _catalog = null;
  }

  Future<bool> hasSavedKey(String address) async =>
      credentials.hasActiveKey(await native.normalizeGateway(baseUrl: address));

  Future<native.GatewayCredentialSettings> credentialSettings(String base) =>
      native.gatewayCredentialSettings(baseUrl: base);

  Future<List<native.GatewayModel>> findModels(
    String address,
    String enteredKey,
    String userAgent,
  ) async {
    endDiscovery();
    final generation = _generation;
    final base = await native.normalizeGateway(baseUrl: address);
    if (generation != _generation) throw GatewayProblem.discoverAgain;
    final settings = await credentialSettings(base);
    final key = enteredKey.isEmpty
        ? await credentials.loadKey(base, settings.activeId)
        : enteredKey;
    if (generation != _generation) throw GatewayProblem.discoverAgain;
    final discovered = await _lookup(
      base,
      key,
      userAgent,
      settings.revision,
      generation,
    );
    final disabled = await _disabledModels(base);
    if (generation != _generation) throw GatewayProblem.discoverAgain;
    final models = discovered
        .where((model) => !disabled.contains(model.id))
        .toList();
    if (models.isEmpty) return models;
    _catalog = (
      base: base,
      key: key,
      entered: enteredKey.isNotEmpty,
      userAgent: userAgent,
      revision: settings.revision,
      ids: models.map((model) => model.id).toSet(),
    );
    // A saved key is never copied into the form. Even if it stays open in
    // the foreground, don't keep a decrypted credential for the whole session.
    _expiry = Timer(const Duration(minutes: 5), endDiscovery);
    return models;
  }

  // Rust remembers one catalog. Prevent a slower response for a dismissed
  // form from replacing the catalog of the form that is now visible.
  Future<List<native.GatewayModel>> _lookup(
    String base,
    String key,
    String userAgent,
    String revision,
    int generation,
  ) async {
    final request = _previousLookup.then((_) {
      if (generation != _generation) throw GatewayProblem.discoverAgain;
      return native.discoverGateway(
        baseUrl: base,
        apiKey: key,
        userAgent: userAgent.isEmpty ? null : userAgent,
        connectionRevision: revision,
      );
    });
    _previousLookup = request.then<void>((_) {}, onError: (Object _) {});
    final models = await request;
    if (generation != _generation) throw GatewayProblem.discoverAgain;
    return models;
  }

  Future<void> connect(
    String address,
    String enteredKey,
    String model,
    String userAgent, {
    required bool makeDefault,
  }) async {
    final catalog = _catalog;
    endDiscovery();
    if (catalog == null || !catalog.ids.contains(model)) {
      throw GatewayProblem.discoverAgain;
    }
    final generation = _generation;
    final base = await native.normalizeGateway(baseUrl: address);
    if (generation != _generation ||
        catalog.base != base ||
        catalog.userAgent != userAgent ||
        catalog.entered != enteredKey.isNotEmpty ||
        (catalog.entered && enteredKey != catalog.key)) {
      throw GatewayProblem.discoverAgain;
    }
    final settings = await credentialSettings(base);
    if (settings.revision != catalog.revision) {
      throw GatewayProblem.discoverAgain;
    }
    final key = catalog.entered
        ? enteredKey
        : await credentials.loadKey(base, settings.activeId);
    if (key != catalog.key || generation != _generation) {
      throw GatewayProblem.discoverAgain;
    }
    if ((await _disabledModels(base)).contains(model)) throw 'model_disabled';
    if (generation != _generation) throw GatewayProblem.discoverAgain;
    final retainDefault = defaultConnection?.baseUrl == base;
    Future<void> commit(native.GatewayCredentialSlot? slot) async {
      if (generation != _generation) throw GatewayProblem.discoverAgain;
      await native.saveGatewayConnection(
        baseUrl: base,
        modelId: model,
        userAgent: userAgent.isEmpty ? null : userAgent,
        makeDefault: makeDefault || retainDefault,
        newCredential: slot,
      );
    }

    if (catalog.entered) {
      final labels = settings.slots.map((slot) => slot.label).toSet();
      var index = 1;
      while (labels.contains('连接密钥 $index')) {
        index++;
      }
      await _withNewKey(base, '连接密钥 $index', key, commit);
    } else {
      await commit(null);
    }
    connection = null;
    await reload();
  }

  Future<void> _withNewKey(
    String base,
    String label,
    String key,
    Future<void> Function(native.GatewayCredentialSlot) commit,
  ) async {
    if (label.trim() == key) throw 'credential_label';
    final id = await native.newGatewayCredentialId();
    try {
      // Persist the ciphertext before publishing the SQLite reference. Never
      // write a new secret into an existing slot, including the legacy slot.
      await credentials.saveKey(base, id, key);
      await commit(native.GatewayCredentialSlot(id: id, label: label));
    } catch (_) {
      // If a bridge reply was lost, the commit might already have happened.
      // Keep ciphertext if we cannot confirm that the new slot is unreferenced.
      try {
        final settings = await credentialSettings(base);
        if (!settings.slots.any((slot) => slot.id == id)) {
          await credentials.removeKey(base, id);
        }
      } catch (_) {
        // An orphan is encrypted and can never be selected by the router.
      }
      rethrow;
    }
  }

  Future<void> addCredential(
    String base,
    String label,
    String key,
    String revision,
  ) => _withNewKey(
    base,
    label,
    key,
    (slot) => native.addGatewayCredential(
      baseUrl: base,
      revision: revision,
      slot: slot,
    ),
  );

  Future<native.GatewayCredentialSwitchPreview> previewCredentialSwitch(
    String base,
    String id,
    String revision, {
    required bool Function() stillViewing,
  }) async {
    endDiscovery();
    final key = await credentials.loadKey(base, id);
    if (!stillViewing()) throw GatewayProblem.discoverAgain;
    return native.previewGatewayCredentialSwitch(
      baseUrl: base,
      id: id,
      revision: revision,
      apiKey: key,
    );
  }

  Future<void> removeCredential(String base, String id, String revision) async {
    await native.removeGatewayCredential(
      baseUrl: base,
      id: id,
      revision: revision,
    );
    await retryPendingRemovals(base: base, id: id);
  }

  Future<Set<String>> _disabledModels(String base) async => {
    for (final model in await native.gatewayLibrary(baseUrl: base))
      if (!model.enabled) model.id,
  };

  Future<void> activate(String base) async {
    endDiscovery();
    await native.activateGatewayConnection(baseUrl: base);
    connection = null;
    await reload();
  }

  Future<void> remove(String base) async {
    endDiscovery();
    await native.removeGatewayConnection(baseUrl: base);
    connection = null;
    if (defaultConnection?.baseUrl == base) defaultConnection = null;
    await reload();
    await retryPendingRemovals(base: base);
  }

  Future<void> retryPendingRemovals({String? base, String? id}) async {
    final pending = await native.pendingGatewayCredentialRemovals();
    var remaining = pending.length;
    var failed = false;
    for (final entry in pending) {
      if ((base != null && base != entry.baseUrl) ||
          (id != null && id != entry.id)) {
        continue;
      }
      try {
        await credentials.removeKey(entry.baseUrl, entry.id);
        await native.finishGatewayCredentialRemoval(
          baseUrl: entry.baseUrl,
          id: entry.id,
        );
        remaining--;
      } catch (_) {
        failed = true;
      }
    }
    hasPendingRemoval = remaining != 0;
    if (failed) throw GatewayProblem.forgetKey;
  }
}
