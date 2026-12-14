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
    double positionSec = 0,
    double durationSec = 0,
  });

  Future<void> startNoise(String track);
  Future<void> pause();
  Future<void> resume();
  Future<void> seek(double positionSec);
  Future<void> stop();
  Future<void> updateMetadata({
    required String title,
    required String artist,
    String? album,
    double positionSec = 0,
    double durationSec = 0,
    bool isPlaying = false,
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
    double positionSec = 0,
    double durationSec = 0,
  }) {
    return _invoke('playTrack', {
      'url': url,
      if (token != null && token.isNotEmpty) 'token': token,
      'title': title,
      'artist': artist,
      if (album != null) 'album': album,
      'positionSec': positionSec,
      'durationSec': durationSec,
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
  Future<void> stop() => _invoke('stop');

  @override
  Future<void> updateMetadata({
    required String title,
    required String artist,
    String? album,
    double positionSec = 0,
    double durationSec = 0,
    bool isPlaying = false,
  }) {
    return _invoke('updateMetadata', {
      'title': title,
      'artist': artist,
      if (album != null) 'album': album,
      'positionSec': positionSec,
      'durationSec': durationSec,
      'isPlaying': isPlaying,
    });
  }
}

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
  String _lyricsTrackId = '';
  Set<String> _likedIds = <String>{};
  int _lastHandledAgentUpdatedAt = 0;
  int _lastPositionSyncMs = 0;
  int _playGen = 0;
  String? _loadedTrackAudioId;
  String? _errorMessage;
  bool _busy = false;
  bool _disposed = false;

  MusicOverviewView get overview => _overview;
  MusicPlaybackStateView get state => _overview.state;
  bool get enabled => _overview.enabled;
  String get neteaseQuality => _overview.neteaseQuality;
  bool get isPlaying => _localPlaying;
  double get positionSec => _localPositionSec;
  double get durationSec => _localDurationSec;
  List<LrcLine> get lyrics => _lyrics;
  Set<String> get likedIds => _likedIds;
  String? get errorMessage => _errorMessage;
  bool get busy => _busy;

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
    try {
      final fetched = await _api.getMusicState(profile);
      if (_disposed) return;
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
      // 音乐模块失败不影响主对话
    }
  }

  Future<void> refreshOverview() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    try {
      final fetched = await _api.getMusicState(profile);
      if (_disposed) return;
      _overview = MusicOverviewView(
        enabled: fetched.enabled,
        state: fetched.state.copyWith(isPlaying: _localPlaying),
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
      // 忽略瞬时错误
    }
  }

  Future<void> _refreshLikes(ConnectionProfile profile) async {
    try {
      final ids = await _api.getMusicLikes(profile);
      if (_disposed) return;
      _likedIds = ids.toSet();
      notifyListeners();
    } catch (_) {
      // 忽略未登录或接口限流
    }
  }

  /// 处理来自 SSE `music.updated` 的服务端同步事件（防客户端回环）。
  Future<void> handleSseState(MusicPlaybackStateView nextState) async {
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

  Future<void> playTrack(
    MusicTrackView track, {
    List<MusicTrackView>? queue,
  }) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    _busy = true;
    _errorMessage = null;
    final nextQueue = queue ??
        (state.queue.any((t) => t.id == track.id)
            ? state.queue
            : <MusicTrackView>[track, ...state.queue.take(49)]);
    _patchLocalState(
      soundTrackMode: 'music',
      isPlaying: true,
      currentTrack: track,
      queue: nextQueue,
      positionSec: 0,
      durationSec: track.durationSec,
    );
    _syncLyricsAndTimingFromState(_overview.state);
    notifyListeners();

    final genBefore = _playGen + 1;
    try {
      final started = await _startTrackPlayback(profile, track, positionSec: 0);
      if (started == null || _disposed) return;
      await _pushStatePatch(profile, {
        'soundTrackMode': 'music',
        'isPlaying': started,
        'currentTrack': (_overview.state.currentTrack ?? track).toJson(),
        'queue': nextQueue.map((t) => t.toJson()).toList(growable: false),
        'positionSec': 0,
        'durationSec': _localDurationSec,
      });
    } finally {
      if (!_disposed && _playGen == genBefore) {
        _busy = false;
        notifyListeners();
      }
    }
  }

  Future<void> startWhiteNoise(String noiseTrack) async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    _playGen += 1;
    _busy = false;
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
    _playGen += 1;
    _busy = false;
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
    await playTrack(queue[prevIdx], queue: queue);
  }

  Future<void> seek(double targetSec) async {
    final clamped = max(0.0, _localDurationSec > 0 ? min(targetSec, _localDurationSec) : targetSec);
    _localPositionSec = clamped;
    _patchLocalState(positionSec: clamped);
    notifyListeners();
    await _bridge.seek(clamped);
    final profile = _getProfile();
    if (profile != null) {
      unawaited(_pushStatePatch(profile, {'positionSec': clamped}));
    }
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
    final profile = _getProfile();
    final track = state.currentTrack;
    if (profile == null || track == null || track.source != 'netease') return;
    final nextLiked = !isCurrentLiked;
    if (nextLiked) {
      _likedIds.add(track.id);
    } else {
      _likedIds.remove(track.id);
    }
    notifyListeners();
    try {
      final ok = await _api.toggleMusicLike(profile, trackId: track.id, like: nextLiked);
      if (!ok && !_disposed) {
        // 回滚乐观状态
        if (nextLiked) {
          _likedIds.remove(track.id);
        } else {
          _likedIds.add(track.id);
        }
        notifyListeners();
      }
    } catch (_) {
      if (!_disposed) {
        if (nextLiked) {
          _likedIds.remove(track.id);
        } else {
          _likedIds.add(track.id);
        }
        notifyListeners();
      }
    }
  }

  Future<void> logoutNetease() async {
    final profile = _getProfile();
    if (profile == null || _disposed) return;
    try {
      final nextAuth = await _api.logoutMusicNetease(profile);
      if (_disposed) return;
      _likedIds.clear();
      updateNeteaseAuth(nextAuth);
    } catch (_) {
      // 忽略异常
    }
  }

  /// 返回 true 表示成功起播，false 表示解析或音源失败，null 表示已被更新一代切歌/暂停操作抢占。
  Future<bool?> _startTrackPlayback(
    ConnectionProfile profile,
    MusicTrackView track, {
    double positionSec = 0,
  }) async {
    final myGen = ++_playGen;
    MusicTrackView resolved = track;
    if (resolved.streamUrl == null ||
        resolved.streamUrl!.isEmpty ||
        resolved.lrcText == null) {
      try {
        final parsed = await _api.parseMusicTrack(profile, track.id);
        if (_disposed || _playGen != myGen) return null;
        resolved = track.copyWith(
          streamUrl: parsed.streamUrl ?? track.streamUrl,
          lrcText: parsed.lrcText ?? track.lrcText,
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

    await _bridge.playTrack(
      url: fullUrl,
      token: authToken,
      title: resolved.title,
      artist: resolved.artist,
      album: resolved.album,
      positionSec: positionSec,
      durationSec: _localDurationSec,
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
      _lyricsTrackId = '';
      _localPositionSec = 0;
      _localDurationSec = 0;
      return;
    }
    final trackChanged = track.id != _lyricsTrackId;
    final hasNewLyrics =
        track.lrcText != null && track.lrcText!.trim().isNotEmpty && _lyrics.isEmpty;
    if (trackChanged || hasNewLyrics) {
      _lyricsTrackId = track.id;
      _lyrics = parseLrc(track.lrcText);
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

  Future<void> _pushStatePatch(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    try {
      await _api.updateMusicState(profile, patch);
    } catch (_) {
      // 网络瞬时波动时静默保底，不打断本地听歌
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
        notifyListeners();
        final nowMs = DateTime.now().millisecondsSinceEpoch;
        if (_localPlaying && nowMs - _lastPositionSyncMs >= 5000) {
          _lastPositionSyncMs = nowMs;
          final profile = _getProfile();
          if (profile != null) {
            unawaited(
              _pushStatePatch(profile, {
                'positionSec': _localPositionSec,
                if (_localDurationSec > 0) 'durationSec': _localDurationSec,
              }),
            );
          }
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
            final profile = _getProfile();
            if (profile != null) {
              unawaited(_pushStatePatch(profile, {'isPlaying': false, 'positionSec': _localPositionSec}));
            }
          }
        }
        break;
      case 'ended':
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
      case 'error':
        final msg = (event['message'] as String?) ?? '音频播放出错';
        _errorMessage = msg;
        _localPlaying = false;
        _patchLocalState(isPlaying: false);
        notifyListeners();
        final profile = _getProfile();
        if (profile != null) {
          unawaited(_pushStatePatch(profile, {'isPlaying': false}));
        }
        break;
    }
  }

  /// 断开账号/切实例时停止音频并重置状态，避免后台漏音。
  void reset() {
    _playGen += 1;
    _busy = false;
    _localPlaying = false;
    _loadedTrackAudioId = null;
    _localPositionSec = 0;
    _localDurationSec = 0;
    _lyrics = const <LrcLine>[];
    _lyricsTrackId = '';
    _likedIds.clear();
    _errorMessage = null;
    _overview = const MusicOverviewView();
    unawaited(_bridge.stop());
    if (!_disposed) {
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _playGen += 1;
    _disposed = true;
    _bridge.setEventHandler(null);
    unawaited(_bridge.stop());
    super.dispose();
  }
}
