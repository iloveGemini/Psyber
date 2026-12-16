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
typedef BookFilesPicker = Future<List<PickedBookFile>> Function();

bool isSupportedBookFilename(String filename) {
  final lower = filename.trim().toLowerCase();
  return lower.endsWith('.epub') ||
      lower.endsWith('.txt') ||
      lower.endsWith('.md') ||
      lower.endsWith('.markdown');
}

Future<PickedBookFile?> _loadPickedBookFile(String pickedPath) async {
  final trimmed = pickedPath.trim();
  if (trimmed.isEmpty) return null;
  final file = File(trimmed);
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
    localPath: trimmed,
  );
}

const String _macOsBookFileTypes =
    '{"org.idpf.epub-container", "public.plain-text", "net.daringfireball.markdown", "epub", "txt", "md", "markdown"}';

/// 零第三方依赖的本机电子书选择器（单选，macOS 走原生系统选文件面板，测试可注入 Fake）。
Future<PickedBookFile?> defaultPlatformBookFilePicker() async {
  if (kIsWeb || !Platform.isMacOS) return null;
  final result = await Process.run('osascript', [
    '-e',
    'POSIX path of (choose file with prompt "选择要导入书架的电子书（EPUB / TXT / MD）" of type $_macOsBookFileTypes)',
  ]);
  if (result.exitCode != 0) return null;
  final pickedPath = (result.stdout as String? ?? '').trim();
  return _loadPickedBookFile(pickedPath);
}

/// 零第三方依赖的本机电子书多选选择器（macOS 走原生系统选文件面板，允许一次选择多本导入）。
Future<List<PickedBookFile>> defaultPlatformBookFilesPicker() async {
  if (kIsWeb || !Platform.isMacOS) return const <PickedBookFile>[];
  final result = await Process.run('osascript', [
    '-e',
    'set pickedFiles to choose file with prompt "选择要导入书架的电子书（可多选，EPUB / TXT / MD）" of type $_macOsBookFileTypes with multiple selections allowed',
    '-e',
    'set output to ""',
    '-e',
    'repeat with f in pickedFiles',
    '-e',
    '  set output to output & (POSIX path of f) & linefeed',
    '-e',
    'end repeat',
    '-e',
    'return output',
  ]);
  if (result.exitCode != 0) return const <PickedBookFile>[];
  final raw = (result.stdout as String? ?? '');
  final seen = <String>{};
  final picked = <PickedBookFile>[];
  for (final line in raw.split(RegExp(r'[\r\n]+'))) {
    final p = line.trim();
    if (p.isEmpty || !seen.add(p)) continue;
    final loaded = await _loadPickedBookFile(p);
    if (loaded != null) picked.add(loaded);
  }
  return picked;
}
