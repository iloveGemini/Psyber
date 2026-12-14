import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/state/app_controller.dart';
import '../../shared/glass_surface.dart';
import '../../shared/theme.dart';

/// Spec 10 §2.3 · 记忆星图 `fullBleed` 沉浸画布插槽。
///
/// 独立封装画布容器与桌面端沉浸式侧栏切换入口，后续接入真实记忆星图时
/// 仅需传入 [canvasBuilder] 或替换内部默认星图视图，无需改动 `RoomShell`。
class StarMapCanvasSlot extends StatelessWidget {
  const StarMapCanvasSlot({
    super.key,
    required this.controller,
    this.bottomClearance = 0,
    this.isWide = false,
    this.sidebarCollapsed = false,
    this.onToggleImmersive,
    this.canvasBuilder,
  });

  final AppController controller;
  final double bottomClearance;
  final bool isWide;
  final bool sidebarCollapsed;
  final VoidCallback? onToggleImmersive;
  final WidgetBuilder? canvasBuilder;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Stack(
      children: [
        Positioned.fill(
          child: canvasBuilder != null
              ? canvasBuilder!(context)
              : _DefaultStarMapCanvas(
                  isDarkTheme: colors.isDark,
                  bottomClearance: bottomClearance,
                ),
        ),
        if (isWide && onToggleImmersive != null)
          Positioned(
            right: 56,
            top: 10,
            child: PsyberGlassSurface(
              borderRadius: BorderRadius.circular(18),
              tintColor: const Color(0xFF1D2633).withValues(alpha: 0.62),
              borderColor: const Color(0xFFE8E2D6).withValues(alpha: 0.16),
              showShadow: true,
              padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 2),
              child: InkWell(
                key: const Key('starmap_immersive_toggle'),
                borderRadius: BorderRadius.circular(16),
                onTap: onToggleImmersive,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(
                        sidebarCollapsed
                            ? PhosphorIconsLight.arrowsInSimple
                            : PhosphorIconsLight.arrowsOutSimple,
                        size: 14,
                        color: const Color(0xFFE8E2D6),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        sidebarCollapsed ? '退出全屏' : '沉浸全屏',
                        style: const TextStyle(
                          fontSize: 12,
                          color: Color(0xFFE8E2D6),
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}

class _DefaultStarMapCanvas extends StatelessWidget {
  const _DefaultStarMapCanvas({
    required this.isDarkTheme,
    required this.bottomClearance,
  });

  final bool isDarkTheme;
  final double bottomClearance;

  @override
  Widget build(BuildContext context) {
    return Container(
      key: const Key('starmap_placeholder_view'),
      decoration: BoxDecoration(
        gradient: RadialGradient(
          center: const Alignment(0, -0.22),
          radius: 1.18,
          colors: isDarkTheme
              ? const [Color(0xFF1D2532), Color(0xFF0E1218)]
              : const [Color(0xFF25303E), Color(0xFF131922)],
        ),
      ),
      child: Stack(
        children: [
          const Positioned.fill(
            child: IgnorePointer(
              child: CustomPaint(painter: _StarfieldBackdropPainter()),
            ),
          ),
          Center(
            child: Padding(
              padding: EdgeInsets.fromLTRB(32, 48, 32, 48 + bottomClearance),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    PhosphorIconsLight.sparkle,
                    size: 34,
                    color: const Color(0xFFE4DDD0).withValues(alpha: 0.88),
                  ),
                  const SizedBox(height: 14),
                  Text(
                    '记忆星图',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 20,
                      fontWeight: FontWeight.w500,
                      color: const Color(0xFFF3EFE6),
                      letterSpacing: 1.4,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Text(
                    '正在为你们共同走过的片段与线索留出这片夜空。\n后续将在这里按时间与主题点亮每一颗记忆星辰。',
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: 13,
                      height: 1.65,
                      color: const Color(0xFFC3BEB4).withValues(alpha: 0.86),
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
}

/// 轻克制的静态星尘与微弱连线，作为星图画布就绪底纹（零动画耗电）。
class _StarfieldBackdropPainter extends CustomPainter {
  const _StarfieldBackdropPainter();

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    final rng = math.Random(20261213);
    final starPaint = Paint()..style = PaintingStyle.fill;
    final anchors = <Offset>[];

    for (var i = 0; i < 46; i++) {
      final x = rng.nextDouble() * size.width;
      final y = rng.nextDouble() * size.height;
      final radius = 0.7 + rng.nextDouble() * 1.4;
      final alpha = 0.14 + rng.nextDouble() * 0.36;
      starPaint.color = const Color(0xFFF1ECE1).withValues(alpha: alpha);
      final pt = Offset(x, y);
      canvas.drawCircle(pt, radius, starPaint);
      if (i < 9) anchors.add(pt);
    }

    final linePaint = Paint()
      ..color = const Color(0xFFE4DDD0).withValues(alpha: 0.08)
      ..strokeWidth = 0.75;
    for (var i = 0; i < anchors.length - 1; i++) {
      if ((anchors[i] - anchors[i + 1]).distance < size.shortestSide * 0.45) {
        canvas.drawLine(anchors[i], anchors[i + 1], linePaint);
      }
    }
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
