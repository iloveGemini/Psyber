import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../models/models.dart';
import '../network/api_client.dart';

/// 解析后的单行时间轴歌词。
@immutable
class LrcLine {
  const LrcLine({required this.timeSec, required this.text});

  final double timeSec;
  final String text;
}

final RegExp _lrcTagRegex = RegExp(r'\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]');
final RegExp _neteaseSignedUrlExpiryRegex = RegExp(
  r'music\.126\.net/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/',
  caseSensitive: false,
);

/// 检测网易云签名直链（路径首段为东八区 `YYYYMMDDHHmmss` 到期时间戳）是否已过期或临近过期。
bool isExpiredNeteaseStreamUrl(String? rawUrl, {DateTime? nowUtc}) {
  if (rawUrl == null || rawUrl.isEmpty) return false;
  final m = _neteaseSignedUrlExpiryRegex.firstMatch(rawUrl);
  if (m == null) return false;
  final year = int.tryParse(m.group(1) ?? '');
  final month = int.tryParse(m.group(2) ?? '');
  final day = int.tryParse(m.group(3) ?? '');
  final hour = int.tryParse(m.group(4) ?? '');
  final minute = int.tryParse(m.group(5) ?? '');
  final second = int.tryParse(m.group(6) ?? '');
  if (year == null ||
      month == null ||
      day == null ||
      hour == null ||
      minute == null ||
      second == null) {
    return false;
  }
  // 网易云签名时间戳以北京时间（UTC+8）编码，转为 UTC 后预留 60 秒安全余量
  final expiresAtUtc =
      DateTime.utc(year, month, day, hour, minute, second).subtract(
    const Duration(hours: 8, seconds: 60),
  );
  final currentUtc = (nowUtc ?? DateTime.now().toUtc()).toUtc();
  return !currentUtc.isBefore(expiresAtUtc);
}

/// 解析标准 `[mm:ss.xx]` / `[mm:ss.xxx]` LRC 歌词文本。
List<LrcLine> parseLrc(String? raw) {
  if (raw == null || raw.trim().isEmpty) return const <LrcLine>[];
  final lines = <LrcLine>[];
  for (final rawLine in raw.split(RegExp(r'\r?\n'))) {
    final matches = _lrcTagRegex.allMatches(rawLine).toList(growable: false);
    if (matches.isEmpty) continue;
    final text = rawLine.replaceAll(_lrcTagRegex, '').trim();
    if (text.isEmpty) continue;
    for (final m in matches) {
      final min = int.tryParse(m.group(1) ?? '') ?? 0;
      final sec = int.tryParse(m.group(2) ?? '') ?? 0;
      final fracStr = m.group(3);
      var frac = 0.0;
      if (fracStr != null && fracStr.isNotEmpty) {
        final denom = fracStr.length == 3
            ? 1000.0
            : fracStr.length == 2
                ? 100.0
                : 10.0;
        frac = (int.tryParse(fracStr) ?? 0) / denom;
      }
      lines.add(LrcLine(timeSec: min * 60.0 + sec + frac, text: text));
    }
  }
  lines.sort((a, b) => a.timeSec.compareTo(b.timeSec));
  return lines;
}

/// 根据当前播放秒数定位激活歌词下标；无匹配返回 -1。
int activeLrcIndex(List<LrcLine> lines, double positionSec) {
  if (lines.isEmpty) return -1;
  var active = -1;
  for (var i = 0; i < lines.length; i += 1) {
    if (lines[i].timeSec <= positionSec + 0.25) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

/// 原生音频通道桥接抽象（零第三方音频插件，macOS/iOS 均走 AVFoundation + MediaPlayer）。
abstract class MusicPlatformBridge {
  void setEventHandler(void Function(Map<String, dynamic> event)? handler);

  Future<void> playTrack({
    required String url,
    String? token,
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
    bool isPodcast = false,
    bool canLike = false,
    bool isLiked = false,
  });

  Future<void> startNoise(String track);
  Future<void> pause();
  Future<void> resume();
  Future<void> seek(double positionSec);
  Future<void> setPlaybackRate(double rate);
  Future<void> setVolume(double volume);
  Future<void> seekBy(double deltaSec);
  Future<void> stop();
  Future<void> updateMetadata({
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
    bool isPlaying = false,
  });
  Future<void> updateLikeState({
    required bool canLike,
    required bool isLiked,
  });
}

/// 基于 `psyber/music` MethodChannel 的默认实现。
class MethodChannelMusicBridge implements MusicPlatformBridge {
  MethodChannelMusicBridge([MethodChannel? channel])
      : _channel = channel ?? const MethodChannel('psyber/music');

  final MethodChannel _channel;
  void Function(Map<String, dynamic> event)? _handler;
  bool _listenerRegistered = false;

  void _ensureListener() {
    if (_listenerRegistered) return;
    _listenerRegistered = true;
    try {
      _channel.setMethodCallHandler((call) async {
        if (call.method == 'onMusicEvent' && call.arguments is Map) {
          final map = Map<String, dynamic>.from(call.arguments as Map);
          _handler?.call(map);
        }
      });
    } catch (_) {
      // 测试环境未挂载原生平台通道时静默降级
    }
  }

  @override
  void setEventHandler(void Function(Map<String, dynamic> event)? handler) {
    _handler = handler;
    if (handler != null) {
      _ensureListener();
    }
  }

  Future<void> _invoke(String method, [Map<String, Object?>? args]) async {
    try {
      await _channel.invokeMethod<void>(method, args);
    } on MissingPluginException {
      // 非 Darwin 桌面或无原生音频环境时安全降级
    } catch (_) {
      // 不让底层通道异常崩溃 UI
    }
  }

  @override
  Future<void> playTrack({
    required String url,
    String? token,
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
    bool isPodcast = false,
    bool canLike = false,
    bool isLiked = false,
  }) {
    return _invoke('playTrack', {
      'url': url,
      if (token != null && token.isNotEmpty) 'token': token,
      'title': title,
      'artist': artist,
      if (album != null) 'album': album,
      if (coverUrl != null && coverUrl.isNotEmpty) 'coverUrl': coverUrl,
      'positionSec': positionSec,
      'durationSec': durationSec,
      'isPodcast': isPodcast,
      'canLike': canLike,
      'isLiked': isLiked,
    });
  }

  @override
  Future<void> startNoise(String track) {
    return _invoke('startNoise', {'track': track});
  }

  @override
  Future<void> pause() => _invoke('pause');

  @override
  Future<void> resume() => _invoke('resume');

  @override
  Future<void> seek(double positionSec) =>
      _invoke('seek', {'positionSec': positionSec});

  @override
  Future<void> setPlaybackRate(double rate) =>
      _invoke('setPlaybackRate', {'rate': rate});

  @override
  Future<void> setVolume(double volume) =>
      _invoke('setVolume', {'volume': volume});

  @override
  Future<void> seekBy(double deltaSec) =>
      _invoke('seekBy', {'deltaSec': deltaSec});

  @override
  Future<void> stop() => _invoke('stop');

  @override
  Future<void> updateMetadata({
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
    bool isPlaying = false,
  }) {
    return _invoke('updateMetadata', {
      'title': title,
      'artist': artist,
      if (album != null) 'album': album,
      if (coverUrl != null && coverUrl.isNotEmpty) 'coverUrl': coverUrl,
      'positionSec': positionSec,
      'durationSec': durationSec,
      'isPlaying': isPlaying,
    });
  }

  @override
  Future<void> updateLikeState({
    required bool canLike,
    required bool isLiked,
  }) {
    return _invoke('updateLikeState', {
      'canLike': canLike,
      'isLiked': isLiked,
    });
  }
}

/// 加入「下一首播放」的实际结果，避免前端在无变化或失败时弹出误导提示。
enum MusicEnqueueNextResult { added, playedNow, alreadyCurrent, failed }

/// 音乐与环境声景控制器：管理原生播放态、LRC 时间轴同步、SSE 防回环及网易云扫码登录态。
class MusicController extends ChangeNotifier {
  MusicController({
    required PsyberApiClient api,
    required ConnectionProfile? Function() getProfile,
    MusicPlatformBridge? bridge,
  })  : _api = api,
        _getProfile = getProfile,
        _bridge = bridge ?? MethodChannelMusicBridge() {
    _bridge.setEventHandler(_handleNativeEvent);
  }

  final PsyberApiClient _api;
  final ConnectionProfile? Function() _getProfile;
  final MusicPlatformBridge _bridge;
  final Random _random = Random();

  MusicOverviewView _overview = const MusicOverviewView();
  bool _localPlaying = false;
  double _localPositionSec = 0;
  double _localDurationSec = 0;
  List<LrcLine> _lyrics = const <LrcLine>[];
  List<LrcLine> _translatedLyrics = const <LrcLine>[];
  bool _showTranslatedLyrics = true;
  String _lyricsTrackId = '';
  Set<String> _likedIds = <String>{};
  int _lastHandledAgentUpdatedAt = 0;
  int _lastPositionSyncMs = 0;
  int _lastPodcastProgressSyncMs = 0;
  double _playbackRate = 1.0;
  double _volume = 1.0;
  double _lastNonZeroVolume = 0.8;
  int _playGen = 0;
  bool _streamErrorRetryAttempted = false;
  String? _loadedTrackAudioId;
  String? _errorMessage;
  bool _busy = false;
  bool _disposed = false;
  /// 高频播放进度通知（0.5s/次），与结构性状态 [notifyListeners] 分离，
  /// 避免后台播放时每半秒重建整页唱片机、侧边栏与全局浮层。
  final ValueNotifier<int> progressTickNotifier = ValueNotifier<int>(0);
  // 无线流模式：'normal' | 'fm'（无限私人漫游）| 'intelligence'（心动无限流）
  String _streamMode = 'normal';
  bool _refillingStream = false;
  Future<int>? _refillFuture;
  String? _intelligencePlaylistId;
  final Set<String> _roamingSeenIds = <String>{};
  int _inFlightStatePushes = 0;
  int _lastConfirmedPushServerTs = 0;
  // Spec 13 Phase 2：Psyber 本地音乐状态与持久化递歌队列
  ResidentMusicOverviewView _residentOverview = const ResidentMusicOverviewView();
  int _residentRevision = 0;
  List<MusicHandoverView> _pendingHandovers = const <MusicHandoverView>[];
  MusicHandoverView? _bannerHandover;
  Timer? _bannerAutoHideTimer;
  VoidCallback? onHandoversChanged;

  MusicOverviewView get overview => _overview;
  ResidentMusicOverviewView get residentOverview => _residentOverview;
  ResidentPlaybackStateView get residentPlayback => _residentOverview.playback;
  int get residentRevision => _residentRevision;
  List<MusicHandoverView> get pendingHandovers => _pendingHandovers;
  MusicHandoverView? get bannerHandover => _bannerHandover;
  MusicPlaybackStateView get state => _overview.state;
  bool get enabled => _overview.enabled;
  String get neteaseQuality => _overview.neteaseQuality;
  bool get isPlaying => _localPlaying;
  double get positionSec => _localPositionSec;
  double get durationSec => _localDurationSec;
  double get playbackRate => _playbackRate;
  double get volume => _volume;
  bool get isMuted => _volume <= 0.001;
  bool get isCurrentPodcast => state.currentTrack?.isPodcast == true;
  List<LrcLine> get lyrics => _lyrics;
  List<LrcLine> get translatedLyrics => _translatedLyrics;
  bool get hasTranslatedLyrics => _translatedLyrics.isNotEmpty;
  bool get showTranslatedLyrics => _showTranslatedLyrics;
  Set<String> get likedIds => _likedIds;

  void toggleTranslatedLyrics() {
    _showTranslatedLyrics = !_showTranslatedLyrics;
    notifyListeners();
  }

  /// 按时间戳就近匹配某句原歌词的翻译行（允许 1.5s 误差，适配网易云双语时间轴微差）。
  String? translatedTextFor(double timeSec) {
    if (_translatedLyrics.isEmpty) return null;
    LrcLine? best;
    double bestDiff = 1.51;
    for (final line in _translatedLyrics) {
      final diff = (line.timeSec - timeSec).abs();
      if (diff < bestDiff) {
        bestDiff = diff;
        best = line;
      }
    }
    return best?.text;
  }

  bool isTrackLiked(String trackId) => _likedIds.contains(trackId);
  String? get errorMessage => _errorMessage;
  bool get busy => _busy;
  String get streamMode => _streamMode;
  bool get isFmMode => _streamMode == 'fm';
  bool get isIntelligenceMode => _streamMode == 'intelligence';
  bool get isRoaming => _streamMode == 'fm' || _streamMode == 'intelligence';
  bool get isRefillingStream => _refillingStream;

  int get activeLyricIndex => activeLrcIndex(_lyrics, _localPositionSec);

  String get currentLyricLine {
    final idx = activeLyricIndex;
    if (idx < 0 || idx >= _lyrics.length) return '';
    return _lyrics[idx].text;
  }

  bool get isCurrentLiked {
    final track = state.currentTrack;
    if (track == null) return false;
    return _likedIds.contains(track.id) || track.liked == true;
  }

  bool get hasCapsuleContent =>
      state.soundTrackMode != 'silent' &&
      (state.currentTrack != null ||
          (state.soundTrackMode == 'noise' && _localPlaying) ||
          _localPlaying);

  void clearError() {
    if (_errorMessage == null) return;
    _errorMessage = null;
    notifyListeners();
  }

  /// 供音乐抽屉展示搜歌、加载歌单等接口错误（复用顶部错误条）。
  void reportError(String message) {
    final trimmed = message.trim();
    if (trimmed.isEmpty || _disposed) return;
    _errorMessage = trimmed;
    notifyListeners();
  }

  /// 连接后拉取音乐总览状态；严格禁止在启动时自动发声，仅同步界面展示。
  Future<void> loadInitialState() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    if (_playGen > 0 || _localPlaying) {
      await refreshOverview(preservePlaybackState: true);
      return;
    }
    final genAtStart = _playGen;
    unawaited(refreshHandovers());
    unawaited(refreshResidentState());
    try {
      final fetched = await _api.getMusicState(profile);
      if (_disposed || _playGen != genAtStart || _localPlaying) return;
      _overview = MusicOverviewView(
        enabled: fetched.enabled,
        state: fetched.state.copyWith(isPlaying: false),
        sources: fetched.sources,
        neteaseAuth: fetched.neteaseAuth,
        neteaseQuality: fetched.neteaseQuality,
        localTrackCount: fetched.localTrackCount,
      );
      _syncLyricsAndTimingFromState(_overview.state);
      _localPlaying = false;
      _loadedTrackAudioId = null;
      if (fetched.state.emitter == 'agent' &&
          fetched.state.updatedAt > _lastHandledAgentUpdatedAt) {
        _lastHandledAgentUpdatedAt = fetched.state.updatedAt;
      }
      notifyListeners();
      if (fetched.neteaseAuth.isLoggedIn) {
        unawaited(_refreshLikes(profile));
      }
    } catch (_) {
      // 音乐模块失败不影响主对话，递歌与 TA 的状态仍独立拉取
    }
  }

  Future<void> refreshOverview({bool preservePlaybackState = false}) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    unawaited(refreshHandovers());
    unawaited(refreshResidentState());
    try {
      final fetched = await _api.getMusicState(profile);
      if (_disposed) return;
      final keepLocalState = preservePlaybackState ||
          _localPlaying ||
          _inFlightStatePushes > 0 ||
          _refillingStream;
      _overview = MusicOverviewView(
        enabled: fetched.enabled,
        state: keepLocalState
            ? _overview.state
            : fetched.state.copyWith(isPlaying: _localPlaying),
        sources: fetched.sources,
        neteaseAuth: fetched.neteaseAuth,
        neteaseQuality: fetched.neteaseQuality,
        localTrackCount: fetched.localTrackCount,
      );
      if (fetched.neteaseAuth.isLoggedIn) {
        unawaited(_refreshLikes(profile));
      }
      notifyListeners();
    } catch (_) {
      // 忽略瞬时错误，递歌与 TA 的状态仍独立拉取
    }
  }

  /// 拉取待处理的持久化递歌卡片（启动/重连/进入唱片机时调用）。
  Future<void> refreshHandovers() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    try {
      final page = await _api.getMusicHandovers(profile, status: 'pending', limit: 20);
      if (_disposed) return;
      _pendingHandovers = page.handovers;
      if (_bannerHandover != null &&
          !_bannerHandover!.isQueueNext &&
          !_pendingHandovers.any((h) => h.id == _bannerHandover!.id)) {
        _bannerHandover = null;
        _bannerAutoHideTimer?.cancel();
        _bannerAutoHideTimer = null;
      }
      notifyListeners();
    } catch (_) {
      // 递歌拉取失败不影响主播放
    }
  }

  /// 拉取 Psyber 本地音乐此刻在听与统计信息。
  Future<void> refreshResidentState() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    try {
      final fetched = await _api.getResidentMusicState(profile);
      if (_disposed) return;
      _residentOverview = fetched;
      notifyListeners();
    } catch (_) {
      // 忽略瞬时错误
    }
  }

  /// 处理 SSE `music.resident_updated`：即时刷新 TA 此刻在听并驱动「TA 的」页面更新。
  void handleSseResidentState(ResidentPlaybackStateView playback) {
    if (_disposed) return;
    _residentOverview = _residentOverview.copyWith(playback: playback);
    _residentRevision += 1;
    notifyListeners();
    unawaited(refreshResidentState());
  }

  /// 处理 SSE `music.handover` / `turn.music_handover`：
  /// 同步待收递歌队列，并按需在非唱片机页短暂弹出暖纸轻提示条（含「一起听」插播通知）。
  void handleSseHandover({
    required MusicHandoverView handover,
    bool showBanner = false,
  }) {
    if (_disposed || handover.id.isEmpty) return;
    final next = _pendingHandovers
        .where((h) => h.id != handover.id)
        .toList(growable: true);
    if (handover.isPending) {
      next.insert(0, handover);
      if (showBanner) {
        _bannerHandover = handover;
        _bannerAutoHideTimer?.cancel();
        _bannerAutoHideTimer = Timer(const Duration(seconds: 8), () {
          if (_disposed) return;
          if (_bannerHandover?.id == handover.id) {
            _bannerHandover = null;
            notifyListeners();
          }
        });
      }
    } else if (handover.isQueueNext && showBanner) {
      _bannerHandover = handover;
      _bannerAutoHideTimer?.cancel();
      _bannerAutoHideTimer = Timer(const Duration(seconds: 8), () {
        if (_disposed) return;
        if (_bannerHandover?.id == handover.id) {
          _bannerHandover = null;
          notifyListeners();
        }
      });
    } else if (_bannerHandover?.id == handover.id) {
      _bannerHandover = null;
      _bannerAutoHideTimer?.cancel();
      _bannerAutoHideTimer = null;
    }
    _pendingHandovers = List<MusicHandoverView>.unmodifiable(next);
    notifyListeners();
  }

  /// 仅收起非唱片机页顶部的短暂提示条，不改动服务端持久化递歌状态（唱片机顶部仍保留）。
  void dismissBannerOnly() {
    if (_bannerHandover == null) return;
    _bannerAutoHideTimer?.cancel();
    _bannerAutoHideTimer = null;
    _bannerHandover = null;
    notifyListeners();
  }

  Future<bool> acceptHandoverAndPlay(MusicHandoverView handover) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return false;
    final played = await playTrack(handover.toTrackView());
    if (!played || _disposed) return false;
    final removedIdx = _removePendingHandoverLocal(handover.id);
    final ok = await _actHandoverRemote(profile, handover.id, 'accept');
    if (!ok && !_disposed) {
      _restorePendingHandoverLocal(handover, removedIdx);
      return false;
    }
    return true;
  }

  Future<MusicEnqueueNextResult> acceptHandoverEnqueueNext(
    MusicHandoverView handover,
  ) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return MusicEnqueueNextResult.failed;
    final result = await enqueueNext(handover.toTrackView());
    if (result == MusicEnqueueNextResult.failed || _disposed) {
      return MusicEnqueueNextResult.failed;
    }
    final removedIdx = _removePendingHandoverLocal(handover.id);
    final ok = await _actHandoverRemote(profile, handover.id, 'accept');
    if (!ok && !_disposed) {
      _restorePendingHandoverLocal(handover, removedIdx);
    }
    return result;
  }

  Future<bool> dismissHandover(MusicHandoverView handover) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return false;
    final removedIdx = _removePendingHandoverLocal(handover.id);
    final ok = await _actHandoverRemote(profile, handover.id, 'dismiss');
    if (!ok && !_disposed) {
      _restorePendingHandoverLocal(handover, removedIdx);
      return false;
    }
    return true;
  }

  int _removePendingHandoverLocal(String id) {
    final idx = _pendingHandovers.indexWhere((h) => h.id == id);
    final next = _pendingHandovers.where((h) => h.id != id).toList(growable: false);
    final bannerHit = _bannerHandover?.id == id;
    if (bannerHit) {
      _bannerAutoHideTimer?.cancel();
      _bannerAutoHideTimer = null;
      _bannerHandover = null;
    }
    if (idx >= 0 || bannerHit) {
      _pendingHandovers = next;
      notifyListeners();
    }
    return idx;
  }

  void _restorePendingHandoverLocal(MusicHandoverView handover, int preferredIdx) {
    if (_pendingHandovers.any((h) => h.id == handover.id)) return;
    final next = List<MusicHandoverView>.from(_pendingHandovers);
    final insertAt = preferredIdx < 0
        ? 0
        : preferredIdx.clamp(0, next.length);
    next.insert(insertAt, handover);
    _pendingHandovers = List<MusicHandoverView>.unmodifiable(next);
    notifyListeners();
  }

  /// 返回 true 表示服务端已确认处理或已因 409/404（已被他端处理/过期）无需回滚。
  Future<bool> _actHandoverRemote(
    ConnectionProfile profile,
    String handoverId,
    String action,
  ) async {
    try {
      await _api.actOnMusicHandover(profile, handoverId, action: action);
      return true;
    } on ApiException catch (err) {
      if (err.statusCode == 409 || err.statusCode == 404) {
        unawaited(refreshHandovers());
        return true;
      }
      return false;
    } catch (_) {
      return false;
    } finally {
      if (!_disposed) {
        onHandoversChanged?.call();
      }
    }
  }

  Future<void> _refreshLikes(ConnectionProfile profile) async {
    try {
      final ids = await _api.getMusicLikes(profile);
      if (_disposed) return;
      _likedIds = ids.toSet();
      notifyListeners();
      _syncNativeLikeState();
    } catch (_) {
      // 忽略未登录或接口限流
    }
  }

  /// 处理来自 SSE `music.updated` 的服务端同步事件（防客户端回环）。
  /// [queueOnly] 为 true 时表示 Psyber 仅往共享接力队列插播了下一首，绝不触碰当前播放器与进度。
  Future<void> handleSseState(
    MusicPlaybackStateView nextState, {
    bool queueOnly = false,
  }) async {
    if (_disposed) return;
    final profile = _getProfile();
    if (nextState.emitter != 'agent') {
      final hasPendingLocalPush = _inFlightStatePushes > 0 || _refillingStream;
      final isOlderServerState =
          nextState.updatedAt > 0 && nextState.updatedAt < _lastConfirmedPushServerTs;
      final isSameMsStaleRoamingEcho = isRoaming &&
          nextState.updatedAt > 0 &&
          nextState.updatedAt == _lastConfirmedPushServerTs &&
          nextState.queue.length < state.queue.length;
      if (hasPendingLocalPush || isOlderServerState || isSameMsStaleRoamingEcho) {
        return;
      }
    }
    // Spec 13 Phase 4：Psyber 悄悄插播下一首（queue_next）仅同步队列，不打断缓冲、不唤醒副设备、不回拽进度
    if (queueOnly &&
        nextState.emitter == 'agent' &&
        nextState.soundTrackMode == 'music' &&
        state.currentTrack != null &&
        nextState.currentTrack?.id == state.currentTrack?.id) {
      if (nextState.updatedAt <= _lastHandledAgentUpdatedAt) return;
      _lastHandledAgentUpdatedAt = nextState.updatedAt;
      _patchLocalState(queue: nextState.queue);
      notifyListeners();
      return;
    }
    _overview = MusicOverviewView(
      enabled: _overview.enabled,
      state: nextState,
      sources: _overview.sources,
      neteaseAuth: _overview.neteaseAuth,
      neteaseQuality: _overview.neteaseQuality,
      localTrackCount: _overview.localTrackCount,
    );
    _syncLyricsAndTimingFromState(nextState);

    // 仅 Agent 主动切歌/启停且时间戳严格更新时驱动本端原生出声，避免本地操作回环
    if (nextState.emitter == 'agent' &&
        nextState.updatedAt > _lastHandledAgentUpdatedAt) {
      _lastHandledAgentUpdatedAt = nextState.updatedAt;
      if (!nextState.isPlaying || nextState.soundTrackMode == 'silent') {
        _playGen += 1;
        _localPlaying = false;
        notifyListeners();
        await _bridge.pause();
        return;
      }
      if (nextState.soundTrackMode == 'noise') {
        _playGen += 1;
        _loadedTrackAudioId = null;
        _localPlaying = true;
        notifyListeners();
        await _bridge.startNoise(nextState.activeNoiseTrack);
        return;
      }
      if (nextState.soundTrackMode == 'music' && nextState.currentTrack != null) {
        notifyListeners();
        if (profile != null) {
          await _startTrackPlayback(
            profile,
            nextState.currentTrack!,
            positionSec: nextState.positionSec,
          );
        }
        return;
      }
    } else if (_localPlaying) {
      // 另一台客户端切换曲目/模式或暂停时，若与本端正在播放的音频不再一致，停止本端避免图文与声音错位
      final trackChanged = nextState.soundTrackMode == 'music' &&
          nextState.currentTrack?.id != _loadedTrackAudioId;
      final modeOrStateStopped = !nextState.isPlaying ||
          nextState.soundTrackMode == 'silent' ||
          (nextState.soundTrackMode == 'noise' && _loadedTrackAudioId != null);
      if (trackChanged || modeOrStateStopped) {
        _playGen += 1;
        _localPlaying = false;
        _loadedTrackAudioId = null;
        notifyListeners();
        await _bridge.pause();
        return;
      }
    }
    notifyListeners();
  }

  /// 由当前端显式发起的远端播放（例如从「架子」点击播歌）：直接同步状态并驱动本端原生出声。
  Future<void> playFromServerState(MusicPlaybackStateView nextState) async {
    if (_disposed) return;
    final profile = _getProfile();
    _overview = MusicOverviewView(
      enabled: _overview.enabled,
      state: nextState,
      sources: _overview.sources,
      neteaseAuth: _overview.neteaseAuth,
      neteaseQuality: _overview.neteaseQuality,
      localTrackCount: _overview.localTrackCount,
    );
    _syncLyricsAndTimingFromState(nextState);
    notifyListeners();
    if (profile != null &&
        nextState.soundTrackMode == 'music' &&
        nextState.isPlaying &&
        nextState.currentTrack != null) {
      // 先认领目标曲目并暂停旧曲判定，防止同源 music.updated SSE 回流误判外部切歌而抢占 _playGen
      _loadedTrackAudioId = nextState.currentTrack!.id;
      _localPlaying = false;
      await _startTrackPlayback(
        profile,
        nextState.currentTrack!,
        positionSec: nextState.positionSec,
      );
    }
  }

  void updateNeteaseAuth(NeteaseAuthStatusView auth) {
    _overview = MusicOverviewView(
      enabled: _overview.enabled,
      state: _overview.state,
      sources: _overview.sources,
      neteaseAuth: auth,
      neteaseQuality: _overview.neteaseQuality,
      localTrackCount: _overview.localTrackCount,
    );
    notifyListeners();
    final profile = _getProfile();
    if (auth.isLoggedIn && profile != null) {
      unawaited(_refreshLikes(profile));
    }
  }

  /// 更新当前网易云音质档位；若正在播放网易云曲目则按新档位无缝重载音频流。
  Future<void> updateNeteaseQuality(String quality) async {
    final clean = quality.trim();
    if (clean.isEmpty || _disposed) return;
    final changed = clean != _overview.neteaseQuality;
    _overview = MusicOverviewView(
      enabled: _overview.enabled,
      state: _overview.state,
      sources: _overview.sources,
      neteaseAuth: _overview.neteaseAuth,
      neteaseQuality: clean,
      localTrackCount: _overview.localTrackCount,
    );
    notifyListeners();
    if (!changed) return;
    final profile = _getProfile();
    final cur = state.currentTrack;
    if (profile != null &&
        state.soundTrackMode == 'music' &&
        cur != null &&
        cur.source == 'netease') {
      final stripped = cur.copyWith(clearStreamUrl: true);
      _patchLocalState(currentTrack: stripped);
      if (_localPlaying) {
        final started = await _startTrackPlayback(
          profile,
          stripped,
          positionSec: _localPositionSec,
        );
        if (started == null || _disposed) return;
        await _pushStatePatch(profile, {
          'soundTrackMode': 'music',
          'isPlaying': started,
          'currentTrack': (_overview.state.currentTrack ?? stripped).toJson(),
        });
      } else {
        _loadedTrackAudioId = null;
        notifyListeners();
      }
    }
  }

  Future<void> togglePlay() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;

    if (state.soundTrackMode == 'noise') {
      _playGen += 1;
      final nextPlaying = !_localPlaying;
      _localPlaying = nextPlaying;
      _errorMessage = null;
      _patchLocalState(isPlaying: nextPlaying);
      notifyListeners();
      if (nextPlaying) {
        await _bridge.startNoise(state.activeNoiseTrack);
      } else {
        await _bridge.pause();
      }
      await _pushStatePatch(profile, {
        'soundTrackMode': 'noise',
        'activeNoiseTrack': state.activeNoiseTrack,
        'isPlaying': nextPlaying,
      });
      return;
    }

    final track = state.currentTrack;
    if (track == null) {
      // 无曲目时默认开启轻柔雨声白噪音，给用户即时反馈
      await startWhiteNoise(state.activeNoiseTrack);
      return;
    }

    if (_localPlaying) {
      _playGen += 1;
      _localPlaying = false;
      _patchLocalState(isPlaying: false);
      notifyListeners();
      _saveCurrentPodcastProgress();
      await _bridge.pause();
      await _pushStatePatch(profile, {
        'isPlaying': false,
        'positionSec': _localPositionSec,
      });
      return;
    }

    // 未曾真正加载音频流（例如刚启动 app 时仅加载了封面元数据）或换过曲目时重新 load
    if (_loadedTrackAudioId != track.id) {
      final started = await _startTrackPlayback(
        profile,
        track,
        positionSec: _localPositionSec,
      );
      if (started == null || _disposed) return;
      await _pushStatePatch(profile, {
        'soundTrackMode': 'music',
        'isPlaying': started,
        'currentTrack': (_overview.state.currentTrack ?? track).toJson(),
      });
    } else {
      _playGen += 1;
      _localPlaying = true;
      _patchLocalState(isPlaying: true);
      notifyListeners();
      await _bridge.resume();
      await _pushStatePatch(profile, {
        'soundTrackMode': 'music',
        'isPlaying': true,
        'positionSec': _localPositionSec,
      });
    }
  }

  Future<bool> playTrack(
    MusicTrackView track, {
    List<MusicTrackView>? queue,
    bool preserveStreamMode = false,
    bool triggerRefill = true,
    double? startPositionSec,
  }) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return false;
    final prevTrack = state.currentTrack;
    if (prevTrack != null && prevTrack.isPodcast && prevTrack.id != track.id) {
      _saveCurrentPodcastProgress(
        overrideTrack: prevTrack,
        overridePos: _localPositionSec,
        overrideDur: _localDurationSec,
      );
    }
    if (!track.isPodcast && _playbackRate != 1.0) {
      _playbackRate = 1.0;
      unawaited(_bridge.setPlaybackRate(1.0));
    }
    if (!preserveStreamMode && _streamMode != 'normal') {
      _streamMode = 'normal';
      _intelligencePlaylistId = null;
    }
    _busy = true;
    _errorMessage = null;
    final nextQueue = queue ??
        (state.queue.any((t) => t.id == track.id)
            ? state.queue
            : <MusicTrackView>[track, ...state.queue.take(49)]);
    double initialPos = startPositionSec ?? 0;
    _patchLocalState(
      soundTrackMode: 'music',
      isPlaying: true,
      currentTrack: track,
      queue: nextQueue,
      positionSec: initialPos,
      durationSec: track.durationSec,
    );
    _syncLyricsAndTimingFromState(_overview.state);
    notifyListeners();

    final preGen = _playGen;
    if (track.isPodcast && startPositionSec == null) {
      try {
        final saved = await _api.getPodcastProgress(profile, track.id);
        if (_disposed || _playGen != preGen) return false;
        if (saved != null && !saved.completed && saved.positionSec > 5) {
          final dur = saved.durationSec > 0 ? saved.durationSec : track.durationSec;
          if (dur <= 0 || dur - saved.positionSec > 15) {
            initialPos = saved.positionSec;
          }
        }
      } catch (_) {
        // 断点进度读取失败不阻塞起播
      }
    }
    if (_disposed || _playGen != preGen) return false;

    final genBefore = _playGen + 1;
    try {
      final started = await _startTrackPlayback(
        profile,
        track,
        positionSec: initialPos,
      );
      if (started == null || _disposed) return false;
      _lastPodcastProgressSyncMs = DateTime.now().millisecondsSinceEpoch;
      await _pushStatePatch(profile, {
        'soundTrackMode': 'music',
        'isPlaying': started,
        'currentTrack': (_overview.state.currentTrack ?? track).toJson(),
        'queue': _overview.state.queue.map((t) => t.toJson()).toList(growable: false),
        'positionSec': initialPos,
        'durationSec': _localDurationSec,
      });
      if (preserveStreamMode && isRoaming && triggerRefill) {
        unawaited(_maybeRefillStream());
      }
      return started;
    } finally {
      if (!_disposed && _playGen == genBefore) {
        _busy = false;
        notifyListeners();
      }
    }
  }

  /// 开启无限私人漫游（私人 FM 无线流：余量不足 3 首时自动拉取并去重续播）。
  Future<bool> startPersonalFm() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return false;
    final myGen = ++_playGen;
    _errorMessage = null;
    _busy = true;
    notifyListeners();
    try {
      final tracks = await _api.getMusicFm(profile);
      if (_disposed || _playGen != myGen) return false;
      if (tracks.isEmpty) {
        _errorMessage = '未能获取私人漫游曲目，请确认网易云已登录或稍后重试';
        _busy = false;
        notifyListeners();
        return false;
      }
      _streamMode = 'fm';
      _intelligencePlaylistId = null;
      _roamingSeenIds.clear();
      _recordRoamingSeen(tracks);
      _patchLocalState(playMode: 'sequence');
      await playTrack(tracks.first, queue: tracks, preserveStreamMode: true);
      return !_disposed && isFmMode;
    } catch (err) {
      if (!_disposed && _playGen == myGen) {
        _errorMessage = '开启私人漫游失败：${err.toString().replaceFirst('Exception: ', '')}';
        _busy = false;
        notifyListeners();
      }
      return false;
    }
  }

  /// 开启心动无限流模式（基于指定歌单与当前曲目源源不断拉取推荐并自动续播）。
  Future<bool> startIntelligenceMode({
    required String playlistId,
    MusicTrackView? seedTrack,
  }) async {
    final profile = _getProfile();
    final seed = seedTrack ?? state.currentTrack;
    if (profile == null || seed == null || playlistId.isEmpty || _disposed) {
      return false;
    }
    final myGen = ++_playGen;
    _errorMessage = null;
    _busy = true;
    notifyListeners();
    try {
      final tracks = await _api.getMusicIntelligence(
        profile,
        trackId: seed.id,
        playlistId: playlistId,
      );
      if (_disposed || _playGen != myGen) return false;
      if (tracks.isEmpty) {
        _errorMessage = '未能获取心动模式推荐曲目';
        _busy = false;
        notifyListeners();
        return false;
      }
      _streamMode = 'intelligence';
      _intelligencePlaylistId = playlistId;
      _roamingSeenIds.clear();
      _recordRoamingSeen(tracks);
      _patchLocalState(playMode: 'sequence');
      await playTrack(
        tracks.first,
        queue: tracks,
        preserveStreamMode: true,
        triggerRefill: false,
      );
      return !_disposed && isIntelligenceMode;
    } catch (err) {
      if (!_disposed && _playGen == myGen) {
        _errorMessage = '开启心动模式失败：${err.toString().replaceFirst('Exception: ', '')}';
        _busy = false;
        notifyListeners();
      }
      return false;
    }
  }

  /// 私人漫游「不喜欢/移入垃圾桶」：通知网易云并从队列移除，若为当前曲目则无缝切到下一首。
  Future<void> trashCurrentFmTrack({String? trackId}) async {
    final profile = _getProfile();
    final targetId = trackId ?? state.currentTrack?.id;
    if (profile == null || targetId == null || targetId.isEmpty || _disposed) return;
    try {
      await _api.trashMusicFmTrack(profile, targetId);
    } catch (_) {
      // 即使接口偶发失败，仍按用户意图跳过该曲
    }
    if (_disposed) return;
    final oldQueue = state.queue;
    final removedIdx = oldQueue.indexWhere((t) => t.id == targetId);
    final remaining = oldQueue.where((t) => t.id != targetId).toList(growable: false);
    final wasCurrent = state.currentTrack?.id == targetId;

    if (!wasCurrent) {
      _patchLocalState(queue: remaining);
      notifyListeners();
      unawaited(
        _pushStatePatch(profile, {
          'queue': remaining.map((t) => t.toJson()).toList(growable: false),
        }),
      );
      if (isRoaming) {
        unawaited(_maybeRefillStream());
      }
      return;
    }

    if (remaining.isEmpty) {
      if (isFmMode) {
        await startPersonalFm();
      } else {
        await stopAllPlayback();
      }
      return;
    }

    final nextIdx = removedIdx < 0 ? 0 : removedIdx.clamp(0, remaining.length - 1);
    await playTrack(
      remaining[nextIdx],
      queue: remaining,
      preserveStreamMode: isRoaming,
    );
  }

  Future<void> _maybeRefillStream() async {
    if (_disposed || _refillFuture != null || !isRoaming) return;
    final queue = state.queue;
    final curId = state.currentTrack?.id;
    final curIdx = curId == null ? -1 : queue.indexWhere((t) => t.id == curId);
    final remaining = curIdx < 0 ? 0 : (queue.length - 1 - curIdx);
    if (remaining >= 3) return;
    await _refillStreamNow();
  }

  Future<int> _refillStreamNow() {
    final inflight = _refillFuture;
    if (inflight != null) return inflight;
    if (_disposed || !isRoaming) return Future<int>.value(0);
    final future = _doRefillStreamNow();
    _refillFuture = future;
    future.whenComplete(() {
      if (identical(_refillFuture, future)) {
        _refillFuture = null;
      }
    });
    return future;
  }

  void _recordRoamingSeen(Iterable<MusicTrackView> tracks) {
    for (final track in tracks) {
      if (track.id.isEmpty) continue;
      _roamingSeenIds.remove(track.id);
      _roamingSeenIds.add(track.id);
    }
    while (_roamingSeenIds.length > 200) {
      _roamingSeenIds.remove(_roamingSeenIds.first);
    }
  }

  List<String> _recentRoamingExcludeIds(Set<String> seenIds) {
    if (seenIds.isEmpty) return const <String>[];
    final list = seenIds.toList(growable: false);
    if (list.length <= 50) return list;
    return list.sublist(list.length - 50);
  }

  Future<int> _doRefillStreamNow() async {
    if (_disposed || !isRoaming) return 0;
    final profile = _getProfile();
    if (profile == null) return 0;
    final mode = _streamMode;
    final pid = _intelligencePlaylistId;
    _refillingStream = true;
    notifyListeners();
    try {
      final existing = state.queue;
      final seenIds = <String>{..._roamingSeenIds, ...existing.map((t) => t.id)};
      final unique = <MusicTrackView>[];

      if (mode == 'fm') {
        final incoming = await _api.getMusicFm(
          profile,
          excludeIds: _recentRoamingExcludeIds(seenIds),
        );
        if (_disposed || _streamMode != mode) return 0;
        for (final track in incoming) {
          if (track.id.isNotEmpty && seenIds.add(track.id)) {
            unique.add(track);
          }
        }
      } else if (mode == 'intelligence') {
        final seed = state.currentTrack;
        if (seed != null && pid != null && pid.isNotEmpty) {
          final incoming = await _api.getMusicIntelligence(
            profile,
            trackId: seed.id,
            playlistId: pid,
          );
          if (_disposed || _streamMode != mode || _intelligencePlaylistId != pid) {
            return 0;
          }
          for (final track in incoming) {
            if (track.id.isNotEmpty && seenIds.add(track.id)) {
              unique.add(track);
            }
          }
        }
      }

      if (_disposed ||
          _streamMode != mode ||
          (mode == 'intelligence' && _intelligencePlaylistId != pid) ||
          unique.isEmpty) {
        return 0;
      }
      _recordRoamingSeen(unique);
      final latestExisting = state.queue;
      final latestExistingIds = latestExisting.map((t) => t.id).toSet();
      final toAppend = unique
          .where((track) => !latestExistingIds.contains(track.id))
          .toList(growable: false);
      if (toAppend.isEmpty) return 0;
      var nextQueue = <MusicTrackView>[...latestExisting, ...toAppend];
      // 队列过长时裁剪已播出的较早历史（始终保留当前曲目及之后的曲目）
      if (nextQueue.length > 100) {
        final curId = state.currentTrack?.id;
        final curIdx = curId == null ? 0 : nextQueue.indexWhere((t) => t.id == curId);
        final trimCount = min(nextQueue.length - 100, max(0, curIdx - 10));
        if (trimCount > 0) {
          nextQueue = nextQueue.sublist(trimCount);
        }
      }
      _patchLocalState(queue: nextQueue);
      notifyListeners();
      unawaited(
        _pushStatePatch(profile, {
          'queue': nextQueue.map((t) => t.toJson()).toList(growable: false),
        }),
      );
      return toAppend.length;
    } catch (_) {
      return 0;
    } finally {
      _refillingStream = false;
      if (!_disposed) {
        notifyListeners();
      }
    }
  }

  Future<void> startWhiteNoise(String noiseTrack) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    _playGen += 1;
    _busy = false;
    _streamMode = 'normal';
    _intelligencePlaylistId = null;
    _loadedTrackAudioId = null;
    _errorMessage = null;
    _localPlaying = true;
    _patchLocalState(
      soundTrackMode: 'noise',
      activeNoiseTrack: noiseTrack,
      isPlaying: true,
    );
    notifyListeners();
    await _bridge.startNoise(noiseTrack);
    await _pushStatePatch(profile, {
      'soundTrackMode': 'noise',
      'activeNoiseTrack': noiseTrack,
      'isPlaying': true,
    });
  }

  Future<void> stopAllPlayback() async {
    final profile = _getProfile();
    _saveCurrentPodcastProgress();
    _playGen += 1;
    _busy = false;
    _streamMode = 'normal';
    _intelligencePlaylistId = null;
    _localPlaying = false;
    _loadedTrackAudioId = null;
    _overview = MusicOverviewView(
      enabled: _overview.enabled,
      state: MusicPlaybackStateView(
        soundTrackMode: 'silent',
        activeNoiseTrack: state.activeNoiseTrack,
        isPlaying: false,
        currentTrack: null,
        queue: state.queue,
        playMode: state.playMode,
        positionSec: 0,
        durationSec: 0,
        reason: null,
        emitter: 'client',
        updatedAt: DateTime.now().millisecondsSinceEpoch,
      ),
      sources: _overview.sources,
      neteaseAuth: _overview.neteaseAuth,
      neteaseQuality: _overview.neteaseQuality,
      localTrackCount: _overview.localTrackCount,
    );
    _lyrics = const <LrcLine>[];
    _translatedLyrics = const <LrcLine>[];
    _lyricsTrackId = '';
    _localPositionSec = 0;
    _localDurationSec = 0;
    notifyListeners();
    await _bridge.stop();
    if (profile != null) {
      await _pushStatePatch(profile, {
        'soundTrackMode': 'silent',
        'isPlaying': false,
        'currentTrack': null,
      });
    }
  }

  Future<void> playNext({bool fromEnded = false}) async {
    final queue = state.queue;
    if (queue.isEmpty) {
      if (isFmMode) {
        await startPersonalFm();
        return;
      }
      if (fromEnded) {
        _localPlaying = false;
        _patchLocalState(isPlaying: false);
        notifyListeners();
        final profile = _getProfile();
        if (profile != null) {
          unawaited(_pushStatePatch(profile, {'isPlaying': false}));
        }
      }
      return;
    }
    final cur = state.currentTrack;
    final curIdx = cur == null ? -1 : queue.indexWhere((t) => t.id == cur.id);
    if (isRoaming) {
      if (curIdx >= 0 && curIdx + 1 < queue.length) {
        await playTrack(queue[curIdx + 1], queue: queue, preserveStreamMode: true);
        return;
      }
      await _refillStreamNow();
      if (_disposed || !isRoaming) return;
      final refreshed = state.queue;
      if (refreshed.isEmpty) return;
      final refreshedCurIdx = cur == null ? -1 : refreshed.indexWhere((t) => t.id == cur.id);
      if (refreshedCurIdx >= 0 && refreshedCurIdx + 1 < refreshed.length) {
        await playTrack(
          refreshed[refreshedCurIdx + 1],
          queue: refreshed,
          preserveStreamMode: true,
        );
        return;
      }
      await playTrack(refreshed.first, queue: refreshed, preserveStreamMode: true);
      return;
    }
    late final MusicTrackView next;
    if (fromEnded && state.playMode == 'single' && cur != null) {
      next = cur;
    } else if (state.playMode == 'random' && queue.length > 1) {
      var pick = _random.nextInt(queue.length);
      if (pick == curIdx) {
        pick = (pick + 1) % queue.length;
      }
      next = queue[pick];
    } else {
      final nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % queue.length;
      next = queue[nextIdx];
    }
    await playTrack(next, queue: queue);
  }

  Future<void> playPrev() async {
    final queue = state.queue;
    if (queue.isEmpty) return;
    final cur = state.currentTrack;
    final curIdx = cur == null ? 0 : queue.indexWhere((t) => t.id == cur.id);
    final prevIdx = curIdx <= 0 ? queue.length - 1 : curIdx - 1;
    await playTrack(queue[prevIdx], queue: queue, preserveStreamMode: isRoaming);
  }

  Future<void> seek(double targetSec) async {
    final clamped = max(0.0, _localDurationSec > 0 ? min(targetSec, _localDurationSec) : targetSec);
    _localPositionSec = clamped;
    _patchLocalState(positionSec: clamped);
    notifyListeners();
    await _bridge.seek(clamped);
    final profile = _getProfile();
    if (profile != null) {
      unawaited(_pushStatePatch(profile, {'positionSec': clamped}, structural: false));
    }
  }

  /// Spec 13 Phase 3：设置播放倍速（0.5x–2.5x，切回普通歌曲时自动归零为 1.0x）。
  Future<void> setPlaybackRate(double rate) async {
    final clamped = rate.clamp(0.5, 2.5).toDouble();
    _playbackRate = clamped;
    notifyListeners();
    await _bridge.setPlaybackRate(clamped);
  }

  /// 调节播放器音量（0.0–1.0），供桌面端悬浮播控岛使用。
  Future<void> setVolume(double volume) async {
    final clamped = volume.clamp(0.0, 1.0).toDouble();
    if ((clamped - _volume).abs() < 0.001) return;
    _volume = clamped;
    if (clamped > 0.01) {
      _lastNonZeroVolume = clamped;
    }
    notifyListeners();
    await _bridge.setVolume(clamped);
  }

  /// 一键静音 / 恢复上次非零音量。
  Future<void> toggleMute() async {
    if (isMuted) {
      await setVolume(_lastNonZeroVolume > 0.05 ? _lastNonZeroVolume : 0.8);
    } else {
      await setVolume(0.0);
    }
  }

  /// Spec 13 Phase 3：相对当前位置快进/快退（默认播客 ±15 秒）。
  Future<void> seekBy(double deltaSec) async {
    final rawTarget = _localPositionSec + deltaSec;
    final clamped = max(
      0.0,
      _localDurationSec > 0 ? min(rawTarget, _localDurationSec) : rawTarget,
    );
    _localPositionSec = clamped;
    _patchLocalState(positionSec: clamped);
    notifyListeners();
    await _bridge.seekBy(deltaSec);
    final profile = _getProfile();
    if (profile != null) {
      unawaited(_pushStatePatch(profile, {'positionSec': clamped}, structural: false));
    }
    if (state.currentTrack?.isPodcast == true) {
      _saveCurrentPodcastProgress(overridePos: clamped);
    }
  }

  /// Spec 13 Phase 3：查询播客离线转写状态与文稿。
  Future<PodcastTranscriptStatusView?> getPodcastTranscript(
    String programId,
  ) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return null;
    return _api.getPodcastTranscript(profile, programId);
  }

  /// Spec 13 Phase 3：触发播客离线转写。
  Future<PodcastTranscriptStatusView?> triggerPodcastTranscription(
    String programId, {
    String? locale,
    bool force = false,
  }) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return null;
    return _api.triggerPodcastTranscription(
      profile,
      programId,
      locale: locale,
      force: force,
    );
  }

  void _saveCurrentPodcastProgress({
    bool completed = false,
    MusicTrackView? overrideTrack,
    double? overridePos,
    double? overrideDur,
  }) {
    final profile = _getProfile();
    final track = overrideTrack ?? state.currentTrack;
    if (profile == null || track == null || !track.isPodcast || _disposed) return;
    final pos = overridePos ?? _localPositionSec;
    final dur = overrideDur ?? (_localDurationSec > 0 ? _localDurationSec : track.durationSec);
    unawaited(
      _api
          .savePodcastProgress(
            profile,
            programId: track.id,
            radioId: track.radioId,
            positionSec: pos,
            durationSec: dur > 0 ? dur : null,
            completed: completed,
          )
          .catchError((_) => null),
    );
  }

  Future<void> cyclePlayMode() async {
    final nextMode = switch (state.playMode) {
      'sequence' => 'loop',
      'loop' => 'random',
      'random' => 'single',
      _ => 'sequence',
    };
    _patchLocalState(playMode: nextMode);
    notifyListeners();
    final profile = _getProfile();
    if (profile != null) {
      await _pushStatePatch(profile, {'playMode': nextMode});
    }
  }

  Future<void> toggleLikeCurrent() async {
    final track = state.currentTrack;
    if (track == null || track.source != 'netease' || track.isPodcast) return;
    await toggleLikeTrack(track.id);
  }

  Future<void> toggleLikeTrack(String trackId) async {
    final profile = _getProfile();
    if (profile == null || !trackId.startsWith('netease:') || _disposed) return;
    final nextLiked = !_likedIds.contains(trackId);
    if (nextLiked) {
      _likedIds.add(trackId);
    } else {
      _likedIds.remove(trackId);
    }
    notifyListeners();
    if (state.currentTrack?.id == trackId) {
      _syncNativeLikeState();
    }
    try {
      final ok = await _api.toggleMusicLike(profile, trackId: trackId, like: nextLiked);
      if (!ok && !_disposed) {
        if (nextLiked) {
          _likedIds.remove(trackId);
        } else {
          _likedIds.add(trackId);
        }
        notifyListeners();
        if (state.currentTrack?.id == trackId) {
          _syncNativeLikeState();
        }
      }
    } catch (_) {
      if (!_disposed) {
        if (nextLiked) {
          _likedIds.remove(trackId);
        } else {
          _likedIds.add(trackId);
        }
        notifyListeners();
        if (state.currentTrack?.id == trackId) {
          _syncNativeLikeState();
        }
      }
    }
  }

  void _syncNativeLikeState() {
    final track = state.currentTrack;
    final canLike = state.soundTrackMode == 'music' &&
        track != null &&
        track.source == 'netease' &&
        !track.isPodcast;
    unawaited(_bridge.updateLikeState(
      canLike: canLike,
      isLiked: canLike && isCurrentLiked,
    ));
  }

  bool get listenTogether => state.listenTogether;

  /// 开关「一起听」模式（递出另一只耳机并启用共享接力队列）。
  Future<void> setListenTogether(bool enabled) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    if (state.listenTogether == enabled) return;
    final prevEnabled = state.listenTogether;
    final prevSince = state.listenTogetherSince;
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    _patchLocalState(
      listenTogether: enabled,
      listenTogetherSince: enabled ? nowMs : null,
      clearListenTogetherSince: !enabled,
    );
    notifyListeners();
    final ok = await _pushStatePatch(profile, {'listenTogether': enabled});
    if (!ok && !_disposed) {
      _patchLocalState(
        listenTogether: prevEnabled,
        listenTogetherSince: prevSince,
        clearListenTogetherSince: prevSince == null,
      );
      notifyListeners();
    }
  }

  /// 将曲目插入到当前播放曲目之后的下一首位置（若队列为空则直接播放）。
  /// 在「一起听」开启或附带短附言时走服务端 /api/v1/music/relay/next，保留点歌人与轻量锚点。
  Future<MusicEnqueueNextResult> enqueueNext(
    MusicTrackView track, {
    String? note,
  }) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return MusicEnqueueNextResult.failed;
    final cleanNote = note?.trim().isNotEmpty == true ? note!.trim() : null;
    final taggedTrack = track.copyWith(
      addedBy: 'user',
      addedNote: cleanNote,
      clearAddedNote: cleanNote == null,
      addedAt: DateTime.now().millisecondsSinceEpoch,
    );
    if (state.currentTrack == null) {
      final played = await playTrack(taggedTrack);
      return played
          ? MusicEnqueueNextResult.playedNow
          : MusicEnqueueNextResult.failed;
    }
    final curId = state.currentTrack!.id;
    if (curId == track.id) return MusicEnqueueNextResult.alreadyCurrent;
    final prevQueue = state.queue;
    final filtered = state.queue.where((t) => t.id != track.id).toList();
    final curIdx = filtered.indexWhere((t) => t.id == curId);
    final insertIdx = curIdx < 0 ? 0 : curIdx + 1;
    filtered.insert(insertIdx.clamp(0, filtered.length), taggedTrack);
    final trimmed = filtered.take(100).toList(growable: false);
    _patchLocalState(queue: trimmed);
    notifyListeners();
    if (state.listenTogether || cleanNote != null) {
      _inFlightStatePushes += 1;
      try {
        final serverState = await _api.enqueueMusicRelayNext(
          profile,
          track: taggedTrack,
          note: cleanNote,
        );
        if (serverState.updatedAt >= _lastConfirmedPushServerTs) {
          _lastConfirmedPushServerTs = serverState.updatedAt;
          if (!_disposed &&
              _inFlightStatePushes == 1 &&
              serverState.queue.isNotEmpty) {
            _patchLocalState(queue: serverState.queue);
            notifyListeners();
          }
        }
        return MusicEnqueueNextResult.added;
      } catch (_) {
        if (!_disposed) {
          _patchLocalState(queue: prevQueue);
          notifyListeners();
        }
        return MusicEnqueueNextResult.failed;
      } finally {
        if (_inFlightStatePushes > 0) _inFlightStatePushes -= 1;
      }
    } else {
      final ok = await _pushStatePatch(profile, {
        'queue': trimmed.map((t) => t.toJson()).toList(growable: false),
      });
      if (!ok) {
        if (!_disposed) {
          _patchLocalState(queue: prevQueue);
          notifyListeners();
        }
        return MusicEnqueueNextResult.failed;
      }
      return MusicEnqueueNextResult.added;
    }
  }

  /// 从播放队列移除指定曲目（保留当前正在播放的曲目）。
  Future<void> removeFromQueue(String trackId) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    if (state.currentTrack?.id == trackId) return;
    final nextQueue = state.queue.where((t) => t.id != trackId).toList(growable: false);
    if (nextQueue.length == state.queue.length) return;
    _patchLocalState(queue: nextQueue);
    notifyListeners();
    await _pushStatePatch(profile, {
      'queue': nextQueue.map((t) => t.toJson()).toList(growable: false),
    });
  }

  Future<void> logoutNetease() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    try {
      final nextAuth = await _api.logoutMusicNetease(profile);
      if (_disposed) return;
      _likedIds.clear();
      _streamMode = 'normal';
      _intelligencePlaylistId = null;
      updateNeteaseAuth(nextAuth);
      _syncNativeLikeState();
    } catch (_) {
      // 忽略异常
    }
  }

  /// 返回 true 表示成功起播，false 表示解析或音源失败，null 表示已被更新一代切歌/暂停操作抢占。
  Future<bool?> _startTrackPlayback(
    ConnectionProfile profile,
    MusicTrackView track, {
    double positionSec = 0,
    bool forceRefresh = false,
    bool isRetry = false,
  }) async {
    final myGen = ++_playGen;
    _streamErrorRetryAttempted = isRetry;
    MusicTrackView resolved = track;
    final needsParse = forceRefresh ||
        resolved.streamUrl == null ||
        resolved.streamUrl!.isEmpty ||
        resolved.lrcText == null ||
        isExpiredNeteaseStreamUrl(resolved.streamUrl);
    if (needsParse) {
      try {
        final parsed = await _api.parseMusicTrack(profile, track.id);
        if (_disposed || _playGen != myGen) return null;
        final parsedCover = parsed.coverUrl?.trim();
        resolved = track.copyWith(
          coverUrl: (parsedCover != null && parsedCover.isNotEmpty)
              ? parsedCover
              : track.coverUrl,
          streamUrl: forceRefresh
              ? parsed.streamUrl
              : (parsed.streamUrl ?? track.streamUrl),
          lrcText: parsed.lrcText ?? track.lrcText,
          tlyricText: parsed.tlyricText ?? track.tlyricText,
          durationSec: parsed.durationSec > 0 ? parsed.durationSec : track.durationSec,
        );
        _patchLocalState(currentTrack: resolved);
        _syncLyricsAndTimingFromState(_overview.state);
      } catch (err) {
        if (_disposed || _playGen != myGen) return null;
        _errorMessage = '未能获取歌曲播放地址：${err.toString()}';
        _localPlaying = false;
        _loadedTrackAudioId = null;
        _patchLocalState(isPlaying: false);
        notifyListeners();
        return false;
      }
    }

    if (_disposed || _playGen != myGen) return null;

    final rawUrl = resolved.streamUrl?.trim() ?? '';
    if (rawUrl.isEmpty) {
      _errorMessage = '该曲目暂无可用音源（可能受版权或 VIP 限制）';
      _localPlaying = false;
      _loadedTrackAudioId = null;
      _patchLocalState(isPlaying: false);
      notifyListeners();
      return false;
    }

    final fullUrl = _resolveAudioUrl(profile, rawUrl);
    final authToken =
        (resolved.source == 'local' || rawUrl.startsWith('/')) ? profile.token : null;

    _loadedTrackAudioId = resolved.id;
    _localPlaying = true;
    _errorMessage = null;
    if (resolved.durationSec > 0) {
      _localDurationSec = resolved.durationSec;
    }
    _localPositionSec = positionSec;
    _patchLocalState(
      soundTrackMode: 'music',
      isPlaying: true,
      currentTrack: resolved,
      positionSec: positionSec,
      durationSec: _localDurationSec,
    );
    notifyListeners();

    final canLike = resolved.source == 'netease' && !resolved.isPodcast;
    await _bridge.playTrack(
      url: fullUrl,
      token: authToken,
      title: resolved.title,
      artist: resolved.artist,
      album: resolved.album,
      coverUrl: resolved.coverUrl,
      positionSec: positionSec,
      durationSec: _localDurationSec,
      isPodcast: resolved.isPodcast,
      canLike: canLike,
      isLiked: canLike && isCurrentLiked,
    );
    return true;
  }

  String _resolveAudioUrl(ConnectionProfile profile, String rawUrl) {
    if (rawUrl.startsWith('/')) {
      final base = profile.baseUrl.trim().replaceFirst(RegExp(r'/+$'), '');
      return '$base$rawUrl';
    }
    return rawUrl;
  }

  void _syncLyricsAndTimingFromState(MusicPlaybackStateView nextState) {
    final track = nextState.currentTrack;
    if (track == null) {
      _lyrics = const <LrcLine>[];
      _translatedLyrics = const <LrcLine>[];
      _lyricsTrackId = '';
      _localPositionSec = 0;
      _localDurationSec = 0;
      return;
    }
    final trackChanged = track.id != _lyricsTrackId;
    final hasNewLyrics =
        track.lrcText != null && track.lrcText!.trim().isNotEmpty && _lyrics.isEmpty;
    final hasNewTlyric = track.tlyricText != null &&
        track.tlyricText!.trim().isNotEmpty &&
        _translatedLyrics.isEmpty;
    if (trackChanged || hasNewLyrics || hasNewTlyric) {
      _lyricsTrackId = track.id;
      _lyrics = parseLrc(track.lrcText);
      _translatedLyrics = parseLrc(track.tlyricText);
      if (trackChanged) {
        _localPositionSec = nextState.positionSec;
      }
    }
    final dur = nextState.durationSec > 0 ? nextState.durationSec : track.durationSec;
    if (dur > 0) {
      _localDurationSec = dur;
    }
  }

  void _patchLocalState({
    String? soundTrackMode,
    String? activeNoiseTrack,
    bool? isPlaying,
    MusicTrackView? currentTrack,
    List<MusicTrackView>? queue,
    String? playMode,
    double? positionSec,
    double? durationSec,
    bool? listenTogether,
    int? listenTogetherSince,
    bool clearListenTogetherSince = false,
  }) {
    final next = state.copyWith(
      soundTrackMode: soundTrackMode,
      activeNoiseTrack: activeNoiseTrack,
      isPlaying: isPlaying,
      currentTrack: currentTrack,
      queue: queue,
      playMode: playMode,
      positionSec: positionSec,
      durationSec: durationSec,
      listenTogether: listenTogether,
      listenTogetherSince: listenTogetherSince,
      clearListenTogetherSince: clearListenTogetherSince,
    );
    _overview = MusicOverviewView(
      enabled: _overview.enabled,
      state: next,
      sources: _overview.sources,
      neteaseAuth: _overview.neteaseAuth,
      neteaseQuality: _overview.neteaseQuality,
      localTrackCount: _overview.localTrackCount,
    );
  }

  Future<bool> _pushStatePatch(
    ConnectionProfile profile,
    Map<String, dynamic> patch, {
    bool structural = true,
  }) async {
    if (structural) {
      _inFlightStatePushes += 1;
    }
    try {
      final serverState = await _api.updateMusicState(profile, patch);
      if (structural && serverState.updatedAt > _lastConfirmedPushServerTs) {
        _lastConfirmedPushServerTs = serverState.updatedAt;
      }
      return true;
    } catch (_) {
      // 网络瞬时波动时由调用方决定是否回滚本地状态，默认不打断本地听歌
      return false;
    } finally {
      if (structural && _inFlightStatePushes > 0) {
        _inFlightStatePushes -= 1;
      }
    }
  }

  void _handleNativeEvent(Map<String, dynamic> event) {
    if (_disposed) return;
    final type = event['type'] as String? ?? '';
    switch (type) {
      case 'progress':
        final pos = (event['positionSec'] as num?)?.toDouble();
        final dur = (event['durationSec'] as num?)?.toDouble();
        if (pos != null && pos.isFinite) {
          _localPositionSec = pos;
        }
        if (dur != null && dur.isFinite && dur > 0) {
          _localDurationSec = dur;
        }
        progressTickNotifier.value += 1;
        final nowMs = DateTime.now().millisecondsSinceEpoch;
        if (_localPlaying && nowMs - _lastPositionSyncMs >= 5000) {
          _lastPositionSyncMs = nowMs;
          final profile = _getProfile();
          if (profile != null) {
            unawaited(
              _pushStatePatch(profile, {
                'positionSec': _localPositionSec,
                if (_localDurationSec > 0) 'durationSec': _localDurationSec,
              }, structural: false),
            );
          }
        }
        if (_localPlaying &&
            state.currentTrack?.isPodcast == true &&
            nowMs - _lastPodcastProgressSyncMs >= 15000) {
          _lastPodcastProgressSyncMs = nowMs;
          _saveCurrentPodcastProgress();
        }
        break;
      case 'state':
        final playing = event['isPlaying'] == true;
        if (_localPlaying != playing) {
          _localPlaying = playing;
          _patchLocalState(isPlaying: playing);
          notifyListeners();
          // 系统中断（如拔耳机、语音录制接管）自动暂停时同步给服务端，避免感知悬空在 playing
          if (!playing && state.soundTrackMode != 'silent') {
            _saveCurrentPodcastProgress();
            final profile = _getProfile();
            if (profile != null) {
              unawaited(_pushStatePatch(profile, {'isPlaying': false, 'positionSec': _localPositionSec}));
            }
          }
        }
        break;
      case 'ended':
        if (state.currentTrack?.isPodcast == true) {
          _saveCurrentPodcastProgress(
            completed: true,
            overridePos: _localDurationSec > 0 ? _localDurationSec : _localPositionSec,
          );
        }
        unawaited(playNext(fromEnded: true));
        break;
      case 'remoteToggle':
        final desired = event['desiredPlaying'] as bool?;
        if (desired == null || desired != _localPlaying) {
          unawaited(togglePlay());
        }
        break;
      case 'remoteNext':
        unawaited(playNext());
        break;
      case 'remotePrev':
        unawaited(playPrev());
        break;
      case 'remoteSeek':
        final target = (event['positionSec'] as num?)?.toDouble();
        if (target != null && target.isFinite) {
          unawaited(seek(target));
        }
        break;
      case 'remoteSkip':
        final delta = (event['deltaSec'] as num?)?.toDouble();
        if (delta != null && delta.isFinite) {
          unawaited(seekBy(delta));
        }
        break;
      case 'remoteLike':
        unawaited(toggleLikeCurrent());
        break;
      case 'error':
        final msg = (event['message'] as String?) ?? '音频播放出错';
        final profile = _getProfile();
        final curTrack = state.currentTrack;
        final canRetryRefresh = !_streamErrorRetryAttempted &&
            profile != null &&
            state.soundTrackMode == 'music' &&
            curTrack != null &&
            (curTrack.source == 'netease' || curTrack.source == 'netease_dj');
        if (canRetryRefresh) {
          unawaited(_retryTrackAfterPlaybackError(profile, curTrack, msg));
          break;
        }
        _errorMessage = msg;
        _localPlaying = false;
        _patchLocalState(isPlaying: false);
        notifyListeners();
        if (profile != null) {
          unawaited(_pushStatePatch(profile, {'isPlaying': false}));
        }
        break;
    }
  }

  /// 原生播放器报流错误（如网易云签名直链过期触发 AVPlayer Operation Stopped）时，自动强制刷新直链重播一次。
  Future<void> _retryTrackAfterPlaybackError(
    ConnectionProfile profile,
    MusicTrackView track,
    String originalError,
  ) async {
    final started = await _startTrackPlayback(
      profile,
      track.copyWith(clearStreamUrl: true),
      positionSec: _localPositionSec,
      forceRefresh: true,
      isRetry: true,
    );
    if (started == null || _disposed) return;
    if (started) {
      await _pushStatePatch(profile, {
        'soundTrackMode': 'music',
        'isPlaying': true,
        'currentTrack': (_overview.state.currentTrack ?? track).toJson(),
      });
    } else {
      if (_errorMessage == null || _errorMessage!.isEmpty) {
        _errorMessage = originalError;
        notifyListeners();
      }
      await _pushStatePatch(profile, {'isPlaying': false});
    }
  }

  /// 断开账号/切实例时停止音频并重置状态，避免后台漏音。
  void reset() {
    _playGen += 1;
    _streamErrorRetryAttempted = false;
    _busy = false;
    _streamMode = 'normal';
    _intelligencePlaylistId = null;
    _roamingSeenIds.clear();
    _refillingStream = false;
    _refillFuture = null;
    _inFlightStatePushes = 0;
    _lastConfirmedPushServerTs = 0;
    _localPlaying = false;
    _loadedTrackAudioId = null;
    _localPositionSec = 0;
    _localDurationSec = 0;
    _playbackRate = 1.0;
    _lastPodcastProgressSyncMs = 0;
    _lyrics = const <LrcLine>[];
    _translatedLyrics = const <LrcLine>[];
    _lyricsTrackId = '';
    _likedIds.clear();
    _errorMessage = null;
    _overview = const MusicOverviewView();
    _residentOverview = const ResidentMusicOverviewView();
    _residentRevision = 0;
    _pendingHandovers = const <MusicHandoverView>[];
    _bannerAutoHideTimer?.cancel();
    _bannerAutoHideTimer = null;
    _bannerHandover = null;
    unawaited(_bridge.setPlaybackRate(1.0));
    unawaited(_bridge.stop());
    if (!_disposed) {
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _playGen += 1;
    _disposed = true;
    _bannerAutoHideTimer?.cancel();
    _bannerAutoHideTimer = null;
    _bridge.setEventHandler(null);
    unawaited(_bridge.stop());
    progressTickNotifier.dispose();
    super.dispose();
  }
}
