import 'dart:io';

import 'package:flutter/foundation.dart';

@immutable
class PickedBookFile {
  const PickedBookFile({
    required this.bytes,
    required this.filename,
    this.localPath,
  });

  final List<int> bytes;
  final String filename;
  final String? localPath;
}

typedef BookFilePicker = Future<PickedBookFile?> Function();

bool isSupportedBookFilename(String filename) {
  final lower = filename.trim().toLowerCase();
  return lower.endsWith('.epub') ||
      lower.endsWith('.txt') ||
      lower.endsWith('.md') ||
      lower.endsWith('.markdown');
}

/// 零第三方依赖的本机电子书选择器（macOS 走原生系统选文件面板，测试可注入 Fake）。
Future<PickedBookFile?> defaultPlatformBookFilePicker() async {
  if (kIsWeb || !Platform.isMacOS) return null;
  final result = await Process.run('osascript', [
    '-e',
    'POSIX path of (choose file with prompt "选择要导入书架的电子书（EPUB / TXT / MD）" of type {"org.idpf.epub-container", "public.plain-text", "net.daringfireball.markdown", "epub", "txt", "md"})',
  ]);
  if (result.exitCode != 0) return null;
  final pickedPath = (result.stdout as String? ?? '').trim();
  if (pickedPath.isEmpty) return null;
  final file = File(pickedPath);
  if (!await file.exists()) return null;
  final filename = file.uri.pathSegments.isNotEmpty
      ? file.uri.pathSegments.last
      : 'book.epub';
  if (!isSupportedBookFilename(filename)) return null;
  final bytes = await file.readAsBytes();
  if (bytes.isEmpty) return null;
  return PickedBookFile(
    bytes: bytes,
    filename: filename,
    localPath: pickedPath,
  );
}
