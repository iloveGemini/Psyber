import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/media/image_picker.dart';
import '../../../core/models/models.dart';
import '../../../core/state/app_controller.dart';
import '../../../shared/theme.dart';
import '../../activities/cinema_character_proposals.dart';
import '../../hub/book_reader_page.dart';
import '../../hub/hub_models.dart';
import '../../hub/living_space_pages.dart';
import '../../hub/openlist_library_sheet.dart';
import '../../settings/settings_panel.dart';
import '../../space/desk_page.dart';
import 'dual_status_card.dart';

/// 五生活空间一级导航目标（Spec 12 §2.1：对话 / 书桌 / 书架 / 唱片机 / 影院）。
enum RoomNavDestination {
  chat,
  desk,
  bookshelf,
  turntable,
  cinema,
}

/// 左区面板正文：复用于窄屏遮罩抽屉与宽屏可折叠侧边栏。
class LeftArchivePanelContent extends StatefulWidget {
  const LeftArchivePanelContent({
    super.key,
    required this.controller,
    required this.onOpenSettings,
    this.onOpenModelSettings,
    this.isSidebar = false,
    this.onCollapse,
    this.imagePicker,
    this.activeDestination,
    this.onSelectDestination,
  });

  final AppController controller;
  final VoidCallback onOpenSettings;
  final VoidCallback? onOpenModelSettings;
  final bool isSidebar;
  final VoidCallback? onCollapse;
  final ImageFilePicker? imagePicker;
  final RoomNavDestination? activeDestination;
  final ValueChanged<RoomNavDestination>? onSelectDestination;

  @override
  State<LeftArchivePanelContent> createState() => _LeftArchivePanelContentState();
}

class _LeftArchivePanelContentState extends State<LeftArchivePanelContent> {
  final GlobalKey _appearanceAnchorKey = GlobalKey();

  void _navigateTo(BuildContext context, RoomNavDestination dest) {
    if (widget.onSelectDestination != null) {
      if (!widget.isSidebar) {
        Navigator.of(context).pop();
      }
      widget.onSelectDestination!(dest);
      return;
    }
    final navigator = Navigator.of(context);
    if (!widget.isSidebar) {
      navigator.pop();
    }
    switch (dest) {
      case RoomNavDestination.chat:
        return;
      case RoomNavDestination.desk:
        unawaited(
          navigator.push<void>(
            MaterialPageRoute<void>(
              builder: (_) => DeskPage(controller: widget.controller),
            ),
          ),
        );
      case RoomNavDestination.bookshelf:
        unawaited(
          navigator.push<void>(
            MaterialPageRoute<void>(
              builder: (_) => BookshelfPage(controller: widget.controller),
            ),
          ),
        );
      case RoomNavDestination.turntable:
        unawaited(
          navigator.push<void>(
            MaterialPageRoute<void>(
              builder: (_) => TurntablePage(controller: widget.controller),
            ),
          ),
        );
      case RoomNavDestination.cinema:
        unawaited(
          navigator.push<void>(
            MaterialPageRoute<void>(
              builder: (_) => CinemaPage(controller: widget.controller),
            ),
          ),
        );
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
    final isRoomShellMode = widget.onSelectDestination != null;
    final controller = widget.controller;
    final isSidebar = widget.isSidebar;
    final onCollapse = widget.onCollapse;
    final imagePicker = widget.imagePicker;
    final activeDestination = widget.activeDestination;
    final onOpenSettings = widget.onOpenSettings;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: EdgeInsets.fromLTRB(
            20,
            (isSidebar && isMacOs) ? 38 : 16,
            12,
            10,
          ),
          child: Row(
            children: [
              Icon(
                isRoomShellMode
                    ? PhosphorIconsLight.houseLine
                    : PhosphorIconsLight.archiveBox,
                size: 19,
                color: colors.inkDeep,
              ),
              const SizedBox(width: 8),
              Text(
                isRoomShellMode ? '静室' : '抽屉与档案',
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 17,
                  fontWeight: FontWeight.w500,
                  color: colors.inkDeep,
                ),
              ),
              const Spacer(),
              if (!isSidebar || onCollapse != null)
                IconButton(
                  key: isSidebar ? const Key('left_drawer_button') : null,
                  icon: Icon(
                    isSidebar ? PhosphorIconsLight.sidebarSimple : PhosphorIconsLight.x,
                    size: 18,
                  ),
                  tooltip: isSidebar ? '收起侧边栏' : '关闭抽屉',
                  onPressed: isSidebar ? onCollapse : () => Navigator.of(context).pop(),
                ),
            ],
          ),
        ),
        DualStatusCard(
          controller: controller,
          imagePicker: imagePicker,
          onOpenModelSettings: widget.onOpenModelSettings == null
              ? null
              : () {
                  if (!isSidebar) {
                    Navigator.of(context).pop();
                  }
                  widget.onOpenModelSettings!();
                },
        ),
        Divider(height: 1, color: colors.hairline.withValues(alpha: 0.7)),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 12),
            children: [
              if (isRoomShellMode) ...[
                _SidebarNavTile(
                  key: const Key('nav_chat_entry'),
                  icon: PhosphorIconsLight.chatCircle,
                  label: '对话',
                  selected: activeDestination == RoomNavDestination.chat,
                  onTap: () => _navigateTo(context, RoomNavDestination.chat),
                ),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                  child: Divider(
                    height: 1,
                    color: colors.hairline.withValues(alpha: 0.55),
                  ),
                ),
              ],
              ListenableBuilder(
                listenable: Listenable.merge(<Listenable>[
                  controller.deskUnseenCountNotifier,
                  controller.pendingIncomingDrawerRequestCountNotifier,
                ]),
                builder: (context, _) {
                  final deskBadge = controller.deskUnseenCountNotifier.value +
                      controller.pendingIncomingDrawerRequestCountNotifier.value;
                  return _SidebarNavTile(
                    key: const Key('open_desk_entry'),
                    icon: PhosphorIconsLight.desk,
                    iconColor: colors.accent,
                    label: '书桌',
                    badgeCount: deskBadge,
                    selected: activeDestination == RoomNavDestination.desk,
                    onTap: () => _navigateTo(context, RoomNavDestination.desk),
                  );
                },
              ),
              ValueListenableBuilder<SettingsSnapshot?>(
                valueListenable: controller.settingsNotifier,
                builder: (context, settings, _) {
                  if (settings != null && !settings.hubEnabled) {
                    return const SizedBox.shrink();
                  }
                  return Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      ValueListenableBuilder<int>(
                        valueListenable: controller.bookUnseenCountNotifier,
                        builder: (context, bookUnseen, _) => _SidebarNavTile(
                          key: const Key('open_bookshelf_entry'),
                          icon: PhosphorIconsLight.bookOpenText,
                          iconColor: colors.accent,
                          label: '书架',
                          badgeCount: bookUnseen,
                          selected: activeDestination == RoomNavDestination.bookshelf,
                          onTap: () => _navigateTo(context, RoomNavDestination.bookshelf),
                        ),
                      ),
                      ListenableBuilder(
                        listenable: Listenable.merge([
                          controller.musicUnseenCountNotifier,
                          controller.musicController,
                        ]),
                        builder: (context, _) => _SidebarNavTile(
                          key: const Key('open_turntable_entry'),
                          icon: PhosphorIconsLight.vinylRecord,
                          iconColor: colors.accent,
                          label: '唱片机',
                          badgeCount: controller.musicUnseenCountNotifier.value,
                          activeIndicator: controller.musicController.isPlaying,
                          selected: activeDestination == RoomNavDestination.turntable,
                          onTap: () => _navigateTo(context, RoomNavDestination.turntable),
                        ),
                      ),
                      ValueListenableBuilder<int>(
                        valueListenable: controller.screenUnseenCountNotifier,
                        builder: (context, screenUnseen, _) => _SidebarNavTile(
                          key: const Key('open_cinema_entry'),
                          icon: PhosphorIconsLight.filmSlate,
                          iconColor: colors.accent,
                          label: '影院',
                          badgeCount: screenUnseen,
                          selected: activeDestination == RoomNavDestination.cinema,
                          onTap: () => _navigateTo(context, RoomNavDestination.cinema),
                        ),
                      ),
                    ],
                  );
                },
              ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline.withValues(alpha: 0.7)),
        Material(
          color: Colors.transparent,
          child: Padding(
            padding: EdgeInsets.fromLTRB(
              10,
              8,
              10,
              isSidebar
                  ? 8.0
                  : (() {
                      final bottomSafe = MediaQuery.paddingOf(context).bottom;
                      return bottomSafe > 0
                          ? math.max(bottomSafe - 10.0, 12.0)
                          : 12.0;
                    })(),
            ),
            child: Row(
              children: [
                IconButton(
                  key: const Key('settings_button'),
                  tooltip: '偏好与设置 (⌘,)',
                  icon: Icon(
                    PhosphorIconsLight.gearSix,
                    size: 18,
                    color: colors.inkQuiet,
                  ),
                  constraints: const BoxConstraints.tightFor(width: 34, height: 34),
                  style: IconButton.styleFrom(
                    minimumSize: const Size(34, 34),
                    fixedSize: const Size(34, 34),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  padding: EdgeInsets.zero,
                  onPressed: () {
                    if (!isSidebar) {
                      Navigator.of(context).pop();
                    }
                    onOpenSettings();
                  },
                ),
                const SizedBox(width: 4),
                IconButton(
                  key: const Key('music_drawer_button'),
                  tooltip: '打开唱片机',
                  icon: Icon(
                    PhosphorIconsLight.vinylRecord,
                    size: 18,
                    color: colors.inkQuiet,
                  ),
                  constraints: const BoxConstraints.tightFor(width: 34, height: 34),
                  style: IconButton.styleFrom(
                    minimumSize: const Size(34, 34),
                    fixedSize: const Size(34, 34),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  padding: EdgeInsets.zero,
                  onPressed: () {
                    _navigateTo(context, RoomNavDestination.turntable);
                  },
                ),
                const Spacer(),
                if (!isSidebar)
                  _InlineThemeModeToggle(controller: controller)
                else
                  KeyedSubtree(
                    key: _appearanceAnchorKey,
                    child: ValueListenableBuilder<ThemeMode>(
                      valueListenable: controller.themeModeNotifier,
                      builder: (context, mode, _) {
                        final icon = switch (mode) {
                          ThemeMode.light => PhosphorIconsLight.sun,
                          ThemeMode.dark => PhosphorIconsLight.moon,
                          ThemeMode.system => PhosphorIconsLight.circleHalf,
                        };
                        return IconButton(
                          key: const Key('quick_appearance_button'),
                          tooltip: '外观主题',
                          icon: Icon(icon, size: 18, color: colors.inkQuiet),
                          constraints: const BoxConstraints.tightFor(width: 34, height: 34),
                          style: IconButton.styleFrom(
                            minimumSize: const Size(34, 34),
                            fixedSize: const Size(34, 34),
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          padding: EdgeInsets.zero,
                          onPressed: () {
                            unawaited(
                              showAppearancePopover(
                                context,
                                anchorKey: _appearanceAnchorKey,
                                controller: controller,
                              ),
                            );
                          },
                        );
                      },
                    ),
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// 移动端抽屉底部内联三态外观切换（跟随系统 / 暖纸白 / 曜夜暖黑），原地点击立即生效。
class _InlineThemeModeToggle extends StatelessWidget {
  const _InlineThemeModeToggle({required this.controller});

  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ValueListenableBuilder<ThemeMode>(
      valueListenable: controller.themeModeNotifier,
      builder: (context, currentMode, _) {
        Widget buildSegment({
          required Key key,
          required ThemeMode mode,
          required IconData icon,
          required String tooltip,
        }) {
          final selected = currentMode == mode;
          return Tooltip(
            message: tooltip,
            child: InkWell(
              key: key,
              borderRadius: BorderRadius.circular(8),
              onTap: () => controller.setThemeMode(mode),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 140),
                curve: Curves.easeOut,
                width: 30,
                height: 28,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: selected ? colors.letterSurface : Colors.transparent,
                  borderRadius: BorderRadius.circular(8),
                  boxShadow: selected
                      ? [
                          BoxShadow(
                            color: Colors.black.withValues(
                              alpha: colors.isDark ? 0.24 : 0.06,
                            ),
                            blurRadius: 4,
                            offset: const Offset(0, 1),
                          ),
                        ]
                      : null,
                ),
                child: Icon(
                  icon,
                  size: 15,
                  color: selected ? colors.inkDeep : colors.inkQuiet,
                ),
              ),
            ),
          );
        }

        return Container(
          key: const Key('quick_appearance_button'),
          padding: const EdgeInsets.all(2.5),
          decoration: BoxDecoration(
            color: colors.celadonWash,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              buildSegment(
                key: const Key('theme_mode_system'),
                mode: ThemeMode.system,
                icon: PhosphorIconsLight.circleHalf,
                tooltip: '跟随系统',
              ),
              buildSegment(
                key: const Key('theme_mode_light'),
                mode: ThemeMode.light,
                icon: PhosphorIconsLight.sun,
                tooltip: '暖纸白',
              ),
              buildSegment(
                key: const Key('theme_mode_dark'),
                mode: ThemeMode.dark,
                icon: PhosphorIconsLight.moon,
                tooltip: '曜夜暖黑',
              ),
            ],
          ),
        );
      },
    );
  }
}

/// 移动端左侧滑出抽屉：与桌面侧边栏同构，承接双人状态、全部空间直达与设置/唱片/外观。
class LeftArchiveDrawer extends StatelessWidget {
  const LeftArchiveDrawer({
    super.key,
    required this.controller,
    required this.onOpenSettings,
    this.onOpenModelSettings,
    this.imagePicker,
    this.activeDestination,
    this.onSelectDestination,
  });

  final AppController controller;
  final VoidCallback onOpenSettings;
  final VoidCallback? onOpenModelSettings;
  final ImageFilePicker? imagePicker;
  final RoomNavDestination? activeDestination;
  final ValueChanged<RoomNavDestination>? onSelectDestination;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    const drawerRadius = BorderRadius.only(
      topRight: Radius.circular(18),
      bottomRight: Radius.circular(18),
    );

    return Drawer(
      key: const Key('mobile_left_drawer'),
      width: 284,
      backgroundColor: colors.mineralCanvas,
      shape: const RoundedRectangleBorder(borderRadius: drawerRadius),
      child: ClipRRect(
        borderRadius: drawerRadius,
        child: SafeArea(
          bottom: false,
          child: LeftArchivePanelContent(
            controller: controller,
            onOpenSettings: onOpenSettings,
            onOpenModelSettings: onOpenModelSettings,
            imagePicker: imagePicker,
            activeDestination: activeDestination,
            onSelectDestination: onSelectDestination,
          ),
        ),
      ),
    );
  }
}

/// 宽屏无遮罩左侧边栏（248px，极细右边框区分主阅读空间）。
class LeftArchiveSidebar extends StatelessWidget {
  const LeftArchiveSidebar({
    super.key,
    required this.controller,
    required this.onOpenSettings,
    this.onOpenModelSettings,
    required this.onCollapse,
    this.imagePicker,
    this.activeDestination,
    this.onSelectDestination,
  });

  final AppController controller;
  final VoidCallback onOpenSettings;
  final VoidCallback? onOpenModelSettings;
  final VoidCallback onCollapse;
  final ImageFilePicker? imagePicker;
  final RoomNavDestination? activeDestination;
  final ValueChanged<RoomNavDestination>? onSelectDestination;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    return Container(
      key: const Key('desktop_left_sidebar'),
      width: 248,
      decoration: BoxDecoration(
        border: Border(right: BorderSide(color: colors.hairline)),
      ),
      child: Material(
        color: colors.mineralCanvas,
        child: SafeArea(
          child: LeftArchivePanelContent(
            controller: controller,
            onOpenSettings: onOpenSettings,
            onOpenModelSettings: onOpenModelSettings,
            isSidebar: true,
            onCollapse: onCollapse,
            imagePicker: imagePicker,
            activeDestination: activeDestination,
            onSelectDestination: onSelectDestination,
          ),
        ),
      ),
    );
  }
}

class _SidebarNavTile extends StatelessWidget {
  const _SidebarNavTile({
    super.key,
    required this.icon,
    required this.label,
    required this.selected,
    required this.onTap,
    this.iconColor,
    this.badgeCount = 0,
    this.activeIndicator = false,
  });

  final IconData icon;
  final String label;
  final bool selected;
  final VoidCallback onTap;
  final Color? iconColor;
  final int badgeCount;
  final bool activeIndicator;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final effectiveIconColor = selected
        ? colors.inkDeep
        : (iconColor ?? colors.inkQuiet);
    return Padding(
      padding: const EdgeInsets.only(bottom: 3),
      child: Material(
        color: selected ? colors.accentSoft : Colors.transparent,
        borderRadius: BorderRadius.circular(10),
        child: InkWell(
          borderRadius: BorderRadius.circular(10),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: 12,
              vertical: 9,
            ),
            child: Row(
              children: [
                Icon(icon, size: 17, color: effectiveIconColor),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    label,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                      color: selected ? colors.inkDeep : colors.inkDeep.withValues(alpha: 0.84),
                    ),
                  ),
                ),
                if (activeIndicator)
                  Padding(
                    padding: EdgeInsets.only(right: badgeCount > 0 ? 6 : 0),
                    child: Container(
                      key: const Key('turntable_nav_playing_dot'),
                      width: 6.5,
                      height: 6.5,
                      decoration: BoxDecoration(
                        color: colors.statusSuccess,
                        shape: BoxShape.circle,
                      ),
                    ),
                  ),
                if (badgeCount > 0)
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    decoration: BoxDecoration(
                      color: colors.thresholdAmberSoft,
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      '$badgeCount',
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.thresholdAmber,
                        fontWeight: FontWeight.w600,
                      ),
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

/// 常用活动卡片主体：复用于窄屏右抽屉与桌面端就近弹出的轻量 Popover。
class ActivityCardBody extends StatefulWidget {
  const ActivityCardBody({
    super.key,
    required this.controller,
    required this.onAfterEnd,
  });

  final AppController controller;
  final VoidCallback onAfterEnd;

  @override
  State<ActivityCardBody> createState() => _ActivityCardBodyState();
}

/// 供「影院控制台」与「最近活动」共用的视频窗口选择弹窗。
Future<void> showCinemaWindowPicker(
  BuildContext context,
  AppController controller,
) async {
  final initialData = await controller.listCinemaWindows();
  if (!context.mounted) return;
  final selected = await showDialog<int>(
    context: context,
    builder: (ctx) => _CinemaWindowPickerDialog(
      initialData: initialData,
      onRefresh: controller.listCinemaWindows,
    ),
  );
  if (selected == null) return;
  await controller.selectCinemaWindow(selected);
}

class _ActivityCardBodyState extends State<ActivityCardBody> {
  bool _busy = false;
  String? _error;
  List<HubItemSummary> _watchableScreens = const <HubItemSummary>[];
  Timer? _hubRefreshTimer;
  bool _loadingRecentScreen = false;
  bool _pendingRecentReload = false;

  @override
  void initState() {
    super.initState();
    widget.controller.hubRevisionNotifier.addListener(_scheduleLoadRecentWatchableScreen);
    unawaited(widget.controller.refreshCinemaBridgeStatus());
    unawaited(widget.controller.refreshCinemaCharacters());
    unawaited(_loadRecentWatchableScreen());
  }

  @override
  void dispose() {
    _hubRefreshTimer?.cancel();
    widget.controller.hubRevisionNotifier.removeListener(_scheduleLoadRecentWatchableScreen);
    super.dispose();
  }

  void _scheduleLoadRecentWatchableScreen() {
    _hubRefreshTimer?.cancel();
    _hubRefreshTimer = Timer(const Duration(milliseconds: 250), () {
      if (!mounted) return;
      unawaited(_loadRecentWatchableScreen());
    });
  }

  Future<void> _loadRecentWatchableScreen() async {
    if (_loadingRecentScreen) {
      _pendingRecentReload = true;
      return;
    }
    _loadingRecentScreen = true;
    try {
      final list = await widget.controller.listHubItems(kind: 'screen', status: 'doing');
      if (!mounted) return;
      final hits = list
          .where((item) => item.item.watchSource?.canLaunch == true)
          .toList(growable: false);
      setState(() => _watchableScreens = hits);
    } catch (_) {
      // 忽略次级推荐加载失败
    } finally {
      _loadingRecentScreen = false;
      if (_pendingRecentReload && mounted) {
        _pendingRecentReload = false;
        unawaited(_loadRecentWatchableScreen());
      }
    }
  }

  HubItemSummary? _resolveFeaturedScreen({
    required bool isActive,
    String? activeTitle,
    String? detectedTitle,
  }) {
    if (_watchableScreens.isEmpty) return null;
    if (!isActive) return _watchableScreens.first;
    final candidates = <String>[
      if (activeTitle != null && activeTitle.trim().isNotEmpty) activeTitle.trim().toLowerCase(),
      if (detectedTitle != null && detectedTitle.trim().isNotEmpty)
        detectedTitle.trim().toLowerCase(),
    ];
    if (candidates.isEmpty) return null;
    for (final s in _watchableScreens) {
      final itemTitle = s.item.title.trim().toLowerCase();
      if (itemTitle.isEmpty) continue;
      if (candidates.contains(itemTitle)) {
        return s;
      }
    }
    HubItemSummary? bestFuzzy;
    var bestLen = -1;
    for (final c in candidates) {
      if (c.length < 2) continue;
      for (final s in _watchableScreens) {
        final itemTitle = s.item.title.trim().toLowerCase();
        if (itemTitle.length < 2) continue;
        if (c.contains(itemTitle) || itemTitle.contains(c)) {
          // 同为子串命中时优先最长剧名，避免短名剧截胡长名剧（如《爱情》抢配《爱情公寓》）
          if (itemTitle.length > bestLen) {
            bestLen = itemTitle.length;
            bestFuzzy = s;
          }
        }
      }
      if (bestFuzzy != null) return bestFuzzy;
    }
    return null;
  }

  String? _formatEpisodeHint(HubItemSummary summary) {
    final progress = summary.userParticipant?.progressLabel?.trim();
    if (progress != null && progress.isNotEmpty) return progress;
    final lastFile = summary.item.watchSource?.openlistLastFile?.trim();
    if (lastFile == null || lastFile.isEmpty) return null;
    final slashIdx = lastFile.lastIndexOf('/');
    final base = slashIdx >= 0 ? lastFile.substring(slashIdx + 1) : lastFile;
    final noExt = base.replaceFirst(RegExp(r'\.[A-Za-z0-9]{2,5}$'), '');
    final epMatch = RegExp(r'(S\d+E\d+|E\d+|第\s*\d+\s*[集话期])', caseSensitive: false)
        .firstMatch(noExt);
    if (epMatch != null) return epMatch.group(1);
    return noExt.isEmpty ? null : noExt;
  }

  Future<void> _launchQuickWatch(HubItemSummary summary, {required String mode}) async {
    if (_busy) return;
    final ws = summary.item.watchSource;
    if (ws == null || !ws.canLaunch) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final res = await widget.controller.launchHubWatchSource(
        summary.item,
        startCinemaMode: mode,
      );
      if (!mounted) return;
      final warning = res.warning?.trim() ?? '';
      if (res.ok) {
        if (warning.isNotEmpty) {
          // 播放器已拉起但开启伴看模式失败时保留抽屉并展示警告，避免静默吞错
          setState(() => _error = warning);
        } else {
          widget.onAfterEnd();
        }
      } else if (res.message != null && res.message!.isNotEmpty) {
        setState(() => _error = res.message);
      }
    } catch (e) {
      if (mounted) setState(() => _error = '启动观看失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _playNextEpisode(HubItemSummary summary, {required String mode}) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final playback = await widget.controller.resolveHubOpenListPlayback(
        itemId: summary.item.id,
        recordLastFile: false,
      );
      if (!mounted) return;
      final episodes = playback?.episodes ?? const <HubOpenListEpisode>[];
      if (episodes.isEmpty) {
        setState(() => _error = '未找到可播放剧集，可点「选集」查看');
        return;
      }
      final currentPath = (playback?.filePath.trim().isNotEmpty == true)
          ? playback!.filePath.trim()
          : (summary.item.watchSource?.openlistLastFile?.trim() ?? '');
      final currentIdx = currentPath.isEmpty
          ? -1
          : episodes.indexWhere((ep) => ep.path.trim() == currentPath);
      if (currentPath.isNotEmpty && currentIdx < 0) {
        setState(() => _error = '未定位到当前集数，请点「选集」确认');
        return;
      }
      if (currentIdx >= 0 && currentIdx + 1 >= episodes.length) {
        setState(() => _error = '已经是最后一集了');
        return;
      }
      final nextEp = currentIdx >= 0 ? episodes[currentIdx + 1] : episodes.first;
      final res = await widget.controller.launchHubWatchSource(
        summary.item,
        episodePath: nextEp.path,
        startCinemaMode: mode,
      );
      if (!mounted) return;
      if (!res.ok) {
        setState(() => _error = res.message ?? '切换下一集失败');
      } else {
        final warning = res.warning?.trim() ?? '';
        if (warning.isNotEmpty) {
          setState(() => _error = warning);
        }
        unawaited(_loadRecentWatchableScreen());
      }
    } catch (e) {
      if (mounted) setState(() => _error = '切换下一集失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openEpisodePicker(
    HubItemSummary summary, {
    required String initialLaunchMode,
  }) async {
    await showOpenListEpisodePickerDialog(
      context,
      widget.controller,
      summary.item,
      initialLaunchMode: initialLaunchMode,
    );
    if (mounted) {
      unawaited(_loadRecentWatchableScreen());
    }
  }

  Future<void> _handleStart({String mode = 'together'}) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final result = await widget.controller.startCinemaActivity(mode: mode);
      if (!mounted) return;
      final bridge = result?.bridge;
      final failedAutoBridge =
          bridge != null && !bridge.reachable && (bridge.error?.isNotEmpty ?? false);
      if (failedAutoBridge) {
        // 保留弹窗让用户直接看到自启失败原因（stderr/退出码/超时），不静默关窗
        setState(() => _error = null);
      } else {
        widget.onAfterEnd();
      }
    } catch (e) {
      if (mounted) {
        setState(() => _error = '开启失败：$e');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _handleSwitchWatchMode(String nextMode) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.setCinemaWatchMode(nextMode);
    } catch (e) {
      if (mounted) {
        setState(() => _error = '切换模式失败：$e');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _handleEnd() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.endActiveCinema();
      if (mounted) {
        widget.onAfterEnd();
      }
    } catch (e) {
      if (mounted) {
        setState(() => _error = '结束失败：$e');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _handleDeleteCharacter(CinemaCharacterItem character) async {
    if (_busy) return;
    setState(() => _error = null);
    try {
      await widget.controller.deleteCinemaCharacter(
        character.name,
        drama: character.drama,
      );
    } catch (e) {
      if (mounted) {
        setState(() => _error = '移除角色「${character.name}」失败：$e');
      }
    }
  }

  Future<void> _showWindowPicker() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    CinemaWindowList initialData = const CinemaWindowList();
    try {
      initialData = await widget.controller.listCinemaWindows();
    } catch (e) {
      if (mounted) setState(() => _error = '获取窗口列表失败：$e');
      if (mounted) setState(() => _busy = false);
      return;
    }
    if (!mounted) return;
    setState(() => _busy = false);

    final selected = await showDialog<int>(
      context: context,
      builder: (ctx) => _CinemaWindowPickerDialog(
        initialData: initialData,
        onRefresh: widget.controller.listCinemaWindows,
      ),
    );
    if (selected == null || !mounted) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.selectCinemaWindow(selected);
    } catch (e) {
      if (mounted) setState(() => _error = '切换窗口失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _setCinemaMode(String next) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.setCinemaMode(next);
    } catch (e) {
      if (mounted) setState(() => _error = '切换模式失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _openCinemaSettings() {
    final rootNavigator = Navigator.of(context, rootNavigator: true);
    widget.onAfterEnd();
    unawaited(
      showSettingsDialog(
        rootNavigator.context,
        controller: widget.controller,
        initialSection: SettingsSection.toolsDevices,
      ),
    );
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
            return ValueListenableBuilder<SettingsSnapshot?>(
              valueListenable: widget.controller.settingsNotifier,
              builder: (context, settings, _) {
                final isActive = activity != null && activity.isCinema;
                final isSolo = activity?.isSoloCinema == true;
                final isTogether = activity?.isTogetherCinema == true;
                final bridgeReachable = bridge?.reachable == true;
                final canAutoStart = bridge?.canAutoStart == true;
                final bridgeError = (bridge?.error ?? '').trim();
                final metaHasRelay =
                    activity != null && activity.metadata.containsKey('relaySegmentsCount');
                final relaySegmentsCount = metaHasRelay
                    ? ((activity.metadata['relaySegmentsCount'] as num?)?.toInt() ?? 0)
                    : (bridge?.relaySegmentsCount ?? 0);
                final bridgeHasWindow = bridge?.hasWindow;
                // 与服务端 server/src/extensions/hub/types.ts 的 PLACEHOLDER_TITLES 保持同步
                const placeholderTitles = <String>{
                  '一起看视频',
                  '一起看',
                  '独看记录',
                  '视频',
                  '未命名',
                  '默认剧集',
                  '视频伴看',
                };
                String? nonPlaceholder(String? raw) {
                  final clean = raw?.trim() ?? '';
                  if (clean.isEmpty || placeholderTitles.contains(clean)) {
                    return null;
                  }
                  return clean;
                }
                final detectedTitle = bridgeHasWindow == false
                    ? null
                    : (nonPlaceholder(bridge?.activeDrama) ??
                        nonPlaceholder(bridge?.episodeTitle));
                final activeCleanTitle = isActive ? nonPlaceholder(activity.title) : null;
                final String? statusBadge = isSolo
                    ? '独看记录中'
                    : isTogether
                        ? '伴看进行中'
                        : (bridgeReachable
                            ? '采集就绪'
                            : (canAutoStart ? null : '待启动'));
                final activeProgress = (activity?.metadata['progress'] as String?)?.trim();
                final mode =
                    (activity?.metadata['contentMode'] as String?) ?? bridge?.contentMode ?? 'drama';
                final rawOverride =
                    (activity?.metadata['contentModeOverride'] as String?) ??
                        bridge?.contentModeOverride ??
                        'auto';
                final modeOverride = (rawOverride == 'drama' || rawOverride == 'variety')
                    ? rawOverride
                    : 'auto';
                final showInlinePickWindow = (isActive &&
                        bridgeReachable &&
                        activity.metadata['hasWindow'] == false) ||
                    (!isActive && bridgeReachable && bridgeHasWindow == false);

                final featuredScreen = _resolveFeaturedScreen(
                  isActive: isActive,
                  activeTitle: activeCleanTitle,
                  detectedTitle: detectedTitle,
                );
                final featuredWs = featuredScreen?.item.watchSource;
                final featuredIsOpenListSeries =
                    featuredWs != null && featuredWs.isOpenList && featuredWs.openlistIsDir;
                final showQuickWatchCard = featuredScreen != null &&
                    (!isActive || featuredIsOpenListSeries);

                String? subtitle;
                if (isActive) {
                  final title = activity.title.isEmpty
                      ? (isSolo ? '独看记录' : '伴看视频')
                      : activity.title;
                  final parts = <String>[
                    isSolo ? '正在独看记录：$title' : '正在一起看：$title',
                    if (activeProgress != null && activeProgress.isNotEmpty) activeProgress,
                    if (!isSolo && relaySegmentsCount > 0) '已暂存 $relaySegmentsCount 段前情',
                  ];
                  subtitle = parts.join(' · ');
                } else if (bridgeReachable) {
                  subtitle = detectedTitle != null
                      ? '已检测到《$detectedTitle》${bridge?.progress?.isNotEmpty == true ? ' · ${bridge!.progress}' : ''}'
                      : (bridgeHasWindow == false ? '暂未检测到视频窗口' : null);
                } else if (canAutoStart) {
                  subtitle = null;
                } else {
                  subtitle = '当前平台暂不支持内置伴看采集引擎';
                }

                return Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: isActive ? colors.celadonWash : colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(
                      color: isActive ? colors.accentBorder : colors.hairline,
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Icon(PhosphorIconsLight.filmStrip, size: 18, color: colors.inkDeep),
                          const SizedBox(width: 8),
                          const Expanded(
                            child: Text(
                              '放映伴看',
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          ),
                          if (statusBadge != null)
                            Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 7,
                                vertical: 2,
                              ),
                              decoration: BoxDecoration(
                                color: (isActive || bridgeReachable)
                                    ? colors.statusSuccessSoft
                                    : colors.letterSurface,
                                borderRadius: BorderRadius.circular(6),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Text(
                                statusBadge,
                                style: TextStyle(
                                  fontSize: 11,
                                  fontWeight: FontWeight.w500,
                                  color: (isActive || bridgeReachable)
                                      ? colors.statusSuccess
                                      : colors.inkQuiet,
                                ),
                              ),
                            ),
                          const SizedBox(width: 2),
                          PopupMenuButton<String>(
                            key: const Key('cinema_card_more_menu_button'),
                            enabled: !_busy,
                            tooltip: '更多伴看操作与设置',
                            padding: EdgeInsets.zero,
                            icon: Icon(
                              PhosphorIconsLight.dotsThree,
                              size: 18,
                              color: colors.inkQuiet,
                            ),
                            iconSize: 18,
                            constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                            onSelected: (action) {
                              if (action == 'pick_window') {
                                unawaited(_showWindowPicker());
                              } else if (action == 'mode_auto') {
                                unawaited(_setCinemaMode('auto'));
                              } else if (action == 'mode_drama') {
                                unawaited(_setCinemaMode('drama'));
                              } else if (action == 'mode_variety') {
                                unawaited(_setCinemaMode('variety'));
                              } else if (action == 'open_settings') {
                                _openCinemaSettings();
                              }
                            },
                            itemBuilder: (_) => <PopupMenuEntry<String>>[
                              if (bridgeReachable || isActive)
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
                              if (isActive) ...[
                                const PopupMenuDivider(height: 8),
                                PopupMenuItem<String>(
                                  value: 'mode_auto',
                                  child: Row(
                                    children: [
                                      Icon(
                                        modeOverride == 'auto'
                                            ? PhosphorIconsLight.check
                                            : PhosphorIconsLight.magicWand,
                                        size: 15,
                                      ),
                                      const SizedBox(width: 8),
                                      Text(
                                        '自动识别（当前：${mode == 'variety' ? '综艺' : '影视'}）',
                                        style: const TextStyle(fontSize: 13),
                                      ),
                                    ],
                                  ),
                                ),
                                PopupMenuItem<String>(
                                  value: 'mode_drama',
                                  child: Row(
                                    children: [
                                      Icon(
                                        modeOverride == 'drama'
                                            ? PhosphorIconsLight.check
                                            : PhosphorIconsLight.filmStrip,
                                        size: 15,
                                      ),
                                      const SizedBox(width: 8),
                                      const Text('锁定影视模式', style: TextStyle(fontSize: 13)),
                                    ],
                                  ),
                                ),
                                PopupMenuItem<String>(
                                  value: 'mode_variety',
                                  child: Row(
                                    children: [
                                      Icon(
                                        modeOverride == 'variety'
                                            ? PhosphorIconsLight.check
                                            : PhosphorIconsLight.sparkle,
                                        size: 15,
                                      ),
                                      const SizedBox(width: 8),
                                      const Text('锁定综艺模式', style: TextStyle(fontSize: 13)),
                                    ],
                                  ),
                                ),
                              ],
                              if (bridgeReachable || isActive)
                                const PopupMenuDivider(height: 8),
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
                      if (subtitle != null) ...[
                        const SizedBox(height: 6),
                        Text(
                          subtitle,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.inkQuiet,
                            height: 1.4,
                          ),
                        ),
                      ],
                      if (_error != null) ...[
                        const SizedBox(height: 6),
                        Text(
                          _error!,
                          style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                        ),
                      ] else if (isActive &&
                          (!bridgeReachable || activity.metadata['bridgeConnected'] == false) &&
                          bridgeError.isNotEmpty) ...[
                        const SizedBox(height: 6),
                        Text(
                          bridgeError,
                          style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                        ),
                      ] else if (isActive &&
                          bridgeReachable &&
                          activity.metadata['hasWindow'] == false) ...[
                        const SizedBox(height: 6),
                        Text(
                          '暂未检测到视频窗口，画面与台词暂停更新（可点「选窗口」重新指定）',
                          style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                        ),
                      ],
                      if (isTogether && widget.controller.cinemaOverlay.isSupported) ...[
                        const SizedBox(height: 8),
                        ValueListenableBuilder<bool>(
                          valueListenable: widget.controller.cinemaOverlay.activeNotifier,
                          builder: (context, overlayOn, _) => ValueListenableBuilder<String>(
                            valueListenable:
                                widget.controller.cinemaOverlay.hotkeyLabelNotifier,
                            builder: (context, hotkeyLabel, _) => Row(
                              children: [
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        '全屏影院悬浮窗',
                                        style: TextStyle(
                                          fontSize: 12,
                                          fontWeight: FontWeight.w500,
                                          color: colors.inkDeep,
                                        ),
                                      ),
                                      Text(
                                        '$hotkeyLabel 呼出',
                                        style: TextStyle(
                                          fontSize: 10.5,
                                          color: colors.inkQuiet,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                                SizedBox(
                                  height: 26,
                                  child: Transform.scale(
                                    scale: 0.78,
                                    alignment: Alignment.centerRight,
                                    child: Switch.adaptive(
                                      key: const Key('cinema_card_overlay_switch'),
                                      value: overlayOn,
                                      onChanged: _busy
                                          ? null
                                          : (v) => unawaited(
                                                widget.controller.cinemaOverlay
                                                    .setEnabled(v),
                                              ),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ],
                      if (showQuickWatchCard) ...[
                        const SizedBox(height: 10),
                        Container(
                          key: const Key('recent_screen_quick_watch'),
                          padding: const EdgeInsets.all(10),
                          decoration: BoxDecoration(
                            color: colors.letterSurface,
                            borderRadius: BorderRadius.circular(8),
                            border: Border.all(color: colors.hairline),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Icon(
                                    PhosphorIconsLight.playCircle,
                                    size: 16,
                                    color: colors.accent,
                                  ),
                                  const SizedBox(width: 8),
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          isActive
                                              ? '《${featuredScreen.item.title}》'
                                              : '继续观看《${featuredScreen.item.title}》',
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: 12.5,
                                            fontWeight: FontWeight.w600,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                        Builder(
                                          builder: (_) {
                                            final epHint = _formatEpisodeHint(featuredScreen);
                                            final sourceLabel = featuredWs?.displayLabel ?? '';
                                            final meta = <String>[
                                              if (epHint != null && epHint.isNotEmpty) epHint,
                                              if (sourceLabel.isNotEmpty) sourceLabel,
                                            ].join(' · ');
                                            if (meta.isEmpty) return const SizedBox.shrink();
                                            return Text(
                                              meta,
                                              maxLines: 1,
                                              overflow: TextOverflow.ellipsis,
                                              style: TextStyle(
                                                fontSize: 11,
                                                color: colors.inkQuiet,
                                                fontFeatures: PsyberTheme.tabularFigures,
                                              ),
                                            );
                                          },
                                        ),
                                      ],
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 8),
                              Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: [
                                  if (!isActive) ...[
                                    FilledButton(
                                      key: const Key('recent_screen_watch_together_button'),
                                      onPressed: _busy
                                          ? null
                                          : () => unawaited(
                                                _launchQuickWatch(
                                                  featuredScreen,
                                                  mode: 'together',
                                                ),
                                              ),
                                      style: FilledButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 10,
                                          vertical: 5,
                                        ),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                      child: const Text(
                                        '一起看',
                                        style: TextStyle(fontSize: 11.5),
                                      ),
                                    ),
                                    OutlinedButton(
                                      key: const Key('recent_screen_watch_solo_button'),
                                      onPressed: _busy
                                          ? null
                                          : () => unawaited(
                                                _launchQuickWatch(
                                                  featuredScreen,
                                                  mode: 'solo',
                                                ),
                                              ),
                                      style: OutlinedButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 10,
                                          vertical: 5,
                                        ),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                      child: const Text(
                                        '独看',
                                        style: TextStyle(fontSize: 11.5),
                                      ),
                                    ),
                                    if (featuredIsOpenListSeries)
                                      OutlinedButton.icon(
                                        key: const Key('recent_screen_episodes_button'),
                                        onPressed: _busy
                                            ? null
                                            : () => unawaited(
                                                  _openEpisodePicker(
                                                    featuredScreen,
                                                    initialLaunchMode: 'together',
                                                  ),
                                                ),
                                        icon: const Icon(
                                          PhosphorIconsLight.playlist,
                                          size: 13,
                                        ),
                                        label: const Text(
                                          '选集',
                                          style: TextStyle(fontSize: 11.5),
                                        ),
                                        style: OutlinedButton.styleFrom(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 5,
                                          ),
                                          minimumSize: Size.zero,
                                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                        ),
                                      ),
                                  ] else ...[
                                    FilledButton.tonalIcon(
                                      key: const Key('recent_screen_next_episode_button'),
                                      onPressed: _busy
                                          ? null
                                          : () => unawaited(
                                                _playNextEpisode(
                                                  featuredScreen,
                                                  mode: isSolo ? 'solo' : 'together',
                                                ),
                                              ),
                                      icon: const Icon(
                                        PhosphorIconsLight.skipForward,
                                        size: 13,
                                      ),
                                      label: const Text(
                                        '下一集',
                                        style: TextStyle(fontSize: 11.5),
                                      ),
                                      style: FilledButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 9,
                                          vertical: 5,
                                        ),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                    ),
                                    OutlinedButton.icon(
                                      key: const Key('recent_screen_episodes_button'),
                                      onPressed: _busy
                                          ? null
                                          : () => unawaited(
                                                _openEpisodePicker(
                                                  featuredScreen,
                                                  initialLaunchMode:
                                                      isSolo ? 'solo' : 'together',
                                                ),
                                              ),
                                      icon: const Icon(
                                        PhosphorIconsLight.playlist,
                                        size: 13,
                                      ),
                                      label: const Text(
                                        '选集',
                                        style: TextStyle(fontSize: 11.5),
                                      ),
                                      style: OutlinedButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 8,
                                          vertical: 5,
                                        ),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                    ),
                                  ],
                                ],
                              ),
                            ],
                          ),
                        ),
                      ],
                      const SizedBox(height: 8),
                      SizedBox(
                        width: double.infinity,
                        child: Wrap(
                          alignment: WrapAlignment.spaceBetween,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          spacing: 4,
                          runSpacing: 6,
                          children: [
                            if (showInlinePickWindow)
                              TextButton.icon(
                                key: const Key('cinema_card_anomaly_pick_window_button'),
                                onPressed: _busy ? null : _showWindowPicker,
                                icon: const Icon(PhosphorIconsLight.appWindow, size: 14),
                                label: const Text('选窗口', style: TextStyle(fontSize: 12)),
                                style: TextButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 6,
                                    vertical: 4,
                                  ),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                              )
                            else
                              const SizedBox.shrink(),
                            if (isActive)
                              Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: [
                                  OutlinedButton(
                                    key: const Key('cinema_card_switch_watch_mode_button'),
                                    onPressed: _busy
                                        ? null
                                        : () => unawaited(
                                              _handleSwitchWatchMode(isSolo ? 'together' : 'solo'),
                                            ),
                                    style: OutlinedButton.styleFrom(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 8,
                                        vertical: 6,
                                      ),
                                      minimumSize: Size.zero,
                                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    ),
                                    child: Text(
                                      isSolo ? '切换一起看' : '转为独看',
                                      style: const TextStyle(fontSize: 11.5),
                                    ),
                                  ),
                                  if (isTogether &&
                                      activity.metadata['audioRewindEnabled'] != false) ...[
                                    ValueListenableBuilder<bool>(
                                      valueListenable:
                                          widget.controller.capturingCinemaAudioNotifier,
                                      builder: (context, capturing, _) => Tooltip(
                                        message: '捞回最近 15 秒伴看剧声并挂到输入框待发区',
                                        child: OutlinedButton.icon(
                                          key: const Key('cinema_panel_audio_rewind_button'),
                                          onPressed: (_busy || capturing)
                                              ? null
                                              : () => unawaited(
                                                    widget.controller
                                                        .captureCinemaAudioToDraft(),
                                                  ),
                                          icon: capturing
                                              ? SizedBox(
                                                  width: 11,
                                                  height: 11,
                                                  child: CircularProgressIndicator(
                                                    strokeWidth: 1.6,
                                                    color: colors.accent,
                                                  ),
                                                )
                                              : const Icon(
                                                  PhosphorIconsLight.waveform,
                                                  size: 13.5,
                                                ),
                                          label: Text(
                                            capturing ? '回溯中…' : '捞剧声',
                                            style: const TextStyle(fontSize: 11.5),
                                          ),
                                          style: OutlinedButton.styleFrom(
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 8,
                                              vertical: 6,
                                            ),
                                            minimumSize: Size.zero,
                                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                          ),
                                        ),
                                      ),
                                    ),
                                  ],
                                  FilledButton(
                                    key: const Key('end_activity_button'),
                                    onPressed: _busy ? null : _handleEnd,
                                    style: FilledButton.styleFrom(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 10,
                                        vertical: 6,
                                      ),
                                      minimumSize: Size.zero,
                                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    ),
                                    child: Text(
                                      isSolo ? '结束记录' : '结束伴看',
                                      style: const TextStyle(fontSize: 12),
                                    ),
                                  ),
                                ],
                              )
                            else
                              Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  OutlinedButton(
                                    key: const Key('start_solo_activity_button'),
                                    onPressed: _busy
                                        ? null
                                        : () => unawaited(_handleStart(mode: 'solo')),
                                    style: OutlinedButton.styleFrom(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 9,
                                        vertical: 6,
                                      ),
                                      minimumSize: Size.zero,
                                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    ),
                                    child: const Text(
                                      '独看记录',
                                      style: TextStyle(fontSize: 12),
                                    ),
                                  ),
                                  const SizedBox(width: 6),
                                  if (showQuickWatchCard)
                                    OutlinedButton(
                                      key: const Key('start_activity_button'),
                                      onPressed: _busy
                                          ? null
                                          : () => unawaited(_handleStart(mode: 'together')),
                                      style: OutlinedButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 10,
                                          vertical: 6,
                                        ),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                      child: Text(
                                        _busy ? '开启中…' : '开始一起看',
                                        style: const TextStyle(fontSize: 12),
                                      ),
                                    )
                                  else
                                    FilledButton(
                                      key: const Key('start_activity_button'),
                                      onPressed: _busy
                                          ? null
                                          : () => unawaited(_handleStart(mode: 'together')),
                                      style: FilledButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 10,
                                          vertical: 6,
                                        ),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                      child: Text(
                                        _busy ? '开启中…' : '开始一起看',
                                        style: const TextStyle(fontSize: 12),
                                      ),
                                    ),
                                ],
                              ),
                          ],
                        ),
                      ),
                      if (!isSolo)
                        ValueListenableBuilder<List<CinemaCharacterProposal>>(
                        valueListenable: widget.controller.cinemaProposalsNotifier,
                        builder: (context, proposals, _) {
                          if (proposals.isEmpty) return const SizedBox.shrink();
                          return Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const SizedBox(height: 12),
                              Divider(height: 1, color: colors.hairline),
                              const SizedBox(height: 10),
                              Text(
                                '待确认角色（${proposals.length}）',
                                style: TextStyle(
                                  fontSize: 12,
                                  fontWeight: FontWeight.w600,
                                  color: colors.inkDeep,
                                ),
                              ),
                              const SizedBox(height: 8),
                              for (int i = 0; i < proposals.length; i++) ...[
                                if (i > 0) const SizedBox(height: 8),
                                CinemaProposalCard(
                                  proposal: proposals[i],
                                  controller: widget.controller,
                                  compact: true,
                                ),
                              ],
                            ],
                          );
                        },
                      ),
                      ValueListenableBuilder<List<CinemaCharacterItem>>(
                        valueListenable: widget.controller.cinemaCharactersNotifier,
                        builder: (context, chars, _) {
                          if (chars.isEmpty && !isActive && !bridgeReachable) {
                            return const SizedBox.shrink();
                          }
                          final profile = widget.controller.profileNotifier.value;
                          final initialDrama = (detectedTitle != null && detectedTitle.isNotEmpty)
                              ? detectedTitle
                              : nonPlaceholder(activity?.title);
                          final missingWindowNoDrama = chars.isEmpty &&
                              ((isActive && activity.metadata['hasWindow'] == false) ||
                                  (!isActive &&
                                      bridgeReachable &&
                                      bridgeHasWindow == false));
                          return Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const SizedBox(height: 12),
                              Divider(height: 1, color: colors.hairline),
                              const SizedBox(height: 8),
                              Row(
                                children: [
                                  Expanded(
                                    child: Text(
                                      '当前剧集角色（${chars.length}）',
                                      style: TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w600,
                                        color: colors.inkDeep,
                                      ),
                                    ),
                                  ),
                                  TextButton.icon(
                                    key: const Key('cinema_import_cast_button'),
                                    onPressed: _busy
                                        ? null
                                        : () async {
                                            final messenger = ScaffoldMessenger.maybeOf(context);
                                            final res = await showCinemaCastImportDialog(
                                              context,
                                              widget.controller,
                                              initialDrama: initialDrama,
                                            );
                                            if (res != null && messenger != null) {
                                              final issueCount = res.errors.length + res.skipped;
                                              final suffix = issueCount > 0
                                                  ? '，另有 $issueCount 项跳过或头像降级'
                                                  : '';
                                              messenger.hideCurrentSnackBar();
                                              messenger.showSnackBar(
                                                SnackBar(
                                                  content: Text(
                                                    '已导入 ${res.imported} 位角色（新增 ${res.created}，更新 ${res.updated}$suffix）',
                                                  ),
                                                ),
                                              );
                                            }
                                          },
                                    icon: const Icon(PhosphorIconsLight.downloadSimple, size: 13),
                                    label: const Text('导入主演', style: TextStyle(fontSize: 11.5)),
                                    style: TextButton.styleFrom(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 6,
                                        vertical: 3,
                                      ),
                                      minimumSize: Size.zero,
                                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 6),
                              if (chars.isEmpty)
                                Text(
                                  missingWindowNoDrama ? '暂未检测到视频窗口' : '暂无角色',
                                  style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                                )
                              else
                                Wrap(
                                  spacing: 6,
                                  runSpacing: 6,
                                  children: [
                                    for (final c in chars)
                                      InputChip(
                                        key: Key('cinema_char_chip_${c.name}'),
                                        visualDensity: VisualDensity.compact,
                                        avatar: (c.hasAvatar &&
                                                c.avatarUrl != null &&
                                                c.avatarUrl!.isNotEmpty &&
                                                profile != null)
                                            ? ClipOval(
                                                child: Image.network(
                                                  profile.resolveMediaUrl(c.avatarUrl!),
                                                  headers: {
                                                    'Authorization': 'Bearer ${profile.token}',
                                                  },
                                                  width: 22,
                                                  height: 22,
                                                  fit: BoxFit.cover,
                                                  errorBuilder: (_, __, ___) => Icon(
                                                    PhosphorIconsLight.user,
                                                    size: 13,
                                                    color: colors.inkFaint,
                                                  ),
                                                ),
                                              )
                                            : null,
                                        label: Text(
                                          c.aliases.isNotEmpty
                                              ? '${c.name}（${c.aliases.split(RegExp(r'[、,，/]')).first}）'
                                              : c.name,
                                          style: const TextStyle(fontSize: 11.5),
                                        ),
                                        deleteIcon: const Icon(PhosphorIconsLight.x, size: 13),
                                        deleteButtonTooltipMessage: '移除角色',
                                        onDeleted: _busy
                                            ? null
                                            : () => unawaited(_handleDeleteCharacter(c)),
                                      ),
                                  ],
                                ),
                            ],
                          );
                        },
                      ),
                    ],
                  ),
                );
              },
            );
          },
        );
      },
    );
  }
}

/// 桌面端右上角就近弹出的「最近活动」轻量 Popover（无黑幕遮罩，高度自适应）。
Future<void> showActivityPopover(
  BuildContext context, {
  required GlobalKey anchorKey,
  required AppController controller,
  VoidCallback? onOpenBookshelf,
  VoidCallback? onDiscussInChat,
}) {
  double top = 56;
  double right = 16;
  final anchorCtx = anchorKey.currentContext;
  if (anchorCtx != null) {
    final box = anchorCtx.findRenderObject() as RenderBox?;
    final overlay = Overlay.maybeOf(context)?.context.findRenderObject() as RenderBox?;
    if (box != null && box.hasSize && overlay != null && overlay.hasSize) {
      final bottomRight = box.localToGlobal(
        Offset(box.size.width, box.size.height),
        ancestor: overlay,
      );
      top = bottomRight.dy + 8;
      final maxRight = math.max(12.0, overlay.size.width - 328.0);
      right = (overlay.size.width - bottomRight.dx).clamp(12.0, maxRight);
    }
  }

  return showGeneralDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierLabel: '关闭最近活动',
    barrierColor: Colors.transparent,
    transitionDuration: const Duration(milliseconds: 140),
    pageBuilder: (dialogCtx, _, __) {
      final maxHeight = math.max(260.0, MediaQuery.sizeOf(dialogCtx).height - top - 20);
      return Stack(
        children: [
          Positioned(
            top: top,
            right: right,
            width: 312,
            child: ConstrainedBox(
              constraints: BoxConstraints(maxHeight: maxHeight),
              child: ActivityPopoverCard(
                controller: controller,
                onClose: () => Navigator.of(dialogCtx).pop(),
                onOpenBookshelf: onOpenBookshelf,
                onDiscussInChat: onDiscussInChat,
              ),
            ),
          ),
        ],
      );
    },
    transitionBuilder: (ctx, anim, _, child) {
      return FadeTransition(
        opacity: CurvedAnimation(parent: anim, curve: Curves.easeOut),
        child: child,
      );
    },
  );
}

class ActivityPopoverCard extends StatelessWidget {
  const ActivityPopoverCard({
    super.key,
    required this.controller,
    required this.onClose,
    this.onOpenBookshelf,
    this.onDiscussInChat,
  });

  final AppController controller;
  final VoidCallback onClose;
  final VoidCallback? onOpenBookshelf;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Material(
      key: const Key('activity_popover_card'),
      color: colors.letterSurface,
      elevation: 6,
      shadowColor: Colors.black.withValues(alpha: 0.08),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: colors.hairline),
      ),
      clipBehavior: Clip.antiAlias,
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(PhosphorIconsLight.squaresFour, size: 17, color: colors.inkDeep),
                const SizedBox(width: 7),
                Text(
                  '最近活动',
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: 15.5,
                    fontWeight: FontWeight.w500,
                    color: colors.inkDeep,
                  ),
                ),
                const Spacer(),
                IconButton(
                  icon: const Icon(PhosphorIconsLight.x, size: 16),
                  tooltip: '关闭',
                  padding: EdgeInsets.zero,
                  constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                  onPressed: onClose,
                ),
              ],
            ),
            const SizedBox(height: 10),
            Flexible(
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    _RecentReadingCard(
                      controller: controller,
                      onBeforeOpen: onClose,
                      onOpenBookshelf: onOpenBookshelf,
                      onDiscussInChat: onDiscussInChat,
                    ),
                    const SizedBox(height: 10),
                    _MusicQuickEntryCard(
                      controller: controller,
                      onBeforeOpen: onClose,
                    ),
                    const SizedBox(height: 10),
                    ActivityCardBody(
                      controller: controller,
                      onAfterEnd: onClose,
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 窄屏右抽屉（最近活动）：1 步续接最近在读、最近在听与放映伴看。
class RightActivityDrawer extends StatelessWidget {
  const RightActivityDrawer({
    super.key,
    required this.controller,
    this.onOpenBookshelf,
    this.onDiscussInChat,
  });

  final AppController controller;
  final VoidCallback? onOpenBookshelf;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    return Drawer(
      backgroundColor: colors.letterSurface,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.only(
          topLeft: Radius.circular(16),
          bottomLeft: Radius.circular(16),
        ),
      ),
      child: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 16, 12, 10),
              child: Row(
                children: [
                  Icon(PhosphorIconsLight.squaresFour, size: 20, color: colors.inkDeep),
                  const SizedBox(width: 8),
                  Text(
                    '最近活动',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 18,
                      fontWeight: FontWeight.w500,
                      color: colors.inkDeep,
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    icon: const Icon(PhosphorIconsLight.x, size: 18),
                    tooltip: '关闭抽屉',
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.all(16),
                children: [
                  _RecentReadingCard(
                    controller: controller,
                    onBeforeOpen: () => Navigator.of(context).pop(),
                    onOpenBookshelf: onOpenBookshelf,
                    onDiscussInChat: onDiscussInChat,
                  ),
                  const SizedBox(height: 12),
                  _MusicQuickEntryCard(
                    controller: controller,
                    onBeforeOpen: () => Navigator.of(context).pop(),
                  ),
                  const SizedBox(height: 12),
                  ActivityCardBody(
                    controller: controller,
                    onAfterEnd: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Spec 12 §5.2 · 「最近活动」中的「最近在读」卡片：
/// 展示最近活跃的 1–2 本有正文在读书，点一下直接打开 BookReaderPage 续读。
class _RecentReadingCard extends StatefulWidget {
  const _RecentReadingCard({
    required this.controller,
    required this.onBeforeOpen,
    this.onOpenBookshelf,
    this.onDiscussInChat,
  });

  final AppController controller;
  final VoidCallback onBeforeOpen;
  final VoidCallback? onOpenBookshelf;
  final VoidCallback? onDiscussInChat;

  @override
  State<_RecentReadingCard> createState() => _RecentReadingCardState();
}

class _RecentReadingCardState extends State<_RecentReadingCard> {
  List<HubItemSummary> _books = const <HubItemSummary>[];
  bool _loaded = false;

  @override
  void initState() {
    super.initState();
    unawaited(_loadRecentBooks());
  }

  Future<void> _loadRecentBooks() async {
    final settings = widget.controller.settingsNotifier.value;
    if (settings != null && !settings.hubEnabled) {
      if (mounted) setState(() => _loaded = true);
      return;
    }
    try {
      final list = await widget.controller.listHubItems(kind: 'book', status: 'doing');
      if (!mounted) return;
      final readable = list
          .where(
            (s) => s.item.bookHasContent && s.userParticipant?.status == 'doing',
          )
          .toList(growable: false);
      final active = widget.controller.activeActivityNotifier.value;
      final activeReadingId =
          active != null && active.slug == 'reading'
              ? (active.metadata['itemId'] as String?)?.trim()
              : null;
      final sorted = List<HubItemSummary>.from(readable)
        ..sort((a, b) {
          final aActive = a.item.id == activeReadingId ? 0 : 1;
          final bActive = b.item.id == activeReadingId ? 0 : 1;
          if (aActive != bActive) return aActive.compareTo(bActive);
          final aTs = a.userParticipant?.updatedAt ?? a.item.updatedAt;
          final bTs = b.userParticipant?.updatedAt ?? b.item.updatedAt;
          return bTs.compareTo(aTs);
        });
      setState(() {
        _books = sorted.take(2).toList(growable: false);
        _loaded = true;
      });
    } catch (_) {
      if (mounted) setState(() => _loaded = true);
    }
  }

  void _openBook(BuildContext context, HubItemSummary summary) {
    final navigator = Navigator.of(context);
    final decoded = decodeBookProgress(summary.userParticipant?.progressValue ?? 0);
    final initialChapter = decoded.chapterIndex > 0 ? decoded.chapterIndex : 1;
    final initialPara = decoded.chapterIndex > 0 ? decoded.paraIndex : 0;
    widget.onBeforeOpen();
    unawaited(
      navigator.push<void>(
        MaterialPageRoute<void>(
          builder: (_) => BookReaderPage(
            controller: widget.controller,
            itemId: summary.item.id,
            bookTitle: summary.item.title,
            initialChapter: initialChapter,
            initialPara: initialPara,
            onDiscussInChat: widget.onDiscussInChat,
          ),
        ),
      ),
    );
  }

  String _progressSubtitle(HubItemSummary summary) {
    final label = summary.userParticipant?.progressLabel?.trim();
    if (label != null && label.isNotEmpty) return label;
    final decoded = decodeBookProgress(summary.userParticipant?.progressValue ?? 0);
    final total = summary.item.chapterCount ?? 0;
    if (decoded.chapterIndex > 0) {
      if (total > 0) {
        final pct = (((decoded.chapterIndex - 1) / total).clamp(0.0, 1.0) * 100).round();
        return '第 ${decoded.chapterIndex} / $total 章 · $pct%';
      }
      return '第 ${decoded.chapterIndex} 章';
    }
    return total > 0 ? '共 $total 章 · 开始阅读' : '点此打开阅读器';
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ValueListenableBuilder<SettingsSnapshot?>(
      valueListenable: widget.controller.settingsNotifier,
      builder: (context, settings, _) {
        if (settings != null && !settings.hubEnabled) {
          return const SizedBox.shrink();
        }
        return ValueListenableBuilder<ActivitySessionView?>(
          valueListenable: widget.controller.activeActivityNotifier,
          builder: (context, activity, _) {
            final activeReadingId = activity != null && activity.slug == 'reading'
                ? (activity.metadata['itemId'] as String?)?.trim()
                : null;
            if (_books.isEmpty) {
              if (!_loaded || widget.onOpenBookshelf == null) {
                return const SizedBox.shrink();
              }
              return InkWell(
                key: const Key('recent_reading_empty_entry'),
                borderRadius: BorderRadius.circular(14),
                onTap: () {
                  widget.onBeforeOpen();
                  widget.onOpenBookshelf!();
                },
                child: Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: colors.hairline),
                  ),
                  child: Row(
                    children: [
                      Icon(PhosphorIconsLight.bookOpenText, size: 19, color: colors.inkDeep),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          '最近在读',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      Text(
                        '去书架',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                      const SizedBox(width: 4),
                      Icon(PhosphorIconsLight.caretRight, size: 15, color: colors.inkFaint),
                    ],
                  ),
                ),
              );
            }

            return Container(
              key: const Key('recent_reading_section'),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(14),
                border: Border.all(color: colors.hairline),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Row(
                    children: [
                      Icon(PhosphorIconsLight.bookOpenText, size: 16, color: colors.inkDeep),
                      const SizedBox(width: 6),
                      Text(
                        '最近在读',
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  for (int i = 0; i < _books.length; i++) ...[
                    if (i > 0) const SizedBox(height: 6),
                    InkWell(
                      key: Key('recent_reading_book_${_books[i].item.id}'),
                      borderRadius: BorderRadius.circular(10),
                      onTap: () => _openBook(context, _books[i]),
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                        decoration: BoxDecoration(
                          color: colors.letterSurface,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(
                            color: _books[i].item.id == activeReadingId
                                ? colors.accentBorder
                                : colors.hairline,
                          ),
                        ),
                        child: Row(
                          children: [
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Row(
                                    children: [
                                      Expanded(
                                        child: Text(
                                          _books[i].item.title,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: 13,
                                            fontWeight: FontWeight.w600,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                      ),
                                      if (_books[i].item.id == activeReadingId)
                                        Container(
                                          margin: const EdgeInsets.only(left: 6),
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 5,
                                            vertical: 1,
                                          ),
                                          decoration: BoxDecoration(
                                            color: colors.statusSuccessSoft,
                                            borderRadius: BorderRadius.circular(5),
                                          ),
                                          child: Text(
                                            '一起读中',
                                            style: TextStyle(
                                              fontSize: 10,
                                              color: colors.statusSuccess,
                                              fontWeight: FontWeight.w600,
                                            ),
                                          ),
                                        ),
                                    ],
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    _progressSubtitle(_books[i]),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.inkQuiet,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(width: 6),
                            Icon(
                              PhosphorIconsLight.caretRight,
                              size: 14,
                              color: colors.inkFaint,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            );
          },
        );
      },
    );
  }
}

class _MusicQuickEntryCard extends StatelessWidget {
  const _MusicQuickEntryCard({
    required this.controller,
    required this.onBeforeOpen,
  });

  final AppController controller;
  final VoidCallback onBeforeOpen;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ListenableBuilder(
      listenable: controller.musicController,
      builder: (context, _) {
        final music = controller.musicController;
        final track = music.state.currentTrack;
        final noiseLabel = switch (music.state.activeNoiseTrack) {
          'breeze' => '微风',
          'coffee' => '咖啡馆',
          _ => '雨声',
        };
        final String? subtitle = music.state.soundTrackMode == 'noise'
            ? '白噪音 · $noiseLabel'
            : (track != null ? '${track.title} · ${track.artist}' : null);
        return InkWell(
          key: const Key('activity_music_entry_card'),
          borderRadius: BorderRadius.circular(14),
          onTap: () {
            onBeforeOpen();
            controller.requestNavigateToSpace('turntable');
          },
          child: Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: colors.mineralCanvas,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                Icon(
                  PhosphorIconsLight.vinylRecord,
                  size: 20,
                  color: music.isPlaying ? colors.accent : colors.inkDeep,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '最近在听',
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      if (subtitle != null) ...[
                        const SizedBox(height: 2),
                        Text(
                          subtitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        ),
                      ],
                    ],
                  ),
                ),
                Icon(PhosphorIconsLight.caretRight, size: 15, color: colors.inkFaint),
              ],
            ),
          ),
        );
      },
    );
  }
}

/// 伴看视频窗口选择器：打开期间每 3 秒静默自动刷新列表，支持手动刷新与当前窗口/自动模式高亮。
class _CinemaWindowPickerDialog extends StatefulWidget {
  const _CinemaWindowPickerDialog({
    required this.initialData,
    required this.onRefresh,
  });

  final CinemaWindowList initialData;
  final Future<CinemaWindowList> Function() onRefresh;

  @override
  State<_CinemaWindowPickerDialog> createState() => _CinemaWindowPickerDialogState();
}

class _CinemaWindowPickerDialogState extends State<_CinemaWindowPickerDialog> {
  late CinemaWindowList _data;
  bool _manualRefreshing = false;
  Future<void>? _inFlightRefresh;
  String? _error;
  Timer? _autoRefreshTimer;

  @override
  void initState() {
    super.initState();
    _data = widget.initialData;
    _autoRefreshTimer = Timer.periodic(
      const Duration(seconds: 3),
      (_) => unawaited(_refresh(silent: true)),
    );
  }

  @override
  void dispose() {
    _autoRefreshTimer?.cancel();
    super.dispose();
  }

  Future<void> _refresh({bool silent = false}) async {
    if (!mounted) return;
    if (silent && _inFlightRefresh != null) return;
    if (_manualRefreshing) return;

    if (!silent) {
      setState(() {
        _manualRefreshing = true;
        _error = null;
      });
      // 若此时恰好有静默刷新在途，先等它结束再补拉一次最新列表，避免用户点击刷新被静默吞掉
      final pending = _inFlightRefresh;
      if (pending != null) {
        try {
          await pending;
        } catch (_) {}
        if (!mounted) return;
      }
    }

    Future<void> run() async {
      try {
        final next = await widget.onRefresh();
        if (!mounted) return;
        setState(() {
          _data = next;
          _error = null;
          if (!silent) _manualRefreshing = false;
        });
      } catch (e) {
        if (!mounted) return;
        setState(() {
          if (!silent) {
            _error = '刷新窗口列表失败：$e';
            _manualRefreshing = false;
          }
        });
      }
    }

    final future = run();
    _inFlightRefresh = future;
    try {
      await future;
    } finally {
      if (identical(_inFlightRefresh, future)) {
        _inFlightRefresh = null;
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final windows = _data.windows;
    final isAutoMode = _data.isAutoMode;

    return AlertDialog(
      title: Row(
        children: [
          const Expanded(
            child: Text('选择伴看视频窗口', style: TextStyle(fontSize: 16)),
          ),
          IconButton(
            key: const Key('cinema_window_refresh_button'),
            tooltip: '刷新窗口列表',
            padding: EdgeInsets.zero,
            constraints: const BoxConstraints(minWidth: 30, minHeight: 30),
            onPressed: _manualRefreshing ? null : () => unawaited(_refresh()),
            icon: _manualRefreshing
                ? const SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 1.8),
                  )
                : const Icon(PhosphorIconsLight.arrowsClockwise, size: 17),
          ),
        ],
      ),
      content: SizedBox(
        width: 340,
        child: ListView(
          shrinkWrap: true,
          children: [
            ListTile(
              key: const Key('cinema_window_auto_tile'),
              dense: true,
              leading: Icon(
                PhosphorIconsLight.magicWand,
                size: 18,
                color: isAutoMode ? colors.accent : null,
              ),
              title: Text(
                '自动识别播放器窗口',
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: isAutoMode ? FontWeight.w600 : null,
                  color: isAutoMode ? colors.accent : null,
                ),
              ),
              trailing: isAutoMode
                  ? Icon(
                      PhosphorIconsLight.check,
                      key: const Key('cinema_window_auto_check'),
                      size: 16,
                      color: colors.accent,
                    )
                  : null,
              onTap: () => Navigator.of(context).pop(0),
            ),
            const Divider(height: 1),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 8, bottom: 4),
                child: Text(
                  _error!,
                  style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                ),
              ),
            if (windows.isEmpty)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 16),
                child: Text(
                  '暂未检测到打开的视频窗口，打开播放器后列表会自动刷新。',
                  style: TextStyle(fontSize: 12.5),
                ),
              )
            else
              for (final w in windows)
                ListTile(
                  key: Key('cinema_window_item_${w.windowId}'),
                  dense: true,
                  title: Text(
                    w.title.isEmpty ? w.owner : w.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: w.isActive ? FontWeight.w600 : null,
                      color: w.isActive ? colors.accent : null,
                    ),
                  ),
                  subtitle: Text(w.owner, style: const TextStyle(fontSize: 11.5)),
                  trailing: w.isActive
                      ? Icon(
                          PhosphorIconsLight.check,
                          key: Key('cinema_window_check_${w.windowId}'),
                          size: 16,
                          color: colors.accent,
                        )
                      : null,
                  onTap: () => Navigator.of(context).pop(w.windowId),
                ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
      ],
    );
  }
}
