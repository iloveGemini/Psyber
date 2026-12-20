import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/music/music_controller.dart';
import '../../shared/theme.dart';
import 'music_cover_art.dart';

/// 悬浮在画布上的可拖拽迷你唱片胶囊：
/// - 默认置顶右上角安全区（或通过 [preferBottom] 默认贴底避让阅读顶栏），支持任意拖拽并在屏幕边界内自动钳制；
/// - 展示旋转专辑封面/白噪音图标、当前曲目与实时 LRC 歌词，提供播放/暂停、切歌与红心快捷控制；
/// - 仅在有真实播放内容或用户主动开启声景时显示，日常完全静默无占屏。
class MusicMiniCapsule extends StatefulWidget {
  const MusicMiniCapsule({
    super.key,
    required this.controller,
    required this.onOpenDrawer,
    this.navigatorKey,
    this.viewportSize,
    this.preferBottom = false,
    this.bottomClearance = 96.0,
    this.hidden = false,
  });

  final MusicController controller;
  final VoidCallback onOpenDrawer;
  final GlobalKey<NavigatorState>? navigatorKey;
  final Size? viewportSize;
  final bool preferBottom;
  final double bottomClearance;
  final bool hidden;

  @override
  State<MusicMiniCapsule> createState() => _MusicMiniCapsuleState();
}

class _MusicMiniCapsuleState extends State<MusicMiniCapsule>
    with SingleTickerProviderStateMixin {
  late final AnimationController _spinController;
  Offset? _offset;

  @override
  void initState() {
    super.initState();
    _spinController = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 10),
    );
    widget.controller.addListener(_onMusicChanged);
    _syncSpin();
  }

  @override
  void didUpdateWidget(covariant MusicMiniCapsule oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onMusicChanged);
      widget.controller.addListener(_onMusicChanged);
      _syncSpin();
    }
  }

  void _onMusicChanged() {
    _syncSpin();
    if (mounted) {
      setState(() {});
    }
  }

  void _syncSpin() {
    final shouldSpin = widget.controller.isPlaying && widget.controller.enabled;
    if (shouldSpin && !_spinController.isAnimating) {
      _spinController.repeat();
    } else if (!shouldSpin && _spinController.isAnimating) {
      _spinController.stop();
    }
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onMusicChanged);
    _spinController.dispose();
    super.dispose();
  }

  String _noiseLabel(String slug) {
    return switch (slug) {
      'breeze' => '微风',
      'coffee' => '咖啡馆',
      _ => '雨声',
    };
  }

  Future<void> _showCapsuleMenu(BuildContext context, Offset globalPosition) async {
    final menuContext = widget.navigatorKey?.currentContext ?? context;
    final overlay = Overlay.maybeOf(menuContext)?.context.findRenderObject() as RenderBox?;
    if (overlay == null) return;
    final position = RelativeRect.fromRect(
      Rect.fromLTWH(globalPosition.dx, globalPosition.dy, 1, 1),
      Offset.zero & overlay.size,
    );
    final action = await showMenu<String>(
      context: menuContext,
      position: position,
      items: const [
        PopupMenuItem<String>(
          value: 'open',
          child: Text('展开唱片抽屉', style: TextStyle(fontSize: 13)),
        ),
        PopupMenuItem<String>(
          value: 'close',
          child: Text('停止并收起胶囊', style: TextStyle(fontSize: 13)),
        ),
      ],
    );
    if (!mounted) return;
    if (action == 'open') {
      widget.onOpenDrawer();
    } else if (action == 'close') {
      unawaited(widget.controller.stopAllPlayback());
    }
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    if (widget.hidden || !ctrl.enabled || !ctrl.hasCapsuleContent) {
      return const SizedBox.shrink();
    }

    final colors = context.colors;
    final screen = widget.viewportSize ?? MediaQuery.sizeOf(context);
    final mediaPadding = MediaQuery.paddingOf(context);
    final topSafe = mediaPadding.top + 8.0;
    // 兼顾带灵动岛的 iPhone（顶部安全区 ~59pt）与桌面端顶栏按钮避让
    final minTop = topSafe > 52.0 ? topSafe : 52.0;
    final defaultTopBase = topSafe > 56.0 ? topSafe : 56.0;
    final double capsuleWidth =
        screen.width >= 760 ? 336.0 : (screen.width - 24.0).clamp(264.0, 308.0);
    const capsuleHeight = 52.0;
    const margin = 12.0;

    final effectiveBottomClearance = widget.preferBottom
        ? math.max(mediaPadding.bottom + 16.0, widget.bottomClearance)
        : widget.bottomClearance;
    final maxX = math.max(margin, screen.width - capsuleWidth - margin);
    final maxY = math.max(minTop, screen.height - capsuleHeight - effectiveBottomClearance);
    final defaultOffset = widget.preferBottom
        ? Offset(
            (screen.width >= PsyberTheme.desktopBreakpoint
                    ? 16.0
                    : (screen.width - capsuleWidth) / 2)
                .clamp(margin, maxX),
            maxY,
          )
        : Offset(
            (screen.width - capsuleWidth - 58.0).clamp(margin, maxX),
            defaultTopBase.clamp(minTop, maxY),
          );
    final activeOffset = _offset ?? defaultOffset;
    final clampedOffset = Offset(
      activeOffset.dx.clamp(margin, maxX),
      activeOffset.dy.clamp(minTop, maxY),
    );

    final state = ctrl.state;
    final isNoise = state.soundTrackMode == 'noise';
    final track = state.currentTrack;
    final lyric = ctrl.currentLyricLine;

    final titleText = isNoise
        ? '白噪音 · ${_noiseLabel(state.activeNoiseTrack)}'
        : (track?.title ?? '唱片准备中');
    final subtitleText = isNoise
        ? (ctrl.isPlaying ? '环境声景正在轻柔伴随' : '已暂停声景')
        : (lyric.isNotEmpty
            ? lyric
            : (ctrl.isFmMode
                ? '私人漫游 · ${track?.artist ?? '未知音乐人'}'
                : (ctrl.isIntelligenceMode
                    ? '心动模式 · ${track?.artist ?? '未知音乐人'}'
                    : (track?.artist ?? '未知音乐人'))));

    final canLike = !isNoise &&
        track != null &&
        track.source == 'netease' &&
        ctrl.overview.neteaseAuth.isLoggedIn;

    return Positioned(
      left: clampedOffset.dx,
      top: clampedOffset.dy,
      child: GestureDetector(
        onPanUpdate: (details) {
          setState(() {
            final base = clampedOffset;
            _offset = Offset(
              (base.dx + details.delta.dx).clamp(margin, maxX),
              (base.dy + details.delta.dy).clamp(minTop, maxY),
            );
          });
        },
        onSecondaryTapUp: (details) =>
            unawaited(_showCapsuleMenu(context, details.globalPosition)),
        child: Material(
          key: const Key('music_mini_capsule'),
          color: Colors.transparent,
          child: InkWell(
            onTap: widget.onOpenDrawer,
            onLongPress: () {
              final box = context.findRenderObject() as RenderBox?;
              final center = (box != null && box.hasSize)
                  ? box.localToGlobal(box.size.center(Offset.zero))
                  : clampedOffset;
              unawaited(_showCapsuleMenu(context, center));
            },
            borderRadius: BorderRadius.circular(26),
            child: Container(
              width: capsuleWidth,
              height: capsuleHeight,
              padding: const EdgeInsets.symmetric(horizontal: 10),
              decoration: BoxDecoration(
                color: colors.letterSurface.withValues(alpha: 0.94),
                borderRadius: BorderRadius.circular(26),
                border: Border.all(color: colors.hairline),
                boxShadow: [
                  BoxShadow(
                    color: Colors.black.withValues(alpha: 0.08),
                    blurRadius: 12,
                    offset: const Offset(0, 4),
                  ),
                ],
              ),
              child: Row(
                children: [
                  RotationTransition(
                    turns: _spinController,
                    child: MusicCoverArt(
                      key: const Key('music_capsule_cover'),
                      coverUrl: isNoise ? null : track?.coverUrl,
                      size: 32,
                      isCircle: true,
                      fallbackIcon: isNoise
                          ? PhosphorIconsLight.cloudRain
                          : PhosphorIconsLight.vinylRecord,
                      fallbackIconSize: 18,
                      isActive: ctrl.isPlaying,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Tooltip(
                      message: '$titleText\n$subtitleText',
                      triggerMode: TooltipTriggerMode.manual,
                      waitDuration: const Duration(milliseconds: 650),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          _AutoScrollText(
                            text: titleText,
                            active: ctrl.isPlaying,
                            speedPxPerSec: 28.0,
                            style: TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                              height: 1.2,
                            ),
                          ),
                          const SizedBox(height: 1),
                          _AutoScrollText(
                            key: const Key('music_capsule_subtitle'),
                            text: subtitleText,
                            active: ctrl.isPlaying,
                            speedPxPerSec: 34.0,
                            style: TextStyle(
                              fontSize: 11,
                              color: colors.inkQuiet,
                              height: 1.2,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  if (canLike)
                    IconButton(
                      key: const Key('music_capsule_like'),
                      tooltip: ctrl.isCurrentLiked ? '取消红心' : '红心喜欢',
                      padding: EdgeInsets.zero,
                      constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                      icon: Icon(
                        ctrl.isCurrentLiked
                            ? PhosphorIconsFill.heart
                            : PhosphorIconsLight.heart,
                        size: 15,
                        color: ctrl.isCurrentLiked ? colors.dangerInk : colors.inkQuiet,
                      ),
                      onPressed: () => ctrl.toggleLikeCurrent(),
                    ),
                  IconButton(
                    key: const Key('music_capsule_play_pause'),
                    tooltip: ctrl.isPlaying ? '暂停' : '播放',
                    padding: EdgeInsets.zero,
                    constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                    icon: Icon(
                      ctrl.isPlaying ? PhosphorIconsFill.pause : PhosphorIconsFill.play,
                      size: 15,
                      color: colors.inkDeep,
                    ),
                    onPressed: () => ctrl.togglePlay(),
                  ),
                  if (!isNoise)
                    IconButton(
                      key: const Key('music_capsule_next'),
                      tooltip: '下一首',
                      padding: EdgeInsets.zero,
                      constraints: const BoxConstraints.tightFor(width: 26, height: 28),
                      icon: Icon(
                        PhosphorIconsLight.skipForward,
                        size: 15,
                        color: colors.inkQuiet,
                      ),
                      onPressed: () => ctrl.playNext(),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 条件式横向跑马灯文本：短文本静止无开销；超宽且处于播放态时先停顿后匀速平滑滚动，并在边缘渐隐羽化。
class _AutoScrollText extends StatefulWidget {
  const _AutoScrollText({
    super.key,
    required this.text,
    required this.style,
    required this.active,
    this.speedPxPerSec = 32.0,
  });

  final String text;
  final TextStyle style;
  final bool active;
  final double speedPxPerSec;

  @override
  State<_AutoScrollText> createState() => _AutoScrollTextState();
}

class _AutoScrollTextState extends State<_AutoScrollText> {
  final ScrollController _scrollController = ScrollController();
  Timer? _pauseTimer;
  int _cycleGen = 0;
  double _lastOverflowPx = 0;
  bool _postFrameScheduled = false;

  @override
  void didUpdateWidget(covariant _AutoScrollText oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text) {
      _resetAndMaybeStart(resetOffset: true);
    } else if (oldWidget.active != widget.active) {
      if (widget.active) {
        _resetAndMaybeStart(resetOffset: false);
      } else {
        _stopScrolling();
      }
    }
  }

  @override
  void dispose() {
    _cycleGen += 1;
    _pauseTimer?.cancel();
    _scrollController.dispose();
    super.dispose();
  }

  void _stopScrolling() {
    _cycleGen += 1;
    _pauseTimer?.cancel();
    _pauseTimer = null;
    if (_scrollController.hasClients) {
      _scrollController.jumpTo(_scrollController.offset);
    }
  }

  void _resetAndMaybeStart({required bool resetOffset}) {
    _cycleGen += 1;
    _pauseTimer?.cancel();
    _pauseTimer = null;
    if (resetOffset && _scrollController.hasClients) {
      _scrollController.jumpTo(0);
    }
    if (widget.active && _lastOverflowPx > 1.0) {
      _startCycle();
    }
  }

  void _syncOverflow(double nextOverflowPx) {
    if ((nextOverflowPx - _lastOverflowPx).abs() <= 1.0) return;
    _lastOverflowPx = nextOverflowPx;
    if (_postFrameScheduled) return;
    _postFrameScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _postFrameScheduled = false;
      if (!mounted) return;
      if (_lastOverflowPx <= 1.0) {
        _resetAndMaybeStart(resetOffset: true);
      } else if (widget.active && _pauseTimer == null) {
        _startCycle();
      }
    });
  }

  void _startCycle() {
    final gen = ++_cycleGen;
    _pauseTimer?.cancel();
    _pauseTimer = Timer(const Duration(milliseconds: 1100), () async {
      _pauseTimer = null;
      if (!mounted || gen != _cycleGen || !widget.active || !_scrollController.hasClients) {
        return;
      }
      final maxExtent = _scrollController.position.maxScrollExtent;
      if (maxExtent <= 1.0) return;
      final remaining = (maxExtent - _scrollController.offset).clamp(0.0, maxExtent);
      if (remaining > 1.0) {
        final durationMs =
            ((remaining / widget.speedPxPerSec) * 1000).round().clamp(600, 15000);
        await _scrollController.animateTo(
          maxExtent,
          duration: Duration(milliseconds: durationMs),
          curve: Curves.linear,
        );
      }
      if (!mounted || gen != _cycleGen || !widget.active) return;
      _pauseTimer = Timer(const Duration(milliseconds: 1300), () {
        _pauseTimer = null;
        if (!mounted || gen != _cycleGen || !widget.active || !_scrollController.hasClients) {
          return;
        }
        _scrollController.jumpTo(0);
        _startCycle();
      });
    });
  }

  @override
  Widget build(BuildContext context) {
    final direction = Directionality.of(context);
    final scaler = MediaQuery.textScalerOf(context);
    return LayoutBuilder(
      builder: (ctx, constraints) {
        final maxWidth = constraints.maxWidth;
        final painter = TextPainter(
          text: TextSpan(text: widget.text, style: widget.style),
          maxLines: 1,
          textDirection: direction,
          textScaler: scaler,
        )..layout();
        final overflowPx =
            maxWidth.isFinite ? (painter.width - maxWidth).clamp(0.0, double.infinity) : 0.0;
        final overflows = overflowPx > 1.0;
        _syncOverflow(overflows ? overflowPx : 0.0);

        if (!overflows) {
          return Text(
            widget.text,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: widget.style,
          );
        }

        return AnimatedBuilder(
          animation: _scrollController,
          builder: (ctx, child) {
            final offset = _scrollController.hasClients ? _scrollController.offset : 0.0;
            final maxExtent =
                _scrollController.hasClients ? _scrollController.position.maxScrollExtent : 1.0;
            final fadeLeft = offset > 1.0;
            final fadeRight = maxExtent <= 1.0 || offset < maxExtent - 1.0;
            return ShaderMask(
              blendMode: BlendMode.dstIn,
              shaderCallback: (bounds) => LinearGradient(
                begin: Alignment.centerLeft,
                end: Alignment.centerRight,
                colors: [
                  fadeLeft ? Colors.transparent : Colors.black,
                  Colors.black,
                  Colors.black,
                  fadeRight ? Colors.transparent : Colors.black,
                ],
                stops: const [0.0, 0.07, 0.91, 1.0],
              ).createShader(bounds),
              child: child,
            );
          },
          child: IgnorePointer(
            child: SingleChildScrollView(
              controller: _scrollController,
              scrollDirection: Axis.horizontal,
              physics: const NeverScrollableScrollPhysics(),
              padding: const EdgeInsets.only(right: 10),
              child: Text(
                widget.text,
                maxLines: 1,
                softWrap: false,
                style: widget.style,
              ),
            ),
          ),
        );
      },
    );
  }
}
