import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import '../chat/widgets/app_drawers.dart';
import '../music/turntable_player_page.dart';
import '../settings/settings_panel.dart';
import 'book_file_picker.dart';
import 'openlist_library_sheet.dart';
import 'shelf_page.dart';

/// Spec 12 §3.1 · 「书架」一级生活空间：
/// - 已导入正文电子书点击直进阅读器续读；
/// - 纸质书/手账点击进详情页，电子书亦保留右侧手账入口与阅读器内入口。
class BookshelfPage extends StatelessWidget {
  const BookshelfPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.bookFilePicker,
    this.bookFilesPicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final BookFilePicker? bookFilePicker;
  final BookFilesPicker? bookFilesPicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return ShelfPage(
      key: const Key('bookshelf_space_page'),
      controller: controller,
      fixedKind: 'book',
      spaceTitle: '书架',
      embedded: embedded,
      isWide: isWide,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      bookFilePicker: bookFilePicker,
      bookFilesPicker: bookFilesPicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}

/// Spec 13 · 「唱片机」一体化播放器一级空间：
/// 直接挂载 [TurntablePlayerPage]（我的网易云 / 发现与漫游 / 搜索 + 底部常驻播控栏 + 沉浸播放页）。
class TurntablePage extends StatelessWidget {
  const TurntablePage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.isVisible = true,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool isVisible;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return TurntablePlayerPage(
      controller: controller,
      embedded: embedded,
      isWide: isWide,
      isVisible: isVisible,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}

/// Spec 12 §3.3 · 「影院」一级生活空间：
/// - 顶部常驻轻量观影控制台（独看记录 / 一起看双模式开启、选窗口与运行中热切换）；
/// - 下方承接片单、双人进度、带 `watchSource` 一键拉起视频 App、`+1 集` 与分集剧情详情。
class CinemaPage extends StatelessWidget {
  const CinemaPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return ShelfPage(
      key: const Key('cinema_space_page'),
      controller: controller,
      fixedKind: 'screen',
      spaceTitle: '影院',
      headerBanner: CinemaConsoleBanner(controller: controller),
      scrollableHeader: true,
      embedded: embedded,
      isWide: isWide,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}

/// Spec 12 §3.3 · 影院顶部常驻轻量观影控制台（独看记录 / 一起看 / 选窗口 / 运行中热切换）。
class CinemaConsoleBanner extends StatefulWidget {
  const CinemaConsoleBanner({
    super.key,
    required this.controller,
  });

  final AppController controller;

  @override
  State<CinemaConsoleBanner> createState() => _CinemaConsoleBannerState();
}

class _CinemaConsoleBannerState extends State<CinemaConsoleBanner> {
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(widget.controller.refreshCinemaBridgeStatus());
  }

  Future<void> _start(String mode) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final result = await widget.controller.startCinemaActivity(mode: mode);
      if (!mounted) return;
      final bridge = result?.bridge;
      final bridgeErr = bridge?.error?.trim() ?? '';
      if (bridge != null && !bridge.reachable && bridgeErr.isNotEmpty) {
        setState(() => _error = '采集未就绪：$bridgeErr');
      }
    } catch (e) {
      if (mounted) setState(() => _error = '开启失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _switchWatchMode(String nextMode) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.setCinemaWatchMode(nextMode);
    } catch (e) {
      if (mounted) setState(() => _error = '切换模式失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _end() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.endActiveCinema();
    } catch (e) {
      if (mounted) setState(() => _error = '结束失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _pickWindow() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await showCinemaWindowPicker(context, widget.controller);
    } catch (e) {
      if (mounted) setState(() => _error = '切换窗口失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openOpenListLibrary() async {
    await showOpenListLibraryDialog(context, widget.controller);
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ValueListenableBuilder<ActivitySessionView?>(
      valueListenable: widget.controller.activeActivityNotifier,
      builder: (context, activity, _) {
        return ValueListenableBuilder<CinemaBridgeInfo?>(
          valueListenable: widget.controller.cinemaBridgeNotifier,
          builder: (context, bridge, _) {
            final isCinema = activity != null && activity.isCinema;
            final isSolo = activity?.isSoloCinema == true;
            final isTogether = activity?.isTogetherCinema == true;
            final otherActivityActive = activity != null && !activity.isCinema;
            final bridgeReachable = bridge?.reachable == true;
            final bridgeHasWindow = bridge?.hasWindow;
            const placeholders = <String>{
              '一起看视频',
              '一起看',
              '独看记录',
              '视频',
              '未命名',
              '默认剧集',
              '视频伴看',
            };
            String? cleanTitle(String? raw) {
              final s = raw?.trim() ?? '';
              return (s.isEmpty || placeholders.contains(s)) ? null : s;
            }

            final detectedTitle = bridgeHasWindow == false
                ? null
                : (cleanTitle(bridge?.activeDrama) ?? cleanTitle(bridge?.episodeTitle));
            final activeTitle = isCinema ? cleanTitle(activity.title) : null;
            final activeProgress = (activity?.metadata['progress'] as String?)?.trim();
            final windowOwner = (activity?.metadata['windowOwner'] as String?)?.trim();

            final String modeLabel = isSolo
                ? '独看记录中'
                : isTogether
                    ? '一起看中'
                    : (bridgeReachable ? '采集就绪' : '空闲');
            final Color badgeBg = isTogether
                ? colors.statusSuccessSoft
                : isSolo
                    ? colors.accentSoft
                    : colors.celadonWash;
            final Color badgeFg = isTogether
                ? colors.statusSuccess
                : isSolo
                    ? colors.accent
                    : colors.inkQuiet;

            String? detailLine;
            if (isCinema) {
              final parts = <String>[
                if (activeTitle != null) '《$activeTitle》',
                if (activeProgress != null && activeProgress.isNotEmpty) activeProgress,
                if (windowOwner != null && windowOwner.isNotEmpty) windowOwner,
              ];
              if (activity.metadata['hasWindow'] == false && bridgeReachable) {
                detailLine = '暂未检测到视频窗口，可点「选窗口」重新指定';
              } else if (parts.isNotEmpty) {
                detailLine = parts.join(' · ');
              }
            } else if (otherActivityActive) {
              detailLine = '正在进行「${activity.title}」';
            } else if (bridgeReachable) {
              if (detectedTitle != null) {
                final prog = (bridge?.progress ?? '').trim();
                detailLine = '已检测到《$detectedTitle》${prog.isNotEmpty ? ' · $prog' : ''}';
              } else if (bridgeHasWindow == false) {
                detailLine = '暂未检测到视频窗口';
              }
            }

            return Container(
              key: const Key('cinema_console_banner'),
              margin: const EdgeInsets.only(bottom: 10),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
              decoration: BoxDecoration(
                color: isCinema ? colors.celadonWash : colors.letterSurface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(
                  color: isCinema ? colors.accentBorder : colors.hairline,
                ),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(
                        isSolo
                            ? PhosphorIconsLight.eye
                            : PhosphorIconsLight.filmStrip,
                        size: 17,
                        color: colors.inkDeep,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          isCinema && activeTitle != null ? activeTitle : '观影控制台',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      Container(
                        key: const Key('cinema_console_mode_badge'),
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                        decoration: BoxDecoration(
                          color: badgeBg,
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: Text(
                          modeLabel,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w500,
                            color: badgeFg,
                          ),
                        ),
                      ),
                      const SizedBox(width: 2),
                      PopupMenuButton<String>(
                        key: const Key('cinema_console_more_menu_button'),
                        enabled: !_busy,
                        tooltip: '更多伴看操作与设置',
                        padding: EdgeInsets.zero,
                        icon: Icon(
                          PhosphorIconsLight.dotsThree,
                          size: 18,
                          color: colors.inkQuiet,
                        ),
                        iconSize: 18,
                        constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                        onSelected: (action) {
                          if (action == 'pick_window') {
                            unawaited(_pickWindow());
                          } else if (action == 'open_settings') {
                            unawaited(
                              showSettingsDialog(
                                context,
                                controller: widget.controller,
                                initialSection: SettingsSection.toolsDevices,
                              ),
                            );
                          }
                        },
                        itemBuilder: (_) => <PopupMenuEntry<String>>[
                          if (bridgeReachable || isCinema)
                            const PopupMenuItem<String>(
                              value: 'pick_window',
                              child: Row(
                                children: [
                                  Icon(PhosphorIconsLight.appWindow, size: 15),
                                  SizedBox(width: 8),
                                  Text('选择视频窗口', style: TextStyle(fontSize: 13)),
                                ],
                              ),
                            ),
                          if (bridgeReachable || isCinema) const PopupMenuDivider(height: 8),
                          const PopupMenuItem<String>(
                            value: 'open_settings',
                            child: Row(
                              children: [
                                Icon(PhosphorIconsLight.gearSix, size: 15),
                                SizedBox(width: 8),
                                Text('更多伴看设置…', style: TextStyle(fontSize: 13)),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                  if (detailLine != null) ...[
                    const SizedBox(height: 5),
                    Text(
                      detailLine,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        color: (isCinema && activity.metadata['hasWindow'] == false)
                            ? colors.thresholdAmber
                            : colors.inkQuiet,
                        fontFeatures: PsyberTheme.tabularFigures,
                      ),
                    ),
                  ],
                  if (_error != null) ...[
                    const SizedBox(height: 5),
                    Text(
                      _error!,
                      style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                    ),
                  ],
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 8,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      if (!isCinema) ...[
                        OutlinedButton.icon(
                          key: const Key('cinema_console_start_solo_button'),
                          onPressed: (_busy || otherActivityActive)
                              ? null
                              : () => unawaited(_start('solo')),
                          icon: const Icon(PhosphorIconsLight.eye, size: 14),
                          label: const Text('开始独看记录', style: TextStyle(fontSize: 12.5)),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                        ),
                        FilledButton.icon(
                          key: const Key('cinema_console_start_together_button'),
                          onPressed: (_busy || otherActivityActive)
                              ? null
                              : () => unawaited(_start('together')),
                          icon: const Icon(PhosphorIconsLight.filmStrip, size: 14),
                          label: Text(
                            _busy ? '开启中…' : '开始一起看',
                            style: const TextStyle(fontSize: 12.5),
                          ),
                          style: FilledButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                        ),
                      ] else ...[
                        if (isSolo)
                          FilledButton.tonalIcon(
                            key: const Key('cinema_console_switch_mode_button'),
                            onPressed: _busy ? null : () => unawaited(_switchWatchMode('together')),
                            icon: const Icon(PhosphorIconsLight.users, size: 14),
                            label: const Text('切换为一起看', style: TextStyle(fontSize: 12.5)),
                            style: FilledButton.styleFrom(
                              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
                              minimumSize: Size.zero,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            ),
                          )
                        else
                          OutlinedButton.icon(
                            key: const Key('cinema_console_switch_mode_button'),
                            onPressed: _busy ? null : () => unawaited(_switchWatchMode('solo')),
                            icon: const Icon(PhosphorIconsLight.eye, size: 14),
                            label: const Text('转为独看记录', style: TextStyle(fontSize: 12.5)),
                            style: OutlinedButton.styleFrom(
                              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
                              minimumSize: Size.zero,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            ),
                          ),
                        if (isTogether && widget.controller.cinemaOverlay.isSupported)
                          ValueListenableBuilder<bool>(
                            valueListenable: widget.controller.cinemaOverlay.activeNotifier,
                            builder: (context, overlayOn, _) => OutlinedButton.icon(
                              key: const Key('cinema_console_overlay_button'),
                              onPressed: _busy
                                  ? null
                                  : () => unawaited(widget.controller.cinemaOverlay.toggle()),
                              icon: const Icon(PhosphorIconsLight.pictureInPicture, size: 14),
                              label: Text(
                                overlayOn ? '退出悬浮' : '全屏悬浮',
                                style: const TextStyle(fontSize: 12),
                              ),
                              style: OutlinedButton.styleFrom(
                                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                                minimumSize: Size.zero,
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              ),
                            ),
                          ),
                        OutlinedButton(
                          key: const Key('cinema_console_end_button'),
                          onPressed: _busy ? null : () => unawaited(_end()),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text(
                            isSolo ? '结束记录' : '结束伴看',
                            style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                          ),
                        ),
                      ],
                      if ((isCinema && activity.metadata['hasWindow'] == false && bridgeReachable) ||
                          (!isCinema && bridgeReachable && bridgeHasWindow == false))
                        TextButton.icon(
                          key: const Key('cinema_console_pick_window_button'),
                          onPressed: _busy ? null : () => unawaited(_pickWindow()),
                          icon: const Icon(PhosphorIconsLight.appWindow, size: 14),
                          label: const Text('选窗口', style: TextStyle(fontSize: 12)),
                          style: TextButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                        ),
                      OutlinedButton.icon(
                        key: const Key('cinema_console_openlist_button'),
                        onPressed: _busy ? null : () => unawaited(_openOpenListLibrary()),
                        icon: const Icon(PhosphorIconsLight.hardDrives, size: 14),
                        label: const Text('片库', style: TextStyle(fontSize: 12.5)),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            );
          },
        );
      },
    );
  }
}
