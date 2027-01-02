import 'dart:async';

import 'package:flutter/foundation.dart';

import '../diagnostics/client_diagnostics_buffer.dart';
import '../media/voice_bridge.dart';
import '../models/models.dart';
import '../network/api_client.dart';
import 'cinema_overlay_bridge.dart';

final RegExp _inlineMarkerPattern = RegExp(
  r'\[(?:sticker|image):[^\]]*\]|\[(?:sticker|image):[^\]]*$',
  caseSensitive: false,
);

String _cleanOverlayDisplayText(String raw) {
  return raw.replaceAll(_inlineMarkerPattern, '').replaceAll(RegExp(r'\n{3,}'), '\n\n').trim();
}

/// macOS 全屏影院悬浮伴看协调器：
/// - 负责在活跃伴看期间同步状态到原生 `NSPanel` 悬浮层（流式回复、贴纸、最近历史、进度与语音转写）；
/// - 开启/关闭悬浮时同步 `POST /api/v1/activities/cinema/overlay` 告知后端当前观看形态；
/// - 伴看结束、断开连接或控制器释放时自动收起悬浮窗并解除全局快捷键。
class CinemaOverlayCoordinator {
  CinemaOverlayCoordinator({
    required PsyberApiClient api,
    required CinemaOverlayBridge bridge,
    required VoiceBridge voiceBridge,
    required ValueListenable<ConnectionProfile?> profileListenable,
    required ValueListenable<ActivitySessionView?> activeActivityListenable,
    required ValueListenable<ActiveTurnState?> activeTurnListenable,
    required ValueListenable<List<TimelineItem>> timelineListenable,
    required ValueListenable<IdentityInfo> identityListenable,
    required ValueListenable<String?> turnErrorListenable,
    required ValueListenable<TurnFailureState?> turnFailureListenable,
    required ValueListenable<DoorStatus> doorListenable,
    required ValueListenable<String> voiceLocaleListenable,
    ValueListenable<PendingCinemaAudioDraft?>? pendingCinemaAudioListenable,
    ValueListenable<bool>? capturingCinemaAudioListenable,
    Future<PendingCinemaAudioDraft?> Function()? onCaptureCinemaAudio,
    VoidCallback? onClearPendingCinemaAudio,
    required Future<SendMessageResult?> Function(String text, {VoiceClipInfo? voiceClip}) onSendMessage,
    ClientDiagnosticsBuffer? diagnosticsBuffer,
  })  : _api = api,
        _bridge = bridge,
        _voiceBridge = voiceBridge,
        _profileListenable = profileListenable,
        _activeActivityListenable = activeActivityListenable,
        _activeTurnListenable = activeTurnListenable,
        _timelineListenable = timelineListenable,
        _identityListenable = identityListenable,
        _turnErrorListenable = turnErrorListenable,
        _turnFailureListenable = turnFailureListenable,
        _doorListenable = doorListenable,
        _voiceLocaleListenable = voiceLocaleListenable,
        _pendingCinemaAudioListenable = pendingCinemaAudioListenable,
        _capturingCinemaAudioListenable = capturingCinemaAudioListenable,
        _onCaptureCinemaAudio = onCaptureCinemaAudio,
        _onClearPendingCinemaAudio = onClearPendingCinemaAudio,
        _onSendMessage = onSendMessage,
        _diagnosticsBuffer = diagnosticsBuffer {
    _bridge.setCallbacks(
      onSendMessage: _handleOverlaySendMessage,
      onToggleVoice: _handleToggleVoice,
      onStopVoiceAndSend: _handleStopVoiceAndSend,
      onCancelVoice: _handleCancelVoice,
      onCaptureCinemaAudio: _handleCaptureCinemaAudio,
      onClearPendingCinemaAudio: _handleClearPendingCinemaAudio,
      onCloseOverlay: () => setEnabled(false),
      onBringMainWindowToFront: _handleBringMainWindowToFront,
    );
    _profileListenable.addListener(_handleProfileChanged);
    _activeActivityListenable.addListener(_handleActivityChanged);
  }

  final PsyberApiClient _api;
  final CinemaOverlayBridge _bridge;
  final VoiceBridge _voiceBridge;
  final ValueListenable<ConnectionProfile?> _profileListenable;
  final ValueListenable<ActivitySessionView?> _activeActivityListenable;
  final ValueListenable<ActiveTurnState?> _activeTurnListenable;
  final ValueListenable<List<TimelineItem>> _timelineListenable;
  final ValueListenable<IdentityInfo> _identityListenable;
  final ValueListenable<String?> _turnErrorListenable;
  final ValueListenable<TurnFailureState?> _turnFailureListenable;
  final ValueListenable<DoorStatus> _doorListenable;
  final ValueListenable<String> _voiceLocaleListenable;
  final ValueListenable<PendingCinemaAudioDraft?>? _pendingCinemaAudioListenable;
  final ValueListenable<bool>? _capturingCinemaAudioListenable;
  final Future<PendingCinemaAudioDraft?> Function()? _onCaptureCinemaAudio;
  final VoidCallback? _onClearPendingCinemaAudio;
  final Future<SendMessageResult?> Function(String text, {VoiceClipInfo? voiceClip}) _onSendMessage;
  final ClientDiagnosticsBuffer? _diagnosticsBuffer;

  final ValueNotifier<bool> activeNotifier = ValueNotifier<bool>(false);
  final ValueNotifier<String> hotkeyLabelNotifier = ValueNotifier<String>('⌥ Space');
  final ValueNotifier<bool> hotkeyRegisteredNotifier = ValueNotifier<bool>(true);

  bool _disposed = false;
  bool _listenersAttached = false;
  bool _toggling = false;
  bool _sending = false;
  final Set<String> _reconciledSessionIds = <String>{};
  Future<void>? _pendingServerSync;
  bool _voiceRecording = false;
  bool _voiceBusy = false;
  String _voicePartialText = '';
  double _voiceLevel = 0.0;
  String _voiceCommittedText = '';
  int _voiceCommitSeq = 0;
  String? _overlayErrorText;

  Timer? _syncTimer;
  StreamSubscription<VoiceRecordingUpdate>? _voiceSub;

  bool get isSupported => _bridge.isSupported;

  Future<bool> toggle() => setEnabled(!activeNotifier.value);

  Future<bool> setEnabled(bool enabled, {bool syncServer = true}) async {
    if (_disposed) return false;
    if (!enabled) {
      await _deactivate(syncServer: syncServer);
      return false;
    }
    if (!_bridge.isSupported) return false;
    final activity = _activeActivityListenable.value;
    // Spec 12 §4.1：独看记录模式绝不开启全屏影院悬浮窗
    if (activity == null || activity.isSoloCinema) return false;

    _overlayErrorText = null;
    _toggling = true;
    try {
      final payload = buildStatePayload();
      final res = await _bridge.showOverlay(payload);
      if (_disposed) return false;

      hotkeyLabelNotifier.value = res.hotkeyLabel;
      hotkeyRegisteredNotifier.value = res.hotkeyRegistered;
      if (!res.ok) {
        activeNotifier.value = false;
        return false;
      }

      _reconciledSessionIds.add(activity.id);
      activeNotifier.value = true;
      _attachStateListeners();
      if (syncServer) {
        unawaited(_syncServerOverlayMode(true, sessionId: activity.id));
      }
      return true;
    } finally {
      _toggling = false;
    }
  }

  Future<void> _deactivate({required bool syncServer}) async {
    final wasActive = activeNotifier.value;
    final sessionId = _activeActivityListenable.value?.id;
    if (sessionId != null && sessionId.isNotEmpty) {
      _reconciledSessionIds.add(sessionId);
    }
    _detachStateListeners();
    _syncTimer?.cancel();
    _syncTimer = null;
    await _cancelVoiceInternal(pushUpdate: false);
    _overlayErrorText = null;
    if (!_disposed) {
      activeNotifier.value = false;
    }
    if (wasActive) {
      await _bridge.hideOverlay();
    }
    if (syncServer && wasActive) {
      unawaited(_syncServerOverlayMode(false, sessionId: sessionId));
    }
  }

  Future<void> _syncServerOverlayMode(bool enabled, {String? sessionId}) {
    if (_profileListenable.value == null) return Future<void>.value();
    final prev = _pendingServerSync;
    late final Future<void> next;
    // 空闲时立即同步发起，仅在有在途请求时串行排队，防止快速连点导致网络乱序覆盖
    next = () async {
      if (prev != null) {
        try {
          await prev;
        } catch (_) {}
      }
      if (_disposed) return;
      final currentProfile = _profileListenable.value;
      if (currentProfile == null) return;
      try {
        await _api.setCinemaOverlayMode(
          currentProfile,
          enabled: enabled,
          sessionId: sessionId,
        );
      } catch (_) {
        // 网络波动不阻塞本地悬浮窗显隐
      } finally {
        if (identical(_pendingServerSync, next)) {
          _pendingServerSync = null;
        }
      }
    }();
    _pendingServerSync = next;
    return next;
  }

  void _handleProfileChanged() {
    if (_profileListenable.value == null) {
      _reconciledSessionIds.clear();
    }
  }

  void _handleActivityChanged() {
    if (_disposed) return;
    final activity = _activeActivityListenable.value;
    if (activity == null || activity.isSoloCinema) {
      if (activeNotifier.value) {
        // 伴看已结束或切入独看记录：自动收起悬浮层
        unawaited(_deactivate(syncServer: false));
      }
      return;
    }
    if (_bridge.isSupported &&
        !activeNotifier.value &&
        !_toggling &&
        activity.slug == 'cinema' &&
        activity.metadata['overlayMode'] == true &&
        !_reconciledSessionIds.contains(activity.id)) {
      // 桌面端重启/崩溃恢复后，若本地未开启原生悬浮层而服务端仍残留 overlayMode=true，主动复位避免 AI 误判仍在全屏悬浮
      _reconciledSessionIds.add(activity.id);
      unawaited(_syncServerOverlayMode(false, sessionId: activity.id));
    }
    if (activeNotifier.value) {
      _scheduleSync();
    }
  }

  void _attachStateListeners() {
    if (_listenersAttached) return;
    _listenersAttached = true;
    _activeTurnListenable.addListener(_scheduleSync);
    _timelineListenable.addListener(_scheduleSync);
    _identityListenable.addListener(_scheduleSync);
    _turnErrorListenable.addListener(_scheduleSync);
    _turnFailureListenable.addListener(_scheduleSync);
    _doorListenable.addListener(_scheduleSync);
    _pendingCinemaAudioListenable?.addListener(_scheduleSync);
    _capturingCinemaAudioListenable?.addListener(_scheduleSync);
  }

  void _detachStateListeners() {
    if (!_listenersAttached) return;
    _listenersAttached = false;
    _activeTurnListenable.removeListener(_scheduleSync);
    _timelineListenable.removeListener(_scheduleSync);
    _identityListenable.removeListener(_scheduleSync);
    _turnErrorListenable.removeListener(_scheduleSync);
    _turnFailureListenable.removeListener(_scheduleSync);
    _doorListenable.removeListener(_scheduleSync);
    _pendingCinemaAudioListenable?.removeListener(_scheduleSync);
    _capturingCinemaAudioListenable?.removeListener(_scheduleSync);
  }

  void _scheduleSync({bool immediate = false}) {
    if (_disposed || !activeNotifier.value) return;
    if (immediate) {
      _syncTimer?.cancel();
      _syncTimer = null;
      unawaited(_bridge.updateState(buildStatePayload()));
      return;
    }
    if (_syncTimer != null) return;
    // 流式输出期间合并高频 chunk（~60ms 节流），保证 SwiftUI 悬浮窗丝滑且不打满 MethodChannel
    _syncTimer = Timer(const Duration(milliseconds: 60), () {
      _syncTimer = null;
      if (_disposed || !activeNotifier.value) return;
      unawaited(_bridge.updateState(buildStatePayload()));
    });
  }

  Future<void> _handleOverlaySendMessage(String rawText) async {
    final text = rawText.trim();
    final pendingAudio = _pendingCinemaAudioListenable?.value;
    if (_disposed || (text.isEmpty && pendingAudio == null)) return;
    _sending = true;
    _overlayErrorText = null;
    _scheduleSync(immediate: true);
    try {
      final voiceClip = pendingAudio == null
          ? null
          : VoiceClipInfo(
              mediaHash: pendingAudio.mediaHash,
              durationSec: pendingAudio.durationSec,
              mimeType: pendingAudio.mimeType,
              source: pendingAudio.source,
            );
      final res = await _onSendMessage(text, voiceClip: voiceClip);
      if (res != null && pendingAudio != null) {
        _onClearPendingCinemaAudio?.call();
      }
    } catch (e) {
      _overlayErrorText = '发送失败：$e';
    } finally {
      _sending = false;
      _scheduleSync(immediate: true);
    }
  }

  Future<void> _handleCaptureCinemaAudio() async {
    if (_disposed || _onCaptureCinemaAudio == null) return;
    _overlayErrorText = null;
    _scheduleSync(immediate: true);
    try {
      await _onCaptureCinemaAudio();
    } catch (e) {
      _overlayErrorText = '回溯剧声失败：$e';
    } finally {
      _scheduleSync(immediate: true);
    }
  }

  Future<void> _handleClearPendingCinemaAudio() async {
    if (_disposed) return;
    _onClearPendingCinemaAudio?.call();
    _scheduleSync(immediate: true);
  }

  Future<void> _handleToggleVoice() async {
    if (_disposed || _voiceBusy) return;
    if (!_voiceBridge.isSupported) {
      _overlayErrorText = '当前平台暂不支持语音输入';
      _scheduleSync(immediate: true);
      return;
    }
    _voiceBusy = true;
    try {
      if (_voiceRecording) {
        await _stopVoiceAndCommit(sendImmediately: false);
      } else {
        await _startVoiceRecording();
      }
    } finally {
      _voiceBusy = false;
    }
  }

  Future<void> _handleStopVoiceAndSend() async {
    if (_disposed || _voiceBusy || !_voiceRecording) return;
    _voiceBusy = true;
    try {
      await _stopVoiceAndCommit(sendImmediately: true);
    } finally {
      _voiceBusy = false;
    }
  }

  Future<void> _handleCancelVoice() async {
    if (_disposed) return;
    await _cancelVoiceInternal(pushUpdate: true);
  }

  Future<void> _handleBringMainWindowToFront() async {
    // 主窗激活由原生端完成，此处预留同步扩展点
  }

  Future<void> _startVoiceRecording() async {
    _overlayErrorText = null;
    var perm = await _voiceBridge.checkPermission();
    if (!perm.micGranted || !perm.speechGranted) {
      perm = await _voiceBridge.requestPermission();
    }
    if (!perm.micGranted) {
      _overlayErrorText = '需要麦克风权限才能语音输入';
      _scheduleSync(immediate: true);
      return;
    }
    _voicePartialText = '';
    _voiceLevel = 0.0;
    _voiceRecording = true;
    await _voiceSub?.cancel();
    _voiceSub = _voiceBridge.updates.listen((u) {
      if (_disposed || !_voiceRecording) return;
      _voicePartialText = u.transcript;
      _voiceLevel = u.level ?? _voiceLevel;
      _scheduleSync();
    });
    _scheduleSync(immediate: true);
    try {
      await _voiceBridge.startRecording(locale: _voiceLocaleListenable.value);
    } catch (e) {
      _diagnosticsBuffer?.record(
        level: 'warn',
        category: 'media',
        event: 'voice.record_start_failed',
        msg: '悬浮窗启动语音失败（${e.runtimeType}）',
      );
      await _cancelVoiceInternal(pushUpdate: false);
      _overlayErrorText = '启动语音失败：$e';
      _scheduleSync(immediate: true);
    }
  }

  Future<void> _stopVoiceAndCommit({required bool sendImmediately}) async {
    final fallbackTranscript = _voicePartialText.trim();
    await _voiceSub?.cancel();
    _voiceSub = null;
    _voiceRecording = false;
    _voiceLevel = 0.0;
    VoiceRecordingResult? result;
    try {
      result = await _voiceBridge.stopRecording();
    } catch (e) {
      _diagnosticsBuffer?.record(
        level: 'warn',
        category: 'media',
        event: 'voice.record_stop_failed',
        msg: '悬浮窗结束语音失败（${e.runtimeType}）',
      );
      _overlayErrorText = '结束语音失败：$e';
    }
    final transcript = (result?.transcript.trim().isNotEmpty == true)
        ? result!.transcript.trim()
        : fallbackTranscript;
    _voicePartialText = '';
    if (transcript.isEmpty) {
      _overlayErrorText = '没有听清说话内容，可以再试一次';
      _scheduleSync(immediate: true);
      return;
    }
    if (sendImmediately) {
      await _handleOverlaySendMessage(transcript);
      return;
    }
    _voiceCommittedText = transcript;
    _voiceCommitSeq += 1;
    _scheduleSync(immediate: true);
  }

  Future<void> _cancelVoiceInternal({required bool pushUpdate}) async {
    await _voiceSub?.cancel();
    _voiceSub = null;
    final wasRecording = _voiceRecording;
    _voiceRecording = false;
    _voicePartialText = '';
    _voiceLevel = 0.0;
    if (wasRecording) {
      try {
        await _voiceBridge.cancelRecording();
      } catch (_) {
        // 静默兜底
      }
    }
    if (pushUpdate) {
      _scheduleSync(immediate: true);
    }
  }

  @visibleForTesting
  Map<String, dynamic> buildStatePayload() {
    final profile = _profileListenable.value;
    final activity = _activeActivityListenable.value;
    final activeTurn = _activeTurnListenable.value;
    final identity = _identityListenable.value;
    final door = _doorListenable.value;

    final subtitleParts = <String>[];
    if (activity != null) {
      final meta = activity.metadata;
      final season = meta['season'];
      final episode = meta['episode'];
      final progress = (meta['progress'] as String?)?.trim();
      final isPaused = meta['isPaused'] == true || meta['playbackState'] == 'paused';
      if (season != null || episode != null) {
        subtitleParts.add(
          '${season != null ? 'S$season' : ''}${episode != null ? 'E$episode' : ''}',
        );
      }
      if (progress != null && progress.isNotEmpty) {
        subtitleParts.add(progress);
      }
      if (isPaused) {
        subtitleParts.add('已暂停');
      }
    }

    final recentMessages = <Map<String, dynamic>>[];
    String latestAssistantId = '';
    final timeline = _timelineListenable.value;
    for (final item in timeline) {
      if (item.retracted ||
          item.isCinemaRelay ||
          item.isShareOpened ||
          item.isMemoryTask ||
          item.isSystemNotice ||
          item.isWakeTrigger ||
          item.isSilence) {
        continue;
      }
      if (!item.isUser && !item.isAssistant) continue;
      final serialized = _serializeTimelineItem(item, profile);
      if (serialized == null) continue;
      recentMessages.add(serialized);
      if (item.isAssistant) {
        latestAssistantId = item.id;
      }
    }
    final tailMessages = recentMessages.length > 12
        ? recentMessages.sublist(recentMessages.length - 12)
        : recentMessages;

    Map<String, dynamic>? streamingMap;
    if (activeTurn != null) {
      final textParts = <String>[];
      final stickers = <Map<String, dynamic>>[];
      var imagesCount = 0;
      if (activeTurn.blocks.isNotEmpty) {
        for (final b in activeTurn.blocks) {
          if (b.isText) {
            final clean = _cleanOverlayDisplayText(b.text);
            if (clean.isNotEmpty) textParts.add(clean);
          } else if (b.isSticker && b.sticker != null) {
            stickers.add(_serializeSticker(b.sticker!, profile));
          } else if (b.isImage) {
            imagesCount += 1;
          }
        }
      } else {
        final clean = _cleanOverlayDisplayText(activeTurn.text);
        if (clean.isNotEmpty) textParts.add(clean);
      }
      if (stickers.isEmpty && activeTurn.latestExpression?.sticker != null) {
        stickers.add(_serializeSticker(activeTurn.latestExpression!.sticker!, profile));
      }
      streamingMap = <String, dynamic>{
        'turnId': activeTurn.turnId,
        'text': textParts.join('\n'),
        'hasThinking': activeTurn.thinking.trim().isNotEmpty,
        'stickers': stickers,
        'imagesCount': imagesCount,
      };
    }

    final errorText =
        _overlayErrorText ?? _turnErrorListenable.value ?? _turnFailureListenable.value?.message;
    return <String, dynamic>{
      'active': activity != null,
      'sessionId': activity?.id ?? '',
      'title': activity?.title.isNotEmpty == true ? activity!.title : '一起看',
      'subtitle': subtitleParts.join(' · '),
      'residentName': identity.residentName?.trim().isNotEmpty == true
          ? identity.residentName!.trim()
          : 'Psyber',
      'doorState': door.state.name,
      'authToken': profile?.token ?? '',
      'hotkeyLabel': hotkeyLabelNotifier.value,
      'isSending': _sending,
      'latestAssistantId': latestAssistantId,
      'streaming': streamingMap,
      'messages': tailMessages,
      'errorText': (errorText != null && errorText.trim().isNotEmpty) ? errorText.trim() : '',
      'voice': <String, dynamic>{
        'supported': _voiceBridge.isSupported,
        'recording': _voiceRecording,
        'partialText': _voicePartialText,
        'level': _voiceLevel,
        'committedText': _voiceCommittedText,
        'commitSeq': _voiceCommitSeq,
      },
      'audioRewind': <String, dynamic>{
        'enabled': activity != null &&
            activity.slug == 'cinema' &&
            activity.metadata['audioRewindEnabled'] != false &&
            _onCaptureCinemaAudio != null,
        'capturing': _capturingCinemaAudioListenable?.value == true,
        'pendingDurationSec': _pendingCinemaAudioListenable?.value?.durationSec,
        'pendingLabel': _pendingCinemaAudioListenable?.value?.label ?? '',
      },
    };
  }

  Map<String, dynamic>? _serializeTimelineItem(
    TimelineItem item,
    ConnectionProfile? profile,
  ) {
    final textParts = <String>[];
    final stickers = <Map<String, dynamic>>[];
    var imagesCount = item.attachments.length;
    if (item.blocks.isNotEmpty) {
      for (final b in item.blocks) {
        if (b.isText) {
          final clean = _cleanOverlayDisplayText(b.text);
          if (clean.isNotEmpty) textParts.add(clean);
        } else if (b.isSticker && b.sticker != null) {
          stickers.add(_serializeSticker(b.sticker!, profile));
        } else if (b.isImage) {
          imagesCount += 1;
        }
      }
    } else {
      final clean = _cleanOverlayDisplayText(item.content);
      if (clean.isNotEmpty) textParts.add(clean);
    }
    if (stickers.isEmpty && item.sticker != null) {
      stickers.add(_serializeSticker(item.sticker!, profile));
    }
    final displayText = textParts.join('\n').trim();
    if (displayText.isEmpty && stickers.isEmpty && imagesCount == 0 && item.voiceClip == null) {
      return null;
    }
    return <String, dynamic>{
      'id': item.id,
      'role': item.isUser ? 'user' : 'assistant',
      'text': displayText,
      'stickers': stickers,
      'imagesCount': imagesCount,
      'hasVoice': item.voiceClip != null,
      'isProactiveWake': item.kind == 'wake',
      'createdAt': item.createdAt,
    };
  }

  Map<String, dynamic> _serializeSticker(StickerView sticker, ConnectionProfile? profile) {
    final resolvedUrl = profile != null && sticker.url.isNotEmpty
        ? profile.resolveMediaUrl(sticker.url)
        : sticker.url;
    return <String, dynamic>{
      'id': sticker.id,
      'label': sticker.label,
      'url': resolvedUrl,
    };
  }

  Future<void> onDisconnected() {
    _reconciledSessionIds.clear();
    return _deactivate(syncServer: false);
  }

  void dispose() {
    _disposed = true;
    _profileListenable.removeListener(_handleProfileChanged);
    _activeActivityListenable.removeListener(_handleActivityChanged);
    _detachStateListeners();
    _syncTimer?.cancel();
    _syncTimer = null;
    unawaited(_voiceSub?.cancel());
    _voiceSub = null;
    if (activeNotifier.value) {
      unawaited(_bridge.hideOverlay());
    }
    activeNotifier.dispose();
    hotkeyLabelNotifier.dispose();
    hotkeyRegisteredNotifier.dispose();
  }
}
