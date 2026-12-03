import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/music/music_controller.dart';
import '../../shared/theme.dart';

/// 悬浮在对话画布上的可拖拽迷你唱片胶囊：
/// - 默认置顶右上角安全区，支持任意拖拽并在屏幕边界内自动钳制；
/// - 展示当前曲目/白噪音与实时 LRC 歌词，提供播放/暂停、切歌与红心快捷控制；
/// - 仅在有真实播放内容或用户主动开启声景时显示，日常完全静默无占屏。
class MusicMiniCapsule extends StatefulWidget {
  const MusicMiniCapsule({
    super.key,
    required this.controller,
    required this.onOpenDrawer,
    this.viewportSize,
  });

  final MusicController controller;
  final VoidCallback onOpenDrawer;
  final Size? viewportSize;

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

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    if (!ctrl.enabled || !ctrl.hasCapsuleContent) {
      return const SizedBox.shrink();
    }

    final colors = context.colors;
    final screen = widget.viewportSize ?? MediaQuery.sizeOf(context);
    final topSafe = MediaQuery.paddingOf(context).top + 8.0;
    // 兼顾带灵动岛的 iPhone（顶部安全区 ~59pt）与桌面端顶栏按钮避让
    final minTop = topSafe > 52.0 ? topSafe : 52.0;
    final defaultTopBase = topSafe > 56.0 ? topSafe : 56.0;
    const capsuleWidth = 272.0;
    const capsuleHeight = 52.0;
    const margin = 12.0;

    final maxX = (screen.width - capsuleWidth - margin).clamp(margin, 2000.0);
    final maxY = (screen.height - capsuleHeight - 96.0).clamp(minTop, 2000.0);
    final defaultOffset = Offset(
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
        : (lyric.isNotEmpty ? lyric : (track?.artist ?? '未知音乐人'));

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
            final base = _offset ?? defaultOffset;
            _offset = Offset(
              (base.dx + details.delta.dx).clamp(margin, maxX),
              (base.dy + details.delta.dy).clamp(minTop, maxY),
            );
          });
        },
        child: Material(
          key: const Key('music_mini_capsule'),
          color: Colors.transparent,
          child: InkWell(
            onTap: widget.onOpenDrawer,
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
                    child: Container(
                      width: 32,
                      height: 32,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: colors.inkDeep.withValues(alpha: 0.08),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Icon(
                        isNoise
                            ? PhosphorIconsLight.cloudRain
                            : PhosphorIconsLight.vinylRecord,
                        size: 18,
                        color: ctrl.isPlaying ? colors.accent : colors.inkQuiet,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.center,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          titleText,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                            height: 1.2,
                          ),
                        ),
                        const SizedBox(height: 1),
                        Text(
                          subtitleText,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            color: colors.inkQuiet,
                            height: 1.2,
                          ),
                        ),
                      ],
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
                  IconButton(
                    key: const Key('music_capsule_close'),
                    tooltip: '关闭播放器',
                    padding: EdgeInsets.zero,
                    constraints: const BoxConstraints.tightFor(width: 24, height: 28),
                    icon: Icon(
                      PhosphorIconsLight.x,
                      size: 14,
                      color: colors.inkQuiet,
                    ),
                    onPressed: () => ctrl.stopAllPlayback(),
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
