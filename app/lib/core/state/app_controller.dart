import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../../features/hub/hub_models.dart';
import '../../features/space/space_models.dart';
import '../../shared/theme.dart';
import '../desktop/cinema_overlay_bridge.dart';
import '../desktop/cinema_overlay_coordinator.dart';
import '../diagnostics/client_diagnostics_buffer.dart';
import '../media/desktop_media.dart';
import '../media/system_audio_bridge.dart';
import '../media/voice_bridge.dart';
import '../models/models.dart';
import '../music/music_controller.dart';
import '../network/api_client.dart';
import '../network/lan_discovery.dart';
import '../notifications/local_notifier.dart';
import '../perception/perception_reporter.dart';
import '../storage/session_storage.dart';

export '../models/models.dart' show ActiveTurnState;

part 'app_controller_settings_pairing.dart';
part 'app_controller_chat_sse.dart';
part 'app_controller_hub_cinema.dart';
part 'app_controller_space.dart';

@immutable
class ReaderOverlayState {
  const ReaderOverlayState({
    this.active = false,
    this.wideSidePanelOpen = false,
    this.multiSelectMode = false,
    this.hasMobileFooter = false,
    this.bottomBarVisible = false,
    this.bottomPanelOpen = false,
    this.returnOriginVisible = false,
  });

  final bool active;
  final bool wideSidePanelOpen;
  final bool multiSelectMode;
  final bool hasMobileFooter;
  final bool bottomBarVisible;
  final bool bottomPanelOpen;
  final bool returnOriginVisible;

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        (other is ReaderOverlayState &&
            other.active == active &&
            other.wideSidePanelOpen == wideSidePanelOpen &&
            other.multiSelectMode == multiSelectMode &&
            other.hasMobileFooter == hasMobileFooter &&
            other.bottomBarVisible == bottomBarVisible &&
            other.bottomPanelOpen == bottomPanelOpen &&
            other.returnOriginVisible == returnOriginVisible);
  }

  @override
  int get hashCode => Object.hash(
        active,
        wideSidePanelOpen,
        multiSelectMode,
        hasMobileFooter,
        bottomBarVisible,
        bottomPanelOpen,
        returnOriginVisible,
      );
}

enum ConnectionPhase {
  unpaired,
  connecting,
  connected,
  reconnecting,
}

/// 客户端状态协调器：
/// 按连接态、门状态、时间线、流式轮次、具身表达、设置与活跃活动独立隔离刷新，
/// 避免高频 turn.text 触发整页重绘；切后台静默中止连接，回前台合并重连绝不弹红条。
class AppController {
  AppController({
    required PsyberApiClient api,
    required SessionStorage storage,
    LocalNotificationSender? localNotifier,
    LanDiscoveryService? lanDiscovery,
    PerceptionPlatformBridge? perceptionBridge,
    MusicPlatformBridge? musicBridge,
    CinemaOverlayBridge? cinemaOverlayBridge,
    VoiceBridge? voiceBridge,
    SystemAudioBridge? systemAudioBridge,
    ClientDiagnosticsBuffer? diagnosticsBuffer,
    Future<LocalPairHint?> Function()? localPairHintLoader,
    Duration offlineHintDelay = const Duration(seconds: 5),
    List<Duration> reconnectBackoff = const [
      Duration(seconds: 2),
      Duration(seconds: 5),
      Duration(seconds: 15),
      Duration(seconds: 30),
    ],
  })  : _api = api,
        _storage = storage,
        _localNotifier = localNotifier,
        _lanDiscovery = lanDiscovery ?? const UdpLanDiscoveryService(),
        _systemAudioBridge = systemAudioBridge ?? NativeSystemAudioBridge.instance,
        diagnosticsBuffer = diagnosticsBuffer ?? ClientDiagnosticsBuffer(),
        _ownsDiagnosticsBuffer = diagnosticsBuffer == null,
        _localPairHintLoader = localPairHintLoader ?? readLocalDesktopPairHint,
        _offlineHintDelay = offlineHintDelay,
        _reconnectBackoff = reconnectBackoff {
    perceptionReporter = ClientPerceptionReporter(
      api: _api,
      bridge: perceptionBridge ?? MethodChannelPerceptionBridge(),
      getProfile: () => profileNotifier.value,
      getSettings: () => settingsNotifier.value?.perception ?? const PerceptionSettings(),
      getSendAppName: () => clientDeskSendAppNameNotifier.value,
      getClientId: () => _storage.loadOrCreateClientId(),
      getIsForeground: () => isAppForegroundNotifier.value,
    );
    musicController = MusicController(
      api: _api,
      getProfile: () => profileNotifier.value,
      bridge: musicBridge,
    );
    musicController.addListener(_onMusicPlaybackChanged);
    musicController.onHandoversChanged = () {
      unawaited(refreshSpaceUnseen());
    };
    cinemaOverlay = CinemaOverlayCoordinator(
      api: _api,
      bridge: cinemaOverlayBridge ?? NativeCinemaOverlayBridge.instance,
      voiceBridge: voiceBridge ?? NativeVoiceBridge.instance,
      profileListenable: profileNotifier,
      activeActivityListenable: activeActivityNotifier,
      activeTurnListenable: activeTurnNotifier,
      timelineListenable: timelineNotifier,
      identityListenable: identityNotifier,
      turnErrorListenable: turnErrorNotifier,
      turnFailureListenable: turnFailureNotifier,
      doorListenable: doorNotifier,
      voiceLocaleListenable: voiceLocaleNotifier,
      pendingCinemaAudioListenable: pendingCinemaAudioNotifier,
      capturingCinemaAudioListenable: capturingCinemaAudioNotifier,
      onCaptureCinemaAudio: () => captureCinemaAudioToDraft(),
      onClearPendingCinemaAudio: clearPendingCinemaAudio,
      onSendMessage: (text, {voiceClip}) => sendMessage(text, voiceClip: voiceClip),
      diagnosticsBuffer: this.diagnosticsBuffer,
    );
  }

  final PsyberApiClient _api;
  PsyberApiClient get api => _api;
  final SessionStorage _storage;
  final LocalNotificationSender? _localNotifier;
  final LanDiscoveryService _lanDiscovery;
  final SystemAudioBridge _systemAudioBridge;
  SystemAudioBridge get systemAudioBridge => _systemAudioBridge;
  final ClientDiagnosticsBuffer diagnosticsBuffer;
  final bool _ownsDiagnosticsBuffer;
  late final ClientPerceptionReporter perceptionReporter;
  late final MusicController musicController;
  late final CinemaOverlayCoordinator cinemaOverlay;
  final Future<LocalPairHint?> Function() _localPairHintLoader;
  final Duration _offlineHintDelay;
  final List<Duration> _reconnectBackoff;
  final Random _random = Random();
  bool _manuallyDisconnected = false;
  final Map<String, Future<void>> _endingCinemaFutures = <String, Future<void>>{};

  final ValueNotifier<ConnectionProfile?> profileNotifier =
      ValueNotifier<ConnectionProfile?>(null);
  final ValueNotifier<GenesisStatus?> genesisNotifier =
      ValueNotifier<GenesisStatus?>(null);
  final ValueNotifier<IdentityInfo> identityNotifier =
      ValueNotifier<IdentityInfo>(IdentityInfo.empty);
  final ValueNotifier<ConnectionPhase> connectionNotifier =
      ValueNotifier<ConnectionPhase>(ConnectionPhase.unpaired);
  final ValueNotifier<bool> showReconnectingHintNotifier =
      ValueNotifier<bool>(false);
  final ValueNotifier<DoorStatus> doorNotifier =
      ValueNotifier<DoorStatus>(DoorStatus.initial);
  final ValueNotifier<UserStatus> userStatusNotifier =
      ValueNotifier<UserStatus>(UserStatus.initial);
  final ValueNotifier<ResidentStatus> residentStatusNotifier =
      ValueNotifier<ResidentStatus>(ResidentStatus.initial);
  final ValueNotifier<List<TimelineItem>> timelineNotifier =
      ValueNotifier<List<TimelineItem>>(const <TimelineItem>[]);
  final ValueNotifier<ActiveTurnState?> activeTurnNotifier =
      ValueNotifier<ActiveTurnState?>(null);
  final ValueNotifier<ExpressionPayload?> expressionNotifier =
      ValueNotifier<ExpressionPayload?>(null);
  final ValueNotifier<String?> turnErrorNotifier = ValueNotifier<String?>(null);
  final ValueNotifier<bool> instanceMismatchNotifier = ValueNotifier<bool>(false);
  final ValueNotifier<TurnFailureState?> turnFailureNotifier =
      ValueNotifier<TurnFailureState?>(null);
  final ValueNotifier<TurnSilenceNotice?> turnSilenceNotifier =
      ValueNotifier<TurnSilenceNotice?>(null);
  final ValueNotifier<ContextUsageInfo?> contextUsageNotifier =
      ValueNotifier<ContextUsageInfo?>(null);
  final ValueNotifier<String?> activeSessionIdNotifier = ValueNotifier<String?>(null);
  final ValueNotifier<bool> retryingTurnNotifier = ValueNotifier<bool>(false);
  final ValueNotifier<bool> wrappingUpNotifier = ValueNotifier<bool>(false);
  bool _manualWrapUpInFlight = false;
  final ValueNotifier<bool> memoryMcpActiveNotifier = ValueNotifier<bool>(false);
  int _memoryMcpRev = 0;
  final ValueNotifier<String?> pendingModelSwitchNotifier =
      ValueNotifier<String?>(null);
  final ValueNotifier<SettingsSnapshot?> settingsNotifier =
      ValueNotifier<SettingsSnapshot?>(null);
  final ValueNotifier<ActivitySessionView?> activeActivityNotifier =
      ValueNotifier<ActivitySessionView?>(null);
  final ValueNotifier<CinemaBridgeInfo?> cinemaBridgeNotifier =
      ValueNotifier<CinemaBridgeInfo?>(null);
  final ValueNotifier<List<CinemaCharacterItem>> cinemaCharactersNotifier =
      ValueNotifier<List<CinemaCharacterItem>>(const <CinemaCharacterItem>[]);
  final ValueNotifier<List<CinemaCharacterProposal>> cinemaProposalsNotifier =
      ValueNotifier<List<CinemaCharacterProposal>>(const <CinemaCharacterProposal>[]);
  final ValueNotifier<bool> cinemaProposalsLoadedNotifier =
      ValueNotifier<bool>(false);

  /// 生活空间（书架 / 唱片机 / 影院）实时变更版本号与分品类未看角标。
  final ValueNotifier<int> hubRevisionNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> hubUnseenCountNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> bookUnseenCountNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> musicUnseenCountNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> screenUnseenCountNotifier = ValueNotifier<int>(0);
  /// 从阅读器「带这段去聊」带回的待填引用草稿（对话页消费后自动清零）。
  final ValueNotifier<String?> pendingComposerQuoteNotifier = ValueNotifier<String?>(null);

  /// 从窗台等空间带回聊天输入框的待发图片草稿（对话页消费后自动清零）。
  final ValueNotifier<({String mediaHash, String filename, String? draftText})?>
      pendingComposerAttachmentNotifier =
      ValueNotifier<({String mediaHash, String filename, String? draftText})?>(null);

  /// Spec 09：共享书桌与双向对称抽屉实时变更版本号与未看提醒/待回应查阅请求角标。
  final ValueNotifier<int> deskRevisionNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> deskUnseenCountNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> drawerRevisionNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> pendingIncomingDrawerRequestCountNotifier =
      ValueNotifier<int>(0);
  final ValueNotifier<int> webcamWindowRevisionNotifier = ValueNotifier<int>(0);
  final ValueNotifier<bool> webcamWindowUnseenNotifier =
      ValueNotifier<bool>(false);
  /// 伴看条或全屏悬浮窗一键回溯的伴看剧声待发草稿（可附言后发送，或直接单发）。
  final ValueNotifier<PendingCinemaAudioDraft?> pendingCinemaAudioNotifier =
      ValueNotifier<PendingCinemaAudioDraft?>(null);
  final ValueNotifier<bool> capturingCinemaAudioNotifier =
      ValueNotifier<bool>(false);

  /// NG-4：召回评测浮条默认关闭，仅在用户主动开启评测模式后呈现。
  final ValueNotifier<bool> recallEvalModeNotifier = ValueNotifier<bool>(false);
  int _recallEvalModeRev = 0;

  /// 外观日夜模式：默认跟随系统，支持随时手动切换。
  final ValueNotifier<ThemeMode> themeModeNotifier =
      ValueNotifier<ThemeMode>(ThemeMode.system);

  /// 日间首选阅读色板（跟随系统浅色或手动浅色时启用并持久化）。
  final ValueNotifier<PsyberPalette> lightPaletteNotifier =
      ValueNotifier<PsyberPalette>(PsyberPalette.warmPaper);

  /// 夜间首选阅读色板（跟随系统深色或手动深色时启用并持久化）。
  final ValueNotifier<PsyberPalette> darkPaletteNotifier =
      ValueNotifier<PsyberPalette>(PsyberPalette.obsidianNight);

  /// 当前显式选中的色板（仅跟随系统时为 null）。
  final ValueNotifier<PsyberPalette?> paletteNotifier =
      ValueNotifier<PsyberPalette?>(null);

  /// 书架子电子书阅读器纸色主题与中文排版偏好（跨书持久化）。
  final ValueNotifier<ReaderPreferences> readerPreferencesNotifier =
      ValueNotifier<ReaderPreferences>(const ReaderPreferences());

  /// Ring 1.5/2 同步高风险工具待审批状态（多端同步销除）。
  final ValueNotifier<PendingToolApproval?> pendingApprovalNotifier =
      ValueNotifier<PendingToolApproval?>(null);

  /// 原生 ask_user 交互卡待回复状态（含安全盲填直通浏览器，多端同步销除）。
  final ValueNotifier<PendingAskUser?> pendingAskUserNotifier =
      ValueNotifier<PendingAskUser?>(null);

  final ValueNotifier<bool> isAppForegroundNotifier = ValueNotifier<bool>(true);

  /// 语音条实时转写语言偏好（默认简体中文，可一键切换英文并持久化）。
  final ValueNotifier<String> voiceLocaleNotifier = ValueNotifier<String>('zh-CN');

  /// 客户端本地隐私偏好：桌面采样上报时是否附带具体前台 App 名称（默认 false，仅发 7 粗分类）。
  final ValueNotifier<bool> clientDeskSendAppNameNotifier = ValueNotifier<bool>(false);

  /// 当前所处生活空间（与 RoomNavDestination.name 对齐：chat/desk/bookshelf/turntable/cinema）。
  final ValueNotifier<String> activeRoomSpaceNotifier = ValueNotifier<String>('chat');

  /// 全局跨路由切回指定生活空间的请求信号（由全局浮层/唱片机抽屉触发，RoomShell 监听消费）。
  final ValueNotifier<({String space, int seq})?> navigateToSpaceRequestNotifier =
      ValueNotifier<({String space, int seq})?>(null);

  /// 阅读器叠层协同状态（用于全局悬浮气泡避让宽屏右侧栏、多选栏与移动端底栏）。
  final ValueNotifier<ReaderOverlayState> readerOverlayNotifier =
      ValueNotifier<ReaderOverlayState>(const ReaderOverlayState());

  /// 主对话与全局悬浮气泡共享的实时草稿状态。
  final ValueNotifier<String> chatDraftNotifier = ValueNotifier<String>('');

  /// 全局悬浮对话气泡当前是否展开（桌面浮窗或移动端半屏抽屉）。
  final ValueNotifier<bool> floatChatExpandedNotifier = ValueNotifier<bool>(false);

  /// 一次性程序唤起悬浮对话气泡的请求序号（避免移动端 Modal 关闭时因持续态 true 重复弹出）。
  final ValueNotifier<int> floatChatOpenRequestNotifier = ValueNotifier<int>(0);
  bool _pendingFloatChatOpen = false;

  bool get hasPendingFloatChatOpen => _pendingFloatChatOpen;

  bool consumeFloatChatOpenRequest() {
    if (!_pendingFloatChatOpen) return false;
    _pendingFloatChatOpen = false;
    return true;
  }

  /// 离开主对话页且悬浮窗未展开期间新到达的助手消息数。
  final ValueNotifier<int> floatChatUnreadCountNotifier = ValueNotifier<int>(0);

  int _navigateToSpaceSeq = 0;

  void setActiveRoomSpace(String space) {
    if (_disposed) return;
    if (activeRoomSpaceNotifier.value != space) {
      activeRoomSpaceNotifier.value = space;
    }
    if (space == 'chat') {
      if (floatChatUnreadCountNotifier.value != 0) {
        floatChatUnreadCountNotifier.value = 0;
      }
      if (floatChatExpandedNotifier.value) {
        floatChatExpandedNotifier.value = false;
      }
      _pendingFloatChatOpen = false;
    }
  }

  void requestNavigateToSpace(String space) {
    if (_disposed) return;
    _navigateToSpaceSeq += 1;
    navigateToSpaceRequestNotifier.value = (space: space, seq: _navigateToSpaceSeq);
  }

  void setFloatChatExpanded(bool expanded) {
    if (_disposed) return;
    if (!expanded) {
      _pendingFloatChatOpen = false;
    }
    if (floatChatExpandedNotifier.value != expanded) {
      floatChatExpandedNotifier.value = expanded;
    }
    if (expanded && floatChatUnreadCountNotifier.value != 0) {
      floatChatUnreadCountNotifier.value = 0;
    }
  }

  void openFloatChatWithDraft(String text) {
    if (_disposed) return;
    unawaited(saveDraft(text));
    _pendingFloatChatOpen = true;
    setFloatChatExpanded(true);
    floatChatOpenRequestNotifier.value = floatChatOpenRequestNotifier.value + 1;
  }

  void updateReaderOverlayState(ReaderOverlayState next) {
    if (_disposed) return;
    if (readerOverlayNotifier.value != next) {
      readerOverlayNotifier.value = next;
    }
  }

  final Map<String, String> _liveTurnMotions = <String, String>{};
  final Map<String, DateTime> _liveMotionStartedAt = <String, DateTime>{};
  final Set<String> _consumedMotionTurnIds = <String>{};
  bool _initialSnapshotLoaded = false;
  int _highestSeqSeen = 0;

  void _onMusicPlaybackChanged() {
    if (_disposed) return;
    if (musicController.isPlaying) {
      final mode = musicController.state.soundTrackMode;
      final detail = mode == 'noise'
          ? '白噪音'
          : musicController.state.currentTrack?.title;
      unawaited(perceptionReporter.setInAppActivity('listening', detail: detail));
    } else {
      unawaited(perceptionReporter.clearInAppActivity('listening'));
    }
  }

  void setAppForeground(bool foreground) {
    if (isAppForegroundNotifier.value == foreground) return;
    isAppForegroundNotifier.value = foreground;
    unawaited(perceptionReporter.onForegroundChanged(foreground));
  }

  void setClientDeskSendAppName(bool sendAppName) {
    if (clientDeskSendAppNameNotifier.value == sendAppName) return;
    clientDeskSendAppNameNotifier.value = sendAppName;
    unawaited(_storage.saveClientDeskSendAppName(sendAppName));
  }

  void setVoiceLocale(String locale) {
    final normalized = (locale == 'en-US') ? 'en-US' : 'zh-CN';
    if (voiceLocaleNotifier.value == normalized) return;
    voiceLocaleNotifier.value = normalized;
    unawaited(_storage.saveVoiceLocale(normalized));
  }

  void setThemeMode(ThemeMode mode) {
    themeModeNotifier.value = mode;
    paletteNotifier.value = switch (mode) {
      ThemeMode.light => lightPaletteNotifier.value,
      ThemeMode.dark => darkPaletteNotifier.value,
      ThemeMode.system => null,
    };
    _persistThemePreferences();
  }

  void setPalette(PsyberPalette? palette) {
    if (palette == null) {
      setThemeMode(ThemeMode.system);
      return;
    }
    if (palette.isDark) {
      darkPaletteNotifier.value = palette;
      themeModeNotifier.value = ThemeMode.dark;
    } else {
      lightPaletteNotifier.value = palette;
      themeModeNotifier.value = ThemeMode.light;
    }
    paletteNotifier.value = palette;
    _persistThemePreferences();
  }

  void _persistThemePreferences() {
    unawaited(
      _storage.saveThemePreferences(
        ThemePreferences(
          themeMode: themeModeNotifier.value,
          lightPalette: lightPaletteNotifier.value,
          darkPalette: darkPaletteNotifier.value,
        ),
      ),
    );
  }

  void setReaderPreferences(ReaderPreferences prefs) {
    if (readerPreferencesNotifier.value == prefs) return;
    readerPreferencesNotifier.value = prefs;
    unawaited(_storage.saveReaderPreferences(prefs));
  }

  String? liveMotionForCommittedTurn(String? turnId) {
    if (turnId == null || turnId.isEmpty) return null;
    if (_consumedMotionTurnIds.contains(turnId)) return null;
    final motion = _liveTurnMotions[turnId];
    if (motion == null) return null;
    final startedAt = _liveMotionStartedAt[turnId];
    if (startedAt != null && DateTime.now().difference(startedAt).inMilliseconds >= 250) {
      _consumedMotionTurnIds.add(turnId);
      return null;
    }
    return motion;
  }

  void markTurnMotionStarted(String? turnId) {
    if (turnId == null || turnId.isEmpty) return;
    _liveMotionStartedAt.putIfAbsent(turnId, DateTime.now);
  }

  void markTurnMotionConsumed(String? turnId) {
    if (turnId == null || turnId.isEmpty) return;
    _consumedMotionTurnIds.add(turnId);
  }

  StreamSubscription<SseEventFrame>? _sseSub;
  int _connectionEpoch = 0;
  int _sseGeneration = 0;
  int _askUserEpoch = 0;
  Timer? _reconnectTimer;
  Timer? _offlineHintTimer;
  int _reconnectAttempt = 0;
  bool _isPaused = false;
  bool _inBackgroundStream = false;
  bool _disposed = false;
  final Set<String> _notifiedEventIds = <String>{};
  bool _hasMoreHistory = false;
  bool _hasLoadedOlder = false;
  String? _nextBeforeId;
  String? _lastStreamSeq;

  bool get hasMoreHistory => _hasMoreHistory;

  Future<String> loadDraft() async {
    final draft = await _storage.loadDraft();
    if (!_disposed && chatDraftNotifier.value != draft) {
      chatDraftNotifier.value = draft;
    }
    return draft;
  }

  Future<void> saveDraft(String draft) {
    if (!_disposed && chatDraftNotifier.value != draft) {
      chatDraftNotifier.value = draft;
    }
    return _storage.saveDraft(draft);
  }

  Future<void> initialize() async {
    if (LocalNotificationService.isSupported && _localNotifier == null) {
      unawaited(LocalNotificationService.requestPermission());
    }
    final themePrefs = await _storage.loadThemePreferences();
    final readerPrefs = await _storage.loadReaderPreferences();
    final savedVoiceLocale = await _storage.loadVoiceLocale();
    final savedSendAppName = await _storage.loadClientDeskSendAppName();
    if (_disposed) return;
    readerPreferencesNotifier.value = readerPrefs;
    voiceLocaleNotifier.value = savedVoiceLocale;
    clientDeskSendAppNameNotifier.value = savedSendAppName;
    lightPaletteNotifier.value = themePrefs.lightPalette;
    darkPaletteNotifier.value = themePrefs.darkPalette;
    themeModeNotifier.value = themePrefs.themeMode;
    paletteNotifier.value = switch (themePrefs.themeMode) {
      ThemeMode.light => themePrefs.lightPalette,
      ThemeMode.dark => themePrefs.darkPalette,
      ThemeMode.system => null,
    };

    final saved = await _storage.load();
    if (_disposed) return;
    if (saved == null) {
      if (_isDesktopPlatform && !_manuallyDisconnected) {
        final hint = await _localPairHintLoader();
        if (!_disposed && hint != null) {
          try {
            await localPairAndConnect(
              baseUrl: hint.baseUrl,
              secret: hint.secret,
              deviceName: _defaultDesktopDeviceName(),
              platform: _defaultDesktopWirePlatform(),
            );
            return;
          } catch (_) {
            // 本机免码失败时静默回退至配对页，不阻断手动或扫码配对
          }
        }
      }
      if (!_disposed) {
        connectionNotifier.value = ConnectionPhase.unpaired;
      }
      return;
    }
    profileNotifier.value = saved;
    unawaited(connectAndSync());
  }

  String _defaultDesktopDeviceName() {
    switch (defaultTargetPlatform) {
      case TargetPlatform.macOS:
        return 'Mac';
      case TargetPlatform.windows:
        return 'Windows';
      case TargetPlatform.linux:
        return 'Linux';
      default:
        return 'Desktop';
    }
  }

  String _defaultDesktopWirePlatform() {
    switch (defaultTargetPlatform) {
      case TargetPlatform.macOS:
        return 'macos';
      case TargetPlatform.windows:
        return 'windows';
      case TargetPlatform.linux:
        return 'linux';
      default:
        return 'macos';
    }
  }

  /// 断开当前连接并清除本地凭证，返回配对页。
  Future<void> disconnect({bool notifyServer = true}) async {
    _manuallyDisconnected = true;
    final profile = profileNotifier.value;
    if (notifyServer && profile != null && profile.deviceId.isNotEmpty) {
      try {
        await _api.revokeDevice(profile, profile.deviceId);
      } catch (_) {
        // 网络不通或服务端已停机时静默忽略，优先保证客户端本地清空返回配对
      }
    }
    _initialSnapshotLoaded = false;
    _highestSeqSeen = 0;
    _liveTurnMotions.clear();
    _liveMotionStartedAt.clear();
    _consumedMotionTurnIds.clear();
    _cancelSseAndTimers();
    if (cinemaOverlay.activeNotifier.value) {
      await cinemaOverlay.onDisconnected();
    }
    perceptionReporter.stop(clearIosCredentials: true);
    musicController.reset();
    await _storage.clear();
    if (_disposed) return;
    profileNotifier.value = null;
    genesisNotifier.value = null;
    identityNotifier.value = IdentityInfo.empty;
    connectionNotifier.value = ConnectionPhase.unpaired;
    showReconnectingHintNotifier.value = false;
    timelineNotifier.value = const <TimelineItem>[];
    doorNotifier.value = DoorStatus.initial;
    userStatusNotifier.value = UserStatus.initial;
    residentStatusNotifier.value = ResidentStatus.initial;
    activeTurnNotifier.value = null;
    turnErrorNotifier.value = null;
    instanceMismatchNotifier.value = false;
    turnFailureNotifier.value = null;
    turnSilenceNotifier.value = null;
    activeSessionIdNotifier.value = null;
    contextUsageNotifier.value = null;
    pendingModelSwitchNotifier.value = null;
    memoryMcpActiveNotifier.value = false;
    recallEvalModeNotifier.value = false;
    settingsNotifier.value = null;
    activeActivityNotifier.value = null;
    cinemaBridgeNotifier.value = null;
    cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
    cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
    cinemaProposalsLoadedNotifier.value = false;
    pendingApprovalNotifier.value = null;
    _askUserEpoch += 1;
    pendingAskUserNotifier.value = null;
    deskUnseenCountNotifier.value = 0;
    hubUnseenCountNotifier.value = 0;
    bookUnseenCountNotifier.value = 0;
    musicUnseenCountNotifier.value = 0;
    screenUnseenCountNotifier.value = 0;
    pendingIncomingDrawerRequestCountNotifier.value = 0;
    webcamWindowUnseenNotifier.value = false;
    pendingComposerQuoteNotifier.value = null;
    pendingComposerAttachmentNotifier.value = null;
    activeRoomSpaceNotifier.value = 'chat';
    _pendingFloatChatOpen = false;
    floatChatExpandedNotifier.value = false;
    floatChatUnreadCountNotifier.value = 0;
    readerOverlayNotifier.value = const ReaderOverlayState();
    chatDraftNotifier.value = '';
    _hasLoadedOlder = false;
    _hasMoreHistory = false;
    _nextBeforeId = null;
    _lastStreamSeq = null;
  }

  String? _loopbackCandidateFor(String rawUrl) {
    try {
      final uri = Uri.parse(rawUrl.trim());
      if (uri.scheme != 'http' && uri.scheme != 'https') return null;
      final port = uri.hasPort
          ? uri.port
          : (uri.scheme == 'https' ? 443 : 80);
      return '${uri.scheme}://127.0.0.1:$port';
    } catch (_) {
      return null;
    }
  }

  /// 并发竞速探测一组候选地址，返回首个可达且 instanceId 严格匹配的节点（不因死 IP 超时拖慢切换）。
  Future<({String url, HealthInfo health})?> _raceProbeUrls(
    List<String> urls,
    String expectedInstanceId,
  ) async {
    if (urls.isEmpty || _disposed || _isPaused) return null;
    final completer = Completer<({String url, HealthInfo health})?>();
    var remaining = urls.length;
    for (final cand in urls) {
      unawaited(() async {
        final sw = Stopwatch()..start();
        try {
          final h = await _api.checkHealth(cand);
          if (!_disposed &&
              !_isPaused &&
              h.instanceId == expectedInstanceId &&
              !completer.isCompleted) {
            completer.complete((url: cand, health: h));
            return;
          }
        } catch (err) {
          diagnosticsBuffer.record(
            level: 'warn',
            category: 'network',
            event: 'endpoint.probe_failed',
            msg: '候选地址探活失败：${sanitizeClientUrlPath(cand)}',
            durationMs: sw.elapsedMilliseconds,
            meta: <String, dynamic>{
              'errorType': err.runtimeType.toString(),
            },
          );
        } finally {
          remaining -= 1;
          if (remaining == 0 && !completer.isCompleted) {
            completer.complete(null);
          }
        }
      }());
    }
    return completer.future;
  }

  /// 当原地址因切换 Wi-Fi / 出门切 Tailscale / 局域网 IP 漂移不可达时，按 instanceId 严格校验并自动追回可用地址：
  /// 1) 桌面端加入同端口 127.0.0.1 与 local_pair.json，并与已记忆的 backupUrls（如家里局域网 IP + Tailscale 100.x）并发竞速；
  /// 2) 若仍未命中，通过局域网 UDP 自动发现匹配同一 instanceId 的新局域网 IP；
  /// 3) 切换后把原主地址保留进 backupUrls，实现在家 Wi-Fi ↔ 出门 Tailscale 双向无感切回；严禁切到异实例。
  Future<({ConnectionProfile profile, HealthInfo health})?> _tryRecoverBaseUrl(
    ConnectionProfile profile,
  ) async {
    if (profile.instanceId.isEmpty || _disposed || _isPaused) return null;
    final currentNorm = HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl);
    final candidates = <String>[];
    final seen = <String>{currentNorm};

    void addCandidate(String? raw) {
      if (raw == null || raw.trim().isEmpty) return;
      final norm = HttpPsyberApiClient.normalizeBaseUrl(raw);
      if (seen.add(norm)) {
        candidates.add(norm);
      }
    }

    if (_isDesktopPlatform && !isLoopbackUrl(profile.baseUrl)) {
      addCandidate(_loopbackCandidateFor(profile.baseUrl));
      try {
        final hint = await _localPairHintLoader();
        if (hint != null && hint.instanceId == profile.instanceId) {
          addCandidate(hint.baseUrl);
        }
      } catch (_) {
        // 沙盒内读不到 local_pair.json 时静默跳过
      }
    }
    for (final backup in profile.backupUrls) {
      addCandidate(backup);
    }

    Future<({ConnectionProfile profile, HealthInfo health})?> commitHit(
      ({String url, HealthInfo health})? hit, {
      Iterable<String> extraCandidates = const <String>[],
    }) async {
      if (hit == null || _disposed || _isPaused) return null;
      final recovered = profile.switchedToBaseUrl(
        hit.url,
        extraCandidates: extraCandidates,
      );
      await _storage.save(recovered);
      if (_disposed) return null;
      diagnosticsBuffer.record(
        level: 'info',
        category: 'network',
        event: 'endpoint.switched',
        msg: '已自动切换连接地址至 ${sanitizeClientUrlPath(hit.url)}',
        meta: <String, dynamic>{
          'from': sanitizeClientUrlPath(profile.baseUrl),
          'to': sanitizeClientUrlPath(hit.url),
        },
      );
      profileNotifier.value = recovered;
      return (profile: recovered, health: hit.health);
    }

    final fastHit = await _raceProbeUrls(candidates, profile.instanceId);
    if (fastHit != null || _disposed || _isPaused) {
      return commitHit(fastHit);
    }

    // 局域网 UDP 自动发现追回同实例新 IP（兼容手机与 Mac 换 Wi-Fi 场景）
    try {
      final servers = await _lanDiscovery.discover();
      if (_disposed || _isPaused) return null;
      final lanCandidates = <String>[];
      for (final s in servers) {
        if (s.instanceId != profile.instanceId) continue;
        for (final u in s.urls) {
          final norm = HttpPsyberApiClient.normalizeBaseUrl(u);
          if (seen.add(norm)) {
            lanCandidates.add(norm);
          }
        }
      }
      final lanHit = await _raceProbeUrls(lanCandidates, profile.instanceId);
      return await commitHit(lanHit, extraCandidates: lanCandidates);
    } catch (_) {
      return null;
    }
  }

  /// 建连并按契约拉取 /genesis、/chat/history、/door 与 /settings 补齐状态。
  Future<void> connectAndSync() async {
    final initialProfile = profileNotifier.value;
    if (initialProfile == null || _disposed || _isPaused) return;
    var profile = initialProfile;

    _cancelSseAndTimers();
    final epoch = _connectionEpoch;
    bool isStale() => _disposed || _isPaused || epoch != _connectionEpoch;
    connectionNotifier.value = ConnectionPhase.connecting;

    void resetInMemorySessionState() {
      _initialSnapshotLoaded = false;
      _highestSeqSeen = 0;
      _hasLoadedOlder = false;
      _hasMoreHistory = false;
      _nextBeforeId = null;
      _lastStreamSeq = null;
      timelineNotifier.value = const <TimelineItem>[];
      activeTurnNotifier.value = null;
      _askUserEpoch += 1;
      pendingAskUserNotifier.value = null;
      instanceMismatchNotifier.value = false;
      turnErrorNotifier.value = null;
    }

    try {
      HealthInfo health;
      try {
        health = await _api.checkHealth(profile.baseUrl);
      } on CanceledException {
        rethrow;
      } catch (err) {
        if (isStale()) return;
        final recovered = await _tryRecoverBaseUrl(profile);
        if (isStale()) return;
        if (recovered == null) {
          Error.throwWithStackTrace(err, StackTrace.current);
        }
        profile = recovered.profile;
        health = recovered.health;
      }
      if (isStale()) return;
      if (profile.instanceId.isNotEmpty &&
          health.instanceId.isNotEmpty &&
          health.instanceId != profile.instanceId) {
        // 1. 优先复用本地多实例凭证缓存（切回曾经配对过的实例无需重新配对，也不增加重复设备）
        final cached = await _storage.loadForInstance(health.instanceId);
        if (isStale()) return;
        if (cached != null) {
          final switched = ConnectionProfile(
            baseUrl: profile.baseUrl,
            token: cached.token,
            deviceId: cached.deviceId,
            instanceId: cached.instanceId,
            deviceName: cached.deviceName,
          ).withMergedBackupUrls(cached.backupUrls);
          resetInMemorySessionState();
          await _storage.save(switched);
          if (isStale()) return;
          profileNotifier.value = switched;
          await connectAndSync();
          return;
        }
        // 2. 本地未缓存该实例凭证时，若为本机桌面端回环地址且 0600 local_pair.json 匹配，自动免码切入
        if (_isDesktopPlatform && isLoopbackUrl(profile.baseUrl)) {
          final hint = await _localPairHintLoader();
          if (isStale()) return;
          if (hint != null && hint.instanceId == health.instanceId) {
            try {
              resetInMemorySessionState();
              await localPairAndConnect(
                baseUrl: profile.baseUrl,
                secret: hint.secret,
                deviceName: _defaultDesktopDeviceName(),
                platform: _defaultDesktopWirePlatform(),
              );
              return;
            } catch (_) {
              // 免码切入失败则回落至实例不一致提示与一键重新配对入口
            }
          }
        }
        if (isStale()) return;
        instanceMismatchNotifier.value = true;
        turnErrorNotifier.value = '当前地址对应的实例 ID 与配对记录不一致，请检查后端地址或重新配对';
        connectionNotifier.value = ConnectionPhase.reconnecting;
        return;
      }
      instanceMismatchNotifier.value = false;
      memoryMcpActiveNotifier.value = health.memoryMcpEnabled;
      if (turnErrorNotifier.value != null &&
          turnErrorNotifier.value!.contains('实例 ID 与配对记录不一致')) {
        turnErrorNotifier.value = null;
      }

      final genesis = await _api.getGenesis(profile);
      if (isStale()) return;
      genesisNotifier.value = genesis;
      identityNotifier.value = genesis.toIdentityInfo();

      // 服务端在鉴权后的 /genesis 下发当前所有可达地址（局域网 IP + Tailscale 100.x）：
      // 已配对设备无需重扫码，连上一次就自动记下双路候选地址。
      if (genesis.serverUrls.isNotEmpty) {
        final mergedProfile = profile.withMergedBackupUrls(genesis.serverUrls);
        if (!identical(mergedProfile, profile)) {
          profile = mergedProfile;
          profileNotifier.value = profile;
          unawaited(_storage.save(profile));
        }
      }

      await refreshSnapshot();
      if (isStale()) return;

      unawaited(loadSettings());
      unawaited(_refreshActivitySlot(profile));
      unawaited(musicController.loadInitialState());

      _reconnectAttempt = 0;
      _offlineHintTimer?.cancel();
      showReconnectingHintNotifier.value = false;
      connectionNotifier.value = ConnectionPhase.connected;
      _startSse(profile, foreground: !_inBackgroundStream);
    } on CanceledException {
      // 预期内取消，静默忽略
    } on ApiException catch (e) {
      if (isStale()) return;
      if (e.statusCode == 401) {
        await _storage.removeInstance(profile.instanceId);
        if (isStale()) return;
        // 若本机桌面端旧令牌已被吊销，自动尝试用 0600 local_pair.json 重新免码恢复
        if (_isDesktopPlatform && isLoopbackUrl(profile.baseUrl)) {
          final hint = await _localPairHintLoader();
          if (isStale()) return;
          if (hint != null && hint.instanceId == profile.instanceId) {
            try {
              await localPairAndConnect(
                baseUrl: profile.baseUrl,
                secret: hint.secret,
                deviceName: _defaultDesktopDeviceName(),
                platform: _defaultDesktopWirePlatform(),
              );
              return;
            } catch (_) {
              // 回落至配对页
            }
          }
        }
        if (isStale()) return;
        await disconnect(notifyServer: false);
        return;
      }
      _scheduleReconnect();
    } catch (_) {
      if (isStale()) return;
      _scheduleReconnect();
    }
  }

  Future<void> _refreshActivitySlot(ConnectionProfile profile) async {
    try {
      final session = await _api.getActiveActivity(profile);
      if (_disposed) return;
      final active = (session != null && !session.isEnded) ? session : null;
      activeActivityNotifier.value = active;
      if (active != null && active.slug == 'cinema') {
        unawaited(refreshCinemaCharacters());
      } else {
        cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
        cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
        cinemaProposalsLoadedNotifier.value = true;
      }
    } catch (_) {
      // Ring 1 后端未挂载 /activities 或网络抖动时静默忽略
    }
  }

  Future<void> refreshSnapshot() async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final askUserEpoch = _askUserEpoch;
    final results = await Future.wait<Object>([
      _api.getDoor(profile),
      _api.getHistory(profile, limit: 50),
      _api.getUserStatus(profile).catchError((_) => userStatusNotifier.value),
    ]);
    if (_disposed) return;
    final doorSnap = results[0] as DoorStatus;
    doorNotifier.value = doorSnap;
    if (doorSnap.moodUpdatedAt > 0 &&
        doorSnap.moodUpdatedAt >= residentStatusNotifier.value.updatedAt) {
      final cleanedMood = doorSnap.moodText?.trim();
      residentStatusNotifier.value = ResidentStatus(
        moodText: (cleanedMood != null && cleanedMood.isNotEmpty) ? cleanedMood : null,
        updatedAt: doorSnap.moodUpdatedAt,
      );
    } else if (residentStatusNotifier.value.updatedAt == 0 &&
        doorSnap.note != null &&
        doorSnap.note!.trim().isNotEmpty) {
      residentStatusNotifier.value = ResidentStatus(
        moodText: doorSnap.note!.trim(),
        updatedAt: doorSnap.updatedAt,
      );
    }
    userStatusNotifier.value = results[2] as UserStatus;
    final page = results[1] as HistoryPage;
    if (page.identity != null) {
      identityNotifier.value = page.identity!;
    }
    if (page.activeSessionId != null && page.activeSessionId!.isNotEmpty) {
      activeSessionIdNotifier.value = page.activeSessionId;
    }
    if (page.contextUsage != null) {
      contextUsageNotifier.value = page.contextUsage;
    }
    if (!_manualWrapUpInFlight) {
      wrappingUpNotifier.value = page.rolloverInProgress;
    }
    if (_hasLoadedOlder && page.items.isNotEmpty) {
      final latestMinSeq = page.items.first.seq;
      final latestIds = page.items.map((e) => e.id).toSet();
      final preservedOlder = timelineNotifier.value
          .where((e) => e.seq < latestMinSeq && !latestIds.contains(e.id));
      final merged = <TimelineItem>[...preservedOlder, ...page.items]
        ..sort((a, b) => a.seq.compareTo(b.seq));
      timelineNotifier.value = List<TimelineItem>.unmodifiable(merged);
    } else {
      _hasMoreHistory = page.hasMore;
      _nextBeforeId = page.nextBefore;
      timelineNotifier.value = List<TimelineItem>.unmodifiable(page.items);
    }
    if (!_initialSnapshotLoaded) {
      for (final item in page.items) {
        if (item.turnId != null && item.turnId!.isNotEmpty) {
          _consumedMotionTurnIds.add(item.turnId!);
        }
        if (item.seq > _highestSeqSeen) {
          _highestSeqSeen = item.seq;
        }
      }
      _initialSnapshotLoaded = true;
    } else {
      for (final item in page.items) {
        if (item.seq > _highestSeqSeen) {
          _recordTurnMotionFromItem(item);
          _highestSeqSeen = item.seq;
        }
      }
    }
    void advanceLastStreamSeq(int? seq) {
      if (seq == null) return;
      final current = _lastStreamSeq != null ? int.tryParse(_lastStreamSeq!) : null;
      if (current == null || seq > current) {
        _lastStreamSeq = '$seq';
      }
    }

    if (_lastStreamSeq == null && page.latestStreamSeq != null) {
      _lastStreamSeq = '${page.latestStreamSeq}';
    }
    final serverActiveTurn = page.activeTurn;
    final serverActiveTurnId = serverActiveTurn?.turnId ?? page.activeTurnId;
    final hasServerActiveTurn =
        serverActiveTurnId != null && serverActiveTurnId.isNotEmpty;
    final serverTurnCompletedInHistory = hasServerActiveTurn &&
        page.items.any(
          (e) => e.isAssistant && e.turnId == serverActiveTurnId,
        );
    final active = activeTurnNotifier.value;
    if (active != null) {
      final completedInHistory = page.items.any(
        (e) => e.isAssistant && e.turnId == active.turnId,
      );
      final stillRunningOnServer =
          hasServerActiveTurn && serverActiveTurnId == active.turnId;
      // 仅在仍保持实时 SSE 连接或旧版服务端未返回 latestStreamSeq 时保留无 activeTurnId 的流式 wake 气泡；
      // 若在断线重连/冷启动（_sseSub == null）时新版服务端已明确返回 latestStreamSeq 且无在途轮，说明该 wake 已异常终止或结束，应及时清理忙碌态。
      final keepRunningWake =
          active.mode == 'wake' &&
          !completedInHistory &&
          !hasServerActiveTurn &&
          (_sseSub != null || page.latestStreamSeq == null);
      if (completedInHistory || (!stillRunningOnServer && !keepRunningWake)) {
        if (hasServerActiveTurn && !serverTurnCompletedInHistory) {
          turnFailureNotifier.value = null;
          activeTurnNotifier.value = serverActiveTurn ??
              ActiveTurnState(turnId: serverActiveTurnId, mode: 'chat');
          if (serverActiveTurn != null) {
            advanceLastStreamSeq(page.latestStreamSeq);
          }
        } else {
          activeTurnNotifier.value = null;
        }
      } else if (stillRunningOnServer &&
          serverActiveTurn != null &&
          (_sseSub == null || (!active.hasLiveContent && serverActiveTurn.hasLiveContent))) {
        // 断线重连或占位态恢复：用服务端在途快照直接补齐截至 latestStreamSeq 的思考、工具与正文，并推进游标防重复帧
        turnFailureNotifier.value = null;
        activeTurnNotifier.value = serverActiveTurn;
        advanceLastStreamSeq(page.latestStreamSeq);
      }
    } else if (hasServerActiveTurn && !serverTurnCompletedInHistory) {
      // 重开客户端或中途打开时，若服务端有在途轮次（含多步唤醒轮），立即还原完整实时快照并衔接 SSE 序号
      turnFailureNotifier.value = null;
      activeTurnNotifier.value = serverActiveTurn ??
          ActiveTurnState(
            turnId: serverActiveTurnId,
            mode: 'chat',
          );
      if (serverActiveTurn != null) {
        advanceLastStreamSeq(page.latestStreamSeq);
      }
    }
    if (_askUserEpoch == askUserEpoch) {
      if (page.pendingAskUser != null) {
        pendingAskUserNotifier.value = page.pendingAskUser;
      } else if (page.latestStreamSeq != null &&
          pendingAskUserNotifier.value != null) {
        pendingAskUserNotifier.value = null;
      }
    }
    unawaited(refreshDrawerRequestCount());
    unawaited(refreshSpaceUnseen());
  }

  Future<void> loadOlderHistory() async {
    final profile = profileNotifier.value;
    if (profile == null || !_hasMoreHistory || _nextBeforeId == null) return;
    final page = await _api.getHistory(profile, beforeId: _nextBeforeId, limit: 50);
    if (_disposed) return;
    _hasLoadedOlder = true;
    _hasMoreHistory = page.hasMore;
    _nextBeforeId = page.nextBefore;
    final existingIds = timelineNotifier.value.map((e) => e.id).toSet();
    final merged = <TimelineItem>[
      ...page.items.where((item) => !existingIds.contains(item.id)),
      ...timelineNotifier.value,
    ];
    timelineNotifier.value = List<TimelineItem>.unmodifiable(merged);
  }

  bool get _isDesktopPlatform =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.macOS ||
          defaultTargetPlatform == TargetPlatform.windows ||
          defaultTargetPlatform == TargetPlatform.linux);

  /// App 切后台：移动端静默中止 SSE 省电；桌面端保留 foreground=false 后台 SSE 以接收本地通知。
  void onAppPaused() {
    isAppForegroundNotifier.value = false;
    diagnosticsBuffer.record(
      level: 'info',
      category: 'sse',
      event: 'app.paused',
      msg: _isDesktopPlatform && profileNotifier.value != null
          ? '客户端切至后台（保持后台 SSE）'
          : '客户端切至后台（暂停 SSE）',
    );
    if (_isDesktopPlatform && profileNotifier.value != null) {
      _isPaused = false;
      _inBackgroundStream = true;
      _cancelSseAndTimers();
      _startSse(profileNotifier.value!, foreground: false);
      return;
    }
    _isPaused = true;
    _inBackgroundStream = false;
    _cancelSseAndTimers();
  }

  /// App 切回前台：合并为单次静默重连并拉取最新历史与门状态。
  void onAppResumed() {
    isAppForegroundNotifier.value = true;
    if (!_isPaused && !_inBackgroundStream) return;
    diagnosticsBuffer.record(
      level: 'info',
      category: 'sse',
      event: 'app.resumed',
      msg: '客户端切回前台，触发重连同步',
    );
    _isPaused = false;
    _inBackgroundStream = false;
    _reconnectAttempt = 0;
    if (profileNotifier.value != null) {
      unawaited(connectAndSync());
    }
  }

  void _scheduleReconnect() {
    if (_disposed || _isPaused || profileNotifier.value == null) return;
    connectionNotifier.value = ConnectionPhase.reconnecting;
    _offlineHintTimer ??= Timer(_offlineHintDelay, () {
      if (!_disposed &&
          !_isPaused &&
          connectionNotifier.value == ConnectionPhase.reconnecting) {
        showReconnectingHintNotifier.value = true;
      }
    });
    final idx = _reconnectAttempt.clamp(0, _reconnectBackoff.length - 1);
    final delay = _reconnectBackoff[idx];
    _reconnectAttempt += 1;
    diagnosticsBuffer.record(
      level: 'info',
      category: 'sse',
      event: 'sse.reconnect_scheduled',
      msg: '计划第 $_reconnectAttempt 次重连（${delay.inSeconds}s 后）',
      durationMs: delay.inMilliseconds,
      meta: <String, dynamic>{'attempt': _reconnectAttempt},
    );
    _reconnectTimer?.cancel();
    _reconnectTimer = Timer(delay, () {
      unawaited(connectAndSync());
    });
  }

  void _cancelSseAndTimers() {
    _connectionEpoch += 1;
    _sseGeneration += 1;
    unawaited(_sseSub?.cancel());
    _sseSub = null;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _offlineHintTimer?.cancel();
    _offlineHintTimer = null;
  }

  String _generateClientMessageId() {
    final ts = DateTime.now().millisecondsSinceEpoch.toRadixString(36);
    final rand = _random.nextInt(1 << 30).toRadixString(36);
    return 'cm_${ts}_$rand';
  }

  void dispose() {
    _disposed = true;
    _cancelSseAndTimers();
    pendingCinemaAudioNotifier.dispose();
    capturingCinemaAudioNotifier.dispose();
    cinemaOverlay.dispose();
    musicController.removeListener(_onMusicPlaybackChanged);
    musicController.dispose();
    profileNotifier.dispose();
    genesisNotifier.dispose();
    identityNotifier.dispose();
    connectionNotifier.dispose();
    showReconnectingHintNotifier.dispose();
    doorNotifier.dispose();
    userStatusNotifier.dispose();
    residentStatusNotifier.dispose();
    timelineNotifier.dispose();
    activeTurnNotifier.dispose();
    expressionNotifier.dispose();
    turnErrorNotifier.dispose();
    instanceMismatchNotifier.dispose();
    turnFailureNotifier.dispose();
    turnSilenceNotifier.dispose();
    contextUsageNotifier.dispose();
    activeSessionIdNotifier.dispose();
    retryingTurnNotifier.dispose();
    wrappingUpNotifier.dispose();
    memoryMcpActiveNotifier.dispose();
    pendingModelSwitchNotifier.dispose();
    settingsNotifier.dispose();
    activeActivityNotifier.dispose();
    cinemaBridgeNotifier.dispose();
    cinemaCharactersNotifier.dispose();
    cinemaProposalsNotifier.dispose();
    cinemaProposalsLoadedNotifier.dispose();
    hubRevisionNotifier.dispose();
    hubUnseenCountNotifier.dispose();
    bookUnseenCountNotifier.dispose();
    musicUnseenCountNotifier.dispose();
    screenUnseenCountNotifier.dispose();
    deskRevisionNotifier.dispose();
    deskUnseenCountNotifier.dispose();
    drawerRevisionNotifier.dispose();
    pendingIncomingDrawerRequestCountNotifier.dispose();
    webcamWindowRevisionNotifier.dispose();
    webcamWindowUnseenNotifier.dispose();
    recallEvalModeNotifier.dispose();
    themeModeNotifier.dispose();
    lightPaletteNotifier.dispose();
    darkPaletteNotifier.dispose();
    paletteNotifier.dispose();
    readerPreferencesNotifier.dispose();
    pendingApprovalNotifier.dispose();
    pendingAskUserNotifier.dispose();
    isAppForegroundNotifier.dispose();
    voiceLocaleNotifier.dispose();
    clientDeskSendAppNameNotifier.dispose();
    pendingComposerQuoteNotifier.dispose();
    pendingComposerAttachmentNotifier.dispose();
    activeRoomSpaceNotifier.dispose();
    navigateToSpaceRequestNotifier.dispose();
    readerOverlayNotifier.dispose();
    chatDraftNotifier.dispose();
    floatChatExpandedNotifier.dispose();
    floatChatOpenRequestNotifier.dispose();
    floatChatUnreadCountNotifier.dispose();
    perceptionReporter.dispose();
    if (_ownsDiagnosticsBuffer) {
      diagnosticsBuffer.dispose();
    }
  }
}
