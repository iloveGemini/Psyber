import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

import '../../core/storage/session_storage.dart';
import '../../shared/theme.dart';

/// 阅读器局部纸张与高亮配色（独立于全局 App 主题，保持静室信笺克制质感）。
class ReaderPalette {
  const ReaderPalette({
    required this.colors,
    required this.userHighlight,
    required this.residentHighlight,
    required this.punctuationAccent,
  });

  final PsyberColors colors;
  final Color userHighlight;
  final Color residentHighlight;
  final Color punctuationAccent;

  double get highlightBgAlpha => colors.isDark ? 0.22 : 0.18;

  static ReaderPalette resolve(PsyberColors appColors, ReaderThemePreset preset) {
    switch (preset) {
      case ReaderThemePreset.followApp:
        return ReaderPalette(
          colors: appColors,
          userHighlight: appColors.isDark
              ? const Color(0xFFC9A46C)
              : const Color(0xFFB8864B),
          residentHighlight: appColors.statusSuccess,
          punctuationAccent: appColors.isDark
              ? const Color(0xFFC98F73)
              : const Color(0xFF9E5A42),
        );
      case ReaderThemePreset.warmPaper:
        return ReaderPalette(
          colors: PsyberColors.light.copyWith(
            mineralCanvas: const Color(0xFFF7F5F0),
            letterSurface: const Color(0xFFFFFFFF),
            celadonWash: const Color(0xFFEFECE5),
            inkDeep: const Color(0xFF242320),
            inkQuiet: const Color(0xFF6E6B64),
            inkFaint: const Color(0xFF9B978E),
            hairline: const Color(0xFFE6E2D8),
            accent: const Color(0xFF3D3A34),
            onAccent: const Color(0xFFFFFFFF),
            accentSoft: const Color(0xFFECE8DF),
            accentBorder: const Color(0xFFD4CEC2),
            statusSuccess: const Color(0xFF55755D),
            isDark: false,
          ),
          userHighlight: const Color(0xFFB8864B),
          residentHighlight: const Color(0xFF55755D),
          punctuationAccent: const Color(0xFF9E5A42),
        );
      case ReaderThemePreset.vintagePaper:
        return ReaderPalette(
          colors: PsyberColors.light.copyWith(
            mineralCanvas: const Color(0xFFEFE6D5),
            letterSurface: const Color(0xFFF6EFE1),
            celadonWash: const Color(0xFFE6DAC4),
            inkDeep: const Color(0xFF352B21),
            inkQuiet: const Color(0xFF7A6A58),
            inkFaint: const Color(0xFFA2917D),
            hairline: const Color(0xFFDFD3BE),
            accent: const Color(0xFF5A4531),
            onAccent: const Color(0xFFFAF5EC),
            accentSoft: const Color(0xFFE5D7BF),
            accentBorder: const Color(0xFFCCBA9E),
            statusSuccess: const Color(0xFF4E7258),
            isDark: false,
          ),
          userHighlight: const Color(0xFFA86B2D),
          residentHighlight: const Color(0xFF4E7258),
          punctuationAccent: const Color(0xFFA2644C),
        );
      case ReaderThemePreset.celadonPaper:
        return ReaderPalette(
          colors: PsyberColors.light.copyWith(
            mineralCanvas: const Color(0xFFE8EFE9),
            letterSurface: const Color(0xFFF1F6F2),
            celadonWash: const Color(0xFFDCE7DE),
            inkDeep: const Color(0xFF243028),
            inkQuiet: const Color(0xFF5F7065),
            inkFaint: const Color(0xFF8A9A8F),
            hairline: const Color(0xFFD2DFD4),
            accent: const Color(0xFF364B3E),
            onAccent: const Color(0xFFF4F9F5),
            accentSoft: const Color(0xFFD7E5DA),
            accentBorder: const Color(0xFFB8CDBE),
            statusSuccess: const Color(0xFF3F6F52),
            isDark: false,
          ),
          userHighlight: const Color(0xFF9C7A3C),
          residentHighlight: const Color(0xFF3F6F52),
          punctuationAccent: const Color(0xFF8C6444),
        );
      case ReaderThemePreset.obsidianNight:
        return ReaderPalette(
          colors: PsyberColors.dark.copyWith(
            mineralCanvas: const Color(0xFF1F1F1D),
            letterSurface: const Color(0xFF292927),
            celadonWash: const Color(0xFF343431),
            inkDeep: const Color(0xFFD8D8D2),
            inkQuiet: const Color(0xFF8E8E87),
            inkFaint: const Color(0xFF676761),
            hairline: const Color(0xFF3B3B37),
            accent: const Color(0xFFD6D5CE),
            onAccent: const Color(0xFF222220),
            accentSoft: const Color(0xFF393935),
            accentBorder: const Color(0xFF52524C),
            statusSuccess: const Color(0xFF6E9C7B),
            isDark: true,
          ),
          userHighlight: const Color(0xFFC9A46C),
          residentHighlight: const Color(0xFF6E9C7B),
          punctuationAccent: const Color(0xFFC98F73),
        );
      case ReaderThemePreset.deepInk:
        return ReaderPalette(
          colors: PsyberColors.dark.copyWith(
            mineralCanvas: const Color(0xFF141413),
            letterSurface: const Color(0xFF1D1D1B),
            celadonWash: const Color(0xFF262623),
            inkDeep: const Color(0xFFAFAEA7),
            inkQuiet: const Color(0xFF6E6D67),
            inkFaint: const Color(0xFF51504B),
            hairline: const Color(0xFF2C2C29),
            accent: const Color(0xFFB8B7AF),
            onAccent: const Color(0xFF181817),
            accentSoft: const Color(0xFF2B2B28),
            accentBorder: const Color(0xFF42423D),
            statusSuccess: const Color(0xFF5B8467),
            isDark: true,
          ),
          userHighlight: const Color(0xFFA6895B),
          residentHighlight: const Color(0xFF5B8467),
          punctuationAccent: const Color(0xFFB4826A),
        );
    }
  }
}

class ReaderParagraphSpanSegment {
  const ReaderParagraphSpanSegment.text(this.text, {this.style, this.onTap}) : widgetSpan = null;
  const ReaderParagraphSpanSegment.widget(this.widgetSpan)
      : text = null,
        style = null,
        onTap = null;

  final String? text;
  final TextStyle? style;
  final VoidCallback? onTap;
  final WidgetSpan? widgetSpan;
}

/// 段落富文本容器：仅在片段结构变化时重建 TapGestureRecognizer，避免滚动重绘打断点击。
class InteractiveParagraphText extends StatefulWidget {
  const InteractiveParagraphText({
    super.key,
    required this.baseStyle,
    required this.textAlign,
    required this.segments,
  });

  final TextStyle baseStyle;
  final TextAlign textAlign;
  final List<ReaderParagraphSpanSegment> segments;

  @override
  State<InteractiveParagraphText> createState() => _InteractiveParagraphTextState();
}

class _InteractiveParagraphTextState extends State<InteractiveParagraphText> {
  final List<TapGestureRecognizer?> _recognizers = <TapGestureRecognizer?>[];

  void _disposeRecognizers() {
    for (final r in _recognizers) {
      r?.dispose();
    }
    _recognizers.clear();
  }

  bool _structureMatches(
    List<ReaderParagraphSpanSegment> a,
    List<ReaderParagraphSpanSegment> b,
  ) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      final sa = a[i];
      final sb = b[i];
      if ((sa.widgetSpan != null) != (sb.widgetSpan != null)) return false;
      if ((sa.onTap != null) != (sb.onTap != null)) return false;
    }
    return true;
  }

  void _syncRecognizers(List<ReaderParagraphSpanSegment> segments) {
    _disposeRecognizers();
    for (var i = 0; i < segments.length; i++) {
      final seg = segments[i];
      if (seg.widgetSpan == null && seg.onTap != null) {
        final idx = i;
        // 通过 widget.segments[idx] 间接读取最新回调，避免重绘时替换识别器丢失当前手势
        _recognizers.add(
          TapGestureRecognizer()..onTap = () => widget.segments[idx].onTap?.call(),
        );
      } else {
        _recognizers.add(null);
      }
    }
  }

  @override
  void initState() {
    super.initState();
    _syncRecognizers(widget.segments);
  }

  @override
  void didUpdateWidget(covariant InteractiveParagraphText oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_structureMatches(oldWidget.segments, widget.segments)) {
      _syncRecognizers(widget.segments);
    }
  }

  @override
  void dispose() {
    _disposeRecognizers();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final spans = <InlineSpan>[];
    for (var i = 0; i < widget.segments.length; i++) {
      final seg = widget.segments[i];
      if (seg.widgetSpan != null) {
        spans.add(seg.widgetSpan!);
        continue;
      }
      final recognizer = i < _recognizers.length ? _recognizers[i] : null;
      spans.add(
        TextSpan(
          text: seg.text ?? '',
          style: seg.style,
          recognizer: recognizer,
        ),
      );
    }
    return Text.rich(
      TextSpan(style: widget.baseStyle, children: spans),
      textAlign: widget.textAlign,
    );
  }
}
