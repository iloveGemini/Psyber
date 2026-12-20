import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/media_actions.dart';
import '../../shared/theme.dart';
import '../chat/widgets/chat_float_bubble.dart';
import '../music/music_drawer_sheet.dart';
import '../music/music_mini_capsule.dart';

/// 追踪根 Navigator 上当前处于打开状态的模态弹窗/半屏抽屉数量：
/// 当设置弹窗、唱片抽屉、移动端对话抽屉或全屏灯箱打开时，根级浮层自动退让，避免反压弹窗。
class PsyberRootNavigatorObserver extends NavigatorObserver {
  final ValueNotifier<int> modalRouteCountNotifier = ValueNotifier<int>(0);
  final Set<Route<dynamic>> _activeModalRoutes = <Route<dynamic>>{};
  bool _disposed = false;

  bool _isModalOverlayRoute(Route<dynamic>? route) {
    return route is DialogRoute ||
        route is RawDialogRoute ||
        route is ModalBottomSheetRoute;
  }

  void _syncCount() {
    if (_disposed) return;
    final next = _activeModalRoutes.length;
    if (modalRouteCountNotifier.value == next) return;
    if (SchedulerBinding.instance.schedulerPhase == SchedulerPhase.idle) {
      modalRouteCountNotifier.value = next;
    } else {
      SchedulerBinding.instance.addPostFrameCallback((_) {
        if (_disposed) return;
        final latest = _activeModalRoutes.length;
        if (modalRouteCountNotifier.value != latest) {
          modalRouteCountNotifier.value = latest;
        }
      });
    }
  }

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    super.didPush(route, previousRoute);
    if (_isModalOverlayRoute(route)) {
      _activeModalRoutes.add(route);
      _syncCount();
    }
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    super.didPop(route, previousRoute);
    if (_activeModalRoutes.remove(route)) {
      _syncCount();
    }
  }

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) {
    super.didRemove(route, previousRoute);
    if (_activeModalRoutes.remove(route)) {
      _syncCount();
    }
  }

  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) {
    super.didReplace(newRoute: newRoute, oldRoute: oldRoute);
    var changed = false;
    if (oldRoute != null && _activeModalRoutes.remove(oldRoute)) {
      changed = true;
    }
    if (newRoute != null && _isModalOverlayRoute(newRoute)) {
      _activeModalRoutes.add(newRoute);
      changed = true;
    }
    if (changed) _syncCount();
  }

  void dispose() {
    _disposed = true;
    _activeModalRoutes.clear();
    modalRouteCountNotifier.dispose();
  }
}

/// 根级全局浮层宿主（挂载于 `MaterialApp.builder`，位于 `Navigator` 之外）：
/// - 外层通过 [Overlay.wrap] 提供合法 Overlay 祖先，确保浮层内的 [Tooltip]、[TextField] 选区工具栏
///   等在所有平台与路由下均能正常工作；
/// - 始终保持 `Stack(children: [child, ...])` 树结构恒定，避免显隐切换时触发 Navigator 重挂；
/// - 统一承接 [MusicMiniCapsule] 与 [ChatFloatBubble]，在未配对/创世、全屏灯箱、模态弹窗、主对话页
///   以及宽屏阅读器右侧栏展开时自动让位隐藏。
class PsyberRootOverlayHost extends StatelessWidget {
  const PsyberRootOverlayHost({
    super.key,
    required this.controller,
    required this.navigatorKey,
    required this.child,
    this.modalOverlayCountListenable,
  });

  final AppController controller;
  final GlobalKey<NavigatorState> navigatorKey;
  final Widget child;
  final ValueListenable<int>? modalOverlayCountListenable;

  void _navigateToSpace(String space) {
    navigatorKey.currentState?.popUntil((route) => route.isFirst);
    controller.requestNavigateToSpace(space);
  }

  void _openMusicDrawer() {
    final navContext = navigatorKey.currentContext;
    if (navContext == null) return;
    final alreadyOnTurntable =
        controller.activeRoomSpaceNotifier.value == 'turntable' &&
        !controller.readerOverlayNotifier.value.active;
    unawaited(
      showMusicDrawerSheet(
        navContext,
        controller: controller,
        showOpenTurntable: !alreadyOnTurntable,
        onOpenTurntable: () => _navigateToSpace('turntable'),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Overlay.wrap(
      child: Stack(
        fit: StackFit.expand,
        children: [
          child,
          _FloatingOverlaysLayer(
            controller: controller,
            navigatorKey: navigatorKey,
            modalOverlayCountListenable: modalOverlayCountListenable,
            onOpenMusicDrawer: _openMusicDrawer,
            onOpenFullChat: () => _navigateToSpace('chat'),
          ),
        ],
      ),
    );
  }
}

class _FloatingOverlaysLayer extends StatelessWidget {
  const _FloatingOverlaysLayer({
    required this.controller,
    required this.navigatorKey,
    required this.modalOverlayCountListenable,
    required this.onOpenMusicDrawer,
    required this.onOpenFullChat,
  });

  final AppController controller;
  final GlobalKey<NavigatorState> navigatorKey;
  final ValueListenable<int>? modalOverlayCountListenable;
  final VoidCallback onOpenMusicDrawer;
  final VoidCallback onOpenFullChat;

  @override
  Widget build(BuildContext context) {
    final listenables = <Listenable>[
      controller.profileNotifier,
      controller.genesisNotifier,
      psyberFullscreenLightboxCountNotifier,
      controller.activeRoomSpaceNotifier,
      controller.readerOverlayNotifier,
      if (modalOverlayCountListenable != null) modalOverlayCountListenable!,
    ];

    return LayoutBuilder(
      builder: (context, constraints) {
        final viewportSize = constraints.biggest;
        final isWide = viewportSize.width >= PsyberTheme.desktopBreakpoint;
        final bottomSafe = MediaQuery.paddingOf(context).bottom;
        final keyboardOpen = MediaQuery.viewInsetsOf(context).bottom > 24;

        return ListenableBuilder(
          listenable: Listenable.merge(listenables),
          builder: (context, _) {
            final ConnectionProfile? profile = controller.profileNotifier.value;
            final GenesisStatus? genesis = controller.genesisNotifier.value;
            final authenticated =
                profile != null && (genesis == null || genesis.initialized);
            if (!authenticated) {
              return const SizedBox.shrink();
            }

            final lightboxOpen =
                psyberFullscreenLightboxCountNotifier.value > 0;
            final modalOpen = (modalOverlayCountListenable?.value ?? 0) > 0;
            final temporarilyHidden = lightboxOpen || modalOpen;

            final activeSpace = controller.activeRoomSpaceNotifier.value;
            final readerOverlay = controller.readerOverlayNotifier.value;

            final hideForMainChat =
                activeSpace == 'chat' && !readerOverlay.active;
            final hideForWideReaderSidePanel = readerOverlay.active &&
                isWide &&
                readerOverlay.wideSidePanelOpen;
            final hideForReaderBottomPanel = readerOverlay.active &&
                !isWide &&
                readerOverlay.bottomPanelOpen;
            final showChatBubble = !temporarilyHidden &&
                !hideForMainChat &&
                !hideForWideReaderSidePanel &&
                !hideForReaderBottomPanel;

            final double bubbleBottom;
            if (readerOverlay.active) {
              if (readerOverlay.multiSelectMode) {
                bubbleBottom = math.max(88.0, bottomSafe + 76.0);
              } else if (readerOverlay.bottomBarVisible) {
                bubbleBottom = readerOverlay.returnOriginVisible
                    ? bottomSafe + 114.0
                    : bottomSafe + 68.0;
              } else if (readerOverlay.hasMobileFooter) {
                bubbleBottom = readerOverlay.returnOriginVisible
                    ? bottomSafe + 98.0
                    : bottomSafe + 54.0;
              } else {
                bubbleBottom = bottomSafe + 20.0;
              }
            } else if (!isWide && !keyboardOpen) {
              bubbleBottom = bottomSafe + 76.0;
            } else {
              bubbleBottom = bottomSafe + 20.0;
            }

            final double musicBottomClearance;
            if (readerOverlay.active) {
              final baseClearance = readerOverlay.multiSelectMode
                  ? math.max(88.0, bottomSafe + 76.0)
                  : (readerOverlay.bottomBarVisible
                      ? (readerOverlay.returnOriginVisible
                          ? bottomSafe + 112.0
                          : bottomSafe + 64.0)
                      : (readerOverlay.hasMobileFooter
                          ? (readerOverlay.returnOriginVisible
                              ? bottomSafe + 96.0
                              : bottomSafe + 46.0)
                          : 20.0));
              musicBottomClearance = showChatBubble
                  ? math.max(baseClearance, bubbleBottom + 60.0)
                  : baseClearance;
            } else {
              musicBottomClearance = 96.0;
            }

            return Stack(
              fit: StackFit.expand,
              children: [
                MusicMiniCapsule(
                  controller: controller.musicController,
                  navigatorKey: navigatorKey,
                  viewportSize: viewportSize,
                  preferBottom: readerOverlay.active,
                  bottomClearance: musicBottomClearance,
                  hidden: temporarilyHidden || hideForReaderBottomPanel,
                  onOpenDrawer: onOpenMusicDrawer,
                ),
                if (showChatBubble)
                  ChatFloatBubble(
                    controller: controller,
                    navigatorKey: navigatorKey,
                    viewportSize: viewportSize,
                    bottomClearance: bubbleBottom,
                    onOpenFullChat: onOpenFullChat,
                  ),
              ],
            );
          },
        );
      },
    );
  }
}
