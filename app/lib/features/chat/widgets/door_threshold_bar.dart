import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../shared/glass_surface.dart';
import '../../../shared/theme.dart';

/// 移动端浮动顶栏：
/// - 仅在窄屏显示，桌面端完全隐藏顶栏（状态统一收敛至左侧边栏双人状态卡）；
/// - 顶部采用垂直透明渐隐遮罩（bg -> 78% -> transparent），消息列表从下方自然滑过；
/// - 仅保留左侧抽屉按钮（聚合门态/未读纸条色点）与右侧活动抽屉按钮，中间留空以保持与桌面端一致的沉浸式阅读体验。
class MobileFloatingHeader extends StatelessWidget {
  const MobileFloatingHeader({
    super.key,
    required this.door,
    required this.showReconnectingHint,
    required this.onOpenLeftDrawer,
    required this.onOpenRightDrawer,
    this.activeActivity,
    this.rightButtonKey,
    this.suppressTopSafeClearance = false,
  });

  final DoorStatus door;
  final bool showReconnectingHint;
  final VoidCallback onOpenLeftDrawer;
  final VoidCallback onOpenRightDrawer;
  final ActivitySessionView? activeActivity;
  final GlobalKey? rightButtonKey;
  final bool suppressTopSafeClearance;

  /// 非开门态或有未读门缝纸条时，在左侧抽屉按钮右上角展示对应色点提示；
  /// 正常开门且无未读纸条时不显示，保持顶栏安静。
  Color? _doorDotColor(PsyberColors colors) {
    if (door.unreadDoorNotes > 0) return colors.thresholdAmber;
    return switch (door.state) {
      DoorState.open => null,
      DoorState.quiet => colors.inkQuiet,
      DoorState.closed || DoorState.coolingOff => colors.thresholdAmber,
      DoorState.departed => colors.inkFaint,
    };
  }

  String _leftDrawerTooltip() {
    final hints = <String>[
      if (door.state != DoorState.open)
        switch (door.state) {
          DoorState.open => '',
          DoorState.quiet => '想静一静',
          DoorState.closed => '门关着',
          DoorState.coolingOff => '冷静中',
          DoorState.departed => '已告别',
        },
      if (door.unreadDoorNotes > 0) '${door.unreadDoorNotes} 条未读纸条',
    ];
    if (hints.isEmpty) return '打开侧边栏';
    return '打开侧边栏（${hints.join(' · ')}）';
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final doorDotColor = _doorDotColor(colors);
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;

    return Container(
      decoration: BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [
            colors.mineralCanvas,
            colors.mineralCanvas.withValues(alpha: 0.78),
            colors.mineralCanvas.withValues(alpha: 0.0),
          ],
          stops: const [0.0, 0.56, 1.0],
        ),
      ),
      child: SafeArea(
        bottom: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              // macOS 采用 fullSizeContentView，窄窗时须避开左上角红绿灯标题栏区域（上方已有活动条时除外）
              padding: EdgeInsets.fromLTRB(
                14,
                suppressTopSafeClearance ? 6 : (isMacOs ? 28 : 8),
                14,
                14,
              ),
              child: Row(
                children: [
                  _FloatingIconButton(
                    key: const Key('left_drawer_button'),
                    tooltip: _leftDrawerTooltip(),
                    onPressed: onOpenLeftDrawer,
                    child: Stack(
                      clipBehavior: Clip.none,
                      children: [
                        Icon(PhosphorIconsLight.sidebarSimple, size: 20, color: colors.inkDeep),
                        if (doorDotColor != null)
                          Positioned(
                            right: -2,
                            top: -2,
                            child: Container(
                              key: const Key('door_status_dot'),
                              width: 7,
                              height: 7,
                              decoration: BoxDecoration(
                                color: doorDotColor,
                                shape: BoxShape.circle,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  const Spacer(),
                  KeyedSubtree(
                    key: rightButtonKey,
                    child: _FloatingIconButton(
                      key: const Key('right_drawer_button'),
                      tooltip: '最近活动',
                      onPressed: onOpenRightDrawer,
                      child: Stack(
                        clipBehavior: Clip.none,
                        children: [
                          Icon(
                            activeActivity != null
                                ? PhosphorIconsLight.filmStrip
                                : PhosphorIconsLight.squaresFour,
                            size: 20,
                            color: colors.inkDeep,
                          ),
                          if (activeActivity != null)
                            Positioned(
                              right: -2,
                              top: -2,
                              child: Container(
                                width: 7,
                                height: 7,
                                decoration: BoxDecoration(
                                  color: colors.statusSuccess,
                                  shape: BoxShape.circle,
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            if (showReconnectingHint)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: PsyberGlassSurface(
                  borderRadius: BorderRadius.circular(999),
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
                  showShadow: false,
                  child: Text(
                    '正在重新连接…',
                    key: const Key('gentle_reconnecting_hint'),
                    style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _FloatingIconButton extends StatelessWidget {
  const _FloatingIconButton({
    super.key,
    required this.tooltip,
    required this.onPressed,
    required this.child,
  });

  final String tooltip;
  final VoidCallback onPressed;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: PsyberGlassSurface(
        borderRadius: BorderRadius.circular(14),
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            borderRadius: BorderRadius.circular(14),
            onTap: onPressed,
            child: SizedBox(
              width: 42,
              height: 42,
              child: Center(child: child),
            ),
          ),
        ),
      ),
    );
  }
}
