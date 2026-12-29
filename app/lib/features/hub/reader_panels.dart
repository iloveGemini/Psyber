import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/storage/session_storage.dart';
import '../../shared/theme.dart';
import 'hub_models.dart';
import 'reader_font_loader.dart';
import 'reader_palette.dart';

/// 对当前最新阅读偏好执行增量更新，避免同一帧内连续点击多个控件时用旧快照相互覆盖。
typedef ReaderPrefsMutator = void Function(
  ReaderPreferences Function(ReaderPreferences current) update,
);

/// 阅读偏好「恢复默认」按钮（桌面弹窗与移动端面板共用）。
class _ReaderResetPrefsButton extends StatelessWidget {
  const _ReaderResetPrefsButton({
    required this.colors,
    required this.onReset,
    this.fontSize = 12.0,
  });

  final PsyberColors colors;
  final VoidCallback onReset;
  final double fontSize;

  @override
  Widget build(BuildContext context) {
    return TextButton(
      key: const Key('reader_prefs_reset'),
      onPressed: onReset,
      style: TextButton.styleFrom(
        visualDensity: VisualDensity.compact,
        foregroundColor: colors.inkQuiet,
      ),
      child: Text('恢复默认', style: TextStyle(fontSize: fontSize)),
    );
  }
}

/// 纸张主题选择器：桌面端横滑色卡条、移动端 3×2 网格。
class _ReaderThemeSwatches extends StatelessWidget {
  const _ReaderThemeSwatches({
    required this.appColors,
    required this.colors,
    required this.prefs,
    required this.onMutatePrefs,
    required this.grid,
  });

  final PsyberColors appColors;
  final PsyberColors colors;
  final ReaderPreferences prefs;
  final ReaderPrefsMutator onMutatePrefs;
  final bool grid;

  Widget _buildSwatch(ReaderThemePreset preset) {
    final selected = prefs.themePreset == preset;
    final preview = ReaderPalette.resolve(appColors, preset);
    final fontFamily = ReaderFontManager.instance.primaryFontFamily(prefs.fontFamily);
    final fontFallback = ReaderFontManager.instance.fontFamilyFallback(prefs.fontFamily);

    if (grid) {
      return InkWell(
        key: Key('reader_theme_${preset.name}'),
        borderRadius: BorderRadius.circular(12),
        onTap: () => onMutatePrefs((p) => p.copyWith(themePreset: preset)),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          decoration: BoxDecoration(
            color: preview.colors.mineralCanvas,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected ? colors.accent : preview.colors.hairline,
              width: selected ? 1.8 : 1.0,
            ),
          ),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Text(
                '文',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: preview.colors.inkDeep,
                  fontFamily: fontFamily,
                  fontFamilyFallback: fontFallback,
                ),
              ),
              const SizedBox(width: 6),
              Flexible(
                child: Text(
                  preset.label,
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                    color: preview.colors.inkDeep,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.only(right: 10),
      child: InkWell(
        key: Key('reader_theme_${preset.name}'),
        borderRadius: BorderRadius.circular(12),
        onTap: () => onMutatePrefs((p) => p.copyWith(themePreset: preset)),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          decoration: BoxDecoration(
            color: selected
                ? colors.accentSoft
                : colors.mineralCanvas.withValues(alpha: 0.55),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected ? colors.accent : colors.hairline,
              width: selected ? 1.4 : 1.0,
            ),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: preview.colors.mineralCanvas,
                  shape: BoxShape.circle,
                  border: Border.all(color: preview.colors.hairline, width: 1.2),
                ),
                alignment: Alignment.center,
                child: Text(
                  '文',
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w500,
                    color: preview.colors.inkDeep,
                    fontFamily: fontFamily,
                    fontFamilyFallback: fontFallback,
                  ),
                ),
              ),
              const SizedBox(height: 5),
              Text(
                preset.label,
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                  color: selected ? colors.inkDeep : colors.inkQuiet,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (grid) {
      return GridView.count(
        crossAxisCount: 3,
        shrinkWrap: true,
        physics: const NeverScrollableScrollPhysics(),
        mainAxisSpacing: 10,
        crossAxisSpacing: 10,
        childAspectRatio: 2.15,
        children: ReaderThemePreset.values.map(_buildSwatch).toList(growable: false),
      );
    }
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        children: ReaderThemePreset.values.map(_buildSwatch).toList(growable: false),
      ),
    );
  }
}

/// 字体选择行（桌面与移动端共用）。
class _ReaderFontSelector extends StatelessWidget {
  const _ReaderFontSelector({
    required this.colors,
    required this.prefs,
    required this.onMutatePrefs,
    required this.onEnsureFontReady,
    required this.compact,
  });

  final PsyberColors colors;
  final ReaderPreferences prefs;
  final ReaderPrefsMutator onMutatePrefs;
  final Future<void> Function(ReaderFontFamily font, {bool notifyFailure}) onEnsureFontReady;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: ReaderFontFamily.values.map((font) {
        final selected = prefs.fontFamily == font;
        final loadingFont = ReaderFontManager.instance.isLoading(font);
        final rightPad = font == ReaderFontFamily.values.last ? 0.0 : (compact ? 6.0 : 8.0);
        return Expanded(
          child: Padding(
            padding: EdgeInsets.only(right: rightPad),
            child: InkWell(
              key: Key('reader_font_${font.name}'),
              borderRadius: BorderRadius.circular(compact ? 10 : 9),
              onTap: () {
                onMutatePrefs((p) => p.copyWith(fontFamily: font));
                unawaited(onEnsureFontReady(font, notifyFailure: true));
              },
              child: Container(
                height: 34,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: selected
                      ? colors.accentSoft
                      : (compact ? colors.mineralCanvas : Colors.transparent),
                  borderRadius: BorderRadius.circular(compact ? 10 : 9),
                  border: Border.all(
                    color: selected ? colors.accent : colors.hairline,
                  ),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (loadingFont) ...[
                      SizedBox(
                        width: compact ? 10 : 11,
                        height: compact ? 10 : 11,
                        child: CircularProgressIndicator(
                          strokeWidth: 1.5,
                          color: selected ? colors.accent : colors.inkQuiet,
                        ),
                      ),
                      SizedBox(width: compact ? 4 : 5),
                    ],
                    Text(
                      font.label,
                      style: TextStyle(
                        fontSize: compact ? 12.5 : 13,
                        fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                        color: selected ? colors.inkDeep : colors.inkQuiet,
                        fontFamily: ReaderFontManager.instance.primaryFontFamily(font),
                        fontFamilyFallback: ReaderFontManager.instance.fontFamilyFallback(font),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      }).toList(growable: false),
    );
  }
}

/// 页边距预设选择条（桌面与移动端共用）。
class _ReaderMarginSelector extends StatelessWidget {
  const _ReaderMarginSelector({
    required this.colors,
    required this.prefs,
    required this.onMutatePrefs,
    required this.compact,
  });

  final PsyberColors colors;
  final ReaderPreferences prefs;
  final ReaderPrefsMutator onMutatePrefs;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    if (compact) {
      return Container(
        height: 36,
        padding: const EdgeInsets.all(3),
        decoration: BoxDecoration(
          color: colors.mineralCanvas,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: colors.hairline),
        ),
        child: Row(
          children: ReaderMarginPreset.values.map((m) {
            final selected = prefs.marginPreset == m;
            return Expanded(
              child: InkWell(
                key: Key('reader_margin_${m.name}'),
                borderRadius: BorderRadius.circular(14),
                onTap: () => onMutatePrefs((p) => p.copyWith(marginPreset: m)),
                child: Container(
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: selected ? colors.letterSurface : Colors.transparent,
                    borderRadius: BorderRadius.circular(14),
                    border: selected ? Border.all(color: colors.accent) : null,
                  ),
                  child: Text(
                    m.label,
                    style: TextStyle(
                      fontSize: 11.5,
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                      color: selected ? colors.inkDeep : colors.inkQuiet,
                    ),
                  ),
                ),
              ),
            );
          }).toList(growable: false),
        ),
      );
    }

    return Row(
      children: ReaderMarginPreset.values.map((m) {
        final selected = prefs.marginPreset == m;
        return Expanded(
          child: Padding(
            padding: const EdgeInsets.only(right: 8),
            child: InkWell(
              key: Key('reader_margin_${m.name}'),
              borderRadius: BorderRadius.circular(9),
              onTap: () => onMutatePrefs((p) => p.copyWith(marginPreset: m)),
              child: Container(
                height: 32,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: selected ? colors.accentSoft : Colors.transparent,
                  borderRadius: BorderRadius.circular(9),
                  border: Border.all(
                    color: selected ? colors.accent : colors.hairline,
                  ),
                ),
                child: Text(
                  m.label,
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                    color: selected ? colors.inkDeep : colors.inkQuiet,
                  ),
                ),
              ),
            ),
          ),
        );
      }).toList(growable: false),
    );
  }
}

/// 版式开关芯片组（桌面与移动端共用）。
class _ReaderLayoutChips extends StatelessWidget {
  const _ReaderLayoutChips({
    required this.prefs,
    required this.onMutatePrefs,
    required this.fontSize,
    required this.runSpacing,
  });

  final ReaderPreferences prefs;
  final ReaderPrefsMutator onMutatePrefs;
  final double fontSize;
  final double runSpacing;

  @override
  Widget build(BuildContext context) {
    return Wrap(
      spacing: 8,
      runSpacing: runSpacing,
      children: [
        FilterChip(
          key: const Key('reader_toggle_indent'),
          label: Text('首行缩进', style: TextStyle(fontSize: fontSize)),
          selected: prefs.firstLineIndent,
          onSelected: (v) => onMutatePrefs((p) => p.copyWith(firstLineIndent: v)),
          visualDensity: VisualDensity.compact,
        ),
        FilterChip(
          key: const Key('reader_toggle_justify'),
          label: Text('两端对齐', style: TextStyle(fontSize: fontSize)),
          selected: prefs.justifyAlign,
          onSelected: (v) => onMutatePrefs((p) => p.copyWith(justifyAlign: v)),
          visualDensity: VisualDensity.compact,
        ),
        FilterChip(
          key: const Key('reader_toggle_accent_punctuation'),
          label: Text('引号括号着墨', style: TextStyle(fontSize: fontSize)),
          selected: prefs.accentPunctuation,
          onSelected: (v) => onMutatePrefs((p) => p.copyWith(accentPunctuation: v)),
          visualDensity: VisualDensity.compact,
        ),
      ],
    );
  }
}

/// 移动端紧凑步进胶囊（用于行距 / 字距，窄屏大字号下自动缩放防溢出）。
class _ReaderCompactStepperPill extends StatelessWidget {
  const _ReaderCompactStepperPill({
    required this.colors,
    required this.height,
    required this.label,
    required this.minusTooltip,
    required this.plusTooltip,
    required this.iconSize,
    required this.onDecrement,
    required this.onIncrement,
  });

  final PsyberColors colors;
  final double height;
  final String label;
  final String minusTooltip;
  final String plusTooltip;
  final double iconSize;
  final VoidCallback? onDecrement;
  final VoidCallback? onIncrement;

  @override
  Widget build(BuildContext context) {
    return Container(
      height: height,
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(height / 2),
        border: Border.all(color: colors.hairline),
      ),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          IconButton(
            tooltip: minusTooltip,
            visualDensity: VisualDensity.compact,
            padding: EdgeInsets.zero,
            constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
            onPressed: onDecrement,
            icon: Icon(PhosphorIconsLight.minus, size: iconSize, color: colors.inkDeep),
          ),
          Flexible(
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(
                label,
                maxLines: 1,
                style: TextStyle(
                  fontSize: 11.5,
                  color: colors.inkDeep,
                  fontFeatures: PsyberTheme.tabularFigures,
                ),
              ),
            ),
          ),
          IconButton(
            tooltip: plusTooltip,
            visualDensity: VisualDensity.compact,
            padding: EdgeInsets.zero,
            constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
            onPressed: onIncrement,
            icon: Icon(PhosphorIconsLight.plus, size: iconSize, color: colors.inkDeep),
          ),
        ],
      ),
    );
  }
}

/// 移动端 5-Tab「主题」低矮面板。
class ReaderMobileThemePanel extends StatelessWidget {
  const ReaderMobileThemePanel({
    super.key,
    required this.appColors,
    required this.colors,
    required this.prefs,
    required this.onMutatePrefs,
  });

  final PsyberColors appColors;
  final PsyberColors colors;
  final ReaderPreferences prefs;
  final ReaderPrefsMutator onMutatePrefs;

  @override
  Widget build(BuildContext context) {
    final isDefault = prefs == const ReaderPreferences();
    return Padding(
      padding: const EdgeInsets.fromLTRB(18, 6, 18, 16),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                '阅读纸张主题',
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const Spacer(),
              if (!isDefault)
                _ReaderResetPrefsButton(
                  colors: colors,
                  onReset: () => onMutatePrefs((_) => const ReaderPreferences()),
                ),
            ],
          ),
          const SizedBox(height: 10),
          _ReaderThemeSwatches(
            appColors: appColors,
            colors: colors,
            prefs: prefs,
            onMutatePrefs: onMutatePrefs,
            grid: true,
          ),
        ],
      ),
    );
  }
}

/// 移动端 5-Tab「排版」低矮面板。
class ReaderMobileTypographyPanel extends StatelessWidget {
  const ReaderMobileTypographyPanel({
    super.key,
    required this.colors,
    required this.prefs,
    required this.onMutatePrefs,
    required this.onEnsureFontReady,
  });

  final PsyberColors colors;
  final ReaderPreferences prefs;
  final ReaderPrefsMutator onMutatePrefs;
  final Future<void> Function(ReaderFontFamily font, {bool notifyFailure}) onEnsureFontReady;

  @override
  Widget build(BuildContext context) {
    final isDefault = prefs == const ReaderPreferences();
    return Padding(
      padding: const EdgeInsets.fromLTRB(18, 6, 18, 14),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                '字体大小',
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const SizedBox(width: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 1.5),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(color: colors.hairline),
                ),
                child: Text(
                  prefs.fontSize.toStringAsFixed(1),
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                ),
              ),
              const Spacer(),
              if (!isDefault)
                _ReaderResetPrefsButton(
                  colors: colors,
                  onReset: () => onMutatePrefs((_) => const ReaderPreferences()),
                ),
            ],
          ),
          const SizedBox(height: 8),
          Container(
            height: 38,
            padding: const EdgeInsets.symmetric(horizontal: 6),
            decoration: BoxDecoration(
              color: colors.mineralCanvas,
              borderRadius: BorderRadius.circular(19),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                IconButton(
                  tooltip: '减小字号',
                  visualDensity: VisualDensity.compact,
                  onPressed: prefs.fontSize > 14.0
                      ? () => onMutatePrefs((p) => p.copyWith(fontSize: p.fontSize - 0.5))
                      : null,
                  icon: Text('A-', style: TextStyle(fontSize: 12, color: colors.inkDeep)),
                ),
                Expanded(
                  child: SliderTheme(
                    data: SliderTheme.of(context).copyWith(
                      trackHeight: 4,
                      thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 10),
                      overlayShape: const RoundSliderOverlayShape(overlayRadius: 16),
                    ),
                    child: Slider(
                      value: prefs.fontSize,
                      min: 14.0,
                      max: 24.0,
                      divisions: 20,
                      onChanged: (v) => onMutatePrefs((p) => p.copyWith(fontSize: v)),
                    ),
                  ),
                ),
                IconButton(
                  tooltip: '增大字号',
                  visualDensity: VisualDensity.compact,
                  onPressed: prefs.fontSize < 24.0
                      ? () => onMutatePrefs((p) => p.copyWith(fontSize: p.fontSize + 0.5))
                      : null,
                  icon: Text('A+', style: TextStyle(fontSize: 13, color: colors.inkDeep)),
                ),
              ],
            ),
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                flex: 3,
                child: _ReaderMarginSelector(
                  colors: colors,
                  prefs: prefs,
                  onMutatePrefs: onMutatePrefs,
                  compact: true,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                flex: 2,
                child: _ReaderCompactStepperPill(
                  colors: colors,
                  height: 36,
                  label: '行距 ${prefs.lineHeight.toStringAsFixed(1)}',
                  minusTooltip: '减小行距',
                  plusTooltip: '增大行距',
                  iconSize: 14,
                  onDecrement: prefs.lineHeight > 1.5
                      ? () => onMutatePrefs(
                            (p) => p.copyWith(
                              lineHeight: ((p.lineHeight - 0.05) * 100).round() / 100.0,
                            ),
                          )
                      : null,
                  onIncrement: prefs.lineHeight < 2.2
                      ? () => onMutatePrefs(
                            (p) => p.copyWith(
                              lineHeight: ((p.lineHeight + 0.05) * 100).round() / 100.0,
                            ),
                          )
                      : null,
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                flex: 3,
                child: _ReaderFontSelector(
                  colors: colors,
                  prefs: prefs,
                  onMutatePrefs: onMutatePrefs,
                  onEnsureFontReady: onEnsureFontReady,
                  compact: true,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                flex: 2,
                child: _ReaderCompactStepperPill(
                  colors: colors,
                  height: 34,
                  label: '字距 ${prefs.letterSpacing.toStringAsFixed(1)}',
                  minusTooltip: '减小字距',
                  plusTooltip: '增大字距',
                  iconSize: 13,
                  onDecrement: prefs.letterSpacing > 0.0
                      ? () => onMutatePrefs(
                            (p) => p.copyWith(
                              letterSpacing: ((p.letterSpacing - 0.1) * 10).round() / 10.0,
                            ),
                          )
                      : null,
                  onIncrement: prefs.letterSpacing < 1.4
                      ? () => onMutatePrefs(
                            (p) => p.copyWith(
                              letterSpacing: ((p.letterSpacing + 0.1) * 10).round() / 10.0,
                            ),
                          )
                      : null,
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _ReaderLayoutChips(
            prefs: prefs,
            onMutatePrefs: onMutatePrefs,
            fontSize: 12,
            runSpacing: 6,
          ),
        ],
      ),
    );
  }
}

/// 桌面端「阅读主题与排版」底部弹窗内容（与移动端面板共用全部选择组件）。
class ReaderTypographySheet extends StatelessWidget {
  const ReaderTypographySheet({
    super.key,
    required this.appColors,
    required this.prefs,
    required this.onMutatePrefs,
    required this.onEnsureFontReady,
  });

  final PsyberColors appColors;
  final ReaderPreferences prefs;
  final ReaderPrefsMutator onMutatePrefs;
  final Future<void> Function(ReaderFontFamily font, {bool notifyFailure}) onEnsureFontReady;

  Widget _labeledRow(PsyberColors colors, String label, Widget child) {
    return Row(
      children: [
        SizedBox(
          width: 42,
          child: Text(label, style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
        ),
        Expanded(child: child),
      ],
    );
  }

  Widget _valueLabel(PsyberColors colors, String text) {
    return SizedBox(
      width: 34,
      child: Text(
        text,
        textAlign: TextAlign.right,
        style: TextStyle(
          fontSize: 12.5,
          color: colors.inkDeep,
          fontFeatures: PsyberTheme.tabularFigures,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final palette = ReaderPalette.resolve(appColors, prefs.themePreset);
    final colors = palette.colors;
    final isDefault = prefs == const ReaderPreferences();

    return Theme(
      data: PsyberTheme.fromColors(colors),
      child: Container(
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: const BorderRadius.vertical(top: Radius.circular(18)),
          border: Border(top: BorderSide(color: colors.hairline)),
        ),
        child: SafeArea(
          top: false,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Text(
                      '阅读主题与排版',
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    const Spacer(),
                    if (!isDefault)
                      _ReaderResetPrefsButton(
                        colors: colors,
                        fontSize: 12.5,
                        onReset: () => onMutatePrefs((_) => const ReaderPreferences()),
                      ),
                  ],
                ),
                const SizedBox(height: 12),
                _ReaderThemeSwatches(
                  appColors: appColors,
                  colors: colors,
                  prefs: prefs,
                  onMutatePrefs: onMutatePrefs,
                  grid: false,
                ),
                const SizedBox(height: 16),
                _labeledRow(
                  colors,
                  '字体',
                  _ReaderFontSelector(
                    colors: colors,
                    prefs: prefs,
                    onMutatePrefs: onMutatePrefs,
                    onEnsureFontReady: onEnsureFontReady,
                    compact: false,
                  ),
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    SizedBox(
                      width: 42,
                      child: Text('字号', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                    ),
                    IconButton(
                      tooltip: '减小字号',
                      visualDensity: VisualDensity.compact,
                      onPressed: prefs.fontSize > 14.0
                          ? () => onMutatePrefs((p) => p.copyWith(fontSize: p.fontSize - 0.5))
                          : null,
                      icon: Text('A-', style: TextStyle(fontSize: 12.5, color: colors.inkDeep)),
                    ),
                    Expanded(
                      child: Slider(
                        value: prefs.fontSize,
                        min: 14.0,
                        max: 24.0,
                        divisions: 20,
                        label: prefs.fontSize.toStringAsFixed(1),
                        onChanged: (v) => onMutatePrefs((p) => p.copyWith(fontSize: v)),
                      ),
                    ),
                    IconButton(
                      tooltip: '增大字号',
                      visualDensity: VisualDensity.compact,
                      onPressed: prefs.fontSize < 24.0
                          ? () => onMutatePrefs((p) => p.copyWith(fontSize: p.fontSize + 0.5))
                          : null,
                      icon: Text('A+', style: TextStyle(fontSize: 13, color: colors.inkDeep)),
                    ),
                    _valueLabel(colors, prefs.fontSize.toStringAsFixed(1)),
                  ],
                ),
                Row(
                  children: [
                    SizedBox(
                      width: 42,
                      child: Text('行距', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                    ),
                    Expanded(
                      child: Slider(
                        value: prefs.lineHeight,
                        min: 1.5,
                        max: 2.2,
                        divisions: 14,
                        label: prefs.lineHeight.toStringAsFixed(2),
                        onChanged: (v) => onMutatePrefs((p) => p.copyWith(lineHeight: v)),
                      ),
                    ),
                    _valueLabel(colors, prefs.lineHeight.toStringAsFixed(2)),
                  ],
                ),
                Row(
                  children: [
                    SizedBox(
                      width: 42,
                      child: Text('字距', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                    ),
                    Expanded(
                      child: Slider(
                        value: prefs.letterSpacing,
                        min: 0.0,
                        max: 1.4,
                        divisions: 14,
                        label: prefs.letterSpacing.toStringAsFixed(1),
                        onChanged: (v) => onMutatePrefs((p) => p.copyWith(letterSpacing: v)),
                      ),
                    ),
                    _valueLabel(colors, prefs.letterSpacing.toStringAsFixed(1)),
                  ],
                ),
                const SizedBox(height: 8),
                _labeledRow(
                  colors,
                  '边距',
                  _ReaderMarginSelector(
                    colors: colors,
                    prefs: prefs,
                    onMutatePrefs: onMutatePrefs,
                    compact: false,
                  ),
                ),
                const SizedBox(height: 12),
                _labeledRow(
                  colors,
                  '版式',
                  _ReaderLayoutChips(
                    prefs: prefs,
                    onMutatePrefs: onMutatePrefs,
                    fontSize: 12.5,
                    runSpacing: 8,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 章节批注列表（桌面右侧伴读栏与移动端底部「批注」面板共用）。
class ReaderNotesListView extends StatelessWidget {
  const ReaderNotesListView({
    super.key,
    required this.colors,
    required this.notes,
    required this.residentName,
    required this.onOpenLockedNote,
    this.onReplyNote,
    this.padding = const EdgeInsets.all(14),
  });

  final PsyberColors colors;
  final List<HubNoteView> notes;
  final String residentName;
  final ValueChanged<HubNoteView> onOpenLockedNote;
  final ValueChanged<HubNoteView>? onReplyNote;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    if (notes.isEmpty) {
      return Center(
        child: Text(
          '本章暂无批注\n长按划词即可摘录',
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 12.5, height: 1.6, color: colors.inkQuiet),
        ),
      );
    }

    final threads = groupHubNotesTwoLevel(notes);
    return ListView.separated(
      padding: padding,
      itemCount: threads.length,
      separatorBuilder: (_, __) => const SizedBox(height: 10),
      itemBuilder: (ctx, idx) {
        final thread = threads[idx];
        final n = thread.root;
        final replies = thread.replies;
        final who = n.actor == 'resident' ? residentName : '我';
        if (n.locked) {
          return InkWell(
            borderRadius: BorderRadius.circular(10),
            onTap: () => onOpenLockedNote(n),
            child: Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: colors.celadonWash,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: colors.hairline),
              ),
              child: Row(
                children: [
                  Icon(PhosphorIconsLight.lockSimple, size: 16, color: colors.statusSuccess),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '$who 在 ${n.anchorLabel ?? '后面'} 留了防剧透批注 · 点此提前拆阅',
                      style: TextStyle(fontSize: 12.5, color: colors.statusSuccess),
                    ),
                  ),
                ],
              ),
            ),
          );
        }
        return Container(
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: colors.mineralCanvas,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: colors.hairline),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Text(
                    who,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: n.actor == 'resident' ? colors.statusSuccess : colors.accent,
                    ),
                  ),
                  if (n.anchorLabel != null) ...[
                    const SizedBox(width: 6),
                    Text(
                      n.anchorLabel!,
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                  ],
                  const Spacer(),
                  if (onReplyNote != null)
                    InkWell(
                      key: Key('reader_panel_reply_note_${n.id}'),
                      borderRadius: BorderRadius.circular(6),
                      onTap: () => onReplyNote!(n),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              PhosphorIconsLight.arrowBendDownRight,
                              size: 12,
                              color: colors.inkQuiet,
                            ),
                            const SizedBox(width: 3),
                            Text(
                              '接茬',
                              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                            ),
                          ],
                        ),
                      ),
                    ),
                ],
              ),
              if (n.quoteText != null && n.quoteText!.isNotEmpty) ...[
                const SizedBox(height: 6),
                Container(
                  padding: const EdgeInsets.only(left: 8),
                  decoration: BoxDecoration(
                    border: Border(left: BorderSide(color: colors.hairline, width: 2)),
                  ),
                  child: Text(
                    n.quoteText!,
                    style: TextStyle(
                      fontSize: 12,
                      fontStyle: FontStyle.italic,
                      color: colors.inkQuiet,
                    ),
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
              const SizedBox(height: 6),
              Text(
                n.body ?? '',
                style: TextStyle(fontSize: 13, height: 1.55, color: colors.inkDeep),
              ),
              if (replies.isNotEmpty) ...[
                const SizedBox(height: 8),
                Container(
                  margin: const EdgeInsets.only(left: 6),
                  padding: const EdgeInsets.only(left: 8),
                  decoration: BoxDecoration(
                    border: Border(left: BorderSide(color: colors.hairlineWarm, width: 2)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      for (var i = 0; i < replies.length; i++) ...[
                        if (i > 0) const SizedBox(height: 6),
                        Builder(
                          builder: (ctx) {
                            final r = replies[i];
                            final rWho = r.actor == 'resident' ? residentName : '我';
                            return Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  rWho,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w600,
                                    color: r.actor == 'resident'
                                        ? colors.statusSuccess
                                        : colors.accent,
                                  ),
                                ),
                                const SizedBox(height: 2),
                                if (r.locked)
                                  InkWell(
                                    onTap: () => onOpenLockedNote(r),
                                    child: Text(
                                      '留了一条防剧透接茬 · 点此拆阅',
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: colors.statusSuccess,
                                      ),
                                    ),
                                  )
                                else
                                  Text(
                                    r.body ?? '',
                                    style: TextStyle(
                                      fontSize: 12.5,
                                      height: 1.5,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                              ],
                            );
                          },
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ],
          ),
        );
      },
    );
  }
}

/// 写批注 / 摘录弹窗。
class ReaderNoteDialog extends StatefulWidget {
  const ReaderNoteDialog({
    super.key,
    required this.chapterIndex,
    required this.paraIndex,
    required this.initialQuote,
    required this.initialNoteType,
  });

  final int chapterIndex;
  final int paraIndex;
  final String initialQuote;
  final String initialNoteType;

  @override
  State<ReaderNoteDialog> createState() => _ReaderNoteDialogState();
}

class _ReaderNoteDialogState extends State<ReaderNoteDialog> {
  late final TextEditingController _bodyCtrl;
  late final TextEditingController _quoteCtrl;
  late String _selectedType;
  bool _spoilerGuard = true;
  String? _quoteError;

  @override
  void initState() {
    super.initState();
    _bodyCtrl = TextEditingController();
    _quoteCtrl = TextEditingController(text: widget.initialQuote);
    _selectedType = widget.initialNoteType;
  }

  @override
  void dispose() {
    _bodyCtrl.dispose();
    _quoteCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(_selectedType == 'excerpt' ? '摘录这一段' : '写一条批注'),
      content: SizedBox(
        width: 440,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '锚点：第 ${widget.chapterIndex} 章 · 第 ${widget.paraIndex + 1} 段',
                style: TextStyle(fontSize: 12, color: context.colors.inkQuiet),
              ),
              const SizedBox(height: 10),
              SegmentedButton<String>(
                segments: const <ButtonSegment<String>>[
                  ButtonSegment<String>(value: 'note', label: Text('批注心得')),
                  ButtonSegment<String>(value: 'excerpt', label: Text('原文摘录')),
                ],
                selected: <String>{_selectedType},
                onSelectionChanged: (s) => setState(() => _selectedType = s.first),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _quoteCtrl,
                maxLines: 3,
                onChanged: (_) {
                  if (_quoteError != null) setState(() => _quoteError = null);
                },
                decoration: InputDecoration(
                  labelText: '引用原文（必填）',
                  hintText: '请保留或粘贴正文原句…',
                  errorText: _quoteError,
                  border: const OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _bodyCtrl,
                maxLines: 4,
                autofocus: true,
                decoration: InputDecoration(
                  labelText: _selectedType == 'excerpt' ? '摘录随感（必填）' : '批注内容（必填）',
                  hintText: '写下此刻的感受或吐槽…',
                  border: const OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 8),
              CheckboxListTile(
                value: _spoilerGuard,
                onChanged: (v) => setState(() => _spoilerGuard = v ?? true),
                contentPadding: EdgeInsets.zero,
                controlAffinity: ListTileControlAffinity.leading,
                title: const Text('按进度防剧透折叠', style: TextStyle(fontSize: 13)),
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(null), child: const Text('取消')),
        FilledButton(
          onPressed: () {
            final q = _quoteCtrl.text.trim();
            final b = _bodyCtrl.text.trim();
            if (q.isEmpty) {
              setState(() => _quoteError = '书房批注需要填写正文引文');
              return;
            }
            if (b.isEmpty) return;
            Navigator.of(context).pop((
              body: b,
              quote: q,
              noteType: _selectedType,
              spoilerGuard: _spoilerGuard,
            ));
          },
          child: const Text('保存'),
        ),
      ],
    );
  }
}
