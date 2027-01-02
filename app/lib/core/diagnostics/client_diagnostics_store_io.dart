import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';

import 'client_diagnostics_store.dart';

const int _maxIoErrorEntries = 50;
const int _maxIoFileBytes = 256 * 1024;

class _IoClientDiagnosticsStore implements ClientDiagnosticsStore {
  _IoClientDiagnosticsStore();

  static const MethodChannel _storageChannel = MethodChannel('psyber/storage');
  File? _resolvedFile;
  int _tmpSeq = 0;

  /// 与 FileSessionStorage 一致：严禁回落写入 Directory.systemTemp。
  Future<File?> _getFile() async {
    final cached = _resolvedFile;
    if (cached != null) return cached;
    try {
      if (Platform.isIOS) {
        final appSupport =
            await _storageChannel.invokeMethod<String>('getAppSupportDir');
        if (appSupport != null && appSupport.trim().isNotEmpty) {
          final file = File('$appSupport/psyber/client_errors.jsonl');
          _resolvedFile = file;
          return file;
        }
      }
      final home =
          Platform.environment['HOME'] ?? Platform.environment['USERPROFILE'];
      if (home == null || home.trim().isEmpty) return null;
      final file = File('$home/.psyber/client_errors.jsonl');
      _resolvedFile = file;
      return file;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<List<Map<String, dynamic>>> loadErrors() async {
    try {
      final file = await _getFile();
      if (file == null || !await file.exists()) {
        return const <Map<String, dynamic>>[];
      }
      final raw = await file.readAsString();
      final out = <Map<String, dynamic>>[];
      for (final line in const LineSplitter().convert(raw)) {
        final trimmed = line.trim();
        if (trimmed.isEmpty) continue;
        try {
          final decoded = jsonDecode(trimmed);
          if (decoded is Map<String, dynamic>) {
            out.add(decoded);
          } else if (decoded is Map) {
            out.add(Map<String, dynamic>.from(decoded));
          }
        } catch (_) {
          // 单条坏行静默跳过
        }
      }
      return out.length > _maxIoErrorEntries
          ? out.sublist(out.length - _maxIoErrorEntries)
          : out;
    } catch (_) {
      return const <Map<String, dynamic>>[];
    }
  }

  @override
  Future<void> saveErrors(List<Map<String, dynamic>> entries) async {
    try {
      final file = await _getFile();
      if (file == null) return;
      final kept = entries.length > _maxIoErrorEntries
          ? entries.sublist(entries.length - _maxIoErrorEntries)
          : List<Map<String, dynamic>>.from(entries);
      final lines = kept.map(jsonEncode).toList(growable: true);
      var content = lines.isEmpty ? '' : '${lines.join('\n')}\n';
      while (lines.isNotEmpty && utf8.encode(content).length > _maxIoFileBytes) {
        lines.removeAt(0);
        content = lines.isEmpty ? '' : '${lines.join('\n')}\n';
      }
      if (content.isEmpty) {
        if (await file.exists()) await file.delete();
        return;
      }
      await file.parent.create(recursive: true);
      _tmpSeq += 1;
      final tmp = File(
        '${file.path}.tmp.${DateTime.now().microsecondsSinceEpoch}.$_tmpSeq',
      );
      try {
        await tmp.writeAsString(content, flush: true);
        await tmp.rename(file.path);
      } finally {
        if (await tmp.exists()) {
          await tmp.delete();
        }
      }
    } catch (_) {
      // 错误日志写入失败静默降级，绝不打断主流程
    }
  }

  @override
  Future<void> clear() async {
    try {
      final file = await _getFile();
      if (file != null && await file.exists()) {
        await file.delete();
      }
    } catch (_) {
      // 忽略清理异常
    }
  }
}

ClientDiagnosticsStore createPlatformDiagnosticsStore() =>
    _IoClientDiagnosticsStore();
