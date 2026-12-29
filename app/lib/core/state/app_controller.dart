import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../../features/hub/hub_models.dart';
import '../../features/space/space_models.dart';
import '../../shared/theme.dart';
import '../desktop/cinema_overlay_bridge.dart';
import '../desktop/cinema_overlay_coordinator.dart';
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
    );
  }

  final PsyberApiClient _api;
  PsyberApiClient get api => _api;
  final SessionStorage _storage;
  final LocalNotificationSender? _localNotifier;
  final LanDiscoveryService _lanDiscovery;
  final SystemAudioBridge _systemAudioBridge;
  SystemAudioBridge get systemAudioBridge => _systemAudioBridge;
  late final ClientPerceptionReporter perceptionReporter;
  late final MusicController musicController;
  late final CinemaOverlayCoordinator cinemaOverlay;
  final Future<LocalPairHint?> Function() _localPairHintLoader;
  final Duration _offlineHintDelay;
  final List<Duration> _reconnectBackoff;
  final Random _random = Random();
  bool _manuallyDisconnected = false;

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

  Future<List<DiscoveredServer>> discoverLanServers() => _lanDiscovery.discover();

  Future<LocalPairHint?> loadLocalDesktopPairHint() => _localPairHintLoader();

  /// 首次通过一次性配对码绑定后端并落盘长期 Token + instanceId（支持顺手记录同实例多候选地址）。
  Future<void> pairAndConnect({
    required String baseUrl,
    required String code,
    required String deviceName,
    required String platform,
    List<String> backupUrls = const <String>[],
  }) async {
    final clientId = await _storage.loadOrCreateClientId();
    var profile = await _api.pair(
      baseUrl: baseUrl,
      code: code,
      deviceName: deviceName,
      platform: platform,
      clientId: clientId,
    );
    if (backupUrls.isNotEmpty) {
      profile = profile.withMergedBackupUrls(backupUrls);
    }
    _manuallyDisconnected = false;
    await _storage.save(profile);
    if (_disposed) return;
    profileNotifier.value = profile;
    await connectAndSync();
  }

  /// 仅限本机桌面端免码配对：使用 0600 local_pair.json 启动密钥换取常规长期 Token。
  Future<void> localPairAndConnect({
    required String baseUrl,
    required String secret,
    required String deviceName,
    required String platform,
  }) async {
    final clientId = await _storage.loadOrCreateClientId();
    final profile = await _api.localPair(
      baseUrl: baseUrl,
      secret: secret,
      deviceName: deviceName,
      platform: platform,
      clientId: clientId,
    );
    _manuallyDisconnected = false;
    await _storage.save(profile);
    if (_disposed) return;
    profileNotifier.value = profile;
    await connectAndSync();
  }

  /// 通过扫码或粘贴二维码载荷完成配对：自动探测候选地址中首个可达节点再兑换 Token。
  Future<void> pairFromQrPayload({
    required String rawPayload,
    required String deviceName,
    required String platform,
  }) async {
    final parsed = parsePairQrPayload(rawPayload);
    if (parsed == null) {
      throw const ApiException(
        statusCode: 400,
        code: 'INVALID_QR_PAYLOAD',
        message: '二维码内容无效，请重新扫码',
      );
    }
    var chosenUrl = parsed.urls.first;
    if (parsed.urls.length > 1) {
      for (final candidate in parsed.urls) {
        try {
          await _api.checkHealth(candidate);
          chosenUrl = candidate;
          break;
        } catch (_) {
          // 继续尝试下一个候选地址
        }
      }
    }
    await pairAndConnect(
      baseUrl: chosenUrl,
      code: parsed.code,
      deviceName: deviceName,
      platform: platform,
      backupUrls: parsed.urls,
    );
  }

  /// 已配对设备为新设备签发 5 分钟一次性配对码与扫码二维码载荷。
  Future<IssuedPairCodeView?> issueNewDevicePairCode() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.issuePairCode(profile);
  }

  Future<void> completeGenesis({
    String? residentName,
    String? userName,
    String? userPronoun,
    required String timezone,
    String? sleepStart,
    String? sleepEnd,
    String? providerKind,
    String? baseUrl,
    String? modelName,
    String? apiKey,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.submitGenesis(
      profile,
      residentName: residentName,
      userName: userName,
      userPronoun: userPronoun,
      timezone: timezone,
      sleepStart: sleepStart,
      sleepEnd: sleepEnd,
      providerKind: providerKind,
      baseUrl: baseUrl,
      modelName: modelName,
      apiKey: apiKey,
    );
    if (_disposed) return;
    final genesis = await _api.getGenesis(profile);
    genesisNotifier.value = genesis;
    identityNotifier.value = genesis.toIdentityInfo();
    await refreshSnapshot();
    unawaited(loadSettings());
  }

  Future<SettingsSnapshot?> loadSettings({bool syncMemoryMcp = true}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final startRev = _memoryMcpRev;
    final startRecallEvalRev = _recallEvalModeRev;
    try {
      final snap = await _api.getSettings(profile);
      if (!_disposed) {
        final wasEnabled = settingsNotifier.value?.perception.enabled ?? false;
        settingsNotifier.value = snap;
        // 避免在途旧快照覆盖刚收到的 memory_mcp.updated SSE 实时状态
        if (syncMemoryMcp && startRev == _memoryMcpRev) {
          memoryMcpActiveNotifier.value = snap.memoryMcp.enabled;
        }
        if (startRecallEvalRev == _recallEvalModeRev) {
          recallEvalModeNotifier.value = snap.recallEvalMode;
        }
        perceptionReporter.syncConfiguration(
          triggerImmediate: snap.perception.enabled && !wasEnabled,
        );
        if (snap.identity != null) {
          identityNotifier.value = snap.identity!;
        }
        if (snap.residentStatus != null &&
            snap.residentStatus!.updatedAt >= residentStatusNotifier.value.updatedAt) {
          residentStatusNotifier.value = snap.residentStatus!;
        }
      }
      return snap;
    } on ApiException {
      return settingsNotifier.value;
    } catch (_) {
      return settingsNotifier.value;
    }
  }

  Future<SettingsSnapshot?> patchSettings(Map<String, dynamic> patch) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final touchesRecallEval = patch.containsKey('recallEvalMode');
    final startRecallEvalRev =
        touchesRecallEval ? ++_recallEvalModeRev : _recallEvalModeRev;
    final snap = await _api.updateSettings(profile, patch);
    if (_disposed) return snap;
    settingsNotifier.value = snap;
    _memoryMcpRev += 1;
    memoryMcpActiveNotifier.value = snap.memoryMcp.enabled;
    if (touchesRecallEval && startRecallEvalRev == _recallEvalModeRev) {
      recallEvalModeNotifier.value = snap.recallEvalMode;
    }
    perceptionReporter.syncConfiguration(
      triggerImmediate: patch.containsKey('perception') && snap.perception.enabled,
    );
    turnErrorNotifier.value = null;
    if (patch.containsKey('llm')) {
      unawaited(refreshSnapshot());
    }
    return snap;
  }

  Future<CloudBackupStatusView?> loadBackupStatus() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getBackupStatus(profile);
  }

  Future<CloudBackupRunResult?> runCloudBackup({
    String? passphrase,
    bool dryRun = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.runCloudBackup(
      profile,
      passphrase: passphrase,
      dryRun: dryRun,
    );
  }

  Future<BackupExportResult?> exportBackup({String? passphrase}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.exportBackup(profile, passphrase: passphrase);
  }

  Future<BackupImportResult?> importBackupBytes({
    required List<int> bytes,
    required String filename,
    String? passphrase,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importBackupBytes(
      profile,
      bytes: bytes,
      filename: filename,
      passphrase: passphrase,
    );
    if (!_disposed && res.ok) {
      unawaited(loadSettings());
    }
    return res;
  }

  Future<BackupImportResult?> importBackupPath({
    required String snapshotPath,
    String? passphrase,
    bool restoreAssets = true,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importBackupPath(
      profile,
      snapshotPath: snapshotPath,
      passphrase: passphrase,
      restoreAssets: restoreAssets,
    );
    if (!_disposed && res.ok) {
      unawaited(loadSettings());
    }
    return res;
  }

  Future<void> updateLlmSettings({
    required String providerKind,
    required String modelName,
    String? baseUrl,
    String? apiKey,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.updateLlmSettings(
      profile,
      providerKind: providerKind,
      modelName: modelName,
      baseUrl: baseUrl,
      apiKey: apiKey,
    );
    if (_disposed) return;
    turnErrorNotifier.value = null;
    unawaited(loadSettings());
  }

  Future<void> revokeOtherDevice(String deviceId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final snap = await _api.updateSettings(profile, {
      'revokeDeviceIds': [deviceId],
    });
    if (!_disposed) {
      settingsNotifier.value = snap;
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
        try {
          final h = await _api.checkHealth(cand);
          if (!_disposed &&
              !_isPaused &&
              h.instanceId == expectedInstanceId &&
              !completer.isCompleted) {
            completer.complete((url: cand, health: h));
            return;
          }
        } catch (_) {
          // 单地址失败静默跳过，等待其余候选竞速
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
    _isPaused = false;
    _inBackgroundStream = false;
    _reconnectAttempt = 0;
    if (profileNotifier.value != null) {
      unawaited(connectAndSync());
    }
  }

  Future<UploadedMedia?> uploadImage({
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.uploadMedia(
      profile,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
    );
  }

  Future<List<StickerView>> loadStickers() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <StickerView>[];
    return _api.listStickers(profile);
  }

  Future<StickerView?> uploadSticker({
    required List<int> bytes,
    required String filename,
    required String mimeType,
    required String id,
    required String label,
    String pack = 'default',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.uploadSticker(
      profile,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
      id: id,
      label: label,
      pack: pack,
    );
  }

  Future<SendMessageResult?> sendMessage(
    String rawText, {
    List<String>? attachments,
    String? stickerId,
    VideoClipInfo? videoClip,
    VoiceClipInfo? voiceClip,
    bool urgent = false,
    bool doorNote = false,
  }) async {
    final profile = profileNotifier.value;
    final text = rawText.trim();
    final hasAttachments = attachments != null && attachments.isNotEmpty;
    final hasSticker = stickerId != null && stickerId.trim().isNotEmpty;
    final hasVideo = videoClip != null && (videoClip.frameHashes.isNotEmpty || videoClip.hasRawVideo);
    final hasVoice = voiceClip != null && voiceClip.mediaHash.isNotEmpty;
    if (profile == null ||
        (text.isEmpty && !hasAttachments && !hasSticker && !hasVideo && !hasVoice)) {
      return null;
    }

    turnErrorNotifier.value = null;
    turnFailureNotifier.value = null;
    turnSilenceNotifier.value = null;
    final clientMessageId = _generateClientMessageId();
    final res = await _api.sendMessage(
      profile,
      clientMessageId: clientMessageId,
      content: text,
      attachments: attachments,
      stickerId: hasSticker ? stickerId.trim() : null,
      videoClip: videoClip,
      voiceClip: voiceClip,
      urgent: urgent,
      doorNote: doorNote,
    );
    if (_disposed) return res;
    _upsertTimelineItem(res.message);
    if (res.deliveredAs == 'door_note') {
      doorNotifier.value = doorNotifier.value.copyWith(
        unreadDoorNotes: doorNotifier.value.unreadDoorNotes + 1,
      );
    } else if (res.deferredByDnd) {
      final name = identityNotifier.value.displayResidentName;
      turnErrorNotifier.value = '$name 当前处于自设勿扰时段，出勿扰后会看这条消息';
    }
    return res;
  }

  /// 失败轮次原地无痕重试（不重复插入用户消息）。
  Future<void> retryFailedTurn() async {
    final profile = profileNotifier.value;
    final failure = turnFailureNotifier.value;
    final turnId = failure?.turnId;
    if (profile == null || turnId == null || turnId.isEmpty || retryingTurnNotifier.value) {
      return;
    }
    retryingTurnNotifier.value = true;
    try {
      await _api.retryTurn(profile, turnId);
      if (!_disposed) {
        turnFailureNotifier.value = null;
        turnErrorNotifier.value = null;
      }
    } on ApiException catch (e) {
      if (!_disposed) {
        turnFailureNotifier.value = TurnFailureState(
          turnId: turnId,
          code: e.code,
          message: e.message,
          retryable: e.statusCode >= 500 || e.code == 'RATE_LIMITED',
        );
      }
    } catch (_) {
      if (!_disposed) {
        turnErrorNotifier.value = '重试失败，请检查网络连接';
      }
    } finally {
      if (!_disposed) {
        retryingTurnNotifier.value = false;
      }
    }
  }

  /// 手动触发「存记忆换段」：先同步完成旧段整理再切新 session_id。
  Future<WrapUpResult?> wrapUpMemorySession() async {
    final profile = profileNotifier.value;
    if (profile == null || wrappingUpNotifier.value) return null;
    _manualWrapUpInFlight = true;
    wrappingUpNotifier.value = true;
    try {
      final res = await _api.wrapUpSession(profile);
      if (_disposed) return res;
      final cur = contextUsageNotifier.value;
      contextUsageNotifier.value = ContextUsageInfo(
        usedTokens: 0,
        limitTokens: cur?.limitTokens ?? 150000,
        ratio: 0.0,
      );
      unawaited(refreshSnapshot());
      return res;
    } finally {
      _manualWrapUpInFlight = false;
      if (!_disposed) {
        wrappingUpNotifier.value = false;
      }
    }
  }

  Future<void> deleteMessage(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteMessage(profile, messageId);
    if (_disposed) return;
    final targetIdx = timelineNotifier.value.indexWhere((e) => e.id == messageId);
    if (targetIdx < 0) return;
    final target = timelineNotifier.value[targetIdx];
    timelineNotifier.value = List<TimelineItem>.unmodifiable(
      timelineNotifier.value.where(
        (e) =>
            e.id != messageId &&
            !(target.sessionId.isNotEmpty &&
                e.sessionId == target.sessionId &&
                e.seq >= target.seq),
      ),
    );
    unawaited(refreshSnapshot());
  }

  Future<void> retractMessage(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final updated = await _api.retractMessage(profile, messageId);
    if (_disposed) return;
    if (updated.id.isNotEmpty) {
      _upsertTimelineItem(updated);
    }
  }

  /// 重新触发指定消息的附件摘要生成（失败点击提醒图标或主动重生成）。
  Future<void> retryAttachmentDigest(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null || messageId.isEmpty) return;
    _setLocalAttachmentDigestStatus(messageId, 'pending');
    try {
      await _api.retryAttachmentDigest(profile, messageId);
    } catch (_) {
      if (!_disposed) {
        _setLocalAttachmentDigestStatus(messageId, 'failed');
      }
    }
  }

  void _setLocalAttachmentDigestStatus(String messageId, String status) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.attachmentDigestStatus == status) {
        return item;
      }
      changed = true;
      return item.copyWith(attachmentDigestStatus: status);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  /// 重新触发指定消息的伴看当轮剧情摘要生成（失败点击提醒图标或主动重生成）。
  Future<void> retryCinemaDigest(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null || messageId.isEmpty) return;
    _setLocalCinemaDigestStatus(messageId, 'pending');
    try {
      await _api.retryAttachmentDigest(profile, messageId, kind: 'cinema');
    } catch (_) {
      if (!_disposed) {
        _setLocalCinemaDigestStatus(messageId, 'failed');
      }
    }
  }

  void _setLocalCinemaDigestStatus(String messageId, String status) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.cinemaDigestStatus == status) {
        return item;
      }
      changed = true;
      return item.copyWith(cinemaDigestStatus: status);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  Future<void> openShare(String shareId) async {
    final profile = profileNotifier.value;
    if (profile == null || shareId.isEmpty) return;
    try {
      final openedAt = await _api.openShare(profile, shareId);
      if (_disposed || openedAt == null) return;
      _markShareOpenedLocal(shareId, openedAt);
    } catch (_) {
      // 拆阅回执网络失败静默降级，不打断阅读
    }
  }

  Future<int?> openDoorNote(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null || messageId.isEmpty) return null;
    int? previousOpenedAt;
    for (final item in timelineNotifier.value) {
      if (item.id == messageId) {
        previousOpenedAt = item.openedAt;
        break;
      }
    }
    final localNow = DateTime.now().millisecondsSinceEpoch;
    _markDoorNoteOpenedLocal(messageId, localNow);
    try {
      final openedAt = await _api.openDoorNote(profile, messageId);
      if (_disposed) return openedAt;
      if (openedAt != null) {
        _markDoorNoteOpenedLocal(messageId, openedAt);
        return openedAt;
      }
      _restoreDoorNoteOpenedLocal(messageId, previousOpenedAt);
      return null;
    } catch (_) {
      // 网络失败时回滚本地乐观标记，便于下次点开重试补发回执
      if (!_disposed) {
        _restoreDoorNoteOpenedLocal(messageId, previousOpenedAt);
      }
      return null;
    }
  }

  Future<void> updateUserStatus({
    String? moodText,
    bool clearMood = false,
    bool? undisturbed,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final next = await _api.updateUserStatus(
      profile,
      moodText: moodText,
      clearMood: clearMood,
      undisturbed: undisturbed,
    );
    if (!_disposed) {
      userStatusNotifier.value = next;
    }
  }

  Future<void> editMessage(String messageId, String newContent) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final updated = await _api.editMessage(profile, messageId, newContent);
    if (_disposed) return;
    if (updated.id.isNotEmpty) {
      _replaceGroupAndUpsertTimelineItem(updated);
    }
    await refreshSnapshot();
  }

  Future<void> rerollMessage(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.rerollMessage(profile, messageId);
  }

  Future<void> switchMessageVersion(String messageId, int version) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final activated = await _api.switchMessageVersion(profile, messageId, version);
    if (_disposed) return;
    if (activated.id.isNotEmpty) {
      _replaceGroupAndUpsertTimelineItem(activated);
    }
    unawaited(refreshSnapshot());
  }

  Future<CinemaBridgeInfo?> refreshCinemaBridgeStatus() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    try {
      final info = await _api.getCinemaBridgeStatus(profile);
      if (!_disposed) {
        cinemaBridgeNotifier.value = info;
      }
      return info;
    } catch (_) {
      return null;
    }
  }

  Future<CinemaCharactersSnapshot?> refreshCinemaCharacters({String? drama}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    try {
      final snap = await _api.listCinemaCharacters(profile, drama: drama);
      if (!_disposed) {
        cinemaCharactersNotifier.value = snap.characters;
        cinemaProposalsNotifier.value = snap.proposals;
        cinemaProposalsLoadedNotifier.value = true;
      }
      return snap;
    } catch (_) {
      return null;
    }
  }

  Future<void> decideCinemaProposal(
    String proposalId, {
    required String action,
    String? name,
    String? aliases,
    String? visualTraits,
    String? currentOutfit,
    String? speechRelations,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final remaining = await _api.decideCinemaProposal(
      profile,
      proposalId,
      action: action,
      name: name,
      aliases: aliases,
      visualTraits: visualTraits,
      currentOutfit: currentOutfit,
      speechRelations: speechRelations,
    );
    if (!_disposed) {
      cinemaProposalsNotifier.value = remaining;
      cinemaProposalsLoadedNotifier.value = true;
      unawaited(refreshCinemaCharacters());
    }
  }

  Future<void> deleteCinemaCharacter(String name, {String? drama}) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteCinemaCharacter(profile, name, drama: drama);
    if (!_disposed) {
      unawaited(refreshCinemaCharacters(drama: drama));
    }
  }

  Future<CinemaCastCandidatesResponse?> fetchCinemaCastCandidates({
    String? drama,
    String? query,
    int? tmdbId,
    String? mediaType,
    int limit = 20,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.fetchCinemaCastCandidates(
      profile,
      drama: drama,
      query: query,
      tmdbId: tmdbId,
      mediaType: mediaType,
      limit: limit,
    );
  }

  Future<CinemaBindResult?> bindCinemaTmdb({
    required int tmdbId,
    required String mediaType,
    String? sourceAlias,
    String? titleHint,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.bindCinemaTmdb(
      profile,
      tmdbId: tmdbId,
      mediaType: mediaType,
      sourceAlias: sourceAlias,
      titleHint: titleHint,
    );
    if (!_disposed) {
      unawaited(
        refreshCinemaCharacters(
          drama: res.drama.isNotEmpty ? res.drama : null,
        ),
      );
    }
    return res;
  }

  Future<CinemaCastImportResult?> importCinemaCast({
    String? drama,
    bool overwriteAvatar = false,
    int? bindTmdbId,
    String? bindMediaType,
    String? bindSourceAlias,
    String? bindTitleHint,
    required List<CinemaCastImportItem> items,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importCinemaCast(
      profile,
      drama: drama,
      overwriteAvatar: overwriteAvatar,
      bindTmdbId: bindTmdbId,
      bindMediaType: bindMediaType,
      bindSourceAlias: bindSourceAlias,
      bindTitleHint: bindTitleHint,
      items: items,
    );
    if (!_disposed) {
      cinemaCharactersNotifier.value = res.characters;
    }
    return res;
  }

  Future<CinemaStartResult?> startCinemaActivity({
    String? title,
    String mode = 'together',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final result = await _api.startCinemaActivity(
      profile,
      title: title,
      mode: mode,
    );
    if (!_disposed) {
      activeActivityNotifier.value = result.session;
      if (result.bridge != null) {
        cinemaBridgeNotifier.value = result.bridge;
      } else {
        unawaited(refreshCinemaBridgeStatus());
      }
      if (!result.session.isSoloCinema) {
        unawaited(refreshCinemaCharacters());
      }
    }
    return result;
  }

  /// Spec 12 §4.1：运行中热切换观影模式（'solo' ↔ 'together'），不断前情不重选窗口。
  Future<ActivitySessionView?> setCinemaWatchMode(String mode) async {
    final profile = profileNotifier.value;
    final current = activeActivityNotifier.value;
    if (profile == null || current == null || !current.isCinema) return null;
    final updated = await _api.setCinemaWatchMode(
      profile,
      mode,
      sessionId: current.id,
    );
    if (!_disposed) {
      activeActivityNotifier.value = updated;
      if (!updated.isSoloCinema) {
        unawaited(refreshCinemaCharacters());
      } else {
        cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
        cinemaProposalsLoadedNotifier.value = true;
      }
      unawaited(refreshCinemaBridgeStatus());
    }
    return updated;
  }

  Future<CinemaWindowList> listCinemaWindows() async {
    final profile = profileNotifier.value;
    if (profile == null) return const CinemaWindowList();
    return _api.listCinemaWindows(profile);
  }

  Future<void> selectCinemaWindow(int windowId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.selectCinemaWindow(profile, windowId);
    await Future.wait<void>([
      refreshCinemaBridgeStatus(),
      _refreshActivitySlot(profile),
    ]);
    unawaited(refreshCinemaCharacters());
  }

  Future<void> setCinemaMode(String mode) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.setCinemaMode(profile, mode);
    await Future.wait<void>([
      refreshCinemaBridgeStatus(),
      _refreshActivitySlot(profile),
    ]);
  }

  /// 按会话 ID 复用在途结束伴看请求，避免顶部横幅/抽屉/控制台或跨页重建时重复提交 POST /end。
  final Map<String, Future<void>> _endingCinemaFutures = <String, Future<void>>{};

  Future<void> endActiveCinema() {
    final profile = profileNotifier.value;
    final session = activeActivityNotifier.value;
    if (profile == null || session == null) return Future<void>.value();
    final existing = _endingCinemaFutures[session.id];
    if (existing != null) return existing;
    final reqSessionId = session.id;
    late final Future<void> task;
    task = () async {
      try {
        await _api.endCinemaActivity(profile, sessionId: reqSessionId);
        if (!_disposed && activeActivityNotifier.value?.id == reqSessionId) {
          activeActivityNotifier.value = null;
          cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
          cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
          cinemaProposalsLoadedNotifier.value = true;
          unawaited(refreshCinemaBridgeStatus());
        }
      } finally {
        if (identical(_endingCinemaFutures[reqSessionId], task)) {
          // Map.remove 返回被摘除的已完成 Future，并非发起新异步操作；赋给 _ 消除 unawaited_futures 误报
          final _ = _endingCinemaFutures.remove(reqSessionId);
        }
      }
    }();
    _endingCinemaFutures[reqSessionId] = task;
    return task;
  }

  // ── 架子（Activity Hub Phase 1a 影视 + Phase 1b 音乐，底层预留 book） ────

  Future<List<HubItemSummary>> listHubItems({
    String kind = 'screen',
    String? status,
    String? actor,
    String? query,
    int? limit,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <HubItemSummary>[];
    return _api.listHubItems(
      profile,
      kind: kind,
      status: status,
      actor: actor,
      query: query,
      limit: limit,
    );
  }

  Future<HubItemSummary?> createHubItem({
    String kind = 'screen',
    required String title,
    String? status,
    int? tmdbId,
    String? mediaType,
    String? musicType,
    String? neteaseId,
    bool isCustomPlaylist = false,
    String? creator,
    int? year,
    String? overview,
    List<String>? tags,
    String? isbn,
    String? publisher,
    String? albumName,
    int? durationSec,
    String? coverUrl,
    List<HubMusicTrackEntry>? tracks,
    bool autoEnrich = true,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.createHubItem(
      profile,
      kind: kind,
      title: title,
      status: status,
      tmdbId: tmdbId,
      mediaType: mediaType,
      musicType: musicType,
      neteaseId: neteaseId,
      isCustomPlaylist: isCustomPlaylist,
      creator: creator,
      year: year,
      overview: overview,
      tags: tags,
      isbn: isbn,
      publisher: publisher,
      albumName: albumName,
      durationSec: durationSec,
      coverUrl: coverUrl,
      tracks: tracks,
      autoEnrich: autoEnrich,
    );
  }

  Future<HubItemDetail?> getHubItemDetail(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final detail = await _api.getHubItemDetail(profile, itemId);
    unawaited(refreshSpaceUnseen());
    return detail;
  }

  Future<HubItemRecord?> patchHubItem(
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.patchHubItem(profile, itemId, patch);
  }

  Future<void> deleteHubItem(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteHubItem(profile, itemId);
  }

  Future<HubMergeResult?> mergeHubItems(
    String targetItemId, {
    required String sourceItemId,
    bool? preferSourceWatchSource,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.mergeHubItems(
      profile,
      targetItemId,
      sourceItemId: sourceItemId,
      preferSourceWatchSource: preferSourceWatchSource,
    );
  }

  Future<HubItemRecord?> enrichHubItem(
    String itemId, {
    int? tmdbId,
    String? mediaType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.enrichHubItem(
      profile,
      itemId,
      tmdbId: tmdbId,
      mediaType: mediaType,
    );
  }

  Future<List<TmdbSearchCandidate>> searchHubTmdb(String query) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <TmdbSearchCandidate>[];
    return _api.searchHubTmdb(profile, query);
  }

  Future<List<HubMusicSearchCandidate>> searchHubMusic(
    String query, {
    String type = 'track',
    int limit = 15,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <HubMusicSearchCandidate>[];
    return _api.searchHubMusic(profile, query, type: type, limit: limit);
  }

  Future<List<MusicPlaylistSummaryView>> listHubNeteasePlaylists() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <MusicPlaylistSummaryView>[];
    return _api.listHubNeteasePlaylists(profile);
  }

  Future<MusicPlaybackStateView?> playHubMusicItem(
    String itemId, {
    String? trackId,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final state = await _api.playHubMusicItem(profile, itemId, trackId: trackId);
    await musicController.playFromServerState(state);
    return state;
  }

  Future<HubMusicLyricsView?> getHubMusicLyrics(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getHubMusicLyrics(profile, itemId);
  }

  Future<HubItemRecord?> addHubPlaylistTrack(
    String itemId, {
    required String neteaseId,
    String? title,
    String? artist,
    String? album,
    int? durationSec,
    String? coverUrl,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.addHubPlaylistTrack(
      profile,
      itemId,
      neteaseId: neteaseId,
      title: title,
      artist: artist,
      album: album,
      durationSec: durationSec,
      coverUrl: coverUrl,
    );
  }

  Future<HubItemRecord?> removeHubPlaylistTrack(
    String itemId,
    String trackId,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.removeHubPlaylistTrack(profile, itemId, trackId);
  }

  Future<bool> getHubTmdbKeyConfigured() async {
    final profile = profileNotifier.value;
    if (profile == null) return false;
    return _api.getHubTmdbKeyConfigured(profile);
  }

  Future<bool> setHubTmdbKey(String? key) async {
    final profile = profileNotifier.value;
    if (profile == null) return false;
    return _api.setHubTmdbKey(profile, key);
  }

  Future<HubOpenListConfig?> getHubOpenListConfig() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getHubOpenListConfig(profile);
  }

  Future<HubOpenListConfig?> updateHubOpenListConfig(Map<String, Object?> patch) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.updateHubOpenListConfig(profile, patch);
  }

  Future<HubOpenListTestResult?> testHubOpenListConnection({
    Map<String, Object?>? draft,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.testHubOpenListConnection(profile, draft: draft);
  }

  Future<HubOpenListBrowseResult?> browseHubOpenList({
    String? path,
    bool refresh = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.browseHubOpenList(profile, path: path, refresh: refresh);
  }

  Future<HubOpenListImportResult?> importFromHubOpenList(
    Map<String, Object?> payload,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.importFromHubOpenList(profile, payload);
  }

  Future<HubOpenListPlayback?> resolveHubOpenListPlayback({
    String? itemId,
    String? path,
    bool? isDir,
    String? episodePath,
    int? season,
    int? episode,
    bool? recordLastFile,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.resolveHubOpenListPlayback(
      profile,
      itemId: itemId,
      path: path,
      isDir: isDir,
      episodePath: episodePath,
      season: season,
      episode: episode,
      recordLastFile: recordLastFile,
    );
  }

  Future<void> _ensureCinemaModeAfterLaunch(
    String? startCinemaMode, {
    String? title,
  }) async {
    final mode = startCinemaMode;
    if (mode == null || (mode != 'together' && mode != 'solo')) return;
    final active = activeActivityNotifier.value;
    if (active == null) {
      await startCinemaActivity(title: title, mode: mode);
    } else if (active.isCinema) {
      final currentMode = active.isSoloCinema ? 'solo' : 'together';
      if (currentMode != mode) {
        await setCinemaWatchMode(mode);
      } else {
        unawaited(refreshCinemaBridgeStatus());
      }
    }
  }

  Future<WatchSourceLaunchResult> _finishLaunchWithCinemaMode(
    WatchSourceLaunchResult launched, {
    required String title,
    required String? startCinemaMode,
  }) async {
    if (!launched.ok || startCinemaMode == null) return launched;
    String? warning;
    try {
      await _ensureCinemaModeAfterLaunch(startCinemaMode, title: title);
    } on ApiException catch (e) {
      final modeLabel = startCinemaMode == 'solo' ? '独看记录' : '一起看';
      warning = '已打开播放，但未能开启$modeLabel：${e.message}';
    } catch (e) {
      final modeLabel = startCinemaMode == 'solo' ? '独看记录' : '一起看';
      warning = '已打开播放，但未能开启$modeLabel：$e';
    }
    if (warning == null) return launched;
    return WatchSourceLaunchResult(
      ok: true,
      launchedTarget: launched.launchedTarget,
      warning: warning,
    );
  }

  Future<WatchSourceLaunchResult> _launchPlaybackSource({
    required String title,
    required bool isOpenList,
    String? itemId,
    String? openlistPath,
    bool? openlistIsDir,
    String? episodePath,
    String? appName,
    String? bundleId,
    String? url,
    String? startCinemaMode,
  }) async {
    final cleanUrl = (url ?? '').trim();
    if (isOpenList) {
      // 移动端 / Web 若已补充网页或分享链接，优先回退外链唤起（Spec 12 §4.2）
      if ((kIsWeb || defaultTargetPlatform != TargetPlatform.macOS) &&
          cleanUrl.isNotEmpty) {
        final fallback = await DesktopMediaBridge.launchWatchSource(
          url: cleanUrl,
        );
        return _finishLaunchWithCinemaMode(
          fallback,
          title: title,
          startCinemaMode: startCinemaMode,
        );
      }
      try {
        final playback = await resolveHubOpenListPlayback(
          itemId: itemId,
          path: itemId == null ? openlistPath : null,
          isDir: itemId == null ? openlistIsDir : null,
          episodePath: episodePath,
        );
        if (playback == null || playback.iinaUrl.isEmpty) {
          return const WatchSourceLaunchResult(ok: false, message: '未能解析 OpenList 播放链接');
        }
        final launched = await DesktopMediaBridge.launchIinaStream(
          playback.iinaUrl,
          title: title,
        );
        return await _finishLaunchWithCinemaMode(
          launched,
          title: title,
          startCinemaMode: startCinemaMode,
        );
      } on ApiException catch (e) {
        return WatchSourceLaunchResult(ok: false, message: e.message);
      } catch (e) {
        return WatchSourceLaunchResult(ok: false, message: '解析 OpenList 播放链接失败：$e');
      }
    }

    final launched = await DesktopMediaBridge.launchWatchSource(
      appName: appName,
      bundleId: bundleId,
      url: url,
    );
    return _finishLaunchWithCinemaMode(
      launched,
      title: title,
      startCinemaMode: startCinemaMode,
    );
  }

  /// 统一拉起影视作品的观看来源：
  /// - OpenList 片源：实时向服务端换取新鲜签名直链并唤起 macOS IINA；
  /// - 原生 App / 网页链接：沿用原生 NSWorkspace / 外链唤起；
  /// - 可选顺手联动开启或切换「一起看 / 独看记录」。
  Future<WatchSourceLaunchResult> launchHubWatchSource(
    HubItemRecord item, {
    String? episodePath,
    String? startCinemaMode,
  }) async {
    final ws = item.watchSource;
    if (ws == null || !ws.canLaunch) {
      return const WatchSourceLaunchResult(ok: false, message: '暂未记录可拉起的观看来源');
    }
    return _launchPlaybackSource(
      title: item.title,
      isOpenList: ws.isOpenList,
      itemId: item.id,
      openlistPath: ws.openlistPath,
      openlistIsDir: ws.openlistIsDir,
      episodePath: episodePath,
      appName: ws.appName,
      bundleId: ws.bundleId,
      url: ws.url,
      startCinemaMode: startCinemaMode,
    );
  }

  /// 直接从 OpenList 片库浏览器用 IINA 播放指定文件或目录（可选同时开启一起看/独看）。
  Future<WatchSourceLaunchResult> launchOpenListPath({
    required String path,
    bool? isDir,
    String? episodePath,
    String? title,
    String? startCinemaMode,
  }) async {
    try {
      final playback = await resolveHubOpenListPlayback(
        path: path,
        isDir: isDir,
        episodePath: episodePath,
      );
      if (playback == null || playback.iinaUrl.isEmpty) {
        return const WatchSourceLaunchResult(ok: false, message: '未能解析 OpenList 播放链接');
      }
      final launched = await DesktopMediaBridge.launchIinaStream(
        playback.iinaUrl,
        title: title ?? playback.fileName,
      );
      return await _finishLaunchWithCinemaMode(
        launched,
        title: title ?? playback.fileName,
        startCinemaMode: startCinemaMode,
      );
    } on ApiException catch (e) {
      return WatchSourceLaunchResult(ok: false, message: e.message);
    } catch (e) {
      return WatchSourceLaunchResult(ok: false, message: '解析 OpenList 播放链接失败：$e');
    }
  }

  /// 响应聊天流里的「一起看电影」邀请卡：
  /// - 附带 OpenList 片源：实时换取新鲜签名直链并用 IINA 播放，再按需联动开启伴看；
  /// - 附带网页或原生播放器来源：直接唤起并联动伴看；
  /// - 无直连片源：直接开启「一起看」伴看模式。
  Future<WatchSourceLaunchResult> acceptWatchInvite(
    WatchInviteCardItem invite, {
    String? startCinemaMode = 'together',
  }) async {
    final ws = invite.watchSource;
    if (ws != null && ((ws.isOpenList && ws.hasOpenListPath) || ws.canLaunch)) {
      return _launchPlaybackSource(
        title: invite.title,
        isOpenList: ws.isOpenList && ws.hasOpenListPath,
        itemId: invite.itemId,
        openlistPath: ws.openlistPath,
        openlistIsDir: ws.openlistIsDir,
        // 已关联 itemId 时不传卡片里的旧 openlistLastFile 快照，交由服务端按最新进度续播
        episodePath: invite.itemId != null
            ? invite.episodePath
            : (invite.episodePath ?? ws.openlistLastFile),
        appName: ws.appName,
        bundleId: ws.bundleId,
        url: ws.url,
        startCinemaMode: startCinemaMode,
      );
    }

    try {
      await _ensureCinemaModeAfterLaunch(
        startCinemaMode ?? 'together',
        title: invite.title,
      );
      return const WatchSourceLaunchResult(ok: true, message: '已开启一起看模式');
    } on ApiException catch (e) {
      return WatchSourceLaunchResult(ok: false, message: e.message);
    } catch (e) {
      return WatchSourceLaunchResult(ok: false, message: '开启一起看模式失败：$e');
    }
  }

  Future<HubParticipantRecord?> updateHubUserParticipant(
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.updateHubUserParticipant(profile, itemId, patch);
  }

  Future<HubNoteView?> addHubNote(
    String itemId, {
    required String body,
    String noteType = 'note',
    String? quoteText,
    int? season,
    int? episode,
    int? chapter,
    int? para,
    String? anchorLabel,
    bool? spoilerGuard,
    String? replyToNoteId,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.addHubNote(
      profile,
      itemId,
      body: body,
      noteType: noteType,
      quoteText: quoteText,
      season: season,
      episode: episode,
      chapter: chapter,
      para: para,
      anchorLabel: anchorLabel,
      spoilerGuard: spoilerGuard,
      replyToNoteId: replyToNoteId,
    );
  }

  Future<HubNoteView?> updateHubNote(
    String itemId,
    String noteId,
    Map<String, Object?> patch,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.updateHubNote(profile, itemId, noteId, patch);
  }

  Future<void> deleteHubNote(String itemId, String noteId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteHubNote(profile, itemId, noteId);
  }

  Future<HubNoteView?> openHubNote(String itemId, String noteId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.openHubNote(profile, itemId, noteId);
  }

  Future<HubPlotEntryView?> revealHubPlot(String itemId, String plotId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.revealHubPlot(profile, itemId, plotId);
  }

  Future<HubPlotEntryView?> resynthesizeHubPlot(String itemId, String plotId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.resynthesizeHubPlot(profile, itemId, plotId);
  }

  Future<void> deleteHubPlot(String itemId, String plotId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteHubPlot(profile, itemId, plotId);
  }

  Future<HubItemSummary?> importHubBook({
    List<int>? bytes,
    String? filename,
    String? localFilePath,
    String? itemId,
    String? title,
    String? creator,
    String? status,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importHubBook(
      profile,
      bytes: bytes,
      filename: filename,
      localFilePath: localFilePath,
      itemId: itemId,
      title: title,
      creator: creator,
      status: status,
    );
    hubRevisionNotifier.value += 1;
    return res;
  }

  Future<HubItemRecord?> uploadHubItemCover(
    String itemId, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.uploadHubItemCover(
      profile,
      itemId,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
    );
    hubRevisionNotifier.value += 1;
    return res;
  }

  Future<HubBookTocView?> getHubBookToc(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final toc = await _api.getHubBookToc(profile, itemId);
    unawaited(refreshSpaceUnseen());
    return toc;
  }

  Future<HubBookChapterDetail?> getHubBookChapter(
    String itemId,
    int chapterIndex,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getHubBookChapter(profile, itemId, chapterIndex);
  }

  Future<HubBookSearchResult?> searchHubBook(
    String itemId,
    String query, {
    int limit = 50,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final trimmed = query.trim();
    if (trimmed.isEmpty) {
      return HubBookSearchResult(itemId: itemId, query: '');
    }
    return _api.searchHubBook(profile, itemId, trimmed, limit: limit);
  }

  Future<HubBookTocView?> reindexHubBook(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.reindexHubBook(profile, itemId);
    hubRevisionNotifier.value += 1;
    return res;
  }

  Future<ActivitySessionView?> startReadingActivity({
    required String itemId,
    int? chapterIndex,
    int? paraIndex,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final session = await _api.startReadingActivity(
      profile,
      itemId: itemId,
      chapterIndex: chapterIndex,
      paraIndex: paraIndex,
    );
    activeActivityNotifier.value = session;
    return session;
  }

  Future<ActivitySessionView?> updateReadingViewport({
    required String itemId,
    required int chapterIndex,
    required int paraIndex,
    bool syncProgress = true,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final session = await _api.updateReadingViewport(
      profile,
      itemId: itemId,
      chapterIndex: chapterIndex,
      paraIndex: paraIndex,
      syncProgress: syncProgress,
    );
    activeActivityNotifier.value = session;
    return session;
  }

  Future<void> endReadingActivity() async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.endReadingActivity(profile);
    if (activeActivityNotifier.value?.slug == 'reading') {
      activeActivityNotifier.value = null;
    }
  }

  void stageComposerQuote(String text) {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return;
    pendingComposerQuoteNotifier.value = trimmed;
  }

  String? takeComposerQuote() {
    final v = pendingComposerQuoteNotifier.value;
    pendingComposerQuoteNotifier.value = null;
    return v;
  }

  void stageComposerAttachment({
    required String mediaHash,
    required String filename,
    String? draftText,
  }) {
    final hash = mediaHash.trim();
    if (hash.isEmpty) return;
    pendingComposerAttachmentNotifier.value = (
      mediaHash: hash,
      filename: filename.trim().isEmpty ? 'window.jpg' : filename.trim(),
      draftText: draftText?.trim(),
    );
  }

  ({String mediaHash, String filename, String? draftText})? takeComposerAttachment() {
    final v = pendingComposerAttachmentNotifier.value;
    pendingComposerAttachmentNotifier.value = null;
    return v;
  }

  // ==================== Spec 09：共享书桌与双向对称抽屉 ====================

  String? deskRawUrl(
    String relPath, {
    bool peek = false,
    bool includeToken = true,
  }) {
    final profile = profileNotifier.value;
    if (profile == null || relPath.trim().isEmpty) return null;
    final base = profile.baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
    final uri = Uri.parse('$base/api/v1/desk/raw').replace(
      queryParameters: <String, String>{
        'path': relPath,
        if (peek) 'peek': '1',
        if (includeToken && profile.token.isNotEmpty) 'token': profile.token,
      },
    );
    return uri.toString();
  }

  Future<DeskOverview> loadDeskOverview({int doorLimit = 30}) async {
    final profile = profileNotifier.value;
    if (profile == null) return const DeskOverview();
    final overview = await _api.getDeskOverview(profile, doorLimit: doorLimit);
    if (!_disposed) {
      deskUnseenCountNotifier.value = overview.unseenCount;
    }
    return overview;
  }

  Future<DeskNoteDetail?> loadDeskFile(String path, {bool markSeen = true}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final detail = await _api.getDeskFile(profile, path, markSeen: markSeen);
    if (markSeen) {
      unawaited(refreshSpaceUnseen());
    }
    return detail;
  }

  Future<List<int>?> loadDeskRawBytes(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final bytes = await _api.getDeskRawBytes(profile, path);
    unawaited(refreshSpaceUnseen());
    return bytes;
  }

  Future<DeskNoteDetail?> createDeskNote({
    String? title,
    String kind = 'note',
    required String content,
    bool pinned = false,
    List<String> images = const <String>[],
    String? unlockAt,
    String? folder,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.createDeskNote(
      profile,
      title: title,
      kind: kind,
      content: content,
      pinned: pinned,
      images: images,
      unlockAt: unlockAt,
      folder: folder,
    );
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    return item;
  }

  Future<DeskNoteDetail?> updateDeskFile({
    required String path,
    String? title,
    String? content,
    String? kind,
    bool? pinned,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.updateDeskFile(
      profile,
      path: path,
      title: title,
      content: content,
      kind: kind,
      pinned: pinned,
      images: images,
      unlockAt: unlockAt,
      clearUnlockAt: clearUnlockAt,
    );
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    return item;
  }

  Future<DeskNoteDetail?> unsealDeskNote(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.unsealDeskNote(profile, path);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    return item;
  }

  Future<void> deleteDeskFile(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteDeskFile(profile, path);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
  }

  Future<UserDrawerNoteDetail?> moveDeskToUserDrawer(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final note = await _api.moveDeskToUserDrawer(profile, path);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return note;
  }

  Future<List<UserDrawerNoteSummary>> listMyDrawerNotes({
    String? kind,
    String? query,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <UserDrawerNoteSummary>[];
    return _api.listMyDrawerNotes(profile, kind: kind, query: query);
  }

  Future<UserDrawerNoteDetail?> loadMyDrawerNote(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getMyDrawerNote(profile, id);
  }

  Future<UserDrawerNoteDetail?> createMyDrawerNote({
    String? title,
    String kind = 'note',
    required String content,
    bool visibleTitle = false,
    List<String> images = const <String>[],
    String? unlockAt,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.createMyDrawerNote(
      profile,
      title: title,
      kind: kind,
      content: content,
      visibleTitle: visibleTitle,
      images: images,
      unlockAt: unlockAt,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<UserDrawerNoteDetail?> updateMyDrawerNote(
    String id, {
    String? title,
    String? content,
    String? kind,
    bool? visibleTitle,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.updateMyDrawerNote(
      profile,
      id,
      title: title,
      content: content,
      kind: kind,
      visibleTitle: visibleTitle,
      images: images,
      unlockAt: unlockAt,
      clearUnlockAt: clearUnlockAt,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<UserDrawerNoteDetail?> unsealMyDrawerNote(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.unsealMyDrawerNote(profile, id);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<void> deleteMyDrawerNote(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteMyDrawerNote(profile, id);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
  }

  Future<DeskNoteDetail?> moveMyDrawerNoteToDesk(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.moveMyDrawerNoteToDesk(profile, id);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<void> shareMyDrawerNoteOnce(String id, {String? message}) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.shareMyDrawerNoteOnce(profile, id, message: message);
  }

  Future<List<UserCollectionItem>> listMyCollections({
    String? kind,
    String? query,
    int limit = 50,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <UserCollectionItem>[];
    return _api.listMyCollections(profile, kind: kind, query: query, limit: limit);
  }

  Future<UserCollectionItem?> createMyCollection({
    required String kind,
    String? title,
    String excerpt = '',
    String note = '',
    String? mediaHash,
    String? sourceEventId,
    String? sourceSessionId,
    String? sourceHubItemId,
    String? sourceAuthor,
    int? sourceCreatedAt,
    List<String> tags = const <String>[],
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.createMyCollection(
      profile,
      kind: kind,
      title: title,
      excerpt: excerpt,
      note: note,
      mediaHash: mediaHash,
      sourceEventId: sourceEventId,
      sourceSessionId: sourceSessionId,
      sourceHubItemId: sourceHubItemId,
      sourceAuthor: sourceAuthor,
      sourceCreatedAt: sourceCreatedAt,
      tags: tags,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<UserCollectionItem?> updateMyCollection(
    String id, {
    String? title,
    String? note,
    List<String>? tags,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.updateMyCollection(
      profile,
      id,
      title: title,
      note: note,
      tags: tags,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<void> deleteMyCollection(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteMyCollection(profile, id);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
  }

  Future<List<ResidentDrawerEntrySummary>> listResidentDrawer() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <ResidentDrawerEntrySummary>[];
    return _api.listResidentDrawer(profile);
  }

  Future<DrawerRequestsBundle> listDrawerRequests() async {
    final profile = profileNotifier.value;
    if (profile == null) return const DrawerRequestsBundle();
    final bundle = await _api.listDrawerRequests(profile);
    pendingIncomingDrawerRequestCountNotifier.value = bundle.pendingIncomingCount;
    return bundle;
  }

  Future<void> refreshSpaceUnseen() async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      final summary = await _api.getSpaceUnseen(profile);
      if (!_disposed) {
        deskUnseenCountNotifier.value = summary.deskCount;
        hubUnseenCountNotifier.value = summary.hubCount;
        bookUnseenCountNotifier.value = summary.bookUnseen;
        musicUnseenCountNotifier.value = summary.musicUnseen;
        screenUnseenCountNotifier.value = summary.screenUnseen;
      }
    } catch (_) {
      // 忽略旧版服务端不支持或静默探测异常
    }
  }

  Future<void> refreshDrawerRequestCount() async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      final bundle = await _api.listDrawerRequests(profile);
      if (!_disposed) {
        pendingIncomingDrawerRequestCountNotifier.value =
            bundle.pendingIncomingCount;
      }
    } catch (_) {
      // 忽略静默探测异常
    }
  }

  Future<DrawerAccessRequestItem?> requestResidentDrawerEntry({
    required String targetPath,
    String reason = '',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final req = await _api.requestResidentDrawerEntry(
      profile,
      targetPath: targetPath,
      reason: reason,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return req;
  }

  Future<DrawerAccessRequestItem?> decideIncomingDrawerRequest(
    String requestId, {
    required String decision,
    String replyNote = '',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final req = await _api.decideIncomingDrawerRequest(
      profile,
      requestId,
      decision: decision,
      replyNote: replyNote,
    );
    _updateDrawerRequestInTimeline(req);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    if (decision == 'move_to_desk') {
      deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    }
    unawaited(refreshDrawerRequestCount());
    return req;
  }

  Future<DrawerAccessRequestItem?> cancelOutgoingDrawerRequest(
    String requestId,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final req = await _api.cancelOutgoingDrawerRequest(profile, requestId);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return req;
  }

  String? webcamImageUrl(
    String webcamId, {
    bool refresh = false,
    int? cacheBust,
  }) {
    final profile = profileNotifier.value;
    final id = webcamId.trim();
    if (profile == null || id.isEmpty) return null;
    final base = profile.baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
    final encodedId = Uri.encodeComponent(id);
    final uri = Uri.parse('$base/api/v1/webcams/$encodedId/image').replace(
      queryParameters: <String, String>{
        'token': profile.token,
        if (refresh) 'refresh': '1',
        if (cacheBust != null) 'v': '$cacheBust',
      },
    );
    return uri.toString();
  }

  Future<WebcamWindowState?> loadWebcamWindow() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getWebcamWindow(profile);
  }

  Future<WebcamWindowState?> openWebcamWindow({
    String? webcamId,
    String? country,
    String? category,
    double? lat,
    double? lng,
    int? radiusKm,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final state = await _api.openWebcamWindow(
      profile,
      webcamId: webcamId,
      country: country,
      category: category,
      lat: lat,
      lng: lng,
      radiusKm: radiusKm,
    );
    webcamWindowUnseenNotifier.value = false;
    return state;
  }

  Future<WebcamSnapshotResult?> snapshotWebcamToMedia(String webcamId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.snapshotWebcamToMedia(profile, webcamId);
  }

  Future<List<WebcamFavoriteItem>> addWebcamFavorite({
    required String webcamId,
    String? title,
    String? location,
    String? detailUrl,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <WebcamFavoriteItem>[];
    return _api.addWebcamFavorite(
      profile,
      webcamId: webcamId,
      title: title,
      location: location,
      detailUrl: detailUrl,
    );
  }

  Future<List<WebcamFavoriteItem>> removeWebcamFavorite(String webcamId) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <WebcamFavoriteItem>[];
    return _api.removeWebcamFavorite(profile, webcamId);
  }

  void markWebcamWindowSeen() {
    if (webcamWindowUnseenNotifier.value) {
      webcamWindowUnseenNotifier.value = false;
    }
  }

  Future<UsageStatsSnapshot?> loadUsageStats({int? days}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getUsageStats(profile, days: days);
  }

  Future<List<DiscoveredModelView>> loadLlmModels({String? provider}) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <DiscoveredModelView>[];
    return _api.listLlmModels(profile, provider: provider);
  }

  Future<ModelCatalogSyncResult?> syncModelCatalog() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.syncModelCatalog(profile);
    if (!_disposed) {
      unawaited(loadSettings());
    }
    return res;
  }

  Future<LlmTestResult?> testLlmModel({
    required String provider,
    required String model,
    List<String>? probe,
    bool force = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.testLlmModel(
      profile,
      provider: provider,
      model: model,
      probe: probe,
      force: force,
    );
  }

  Future<OAuthSessionView?> startLlmOAuth({
    required String kind,
    String? providerId,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.startLlmOAuth(profile, kind: kind, providerId: providerId);
  }

  Future<OAuthSessionView?> getLlmOAuthSession(String sessionId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getLlmOAuthSession(profile, sessionId);
  }

  Future<void> submitLlmOAuthInput({
    required String sessionId,
    required String input,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.submitLlmOAuthInput(
      profile,
      sessionId: sessionId,
      input: input,
    );
  }

  Future<void> cancelLlmOAuthSession(String sessionId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      await _api.cancelLlmOAuthSession(profile, sessionId);
    } catch (_) {
      // 取消会话失败不阻塞弹窗关闭
    }
  }

  Future<SettingsSnapshot?> disconnectLlmOAuth(String providerId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final snap = await _api.disconnectLlmOAuth(profile, providerId);
    if (!_disposed) {
      settingsNotifier.value = snap;
    }
    return snap;
  }

  Future<NotificationTestResult?> testNotifications() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.testNotifications(profile);
  }

  Future<String?> uploadAvatar({
    required String who,
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final url = await _api.uploadAvatar(
      profile,
      who: who,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
    );
    if (!_disposed) {
      if (url.isNotEmpty) {
        final current = settingsNotifier.value ?? const SettingsSnapshot();
        settingsNotifier.value = current.copyWith(
          userAvatarUrl: who == 'user' ? url : null,
          residentAvatarUrl: who == 'resident' ? url : null,
        );
      }
      await loadSettings();
    }
    return url;
  }

  Future<List<McpPresetView>> loadMcpPresets() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <McpPresetView>[];
    return _api.getMcpPresets(profile);
  }

  Future<McpServerView?> reconnectMcpServer(String serverId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final updated = await _api.reconnectMcpServer(profile, serverId);
    if (!_disposed) {
      await loadSettings();
    }
    return updated;
  }

  Future<PerceptionLedgerView?> loadPerceptionLedger({int limit = 50}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getPerceptionLedger(profile, limit: limit);
  }

  ValueNotifier<List<UnclassifiedDeskAppView>> get localUnclassifiedDeskAppsNotifier =>
      perceptionReporter.localUnclassifiedDeskAppsNotifier;

  Future<SettingsSnapshot?> updateDeskAppCategories(Map<String, String> categories) {
    return patchSettings(<String, dynamic>{
      'perception': <String, dynamic>{
        'desk': <String, dynamic>{
          'appCategories': categories,
        },
      },
    });
  }

  Future<int?> clearPerceptionLedger(String scope) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final deleted = await _api.clearPerceptionLedger(profile, scope);
    if (scope == 'desk' || scope == 'all') {
      perceptionReporter.clearLocalUnclassifiedApps();
    }
    return deleted;
  }

  Future<HabitProfileSummaryView?> recomputeHabitProfile() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.recomputeHabitProfile(profile);
  }

  Future<void> respondToApproval({
    required String decision,
    String scope = 'once',
  }) async {
    final profile = profileNotifier.value;
    final pending = pendingApprovalNotifier.value;
    if (profile == null || pending == null) return;
    pendingApprovalNotifier.value = null;
    try {
      await _api.resolveToolApproval(
        profile,
        turnId: pending.turnId,
        approvalId: pending.approvalId,
        decision: decision,
        scope: scope,
      );
    } on ApiException catch (e) {
      if (e.code != 'APPROVAL_ALREADY_RESOLVED' && !_disposed) {
        turnErrorNotifier.value = e.message;
      }
    } catch (_) {
      if (!_disposed) {
        turnErrorNotifier.value = '审批提交失败，请检查网络连接';
      }
    }
  }

  Future<bool> respondToAskUser({
    required String action,
    String? askId,
    String? turnId,
    List<String>? selectedOptions,
    String? text,
    String? reason,
  }) async {
    final profile = profileNotifier.value;
    final pending = pendingAskUserNotifier.value;
    if (profile == null || pending == null) return false;
    if ((askId != null && pending.askId != askId) ||
        (turnId != null && pending.turnId != turnId)) {
      return false;
    }
    try {
      await _api.resolveAskUser(
        profile,
        turnId: pending.turnId,
        askId: pending.askId,
        action: action,
        selectedOptions: selectedOptions,
        text: text,
        reason: reason,
      );
      if (!_disposed && pendingAskUserNotifier.value?.askId == pending.askId) {
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = null;
      }
      return true;
    } on ApiException catch (e) {
      if (e.code == 'ASK_USER_ALREADY_RESOLVED') {
        if (!_disposed && pendingAskUserNotifier.value?.askId == pending.askId) {
          _askUserEpoch += 1;
          pendingAskUserNotifier.value = null;
        }
        return true;
      }
      if (!_disposed) {
        turnErrorNotifier.value = e.message;
      }
      return false;
    } catch (_) {
      if (!_disposed) {
        turnErrorNotifier.value = '回复提交失败，请检查网络连接';
      }
      return false;
    }
  }

  Future<void> abortActiveTurn() async {
    final profile = profileNotifier.value;
    final active = activeTurnNotifier.value;
    if (profile == null || active == null) return;
    activeTurnNotifier.value = null;
    try {
      await _api.abortTurn(profile, active.turnId);
    } catch (_) {
      // 容错忽略网络异常
    }
    unawaited(refreshSnapshot());
  }

  Future<List<RecallTraceItem>> loadTurnRecall(String turnId) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <RecallTraceItem>[];
    return _api.getTurnRecall(profile, turnId);
  }

  Future<TurnRecallSnapshot> loadTurnRecallDetail(String turnId) async {
    final profile = profileNotifier.value;
    if (profile == null) {
      return const TurnRecallSnapshot(items: <RecallTraceItem>[]);
    }
    return _api.getTurnRecallDetail(profile, turnId);
  }

  Future<void> submitRecallFeedback({
    required String turnId,
    required String verdict,
    String? cardPath,
    String? note,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.submitRecallFeedback(
      profile,
      turnId: turnId,
      verdict: verdict,
      cardPath: cardPath,
      note: note,
    );
  }

  void toggleRecallEvalMode(bool enabled) {
    final previous = recallEvalModeNotifier.value;
    if (previous == enabled) return;
    final rev = ++_recallEvalModeRev;
    recallEvalModeNotifier.value = enabled;
    unawaited(_persistRecallEvalMode(enabled, previous, rev));
  }

  Future<void> _persistRecallEvalMode(
    bool enabled,
    bool previous,
    int rev,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      final snap = await _api.updateSettings(profile, {
        'recallEvalMode': enabled,
      });
      if (_disposed) return;
      settingsNotifier.value = snap;
      if (rev == _recallEvalModeRev) {
        recallEvalModeNotifier.value = snap.recallEvalMode;
      }
    } catch (_) {
      if (!_disposed && rev == _recallEvalModeRev) {
        recallEvalModeNotifier.value = previous;
      }
    }
  }

  /// 一键从伴看采集服务最近 60 秒内存缓存捞回刚刚剧声并挂到待发区（供伴看条与全屏悬浮窗共用）。
  Future<PendingCinemaAudioDraft?> captureCinemaAudioToDraft({
    int durationSec = 15,
    double secondsAgo = 0,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null || capturingCinemaAudioNotifier.value) return null;
    capturingCinemaAudioNotifier.value = true;
    turnErrorNotifier.value = null;
    try {
      final clip = await _api.captureCinemaAudioClip(
        profile,
        durationSec: durationSec,
        secondsAgo: secondsAgo,
      );
      if (!_disposed) {
        pendingCinemaAudioNotifier.value = clip;
      }
      return clip;
    } on ApiException catch (e) {
      if (!_disposed) {
        turnErrorNotifier.value = e.message;
      }
      return null;
    } catch (_) {
      if (!_disposed) {
        turnErrorNotifier.value = '回溯伴看剧声失败，请确认视频正在播放且伴看音频回溯已开启';
      }
      return null;
    } finally {
      if (!_disposed) {
        capturingCinemaAudioNotifier.value = false;
      }
    }
  }

  void clearPendingCinemaAudio() {
    if (!_disposed) {
      pendingCinemaAudioNotifier.value = null;
    }
  }

  void _startSse(ConnectionProfile profile, {bool foreground = true}) {
    unawaited(_sseSub?.cancel());
    _sseSub = null;
    final gen = ++_sseGeneration;
    _sseSub = _api
        .openEventStream(
          profile,
          foreground: foreground,
          lastEventId: _lastStreamSeq,
        )
        .listen(
      (frame) {
        if (_disposed || gen != _sseGeneration) return;
        _handleSseFrame(frame);
      },
      onError: (Object err) {
        if (_disposed || _isPaused || gen != _sseGeneration || err is CanceledException) {
          return;
        }
        _scheduleReconnect();
      },
      onDone: () {
        if (_disposed || _isPaused || gen != _sseGeneration) return;
        _scheduleReconnect();
      },
    );
  }

  ActiveTurnState? _ensureActiveTurn(String? turnId) {
    final current = activeTurnNotifier.value;
    if (current != null) return current;
    if (turnId == null || turnId.isEmpty) return null;
    final alreadyPersisted = timelineNotifier.value.any(
      (e) => e.isAssistant && e.turnId == turnId,
    );
    if (alreadyPersisted) return null;
    final recovered = ActiveTurnState(turnId: turnId, mode: 'chat');
    activeTurnNotifier.value = recovered;
    return recovered;
  }

  void _handleSseFrame(SseEventFrame frame) {
    if (_disposed) return;
    if (connectionNotifier.value != ConnectionPhase.connected) {
      _reconnectAttempt = 0;
      _offlineHintTimer?.cancel();
      _offlineHintTimer = null;
      showReconnectingHintNotifier.value = false;
      connectionNotifier.value = ConnectionPhase.connected;
    }
    if (frame.id != null && frame.id!.isNotEmpty) {
      if (frame.event != 'ping' && frame.event != 'sync.reset') {
        final incomingId = int.tryParse(frame.id!);
        final lastId = _lastStreamSeq != null ? int.tryParse(_lastStreamSeq!) : null;
        if (incomingId != null && lastId != null && incomingId <= lastId) {
          return;
        }
      }
      _lastStreamSeq = frame.id;
    }
    switch (frame.event) {
      case 'ping':
        return;
      case 'message.created':
        final rawMsg = frame.data['message'];
        if (rawMsg is Map<String, dynamic>) {
          final item = TimelineItem.fromJson(rawMsg);
          _recordTurnMotionFromItem(item);
          _upsertTimelineItem(item);
          if (item.isSilentWake) {
            turnSilenceNotifier.value = null;
          }
          if (item.isAssistant &&
              item.turnId != null &&
              activeTurnNotifier.value?.turnId == item.turnId) {
            activeTurnNotifier.value = null;
          }
          final readerOverlay = readerOverlayNotifier.value;
          final awayFromChat = activeRoomSpaceNotifier.value != 'chat' ||
              (readerOverlay.active && !readerOverlay.wideSidePanelOpen);
          if (item.isAssistant &&
              !item.isSilence &&
              !item.isMemoryTask &&
              !item.isShareOpened &&
              !item.isHubNoteOpened &&
              !item.isHubNoteAdded &&
              !item.isDoorNoteOpened &&
              !item.isCinemaRelay &&
              !item.retracted &&
              awayFromChat &&
              !floatChatExpandedNotifier.value) {
            floatChatUnreadCountNotifier.value += 1;
          }
          _maybeNotifyMessageInBackground(item);
        }
        return;
      case 'message.updated':
        final action = frame.data['action'] as String?;
        if (action == 'delete') {
          final deletedId = frame.data['deletedId'] as String?;
          if (deletedId != null) {
            timelineNotifier.value = List<TimelineItem>.unmodifiable(
              timelineNotifier.value.where((e) => e.id != deletedId),
            );
          }
        } else {
          final rawMsg = frame.data['message'];
          if (rawMsg is Map<String, dynamic>) {
            _replaceGroupAndUpsertTimelineItem(TimelineItem.fromJson(rawMsg));
          }
        }
        return;
      case 'door.updated':
        final prevDoorState = doorNotifier.value.state;
        final nextState = DoorState.fromWire(frame.data['state'] as String?);
        final rawUnread = frame.data['unreadDoorNotes'];
        final nextUnread = rawUnread is num
            ? rawUnread.toInt()
            : (nextState == DoorState.open
                ? 0
                : doorNotifier.value.unreadDoorNotes);
        final nextNote = frame.data['note'] as String?;
        if (nextState != prevDoorState) {
          _maybeNotifyDoorInBackground(nextState, nextNote);
        }
        doorNotifier.value = doorNotifier.value.copyWith(
          state: nextState,
          note: frame.data['note'] as String?,
          clearNote: frame.data['note'] == null,
          updatedAt: (frame.data['updatedAt'] as num?)?.toInt() ??
              doorNotifier.value.updatedAt,
          unreadDoorNotes: nextUnread,
          coolingOffStartedAt:
              (frame.data['coolingOffStartedAt'] as num?)?.toInt(),
          clearCoolingOffStartedAt: nextState != DoorState.coolingOff,
          departedAt: (frame.data['departedAt'] as num?)?.toInt(),
          farewell: frame.data['farewell'] as String?,
          residentDndActive: frame.data['residentDndActive'] is bool
              ? frame.data['residentDndActive'] as bool
              : null,
        );
        return;
      case 'identity.updated':
        identityNotifier.value = IdentityInfo.fromJson(frame.data);
        return;
      case 'avatars.updated':
        final userUrl = frame.data['userUrl'] as String?;
        final residentUrl = frame.data['residentUrl'] as String?;
        final current = settingsNotifier.value ?? const SettingsSnapshot();
        settingsNotifier.value = current.copyWith(
          userAvatarUrl: userUrl,
          residentAvatarUrl: residentUrl,
        );
        return;
      case 'user_status.updated':
        userStatusNotifier.value = UserStatus.fromJson(frame.data);
        return;
      case 'resident_status.updated':
        residentStatusNotifier.value = ResidentStatus.fromJson(frame.data);
        return;
      case 'memory_mcp.updated':
        final mcpEnabled = frame.data['enabled'] == true;
        _memoryMcpRev += 1;
        memoryMcpActiveNotifier.value = mcpEnabled;
        if (settingsNotifier.value != null) {
          unawaited(loadSettings(syncMemoryMcp: false));
        }
        if (!mcpEnabled) {
          unawaited(refreshSnapshot());
        }
        return;
      case 'share.opened':
        final shareId = frame.data['shareId'] as String?;
        final openedAt = (frame.data['openedAt'] as num?)?.toInt();
        if (shareId != null && shareId.isNotEmpty && openedAt != null) {
          _markShareOpenedLocal(shareId, openedAt);
        }
        return;
      case 'door_note.opened':
        final noteId = frame.data['id'] as String?;
        final openedAt = (frame.data['openedAt'] as num?)?.toInt();
        if (noteId != null && noteId.isNotEmpty && openedAt != null) {
          _markDoorNoteOpenedLocal(noteId, openedAt);
        }
        return;
      case 'door_notes.read':
        final upToId = frame.data['upToId'] as String?;
        if (upToId != null && upToId.isNotEmpty) {
          _markDoorNotesReadLocal(upToId);
        }
        return;
      case 'turn.start':
        final turnId = frame.data['turnId'] as String? ?? '';
        final mode = frame.data['mode'] as String? ?? 'chat';
        if (turnId.isNotEmpty &&
            timelineNotifier.value.any(
              (e) => e.isAssistant && e.turnId == turnId,
            )) {
          return;
        }
        turnErrorNotifier.value = null;
        turnFailureNotifier.value = null;
        turnSilenceNotifier.value = null;
        final existingActive = activeTurnNotifier.value;
        if (existingActive != null && existingActive.turnId == turnId) {
          activeTurnNotifier.value = existingActive.copyWith(mode: mode);
        } else {
          activeTurnNotifier.value = ActiveTurnState(turnId: turnId, mode: mode);
        }
        return;
      case 'turn.thinking':
        final delta = frame.data['delta'] as String? ?? '';
        if (delta.isNotEmpty) {
          final current = _ensureActiveTurn(frame.data['turnId'] as String?);
          if (current != null) {
            final rawStep = (frame.data['step'] as num?)?.toInt();
            final steps = List<TurnJournalStep>.from(current.journalSteps);
            final targetStep = rawStep ??
                (steps.isEmpty
                    ? 0
                    : (steps.last.progressTools.isNotEmpty
                        ? steps.last.step + 1
                        : steps.last.step));
            final idx = steps.indexWhere((s) => s.step == targetStep);
            if (idx >= 0) {
              steps[idx] = steps[idx].copyWith(
                thinking: steps[idx].thinking + delta,
              );
            } else {
              steps.add(TurnJournalStep(step: targetStep, thinking: delta));
            }
            final sep = (current.thinking.isNotEmpty &&
                    idx < 0 &&
                    !current.thinking.endsWith('\n\n'))
                ? '\n\n'
                : '';
            activeTurnNotifier.value = current.copyWith(
              thinking: '${current.thinking}$sep$delta',
              journalSteps: List<TurnJournalStep>.unmodifiable(steps),
            );
          }
        }
        return;
      case 'turn.tool':
        final current = _ensureActiveTurn(frame.data['turnId'] as String?);
        if (current != null) {
          final tool = ToolProgressItem.fromJson(frame.data);
          final nextTools = List<ToolProgressItem>.from(current.tools);
          final idx = nextTools.indexWhere(
            (t) => t.callId.isNotEmpty && t.callId == tool.callId,
          );
          if (idx >= 0) {
            nextTools[idx] = tool;
          } else {
            nextTools.add(tool);
          }
          final steps = List<TurnJournalStep>.from(current.journalSteps);
          if (!tool.isScreen && !tool.isAudio) {
            final targetStep = tool.step ?? (steps.isEmpty ? 0 : steps.last.step);
            final sIdx = steps.indexWhere((s) => s.step == targetStep);
            if (sIdx >= 0) {
              final stTools = List<ToolProgressItem>.from(steps[sIdx].progressTools);
              final tIdx = stTools.indexWhere(
                (t) => t.callId.isNotEmpty && t.callId == tool.callId,
              );
              if (tIdx >= 0) {
                stTools[tIdx] = tool;
              } else {
                stTools.add(tool);
              }
              steps[sIdx] = steps[sIdx].copyWith(
                progressTools: List<ToolProgressItem>.unmodifiable(stTools),
              );
            } else {
              steps.add(
                TurnJournalStep(
                  step: targetStep,
                  progressTools: <ToolProgressItem>[tool],
                ),
              );
            }
          }
          activeTurnNotifier.value = current.copyWith(
            tools: nextTools,
            journalSteps: List<TurnJournalStep>.unmodifiable(steps),
          );
        }
        return;
      case 'turn.text':
        final delta = frame.data['delta'] as String? ?? '';
        if (delta.isNotEmpty) {
          final current = _ensureActiveTurn(frame.data['turnId'] as String?);
          if (current != null) {
            final nextBlocks = List<MessageBlock>.from(current.blocks);
            if (nextBlocks.isNotEmpty && nextBlocks.last.isText) {
              nextBlocks[nextBlocks.length - 1] = MessageBlock.text(
                nextBlocks.last.text + delta,
              );
            } else {
              nextBlocks.add(MessageBlock.text(delta));
            }
            activeTurnNotifier.value = current.copyWith(
              text: current.text + delta,
              blocks: List<MessageBlock>.unmodifiable(nextBlocks),
            );
          }
        }
        return;
      case 'turn.expression':
        final payload = ExpressionPayload.fromJson(frame.data);
        expressionNotifier.value = payload;
        final current = _ensureActiveTurn(frame.data['turnId'] as String?);
        final exprTurnId =
            (frame.data['turnId'] as String?) ?? current?.turnId;
        if (payload.motion != null &&
            payload.motion!.isNotEmpty &&
            exprTurnId != null &&
            exprTurnId.isNotEmpty) {
          _liveTurnMotions[exprTurnId] = payload.motion!;
        }
        if (current != null) {
          final nextExprs = List<ExpressionPayload>.unmodifiable(
            <ExpressionPayload>[...current.expressions, payload],
          );
          var nextBlocks = current.blocks;
          if (payload.sticker != null) {
            nextBlocks = List<MessageBlock>.unmodifiable(
              <MessageBlock>[...nextBlocks, MessageBlock.sticker(payload.sticker!)],
            );
          }
          if (payload.image != null) {
            nextBlocks = List<MessageBlock>.unmodifiable(
              <MessageBlock>[...nextBlocks, MessageBlock.image(payload.image!)],
            );
          }
          activeTurnNotifier.value = current.copyWith(
            latestExpression: payload,
            expressions: nextExprs,
            blocks: nextBlocks,
          );
        }
        return;
      case 'turn.error':
        final errTurnId = frame.data['turnId'] as String?;
        final errCode = frame.data['code'] as String? ?? 'PROVIDER_ERROR';
        final errMsg =
            frame.data['message'] as String? ?? '生成遇到了一点问题，请稍后重试';
        final retryable = frame.data['retryable'] != false;
        if (errTurnId != null && errTurnId.isNotEmpty) {
          turnFailureNotifier.value = TurnFailureState(
            turnId: errTurnId,
            code: errCode,
            message: errMsg,
            retryable: retryable,
          );
          turnErrorNotifier.value = null;
        } else {
          turnErrorNotifier.value = errMsg;
        }
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = null;
        activeTurnNotifier.value = null;
        return;
      case 'turn.silence':
        final silenceTurnId = frame.data['turnId'] as String? ?? 'silence';
        activeTurnNotifier.value = null;
        final alreadyPersistedSilent = timelineNotifier.value.any(
          (e) => e.isSilentWake && e.turnId == silenceTurnId,
        );
        if (!alreadyPersistedSilent) {
          turnSilenceNotifier.value = TurnSilenceNotice(
            turnId: silenceTurnId,
            ownTime: frame.data['ownTime'] == true,
            createdAt: DateTime.now().millisecondsSinceEpoch,
          );
        }
        return;
      case 'turn.model_switched':
        final nextModel = frame.data['model'] as String?;
        if (nextModel != null && nextModel.isNotEmpty) {
          pendingModelSwitchNotifier.value = nextModel;
        }
        return;
      case 'turn.approval_required':
        final approval = PendingToolApproval.fromJson(frame.data);
        pendingApprovalNotifier.value = approval;
        _maybeNotifyApprovalInBackground(approval);
        return;
      case 'turn.approval_resolved':
        final resolvedId = frame.data['approvalId'] as String?;
        if (pendingApprovalNotifier.value?.approvalId == resolvedId) {
          pendingApprovalNotifier.value = null;
        }
        return;
      case 'turn.ask_user_required':
        final ask = PendingAskUser.fromJson(frame.data);
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = ask;
        _maybeNotifyAskUserInBackground(ask);
        return;
      case 'turn.ask_user_resolved':
        final resolvedAskId = frame.data['askId'] as String?;
        if (pendingAskUserNotifier.value?.askId == resolvedAskId) {
          _askUserEpoch += 1;
          pendingAskUserNotifier.value = null;
        }
        return;
      case 'turn.tidy':
        final tidyPhase = frame.data['phase'] as String? ?? '';
        if (tidyPhase == 'started') {
          wrappingUpNotifier.value = true;
        } else {
          if (!_manualWrapUpInFlight) {
            wrappingUpNotifier.value = false;
          }
          if (tidyPhase == 'error') {
            final msg = frame.data['message'] as String?;
            if (msg != null && msg.isNotEmpty) {
              turnErrorNotifier.value = msg;
            }
          }
        }
        return;
      case 'turn.rollover':
        final phase = frame.data['phase'] as String? ?? '';
        if (phase == 'wrapping') {
          wrappingUpNotifier.value = true;
        } else {
          if (!_manualWrapUpInFlight) {
            wrappingUpNotifier.value = false;
          }
          final newSessionId = frame.data['newSessionId'] as String?;
          if (phase == 'done' && newSessionId != null && newSessionId.isNotEmpty) {
            activeSessionIdNotifier.value = newSessionId;
          }
          final rawUsage = frame.data['contextUsage'];
          if (rawUsage is Map<String, dynamic>) {
            contextUsageNotifier.value = ContextUsageInfo.fromJson(rawUsage);
          }
          if (phase == 'error') {
            final msg = frame.data['message'] as String?;
            if (msg != null && msg.isNotEmpty) {
              turnErrorNotifier.value = msg;
            }
          }
        }
        return;
      case 'turn.done':
        final rawUsage = frame.data['contextUsage'];
        if (rawUsage is Map<String, dynamic>) {
          contextUsageNotifier.value = ContextUsageInfo.fromJson(rawUsage);
        }
        turnFailureNotifier.value = null;
        pendingModelSwitchNotifier.value = null;
        pendingApprovalNotifier.value = null;
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = null;
        activeTurnNotifier.value = null;
        // 补齐最新落盘的助手消息与门状态（确保 recallCount 与持久化 ID 精确一致）
        unawaited(refreshSnapshot());
        return;
      case 'activity.updated':
        final rawSession = frame.data['session'];
        if (rawSession is Map<String, dynamic>) {
          final parsed = ActivitySessionView.fromJson(rawSession);
          activeActivityNotifier.value = parsed.isEnded ? null : parsed;
          if (parsed.isEnded) {
            cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
            cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
            cinemaProposalsLoadedNotifier.value = true;
            pendingCinemaAudioNotifier.value = null;
          } else if (parsed.slug == 'cinema') {
            cinemaProposalsLoadedNotifier.value = false;
            unawaited(refreshCinemaBridgeStatus());
            unawaited(refreshCinemaCharacters());
          }
        } else {
          activeActivityNotifier.value = null;
          cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
          cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
          cinemaProposalsLoadedNotifier.value = true;
          pendingCinemaAudioNotifier.value = null;
        }
        return;
      case 'cinema.proposals.updated':
        final rawProposals = frame.data['proposals'];
        if (rawProposals is List<dynamic>) {
          cinemaProposalsNotifier.value = rawProposals
              .whereType<Map<String, dynamic>>()
              .map(CinemaCharacterProposal.fromJson)
              .where((p) => p.id.isNotEmpty)
              .toList(growable: false);
          cinemaProposalsLoadedNotifier.value = true;
        }
        return;
      case 'music.updated':
        final rawMusicState = frame.data['state'];
        if (rawMusicState is Map<String, dynamic>) {
          unawaited(
            musicController.handleSseState(
              MusicPlaybackStateView.fromJson(rawMusicState),
              queueOnly: frame.data['queueOnly'] == true,
            ),
          );
        }
        return;
      case 'music.resident_updated':
        final rawPlayback = frame.data['playback'];
        if (rawPlayback is Map<String, dynamic>) {
          musicController.handleSseResidentState(
            ResidentPlaybackStateView.fromJson(rawPlayback),
          );
        }
        return;
      case 'music.handover':
        final rawHandover = frame.data['handover'];
        if (rawHandover is Map<String, dynamic>) {
          final parsed = MusicHandoverView.fromJson(rawHandover);
          final action = frame.data['action'] as String?;
          final showBanner =
              action == 'created' &&
              parsed.isPending &&
              activeRoomSpaceNotifier.value != 'turntable';
          musicController.handleSseHandover(
            handover: parsed,
            showBanner: showBanner,
          );
        }
        unawaited(refreshSpaceUnseen());
        return;
      case 'hub.updated':
        hubRevisionNotifier.value = hubRevisionNotifier.value + 1;
        unawaited(refreshSpaceUnseen());
        final rawNoteEvent = frame.data['noteEvent'];
        if (rawNoteEvent is Map<String, dynamic>) {
          _maybeNotifyHubNoteInBackground(rawNoteEvent);
        }
        return;
      case 'desk.updated':
      case 'turn.desk_card':
        deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
        unawaited(refreshSpaceUnseen());
        return;
      case 'turn.music_handover':
        final rawCard = frame.data['card'];
        if (rawCard is Map<String, dynamic>) {
          final parsed = MusicHandoverView.fromJson(rawCard);
          final showBanner =
              parsed.isQueueNext && activeRoomSpaceNotifier.value != 'turntable';
          musicController.handleSseHandover(
            handover: parsed,
            showBanner: showBanner,
          );
        }
        unawaited(refreshSpaceUnseen());
        return;
      case 'turn.drawer_request':
        final rawCard = frame.data['card'];
        if (rawCard is Map<String, dynamic>) {
          final parsed = DrawerAccessRequestItem.fromJson(rawCard);
          if (parsed.id.isNotEmpty) {
            _updateDrawerRequestInTimeline(parsed);
          }
        }
        // drawer.request.updated 已紧随此前触发 revision 与徽标计数刷新，此处不再重复拉取
        return;
      case 'turn.schedule_card':
        unawaited(loadSettings(syncMemoryMcp: false));
        return;
      case 'turn.cinema_proposal':
        final rawCard = frame.data['card'];
        if (rawCard is Map<String, dynamic>) {
          final parsed = CinemaCharacterProposal.fromJson(rawCard);
          if (parsed.id.isNotEmpty) {
            final next = List<CinemaCharacterProposal>.from(
              cinemaProposalsNotifier.value,
            );
            final idx = next.indexWhere((p) => p.id == parsed.id);
            if (idx >= 0) {
              next[idx] = parsed;
            } else {
              next.add(parsed);
            }
            cinemaProposalsNotifier.value =
                List<CinemaCharacterProposal>.unmodifiable(next);
          }
        }
        return;
      case 'turn.watch_invite':
        // 卡片随 message.created 落库呈现；此处预留流式事件消费，避免触发未处理日志
        return;
      case 'drawer.updated':
        drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
        return;
      case 'drawer.request.updated':
        final rawRequest = frame.data['request'];
        if (rawRequest is Map<String, dynamic>) {
          final parsed = DrawerAccessRequestItem.fromJson(rawRequest);
          if (parsed.id.isNotEmpty) {
            _updateDrawerRequestInTimeline(parsed);
          }
        }
        drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
        unawaited(refreshDrawerRequestCount());
        return;
      case 'webcam_window.updated':
        // 先置未读再递增 revision，确保前台可见的 WindowPage 在监听回调里能同步销掉红点
        final rawWindow = frame.data['window'];
        if (rawWindow is Map && rawWindow['openedBy'] == 'resident') {
          webcamWindowUnseenNotifier.value = true;
        }
        webcamWindowRevisionNotifier.value =
            webcamWindowRevisionNotifier.value + 1;
        return;
      case 'sync.reset':
        final latestSeq = frame.data['latestStreamSeq'];
        if (latestSeq != null) {
          _lastStreamSeq = '$latestSeq';
        } else {
          _lastStreamSeq = null;
        }
        unawaited(refreshSnapshot());
        unawaited(musicController.refreshHandovers());
        unawaited(musicController.refreshResidentState());
        return;
    }
  }

  void _replaceGroupAndUpsertTimelineItem(TimelineItem item) {
    if (item.id.isEmpty) return;
    if (item.groupId != null) {
      final list = List<TimelineItem>.from(timelineNotifier.value);
      list.removeWhere(
        (e) => e.groupId == item.groupId && e.role == item.role && e.id != item.id,
      );
      timelineNotifier.value = List<TimelineItem>.unmodifiable(list);
    }
    _upsertTimelineItem(item);
  }

  void _recordTurnMotionFromItem(TimelineItem item) {
    final tid = item.turnId;
    if (!item.isAssistant || tid == null || tid.isEmpty) return;
    if (_consumedMotionTurnIds.contains(tid) || _liveTurnMotions.containsKey(tid)) {
      return;
    }
    for (var i = item.expressions.length - 1; i >= 0; i--) {
      final motion = item.expressions[i].motion;
      if (motion != null && motion.isNotEmpty) {
        _liveTurnMotions[tid] = motion;
        return;
      }
    }
  }

  void _upsertTimelineItem(TimelineItem item) {
    if (item.id.isEmpty) return;
    if (item.seq > _highestSeqSeen) {
      _highestSeqSeen = item.seq;
    }
    final list = List<TimelineItem>.from(timelineNotifier.value);
    final idx = list.indexWhere((e) => e.id == item.id);
    if (idx >= 0) {
      final seqChanged = list[idx].seq != item.seq;
      list[idx] = item;
      if (seqChanged) {
        list.sort((a, b) => a.seq.compareTo(b.seq));
      }
    } else {
      list.add(item);
      list.sort((a, b) => a.seq.compareTo(b.seq));
    }
    timelineNotifier.value = List<TimelineItem>.unmodifiable(list);
  }

  void _markShareOpenedLocal(String shareId, int openedAt) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.shares.isEmpty) return item;
      final hasTarget = item.shares.any((s) => s.id == shareId && s.openedAt == null);
      if (!hasTarget) return item;
      changed = true;
      return item.copyWith(
        shares: item.shares
            .map((s) => s.id == shareId ? s.copyWith(openedAt: openedAt) : s)
            .toList(growable: false),
      );
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _updateDrawerRequestInTimeline(DrawerAccessRequestItem updated) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.drawerRequests.isEmpty) return item;
      final hasTarget = item.drawerRequests.any((r) => r.id == updated.id);
      if (!hasTarget) return item;
      changed = true;
      return item.copyWith(
        drawerRequests: item.drawerRequests
            .map((r) => r.id == updated.id ? updated : r)
            .toList(growable: false),
      );
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _markDoorNoteOpenedLocal(String messageId, int openedAt) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.openedAt == openedAt) return item;
      changed = true;
      return item.copyWith(openedAt: openedAt);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _restoreDoorNoteOpenedLocal(String messageId, int? previousOpenedAt) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.openedAt == previousOpenedAt) return item;
      changed = true;
      return previousOpenedAt == null
          ? item.copyWith(clearOpenedAt: true)
          : item.copyWith(openedAt: previousOpenedAt);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _markDoorNotesReadLocal(String upToId) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (!item.isUser || !item.isDoorNote || item.readByResident) return item;
      if (item.id.compareTo(upToId) > 0) return item;
      changed = true;
      return item.copyWith(readByResident: true);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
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
    _reconnectTimer?.cancel();
    _reconnectTimer = Timer(delay, () {
      unawaited(connectAndSync());
    });
  }

  void _maybeNotifyHubNoteInBackground(Map<String, dynamic> data) {
    if (userStatusNotifier.value.undisturbed) return;
    final noteId = (data['noteId'] as String? ?? '').trim();
    if (noteId.isEmpty) return;
    final itemTitle = (data['itemTitle'] as String? ?? '').trim();
    final itemKind = (data['itemKind'] as String? ?? '').trim();
    final kindLabel = switch (itemKind) {
      'book' => '书房批注',
      'screen' => '影院批注',
      'music' => '唱片批注',
      _ => '架上批注',
    };
    final anchorLabel = (data['anchorLabel'] as String? ?? '').trim();
    final isReplyToUser = data['isReplyToUser'] == true;
    final lockedForUser = data['lockedForUser'] == true;
    final rawExcerpt = (data['bodyExcerpt'] as String? ?? '')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    final residentName = identityNotifier.value.displayResidentName;
    final title = itemTitle.isNotEmpty
        ? '$residentName · 《$itemTitle》'
        : '$residentName · $kindLabel';
    final String body;
    if (lockedForUser) {
      final loc = anchorLabel.isNotEmpty ? anchorLabel : '后面进度';
      body = isReplyToUser
          ? '回复了你在$loc的批注（防剧透已折叠）'
          : '在$loc留了一条防剧透批注';
    } else {
      final prefix = isReplyToUser
          ? (anchorLabel.isNotEmpty ? '回复了你在$anchorLabel的批注：' : '回复了你的批注：')
          : (anchorLabel.isNotEmpty ? '在$anchorLabel留了批注：' : '留了一条新批注：');
      final excerptRunes = rawExcerpt.runes;
      final excerpt = rawExcerpt.isNotEmpty
          ? (excerptRunes.length > 72
              ? '${String.fromCharCodes(excerptRunes.take(72))}…'
              : rawExcerpt)
          : '（点击查看）';
      body = '$prefix$excerpt';
    }
    _dispatchBackgroundLocalNotification(
      id: 'hub_note_$noteId',
      title: title,
      body: body,
    );
  }

  void _maybeNotifyMessageInBackground(TimelineItem item) {
    if (!item.isAssistant ||
        item.isDoorNote ||
        item.isSilence ||
        item.isMemoryTask ||
        item.isShareOpened ||
        item.isHubNoteOpened ||
        item.isHubNoteAdded ||
        item.retracted) {
      return;
    }
    if (userStatusNotifier.value.undisturbed && !item.urgent) return;
    final raw = item.content.replaceAll(RegExp(r'\s+'), ' ').trim();
    final hasInlineImage = item.blocks.any((b) => b.isImage);
    final body = raw.isNotEmpty
        ? (raw.length > 80 ? '${raw.substring(0, 80)}…' : raw)
        : (item.voiceClip != null
            ? '[发来一条语音]'
            : (item.sticker != null
                ? '[贴纸：${item.sticker!.label}]'
                : (hasInlineImage || item.attachments.isNotEmpty
                    ? '[发来一张图片]'
                    : '发来一条新消息')));
    _dispatchBackgroundLocalNotification(
      id: 'msg_${item.id}',
      title: item.urgent
          ? '${identityNotifier.value.displayResidentName} · 紧急消息'
          : identityNotifier.value.displayResidentName,
      body: body,
    );
  }

  void _maybeNotifyDoorInBackground(DoorState nextState, String? note) {
    if (userStatusNotifier.value.undisturbed) return;
    final trimmed = note?.trim() ?? '';
    final body = switch (nextState) {
      DoorState.open => trimmed.isNotEmpty ? '门打开了：$trimmed' : '门打开了',
      DoorState.closed => trimmed.isNotEmpty ? '门关上了：$trimmed' : '门关上了',
      DoorState.quiet => trimmed.isNotEmpty ? '安静一会儿：$trimmed' : '安静一会儿',
      DoorState.coolingOff => '暂时静一静',
      DoorState.departed => '已经离开',
    };
    _dispatchBackgroundLocalNotification(
      id: 'door_${nextState.name}_${DateTime.now().millisecondsSinceEpoch ~/ 5000}',
      title: identityNotifier.value.displayResidentName,
      body: body,
    );
  }

  void _maybeNotifyApprovalInBackground(PendingToolApproval approval) {
    _dispatchBackgroundLocalNotification(
      id: 'apr_${approval.approvalId}',
      title: '需要确认 · ${approval.toolName}',
      body: approval.summary.isNotEmpty
          ? approval.summary
          : '有外部工具调用正在等待你的确认',
    );
  }

  void _maybeNotifyAskUserInBackground(PendingAskUser ask) {
    final fallbackBody = ask.description?.trim().isNotEmpty == true
        ? ask.description!.trim()
        : (ask.title.isNotEmpty ? ask.title : '正在等待你的确认或输入');
    _dispatchBackgroundLocalNotification(
      id: 'ask_${ask.askId}',
      title: ask.isSensitive
          ? '需要安全盲填'
          : (ask.title.isNotEmpty ? ask.title : '需要你的回复'),
      body: fallbackBody,
    );
  }

  void _dispatchBackgroundLocalNotification({
    required String id,
    required String title,
    required String body,
  }) {
    if (isAppForegroundNotifier.value) return;
    if (!(settingsNotifier.value?.desktopNotifyEnabled ?? true)) return;
    final sender = _localNotifier ??
        (LocalNotificationService.isSupported ? LocalNotificationService.show : null);
    if (sender == null) return;
    if (!_notifiedEventIds.add(id)) return;
    if (_notifiedEventIds.length > 200) {
      _notifiedEventIds.remove(_notifiedEventIds.first);
    }
    unawaited(sender(id: id, title: title, body: body));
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
  }
}
