import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'music_comments_sheet.dart';
import 'music_cover_art.dart';

/// 格式化歌曲时长 `mm:ss`。
String formatMusicDuration(double sec) {
  final safe = sec.isFinite && sec > 0 ? sec.floor() : 0;
  final mins = safe ~/ 60;
  final rem = safe % 60;
  return '${mins.toString().padLeft(2, '0')}:${rem.toString().padLeft(2, '0')}';
}

/// 统一单曲列表项：封面/序号、歌名、歌手·专辑、时长，以及红心/评论/下一首播放快捷按钮。
class MusicTrackTile extends StatelessWidget {
  const MusicTrackTile({
    super.key,
    required this.controller,
    required this.track,
    required this.onPlay,
    this.index,
    this.isActive = false,
    this.trailingMeta,
    this.onDiscussInChat,
  });

  final AppController controller;
  final MusicTrackView track;
  final VoidCallback onPlay;
  final int? index;
  final bool isActive;
  final String? trailingMeta;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final music = controller.musicController;
    final canLike =
        track.source == 'netease' && music.overview.neteaseAuth.isLoggedIn;
    final liked = music.isTrackLiked(track.id) || track.liked == true;
    final subtitle = [
      if (track.artist.trim().isNotEmpty) track.artist.trim(),
      if ((track.album ?? '').trim().isNotEmpty) track.album!.trim(),
    ].join(' · ');

    return Material(
      color: isActive ? colors.accentSoft.withValues(alpha: 0.65) : Colors.transparent,
      borderRadius: BorderRadius.circular(10),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: onPlay,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          child: Row(
            children: [
              if (index != null) ...[
                SizedBox(
                  width: 24,
                  child: isActive
                      ? Icon(
                          PhosphorIconsFill.speakerHigh,
                          size: 15,
                          color: colors.accent,
                        )
                      : Text(
                          '${index! + 1}',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.inkFaint,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                ),
                const SizedBox(width: 8),
              ],
              MusicCoverArt(
                coverUrl: track.coverUrl,
                size: 40,
                borderRadius: 8,
                isActive: isActive,
              ),
              const SizedBox(width: 11),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      track.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: isActive ? FontWeight.w600 : FontWeight.w500,
                        color: isActive ? colors.accent : colors.inkDeep,
                      ),
                    ),
                    if (subtitle.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ],
                  ],
                ),
              ),
              if (trailingMeta != null && trailingMeta!.isNotEmpty) ...[
                const SizedBox(width: 8),
                Text(
                  trailingMeta!,
                  style: TextStyle(
                    fontSize: 11.5,
                    color: colors.inkFaint,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ] else if (track.durationSec > 0) ...[
                const SizedBox(width: 8),
                Text(
                  formatMusicDuration(track.durationSec),
                  style: TextStyle(
                    fontSize: 11.5,
                    color: colors.inkFaint,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ],
              if (canLike)
                IconButton(
                  tooltip: liked ? '取消红心' : '喜欢',
                  visualDensity: VisualDensity.compact,
                  constraints: const BoxConstraints.tightFor(width: 32, height: 32),
                  padding: EdgeInsets.zero,
                  icon: Icon(
                    liked ? PhosphorIconsFill.heart : PhosphorIconsLight.heart,
                    size: 16,
                    color: liked ? colors.dangerInk : colors.inkQuiet,
                  ),
                  onPressed: () => unawaited(music.toggleLikeTrack(track.id)),
                ),
              if (!track.id.startsWith('local:'))
                IconButton(
                  key: Key('track_comments_btn_${track.id}'),
                  tooltip: '查看评论',
                  visualDensity: VisualDensity.compact,
                  constraints: const BoxConstraints.tightFor(width: 32, height: 32),
                  padding: EdgeInsets.zero,
                  icon: Icon(
                    PhosphorIconsLight.chatCircleText,
                    size: 16,
                    color: colors.inkQuiet,
                  ),
                  onPressed: () => unawaited(
                    showMusicCommentsSheet(
                      context,
                      controller: controller,
                      trackId: track.id,
                      trackTitle: track.title,
                      trackArtist: track.artist,
                      onDiscussInChat: onDiscussInChat,
                    ),
                  ),
                ),
              IconButton(
                tooltip: '下一首播放',
                visualDensity: VisualDensity.compact,
                constraints: const BoxConstraints.tightFor(width: 32, height: 32),
                padding: EdgeInsets.zero,
                icon: Icon(
                  PhosphorIconsLight.queue,
                  size: 16,
                  color: colors.inkQuiet,
                ),
                onPressed: () {
                  unawaited(music.enqueueNext(track));
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(
                      content: Text('已将《${track.title}》加入下一首'),
                      duration: const Duration(seconds: 2),
                      behavior: SnackBarBehavior.floating,
                    ),
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 歌单内联详情视图（支持 `playlist_track_all` 全量分页加载更多 + 播放全部 + 心动模式）。
class MusicPlaylistDetailView extends StatefulWidget {
  const MusicPlaylistDetailView({
    super.key,
    required this.controller,
    required this.playlistId,
    required this.title,
    this.subtitle,
    this.coverUrl,
    this.trackCount = 0,
    this.isFavorite = false,
    required this.onBack,
    this.onDiscussInChat,
  });

  final AppController controller;
  final String playlistId;
  final String title;
  final String? subtitle;
  final String? coverUrl;
  final int trackCount;
  final bool isFavorite;
  final VoidCallback onBack;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicPlaylistDetailView> createState() => _MusicPlaylistDetailViewState();
}

class _MusicPlaylistDetailViewState extends State<MusicPlaylistDetailView> {
  static const int _pageSize = 50;

  List<MusicTrackView> _tracks = const <MusicTrackView>[];
  int? _knownTotal;
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasMore = false;
  String? _error;
  int _reqEpoch = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_loadPage(reset: true));
  }

  @override
  void didUpdateWidget(covariant MusicPlaylistDetailView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.playlistId != widget.playlistId) {
      unawaited(_loadPage(reset: true));
    }
  }

  Future<void> _loadPage({required bool reset}) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = ++_reqEpoch;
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
      final page = await widget.controller.api.getMusicPlaylistTracksPage(
        profile,
        widget.playlistId,
        limit: _pageSize,
        offset: offset,
      );
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        if (reset) {
          _tracks = page.tracks;
        } else {
          final seen = _tracks.map((t) => t.id).toSet();
          _tracks = <MusicTrackView>[
            ..._tracks,
            ...page.tracks.where((t) => seen.add(t.id)),
          ];
        }
        final resolvedTotal = page.total ?? (widget.trackCount > 0 ? widget.trackCount : null);
        _knownTotal = resolvedTotal;
        final reachedKnownTotal =
            resolvedTotal != null && _tracks.length >= resolvedTotal;
        _hasMore = page.hasMore && !reachedKnownTotal;
        _loading = false;
        _loadingMore = false;
      });
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ListenableBuilder(
      listenable: widget.controller.musicController,
      builder: (context, _) {
        final music = widget.controller.musicController;
        final currentId = music.state.currentTrack?.id;
        final displayTotal = _knownTotal ?? (widget.trackCount > 0 ? widget.trackCount : null);
        final countLabel = displayTotal != null
            ? '${_tracks.length} / $displayTotal 首'
            : '${_tracks.length} 首';
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 16, 10),
              child: Row(
                children: [
                  IconButton(
                    key: const Key('music_playlist_back'),
                    tooltip: '返回',
                    onPressed: widget.onBack,
                    icon: Icon(PhosphorIconsLight.arrowLeft, size: 19, color: colors.inkDeep),
                  ),
                  const SizedBox(width: 4),
                  MusicCoverArt(
                    coverUrl: widget.coverUrl,
                    size: 46,
                    borderRadius: 10,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          widget.title,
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
                          [
                            if (widget.subtitle != null && widget.subtitle!.trim().isNotEmpty)
                              widget.subtitle!.trim(),
                            countLabel,
                          ].join(' · '),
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
                  if (widget.isFavorite &&
                      _tracks.isNotEmpty &&
                      music.overview.neteaseAuth.isLoggedIn) ...[
                    OutlinedButton.icon(
                      key: const Key('music_playlist_intelligence_btn'),
                      onPressed: () => unawaited(
                        music.startIntelligenceMode(
                          playlistId: widget.playlistId,
                          seedTrack: _tracks.first,
                        ),
                      ),
                      icon: const Icon(PhosphorIconsLight.sparkle, size: 14),
                      label: const Text('心动', style: TextStyle(fontSize: 12.5)),
                      style: OutlinedButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                    ),
                    const SizedBox(width: 8),
                  ],
                  FilledButton.icon(
                    key: const Key('music_playlist_play_all'),
                    onPressed: _tracks.isEmpty
                        ? null
                        : () => unawaited(
                              music.playTrack(_tracks.first, queue: _tracks),
                            ),
                    icon: const Icon(PhosphorIconsFill.play, size: 13),
                    label: const Text('播放全部', style: TextStyle(fontSize: 12.5)),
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
            Divider(height: 1, color: colors.hairline),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                  : _error != null
                      ? Center(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                              const SizedBox(height: 10),
                              OutlinedButton(
                                onPressed: () => unawaited(_loadPage(reset: true)),
                                child: const Text('重试'),
                              ),
                            ],
                          ),
                        )
                      : _tracks.isEmpty
                          ? Center(
                              child: Text(
                                '这个歌单暂时没有歌曲',
                                style: TextStyle(fontSize: 13, color: colors.inkFaint),
                              ),
                            )
                          : ListView.builder(
                              padding: const EdgeInsets.fromLTRB(12, 8, 12, 116),
                              itemCount: _tracks.length + (_hasMore ? 1 : 0),
                              itemBuilder: (context, idx) {
                                if (idx == _tracks.length) {
                                  return Padding(
                                    padding: const EdgeInsets.symmetric(vertical: 12),
                                    child: Center(
                                      child: OutlinedButton(
                                        key: const Key('music_playlist_load_more'),
                                        onPressed: _loadingMore
                                            ? null
                                            : () => unawaited(_loadPage(reset: false)),
                                        child: _loadingMore
                                            ? const SizedBox(
                                                width: 16,
                                                height: 16,
                                                child: CircularProgressIndicator(strokeWidth: 2),
                                              )
                                            : const Text('加载更多曲目'),
                                      ),
                                    ),
                                  );
                                }
                                final track = _tracks[idx];
                                return MusicTrackTile(
                                  controller: widget.controller,
                                  track: track,
                                  index: idx,
                                  isActive: currentId == track.id,
                                  onDiscussInChat: widget.onDiscussInChat,
                                  onPlay: () => unawaited(
                                    music.playTrack(track, queue: _tracks),
                                  ),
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

/// 专辑内联详情视图（搜索专辑点开查看与整张播放）。
class MusicAlbumDetailPane extends StatefulWidget {
  const MusicAlbumDetailPane({
    super.key,
    required this.controller,
    required this.albumId,
    required this.title,
    this.artist,
    this.coverUrl,
    required this.onBack,
    this.onDiscussInChat,
  });

  final AppController controller;
  final String albumId;
  final String title;
  final String? artist;
  final String? coverUrl;
  final VoidCallback onBack;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicAlbumDetailPane> createState() => _MusicAlbumDetailPaneState();
}

class _MusicAlbumDetailPaneState extends State<MusicAlbumDetailPane> {
  MusicAlbumDetailView? _detail;
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final res = await widget.controller.api.getMusicAlbumDetail(profile, widget.albumId);
      if (!mounted) return;
      setState(() {
        _detail = res;
        _loading = false;
      });
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final album = _detail;
    final tracks = album?.tracks ?? const <MusicTrackView>[];
    final cover = album?.coverUrl ?? widget.coverUrl;
    final artist = album?.artist ?? widget.artist ?? '';
    return ListenableBuilder(
      listenable: widget.controller.musicController,
      builder: (context, _) {
        final music = widget.controller.musicController;
        final currentId = music.state.currentTrack?.id;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 16, 10),
              child: Row(
                children: [
                  IconButton(
                    key: const Key('music_album_back'),
                    tooltip: '返回',
                    onPressed: widget.onBack,
                    icon: Icon(PhosphorIconsLight.arrowLeft, size: 19, color: colors.inkDeep),
                  ),
                  const SizedBox(width: 4),
                  MusicCoverArt(coverUrl: cover, size: 46, borderRadius: 10),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          widget.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 15.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        if (artist.isNotEmpty)
                          Text(
                            '$artist · ${tracks.length} 首',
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
                  FilledButton.icon(
                    onPressed: tracks.isEmpty
                        ? null
                        : () => unawaited(music.playTrack(tracks.first, queue: tracks)),
                    icon: const Icon(PhosphorIconsFill.play, size: 13),
                    label: const Text('播放专辑', style: TextStyle(fontSize: 12.5)),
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
            Divider(height: 1, color: colors.hairline),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                  : _error != null
                      ? Center(child: Text(_error!, style: TextStyle(color: colors.inkQuiet)))
                      : ListView.builder(
                          padding: const EdgeInsets.fromLTRB(12, 8, 12, 116),
                          itemCount: tracks.length,
                          itemBuilder: (context, idx) {
                            final track = tracks[idx];
                            return MusicTrackTile(
                              controller: widget.controller,
                              track: track,
                              index: idx,
                              isActive: currentId == track.id,
                              onDiscussInChat: widget.onDiscussInChat,
                              onPlay: () => unawaited(music.playTrack(track, queue: tracks)),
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
