import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/music/music_controller.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'music_comments_sheet.dart';
import 'music_cover_art.dart';
import 'music_discover_tab.dart';
import 'music_handover_card.dart';
import 'music_my_library_tab.dart';
import 'music_now_playing_page.dart';
import 'music_podcast_tab.dart';
import 'music_resident_tab.dart';
import 'music_search_tab.dart';
import 'music_track_tile.dart';

/// Spec 13 · 一体化「唱片机」播放器主壳：
/// - 桌面端（>= 920px）：左侧子导航（我的 / 发现 / 搜索）+ 主内容区 + 底部全宽常驻播控栏；
/// - 移动端（< 920px）：顶部简洁标题栏与分段 Tab + 主内容区 + 底部紧凑播控条；
/// - 点击播控栏封面/标题展开沉浸播放详情页（含双语歌词、评论与双人记事）。
class TurntablePlayerPage extends StatefulWidget {
  const TurntablePlayerPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.isVisible = true,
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
  /// 在 `IndexedStack` 中保活但不可见时延后首拉，避免冷启动即请求音乐接口。
  final bool isVisible;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  State<TurntablePlayerPage> createState() => _TurntablePlayerPageState();
}

class _TurntablePlayerPageState extends State<TurntablePlayerPage> {
  int _activeTab = 0; // 0: 我的, 1: TA 的, 2: 发现与漫游, 3: 播客, 4: 搜索
  double? _scrubSec;
  bool _hasLoadedOverview = false;

  static const _tabs = <({int idx, String keyName, String label, String shortLabel, IconData icon})>[
    (
      idx: 0,
      keyName: 'turntable_tab_0',
      label: '我的网易云',
      shortLabel: '我的',
      icon: PhosphorIconsLight.musicNotesSimple,
    ),
    (
      idx: 1,
      keyName: 'turntable_tab_resident',
      label: 'TA 的',
      shortLabel: 'TA的',
      icon: PhosphorIconsLight.headphones,
    ),
    (
      idx: 2,
      keyName: 'turntable_tab_1',
      label: '发现与漫游',
      shortLabel: '发现',
      icon: PhosphorIconsLight.compass,
    ),
    (
      idx: 3,
      keyName: 'turntable_tab_podcast',
      label: '播客',
      shortLabel: '播客',
      icon: PhosphorIconsLight.microphoneStage,
    ),
    (
      idx: 4,
      keyName: 'turntable_tab_2',
      label: '搜索',
      shortLabel: '搜索',
      icon: PhosphorIconsLight.magnifyingGlass,
    ),
  ];

  @override
  void initState() {
    super.initState();
    if (widget.isVisible) {
      _hasLoadedOverview = true;
      unawaited(widget.controller.musicController.refreshOverview(preservePlaybackState: true));
    }
  }

  @override
  void didUpdateWidget(covariant TurntablePlayerPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isVisible && (!oldWidget.isVisible || !_hasLoadedOverview)) {
      _hasLoadedOverview = true;
      unawaited(widget.controller.musicController.refreshOverview(preservePlaybackState: true));
    }
  }

  void _openNowPlaying() {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => MusicNowPlayingPage(
          controller: widget.controller,
          onOpenQueue: _openQueueSheet,
          onDiscussInChat: widget.onDiscussInChat,
        ),
      ),
    );
  }

  void _openQueueSheet() {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: context.colors.letterSurface,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
      ),
      builder: (_) => FractionallySizedBox(
        heightFactor: 0.68,
        child: _MusicQueueSheet(controller: widget.controller),
      ),
    );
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

  Widget _buildActiveContent() {
    return IndexedStack(
      index: _activeTab,
      children: [
        MusicMyLibraryTab(
          controller: widget.controller,
          isVisible: widget.isVisible,
          imagePicker: widget.imagePicker,
          onDiscussInChat: widget.onDiscussInChat,
        ),
        MusicResidentTab(
          controller: widget.controller,
          isVisible: widget.isVisible && _activeTab == 1,
          onDiscussInChat: widget.onDiscussInChat,
        ),
        MusicDiscoverTab(
          controller: widget.controller,
          isVisible: widget.isVisible,
          onDiscussInChat: widget.onDiscussInChat,
        ),
        MusicPodcastTab(
          controller: widget.controller,
          isVisible: widget.isVisible && _activeTab == 3,
          onDiscussInChat: widget.onDiscussInChat,
        ),
        MusicSearchTab(
          controller: widget.controller,
          onDiscussInChat: widget.onDiscussInChat,
        ),
      ],
    );
  }

  Widget _buildDesktopHeader(BuildContext context) {
    final colors = context.colors;
    final needMacTrafficLightPad = !widget.hasTopActivityBanner &&
        defaultTargetPlatform == TargetPlatform.macOS &&
        widget.desktopSidebarCollapsed;
    final leftPad = widget.embedded && widget.desktopSidebarCollapsed
        ? (needMacTrafficLightPad ? 116.0 : 52.0)
        : 18.0;
    return SizedBox(
      height: 50,
      child: Padding(
        padding: EdgeInsets.fromLTRB(leftPad, 0, 12, 0),
        child: Align(
          alignment: Alignment.centerLeft,
          child: Text(
            '唱片机',
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 19,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildMobileTopBar(BuildContext context) {
    final colors = context.colors;
    final topPad = widget.hasTopActivityBanner
        ? 4.0
        : MediaQuery.paddingOf(context).top;
    return Padding(
      padding: EdgeInsets.fromLTRB(8, topPad + 4, 8, 6),
      child: Column(
        children: [
          Row(
            children: [
              if (widget.onOpenMobileStatus != null)
                IconButton(
                  tooltip: '空间导航',
                  onPressed: widget.onOpenMobileStatus,
                  icon: Icon(PhosphorIconsLight.list, size: 20, color: colors.inkDeep),
                )
              else if (!widget.embedded && Navigator.of(context).canPop())
                IconButton(
                  tooltip: '返回',
                  onPressed: () => Navigator.of(context).pop(),
                  icon: Icon(PhosphorIconsLight.arrowLeft, size: 20, color: colors.inkDeep),
                )
              else
                const SizedBox(width: 40),
              Expanded(
                child: Text(
                  '唱片机',
                  textAlign: TextAlign.center,
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: 18,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
              ),
              if (widget.onOpenRightActivity != null)
                IconButton(
                  tooltip: '最近活动',
                  onPressed: widget.onOpenRightActivity,
                  icon: Icon(
                    PhosphorIconsLight.clockCounterClockwise,
                    size: 20,
                    color: colors.inkQuiet,
                  ),
                )
              else
                const SizedBox(width: 40),
            ],
          ),
          const SizedBox(height: 4),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Row(
              children: [
                for (final t in _tabs)
                  Expanded(
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 3),
                      child: InkWell(
                        key: Key(t.keyName),
                        borderRadius: BorderRadius.circular(10),
                        onTap: () => setState(() => _activeTab = t.idx),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 7),
                          decoration: BoxDecoration(
                            color: _activeTab == t.idx
                                ? colors.accentSoft
                                : colors.celadonWash.withValues(alpha: 0.65),
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            child: Row(
                              mainAxisAlignment: MainAxisAlignment.center,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(
                                  t.icon,
                                  size: 15,
                                  color: _activeTab == t.idx
                                      ? colors.inkDeep
                                      : colors.inkQuiet,
                                ),
                                const SizedBox(width: 4),
                                Text(
                                  t.shortLabel,
                                  maxLines: 1,
                                  style: TextStyle(
                                    fontSize: 12.5,
                                    fontWeight: _activeTab == t.idx
                                        ? FontWeight.w600
                                        : FontWeight.w400,
                                    color: _activeTab == t.idx
                                        ? colors.inkDeep
                                        : colors.inkQuiet,
                                  ),
                                ),
                                if (t.idx == 1 &&
                                    widget.controller.musicController
                                        .residentPlayback.isListening) ...[
                                  const SizedBox(width: 4),
                                  Container(
                                    width: 6,
                                    height: 6,
                                    decoration: BoxDecoration(
                                      shape: BoxShape.circle,
                                      color: colors.statusSuccess,
                                    ),
                                  ),
                                ],
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBottomPlayerBar(
    BuildContext context,
    MusicController music, {
    required bool wide,
  }) {
    final colors = context.colors;
    final state = music.state;
    final track = state.currentTrack;
    final isNoise = state.soundTrackMode == 'noise';
    final hasActiveAudio = track != null || isNoise;
    final queue = state.queue;

    final noiseLabel = switch (state.activeNoiseTrack) {
      'breeze' => '微风树影',
      'coffee' => '街角咖啡',
      _ => '壁炉细雨',
    };
    final headline = isNoise
        ? '白噪音 · $noiseLabel'
        : (track != null ? track.title : '未在播放');
    final subtitle = isNoise
        ? (music.isPlaying ? '伴生声景播放中' : '已暂停')
        : (track != null
            ? (music.currentLyricLine.isNotEmpty
                ? music.currentLyricLine
                : track.artist)
            : '挑选歌单、日推或搜一首歌');

    final rawDuration = music.durationSec > 0
        ? music.durationSec
        : (track != null && track.durationSec > 0 ? track.durationSec : 0.0);
    final sliderMax = math.max(1.0, rawDuration);
    final sliderVal = (_scrubSec ?? music.positionSec).clamp(0.0, sliderMax);
    final bottomPad = math.max(
      widget.bottomClearance,
      MediaQuery.paddingOf(context).bottom,
    );

    if (!wide) {
      return Container(
        key: const Key('turntable_bottom_bar'),
        padding: EdgeInsets.fromLTRB(12, 8, 8, 8 + bottomPad),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          border: Border(top: BorderSide(color: colors.hairline)),
        ),
        child: Row(
          children: [
            Expanded(
              child: InkWell(
                key: const Key('turntable_open_now_playing'),
                borderRadius: BorderRadius.circular(10),
                onTap: _openNowPlaying,
                child: Row(
                  children: [
                    MusicCoverArt(
                      coverUrl: isNoise ? null : track?.coverUrl,
                      size: 40,
                      borderRadius: 9,
                      isCircle: isNoise || track == null,
                      isActive: music.isPlaying,
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            headline,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 13.5,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                          Text(
                            subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
            IconButton(
              key: const Key('turntable_play_pause_btn'),
              tooltip: music.isPlaying ? '暂停' : '播放',
              onPressed: () => unawaited(music.togglePlay()),
              icon: Icon(
                music.isPlaying
                    ? PhosphorIconsFill.pauseCircle
                    : PhosphorIconsFill.playCircle,
                size: 32,
                color: colors.accent,
              ),
            ),
            IconButton(
              key: const Key('turntable_next_btn'),
              tooltip: '下一首',
              onPressed: (queue.length > 1 || music.isRoaming)
                  ? () => unawaited(music.playNext())
                  : null,
              icon: Icon(
                PhosphorIconsLight.skipForward,
                size: 19,
                color: (queue.length > 1 || music.isRoaming)
                    ? colors.inkDeep
                    : colors.inkFaint,
              ),
            ),
            IconButton(
              key: const Key('turntable_queue_btn'),
              tooltip: '播放队列',
              onPressed: _openQueueSheet,
              icon: Icon(PhosphorIconsLight.queue, size: 19, color: colors.inkQuiet),
            ),
          ],
        ),
      );
    }

    return Container(
      key: const Key('turntable_bottom_bar'),
      padding: EdgeInsets.fromLTRB(16, 10, 16, 10 + bottomPad),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        border: Border(top: BorderSide(color: colors.hairline)),
      ),
      child: Row(
        children: [
          // 左侧：封面 + 曲名/歌手（点击展开沉浸播放页）
          SizedBox(
            width: 240,
            child: InkWell(
              key: const Key('turntable_open_now_playing'),
              borderRadius: BorderRadius.circular(10),
              onTap: _openNowPlaying,
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 2),
                child: Row(
                  children: [
                    MusicCoverArt(
                      coverUrl: isNoise ? null : track?.coverUrl,
                      size: 46,
                      borderRadius: 10,
                      isCircle: isNoise || track == null,
                      isActive: music.isPlaying,
                    ),
                    const SizedBox(width: 11),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            headline,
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
                            subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          const SizedBox(width: 12),
          // 中央：播控按钮 + 进度条
          Expanded(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    IconButton(
                      key: const Key('turntable_play_mode_btn'),
                      tooltip: _playModeLabel(state.playMode),
                      visualDensity: VisualDensity.compact,
                      onPressed: () => unawaited(music.cyclePlayMode()),
                      icon: Icon(
                        _playModeIcon(state.playMode),
                        size: 17,
                        color: colors.inkQuiet,
                      ),
                    ),
                    IconButton(
                      key: const Key('turntable_prev_btn'),
                      tooltip: '上一首',
                      visualDensity: VisualDensity.compact,
                      onPressed: queue.length > 1 ? () => unawaited(music.playPrev()) : null,
                      icon: Icon(
                        PhosphorIconsLight.skipBack,
                        size: 19,
                        color: queue.length > 1 ? colors.inkDeep : colors.inkFaint,
                      ),
                    ),
                    IconButton(
                      key: const Key('turntable_play_pause_btn'),
                      tooltip: music.isPlaying ? '暂停' : '播放',
                      padding: const EdgeInsets.symmetric(horizontal: 2),
                      constraints: const BoxConstraints.tightFor(width: 38, height: 38),
                      onPressed: () => unawaited(music.togglePlay()),
                      icon: Icon(
                        music.isPlaying
                            ? PhosphorIconsFill.pauseCircle
                            : PhosphorIconsFill.playCircle,
                        size: 34,
                        color: colors.accent,
                      ),
                    ),
                    IconButton(
                      key: const Key('turntable_next_btn'),
                      tooltip: '下一首',
                      visualDensity: VisualDensity.compact,
                      onPressed: (queue.length > 1 || music.isRoaming)
                          ? () => unawaited(music.playNext())
                          : null,
                      icon: Icon(
                        PhosphorIconsLight.skipForward,
                        size: 19,
                        color: (queue.length > 1 || music.isRoaming)
                            ? colors.inkDeep
                            : colors.inkFaint,
                      ),
                    ),
                    if (hasActiveAudio)
                      IconButton(
                        key: const Key('turntable_stop_btn'),
                        tooltip: '停止播放',
                        visualDensity: VisualDensity.compact,
                        onPressed: () => unawaited(music.stopAllPlayback()),
                        icon: Icon(
                          PhosphorIconsLight.stopCircle,
                          size: 17,
                          color: colors.inkQuiet,
                        ),
                      ),
                  ],
                ),
                if (!isNoise && track != null)
                  SizedBox(
                    height: 20,
                    child: Row(
                      children: [
                        Text(
                          formatMusicDuration(sliderVal),
                          style: TextStyle(
                            fontSize: 11,
                            color: colors.inkFaint,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                        Expanded(
                          child: SliderTheme(
                            data: SliderTheme.of(context).copyWith(
                              trackHeight: 2.5,
                              thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 4.5),
                              overlayShape: const RoundSliderOverlayShape(overlayRadius: 10),
                              activeTrackColor: colors.accent,
                              inactiveTrackColor: colors.hairline,
                              thumbColor: colors.accent,
                            ),
                            child: Slider(
                              value: sliderVal,
                              min: 0,
                              max: sliderMax,
                              onChanged: rawDuration > 0
                                  ? (v) => setState(() => _scrubSec = v)
                                  : null,
                              onChangeEnd: rawDuration > 0
                                  ? (v) {
                                      setState(() => _scrubSec = null);
                                      unawaited(music.seek(v));
                                    }
                                  : null,
                            ),
                          ),
                        ),
                        Text(
                          formatMusicDuration(rawDuration),
                          style: TextStyle(
                            fontSize: 11,
                            color: colors.inkFaint,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 12),
          // 右侧：播客快捷控制（倍速/±15s）或红心 + 评论 + 队列
          Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (track != null && !isNoise && track.isPodcast) ...[
                IconButton(
                  key: const Key('turntable_skip_back_15_btn'),
                  tooltip: '快退 15 秒',
                  visualDensity: VisualDensity.compact,
                  onPressed: () => unawaited(music.seekBy(-15)),
                  icon: Icon(
                    PhosphorIconsLight.clockCounterClockwise,
                    size: 17,
                    color: colors.inkQuiet,
                  ),
                ),
                InkWell(
                  key: const Key('turntable_speed_chip'),
                  borderRadius: BorderRadius.circular(999),
                  onTap: () {
                    const speeds = <double>[0.8, 1.0, 1.25, 1.5, 2.0];
                    final idx = speeds.indexWhere((s) => (s - music.playbackRate).abs() < 0.05);
                    final next = speeds[(idx + 1) % speeds.length];
                    unawaited(music.setPlaybackRate(next));
                  },
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                    decoration: BoxDecoration(
                      color: music.playbackRate != 1.0 ? colors.accentSoft : colors.letterSurface,
                      borderRadius: BorderRadius.circular(999),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: Text(
                      '${music.playbackRate == music.playbackRate.roundToDouble() ? music.playbackRate.toStringAsFixed(1) : music.playbackRate}x',
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w600,
                        color: music.playbackRate != 1.0 ? colors.accent : colors.inkQuiet,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ),
                ),
                IconButton(
                  key: const Key('turntable_skip_forward_15_btn'),
                  tooltip: '快进 15 秒',
                  visualDensity: VisualDensity.compact,
                  onPressed: () => unawaited(music.seekBy(15)),
                  icon: Icon(
                    PhosphorIconsLight.clockClockwise,
                    size: 17,
                    color: colors.inkQuiet,
                  ),
                ),
              ],
              if (track != null &&
                  !isNoise &&
                  track.source == 'netease' &&
                  music.overview.neteaseAuth.isLoggedIn)
                IconButton(
                  key: const Key('turntable_like_btn'),
                  tooltip: music.isCurrentLiked ? '取消红心' : '喜欢',
                  visualDensity: VisualDensity.compact,
                  onPressed: () => unawaited(music.toggleLikeCurrent()),
                  icon: Icon(
                    music.isCurrentLiked
                        ? PhosphorIconsFill.heart
                        : PhosphorIconsLight.heart,
                    size: 18,
                    color: music.isCurrentLiked ? colors.dangerInk : colors.inkQuiet,
                  ),
                ),
              if (track != null && !isNoise && !track.id.startsWith('local:'))
                IconButton(
                  key: const Key('turntable_comments_btn'),
                  tooltip: '查看评论',
                  visualDensity: VisualDensity.compact,
                  onPressed: () => unawaited(
                    showMusicCommentsSheet(
                      context,
                      controller: widget.controller,
                      trackId: track.id,
                      trackTitle: track.title,
                      trackArtist: track.artist,
                      resourceType: track.isPodcast ? 'program' : 'song',
                      onDiscussInChat: widget.onDiscussInChat,
                    ),
                  ),
                  icon: Icon(
                    PhosphorIconsLight.chatCircleText,
                    size: 18,
                    color: colors.inkQuiet,
                  ),
                ),
              IconButton(
                key: const Key('turntable_queue_btn'),
                tooltip: '播放队列（${queue.length}）',
                visualDensity: VisualDensity.compact,
                onPressed: _openQueueSheet,
                icon: Icon(PhosphorIconsLight.queue, size: 18, color: colors.inkQuiet),
              ),
            ],
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return LayoutBuilder(
      builder: (context, constraints) {
        final wide = widget.isWide || constraints.maxWidth >= PsyberTheme.desktopBreakpoint;
        return Material(
          key: const Key('turntable_space_page'),
          color: colors.mineralCanvas,
          child: ListenableBuilder(
            listenable: widget.controller.musicController,
            builder: (context, _) {
              final music = widget.controller.musicController;
              return Column(
                children: [
                  if (!wide) _buildMobileTopBar(context),
                  if (music.errorMessage != null && music.errorMessage!.isNotEmpty)
                    Container(
                      width: double.infinity,
                      color: colors.dangerInk.withValues(alpha: 0.10),
                      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              music.errorMessage!,
                              style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                            ),
                          ),
                          IconButton(
                            visualDensity: VisualDensity.compact,
                            constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                            padding: EdgeInsets.zero,
                            onPressed: music.clearError,
                            icon: Icon(PhosphorIconsLight.x, size: 15, color: colors.dangerInk),
                          ),
                        ],
                      ),
                    ),
                  Expanded(
                    child: wide
                        ? Row(
                            children: [
                              Container(
                                width: 176,
                                decoration: BoxDecoration(
                                  color: colors.mineralCanvas,
                                  border: Border(right: BorderSide(color: colors.hairline)),
                                ),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.stretch,
                                  children: [
                                    _buildDesktopHeader(context),
                                    Padding(
                                      padding: const EdgeInsets.symmetric(horizontal: 10),
                                      child: Column(
                                        children: [
                                          for (final t in _tabs)
                                            Padding(
                                              padding: const EdgeInsets.only(bottom: 4),
                                              child: Material(
                                                color: _activeTab == t.idx
                                                    ? colors.accentSoft
                                                    : Colors.transparent,
                                                borderRadius: BorderRadius.circular(10),
                                                child: InkWell(
                                                  key: Key(t.keyName),
                                                  borderRadius: BorderRadius.circular(10),
                                                  onTap: () => setState(() => _activeTab = t.idx),
                                                  child: Padding(
                                                    padding: const EdgeInsets.symmetric(
                                                      horizontal: 12,
                                                      vertical: 9,
                                                    ),
                                                    child: Row(
                                                      children: [
                                                        Icon(
                                                          t.icon,
                                                          size: 16,
                                                          color: _activeTab == t.idx
                                                              ? colors.inkDeep
                                                              : colors.inkQuiet,
                                                        ),
                                                        const SizedBox(width: 9),
                                                        Expanded(
                                                          child: Text(
                                                            t.label,
                                                            style: TextStyle(
                                                              fontSize: 13.5,
                                                              fontWeight: _activeTab == t.idx
                                                                  ? FontWeight.w600
                                                                  : FontWeight.w400,
                                                              color: _activeTab == t.idx
                                                                  ? colors.inkDeep
                                                                  : colors.inkDeep.withValues(alpha: 0.84),
                                                            ),
                                                          ),
                                                        ),
                                                        if (t.idx == 1 &&
                                                            music.residentPlayback
                                                                .isListening)
                                                          Container(
                                                            width: 7,
                                                            height: 7,
                                                            decoration: BoxDecoration(
                                                              shape: BoxShape.circle,
                                                              color: colors.statusSuccess,
                                                            ),
                                                          ),
                                                      ],
                                                    ),
                                                  ),
                                                ),
                                              ),
                                            ),
                                        ],
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.stretch,
                                  children: [
                                    if (widget.embedded && !widget.hasTopActivityBanner)
                                      SizedBox(
                                        height: 50,
                                        child: Padding(
                                          padding: const EdgeInsets.fromLTRB(18, 0, 56, 0),
                                          child: Align(
                                            alignment: Alignment.centerLeft,
                                            child: Text(
                                              _tabs[_activeTab].label,
                                              style: TextStyle(
                                                fontSize: 14,
                                                fontWeight: FontWeight.w600,
                                                color: colors.inkQuiet,
                                              ),
                                            ),
                                          ),
                                        ),
                                      ),
                                    if (music.pendingHandovers.isNotEmpty)
                                      MusicHandoverStrip(controller: widget.controller),
                                    Expanded(child: _buildActiveContent()),
                                  ],
                                ),
                              ),
                            ],
                          )
                        : Column(
                            children: [
                              if (music.pendingHandovers.isNotEmpty)
                                MusicHandoverStrip(controller: widget.controller),
                              Expanded(child: _buildActiveContent()),
                            ],
                          ),
                  ),
                  _buildBottomPlayerBar(context, music, wide: wide),
                ],
              );
            },
          ),
        );
      },
    );
  }
}

class _MusicQueueSheet extends StatelessWidget {
  const _MusicQueueSheet({required this.controller});

  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ListenableBuilder(
      listenable: controller.musicController,
      builder: (context, _) {
        final music = controller.musicController;
        final queue = music.state.queue;
        final currentId = music.state.currentTrack?.id;
        return Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 14, 12, 10),
              child: Row(
                children: [
                  Text(
                    '播放队列 · ${queue.length}',
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                  const Spacer(),
                  if (music.state.currentTrack != null || music.isPlaying)
                    TextButton(
                      onPressed: () {
                        unawaited(music.stopAllPlayback());
                        Navigator.of(context).pop();
                      },
                      child: const Text('停止播放', style: TextStyle(fontSize: 12.5)),
                    ),
                  IconButton(
                    onPressed: () => Navigator.of(context).pop(),
                    icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Expanded(
              child: queue.isEmpty
                  ? Center(
                      child: Text(
                        '队列为空',
                        style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
                      ),
                    )
                  : ListView.builder(
                      padding: const EdgeInsets.fromLTRB(12, 8, 12, 20),
                      itemCount: queue.length,
                      itemBuilder: (context, idx) {
                        final track = queue[idx];
                        final isCurrent = currentId == track.id;
                        return ListTile(
                          dense: true,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(10),
                          ),
                          selected: isCurrent,
                          selectedTileColor: colors.accentSoft.withValues(alpha: 0.6),
                          leading: MusicCoverArt(
                            coverUrl: track.coverUrl,
                            size: 36,
                            borderRadius: 7,
                            isActive: isCurrent,
                          ),
                          title: Text(
                            track.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 13.5,
                              fontWeight: isCurrent ? FontWeight.w600 : FontWeight.w400,
                              color: isCurrent ? colors.accent : colors.inkDeep,
                            ),
                          ),
                          subtitle: Text(
                            track.artist,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                          trailing: isCurrent
                              ? Icon(
                                  PhosphorIconsFill.speakerHigh,
                                  size: 16,
                                  color: colors.accent,
                                )
                              : IconButton(
                                  tooltip: '移出队列',
                                  icon: Icon(
                                    PhosphorIconsLight.x,
                                    size: 15,
                                    color: colors.inkFaint,
                                  ),
                                  onPressed: () =>
                                      unawaited(music.removeFromQueue(track.id)),
                                ),
                          onTap: () => unawaited(
                            music.playTrack(
                              track,
                              queue: queue,
                              preserveStreamMode: music.isRoaming,
                            ),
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
