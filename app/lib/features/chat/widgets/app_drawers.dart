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
import '../../hub/shelf_page.dart';
import '../../music/music_drawer_sheet.dart';
import '../../settings/settings_panel.dart';
import '../../space/desk_page.dart';
import '../../space/drawer_page.dart';
import 'dual_status_card.dart';

/// 左区面板正文：复用于窄屏遮罩抽屉与宽屏可折叠侧边栏。
class LeftArchivePanelContent extends StatelessWidget {
  const LeftArchivePanelContent({
    super.key,
    required this.controller,
    required this.onOpenSettings,
    this.isSidebar = false,
    this.onCollapse,
    this.imagePicker,
  });

  final AppController controller;
  final VoidCallback onOpenSettings;
  final bool isSidebar;
  final VoidCallback? onCollapse;
  final ImageFilePicker? imagePicker;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
    final appearanceAnchorKey = GlobalKey();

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
              Icon(PhosphorIconsLight.archiveBox, size: 19, color: colors.inkDeep),
              const SizedBox(width: 8),
              Text(
                '抽屉与档案',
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
        DualStatusCard(controller: controller, imagePicker: imagePicker),
        Divider(height: 1, color: colors.hairline),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.symmetric(vertical: 8),
            children: [
              ListTile(
                key: const Key('open_desk_entry'),
                leading: Icon(
                  PhosphorIconsLight.desk,
                  size: 18,
                  color: colors.accent,
                ),
                title: const Text(
                  '书桌',
                  style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
                ),
                subtitle: Text(
                  '双方共享的便签、随笔、清单与门缝纸条',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
                onTap: () {
                  final navigator = Navigator.of(context);
                  if (!isSidebar) {
                    navigator.pop();
                  }
                  unawaited(
                    navigator.push<void>(
                      MaterialPageRoute<void>(
                        builder: (_) => DeskPage(controller: controller),
                      ),
                    ),
                  );
                },
              ),
              ValueListenableBuilder<int>(
                valueListenable: controller.pendingIncomingDrawerRequestCountNotifier,
                builder: (context, pendingCount, _) => ValueListenableBuilder<IdentityInfo>(
                  valueListenable: controller.identityNotifier,
                  builder: (context, identity, _) => ListTile(
                    key: const Key('open_drawer_entry'),
                    leading: Icon(
                      PhosphorIconsLight.lock,
                      size: 18,
                      color: colors.thresholdAmber,
                    ),
                    title: const Text(
                      '抽屉',
                      style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
                    ),
                    subtitle: Text(
                      pendingCount > 0
                          ? '${identity.residentSubject}发来 $pendingCount 条查阅请求'
                          : '我的随手记/私藏匣 · ${identity.residentSubject}的抽屉',
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                    trailing: pendingCount > 0
                        ? Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 6,
                              vertical: 2,
                            ),
                            decoration: BoxDecoration(
                              color: colors.thresholdAmberSoft,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Text(
                              '$pendingCount',
                              style: TextStyle(
                                fontSize: 11,
                                color: colors.thresholdAmber,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          )
                        : null,
                    onTap: () {
                      final navigator = Navigator.of(context);
                      if (!isSidebar) {
                        navigator.pop();
                      }
                      unawaited(
                        navigator.push<void>(
                          MaterialPageRoute<void>(
                            builder: (_) => DrawerPage(
                              controller: controller,
                              initialTab: pendingCount > 0 ? 1 : 0,
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
              ),
              ValueListenableBuilder<SettingsSnapshot?>(
                valueListenable: controller.settingsNotifier,
                builder: (context, settings, _) {
                  if (settings != null && !settings.hubEnabled) {
                    return const SizedBox.shrink();
                  }
                  return ListTile(
                    key: const Key('open_shelf_entry'),
                    leading: Icon(
                      PhosphorIconsLight.filmSlate,
                      size: 18,
                      color: colors.accent,
                    ),
                    title: const Text(
                      '架子',
                      style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
                    ),
                    subtitle: Text(
                      '影视档案、双人进度与防剧透批注',
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                    onTap: () {
                      final navigator = Navigator.of(context);
                      if (!isSidebar) {
                        navigator.pop();
                      }
                      unawaited(
                        navigator.push<void>(
                          MaterialPageRoute<void>(
                            builder: (_) => ShelfPage(controller: controller),
                          ),
                        ),
                      );
                    },
                  );
                },
              ),
              ValueListenableBuilder<DoorStatus>(
                valueListenable: controller.doorNotifier,
                builder: (context, door, _) {
                  return ListTile(
                    key: const Key('door_notes_archive_entry'),
                    leading: Icon(
                      PhosphorIconsLight.tray,
                      size: 18,
                      color: colors.inkDeep,
                    ),
                    title: const Text(
                      '门缝纸条归档',
                      style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
                    ),
                    subtitle: Text(
                      door.unreadDoorNotes > 0
                          ? '有 ${door.unreadDoorNotes} 张未拆封纸条'
                          : '关门或休息时投递的纸条均保留于此',
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                    trailing: door.unreadDoorNotes > 0
                        ? Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 6,
                              vertical: 2,
                            ),
                            decoration: BoxDecoration(
                              color: colors.thresholdAmberSoft,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              '${door.unreadDoorNotes} 张',
                              style: TextStyle(
                                fontSize: 11,
                                color: colors.thresholdAmber,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          )
                        : null,
                    onTap: () {
                      final messenger = ScaffoldMessenger.maybeOf(context);
                      if (!isSidebar) {
                        Navigator.of(context).pop();
                      }
                      messenger?.hideCurrentSnackBar();
                      messenger?.showSnackBar(
                        SnackBar(
                          content: Text(
                            door.unreadDoorNotes > 0
                                ? '有 ${door.unreadDoorNotes} 张门缝纸条尚未拆封，可在聊天流中查看'
                                : '关门或休息时投递的纸条均保留在聊天流中',
                          ),
                          duration: const Duration(seconds: 3),
                        ),
                      );
                    },
                  );
                },
              ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        _ContextSessionFooter(
          controller: controller,
          isSidebar: isSidebar,
        ),
        Divider(height: 1, color: colors.hairline),
        Material(
          color: isSidebar ? Colors.transparent : colors.mineralCanvas,
          child: Padding(
            padding: EdgeInsets.fromLTRB(
              10,
              6,
              10,
              isSidebar
                  ? 6.0
                  : (() {
                      final bottomSafe = MediaQuery.paddingOf(context).bottom;
                      return bottomSafe > 0
                          ? math.max(bottomSafe - 16.0, 10.0)
                          : 8.0;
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
                  tooltip: '唱片与伴生声景',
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
                    if (!isSidebar) {
                      Navigator.of(context).pop();
                    }
                    unawaited(showMusicDrawerSheet(context, controller: controller));
                  },
                ),
                const Spacer(),
                KeyedSubtree(
                  key: appearanceAnchorKey,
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
                        tooltip: '外观与阅读色板',
                        icon: Icon(icon, size: 18, color: colors.inkQuiet),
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
                          unawaited(
                            showAppearancePopover(
                              context,
                              anchorKey: appearanceAnchorKey,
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

class _ContextSessionFooter extends StatelessWidget {
  const _ContextSessionFooter({
    required this.controller,
    required this.isSidebar,
  });

  final AppController controller;
  final bool isSidebar;

  static String _formatCompactTokens(int tokens) {
    if (tokens >= 1000000) {
      final v = tokens / 1000000;
      return '${v >= 10 ? v.toStringAsFixed(0) : v.toStringAsFixed(1)}M';
    }
    if (tokens >= 1000) {
      final v = tokens / 1000;
      return '${v >= 100 ? v.toStringAsFixed(0) : v.toStringAsFixed(1)}k';
    }
    return '$tokens';
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      color: isSidebar ? Colors.transparent : colors.mineralCanvas,
      padding: const EdgeInsets.fromLTRB(16, 10, 14, 10),
      child: ValueListenableBuilder<ContextUsageInfo?>(
        valueListenable: controller.contextUsageNotifier,
        builder: (context, usage, _) {
          final ratio = (usage?.ratio ?? 0.0).clamp(0.0, 1.0);
          final percent = (ratio * 100).round();
          final hasUsage = usage != null && usage.usedTokens > 0;
          final percentLabel = !hasUsage
              ? null
              : (percent == 0 ? '<1%' : '$percent%');
          final tooltipMessage = usage == null
              ? '本段对话上下文容量'
              : hasUsage
                  ? '本段对话已用 ${_formatCompactTokens(usage.usedTokens)} / 上限 ${_formatCompactTokens(usage.limitTokens)} tokens（睡前整理或达上限后会自动存记忆换新段）'
                  : '新一段对话尚未开始（单段上限 ${_formatCompactTokens(usage.limitTokens)} tokens）';
          final barColor = ratio >= 0.8
              ? colors.thresholdAmber
              : colors.accent;

          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              Tooltip(
                message: tooltipMessage,
                waitDuration: const Duration(milliseconds: 350),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        Text(
                          '本段对话',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: colors.inkQuiet,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                        const Spacer(),
                        if (percentLabel != null)
                          Text(
                            percentLabel,
                            style: PsyberTheme.monoStyle.copyWith(
                              fontSize: 11,
                              color: ratio >= 0.8
                                  ? colors.thresholdAmber
                                  : colors.inkQuiet,
                            ),
                          ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(2),
                      child: LinearProgressIndicator(
                        value: ratio,
                        minHeight: 3,
                        backgroundColor: colors.hairline,
                        valueColor: AlwaysStoppedAnimation<Color>(barColor),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 8),
              ValueListenableBuilder<ActiveTurnState?>(
                valueListenable: controller.activeTurnNotifier,
                builder: (context, activeTurn, _) => ValueListenableBuilder<bool>(
                  valueListenable: controller.wrappingUpNotifier,
                  builder: (context, wrappingUp, _) {
                    final busy = wrappingUp || activeTurn != null;
                    return OutlinedButton.icon(
                      key: const Key('manual_wrap_up_button'),
                      onPressed: busy
                          ? null
                          : () async {
                              try {
                                final res = await controller.wrapUpMemorySession();
                                if (!context.mounted || res == null) return;
                                if (!isSidebar) {
                                  Navigator.of(context).maybePop();
                                }
                                ScaffoldMessenger.of(context).showSnackBar(
                                  SnackBar(
                                    content: Text(
                                      res.wrapped
                                          ? '已收拢这段记忆，开启新一段'
                                          : res.queued
                                              ? '已开启新一段，旧对话正在后台整理'
                                              : '当前已在新的一段',
                                    ),
                                  ),
                                );
                              } catch (e) {
                                if (!context.mounted) return;
                                ScaffoldMessenger.of(context).showSnackBar(
                                  SnackBar(content: Text('换段失败：$e')),
                                );
                              }
                            },
                      style: OutlinedButton.styleFrom(
                        foregroundColor: colors.inkDeep,
                        side: BorderSide(color: colors.hairline),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 7,
                        ),
                        minimumSize: const Size(double.infinity, 32),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(8),
                        ),
                      ),
                      icon: Icon(
                        PhosphorIconsLight.bookmarkSimple,
                        size: 14,
                        color: busy ? colors.inkFaint : colors.inkQuiet,
                      ),
                      label: Text(
                        wrappingUp ? '正在换段…' : '存记忆换段',
                        style: const TextStyle(fontSize: 12),
                      ),
                    );
                  },
                ),
              ),
            ],
          );
        },
      ),
    );
  }
}

/// 窄屏左抽屉（抽屉与档案）：带圆角与遮罩的移动端滑出抽屉。
class LeftArchiveDrawer extends StatelessWidget {
  const LeftArchiveDrawer({
    super.key,
    required this.controller,
    required this.onOpenSettings,
    this.imagePicker,
  });

  final AppController controller;
  final VoidCallback onOpenSettings;
  final ImageFilePicker? imagePicker;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    const drawerRadius = BorderRadius.only(
      topRight: Radius.circular(16),
      bottomRight: Radius.circular(16),
    );

    return Drawer(
      backgroundColor: colors.letterSurface,
      shape: const RoundedRectangleBorder(borderRadius: drawerRadius),
      child: ClipRRect(
        borderRadius: drawerRadius,
        child: SafeArea(
          bottom: false,
          child: LeftArchivePanelContent(
            controller: controller,
            onOpenSettings: onOpenSettings,
            imagePicker: imagePicker,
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
    required this.onCollapse,
    this.imagePicker,
  });

  final AppController controller;
  final VoidCallback onOpenSettings;
  final VoidCallback onCollapse;
  final ImageFilePicker? imagePicker;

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
            isSidebar: true,
            onCollapse: onCollapse,
            imagePicker: imagePicker,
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

class _ActivityCardBodyState extends State<ActivityCardBody> {
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(widget.controller.refreshCinemaBridgeStatus());
    unawaited(widget.controller.refreshCinemaCharacters());
  }

  Future<void> _handleStart() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final result = await widget.controller.startCinemaActivity();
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

  Future<void> _toggleProactiveComment(bool next) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.patchSettings(<String, dynamic>{
        'cinema': <String, dynamic>{'proactiveCommentEnabled': next},
      });
      await widget.controller.refreshCinemaBridgeStatus();
    } catch (e) {
      if (mounted) {
        setState(() => _error = '更新设置失败：$e');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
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
                final isActive = activity != null;
                final bridgeReachable = bridge?.reachable == true;
                final canAutoStart = bridge?.canAutoStart == true;
                final autoStartEnabled = bridge?.autoStart == true;
                final bridgeError = (bridge?.error ?? '').trim();
                final proactiveEnabled = settings?.cinema.proactiveCommentEnabled ??
                    bridge?.proactiveCommentEnabled ??
                    false;
                final metaHasRelay =
                    activity != null && activity.metadata.containsKey('relaySegmentsCount');
                final relaySegmentsCount = metaHasRelay
                    ? ((activity.metadata['relaySegmentsCount'] as num?)?.toInt() ?? 0)
                    : (bridge?.relaySegmentsCount ?? 0);
                final detectedTitle = (bridge?.activeDrama?.isNotEmpty == true)
                    ? bridge!.activeDrama!
                    : (bridge?.episodeTitle?.isNotEmpty == true ? bridge!.episodeTitle! : null);
                final statusBadge = isActive
                    ? '伴看进行中'
                    : (bridgeReachable
                        ? '采集就绪'
                        : (canAutoStart ? '自动拉起' : '待启动'));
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
                final modeButtonLabel = switch (modeOverride) {
                  'variety' => '综艺模式',
                  'drama' => '影视模式',
                  _ => mode == 'variety' ? '自动·综艺' : '自动·影视',
                };

                String subtitle;
                if (isActive) {
                  final title = activity.title.isEmpty ? '伴看视频' : activity.title;
                  final parts = <String>[
                    '正在一起看：$title',
                    if (activeProgress != null && activeProgress.isNotEmpty) activeProgress,
                    if (relaySegmentsCount > 0) '已暂存 $relaySegmentsCount 段前情',
                  ];
                  subtitle = parts.join(' · ');
                } else if (bridgeReachable) {
                  subtitle = detectedTitle != null
                      ? '已检测到《$detectedTitle》${bridge?.progress?.isNotEmpty == true ? ' · ${bridge!.progress}' : ''}，开启后发消息会自动附带四宫格与台词。'
                      : '本地伴看服务已连通，开启后发消息会自动附带最新四宫格与台词。';
                } else if (canAutoStart) {
                  subtitle = '点击「开始一起看」会自动拉起本地采集服务，发消息时自动附带实时画面与字幕。';
                } else if (autoStartEnabled && bridge?.configured == true) {
                  subtitle =
                      '未配置可用本地采集命令或当前为远程地址；可到「设置 → 工具与设备」配置，或手动运行 cowatch serve。';
                } else {
                  subtitle = '先在终端运行 cowatch serve，再点「开始一起看」，发消息时会自动附带实时画面与字幕。';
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
                        ],
                      ),
                      const SizedBox(height: 8),
                      Text(
                        subtitle,
                        style: TextStyle(
                          fontSize: 12,
                          color: colors.inkQuiet,
                          height: 1.45,
                        ),
                      ),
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
                      const SizedBox(height: 8),
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              '看剧时允许主动搭话',
                              style: TextStyle(
                                fontSize: 12,
                                color: colors.inkDeep,
                              ),
                            ),
                          ),
                          SizedBox(
                            height: 26,
                            child: Transform.scale(
                              scale: 0.78,
                              alignment: Alignment.centerRight,
                              child: Switch.adaptive(
                                key: const Key('cinema_card_proactive_switch'),
                                value: proactiveEnabled,
                                onChanged: _busy ? null : _toggleProactiveComment,
                              ),
                            ),
                          ),
                        ],
                      ),
                      if (isActive && widget.controller.cinemaOverlay.isSupported) ...[
                        const SizedBox(height: 6),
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
                                        overlayOn
                                            ? '已开启 · 按 $hotkeyLabel 在全屏视频上呼出输入，AI 将自动收紧篇幅'
                                            : '浮在全屏视频角落，不切屏不挡字幕（$hotkeyLabel 呼出）',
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
                      const SizedBox(height: 8),
                      SizedBox(
                        width: double.infinity,
                        child: Wrap(
                          alignment: WrapAlignment.spaceBetween,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          spacing: 4,
                          runSpacing: 6,
                          children: [
                            if (bridgeReachable || isActive)
                              Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  TextButton.icon(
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
                                  ),
                                  if (isActive) ...[
                                    const SizedBox(width: 2),
                                    PopupMenuButton<String>(
                                      key: const Key('cinema_mode_menu_button'),
                                      enabled: !_busy,
                                      tooltip: '切换内容识别模式（自动 / 影视 / 综艺）',
                                      padding: EdgeInsets.zero,
                                      onSelected: (next) async {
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
                                      },
                                      itemBuilder: (_) => <PopupMenuEntry<String>>[
                                        PopupMenuItem<String>(
                                          value: 'auto',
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
                                          value: 'drama',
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
                                          value: 'variety',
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
                                      child: Padding(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 5,
                                          vertical: 4,
                                        ),
                                        child: Row(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            Text(
                                              modeButtonLabel,
                                              style: TextStyle(
                                                fontSize: 12,
                                                color: _busy ? colors.inkFaint : colors.accent,
                                                fontWeight: FontWeight.w500,
                                              ),
                                            ),
                                            const SizedBox(width: 2),
                                            Icon(
                                              PhosphorIconsLight.caretDown,
                                              size: 12,
                                              color: _busy ? colors.inkFaint : colors.accent,
                                            ),
                                          ],
                                        ),
                                      ),
                                    ),
                                  ],
                                ],
                              )
                            else
                              const SizedBox.shrink(),
                            if (isActive)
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
                                child: const Text('结束伴看', style: TextStyle(fontSize: 12)),
                              )
                            else
                              FilledButton(
                                key: const Key('start_activity_button'),
                                onPressed: _busy ? null : _handleStart,
                                style: FilledButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 10,
                                    vertical: 6,
                                  ),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: Text(
                                  _busy
                                      ? (!bridgeReachable && canAutoStart ? '拉起并开启…' : '开启中…')
                                      : '开始一起看',
                                  style: const TextStyle(fontSize: 12),
                                ),
                              ),
                          ],
                        ),
                      ),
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
                              : (activity?.title.isNotEmpty == true ? activity!.title : null);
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
                                  '尚未录入角色，可一键导入主演表或看剧时自动收录。',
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

/// 桌面端右上角就近弹出的常用活动轻量 Popover（无黑幕遮罩，高度自适应）。
Future<void> showActivityPopover(
  BuildContext context, {
  required GlobalKey anchorKey,
  required AppController controller,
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
      final maxRight = math.max(12.0, overlay.size.width - 312.0);
      right = (overlay.size.width - bottomRight.dx).clamp(12.0, maxRight);
    }
  }

  return showGeneralDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierLabel: '关闭常用活动',
    barrierColor: Colors.transparent,
    transitionDuration: const Duration(milliseconds: 140),
    pageBuilder: (dialogCtx, _, __) {
      return Stack(
        children: [
          Positioned(
            top: top,
            right: right,
            width: 296,
            child: ActivityPopoverCard(
              controller: controller,
              onClose: () => Navigator.of(dialogCtx).pop(),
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
  });

  final AppController controller;
  final VoidCallback onClose;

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
                  '常用活动',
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
            ActivityCardBody(
              controller: controller,
              onAfterEnd: onClose,
            ),
            const SizedBox(height: 10),
            _MusicQuickEntryCard(
              controller: controller,
              onBeforeOpen: onClose,
            ),
          ],
        ),
      ),
    );
  }
}

/// 窄屏右抽屉（常用活动）：放映伴看实时卡片与快捷操作。
class RightActivityDrawer extends StatelessWidget {
  const RightActivityDrawer({
    super.key,
    required this.controller,
  });

  final AppController controller;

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
                    '常用活动',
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
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 20),
              child: Text(
                '一起看片，或开启新的共处时光。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.4),
              ),
            ),
            const SizedBox(height: 12),
            Divider(height: 1, color: colors.hairline),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.all(16),
                children: [
                  ActivityCardBody(
                    controller: controller,
                    onAfterEnd: () => Navigator.of(context).pop(),
                  ),
                  const SizedBox(height: 12),
                  _MusicQuickEntryCard(
                    controller: controller,
                    onBeforeOpen: () => Navigator.of(context).pop(),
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
        final subtitle = music.state.soundTrackMode == 'noise'
            ? '白噪音 · $noiseLabel'
            : (track != null ? '${track.title} · ${track.artist}' : '选歌、歌词同步、雨声/微风白噪音');
        return InkWell(
          key: const Key('activity_music_entry_card'),
          borderRadius: BorderRadius.circular(14),
          onTap: () {
            onBeforeOpen();
            unawaited(showMusicDrawerSheet(context, controller: controller));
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
                        '一起听 · 唱片与声景',
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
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
