import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import '../hub/shelf_page.dart';
import 'music_cover_art.dart';
import 'music_track_tile.dart';

/// 唱片机「我的」分区（Spec 13 §6.2）：
/// - 未登录网易云时直接呈现一体化扫码登录卡；
/// - 已登录后呈现账号信息、音质偏好，以及「歌单（全量分页）/ 最近播放 / 双人唱片架」三个子视图。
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

  static const _qualityLabels = <String, String>{
    'standard': '标准',
    'higher': '较高',
    'exhigh': '极高',
    'lossless': '无损',
  };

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
        // updateNeteaseAuth / refreshOverview 在未登录 -> 已登录跃迁时已触发 _onMusicChanged 拉取歌单，避免重复请求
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

  Future<void> _selectQuality(String quality) async {
    try {
      await widget.controller.patchSettings({
        'music': {'neteaseQuality': quality},
      });
      await widget.controller.musicController.updateNeteaseQuality(quality);
    } catch (err) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('切换音质失败：$err'),
          behavior: SnackBarBehavior.floating,
        ),
      );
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

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 6),
      child: Row(
        children: [
          MusicCoverArt(
            coverUrl: auth.avatarUrl,
            size: 32,
            isCircle: true,
            fallbackIcon: PhosphorIconsLight.user,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              auth.nickname?.trim().isNotEmpty == true ? auth.nickname!.trim() : '网易云已登录',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w600,
                color: colors.inkDeep,
              ),
            ),
          ),
          PopupMenuButton<String>(
            tooltip: '音质偏好',
            onSelected: (q) => unawaited(_selectQuality(q)),
            itemBuilder: (_) => _qualityLabels.entries
                .map(
                  (e) => PopupMenuItem<String>(
                    value: e.key,
                    child: Row(
                      children: [
                        Expanded(child: Text(e.value)),
                        if (music.neteaseQuality == e.key)
                          Icon(PhosphorIconsLight.check, size: 15, color: colors.accent),
                      ],
                    ),
                  ),
                )
                .toList(growable: false),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
              decoration: BoxDecoration(
                color: colors.celadonWash,
                borderRadius: BorderRadius.circular(999),
              ),
              child: Text(
                _qualityLabels[music.neteaseQuality] ?? music.neteaseQuality,
                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
              ),
            ),
          ),
          const SizedBox(width: 4),
          IconButton(
            key: const Key('music_logout_btn'),
            tooltip: '退出网易云',
            visualDensity: VisualDensity.compact,
            onPressed: () => unawaited(music.logoutNetease()),
            icon: Icon(PhosphorIconsLight.signOut, size: 17, color: colors.inkQuiet),
          ),
        ],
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

    return LayoutBuilder(
      builder: (context, constraints) {
        final cols = constraints.maxWidth >= 760
            ? 4
            : constraints.maxWidth >= 500
                ? 3
                : 2;
        return RefreshIndicator(
          onRefresh: _loadPlaylists,
          child: GridView.builder(
            key: const Key('music_playlist_grid'),
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
            gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: cols,
              mainAxisSpacing: 14,
              crossAxisSpacing: 14,
              childAspectRatio: 0.80,
            ),
            itemCount: _playlists.length,
            itemBuilder: (context, idx) {
              final pl = _playlists[idx];
              return InkWell(
                key: Key('music_playlist_card_${pl.id}'),
                borderRadius: BorderRadius.circular(12),
                onTap: () => setState(() => _selectedPlaylist = pl),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: LayoutBuilder(
                        builder: (context, box) {
                          final side = math.min(box.maxWidth, box.maxHeight);
                          return Align(
                            alignment: Alignment.topLeft,
                            child: MusicCoverArt(
                              coverUrl: pl.coverUrl,
                              size: side.isFinite && side > 0 ? side : null,
                              borderRadius: 12,
                              fallbackIcon: pl.isFavorite
                                  ? PhosphorIconsFill.heart
                                  : PhosphorIconsLight.playlist,
                              isActive: pl.isFavorite,
                            ),
                          );
                        },
                      ),
                    ),
                    const SizedBox(height: 7),
                    Text(
                      pl.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w500,
                        color: colors.inkDeep,
                      ),
                    ),
                    Text(
                      '${pl.trackCount} 首',
                      style: TextStyle(
                        fontSize: 11.5,
                        color: colors.inkFaint,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ],
                ),
              );
            },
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
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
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
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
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
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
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
                              fontWeight: _subTab == idx ? FontWeight.w600 : FontWeight.w400,
                              color: _subTab == idx ? colors.inkDeep : colors.inkQuiet,
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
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
