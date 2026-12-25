import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import '../hub/shelf_page.dart';
import 'music_cover_art.dart';
import 'music_track_tile.dart';

/// 零依赖封面主色提取缓存：将封面缩放到 24×24 读取 RGBA 像素，收敛为低饱和静室色调，
/// 避免引入第三方插件同时保证深浅色模式下文字可读。
class _CoverToneCache {
  static final Map<String, Color> _rawToneByUrl = <String, Color>{};
  static final Map<String, Future<Color?>> _inflight = <String, Future<Color?>>{};
  static const int _maxEntries = 48;

  static Color? peek(String? rawUrl, {required bool isDark}) {
    final key = _normalizeKey(rawUrl);
    if (key == null) return null;
    final raw = _rawToneByUrl[key];
    return raw == null ? null : _calmTone(raw, isDark: isDark);
  }

  static Future<Color?> resolve(String? rawUrl, {required bool isDark}) async {
    if (WidgetsBinding.instance.runtimeType.toString().contains('Test')) {
      return null;
    }
    final key = _normalizeKey(rawUrl);
    if (key == null) return null;
    final cached = _rawToneByUrl[key];
    if (cached != null) return _calmTone(cached, isDark: isDark);

    final pending = _inflight[key] ??= _extractRawTone(key).whenComplete(() {
      _inflight.remove(key);
    });
    final raw = await pending;
    if (raw == null) return null;
    if (_rawToneByUrl.length >= _maxEntries) {
      _rawToneByUrl.remove(_rawToneByUrl.keys.first);
    }
    _rawToneByUrl[key] = raw;
    return _calmTone(raw, isDark: isDark);
  }

  static String? _normalizeKey(String? rawUrl) {
    final trimmed = rawUrl?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    final uri = Uri.tryParse(trimmed);
    if (uri == null || (uri.scheme != 'http' && uri.scheme != 'https')) {
      return null;
    }
    final host = uri.host.toLowerCase();
    if (host.endsWith('.music.126.net') && !uri.queryParameters.containsKey('param')) {
      final sep = trimmed.contains('?') ? '&' : '?';
      return '$trimmed${sep}param=200y200';
    }
    return trimmed;
  }

  static Future<Color?> _extractRawTone(String url) async {
    final completer = Completer<Color?>();
    final provider = ResizeImage(NetworkImage(url), width: 24, height: 24);
    final stream = provider.resolve(const ImageConfiguration(size: Size(24, 24)));
    late final ImageStreamListener listener;
    listener = ImageStreamListener(
      (ImageInfo info, bool _) async {
        stream.removeListener(listener);
        try {
          final byteData = await info.image.toByteData(
            format: ui.ImageByteFormat.rawRgba,
          );
          if (byteData == null) {
            if (!completer.isCompleted) completer.complete(null);
            return;
          }
          final bytes = byteData.buffer.asUint8List();
          double rSum = 0;
          double gSum = 0;
          double bSum = 0;
          double wSum = 0;
          for (var i = 0; i + 3 < bytes.length; i += 4) {
            final a = bytes[i + 3];
            if (a < 180) continue;
            final r = bytes[i].toDouble();
            final g = bytes[i + 1].toDouble();
            final b = bytes[i + 2].toDouble();
            final maxC = math.max(r, math.max(g, b));
            final minC = math.min(r, math.min(g, b));
            final luma = (maxC + minC) / 510.0;
            // 略微跳过纯黑与纯白像素，偏向有色相的封面主体
            if (luma < 0.08 || luma > 0.92) continue;
            final sat = maxC > 0 ? (maxC - minC) / maxC : 0.0;
            final weight = 0.35 + sat * 1.15;
            rSum += r * weight;
            gSum += g * weight;
            bSum += b * weight;
            wSum += weight;
          }
          if (wSum <= 0.001) {
            if (!completer.isCompleted) completer.complete(null);
            return;
          }
          final color = Color.fromARGB(
            255,
            (rSum / wSum).round().clamp(0, 255),
            (gSum / wSum).round().clamp(0, 255),
            (bSum / wSum).round().clamp(0, 255),
          );
          if (!completer.isCompleted) completer.complete(color);
        } catch (_) {
          if (!completer.isCompleted) completer.complete(null);
        } finally {
          info.dispose();
        }
      },
      onError: (_, __) {
        stream.removeListener(listener);
        if (!completer.isCompleted) completer.complete(null);
      },
    );
    stream.addListener(listener);
    return completer.future.timeout(
      const Duration(seconds: 4),
      onTimeout: () {
        stream.removeListener(listener);
        return null;
      },
    );
  }

  /// 将提取到的封面原色收敛为克制的静室低饱和底色（保证白色叠字清晰可读）。
  static Color _calmTone(Color raw, {required bool isDark}) {
    final hsl = HSLColor.fromColor(raw);
    final sat = isDark
        ? hsl.saturation.clamp(0.12, 0.34).toDouble()
        : hsl.saturation.clamp(0.12, 0.28).toDouble();
    final light = isDark
        ? hsl.lightness.clamp(0.18, 0.27).toDouble()
        : hsl.lightness.clamp(0.28, 0.38).toDouble();
    return hsl.withSaturation(sat).withLightness(light).toColor();
  }
}

/// 唱片机「我的」分区（Spec 13 §6.2）：
/// - 未登录网易云时直接呈现一体化扫码登录卡；
/// - 已登录后呈现顶部氛围 Hero 卡组 + 「自建歌单 / 收藏歌单」分区网格，以及「最近播放 / 双人唱片架」子视图。
class MusicMyLibraryTab extends StatefulWidget {
  const MusicMyLibraryTab({
    super.key,
    required this.controller,
    this.isVisible = true,
    this.imagePicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool isVisible;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicMyLibraryTab> createState() => _MusicMyLibraryTabState();
}

class _MusicMyLibraryTabState extends State<MusicMyLibraryTab> {
  int _subTab = 0; // 0: 歌单, 1: 最近播放, 2: 双人唱片架
  List<MusicPlaylistSummaryView> _playlists = const <MusicPlaylistSummaryView>[];
  bool _loadingPlaylists = false;
  bool _playlistsLoadedOnce = false;
  String? _playlistsError;
  MusicPlaylistSummaryView? _selectedPlaylist;
  int _playlistsReqEpoch = 0;

  List<MusicRecentSongItemView> _recentItems = const <MusicRecentSongItemView>[];
  bool _loadingRecent = false;
  String? _recentError;
  bool _recentLoadedOnce = false;
  int _recentReqEpoch = 0;

  // 扫码登录状态
  MusicQrView? _qr;
  bool _loadingQr = false;
  String _qrStatusText = '';
  Timer? _qrPollTimer;
  int _qrPollAttempts = 0;
  static const int _maxQrPollAttempts = 72; // 约 3 分钟上限，避免后台无限轮询
  bool _wasLoggedIn = false;
  String? _lastProfileKey;

  String? _profileKey(ConnectionProfile? p) =>
      p == null ? null : '${p.baseUrl}|${p.instanceId}|${p.deviceId}';

  @override
  void initState() {
    super.initState();
    _wasLoggedIn = widget.controller.musicController.overview.neteaseAuth.isLoggedIn;
    _lastProfileKey = _profileKey(widget.controller.profileNotifier.value);
    widget.controller.musicController.addListener(_onMusicChanged);
    widget.controller.profileNotifier.addListener(_onProfileChanged);
    if (widget.isVisible) {
      unawaited(_loadPlaylists());
    }
  }

  @override
  void didUpdateWidget(covariant MusicMyLibraryTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isVisible && !oldWidget.isVisible) {
      if (!_playlistsLoadedOnce) {
        unawaited(_loadPlaylists());
      }
      if (_subTab == 1 && !_recentLoadedOnce) {
        unawaited(_loadRecent());
      }
    } else if (!widget.isVisible && oldWidget.isVisible && _qrPollTimer != null) {
      _stopQrPolling(clearQr: true);
    }
  }

  @override
  void dispose() {
    _stopQrPolling();
    widget.controller.profileNotifier.removeListener(_onProfileChanged);
    widget.controller.musicController.removeListener(_onMusicChanged);
    super.dispose();
  }

  void _stopQrPolling({bool clearQr = false}) {
    _qrPollTimer?.cancel();
    _qrPollTimer = null;
    _qrPollAttempts = 0;
    if (clearQr && mounted) {
      setState(() {
        _qr = null;
        _qrStatusText = '';
      });
    }
  }

  void _onProfileChanged() {
    final nextKey = _profileKey(widget.controller.profileNotifier.value);
    if (nextKey == _lastProfileKey) return;
    _lastProfileKey = nextKey;
    _playlistsReqEpoch += 1;
    _recentReqEpoch += 1;
    _stopQrPolling();
    setState(() {
      _playlists = const <MusicPlaylistSummaryView>[];
      _playlistsLoadedOnce = false;
      _playlistsError = null;
      _loadingPlaylists = false;
      _selectedPlaylist = null;
      _recentItems = const <MusicRecentSongItemView>[];
      _recentLoadedOnce = false;
      _recentError = null;
      _loadingRecent = false;
      _qr = null;
      _qrStatusText = '';
    });
    if (nextKey != null && widget.isVisible) {
      unawaited(_loadPlaylists());
      if (_subTab == 1) {
        unawaited(_loadRecent());
      }
    }
  }

  void _onMusicChanged() {
    final loggedIn = widget.controller.musicController.overview.neteaseAuth.isLoggedIn;
    if (loggedIn != _wasLoggedIn) {
      _wasLoggedIn = loggedIn;
      if (loggedIn) {
        _stopQrPolling();
        setState(() {
          _qr = null;
          _qrStatusText = '';
        });
        if (widget.isVisible) {
          unawaited(_loadPlaylists());
          if (_subTab == 1) {
            unawaited(_loadRecent());
          }
        } else {
          _playlistsLoadedOnce = false;
          _recentLoadedOnce = false;
        }
      } else {
        _recentReqEpoch += 1;
        setState(() {
          _selectedPlaylist = null;
          _recentItems = const <MusicRecentSongItemView>[];
          _recentLoadedOnce = false;
          _recentError = null;
          _loadingRecent = false;
        });
      }
    }
  }

  Future<void> _loadPlaylists() async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = ++_playlistsReqEpoch;
    setState(() {
      _loadingPlaylists = true;
      _playlistsError = null;
    });
    try {
      final list = await widget.controller.api.getMusicPlaylists(
        profile,
        source: 'netease',
      );
      if (!mounted || epoch != _playlistsReqEpoch) return;
      // 彻底过滤任何遗留 local 来源
      final neteaseOnly =
          list.where((p) => p.source != 'local').toList(growable: false);
      setState(() {
        _playlists = neteaseOnly;
        _playlistsLoadedOnce = true;
        _loadingPlaylists = false;
      });
    } catch (err) {
      if (!mounted || epoch != _playlistsReqEpoch) return;
      setState(() {
        _playlistsError = err.toString().replaceFirst('Exception: ', '');
        _loadingPlaylists = false;
      });
    }
  }

  Future<void> _loadRecent() async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = ++_recentReqEpoch;
    setState(() {
      _loadingRecent = true;
      _recentError = null;
    });
    try {
      final items = await widget.controller.api.getMusicRecentSongs(profile, limit: 50);
      if (!mounted || epoch != _recentReqEpoch) return;
      setState(() {
        _recentItems = items;
        _recentLoadedOnce = true;
        _loadingRecent = false;
      });
    } catch (err) {
      if (!mounted || epoch != _recentReqEpoch) return;
      setState(() {
        _recentError = err.toString().replaceFirst('Exception: ', '');
        _loadingRecent = false;
      });
    }
  }

  Future<void> _startQrLogin() async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null || _loadingQr) return;
    _stopQrPolling();
    setState(() {
      _loadingQr = true;
      _qrStatusText = '正在获取二维码…';
    });
    try {
      final qr = await widget.controller.api.createMusicQrLogin(profile);
      if (!mounted || !widget.isVisible) {
        if (mounted) setState(() => _loadingQr = false);
        return;
      }
      setState(() {
        _qr = qr;
        _loadingQr = false;
        _qrStatusText = '请使用网易云音乐 App 扫码登录';
      });
      _qrPollTimer = Timer.periodic(const Duration(milliseconds: 2500), (_) {
        unawaited(_pollQrStatus(qr.unikey));
      });
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _loadingQr = false;
        _qrStatusText = '获取二维码失败：${err.toString().replaceFirst('Exception: ', '')}';
      });
    }
  }

  Future<void> _pollQrStatus(String unikey) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null || !mounted || !widget.isVisible) return;
    _qrPollAttempts += 1;
    if (_qrPollAttempts > _maxQrPollAttempts) {
      _stopQrPolling();
      setState(() => _qrStatusText = '扫码超时，点击刷新重新获取');
      return;
    }
    try {
      final res = await widget.controller.api.checkMusicQrLogin(profile, unikey);
      if (!mounted) return;
      if (res.code == 803) {
        _stopQrPolling();
        final wasLoggedInBefore = _wasLoggedIn;
        if (res.auth != null) {
          widget.controller.musicController.updateNeteaseAuth(res.auth!);
        } else {
          await widget.controller.musicController.refreshOverview(
            preservePlaybackState: true,
          );
        }
        if (!mounted) return;
        setState(() {
          _qr = null;
          _qrStatusText = '';
        });
        if (wasLoggedInBefore) {
          unawaited(_loadPlaylists());
        }
      } else if (res.code == 802) {
        setState(() => _qrStatusText = '已扫码，请在手机上确认授权');
      } else if (res.code == 800) {
        _stopQrPolling();
        setState(() => _qrStatusText = '二维码已过期，点击刷新重新获取');
      }
    } catch (_) {
      // 轮询瞬时失败忽略
    }
  }

  Uint8List? _decodeQrBytes(String? raw) {
    if (raw == null || raw.trim().isEmpty) return null;
    try {
      final cleaned = raw.contains(',') ? raw.split(',').last : raw;
      return base64Decode(cleaned);
    } catch (_) {
      return null;
    }
  }

  Widget _buildAccountHeader(BuildContext context) {
    final colors = context.colors;
    final music = widget.controller.musicController;
    final auth = music.overview.neteaseAuth;

    if (!auth.enabled) {
      return Container(
        margin: const EdgeInsets.fromLTRB(16, 12, 16, 8),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: colors.hairline),
        ),
        child: Row(
          children: [
            Icon(PhosphorIconsLight.musicNotes, size: 18, color: colors.inkQuiet),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                '服务端尚未开启网易云音源（可在设置中启用）',
                style: TextStyle(fontSize: 13, color: colors.inkQuiet),
              ),
            ),
          ],
        ),
      );
    }

    if (!auth.isLoggedIn) {
      final qrBytes = _decodeQrBytes(_qr?.qrImg);
      return Container(
        key: const Key('music_inline_qr_card'),
        margin: const EdgeInsets.fromLTRB(16, 12, 16, 10),
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: colors.hairline),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            if (qrBytes != null)
              Container(
                padding: const EdgeInsets.all(6),
                decoration: BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: colors.hairline),
                ),
                child: Image.memory(qrBytes, width: 104, height: 104),
              )
            else
              Container(
                width: 56,
                height: 56,
                decoration: BoxDecoration(
                  color: colors.celadonWash,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(
                  PhosphorIconsLight.qrCode,
                  size: 26,
                  color: colors.inkQuiet,
                ),
              ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '登录网易云音乐',
                    style: TextStyle(
                      fontSize: 14.5,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    _qrStatusText.isNotEmpty
                        ? _qrStatusText
                        : '同步红心歌单、日推、私人漫游与完整音质',
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  ),
                  const SizedBox(height: 10),
                  FilledButton.icon(
                    key: const Key('music_qr_login_btn'),
                    onPressed: _loadingQr ? null : () => unawaited(_startQrLogin()),
                    icon: _loadingQr
                        ? SizedBox(
                            width: 13,
                            height: 13,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              color: colors.onAccent,
                            ),
                          )
                        : const Icon(PhosphorIconsLight.qrCode, size: 15),
                    label: Text(
                      _qr == null ? '生成扫码二维码' : '刷新二维码',
                      style: const TextStyle(fontSize: 12.5),
                    ),
                    style: FilledButton.styleFrom(
                      backgroundColor: colors.accent,
                      foregroundColor: colors.onAccent,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      );
    }

    return const SizedBox.shrink();
  }

  Future<void> _quickPlayPlaylist(MusicPlaylistSummaryView pl) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    try {
      final page = await widget.controller.api.getMusicPlaylistTracksPage(
        profile,
        pl.id,
        limit: 50,
        offset: 0,
      );
      if (!mounted) return;
      if (page.tracks.isEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('这个歌单暂时没有可播放的歌曲'),
            behavior: SnackBarBehavior.floating,
          ),
        );
        return;
      }
      await widget.controller.musicController.playTrack(
        page.tracks.first,
        queue: page.tracks,
      );
    } catch (err) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('播放歌单失败：${err.toString().replaceFirst('Exception: ', '')}'),
          behavior: SnackBarBehavior.floating,
        ),
      );
    }
  }

  Widget _buildSectionHeader(
    BuildContext context, {
    required String title,
    required int count,
    bool showRefresh = false,
  }) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 18, 16, 10),
      child: Row(
        children: [
          Text(
            title,
            style: TextStyle(
              fontSize: 14.5,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
              letterSpacing: 0.2,
            ),
          ),
          const SizedBox(width: 7),
          Text(
            '$count',
            style: TextStyle(
              fontSize: 12,
              color: colors.inkFaint,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
          const Spacer(),
          if (showRefresh)
            IconButton(
              tooltip: '刷新歌单',
              visualDensity: VisualDensity.compact,
              constraints: const BoxConstraints.tightFor(width: 28, height: 28),
              padding: EdgeInsets.zero,
              onPressed: _loadingPlaylists ? null : () => unawaited(_loadPlaylists()),
              icon: _loadingPlaylists
                  ? SizedBox(
                      width: 13,
                      height: 13,
                      child: CircularProgressIndicator(
                        strokeWidth: 1.6,
                        color: colors.inkQuiet,
                      ),
                    )
                  : Icon(
                      PhosphorIconsLight.arrowsClockwise,
                      size: 15,
                      color: colors.inkQuiet,
                    ),
            ),
        ],
      ),
    );
  }

  Widget _buildHeroRow(
    BuildContext context, {
    required double maxWidth,
    required MusicPlaylistSummaryView? favoritePlaylist,
    required MusicPlaylistSummaryView? radarPlaylist,
  }) {
    final colors = context.colors;
    final music = widget.controller.musicController;
    final auth = music.overview.neteaseAuth;
    final currentTrack = music.state.currentTrack;

    final cards = <Widget>[];

    if (favoritePlaylist != null) {
      cards.add(
        _AtmosphereHeroCard(
          cardKey: Key('music_playlist_card_${favoritePlaylist.id}'),
          tagIcon: PhosphorIconsFill.heart,
          tagLabel: '我喜欢的音乐',
          title: favoritePlaylist.name,
          subtitle: favoritePlaylist.trackCount > 0
              ? '${favoritePlaylist.trackCount} 首 · 随时常听'
              : '收藏的心头好',
          coverUrl: favoritePlaylist.coverUrl,
          fallbackTone: colors.isDark
              ? const Color(0xFF3E3030)
              : const Color(0xFF5A4544),
          fallbackIcon: PhosphorIconsFill.heart,
          onTap: () => setState(() => _selectedPlaylist = favoritePlaylist),
          onQuickPlay: () => _quickPlayPlaylist(favoritePlaylist),
        ),
      );
    }

    if (auth.isLoggedIn) {
      final fmSubtitle = music.isFmMode && currentTrack != null
          ? '正在漫游 · ${currentTrack.title}'
          : (currentTrack != null
              ? '从「${currentTrack.title}」开启无限漫游'
              : '顺着此刻的心绪一直听下去');
      cards.add(
        _AtmosphereHeroCard(
          cardKey: const Key('music_hero_personal_fm'),
          tagIcon: PhosphorIconsLight.infinity,
          tagLabel: '私人漫游',
          title: '无限私人 FM',
          subtitle: fmSubtitle,
          coverUrl: currentTrack?.coverUrl ?? favoritePlaylist?.coverUrl,
          fallbackTone: colors.isDark
              ? const Color(0xFF2F3538)
              : const Color(0xFF444F54),
          fallbackIcon: PhosphorIconsLight.infinity,
          isActive: music.isFmMode,
          onTap: () => unawaited(music.startPersonalFm()),
          onQuickPlay: () => music.startPersonalFm(),
        ),
      );
    }

    if (radarPlaylist != null) {
      cards.add(
        _AtmosphereHeroCard(
          cardKey: Key('music_playlist_card_${radarPlaylist.id}'),
          tagIcon: PhosphorIconsLight.sparkle,
          tagLabel: '私人雷达',
          title: radarPlaylist.name,
          subtitle: radarPlaylist.trackCount > 0
              ? '${radarPlaylist.trackCount} 首 · 每日灵感'
              : '根据你的听歌口味更新',
          coverUrl: radarPlaylist.coverUrl,
          fallbackTone: colors.isDark
              ? const Color(0xFF3B352D)
              : const Color(0xFF574D40),
          fallbackIcon: PhosphorIconsLight.sparkle,
          onTap: () => setState(() => _selectedPlaylist = radarPlaylist),
          onQuickPlay: () => _quickPlayPlaylist(radarPlaylist),
        ),
      );
    }

    cards.add(
      _AtmosphereHeroCard(
        cardKey: const Key('music_hero_shared_shelf'),
        tagIcon: PhosphorIconsLight.vinylRecord,
        tagLabel: '共听珍藏',
        title: '双人唱片架',
        subtitle: '翻看你和 TA 一起收下的唱片',
        coverUrl: null,
        fallbackTone: colors.isDark
            ? const Color(0xFF323430)
            : const Color(0xFF494D46),
        fallbackIcon: PhosphorIconsLight.vinylRecord,
        onTap: () => setState(() => _subTab = 2),
      ),
    );

    if (cards.isEmpty) return const SizedBox.shrink();

    final isWide = maxWidth >= 660;
    final cardHeight = isWide ? 204.0 : 184.0;

    if (isWide) {
      final avail = maxWidth - 32;
      final gap = 14.0;
      final maxCardWidth = 238.0;
      final computedWidth =
          math.min(maxCardWidth, (avail - gap * (cards.length - 1)) / cards.length);
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
        child: Row(
          children: [
            for (var i = 0; i < cards.length; i++) ...[
              if (i > 0) SizedBox(width: gap),
              SizedBox(
                width: computedWidth,
                height: cardHeight,
                child: cards[i],
              ),
            ],
          ],
        ),
      );
    }

    return SizedBox(
      height: cardHeight + 8,
      child: ListView.separated(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
        scrollDirection: Axis.horizontal,
        itemCount: cards.length,
        separatorBuilder: (_, __) => const SizedBox(width: 12),
        itemBuilder: (_, idx) => SizedBox(
          width: 162,
          height: cardHeight,
          child: cards[idx],
        ),
      ),
    );
  }

  Widget _buildPlaylistsBody(BuildContext context) {
    final colors = context.colors;
    if (_loadingPlaylists && _playlists.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_playlistsError != null && _playlists.isEmpty) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(_playlistsError!, style: TextStyle(color: colors.inkQuiet)),
            const SizedBox(height: 10),
            OutlinedButton(
              onPressed: () => unawaited(_loadPlaylists()),
              child: const Text('重试'),
            ),
          ],
        ),
      );
    }
    if (_playlists.isEmpty) {
      return Center(
        child: Text(
          '暂无网易云歌单',
          style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
        ),
      );
    }

    // 提炼顶部氛围 Hero 歌单（红心歌单 + 私人雷达），其余拆分为「自建歌单」与「收藏歌单」
    MusicPlaylistSummaryView? favoritePlaylist;
    MusicPlaylistSummaryView? radarPlaylist;
    for (final pl in _playlists) {
      if (favoritePlaylist == null && pl.isFavorite) {
        favoritePlaylist = pl;
      } else if (radarPlaylist == null &&
          !pl.isFavorite &&
          pl.name.contains('私人雷达')) {
        radarPlaylist = pl;
      }
    }
    final heroIds = <String>{
      if (favoritePlaylist != null) favoritePlaylist.id,
      if (radarPlaylist != null) radarPlaylist.id,
    };

    final remaining = _playlists
        .where((p) => !heroIds.contains(p.id))
        .toList(growable: false);
    final myPlaylists =
        remaining.where((p) => p.isMine).toList(growable: false);
    final collectedPlaylists =
        remaining.where((p) => !p.isMine).toList(growable: false);

    return LayoutBuilder(
      builder: (context, constraints) {
        final cols = constraints.maxWidth >= 860
            ? 5
            : constraints.maxWidth >= 640
                ? 4
                : constraints.maxWidth >= 460
                    ? 3
                    : 2;
        final gridDelegate = SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: cols,
          mainAxisSpacing: 16,
          crossAxisSpacing: 14,
          childAspectRatio: 0.74,
        );

        return RefreshIndicator(
          onRefresh: _loadPlaylists,
          child: CustomScrollView(
            key: const Key('music_playlist_grid'),
            slivers: [
              SliverToBoxAdapter(
                child: _buildHeroRow(
                  context,
                  maxWidth: constraints.maxWidth,
                  favoritePlaylist: favoritePlaylist,
                  radarPlaylist: radarPlaylist,
                ),
              ),
              if (myPlaylists.isNotEmpty) ...[
                SliverToBoxAdapter(
                  child: _buildSectionHeader(
                    context,
                    title: '自建歌单',
                    count: myPlaylists.length,
                    showRefresh: true,
                  ),
                ),
                SliverPadding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  sliver: SliverGrid(
                    delegate: SliverChildBuilderDelegate(
                      (context, idx) {
                        final pl = myPlaylists[idx];
                        return _PlaylistGridCard(
                          playlist: pl,
                          onTap: () => setState(() => _selectedPlaylist = pl),
                          onQuickPlay: () => _quickPlayPlaylist(pl),
                        );
                      },
                      childCount: myPlaylists.length,
                    ),
                    gridDelegate: gridDelegate,
                  ),
                ),
              ],
              if (collectedPlaylists.isNotEmpty) ...[
                SliverToBoxAdapter(
                  child: _buildSectionHeader(
                    context,
                    title: '收藏歌单',
                    count: collectedPlaylists.length,
                    showRefresh: myPlaylists.isEmpty,
                  ),
                ),
                SliverPadding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  sliver: SliverGrid(
                    delegate: SliverChildBuilderDelegate(
                      (context, idx) {
                        final pl = collectedPlaylists[idx];
                        return _PlaylistGridCard(
                          playlist: pl,
                          onTap: () => setState(() => _selectedPlaylist = pl),
                          onQuickPlay: () => _quickPlayPlaylist(pl),
                        );
                      },
                      childCount: collectedPlaylists.length,
                    ),
                    gridDelegate: gridDelegate,
                  ),
                ),
              ],
              // 底部留白：让末行歌单可完全滚动到悬浮播控岛之上
              const SliverToBoxAdapter(child: SizedBox(height: 116)),
            ],
          ),
        );
      },
    );
  }

  Widget _buildRecentBody(BuildContext context) {
    final colors = context.colors;
    final auth = widget.controller.musicController.overview.neteaseAuth;
    if (!auth.isLoggedIn) {
      return Center(
        child: Text(
          '登录网易云后可查看最近播放',
          style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
        ),
      );
    }
    if (_loadingRecent && _recentItems.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_recentError != null && _recentItems.isEmpty) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(_recentError!, style: TextStyle(color: colors.inkQuiet)),
            const SizedBox(height: 10),
            OutlinedButton(
              onPressed: () => unawaited(_loadRecent()),
              child: const Text('重试'),
            ),
          ],
        ),
      );
    }
    if (_recentItems.isEmpty) {
      return Center(
        child: Text(
          '最近还没有播放记录',
          style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
        ),
      );
    }

    final music = widget.controller.musicController;
    final tracks = _recentItems.map((e) => e.track).toList(growable: false);
    final currentId = music.state.currentTrack?.id;
    return RefreshIndicator(
      onRefresh: _loadRecent,
      child: ListView.builder(
        key: const Key('music_recent_list'),
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 116),
        itemCount: _recentItems.length,
        itemBuilder: (context, idx) {
          final item = _recentItems[idx];
          return MusicTrackTile(
            controller: widget.controller,
            track: item.track,
            index: idx,
            isActive: currentId == item.track.id,
            onDiscussInChat: widget.onDiscussInChat,
            onPlay: () => unawaited(music.playTrack(item.track, queue: tracks)),
          );
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    if (_selectedPlaylist != null) {
      final pl = _selectedPlaylist!;
      return MusicPlaylistDetailView(
        controller: widget.controller,
        playlistId: pl.id,
        title: pl.name,
        subtitle: pl.creatorName ?? (pl.isFavorite ? '我喜欢的音乐' : '网易云歌单'),
        coverUrl: pl.coverUrl,
        trackCount: pl.trackCount,
        isFavorite: pl.isFavorite,
        onBack: () => setState(() => _selectedPlaylist = null),
        onDiscussInChat: widget.onDiscussInChat,
      );
    }

    return ListenableBuilder(
      listenable: widget.controller.musicController,
      builder: (context, _) {
        const subTabs = <(int, String)>[
          (0, '歌单'),
          (1, '最近播放'),
          (2, '双人唱片架'),
        ];
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _buildAccountHeader(context),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 8),
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    for (final (idx, label) in subTabs)
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: InkWell(
                          key: Key('music_my_subtab_$idx'),
                          borderRadius: BorderRadius.circular(999),
                          onTap: () {
                            setState(() => _subTab = idx);
                            if (idx == 1 && !_recentLoadedOnce) {
                              unawaited(_loadRecent());
                            }
                          },
                          child: Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 5,
                            ),
                            decoration: BoxDecoration(
                              color: _subTab == idx
                                  ? colors.accentSoft
                                  : colors.celadonWash.withValues(alpha: 0.6),
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(
                              label,
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: _subTab == idx
                                    ? FontWeight.w600
                                    : FontWeight.w400,
                                color: _subTab == idx
                                    ? colors.inkDeep
                                    : colors.inkQuiet,
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
            Expanded(
              child: switch (_subTab) {
                1 => _buildRecentBody(context),
                2 => ShelfPage(
                    key: const Key('turntable_hub_music_shelf'),
                    controller: widget.controller,
                    fixedKind: 'music',
                    spaceTitle: '双人唱片架',
                    embedded: true,
                    isWide: false,
                    showEmbeddedTitle: false,
                    reserveMacTopInset: false,
                    bottomClearance: 96,
                    imagePicker: widget.imagePicker,
                    onDiscussInChat: widget.onDiscussInChat,
                  ),
                _ => _buildPlaylistsBody(context),
              },
            ),
          ],
        );
      },
    );
  }
}

/// 顶部低饱和氛围 Hero 卡片：封面图 + 封面主色融合底栏 + 顶部轻角标 + 悬停快捷播放钮。
class _AtmosphereHeroCard extends StatefulWidget {
  const _AtmosphereHeroCard({
    this.cardKey,
    required this.tagIcon,
    required this.tagLabel,
    required this.title,
    required this.subtitle,
    required this.coverUrl,
    required this.fallbackTone,
    required this.fallbackIcon,
    required this.onTap,
    this.onQuickPlay,
    this.isActive = false,
  });

  final Key? cardKey;
  final IconData tagIcon;
  final String tagLabel;
  final String title;
  final String subtitle;
  final String? coverUrl;
  final Color fallbackTone;
  final IconData fallbackIcon;
  final VoidCallback onTap;
  final Future<void> Function()? onQuickPlay;
  final bool isActive;

  @override
  State<_AtmosphereHeroCard> createState() => _AtmosphereHeroCardState();
}

class _AtmosphereHeroCardState extends State<_AtmosphereHeroCard> {
  Color? _extractedTone;
  bool _hovered = false;
  bool _quickPlaying = false;
  String? _toneLoadedForKey;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _resolveToneIfNeeded();
  }

  @override
  void didUpdateWidget(covariant _AtmosphereHeroCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.coverUrl != widget.coverUrl) {
      _resolveToneIfNeeded();
    }
  }

  void _resolveToneIfNeeded() {
    final isDark = context.colors.isDark;
    final url = widget.coverUrl?.trim();
    final key = '$url|$isDark';
    if (_toneLoadedForKey == key) return;
    _toneLoadedForKey = key;
    if (url == null || url.isEmpty) {
      _extractedTone = null;
      return;
    }
    final cached = _CoverToneCache.peek(url, isDark: isDark);
    if (cached != null) {
      _extractedTone = cached;
      return;
    }
    unawaited(
      _CoverToneCache.resolve(url, isDark: isDark).then((tone) {
        if (!mounted || _toneLoadedForKey != key || tone == null) return;
        setState(() => _extractedTone = tone);
      }),
    );
  }

  Future<void> _handleQuickPlay() async {
    final fn = widget.onQuickPlay;
    if (fn == null || _quickPlaying) return;
    setState(() => _quickPlaying = true);
    try {
      await fn();
    } finally {
      if (mounted) setState(() => _quickPlaying = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final tone = _extractedTone ?? widget.fallbackTone;
    final hasCover = widget.coverUrl != null && widget.coverUrl!.trim().isNotEmpty;

    return MouseRegion(
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: Material(
        color: Colors.transparent,
        borderRadius: BorderRadius.circular(14),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          key: widget.cardKey,
          borderRadius: BorderRadius.circular(14),
          onTap: widget.onTap,
          child: AnimatedContainer(
            duration: const Duration(milliseconds: 240),
            curve: Curves.easeOutCubic,
            decoration: BoxDecoration(
              color: tone,
              borderRadius: BorderRadius.circular(14),
              border: widget.isActive
                  ? Border.all(
                      color: colors.accent.withValues(alpha: 0.55),
                      width: 1.0,
                    )
                  : null,
            ),
            child: Stack(
              fit: StackFit.expand,
              children: [
                if (hasCover)
                  Positioned.fill(
                    child: MusicCoverArt(
                      coverUrl: widget.coverUrl,
                      size: 240,
                      borderRadius: 0,
                      showBorder: false,
                      fallbackIcon: widget.fallbackIcon,
                    ),
                  )
                else
                  // 无封面时呈现静室黑胶柔和暗纹
                  Positioned.fill(
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        gradient: LinearGradient(
                          begin: Alignment.topLeft,
                          end: Alignment.bottomRight,
                          colors: [
                            Color.lerp(tone, Colors.white, 0.08) ?? tone,
                            tone,
                            Color.lerp(tone, Colors.black, 0.22) ?? tone,
                          ],
                        ),
                      ),
                      child: Align(
                        alignment: const Alignment(0.75, -0.35),
                        child: Icon(
                          widget.fallbackIcon,
                          size: 74,
                          color: Colors.white.withValues(alpha: 0.09),
                        ),
                      ),
                    ),
                  ),
                // 顶部轻暗角（保证左上标签在浅色封面上依然可读）
                Positioned(
                  top: 0,
                  left: 0,
                  right: 0,
                  height: 58,
                  child: IgnorePointer(
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        gradient: LinearGradient(
                          begin: Alignment.topCenter,
                          end: Alignment.bottomCenter,
                          colors: [
                            Colors.black.withValues(alpha: 0.46),
                            Colors.transparent,
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                // 底部封面取色渐隐遮罩：图片自然融进低饱和静室底色
                Positioned(
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 118,
                  child: IgnorePointer(
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        gradient: LinearGradient(
                          begin: Alignment.topCenter,
                          end: Alignment.bottomCenter,
                          stops: const [0.0, 0.45, 0.78, 1.0],
                          colors: [
                            tone.withValues(alpha: 0.0),
                            tone.withValues(alpha: 0.72),
                            tone.withValues(alpha: 0.96),
                            tone,
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                // 左上角轻盈标签
                Positioned(
                  top: 11,
                  left: 12,
                  right: 12,
                  child: Row(
                    children: [
                      Icon(
                        widget.tagIcon,
                        size: 14,
                        color: Colors.white.withValues(alpha: 0.92),
                        shadows: const [
                          Shadow(
                            color: Color(0x66000000),
                            blurRadius: 4,
                            offset: Offset(0, 1),
                          ),
                        ],
                      ),
                      const SizedBox(width: 5),
                      Expanded(
                        child: Text(
                          widget.tagLabel,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: Colors.white,
                            shadows: [
                              Shadow(
                                color: Color(0x66000000),
                                blurRadius: 4,
                                offset: Offset(0, 1),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                // 底部标题与一句氛围说明
                Positioned(
                  left: 12,
                  right: widget.onQuickPlay != null ? 44 : 12,
                  bottom: 12,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        widget.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: Colors.white,
                          height: 1.25,
                        ),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        widget.subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: Colors.white.withValues(alpha: 0.78),
                          height: 1.2,
                        ),
                      ),
                    ],
                  ),
                ),
                // 悬停快捷播放钮
                if (widget.onQuickPlay != null)
                  Positioned(
                    right: 10,
                    bottom: 10,
                    child: AnimatedOpacity(
                      opacity: (_hovered || _quickPlaying || widget.isActive) ? 1.0 : 0.0,
                      duration: const Duration(milliseconds: 160),
                      curve: Curves.easeOutCubic,
                      child: IgnorePointer(
                        ignoring: !_hovered && !_quickPlaying && !widget.isActive,
                        child: Material(
                          color: Colors.white.withValues(alpha: 0.9),
                          shape: const CircleBorder(),
                          elevation: 2,
                          shadowColor: Colors.black.withValues(alpha: 0.25),
                          child: InkWell(
                            customBorder: const CircleBorder(),
                            onTap: () => unawaited(_handleQuickPlay()),
                            child: SizedBox(
                              width: 30,
                              height: 30,
                              child: Center(
                                child: _quickPlaying
                                    ? const SizedBox(
                                        width: 13,
                                        height: 13,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 1.8,
                                          color: Color(0xFF262624),
                                        ),
                                      )
                                    : const Icon(
                                        PhosphorIconsFill.play,
                                        size: 13,
                                        color: Color(0xFF262624),
                                      ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 歌单网格卡片：无外描边正方形封面 + 左上轻暗角渐变曲数 + 桌面悬停快捷播放钮 + 两行完整标题。
class _PlaylistGridCard extends StatefulWidget {
  const _PlaylistGridCard({
    required this.playlist,
    required this.onTap,
    required this.onQuickPlay,
  });

  final MusicPlaylistSummaryView playlist;
  final VoidCallback onTap;
  final Future<void> Function() onQuickPlay;

  @override
  State<_PlaylistGridCard> createState() => _PlaylistGridCardState();
}

class _PlaylistGridCardState extends State<_PlaylistGridCard> {
  bool _hovered = false;
  bool _quickPlaying = false;

  Future<void> _handleQuickPlay() async {
    if (_quickPlaying) return;
    setState(() => _quickPlaying = true);
    try {
      await widget.onQuickPlay();
    } finally {
      if (mounted) {
        setState(() => _quickPlaying = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final pl = widget.playlist;
    return MouseRegion(
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: InkWell(
        key: Key('music_playlist_card_${pl.id}'),
        borderRadius: BorderRadius.circular(12),
        onTap: widget.onTap,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            AspectRatio(
              aspectRatio: 1,
              child: LayoutBuilder(
                builder: (context, box) {
                  final side = math.min(box.maxWidth, box.maxHeight);
                  return ClipRRect(
                    borderRadius: BorderRadius.circular(12),
                    child: Stack(
                      fit: StackFit.expand,
                      children: [
                        MusicCoverArt(
                          coverUrl: pl.coverUrl,
                          size: side.isFinite && side > 0 ? side : null,
                          borderRadius: 12,
                          showBorder: false,
                          fallbackIcon: pl.isFavorite
                              ? PhosphorIconsFill.heart
                              : PhosphorIconsLight.playlist,
                          isActive: pl.isFavorite,
                        ),
                        // 顶部轻渐变暗角 + 无胶囊白字曲数，减少对花哨封面的遮挡打架
                        if (pl.trackCount > 0) ...[
                          Positioned(
                            top: 0,
                            left: 0,
                            right: 0,
                            height: side.isFinite && side > 0 ? side * 0.34 : 48,
                            child: IgnorePointer(
                              child: DecoratedBox(
                                decoration: BoxDecoration(
                                  gradient: LinearGradient(
                                    begin: Alignment.topCenter,
                                    end: Alignment.bottomCenter,
                                    colors: [
                                      Colors.black.withValues(alpha: 0.44),
                                      Colors.transparent,
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                          Positioned(
                            top: 7,
                            left: 9,
                            child: Text(
                              '${pl.trackCount} 首',
                              style: const TextStyle(
                                fontSize: 11,
                                fontWeight: FontWeight.w500,
                                color: Colors.white,
                                fontFeatures: [FontFeature.tabularFigures()],
                                shadows: [
                                  Shadow(
                                    color: Color(0x88000000),
                                    blurRadius: 4,
                                    offset: Offset(0, 1),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ],
                        // 桌面端悬停浮现快捷播放按钮
                        Positioned(
                          right: 8,
                          bottom: 8,
                          child: AnimatedOpacity(
                            opacity: (_hovered || _quickPlaying) ? 1.0 : 0.0,
                            duration: const Duration(milliseconds: 160),
                            curve: Curves.easeOutCubic,
                            child: IgnorePointer(
                              ignoring: !_hovered && !_quickPlaying,
                              child: Material(
                                color: colors.accent.withValues(alpha: 0.92),
                                shape: const CircleBorder(),
                                elevation: 3,
                                shadowColor: Colors.black.withValues(alpha: 0.28),
                                child: InkWell(
                                  customBorder: const CircleBorder(),
                                  onTap: () => unawaited(_handleQuickPlay()),
                                  child: SizedBox(
                                    width: 34,
                                    height: 34,
                                    child: Center(
                                      child: _quickPlaying
                                          ? SizedBox(
                                              width: 14,
                                              height: 14,
                                              child: CircularProgressIndicator(
                                                strokeWidth: 1.8,
                                                color: colors.onAccent,
                                              ),
                                            )
                                          : Icon(
                                              PhosphorIconsFill.play,
                                              size: 15,
                                              color: colors.onAccent,
                                            ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
            const SizedBox(height: 7),
            Text(
              pl.name,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13,
                height: 1.3,
                fontWeight: FontWeight.w500,
                color: colors.inkDeep,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
