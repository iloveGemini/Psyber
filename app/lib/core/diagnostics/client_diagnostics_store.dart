/// 客户端运行错误持久化存储抽象（按平台条件导入：IO 落盘 / Web localStorage / 兜底 No-op）。
import 'client_diagnostics_store_stub.dart'
    if (dart.library.io) 'client_diagnostics_store_io.dart'
    if (dart.library.js_interop) 'client_diagnostics_store_web.dart' as impl;

abstract class ClientDiagnosticsStore {
  Future<List<Map<String, dynamic>>> loadErrors();
  Future<void> saveErrors(List<Map<String, dynamic>> entries);
  Future<void> clear();
}

/// 内存/无操作默认存储（单测未显式注入磁盘存储时零落盘，严格隔离真实用户目录）。
class NoopClientDiagnosticsStore implements ClientDiagnosticsStore {
  const NoopClientDiagnosticsStore();

  @override
  Future<List<Map<String, dynamic>>> loadErrors() async =>
      const <Map<String, dynamic>>[];

  @override
  Future<void> saveErrors(List<Map<String, dynamic>> entries) async {}

  @override
  Future<void> clear() async {}
}

ClientDiagnosticsStore createDefaultClientDiagnosticsStore() =>
    impl.createPlatformDiagnosticsStore();
