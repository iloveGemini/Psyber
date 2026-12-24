import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import '../music/music_cover_art.dart';
import '../music/music_drawer_sheet.dart';
import 'book_file_picker.dart';
import 'shelf_page.dart';

/// Spec 12 §3.1 · 「书架」一级生活空间：
/// - 已导入正文电子书点击直进阅读器续读；
/// - 纸质书/手账点击进详情页，电子书亦保留右侧手账入口与阅读器内入口。
class BookshelfPage extends StatelessWidget {
  const BookshelfPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.bookFilePicker,
    this.bookFilesPicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final BookFilePicker? bookFilePicker;
  final BookFilesPicker? bookFilesPicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return ShelfPage(
      key: const Key('bookshelf_space_page'),
      controller: controller,
      fixedKind: 'book',
      spaceTitle: '书架',
      embedded: embedded,
      isWide: isWide,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      bookFilePicker: bookFilePicker,
      bookFilesPicker: bookFilesPicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}

/// Spec 12 §3.2 · 「唱片机」一级生活空间：
/// - 顶部内联完整播控台（封面、切歌、进度拖拽、循环模式、音质/红心、伴生白噪音、逐行同步歌词与播放队列）；
/// - 下方承接本地音乐库与单曲直点即播，并提供直达网易云搜索/歌单/FM/账号抽屉的快捷入口。
class TurntablePage extends StatelessWidget {
  const TurntablePage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return ShelfPage(
      key: const Key('turntable_space_page'),
      controller: controller,
      fixedKind: 'music',
      spaceTitle: '唱片机',
      headerBanner: _TurntableConsole(controller: controller),
      scrollableHeader: true,
      embedded: embedded,
      isWide: isWide,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}

class _TurntableConsole extends StatefulWidget {
  const _TurntableConsole({required this.controller});

  final AppController controller;

  @override
  State<_TurntableConsole> createState() => _TurntableConsoleState();
}

class _TurntableConsoleState extends State<_TurntableConsole> {
  double? _scrubSec;
  bool _lyricsExpanded = false;
  bool _queueExpanded = false;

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

  String _formatClock(double sec) {
    final safe = sec.isFinite && sec > 0 ? sec.floor() : 0;
    final mins = safe ~/ 60;
    final rem = safe % 60;
    return '${mins.toString().padLeft(2, '0')}:${rem.toString().padLeft(2, '0')}';
  }

  IconData _playModeIcon(String mode) {
    switch (mode) {
      case 'single':
      case 'single_loop':
        return PhosphorIconsLight.repeatOnce;
      case 'shuffle':
        return PhosphorIconsLight.shuffle;
      default:
        return PhosphorIconsLight.repeat;
    }
  }

  String _playModeLabel(String mode) {
    switch (mode) {
      case 'single':
      case 'single_loop':
        return '单曲循环';
      case 'shuffle':
        return '随机播放';
      default:
        return '顺序循环';
    }
  }

  void _openDrawer() {
    unawaited(
      showMusicDrawerSheet(
        context,
        controller: widget.controller,
        showOpenTurntable: false,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ListenableBuilder(
      listenable: widget.controller.musicController,
      builder: (context, _) {
        final music = widget.controller.musicController;
        final state = music.state;
        final track = state.currentTrack;
        final isNoise = state.soundTrackMode == 'noise';
        final hasActiveAudio = track != null || isNoise;
        final queue = state.queue;
        final lyrics = music.lyrics;
        final activeLyricIdx = music.activeLyricIndex;

        final noiseLabel = switch (state.activeNoiseTrack) {
          'breeze' => '微风',
          'coffee' => '咖啡馆',
          _ => '雨声',
        };
        final headline = isNoise
            ? '白噪音 · $noiseLabel'
            : (track != null ? track.title : '唱片机静候中');
        final String? subtitle = isNoise
            ? (music.isPlaying ? '播放中' : '已暂停')
            : (track != null
                ? [
                    if (track.artist.trim().isNotEmpty) track.artist.trim(),
                    if ((track.album ?? '').trim().isNotEmpty)
                      track.album!.trim(),
                  ].join(' · ')
                : null);

        final rawDuration = music.durationSec > 0
            ? music.durationSec
            : (track != null && track.durationSec > 0
                ? track.durationSec.toDouble()
                : 0.0);
        final sliderMax = math.max(1.0, rawDuration);
        final sliderVal =
            (_scrubSec ?? music.positionSec).clamp(0.0, sliderMax);

        return Container(
          key: const Key('turntable_now_playing_strip'),
          padding: const EdgeInsets.fromLTRB(14, 14, 14, 12),
          decoration: BoxDecoration(
            color: colors.letterSurface,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(
              color: music.isPlaying ? colors.accentBorder : colors.hairline,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              // 1. 封面 + 曲目信息 + 网易云抽屉入口
              Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  MusicCoverArt(
                    coverUrl: isNoise ? null : track?.coverUrl,
                    size: 56,
                    borderRadius: 12,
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
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                headline,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 14.5,
                                  fontWeight: FontWeight.w600,
                                  color: colors.inkDeep,
                                ),
                              ),
                            ),
                            if (music.isFmMode || music.isIntelligenceMode) ...[
                              const SizedBox(width: 6),
                              Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 6,
                                  vertical: 1.5,
                                ),
                                decoration: BoxDecoration(
                                  color: colors.accent.withValues(alpha: 0.12),
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Text(
                                  music.isFmMode ? '私人 FM' : '心动模式',
                                  style: TextStyle(
                                    fontSize: 10.5,
                                    color: colors.accent,
                                    fontWeight: FontWeight.w500,
                                  ),
                                ),
                              ),
                            ],
                          ],
                        ),
                        if (subtitle != null && subtitle.isNotEmpty) ...[
                          const SizedBox(height: 2.5),
                          Text(
                            subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 12,
                              color: colors.inkQuiet,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton.icon(
                    key: const Key('turntable_open_drawer_btn'),
                    onPressed: _openDrawer,
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 10,
                        vertical: 6,
                      ),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      side: BorderSide(color: colors.hairline),
                      foregroundColor: colors.inkDeep,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(10),
                      ),
                    ),
                    icon: const Icon(
                      PhosphorIconsLight.magnifyingGlass,
                      size: 14,
                    ),
                    label: const Text(
                      '曲库 / 选歌',
                      style: TextStyle(fontSize: 12),
                    ),
                  ),
                ],
              ),

              // 2. 可拖拽进度条（仅真实曲目时展示）
              if (track != null && !isNoise) ...[
                const SizedBox(height: 8),
                Row(
                  children: [
                    Text(
                      _formatClock(sliderVal),
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.inkQuiet,
                        fontFeatures: PsyberTheme.tabularFigures,
                      ),
                    ),
                    Expanded(
                      child: SliderTheme(
                        data: SliderTheme.of(context).copyWith(
                          trackHeight: 2.5,
                          thumbShape: const RoundSliderThumbShape(
                            enabledThumbRadius: 5.5,
                          ),
                          overlayShape: const RoundSliderOverlayShape(
                            overlayRadius: 12,
                          ),
                          activeTrackColor: colors.accent,
                          inactiveTrackColor:
                              colors.hairline.withValues(alpha: 0.8),
                          thumbColor: colors.accent,
                        ),
                        child: Slider(
                          key: const Key('turntable_progress_slider'),
                          value: sliderVal,
                          min: 0,
                          max: sliderMax,
                          onChanged: (v) => setState(() => _scrubSec = v),
                          onChangeEnd: (v) {
                            setState(() => _scrubSec = null);
                            unawaited(music.seek(v));
                          },
                        ),
                      ),
                    ),
                    Text(
                      _formatClock(rawDuration),
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.inkQuiet,
                        fontFeatures: PsyberTheme.tabularFigures,
                      ),
                    ),
                  ],
                ),
              ],

              // 3. 播放控制条（循环模式 / 上一首 / 播放暂停 / 下一首 / 红心 / 停止 / 音质）
              const SizedBox(height: 6),
              Wrap(
                spacing: 4,
                runSpacing: 4,
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      IconButton(
                        key: const Key('turntable_play_mode_btn'),
                        tooltip: _playModeLabel(state.playMode),
                        visualDensity: VisualDensity.compact,
                        icon: Icon(
                          _playModeIcon(state.playMode),
                          size: 18,
                          color: colors.inkQuiet,
                        ),
                        onPressed: () => unawaited(music.cyclePlayMode()),
                      ),
                      IconButton(
                        key: const Key('turntable_prev_btn'),
                        tooltip: '上一首',
                        visualDensity: VisualDensity.compact,
                        icon: Icon(
                          PhosphorIconsLight.skipBack,
                          size: 19,
                          color: queue.length > 1
                              ? colors.inkDeep
                              : colors.inkFaint,
                        ),
                        onPressed: queue.length > 1
                            ? () => unawaited(music.playPrev())
                            : null,
                      ),
                      IconButton(
                        key: const Key('turntable_play_pause_btn'),
                        tooltip: music.isPlaying ? '暂停' : '播放',
                        icon: Icon(
                          music.isPlaying
                              ? PhosphorIconsFill.pauseCircle
                              : PhosphorIconsFill.playCircle,
                          size: 32,
                          color: hasActiveAudio
                              ? colors.accent
                              : colors.inkFaint,
                        ),
                        padding: const EdgeInsets.symmetric(horizontal: 2),
                        constraints: const BoxConstraints.tightFor(
                          width: 38,
                          height: 38,
                        ),
                        onPressed: hasActiveAudio
                            ? () => unawaited(music.togglePlay())
                            : _openDrawer,
                      ),
                      IconButton(
                        key: const Key('turntable_next_btn'),
                        tooltip: '下一首',
                        visualDensity: VisualDensity.compact,
                        icon: Icon(
                          PhosphorIconsLight.skipForward,
                          size: 19,
                          color: (queue.length > 1 || music.isRoaming)
                              ? colors.inkDeep
                              : colors.inkFaint,
                        ),
                        onPressed: (queue.length > 1 || music.isRoaming)
                            ? () => unawaited(music.playNext())
                            : null,
                      ),
                    ],
                  ),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (track != null &&
                          !isNoise &&
                          track.source == 'netease' &&
                          music.overview.neteaseAuth.isLoggedIn)
                        IconButton(
                          key: const Key('turntable_like_btn'),
                          tooltip: music.isCurrentLiked ? '取消红心' : '喜欢',
                          visualDensity: VisualDensity.compact,
                          icon: Icon(
                            music.isCurrentLiked
                                ? PhosphorIconsFill.heart
                                : PhosphorIconsLight.heart,
                            size: 18,
                            color: music.isCurrentLiked
                                ? colors.accent
                                : colors.inkQuiet,
                          ),
                          onPressed: () =>
                              unawaited(music.toggleLikeCurrent()),
                        ),
                      if (hasActiveAudio)
                        IconButton(
                          key: const Key('turntable_stop_btn'),
                          tooltip: '停止播放',
                          visualDensity: VisualDensity.compact,
                          icon: Icon(
                            PhosphorIconsLight.stopCircle,
                            size: 18,
                            color: colors.inkQuiet,
                          ),
                          onPressed: () => unawaited(music.stopAllPlayback()),
                        ),
                      if (music.overview.neteaseAuth.enabled)
                        PopupMenuButton<String>(
                          key: const Key('turntable_quality_btn'),
                          tooltip: '网易云音质',
                          onSelected: (q) =>
                              unawaited(music.updateNeteaseQuality(q)),
                          itemBuilder: (ctx) => _qualityLabels.entries
                              .map(
                                (e) => PopupMenuItem<String>(
                                  value: e.key,
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      Icon(
                                        music.neteaseQuality == e.key
                                            ? PhosphorIconsLight.check
                                            : PhosphorIconsLight.equalizer,
                                        size: 14,
                                        color: music.neteaseQuality == e.key
                                            ? colors.accent
                                            : colors.inkQuiet,
                                      ),
                                      const SizedBox(width: 8),
                                      Text(e.value),
                                    ],
                                  ),
                                ),
                              )
                              .toList(growable: false),
                          child: Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 4,
                            ),
                            decoration: BoxDecoration(
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(color: colors.hairline),
                            ),
                            child: Text(
                              _qualityLabels[music.neteaseQuality] ?? '极高',
                              style: TextStyle(
                                fontSize: 11,
                                color: colors.inkQuiet,
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ],
              ),

              // 4. 伴生白噪音快捷切换（雨声 / 微风 / 咖啡馆）
              const SizedBox(height: 8),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Text(
                    '声景',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                  for (final opt in _noiseOptions)
                    _buildNoiseChip(
                      colors: colors,
                      id: opt.id,
                      label: opt.label,
                      icon: opt.icon,
                      active: isNoise &&
                          state.activeNoiseTrack == opt.id &&
                          music.isPlaying,
                      onTap: () {
                        if (isNoise &&
                            state.activeNoiseTrack == opt.id &&
                            music.isPlaying) {
                          unawaited(music.stopAllPlayback());
                        } else {
                          unawaited(music.startWhiteNoise(opt.id));
                        }
                      },
                    ),
                ],
              ),

              // 5. 逐行同步歌词（有 LRC 时可折叠展开，点歌词行可定位跳转）
              if (lyrics.isNotEmpty && !isNoise) ...[
                const SizedBox(height: 8),
                Divider(
                  height: 1,
                  color: colors.hairline.withValues(alpha: 0.7),
                ),
                InkWell(
                  key: const Key('turntable_lyrics_toggle_btn'),
                  onTap: () =>
                      setState(() => _lyricsExpanded = !_lyricsExpanded),
                  borderRadius: BorderRadius.circular(8),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 7),
                    child: Row(
                      children: [
                        Icon(
                          PhosphorIconsLight.quotes,
                          size: 14,
                          color: colors.accent,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            music.currentLyricLine.isNotEmpty
                                ? music.currentLyricLine
                                : '展开歌词（${lyrics.length} 行）',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 12.5,
                              color: colors.inkDeep,
                            ),
                          ),
                        ),
                        Icon(
                          _lyricsExpanded
                              ? PhosphorIconsLight.caretUp
                              : PhosphorIconsLight.caretDown,
                          size: 14,
                          color: colors.inkQuiet,
                        ),
                      ],
                    ),
                  ),
                ),
                if (_lyricsExpanded)
                  Container(
                    key: const Key('turntable_lyrics_panel'),
                    height: 156,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 10,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: colors.mineralCanvas.withValues(alpha: 0.7),
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(
                        color: colors.hairline.withValues(alpha: 0.65),
                      ),
                    ),
                    child: ListView.builder(
                      itemCount: lyrics.length,
                      itemBuilder: (ctx, idx) {
                        final line = lyrics[idx];
                        final isCurrent = idx == activeLyricIdx;
                        return InkWell(
                          onTap: () => unawaited(music.seek(line.timeSec)),
                          borderRadius: BorderRadius.circular(6),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 6,
                              vertical: 4,
                            ),
                            child: Text(
                              line.text,
                              style: TextStyle(
                                fontSize: isCurrent ? 13 : 12,
                                fontWeight: isCurrent
                                    ? FontWeight.w600
                                    : FontWeight.w400,
                                color: isCurrent
                                    ? colors.accent
                                    : colors.inkQuiet,
                                height: 1.4,
                              ),
                            ),
                          ),
                        );
                      },
                    ),
                  ),
              ],

              // 6. 播放队列管理（可展开点选切歌）
              if (queue.isNotEmpty) ...[
                const SizedBox(height: 6),
                Divider(
                  height: 1,
                  color: colors.hairline.withValues(alpha: 0.7),
                ),
                InkWell(
                  key: const Key('turntable_queue_toggle_btn'),
                  onTap: () =>
                      setState(() => _queueExpanded = !_queueExpanded),
                  borderRadius: BorderRadius.circular(8),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 7),
                    child: Row(
                      children: [
                        Icon(
                          PhosphorIconsLight.queue,
                          size: 14,
                          color: colors.inkQuiet,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            '播放队列（${queue.length} 首）',
                            style: TextStyle(
                              fontSize: 12,
                              color: colors.inkQuiet,
                            ),
                          ),
                        ),
                        Icon(
                          _queueExpanded
                              ? PhosphorIconsLight.caretUp
                              : PhosphorIconsLight.caretDown,
                          size: 14,
                          color: colors.inkQuiet,
                        ),
                      ],
                    ),
                  ),
                ),
                if (_queueExpanded)
                  Container(
                    key: const Key('turntable_queue_panel'),
                    constraints: const BoxConstraints(maxHeight: 168),
                    decoration: BoxDecoration(
                      color: colors.mineralCanvas.withValues(alpha: 0.7),
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(
                        color: colors.hairline.withValues(alpha: 0.65),
                      ),
                    ),
                    child: ListView.separated(
                      shrinkWrap: true,
                      padding: const EdgeInsets.symmetric(vertical: 4),
                      itemCount: queue.length,
                      separatorBuilder: (_, __) => Divider(
                        height: 1,
                        indent: 12,
                        endIndent: 12,
                        color: colors.hairline.withValues(alpha: 0.45),
                      ),
                      itemBuilder: (ctx, idx) {
                        final item = queue[idx];
                        final isCurrent = track?.id == item.id &&
                            track?.source == item.source;
                        return InkWell(
                          onTap: () => unawaited(
                            music.playTrack(item, queue: queue),
                          ),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 6,
                            ),
                            child: Row(
                              children: [
                                if (isCurrent)
                                  Icon(
                                    PhosphorIconsFill.speakerHigh,
                                    size: 13,
                                    color: colors.accent,
                                  )
                                else
                                  SizedBox(
                                    width: 18,
                                    child: Text(
                                      '${idx + 1}',
                                      style: TextStyle(
                                        fontSize: 11,
                                        color: colors.inkQuiet,
                                        fontFeatures: PsyberTheme.tabularFigures,
                                      ),
                                    ),
                                  ),
                                const SizedBox(width: 6),
                                Expanded(
                                  child: Text(
                                    item.title,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 12.5,
                                      fontWeight: isCurrent
                                          ? FontWeight.w600
                                          : FontWeight.w400,
                                      color: isCurrent
                                          ? colors.accent
                                          : colors.inkDeep,
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 8),
                                ConstrainedBox(
                                  constraints: const BoxConstraints(maxWidth: 96),
                                  child: Text(
                                    item.artist,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 11,
                                      color: colors.inkQuiet,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        );
                      },
                    ),
                  ),
              ],
            ],
          ),
        );
      },
    );
  }

  Widget _buildNoiseChip({
    required PsyberColors colors,
    required String id,
    required String label,
    required IconData icon,
    required bool active,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: Key('turntable_noise_$id'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(999),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
        decoration: BoxDecoration(
          color: active
              ? colors.accent.withValues(alpha: 0.14)
              : colors.mineralCanvas.withValues(alpha: 0.75),
          borderRadius: BorderRadius.circular(999),
          border: Border.all(
            color: active ? colors.accentBorder : colors.hairline,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              icon,
              size: 13,
              color: active ? colors.accent : colors.inkQuiet,
            ),
            const SizedBox(width: 4),
            Text(
              label,
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                color: active ? colors.accent : colors.inkQuiet,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Spec 12 §3.3 · 「影院」一级生活空间：
/// - Phase 1 承接片单、双人进度、在看 `+1 集` 快捷记进度与分集剧情详情；
/// - Phase 3 将新增顶部「独看记录 / 一起看」双模式控制台与 `watchSource` 一键拉起视频 App。
class CinemaPage extends StatelessWidget {
  const CinemaPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return ShelfPage(
      key: const Key('cinema_space_page'),
      controller: controller,
      fixedKind: 'screen',
      spaceTitle: '影院',
      embedded: embedded,
      isWide: isWide,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}
