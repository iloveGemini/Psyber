import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/music/music_controller.dart';
import '../../core/state/app_controller.dart';
import '../../shared/glass_surface.dart';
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
import 'music_vinyl_turntable.dart';

/// Spec 13 · 一体化「唱片机」播放器主壳（静室浮岛 + 暖纸伴听招牌）：
/// - 桌面端（>= 920px）：顶部单行衬线标题 + 居中四段无边框胶囊 + 右上轻量搜索入口与账号信息 + 轻量 TA 暖纸招牌卡 + 居中悬浮玻璃播控岛；
/// - 移动端（< 920px）：顶部简洁标题栏（含搜索入口）与四段胶囊 + 主内容区 + 底部悬浮轻玻璃播控条；
/// - 点击播控岛封面/标题或「词」钮展开「物理唱盘舞台」沉浸播放详情页。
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
  static const int _searchTabIdx = 4;

  static const _qualityLabels = <String, String>{
    'standard': '标准',
    'higher': '较高',
    'exhigh': '极高',
    'lossless': '无损',
  };

  int _activeTab = 0; // 0: 我的, 1: TA 的, 2: 发现与漫游, 3: 播客, 4: 搜索（右上收拢入口）
  int _previousTab = 0;
  double? _scrubSec;
  bool _progressHovered = false;
  bool _hasLoadedOverview = false;

  static const _tabs = <({int idx, String keyName, String label, String shortLabel, IconData icon})>[
    (
      idx: 0,
      keyName: 'turntable_tab_0',
      label: '我的',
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
      label: '发现',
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
  ];

  void _selectMainTab(int idx) {
    setState(() {
      _activeTab = idx;
      if (idx != _searchTabIdx) {
        _previousTab = idx;
      }
    });
  }

  void _toggleSearchView() {
    setState(() {
      if (_activeTab == _searchTabIdx) {
        _activeTab = _previousTab;
      } else {
        _previousTab = _activeTab;
        _activeTab = _searchTabIdx;
      }
    });
  }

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

  /// 桌面端顶栏右侧：网易云账号头像 + 昵称 + 退出按钮（从二级栏上移至此，释放歌单区呼吸感）。
  Widget _buildDesktopAccountBadge(
    BuildContext context,
    MusicController music, {
    bool compact = false,
  }) {
    final colors = context.colors;
    final auth = music.overview.neteaseAuth;
    final nickname =
        auth.nickname?.trim().isNotEmpty == true ? auth.nickname!.trim() : '网易云';
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        MusicCoverArt(
          coverUrl: auth.avatarUrl,
          size: 24,
          isCircle: true,
          showBorder: false,
          fallbackIcon: PhosphorIconsLight.user,
        ),
        if (!compact) ...[
          const SizedBox(width: 6),
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 88),
            child: Text(
              nickname,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w500,
                color: colors.inkQuiet,
              ),
            ),
          ),
        ],
        const SizedBox(width: 2),
        IconButton(
          key: const Key('music_logout_btn'),
          tooltip: '退出网易云',
          visualDensity: VisualDensity.compact,
          constraints: const BoxConstraints.tightFor(width: 28, height: 28),
          padding: EdgeInsets.zero,
          onPressed: () => unawaited(music.logoutNetease()),
          icon: Icon(PhosphorIconsLight.signOut, size: 15, color: colors.inkFaint),
        ),
      ],
    );
  }

  /// 桌面端顶部单行静室栏：左衬线标题 + 居中四段胶囊 + 右上轻量搜索胶囊与账号信息（保留 `turntable_tab_2` 键）。
  Widget _buildDesktopTopBar(
    BuildContext context,
    MusicController music, {
    required double maxWidth,
  }) {
    final colors = context.colors;
    final needMacTrafficLightPad = !widget.hasTopActivityBanner &&
        defaultTargetPlatform == TargetPlatform.macOS &&
        widget.desktopSidebarCollapsed;
    final leftPad = widget.embedded && widget.desktopSidebarCollapsed
        ? (needMacTrafficLightPad ? 116.0 : 52.0)
        : 20.0;
    final rightPad = widget.embedded && !widget.hasTopActivityBanner ? 56.0 : 20.0;
    final isSearching = _activeTab == _searchTabIdx;
    final auth = music.overview.neteaseAuth;
    final compactBar = maxWidth < 840;

    return Container(
      height: 56,
      padding: EdgeInsets.fromLTRB(leftPad, 8, rightPad, 6),
      child: Row(
        children: [
          Text(
            '唱片机',
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 19,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
          SizedBox(width: compactBar ? 10 : 16),
          Expanded(
            child: Center(
              child: FittedBox(
                fit: BoxFit.scaleDown,
                child: Container(
                padding: const EdgeInsets.all(3),
                decoration: BoxDecoration(
                  color: colors.celadonWash.withValues(alpha: 0.85),
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    for (final t in _tabs)
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 1),
                        child: InkWell(
                          key: Key(t.keyName),
                          borderRadius: BorderRadius.circular(999),
                          onTap: () => _selectMainTab(t.idx),
                          child: AnimatedContainer(
                            duration: const Duration(milliseconds: 160),
                            curve: Curves.easeOutCubic,
                            padding: const EdgeInsets.symmetric(
                              horizontal: 15,
                              vertical: 6,
                            ),
                            decoration: BoxDecoration(
                              color: _activeTab == t.idx
                                  ? colors.letterSurface
                                  : Colors.transparent,
                              borderRadius: BorderRadius.circular(999),
                              boxShadow: _activeTab == t.idx
                                  ? [
                                      BoxShadow(
                                        color: Colors.black.withValues(
                                          alpha: colors.isDark ? 0.18 : 0.04,
                                        ),
                                        blurRadius: 6,
                                        offset: const Offset(0, 1),
                                      ),
                                    ]
                                  : null,
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(
                                  t.label,
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: _activeTab == t.idx
                                        ? FontWeight.w600
                                        : FontWeight.w400,
                                    color: _activeTab == t.idx
                                        ? colors.inkDeep
                                        : colors.inkQuiet,
                                  ),
                                ),
                                if (t.idx == 1 &&
                                    music.residentPlayback.isListening) ...[
                                  const SizedBox(width: 5),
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
                  ],
                ),
              ),
              ),
            ),
          ),
          SizedBox(width: compactBar ? 8 : 12),
          // 右上角轻量搜索胶囊（收拢原第 5 栏，保持 `turntable_tab_2` 键位兼容）
          Tooltip(
            message: isSearching ? '返回' : '搜索歌曲、歌手或播客',
            child: InkWell(
              key: const Key('turntable_tab_2'),
              borderRadius: BorderRadius.circular(999),
              onTap: _toggleSearchView,
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 160),
                curve: Curves.easeOutCubic,
                padding: EdgeInsets.symmetric(
                  horizontal: compactBar ? 9 : 12,
                  vertical: 6,
                ),
                decoration: BoxDecoration(
                  color: isSearching
                      ? colors.accentSoft
                      : colors.celadonWash.withValues(alpha: 0.72),
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(
                    color: isSearching
                        ? colors.accent.withValues(alpha: 0.35)
                        : colors.hairline.withValues(alpha: 0.7),
                    width: 0.8,
                  ),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      isSearching
                          ? PhosphorIconsLight.x
                          : PhosphorIconsLight.magnifyingGlass,
                      size: 14,
                      color: isSearching ? colors.inkDeep : colors.inkQuiet,
                    ),
                    if (!compactBar) ...[
                      const SizedBox(width: 6),
                      Text(
                        isSearching ? '退出搜索' : '搜歌 / 播客',
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: isSearching ? FontWeight.w600 : FontWeight.w400,
                          color: isSearching ? colors.inkDeep : colors.inkQuiet,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
          if (auth.enabled && auth.isLoggedIn) ...[
            SizedBox(width: compactBar ? 6 : 10),
            _buildDesktopAccountBadge(context, music, compact: compactBar),
          ],
        ],
      ),
    );
  }

  Widget _buildMobileTopBar(BuildContext context, MusicController music) {
    final colors = context.colors;
    final topPad = widget.hasTopActivityBanner
        ? 4.0
        : MediaQuery.paddingOf(context).top;
    final isSearching = _activeTab == _searchTabIdx;
    final auth = music.overview.neteaseAuth;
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
              IconButton(
                key: const Key('turntable_tab_2'),
                tooltip: isSearching ? '退出搜索' : '搜索',
                onPressed: _toggleSearchView,
                icon: Icon(
                  isSearching
                      ? PhosphorIconsLight.x
                      : PhosphorIconsLight.magnifyingGlass,
                  size: 19,
                  color: isSearching ? colors.inkDeep : colors.inkQuiet,
                ),
              ),
              if (auth.enabled && auth.isLoggedIn)
                PopupMenuButton<String>(
                  tooltip: auth.nickname?.trim().isNotEmpty == true
                      ? auth.nickname!.trim()
                      : '网易云账号',
                  padding: EdgeInsets.zero,
                  onSelected: (value) {
                    if (value == '__logout__') {
                      unawaited(music.logoutNetease());
                    } else {
                      unawaited(_selectQuality(value));
                    }
                  },
                  itemBuilder: (_) => [
                    ..._qualityLabels.entries.map(
                      (e) => PopupMenuItem<String>(
                        value: e.key,
                        child: Row(
                          children: [
                            Expanded(child: Text('音质 · ${e.value}')),
                            if (music.neteaseQuality == e.key)
                              Icon(PhosphorIconsLight.check, size: 15, color: colors.accent),
                          ],
                        ),
                      ),
                    ),
                    const PopupMenuDivider(),
                    const PopupMenuItem<String>(
                      value: '__logout__',
                      child: Text('退出网易云'),
                    ),
                  ],
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    child: MusicCoverArt(
                      coverUrl: auth.avatarUrl,
                      size: 24,
                      isCircle: true,
                      showBorder: false,
                      fallbackIcon: PhosphorIconsLight.user,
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
                ),
            ],
          ),
          const SizedBox(height: 4),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Container(
              padding: const EdgeInsets.all(3),
              decoration: BoxDecoration(
                color: colors.celadonWash.withValues(alpha: 0.78),
                borderRadius: BorderRadius.circular(12),
              ),
              child: Row(
                children: [
                  for (final t in _tabs)
                    Expanded(
                      child: InkWell(
                        key: Key(t.keyName),
                        borderRadius: BorderRadius.circular(9),
                        onTap: () => _selectMainTab(t.idx),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 7),
                          decoration: BoxDecoration(
                            color: _activeTab == t.idx
                                ? colors.letterSurface
                                : Colors.transparent,
                            borderRadius: BorderRadius.circular(9),
                          ),
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            child: Row(
                              mainAxisAlignment: MainAxisAlignment.center,
                              mainAxisSize: MainAxisSize.min,
                              children: [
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
                                    music.residentPlayback.isListening) ...[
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
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// 悬浮轻玻璃播控岛（`PsyberGlassSurface`）：遵循「纸做内容底，玻璃做浮层器皿」。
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
    final auth = music.overview.neteaseAuth;

    final noiseLabel = MusicSoundscapeConsole.optionFor(state.activeNoiseTrack).label;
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
    final progressRatio =
        (!isNoise && track != null && rawDuration > 0) ? (sliderVal / sliderMax).clamp(0.0, 1.0) : 0.0;
    final bottomPad = math.max(
      widget.bottomClearance,
      MediaQuery.paddingOf(context).bottom,
    );

    if (!wide) {
      return Padding(
        padding: EdgeInsets.fromLTRB(12, 4, 12, 8 + bottomPad),
        child: PsyberGlassSurface(
          key: const Key('turntable_bottom_bar'),
          borderRadius: BorderRadius.circular(18),
          blurSigma: 18,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (!isNoise && track != null && rawDuration > 0)
                LinearProgressIndicator(
                  value: progressRatio,
                  minHeight: 2,
                  backgroundColor: colors.hairline.withValues(alpha: 0.45),
                  valueColor: AlwaysStoppedAnimation<Color>(colors.accent),
                ),
              Padding(
                padding: const EdgeInsets.fromLTRB(10, 7, 6, 7),
                child: Row(
                  children: [
                    Expanded(
                      child: InkWell(
                        key: const Key('turntable_open_now_playing'),
                        borderRadius: BorderRadius.circular(10),
                        onTap: _openNowPlaying,
                        child: Row(
                          children: [
                            MiniVinylThumb(
                              coverUrl: isNoise ? null : track?.coverUrl,
                              isPlaying: music.isPlaying,
                              isNoise: isNoise,
                              size: 40,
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
                      key: const Key('turntable_listen_together_mobile_btn'),
                      tooltip: music.listenTogether ? '正在一起听（点击关闭）' : '开启一起听',
                      onPressed: () => unawaited(music.setListenTogether(!music.listenTogether)),
                      icon: Icon(
                        music.listenTogether
                            ? PhosphorIconsFill.headphones
                            : PhosphorIconsLight.headphones,
                        size: 19,
                        color: music.listenTogether ? colors.accent : colors.inkQuiet,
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
              ),
            ],
          ),
        ),
      );
    }

    // 嵌入桌面主壳时，右侧预留 84px 避让全局右下角悬浮对话气泡，防止队列按钮被遮挡
    final desktopRightPad = widget.embedded ? 84.0 : 20.0;
    final activeProgress = _progressHovered || _scrubSec != null;

    return Padding(
      padding: EdgeInsets.fromLTRB(20, 4, desktopRightPad, 12 + bottomPad),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 920),
          child: PsyberGlassSurface(
            key: const Key('turntable_bottom_bar'),
            borderRadius: BorderRadius.circular(20),
            blurSigma: 18,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (!isNoise && track != null)
                  MouseRegion(
                    onEnter: (_) => setState(() => _progressHovered = true),
                    onExit: (_) => setState(() => _progressHovered = false),
                    child: SizedBox(
                      height: 18,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(14, 4, 14, 0),
                        child: Row(
                          children: [
                            if (rawDuration > 0)
                              Text(
                                formatMusicDuration(sliderVal),
                                style: TextStyle(
                                  fontSize: 10.5,
                                  color: activeProgress ? colors.inkQuiet : colors.inkFaint,
                                  fontFeatures: const [FontFeature.tabularFigures()],
                                ),
                              ),
                            Expanded(
                              child: SliderTheme(
                                data: SliderTheme.of(context).copyWith(
                                  trackHeight: activeProgress ? 3.2 : 1.8,
                                  thumbShape: RoundSliderThumbShape(
                                    enabledThumbRadius: activeProgress ? 4.5 : 0.0,
                                  ),
                                  overlayShape: const RoundSliderOverlayShape(
                                    overlayRadius: 9,
                                  ),
                                  activeTrackColor: activeProgress
                                      ? colors.accent
                                      : colors.accent.withValues(alpha: 0.85),
                                  inactiveTrackColor: colors.hairline.withValues(
                                    alpha: activeProgress ? 0.78 : 0.5,
                                  ),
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
                            if (rawDuration > 0)
                              Text(
                                formatMusicDuration(rawDuration),
                                style: TextStyle(
                                  fontSize: 10.5,
                                  color: activeProgress ? colors.inkQuiet : colors.inkFaint,
                                  fontFeatures: const [FontFeature.tabularFigures()],
                                ),
                              ),
                          ],
                        ),
                      ),
                    ),
                  ),
                Padding(
                  padding: EdgeInsets.fromLTRB(
                    14,
                    (!isNoise && track != null) ? 3 : 10,
                    12,
                    10,
                  ),
                  child: Row(
                    children: [
                      // 左侧：旋转迷你黑胶 + 曲名/歌词副标题（点击展开物理唱盘沉浸页）
                      Expanded(
                        flex: 4,
                        child: InkWell(
                          key: const Key('turntable_open_now_playing'),
                          borderRadius: BorderRadius.circular(10),
                          onTap: _openNowPlaying,
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 2),
                            child: Row(
                              children: [
                                MiniVinylThumb(
                                  coverUrl: isNoise ? null : track?.coverUrl,
                                  isPlaying: music.isPlaying,
                                  isNoise: isNoise,
                                  size: 44,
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
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          color: colors.inkQuiet,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 10),
                      // 中央：播控按钮
                      Row(
                        mainAxisSize: MainAxisSize.min,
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
                            onPressed: queue.length > 1
                                ? () => unawaited(music.playPrev())
                                : null,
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
                      const SizedBox(width: 10),
                      // 右侧：播客快捷控制（倍速/±15s）或红心 + 评论 + 音质 + 词 + 音量 + 队列
                      Expanded(
                        flex: 5,
                        child: Align(
                          alignment: Alignment.centerRight,
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            alignment: Alignment.centerRight,
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              mainAxisAlignment: MainAxisAlignment.end,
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
                                  final idx = speeds.indexWhere(
                                    (s) => (s - music.playbackRate).abs() < 0.05,
                                  );
                                  final next = speeds[(idx + 1) % speeds.length];
                                  unawaited(music.setPlaybackRate(next));
                                },
                                child: Container(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 7,
                                    vertical: 3,
                                  ),
                                  decoration: BoxDecoration(
                                    color: music.playbackRate != 1.0
                                        ? colors.accentSoft
                                        : colors.letterSurface,
                                    borderRadius: BorderRadius.circular(999),
                                    border: Border.all(color: colors.hairline),
                                  ),
                                  child: Text(
                                    '${music.playbackRate == music.playbackRate.roundToDouble() ? music.playbackRate.toStringAsFixed(1) : music.playbackRate}x',
                                    style: TextStyle(
                                      fontSize: 11,
                                      fontWeight: FontWeight.w600,
                                      color: music.playbackRate != 1.0
                                          ? colors.accent
                                          : colors.inkQuiet,
                                      fontFeatures: const [
                                        FontFeature.tabularFigures(),
                                      ],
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
                                auth.isLoggedIn)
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
                                  color: music.isCurrentLiked
                                      ? colors.dangerInk
                                      : colors.inkQuiet,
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
                            if (auth.enabled &&
                                auth.isLoggedIn &&
                                (track == null || !track.isPodcast))
                              Padding(
                                padding: const EdgeInsets.symmetric(horizontal: 2),
                                child: PopupMenuButton<String>(
                                  key: const Key('turntable_quality_btn'),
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
                                                Icon(
                                                  PhosphorIconsLight.check,
                                                  size: 15,
                                                  color: colors.accent,
                                                ),
                                            ],
                                          ),
                                        ),
                                      )
                                      .toList(growable: false),
                                  child: Container(
                                    height: 24,
                                    padding: const EdgeInsets.symmetric(horizontal: 7),
                                    alignment: Alignment.center,
                                    decoration: BoxDecoration(
                                      borderRadius: BorderRadius.circular(6),
                                      border: Border.all(
                                        color: colors.inkQuiet.withValues(alpha: 0.4),
                                        width: 0.85,
                                      ),
                                    ),
                                    child: Text(
                                      _qualityLabels[music.neteaseQuality] ??
                                          music.neteaseQuality,
                                      style: TextStyle(
                                        fontSize: 10.5,
                                        height: 1.0,
                                        fontWeight: FontWeight.w500,
                                        color: colors.inkQuiet,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            if (hasActiveAudio)
                              Tooltip(
                                message: '歌词与沉浸播放',
                                child: InkWell(
                                  key: const Key('turntable_lyrics_btn'),
                                  borderRadius: BorderRadius.circular(6),
                                  onTap: _openNowPlaying,
                                  child: Container(
                                    width: 24,
                                    height: 24,
                                    margin: const EdgeInsets.symmetric(horizontal: 3),
                                    alignment: Alignment.center,
                                    decoration: BoxDecoration(
                                      borderRadius: BorderRadius.circular(6),
                                      border: Border.all(
                                        color: colors.inkQuiet.withValues(alpha: 0.45),
                                        width: 0.9,
                                      ),
                                    ),
                                    child: Text(
                                      '词',
                                      style: TextStyle(
                                        fontSize: 11,
                                        height: 1.0,
                                        fontWeight: FontWeight.w500,
                                        color: colors.inkQuiet,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            Tooltip(
                              message: music.listenTogether
                                  ? '正在一起听（点击收起耳机）'
                                  : '开启一起听（递出另一只耳机与共享接力队列）',
                              child: InkWell(
                                key: const Key('turntable_listen_together_btn'),
                                borderRadius: BorderRadius.circular(999),
                                onTap: () => unawaited(
                                  music.setListenTogether(!music.listenTogether),
                                ),
                                child: Container(
                                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                                  decoration: BoxDecoration(
                                    color: music.listenTogether
                                        ? colors.accentSoft
                                        : Colors.transparent,
                                    borderRadius: BorderRadius.circular(999),
                                    border: Border.all(
                                      color: music.listenTogether
                                          ? colors.accent.withValues(alpha: 0.45)
                                          : colors.hairline,
                                    ),
                                  ),
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      Icon(
                                        music.listenTogether
                                            ? PhosphorIconsFill.headphones
                                            : PhosphorIconsLight.headphones,
                                        size: 13.5,
                                        color: music.listenTogether
                                            ? colors.accent
                                            : colors.inkQuiet,
                                      ),
                                      const SizedBox(width: 4),
                                      Text(
                                        music.listenTogether ? '一起听' : '独听',
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          fontWeight: music.listenTogether
                                              ? FontWeight.w600
                                              : FontWeight.w400,
                                          color: music.listenTogether
                                              ? colors.accent
                                              : colors.inkQuiet,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                            const SizedBox(width: 4),
                            _DesktopVolumeControl(music: music),
                            IconButton(
                              key: const Key('turntable_queue_btn'),
                              tooltip: '播放队列（${queue.length}）',
                              visualDensity: VisualDensity.compact,
                              onPressed: _openQueueSheet,
                              icon: Icon(
                                PhosphorIconsLight.queue,
                                size: 18,
                                color: colors.inkQuiet,
                              ),
                            ),
                              ],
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
        ),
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
            listenable: Listenable.merge([
              widget.controller.musicController,
              widget.controller.identityNotifier,
            ]),
            builder: (context, _) {
              final music = widget.controller.musicController;
              return Column(
                children: [
                  if (wide)
                    _buildDesktopTopBar(context, music, maxWidth: constraints.maxWidth)
                  else
                    _buildMobileTopBar(context, music),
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
                  MusicCompanionSignboard(
                    controller: widget.controller,
                    showLiveCompanion: _activeTab != 1 && _activeTab != _searchTabIdx,
                    onOpenResidentTab: () => _selectMainTab(1),
                  ),
                  Expanded(
                    child: Stack(
                      children: [
                        Positioned.fill(child: _buildActiveContent()),
                        Positioned(
                          left: 0,
                          right: 0,
                          bottom: 0,
                          height: wide ? 124 : 96,
                          child: IgnorePointer(
                            child: DecoratedBox(
                              decoration: BoxDecoration(
                                gradient: LinearGradient(
                                  begin: Alignment.topCenter,
                                  end: Alignment.bottomCenter,
                                  stops: const [0.0, 0.48, 1.0],
                                  colors: [
                                    colors.mineralCanvas.withValues(alpha: 0.0),
                                    colors.mineralCanvas.withValues(alpha: 0.78),
                                    colors.mineralCanvas,
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                        Positioned(
                          left: 0,
                          right: 0,
                          bottom: 0,
                          child: ListenableBuilder(
                            listenable: music.progressTickNotifier,
                            builder: (context, _) =>
                                _buildBottomPlayerBar(context, music, wide: wide),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              );
            },
          ),
        );
      },
    );
  }
}

/// 桌面端播控岛内联音量控制：常态仅占一个轻图标，悬停或拖动时平滑展开微调滑杆。
class _DesktopVolumeControl extends StatefulWidget {
  const _DesktopVolumeControl({required this.music});

  final MusicController music;

  @override
  State<_DesktopVolumeControl> createState() => _DesktopVolumeControlState();
}

class _DesktopVolumeControlState extends State<_DesktopVolumeControl> {
  bool _hovered = false;
  bool _dragging = false;

  IconData _volumeIcon(double volume) {
    if (volume <= 0.001) return PhosphorIconsLight.speakerSlash;
    if (volume < 0.45) return PhosphorIconsLight.speakerLow;
    return PhosphorIconsLight.speakerHigh;
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final music = widget.music;
    final volume = music.volume;
    final expanded = _hovered || _dragging;

    return MouseRegion(
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          IconButton(
            key: const Key('turntable_volume_btn'),
            tooltip: music.isMuted ? '取消静音' : '音量 ${(volume * 100).round()}%（点击静音）',
            visualDensity: VisualDensity.compact,
            onPressed: () => unawaited(music.toggleMute()),
            icon: Icon(
              _volumeIcon(volume),
              size: 18,
              color: music.isMuted ? colors.inkFaint : colors.inkQuiet,
            ),
          ),
          ClipRect(
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 180),
              curve: Curves.easeOutCubic,
              width: expanded ? 66 : 0,
              height: 28,
              child: expanded
                  ? SliderTheme(
                      data: SliderTheme.of(context).copyWith(
                        trackHeight: 2.2,
                        thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 4),
                        overlayShape: const RoundSliderOverlayShape(overlayRadius: 8),
                        activeTrackColor: colors.accent,
                        inactiveTrackColor: colors.hairline.withValues(alpha: 0.7),
                        thumbColor: colors.accent,
                      ),
                      child: Slider(
                        value: volume.clamp(0.0, 1.0),
                        min: 0.0,
                        max: 1.0,
                        onChangeStart: (_) => setState(() => _dragging = true),
                        onChanged: (v) => unawaited(music.setVolume(v)),
                        onChangeEnd: (_) => setState(() => _dragging = false),
                      ),
                    )
                  : const SizedBox.shrink(),
            ),
          ),
        ],
      ),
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
                    music.listenTogether
                        ? '共享接力队列 · ${queue.length}'
                        : '播放队列 · ${queue.length}',
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                  if (music.listenTogether) ...[
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                      decoration: BoxDecoration(
                        color: colors.accentSoft,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        '一起听',
                        style: TextStyle(
                          fontSize: 10.5,
                          fontWeight: FontWeight.w600,
                          color: colors.accent,
                        ),
                      ),
                    ),
                  ],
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
                            [
                              track.artist,
                              if (track.addedBy == 'resident') '对方排的',
                              if (track.addedBy == 'user') '我排的',
                              if (track.addedNote != null && track.addedNote!.isNotEmpty)
                                '「${track.addedNote!}」',
                            ].join(' · '),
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
