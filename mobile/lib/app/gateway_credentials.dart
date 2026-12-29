import 'package:flutter/services.dart';
import 'package:rsfl/src/rust/api/gateway.dart' as native;

/// Android's endpoint-scoped credential store. Only connections migrated from
/// an older version may use the legacy record, which could be unauthenticated.
/// Use the validated HTTP(S) base URL, not just its origin or display name:
/// path case and nondefault ports distinguish deployments on the same host.
class GatewayCredentials {
  static const anonymous = 'anonymous';
  static const legacy = 'legacy';

  const GatewayCredentials([
    this._channel = const MethodChannel('com.islemind.rsfl/gateway'),
  ]);

  final MethodChannel _channel;

  Future<bool> hasActiveKey(String baseUrl) async {
    final settings = await native.gatewayCredentialSettings(baseUrl: baseUrl);
    final id = settings.activeId;
    if (id == anonymous) return false;
    final value = await _call('hasKey', _scope(baseUrl, id));
    if (value == true || (value == false && id == legacy)) return value as bool;
    throw const GatewayCredentialException();
  }

  /// Never fall back to another key or to anonymous when a named key is lost.
  Future<String> loadActiveKey(String baseUrl, {String? revision}) async {
    final settings = await native.gatewayCredentialSettings(baseUrl: baseUrl);
    if (!settings.registered ||
        (revision != null && settings.revision != revision)) {
      throw 'binding';
    }
    return loadKey(baseUrl, settings.activeId);
  }

  Future<String> loadKey(String baseUrl, String id) async {
    if (id == anonymous) return '';
    final value = await _call('loadKey', _scope(baseUrl, id));
    if (value is String && value.isNotEmpty) return value;
    if (value == null && id == legacy) return '';
    throw const GatewayCredentialException();
  }

  /// Only call after an explicit save; probing a draft must not replace a key.
  Future<void> saveKey(String baseUrl, String id, String key) async {
    if (id == anonymous || id == legacy) {
      throw const GatewayCredentialException();
    }
    await _call('saveKey', {..._scope(baseUrl, id), 'key': key});
  }

  Future<void> removeKey(String baseUrl, String id) async {
    if (id != anonymous) await _call('removeKey', _scope(baseUrl, id));
  }

  Map<String, String> _scope(String baseUrl, String id) => {
    'baseUrl': baseUrl,
    if (id != legacy) 'credentialSlot': id,
  };

  Future<Object?> _call(String method, Map<String, String> arguments) async {
    try {
      return await _channel.invokeMethod<Object?>(method, arguments);
    } on PlatformException catch (error) {
      throw GatewayCredentialException(
        invalidInput: error.code == 'invalid_gateway_input',
      );
    } on MissingPluginException {
      throw const GatewayCredentialException();
    }
  }
}

class GatewayCredentialException implements Exception {
  const GatewayCredentialException({this.invalidInput = false});

  final bool invalidInput;

  @override
  String toString() => invalidInput ? '网关地址或访问密钥无效。' : '无法安全访问该网关的本机凭据。';
}
