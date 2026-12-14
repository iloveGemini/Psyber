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

/// 「空间」一级入口下的二级子空间（Spec 10 §1.1：书桌 / 抽屉 / 星图）。
enum SpaceSubTab {
  desk,
  drawer,
  starmap,
}

/// Spec 10 · 「空间」容器页：
/// 合并书桌、抽屉与未来记忆星图；桌面端可由左侧栏一步直达，移动端通过顶部分段胶囊切换。
class SpaceHubPage extends StatelessWidget {
  const SpaceHubPage({
    super.key,
    required this.controller,
    required this.activeSubTab,
    required this.onSelectSubTab,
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
          isWide: isWide,
          desktopSidebarCollapsed: desktopSidebarCollapsed,
          bottomClearance: bottomInsetClearance,
        ),
        DrawerPage(
          controller: controller,
          imagePicker: imagePicker,
          embedded: true,
          isWide: isWide,
          desktopSidebarCollapsed: desktopSidebarCollapsed,
          bottomClearance: bottomInsetClearance,
          requestedTab: requestedDrawerTab,
          requestedTabSeq: drawerTabRequestSeq,
        ),
        StarMapCanvasSlot(
          controller: controller,
          bottomClearance: bottomInsetClearance,
          isWide: isWide,
          sidebarCollapsed: desktopSidebarCollapsed,
          onToggleImmersive: onToggleImmersive,
          canvasBuilder: starMapBuilder,
        ),
      ],
    );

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
      required String tooltip,
      required IconData icon,
      required double size,
      required VoidCallback onPressed,
    }) {
      final btn = IconButton(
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

    final pageTitle = switch (activeSubTab) {
      SpaceSubTab.desk => '书桌',
      SpaceSubTab.drawer => '抽屉',
      SpaceSubTab.starmap => null,
    };

    // 移动端（或无侧栏窄屏）保持清爽顶栏（左抽屉 + 页名 + 右活动），子空间切换由底部独处浮胶囊承接
    final topBar = SafeArea(
      bottom: false,
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          12,
          (isMacOs && !hasTopActivityBanner) ? 28 : 8,
          12,
          8,
        ),
        child: Row(
          children: [
            if (onOpenMobileStatus != null)
              wrapActionButton(
                tooltip: '打开侧边栏',
                icon: PhosphorIconsLight.sidebarSimple,
                size: 20,
                onPressed: onOpenMobileStatus!,
              )
            else
              const SizedBox(width: 38),
            Expanded(
              child: pageTitle == null
                  ? const SizedBox.shrink()
                  : Center(
                      child: Text(
                        pageTitle,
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
                tooltip: '常用活动',
                icon: PhosphorIconsLight.squaresFour,
                size: 20,
                onPressed: onOpenRightActivity!,
              )
            else
              const SizedBox(width: 38),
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

    return Column(
      children: [
        topBar,
        Expanded(child: content),
      ],
    );
  }
}
