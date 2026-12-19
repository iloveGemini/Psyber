import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../models/models.dart';
import '../network/api_client.dart';

/// 本地桌面外部音乐采样状态（来自系统分布式通知，零权限弹窗）。
@immutable
class NativeMusicSample {
  const NativeMusicSample({
    required this.state,
    this.title,
    this.artist,
    this.source,
    this.updatedAtMs = 0,
  });

  /// playing | paused | stopped
  final String state;
  final String? title;
  final String? artist;
  final String? source;
  final int updatedAtMs;

  static NativeMusicSample? fromMap(Object? raw) {
    if (raw is! Map) return null;
    final state = (raw['state'] as String? ?? '').trim().toLowerCase();
    if (state != 'playing' && state != 'paused' && state != 'stopped') {
      return null;
    }
    final title = (raw['title'] as String?)?.trim();
    final artist = (raw['artist'] as String?)?.trim();
    final source = (raw['source'] as String?)?.trim();
    return NativeMusicSample(
      state: state,
      title: (title != null && title.isNotEmpty) ? title : null,
      artist: (artist != null && artist.isNotEmpty) ? artist : null,
      source: (source != null && source.isNotEmpty) ? source : null,
      updatedAtMs: (raw['updatedAtMs'] as num?)?.toInt() ?? 0,
    );
  }
}

/// 桌面端单次原生采样快照（绝不含窗口标题、网址或按键内容）。
@immutable
class NativeDesktopPerceptionSample {
  const NativeDesktopPerceptionSample({
    required this.idleSec,
    required this.locked,
    this.appName,
    this.inCall = false,
    this.music,
    this.timezone,
  });

  final int idleSec;
  final bool locked;
  final String? appName;
  final bool inCall;
  final NativeMusicSample? music;
  final String? timezone;

  static NativeDesktopPerceptionSample? fromMap(Object? raw) {
    if (raw is! Map) return null;
    final idleSec = ((raw['idleSec'] as num?)?.toInt() ?? 0).clamp(0, 86400 * 30);
    final locked = raw['locked'] == true;
    final rawApp = (raw['appName'] as String?)?.trim();
    final inCall = raw['inCall'] == true;
    final tz = (raw['timezone'] as String?)?.trim();
    return NativeDesktopPerceptionSample(
      idleSec: idleSec,
      locked: locked,
      appName: (!locked && rawApp != null && rawApp.isNotEmpty) ? rawApp : null,
      inCall: inCall,
      music: NativeMusicSample.fromMap(raw['music']),
      timezone: (tz != null && tz.isNotEmpty) ? tz : null,
    );
  }
}

/// iOS 本地语义地理围栏条目（仅展示语义标签与半径，绝不向服务端或 UI 裸露经纬度）。
@immutable
class IosGeofenceItem {
  const IosGeofenceItem({
    required this.id,
    required this.value,
    required this.label,
    required this.radiusMeters,
  });

  final String id;
  final String value;
  final String label;
  final int radiusMeters;

  static IosGeofenceItem? fromMap(Object? raw) {
    if (raw is! Map) return null;
    final id = (raw['id'] as String? ?? '').trim();
    final value = (raw['value'] as String? ?? '').trim();
    final label = (raw['label'] as String? ?? value).trim();
    if (id.isEmpty || value.isEmpty) return null;
    return IosGeofenceItem(
      id: id,
      value: value,
      label: label.isEmpty ? value : label,
      radiusMeters: ((raw['radiusMeters'] as num?)?.toInt() ?? 150).clamp(80, 500),
    );
  }
}

/// iOS 本地地理围栏整体状态。
@immutable
class IosGeofenceState {
  const IosGeofenceState({
    this.authorization = 'notDetermined',
    this.monitoringSupported = false,
    this.geofences = const <IosGeofenceItem>[],
  });

  /// notDetermined | denied | whenInUse | always
  final String authorization;
  final bool monitoringSupported;
  final List<IosGeofenceItem> geofences;

  static IosGeofenceState fromMap(Map<dynamic, dynamic> raw) {
    final rawList = raw['geofences'];
    final items = rawList is List
        ? rawList
            .map(IosGeofenceItem.fromMap)
            .whereType<IosGeofenceItem>()
            .toList(growable: false)
        : const <IosGeofenceItem>[];
    return IosGeofenceState(
      authorization: (raw['authorization'] as String? ?? 'notDetermined').trim(),
      monitoringSupported: raw['monitoringSupported'] == true,
      geofences: items,
    );
  }
}

@immutable
class IosGeofenceActionResult {
  const IosGeofenceActionResult({
    required this.ok,
    this.error,
    this.state,
  });

  final bool ok;
  final String? error;
  final IosGeofenceState? state;
}

/// 原生感知桥接抽象（便于测试注入假采样器，非支持平台静默返回 null）。
abstract class PerceptionPlatformBridge {
  bool get supportsDesktopSampling;
  bool get supportsIosGeofence;
  String get platformLabel;
  Future<NativeDesktopPerceptionSample?> sampleDesktop();
  Future<String?> getTimeZone();
  Future<void> syncIosNativeConfig({
    required String? baseUrl,
    List<String> backupUrls = const <String>[],
    required String? token,
    required bool placeEnabled,
    required bool ambientEnabled,
  });
  Future<IosGeofenceState?> getIosGeofenceState();
  Future<IosGeofenceActionResult> markCurrentPlaceAsGeofence({
    required String value,
    required String label,
    int radiusMeters = 150,
  });
  Future<IosGeofenceState?> removeIosGeofence(String id);
  Future<IosGeofenceState?> clearIosGeofences();
}

/// 默认基于 MethodChannel('psyber/perception') 的原生实现。
class MethodChannelPerceptionBridge implements PerceptionPlatformBridge {
  MethodChannelPerceptionBridge({MethodChannel? channel})
      : _channel = channel ?? const MethodChannel('psyber/perception');

  final MethodChannel _channel;

  bool get _isFlutterTest => !kIsWeb && Platform.environment.containsKey('FLUTTER_TEST');

  @override
  bool get supportsDesktopSampling => !kIsWeb && Platform.isMacOS && !_isFlutterTest;

  @override
  bool get supportsIosGeofence => !kIsWeb && Platform.isIOS && !_isFlutterTest;

  @override
  String get platformLabel {
    if (kIsWeb) return 'web';
    if (Platform.isMacOS) return 'macos';
    if (Platform.isIOS) return 'ios';
    if (Platform.isWindows) return 'windows';
    if (Platform.isAndroid) return 'android';
    return 'other';
  }

  @override
  Future<NativeDesktopPerceptionSample?> sampleDesktop() async {
    if (!supportsDesktopSampling) return null;
    try {
      final raw = await _channel.invokeMethod<dynamic>('sampleMacPerception');
      return NativeDesktopPerceptionSample.fromMap(raw);
    } catch (_) {
      return null;
    }
  }

  @override
  Future<String?> getTimeZone() async {
    // 仅从 iOS 实际地理位置反解所在时区，不再读取桌面或手机系统手动设置的时区
    if (!supportsIosGeofence) return null;
    try {
      final tz = await _channel.invokeMethod<String>('getTimeZone');
      final trimmed = tz?.trim() ?? '';
      return trimmed.isNotEmpty ? trimmed : null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> syncIosNativeConfig({
    required String? baseUrl,
    List<String> backupUrls = const <String>[],
    required String? token,
    required bool placeEnabled,
    required bool ambientEnabled,
  }) async {
    if (!supportsIosGeofence) return;
    try {
      await _channel.invokeMethod<dynamic>('syncConnectionConfig', <String, dynamic>{
        'baseUrl': baseUrl,
        'backupUrls': backupUrls,
        'token': token,
        'placeEnabled': placeEnabled,
        'ambientEnabled': ambientEnabled,
      });
    } catch (_) {
      // 静默容错
    }
  }

  @override
  Future<IosGeofenceState?> getIosGeofenceState() async {
    if (!supportsIosGeofence) return null;
    try {
      final raw = await _channel.invokeMethod<dynamic>('getGeofenceState');
      if (raw is Map) return IosGeofenceState.fromMap(raw);
      return null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<IosGeofenceActionResult> markCurrentPlaceAsGeofence({
    required String value,
    required String label,
    int radiusMeters = 150,
  }) async {
    if (!supportsIosGeofence) {
      return const IosGeofenceActionResult(ok: false, error: '当前设备不支持 iOS 本地地理围栏');
    }
    try {
      final raw = await _channel.invokeMethod<dynamic>('markCurrentPlaceAsGeofence', <String, dynamic>{
        'value': value,
        'label': label,
        'radiusMeters': radiusMeters,
      });
      if (raw is Map) {
        final stateRaw = raw['state'];
        return IosGeofenceActionResult(
          ok: raw['ok'] == true,
          error: raw['error'] as String?,
          state: stateRaw is Map ? IosGeofenceState.fromMap(stateRaw) : null,
        );
      }
      return const IosGeofenceActionResult(ok: false, error: '标记失败，请重试');
    } catch (e) {
      return IosGeofenceActionResult(ok: false, error: '标记失败：$e');
    }
  }

  @override
  Future<IosGeofenceState?> removeIosGeofence(String id) async {
    if (!supportsIosGeofence) return null;
    try {
      final raw = await _channel.invokeMethod<dynamic>('removeGeofence', <String, dynamic>{
        'id': id,
      });
      if (raw is Map) return IosGeofenceState.fromMap(raw);
      return null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<IosGeofenceState?> clearIosGeofences() async {
    if (!supportsIosGeofence) return null;
    try {
      final raw = await _channel.invokeMethod<dynamic>('clearGeofences');
      if (raw is Map) return IosGeofenceState.fromMap(raw);
      return null;
    } catch (_) {
      return null;
    }
  }
}

final List<(String, RegExp)> _kDesktopCategoryPatterns = <(String, RegExp)>[
  (
    'coding',
    RegExp(
      r'\b(?:visual studio code|code|cursor|xcode|xcodes|terminal|iterm2?|warp|ghostty|zed|intellij|webstorm|pycharm|goland|clion|rider|phpstorm|rubymine|fleet|android studio|antigravity|windsurf|trae|kiro|claude|codex|gemini|chatgpt|cc\s*switch|cherry\s*studio|ollama|lm\s*studio|opencode|cline|aider|alacritty|kitty|wezterm|sublime|neovide|neovim|vim|tmux|datagrip|tableplus|dbeaver|sequel ace|mongodb compass|redis insight|postman|insomnia|proxyman|charles|wireshark|docker|orbstack|colima|fork|sourcetree|tower|github desktop|gitkraken|simulator|unity|unreal|godot|blender|dash|devtoys)\b|终端',
      caseSensitive: false,
    ),
  ),
  (
    'meeting',
    RegExp(
      r'\b(?:zoom|tencent\s*meeting|facetime|webex|microsoft teams|google meet|voov|skype|whereby|loom|around|gather)\b|腾讯会议|飞书会议|钉钉会议',
      caseSensitive: false,
    ),
  ),
  (
    'chat',
    RegExp(
      r'\b(?:wechat|wecom|telegram|slack|discord|messages|imessage|qq|dingtalk|lark|feishu|signal|whatsapp|messenger|line|kakaotalk|viber|element|zulip|mattermost|psyber(?:_app)?|mail|spark|airmail|mimestream|thunderbird|outlook|foxmail|twitter|threads|mastodon|bluesky|xiaohongshu|weibo|douban)\b|微信|企业微信|信息|钉钉|飞书|邮件|小红书|微博|豆瓣',
      caseSensitive: false,
    ),
  ),
  (
    'browser',
    RegExp(
      r'\b(?:safari|chrome|chromium|arc|firefox|brave|edge|opera|vivaldi|orion|dia|zen browser|tor browser|duckduckgo|comet|sigmaos|sidekick|floorp|librewolf|waterfox)\b|浏览器|夸克',
      caseSensitive: false,
    ),
  ),
  (
    'media',
    RegExp(
      r'\b(?:music|spotify|netease|qqmusic|iina|vlc|mpv|quicktime|potplayer|infuse|plex|jellyfin|elmedia|movist|tv|podcasts|bilibili|youtube|photos|preview|audacity|garageband|logic pro|ableton|final cut|davinci resolve|premiere|after effects|capcut|steam|epic games|minecraft|twitch|douyin|tiktok)\b|音乐|网易云|qq音乐|汽水音乐|酷狗|酷我|播客|小宇宙|喜马拉雅|照片|预览|剪映|抖音|原神|哔哩哔哩|腾讯视频|爱奇艺|优酷|芒果tv',
      caseSensitive: false,
    ),
  ),
  (
    'writing',
    RegExp(
      r'\b(?:obsidian|notion|bear|typora|pages|word|notes|ulysses|craft|logseq|roam|linear|figma|sketch|canva|photoshop|illustrator|indesign|lightroom|affinity|pixelmator|miro|whimsical|freeform|keynote|numbers|excel|powerpoint|wps|libreoffice|calibre|kindle|books|ibooks|readwise|reeder|netnewswire|zotero|mendeley|marginnote|goodnotes|notability|xmind|mindnode|heptabase|flomo|cubox|anytype|capacities|remnote|anki|ia writer|scrivener|byword|mweb|yuque|wolai|flowus|reminders|calendar|things|omnifocus|todoist|ticktick|fantastical|pdf expert|adobe acrobat|skim)\b|备忘录|无边记|图书|语雀|提醒事项|日历|滴答清单',
      caseSensitive: false,
    ),
  ),
];

const Set<String> _kValidDesktopCategories = <String>{
  'coding',
  'writing',
  'browser',
  'chat',
  'meeting',
  'media',
  'other',
};

const Set<String> _kSystemIgnoredDesktopApps = <String>{
  'loginwindow',
  'screensaverengine',
  'usernotificationcenter',
  'windowserver',
  'dock',
  'controlcenter',
  'notificationcenter',
  'spotlight',
  'coreservicesuiagent',
  'securityagent',
  'universalcontrol',
  'airplayuiagent',
  'finder',
  '访达',
  'system settings',
  '系统设置',
  'system preferences',
  '系统偏好设置',
  'activity monitor',
  '活动监视器',
  'osascript',
  'explorer',
  'searchhost',
  'shellexperiencehost',
  'lockapp',
};

String? lookupCustomDesktopCategory(
  String? appName,
  Map<String, String>? customCategories,
) {
  if (customCategories == null || customCategories.isEmpty) return null;
  final target = appName?.trim().toLowerCase() ?? '';
  if (target.isEmpty) return null;
  for (final entry in customCategories.entries) {
    if (entry.key.trim().toLowerCase() == target) {
      final value = entry.value.trim().toLowerCase();
      if (_kValidDesktopCategories.contains(value)) return value;
    }
  }
  return null;
}

/// 客户端本地 7 粗分类映射（优先命中用户自定义映射，再匹配内置规则，与服务端 desk_mac.ts 对齐）。
String classifyDesktopApp(
  String? appName, {
  Map<String, String>? customCategories,
}) {
  final trimmed = appName?.trim() ?? '';
  if (trimmed.isEmpty) return 'other';
  final custom = lookupCustomDesktopCategory(trimmed, customCategories);
  if (custom != null) return custom;
  for (final entry in _kDesktopCategoryPatterns) {
    if (entry.$2.hasMatch(trimmed)) return entry.$1;
  }
  return 'other';
}

bool _isPsyberSelfApp(String? appName) {
  final trimmed = appName?.trim() ?? '';
  if (trimmed.isEmpty) return false;
  return RegExp(r'\bpsyber(?:_app)?\b', caseSensitive: false).hasMatch(trimmed);
}

bool _isSystemIgnoredDesktopApp(String? appName) {
  final trimmed = appName?.trim() ?? '';
  if (trimmed.isEmpty) return true;
  if (_isPsyberSelfApp(trimmed)) return true;
  return _kSystemIgnoredDesktopApps.contains(trimmed.toLowerCase());
}

/// Spec 08 Slice 2：客户端伴生余光感知上报器。
/// - 严格遵守服务端 perception 总开关与各分域开关（未开不采不报）；
/// - 默认就地脱敏：将前台应用名在本地归类为 7 粗分类，除非用户显式允许附带具体 App 名；
/// - 外部音乐防抖：暂停状态满 2 分钟未恢复才报 stopped，绝不在切歌/短暂暂停时刷屏；
/// - 网络异常静默降级，绝不阻塞或干扰主聊天界面。
class ClientPerceptionReporter {
  ClientPerceptionReporter({
    required PsyberApiClient api,
    required PerceptionPlatformBridge bridge,
    required ConnectionProfile? Function() getProfile,
    required PerceptionSettings Function() getSettings,
    required bool Function() getSendAppName,
    required Future<String> Function() getClientId,
    bool Function()? getIsForeground,
    DateTime Function()? now,
    Duration musicStopDebounce = const Duration(minutes: 2),
    Duration musicPlayingKeepalive = const Duration(minutes: 60),
  })  : _api = api,
        _bridge = bridge,
        _getProfile = getProfile,
        _getSettings = getSettings,
        _getSendAppName = getSendAppName,
        _getClientId = getClientId,
        _getIsForeground = getIsForeground ?? _alwaysForeground,
        _now = now ?? DateTime.now,
        _musicStopDebounce = musicStopDebounce,
        _musicPlayingKeepalive = musicPlayingKeepalive;

  static bool _alwaysForeground() => true;

  final PsyberApiClient _api;
  final PerceptionPlatformBridge _bridge;
  final ConnectionProfile? Function() _getProfile;
  final PerceptionSettings Function() _getSettings;
  final bool Function() _getSendAppName;
  final Future<String> Function() _getClientId;
  final bool Function() _getIsForeground;
  final DateTime Function() _now;
  final Duration _musicStopDebounce;
  final Duration _musicPlayingKeepalive;

  Timer? _timer;
  int? _activeTimerIntervalSec;
  bool _sampling = false;
  bool _disposed = false;

  // 音乐两态防抖与保活续报状态
  String _lastReportedMusicState = 'stopped';
  String? _lastReportedMusicKey;
  DateTime? _lastReportedMusicAt;
  DateTime? _musicPausedSince;

  // 时区与在场感去重状态
  String? _lastReportedTimezone;
  String? _lastReportedPresence;
  // 按活动类型独立维护（避免看书/写东西/听歌并行时互相覆盖），上报按 writing > reading > listening 择优
  final Map<String, String?> _activeInAppActivities = <String, String?>{};
  String? _lastReportedInAppActivity;
  String? _lastReportedInAppActivityDetail;

  // 本机探测到但未命中任何内置/自定义分类的桌面应用（即使关闭「上传具体 App 名」也能在设置页供用户一键归类）
  final Map<String, UnclassifiedDeskAppView> _localUnclassified = <String, UnclassifiedDeskAppView>{};
  final ValueNotifier<List<UnclassifiedDeskAppView>> localUnclassifiedDeskAppsNotifier =
      ValueNotifier<List<UnclassifiedDeskAppView>>(const <UnclassifiedDeskAppView>[]);

  bool get supportsIosGeofence => _bridge.supportsIosGeofence;

  Future<IosGeofenceState?> loadIosGeofenceState() => _bridge.getIosGeofenceState();

  Future<IosGeofenceActionResult> markCurrentPlaceAsGeofence({
    required String value,
    required String label,
    int radiusMeters = 150,
  }) =>
      _bridge.markCurrentPlaceAsGeofence(
        value: value,
        label: label,
        radiusMeters: radiusMeters,
      );

  Future<IosGeofenceState?> removeIosGeofence(String id) => _bridge.removeIosGeofence(id);

  Future<IosGeofenceState?> clearIosGeofences() => _bridge.clearIosGeofences();

  /// 根据最新连接状态与服务端 perception 配置重新调度或停止本地采集定时器，
  /// 并在 iOS 上同步连接凭据给本地地理围栏与原生 AppIntent 快捷指令。
  void syncConfiguration({bool triggerImmediate = false}) {
    if (_disposed) return;
    final profile = _getProfile();
    final settings = _getSettings();
    refreshLocalUnclassifiedApps();

    if (_bridge.supportsIosGeofence) {
      unawaited(
        _bridge.syncIosNativeConfig(
          baseUrl: profile?.baseUrl,
          backupUrls: profile?.backupUrls ?? const <String>[],
          token: profile?.token,
          placeEnabled: profile != null && settings.enabled && settings.placeEnabled,
          ambientEnabled: profile != null && settings.enabled && settings.ambientEnabled,
        ),
      );
      if (triggerImmediate && profile != null && settings.enabled && settings.ambientEnabled) {
        unawaited(_syncTimezoneFromBridge(profile));
      }
    }

    if (profile == null || !settings.enabled) {
      stop(clearIosCredentials: profile == null);
      return;
    }

    // 单个感知域关闭时清掉该域去重缓存，防止重新开启后被旧值吞掉首次上报
    if (!settings.musicEnabled) {
      _lastReportedMusicState = 'stopped';
      _lastReportedMusicKey = null;
      _lastReportedMusicAt = null;
      _musicPausedSince = null;
    }
    if (!settings.ambientEnabled) {
      _lastReportedTimezone = null;
    }
    if (!settings.presenceEnabled) {
      _lastReportedPresence = null;
    } else if (_lastReportedPresence == null && _getIsForeground()) {
      // 启动连上或刚打开在场感开关时立即补报一次 active，无需等待切后台再回前台
      unawaited(onForegroundChanged(true));
    }

    final needsDesktopLoop = _bridge.supportsDesktopSampling &&
        (settings.deskEnabled || settings.musicEnabled);

    if (!needsDesktopLoop) {
      _timer?.cancel();
      _timer = null;
      _activeTimerIntervalSec = null;
      return;
    }

    final intervalSec = settings.deskEnabled
        ? settings.deskPollIntervalSec.clamp(15, 600)
        : 60;
    if (_timer == null || _activeTimerIntervalSec != intervalSec) {
      _timer?.cancel();
      _activeTimerIntervalSec = intervalSec;
      _timer = Timer.periodic(Duration(seconds: intervalSec), (_) {
        unawaited(pollOnce());
      });
      if (triggerImmediate) {
        unawaited(pollOnce());
      }
    } else if (triggerImmediate) {
      unawaited(pollOnce());
    }
  }

  /// 停止采集定时器并清空全部去重缓存（登出时同时清空 iOS 原生凭据）。
  void stop({bool clearIosCredentials = false}) {
    _timer?.cancel();
    _timer = null;
    _activeTimerIntervalSec = null;
    _lastReportedMusicState = 'stopped';
    _lastReportedMusicKey = null;
    _lastReportedMusicAt = null;
    _musicPausedSince = null;
    _lastReportedTimezone = null;
    _lastReportedPresence = null;
    _activeInAppActivities.clear();
    _lastReportedInAppActivity = null;
    _lastReportedInAppActivityDetail = null;
    if (clearIosCredentials && _bridge.supportsIosGeofence) {
      unawaited(
        _bridge.syncIosNativeConfig(
          baseUrl: null,
          backupUrls: const <String>[],
          token: null,
          placeEnabled: false,
          ambientEnabled: false,
        ),
      );
    }
  }

  Future<void> _syncTimezoneFromBridge(ConnectionProfile profile) async {
    try {
      final tz = await _bridge.getTimeZone();
      if (tz != null && tz.isNotEmpty) {
        await _reportTimezoneIfChanged(profile, tz);
      }
    } catch (_) {
      // 静默容错
    }
  }

  void refreshLocalUnclassifiedApps() {
    if (_disposed) return;
    final customCategories = _getSettings().deskAppCategories;
    final filtered = _localUnclassified.values
        .where((item) =>
            item.count >= 2 &&
            !_isSystemIgnoredDesktopApp(item.appName) &&
            lookupCustomDesktopCategory(item.appName, customCategories) == null &&
            classifyDesktopApp(item.appName) == 'other')
        .toList()
      ..sort((a, b) => b.lastSeenAt.compareTo(a.lastSeenAt));
    final top = filtered.length > 20 ? filtered.sublist(0, 20) : filtered;
    localUnclassifiedDeskAppsNotifier.value = List<UnclassifiedDeskAppView>.unmodifiable(top);
  }

  void clearLocalUnclassifiedApps() {
    _localUnclassified.clear();
    if (!_disposed) {
      localUnclassifiedDeskAppsNotifier.value = const <UnclassifiedDeskAppView>[];
    }
  }

  void _recordLocalUnclassifiedApp(String rawAppName) {
    final cleaned = rawAppName.replaceAll(RegExp(r'[\r\n\t]+'), ' ').trim();
    if (cleaned.isEmpty || cleaned.length > 64) return;
    final key = cleaned.toLowerCase();
    final existing = _localUnclassified[key];
    final nowMs = _now().millisecondsSinceEpoch;
    _localUnclassified[key] = UnclassifiedDeskAppView(
      appName: cleaned,
      count: (existing?.count ?? 0) + 1,
      lastSeenAt: nowMs,
    );
    if (_localUnclassified.length > 40) {
      final entries = _localUnclassified.entries.toList()
        ..sort((a, b) => b.value.lastSeenAt.compareTo(a.value.lastSeenAt));
      _localUnclassified
        ..clear()
        ..addEntries(entries.take(40));
    }
    refreshLocalUnclassifiedApps();
  }

  void dispose() {
    _disposed = true;
    stop();
    localUnclassifiedDeskAppsNotifier.dispose();
  }

  /// 执行一次桌面感知采样与增量上报（可由测试直接驱动）。
  Future<void> pollOnce() async {
    if (_disposed || _sampling) return;
    final profile = _getProfile();
    final settings = _getSettings();
    if (profile == null || !settings.enabled || !_bridge.supportsDesktopSampling) return;

    _sampling = true;
    try {
      final sample = await _bridge.sampleDesktop();
      if (sample == null || _disposed) return;
      final clientId = await _getClientId();

      if (settings.deskEnabled) {
        try {
          await _reportDeskSample(profile, sample, clientId);
        } catch (_) {
          // 单域网络异常静默降级，不中断同轮其他感知域上报
        }
      }
      if (settings.musicEnabled && sample.music != null) {
        try {
          await _reportMusicSample(profile, settings, sample.music!);
        } catch (_) {
          // 静默降级
        }
      }
      // 桌面端不再上报系统时区设置（出差时用户很少手改系统时区，且易与手机时区来回打架）；
      // 跨时区感知统一由 iOS 本地定位反解实际所在时区。
    } catch (_) {
      // 采样异常时静默降级
    } finally {
      _sampling = false;
    }
  }

  static const List<String> _kInAppActivityPriority = <String>[
    'writing',
    'reading',
    'listening',
  ];

  (String?, String?) _resolvePrimaryInAppActivity() {
    for (final key in _kInAppActivityPriority) {
      if (_activeInAppActivities.containsKey(key)) {
        return (key, _activeInAppActivities[key]);
      }
    }
    return (null, null);
  }

  Future<void> _syncInAppActivityIfChanged() async {
    final (nextAct, nextDetail) = _resolvePrimaryInAppActivity();
    if (_lastReportedInAppActivity == nextAct && _lastReportedInAppActivityDetail == nextDetail) {
      return;
    }
    final profile = _getProfile();
    final settings = _getSettings();
    if (profile == null || !settings.enabled || !settings.presenceEnabled || !_getIsForeground()) {
      _lastReportedInAppActivity = nextAct;
      _lastReportedInAppActivityDetail = nextDetail;
      return;
    }
    try {
      final clientId = await _getClientId();
      await _api.reportPerception(profile, <String, dynamic>{
        'sensor': 'presence',
        'value': 'active',
        'platform': _bridge.platformLabel,
        'deviceId': clientId,
        'activity': nextAct,
        if (nextAct != null && nextDetail != null) 'activityDetail': nextDetail,
      });
      _lastReportedPresence = 'active';
      _lastReportedInAppActivity = nextAct;
      _lastReportedInAppActivityDetail = nextDetail;
    } catch (_) {
      // 静默容错，不推进去重快照以便下次重报
    }
  }

  /// 上报用户在 Psyber 端内正在进行的活动（reading / listening / writing），传入 null 清空全部。
  Future<void> setInAppActivity(String? activity, {String? detail}) async {
    if (_disposed) return;
    final rawAct = activity?.trim().toLowerCase();
    final normAct =
        (rawAct == 'reading' || rawAct == 'listening' || rawAct == 'writing')
            ? rawAct
            : null;
    if (normAct == null) {
      if (_activeInAppActivities.isEmpty && _lastReportedInAppActivity == null) return;
      _activeInAppActivities.clear();
      await _syncInAppActivityIfChanged();
      return;
    }
    final collapsedDetail = detail?.replaceAll(RegExp(r'\s+'), ' ').trim();
    final normDetail =
        (collapsedDetail != null && collapsedDetail.isNotEmpty)
            ? (collapsedDetail.length > 48
                ? collapsedDetail.substring(0, 48)
                : collapsedDetail)
            : null;
    if (_activeInAppActivities.containsKey(normAct) &&
        _activeInAppActivities[normAct] == normDetail) {
      return;
    }
    _activeInAppActivities[normAct] = normDetail;
    await _syncInAppActivityIfChanged();
  }

  /// 仅清除指定类型的端内活动，若仍有其他并行活动（如听白噪音）则自动回退上报剩余最高优先级活动。
  Future<void> clearInAppActivity(String activity) async {
    if (_disposed) return;
    final target = activity.trim().toLowerCase();
    if (!_activeInAppActivities.containsKey(target)) return;
    _activeInAppActivities.remove(target);
    await _syncInAppActivityIfChanged();
  }

  /// App 前后台切换时同步多端在场感（并顺手检查时区变化）。
  Future<void> onForegroundChanged(bool foreground) async {
    if (_disposed) return;
    final profile = _getProfile();
    final settings = _getSettings();
    if (profile == null || !settings.enabled) return;

    if (settings.presenceEnabled) {
      final nextState = foreground ? 'active' : 'background';
      if (_lastReportedPresence != nextState) {
        try {
          final clientId = await _getClientId();
          final (primaryAct, primaryDetail) = _resolvePrimaryInAppActivity();
          await _api.reportPerception(profile, <String, dynamic>{
            'sensor': 'presence',
            'value': nextState,
            'platform': _bridge.platformLabel,
            'deviceId': clientId,
            if (foreground && primaryAct != null) 'activity': primaryAct,
            if (foreground && primaryAct != null && primaryDetail != null)
              'activityDetail': primaryDetail,
          });
          _lastReportedPresence = nextState;
          if (foreground) {
            _lastReportedInAppActivity = primaryAct;
            _lastReportedInAppActivityDetail = primaryDetail;
          }
        } catch (_) {
          // 静默容错
        }
      }
    }

    if (foreground && settings.ambientEnabled && _bridge.supportsIosGeofence) {
      try {
        final tz = await _bridge.getTimeZone();
        if (tz != null && tz.isNotEmpty) {
          await _reportTimezoneIfChanged(profile, tz);
        }
      } catch (_) {
        // 静默容错
      }
    }
  }

  Future<void> _reportDeskSample(
    ConnectionProfile profile,
    NativeDesktopPerceptionSample sample,
    String clientId,
  ) async {
    final settings = _getSettings();
    final customCategories = settings.deskAppCategories;
    final idleThresholdSec = settings.deskIdleThresholdMin * 60;
    final category = sample.locked
        ? 'other'
        : classifyDesktopApp(sample.appName, customCategories: customCategories);
    if (!sample.locked &&
        sample.idleSec < idleThresholdSec &&
        sample.appName != null &&
        category == 'other' &&
        lookupCustomDesktopCategory(sample.appName, customCategories) == null &&
        !_isSystemIgnoredDesktopApp(sample.appName)) {
      _recordLocalUnclassifiedApp(sample.appName!);
    }
    final sendAppName = _getSendAppName();
    // 若用户未开启上传具体 App 名，则在本地完成 7 粗分类后丢弃 appName；
    // 仅当前台为 Psyber 自身时传 "Psyber"，便于服务端在活跃对话期抑制“正在使用电脑”自引用。
    final String? outgoingAppName;
    if (sample.locked) {
      outgoingAppName = null;
    } else if (sendAppName) {
      outgoingAppName = sample.appName;
    } else if (_isPsyberSelfApp(sample.appName)) {
      outgoingAppName = 'Psyber';
    } else {
      outgoingAppName = null;
    }

    final payload = <String, dynamic>{
      'sensor': 'desk',
      'idleSec': sample.idleSec,
      'locked': sample.locked,
      'category': category,
      'inCall': sample.inCall,
      'deviceId': clientId,
      'devicePlatform': _bridge.platformLabel,
      if (outgoingAppName != null) 'appName': outgoingAppName,
    };
    await _api.reportPerception(profile, payload);
  }

  Future<void> _reportMusicSample(
    ConnectionProfile profile,
    PerceptionSettings settings,
    NativeMusicSample music,
  ) async {
    final now = _now();
    if (music.state == 'playing') {
      _musicPausedSince = null;
      final includeInfo = settings.musicIncludeTrackInfo;
      final title = includeInfo ? music.title : null;
      final artist = includeInfo ? music.artist : null;
      final trackKey = '${title ?? ''}|${artist ?? ''}';
      final needsKeepalive = _lastReportedMusicAt == null ||
          now.difference(_lastReportedMusicAt!) >= _musicPlayingKeepalive;
      if (_lastReportedMusicState != 'playing' ||
          _lastReportedMusicKey != trackKey ||
          needsKeepalive) {
        await _api.reportPerception(profile, <String, dynamic>{
          'sensor': 'music',
          'value': 'playing',
          if (title != null) 'title': title,
          if (artist != null) 'artist': artist,
          'source': music.source != null
              ? 'client:${_bridge.platformLabel}:${music.source}'
              : 'client:${_bridge.platformLabel}',
        });
        _lastReportedMusicState = 'playing';
        _lastReportedMusicKey = trackKey;
        _lastReportedMusicAt = now;
      }
      return;
    }

    // paused 或 stopped：仅当此前上报过 playing 且连续非播放满防抖窗（默认 2 分钟）才报 stopped
    if (_lastReportedMusicState == 'playing') {
      if (music.state == 'stopped') {
        await _sendMusicStopped(profile, music.source);
        return;
      }
      _musicPausedSince ??= now;
      if (now.difference(_musicPausedSince!) >= _musicStopDebounce) {
        await _sendMusicStopped(profile, music.source);
      }
    }
  }

  Future<void> _sendMusicStopped(ConnectionProfile profile, String? source) async {
    await _api.reportPerception(profile, <String, dynamic>{
      'sensor': 'music',
      'value': 'stopped',
      'source': source != null
          ? 'client:${_bridge.platformLabel}:$source'
          : 'client:${_bridge.platformLabel}',
    });
    _lastReportedMusicState = 'stopped';
    _lastReportedMusicKey = null;
    _lastReportedMusicAt = null;
    _musicPausedSince = null;
  }

  Future<void> _reportTimezoneIfChanged(ConnectionProfile profile, String tz) async {
    if (_lastReportedTimezone == tz) return;
    await _api.reportPerception(profile, <String, dynamic>{
      'sensor': 'timezone',
      'value': tz,
      'source': _bridge.supportsIosGeofence ? 'ios_location' : 'client:${_bridge.platformLabel}',
    });
    _lastReportedTimezone = tz;
  }
}
