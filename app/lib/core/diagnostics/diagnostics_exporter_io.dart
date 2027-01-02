import 'dart:io';

Future<String?> saveDiagnosticsBundlePlatform({
  required String filename,
  required String content,
}) async {
  try {
    if (!(Platform.isMacOS || Platform.isLinux || Platform.isWindows)) {
      return null;
    }
    final home =
        Platform.environment['HOME'] ?? Platform.environment['USERPROFILE'];
    if (home == null || home.trim().isEmpty) return null;
    final downloads = Directory('$home/Downloads');
    final targetDir = await downloads.exists()
        ? downloads
        : Directory('$home/.psyber/exports');
    await targetDir.create(recursive: true);
    final safeName = filename.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
    var outFile = File('${targetDir.path}/$safeName');
    if (await outFile.exists()) {
      final dot = safeName.lastIndexOf('.');
      final stem = dot > 0 ? safeName.substring(0, dot) : safeName;
      final ext = dot > 0 ? safeName.substring(dot) : '';
      outFile = File(
        '${targetDir.path}/${stem}_${DateTime.now().millisecondsSinceEpoch}$ext',
      );
    }
    await outFile.writeAsString(content, flush: true);
    return outFile.path;
  } catch (_) {
    return null;
  }
}
