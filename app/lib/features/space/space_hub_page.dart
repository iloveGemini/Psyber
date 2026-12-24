import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/state/app_controller.dart';
import '../../shared/glass_surface.dart';
import '../../shared/theme.dart';
import 'desk_page.dart';
import 'drawer_page.dart';
import 'starmap_slot.dart';
import 'window_page.dart';

/// Spec 12 §2.3 · 「书桌」一级空间内的 5 个分段（桌面 / 我的抽屉 / TA 的抽屉 / 星图 / 窗台）。
enum SpaceSubTab {
  desk,
  myDrawer,
  residentDrawer,
  starmap,
  window,
}

/// Spec 12 · 「书桌」一级空间宿主页：
/// 合并共享桌面、我的抽屉、TA 的抽屉与全屏沉浸记忆星图（底层磁盘隔离与权限守卫 100% 不变）。
class SpaceHubPage extends StatelessWidget {
  const SpaceHubPage({
    super.key,
    required this.controller,
    required this.activeSubTab,
    required this.onSelectSubTab,
    this.isVisible = true,
    this.imagePicker,
    this.showTopSwitcher = true,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.bottomInsetClearance = 0,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.onToggleImmersive,
    this.starMapBuilder,
    this.hasTopActivityBanner = false,
    this.requestedDrawerTab,
    this.drawerTabRequestSeq = 0,
  });

  final AppController controller;
  final SpaceSubTab activeSubTab;
  final ValueChanged<SpaceSubTab> onSelectSubTab;
  /// 一级空间宿主当前是否可见（IndexedStack 常驻挂载，用于避免隐藏页吞掉子分页角标或后台拉图）。
  final bool isVisible;
  final ImageFilePicker? imagePicker;
  final bool showTopSwitcher;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final double bottomInsetClearance;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final VoidCallback? onToggleImmersive;
  final WidgetBuilder? starMapBuilder;
  final bool hasTopActivityBanner;
  final int? requestedDrawerTab;
  final int drawerTabRequestSeq;

  bool get isFullBleed => activeSubTab == SpaceSubTab.starmap;

  Widget _buildSectionSwitcher(
    BuildContext context, {
    required bool darkOverlay,
    required bool compact,
  }) {
    final colors = context.colors;
    return ListenableBuilder(
      listenable: Listenable.merge(<Listenable>[
        controller.identityNotifier,
        controller.deskUnseenCountNotifier,
        controller.pendingIncomingDrawerRequestCountNotifier,
        controller.webcamWindowUnseenNotifier,
      ]),
      builder: (context, _) {
        final residentName = controller.identityNotifier.value.residentSubject;
        final deskUnseen = controller.deskUnseenCountNotifier.value;
        final pendingReq = controller.pendingIncomingDrawerRequestCountNotifier.value;
        final webcamUnseen = controller.webcamWindowUnseenNotifier.value;
        final residentLabel = compact
            ? (residentName.runes.length <= 3 ? '$residentName的抽屉' : 'TA的抽屉')
            : '$residentName的抽屉';

        Widget pill({
          required Key key,
          required String label,
          required SpaceSubTab tab,
          int badgeCount = 0,
        }) {
          final selected = activeSubTab == tab;
          final selectedBg = darkOverlay
              ? const Color(0xFFE8E2D6).withValues(alpha: 0.18)
              : colors.letterSurface;
          final selectedFg = darkOverlay ? const Color(0xFFF3EFE6) : colors.inkDeep;
          final idleFg = darkOverlay
              ? const Color(0xFFC3BEB4).withValues(alpha: 0.84)
              : colors.inkQuiet;
          return Material(
            color: selected ? selectedBg : Colors.transparent,
            borderRadius: BorderRadius.circular(14),
            child: InkWell(
              key: key,
              borderRadius: BorderRadius.circular(14),
              onTap: () => onSelectSubTab(tab),
              child: Padding(
                padding: EdgeInsets.symmetric(
                  horizontal: compact ? 10 : 12,
                  vertical: compact ? 5.5 : 6,
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      label,
                      style: TextStyle(
                        fontSize: compact ? 12.5 : 13,
                        fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                        color: selected ? selectedFg : idleFg,
                      ),
                    ),
                    if (badgeCount > 0) ...[
                      const SizedBox(width: 4),
                      Container(
                        width: 6,
                        height: 6,
                        decoration: BoxDecoration(
                          color: colors.thresholdAmber,
                          shape: BoxShape.circle,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          );
        }

        final row = SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              pill(
                key: const Key('desk_section_desk'),
                label: '桌面',
                tab: SpaceSubTab.desk,
                badgeCount: deskUnseen,
              ),
              const SizedBox(width: 2),
              pill(
                key: const Key('desk_section_my_drawer'),
                label: '我的抽屉',
                tab: SpaceSubTab.myDrawer,
              ),
              const SizedBox(width: 2),
              pill(
                key: const Key('desk_section_resident_drawer'),
                label: residentLabel,
                tab: SpaceSubTab.residentDrawer,
                badgeCount: pendingReq,
              ),
              const SizedBox(width: 2),
              pill(
                key: const Key('desk_section_starmap'),
                label: '星图',
                tab: SpaceSubTab.starmap,
              ),
              const SizedBox(width: 2),
              pill(
                key: const Key('desk_section_window'),
                label: '窗台',
                tab: SpaceSubTab.window,
                badgeCount: webcamUnseen ? 1 : 0,
              ),
            ],
          ),
        );

        if (darkOverlay) {
          return PsyberGlassSurface(
            key: const Key('desk_section_switcher'),
            borderRadius: BorderRadius.circular(18),
            tintColor: const Color(0xFF1D2633).withValues(alpha: 0.66),
            borderColor: const Color(0xFFE8E2D6).withValues(alpha: 0.16),
            padding: const EdgeInsets.all(3),
            showShadow: true,
            child: row,
          );
        }

        return Container(
          key: const Key('desk_section_switcher'),
          padding: const EdgeInsets.all(3),
          decoration: BoxDecoration(
            color: colors.celadonWash,
            borderRadius: BorderRadius.circular(17),
            border: Border.all(color: colors.hairline.withValues(alpha: 0.7)),
          ),
          child: row,
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
    final content = IndexedStack(
      index: activeSubTab.index,
      children: [
        DeskPage(
          controller: controller,
          imagePicker: imagePicker,
          embedded: true,
          compactEmbeddedHeader: true,
          isWide: isWide,
          desktopSidebarCollapsed: desktopSidebarCollapsed,
          bottomClearance: bottomInsetClearance,
        ),
        DrawerPage(
          controller: controller,
          imagePicker: imagePicker,
          embedded: true,
          scope: DrawerDisplayScope.myOnly,
          isWide: isWide,
          desktopSidebarCollapsed: desktopSidebarCollapsed,
          bottomClearance: bottomInsetClearance,
          requestedTab: requestedDrawerTab,
          requestedTabSeq: drawerTabRequestSeq,
        ),
        DrawerPage(
          controller: controller,
          imagePicker: imagePicker,
          embedded: true,
          scope: DrawerDisplayScope.residentOnly,
          isWide: isWide,
          desktopSidebarCollapsed: desktopSidebarCollapsed,
          bottomClearance: bottomInsetClearance,
        ),
        StarMapCanvasSlot(
          controller: controller,
          bottomClearance: bottomInsetClearance,
          isWide: isWide,
          sidebarCollapsed: desktopSidebarCollapsed,
          onToggleImmersive: onToggleImmersive,
          canvasBuilder: starMapBuilder,
        ),
        WindowPage(
          controller: controller,
          isWide: isWide,
          active: isVisible && activeSubTab == SpaceSubTab.window,
          bottomClearance: bottomInsetClearance,
        ),
      ],
    );

    if (isWide) {
      final leftPad = desktopSidebarCollapsed ? (isMacOs ? 120.0 : 56.0) : 16.0;
      if (isFullBleed) {
        return Stack(
          key: const Key('space_fullbleed_stack'),
          children: [
            Positioned.fill(child: content),
            Positioned(
              top: 10,
              left: leftPad,
              right: 168,
              child: Align(
                alignment: Alignment.centerLeft,
                child: _buildSectionSwitcher(
                  context,
                  darkOverlay: true,
                  compact: false,
                ),
              ),
            ),
          ],
        );
      }

      return ColoredBox(
        color: colors.mineralCanvas,
        child: Column(
          children: [
            Padding(
              padding: EdgeInsets.fromLTRB(leftPad, 12, 56, 10),
              child: Row(
                children: [
                  Text(
                    '书桌',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 20,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  ),
                  const SizedBox(width: 14),
                  Flexible(
                    child: _buildSectionSwitcher(
                      context,
                      darkOverlay: false,
                      compact: false,
                    ),
                  ),
                ],
              ),
            ),
            Divider(height: 1, thickness: 1, color: colors.hairline),
            Expanded(child: content),
          ],
        ),
      );
    }

    if (!showTopSwitcher) {
      return content;
    }

    final darkOverlay = isFullBleed;
    final glassTint = darkOverlay
        ? const Color(0xFF1D2633).withValues(alpha: 0.62)
        : null;
    final glassBorder = darkOverlay
        ? const Color(0xFFE8E2D6).withValues(alpha: 0.16)
        : null;
    final iconColor = darkOverlay ? const Color(0xFFE8E2D6) : colors.inkDeep;

    Widget wrapActionButton({
      Key? buttonKey,
      required String tooltip,
      required IconData icon,
      required double size,
      required VoidCallback onPressed,
    }) {
      final btn = IconButton(
        key: buttonKey,
        tooltip: tooltip,
        onPressed: onPressed,
        icon: Icon(icon, size: size, color: iconColor),
        constraints: const BoxConstraints.tightFor(width: 38, height: 38),
        padding: EdgeInsets.zero,
      );
      if (!darkOverlay) return btn;
      return PsyberGlassSurface(
        borderRadius: BorderRadius.circular(19),
        tintColor: glassTint,
        borderColor: glassBorder,
        showShadow: true,
        child: btn,
      );
    }

    final topBar = SafeArea(
      bottom: false,
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          12,
          (isMacOs && !hasTopActivityBanner) ? 28 : 8,
          12,
          6,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                if (onOpenMobileStatus != null)
                  wrapActionButton(
                    buttonKey: const Key('space_mobile_status_button'),
                    tooltip: '打开侧边栏',
                    icon: PhosphorIconsLight.sidebarSimple,
                    size: 20,
                    onPressed: onOpenMobileStatus!,
                  )
                else
                  const SizedBox(width: 38),
                Expanded(
                  child: darkOverlay
                      ? const SizedBox.shrink()
                      : Center(
                          child: Text(
                            '书桌',
                            key: const Key('space_mobile_page_title'),
                            style: PsyberTheme.editorialSerif.copyWith(
                              fontSize: 16.5,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                        ),
                ),
                if (onOpenRightActivity != null)
                  wrapActionButton(
                    tooltip: '最近活动',
                    icon: PhosphorIconsLight.squaresFour,
                    size: 20,
                    onPressed: onOpenRightActivity!,
                  )
                else
                  const SizedBox(width: 38),
              ],
            ),
            const SizedBox(height: 6),
            Center(
              child: _buildSectionSwitcher(
                context,
                darkOverlay: darkOverlay,
                compact: true,
              ),
            ),
          ],
        ),
      ),
    );

    if (isFullBleed) {
      return Stack(
        key: const Key('space_fullbleed_stack'),
        children: [
          Positioned.fill(child: content),
          Positioned(top: 0, left: 0, right: 0, child: topBar),
        ],
      );
    }

    return ColoredBox(
      color: colors.mineralCanvas,
      child: Column(
        children: [
          topBar,
          Expanded(child: content),
        ],
      ),
    );
  }
}
