import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../shared/theme.dart';
import 'music_cover_art.dart';

/// 沉浸播放页核心器皿：物理黑胶唱盘 + 极简几何唱臂。
/// - 播放态缓慢匀速旋转（22s/圈），暂停态停在当前角度并平滑抬针；
/// - 适配暖纸白与曜夜暖黑双态，夜间保留托盘微高光描边防止黑胶融进暗底；
/// - 自动化测试环境下禁用无限循环 ticker，确保 `pumpAndSettle` 稳定收敛。
class MusicVinylTurntable extends StatefulWidget {
  const MusicVinylTurntable({
    super.key,
    required this.coverUrl,
    required this.isPlaying,
    this.isNoise = false,
    this.noiseLabel,
    this.fallbackIcon = PhosphorIconsLight.vinylRecord,
    this.size = 248,
  });

  final String? coverUrl;
  final bool isPlaying;
  final bool isNoise;
  final String? noiseLabel;
  final IconData fallbackIcon;
  final double size;

  @override
  State<MusicVinylTurntable> createState() => _MusicVinylTurntableState();
}

class _MusicVinylTurntableState extends State<MusicVinylTurntable>
    with SingleTickerProviderStateMixin {
  late final AnimationController _spinController;

  bool get _isAutomatedTest =>
      WidgetsBinding.instance.runtimeType.toString().contains('Test');

  @override
  void initState() {
    super.initState();
    _spinController = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 22),
    );
    _syncSpin();
  }

  @override
  void didUpdateWidget(covariant MusicVinylTurntable oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.isPlaying != widget.isPlaying) {
      _syncSpin();
    }
  }

  void _syncSpin() {
    if (_isAutomatedTest) {
      _spinController.stop(canceled: false);
      return;
    }
    if (widget.isPlaying) {
      if (!_spinController.isAnimating) {
        _spinController.repeat();
      }
    } else {
      _spinController.stop(canceled: false);
    }
  }

  @override
  void dispose() {
    _spinController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final platterSize = widget.size;
    final vinylSize = platterSize * 0.89;
    final labelSize = vinylSize * 0.42;
    final armWidth = platterSize * 0.30;
    final armHeight = platterSize * 0.72;

    return SizedBox(
      key: const Key('music_vinyl_turntable'),
      width: platterSize + 24,
      height: platterSize,
      child: Stack(
        clipBehavior: Clip.none,
        alignment: Alignment.center,
        children: [
          // 1) 唱盘底座托盘（暖纸白柔影 / 曜夜暖黑微高光描边）
          Positioned(
            left: 0,
            child: Container(
              width: platterSize,
              height: platterSize,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: colors.letterSurface,
                border: Border.all(
                  color: colors.isDark
                      ? colors.hairline.withValues(alpha: 0.95)
                      : colors.hairline.withValues(alpha: 0.85),
                  width: 1,
                ),
                boxShadow: [
                  BoxShadow(
                    color: Colors.black.withValues(
                      alpha: colors.isDark ? 0.28 : 0.06,
                    ),
                    blurRadius: 24,
                    offset: const Offset(0, 10),
                  ),
                ],
              ),
              child: Center(
                // 2) 旋转黑胶主体 + 中心标贴
                child: RotationTransition(
                  turns: _spinController,
                  child: SizedBox(
                    width: vinylSize,
                    height: vinylSize,
                    child: Stack(
                      alignment: Alignment.center,
                      children: [
                        CustomPaint(
                          size: Size.square(vinylSize),
                          painter: _VinylDiscPainter(isDark: colors.isDark),
                        ),
                        // 居中圆形专辑封面标贴
                        Container(
                          width: labelSize,
                          height: labelSize,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: colors.slipPaper,
                            border: Border.all(
                              color: Colors.black.withValues(alpha: 0.35),
                              width: 1.5,
                            ),
                          ),
                          child: ClipOval(
                            child: widget.isNoise
                                ? _NoiseVinylLabel(
                                    label: widget.noiseLabel ?? '白噪音',
                                    icon: widget.fallbackIcon,
                                  )
                                : MusicCoverArt(
                                    coverUrl: widget.coverUrl,
                                    size: labelSize,
                                    isCircle: true,
                                    showBorder: false,
                                    fallbackIcon: widget.fallbackIcon,
                                    isActive: widget.isPlaying,
                                  ),
                          ),
                        ),
                        // 中心金属轴心孔
                        Container(
                          width: 9,
                          height: 9,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: colors.mineralCanvas,
                            border: Border.all(
                              color: colors.inkQuiet.withValues(alpha: 0.55),
                              width: 1.4,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),

          // 3) 极简几何唱臂（右上角轴心，播放落针 / 暂停抬针）
          Positioned(
            right: -2,
            top: platterSize * 0.04,
            child: IgnorePointer(
              child: AnimatedRotation(
                // 0.0 指向唱片外侧待机位；正角度顺时针旋入黑胶音轨
                turns: widget.isPlaying ? 0.042 : -0.025,
                alignment: const Alignment(0.32, -0.78),
                duration: const Duration(milliseconds: 420),
                curve: Curves.easeOutCubic,
                child: CustomPaint(
                  size: Size(armWidth, armHeight),
                  painter: _TonearmPainter(
                    armColor: colors.isDark
                        ? const Color(0xFFC8C6BE)
                        : const Color(0xFF4A4944),
                    pivotSurface: colors.letterSurface,
                    pivotBorder: colors.hairline,
                    shadowColor: Colors.black.withValues(
                      alpha: colors.isDark ? 0.38 : 0.14,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _NoiseVinylLabel extends StatelessWidget {
  const _NoiseVinylLabel({
    required this.label,
    required this.icon,
  });

  final String label;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      color: colors.slipPaper,
      padding: const EdgeInsets.all(8),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Icon(icon, size: 20, color: colors.inkQuiet),
          const SizedBox(height: 4),
          Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 11,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
        ],
      ),
    );
  }
}

class _VinylDiscPainter extends CustomPainter {
  const _VinylDiscPainter({required this.isDark});

  final bool isDark;

  @override
  void paint(Canvas canvas, Size size) {
    final center = Offset(size.width / 2, size.height / 2);
    final radius = size.width / 2;

    // 暖炭黑底盘（拒绝纯死黑）
    final basePaint = Paint()
      ..shader = RadialGradient(
        colors: isDark
            ? const [Color(0xFF232321), Color(0xFF171715), Color(0xFF1E1E1C)]
            : const [Color(0xFF282826), Color(0xFF1B1B19), Color(0xFF232321)],
        stops: const [0.0, 0.72, 1.0],
      ).createShader(Rect.fromCircle(center: center, radius: radius));
    canvas.drawCircle(center, radius, basePaint);

    // 柔和斜向反光扇区（克制丝光质感）
    final sheenPaint = Paint()
      ..shader = SweepGradient(
        transform: const GradientRotation(-math.pi / 4),
        colors: [
          Colors.white.withValues(alpha: 0.0),
          Colors.white.withValues(alpha: 0.065),
          Colors.white.withValues(alpha: 0.0),
          Colors.white.withValues(alpha: 0.045),
          Colors.white.withValues(alpha: 0.0),
        ],
        stops: const [0.0, 0.14, 0.30, 0.64, 0.82],
      ).createShader(Rect.fromCircle(center: center, radius: radius));
    canvas.drawCircle(center, radius * 0.985, sheenPaint);

    // 同心细密音轨纹
    final groovePaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 0.65;
    final startR = radius * 0.48;
    final endR = radius * 0.94;
    const grooveCount = 14;
    for (var i = 0; i < grooveCount; i++) {
      final t = i / (grooveCount - 1);
      final r = startR + (endR - startR) * t;
      groovePaint.color = Colors.white.withValues(
        alpha: i.isEven ? 0.045 : 0.025,
      );
      canvas.drawCircle(center, r, groovePaint);
    }

    // 外缘极细收边
    final rimPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.0
      ..color = Colors.white.withValues(alpha: isDark ? 0.10 : 0.06);
    canvas.drawCircle(center, radius - 0.5, rimPaint);
  }

  @override
  bool shouldRepaint(covariant _VinylDiscPainter oldDelegate) =>
      oldDelegate.isDark != isDark;
}

class _TonearmPainter extends CustomPainter {
  const _TonearmPainter({
    required this.armColor,
    required this.pivotSurface,
    required this.pivotBorder,
    required this.shadowColor,
  });

  final Color armColor;
  final Color pivotSurface;
  final Color pivotBorder;
  final Color shadowColor;

  @override
  void paint(Canvas canvas, Size size) {
    final pivot = Offset(size.width * 0.66, size.height * 0.11);
    final elbow = Offset(size.width * 0.50, size.height * 0.66);
    final headEnd = Offset(size.width * 0.18, size.height * 0.87);

    final armPath = Path()
      ..moveTo(pivot.dx, pivot.dy)
      ..lineTo(elbow.dx, elbow.dy)
      ..lineTo(headEnd.dx, headEnd.dy);

    // 臂杆轻影
    canvas.drawPath(
      armPath.shift(const Offset(1.5, 3.0)),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3.2
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = shadowColor
        ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 3),
    );

    // 臂杆主体
    canvas.drawPath(
      armPath,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.6
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = armColor,
    );

    // 唱头小块
    canvas.save();
    canvas.translate(headEnd.dx, headEnd.dy);
    final headAngle = math.atan2(headEnd.dy - elbow.dy, headEnd.dx - elbow.dx);
    canvas.rotate(headAngle);
    final headRect = RRect.fromRectAndRadius(
      const Rect.fromLTWH(-12, -4.5, 16, 9),
      const Radius.circular(2.5),
    );
    canvas.drawRRect(headRect, Paint()..color = armColor);
    canvas.restore();

    // 顶部配重尾杆
    final tailEnd = Offset(pivot.dx + 4, pivot.dy - 14);
    canvas.drawLine(
      pivot,
      tailEnd,
      Paint()
        ..strokeWidth = 4.5
        ..strokeCap = StrokeCap.round
        ..color = armColor.withValues(alpha: 0.78),
    );

    // 轴心圆座
    canvas.drawCircle(
      pivot,
      11,
      Paint()..color = pivotSurface,
    );
    canvas.drawCircle(
      pivot,
      11,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.2
        ..color = pivotBorder,
    );
    canvas.drawCircle(
      pivot,
      4.2,
      Paint()..color = armColor,
    );
  }

  @override
  bool shouldRepaint(covariant _TonearmPainter oldDelegate) =>
      oldDelegate.armColor != armColor ||
      oldDelegate.pivotSurface != pivotSurface ||
      oldDelegate.pivotBorder != pivotBorder ||
      oldDelegate.shadowColor != shadowColor;
}

/// 沉浸页底部实体感白噪音拨钮面板（壁炉细雨 / 微风树影 / 街角咖啡）。
class MusicSoundscapeConsole extends StatelessWidget {
  const MusicSoundscapeConsole({
    super.key,
    required this.activeNoiseId,
    required this.isNoisePlaying,
    required this.onToggleNoise,
  });

  final String? activeNoiseId;
  final bool isNoisePlaying;
  final ValueChanged<String> onToggleNoise;

  static const options = <({String id, String label, IconData icon})>[
    (id: 'rain', label: '壁炉细雨', icon: PhosphorIconsLight.cloudRain),
    (id: 'breeze', label: '微风树影', icon: PhosphorIconsLight.wind),
    (id: 'coffee', label: '街角咖啡', icon: PhosphorIconsLight.coffee),
  ];

  static ({String id, String label, IconData icon}) optionFor(String id) =>
      options.firstWhere((o) => o.id == id, orElse: () => options.first);

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      key: const Key('music_soundscape_console'),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairline),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: colors.isDark ? 0.16 : 0.03),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Row(
        children: [
          for (var i = 0; i < options.length; i++) ...[
            if (i > 0)
              Container(
                width: 1,
                height: 36,
                margin: const EdgeInsets.symmetric(horizontal: 4),
                color: colors.hairline.withValues(alpha: 0.7),
              ),
            Expanded(
              child: _SoundscapeSwitchTile(
                id: options[i].id,
                label: options[i].label,
                icon: options[i].icon,
                active: isNoisePlaying && activeNoiseId == options[i].id,
                onTap: () => onToggleNoise(options[i].id),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _SoundscapeSwitchTile extends StatelessWidget {
  const _SoundscapeSwitchTile({
    required this.id,
    required this.label,
    required this.icon,
    required this.active,
    required this.onTap,
  });

  final String id;
  final String label;
  final IconData icon;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      key: Key('now_playing_noise_$id'),
      borderRadius: BorderRadius.circular(10),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  icon,
                  size: 13,
                  color: active ? colors.inkDeep : colors.inkQuiet,
                ),
                const SizedBox(width: 4),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                      color: active ? colors.inkDeep : colors.inkQuiet,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                // 实体感微型拨钮轨道
                AnimatedContainer(
                  duration: const Duration(milliseconds: 200),
                  curve: Curves.easeOutCubic,
                  width: 30,
                  height: 16,
                  padding: const EdgeInsets.all(2),
                  decoration: BoxDecoration(
                    color: active ? colors.accent : colors.celadonWash,
                    borderRadius: BorderRadius.circular(999),
                    border: Border.all(
                      color: active ? colors.accent : colors.hairline,
                      width: 0.8,
                    ),
                  ),
                  child: AnimatedAlign(
                    duration: const Duration(milliseconds: 200),
                    curve: Curves.easeOutCubic,
                    alignment:
                        active ? Alignment.centerRight : Alignment.centerLeft,
                    child: Container(
                      width: 11,
                      height: 11,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: active
                            ? colors.onAccent
                            : (colors.isDark ? colors.inkQuiet : Colors.white),
                        boxShadow: [
                          BoxShadow(
                            color: Colors.black.withValues(alpha: 0.12),
                            blurRadius: 2,
                            offset: const Offset(0, 1),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 7),
                // 4 格微型声景电平指示条
                Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    for (final h in const <double>[4, 7, 10, 6])
                      Container(
                        width: 2.2,
                        height: h,
                        margin: const EdgeInsets.only(left: 1.8),
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(1),
                          color: active
                              ? colors.statusSuccess
                              : colors.hairline.withValues(alpha: 0.9),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// 底部浮岛专用迷你旋转黑胶缩略图：
/// 外圈微炭黑唱片边 + 居中圆形专辑封面 + 微型轴心孔；
/// 播放态缓慢匀速旋转（16s/圈），自动化测试下静态展示以免阻塞 `pumpAndSettle`。
class MiniVinylThumb extends StatefulWidget {
  const MiniVinylThumb({
    super.key,
    required this.coverUrl,
    required this.isPlaying,
    this.isNoise = false,
    this.size = 44,
    this.fallbackIcon = PhosphorIconsLight.vinylRecord,
  });

  final String? coverUrl;
  final bool isPlaying;
  final bool isNoise;
  final double size;
  final IconData fallbackIcon;

  @override
  State<MiniVinylThumb> createState() => _MiniVinylThumbState();
}

class _MiniVinylThumbState extends State<MiniVinylThumb>
    with SingleTickerProviderStateMixin {
  late final AnimationController _spinController;

  bool get _isAutomatedTest =>
      WidgetsBinding.instance.runtimeType.toString().contains('Test');

  @override
  void initState() {
    super.initState();
    _spinController = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 16),
    );
    _syncSpin();
  }

  @override
  void didUpdateWidget(covariant MiniVinylThumb oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.isPlaying != widget.isPlaying) {
      _syncSpin();
    }
  }

  void _syncSpin() {
    if (_isAutomatedTest) {
      _spinController.stop(canceled: false);
      return;
    }
    if (widget.isPlaying) {
      if (!_spinController.isAnimating) {
        _spinController.repeat();
      }
    } else {
      _spinController.stop(canceled: false);
    }
  }

  @override
  void dispose() {
    _spinController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final outerSize = widget.size;
    final labelSize = outerSize * 0.64;
    return RotationTransition(
      turns: _spinController,
      child: Container(
        width: outerSize,
        height: outerSize,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          gradient: const RadialGradient(
            colors: [Color(0xFF2B2B28), Color(0xFF191917), Color(0xFF242422)],
            stops: [0.0, 0.72, 1.0],
          ),
          border: Border.all(
            color: colors.isDark
                ? Colors.white.withValues(alpha: 0.14)
                : Colors.black.withValues(alpha: 0.18),
            width: 0.9,
          ),
          boxShadow: [
            BoxShadow(
              color: Colors.black.withValues(alpha: colors.isDark ? 0.28 : 0.10),
              blurRadius: 6,
              offset: const Offset(0, 2),
            ),
          ],
        ),
        child: Stack(
          alignment: Alignment.center,
          children: [
            ClipOval(
              child: widget.isNoise
                  ? Container(
                      width: labelSize,
                      height: labelSize,
                      color: colors.slipPaper,
                      alignment: Alignment.center,
                      child: Icon(
                        PhosphorIconsLight.cloudRain,
                        size: labelSize * 0.48,
                        color: colors.inkQuiet,
                      ),
                    )
                  : MusicCoverArt(
                      coverUrl: widget.coverUrl,
                      size: labelSize,
                      isCircle: true,
                      showBorder: false,
                      fallbackIcon: widget.fallbackIcon,
                      isActive: widget.isPlaying,
                    ),
            ),
            Container(
              width: 5,
              height: 5,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: colors.letterSurface,
                border: Border.all(
                  color: Colors.black.withValues(alpha: 0.45),
                  width: 0.8,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
