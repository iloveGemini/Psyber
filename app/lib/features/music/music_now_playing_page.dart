import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/music/music_controller.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import '../hub/shelf_page.dart';
import 'music_comments_sheet.dart';
import 'music_cover_art.dart';

/// 沉浸播放详情页（Spec 13 §6.3）：
/// - 宽屏：左封面/播控/音质/白噪音，右三合一 Tab（歌词含双语翻译切换 / 评论 / 双人记事）；
/// - 窄屏：顶部切换「播放 / 歌词 / 评论 / 记事」，点击歌词可直接跳转进度。
class MusicNowPlayingPage extends StatefulWidget {
  const MusicNowPlayingPage({
    super.key,
    required this.controller,
    this.onOpenQueue,
    this.onDiscussInChat,
  });

  final AppController controller;
  final VoidCallback? onOpenQueue;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicNowPlayingPage> createState() => _MusicNowPlayingPageState();
}

class _MusicNowPlayingPageState extends State<MusicNowPlayingPage> {
  double? _scrubSec;
  int _rightTab = 0; // 0: 歌词, 1: 评论, 2: 双人记事
  int _mobileTab = 0; // 0: 播放, 1: 歌词, 2: 评论, 3: 双人记事
  final ScrollController _lyricsScroll = ScrollController();
  String _lastScrolledLyricTrackId = '';
  int _lastScrolledLyricIdx = -1;

  static const _noiseOptions = <({String id, String label, IconData icon})>[
    (id: 'rain', label: '雨声', icon: PhosphorIconsLight.cloudRain),
    (id: 'breeze', label: '微风', icon: PhosphorIconsLight.wind),
    (id: 'coffee', label: '咖啡馆', icon: PhosphorIconsLight.coffee),
  ];

  static const _qualityLabels = <String, String>{
    'standard': '标准',
    'higher': '较高',
    'exhigh': '极高',
    'lossless': '无损',
  };

  @override
  void dispose() {
    _lyricsScroll.dispose();
    super.dispose();
  }

  String _formatClock(double sec) {
    final safe = sec.isFinite && sec > 0 ? sec.floor() : 0;
    final mins = safe ~/ 60;
    final rem = safe % 60;
    return '${mins.toString().padLeft(2, '0')}:${rem.toString().padLeft(2, '0')}';
  }

  IconData _playModeIcon(String mode) {
    return switch (mode) {
      'single' => PhosphorIconsLight.repeatOnce,
      'random' => PhosphorIconsLight.shuffle,
      _ => PhosphorIconsLight.repeat,
    };
  }

  String _playModeLabel(String mode) {
    return switch (mode) {
      'single' => '单曲循环',
      'random' => '随机播放',
      'loop' => '列表循环',
      _ => '顺序播放',
    };
  }

  Future<void> _selectQuality(String quality) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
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

  void _maybeAutoScrollLyric(String trackId, int activeIdx) {
    if (trackId != _lastScrolledLyricTrackId) {
      _lastScrolledLyricTrackId = trackId;
      _lastScrolledLyricIdx = -1;
    }
    if (activeIdx < 0 || activeIdx == _lastScrolledLyricIdx) return;
    _lastScrolledLyricIdx = activeIdx;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_lyricsScroll.hasClients) return;
      final target = math.max(0.0, activeIdx * 48.0 - 110.0);
      final clamped = target.clamp(0.0, _lyricsScroll.position.maxScrollExtent);
      _lyricsScroll.animateTo(
        clamped,
        duration: const Duration(milliseconds: 260),
        curve: Curves.easeOutCubic,
      );
    });
  }

  Widget _buildPlaybackPane(
    BuildContext context,
    MusicController music, {
    required bool compact,
  }) {
    final colors = context.colors;
    final state = music.state;
    final track = state.currentTrack;
    final isNoise = state.soundTrackMode == 'noise';
    final queue = state.queue;

    final noiseLabel = switch (state.activeNoiseTrack) {
      'breeze' => '微风',
      'coffee' => '咖啡馆',
      _ => '雨声',
    };
    final headline = isNoise
        ? '白噪音 · $noiseLabel'
        : (track != null ? track.title : '唱片机静候中');
    final subtitle = isNoise
        ? (music.isPlaying ? '伴生声景播放中' : '已暂停')
        : (track != null
            ? [
                if (track.artist.trim().isNotEmpty) track.artist.trim(),
                if ((track.album ?? '').trim().isNotEmpty) track.album!.trim(),
              ].join(' · ')
            : '挑选一首歌或开启白噪音');

    final rawDuration = music.durationSec > 0
        ? music.durationSec
        : (track != null && track.durationSec > 0 ? track.durationSec : 0.0);
    final sliderMax = math.max(1.0, rawDuration);
    final sliderVal = (_scrubSec ?? music.positionSec).clamp(0.0, sliderMax);

    final artSize = compact ? 200.0 : 240.0;

    return SingleChildScrollView(
      padding: EdgeInsets.fromLTRB(compact ? 22 : 28, 12, compact ? 22 : 28, 24),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          MusicCoverArt(
            coverUrl: isNoise ? null : track?.coverUrl,
            size: artSize,
            borderRadius: 18,
            isCircle: isNoise || track == null,
            fallbackIcon: isNoise
                ? _noiseOptions
                    .firstWhere(
                      (e) => e.id == state.activeNoiseTrack,
                      orElse: () => _noiseOptions.first,
                    )
                    .icon
                : PhosphorIconsLight.vinylRecord,
            isActive: music.isPlaying,
          ),
          const SizedBox(height: 20),
          Text(
            headline,
            textAlign: TextAlign.center,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: compact ? 19 : 21,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            subtitle,
            textAlign: TextAlign.center,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 13, color: colors.inkQuiet),
          ),
          if (!isNoise && track != null) ...[
            const SizedBox(height: 20),
            SliderTheme(
              data: SliderTheme.of(context).copyWith(
                trackHeight: 3,
                thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 5.5),
                overlayShape: const RoundSliderOverlayShape(overlayRadius: 12),
                activeTrackColor: colors.accent,
                inactiveTrackColor: colors.hairline,
                thumbColor: colors.accent,
              ),
              child: Slider(
                value: sliderVal,
                min: 0,
                max: sliderMax,
                onChanged: rawDuration > 0 ? (v) => setState(() => _scrubSec = v) : null,
                onChangeEnd: rawDuration > 0
                    ? (v) {
                        setState(() => _scrubSec = null);
                        unawaited(music.seek(v));
                      }
                    : null,
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6),
              child: Row(
                children: [
                  Text(
                    _formatClock(sliderVal),
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.inkQuiet,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                  const Spacer(),
                  Text(
                    _formatClock(rawDuration),
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.inkQuiet,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              ),
            ),
          ] else
            const SizedBox(height: 22),
          const SizedBox(height: 12),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              IconButton(
                tooltip: _playModeLabel(state.playMode),
                onPressed: () => unawaited(music.cyclePlayMode()),
                icon: Icon(_playModeIcon(state.playMode), size: 20, color: colors.inkQuiet),
              ),
              const SizedBox(width: 8),
              IconButton(
                tooltip: '上一首',
                onPressed: queue.length > 1 ? () => unawaited(music.playPrev()) : null,
                icon: Icon(
                  PhosphorIconsLight.skipBack,
                  size: 24,
                  color: queue.length > 1 ? colors.inkDeep : colors.inkFaint,
                ),
              ),
              const SizedBox(width: 10),
              IconButton(
                key: const Key('now_playing_toggle_btn'),
                tooltip: music.isPlaying ? '暂停' : '播放',
                iconSize: 48,
                onPressed: () => unawaited(music.togglePlay()),
                icon: Icon(
                  music.isPlaying
                      ? PhosphorIconsFill.pauseCircle
                      : PhosphorIconsFill.playCircle,
                  size: 48,
                  color: colors.accent,
                ),
              ),
              const SizedBox(width: 10),
              IconButton(
                tooltip: '下一首',
                onPressed: (queue.length > 1 || music.isRoaming)
                    ? () => unawaited(music.playNext())
                    : null,
                icon: Icon(
                  PhosphorIconsLight.skipForward,
                  size: 24,
                  color: (queue.length > 1 || music.isRoaming)
                      ? colors.inkDeep
                      : colors.inkFaint,
                ),
              ),
              const SizedBox(width: 8),
              if (track != null &&
                  !isNoise &&
                  track.source == 'netease' &&
                  music.overview.neteaseAuth.isLoggedIn)
                IconButton(
                  tooltip: music.isCurrentLiked ? '取消红心' : '喜欢',
                  onPressed: () => unawaited(music.toggleLikeCurrent()),
                  icon: Icon(
                    music.isCurrentLiked
                        ? PhosphorIconsFill.heart
                        : PhosphorIconsLight.heart,
                    size: 20,
                    color: music.isCurrentLiked ? colors.dangerInk : colors.inkQuiet,
                  ),
                )
              else
                const SizedBox(width: 40),
            ],
          ),
          const SizedBox(height: 14),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            alignment: WrapAlignment.center,
            children: [
              if (music.isFmMode && track != null)
                ActionChip(
                  avatar: Icon(PhosphorIconsLight.trash, size: 14, color: colors.inkQuiet),
                  label: const Text('不喜欢', style: TextStyle(fontSize: 12)),
                  onPressed: () => unawaited(music.trashCurrentFmTrack()),
                ),
              if (!isNoise && track != null && track.source == 'netease')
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
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    decoration: BoxDecoration(
                      color: colors.celadonWash,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      '音质 · ${_qualityLabels[music.neteaseQuality] ?? music.neteaseQuality}',
                      style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                    ),
                  ),
                ),
              for (final opt in _noiseOptions)
                ChoiceChip(
                  avatar: Icon(opt.icon, size: 14),
                  label: Text(opt.label, style: const TextStyle(fontSize: 12)),
                  selected: isNoise && state.activeNoiseTrack == opt.id && music.isPlaying,
                  onSelected: (_) {
                    if (isNoise && state.activeNoiseTrack == opt.id && music.isPlaying) {
                      unawaited(music.togglePlay());
                    } else {
                      unawaited(music.startWhiteNoise(opt.id));
                    }
                  },
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildLyricsPane(BuildContext context, MusicController music) {
    final colors = context.colors;
    final lines = music.lyrics;
    final activeIdx = music.activeLyricIndex;
    _maybeAutoScrollLyric(music.state.currentTrack?.id ?? '', activeIdx);

    if (lines.isEmpty) {
      return Center(
        child: Text(
          music.state.soundTrackMode == 'noise' ? '伴生声景无歌词' : '暂无时间轴歌词',
          style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
        ),
      );
    }

    return Column(
      children: [
        if (music.hasTranslatedLyrics)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                InkWell(
                  key: const Key('now_playing_tlyric_toggle'),
                  borderRadius: BorderRadius.circular(999),
                  onTap: music.toggleTranslatedLyrics,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    decoration: BoxDecoration(
                      color: music.showTranslatedLyrics
                          ? colors.accentSoft
                          : colors.celadonWash,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      music.showTranslatedLyrics ? '译 · 开' : '译 · 关',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: music.showTranslatedLyrics
                            ? colors.inkDeep
                            : colors.inkQuiet,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        Expanded(
          child: ListView.builder(
            controller: _lyricsScroll,
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 64),
            itemCount: lines.length,
            itemBuilder: (context, idx) {
              final line = lines[idx];
              final isActive = idx == activeIdx;
              final translated = music.showTranslatedLyrics
                  ? music.translatedTextFor(line.timeSec)
                  : null;
              return InkWell(
                borderRadius: BorderRadius.circular(10),
                onTap: () => unawaited(music.seek(line.timeSec)),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        line.text,
                        style: TextStyle(
                          fontSize: isActive ? 16 : 14.5,
                          height: 1.5,
                          fontWeight: isActive ? FontWeight.w600 : FontWeight.w400,
                          color: isActive ? colors.inkDeep : colors.inkQuiet,
                        ),
                      ),
                      if (translated != null && translated.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          translated,
                          style: TextStyle(
                            fontSize: 12.5,
                            height: 1.4,
                            color: isActive
                                ? colors.inkQuiet
                                : colors.inkFaint,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }

  Widget _buildCommentsPane(MusicTrackView? track) {
    if (track == null || track.id.startsWith('local:')) {
      return Center(
        child: Text(
          '当前曲目暂无在线评论',
          style: TextStyle(fontSize: 13.5, color: context.colors.inkFaint),
        ),
      );
    }
    return MusicCommentsPanel(
      controller: widget.controller,
      trackId: track.id,
      trackTitle: track.title,
      trackArtist: track.artist,
      onDiscussInChat: () {
        Navigator.of(context).pop();
        widget.onDiscussInChat?.call();
      },
    );
  }

  Widget _buildDualNotesPane() {
    return ShelfPage(
      controller: widget.controller,
      fixedKind: 'music',
      spaceTitle: '双人唱片架',
      embedded: true,
      isWide: false,
      showEmbeddedTitle: false,
      reserveMacTopInset: false,
      onDiscussInChat: () {
        Navigator.of(context).pop();
        widget.onDiscussInChat?.call();
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;

    return Scaffold(
      key: const Key('music_now_playing_page'),
      backgroundColor: colors.mineralCanvas,
      appBar: AppBar(
        backgroundColor: colors.mineralCanvas,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        leading: IconButton(
          key: const Key('now_playing_close_btn'),
          tooltip: '返回',
          icon: Icon(PhosphorIconsLight.caretDown, color: colors.inkDeep),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: isWide
            ? null
            : Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  for (final (idx, label) in const [
                    (0, '播放'),
                    (1, '歌词'),
                    (2, '评论'),
                    (3, '记事'),
                  ])
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      child: InkWell(
                        key: Key('now_playing_mobile_tab_$idx'),
                        borderRadius: BorderRadius.circular(999),
                        onTap: () => setState(() {
                          _mobileTab = idx;
                          if (idx == 1) _lastScrolledLyricIdx = -1;
                        }),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          decoration: BoxDecoration(
                            color: _mobileTab == idx
                                ? colors.accentSoft
                                : Colors.transparent,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            label,
                            style: TextStyle(
                              fontSize: 13,
                              fontWeight: _mobileTab == idx
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                              color: _mobileTab == idx
                                  ? colors.inkDeep
                                  : colors.inkQuiet,
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
        centerTitle: true,
        actions: [
          if (widget.onOpenQueue != null)
            IconButton(
              key: const Key('now_playing_queue_btn'),
              tooltip: '播放队列',
              icon: Icon(PhosphorIconsLight.queue, color: colors.inkDeep),
              onPressed: widget.onOpenQueue,
            ),
          const SizedBox(width: 6),
        ],
      ),
      body: ListenableBuilder(
        listenable: widget.controller.musicController,
        builder: (context, _) {
          final music = widget.controller.musicController;
          final track = music.state.currentTrack;

          if (!isWide) {
            return switch (_mobileTab) {
              1 => _buildLyricsPane(context, music),
              2 => _buildCommentsPane(track),
              3 => _buildDualNotesPane(),
              _ => _buildPlaybackPane(context, music, compact: true),
            };
          }

          return Row(
            children: [
              SizedBox(
                width: 400,
                child: Center(
                  child: _buildPlaybackPane(context, music, compact: false),
                ),
              ),
              VerticalDivider(width: 1, color: colors.hairline),
              Expanded(
                child: Column(
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 8, 20, 8),
                      child: Row(
                        children: [
                          for (final (idx, label) in const [
                            (0, '歌词'),
                            (1, '评论'),
                            (2, '双人记事'),
                          ])
                            Padding(
                              padding: const EdgeInsets.only(right: 8),
                              child: InkWell(
                                key: Key('now_playing_tab_$idx'),
                                borderRadius: BorderRadius.circular(999),
                                onTap: () => setState(() {
                                  _rightTab = idx;
                                  if (idx == 0) _lastScrolledLyricIdx = -1;
                                }),
                                child: Container(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 14,
                                    vertical: 6,
                                  ),
                                  decoration: BoxDecoration(
                                    color: _rightTab == idx
                                        ? colors.accentSoft
                                        : Colors.transparent,
                                    borderRadius: BorderRadius.circular(999),
                                  ),
                                  child: Text(
                                    label,
                                    style: TextStyle(
                                      fontSize: 13.5,
                                      fontWeight: _rightTab == idx
                                          ? FontWeight.w600
                                          : FontWeight.w400,
                                      color: _rightTab == idx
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
                    Divider(height: 1, color: colors.hairline),
                    Expanded(
                      child: switch (_rightTab) {
                        1 => _buildCommentsPane(track),
                        2 => _buildDualNotesPane(),
                        _ => _buildLyricsPane(context, music),
                      },
                    ),
                  ],
                ),
              ),
            ],
          );
        },
      ),
    );
  }
}
