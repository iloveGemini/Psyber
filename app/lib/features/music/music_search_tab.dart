import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'music_cover_art.dart';
import 'music_podcast_tab.dart';
import 'music_track_tile.dart';

/// 唱片机「搜索」分区（Spec 13 §6.2）：
/// - 统一走网易云音源（彻底移除本地曲库筛选）；
/// - 支持按「单曲 / 歌单 / 专辑」分 Tab 搜索并内联点开歌单与专辑播放。
class MusicSearchTab extends StatefulWidget {
  const MusicSearchTab({
    super.key,
    required this.controller,
    this.onDiscussInChat,
  });

  final AppController controller;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicSearchTab> createState() => _MusicSearchTabState();
}

class _MusicSearchTabState extends State<MusicSearchTab> {
  final TextEditingController _queryController = TextEditingController();
  String _searchType = 'song'; // 'song' | 'playlist' | 'album' | 'podcast' | 'voice'
  bool _searching = false;
  bool _hasSearched = false;
  String? _error;

  List<MusicTrackView> _songs = const <MusicTrackView>[];
  List<MusicSearchPlaylistView> _playlists = const <MusicSearchPlaylistView>[];
  List<MusicSearchAlbumView> _albums = const <MusicSearchAlbumView>[];
  List<PodcastRadioView> _podcasts = const <PodcastRadioView>[];
  List<PodcastProgramView> _voices = const <PodcastProgramView>[];

  MusicSearchPlaylistView? _openedPlaylist;
  MusicSearchAlbumView? _openedAlbum;
  PodcastRadioView? _openedPodcast;
  int _reqEpoch = 0;

  @override
  void dispose() {
    _queryController.dispose();
    super.dispose();
  }

  Future<void> _runSearch() async {
    final profile = widget.controller.profileNotifier.value;
    final query = _queryController.text.trim();
    if (profile == null || query.isEmpty) return;
    final epoch = ++_reqEpoch;
    setState(() {
      _searching = true;
      _hasSearched = true;
      _error = null;
      _openedPlaylist = null;
      _openedAlbum = null;
      _openedPodcast = null;
    });
    try {
      if (_searchType == 'playlist') {
        final list = await widget.controller.api.searchMusicPlaylists(
          profile,
          query: query,
          limit: 20,
        );
        if (!mounted || epoch != _reqEpoch) return;
        setState(() {
          _playlists = list;
          _searching = false;
        });
      } else if (_searchType == 'album') {
        final list = await widget.controller.api.searchMusicAlbums(
          profile,
          query: query,
          limit: 20,
        );
        if (!mounted || epoch != _reqEpoch) return;
        setState(() {
          _albums = list;
          _searching = false;
        });
      } else if (_searchType == 'podcast') {
        final list = await widget.controller.api.searchPodcasts(
          profile,
          query,
          limit: 20,
        );
        if (!mounted || epoch != _reqEpoch) return;
        setState(() {
          _podcasts = list;
          _searching = false;
        });
      } else if (_searchType == 'voice') {
        final list = await widget.controller.api.searchVoices(
          profile,
          query,
          limit: 20,
        );
        if (!mounted || epoch != _reqEpoch) return;
        setState(() {
          _voices = list;
          _searching = false;
        });
      } else {
        final list = await widget.controller.api.searchMusic(
          profile,
          query: query,
          source: 'netease',
          limit: 25,
        );
        if (!mounted || epoch != _reqEpoch) return;
        setState(() {
          _songs = list;
          _searching = false;
        });
      }
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _searching = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    if (_openedPlaylist != null) {
      final pl = _openedPlaylist!;
      return MusicPlaylistDetailView(
        controller: widget.controller,
        playlistId: pl.prefixedId,
        title: pl.title,
        subtitle: pl.creator,
        coverUrl: pl.coverUrl,
        trackCount: pl.trackCount,
        onBack: () => setState(() => _openedPlaylist = null),
        onDiscussInChat: widget.onDiscussInChat,
      );
    }
    if (_openedAlbum != null) {
      final alb = _openedAlbum!;
      return MusicAlbumDetailPane(
        controller: widget.controller,
        albumId: alb.id,
        title: alb.title,
        artist: alb.artist,
        coverUrl: alb.coverUrl,
        onBack: () => setState(() => _openedAlbum = null),
        onDiscussInChat: widget.onDiscussInChat,
      );
    }
    if (_openedPodcast != null) {
      final radio = _openedPodcast!;
      return PodcastRadioDetailPane(
        controller: widget.controller,
        radio: radio,
        onBack: () => setState(() => _openedPodcast = null),
        onDiscussInChat: widget.onDiscussInChat,
      );
    }

    const types = <(String, String)>[
      ('song', '单曲'),
      ('playlist', '歌单'),
      ('album', '专辑'),
      ('podcast', '播客'),
      ('voice', '声音'),
    ];

    return ListenableBuilder(
      listenable: widget.controller.musicController,
      builder: (context, _) {
        final music = widget.controller.musicController;
        final currentId = music.state.currentTrack?.id;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const Key('music_search_input'),
                      controller: _queryController,
                      textInputAction: TextInputAction.search,
                      onSubmitted: (_) => unawaited(_runSearch()),
                      decoration: InputDecoration(
                        hintText: '搜索歌曲、歌手、歌单或专辑',
                        prefixIcon: Icon(
                          PhosphorIconsLight.magnifyingGlass,
                          size: 17,
                          color: colors.inkQuiet,
                        ),
                        isDense: true,
                        filled: true,
                        fillColor: colors.letterSurface,
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 10,
                        ),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(12),
                          borderSide: BorderSide(color: colors.hairline),
                        ),
                        enabledBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(12),
                          borderSide: BorderSide(color: colors.hairline),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const Key('music_search_submit'),
                    onPressed: _searching ? null : () => unawaited(_runSearch()),
                    style: FilledButton.styleFrom(
                      backgroundColor: colors.accent,
                      foregroundColor: colors.onAccent,
                      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(12),
                      ),
                    ),
                    child: const Text('搜索', style: TextStyle(fontSize: 13)),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 2, 16, 8),
              child: Row(
                children: [
                  for (final (key, label) in types)
                    Padding(
                      padding: const EdgeInsets.only(right: 8),
                      child: InkWell(
                        key: Key('music_search_type_$key'),
                        borderRadius: BorderRadius.circular(999),
                        onTap: () {
                          if (_searchType == key) return;
                          setState(() => _searchType = key);
                          if (_queryController.text.trim().isNotEmpty) {
                            unawaited(_runSearch());
                          }
                        },
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
                          decoration: BoxDecoration(
                            color: _searchType == key
                                ? colors.accentSoft
                                : colors.celadonWash.withValues(alpha: 0.6),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            label,
                            style: TextStyle(
                              fontSize: 12.5,
                              fontWeight: _searchType == key
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                              color: _searchType == key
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
            Expanded(
              child: _searching
                  ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                  : _error != null
                      ? Center(
                          child: Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                        )
                      : !_hasSearched
                          ? Center(
                              child: Text(
                                '输入歌名、歌手或关键词开始搜索',
                                style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
                              ),
                            )
                          : switch (_searchType) {
                              'playlist' => _playlists.isEmpty
                                  ? Center(
                                      child: Text(
                                        '未找到相关歌单',
                                        style: TextStyle(
                                          fontSize: 13.5,
                                          color: colors.inkFaint,
                                        ),
                                      ),
                                    )
                                  : ListView.builder(
                                      padding: const EdgeInsets.fromLTRB(12, 4, 12, 116),
                                      itemCount: _playlists.length,
                                      itemBuilder: (context, idx) {
                                        final pl = _playlists[idx];
                                        return ListTile(
                                          shape: RoundedRectangleBorder(
                                            borderRadius: BorderRadius.circular(10),
                                          ),
                                          leading: MusicCoverArt(
                                            coverUrl: pl.coverUrl,
                                            size: 44,
                                            borderRadius: 8,
                                            fallbackIcon: PhosphorIconsLight.playlist,
                                          ),
                                          title: Text(
                                            pl.title,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 14,
                                              fontWeight: FontWeight.w500,
                                              color: colors.inkDeep,
                                            ),
                                          ),
                                          subtitle: Text(
                                            '${pl.creator} · ${pl.trackCount} 首',
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 12,
                                              color: colors.inkQuiet,
                                              fontFeatures: const [
                                                FontFeature.tabularFigures(),
                                              ],
                                            ),
                                          ),
                                          trailing: Icon(
                                            PhosphorIconsLight.caretRight,
                                            size: 16,
                                            color: colors.inkFaint,
                                          ),
                                          onTap: () => setState(() => _openedPlaylist = pl),
                                        );
                                      },
                                    ),
                              'album' => _albums.isEmpty
                                  ? Center(
                                      child: Text(
                                        '未找到相关专辑',
                                        style: TextStyle(
                                          fontSize: 13.5,
                                          color: colors.inkFaint,
                                        ),
                                      ),
                                    )
                                  : ListView.builder(
                                      padding: const EdgeInsets.fromLTRB(12, 4, 12, 116),
                                      itemCount: _albums.length,
                                      itemBuilder: (context, idx) {
                                        final alb = _albums[idx];
                                        return ListTile(
                                          shape: RoundedRectangleBorder(
                                            borderRadius: BorderRadius.circular(10),
                                          ),
                                          leading: MusicCoverArt(
                                            coverUrl: alb.coverUrl,
                                            size: 44,
                                            borderRadius: 8,
                                          ),
                                          title: Text(
                                            alb.title,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 14,
                                              fontWeight: FontWeight.w500,
                                              color: colors.inkDeep,
                                            ),
                                          ),
                                          subtitle: Text(
                                            [
                                              alb.artist,
                                              if (alb.year != null) '${alb.year}',
                                              if (alb.trackCount > 0) '${alb.trackCount} 首',
                                            ].join(' · '),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 12,
                                              color: colors.inkQuiet,
                                              fontFeatures: const [
                                                FontFeature.tabularFigures(),
                                              ],
                                            ),
                                          ),
                                          trailing: Icon(
                                            PhosphorIconsLight.caretRight,
                                            size: 16,
                                            color: colors.inkFaint,
                                          ),
                                          onTap: () => setState(() => _openedAlbum = alb),
                                        );
                                      },
                                    ),
                              'podcast' => _podcasts.isEmpty
                                  ? Center(
                                      child: Text(
                                        '未找到相关播客',
                                        style: TextStyle(
                                          fontSize: 13.5,
                                          color: colors.inkFaint,
                                        ),
                                      ),
                                    )
                                  : ListView.builder(
                                      padding: const EdgeInsets.fromLTRB(12, 4, 12, 116),
                                      itemCount: _podcasts.length,
                                      itemBuilder: (context, idx) {
                                        final radio = _podcasts[idx];
                                        return ListTile(
                                          contentPadding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 2,
                                          ),
                                          shape: RoundedRectangleBorder(
                                            borderRadius: BorderRadius.circular(10),
                                          ),
                                          leading: MusicCoverArt(
                                            coverUrl: radio.coverUrl,
                                            size: 46,
                                            borderRadius: 8,
                                            fallbackIcon: PhosphorIconsLight.microphoneStage,
                                          ),
                                          title: Text(
                                            radio.title,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 13.5,
                                              fontWeight: FontWeight.w500,
                                              color: colors.inkDeep,
                                            ),
                                          ),
                                          subtitle: Text(
                                            [
                                              if (radio.host.isNotEmpty) radio.host,
                                              if (radio.programCount > 0) '${radio.programCount} 期',
                                            ].join(' · '),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 12,
                                              color: colors.inkQuiet,
                                            ),
                                          ),
                                          trailing: Icon(
                                            PhosphorIconsLight.caretRight,
                                            size: 16,
                                            color: colors.inkFaint,
                                          ),
                                          onTap: () => setState(() => _openedPodcast = radio),
                                        );
                                      },
                                    ),
                              'voice' => _voices.isEmpty
                                  ? Center(
                                      child: Text(
                                        '未找到相关声音',
                                        style: TextStyle(
                                          fontSize: 13.5,
                                          color: colors.inkFaint,
                                        ),
                                      ),
                                    )
                                  : ListView.builder(
                                      padding: const EdgeInsets.fromLTRB(12, 4, 12, 116),
                                      itemCount: _voices.length,
                                      itemBuilder: (context, idx) {
                                        final prog = _voices[idx];
                                        final track = prog.toTrackView();
                                        return MusicTrackTile(
                                          controller: widget.controller,
                                          track: track,
                                          index: idx,
                                          isActive: currentId == track.id,
                                          onDiscussInChat: widget.onDiscussInChat,
                                          onPlay: () => unawaited(
                                            music.playTrack(
                                              track,
                                              queue: _voices
                                                  .map((v) => v.toTrackView())
                                                  .toList(growable: false),
                                            ),
                                          ),
                                        );
                                      },
                                    ),
                              _ => _songs.isEmpty
                                  ? Center(
                                      child: Text(
                                        '未找到相关歌曲',
                                        style: TextStyle(
                                          fontSize: 13.5,
                                          color: colors.inkFaint,
                                        ),
                                      ),
                                    )
                                  : ListView.builder(
                                      padding: const EdgeInsets.fromLTRB(12, 4, 12, 116),
                                      itemCount: _songs.length,
                                      itemBuilder: (context, idx) {
                                        final track = _songs[idx];
                                        return MusicTrackTile(
                                          controller: widget.controller,
                                          track: track,
                                          index: idx,
                                          isActive: currentId == track.id,
                                          onDiscussInChat: widget.onDiscussInChat,
                                          onPlay: () => unawaited(
                                            music.playTrack(track, queue: _songs),
                                          ),
                                        );
                                      },
                                    ),
                            },
            ),
          ],
        );
      },
    );
  }
}
