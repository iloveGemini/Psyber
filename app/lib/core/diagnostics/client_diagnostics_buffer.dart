import 'dart:async';

import 'package:flutter/foundation.dart';

import 'client_diagnostics_store.dart';

const int _defaultMaxEntries = 300;
const int _maxMsgChars = 240;
const int _maxStackChars = 800;
const int _maxMetaStringChars = 240;
const int _maxMetaKeys = 12;
const int _maxPersistedErrors = 50;

final RegExp _bearerRe = RegExp(
  r'Bearer\s+[A-Za-z0-9\-._~+/]+=*',
  caseSensitive: false,
);
final RegExp _jwtRe = RegExp(
  r'\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b',
);
final RegExp _skKeyRe = RegExp(r'\bsk-[A-Za-z0-9_-]{12,}\b');
final RegExp _googleKeyRe = RegExp(r'\bAIza[0-9A-Za-z_-]{20,}\b');
final RegExp _kvSecretRe = RegExp(
  r'\b(api[_-]?key|token|access[_-]?token|secret|password|passphrase|key)\s*[:=]\s*([^\s&,;"\x27}]+)',
  caseSensitive: false,
);
final RegExp _httpUrlRe = RegExp(r'https?://[^\s"\x27<>)]+');
const String _protectedExtPattern =
    r'mp3|flac|wav|m4a|aac|ogg|opus|wma|mp4|mkv|mov|webm|avi|m4v|ts|jpg|jpeg|png|webp|gif|heic|heif|avif|bmp|pdf|epub|mobi|azw3|md|txt|doc|docx|rtf|org|json|jsonl|yaml|yml|csv|bak|log|tmp|html|htm|xml|sql|sqlite|pages|xls|xlsx|ppt|pptx|sealed|zip|tar|gz|7z|rar';

// 优先按有界懒匹配吞到常见文件扩展名结尾，防止带空格的私密文件名半截脱敏。
final RegExp _privatePathRe = RegExp(
  r'(?:[A-Za-z]:)?[^\s"\x27<>]*?[/\\](private|user_drawer|desk|library)[/\\](?:[^"\x27<>）)】、，。；:\r\n]{0,120}?\.(?:' +
      _protectedExtPattern +
      r')(?=$|[\s"\x27<>）)】、，。；:\r\n])|[^\s"\x27<>）)】、，。；:\r\n]+)',
  caseSensitive: false,
);
final RegExp _relPrivatePathRe = RegExp(
  r'\b(private|user_drawer|desk|library)[/\\](?:[^"\x27<>）)】、，。；:\r\n]{0,120}?\.(?:' +
      _protectedExtPattern +
      r')(?=$|[\s"\x27<>）)】、，。；:\r\n])|[^\s"\x27<>）)】、，。；:\r\n]+)',
  caseSensitive: false,
);
final RegExp _mediaHashPathRe = RegExp(r'(/api/v1/media/)[A-Za-z0-9_-]{12,}');
final RegExp _hexIdSegmentRe = RegExp(r'/[0-9a-f]{24,}(?=/|$)', caseSensitive: false);

/// 将完整 URL 或路径清洗为安全路径模板（剥离 query/hash、折叠私有目录与媒体哈希）。
String sanitizeClientUrlPath(String raw) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty) return '';
  String out;
  try {
    final uri = Uri.parse(trimmed);
    if (uri.hasScheme && uri.host.isNotEmpty) {
      final port = uri.hasPort ? ':${uri.port}' : '';
      out = '${uri.scheme}://${uri.host}$port${uri.path}';
    } else {
      out = uri.path;
    }
  } catch (_) {
    final qIdx = trimmed.indexOf('?');
    final hIdx = trimmed.indexOf('#');
    var cut = trimmed.length;
    if (qIdx >= 0 && qIdx < cut) cut = qIdx;
    if (hIdx >= 0 && hIdx < cut) cut = hIdx;
    out = trimmed.substring(0, cut);
  }
  out = out.replaceAllMapped(_privatePathRe, (m) => '[${m.group(1)!.toLowerCase()}]');
  out = out.replaceAllMapped(_relPrivatePathRe, (m) => '[${m.group(1)!.toLowerCase()}]');
  out = out.replaceAllMapped(_mediaHashPathRe, (m) => '${m.group(1)}:hash');
  out = out.replaceAll(_hexIdSegmentRe, '/:id');
  return _truncate(out, _maxMetaStringChars);
}

/// 清洗日志文案或堆栈：脱敏凭证、折叠私有路径、剥离内嵌 URL 的查询串并截断。
String sanitizeClientLogText(String raw, {int maxChars = _maxMsgChars}) {
  if (raw.isEmpty) return '';
  var out = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  out = out.replaceAllMapped(_httpUrlRe, (m) => sanitizeClientUrlPath(m.group(0)!));
  out = out.replaceAllMapped(_privatePathRe, (m) => '[${m.group(1)!.toLowerCase()}]');
  out = out.replaceAllMapped(_relPrivatePathRe, (m) => '[${m.group(1)!.toLowerCase()}]');
  out = out.replaceAll(_bearerRe, 'Bearer [REDACTED]');
  out = out.replaceAll(_jwtRe, '[REDACTED_JWT]');
  out = out.replaceAll(_skKeyRe, 'sk-[REDACTED]');
  out = out.replaceAll(_googleKeyRe, 'AIza[REDACTED]');
  out = out.replaceAllMapped(_kvSecretRe, (m) => '${m.group(1)}=[REDACTED]');
  return _truncate(out.trim(), maxChars);
}

String _truncate(String s, int maxChars) {
  if (s.length <= maxChars) return s;
  if (maxChars <= 1) return s.substring(0, maxChars);
  return '${s.substring(0, maxChars - 1)}…';
}

Map<String, dynamic>? _sanitizeMeta(Map<String, dynamic>? raw) {
  if (raw == null || raw.isEmpty) return null;
  final out = <String, dynamic>{};
  var count = 0;
  for (final entry in raw.entries) {
    if (count >= _maxMetaKeys) break;
    final key = entry.key.trim();
    if (key.isEmpty) continue;
    final lowerKey = key.toLowerCase();
    if (lowerKey.contains('token') ||
        lowerKey.contains('secret') ||
        lowerKey.contains('password') ||
        lowerKey.contains('passphrase') ||
        lowerKey.contains('authorization') ||
        lowerKey == 'apikey' ||
        lowerKey == 'api_key') {
      continue;
    }
    final val = entry.value;
    if (val == null || val is num || val is bool) {
      out[key] = val;
    } else if (val is String) {
      final isStack = lowerKey == 'stack';
      out[key] = sanitizeClientLogText(
        val,
        maxChars: isStack ? _maxStackChars : _maxMetaStringChars,
      );
    } else {
      out[key] = sanitizeClientLogText('$val', maxChars: _maxMetaStringChars);
    }
    count += 1;
  }
  return out.isEmpty ? null : out;
}

@immutable
class ClientLogEntry {
  const ClientLogEntry({
    required this.ts,
    required this.level,
    required this.category,
    required this.event,
    required this.msg,
    this.statusCode,
    this.durationMs,
    this.meta,
  });

  final int ts;

  /// info | warn | error
  final String level;

  /// network | sse | media | cowatch | app
  final String category;

  final String event;
  final String msg;
  final int? statusCode;
  final int? durationMs;
  final Map<String, dynamic>? meta;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'ts': ts,
        'level': level,
        'category': category,
        'event': event,
        'msg': msg,
        if (statusCode != null) 'statusCode': statusCode,
        if (durationMs != null) 'durationMs': durationMs,
        if (meta != null && meta!.isNotEmpty) 'meta': meta,
      };

  static ClientLogEntry? fromJson(Map<String, dynamic> json) {
    final ts = (json['ts'] as num?)?.toInt();
    final level = (json['level'] as String?)?.trim() ?? 'info';
    final category = (json['category'] as String?)?.trim() ?? 'app';
    final event = (json['event'] as String?)?.trim() ?? 'app.event';
    final msg = (json['msg'] as String?)?.trim() ?? '';
    if (ts == null) return null;
    final rawMeta = json['meta'];
    final meta = rawMeta is Map<String, dynamic>
        ? _sanitizeMeta(rawMeta)
        : (rawMeta is Map ? _sanitizeMeta(Map<String, dynamic>.from(rawMeta)) : null);
    return ClientLogEntry(
      ts: ts,
      level: (level == 'info' || level == 'warn' || level == 'error') ? level : 'info',
      category: category,
      event: sanitizeClientLogText(event, maxChars: 80),
      msg: sanitizeClientLogText(msg, maxChars: _maxMsgChars),
      statusCode: (json['statusCode'] as num?)?.toInt(),
      durationMs: (json['durationMs'] as num?)?.toInt(),
      meta: meta,
    );
  }
}

/// 跨端客户端环形日志缓冲（纯内存 + 可选平台 error 持久化，绝不直接引用 dart:io）。
class ClientDiagnosticsBuffer {
  ClientDiagnosticsBuffer({
    this.maxEntries = _defaultMaxEntries,
    ClientDiagnosticsStore? store,
    int Function()? clock,
    this.persistThrottle = const Duration(milliseconds: 500),
  })  : _store = store ?? const NoopClientDiagnosticsStore(),
        _clock = clock ?? (() => DateTime.now().millisecondsSinceEpoch);

  final int maxEntries;
  final ClientDiagnosticsStore _store;
  final int Function() _clock;
  final Duration persistThrottle;

  final List<ClientLogEntry> _entries = <ClientLogEntry>[];
  bool _initialized = false;
  bool _dirtyPersist = false;
  Timer? _persistTimer;
  Future<void> _persistChain = Future<void>.value();

  /// 最新在前的不可变视图。
  List<ClientLogEntry> get entries =>
      List<ClientLogEntry>.unmodifiable(_entries.reversed);

  int get length => _entries.length;

  Future<void> init() async {
    if (_initialized) return;
    _initialized = true;
    try {
      final loaded = await _store.loadErrors();
      if (loaded.isEmpty) return;
      final restored = <ClientLogEntry>[];
      for (final raw in loaded) {
        final parsed = ClientLogEntry.fromJson(raw);
        if (parsed != null) restored.add(parsed);
      }
      if (restored.isEmpty) return;
      // 保留启动早期已写入的新条目，将历史 error 合并按时间戳排序
      final merged = <ClientLogEntry>[...restored, ..._entries]
        ..sort((a, b) => a.ts.compareTo(b.ts));
      _entries
        ..clear()
        ..addAll(
          merged.length > maxEntries
              ? merged.sublist(merged.length - maxEntries)
              : merged,
        );
    } catch (_) {
      // 读盘失败静默忽略，绝不阻断客户端启动
    }
  }

  void record({
    required String level,
    required String category,
    required String event,
    required String msg,
    int? statusCode,
    int? durationMs,
    String? stack,
    Map<String, dynamic>? meta,
  }) {
    final normalizedLevel = switch (level) {
      'error' => 'error',
      'warn' => 'warn',
      _ => 'info',
    };
    final normalizedCategory = switch (category) {
      'network' || 'sse' || 'media' || 'cowatch' || 'app' => category,
      _ => 'app',
    };
    final mergedMeta = <String, dynamic>{
      if (meta != null) ...meta,
      if (stack != null && stack.trim().isNotEmpty)
        'stack': sanitizeClientLogText(stack, maxChars: _maxStackChars),
    };
    final entry = ClientLogEntry(
      ts: _clock(),
      level: normalizedLevel,
      category: normalizedCategory,
      event: sanitizeClientLogText(event, maxChars: 80),
      msg: sanitizeClientLogText(msg, maxChars: _maxMsgChars),
      statusCode: statusCode,
      durationMs: durationMs,
      meta: _sanitizeMeta(mergedMeta),
    );
    _entries.add(entry);
    while (_entries.length > maxEntries) {
      _entries.removeAt(0);
    }
    if (normalizedLevel == 'error') {
      _schedulePersist();
    }
  }

  void _schedulePersist() {
    _dirtyPersist = true;
    if (_persistTimer != null) return;
    // 节流合并突发报错：首个 error 等待极短窗口后刷盘，避免连环异常反复写磁盘/localStorage
    _persistTimer = Timer(persistThrottle, () {
      _persistTimer = null;
      if (!_dirtyPersist) return;
      _dirtyPersist = false;
      final errors = _entries
          .where((e) => e.level == 'error')
          .map((e) => e.toJson())
          .toList(growable: false);
      final trimmed = errors.length > _maxPersistedErrors
          ? errors.sublist(errors.length - _maxPersistedErrors)
          : errors;
      _persistChain = _persistChain.then((_) => _store.saveErrors(trimmed));
    });
  }

  /// 等待挂起的持久化写入完成（主要供测试确定性断言使用）。
  @visibleForTesting
  Future<void> flush() async {
    final timer = _persistTimer;
    if (timer != null) {
      timer.cancel();
      _persistTimer = null;
    }
    if (_dirtyPersist) {
      _dirtyPersist = false;
      final errors = _entries
          .where((e) => e.level == 'error')
          .map((e) => e.toJson())
          .toList(growable: false);
      final trimmed = errors.length > _maxPersistedErrors
          ? errors.sublist(errors.length - _maxPersistedErrors)
          : errors;
      _persistChain = _persistChain.then((_) => _store.saveErrors(trimmed));
    }
    await _persistChain;
  }

  /// 查询本地环形日志（返回最新在前）。
  List<ClientLogEntry> query({
    String level = 'all',
    String? category,
    String? q,
  }) {
    final cleanCategory = (category ?? '').trim();
    final cleanQ = (q ?? '').trim().toLowerCase();
    return _entries.reversed.where((e) {
      if (level == 'warn_error' && e.level != 'warn' && e.level != 'error') {
        return false;
      }
      if ((level == 'warn' || level == 'error' || level == 'info') &&
          e.level != level) {
        return false;
      }
      if (cleanCategory.isNotEmpty && e.category != cleanCategory) {
        return false;
      }
      if (cleanQ.isNotEmpty) {
        final haystack =
            '${e.event} ${e.msg} ${e.category} ${e.statusCode ?? ''}'.toLowerCase();
        if (!haystack.contains(cleanQ)) return false;
      }
      return true;
    }).toList(growable: false);
  }

  /// 导出经二次脱敏的客户端日志快照（最多 maxEntries 条，默认 200）。
  List<Map<String, dynamic>> exportSanitizedJson({int maxEntries = 200}) {
    final cap = maxEntries.clamp(1, 200);
    final slice = _entries.length > cap
        ? _entries.sublist(_entries.length - cap)
        : _entries;
    return slice.map((e) {
      final sanitized = ClientLogEntry(
        ts: e.ts,
        level: e.level,
        category: e.category,
        event: sanitizeClientLogText(e.event, maxChars: 80),
        msg: sanitizeClientLogText(e.msg, maxChars: _maxMsgChars),
        statusCode: e.statusCode,
        durationMs: e.durationMs,
        meta: _sanitizeMeta(e.meta),
      );
      return sanitized.toJson();
    }).toList(growable: false);
  }

  Future<void> clear() async {
    _persistTimer?.cancel();
    _persistTimer = null;
    _dirtyPersist = false;
    _entries.clear();
    _persistChain = _persistChain.then((_) => _store.clear());
    await _persistChain;
  }

  void dispose() {
    _persistTimer?.cancel();
    _persistTimer = null;
  }
}
