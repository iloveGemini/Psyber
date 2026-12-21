import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/storage/session_storage.dart';
import '../../shared/glass_surface.dart';
import '../../shared/paper_grain.dart';
import '../../shared/theme.dart';
import 'hub_models.dart';
import 'reader_font_loader.dart';

/// 书架宋体样式：通过 [ReaderFontManager] 显式绑定 iOS/macOS 宋体主族与回退链，
/// 避免 iOS 默认 `.SF UI Text` 直接落回苹方导致书脊与书名不呈宋体。
TextStyle bookShelfSerifStyle({
  double? fontSize,
  FontWeight? fontWeight,
  double? height,
  Color? color,
}) {
  final mgr = ReaderFontManager.instance;
  return TextStyle(
    fontFamily: mgr.primaryFontFamily(ReaderFontFamily.serif),
    fontFamilyFallback: mgr.fontFamilyFallback(ReaderFontFamily.serif),
    fontSize: fontSize,
    fontWeight: fontWeight,
    height: height,
    color: color,
  );
}

Color? _parseHexColor(String? raw) {
  if (raw == null) return null;
  final hex = raw.trim().replaceFirst('#', '');
  if (hex.length != 6) return null;
  final value = int.tryParse(hex, radix: 16);
  if (value == null) return null;
  return Color(0xFF000000 | value);
}

/// 暗色模式下轻柔压低极亮宣纸面，避免高反差刺眼同时保留暖纸辨识度。
Color _adaptSpineToneForTheme(Color base, {required bool isDark}) {
  if (!isDark) return base;
  if (base.computeLuminance() > 0.68) {
    return Color.lerp(base, const Color(0xFF2B2926), 0.16)!;
  }
  return base;
}

/// 书架专属视图模式：封面书架 / 书脊模式 / 精简列表。
enum BookShelfViewMode { shelf, spine, list }

/// 估算单方（我或居民）的阅读进度（0.0..1.0），无有效进度时返回 null。
double? estimateParticipantBookProgress(
  HubItemRecord item,
  HubParticipantRecord? p,
) {
  if (!item.isBook || p == null) return null;
  if (p.status == 'done') return 1.0;
  final pctMatch = RegExp(r'(\d{1,3})\s*%').firstMatch(p.progressLabel ?? '');
  if (pctMatch != null) {
    final pct = int.tryParse(pctMatch.group(1) ?? '');
    if (pct != null) return (pct / 100.0).clamp(0.0, 1.0);
  }
  final totalCh = item.chapterCount ?? 0;
  final decoded = decodeBookProgress(p.progressValue);
  if (decoded.chapterIndex > 0 && totalCh > 0) {
    return ((decoded.chapterIndex - 1) / totalCh).clamp(0.02, 0.99);
  }
  return null;
}

/// 跨重启稳定的书籍 ID 哈希（替代随机加盐的 String.hashCode）。
int _stableBookHash(String id) =>
    id.codeUnits.fold<int>(0, (acc, c) => (acc * 31 + c) & 0x7fffffff);

/// 根据书籍 ID / 标题稳定派生克制的低饱和书布色调（仅作无封面书脊与案头微光漫射）。
Color _bookClothTone(HubItemRecord item, {required bool isDark}) {
  const darkTones = <Color>[
    Color(0xFF375870), // 静海蓝
    Color(0xFF7D704C), // 羊皮金
    Color(0xFF8C4939), // 暖陶红
    Color(0xFF3D4B43), // 苔青灰
    Color(0xFF4A505A), // 铅板银
    Color(0xFF444E63), // 暮色靛
    Color(0xFF6B5D52), // 核桃褐
  ];
  const lightTones = <Color>[
    Color(0xFF486B85),
    Color(0xFF9C8D62),
    Color(0xFFA65B49),
    Color(0xFF4F6156),
    Color(0xFF5D6470),
    Color(0xFF546078),
    Color(0xFF807063),
  ];
  final seed = _stableBookHash(item.id);
  final palette = isDark ? darkTones : lightTones;
  return palette[seed % palette.length];
}

String _unreadBadgeLabel(String? reason) => switch (reason) {
      'note' => '新批注',
      'progress' => '新感想',
      'track' => '新曲目',
      'item' => '新上架',
      _ => '有更新',
    };

String _coReadingPaceText(
  HubItemSummary summary,
  String residentName,
) {
  final me = summary.userParticipant;
  final res = summary.residentParticipant;
  if (me?.status == 'done' && res?.status == 'done') {
    return '你们都读完了这本书';
  }
  final meFrac = estimateParticipantBookProgress(summary.item, me) ?? 0.0;
  final resFrac = estimateParticipantBookProgress(summary.item, res) ?? 0.0;
  if (meFrac == 0 && resFrac > 0) {
    return '$residentName 已开读 · 等你加入';
  }
  if (resFrac == 0 && meFrac > 0) {
    return '你先开读了';
  }
  final meCh = decodeBookProgress(me?.progressValue ?? 0).chapterIndex;
  final resCh = decodeBookProgress(res?.progressValue ?? 0).chapterIndex;
  if (meCh > 0 && resCh > 0) {
    final diff = resCh - meCh;
    if (diff > 0) return '$residentName 领先 $diff 章';
    if (diff < 0) return '你领先 ${diff.abs()} 章';
    return '同在第 $meCh 章';
  }
  if (meFrac > 0 && resFrac > 0) {
    final diffPct = ((resFrac - meFrac) * 100).round();
    if (diffPct > 2) return '$residentName 领先 $diffPct%';
    if (diffPct < -2) return '你领先 ${diffPct.abs()}%';
    return '进度并排';
  }
  return '';
}

String _shortActorProgress(HubItemRecord item, HubParticipantRecord? p) {
  if (p == null) return '未标';
  final frac = estimateParticipantBookProgress(item, p);
  if (frac != null && frac > 0) {
    return '${(frac * 100).round()}%';
  }
  return hubStatusLabel(p.status, kind: 'book');
}

/// 书架专属「静室收口」工具栏：无边框状态胶囊 + 紧凑搜索框 + 封面/书脊/列表三态切换。
class BookShelfToolbar extends StatelessWidget {
  const BookShelfToolbar({
    super.key,
    required this.searchController,
    required this.statusFilter,
    required this.viewMode,
    required this.statusCounts,
    required this.totalCount,
    required this.onStatusSelected,
    required this.onSearchSubmitted,
    required this.onSearchCleared,
    required this.onViewModeChanged,
  });

  final TextEditingController searchController;
  final String? statusFilter;
  final BookShelfViewMode viewMode;
  final Map<String, int> statusCounts;
  final int totalCount;
  final ValueChanged<String?> onStatusSelected;
  final VoidCallback onSearchSubmitted;
  final VoidCallback onSearchCleared;
  final ValueChanged<BookShelfViewMode> onViewModeChanged;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return LayoutBuilder(
      builder: (context, constraints) {
        final compact = constraints.maxWidth < 680;
        final filterRow = SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              _StatusPill(
                label: '全部',
                count: totalCount,
                selected: statusFilter == null,
                onTap: () => onStatusSelected(null),
              ),
              const SizedBox(width: 4),
              for (final s in hubParticipantStatuses) ...[
                _StatusPill(
                  label: hubStatusLabel(s, kind: 'book'),
                  count: statusCounts[s],
                  selected: statusFilter == s,
                  onTap: () => onStatusSelected(s),
                ),
                const SizedBox(width: 4),
              ],
            ],
          ),
        );

        final searchField = ValueListenableBuilder<TextEditingValue>(
          valueListenable: searchController,
          builder: (context, val, _) => SizedBox(
            height: 34,
            child: TextField(
              controller: searchController,
              style: TextStyle(fontSize: 12.5, color: colors.inkDeep),
              decoration: InputDecoration(
                hintText: '搜书名、作者或标签…',
                hintStyle: TextStyle(fontSize: 12.5, color: colors.inkFaint),
                prefixIcon: Icon(
                  PhosphorIconsLight.magnifyingGlass,
                  size: 15,
                  color: colors.inkQuiet,
                ),
                prefixIconConstraints: const BoxConstraints(minWidth: 32, minHeight: 32),
                suffixIcon: val.text.isNotEmpty
                    ? IconButton(
                        icon: Icon(PhosphorIconsLight.x, size: 13, color: colors.inkQuiet),
                        padding: EdgeInsets.zero,
                        constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                        onPressed: onSearchCleared,
                      )
                    : null,
                isDense: true,
                filled: true,
                fillColor: colors.letterSurface,
                contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(10),
                  borderSide: BorderSide(color: colors.hairline),
                ),
                enabledBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(10),
                  borderSide: BorderSide(color: colors.hairline),
                ),
                focusedBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(10),
                  borderSide: BorderSide(color: colors.accentBorder),
                ),
              ),
              onSubmitted: (_) => onSearchSubmitted(),
            ),
          ),
        );

        final viewSwitcher = Container(
          padding: const EdgeInsets.all(2.5),
          decoration: BoxDecoration(
            color: colors.celadonWash,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: colors.hairline),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              _ViewModeBtn(
                key: const Key('book_shelf_view_shelf'),
                label: '封面',
                icon: PhosphorIconsLight.squaresFour,
                selected: viewMode == BookShelfViewMode.shelf,
                onTap: () => onViewModeChanged(BookShelfViewMode.shelf),
              ),
              _ViewModeBtn(
                key: const Key('book_shelf_view_spine'),
                label: '书脊',
                icon: PhosphorIconsLight.bookOpenText,
                selected: viewMode == BookShelfViewMode.spine,
                onTap: () => onViewModeChanged(BookShelfViewMode.spine),
              ),
              _ViewModeBtn(
                key: const Key('book_shelf_view_list'),
                label: '列表',
                icon: PhosphorIconsLight.listBullets,
                selected: viewMode == BookShelfViewMode.list,
                onTap: () => onViewModeChanged(BookShelfViewMode.list),
              ),
            ],
          ),
        );

        final nextMode = switch (viewMode) {
          BookShelfViewMode.shelf => BookShelfViewMode.spine,
          BookShelfViewMode.spine => BookShelfViewMode.list,
          BookShelfViewMode.list => BookShelfViewMode.shelf,
        };
        final currentModeIcon = switch (viewMode) {
          BookShelfViewMode.shelf => PhosphorIconsLight.squaresFour,
          BookShelfViewMode.spine => PhosphorIconsLight.bookOpenText,
          BookShelfViewMode.list => PhosphorIconsLight.listBullets,
        };
        final currentModeLabel = switch (viewMode) {
          BookShelfViewMode.shelf => '封面视图（点按切换）',
          BookShelfViewMode.spine => '书脊视图（点按切换）',
          BookShelfViewMode.list => '列表视图（点按切换）',
        };
        final compactCycleButton = Tooltip(
          message: currentModeLabel,
          child: Material(
            color: colors.letterSurface,
            borderRadius: BorderRadius.circular(10),
            child: InkWell(
              key: const Key('book_shelf_view_cycle'),
              borderRadius: BorderRadius.circular(10),
              onTap: () => onViewModeChanged(nextMode),
              child: Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: colors.hairline),
                ),
                alignment: Alignment.center,
                child: Icon(
                  currentModeIcon,
                  size: 16,
                  color: colors.inkDeep,
                ),
              ),
            ),
          ),
        );

        if (compact) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              filterRow,
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(child: searchField),
                  const SizedBox(width: 8),
                  compactCycleButton,
                ],
              ),
            ],
          );
        }

        return Row(
          children: [
            Expanded(child: filterRow),
            const SizedBox(width: 10),
            SizedBox(width: 196, child: searchField),
            const SizedBox(width: 8),
            viewSwitcher,
          ],
        );
      },
    );
  }
}

class _StatusPill extends StatelessWidget {
  const _StatusPill({
    required this.label,
    required this.selected,
    required this.onTap,
    this.count,
  });

  final String label;
  final int? count;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Material(
      color: selected ? colors.accentSoft : Colors.transparent,
      borderRadius: BorderRadius.circular(10),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                label,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                  color: selected ? colors.inkDeep : colors.inkQuiet,
                ),
              ),
              if (count != null) ...[
                const SizedBox(width: 4),
                Text(
                  '$count',
                  style: TextStyle(
                    fontSize: 11,
                    color: colors.inkFaint,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _ViewModeBtn extends StatelessWidget {
  const _ViewModeBtn({
    super.key,
    required this.label,
    required this.icon,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final IconData icon;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      borderRadius: BorderRadius.circular(7),
      onTap: onTap,
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 140),
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4.5),
        decoration: BoxDecoration(
          color: selected ? colors.letterSurface : Colors.transparent,
          borderRadius: BorderRadius.circular(7),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              icon,
              size: 13.5,
              color: selected ? colors.inkDeep : colors.inkQuiet,
            ),
            const SizedBox(width: 4),
            Text(
              label,
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                color: selected ? colors.inkDeep : colors.inkQuiet,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 实体书封组件：带装订压痕、纸面柔光、真实阴影、琥珀未读丝带与无封面「活版印刷护封」。
class PhysicalBookCover extends StatelessWidget {
  const PhysicalBookCover({
    super.key,
    required this.summary,
    required this.coverUrl,
    required this.authToken,
    this.width,
    this.height,
    this.compact = false,
    this.elevated = false,
  });

  final HubItemSummary summary;
  final String? coverUrl;
  final String? authToken;
  final double? width;
  final double? height;
  final bool compact;
  final bool elevated;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final item = summary.item;
    final hasImage = coverUrl != null && coverUrl!.isNotEmpty && authToken != null;

    final coverBody = Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        color: colors.slipPaper,
        borderRadius: const BorderRadius.only(
          topLeft: Radius.circular(3),
          bottomLeft: Radius.circular(3),
          topRight: Radius.circular(8),
          bottomRight: Radius.circular(8),
        ),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(
              alpha: colors.isDark
                  ? (elevated ? 0.54 : 0.42)
                  : (elevated ? 0.18 : 0.12),
            ),
            blurRadius: elevated ? 24 : 14,
            offset: Offset(0, elevated ? 10 : 6),
          ),
          BoxShadow(
            color: Colors.black.withValues(alpha: colors.isDark ? 0.28 : 0.06),
            blurRadius: 4,
            offset: const Offset(0, 2),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: const BorderRadius.only(
          topLeft: Radius.circular(3),
          bottomLeft: Radius.circular(3),
          topRight: Radius.circular(8),
          bottomRight: Radius.circular(8),
        ),
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (hasImage)
              Image.network(
                coverUrl!,
                headers: {'Authorization': 'Bearer $authToken'},
                fit: BoxFit.cover,
                errorBuilder: (_, __, ___) => _LetterpressJacket(
                  item: item,
                  compact: compact,
                ),
              )
            else
              _LetterpressJacket(item: item, compact: compact),
            // 左侧实体装订压痕
            Positioned(
              left: 0,
              top: 0,
              bottom: 0,
              width: compact ? 7 : 10,
              child: IgnorePointer(
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      colors: [
                        Colors.black.withValues(alpha: 0.28),
                        Colors.white.withValues(alpha: 0.14),
                        Colors.black.withValues(alpha: 0.14),
                        Colors.transparent,
                      ],
                      stops: const [0.0, 0.30, 0.56, 1.0],
                    ),
                  ),
                ),
              ),
            ),
            // 极轻纸面光泽
            Positioned.fill(
              child: IgnorePointer(
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topLeft,
                      end: Alignment.bottomRight,
                      colors: [
                        Colors.white.withValues(alpha: 0.10),
                        Colors.transparent,
                        Colors.black.withValues(alpha: 0.10),
                      ],
                      stops: const [0.0, 0.45, 1.0],
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );

    if (!summary.hasUnreadUpdate) return coverBody;
    return Stack(
      clipBehavior: Clip.none,
      children: [
        coverBody,
        Positioned(
          top: compact ? -2 : -4,
          right: compact ? 6 : 10,
          child: CustomPaint(
            size: Size(compact ? 8 : 11, compact ? 15 : 20),
            painter: _BookmarkRibbonPainter(color: colors.thresholdAmber),
          ),
        ),
      ],
    );
  }
}

class _LetterpressJacket extends StatelessWidget {
  const _LetterpressJacket({
    required this.item,
    required this.compact,
  });

  final HubItemRecord item;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final topLabel = item.bookHasContent
        ? (item.bookFormat ?? 'BOOK').toUpperCase()
        : 'LETTERPRESS';
    final bottomLabel = item.creator ?? '书房藏本';

    return ExcludeSemantics(
      child: Stack(
        fit: StackFit.expand,
        children: [
          ColoredBox(color: colors.slipPaper),
          PaperGrainOverlay(isDark: colors.isDark),
          Positioned.fill(
            child: Padding(
              padding: EdgeInsets.fromLTRB(
                compact ? 8 : 13,
                compact ? 6 : 8,
                compact ? 5 : 8,
                compact ? 6 : 8,
              ),
              child: DecoratedBox(
                decoration: BoxDecoration(
                  border: Border.all(color: colors.hairlineWarm, width: 0.8),
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
          ),
          Positioned.fill(
            child: Padding(
              padding: EdgeInsets.fromLTRB(
                compact ? 10 : 18,
                compact ? 8 : 14,
                compact ? 7 : 12,
                compact ? 8 : 14,
              ),
              child: CustomPaint(
                painter: _LetterpressJacketTextPainter(
                  title: item.title,
                  topLabel: compact ? null : topLabel,
                  bottomLabel: compact ? null : bottomLabel,
                  compact: compact,
                  inkDeep: colors.inkDeep,
                  inkQuiet: colors.inkQuiet,
                  inkFaint: colors.inkFaint,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _LetterpressJacketTextPainter extends CustomPainter {
  const _LetterpressJacketTextPainter({
    required this.title,
    required this.topLabel,
    required this.bottomLabel,
    required this.compact,
    required this.inkDeep,
    required this.inkQuiet,
    required this.inkFaint,
  });

  final String title;
  final String? topLabel;
  final String? bottomLabel;
  final bool compact;
  final Color inkDeep;
  final Color inkQuiet;
  final Color inkFaint;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.width <= 0 || size.height <= 0) return;

    double topHeight = 0;
    if (topLabel != null && topLabel!.isNotEmpty) {
      final topPainter = TextPainter(
        text: TextSpan(
          text: topLabel,
          style: TextStyle(
            fontSize: 8.5,
            letterSpacing: 1.1,
            color: inkFaint,
          ),
        ),
        maxLines: 1,
        ellipsis: '…',
        textDirection: TextDirection.ltr,
      )..layout(maxWidth: size.width);
      topPainter.paint(canvas, Offset.zero);
      topHeight = topPainter.height;
    }

    double bottomHeight = 0;
    TextPainter? bottomPainter;
    if (bottomLabel != null && bottomLabel!.isNotEmpty) {
      bottomPainter = TextPainter(
        text: TextSpan(
          text: bottomLabel,
          style: TextStyle(
            fontSize: 10,
            color: inkQuiet,
          ),
        ),
        maxLines: 1,
        ellipsis: '…',
        textDirection: TextDirection.ltr,
      )..layout(maxWidth: size.width);
      bottomHeight = bottomPainter.height;
      bottomPainter.paint(
        canvas,
        Offset(0, math.max(0.0, size.height - bottomHeight)),
      );
    }

    final titlePainter = TextPainter(
      text: TextSpan(
        text: title,
        style: bookShelfSerifStyle(
          fontSize: compact ? 10 : 14.5,
          fontWeight: FontWeight.w600,
          height: 1.28,
          color: inkDeep,
        ),
      ),
      maxLines: compact ? 2 : 3,
      ellipsis: '…',
      textDirection: TextDirection.ltr,
    )..layout(maxWidth: size.width);

    final availableTop = topHeight + (topHeight > 0 ? 6.0 : 0.0);
    final availableBottom =
        size.height - bottomHeight - (bottomHeight > 0 ? 6.0 : 0.0);
    final middleSpace = math.max(0.0, availableBottom - availableTop);
    final titleY = availableTop +
        math.max(0.0, (middleSpace - titlePainter.height) / 2.0);
    titlePainter.paint(canvas, Offset(0, titleY));
  }

  @override
  bool shouldRepaint(covariant _LetterpressJacketTextPainter oldDelegate) =>
      oldDelegate.title != title ||
      oldDelegate.topLabel != topLabel ||
      oldDelegate.bottomLabel != bottomLabel ||
      oldDelegate.compact != compact ||
      oldDelegate.inkDeep != inkDeep ||
      oldDelegate.inkQuiet != inkQuiet ||
      oldDelegate.inkFaint != inkFaint;
}

class _BookmarkRibbonPainter extends CustomPainter {
  const _BookmarkRibbonPainter({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()..color = color;
    final path = Path()
      ..moveTo(0, 0)
      ..lineTo(size.width, 0)
      ..lineTo(size.width, size.height)
      ..lineTo(size.width * 0.5, size.height * 0.78)
      ..lineTo(0, size.height)
      ..close();
    canvas.drawPath(path, paint);
  }

  @override
  bool shouldRepaint(covariant _BookmarkRibbonPainter oldDelegate) =>
      oldDelegate.color != color;
}

/// 双人共读进度轨：同一根极细轨道上同时标出「我」和居民的书签游标。
class DualReadingProgressTrack extends StatelessWidget {
  const DualReadingProgressTrack({
    super.key,
    required this.summary,
    required this.residentName,
    this.compact = true,
  });

  final HubItemSummary summary;
  final String residentName;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final item = summary.item;
    final meFrac = estimateParticipantBookProgress(item, summary.userParticipant) ?? 0.0;
    final resFrac = estimateParticipantBookProgress(item, summary.residentParticipant) ?? 0.0;
    final trackHeight = compact ? 3.5 : 5.5;
    final pinSize = compact ? 7.0 : 10.0;

    return LayoutBuilder(
      builder: (context, constraints) {
        final w = math.max(1.0, constraints.maxWidth);
        final meLeft = (meFrac.clamp(0.0, 1.0) * w - pinSize / 2)
            .clamp(0.0, math.max(0.0, w - pinSize))
            .toDouble();
        final resLeft = (resFrac.clamp(0.0, 1.0) * w - pinSize / 2)
            .clamp(0.0, math.max(0.0, w - pinSize))
            .toDouble();
        return SizedBox(
          height: pinSize + 2,
          child: Stack(
            alignment: Alignment.centerLeft,
            children: [
              Container(
                height: trackHeight,
                decoration: BoxDecoration(
                  color: colors.celadonWash,
                  borderRadius: BorderRadius.circular(999),
                  border: compact ? null : Border.all(color: colors.hairline, width: 0.7),
                ),
              ),
              if (resFrac > 0)
                FractionallySizedBox(
                  widthFactor: resFrac.clamp(0.0, 1.0),
                  child: Container(
                    height: trackHeight,
                    decoration: BoxDecoration(
                      color: colors.statusSuccess.withValues(alpha: 0.36),
                      borderRadius: BorderRadius.circular(999),
                    ),
                  ),
                ),
              if (meFrac > 0)
                FractionallySizedBox(
                  widthFactor: meFrac.clamp(0.0, 1.0),
                  child: Container(
                    height: trackHeight,
                    decoration: BoxDecoration(
                      color: colors.accent,
                      borderRadius: BorderRadius.circular(999),
                    ),
                  ),
                ),
              if (resFrac > 0)
                Positioned(
                  left: resLeft,
                  child: Container(
                    width: pinSize,
                    height: pinSize,
                    decoration: BoxDecoration(
                      color: colors.statusSuccess,
                      shape: BoxShape.circle,
                      border: Border.all(
                        color: compact ? colors.mineralCanvas : colors.letterSurface,
                        width: 1.5,
                      ),
                    ),
                  ),
                ),
              if (meFrac > 0)
                Positioned(
                  left: meLeft,
                  child: Container(
                    width: pinSize,
                    height: pinSize,
                    decoration: BoxDecoration(
                      color: colors.accent,
                      shape: BoxShape.circle,
                      border: Border.all(
                        color: compact ? colors.mineralCanvas : colors.letterSurface,
                        width: 1.5,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }
}

/// 统一书籍卡片操作按钮（继续阅读/打开阅读 + 书籍手账）。
class _BookActionButtons extends StatelessWidget {
  const _BookActionButtons({
    required this.summary,
    required this.onPrimaryTap,
    required this.onOpenDetail,
    this.vertical = false,
  });

  final HubItemSummary summary;
  final VoidCallback onPrimaryTap;
  final VoidCallback onOpenDetail;
  final bool vertical;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final item = summary.item;
    final isDirectRead = item.bookHasContent;
    final isDoing = summary.userParticipant?.status == 'doing';
    final primaryBtn = FilledButton(
      onPressed: onPrimaryTap,
      style: FilledButton.styleFrom(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
        minimumSize: Size.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(10),
        ),
      ),
      child: Text(
        isDirectRead ? (isDoing ? '继续阅读' : '打开阅读') : '打开手账',
        style: const TextStyle(fontSize: 12.5),
      ),
    );
    final detailBtn = isDirectRead
        ? OutlinedButton.icon(
            key: Key('hub_book_detail_${item.id}'),
            onPressed: onOpenDetail,
            style: OutlinedButton.styleFrom(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              minimumSize: Size.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              side: BorderSide(color: colors.hairline),
              foregroundColor: colors.inkDeep,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(10),
              ),
            ),
            icon: const Icon(PhosphorIconsLight.notebook, size: 14),
            label: Text(
              summary.noteCount > 0 ? '书籍手账 (${summary.noteCount})' : '书籍手账',
              style: const TextStyle(fontSize: 12.5),
            ),
          )
        : null;

    if (vertical) {
      return Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          primaryBtn,
          if (detailBtn != null) ...[
            const SizedBox(height: 6),
            detailBtn,
          ],
        ],
      );
    }
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        primaryBtn,
        if (detailBtn != null) detailBtn,
      ],
    );
  }
}

/// 解析书籍的书脊配色与装帧模式，供书脊墙与案头焦点区复用。
class _SpinePalette {
  const _SpinePalette({
    required this.pattern,
    required this.primary,
    required this.secondary,
    required this.tertiary,
    required this.splitRatio,
    required this.isGradient,
    required this.isBottomObi,
    required this.isTopBand,
    required this.hasTwoTone,
    required this.topBg,
    required this.bottomBg,
  });

  final String pattern;
  final Color primary;
  final Color? secondary;
  final Color? tertiary;
  final double splitRatio;
  final bool isGradient;
  final bool isBottomObi;
  final bool isTopBand;
  final bool hasTwoTone;
  final Color topBg;
  final Color bottomBg;

  static Color inkFor(Color bg) =>
      bg.computeLuminance() > 0.44 ? const Color(0xFF21201D) : const Color(0xFFF3F1EA);

  static Color ruleFor(Color bg) => bg.computeLuminance() > 0.44
      ? Colors.black.withValues(alpha: 0.16)
      : Colors.white.withValues(alpha: 0.18);

  factory _SpinePalette.fromItem(HubItemRecord item, {required bool isDark}) {
    final style = item.bookSpineStyle;
    final pattern = style?.pattern ?? (_stableBookHash(item.id).isEven ? 'framed' : 'linen');
    final rawPrimary =
        _parseHexColor(style?.primaryColor) ?? _bookClothTone(item, isDark: isDark);
    final primary = _adaptSpineToneForTheme(rawPrimary, isDark: isDark);
    final rawSecondary = _parseHexColor(style?.secondaryColor);
    final secondary = rawSecondary != null
        ? _adaptSpineToneForTheme(rawSecondary, isDark: isDark)
        : null;
    final rawTertiary = _parseHexColor(style?.tertiaryColor);
    final tertiary = rawTertiary != null
        ? _adaptSpineToneForTheme(rawTertiary, isDark: isDark)
        : null;
    final splitRatio = (style?.splitRatio ?? 0.72).clamp(0.20, 0.76);

    final isGradient = pattern == 'gradient' && secondary != null;
    final isBottomObi = pattern == 'obi' && secondary != null;
    final isTopBand = pattern == 'split_h' && secondary != null && splitRatio <= 0.35;
    final hasTwoTone = secondary != null &&
        (pattern == 'split_h' || pattern == 'obi' || pattern == 'tri_band');
    final topBg = (pattern == 'tri_band' && secondary != null) ? secondary : primary;
    final bottomBg = isGradient
        ? (tertiary ?? secondary)
        : (isTopBand && tertiary != null)
            ? tertiary
            : (hasTwoTone ? secondary : primary);

    return _SpinePalette(
      pattern: pattern,
      primary: primary,
      secondary: secondary,
      tertiary: tertiary,
      splitRatio: splitRatio,
      isGradient: isGradient,
      isBottomObi: isBottomObi,
      isTopBand: isTopBand,
      hasTwoTone: hasTwoTone,
      topBg: topBg,
      bottomBg: bottomBg,
    );
  }

  Widget buildBackgroundBands() {
    final sec = secondary;
    final ter = tertiary;
    if (isGradient && sec != null) {
      return DecoratedBox(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [primary, sec, ter ?? sec],
            stops: const [0.0, 0.5, 1.0],
          ),
        ),
        child: const SizedBox.expand(),
      );
    }
    if (pattern == 'split_h' && sec != null) {
      final topFlex = (splitRatio * 100).round().clamp(20, 70);
      final botFlex = 100 - topFlex;
      final Widget lowerFill = ter != null
          ? DecoratedBox(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: [sec, ter],
                ),
              ),
              child: const SizedBox.expand(),
            )
          : ColoredBox(color: sec, child: const SizedBox.expand());
      return Column(
        children: [
          Expanded(flex: topFlex, child: ColoredBox(color: primary, child: const SizedBox.expand())),
          Container(
            height: 0.8,
            color: Colors.black.withValues(alpha: 0.14),
          ),
          Expanded(flex: botFlex, child: lowerFill),
        ],
      );
    }
    if (isBottomObi && sec != null) {
      final topFlex = (splitRatio * 100).round().clamp(64, 76);
      final obiFlex = 100 - topFlex;
      final Widget upperFill = ter != null
          ? DecoratedBox(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: [primary, ter],
                ),
              ),
              child: const SizedBox.expand(),
            )
          : ColoredBox(color: primary, child: const SizedBox.expand());
      return Column(
        children: [
          Expanded(flex: topFlex, child: upperFill),
          Container(
            height: 1.0,
            decoration: BoxDecoration(
              color: Colors.black.withValues(alpha: 0.20),
            ),
          ),
          Expanded(flex: obiFlex, child: ColoredBox(color: sec, child: const SizedBox.expand())),
        ],
      );
    }
    if (pattern == 'tri_band' && sec != null) {
      return Column(
        children: [
          Expanded(flex: 19, child: ColoredBox(color: sec, child: const SizedBox.expand())),
          Container(height: 0.8, color: ruleFor(primary)),
          Expanded(flex: 62, child: ColoredBox(color: primary, child: const SizedBox.expand())),
          Container(height: 0.8, color: ruleFor(primary)),
          Expanded(flex: 19, child: ColoredBox(color: sec, child: const SizedBox.expand())),
        ],
      );
    }
    return ColoredBox(color: primary, child: const SizedBox.expand());
  }
}

/// 顶部「案头在读」焦点区（手机端书脊模式点选书脊时亦可直接切为「书脊抽览」展台）。
class BookDeskHeroSection extends StatelessWidget {
  const BookDeskHeroSection({
    super.key,
    required this.readingBooks,
    required this.activeBook,
    required this.residentName,
    required this.coverUrl,
    required this.authToken,
    required this.onSelectHero,
    required this.onPrimaryTap,
    required this.onOpenDetail,
    this.headerLabel = '案头在读',
    this.isPreviewOverride = false,
    this.onResetPreview,
  });

  final List<HubItemSummary> readingBooks;
  final HubItemSummary activeBook;
  final String residentName;
  final String? coverUrl;
  final String? authToken;
  final ValueChanged<String> onSelectHero;
  final ValueChanged<HubItemSummary> onPrimaryTap;
  final ValueChanged<HubItemSummary> onOpenDetail;
  final String headerLabel;
  final bool isPreviewOverride;
  final VoidCallback? onResetPreview;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final item = activeBook.item;
    final bookProgressFrac = estimateBookProgressFraction(activeBook);
    final ambientTone = _SpinePalette.fromItem(item, isDark: colors.isDark).primary;
    final paceText = _coReadingPaceText(activeBook, residentName);
    final me = activeBook.userParticipant;
    final res = activeBook.residentParticipant;
    final meLabel = me == null
        ? '未标'
        : '${hubStatusLabel(me.status, kind: 'book')}${me.progressLabel != null ? ' · ${me.progressLabel}' : ''}';
    final resLabel = res == null
        ? '未标'
        : '${hubStatusLabel(res.status, kind: 'book')}${res.progressLabel != null ? ' · ${res.progressLabel}' : ''}';
    final visibleTabs = readingBooks.take(4).toList(growable: false);
    final creatorLine = [
      if (item.creator != null && item.creator!.isNotEmpty) item.creator!,
      if (item.tags.isNotEmpty) item.tags.take(3).join(' / '),
    ].join(' · ');

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SizedBox(
          height: 24,
          child: Row(
            children: [
              Container(
                width: 6,
                height: 6,
                decoration: BoxDecoration(
                  color: isPreviewOverride ? colors.accent : colors.statusSuccess,
                  shape: BoxShape.circle,
                ),
              ),
              const SizedBox(width: 7),
              Text(
                headerLabel,
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w500,
                  color: colors.inkQuiet,
                  letterSpacing: 0.4,
                ),
              ),
              const SizedBox(width: 12),
              if (isPreviewOverride && onResetPreview != null)
                Expanded(
                  child: Align(
                    alignment: Alignment.centerRight,
                    child: _DeskBookTab(
                      title: '回到在读',
                      selected: false,
                      onTap: onResetPreview!,
                    ),
                  ),
                )
              else if (visibleTabs.length > 1)
                Expanded(
                  child: Align(
                    alignment: Alignment.centerRight,
                    child: SingleChildScrollView(
                      scrollDirection: Axis.horizontal,
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          for (var i = 0; i < visibleTabs.length; i++) ...[
                            if (i > 0) const SizedBox(width: 4),
                            _DeskBookTab(
                              title: visibleTabs[i].item.title,
                              selected: visibleTabs[i].item.id == item.id,
                              onTap: () => onSelectHero(visibleTabs[i].item.id),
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
        const SizedBox(height: 8),
        Material(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(18),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            key: Key('hub_item_card_${item.id}'),
            borderRadius: BorderRadius.circular(18),
            onTap: () => onPrimaryTap(activeBook),
            child: Container(
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(18),
                border: Border.all(color: colors.hairline),
              ),
              child: Stack(
                children: [
                  Positioned.fill(
                    child: IgnorePointer(
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          gradient: RadialGradient(
                            center: const Alignment(-0.82, -0.25),
                            radius: 1.05,
                            colors: [
                              ambientTone.withValues(alpha: colors.isDark ? 0.16 : 0.09),
                              Colors.transparent,
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                  LayoutBuilder(
                    builder: (context, constraints) {
                      final narrow = constraints.maxWidth < 520;
                      final coverWidget = PhysicalBookCover(
                        summary: activeBook,
                        coverUrl: coverUrl,
                        authToken: authToken,
                        width: narrow ? 86 : 114,
                        height: narrow ? 124 : 164,
                        compact: narrow,
                      );

                      final details = Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          SizedBox(
                            height: 20,
                            child: SingleChildScrollView(
                              scrollDirection: Axis.horizontal,
                              child: Row(
                                children: [
                                  _FormatBadge(
                                    label: item.bookHasContent
                                        ? (item.bookFormat ?? 'TXT').toUpperCase()
                                        : '手账',
                                    warm: item.bookHasContent,
                                  ),
                                  if (item.year != null) ...[
                                    const SizedBox(width: 6),
                                    Text(
                                      '${item.year}',
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        color: colors.inkFaint,
                                        fontFeatures: PsyberTheme.tabularFigures,
                                      ),
                                    ),
                                  ],
                                  if (item.bookHasContent && (item.chapterCount ?? 0) > 0) ...[
                                    const SizedBox(width: 6),
                                    Text(
                                      '${item.chapterCount} 章',
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        color: colors.inkFaint,
                                        fontFeatures: PsyberTheme.tabularFigures,
                                      ),
                                    ),
                                  ],
                                  if (activeBook.noteCount > 0) ...[
                                    const SizedBox(width: 6),
                                    Text(
                                      '批注 ${activeBook.noteCount}',
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        color: colors.inkFaint,
                                        fontFeatures: PsyberTheme.tabularFigures,
                                      ),
                                    ),
                                  ],
                                  if (activeBook.hasUnreadUpdate) ...[
                                    const SizedBox(width: 6),
                                    _UnreadBadge(
                                      itemId: item.id,
                                      reason: activeBook.unreadReason,
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                          const SizedBox(height: 5),
                          Text(
                            item.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: bookShelfSerifStyle(
                              fontSize: narrow ? 18 : 21,
                              fontWeight: FontWeight.w600,
                              height: 1.25,
                              color: colors.inkDeep,
                            ),
                          ),
                          const SizedBox(height: 3),
                          Text(
                            creatorLine.isNotEmpty ? creatorLine : '书房藏本',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                          ),
                          const SizedBox(height: 10),
                          // 定高单行共读图例 + 进度轨（切书不抖动）
                          SizedBox(
                            height: 18,
                            child: Row(
                              children: [
                                Container(
                                  width: 6,
                                  height: 6,
                                  decoration: BoxDecoration(
                                    color: colors.accent,
                                    shape: BoxShape.circle,
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Flexible(
                                  child: Text(
                                    '我 · $meLabel',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.inkQuiet,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 10),
                                Container(
                                  width: 6,
                                  height: 6,
                                  decoration: BoxDecoration(
                                    color: colors.statusSuccess,
                                    shape: BoxShape.circle,
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Flexible(
                                  child: Text(
                                    '$residentName · $resLabel',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.inkQuiet,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                    ),
                                  ),
                                ),
                                if (!narrow && paceText.isNotEmpty) ...[
                                  const SizedBox(width: 8),
                                  Text(
                                    paceText,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.inkFaint,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                    ),
                                  ),
                                ],
                              ],
                            ),
                          ),
                          const SizedBox(height: 6),
                          DualReadingProgressTrack(
                            key: bookProgressFrac != null
                                ? Key('hub_book_progress_${item.id}')
                                : null,
                            summary: activeBook,
                            residentName: residentName,
                            compact: false,
                          ),
                          const SizedBox(height: 10),
                          _BookActionButtons(
                            summary: activeBook,
                            onPrimaryTap: () => onPrimaryTap(activeBook),
                            onOpenDetail: () => onOpenDetail(activeBook),
                          ),
                        ],
                      );

                      return Padding(
                        padding: EdgeInsets.all(narrow ? 14 : 20),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.center,
                          children: [
                            coverWidget,
                            SizedBox(width: narrow ? 14 : 22),
                            Expanded(child: details),
                          ],
                        ),
                      );
                    },
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _DeskBookTab extends StatelessWidget {
  const _DeskBookTab({
    required this.title,
    required this.selected,
    required this.onTap,
  });

  final String title;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Material(
      color: selected ? colors.userBubble : Colors.transparent,
      borderRadius: BorderRadius.circular(8),
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 112),
            child: Text(
              title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12,
                fontWeight: selected ? FontWeight.w500 : FontWeight.w400,
                color: selected ? colors.inkDeep : colors.inkFaint,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _FormatBadge extends StatelessWidget {
  const _FormatBadge({required this.label, required this.warm});

  final String label;
  final bool warm;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5.5, vertical: 1.5),
      decoration: BoxDecoration(
        color: warm ? colors.slipPaper : colors.celadonWash,
        borderRadius: BorderRadius.circular(5),
        border: warm ? Border.all(color: colors.hairlineWarm) : null,
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 10, color: colors.inkQuiet),
      ),
    );
  }
}

class _UnreadBadge extends StatelessWidget {
  const _UnreadBadge({required this.itemId, required this.reason});

  final String itemId;
  final String? reason;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      key: Key('hub_unread_$itemId'),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
      decoration: BoxDecoration(
        color: colors.thresholdAmberSoft,
        borderRadius: BorderRadius.circular(999),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 5.5,
            height: 5.5,
            decoration: BoxDecoration(
              color: colors.thresholdAmber,
              shape: BoxShape.circle,
            ),
          ),
          const SizedBox(width: 4),
          Text(
            _unreadBadgeLabel(reason),
            style: TextStyle(
              fontSize: 10,
              fontWeight: FontWeight.w600,
              color: colors.thresholdAmber,
            ),
          ),
        ],
      ),
    );
  }
}

class _ShelfLedge extends StatelessWidget {
  const _ShelfLedge();

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      height: 8,
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: colors.hairline)),
        borderRadius: const BorderRadius.vertical(bottom: Radius.circular(8)),
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [
            colors.isDark
                ? Colors.white.withValues(alpha: 0.05)
                : Colors.black.withValues(alpha: 0.045),
            Colors.transparent,
          ],
        ),
      ),
    );
  }
}

/// 视图 1：封面书架网格（按行托出极克制层板线 + 桌面端 Hover 抽书与轻玻璃快览条）。
class BookCoverShelfGrid extends StatelessWidget {
  const BookCoverShelfGrid({
    super.key,
    required this.items,
    required this.residentName,
    required this.resolveCoverUrl,
    required this.authToken,
    required this.onPrimaryTap,
    required this.onOpenDetail,
    required this.onContextMenu,
  });

  final List<HubItemSummary> items;
  final String residentName;
  final String? Function(HubItemRecord item) resolveCoverUrl;
  final String? authToken;
  final ValueChanged<HubItemSummary> onPrimaryTap;
  final ValueChanged<HubItemSummary> onOpenDetail;
  final void Function(BuildContext ctx, Offset globalPos, HubItemSummary summary) onContextMenu;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final maxW = constraints.maxWidth;
        final cols = maxW >= 820
            ? 6
            : maxW >= 660
                ? 5
                : maxW >= 500
                    ? 4
                    : maxW >= 340
                        ? 3
                        : 2;
        final gap = maxW < 500 ? 12.0 : 16.0;
        final rows = <List<HubItemSummary>>[];
        for (var i = 0; i < items.length; i += cols) {
          rows.add(items.sublist(i, math.min(i + cols, items.length)));
        }

        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (var r = 0; r < rows.length; r++) ...[
              Padding(
                padding: const EdgeInsets.fromLTRB(4, 4, 4, 12),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    for (var c = 0; c < cols; c++) ...[
                      if (c > 0) SizedBox(width: gap),
                      Expanded(
                        child: c < rows[r].length
                            ? _BookCoverGridTile(
                                summary: rows[r][c],
                                residentName: residentName,
                                coverUrl: resolveCoverUrl(rows[r][c].item),
                                authToken: authToken,
                                onPrimaryTap: () => onPrimaryTap(rows[r][c]),
                                onOpenDetail: () => onOpenDetail(rows[r][c]),
                                onContextMenu: (ctx, pos) => onContextMenu(ctx, pos, rows[r][c]),
                              )
                            : const SizedBox.shrink(),
                      ),
                    ],
                  ],
                ),
              ),
              const _ShelfLedge(),
              if (r < rows.length - 1) const SizedBox(height: 18),
            ],
          ],
        );
      },
    );
  }
}

class _BookCoverGridTile extends StatefulWidget {
  const _BookCoverGridTile({
    required this.summary,
    required this.residentName,
    required this.coverUrl,
    required this.authToken,
    required this.onPrimaryTap,
    required this.onOpenDetail,
    required this.onContextMenu,
  });

  final HubItemSummary summary;
  final String residentName;
  final String? coverUrl;
  final String? authToken;
  final VoidCallback onPrimaryTap;
  final VoidCallback onOpenDetail;
  final void Function(BuildContext ctx, Offset globalPos) onContextMenu;

  @override
  State<_BookCoverGridTile> createState() => _BookCoverGridTileState();
}

class _BookCoverGridTileState extends State<_BookCoverGridTile> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final item = widget.summary.item;
    final isDirectRead = item.bookHasContent;
    final bookProgressFrac = estimateBookProgressFraction(widget.summary);

    return MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onTap: widget.onPrimaryTap,
        onLongPress: isDirectRead ? widget.onOpenDetail : null,
        onSecondaryTapDown: isDirectRead
            ? (details) => widget.onContextMenu(context, details.globalPosition)
            : null,
        child: Column(
          key: Key('hub_item_card_${item.id}'),
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            AspectRatio(
              aspectRatio: 1 / 1.42,
              child: Stack(
                clipBehavior: Clip.none,
                children: [
                  Positioned.fill(
                    child: AnimatedSlide(
                      duration: const Duration(milliseconds: 200),
                      curve: Curves.easeOutCubic,
                      offset: _hovered ? const Offset(0, -0.03) : Offset.zero,
                      child: PhysicalBookCover(
                        summary: widget.summary,
                        coverUrl: widget.coverUrl,
                        authToken: widget.authToken,
                        elevated: _hovered,
                      ),
                    ),
                  ),
                  // 桌面端 Hover 轻玻璃快览条（仅小面积悬浮器皿）
                  if (_hovered)
                    Positioned(
                      left: 6,
                      right: 6,
                      bottom: 8,
                      child: PsyberGlassSurface(
                        borderRadius: BorderRadius.circular(10),
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 5),
                        blurSigma: 16,
                        child: Row(
                          children: [
                            Expanded(
                              child: InkWell(
                                borderRadius: BorderRadius.circular(6),
                                onTap: widget.onPrimaryTap,
                                child: Container(
                                  padding: const EdgeInsets.symmetric(vertical: 4),
                                  decoration: BoxDecoration(
                                    color: colors.accent,
                                    borderRadius: BorderRadius.circular(6),
                                  ),
                                  alignment: Alignment.center,
                                  child: Text(
                                    isDirectRead
                                        ? (widget.summary.userParticipant?.status == 'doing'
                                            ? '继续阅读'
                                            : '开始阅读')
                                        : '打开手账',
                                    style: TextStyle(
                                      fontSize: 10.5,
                                      fontWeight: FontWeight.w600,
                                      color: colors.onAccent,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                            if (isDirectRead) ...[
                              const SizedBox(width: 5),
                              InkWell(
                                borderRadius: BorderRadius.circular(6),
                                onTap: widget.onOpenDetail,
                                child: Container(
                                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
                                  decoration: BoxDecoration(
                                    borderRadius: BorderRadius.circular(6),
                                    border: Border.all(color: colors.hairline),
                                  ),
                                  child: Text(
                                    '手账',
                                    style: TextStyle(
                                      fontSize: 10.5,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                ),
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: Text(
                    item.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
                if (isDirectRead)
                  IconButton(
                    key: Key('hub_book_detail_${item.id}'),
                    tooltip: '书籍手账与批注',
                    onPressed: widget.onOpenDetail,
                    icon: Icon(
                      PhosphorIconsLight.notebook,
                      size: 14,
                      color: colors.inkQuiet,
                    ),
                    constraints: const BoxConstraints.tightFor(width: 22, height: 22),
                    padding: EdgeInsets.zero,
                  ),
              ],
            ),
            if (item.creator != null && item.creator!.isNotEmpty) ...[
              const SizedBox(height: 1),
              Text(
                item.creator!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11, color: colors.inkFaint),
              ),
            ],
            const SizedBox(height: 5),
            Wrap(
              spacing: 5,
              runSpacing: 3,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                _FormatBadge(
                  label: isDirectRead ? (item.bookFormat ?? 'TXT').toUpperCase() : '手账',
                  warm: isDirectRead,
                ),
                if (isDirectRead && (item.chapterCount ?? 0) > 0)
                  Text(
                    '${item.chapterCount} 章',
                    style: TextStyle(
                      fontSize: 10.5,
                      color: colors.inkFaint,
                      fontFeatures: PsyberTheme.tabularFigures,
                    ),
                  ),
                if (widget.summary.hasUnreadUpdate)
                  _UnreadBadge(
                    itemId: item.id,
                    reason: widget.summary.unreadReason,
                  ),
              ],
            ),
            const SizedBox(height: 6),
            DualReadingProgressTrack(
              key: bookProgressFrac != null ? Key('hub_book_progress_${item.id}') : null,
              summary: widget.summary,
              residentName: widget.residentName,
              compact: true,
            ),
            const SizedBox(height: 3),
            Row(
              children: [
                Expanded(
                  child: Text(
                    '我 ${_shortActorProgress(item, widget.summary.userParticipant)} · ${widget.residentName} ${_shortActorProgress(item, widget.summary.residentParticipant)}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 10.5,
                      color: colors.inkQuiet,
                      fontFeatures: PsyberTheme.tabularFigures,
                    ),
                  ),
                ),
                if (widget.summary.noteCount > 0) ...[
                  const SizedBox(width: 4),
                  Text(
                    '批注 ${widget.summary.noteCount}',
                    style: TextStyle(
                      fontSize: 10.5,
                      color: colors.inkFaint,
                      fontFeatures: PsyberTheme.tabularFigures,
                    ),
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }
}

double _spineWidthFor(HubItemRecord item, {required bool narrow}) {
  final totalChars = item.bookTotalChars;
  final effectiveChars = (totalChars != null && totalChars > 0)
      ? totalChars.toDouble()
      : ((item.chapterCount ?? 15) * 6000).toDouble();
  final clamped = effectiveChars.clamp(15000.0, 900000.0);
  final t = (math.log(clamped) - math.log(15000.0)) /
      (math.log(900000.0) - math.log(15000.0));
  if (narrow) {
    return 24.0 + t * 15.0; // 24..39 px
  }
  return 27.0 + t * 18.0; // 27..45 px
}

/// 手机端无顶卡时的轻量书脊抽览弹窗。
Future<void> showBookSpinePreviewSheet({
  required BuildContext context,
  required HubItemSummary summary,
  required String residentName,
  required String? coverUrl,
  required String? authToken,
  required VoidCallback onPrimaryTap,
  required VoidCallback onOpenDetail,
}) {
  return showModalBottomSheet<void>(
    context: context,
    backgroundColor: Colors.transparent,
    isScrollControlled: true,
    builder: (sheetCtx) {
      final colors = sheetCtx.colors;
      final item = summary.item;
      final isDirectRead = item.bookHasContent;
      final paceText = _coReadingPaceText(summary, residentName);
      final progressMeta = [
        if (isDirectRead && (item.chapterCount ?? 0) > 0) '${item.chapterCount} 章',
        if (paceText.isNotEmpty) paceText,
      ].join(' · ');

      return SafeArea(
        top: false,
        child: Container(
          margin: const EdgeInsets.fromLTRB(12, 0, 12, 12),
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
          decoration: BoxDecoration(
            color: colors.letterSurface,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: colors.hairline),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Center(
                child: Container(
                  width: 34,
                  height: 4,
                  margin: const EdgeInsets.only(bottom: 12),
                  decoration: BoxDecoration(
                    color: colors.hairline,
                    borderRadius: BorderRadius.circular(999),
                  ),
                ),
              ),
              Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  PhysicalBookCover(
                    summary: summary,
                    coverUrl: coverUrl,
                    authToken: authToken,
                    width: 58,
                    height: 84,
                    compact: true,
                  ),
                  const SizedBox(width: 14),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            Text(
                              item.title,
                              style: bookShelfSerifStyle(
                                fontSize: 16.5,
                                fontWeight: FontWeight.w600,
                                color: colors.inkDeep,
                              ),
                            ),
                            _FormatBadge(
                              label: isDirectRead
                                  ? (item.bookFormat ?? 'TXT').toUpperCase()
                                  : '手账',
                              warm: isDirectRead,
                            ),
                            if (summary.hasUnreadUpdate)
                              _UnreadBadge(
                                itemId: item.id,
                                reason: summary.unreadReason,
                              ),
                          ],
                        ),
                        if (item.creator != null && item.creator!.isNotEmpty) ...[
                          const SizedBox(height: 3),
                          Text(
                            item.creator!,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                          ),
                        ],
                        if (progressMeta.isNotEmpty) ...[
                          const SizedBox(height: 2),
                          Text(
                            progressMeta,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 11.5,
                              color: colors.inkFaint,
                              fontFeatures: PsyberTheme.tabularFigures,
                            ),
                          ),
                        ],
                        const SizedBox(height: 8),
                        DualReadingProgressTrack(
                          summary: summary,
                          residentName: residentName,
                          compact: true,
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 14),
              _BookActionButtons(
                summary: summary,
                onPrimaryTap: () {
                  Navigator.of(sheetCtx).pop();
                  onPrimaryTap();
                },
                onOpenDetail: () {
                  Navigator.of(sheetCtx).pop();
                  onOpenDetail();
                },
              ),
            ],
          ),
        ),
      );
    },
  );
}

/// 视图 2：多排实体竖排书脊架（按篇幅映射书厚 + 封面折痕色带 + 分层托板）。
class BookSpineShelfView extends StatefulWidget {
  const BookSpineShelfView({
    super.key,
    required this.items,
    required this.residentName,
    required this.resolveCoverUrl,
    required this.authToken,
    required this.onPrimaryTap,
    required this.onOpenDetail,
    this.inlinePreview = true,
    this.selectedBookId,
    this.onSelectBook,
  });

  final List<HubItemSummary> items;
  final String residentName;
  final String? Function(HubItemRecord item) resolveCoverUrl;
  final String? authToken;
  final ValueChanged<HubItemSummary> onPrimaryTap;
  final ValueChanged<HubItemSummary> onOpenDetail;
  final bool inlinePreview;
  final String? selectedBookId;
  final ValueChanged<HubItemSummary>? onSelectBook;

  @override
  State<BookSpineShelfView> createState() => _BookSpineShelfViewState();
}

class _BookSpineShelfViewState extends State<BookSpineShelfView> {
  String? _selectedId;

  Widget _buildPreviewCard(
    BuildContext context,
    HubItemSummary selected, {
    required bool narrow,
  }) {
    final colors = context.colors;
    final selItem = selected.item;
    final selIsDirectRead = selItem.bookHasContent;
    final selProgressFrac = estimateBookProgressFraction(selected);
    final paceText = _coReadingPaceText(selected, widget.residentName);
    final progressMeta = [
      if (selIsDirectRead && (selItem.chapterCount ?? 0) > 0)
        '${selItem.chapterCount} 章',
      if (paceText.isNotEmpty) paceText,
    ].join(' · ');

    return PsyberGlassSurface(
      borderRadius: BorderRadius.circular(14),
      padding: const EdgeInsets.all(13),
      blurSigma: 16,
      child: Column(
        key: Key('hub_item_card_${selItem.id}'),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              PhysicalBookCover(
                summary: selected,
                coverUrl: widget.resolveCoverUrl(selItem),
                authToken: widget.authToken,
                width: narrow ? 46 : 52,
                height: narrow ? 66 : 74,
                compact: true,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        Text(
                          selItem.title,
                          style: bookShelfSerifStyle(
                            fontSize: narrow ? 15 : 16,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        _FormatBadge(
                          label: selIsDirectRead
                              ? (selItem.bookFormat ?? 'TXT').toUpperCase()
                              : '手账',
                          warm: selIsDirectRead,
                        ),
                        if (selected.hasUnreadUpdate)
                          _UnreadBadge(
                            itemId: selItem.id,
                            reason: selected.unreadReason,
                          ),
                      ],
                    ),
                    if (selItem.creator != null && selItem.creator!.isNotEmpty) ...[
                      const SizedBox(height: 3),
                      Text(
                        selItem.creator!,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ],
                    if (progressMeta.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        progressMeta,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.inkFaint,
                          fontFeatures: PsyberTheme.tabularFigures,
                        ),
                      ),
                    ],
                    const SizedBox(height: 8),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 320),
                      child: DualReadingProgressTrack(
                        key: selProgressFrac != null
                            ? Key('hub_book_progress_${selItem.id}')
                            : null,
                        summary: selected,
                        residentName: widget.residentName,
                        compact: true,
                      ),
                    ),
                  ],
                ),
              ),
              if (!narrow) ...[
                const SizedBox(width: 10),
                _BookActionButtons(
                  summary: selected,
                  onPrimaryTap: () => widget.onPrimaryTap(selected),
                  onOpenDetail: () => widget.onOpenDetail(selected),
                  vertical: true,
                ),
              ],
            ],
          ),
          if (narrow) ...[
            const SizedBox(height: 10),
            _BookActionButtons(
              summary: selected,
              onPrimaryTap: () => widget.onPrimaryTap(selected),
              onOpenDetail: () => widget.onOpenDetail(selected),
            ),
          ],
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    if (widget.items.isEmpty) return const SizedBox.shrink();
    final controlledId = widget.selectedBookId;
    final effectiveSelectedId = widget.inlinePreview
        ? (controlledId ?? _selectedId)
        : controlledId;
    final selected = widget.inlinePreview
        ? widget.items.firstWhere(
            (b) => b.item.id == effectiveSelectedId,
            orElse: () => widget.items.first,
          )
        : null;
    final selId = selected?.item.id ?? effectiveSelectedId;

    return Container(
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: colors.hairline),
      ),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final availableW = math.max(180.0, constraints.maxWidth);
          final narrow = availableW < 480;
          final gap = narrow ? 5.5 : 7.0;
          final rowHeight = narrow ? 182.0 : 212.0;

          // 按实际可用宽度将书脊自然排成多排真实书架，同时记录每排剩余空间供末本微斜倚靠
          final rows = <({List<HubItemSummary> items, double usedWidth})>[];
          var currentRow = <HubItemSummary>[];
          double currentW = 0;
          for (final b in widget.items) {
            final w = _spineWidthFor(b.item, narrow: narrow);
            final needed = currentRow.isEmpty ? w : currentW + gap + w;
            if (currentRow.isNotEmpty && needed > availableW) {
              rows.add((items: currentRow, usedWidth: currentW));
              currentRow = <HubItemSummary>[b];
              currentW = w;
            } else {
              currentRow.add(b);
              currentW = needed;
            }
          }
          if (currentRow.isNotEmpty) {
            rows.add((items: currentRow, usedWidth: currentW));
          }

          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var r = 0; r < rows.length; r++) ...[
                SizedBox(
                  height: rowHeight,
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      for (var i = 0; i < rows[r].items.length; i++) ...[
                        if (i > 0) SizedBox(width: gap),
                        _BookSpineBar(
                          summary: rows[r].items[i],
                          narrow: narrow,
                          selected: selId != null && rows[r].items[i].item.id == selId,
                          tapOpensWhenSelected: widget.inlinePreview,
                          leanLeft: i == rows[r].items.length - 1 &&
                              rows[r].items.length >= 2 &&
                              (availableW - rows[r].usedWidth) >= 38 &&
                              rows[r].items[i].item.id != selId,
                          onSelect: () {
                            final book = rows[r].items[i];
                            if (widget.onSelectBook != null) {
                              widget.onSelectBook!(book);
                            } else {
                              setState(() => _selectedId = book.item.id);
                            }
                          },
                          onOpen: () => widget.onPrimaryTap(rows[r].items[i]),
                        ),
                      ],
                    ],
                  ),
                ),
                const _ShelfLedge(),
                if (widget.inlinePreview &&
                    selected != null &&
                    rows[r].items.any((b) => b.item.id == selId)) ...[
                  const SizedBox(height: 12),
                  _buildPreviewCard(context, selected, narrow: narrow),
                ],
                if (r < rows.length - 1) const SizedBox(height: 18),
              ],
            ],
          );
        },
      ),
    );
  }
}

class _BookSpineBar extends StatelessWidget {
  const _BookSpineBar({
    required this.summary,
    required this.narrow,
    required this.selected,
    required this.tapOpensWhenSelected,
    required this.leanLeft,
    required this.onSelect,
    required this.onOpen,
  });

  final HubItemSummary summary;
  final bool narrow;
  final bool selected;
  final bool tapOpensWhenSelected;
  final bool leanLeft;
  final VoidCallback onSelect;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final item = summary.item;
    final width = _spineWidthFor(item, narrow: narrow);
    final yearMod = (item.year ?? item.title.length) % 4;
    final baseHeight = narrow ? 154.0 : 178.0;
    final height = baseHeight + yearMod * (narrow ? 6.0 : 7.0);

    final palette = _SpinePalette.fromItem(item, isDark: colors.isDark);
    final pattern = palette.pattern;
    final primary = palette.primary;
    final secondary = palette.secondary;
    final tertiary = palette.tertiary;
    final splitRatio = palette.splitRatio;
    final isGradient = palette.isGradient;
    final isBottomObi = palette.isBottomObi;
    final isTopBand = palette.isTopBand;

    final topRuleColor = _SpinePalette.ruleFor(palette.topBg);
    final bottomRuleColor = _SpinePalette.ruleFor(palette.bottomBg);

    // 无事不显：仅在读中的书才在书脊顶端夹出一小截丝带书签；仅真有未读更新时才亮顶上琥珀点
    final meDoing = summary.userParticipant?.status == 'doing';
    final resDoing = summary.residentParticipant?.status == 'doing';
    final hasReadingRibbon = meDoing || resDoing;

    final allRunes = item.title.runes.map(String.fromCharCode).toList(growable: false);
    final maxChars = narrow ? 13 : 14;
    final chars = allRunes.length > maxChars
        ? <String>[...allRunes.take(maxChars - 1), '…']
        : allRunes;

    // 按书名长度自适应字号与行高，配合 FittedBox 保证长书名完整显示不裁半字
    final double titleFontSize;
    final double titleLineHeight;
    if (chars.length <= 6) {
      titleFontSize = narrow ? 11.2 : 12.2;
      titleLineHeight = 1.15;
    } else if (chars.length <= 9) {
      titleFontSize = narrow ? 10.0 : 10.8;
      titleLineHeight = 1.08;
    } else {
      titleFontSize = narrow ? 8.8 : 9.6;
      titleLineHeight = 1.03;
    }

    // 拼色/腰封模式下把书名稳稳落在整块干净纯色区里，绝不跨分界线切字
    final EdgeInsets titlePadding = isBottomObi
        ? EdgeInsets.only(bottom: height * (1 - splitRatio) * 0.88)
        : isTopBand
            ? EdgeInsets.only(top: height * splitRatio * 0.86)
            : EdgeInsets.zero;

    Color charColorAt(int index) {
      final frac = chars.length <= 1 ? 0.5 : index / (chars.length - 1);
      if (isBottomObi) {
        if (tertiary != null) {
          return _SpinePalette.inkFor(Color.lerp(primary, tertiary, 0.15 + frac * 0.70)!);
        }
        return _SpinePalette.inkFor(primary);
      }
      if (isTopBand && secondary != null) {
        if (tertiary != null) {
          return _SpinePalette.inkFor(Color.lerp(secondary, tertiary, 0.15 + frac * 0.70)!);
        }
        return _SpinePalette.inkFor(secondary);
      }
      if (isGradient && secondary != null) {
        final bot = tertiary ?? secondary;
        final pos = 0.18 + frac * 0.64;
        final sampled = pos <= 0.5
            ? Color.lerp(primary, secondary, pos * 2)!
            : Color.lerp(secondary, bot, (pos - 0.5) * 2)!;
        return _SpinePalette.inkFor(sampled);
      }
      if (pattern == 'split_h' && secondary != null) {
        final pos = chars.length <= 1
            ? 0.42
            : 0.16 + frac * 0.68;
        return _SpinePalette.inkFor(pos < splitRatio ? primary : secondary);
      }
      return _SpinePalette.inkFor(primary);
    }

    final spineBody = AnimatedContainer(
      duration: const Duration(milliseconds: 240),
      curve: Curves.easeOutCubic,
      width: width,
      height: height,
      decoration: BoxDecoration(
        borderRadius: const BorderRadius.vertical(
          top: Radius.circular(4),
          bottom: Radius.circular(2),
        ),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: colors.isDark ? 0.42 : 0.16),
            blurRadius: selected ? 14 : 6,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: const BorderRadius.vertical(
          top: Radius.circular(4),
          bottom: Radius.circular(2),
        ),
        child: Stack(
          fit: StackFit.expand,
          children: [
            // 1. 书脊底色、柔和纵向渐变与装帧色带
            palette.buildBackgroundBands(),
            // 2. 极轻宣纸/布面肌理
            PaperGrainOverlay(isDark: primary.computeLuminance() < 0.42),
            // 3. 精装双线框工艺内框
            if (pattern == 'framed')
              Positioned.fill(
                child: Padding(
                  padding: const EdgeInsets.all(3.0),
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      border: Border.all(color: topRuleColor, width: 0.75),
                      borderRadius: BorderRadius.circular(1.5),
                    ),
                  ),
                ),
              ),
            // 4. 左右双侧微暗角与柔和脊面高光，呈现微弧圆柱立体感
            IgnorePointer(
              child: DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    colors: [
                      Colors.black.withValues(alpha: 0.20),
                      Colors.white.withValues(alpha: 0.13),
                      Colors.transparent,
                      Colors.transparent,
                      Colors.black.withValues(alpha: 0.24),
                    ],
                    stops: const [0.0, 0.15, 0.36, 0.80, 1.0],
                  ),
                ),
              ),
            ),
            // 5. 书脊边框（选中态轻高亮）
            IgnorePointer(
              child: DecoratedBox(
                decoration: BoxDecoration(
                  borderRadius: const BorderRadius.vertical(
                    top: Radius.circular(4),
                    bottom: Radius.circular(2),
                  ),
                  border: Border.all(
                    color: selected
                        ? (primary.computeLuminance() > 0.44
                            ? Colors.black.withValues(alpha: 0.34)
                            : Colors.white.withValues(alpha: 0.40))
                        : Colors.black.withValues(alpha: colors.isDark ? 0.26 : 0.10),
                    width: selected ? 1.0 : 0.6,
                  ),
                ),
              ),
            ),
            // 6. 竖排宋体书名 + 按需显现的未读琥珀点（无任何灰色占位点）
            Padding(
              padding: EdgeInsets.symmetric(
                vertical: narrow ? 8.0 : 9.5,
                horizontal: 2.5,
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (summary.hasUnreadUpdate) ...[
                        if (hasReadingRibbon) const SizedBox(height: 3.5),
                        Container(
                          width: 4.5,
                          height: 4.5,
                          decoration: BoxDecoration(
                            color: colors.thresholdAmber,
                            shape: BoxShape.circle,
                          ),
                        ),
                      ],
                      if (pattern == 'linen' || pattern == 'framed') ...[
                        if (summary.hasUnreadUpdate) const SizedBox(height: 4),
                        Container(
                          height: 0.7,
                          margin: const EdgeInsets.symmetric(horizontal: 3),
                          color: topRuleColor,
                        ),
                      ],
                    ],
                  ),
                  Expanded(
                    child: Padding(
                      padding: titlePadding.add(const EdgeInsets.symmetric(vertical: 3)),
                      child: Center(
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          alignment: Alignment.center,
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              for (var idx = 0; idx < chars.length; idx++)
                                Text(
                                  chars[idx],
                                  style: bookShelfSerifStyle(
                                    fontSize: titleFontSize,
                                    fontWeight: FontWeight.w600,
                                    height: titleLineHeight,
                                    color: charColorAt(idx),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                  if (pattern == 'linen' || pattern == 'framed')
                    Container(
                      height: 0.7,
                      margin: const EdgeInsets.symmetric(horizontal: 3),
                      color: bottomRuleColor,
                    )
                  else
                    const SizedBox(height: 2),
                ],
              ),
            ),
          ],
        ),
      ),
    );

    final Widget spineWidget = hasReadingRibbon
        ? Stack(
            clipBehavior: Clip.none,
            children: [
              spineBody,
              Positioned(
                top: -3.5,
                left: 0,
                right: 0,
                child: IgnorePointer(
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      if (meDoing)
                        _SpineReadingRibbon(
                          color: const Color(0xFFB35442),
                          width: resDoing ? 4.8 : 6.2,
                          height: 9.5,
                        ),
                      if (meDoing && resDoing) const SizedBox(width: 2.0),
                      if (resDoing)
                        _SpineReadingRibbon(
                          color: colors.statusSuccess,
                          width: meDoing ? 4.8 : 6.2,
                          height: 9.5,
                        ),
                    ],
                  ),
                ),
              ),
            ],
          )
        : spineBody;

    final tilted = leanLeft
        ? Padding(
            padding: EdgeInsets.only(left: narrow ? 12 : 14),
            child: Transform.rotate(
              angle: -0.085,
              alignment: Alignment.bottomLeft,
              child: spineWidget,
            ),
          )
        : spineWidget;

    return MouseRegion(
      cursor: SystemMouseCursors.click,
      child: GestureDetector(
        onTap: (selected && tapOpensWhenSelected) ? onOpen : onSelect,
        child: AnimatedSlide(
          duration: const Duration(milliseconds: 200),
          curve: Curves.easeOutCubic,
          offset: selected ? const Offset(0, -0.055) : Offset.zero,
          child: tilted,
        ),
      ),
    );
  }
}

class _SpineReadingRibbon extends StatelessWidget {
  const _SpineReadingRibbon({
    required this.color,
    required this.width,
    required this.height,
  });

  final Color color;
  final double width;
  final double height;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: BoxDecoration(
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.22),
            blurRadius: 2.5,
            offset: const Offset(0, 1),
          ),
        ],
      ),
      child: CustomPaint(
        size: Size(width, height),
        painter: _BookmarkRibbonPainter(color: color),
      ),
    );
  }
}

/// 视图 3：去噪后的精简列表（实体小书封 + 双人共读进度轨）。
class BookRefinedListView extends StatelessWidget {
  const BookRefinedListView({
    super.key,
    required this.items,
    required this.residentName,
    required this.resolveCoverUrl,
    required this.authToken,
    required this.onPrimaryTap,
    required this.onOpenDetail,
    required this.onContextMenu,
  });

  final List<HubItemSummary> items;
  final String residentName;
  final String? Function(HubItemRecord item) resolveCoverUrl;
  final String? authToken;
  final ValueChanged<HubItemSummary> onPrimaryTap;
  final ValueChanged<HubItemSummary> onOpenDetail;
  final void Function(BuildContext ctx, Offset globalPos, HubItemSummary summary) onContextMenu;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < items.length; i++) ...[
          if (i > 0) const SizedBox(height: 10),
          Builder(
            builder: (cardCtx) {
              final summary = items[i];
              final item = summary.item;
              final isDirectRead = item.bookHasContent;
              final bookProgressFrac = estimateBookProgressFraction(summary);
              final card = Material(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(14),
                child: InkWell(
                  key: Key('hub_item_card_${item.id}'),
                  borderRadius: BorderRadius.circular(14),
                  onTap: () => onPrimaryTap(summary),
                  onLongPress: isDirectRead ? () => onOpenDetail(summary) : null,
                  child: Container(
                    padding: const EdgeInsets.all(13),
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.center,
                      children: [
                        PhysicalBookCover(
                          summary: summary,
                          coverUrl: resolveCoverUrl(item),
                          authToken: authToken,
                          width: 54,
                          height: 78,
                          compact: true,
                        ),
                        const SizedBox(width: 14),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  _FormatBadge(
                                    label: isDirectRead
                                        ? (item.bookFormat ?? 'TXT').toUpperCase()
                                        : '手账',
                                    warm: isDirectRead,
                                  ),
                                  const SizedBox(width: 6),
                                  Expanded(
                                    child: Text(
                                      item.title,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 15,
                                        fontWeight: FontWeight.w600,
                                        color: colors.inkDeep,
                                      ),
                                    ),
                                  ),
                                  if (summary.hasUnreadUpdate) ...[
                                    const SizedBox(width: 6),
                                    _UnreadBadge(
                                      itemId: item.id,
                                      reason: summary.unreadReason,
                                    ),
                                  ],
                                  if (item.year != null) ...[
                                    const SizedBox(width: 8),
                                    Text(
                                      '${item.year}',
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        color: colors.inkFaint,
                                        fontFeatures: PsyberTheme.tabularFigures,
                                      ),
                                    ),
                                  ],
                                ],
                              ),
                              if (item.creator != null || item.tags.isNotEmpty) ...[
                                const SizedBox(height: 3),
                                Text(
                                  [
                                    if (item.creator != null) item.creator!,
                                    if (item.tags.isNotEmpty) item.tags.take(3).join(' / '),
                                  ].join(' · '),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                                ),
                              ],
                              const SizedBox(height: 8),
                              DualReadingProgressTrack(
                                key: bookProgressFrac != null
                                    ? Key('hub_book_progress_${item.id}')
                                    : null,
                                summary: summary,
                                residentName: residentName,
                                compact: true,
                              ),
                              const SizedBox(height: 4),
                              Wrap(
                                spacing: 10,
                                runSpacing: 2,
                                children: [
                                  Text(
                                    '我 ${_shortActorProgress(item, summary.userParticipant)} · $residentName ${_shortActorProgress(item, summary.residentParticipant)}',
                                    style: TextStyle(
                                      fontSize: 11,
                                      color: colors.inkQuiet,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                    ),
                                  ),
                                  if (isDirectRead && (item.chapterCount ?? 0) > 0)
                                    Text(
                                      '${item.chapterCount} 章',
                                      style: TextStyle(
                                        fontSize: 11,
                                        color: colors.inkFaint,
                                        fontFeatures: PsyberTheme.tabularFigures,
                                      ),
                                    ),
                                  if (summary.noteCount > 0)
                                    Text(
                                      '批注 ${summary.noteCount}',
                                      style: TextStyle(
                                        fontSize: 11,
                                        color: colors.inkFaint,
                                        fontFeatures: PsyberTheme.tabularFigures,
                                      ),
                                    ),
                                ],
                              ),
                            ],
                          ),
                        ),
                        if (isDirectRead) ...[
                          const SizedBox(width: 6),
                          IconButton(
                            key: Key('hub_book_detail_${item.id}'),
                            tooltip: '书籍手账与批注',
                            onPressed: () => onOpenDetail(summary),
                            icon: Icon(
                              PhosphorIconsLight.notebook,
                              size: 18,
                              color: colors.inkQuiet,
                            ),
                            constraints: const BoxConstraints.tightFor(width: 34, height: 34),
                            padding: EdgeInsets.zero,
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              );
              if (!isDirectRead) return card;
              return GestureDetector(
                behavior: HitTestBehavior.translucent,
                onSecondaryTapDown: (details) =>
                    onContextMenu(cardCtx, details.globalPosition, summary),
                child: card,
              );
            },
          ),
        ],
      ],
    );
  }
}
