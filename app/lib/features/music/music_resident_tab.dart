import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'music_cover_art.dart';
import 'music_track_tile.dart';

/// Spec 13 Phase 2 · 唱片机「TA 的」分区（Psyber 独立本地音乐与播客空间）：
/// - 顶部实时卡片展示 TA 的 `resident_playback`（「正在听」或「最近听过」）；
/// - 下方切换查看 TA 的红心、自建歌单（含选歌备注）、订阅播客与收听历史；
/// - 每首歌支持直接点播、加入下一首、查看评论与「一键红心到我的网易云」。
class MusicResidentTab extends StatefulWidget {
  const MusicResidentTab({
    super.key,
    required this.controller,
    this.isVisible = true,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool isVisible;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicResidentTab> createState() => _MusicResidentTabState();
}

class _MusicResidentTabState extends State<MusicResidentTab> {
  int _subTab = 0; // 0: 红心, 1: 歌单, 2: 播客, 3: 听过
  ResidentMusicPlaylistView? _openPlaylist;

  List<ResidentMusicLikeView> _likes = const <ResidentMusicLikeView>[];
  List<ResidentMusicPlaylistView> _playlists = const <ResidentMusicPlaylistView>[];
  List<ResidentPodcastSubView> _podcasts = const <ResidentPodcastSubView>[];
  List<ResidentMusicHistoryItemView> _history = const <ResidentMusicHistoryItemView>[];

  bool _loading = false;
  bool _hasLoadedOnce = false;
  String? _error;
  int _reqEpoch = 0;
  int _lastSeenRevision = -1;

  @override
  void initState() {
    super.initState();
    _lastSeenRevision = widget.controller.musicController.residentRevision;
    widget.controller.musicController.addListener(_onMusicChanged);
    widget.controller.profileNotifier.addListener(_onProfileChanged);
    if (widget.isVisible) {
      unawaited(_loadAll());
    }
  }

  @override
  void didUpdateWidget(covariant MusicResidentTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 仅在隐藏->可见切换时懒加载，避免播放进度 rebuild 或单次失败触发请求风暴
    if (widget.isVisible && !oldWidget.isVisible && !_hasLoadedOnce && !_loading) {
      unawaited(_loadAll());
    }
  }

  @override
  void dispose() {
    widget.controller.musicController.removeListener(_onMusicChanged);
    widget.controller.profileNotifier.removeListener(_onProfileChanged);
    super.dispose();
  }

  void _onProfileChanged() {
    if (!mounted) return;
    _reqEpoch += 1;
    setState(() {
      _loading = false;
      _hasLoadedOnce = false;
      _openPlaylist = null;
      _error = null;
      _likes = const <ResidentMusicLikeView>[];
      _playlists = const <ResidentMusicPlaylistView>[];
      _podcasts = const <ResidentPodcastSubView>[];
      _history = const <ResidentMusicHistoryItemView>[];
    });
    if (widget.isVisible) {
      unawaited(_loadAll());
    }
  }

  void _onMusicChanged() {
    if (!mounted) return;
    final rev = widget.controller.musicController.residentRevision;
    if (rev != _lastSeenRevision) {
      _lastSeenRevision = rev;
      if (widget.isVisible) {
        unawaited(_loadAll(silent: true));
      } else {
        _hasLoadedOnce = false;
      }
    }
  }

  Future<void> _loadAll({bool silent = false}) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = ++_reqEpoch;
    if (!silent && mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final results = await Future.wait<Object>([
        widget.controller.musicController.refreshResidentState().then((_) => true),
        widget.controller.api.getResidentMusicLikes(profile, limit: 100),
        widget.controller.api.getResidentMusicPlaylists(profile),
        widget.controller.api.getResidentPodcastSubs(profile),
        widget.controller.api.getResidentMusicHistory(profile, limit: 50),
      ]);
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _likes = results[1] as List<ResidentMusicLikeView>;
        _playlists = results[2] as List<ResidentMusicPlaylistView>;
        _podcasts = results[3] as List<ResidentPodcastSubView>;
        _history = results[4] as List<ResidentMusicHistoryItemView>;
        if (_openPlaylist != null) {
          final match = _playlists.where((p) => p.id == _openPlaylist!.id);
          _openPlaylist = match.isNotEmpty ? match.first : null;
        }
        _loading = false;
        _hasLoadedOnce = true;
        _error = null;
      });
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _loading = false;
        _error = err.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  String _formatRelativeTime(int tsMs) {
    if (tsMs <= 0) return '';
    final diff = DateTime.now().millisecondsSinceEpoch - tsMs;
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 3600 * 1000) return '${diff ~/ 60000} 分钟前';
    if (diff < 24 * 3600 * 1000) return '${diff ~/ 3600000} 小时前';
    final d = DateTime.fromMillisecondsSinceEpoch(tsMs);
    return '${d.month}/${d.day}';
  }

  Widget _buildPlaybackHero(BuildContext context) {
    final colors = context.colors;
    final music = widget.controller.musicController;
    final playback = music.residentPlayback;
    final residentName = widget.controller.identityNotifier.value.displayResidentName;

    final isLive = playback.isListening && playback.track != null;
    final MusicTrackView? displayTrack = isLive
        ? playback.track
        : (_history.isNotEmpty ? _history.first.toTrackView() : null);
    final String? displayNote = isLive
        ? playback.note
        : (_history.isNotEmpty ? _history.first.note : null);

    if (displayTrack == null) {
      return Container(
        key: const Key('resident_playback_card'),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: colors.hairline),
        ),
        child: Row(
          children: [
            Container(
              width: 44,
              height: 44,
              decoration: BoxDecoration(
                color: colors.celadonWash,
                borderRadius: BorderRadius.circular(10),
              ),
              child: Icon(
                PhosphorIconsLight.headphones,
                size: 20,
                color: colors.inkFaint,
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Text(
                '$residentName 还没有留下听歌记录',
                style: TextStyle(fontSize: 13.5, color: colors.inkQuiet),
              ),
            ),
          ],
        ),
      );
    }

    final canLike =
        displayTrack.source == 'netease' && music.overview.neteaseAuth.isLoggedIn;
    final isLiked = music.isTrackLiked(displayTrack.id);

    return Container(
      key: const Key('resident_playback_card'),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 7,
                height: 7,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: isLive ? colors.statusSuccess : colors.inkFaint,
                ),
              ),
              const SizedBox(width: 6),
              Text(
                isLive ? '$residentName 正在听' : '$residentName 最近听过',
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w600,
                  color: isLive ? colors.inkDeep : colors.inkQuiet,
                ),
              ),
              if (!isLive && _history.isNotEmpty) ...[
                const Spacer(),
                Text(
                  _formatRelativeTime(_history.first.listenedAt),
                  style: TextStyle(
                    fontSize: 11.5,
                    color: colors.inkFaint,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              MusicCoverArt(
                coverUrl: displayTrack.coverUrl,
                size: 52,
                borderRadius: 10,
                isActive: isLive,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      displayTrack.title,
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
                      displayTrack.artist,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                    ),
                  ],
                ),
              ),
              if (canLike)
                IconButton(
                  key: const Key('resident_hero_like_btn'),
                  tooltip: isLiked ? '取消我的网易云红心' : '红心到我的网易云',
                  visualDensity: VisualDensity.compact,
                  onPressed: () => unawaited(music.toggleLikeTrack(displayTrack.id)),
                  icon: Icon(
                    isLiked ? PhosphorIconsFill.heart : PhosphorIconsLight.heart,
                    size: 18,
                    color: isLiked ? colors.dangerInk : colors.inkQuiet,
                  ),
                ),
              IconButton(
                key: const Key('resident_hero_play_btn'),
                tooltip: '立即播放',
                visualDensity: VisualDensity.compact,
                onPressed: () => unawaited(music.playTrack(displayTrack)),
                icon: Icon(
                  PhosphorIconsFill.playCircle,
                  size: 28,
                  color: colors.accent,
                ),
              ),
            ],
          ),
          if (displayNote != null && displayNote.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text(
              '“$displayNote”',
              style: TextStyle(
                fontSize: 12.5,
                height: 1.45,
                color: colors.inkQuiet,
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildSubTabBar(BuildContext context) {
    final colors = context.colors;
    final items = <({int idx, String key, String label, int count})>[
      (idx: 0, key: 'resident_subtab_likes', label: '红心', count: _likes.length),
      (idx: 1, key: 'resident_subtab_playlists', label: '歌单', count: _playlists.length),
      (idx: 2, key: 'resident_subtab_podcasts', label: '播客', count: _podcasts.length),
      (idx: 3, key: 'resident_subtab_history', label: '听过', count: _history.length),
    ];

    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: colors.celadonWash.withValues(alpha: 0.7),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Row(
        children: [
          for (final item in items)
            Expanded(
              child: InkWell(
                key: Key(item.key),
                borderRadius: BorderRadius.circular(8),
                onTap: () => setState(() => _subTab = item.idx),
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 7),
                  decoration: BoxDecoration(
                    color: _subTab == item.idx
                        ? colors.letterSurface
                        : Colors.transparent,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          item.label,
                          maxLines: 1,
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: _subTab == item.idx
                                ? FontWeight.w600
                                : FontWeight.w400,
                            color: _subTab == item.idx
                                ? colors.inkDeep
                                : colors.inkQuiet,
                          ),
                        ),
                        if (item.count > 0) ...[
                          const SizedBox(width: 4),
                          Text(
                            '${item.count}',
                            maxLines: 1,
                            style: TextStyle(
                              fontSize: 11.5,
                              color: colors.inkFaint,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildNoteChip(BuildContext context, String? note) {
    if (note == null || note.trim().isEmpty) return const SizedBox.shrink();
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.fromLTRB(60, 0, 14, 6),
      child: Text(
        '“${note.trim()}”',
        style: TextStyle(fontSize: 12, height: 1.4, color: colors.inkQuiet),
      ),
    );
  }

  Widget _buildLikesSection(BuildContext context) {
    final colors = context.colors;
    final music = widget.controller.musicController;
    final currentId = music.state.currentTrack?.id;
    if (_likes.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 36),
        child: Center(
          child: Text(
            '还没有红心曲目',
            style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
          ),
        ),
      );
    }
    final queue = _likes.map((e) => e.toTrackView()).toList(growable: false);
    return Column(
      children: [
        for (var i = 0; i < _likes.length; i += 1) ...[
          MusicTrackTile(
            controller: widget.controller,
            track: queue[i],
            index: i,
            isActive: currentId == queue[i].id,
            onPlay: () => unawaited(music.playTrack(queue[i], queue: queue)),
            onDiscussInChat: widget.onDiscussInChat,
          ),
          _buildNoteChip(context, _likes[i].note),
        ],
      ],
    );
  }

  Widget _buildPlaylistsSection(BuildContext context) {
    final colors = context.colors;
    if (_playlists.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 36),
        child: Center(
          child: Text(
            '还没有自建歌单',
            style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
          ),
        ),
      );
    }
    return LayoutBuilder(
      builder: (context, constraints) {
        final cols = constraints.maxWidth >= 720
            ? 4
            : constraints.maxWidth >= 460
                ? 3
                : 2;
        return GridView.builder(
          key: const Key('resident_playlist_grid'),
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          itemCount: _playlists.length,
          gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: cols,
            mainAxisSpacing: 12,
            crossAxisSpacing: 12,
            childAspectRatio: 0.78,
          ),
          itemBuilder: (context, idx) {
            final pl = _playlists[idx];
            return InkWell(
              key: Key('resident_playlist_card_${pl.id}'),
              borderRadius: BorderRadius.circular(12),
              onTap: () => setState(() => _openPlaylist = pl),
              child: Container(
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: colors.letterSurface,
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: colors.hairline),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: LayoutBuilder(
                        builder: (context, box) {
                          final side = box.maxWidth < box.maxHeight
                              ? box.maxWidth
                              : box.maxHeight;
                          return Center(
                            child: MusicCoverArt(
                              coverUrl: pl.coverUrl,
                              size: side.clamp(48.0, 220.0),
                              borderRadius: 9,
                            ),
                          );
                        },
                      ),
                    ),
                    const SizedBox(height: 8),
                    Text(
                      pl.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    const SizedBox(height: 2),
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
              ),
            );
          },
        );
      },
    );
  }

  Widget _buildPodcastsSection(BuildContext context) {
    final colors = context.colors;
    if (_podcasts.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 36),
        child: Center(
          child: Text(
            '还没有订阅播客频道',
            style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
          ),
        ),
      );
    }
    return Column(
      children: [
        for (final pod in _podcasts)
          Container(
            key: Key('resident_podcast_card_${pod.radioId}'),
            margin: const EdgeInsets.only(bottom: 10),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                MusicCoverArt(
                  coverUrl: pod.coverUrl,
                  size: 48,
                  borderRadius: 9,
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        pod.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      if (pod.host.trim().isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          pod.host.trim(),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        ),
                      ],
                      if ((pod.note ?? '').trim().isNotEmpty) ...[
                        const SizedBox(height: 5),
                        Text(
                          '“${pod.note!.trim()}”',
                          style: TextStyle(
                            fontSize: 12.5,
                            height: 1.4,
                            color: colors.inkDeep.withValues(alpha: 0.85),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _buildHistorySection(BuildContext context) {
    final colors = context.colors;
    final music = widget.controller.musicController;
    final currentId = music.state.currentTrack?.id;
    if (_history.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 36),
        child: Center(
          child: Text(
            '暂无收听历史',
            style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
          ),
        ),
      );
    }
    final queue = _history.map((e) => e.toTrackView()).toList(growable: false);
    return Column(
      children: [
        for (var i = 0; i < _history.length; i += 1) ...[
          MusicTrackTile(
            controller: widget.controller,
            track: queue[i],
            isActive: currentId == queue[i].id,
            trailingMeta: _formatRelativeTime(_history[i].listenedAt),
            onPlay: () => unawaited(music.playTrack(queue[i], queue: queue)),
            onDiscussInChat: widget.onDiscussInChat,
          ),
          _buildNoteChip(context, _history[i].note),
        ],
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    if (_openPlaylist != null) {
      return _ResidentPlaylistDetailView(
        controller: widget.controller,
        playlist: _openPlaylist!,
        onBack: () => setState(() => _openPlaylist = null),
        onDiscussInChat: widget.onDiscussInChat,
      );
    }

    final colors = context.colors;
    return ListenableBuilder(
      listenable: Listenable.merge([
        widget.controller.musicController,
        widget.controller.identityNotifier,
      ]),
      builder: (context, _) {
        return RefreshIndicator(
          onRefresh: _loadAll,
          child: ListView(
            key: const Key('music_resident_tab'),
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 116),
            children: [
              _buildPlaybackHero(context),
              const SizedBox(height: 14),
              _buildSubTabBar(context),
              const SizedBox(height: 12),
              if (_error != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          _error!,
                          style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                        ),
                      ),
                      TextButton(
                        onPressed: _loadAll,
                        child: const Text('重试'),
                      ),
                    ],
                  ),
                ),
              if (_loading && !_hasLoadedOnce)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 36),
                  child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                )
              else
                switch (_subTab) {
                  0 => _buildLikesSection(context),
                  1 => _buildPlaylistsSection(context),
                  2 => _buildPodcastsSection(context),
                  _ => _buildHistorySection(context),
                },
            ],
          ),
        );
      },
    );
  }
}

class _ResidentPlaylistDetailView extends StatefulWidget {
  const _ResidentPlaylistDetailView({
    required this.controller,
    required this.playlist,
    required this.onBack,
    this.onDiscussInChat,
  });

  final AppController controller;
  final ResidentMusicPlaylistView playlist;
  final VoidCallback onBack;
  final VoidCallback? onDiscussInChat;

  @override
  State<_ResidentPlaylistDetailView> createState() =>
      _ResidentPlaylistDetailViewState();
}

class _ResidentPlaylistDetailViewState
    extends State<_ResidentPlaylistDetailView> {
  static const int _pageSize = 50;

  List<ResidentMusicPlaylistTrackView> _tracks =
      const <ResidentMusicPlaylistTrackView>[];
  int _total = 0;
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasMore = false;
  String? _error;
  int _reqEpoch = 0;

  @override
  void initState() {
    super.initState();
    _total = widget.playlist.trackCount;
    unawaited(_loadPage(reset: true));
  }

  Future<void> _loadPage({required bool reset}) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    if (!reset && (_loadingMore || !_hasMore)) return;
    final epoch = reset ? ++_reqEpoch : _reqEpoch;
    final offset = reset ? 0 : _tracks.length;
    setState(() {
      if (reset) {
        _loading = true;
        _error = null;
      } else {
        _loadingMore = true;
      }
    });
    try {
      final page = await widget.controller.api.getResidentMusicPlaylistTracks(
        profile,
        widget.playlist.id,
        limit: _pageSize,
        offset: offset,
      );
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _tracks = reset ? page.tracks : [..._tracks, ...page.tracks];
        _total = page.total;
        _hasMore = page.hasMore;
        _loading = false;
        _loadingMore = false;
      });
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _loading = false;
        _loadingMore = false;
        _error = err.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final music = widget.controller.musicController;
    final currentId = music.state.currentTrack?.id;
    final queue = _tracks.map((e) => e.toTrackView()).toList(growable: false);

    return ListenableBuilder(
      listenable: music,
      builder: (context, _) {
        return Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 10, 14, 10),
              child: Row(
                children: [
                  IconButton(
                    tooltip: '返回',
                    onPressed: widget.onBack,
                    icon: Icon(
                      PhosphorIconsLight.arrowLeft,
                      size: 19,
                      color: colors.inkDeep,
                    ),
                  ),
                  MusicCoverArt(
                    coverUrl: widget.playlist.coverUrl,
                    size: 46,
                    borderRadius: 9,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          widget.playlist.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 15.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          widget.playlist.description.isNotEmpty
                              ? '${widget.playlist.description} · $_total 首'
                              : '$_total 首',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.inkQuiet,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ),
                  ),
                  if (queue.isNotEmpty)
                    FilledButton.icon(
                      key: const Key('resident_playlist_play_all'),
                      style: FilledButton.styleFrom(
                        backgroundColor: colors.accent,
                        foregroundColor: colors.onAccent,
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 8,
                        ),
                        textStyle: const TextStyle(fontSize: 12.5),
                      ),
                      onPressed: () =>
                          unawaited(music.playTrack(queue.first, queue: queue)),
                      icon: const Icon(PhosphorIconsFill.play, size: 13),
                      label: const Text('播放全部'),
                    ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                  : _error != null
                      ? Center(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(
                                _error!,
                                style: TextStyle(
                                  fontSize: 13,
                                  color: colors.dangerInk,
                                ),
                              ),
                              const SizedBox(height: 8),
                              TextButton(
                                onPressed: () => unawaited(_loadPage(reset: true)),
                                child: const Text('重试'),
                              ),
                            ],
                          ),
                        )
                      : _tracks.isEmpty
                          ? Center(
                              child: Text(
                                '歌单里还没有曲目',
                                style: TextStyle(
                                  fontSize: 13.5,
                                  color: colors.inkFaint,
                                ),
                              ),
                            )
                          : ListView.builder(
                              padding: const EdgeInsets.fromLTRB(12, 8, 12, 116),
                              itemCount: _tracks.length + (_hasMore ? 1 : 0),
                              itemBuilder: (context, idx) {
                                if (idx >= _tracks.length) {
                                  return Padding(
                                    padding: const EdgeInsets.symmetric(vertical: 12),
                                    child: Center(
                                      child: _loadingMore
                                          ? const SizedBox(
                                              width: 18,
                                              height: 18,
                                              child: CircularProgressIndicator(
                                                strokeWidth: 2,
                                              ),
                                            )
                                          : OutlinedButton(
                                              onPressed: () =>
                                                  unawaited(_loadPage(reset: false)),
                                              child: const Text('加载更多'),
                                            ),
                                    ),
                                  );
                                }
                                final item = _tracks[idx];
                                final track = queue[idx];
                                return Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    MusicTrackTile(
                                      controller: widget.controller,
                                      track: track,
                                      index: idx,
                                      isActive: currentId == track.id,
                                      onPlay: () => unawaited(
                                        music.playTrack(track, queue: queue),
                                      ),
                                      onDiscussInChat: widget.onDiscussInChat,
                                    ),
                                    if ((item.note ?? '').trim().isNotEmpty)
                                      Padding(
                                        padding: const EdgeInsets.fromLTRB(
                                          60,
                                          0,
                                          14,
                                          6,
                                        ),
                                        child: Text(
                                          '“${item.note!.trim()}”',
                                          style: TextStyle(
                                            fontSize: 12,
                                            height: 1.4,
                                            color: colors.inkQuiet,
                                          ),
                                        ),
                                      ),
                                  ],
                                );
                              },
                            ),
            ),
          ],
        );
      },
    );
  }
}
