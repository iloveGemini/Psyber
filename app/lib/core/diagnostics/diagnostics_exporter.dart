/// 跨平台诊断包保存/下载辅助（IO 写至 ~/Downloads，Web 触发 Blob 下载，其余回落剪贴板）。
import 'diagnostics_exporter_stub.dart'
    if (dart.library.io) 'diagnostics_exporter_io.dart'
    if (dart.library.js_interop) 'diagnostics_exporter_web.dart' as impl;

Future<String?> saveDiagnosticsBundleFile({
  required String filename,
  required String content,
}) =>
    impl.saveDiagnosticsBundlePlatform(filename: filename, content: content);
