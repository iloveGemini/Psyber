import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/music/music_controller.dart';
import '../../core/state/app_controller.dart';
import '../../shared/qr_code_view.dart';
import '../../shared/theme.dart';
import 'music_cover_art.dart';

/// 展开温暖信纸风格的内置唱片与伴生声景抽屉（桌面双栏弹窗 / 移动端底部滑层）。
Future<void> showMusicDrawerSheet(
  BuildContext context, {
  required AppController controller,
  VoidCallback? onOpenTurntable,
  bool showOpenTurntable = true,
}) {
  void handleOpenTurntable(BuildContext sheetCtx) {
    Navigator.of(sheetCtx).pop();
    if (onOpenTurntable != null) {
      onOpenTurntable();
    } else {
      controller.requestNavigateToSpace('turntable');
    }
  }

  final isWide = MediaQuery.sizeOf(context).width >= 760;
  if (isWide) {
    return showDialog<void>(
      context: context,
      builder: (ctx) {
        final colors = ctx.colors;
        return Dialog(
          backgroundColor: colors.letterSurface,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(18),
            side: BorderSide(color: colors.hairline),
          ),
          clipBehavior: Clip.antiAlias,
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 820, maxHeight: 660),
            child: _MusicDrawerContent(
              appController: controller,
              isWide: true,
              onClose: () => Navigator.of(ctx).pop(),
              onOpenTurntable:
                  showOpenTurntable ? () => handleOpenTurntable(ctx) : null,
            ),
          ),
        );
      },
    );
  }
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: context.colors.letterSurface,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
    ),
    builder: (ctx) {
      return FractionallySizedBox(
        heightFactor: 0.90,
        child: SafeArea(
          top: false,
          child: _MusicDrawerContent(
            appController: controller,
            isWide: false,
            onClose: () => Navigator.of(ctx).pop(),
            onOpenTurntable:
                showOpenTurntable ? () => handleOpenTurntable(ctx) : null,
          ),
        ),
      );
    },
  );
}

enum _MusicTab {
  search,
  playlists,
  discover,
  account,
}

class _MusicDrawerContent extends StatefulWidget {
  const _MusicDrawerContent({
    required this.appController,
    required this.isWide,
    required this.onClose,
    this.onOpenTurntable,
  });

  final AppController appController;
  final bool isWide;
  final VoidCallback onClose;
  final VoidCallback? onOpenTurntable;

  @override
  State<_MusicDrawerContent> createState() => _MusicDrawerContentState();
}

class _MusicDrawerContentState extends State<_MusicDrawerContent> {
  final TextEditingController _searchController = TextEditingController();
  _MusicTab _tab = _MusicTab.search;
  String _searchSource = 'all';
  bool _loadingSearch = false;
  bool _loadingPlaylists = false;
  bool _loadingDiscover = false;
  int _searchGen = 0;
  int _playlistsGen = 0;
  int _playlistTracksGen = 0;
  int _discoverGen = 0;
  List<MusicTrackView> _searchResults = const <MusicTrackView>[];
  List<MusicPlaylistSummaryView> _playlists = const <MusicPlaylistSummaryView>[];
  String? _selectedPlaylistId;
  List<MusicTrackView> _playlistTracks = const <MusicTrackView>[];
  List<MusicTrackView> _recommendTracks = const <MusicTrackView>[];

  double? _draggingPositionSec;
  MusicQrView? _qr;
  String _qrStatusText = '';
  bool _qrBusy = false;
  bool _savingQuality = false;
  Timer? _qrPollTimer;

  static const List<(String, String, String)> _neteaseQualityOptions = [
    ('standard', '标准', '128k · 起播最快'),
    ('exhigh', '极高', '320k · 默认均衡'),
    ('lossless', '无损', 'FLAC · 需 VIP'),
    ('hires', 'Hi-Res', '高解析 · 需 VIP'),
    ('jyeffect', '高清臻音', 'Spatial Audio · 需 VIP'),
    ('jymaster', '超清母带', '母带级 · 需 VIP'),
  ];

  MusicController get _music => widget.appController.musicController;
  ConnectionProfile? get _profile => widget.appController.profileNotifier.value;

  MusicPlaylistSummaryView? get _selectedPlaylist {
    final pid = _selectedPlaylistId;
    if (pid == null) return null;
    for (final p in _playlists) {
      if (p.id == pid) return p;
    }
    return null;
  }

  @override
  void initState() {
    super.initState();
    _music.addListener(_onMusicChanged);
    unawaited(_music.refreshOverview());
  }

  @override
  void dispose() {
    _qrPollTimer?.cancel();
    _music.removeListener(_onMusicChanged);
    _searchController.dispose();
    super.dispose();
  }

  void _onMusicChanged() {
    if (mounted) setState(() {});
  }

  String _formatBriefError(Object err) {
    final text = err.toString().replaceFirst('Exception: ', '').trim();
    return text.length > 90 ? '${text.substring(0, 90)}…' : text;
  }

  Future<void> _runSearch() async {
    final profile = _profile;
    final query = _searchController.text.trim();
    if (profile == null) return;
    final gen = ++_searchGen;
    _music.clearError();
    setState(() => _loadingSearch = true);
    try {
      final results = await widget.appController.api.searchMusic(
        profile,
        query: query,
        source: _searchSource,
      );
      if (!mounted || gen != _searchGen) return;
      setState(() => _searchResults = results);
    } catch (err) {
      if (mounted && gen == _searchGen) {
        _music.reportError('搜歌失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted && gen == _searchGen) {
        setState(() => _loadingSearch = false);
      }
    }
  }

  Future<void> _loadPlaylists() async {
    final profile = _profile;
    if (profile == null) return;
    final gen = ++_playlistsGen;
    _music.clearError();
    setState(() => _loadingPlaylists = true);
    try {
      final lists = await widget.appController.api.getMusicPlaylists(profile);
      if (!mounted || gen != _playlistsGen) return;
      setState(() {
        _playlists = lists;
        if (_selectedPlaylistId != null &&
            !lists.any((p) => p.id == _selectedPlaylistId)) {
          _selectedPlaylistId = null;
          _playlistTracks = const <MusicTrackView>[];
        }
      });
    } catch (err) {
      if (mounted && gen == _playlistsGen) {
        _music.reportError('加载歌单失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted && gen == _playlistsGen) {
        setState(() => _loadingPlaylists = false);
      }
    }
  }

  Future<void> _openPlaylist(String playlistId) async {
    final profile = _profile;
    if (profile == null) return;
    final gen = ++_playlistTracksGen;
    _music.clearError();
    setState(() {
      _selectedPlaylistId = playlistId;
      _playlistTracks = const <MusicTrackView>[];
      _loadingPlaylists = true;
    });
    try {
      final tracks = await widget.appController.api.getMusicPlaylistTracks(
        profile,
        playlistId,
      );
      if (!mounted ||
          gen != _playlistTracksGen ||
          _selectedPlaylistId != playlistId) {
        return;
      }
      setState(() => _playlistTracks = tracks);
    } catch (err) {
      if (mounted &&
          gen == _playlistTracksGen &&
          _selectedPlaylistId == playlistId) {
        _music.reportError('读取歌单曲目失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted && gen == _playlistTracksGen) {
        setState(() => _loadingPlaylists = false);
      }
    }
  }

  Future<void> _loadDiscover() async {
    final profile = _profile;
    if (profile == null) return;
    final gen = ++_discoverGen;
    setState(() => _loadingDiscover = true);
    try {
      final recommend = await widget.appController.api
          .getMusicRecommend(profile)
          .catchError((_) => const <MusicTrackView>[]);
      if (!mounted || gen != _discoverGen) return;
      setState(() => _recommendTracks = recommend);
    } finally {
      if (mounted && gen == _discoverGen) {
        setState(() => _loadingDiscover = false);
      }
    }
  }

  Future<void> _startIntelligenceMode() async {
    final cur = _music.state.currentTrack;
    // 心动模式仅支持网易云歌单，绝不把排在首位的 local:all 传给网易云接口
    String pid = '';
    if (_selectedPlaylistId != null) {
      for (final p in _playlists) {
        if (p.id == _selectedPlaylistId && p.source == 'netease') {
          pid = p.id;
          break;
        }
      }
    }
    if (pid.isEmpty) {
      for (final p in _playlists) {
        if (p.source == 'netease') {
          pid = p.id;
          break;
        }
      }
    }
    if (cur == null || pid.isEmpty) return;
    await _music.startIntelligenceMode(playlistId: pid, seedTrack: cur);
  }

  Future<void> _startQrLogin() async {
    final profile = _profile;
    if (profile == null) return;
    _qrPollTimer?.cancel();
    setState(() {
      _qrBusy = true;
      _qrStatusText = '正在生成二维码…';
    });
    try {
      final qr = await widget.appController.api.createMusicQrLogin(profile);
      if (!mounted) return;
      setState(() {
        _qr = qr;
        _qrBusy = false;
        _qrStatusText = '请使用网易云音乐 App 扫码确认';
      });
      _qrPollTimer = Timer.periodic(
        const Duration(seconds: 2),
        (_) => unawaited(_pollQrStatus()),
      );
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _qrBusy = false;
        _qrStatusText = '生成二维码失败：$err';
      });
    }
  }

  Future<void> _pollQrStatus() async {
    final profile = _profile;
    final qr = _qr;
    if (profile == null || qr == null || !mounted) return;
    try {
      final check = await widget.appController.api.checkMusicQrLogin(
        profile,
        qr.unikey,
      );
      if (!mounted) return;
      setState(() => _qrStatusText = check.message);
      if (check.code == 803) {
        _qrPollTimer?.cancel();
        _qr = null;
        if (check.auth != null) {
          _music.updateNeteaseAuth(check.auth!);
        } else {
          unawaited(_music.refreshOverview());
        }
        unawaited(_loadPlaylists());
      } else if (check.code == 800) {
        _qrPollTimer?.cancel();
      }
    } catch (_) {
      // 网络瞬时失败保留轮询
    }
  }

  void _selectTab(_MusicTab tab) {
    setState(() => _tab = tab);
    if (tab == _MusicTab.playlists && _playlists.isEmpty) {
      unawaited(_loadPlaylists());
    } else if (tab == _MusicTab.discover && _recommendTracks.isEmpty) {
      unawaited(_loadDiscover());
    }
  }

  String _formatDuration(double seconds) {
    if (!seconds.isFinite || seconds <= 0) return '0:00';
    final total = seconds.round();
    final min = total ~/ 60;
    final sec = total % 60;
    return '$min:${sec.toString().padLeft(2, '0')}';
  }

  String _noiseName(String slug) {
    return switch (slug) {
      'breeze' => '微风',
      'coffee' => '咖啡馆',
      _ => '雨声',
    };
  }

  String _playModeLabel(String mode) {
    return switch (mode) {
      'loop' => '循环',
      'random' => '随机',
      'single' => '单曲',
      _ => '顺序',
    };
  }

  String _qualityLabel(String slug) {
    for (final opt in _neteaseQualityOptions) {
      if (opt.$1 == slug) return opt.$2;
    }
    return switch (slug) {
      'higher' => '较高',
      'sky' => '沉浸环绕',
      _ => '极高',
    };
  }

  Future<void> _selectNeteaseQuality(String quality) async {
    if (_savingQuality || quality == _music.neteaseQuality) return;
    setState(() => _savingQuality = true);
    try {
      final saved = await widget.appController.patchSettings({
        'music': {'neteaseQuality': quality},
      });
      if (!mounted) return;
      if (saved != null) {
        await _music.updateNeteaseQuality(quality);
      } else {
        _music.reportError('保存音质档位失败，请检查网络连接');
      }
    } catch (err) {
      if (mounted) {
        _music.reportError('切换音质失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted) setState(() => _savingQuality = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final auth = _music.overview.neteaseAuth;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 12, 10, 10),
          child: Row(
            children: [
              Expanded(
                child: Row(
                  children: [
                    Icon(PhosphorIconsLight.vinylRecord, size: 20, color: colors.inkDeep),
                    const SizedBox(width: 8),
                    Flexible(
                      flex: 2,
                      child: Text(
                        '唱片与伴生声景',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: PsyberTheme.editorialSerif.copyWith(
                          fontSize: 17,
                          fontWeight: FontWeight.w500,
                          color: colors.inkDeep,
                        ),
                      ),
                    ),
                    if (_music.isRoaming) ...[
                      const SizedBox(width: 6),
                      Flexible(
                        flex: 1,
                        child: Container(
                          key: const Key('music_roaming_badge'),
                          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                          decoration: BoxDecoration(
                            color: colors.accent.withValues(alpha: 0.12),
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(color: colors.accent.withValues(alpha: 0.25)),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(PhosphorIconsLight.compass, size: 12, color: colors.accent),
                              const SizedBox(width: 4),
                              Flexible(
                                child: Text(
                                  _music.isFmMode ? '私人漫游中' : '心动模式中',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w500,
                                    color: colors.accent,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                    if (auth.isLoggedIn) ...[
                      const SizedBox(width: 6),
                      Flexible(
                        flex: 1,
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                          decoration: BoxDecoration(
                            color: colors.inkDeep.withValues(alpha: 0.06),
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 120),
                            child: Text(
                              auth.nickname?.isNotEmpty == true ? auth.nickname! : '网易云已登录',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              if (widget.onOpenTurntable != null)
                ValueListenableBuilder<SettingsSnapshot?>(
                  valueListenable: widget.appController.settingsNotifier,
                  builder: (context, settings, _) {
                    if (settings != null && !settings.hubEnabled) {
                      return const SizedBox.shrink();
                    }
                    return Padding(
                      padding: const EdgeInsets.only(left: 4),
                      child: TextButton.icon(
                        key: const Key('music_drawer_open_turntable_btn'),
                        onPressed: widget.onOpenTurntable,
                        style: TextButton.styleFrom(
                          padding: EdgeInsets.symmetric(
                            horizontal: widget.isWide ? 10 : 7,
                            vertical: 5,
                          ),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          foregroundColor: colors.inkQuiet,
                        ),
                        icon: const Icon(PhosphorIconsLight.vinylRecord, size: 15),
                        label: Text(
                          widget.isWide ? '打开唱片机' : '唱片机',
                          style: const TextStyle(fontSize: 12),
                        ),
                      ),
                    );
                  },
                ),
              const SizedBox(width: 2),
              IconButton(
                icon: const Icon(PhosphorIconsLight.x, size: 18),
                tooltip: '关闭',
                constraints: const BoxConstraints.tightFor(width: 36, height: 36),
                padding: EdgeInsets.zero,
                onPressed: widget.onClose,
              ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        if (widget.isWide)
          Expanded(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SizedBox(
                  width: 304,
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.fromLTRB(16, 14, 16, 18),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        _buildNowPlayingCard(colors, largeCover: true),
                        const SizedBox(height: 12),
                        _buildWhiteNoiseBar(colors),
                        if (_music.state.soundTrackMode == 'music' &&
                            _music.lyrics.isNotEmpty) ...[
                          const SizedBox(height: 12),
                          _buildLyricsCard(colors, maxVisibleLines: 6),
                        ],
                      ],
                    ),
                  ),
                ),
                VerticalDivider(width: 1, color: colors.hairline),
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (_music.errorMessage != null) _buildErrorBanner(colors),
                        _buildTabBar(colors),
                        const SizedBox(height: 12),
                        Expanded(
                          child: SingleChildScrollView(
                            padding: const EdgeInsets.only(bottom: 12),
                            child: _buildTabBody(colors),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          )
        else
          Expanded(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
              children: [
                if (_music.errorMessage != null) _buildErrorBanner(colors),
                _buildNowPlayingCard(colors, largeCover: false),
                const SizedBox(height: 12),
                _buildWhiteNoiseBar(colors),
                if (_music.state.soundTrackMode == 'music' && _music.lyrics.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  _buildLyricsCard(colors, maxVisibleLines: 4),
                ],
                const SizedBox(height: 14),
                _buildTabBar(colors),
                const SizedBox(height: 12),
                _buildTabBody(colors),
              ],
            ),
          ),
      ],
    );
  }

  Widget _buildErrorBanner(PsyberColors colors) {
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: colors.accent.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              _music.errorMessage!,
              style: TextStyle(fontSize: 12, color: colors.accent),
            ),
          ),
          IconButton(
            icon: const Icon(PhosphorIconsLight.x, size: 14),
            padding: EdgeInsets.zero,
            constraints: const BoxConstraints.tightFor(width: 24, height: 24),
            onPressed: _music.clearError,
          ),
        ],
      ),
    );
  }

  Widget _buildNowPlayingCard(PsyberColors colors, {required bool largeCover}) {
    final state = _music.state;
    final track = state.currentTrack;
    final isNoise = state.soundTrackMode == 'noise';
    final maxDur = _music.durationSec > 0
        ? _music.durationSec
        : (track?.durationSec ?? 0);
    final pos = (_draggingPositionSec ?? _music.positionSec)
        .clamp(0.0, maxDur > 0 ? maxDur : 999999.0);

    Widget buildQualityMenu() {
      return PopupMenuButton<String>(
        key: const Key('music_quality_quick_menu'),
        tooltip: '切换网易云音质',
        enabled: !_savingQuality,
        onSelected: (q) => unawaited(_selectNeteaseQuality(q)),
        itemBuilder: (ctx) => [
          for (final opt in _neteaseQualityOptions)
            PopupMenuItem<String>(
              value: opt.$1,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    opt.$1 == _music.neteaseQuality
                        ? PhosphorIconsFill.checkCircle
                        : PhosphorIconsLight.circle,
                    size: 14,
                    color: opt.$1 == _music.neteaseQuality
                        ? colors.accent
                        : colors.inkFaint,
                  ),
                  const SizedBox(width: 8),
                  Text(opt.$2, style: const TextStyle(fontSize: 13)),
                  const SizedBox(width: 6),
                  Text(
                    opt.$3,
                    style: TextStyle(fontSize: 11, color: colors.inkFaint),
                  ),
                ],
              ),
            ),
        ],
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
          decoration: BoxDecoration(
            color: colors.inkDeep.withValues(alpha: 0.06),
            borderRadius: BorderRadius.circular(8),
            border: Border.all(color: colors.hairline),
          ),
          child: Text(
            _qualityLabel(_music.neteaseQuality),
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w500,
              color: colors.inkQuiet,
            ),
          ),
        ),
      );
    }

    final showQuality = !isNoise && track != null && track.source == 'netease';
    final showLike = showQuality && _music.overview.neteaseAuth.isLoggedIn;

    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (largeCover) ...[
            Center(
              child: Stack(
                alignment: Alignment.bottomRight,
                children: [
                  MusicCoverArt(
                    key: const Key('music_now_playing_cover'),
                    coverUrl: isNoise ? null : track?.coverUrl,
                    size: 148,
                    borderRadius: 16,
                    fallbackIcon: isNoise
                        ? PhosphorIconsLight.cloudRain
                        : (track?.source == 'local'
                            ? PhosphorIconsLight.folderSimple
                            : PhosphorIconsLight.vinylRecord),
                    fallbackIconSize: 44,
                    isActive: _music.isPlaying,
                  ),
                  if (_music.isPlaying)
                    Container(
                      margin: const EdgeInsets.all(8),
                      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                      decoration: BoxDecoration(
                        color: colors.letterSurface.withValues(alpha: 0.9),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            PhosphorIconsLight.waveform,
                            size: 11,
                            color: colors.accent,
                          ),
                          const SizedBox(width: 3),
                          Text(
                            isNoise ? '声景中' : '播放中',
                            style: TextStyle(
                              fontSize: 10,
                              fontWeight: FontWeight.w500,
                              color: colors.inkDeep,
                            ),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 12),
            Text(
              isNoise
                  ? '环境白噪音 · ${_noiseName(state.activeNoiseTrack)}'
                  : (track?.title ?? '尚未选曲'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 15,
                fontWeight: FontWeight.w600,
                color: colors.inkDeep,
              ),
            ),
            const SizedBox(height: 3),
            Text(
              isNoise
                  ? (_music.isPlaying ? '原生声景持续合成中' : '点击播放开启环境白噪音')
                  : (track != null
                      ? '${track.artist}${track.album != null && track.album!.isNotEmpty ? ' · ${track.album}' : ''}'
                      : '搜索歌曲、逛逛歌单，或开启无限漫游'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: colors.inkQuiet),
            ),
            if (showQuality || showLike || _music.isFmMode) ...[
              const SizedBox(height: 8),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  if (showQuality) buildQualityMenu(),
                  if (showLike) ...[
                    const SizedBox(width: 6),
                    IconButton(
                      tooltip: _music.isCurrentLiked ? '取消红心' : '红心喜欢',
                      padding: EdgeInsets.zero,
                      constraints: const BoxConstraints.tightFor(width: 30, height: 30),
                      icon: Icon(
                        _music.isCurrentLiked
                            ? PhosphorIconsFill.heart
                            : PhosphorIconsLight.heart,
                        size: 17,
                        color: _music.isCurrentLiked ? colors.dangerInk : colors.inkQuiet,
                      ),
                      onPressed: () => _music.toggleLikeCurrent(),
                    ),
                  ],
                  if (_music.isFmMode && track != null) ...[
                    const SizedBox(width: 4),
                    IconButton(
                      tooltip: '不喜欢这首，切下一首漫游',
                      padding: EdgeInsets.zero,
                      constraints: const BoxConstraints.tightFor(width: 30, height: 30),
                      icon: Icon(
                        PhosphorIconsLight.trash,
                        size: 16,
                        color: colors.inkQuiet,
                      ),
                      onPressed: () => unawaited(_music.trashCurrentFmTrack()),
                    ),
                  ],
                ],
              ),
            ],
          ] else ...[
            Row(
              children: [
                MusicCoverArt(
                  key: const Key('music_now_playing_cover'),
                  coverUrl: isNoise ? null : track?.coverUrl,
                  size: 56,
                  borderRadius: 12,
                  fallbackIcon: isNoise
                      ? PhosphorIconsLight.cloudRain
                      : (track?.source == 'local'
                          ? PhosphorIconsLight.folderSimple
                          : PhosphorIconsLight.vinylRecord),
                  fallbackIconSize: 24,
                  isActive: _music.isPlaying,
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        isNoise
                            ? '环境白噪音 · ${_noiseName(state.activeNoiseTrack)}'
                            : (track?.title ?? '尚未选曲'),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        isNoise
                            ? (_music.isPlaying ? '原生声景持续合成中' : '点击播放开启环境白噪音')
                            : (track != null
                                ? '${track.artist}${track.album != null && track.album!.isNotEmpty ? ' · ${track.album}' : ''}'
                                : '搜索歌曲、逛逛歌单，或开启无限漫游'),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ],
                  ),
                ),
                if (showQuality) buildQualityMenu(),
                if (showLike)
                  IconButton(
                    tooltip: _music.isCurrentLiked ? '取消红心' : '红心喜欢',
                    icon: Icon(
                      _music.isCurrentLiked
                          ? PhosphorIconsFill.heart
                          : PhosphorIconsLight.heart,
                      size: 18,
                      color: _music.isCurrentLiked ? colors.dangerInk : colors.inkQuiet,
                    ),
                    onPressed: () => _music.toggleLikeCurrent(),
                  ),
              ],
            ),
          ],
          if (!isNoise && maxDur > 0) ...[
            const SizedBox(height: 8),
            SliderTheme(
              data: SliderTheme.of(context).copyWith(
                trackHeight: 2.5,
                thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 5.5),
                overlayShape: const RoundSliderOverlayShape(overlayRadius: 12),
              ),
              child: Slider(
                value: pos,
                max: maxDur,
                activeColor: colors.accent,
                inactiveColor: colors.hairline,
                onChanged: (v) => setState(() => _draggingPositionSec = v),
                onChangeEnd: (v) {
                  setState(() => _draggingPositionSec = null);
                  unawaited(_music.seek(v));
                },
              ),
            ),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(
                  _formatDuration(pos),
                  style: TextStyle(
                    fontSize: 11,
                    color: colors.inkFaint,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                ),
                Text(
                  _formatDuration(maxDur),
                  style: TextStyle(
                    fontSize: 11,
                    color: colors.inkFaint,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                ),
              ],
            ),
          ] else
            const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              TextButton(
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  minimumSize: const Size(36, 32),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: _music.isRoaming ? null : () => _music.cyclePlayMode(),
                child: Text(
                  _music.isFmMode
                      ? '漫游'
                      : (_music.isIntelligenceMode
                          ? '心动'
                          : _playModeLabel(state.playMode)),
                  style: TextStyle(
                    fontSize: 12,
                    color: _music.isRoaming ? colors.accent : colors.inkQuiet,
                  ),
                ),
              ),
              IconButton(
                tooltip: '上一首',
                padding: EdgeInsets.zero,
                constraints: const BoxConstraints.tightFor(width: 36, height: 36),
                style: IconButton.styleFrom(
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                icon: Icon(PhosphorIconsLight.skipBack, size: 20, color: colors.inkDeep),
                onPressed: isNoise ? null : () => _music.playPrev(),
              ),
              FilledButton(
                key: const Key('music_drawer_play_pause'),
                style: FilledButton.styleFrom(
                  backgroundColor: colors.accent,
                  shape: const CircleBorder(),
                  padding: const EdgeInsets.all(11),
                  minimumSize: const Size(44, 44),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: () => _music.togglePlay(),
                child: Icon(
                  _music.isPlaying ? PhosphorIconsFill.pause : PhosphorIconsFill.play,
                  size: 18,
                  color: Colors.white,
                ),
              ),
              IconButton(
                tooltip: '下一首',
                padding: EdgeInsets.zero,
                constraints: const BoxConstraints.tightFor(width: 36, height: 36),
                style: IconButton.styleFrom(
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                icon: Icon(PhosphorIconsLight.skipForward, size: 20, color: colors.inkDeep),
                onPressed: isNoise ? null : () => _music.playNext(),
              ),
              IconButton(
                key: const Key('music_drawer_stop'),
                tooltip: '停止播放并收起胶囊',
                padding: EdgeInsets.zero,
                constraints: const BoxConstraints.tightFor(width: 36, height: 36),
                style: IconButton.styleFrom(
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                icon: Icon(PhosphorIconsLight.stopCircle, size: 20, color: colors.inkQuiet),
                onPressed: () => _music.stopAllPlayback(),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildWhiteNoiseBar(PsyberColors colors) {
    final activeMode = _music.state.soundTrackMode == 'noise';
    final activeSlug = _music.state.activeNoiseTrack;
    Widget chip(String slug, String label, IconData icon) {
      final selected = activeMode && activeSlug == slug && _music.isPlaying;
      return Expanded(
        child: OutlinedButton.icon(
          key: Key('music_noise_$slug'),
          style: OutlinedButton.styleFrom(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
            backgroundColor: selected
                ? colors.accent.withValues(alpha: 0.1)
                : colors.mineralCanvas,
            side: BorderSide(
              color: selected ? colors.accent : colors.hairline,
            ),
            foregroundColor: selected ? colors.accent : colors.inkDeep,
          ),
          icon: Icon(icon, size: 15),
          label: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 12),
          ),
          onPressed: () => _music.startWhiteNoise(slug),
        ),
      );
    }

    return Row(
      children: [
        chip('rain', '雨声', PhosphorIconsLight.cloudRain),
        const SizedBox(width: 8),
        chip('breeze', '微风', PhosphorIconsLight.wind),
        const SizedBox(width: 8),
        chip('coffee', '咖啡馆', PhosphorIconsLight.coffee),
      ],
    );
  }

  Widget _buildLyricsCard(PsyberColors colors, {int maxVisibleLines = 4}) {
    final lines = _music.lyrics;
    final active = _music.activeLyricIndex;
    final lead = maxVisibleLines >= 6 ? 2 : 1;
    final start = (active <= lead ? 0 : active - lead).clamp(0, lines.length);
    final end = (start + maxVisibleLines).clamp(0, lines.length);

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(
        color: colors.mineralCanvas.withValues(alpha: 0.72),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (var i = start; i < end; i += 1)
            InkWell(
              onTap: () => unawaited(_music.seek(lines[i].timeSec)),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 3),
                child: Text(
                  lines[i].text,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: i == active ? 13 : 12,
                    fontWeight: i == active ? FontWeight.w600 : FontWeight.w400,
                    color: i == active ? colors.inkDeep : colors.inkQuiet,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildTabBar(PsyberColors colors) {
    Widget tabBtn(_MusicTab tab, String label, Key key) {
      final selected = _tab == tab;
      return Expanded(
        child: InkWell(
          key: key,
          borderRadius: BorderRadius.circular(8),
          onTap: () => _selectTab(tab),
          child: Container(
            padding: const EdgeInsets.symmetric(vertical: 7),
            decoration: BoxDecoration(
              color: selected ? colors.inkDeep.withValues(alpha: 0.08) : Colors.transparent,
              borderRadius: BorderRadius.circular(8),
            ),
            child: Center(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                  color: selected ? colors.inkDeep : colors.inkQuiet,
                ),
              ),
            ),
          ),
        ),
      );
    }

    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairline),
      ),
      child: Row(
        children: [
          tabBtn(_MusicTab.search, '搜索', const Key('music_tab_search')),
          tabBtn(_MusicTab.playlists, '歌单/本地', const Key('music_tab_playlists')),
          tabBtn(_MusicTab.discover, '漫游/日推', const Key('music_tab_discover')),
          tabBtn(_MusicTab.account, '网易云', const Key('music_tab_account')),
        ],
      ),
    );
  }

  Widget _buildTabBody(PsyberColors colors) {
    switch (_tab) {
      case _MusicTab.search:
        return _buildSearchTab(colors);
      case _MusicTab.playlists:
        return _buildPlaylistsTab(colors);
      case _MusicTab.discover:
        return _buildDiscoverTab(colors);
      case _MusicTab.account:
        return _buildAccountTab(colors);
    }
  }

  Widget _buildSearchTab(PsyberColors colors) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: TextField(
                key: const Key('music_search_input'),
                controller: _searchController,
                style: TextStyle(fontSize: 13, color: colors.inkDeep),
                decoration: InputDecoration(
                  hintText: '搜歌名或歌手（支持本地曲库 & 网易云）',
                  hintStyle: TextStyle(fontSize: 12.5, color: colors.inkFaint),
                  isDense: true,
                  contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(10),
                    borderSide: BorderSide(color: colors.hairline),
                  ),
                ),
                onSubmitted: (_) => unawaited(_runSearch()),
              ),
            ),
            const SizedBox(width: 8),
            FilledButton(
              key: const Key('music_search_submit'),
              style: FilledButton.styleFrom(
                backgroundColor: colors.inkDeep,
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
              ),
              onPressed: _runSearch,
              child: const Text('搜索', style: TextStyle(fontSize: 12.5)),
            ),
          ],
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 6,
          children: [
            for (final entry in const [
              ('all', '全部音源'),
              ('local', '仅本地曲库'),
              ('netease', '仅网易云'),
            ])
              ChoiceChip(
                label: Text(entry.$2, style: const TextStyle(fontSize: 11.5)),
                selected: _searchSource == entry.$1,
                onSelected: (_) {
                  setState(() => _searchSource = entry.$1);
                  unawaited(_runSearch());
                },
              ),
          ],
        ),
        const SizedBox(height: 8),
        if (_loadingSearch)
          const Padding(
            padding: EdgeInsets.all(16),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
          )
        else if (_searchResults.isEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 16),
            child: Text(
              '输入关键词后搜索；本地曲库（当前 ${_music.overview.localTrackCount} 首）也支持留空直接列出。',
              style: TextStyle(fontSize: 12, color: colors.inkFaint),
            ),
          )
        else
          _buildTrackList(colors, _searchResults),
      ],
    );
  }

  Widget _buildPlaylistsTab(PsyberColors colors) {
    final canIntelligence = _music.state.currentTrack?.source == 'netease' &&
        _playlists.any((p) => p.source == 'netease');
    final selected = _selectedPlaylist;

    // 歌单详情钻取视图
    if (selected != null) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              TextButton.icon(
                key: const Key('music_playlist_back'),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  foregroundColor: colors.inkDeep,
                ),
                onPressed: () {
                  _playlistTracksGen += 1;
                  setState(() {
                    _selectedPlaylistId = null;
                    _playlistTracks = const <MusicTrackView>[];
                    _loadingPlaylists = false;
                  });
                },
                icon: const Icon(PhosphorIconsLight.arrowLeft, size: 15),
                label: const Text('返回歌单', style: TextStyle(fontSize: 12.5)),
              ),
              const Spacer(),
              if (canIntelligence && selected.source == 'netease')
                TextButton(
                  onPressed: _music.busy ? null : _startIntelligenceMode,
                  child: Text(
                    '心动模式',
                    style: TextStyle(fontSize: 12, color: colors.accent),
                  ),
                ),
              if (_playlistTracks.isNotEmpty)
                FilledButton.icon(
                  key: const Key('music_playlist_play_all'),
                  style: FilledButton.styleFrom(
                    backgroundColor: colors.accent,
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    minimumSize: const Size(0, 30),
                  ),
                  onPressed: () => unawaited(
                    _music.playTrack(_playlistTracks.first, queue: _playlistTracks),
                  ),
                  icon: const Icon(PhosphorIconsFill.play, size: 12, color: Colors.white),
                  label: const Text(
                    '播放全部',
                    style: TextStyle(fontSize: 12, color: Colors.white),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 6),
          Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: colors.mineralCanvas,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                MusicCoverArt(
                  coverUrl: selected.coverUrl,
                  size: 46,
                  borderRadius: 10,
                  fallbackIcon: selected.source == 'local'
                      ? PhosphorIconsLight.folderSimple
                      : PhosphorIconsLight.musicNotes,
                  fallbackIconSize: 22,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        selected.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        '${selected.source == 'local' ? '本地曲库' : (selected.creatorName ?? '网易云歌单')} · ${_playlistTracks.isNotEmpty ? _playlistTracks.length : selected.trackCount} 首',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.inkQuiet,
                          fontFeatures: PsyberTheme.tabularFigures,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          if (_loadingPlaylists)
            const Padding(
              padding: EdgeInsets.all(20),
              child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
            )
          else if (_playlistTracks.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 20),
              child: Text(
                selected.source == 'local'
                    ? '本地曲库暂无曲目，可将 .mp3 / .flac / .m4a 与同名 .lrc 放入服务端 dataDir/library/music/。'
                    : '该歌单暂无可播放曲目。',
                style: TextStyle(fontSize: 12, color: colors.inkFaint, height: 1.5),
              ),
            )
          else
            _buildTrackList(colors, _playlistTracks),
        ],
      );
    }

    // 歌单封面网格视图
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                '歌单 ${_playlists.length} 个 · 本地 ${_music.overview.localTrackCount} 首',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 12,
                  color: colors.inkQuiet,
                  fontFeatures: PsyberTheme.tabularFigures,
                ),
              ),
            ),
            if (canIntelligence)
              TextButton(
                onPressed: _music.busy ? null : _startIntelligenceMode,
                child: Text(
                  '心动模式',
                  style: TextStyle(fontSize: 12, color: colors.accent),
                ),
              ),
            IconButton(
              icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 16),
              tooltip: '刷新歌单',
              onPressed: _loadPlaylists,
            ),
          ],
        ),
        const SizedBox(height: 6),
        if (_loadingPlaylists)
          const Padding(
            padding: EdgeInsets.all(20),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
          )
        else if (_playlists.isEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 18),
            child: Text(
              '可将 .mp3 / .flac / .m4a 与同名 .lrc 歌词放入服务端 dataDir/library/music/，或扫码登录网易云同步个人歌单。',
              style: TextStyle(fontSize: 12, color: colors.inkFaint, height: 1.5),
            ),
          )
        else
          GridView.builder(
            key: const Key('music_playlist_grid'),
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: widget.isWide ? 3 : 2,
              crossAxisSpacing: 10,
              mainAxisSpacing: 12,
              childAspectRatio: 0.70,
            ),
            itemCount: _playlists.length,
            itemBuilder: (ctx, idx) => _buildPlaylistCard(colors, _playlists[idx]),
          ),
      ],
    );
  }

  Widget _buildPlaylistCard(PsyberColors colors, MusicPlaylistSummaryView playlist) {
    final isLocal = playlist.source == 'local';
    final subLabel = (playlist.copywriter != null && playlist.copywriter!.trim().isNotEmpty)
        ? playlist.copywriter!.trim()
        : (isLocal ? '本地目录' : (playlist.creatorName ?? '网易云歌单'));

    return Material(
      color: Colors.transparent,
      child: InkWell(
        key: Key('music_playlist_card_${playlist.id}'),
        borderRadius: BorderRadius.circular(12),
        onTap: () => unawaited(_openPlaylist(playlist.id)),
        child: Container(
          decoration: BoxDecoration(
            color: colors.mineralCanvas,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: colors.hairline),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              AspectRatio(
                aspectRatio: 1,
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    MusicCoverArt(
                      coverUrl: playlist.coverUrl,
                      borderRadius: 0,
                      showBorder: false,
                      fallbackIcon: isLocal
                          ? PhosphorIconsLight.folderSimple
                          : (playlist.isFavorite
                              ? PhosphorIconsLight.heart
                              : PhosphorIconsLight.musicNotes),
                      fallbackIconSize: 34,
                      isActive: playlist.isFavorite,
                    ),
                    if (playlist.isFavorite)
                      Positioned(
                        top: 6,
                        right: 6,
                        child: Container(
                          padding: const EdgeInsets.all(4),
                          decoration: BoxDecoration(
                            color: colors.letterSurface.withValues(alpha: 0.88),
                            shape: BoxShape.circle,
                          ),
                          child: Icon(
                            PhosphorIconsFill.heart,
                            size: 12,
                            color: colors.dangerInk,
                          ),
                        ),
                      ),
                    Positioned(
                      right: 6,
                      bottom: 6,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        decoration: BoxDecoration(
                          color: Colors.black.withValues(alpha: 0.56),
                          borderRadius: BorderRadius.circular(8),
                        ),
                        child: Text(
                          '${playlist.trackCount} 首',
                          style: const TextStyle(
                            fontSize: 10,
                            fontWeight: FontWeight.w500,
                            color: Colors.white,
                            fontFeatures: PsyberTheme.tabularFigures,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        playlist.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                          height: 1.2,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        subLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 10.5,
                          color: colors.inkFaint,
                          height: 1.2,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildDiscoverTab(PsyberColors colors) {
    final isFm = _music.isFmMode;
    final isRoaming = _music.isRoaming;
    final roamingQueue = _music.state.queue;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: colors.mineralCanvas,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: isFm ? colors.accent.withValues(alpha: 0.4) : colors.hairline,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Container(
                    width: 34,
                    height: 34,
                    decoration: BoxDecoration(
                      color: colors.accent.withValues(alpha: 0.12),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Icon(
                      PhosphorIconsLight.compass,
                      size: 18,
                      color: colors.accent,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          '私人漫游 · 无限电台',
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          isFm
                              ? (_music.isRefillingStream
                                  ? '正在为你续载下一批漫游曲目…'
                                  : '自动续播已就绪 · 听完不停歇')
                              : '随心无限流，余量不足时自动拉取下一批曲目',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: isFm ? colors.accent : colors.inkQuiet,
                          ),
                        ),
                      ],
                    ),
                  ),
                  IconButton(
                    icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 16),
                    tooltip: '刷新推荐',
                    onPressed: _loadDiscover,
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  FilledButton.icon(
                    key: const Key('music_fm_start_btn'),
                    style: FilledButton.styleFrom(
                      backgroundColor: colors.accent,
                      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                    ),
                    onPressed: _music.busy ? null : () => unawaited(_music.startPersonalFm()),
                    icon: const Icon(PhosphorIconsFill.play, size: 14, color: Colors.white),
                    label: Text(
                      isFm ? '换一批漫游' : '开启无限漫游',
                      style: const TextStyle(fontSize: 12.5, color: Colors.white),
                    ),
                  ),
                  if (isFm && _music.state.currentTrack != null)
                    OutlinedButton.icon(
                      key: const Key('music_fm_trash_btn'),
                      style: OutlinedButton.styleFrom(
                        side: BorderSide(color: colors.hairline),
                        foregroundColor: colors.inkQuiet,
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                      ),
                      onPressed: () => unawaited(_music.trashCurrentFmTrack()),
                      icon: const Icon(PhosphorIconsLight.trash, size: 14),
                      label: const Text('不喜欢', style: TextStyle(fontSize: 12.5)),
                    ),
                ],
              ),
            ],
          ),
        ),
        if (isRoaming && roamingQueue.isNotEmpty) ...[
          const SizedBox(height: 14),
          Row(
            children: [
              Text(
                '漫游队列 (${roamingQueue.length} 首)',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                  fontFeatures: PsyberTheme.tabularFigures,
                ),
              ),
              const Spacer(),
              Text(
                _music.isRefillingStream ? '续载中…' : '自动续播已就绪',
                style: TextStyle(fontSize: 11, color: colors.accent),
              ),
            ],
          ),
          const SizedBox(height: 6),
          KeyedSubtree(
            key: const Key('music_roaming_queue'),
            child: _buildTrackList(
              colors,
              roamingQueue,
              showTrash: isFm,
              preserveStreamMode: true,
            ),
          ),
        ],
        const SizedBox(height: 14),
        if (_loadingDiscover)
          const Padding(
            padding: EdgeInsets.all(16),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
          )
        else if (_recommendTracks.isNotEmpty) ...[
          Row(
            children: [
              Text(
                '每日推荐',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const Spacer(),
              TextButton.icon(
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  foregroundColor: colors.accent,
                ),
                onPressed: () => unawaited(
                  _music.playTrack(_recommendTracks.first, queue: _recommendTracks),
                ),
                icon: const Icon(PhosphorIconsFill.play, size: 12),
                label: const Text('播放全部', style: TextStyle(fontSize: 12)),
              ),
            ],
          ),
          const SizedBox(height: 4),
          _buildTrackList(colors, _recommendTracks),
        ] else if (!isRoaming)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Text(
              '登录网易云音乐后即可开启无限私人漫游与每日推荐；未登录也可使用本地曲库与伴生白噪音。',
              style: TextStyle(fontSize: 12, color: colors.inkFaint, height: 1.5),
            ),
          ),
      ],
    );
  }

  Widget _buildAccountTab(PsyberColors colors) {
    final auth = _music.overview.neteaseAuth;
    if (!auth.enabled) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 16),
        child: Text(
          '服务端未启用网易云音源（可在 settings.music.neteaseEnabled 中开启）。本地曲库与原生白噪音无需登录即可直接使用。',
          style: TextStyle(fontSize: 12.5, color: colors.inkQuiet, height: 1.5),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildQualitySelectorCard(colors),
        const SizedBox(height: 10),
        if (auth.isLoggedIn)
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: colors.mineralCanvas,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                MusicCoverArt(
                  coverUrl: auth.avatarUrl,
                  size: 36,
                  isCircle: true,
                  fallbackIcon: PhosphorIconsLight.userCircle,
                  fallbackIconSize: 24,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        auth.nickname ?? '已登录网易云账号',
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      Text(
                        'Cookie 仅存在你自己的服务端 credentials.json（0600 权限）',
                        style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                      ),
                    ],
                  ),
                ),
                OutlinedButton(
                  key: const Key('music_netease_logout'),
                  onPressed: _music.logoutNetease,
                  child: const Text('退出登录', style: TextStyle(fontSize: 12)),
                ),
              ],
            ),
          )
        else
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: colors.mineralCanvas,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Text(
                  '扫码登录仅在你的 Psyber 服务端 credentials.json（0600 权限）保存网易云 Cookie，用于解锁个人歌单、红心、日推与无限漫游。',
                  style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.5),
                ),
                const SizedBox(height: 12),
                if (_qr != null && _qr!.qrUrl.isNotEmpty) ...[
                  QrCodeView(data: _qr!.qrUrl, size: 168),
                  const SizedBox(height: 8),
                ],
                if (_qrStatusText.isNotEmpty) ...[
                  Text(
                    _qrStatusText,
                    style: TextStyle(fontSize: 12, color: colors.accent),
                  ),
                  const SizedBox(height: 8),
                ],
                FilledButton.icon(
                  key: const Key('music_netease_qr_btn'),
                  style: FilledButton.styleFrom(backgroundColor: colors.inkDeep),
                  onPressed: _qrBusy ? null : _startQrLogin,
                  icon: const Icon(PhosphorIconsLight.qrCode, size: 16),
                  label: Text(_qr != null ? '刷新二维码' : '生成网易云扫码二维码'),
                ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _buildQualitySelectorCard(PsyberColors colors) {
    final current = _music.neteaseQuality;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(PhosphorIconsLight.sliders, size: 15, color: colors.inkDeep),
              const SizedBox(width: 6),
              Text(
                '音质档位',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const Spacer(),
              if (_savingQuality)
                const SizedBox(
                  width: 12,
                  height: 12,
                  child: CircularProgressIndicator(strokeWidth: 1.5),
                )
              else
                Text(
                  _qualityLabel(current),
                  style: TextStyle(fontSize: 11.5, color: colors.accent),
                ),
            ],
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final opt in _neteaseQualityOptions)
                ChoiceChip(
                  key: Key('music_quality_${opt.$1}'),
                  label: Text(opt.$2, style: const TextStyle(fontSize: 11.5)),
                  selected: current == opt.$1,
                  onSelected: _savingQuality
                      ? null
                      : (_) => unawaited(_selectNeteaseQuality(opt.$1)),
                ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            '默认极高（320k）；无损 / 高清臻音 / 超清母带需网易云 VIP，单曲不支持时会自动回落极高音质。',
            style: TextStyle(fontSize: 11, color: colors.inkFaint, height: 1.4),
          ),
        ],
      ),
    );
  }

  Widget _buildTrackList(
    PsyberColors colors,
    List<MusicTrackView> tracks, {
    bool showTrash = false,
    bool preserveStreamMode = false,
  }) {
    final currentId = _music.state.currentTrack?.id;
    return Column(
      children: [
        for (final track in tracks)
          Builder(
            builder: (ctx) {
              final isCurrent = track.id == currentId;
              return ListTile(
                dense: true,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                tileColor: isCurrent ? colors.accent.withValues(alpha: 0.08) : null,
                contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                leading: Stack(
                  alignment: Alignment.center,
                  children: [
                    MusicCoverArt(
                      coverUrl: track.coverUrl,
                      size: 40,
                      borderRadius: 8,
                      fallbackIcon: track.source == 'local'
                          ? PhosphorIconsLight.folderSimple
                          : PhosphorIconsLight.musicNote,
                      fallbackIconSize: 18,
                      isActive: isCurrent,
                    ),
                    if (isCurrent && _music.isPlaying)
                      Container(
                        width: 40,
                        height: 40,
                        decoration: BoxDecoration(
                          color: Colors.black.withValues(alpha: 0.36),
                          borderRadius: BorderRadius.circular(8),
                        ),
                        child: const Icon(
                          PhosphorIconsFill.speakerHigh,
                          size: 16,
                          color: Colors.white,
                        ),
                      ),
                  ],
                ),
                title: Text(
                  track.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: isCurrent ? FontWeight.w600 : FontWeight.w400,
                    color: isCurrent ? colors.accent : colors.inkDeep,
                  ),
                ),
                subtitle: Text(
                  '${track.artist}${track.album != null && track.album!.isNotEmpty ? ' · ${track.album}' : ''} · ${track.source == 'local' ? '本地' : '网易云'}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                ),
                trailing: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (track.durationSec > 0)
                      Text(
                        _formatDuration(track.durationSec),
                        style: TextStyle(
                          fontSize: 11,
                          color: colors.inkFaint,
                          fontFeatures: PsyberTheme.tabularFigures,
                        ),
                      ),
                    if (showTrash && _profile != null)
                      IconButton(
                        icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.inkQuiet),
                        tooltip: '不喜欢这首漫游曲',
                        padding: EdgeInsets.zero,
                        constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                        onPressed: () => unawaited(
                          _music.trashCurrentFmTrack(trackId: track.id),
                        ),
                      ),
                  ],
                ),
                onTap: () => unawaited(
                  _music.playTrack(
                    track,
                    queue: tracks,
                    preserveStreamMode: preserveStreamMode,
                  ),
                ),
              );
            },
          ),
      ],
    );
  }
}
