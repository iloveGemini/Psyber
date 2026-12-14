import 'dart:ui';

import 'package:flutter/material.dart';

import 'theme.dart';

/// 克制玻璃器皿表面（Spec 10 §3）：
/// 仅用于小面积悬浮控件（移动底栏、顶部浮栏、迷你胶囊、斜杠命令面板、星图浮控条），
/// 保持正文与书写面纯纸质，不用于大面积滚动列表背景。
class PsyberGlassSurface extends StatelessWidget {
  const PsyberGlassSurface({
    super.key,
    required this.child,
    this.borderRadius = const BorderRadius.all(Radius.circular(24)),
    this.padding,
    this.blurSigma = 16.0,
    this.tintColor,
    this.tintOpacity,
    this.borderColor,
    this.showShadow = true,
  });

  final Widget child;
  final BorderRadius borderRadius;
  final EdgeInsetsGeometry? padding;
  final double blurSigma;
  final Color? tintColor;
  final double? tintOpacity;
  final Color? borderColor;
  final bool showShadow;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final alpha = tintOpacity ?? (colors.isDark ? 0.72 : 0.78);
    final bg = (tintColor ?? colors.letterSurface).withValues(alpha: alpha);
    final edge = borderColor ??
        (colors.isDark
            ? Colors.white.withValues(alpha: 0.11)
            : colors.hairline.withValues(alpha: 0.9));

    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: borderRadius,
        boxShadow: showShadow
            ? [
                BoxShadow(
                  color: Colors.black.withValues(
                    alpha: colors.isDark ? 0.30 : 0.07,
                  ),
                  blurRadius: 18,
                  offset: const Offset(0, 6),
                ),
              ]
            : null,
      ),
      child: ClipRRect(
        borderRadius: borderRadius,
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: blurSigma, sigmaY: blurSigma),
          child: Container(
            padding: padding,
            decoration: BoxDecoration(
              color: bg,
              borderRadius: borderRadius,
              border: Border.all(color: edge, width: 0.85),
            ),
            child: child,
          ),
        ),
      ),
    );
  }
}
