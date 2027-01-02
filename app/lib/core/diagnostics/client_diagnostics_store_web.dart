import 'dart:convert';
import 'dart:js_interop';

import 'client_diagnostics_store.dart';

const String _storageKey = 'psyber_client_errors_v1';
const int _maxWebErrorEntries = 30;
const int _maxWebStorageBytes = 32 * 1024;

@JS('localStorage')
external _JsLocalStorage? get _localStorage;

extension type _JsLocalStorage(JSObject _) implements JSObject {
  external JSString? getItem(JSString key);
  external void setItem(JSString key, JSString value);
  external void removeItem(JSString key);
}

class _WebClientDiagnosticsStore implements ClientDiagnosticsStore {
  const _WebClientDiagnosticsStore();

  @override
  Future<List<Map<String, dynamic>>> loadErrors() async {
    try {
      final storage = _localStorage;
      if (storage == null) return const <Map<String, dynamic>>[];
      final raw = storage.getItem(_storageKey.toJS)?.toDart;
      if (raw == null || raw.trim().isEmpty) {
        return const <Map<String, dynamic>>[];
      }
      final decoded = jsonDecode(raw);
      if (decoded is! List<dynamic>) return const <Map<String, dynamic>>[];
      final out = <Map<String, dynamic>>[];
      for (final item in decoded) {
        if (item is Map<String, dynamic>) {
          out.add(item);
        } else if (item is Map) {
          out.add(Map<String, dynamic>.from(item));
        }
      }
      return out.length > _maxWebErrorEntries
          ? out.sublist(out.length - _maxWebErrorEntries)
          : out;
    } catch (_) {
      return const <Map<String, dynamic>>[];
    }
  }

  @override
  Future<void> saveErrors(List<Map<String, dynamic>> entries) async {
    try {
      final storage = _localStorage;
      if (storage == null) return;
      final kept = entries.length > _maxWebErrorEntries
          ? entries.sublist(entries.length - _maxWebErrorEntries)
          : List<Map<String, dynamic>>.from(entries);
      if (kept.isEmpty) {
        storage.removeItem(_storageKey.toJS);
        return;
      }
      var encoded = jsonEncode(kept);
      while (kept.isNotEmpty && utf8.encode(encoded).length > _maxWebStorageBytes) {
        kept.removeAt(0);
        encoded = jsonEncode(kept);
      }
      if (kept.isEmpty) {
        storage.removeItem(_storageKey.toJS);
        return;
      }
      storage.setItem(_storageKey.toJS, encoded.toJS);
    } catch (_) {
      // localStorage 配额满或被浏览器禁用时静默降级
    }
  }

  @override
  Future<void> clear() async {
    try {
      _localStorage?.removeItem(_storageKey.toJS);
    } catch (_) {
      // 忽略清理异常
    }
  }
}

ClientDiagnosticsStore createPlatformDiagnosticsStore() =>
    const _WebClientDiagnosticsStore();
