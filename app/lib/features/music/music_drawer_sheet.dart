import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/music/music_controller.dart';
import '../../core/state/app_controller.dart';
import '../../shared/qr_code_view.dart';
import '../../shared/theme.dart';

/// 展开温暖信纸风格的内置唱片与伴生声景抽屉（桌面弹窗 / 移动端底部滑层）。
Future<void> showMusicDrawerSheet(
  BuildContext context, {
  required AppController controller,
}) {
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
            constraints: const BoxConstraints(maxWidth: 480, maxHeight: 720),
            child: _MusicDrawerContent(
              appController: controller,
              onClose: () => Navigator.of(ctx).pop(),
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
        heightFactor: 0.88,
        child: SafeArea(
          top: false,
          child: _MusicDrawerContent(
            appController: controller,
            onClose: () => Navigator.of(ctx).pop(),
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
    required this.onClose,
  });

  final AppController appController;
  final VoidCallback onClose;

  @override
  State<_MusicDrawerContent> createState() => _MusicDrawerContentState();
}

class _MusicDrawerContentState extends State<_MusicDrawerContent> {
  final TextEditingController _searchController = TextEditingController();
  _MusicTab _tab = _MusicTab.search;
  String _searchSource = 'all';
  bool _loadingList = false;
  List<MusicTrackView> _searchResults = const <MusicTrackView>[];
  List<MusicPlaylistSummaryView> _playlists = const <MusicPlaylistSummaryView>[];
  String? _selectedPlaylistId;
  List<MusicTrackView> _playlistTracks = const <MusicTrackView>[];
  List<MusicTrackView> _recommendTracks = const <MusicTrackView>[];
  List<MusicTrackView> _fmTracks = const <MusicTrackView>[];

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
    _music.clearError();
    setState(() => _loadingList = true);
    try {
      final results = await widget.appController.api.searchMusic(
        profile,
        query: query,
        source: _searchSource,
      );
      if (!mounted) return;
      setState(() => _searchResults = results);
    } catch (err) {
      if (mounted) {
        _music.reportError('搜歌失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted) setState(() => _loadingList = false);
    }
  }

  Future<void> _loadPlaylists() async {
    final profile = _profile;
    if (profile == null) return;
    _music.clearError();
    setState(() => _loadingList = true);
    try {
      final lists = await widget.appController.api.getMusicPlaylists(profile);
      if (!mounted) return;
      setState(() => _playlists = lists);
      if (lists.isNotEmpty && _selectedPlaylistId == null) {
        unawaited(_openPlaylist(lists.first.id));
      }
    } catch (err) {
      if (mounted) {
        _music.reportError('加载歌单失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted) setState(() => _loadingList = false);
    }
  }

  Future<void> _openPlaylist(String playlistId) async {
    final profile = _profile;
    if (profile == null) return;
    _music.clearError();
    setState(() {
      _selectedPlaylistId = playlistId;
      _loadingList = true;
    });
    try {
      final tracks = await widget.appController.api.getMusicPlaylistTracks(
        profile,
        playlistId,
      );
      if (!mounted) return;
      setState(() => _playlistTracks = tracks);
    } catch (err) {
      if (mounted) {
        _music.reportError('读取歌单曲目失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted) setState(() => _loadingList = false);
    }
  }

  Future<void> _loadDiscover() async {
    final profile = _profile;
    if (profile == null) return;
    setState(() => _loadingList = true);
    try {
      final recommend = await widget.appController.api
          .getMusicRecommend(profile)
          .catchError((_) => const <MusicTrackView>[]);
      final fm = await widget.appController.api
          .getMusicFm(profile)
          .catchError((_) => const <MusicTrackView>[]);
      if (!mounted) return;
      setState(() {
        _recommendTracks = recommend;
        _fmTracks = fm;
      });
    } finally {
      if (mounted) setState(() => _loadingList = false);
    }
  }

  Future<void> _startIntelligenceMode() async {
    final profile = _profile;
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
    if (profile == null || cur == null || pid.isEmpty) return;
    _music.clearError();
    setState(() => _loadingList = true);
    try {
      final tracks = await widget.appController.api.getMusicIntelligence(
        profile,
        trackId: cur.id,
        playlistId: pid,
      );
      if (!mounted || tracks.isEmpty) return;
      await _music.playTrack(tracks.first, queue: tracks);
    } catch (err) {
      if (mounted) {
        _music.reportError('开启心动模式失败：${_formatBriefError(err)}');
      }
    } finally {
      if (mounted) setState(() => _loadingList = false);
    }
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
    } else if (tab == _MusicTab.discover &&
        _recommendTracks.isEmpty &&
        _fmTracks.isEmpty) {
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
          padding: const EdgeInsets.fromLTRB(18, 14, 10, 10),
          child: Row(
            children: [
              Icon(PhosphorIconsLight.vinylRecord, size: 20, color: colors.inkDeep),
              const SizedBox(width: 8),
              Text(
                '唱片与伴生声景',
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 17,
                  fontWeight: FontWeight.w500,
                  color: colors.inkDeep,
                ),
              ),
              const SizedBox(width: 8),
              if (auth.isLoggedIn)
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  decoration: BoxDecoration(
                    color: colors.accent.withValues(alpha: 0.1),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    auth.nickname?.isNotEmpty == true ? auth.nickname! : '网易云已登录',
                    style: TextStyle(fontSize: 11, color: colors.accent),
                  ),
                ),
              const Spacer(),
              IconButton(
                icon: const Icon(PhosphorIconsLight.x, size: 18),
                tooltip: '关闭',
                onPressed: widget.onClose,
              ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
            children: [
              if (_music.errorMessage != null)
                Container(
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
                ),
              _buildNowPlayingCard(colors),
              const SizedBox(height: 12),
              _buildWhiteNoiseBar(colors),
              if (_music.state.soundTrackMode == 'music' && _music.lyrics.isNotEmpty) ...[
                const SizedBox(height: 12),
                _buildLyricsCard(colors),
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

  Widget _buildNowPlayingCard(PsyberColors colors) {
    final state = _music.state;
    final track = state.currentTrack;
    final isNoise = state.soundTrackMode == 'noise';
    final maxDur = _music.durationSec > 0
        ? _music.durationSec
        : (track?.durationSec ?? 0);
    final pos = (_draggingPositionSec ?? _music.positionSec)
        .clamp(0.0, maxDur > 0 ? maxDur : 999999.0);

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
          Row(
            children: [
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: colors.inkDeep.withValues(alpha: 0.06),
                  border: Border.all(color: colors.hairline),
                ),
                child: Icon(
                  isNoise
                      ? PhosphorIconsLight.cloudRain
                      : PhosphorIconsLight.vinylRecord,
                  size: 22,
                  color: _music.isPlaying ? colors.accent : colors.inkQuiet,
                ),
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
                              ? '${track.artist}${track.album != null ? ' · ${track.album}' : ''}'
                              : '搜索歌曲、打开本地曲库，或开启伴生白噪音'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                    ),
                  ],
                ),
              ),
              if (!isNoise && track != null && track.source == 'netease')
                PopupMenuButton<String>(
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
                ),
              if (!isNoise &&
                  track != null &&
                  track.source == 'netease' &&
                  _music.overview.neteaseAuth.isLoggedIn)
                IconButton(
                  tooltip: _music.isCurrentLiked ? '取消红心' : '红心喜欢',
                  icon: Icon(
                    _music.isCurrentLiked
                        ? PhosphorIconsFill.heart
                        : PhosphorIconsLight.heart,
                    size: 18,
                    color: _music.isCurrentLiked
                        ? colors.accent
                        : colors.inkQuiet,
                  ),
                  onPressed: () => _music.toggleLikeCurrent(),
                ),
            ],
          ),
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
                  style: TextStyle(fontSize: 11, color: colors.inkFaint),
                ),
                Text(
                  _formatDuration(maxDur),
                  style: TextStyle(fontSize: 11, color: colors.inkFaint),
                ),
              ],
            ),
          ] else
            const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              TextButton(
                onPressed: () => _music.cyclePlayMode(),
                child: Text(
                  _playModeLabel(state.playMode),
                  style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                ),
              ),
              IconButton(
                tooltip: '上一首',
                icon: Icon(PhosphorIconsLight.skipBack, size: 20, color: colors.inkDeep),
                onPressed: isNoise ? null : () => _music.playPrev(),
              ),
              FilledButton(
                key: const Key('music_drawer_play_pause'),
                style: FilledButton.styleFrom(
                  backgroundColor: colors.accent,
                  shape: const CircleBorder(),
                  padding: const EdgeInsets.all(11),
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
                icon: Icon(PhosphorIconsLight.skipForward, size: 20, color: colors.inkDeep),
                onPressed: isNoise ? null : () => _music.playNext(),
              ),
              IconButton(
                key: const Key('music_drawer_stop'),
                tooltip: '停止并静音',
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
          label: Text(label, style: const TextStyle(fontSize: 12)),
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

  Widget _buildLyricsCard(PsyberColors colors) {
    final lines = _music.lyrics;
    final active = _music.activeLyricIndex;
    final start = (active <= 1 ? 0 : active - 1).clamp(0, lines.length);
    final end = (start + 4).clamp(0, lines.length);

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
          tabBtn(_MusicTab.discover, '日推/FM', const Key('music_tab_discover')),
          tabBtn(_MusicTab.account, '网易云', const Key('music_tab_account')),
        ],
      ),
    );
  }

  Widget _buildTabBody(PsyberColors colors) {
    switch (_tab) {
      case _MusicTab.search:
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
            if (_loadingList)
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

      case _MusicTab.playlists:
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Text(
                  '本地曲库 ${_music.overview.localTrackCount} 首',
                  style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                ),
                const Spacer(),
                if (_music.state.currentTrack?.source == 'netease' &&
                    _playlists.any((p) => p.source == 'netease'))
                  TextButton(
                    onPressed: _startIntelligenceMode,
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
            if (_playlists.isNotEmpty)
              SizedBox(
                height: 36,
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  itemCount: _playlists.length,
                  separatorBuilder: (_, __) => const SizedBox(width: 6),
                  itemBuilder: (ctx, idx) {
                    final p = _playlists[idx];
                    final selected = p.id == _selectedPlaylistId;
                    return ChoiceChip(
                      label: Text(
                        '${p.name} (${p.trackCount})',
                        style: const TextStyle(fontSize: 11.5),
                      ),
                      selected: selected,
                      onSelected: (_) => unawaited(_openPlaylist(p.id)),
                    );
                  },
                ),
              ),
            const SizedBox(height: 8),
            if (_loadingList)
              const Padding(
                padding: EdgeInsets.all(16),
                child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
              )
            else if (_playlistTracks.isEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 16),
                child: Text(
                  '可将 .mp3 / .flac / .m4a 与同名 .lrc 歌词放入服务端 dataDir/library/music/，或扫码登录网易云同步个人歌单。',
                  style: TextStyle(fontSize: 12, color: colors.inkFaint, height: 1.5),
                ),
              )
            else
              _buildTrackList(colors, _playlistTracks),
          ],
        );

      case _MusicTab.discover:
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (_loadingList)
              const Padding(
                padding: EdgeInsets.all(16),
                child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
              )
            else if (_recommendTracks.isEmpty && _fmTracks.isEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 16),
                child: Text(
                  '登录网易云音乐后可获取私人 FM 与每日推荐；未登录也可使用本地曲库与伴生白噪音。',
                  style: TextStyle(fontSize: 12, color: colors.inkFaint, height: 1.5),
                ),
              )
            else ...[
              if (_fmTracks.isNotEmpty) ...[
                Text(
                  '私人 FM',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
                const SizedBox(height: 6),
                _buildTrackList(colors, _fmTracks, showTrash: true),
                const SizedBox(height: 12),
              ],
              if (_recommendTracks.isNotEmpty) ...[
                Text(
                  '每日推荐',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
                const SizedBox(height: 6),
                _buildTrackList(colors, _recommendTracks),
              ],
            ],
          ],
        );

      case _MusicTab.account:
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
                    Icon(PhosphorIconsLight.userCircle, size: 32, color: colors.inkDeep),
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
                      '扫码登录仅在你的 Psyber 服务端 credentials.json（0600 权限）保存网易云 Cookie，用于解锁个人歌单、红心、日推与心动模式。',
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
  }) {
    final currentId = _music.state.currentTrack?.id;
    return Column(
      children: [
        for (final track in tracks)
          ListTile(
            dense: true,
            contentPadding: const EdgeInsets.symmetric(horizontal: 6, vertical: 0),
            leading: Icon(
              track.id == currentId && _music.isPlaying
                  ? PhosphorIconsFill.speakerHigh
                  : (track.source == 'local'
                      ? PhosphorIconsLight.folderSimple
                      : PhosphorIconsLight.musicNote),
              size: 18,
              color: track.id == currentId ? colors.accent : colors.inkQuiet,
            ),
            title: Text(
              track.title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13,
                fontWeight: track.id == currentId ? FontWeight.w600 : FontWeight.w400,
                color: track.id == currentId ? colors.accent : colors.inkDeep,
              ),
            ),
            subtitle: Text(
              '${track.artist} · ${track.source == 'local' ? '本地' : '网易云'}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
            ),
            trailing: showTrash && _profile != null
                ? IconButton(
                    icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.inkQuiet),
                    tooltip: '不喜欢这首 FM',
                    onPressed: () async {
                      final profile = _profile;
                      if (profile == null) return;
                      await widget.appController.api.trashMusicFmTrack(profile, track.id);
                      if (!mounted) return;
                      unawaited(_loadDiscover());
                    },
                  )
                : null,
            onTap: () => unawaited(_music.playTrack(track, queue: tracks)),
          ),
      ],
    );
  }
}
