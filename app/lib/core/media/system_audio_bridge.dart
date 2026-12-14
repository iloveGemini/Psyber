import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

@immutable
class SystemAudioCaptureUpdate {
  const SystemAudioCaptureUpdate({
    required this.durationSec,
    required this.remainingSec,
    required this.level,
    required this.hasAudio,
  });

  final double durationSec;
  final double remainingSec;
  final double level;
  final bool hasAudio;
}

@immutable
class SystemAudioCaptureResult {
  const SystemAudioCaptureResult({
    required this.bytes,
    required this.durationSec,
    required this.hasAudio,
    this.framesCaptured = 0,
    this.mimeType = 'audio/mp4',
  });

  final Uint8List bytes;
  final double durationSec;
  final bool hasAudio;
  final int framesCaptured;
  final String mimeType;
}

/// 桌面端系统正在播放音频的按需截取抽象（默认走 macOS `psyber/system_audio` 原生桥，单测可注入内存实现）。
abstract class SystemAudioBridge {
  Future<bool> isSupported();

  Stream<SystemAudioCaptureUpdate> get updates;

  Stream<SystemAudioCaptureResult> get autoStopped;

  Future<void> startCapture({double maxDurationSec = 15.0, bool excludeSelf = false});

  Future<SystemAudioCaptureResult?> stopCapture();

  Future<void> cancelCapture();
}

/// macOS 14.2+ CoreAudio Process Tap 原生系统音频桥接（零虚拟声卡依赖）。
class NativeSystemAudioBridge implements SystemAudioBridge {
  NativeSystemAudioBridge._() {
    _channel.setMethodCallHandler(_handleNativeCall);
  }

  static final NativeSystemAudioBridge instance = NativeSystemAudioBridge._();
  static const MethodChannel _channel = MethodChannel('psyber/system_audio');

  final StreamController<SystemAudioCaptureUpdate> _updatesController =
      StreamController<SystemAudioCaptureUpdate>.broadcast();
  final StreamController<SystemAudioCaptureResult> _autoStoppedController =
      StreamController<SystemAudioCaptureResult>.broadcast();

  bool? _cachedSupported;

  @override
  Stream<SystemAudioCaptureUpdate> get updates => _updatesController.stream;

  @override
  Stream<SystemAudioCaptureResult> get autoStopped => _autoStoppedController.stream;

  @override
  Future<bool> isSupported() async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.macOS) {
      return false;
    }
    if (_cachedSupported != null) return _cachedSupported!;
    try {
      final supported = await _channel.invokeMethod<bool>('isSupported') ?? false;
      _cachedSupported = supported;
      return supported;
    } catch (_) {
      return false;
    }
  }

  SystemAudioCaptureResult? _parseResult(dynamic raw) {
    if (raw is! Map<dynamic, dynamic>) return null;
    final rawBytes = raw['bytes'];
    final bytes = rawBytes is Uint8List
        ? rawBytes
        : (rawBytes is List<int> ? Uint8List.fromList(rawBytes) : Uint8List(0));
    final durationSec = (raw['durationSec'] as num?)?.toDouble() ?? 0.0;
    final hasAudio = raw['hasAudio'] as bool? ?? bytes.isNotEmpty;
    final framesCaptured = (raw['framesCaptured'] as num?)?.toInt() ?? 0;
    final mimeType = (raw['mimeType'] as String?)?.trim();
    return SystemAudioCaptureResult(
      bytes: bytes,
      durationSec: durationSec,
      hasAudio: hasAudio,
      framesCaptured: framesCaptured,
      mimeType: (mimeType != null && mimeType.isNotEmpty) ? mimeType : 'audio/mp4',
    );
  }

  Future<void> _handleNativeCall(MethodCall call) async {
    if (call.method == 'onSystemAudioUpdate') {
      final args = call.arguments;
      if (args is Map<dynamic, dynamic>) {
        _updatesController.add(
          SystemAudioCaptureUpdate(
            durationSec: (args['durationSec'] as num?)?.toDouble() ?? 0.0,
            remainingSec: (args['remainingSec'] as num?)?.toDouble() ?? 0.0,
            level: ((args['level'] as num?)?.toDouble() ?? 0.0).clamp(0.0, 1.0),
            hasAudio: args['hasAudio'] as bool? ?? false,
          ),
        );
      }
      return;
    }
    if (call.method == 'onSystemAudioAutoStopped') {
      final parsed = _parseResult(call.arguments);
      if (parsed != null) {
        _autoStoppedController.add(parsed);
      }
    }
  }

  @override
  Future<void> startCapture({double maxDurationSec = 15.0, bool excludeSelf = false}) async {
    await _channel.invokeMethod<void>('startCapture', {
      'maxDurationSec': maxDurationSec,
      'excludeSelf': excludeSelf,
    });
  }

  @override
  Future<SystemAudioCaptureResult?> stopCapture() async {
    final res = await _channel.invokeMethod<dynamic>('stopCapture');
    return _parseResult(res);
  }

  @override
  Future<void> cancelCapture() async {
    try {
      await _channel.invokeMethod<void>('cancelCapture');
    } catch (_) {
      // 取消时允许忽略通道瞬时异常
    }
  }
}
