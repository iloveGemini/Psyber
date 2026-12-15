import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// 开启 macOS 全屏影院悬浮窗的返回状态（含全局快捷键注册结果）。
@immutable
class CinemaOverlayShowResult {
  const CinemaOverlayShowResult({
    required this.ok,
    required this.hotkeyRegistered,
    required this.hotkeyLabel,
  });

  final bool ok;
  final bool hotkeyRegistered;
  final String hotkeyLabel;
}

/// macOS 全屏影院悬浮伴看层原生桥接抽象（非 macOS 平台返回不支持，单测可注入内存替身）。
abstract class CinemaOverlayBridge {
  bool get isSupported;

  void setCallbacks({
    Future<void> Function(String text)? onSendMessage,
    Future<void> Function()? onToggleVoice,
    Future<void> Function()? onStopVoiceAndSend,
    Future<void> Function()? onCancelVoice,
    Future<void> Function()? onCaptureCinemaAudio,
    Future<void> Function()? onClearPendingCinemaAudio,
    Future<void> Function()? onCloseOverlay,
    Future<void> Function()? onBringMainWindowToFront,
  });

  Future<CinemaOverlayShowResult> showOverlay(Map<String, dynamic> state);

  Future<void> updateState(Map<String, dynamic> state);

  Future<void> hideOverlay();
}

/// macOS 原生 `NSPanel` 悬浮层实现（通过 `psyber/cinema_overlay` MethodChannel 驱动）。
class NativeCinemaOverlayBridge implements CinemaOverlayBridge {
  NativeCinemaOverlayBridge._() {
    _channel.setMethodCallHandler(_handleNativeCall);
  }

  static final NativeCinemaOverlayBridge instance = NativeCinemaOverlayBridge._();
  static const MethodChannel _channel = MethodChannel('psyber/cinema_overlay');

  Future<void> Function(String text)? _onSendMessage;
  Future<void> Function()? _onToggleVoice;
  Future<void> Function()? _onStopVoiceAndSend;
  Future<void> Function()? _onCancelVoice;
  Future<void> Function()? _onCaptureCinemaAudio;
  Future<void> Function()? _onClearPendingCinemaAudio;
  Future<void> Function()? _onCloseOverlay;
  Future<void> Function()? _onBringMainWindowToFront;

  @override
  bool get isSupported => !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;

  @override
  void setCallbacks({
    Future<void> Function(String text)? onSendMessage,
    Future<void> Function()? onToggleVoice,
    Future<void> Function()? onStopVoiceAndSend,
    Future<void> Function()? onCancelVoice,
    Future<void> Function()? onCaptureCinemaAudio,
    Future<void> Function()? onClearPendingCinemaAudio,
    Future<void> Function()? onCloseOverlay,
    Future<void> Function()? onBringMainWindowToFront,
  }) {
    _onSendMessage = onSendMessage;
    _onToggleVoice = onToggleVoice;
    _onStopVoiceAndSend = onStopVoiceAndSend;
    _onCancelVoice = onCancelVoice;
    _onCaptureCinemaAudio = onCaptureCinemaAudio;
    _onClearPendingCinemaAudio = onClearPendingCinemaAudio;
    _onCloseOverlay = onCloseOverlay;
    _onBringMainWindowToFront = onBringMainWindowToFront;
  }

  Future<dynamic> _handleNativeCall(MethodCall call) async {
    switch (call.method) {
      case 'onSendMessage':
        final args = call.arguments;
        final text = args is Map ? (args['text'] as String? ?? '') : '';
        if (_onSendMessage != null) {
          await _onSendMessage!(text.trim());
        }
        return true;
      case 'onToggleVoice':
        if (_onToggleVoice != null) {
          await _onToggleVoice!();
        }
        return true;
      case 'onStopVoiceAndSend':
        if (_onStopVoiceAndSend != null) {
          await _onStopVoiceAndSend!();
        }
        return true;
      case 'onCancelVoice':
        if (_onCancelVoice != null) {
          await _onCancelVoice!();
        }
        return true;
      case 'onCaptureCinemaAudio':
        if (_onCaptureCinemaAudio != null) {
          await _onCaptureCinemaAudio!();
        }
        return true;
      case 'onClearPendingCinemaAudio':
        if (_onClearPendingCinemaAudio != null) {
          await _onClearPendingCinemaAudio!();
        }
        return true;
      case 'onCloseOverlay':
        if (_onCloseOverlay != null) {
          await _onCloseOverlay!();
        }
        return true;
      case 'onBringMainWindowToFront':
        if (_onBringMainWindowToFront != null) {
          await _onBringMainWindowToFront!();
        }
        return true;
      default:
        return null;
    }
  }

  @override
  Future<CinemaOverlayShowResult> showOverlay(Map<String, dynamic> state) async {
    if (!isSupported) {
      return const CinemaOverlayShowResult(
        ok: false,
        hotkeyRegistered: false,
        hotkeyLabel: '⌥ Space',
      );
    }
    try {
      final raw = await _channel.invokeMethod<dynamic>('showOverlay', state);
      if (raw is Map) {
        return CinemaOverlayShowResult(
          ok: raw['ok'] == true,
          hotkeyRegistered: raw['hotkeyRegistered'] == true,
          hotkeyLabel: (raw['hotkeyLabel'] as String?)?.trim().isNotEmpty == true
              ? (raw['hotkeyLabel'] as String).trim()
              : '⌥ Space',
        );
      }
      return const CinemaOverlayShowResult(
        ok: true,
        hotkeyRegistered: true,
        hotkeyLabel: '⌥ Space',
      );
    } catch (_) {
      return const CinemaOverlayShowResult(
        ok: false,
        hotkeyRegistered: false,
        hotkeyLabel: '⌥ Space',
      );
    }
  }

  @override
  Future<void> updateState(Map<String, dynamic> state) async {
    if (!isSupported) return;
    try {
      await _channel.invokeMethod<void>('updateState', state);
    } catch (_) {
      // 原生通道不可用时静默降级，不阻断主聊天流
    }
  }

  @override
  Future<void> hideOverlay() async {
    if (!isSupported) return;
    try {
      await _channel.invokeMethod<void>('hideOverlay');
    } catch (_) {
      // 静默清理
    }
  }
}
