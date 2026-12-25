import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'music_track_tile.dart';

/// 唱片机「发现与漫游」分区：私人漫游 FM、每日推荐与氛围白噪音开关。
class MusicDiscoverTab extends StatefulWidget {
  const MusicDiscoverTab({
    super.key,
    required this.controller,
    this.isVisible = true,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool isVisible;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicDiscoverTab> createState() => _MusicDiscoverTabState();
}

class _MusicDiscoverTabState extends State<MusicDiscoverTab> {
  List<MusicTrackView> _recommends = const <MusicTrackView>[];
  bool _loading = false;
  bool _loadedOnce = false;
  String? _error;
  int _reqEpoch = 0;
  String? _lastProfileKey;

  static const _noiseOptions = <({String id, String label, IconData icon})>[
    (id: 'rain', label: '壁炉细雨', icon: PhosphorIconsLight.cloudRain),
    (id: 'breeze', label: '微风树影', icon: PhosphorIconsLight.wind),
    (id: 'coffee', label: '街角咖啡', icon: PhosphorIconsLight.coffee),
  ];

  String? _profileKey(ConnectionProfile? p) =>
      p == null ? null : '${p.baseUrl}|${p.instanceId}|${p.deviceId}';

  @override
  void initState() {
    super.initState();
    _lastProfileKey = _profileKey(widget.controller.profileNotifier.value);
    widget.controller.profileNotifier.addListener(_onProfileChanged);
    if (widget.isVisible) {
      unawaited(_loadRecommends());
    }
  }

  @override
  void didUpdateWidget(covariant MusicDiscoverTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isVisible && !oldWidget.isVisible && !_loadedOnce) {
      unawaited(_loadRecommends());
    }
  }

  @override
  void dispose() {
    widget.controller.profileNotifier.removeListener(_onProfileChanged);
    super.dispose();
  }

  void _onProfileChanged() {
    final nextKey = _profileKey(widget.controller.profileNotifier.value);
    if (nextKey == _lastProfileKey) return;
    _lastProfileKey = nextKey;
    _reqEpoch += 1;
    setState(() {
      _recommends = const <MusicTrackView>[];
      _loadedOnce = false;
      _loading = false;
      _error = null;
    });
    if (nextKey != null && widget.isVisible) {
      unawaited(_loadRecommends());
    }
  }

  Future<void> _loadRecommends() async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = ++_reqEpoch;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final list = await widget.controller.api.getMusicRecommend(profile);
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _recommends = list;
        _loadedOnce = true;
        _loading = false;
      });
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _loading = false;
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
        final state = music.state;
        final isNoise = state.soundTrackMode == 'noise';
        final currentId = state.currentTrack?.id;

        return RefreshIndicator(
          onRefresh: _loadRecommends,
          child: CustomScrollView(
            slivers: [
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      // 私人漫游 FM 卡片
                      Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: colors.letterSurface,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(
                            color: music.isFmMode ? colors.accentBorder : colors.hairline,
                          ),
                        ),
                        child: Row(
                          children: [
                            Container(
                              width: 44,
                              height: 44,
                              decoration: BoxDecoration(
                                color: music.isFmMode
                                    ? colors.accentSoft
                                    : colors.celadonWash,
                                borderRadius: BorderRadius.circular(12),
                              ),
                              child: Icon(
                                PhosphorIconsLight.radio,
                                size: 22,
                                color: music.isFmMode ? colors.accent : colors.inkQuiet,
                              ),
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    '私人漫游 FM',
                                    style: TextStyle(
                                      fontSize: 14.5,
                                      fontWeight: FontWeight.w600,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    music.isFmMode && state.currentTrack != null
                                        ? '正在漫游：${state.currentTrack!.title}'
                                        : '无限续播你的口味推荐',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                                  ),
                                ],
                              ),
                            ),
                            if (music.isFmMode && state.currentTrack != null) ...[
                              IconButton(
                                key: const Key('music_fm_trash_btn'),
                                tooltip: '不喜欢',
                                onPressed: () => unawaited(music.trashCurrentFmTrack()),
                                icon: Icon(
                                  PhosphorIconsLight.trash,
                                  size: 18,
                                  color: colors.inkQuiet,
                                ),
                              ),
                              IconButton(
                                tooltip: '下一首',
                                onPressed: () => unawaited(music.playNext()),
                                icon: Icon(
                                  PhosphorIconsLight.skipForward,
                                  size: 18,
                                  color: colors.inkDeep,
                                ),
                              ),
                            ] else
                              FilledButton.icon(
                                key: const Key('music_start_fm_btn'),
                                onPressed: () => unawaited(music.startPersonalFm()),
                                icon: const Icon(PhosphorIconsFill.play, size: 13),
                                label: const Text('开始漫游', style: TextStyle(fontSize: 12.5)),
                                style: FilledButton.styleFrom(
                                  backgroundColor: colors.accent,
                                  foregroundColor: colors.onAccent,
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 12,
                                    vertical: 7,
                                  ),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                              ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 12),
                      // 氛围白噪音独立声景条
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          for (final opt in _noiseOptions)
                            ChoiceChip(
                              key: Key('music_noise_chip_${opt.id}'),
                              avatar: Icon(opt.icon, size: 14),
                              label: Text(opt.label, style: const TextStyle(fontSize: 12.5)),
                              selected: isNoise &&
                                  state.activeNoiseTrack == opt.id &&
                                  music.isPlaying,
                              onSelected: (_) {
                                if (isNoise &&
                                    state.activeNoiseTrack == opt.id &&
                                    music.isPlaying) {
                                  unawaited(music.togglePlay());
                                } else {
                                  unawaited(music.startWhiteNoise(opt.id));
                                }
                              },
                            ),
                        ],
                      ),
                      const SizedBox(height: 16),
                      Row(
                        children: [
                          Text(
                            '每日推荐',
                            style: TextStyle(
                              fontSize: 14.5,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                          const Spacer(),
                          if (_recommends.isNotEmpty)
                            TextButton.icon(
                              onPressed: () => unawaited(
                                music.playTrack(_recommends.first, queue: _recommends),
                              ),
                              icon: const Icon(PhosphorIconsFill.play, size: 13),
                              label: const Text('播放全部', style: TextStyle(fontSize: 12.5)),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
              if (_loading && _recommends.isEmpty)
                const SliverFillRemaining(
                  child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                )
              else if (_error != null && _recommends.isEmpty)
                SliverFillRemaining(
                  child: Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                        const SizedBox(height: 10),
                        OutlinedButton(
                          onPressed: () => unawaited(_loadRecommends()),
                          child: const Text('重试'),
                        ),
                      ],
                    ),
                  ),
                )
              else if (_recommends.isEmpty)
                SliverFillRemaining(
                  child: Center(
                    child: Text(
                      '暂无推荐歌曲',
                      style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
                    ),
                  ),
                )
              else
                SliverPadding(
                  padding: const EdgeInsets.fromLTRB(12, 0, 12, 116),
                  sliver: SliverList.builder(
                    itemCount: _recommends.length,
                    itemBuilder: (context, idx) {
                      final track = _recommends[idx];
                      return MusicTrackTile(
                        controller: widget.controller,
                        track: track,
                        index: idx,
                        isActive: currentId == track.id,
                        onDiscussInChat: widget.onDiscussInChat,
                        onPlay: () =>
                            unawaited(music.playTrack(track, queue: _recommends)),
                      );
                    },
                  ),
                ),
            ],
          ),
        );
      },
    );
  }
}
