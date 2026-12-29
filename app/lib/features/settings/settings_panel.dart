import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/notifications/local_notifier.dart';
import '../../core/perception/perception_reporter.dart';
import '../../core/state/app_controller.dart';
import '../../shared/qr_code_view.dart';
import '../../shared/theme.dart';
import 'cloud_backup_card.dart';
import 'oauth_login_dialog.dart';

/// 设置分组：服务商池与模型槽位拆分，辅以用量、作息、余光感知、外观、工具/设备、独立 MCP 扩展与关于数据。
enum SettingsSection {
  modelProviders,
  modelUsage,
  usage,
  rhythmNotify,
  perception,
  appearance,
  toolsDevices,
  mcpExtensions,
  about,
}

extension SettingsSectionMeta on SettingsSection {
  String get title => switch (this) {
        SettingsSection.modelProviders => '模型服务商',
        SettingsSection.modelUsage => '模型配置',
        SettingsSection.usage => '用量',
        SettingsSection.rhythmNotify => '作息与通知',
        SettingsSection.perception => '余光感知',
        SettingsSection.appearance => '居所与外观',
        SettingsSection.toolsDevices => '工具与设备',
        SettingsSection.mcpExtensions => 'MCP 扩展',
        SettingsSection.about => '关于与数据',
      };

  IconData get icon => switch (this) {
        SettingsSection.modelProviders => PhosphorIconsLight.cube,
        SettingsSection.modelUsage => PhosphorIconsLight.slidersHorizontal,
        SettingsSection.usage => PhosphorIconsLight.chartBar,
        SettingsSection.rhythmNotify => PhosphorIconsLight.moonStars,
        SettingsSection.perception => PhosphorIconsLight.compass,
        SettingsSection.appearance => PhosphorIconsLight.palette,
        SettingsSection.toolsDevices => PhosphorIconsLight.wrench,
        SettingsSection.mcpExtensions => PhosphorIconsLight.plugsConnected,
        SettingsSection.about => PhosphorIconsLight.info,
      };
}

/// 桌面端居中双栏设置弹层；窄屏（< 640px）自动转为贴底圆角面板并配合单栏导航，避免内容区被左侧栏挤压溢出。
Future<void> showSettingsDialog(
  BuildContext context, {
  required AppController controller,
  ImageFilePicker? imagePicker,
  SettingsSection initialSection = SettingsSection.modelUsage,
}) {
  return showDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierColor: Colors.black.withValues(alpha: 0.28),
    builder: (dialogCtx) {
      final colors = dialogCtx.colors;
      final media = MediaQuery.of(dialogCtx);
      final size = media.size;
      final isNarrow = size.width < 640;
      final topInset = math.max(24.0, media.padding.top + 8);
      final dialogWidth = isNarrow ? size.width : math.min(760.0, size.width - 48);
      final dialogHeight = isNarrow
          ? math.min(size.height * 0.9, math.max(0.0, size.height - topInset))
          : math.min(620.0, size.height * 0.84);

      return Dialog(
        key: const Key('settings_modal_dialog'),
        alignment: isNarrow ? Alignment.bottomCenter : Alignment.center,
        backgroundColor: colors.mineralCanvas,
        insetPadding: isNarrow
            ? EdgeInsets.only(top: topInset)
            : const EdgeInsets.symmetric(horizontal: 24, vertical: 24),
        shape: RoundedRectangleBorder(
          borderRadius: isNarrow
              ? const BorderRadius.vertical(top: Radius.circular(18))
              : BorderRadius.circular(16),
          side: BorderSide(color: colors.hairline),
        ),
        clipBehavior: Clip.antiAlias,
        child: SizedBox(
          width: dialogWidth,
          height: dialogHeight,
          child: SafeArea(
            top: false,
            left: isNarrow,
            right: isNarrow,
            bottom: isNarrow,
            child: SettingsPanelContent(
              controller: controller,
              imagePicker: imagePicker,
              initialSection: initialSection,
              onClose: () => Navigator.of(dialogCtx).pop(),
            ),
          ),
        ),
      );
    },
  );
}

/// 侧边栏快捷外观浮层（无黑幕遮罩，可直接看着主聊天纸面预览配色）。
Future<void> showAppearancePopover(
  BuildContext context, {
  required GlobalKey anchorKey,
  required AppController controller,
}) {
  final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
  if (!isWide) {
    return showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      elevation: 0,
      builder: (sheetCtx) {
        final sheetColors = sheetCtx.colors;
        return Material(
          key: const Key('appearance_bottom_sheet_card'),
          color: sheetColors.letterSurface,
          shape: RoundedRectangleBorder(
            borderRadius: const BorderRadius.vertical(top: Radius.circular(16)),
            side: BorderSide(color: sheetColors.hairline),
          ),
          clipBehavior: Clip.antiAlias,
          child: SafeArea(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 18),
              child: AppearanceQuickCard(
                controller: controller,
                onClose: () => Navigator.of(sheetCtx).pop(),
              ),
            ),
          ),
        );
      },
    );
  }

  double bottom = 58;
  double left = 16;
  final anchorCtx = anchorKey.currentContext;
  if (anchorCtx != null) {
    final box = anchorCtx.findRenderObject() as RenderBox?;
    final overlay = Overlay.maybeOf(context)?.context.findRenderObject() as RenderBox?;
    if (box != null && box.hasSize && overlay != null && overlay.hasSize) {
      final topLeft = box.localToGlobal(Offset.zero, ancestor: overlay);
      bottom = (overlay.size.height - topLeft.dy + 8).clamp(16.0, overlay.size.height - 240.0);
      left = topLeft.dx.clamp(12.0, math.max(12.0, overlay.size.width - 324.0));
    }
  }

  return showGeneralDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierLabel: '关闭外观快捷切换',
    barrierColor: Colors.transparent,
    transitionDuration: const Duration(milliseconds: 140),
    pageBuilder: (dialogCtx, _, __) {
      final colors = dialogCtx.colors;
      return Stack(
        children: [
          Positioned(
            left: left,
            bottom: bottom,
            width: 312,
            child: Material(
              key: const Key('appearance_popover_card'),
              color: colors.letterSurface,
              elevation: 8,
              shadowColor: Colors.black.withValues(alpha: 0.12),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(14),
                side: BorderSide(color: colors.hairline),
              ),
              clipBehavior: Clip.antiAlias,
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: AppearanceQuickCard(
                  controller: controller,
                  onClose: () => Navigator.of(dialogCtx).pop(),
                ),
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

/// 独立导出的上传贴纸弹窗（供贴纸选择面板右上角「+ 上传」直接调用）。
Future<void> showStickerUploadDialog(
  BuildContext context, {
  required AppController controller,
  ImageFilePicker? imagePicker,
}) {
  return showDialog<void>(
    context: context,
    builder: (_) => _StickerUploadDialog(
      controller: controller,
      imagePicker: imagePicker,
    ),
  );
}

/// 快捷外观主题卡片（复用于侧边栏 Popover 与移动端底部 Sheet）。
class AppearanceQuickCard extends StatelessWidget {
  const AppearanceQuickCard({
    super.key,
    required this.controller,
    required this.onClose,
  });

  final AppController controller;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Icon(PhosphorIconsLight.palette, size: 16, color: colors.inkDeep),
            const SizedBox(width: 7),
            Text(
              '外观主题',
              style: PsyberTheme.editorialSerif.copyWith(
                fontSize: 15,
                fontWeight: FontWeight.w500,
                color: colors.inkDeep,
              ),
            ),
            const Spacer(),
            IconButton(
              icon: const Icon(PhosphorIconsLight.x, size: 15),
              tooltip: '关闭',
              padding: EdgeInsets.zero,
              constraints: const BoxConstraints(minWidth: 24, minHeight: 24),
              onPressed: onClose,
            ),
          ],
        ),
        const SizedBox(height: 10),
        ThemePaletteSelector(controller: controller, framed: false),
      ],
    );
  }
}

/// 可复用的暖纸日夜双态外观选择器（跟随系统 / 暖纸白 / 曜夜暖黑）。
class ThemePaletteSelector extends StatelessWidget {
  const ThemePaletteSelector({
    super.key,
    required this.controller,
    this.framed = true,
  });

  final AppController controller;
  final bool framed;

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<ThemeMode>(
      valueListenable: controller.themeModeNotifier,
      builder: (context, currentMode, _) {
        final body = Row(
          children: [
            Expanded(
              child: _ThemeChip(
                key: const Key('theme_mode_system'),
                label: '跟随系统',
                icon: PhosphorIconsLight.circleHalf,
                selected: currentMode == ThemeMode.system,
                onTap: () => controller.setThemeMode(ThemeMode.system),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: _ThemeChip(
                key: const Key('theme_mode_light'),
                label: '暖纸白',
                icon: PhosphorIconsLight.sun,
                selected: currentMode == ThemeMode.light,
                onTap: () => controller.setThemeMode(ThemeMode.light),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: _ThemeChip(
                key: const Key('theme_mode_dark'),
                label: '曜夜暖黑',
                icon: PhosphorIconsLight.moon,
                selected: currentMode == ThemeMode.dark,
                onTap: () => controller.setThemeMode(ThemeMode.dark),
              ),
            ),
          ],
        );
        if (!framed) return body;
        return _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: body,
          ),
        );
      },
    );
  }
}

/// 桌面端居中双栏设置内容（左分组导航 + 右独立滚动区）。
class SettingsPanelContent extends StatefulWidget {
  const SettingsPanelContent({
    super.key,
    required this.controller,
    required this.onClose,
    this.imagePicker,
    this.initialSection = SettingsSection.modelUsage,
  });

  final AppController controller;
  final VoidCallback onClose;
  final ImageFilePicker? imagePicker;
  final SettingsSection initialSection;

  @override
  State<SettingsPanelContent> createState() => _SettingsPanelContentState();
}

class _SettingsPanelContentState extends State<SettingsPanelContent> {
  late SettingsSection _activeSection;

  @override
  void initState() {
    super.initState();
    _activeSection = widget.initialSection;
    unawaited(widget.controller.loadSettings());
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    return LayoutBuilder(
      builder: (context, constraints) {
        final isCompact = constraints.maxWidth < 560;
        if (isCompact) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(
                height: 50,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 0, 8, 0),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          _activeSection.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: PsyberTheme.editorialSerif.copyWith(
                            fontSize: 16.5,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      IconButton(
                        key: const Key('close_settings_button'),
                        icon: const Icon(PhosphorIconsLight.x, size: 19),
                        tooltip: '关闭设置',
                        onPressed: widget.onClose,
                      ),
                    ],
                  ),
                ),
              ),
              SizedBox(
                height: 44,
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.fromLTRB(14, 2, 14, 8),
                  itemCount: SettingsSection.values.length,
                  separatorBuilder: (_, __) => const SizedBox(width: 6),
                  itemBuilder: (context, index) {
                    final section = SettingsSection.values[index];
                    final selected = _activeSection == section;
                    return Material(
                      color: selected ? colors.accentSoft : colors.letterSurface,
                      borderRadius: BorderRadius.circular(10),
                      child: InkWell(
                        key: Key('settings_nav_${section.name}'),
                        borderRadius: BorderRadius.circular(10),
                        onTap: () => setState(() => _activeSection = section),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(
                              color: selected ? colors.accentBorder : colors.hairline,
                            ),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                section.icon,
                                size: 14,
                                color: selected ? colors.inkDeep : colors.inkQuiet,
                              ),
                              const SizedBox(width: 5),
                              Text(
                                section.title,
                                style: TextStyle(
                                  fontSize: 12,
                                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                                  color: selected ? colors.inkDeep : colors.inkQuiet,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    );
                  },
                ),
              ),
              Divider(height: 1, color: colors.hairline),
              Expanded(
                child: _SettingsSectionBody(
                  key: ValueKey(_activeSection),
                  section: _activeSection,
                  controller: widget.controller,
                  imagePicker: widget.imagePicker,
                  onCloseSettings: widget.onClose,
                ),
              ),
            ],
          );
        }

        return Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // 左侧固定分组导航
            Container(
              width: 184,
              decoration: BoxDecoration(
                color: colors.letterSurface,
                border: Border(right: BorderSide(color: colors.hairline)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(18, 18, 14, 14),
                    child: Text(
                      '偏好与设置',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 17,
                        fontWeight: FontWeight.w500,
                        color: colors.inkDeep,
                      ),
                    ),
                  ),
                  Expanded(
                    child: ListView(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 2),
                      children: [
                        for (final section in SettingsSection.values)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: _NavRailTile(
                              key: Key('settings_nav_${section.name}'),
                              icon: section.icon,
                              label: section.title,
                              selected: _activeSection == section,
                              onTap: () => setState(() => _activeSection = section),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
            // 右侧独立内容区
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  SizedBox(
                    height: 54,
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(22, 0, 12, 0),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              _activeSection.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: PsyberTheme.editorialSerif.copyWith(
                                fontSize: 16.5,
                                fontWeight: FontWeight.w500,
                                color: colors.inkDeep,
                              ),
                            ),
                          ),
                          IconButton(
                            key: const Key('close_settings_button'),
                            icon: const Icon(PhosphorIconsLight.x, size: 19),
                            tooltip: '关闭设置 (Esc)',
                            onPressed: widget.onClose,
                          ),
                        ],
                      ),
                    ),
                  ),
                  Divider(height: 1, color: colors.hairline),
                  Expanded(
                    child: _SettingsSectionBody(
                      key: ValueKey(_activeSection),
                      section: _activeSection,
                      controller: widget.controller,
                      imagePicker: widget.imagePicker,
                      onCloseSettings: widget.onClose,
                    ),
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }
}

/// 窄屏/移动端使用的全屏两级导航设置页。
class SettingsPage extends StatefulWidget {
  const SettingsPage({
    super.key,
    required this.controller,
    this.imagePicker,
    this.initialSection,
  });

  final AppController controller;
  final ImageFilePicker? imagePicker;
  final SettingsSection? initialSection;

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  @override
  void initState() {
    super.initState();
    unawaited(widget.controller.loadSettings());
  }

  String _summaryFor(
    SettingsSection section,
    SettingsSnapshot? snap,
    ThemeMode mode,
    PsyberPalette? palette,
  ) {
    switch (section) {
      case SettingsSection.modelProviders:
        final count = snap?.providers.values.where((p) => p.authStatus == 'configured').length ?? 0;
        return count > 0 ? '已配置 $count 个模型服务商' : '未配置';
      case SettingsSection.modelUsage:
        final slot = snap?.chatSlot;
        if (slot != null && slot.model.isNotEmpty) {
          return '${slot.provider} · ${slot.model}';
        }
        return '未选择主模型';
      case SettingsSection.usage:
        return 'Token 与费用';
      case SettingsSection.rhythmNotify:
        final c = snap?.circadian;
        final p = snap?.pulse;
        if (c != null) {
          final pulseTag = switch (p?.mode) {
            'shadow' => ' · 脉冲影子观察',
            'active' => ' · 周期脉冲开启',
            _ => '',
          };
          return '夜间静默 ${c.sleepStart} – ${c.sleepEnd}$pulseTag';
        }
        return '作息与推送';
      case SettingsSection.perception:
        final p = snap?.perception;
        if (p == null) return '默认关闭（零静默采集）';
        final activeNames = <String>[
          if (p.housePresenceEnabled) '同屋在场感',
          if (p.enabled && p.deskEnabled) '桌面',
          if (p.enabled && p.placeEnabled) '地点',
          if (p.enabled && p.phoneEnabled) '专注态',
          if (p.enabled && p.weatherEnabled) '天气',
          if (p.enabled && p.musicEnabled) '音乐',
          if (p.enabled && p.routineEnabled) '节律',
          if (p.enabled && p.ambientEnabled) '环境',
          if (p.enabled && p.presenceEnabled) '在场感',
          if (p.enabled && p.calendarBusyEnabled) '忙闲',
        ];
        if (!p.enabled && !p.housePresenceEnabled) return '默认关闭（零静默采集）';
        if (activeNames.isEmpty) return '已启用 · 尚未开启具体感知源';
        return '已开启 ${activeNames.length} 路 · ${activeNames.join(' / ')}';
      case SettingsSection.appearance:
        return switch (mode) {
          ThemeMode.system => '跟随系统',
          ThemeMode.light => '暖纸白',
          ThemeMode.dark => '曜夜暖黑',
        };
      case SettingsSection.toolsDevices:
        final builtinToolCount =
            (snap?.tools ?? const <ToolCatalogItemView>[])
                .where((t) => !t.name.startsWith('mcp.'))
                .length;
        final devCount = snap?.devices.length ?? 0;
        final searchTag = snap?.webSearch.isReady == true ? '联网搜索已就绪 · ' : '';
        return builtinToolCount > 0
            ? '$searchTag$builtinToolCount 个内置工具 · $devCount 台设备'
            : '$searchTag$devCount 台已配对设备';
      case SettingsSection.mcpExtensions:
        final memEnabled = snap?.memoryMcp.enabled == true;
        final servers = snap?.mcpServers ?? const <McpServerView>[];
        final memTag = memEnabled ? 'Mem-mcp 已开启' : '';
        if (servers.isEmpty) {
          return memEnabled ? 'Mem-mcp 已开启 · 尚未挂载外部 MCP 服务' : '尚未挂载外部 MCP 服务';
        }
        final enabledCount = servers.where((s) => s.enabled).length;
        final toolCount = servers.fold<int>(0, (sum, s) => sum + s.toolCount);
        final extTag = '已开启 $enabledCount / ${servers.length} 个服务 · $toolCount 个工具';
        return memTag.isNotEmpty ? '$memTag · $extTag' : extTag;
      case SettingsSection.about:
        final ver = snap?.systemInfo?.version ?? '0.1.0';
        return '版本 $ver';
    }
  }

  void _openSection(SettingsSection section) {
    unawaited(
      Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => _SettingsMobileDetailPage(
            section: section,
            controller: widget.controller,
            imagePicker: widget.imagePicker,
            onCloseAll: () => Navigator.of(context).pop(),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (widget.initialSection != null) {
      return _SettingsMobileDetailPage(
        section: widget.initialSection!,
        controller: widget.controller,
        imagePicker: widget.imagePicker,
        onCloseAll: () => Navigator.of(context).pop(),
      );
    }

    final colors = context.colors;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;

    return Scaffold(
      key: const Key('settings_mobile_page'),
      backgroundColor: colors.mineralCanvas,
      body: SafeArea(
        child: Padding(
          padding: EdgeInsets.only(top: isMacOs ? 28 : 0),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(
                height: 52,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(18, 0, 10, 0),
                  child: Row(
                    children: [
                      Text(
                        '偏好与设置',
                        style: PsyberTheme.editorialSerif.copyWith(
                          fontSize: 17.5,
                          fontWeight: FontWeight.w500,
                          color: colors.inkDeep,
                        ),
                      ),
                      const Spacer(),
                      IconButton(
                        key: const Key('close_settings_button'),
                        icon: const Icon(PhosphorIconsLight.x, size: 19),
                        tooltip: '关闭设置',
                        onPressed: () => Navigator.of(context).pop(),
                      ),
                    ],
                  ),
                ),
              ),
              Divider(height: 1, color: colors.hairline),
              Expanded(
                child: ValueListenableBuilder<SettingsSnapshot?>(
                  valueListenable: widget.controller.settingsNotifier,
                  builder: (context, snap, _) => ValueListenableBuilder<ThemeMode>(
                    valueListenable: widget.controller.themeModeNotifier,
                    builder: (context, mode, _) => ValueListenableBuilder<PsyberPalette?>(
                      valueListenable: widget.controller.paletteNotifier,
                      builder: (context, palette, _) {
                        return ListView(
                          padding: const EdgeInsets.all(16),
                          children: [
                            _SurfaceBox(
                              child: Column(
                                children: [
                                  for (var i = 0; i < SettingsSection.values.length; i++) ...[
                                    if (i > 0) Divider(height: 1, color: colors.hairline),
                                    ListTile(
                                      key: Key(
                                        'settings_mobile_item_${SettingsSection.values[i].name}',
                                      ),
                                      leading: Icon(
                                        SettingsSection.values[i].icon,
                                        size: 20,
                                        color: colors.inkDeep,
                                      ),
                                      title: Text(
                                        SettingsSection.values[i].title,
                                        style: TextStyle(
                                          fontSize: 14.5,
                                          fontWeight: FontWeight.w500,
                                          color: colors.inkDeep,
                                        ),
                                      ),
                                      subtitle: Text(
                                        _summaryFor(
                                          SettingsSection.values[i],
                                          snap,
                                          mode,
                                          palette,
                                        ),
                                        style: TextStyle(
                                          fontSize: 12,
                                          color: colors.inkQuiet,
                                        ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      trailing: Icon(
                                        PhosphorIconsLight.caretRight,
                                        size: 16,
                                        color: colors.inkFaint,
                                      ),
                                      onTap: () => _openSection(SettingsSection.values[i]),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SettingsMobileDetailPage extends StatelessWidget {
  const _SettingsMobileDetailPage({
    required this.section,
    required this.controller,
    required this.onCloseAll,
    this.imagePicker,
  });

  final SettingsSection section;
  final AppController controller;
  final VoidCallback onCloseAll;
  final ImageFilePicker? imagePicker;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
    return Scaffold(
      backgroundColor: colors.mineralCanvas,
      body: SafeArea(
        child: Padding(
          padding: EdgeInsets.only(top: isMacOs ? 28 : 0),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(
                height: 52,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(6, 0, 10, 0),
                  child: Row(
                    children: [
                      IconButton(
                        key: const Key('settings_mobile_back_button'),
                        icon: const Icon(PhosphorIconsLight.caretLeft, size: 20),
                        tooltip: '返回',
                        onPressed: () => Navigator.of(context).pop(),
                      ),
                      Text(
                        section.title,
                        style: PsyberTheme.editorialSerif.copyWith(
                          fontSize: 17,
                          fontWeight: FontWeight.w500,
                          color: colors.inkDeep,
                        ),
                      ),
                      const Spacer(),
                      IconButton(
                        key: const Key('close_settings_button'),
                        icon: const Icon(PhosphorIconsLight.x, size: 19),
                        tooltip: '关闭设置',
                        onPressed: () {
                          Navigator.of(context).pop();
                          onCloseAll();
                        },
                      ),
                    ],
                  ),
                ),
              ),
              Divider(height: 1, color: colors.hairline),
              Expanded(
                child: _SettingsSectionBody(
                  section: section,
                  controller: controller,
                  imagePicker: imagePicker,
                  onCloseSettings: () {
                    Navigator.of(context).pop();
                    onCloseAll();
                  },
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 单个设置分组的主体内容（复用于桌面弹层右侧与移动端二级详情页）。
class _SettingsSectionBody extends StatefulWidget {
  const _SettingsSectionBody({
    super.key,
    required this.section,
    required this.controller,
    required this.onCloseSettings,
    this.imagePicker,
  });

  final SettingsSection section;
  final AppController controller;
  final VoidCallback onCloseSettings;
  final ImageFilePicker? imagePicker;

  @override
  State<_SettingsSectionBody> createState() => _SettingsSectionBodyState();
}

class _SettingsSectionBodyState extends State<_SettingsSectionBody> {
  final _webhookUrlCtrl = TextEditingController();
  final _barkServerUrlCtrl = TextEditingController();
  final _barkKeyCtrl = TextEditingController();
  final _ntfyServerUrlCtrl = TextEditingController();
  final _ntfyTopicCtrl = TextEditingController();
  final _ntfyTokenCtrl = TextEditingController();

  String _sleepStart = '23:30';
  String _sleepEnd = '07:30';
  bool _proactiveEnabled = true;
  int _dailyWakeBudget = 5;
  String _pulseMode = 'off';
  int _pulseIntervalMin = 30;
  int _pulseMinCooldownMin = 120;
  double _pulseThreshold = 0.65;
  bool _desktopNotifyEnabled = true;
  bool _webhookEnabled = false;
  bool _barkEnabled = false;
  bool _hasBarkKey = false;
  bool _ntfyEnabled = false;
  bool _hasNtfyToken = false;
  bool _savingRhythm = false;
  bool _testingNotifications = false;
  String? _rhythmFeedback;
  String? _rhythmError;
  bool _hydrated = false;

  bool _uploadingAvatar = false;
  String? _avatarHint;
  bool _mcpBusy = false;
  bool _cinemaAdvancedExpanded = false;
  bool _cinemaForceExternal = false;

  Future<void> _runMcpMutation(Future<void> Function() task) async {
    if (_mcpBusy) return;
    setState(() => _mcpBusy = true);
    try {
      await task();
    } finally {
      if (mounted) setState(() => _mcpBusy = false);
    }
  }

  @override
  void initState() {
    super.initState();
    _syncFromSnapshot(widget.controller.settingsNotifier.value);
    widget.controller.settingsNotifier.addListener(_onSettingsChanged);
  }

  void _onSettingsChanged() {
    if (!mounted) return;
    _syncFromSnapshot(widget.controller.settingsNotifier.value);
  }

  void _syncFromSnapshot(SettingsSnapshot? snap) {
    if (snap == null) return;
    if (!_hydrated) {
      _sleepStart = snap.circadian.sleepStart;
      _sleepEnd = snap.circadian.sleepEnd;
      _webhookUrlCtrl.text = snap.webhookUrl;
      _barkServerUrlCtrl.text = snap.barkServerUrl;
      _ntfyServerUrlCtrl.text = snap.ntfyServerUrl;
      _ntfyTopicCtrl.text = snap.ntfyTopic;
      _proactiveEnabled = snap.circadian.proactiveEnabled;
      _dailyWakeBudget = snap.circadian.dailyWakeBudget;
      _pulseMode = snap.pulse.mode;
      _pulseIntervalMin = snap.pulse.intervalMin;
      _pulseMinCooldownMin = snap.pulse.minCooldownMin;
      _pulseThreshold = snap.pulse.threshold;
      _desktopNotifyEnabled = snap.desktopNotifyEnabled;
      _webhookEnabled = snap.webhookEnabled;
      _barkEnabled = snap.barkEnabled;
      _hasBarkKey = snap.hasBarkKey;
      _ntfyEnabled = snap.ntfyEnabled;
      _hasNtfyToken = snap.hasNtfyToken;
      _hydrated = true;
    } else {
      _dailyWakeBudget = snap.circadian.dailyWakeBudget;
      _pulseMode = snap.pulse.mode;
      _pulseIntervalMin = snap.pulse.intervalMin;
      _pulseMinCooldownMin = snap.pulse.minCooldownMin;
      _pulseThreshold = snap.pulse.threshold;
      _hasBarkKey = snap.hasBarkKey;
      _hasNtfyToken = snap.hasNtfyToken;
    }
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.controller.settingsNotifier.removeListener(_onSettingsChanged);
    _webhookUrlCtrl.dispose();
    _barkServerUrlCtrl.dispose();
    _barkKeyCtrl.dispose();
    _ntfyServerUrlCtrl.dispose();
    _ntfyTopicCtrl.dispose();
    _ntfyTokenCtrl.dispose();
    super.dispose();
  }

  TimeOfDay _parseTime(String raw, TimeOfDay fallback) {
    final parts = raw.trim().split(':');
    if (parts.length != 2) return fallback;
    final h = int.tryParse(parts[0]);
    final m = int.tryParse(parts[1]);
    if (h == null || m == null || h < 0 || h > 23 || m < 0 || m > 59) {
      return fallback;
    }
    return TimeOfDay(hour: h, minute: m);
  }

  String _formatTime(TimeOfDay t) {
    final hh = t.hour.toString().padLeft(2, '0');
    final mm = t.minute.toString().padLeft(2, '0');
    return '$hh:$mm';
  }

  Future<void> _pickCircadianTime({required bool isStart}) async {
    final current = isStart
        ? _parseTime(_sleepStart, const TimeOfDay(hour: 23, minute: 30))
        : _parseTime(_sleepEnd, const TimeOfDay(hour: 7, minute: 30));
    final picked = await showTimePicker(
      context: context,
      initialTime: current,
      builder: (ctx, child) {
        return MediaQuery(
          data: MediaQuery.of(ctx).copyWith(alwaysUse24HourFormat: true),
          child: child ?? const SizedBox.shrink(),
        );
      },
    );
    if (picked == null || !mounted) return;
    setState(() {
      if (isStart) {
        _sleepStart = _formatTime(picked);
      } else {
        _sleepEnd = _formatTime(picked);
      }
    });
    await _saveCircadianAndNotifications();
  }

  Future<void> _saveCircadianAndNotifications() async {
    setState(() {
      _savingRhythm = true;
      _rhythmFeedback = null;
      _rhythmError = null;
    });
    try {
      final webhookUrl = _webhookUrlCtrl.text.trim();
      final barkServer = _barkServerUrlCtrl.text.trim();
      final barkKey = _barkKeyCtrl.text.trim();
      final ntfyServer = _ntfyServerUrlCtrl.text.trim();
      final ntfyTopic = _ntfyTopicCtrl.text.trim();
      final ntfyToken = _ntfyTokenCtrl.text.trim();
      final patch = <String, dynamic>{
        'circadian': {
          'sleepStart': _sleepStart,
          'sleepEnd': _sleepEnd,
          'proactiveEnabled': _proactiveEnabled,
          'dailyWakeBudget': _dailyWakeBudget,
        },
        'pulse': {
          'mode': _pulseMode,
          'intervalMin': _pulseIntervalMin,
          'minCooldownMin': _pulseMinCooldownMin,
          'threshold': _pulseThreshold,
        },
        'notifications': {
          'desktop': {'enabled': _desktopNotifyEnabled},
          if (webhookUrl.isNotEmpty || _webhookEnabled)
            'webhook': {
              'enabled': _webhookEnabled,
              'url': webhookUrl,
            },
          if (_barkEnabled || barkServer.isNotEmpty || barkKey.isNotEmpty || _hasBarkKey)
            'bark': {
              'enabled': _barkEnabled,
              if (barkServer.isNotEmpty) 'serverUrl': barkServer,
            },
          if (_ntfyEnabled || ntfyTopic.isNotEmpty || ntfyServer.isNotEmpty)
            'ntfy': {
              'enabled': _ntfyEnabled,
              'topic': ntfyTopic,
              if (ntfyServer.isNotEmpty) 'serverUrl': ntfyServer,
            },
        },
      };
      if (barkKey.isNotEmpty || ntfyToken.isNotEmpty) {
        patch['notificationSecrets'] = {
          if (barkKey.isNotEmpty) 'barkDeviceKey': barkKey,
          if (ntfyToken.isNotEmpty) 'ntfyToken': ntfyToken,
        };
      }
      await widget.controller.patchSettings(patch);
      if (!mounted) return;
      _barkKeyCtrl.clear();
      _ntfyTokenCtrl.clear();
      setState(() {
        _savingRhythm = false;
        _rhythmFeedback = '已自动保存并即时生效';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _savingRhythm = false;
        _rhythmError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _savingRhythm = false;
        _rhythmError = '保存失败，请检查网络或输入格式（如 23:30）';
      });
    }
  }

  Future<void> _handleTestNotifications() async {
    if (_testingNotifications) return;
    setState(() {
      _testingNotifications = true;
      _rhythmFeedback = null;
      _rhythmError = null;
    });
    try {
      if (LocalNotificationService.isSupported && _desktopNotifyEnabled) {
        await LocalNotificationService.requestPermission();
        await LocalNotificationService.show(
          id: 'test_${DateTime.now().millisecondsSinceEpoch}',
          title: 'Psyber 测试通知',
          body: 'Mac 客户端原生通知已连通。',
        );
      }
      final res = await widget.controller.testNotifications();
      if (!mounted || res == null) return;
      setState(() {
        _testingNotifications = false;
        if (res.suppressedReason == 'no_channels') {
          _rhythmError = '当前未启用任何离线通知通道';
        } else if (res.failedChannels.isNotEmpty && res.sentChannels.isEmpty) {
          _rhythmError = '发送失败：${res.failedChannels.join('、')}';
        } else if (res.failedChannels.isNotEmpty) {
          _rhythmFeedback = '已发送至 ${res.sentChannels.join('、')}（${res.failedChannels.join('、')} 失败）';
        } else {
          _rhythmFeedback = '测试通知已发送至：${res.sentChannels.join('、')}';
        }
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _testingNotifications = false;
        _rhythmError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _testingNotifications = false;
        _rhythmError = '测试通知发送失败，请检查网络';
      });
    }
  }


  Future<void> _handleUploadAvatar(String who) async {
    if (_uploadingAvatar) return;
    final picker = widget.imagePicker ?? defaultPlatformImagePicker;
    final picked = await picker();
    if (picked == null || !mounted) return;
    setState(() {
      _uploadingAvatar = true;
      _avatarHint = null;
    });
    try {
      await widget.controller.uploadAvatar(
        who: who,
        bytes: picked.bytes,
        filename: picked.filename,
        mimeType: picked.mimeType,
      );
      if (!mounted) return;
      final residentLabel =
          widget.controller.identityNotifier.value.displayResidentName;
      setState(() {
        _uploadingAvatar = false;
        _avatarHint = who == 'resident' ? '$residentLabel头像已更新' : '我的头像已更新';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _uploadingAvatar = false;
        _avatarHint = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _uploadingAvatar = false;
        _avatarHint = '头像上传失败，请稍后重试';
      });
    }
  }

  Future<void> _openMcpEditorDialog({McpPresetView? preset}) async {
    await showDialog<void>(
      context: context,
      builder: (ctx) => _McpEditorDialog(
        controller: widget.controller,
        preset: preset,
      ),
    );
  }

  Future<void> _openMcpPresetPicker() async {
    final presets = await widget.controller.loadMcpPresets();
    if (!mounted) return;
    final colors = context.colors;
    final picked = await showDialog<McpPresetView>(
      context: context,
      builder: (ctx) => Dialog(
        backgroundColor: colors.letterSurface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: colors.hairline),
        ),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 420),
          child: Padding(
            padding: const EdgeInsets.all(18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  '选择 MCP 生态预设',
                  style: TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
                const SizedBox(height: 10),
                if (presets.isEmpty)
                  Text(
                    '当前服务端未返回预设模板，可改用「自定义添加」。',
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  )
                else
                  for (final p in presets)
                    ListTile(
                      key: Key('mcp_preset_${p.id}'),
                      dense: true,
                      contentPadding: const EdgeInsets.symmetric(horizontal: 6),
                      title: Text(
                        p.label,
                        style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                      ),
                      subtitle: Text(
                        p.description,
                        style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                      ),
                      onTap: () => Navigator.of(ctx).pop(p),
                    ),
              ],
            ),
          ),
        ),
      ),
    );
    if (picked != null && mounted) {
      await _openMcpEditorDialog(preset: picked);
    }
  }


  Widget _buildPulseParamRow<T>({
    required PsyberColors colors,
    required String label,
    required List<(T, String)> options,
    required T selected,
    bool Function(T a, T b)? isSame,
    required String keyPrefix,
    required ValueChanged<T> onSelect,
  }) {
    final equals = isSame ?? (T a, T b) => a == b;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.center,
      children: [
        SizedBox(
          width: 62,
          child: Text(
            label,
            style: TextStyle(fontSize: 12, color: colors.inkQuiet),
          ),
        ),
        Expanded(
          child: Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final opt in options)
                InkWell(
                  key: Key('$keyPrefix${opt.$1}'),
                  borderRadius: BorderRadius.circular(6),
                  onTap: _savingRhythm || equals(selected, opt.$1)
                      ? null
                      : () => onSelect(opt.$1),
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                    decoration: BoxDecoration(
                      color: equals(selected, opt.$1)
                          ? colors.accent
                          : colors.mineralCanvas,
                      borderRadius: BorderRadius.circular(6),
                      border: Border.all(
                        color: equals(selected, opt.$1)
                            ? colors.accent
                            : colors.hairline,
                      ),
                    ),
                    child: Text(
                      opt.$2,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: equals(selected, opt.$1)
                            ? FontWeight.w600
                            : FontWeight.w400,
                        color: equals(selected, opt.$1)
                            ? colors.onAccent
                            : colors.inkDeep,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildRhythmNotifySection(BuildContext context) {
    final colors = context.colors;
    final residentSched = widget.controller.settingsNotifier.value?.residentSchedule;
    final residentLabel = widget.controller.identityNotifier.value.displayResidentName;
    return ListView(
      padding: const EdgeInsets.all(20),
      children: [
        const _SectionLabel('我的免打扰与唤醒护栏'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: _TimePickerBox(
                        key: const Key('sleep_start_picker'),
                        label: '夜间免打扰开始',
                        value: _sleepStart,
                        onTap: () => unawaited(_pickCircadianTime(isStart: true)),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: _TimePickerBox(
                        key: const Key('sleep_end_picker'),
                        label: '夜间免打扰结束',
                        value: _sleepEnd,
                        onTap: () => unawaited(_pickCircadianTime(isStart: false)),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                _QuietSwitchTile(
                  key: const Key('proactive_enabled_switch'),
                  contentPadding: const EdgeInsets.symmetric(vertical: 6),
                  title: '允许主动唤醒',
                  subtitle: '关闭后暂停主动招呼与自约闹钟（正常聊天、睡前整理与出勿扰回复不受影响）',
                  value: _proactiveEnabled,
                  onChanged: (v) {
                    setState(() => _proactiveEnabled = v);
                    unawaited(_saveCircadianAndNotifications());
                  },
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '每日主动唤醒额度',
                            style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            '限制自约闹钟、定点与闲置唤醒每日总次数（刚聊过或出勿扰回消息不扣额度）',
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 10),
                    IconButton(
                      key: const Key('wake_budget_dec_btn'),
                      tooltip: '减少',
                      icon: Icon(Icons.remove_circle_outline_rounded, size: 18, color: colors.inkQuiet),
                      onPressed: _savingRhythm || _dailyWakeBudget <= 0
                          ? null
                          : () {
                              setState(() => _dailyWakeBudget -= 1);
                              unawaited(_saveCircadianAndNotifications());
                            },
                    ),
                    Text(
                      '$_dailyWakeBudget',
                      key: const Key('wake_budget_value'),
                      style: PsyberTheme.monoStyle.copyWith(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    IconButton(
                      key: const Key('wake_budget_inc_btn'),
                      tooltip: '增加',
                      icon: Icon(Icons.add_circle_outline_rounded, size: 18, color: colors.inkQuiet),
                      onPressed: _savingRhythm || _dailyWakeBudget >= 48
                          ? null
                          : () {
                              setState(() => _dailyWakeBudget += 1);
                              unawaited(_saveCircadianAndNotifications());
                            },
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Divider(height: 1, color: colors.hairline),
                const SizedBox(height: 12),
                Text(
                  '周期脉冲唤醒门控',
                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                ),
                const SizedBox(height: 2),
                Text(
                  switch (_pulseMode) {
                    'shadow' => '影子观察：定时结合余光与近况打分并写 logs/pulse.jsonl，不真正唤醒，适合先试跑校准',
                    'active' => '正式开启：先过零消耗硬门禁，再按处境门控决定是否唤醒；决策模型不可用时自动退回保底心跳',
                    _ => '关闭：维持原有 4 小时固定间隔保底唤醒（随时可先切「影子观察」无打扰试跑）',
                  },
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
                const SizedBox(height: 10),
                Row(
                  children: [
                    for (final opt in const [
                      ('off', '关闭'),
                      ('shadow', '影子观察'),
                      ('active', '正式开启'),
                    ]) ...[
                      Expanded(
                        child: InkWell(
                          key: Key('pulse_mode_${opt.$1}'),
                          borderRadius: BorderRadius.circular(8),
                          onTap: _savingRhythm || _pulseMode == opt.$1
                              ? null
                              : () {
                                  setState(() => _pulseMode = opt.$1);
                                  unawaited(_saveCircadianAndNotifications());
                                },
                          child: Container(
                            padding: const EdgeInsets.symmetric(vertical: 8),
                            decoration: BoxDecoration(
                              color: _pulseMode == opt.$1
                                  ? colors.accent
                                  : colors.mineralCanvas,
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(
                                color: _pulseMode == opt.$1
                                    ? colors.accent
                                    : colors.hairline,
                              ),
                            ),
                            alignment: Alignment.center,
                            child: Text(
                              opt.$2,
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: _pulseMode == opt.$1
                                    ? FontWeight.w600
                                    : FontWeight.w400,
                                color: _pulseMode == opt.$1
                                    ? colors.onAccent
                                    : colors.inkDeep,
                              ),
                            ),
                          ),
                        ),
                      ),
                      if (opt.$1 != 'active') const SizedBox(width: 8),
                    ],
                  ],
                ),
                if (_pulseMode != 'off') ...[
                  const SizedBox(height: 10),
                  _buildPulseParamRow(
                    colors: colors,
                    label: '巡检间隔',
                    options: const [
                      (15, '15 分钟'),
                      (30, '30 分钟'),
                      (60, '60 分钟'),
                    ],
                    selected: _pulseIntervalMin,
                    keyPrefix: 'pulse_interval_',
                    onSelect: (v) {
                      setState(() => _pulseIntervalMin = v);
                      unawaited(_saveCircadianAndNotifications());
                    },
                  ),
                  const SizedBox(height: 8),
                  _buildPulseParamRow(
                    colors: colors,
                    label: '最小冷却',
                    options: const [
                      (60, '1 小时'),
                      (120, '2 小时'),
                      (180, '3 小时'),
                      (240, '4 小时'),
                    ],
                    selected: _pulseMinCooldownMin,
                    keyPrefix: 'pulse_cooldown_',
                    onSelect: (v) {
                      setState(() => _pulseMinCooldownMin = v);
                      unawaited(_saveCircadianAndNotifications());
                    },
                  ),
                  const SizedBox(height: 8),
                  _buildPulseParamRow<double>(
                    colors: colors,
                    label: '放行门槛',
                    options: const [
                      (0.55, '0.55 偏积极'),
                      (0.65, '0.65 均衡'),
                      (0.75, '0.75 偏克制'),
                    ],
                    selected: _pulseThreshold,
                    isSame: (a, b) => (a - b).abs() < 0.005,
                    keyPrefix: 'pulse_threshold_',
                    onSelect: (v) {
                      setState(() => _pulseThreshold = v);
                      unawaited(_saveCircadianAndNotifications());
                    },
                  ),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 18),
        _SectionLabel('$residentLabel 的自主作息（只读）'),
        _SurfaceBox(
          child: Padding(
            key: const Key('resident_schedule_readonly_card'),
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (residentSched != null) ...[
                  Text(
                    '今日已用唤醒额度：${residentSched.budgetUsed} / ${residentSched.budgetLimit}'
                    '${residentSched.nextWakeText != null ? ' · 下次 ${residentSched.nextWakeText}（${residentSched.nextWakeBy == 'alarm' ? '闹钟' : '定点'}${residentSched.nextWakeNote != null ? '：${residentSched.nextWakeNote}' : ''}）' : ''}',
                    style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                  ),
                  if (residentSched.inDnd) ...[
                    const SizedBox(height: 6),
                    Text(
                      '当前正处于自设勿扰时段${residentSched.dndPendingCount > 0 ? '（已暂缓 ${residentSched.dndPendingCount} 条消息，出勿扰后回复）' : ''}',
                      style: TextStyle(fontSize: 12, color: colors.thresholdAmber),
                    ),
                  ],
                ],
                const SizedBox(height: 8),
                if (residentSched == null ||
                    !residentSched.hasSchedule ||
                    (residentSched.daily.isEmpty &&
                        residentSched.alarms.isEmpty &&
                        residentSched.dnd.isEmpty &&
                        residentSched.triggers.isEmpty))
                  Text(
                    '$residentLabel 还没有给自己排定时作息（闹钟、每日定点、勿扰时段与感知条件触发器由它自己决定）。',
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  )
                else ...[
                  for (final d in residentSched.daily)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: Row(
                        children: [
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                            decoration: BoxDecoration(
                              color: colors.mineralCanvas,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              '每日 ${d.at}',
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              d.note ?? '每日定点',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 13, color: colors.inkDeep),
                            ),
                          ),
                        ],
                      ),
                    ),
                  for (final a in residentSched.alarms)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: Row(
                        children: [
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                            decoration: BoxDecoration(
                              color: colors.mineralCanvas,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              a.atText,
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 11.5, color: colors.inkDeep),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              a.note,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 13, color: colors.inkDeep),
                            ),
                          ),
                        ],
                      ),
                    ),
                  for (final r in residentSched.dnd)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: Row(
                        children: [
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                            decoration: BoxDecoration(
                              color: colors.mineralCanvas,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              '勿扰 ${r.from}–${r.to}',
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 11.5, color: colors.inkDeep),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              '${r.note != null ? '${r.note} · ' : ''}${r.exceptUrgent == true ? '急事可叫醒' : (r.exceptUrgent == false ? '用户消息可叫醒' : '出勿扰再看')}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                            ),
                          ),
                        ],
                      ),
                    ),
                  for (final t in residentSched.triggers)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                            decoration: BoxDecoration(
                              color: colors.mineralCanvas,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              t.on,
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 11, color: colors.inkDeep),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  t.note,
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 12.5, color: colors.inkDeep),
                                ),
                                Text(
                                  t.conditionSummary,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  if (residentSched.why != null && residentSched.why!.trim().isNotEmpty) ...[
                    const SizedBox(height: 4),
                    Text(
                      '排作息理由：${residentSched.why}',
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                  ],
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('离线触达'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _QuietSwitchTile(
                  key: const Key('desktop_notify_switch'),
                  contentPadding: const EdgeInsets.symmetric(vertical: 6),
                  title: '本机桌面通知',
                  value: _desktopNotifyEnabled,
                  onChanged: (v) {
                    setState(() => _desktopNotifyEnabled = v);
                    unawaited(_saveCircadianAndNotifications());
                  },
                ),
                _QuietSwitchTile(
                  key: const Key('webhook_enabled_switch'),
                  contentPadding: const EdgeInsets.symmetric(vertical: 6),
                  title: 'Webhook 离线推送',
                  value: _webhookEnabled,
                  onChanged: (v) {
                    setState(() => _webhookEnabled = v);
                    unawaited(_saveCircadianAndNotifications());
                  },
                ),
                if (_webhookEnabled || _webhookUrlCtrl.text.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: _webhookUrlCtrl,
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                          decoration: const InputDecoration(
                            labelText: 'Webhook URL',
                            hintText: 'https://...',
                            isDense: true,
                          ),
                          onSubmitted: (_) => unawaited(_saveCircadianAndNotifications()),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        onPressed: _savingRhythm
                            ? null
                            : () => unawaited(_saveCircadianAndNotifications()),
                        style: FilledButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        ),
                        child: const Text('保存', style: TextStyle(fontSize: 12.5)),
                      ),
                    ],
                  ),
                ],
                _QuietSwitchTile(
                  key: const Key('bark_enabled_switch'),
                  contentPadding: const EdgeInsets.symmetric(vertical: 6),
                  title: 'Bark 推送 (iOS)',
                  subtitle: _hasBarkKey ? '已配置' : 'iOS 推送',
                  value: _barkEnabled,
                  onChanged: (v) {
                    setState(() => _barkEnabled = v);
                    unawaited(_saveCircadianAndNotifications());
                  },
                ),
                if (_barkEnabled || _hasBarkKey) ...[
                  const SizedBox(height: 8),
                  TextField(
                    key: const Key('bark_key_field'),
                    controller: _barkKeyCtrl,
                    obscureText: true,
                    style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                    decoration: InputDecoration(
                      labelText: _hasBarkKey ? 'Bark Device Key（留空保持不变）' : 'Bark Device Key',
                      hintText: '从 Bark App 复制的 Key',
                      isDense: true,
                    ),
                    onSubmitted: (_) => unawaited(_saveCircadianAndNotifications()),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          key: const Key('bark_server_field'),
                          controller: _barkServerUrlCtrl,
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                          decoration: const InputDecoration(
                            labelText: 'Bark 服务器（可选）',
                            hintText: 'https://api.day.app',
                            isDense: true,
                          ),
                          onSubmitted: (_) => unawaited(_saveCircadianAndNotifications()),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        onPressed: _savingRhythm
                            ? null
                            : () => unawaited(_saveCircadianAndNotifications()),
                        style: FilledButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        ),
                        child: const Text('保存', style: TextStyle(fontSize: 12.5)),
                      ),
                    ],
                  ),
                ],
                _QuietSwitchTile(
                  key: const Key('ntfy_enabled_switch'),
                  contentPadding: const EdgeInsets.symmetric(vertical: 6),
                  title: 'ntfy 推送 (跨端)',
                  subtitle: '跨端推送',
                  value: _ntfyEnabled,
                  onChanged: (v) {
                    setState(() => _ntfyEnabled = v);
                    unawaited(_saveCircadianAndNotifications());
                  },
                ),
                if (_ntfyEnabled || _ntfyTopicCtrl.text.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  TextField(
                    key: const Key('ntfy_topic_field'),
                    controller: _ntfyTopicCtrl,
                    style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                    decoration: const InputDecoration(
                      labelText: 'ntfy Topic（必填）',
                      hintText: '例如 psyber-my-room',
                      isDense: true,
                    ),
                    onSubmitted: (_) => unawaited(_saveCircadianAndNotifications()),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    key: const Key('ntfy_server_field'),
                    controller: _ntfyServerUrlCtrl,
                    style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                    decoration: const InputDecoration(
                      labelText: 'ntfy 服务器（可选）',
                      hintText: 'https://ntfy.sh',
                      isDense: true,
                    ),
                    onSubmitted: (_) => unawaited(_saveCircadianAndNotifications()),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          key: const Key('ntfy_token_field'),
                          controller: _ntfyTokenCtrl,
                          obscureText: true,
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                          decoration: InputDecoration(
                            labelText: _hasNtfyToken ? '鉴权 Token（留空保持不变）' : '鉴权 Token（可选）',
                            isDense: true,
                          ),
                          onSubmitted: (_) => unawaited(_saveCircadianAndNotifications()),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        onPressed: _savingRhythm
                            ? null
                            : () => unawaited(_saveCircadianAndNotifications()),
                        style: FilledButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        ),
                        child: const Text('保存', style: TextStyle(fontSize: 12.5)),
                      ),
                    ],
                  ),
                ],
                const SizedBox(height: 12),
                OutlinedButton.icon(
                  key: const Key('test_notifications_button'),
                  onPressed: _testingNotifications
                      ? null
                      : () => unawaited(_handleTestNotifications()),
                  icon: const Icon(PhosphorIconsLight.bellRinging, size: 15),
                  label: Text(
                    _testingNotifications ? '正在发送测试…' : '发一条测试通知',
                    style: const TextStyle(fontSize: 12.5),
                  ),
                ),
                if (_rhythmError != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _rhythmError!,
                    style: TextStyle(color: colors.dangerInk, fontSize: 12),
                  ),
                ],
                if (_rhythmFeedback != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _rhythmFeedback!,
                    style: TextStyle(color: colors.statusSuccess, fontSize: 12),
                  ),
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildAppearanceSection(BuildContext context, SettingsSnapshot? snap) {
    final colors = context.colors;
    return ListView(
      padding: const EdgeInsets.all(20),
      children: [
        const _SectionLabel('外观主题'),
        ThemePaletteSelector(controller: widget.controller, framed: true),
        const SizedBox(height: 18),
        const _SectionLabel('居所双人头像'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: ValueListenableBuilder<IdentityInfo>(
                        valueListenable: widget.controller.identityNotifier,
                        builder: (context, identity, _) => OutlinedButton.icon(
                          key: const Key('upload_resident_avatar_button'),
                          onPressed: _uploadingAvatar
                              ? null
                              : () => unawaited(_handleUploadAvatar('resident')),
                          icon: const Icon(PhosphorIconsLight.sparkle, size: 15),
                          label: Text(
                            '${identity.displayResidentName}头像',
                            style: const TextStyle(fontSize: 12),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: OutlinedButton.icon(
                        key: const Key('upload_user_avatar_button'),
                        onPressed: _uploadingAvatar
                            ? null
                            : () => unawaited(_handleUploadAvatar('user')),
                        icon: const Icon(PhosphorIconsLight.user, size: 15),
                        label: const Text('我的头像', style: TextStyle(fontSize: 12)),
                      ),
                    ),
                  ],
                ),
                if (_avatarHint != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _avatarHint!,
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('自定义提示词（个人偏好）'),
        _UserPromptCard(controller: widget.controller, snap: snap),
        const SizedBox(height: 18),
        const _SectionLabel('对话自然感锚点'),
        _SurfaceBox(
          child: _QuietSwitchTile(
            key: const Key('dynamic_style_anchor_switch'),
            title: '开启尾部自然感锚点',
            subtitle: '每轮对话末尾附加极短微信感与第一人称思考锚点，减少客服腔与长回复；不影响 Prompt Cache',
            value: snap?.dynamicStyleAnchor ?? false,
            onChanged: (v) => unawaited(
              widget.controller.patchSettings({
                'dynamicStyleAnchor': v,
              }),
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildToolsDevicesSection(BuildContext context, SettingsSnapshot? snap) {
    final colors = context.colors;
    final currentDeviceId = widget.controller.profileNotifier.value?.deviceId ?? '';

    return ListView(
      key: const Key('settings_tools_devices_list'),
      padding: const EdgeInsets.all(20),
      children: [
        const _SectionLabel('联网搜索（内置常驻）'),
        _WebSearchCard(controller: widget.controller, snap: snap),
        const SizedBox(height: 18),
        const _SectionLabel('看风景（Windy 实景摄像头）'),
        _WorldWebcamCard(controller: widget.controller, snap: snap),
        const SizedBox(height: 18),
        const _SectionLabel('Psyber 内置能力与工具'),
        _AllToolsCatalogCard(controller: widget.controller, snap: snap),
        const SizedBox(height: 10),
        const _SectionLabel('本机授权目录（文件与终端）'),
        _AllowedDirsCard(controller: widget.controller, snap: snap),
        const SizedBox(height: 18),
        const _SectionLabel('已配对设备'),
        _SurfaceBox(
          child: Column(
            children: [
              if (snap != null && snap.devices.isNotEmpty) ...[
                for (var i = 0; i < snap.devices.length; i++) ...[
                  if (i > 0) Divider(height: 1, color: colors.hairline),
                  ListTile(
                    dense: true,
                    leading: Icon(
                      snap.devices[i].platform == 'ios' ||
                              snap.devices[i].platform == 'android'
                          ? PhosphorIconsLight.deviceMobile
                          : PhosphorIconsLight.laptop,
                      size: 18,
                      color: colors.inkQuiet,
                    ),
                    title: Row(
                      children: [
                        Flexible(
                          child: Text(
                            snap.devices[i].deviceName,
                            style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        if (snap.devices[i].deviceId == currentDeviceId) ...[
                          const SizedBox(width: 6),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 6,
                              vertical: 1.5,
                            ),
                            decoration: BoxDecoration(
                              color: colors.celadonWash,
                              borderRadius: BorderRadius.circular(6),
                              border: Border.all(color: colors.hairline),
                            ),
                            child: Text(
                              '本机',
                              style: TextStyle(
                                fontSize: 10.5,
                                color: colors.inkQuiet,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          ),
                        ],
                      ],
                    ),
                    subtitle: Text(
                      snap.devices[i].platform,
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                    trailing: snap.devices[i].deviceId == currentDeviceId
                        ? null
                        : TextButton(
                            onPressed: () => unawaited(
                              widget.controller
                                  .revokeOtherDevice(snap.devices[i].deviceId),
                            ),
                            child: Text(
                              '吊销',
                              style: TextStyle(
                                fontSize: 12,
                                color: colors.dangerInk,
                              ),
                            ),
                          ),
                  ),
                ],
                Divider(height: 1, color: colors.hairline),
              ],
              ListTile(
                key: const Key('pair_new_device_qr_button'),
                leading: Icon(
                  PhosphorIconsLight.qrCode,
                  size: 18,
                  color: colors.inkDeep,
                ),
                title: Text(
                  '配对新设备（扫码 / 配对码）',
                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                ),
                subtitle: Text(
                  '生成一次性二维码（5 分钟有效）',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
                trailing: Icon(
                  PhosphorIconsLight.caretRight,
                  size: 15,
                  color: colors.inkFaint,
                ),
                onTap: () => unawaited(
                  showDialog<void>(
                    context: context,
                    builder: (_) => _PairNewDeviceQrDialog(
                      controller: widget.controller,
                    ),
                  ),
                ),
              ),
              Divider(height: 1, color: colors.hairline),
              ListTile(
                key: const Key('disconnect_device_button'),
                leading: Icon(
                  PhosphorIconsLight.linkBreak,
                  size: 18,
                  color: colors.dangerInk,
                ),
                title: Text(
                  '断开本机连接并重新配对',
                  style: TextStyle(fontSize: 13.5, color: colors.dangerInk),
                ),
                onTap: () async {
                  widget.onCloseSettings();
                  await widget.controller.disconnect();
                },
              ),
            ],
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('评测与调试（进阶）'),
        _SurfaceBox(
          child: ValueListenableBuilder<bool>(
            valueListenable: widget.controller.recallEvalModeNotifier,
            builder: (context, enabled, _) => Column(
              children: [
                _QuietSwitchTile(
                  key: const Key('recall_eval_switch'),
                  title: '召回评测模式',
                  subtitle: '开启后在回复下显示「想起 N 张卡」',
                  value: enabled,
                  onChanged: widget.controller.toggleRecallEvalMode,
                ),
                if (enabled) ...[
                  Divider(height: 1, color: colors.hairline),
                  ValueListenableBuilder<IdentityInfo>(
                    valueListenable: widget.controller.identityNotifier,
                    builder: (context, identity, _) => _QuietSwitchTile(
                      key: const Key('recall_eval_notice_switch'),
                      title: '评测检视对${identity.displayResidentName}透明',
                      subtitle: '开启后如实告知${identity.displayResidentName}当前处于召回评测检视中',
                      value: snap?.recallEvalNoticeResident ?? false,
                      onChanged: (v) => unawaited(
                        widget.controller.patchSettings({
                          'recallEvalNoticeResident': v,
                        }),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('放映伴看采集（Cinema）'),
        _buildCinemaSection(context, snap),
      ],
    );
  }

  Widget _buildMcpSection(BuildContext context, SettingsSnapshot? snap) {
    final colors = context.colors;
    return ListView(
      key: const Key('settings_mcp_extensions_list'),
      padding: const EdgeInsets.all(20),
      children: [
        const _SectionLabel('记忆导出服务（Mem-mcp）'),
        _MemoryMcpCard(controller: widget.controller, snap: snap),
        const SizedBox(height: 18),
        const _SectionLabel('外部工具扩展（MCP）'),
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 10),
          child: Text(
            '外部 MCP 工具通过 Tier 3 按需检索调用，不影响主对话缓存。关闭单台服务总开关将立即停用它名下全部工具并保留配置与密钥。',
            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet, height: 1.45),
          ),
        ),
        _buildMcpServersSection(context, snap),
      ],
    );
  }

  Widget _buildMcpServersSection(BuildContext context, SettingsSnapshot? snap) {
    final colors = context.colors;
    final servers = snap?.mcpServers ?? const <McpServerView>[];
    final allTools = snap?.tools ?? const <ToolCatalogItemView>[];
    final disabledTools = Set<String>.from(snap?.disabledTools ?? const <String>[]);
    return _SurfaceBox(
      child: Padding(
        key: const Key('mcp_servers_section'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (servers.isEmpty)
              Text(
                '尚未挂载外部 MCP 服务。点击下方按钮从常用生态预设或自定义端点接入。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
              )
            else
              for (var i = 0; i < servers.length; i++) ...[
                if (i > 0) const Divider(height: 18),
                _McpServerItemTile(
                  server: servers[i],
                  serverTools: allTools
                      .where((t) => t.name.startsWith('mcp.${servers[i].id}.'))
                      .toList(growable: false),
                  busy: _mcpBusy,
                  onToggleServer: (nextEnabled) => unawaited(
                    _runMcpMutation(
                      () => widget.controller.patchSettings({
                        'mcpServers': [
                          for (final s in servers)
                            s.id == servers[i].id
                                ? s.toConfigJson(overrideEnabled: nextEnabled)
                                : s.toConfigJson(),
                        ],
                      }),
                    ),
                  ),
                  onReconnect: () => unawaited(
                    _runMcpMutation(() => widget.controller.reconnectMcpServer(servers[i].id)),
                  ),
                  onDelete: () => unawaited(
                    _runMcpMutation(
                      () => widget.controller.patchSettings({
                        'mcpServers': [
                          for (final s in servers)
                            if (s.id != servers[i].id) s.toConfigJson(),
                        ],
                      }),
                    ),
                  ),
                  onToggleChildTool: (tool, nextEnabled) {
                    final nextDisabled = Set<String>.from(disabledTools);
                    if (nextEnabled) {
                      nextDisabled.remove(tool.name);
                    } else {
                      nextDisabled.add(tool.name);
                    }
                    unawaited(
                      _runMcpMutation(
                        () => widget.controller.patchSettings({
                          'disabledTools': nextDisabled.toList(),
                        }),
                      ),
                    );
                  },
                ),
              ],
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton.icon(
                    key: const Key('mcp_add_preset_button'),
                    onPressed: () => unawaited(_openMcpPresetPicker()),
                    icon: const Icon(PhosphorIconsLight.plugsConnected, size: 15),
                    label: const Text('从预设添加', style: TextStyle(fontSize: 12)),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton.icon(
                    key: const Key('mcp_add_custom_button'),
                    onPressed: () => unawaited(_openMcpEditorDialog()),
                    icon: const Icon(PhosphorIconsLight.plus, size: 15),
                    label: const Text('自定义添加', style: TextStyle(fontSize: 12)),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _patchCinemaSwitch(Map<String, dynamic> patch) async {
    try {
      await widget.controller.patchSettings({'cinema': patch});
      await widget.controller.refreshCinemaBridgeStatus();
    } catch (_) {
      // 忽略网络抖动，控制器会保留上次有效状态
    }
  }

  Widget _buildCinemaModeChip({
    required Key key,
    required String label,
    required bool selected,
    required VoidCallback onTap,
  }) {
    final colors = context.colors;
    return Expanded(
      child: InkWell(
        key: key,
        onTap: onTap,
        borderRadius: BorderRadius.circular(8),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: selected ? colors.accentSoft : colors.mineralCanvas,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(
              color: selected ? colors.accentBorder : colors.hairline,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
              color: selected ? colors.inkDeep : colors.inkQuiet,
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildCinemaSection(BuildContext context, SettingsSnapshot? snap) {
    final colors = context.colors;
    final cinema = snap?.cinema ?? const CinemaSettings();
    final useExternal = _cinemaForceExternal || !cinema.isBuiltinEngine;
    final cmdDisplay = [
      if (cinema.command.isNotEmpty) cinema.command else '(未设置命令)',
      ...cinema.args,
    ].join(' ');
    final cwdDisplay = (cinema.cwd != null && cinema.cwd!.isNotEmpty)
        ? ' · 目录 ${cinema.cwd}'
        : '';
    return _SurfaceBox(
      child: Column(
        key: const Key('cinema_settings_section'),
        children: [
          _QuietSwitchTile(
            key: const Key('cinema_audio_rewind_switch'),
            title: '伴看音频回溯（最近 60 秒内存缓存）',
            subtitle: '仅内存保留最近 60 秒剧声，支持捞回 15 秒，结束即清空',
            value: cinema.audioRewindEnabled,
            onChanged: (v) => unawaited(_patchCinemaSwitch({'audioRewindEnabled': v})),
          ),
          Divider(height: 1, color: colors.hairline),
          _QuietSwitchTile(
            key: const Key('cinema_relay_enabled_switch'),
            title: '按节奏静默收拢剧情',
            subtitle: '不说话期间攒满 ${cinema.relayGridFrames} 帧新画面或台词达气口/上限（${cinema.relayThreshold} 条）时自动暂存剧情',
            value: cinema.relayEnabled,
            onChanged: (v) => unawaited(_patchCinemaSwitch({'relayEnabled': v})),
          ),
          Divider(height: 1, color: colors.hairline),
          _QuietSwitchTile(
            key: const Key('cinema_proactive_comment_switch'),
            title: '看剧时允许主动搭话',
            subtitle: '默认关闭；开启后，按画面节奏收拢新剧情时可自主决定是否搭话（开口冷却 ${cinema.proactiveCooldownMin} 分钟）',
            value: cinema.proactiveCommentEnabled,
            onChanged: (v) => unawaited(_patchCinemaSwitch({'proactiveCommentEnabled': v})),
          ),
          Divider(height: 1, color: colors.hairline),
          InkWell(
            key: const Key('cinema_advanced_toggle'),
            onTap: () => setState(() => _cinemaAdvancedExpanded = !_cinemaAdvancedExpanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          '高级设置',
                          style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          useExternal ? '当前：外部采集服务 · 可切换回内置引擎' : '当前：内置引擎（推荐）· 采集方式与参数微调',
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        ),
                      ],
                    ),
                  ),
                  Icon(
                    _cinemaAdvancedExpanded ? Icons.expand_less : Icons.expand_more,
                    size: 18,
                    color: colors.inkQuiet,
                  ),
                ],
              ),
            ),
          ),
          if (_cinemaAdvancedExpanded) ...[
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '采集引擎',
                    style: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w500,
                      color: colors.inkDeep,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      _buildCinemaModeChip(
                        key: const Key('cinema_mode_builtin'),
                        label: '内置（推荐）',
                        selected: !useExternal,
                        onTap: () {
                          setState(() => _cinemaForceExternal = false);
                          if (!cinema.isBuiltinEngine || !cinema.autoStart || !cinema.stopOnEnd) {
                            unawaited(_patchCinemaSwitch({
                              'command': 'cowatch',
                              'args': const ['serve'],
                              'cwd': '',
                              'bridgeUrl': 'http://127.0.0.1:18765',
                              'autoStart': true,
                              'stopOnEnd': true,
                            }));
                          }
                        },
                      ),
                      const SizedBox(width: 8),
                      _buildCinemaModeChip(
                        key: const Key('cinema_mode_external'),
                        label: '外部服务',
                        selected: useExternal,
                        onTap: () {
                          setState(() => _cinemaForceExternal = true);
                        },
                      ),
                    ],
                  ),
                ],
              ),
            ),
            if (!useExternal) ...[
              Divider(height: 1, color: colors.hairline),
              ListTile(
                key: const Key('cinema_builtin_params_tile'),
                dense: true,
                title: Text(
                  '内置采集参数',
                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                ),
                subtitle: Text(
                  '由 Psyber 进程内直接采集画面、字幕与系统音频，无需外部桥接服务。',
                  style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                ),
                trailing: OutlinedButton(
                  key: const Key('cinema_edit_params_button'),
                  onPressed: () => unawaited(
                    showDialog<void>(
                      context: context,
                      builder: (_) => _CinemaConfigDialog(
                        controller: widget.controller,
                        initial: cinema,
                        externalMode: false,
                      ),
                    ),
                  ),
                  child: const Text('参数微调', style: TextStyle(fontSize: 12)),
                ),
              ),
            ] else ...[
              Divider(height: 1, color: colors.hairline),
              _QuietSwitchTile(
                key: const Key('cinema_autostart_switch'),
                title: '开启伴看时自动拉起本地采集服务',
                subtitle: '当桥接地址为本机且尚未运行时，自动执行本地启动命令',
                value: cinema.autoStart,
                onChanged: (v) => unawaited(_patchCinemaSwitch({'autoStart': v})),
              ),
              Divider(height: 1, color: colors.hairline),
              _QuietSwitchTile(
                key: const Key('cinema_stop_on_end_switch'),
                title: '结束伴看时关闭自启进程',
                subtitle: '仅关闭由 Psyber 自动拉起的进程；外部手动开启的服务仅休眠不强杀',
                value: cinema.stopOnEnd,
                onChanged: (v) => unawaited(_patchCinemaSwitch({'stopOnEnd': v})),
              ),
              Divider(height: 1, color: colors.hairline),
              ListTile(
                key: const Key('cinema_edit_config_tile'),
                dense: true,
                title: Text(
                  '采集命令与桥接地址',
                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                ),
                subtitle: Text(
                  '${cinema.bridgeUrl.isEmpty ? '(未设地址)' : cinema.bridgeUrl} · $cmdDisplay$cwdDisplay',
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 11.5, color: colors.inkQuiet),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
                trailing: OutlinedButton(
                  key: const Key('cinema_edit_config_button'),
                  onPressed: () => unawaited(
                    showDialog<void>(
                      context: context,
                      builder: (_) => _CinemaConfigDialog(
                        controller: widget.controller,
                        initial: cinema,
                        externalMode: true,
                      ),
                    ),
                  ),
                  child: const Text('配置', style: TextStyle(fontSize: 12)),
                ),
              ),
            ],
          ],
        ],
      ),
    );
  }


  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<SettingsSnapshot?>(
      valueListenable: widget.controller.settingsNotifier,
      builder: (context, snap, _) {
        switch (widget.section) {
          case SettingsSection.modelProviders:
            return _ModelProvidersSection(controller: widget.controller, snap: snap);
          case SettingsSection.modelUsage:
            return _ModelAllocationSection(controller: widget.controller, snap: snap);
          case SettingsSection.usage:
            return _UsageSection(controller: widget.controller);
          case SettingsSection.rhythmNotify:
            return _buildRhythmNotifySection(context);
          case SettingsSection.perception:
            return _PerceptionSection(controller: widget.controller, snap: snap);
          case SettingsSection.appearance:
            return _buildAppearanceSection(context, snap);
          case SettingsSection.toolsDevices:
            return _buildToolsDevicesSection(context, snap);
          case SettingsSection.mcpExtensions:
            return _buildMcpSection(context, snap);
          case SettingsSection.about:
            return _AboutDataSection(controller: widget.controller, snap: snap);
        }
      },
    );
  }
}

class _NavRailTile extends StatelessWidget {
  const _NavRailTile({
    super.key,
    required this.icon,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final IconData icon;
  final String label;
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
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: selected ? colors.accentBorder : Colors.transparent,
            ),
          ),
          child: Row(
            children: [
              Icon(
                icon,
                size: 17,
                color: selected ? colors.inkDeep : colors.inkQuiet,
              ),
              const SizedBox(width: 9),
              Expanded(
                child: Text(
                  label,
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                    color: selected ? colors.inkDeep : colors.inkQuiet,
                  ),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel(this.text);
  final String text;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.only(left: 4, bottom: 6),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 12,
          fontWeight: FontWeight.w600,
          color: colors.inkQuiet,
        ),
      ),
    );
  }
}

class _SurfaceBox extends StatelessWidget {
  const _SurfaceBox({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Material(
      color: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: colors.hairline),
      ),
      clipBehavior: Clip.antiAlias,
      child: child,
    );
  }
}

class _QuietSwitchTile extends StatelessWidget {
  const _QuietSwitchTile({
    super.key,
    required this.title,
    this.subtitle,
    required this.value,
    required this.onChanged,
    this.contentPadding = const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
  });

  final String title;
  final String? subtitle;
  final bool value;
  final ValueChanged<bool> onChanged;
  final EdgeInsetsGeometry contentPadding;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      onTap: () => onChanged(!value),
      child: Padding(
        padding: contentPadding,
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    title,
                    style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                  ),
                  if (subtitle != null && subtitle!.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(
                      subtitle!,
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                  ],
                ],
              ),
            ),
            const SizedBox(width: 12),
            Transform.scale(
              scale: 0.76,
              alignment: Alignment.centerRight,
              child: CupertinoSwitch(
                value: value,
                activeTrackColor: colors.accent,
                inactiveTrackColor: colors.hairline,
                thumbColor: value ? colors.onAccent : colors.letterSurface,
                onChanged: onChanged,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _TimePickerBox extends StatelessWidget {
  const _TimePickerBox({
    super.key,
    required this.label,
    required this.value,
    required this.onTap,
  });

  final String label;
  final String value;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      borderRadius: BorderRadius.circular(10),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
        decoration: BoxDecoration(
          color: colors.mineralCanvas,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: colors.hairline),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              label,
              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
            ),
            const SizedBox(height: 3),
            Row(
              children: [
                Text(
                  value,
                  style: PsyberTheme.monoStyle.copyWith(
                    fontSize: 13.5,
                    color: colors.inkDeep,
                  ),
                ),
                const Spacer(),
                Icon(
                  PhosphorIconsLight.clock,
                  size: 14,
                  color: colors.inkQuiet,
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _ThemeChip extends StatelessWidget {
  const _ThemeChip({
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
      borderRadius: BorderRadius.circular(9),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 4),
        decoration: BoxDecoration(
          color: selected ? colors.accentSoft : colors.mineralCanvas,
          borderRadius: BorderRadius.circular(9),
          border: Border.all(
            color: selected ? colors.accentBorder : colors.hairline,
            width: selected ? 1.4 : 1.0,
          ),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              icon,
              size: 16,
              color: selected ? colors.inkDeep : colors.inkQuiet,
            ),
            const SizedBox(height: 4),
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

class _UsageMetricTile extends StatelessWidget {
  const _UsageMetricTile({
    required this.label,
    required this.value,
    required this.sub,
  });

  final String label;
  final String value;
  final String sub;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: TextStyle(fontSize: 11, color: colors.inkQuiet)),
          const SizedBox(height: 3),
          Text(
            value,
            style: PsyberTheme.monoStyle.copyWith(
              fontSize: 14,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
          const SizedBox(height: 2),
          Text(sub, style: TextStyle(fontSize: 10.5, color: colors.inkQuiet)),
        ],
      ),
    );
  }
}

class _McpEditorDialog extends StatefulWidget {
  const _McpEditorDialog({
    required this.controller,
    this.preset,
  });

  final AppController controller;
  final McpPresetView? preset;

  @override
  State<_McpEditorDialog> createState() => _McpEditorDialogState();
}

class _McpEditorDialogState extends State<_McpEditorDialog> {
  late final TextEditingController _idCtrl;
  late final TextEditingController _descCtrl;
  late final TextEditingController _cmdCtrl;
  late final TextEditingController _argsCtrl;
  late final TextEditingController _urlCtrl;
  late final TextEditingController _authCtrl;
  late final TextEditingController _secretValCtrl;
  late String _transport;
  late String _trustLevel;
  late final String _secretKey;
  bool _obscureAuth = true;
  String? _errText;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    final preset = widget.preset;
    _idCtrl = TextEditingController(text: preset?.id ?? '');
    _descCtrl = TextEditingController(text: preset?.description ?? '');
    _cmdCtrl = TextEditingController(text: preset?.command ?? '');
    _argsCtrl = TextEditingController(text: (preset?.args ?? const <String>[]).join(' '));
    _urlCtrl = TextEditingController(text: preset?.url ?? '');
    _authCtrl = TextEditingController();
    _secretValCtrl = TextEditingController();
    _transport = preset?.transport ?? 'stdio';
    _trustLevel = preset?.trustLevel ?? 'confirm';
    _secretKey = preset != null && preset.secretKeys.isNotEmpty ? preset.secretKeys.first : '';
  }

  @override
  void dispose() {
    _idCtrl.dispose();
    _descCtrl.dispose();
    _cmdCtrl.dispose();
    _argsCtrl.dispose();
    _urlCtrl.dispose();
    _authCtrl.dispose();
    _secretValCtrl.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final id = _idCtrl.text.trim();
    if (id.isEmpty) {
      setState(() => _errText = '请填写服务器 ID');
      return;
    }
    if (_transport == 'stdio' && _cmdCtrl.text.trim().isEmpty) {
      setState(() => _errText = 'stdio 模式请填写启动命令');
      return;
    }
    if (_transport == 'streamable_http' && _urlCtrl.text.trim().isEmpty) {
      setState(() => _errText = 'HTTP 模式请填写端点 URL');
      return;
    }
    setState(() {
      _saving = true;
      _errText = null;
    });
    try {
      final preset = widget.preset;
      final existing =
          widget.controller.settingsNotifier.value?.mcpServers ?? const <McpServerView>[];
      final headers = <String, String>{
        if (preset != null && preset.headers.isNotEmpty) ...preset.headers,
      };
      final secrets = <String, String>{};
      if (_secretKey.isNotEmpty && _secretValCtrl.text.trim().isNotEmpty) {
        secrets[_secretKey] = _secretValCtrl.text.trim();
      }
      final rawAuth = _authCtrl.text.trim();
      if (_transport == 'streamable_http' && _secretKey.isEmpty && rawAuth.isNotEmpty) {
        final authSecretKey = '${id}_auth';
        final hasScheme = RegExp(r'^[A-Za-z][A-Za-z0-9_-]*\s+\S').hasMatch(rawAuth);
        headers['Authorization'] =
            hasScheme ? '\${cred:$authSecretKey}' : 'Bearer \${cred:$authSecretKey}';
        secrets[authSecretKey] = rawAuth;
      }
      final nextList = [
        for (final s in existing)
          if (s.id != id) s.toConfigJson(),
        {
          'id': id,
          'enabled': true,
          'transport': _transport,
          if (_descCtrl.text.trim().isNotEmpty) 'description': _descCtrl.text.trim(),
          if (_transport == 'stdio') 'command': _cmdCtrl.text.trim(),
          if (_transport == 'stdio' && _argsCtrl.text.trim().isNotEmpty)
            'args': _argsCtrl.text.trim().split(RegExp(r'\s+')),
          if (preset != null && preset.env.isNotEmpty) 'env': preset.env,
          if (_transport == 'streamable_http') 'url': _urlCtrl.text.trim(),
          if (headers.isNotEmpty) 'headers': headers,
          if (preset != null && preset.autoAllowTools.isNotEmpty)
            'autoAllowTools': preset.autoAllowTools,
          if (preset != null && preset.includeTools.isNotEmpty)
            'includeTools': preset.includeTools,
          if (preset != null && preset.excludeTools.isNotEmpty)
            'excludeTools': preset.excludeTools,
          if (preset != null && preset.companionChrome != null)
            'companionChrome': preset.companionChrome,
          'trustLevel': _trustLevel,
        },
      ];
      final patch = <String, dynamic>{'mcpServers': nextList};
      if (secrets.isNotEmpty) {
        patch['mcpSecrets'] = secrets;
      }
      await widget.controller.patchSettings(patch);
      if (mounted) Navigator.of(context).pop();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _errText = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _errText = '保存失败，请检查网络连接';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final preset = widget.preset;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 440),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                preset != null ? '接入预设：${preset.label}' : '添加外部 MCP 服务器',
                style: TextStyle(
                  fontSize: 16.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                '工具强制归入 Tier 3 按需搜索池，默认需审批确认，密钥仅写入 0600 凭证文件。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key('mcp_id_field'),
                controller: _idCtrl,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                decoration: const InputDecoration(
                  labelText: '服务器 ID（小写字母/数字/-）',
                  hintText: '例如 fetch / tavily',
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _descCtrl,
                decoration: const InputDecoration(labelText: '一句话说明（可选）'),
              ),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                initialValue: _transport,
                isExpanded: true,
                decoration: const InputDecoration(labelText: '传输方式'),
                items: const [
                  DropdownMenuItem(
                    value: 'stdio',
                    child: Text('本地子进程 (stdio)', overflow: TextOverflow.ellipsis),
                  ),
                  DropdownMenuItem(
                    value: 'streamable_http',
                    child: Text('远程 HTTP (streamable_http)', overflow: TextOverflow.ellipsis),
                  ),
                ],
                onChanged: (v) {
                  if (v != null) setState(() => _transport = v);
                },
              ),
              const SizedBox(height: 10),
              if (_transport == 'stdio') ...[
                TextField(
                  key: const Key('mcp_command_field'),
                  controller: _cmdCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(labelText: '启动命令', hintText: 'uvx / npx'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: _argsCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(labelText: '启动参数（空格分隔）'),
                ),
              ] else ...[
                TextField(
                  key: const Key('mcp_url_field'),
                  controller: _urlCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: 'MCP 端点 URL',
                    hintText: 'https://.../mcp/',
                  ),
                ),
                if (_secretKey.isEmpty) ...[
                  const SizedBox(height: 10),
                  TextField(
                    key: const Key('mcp_auth_field'),
                    controller: _authCtrl,
                    obscureText: _obscureAuth,
                    style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                    decoration: InputDecoration(
                      labelText: 'Authorization（可选）',
                      hintText: '填 Token 自动补 Bearer，或填完整请求头值',
                      suffixIcon: IconButton(
                        icon: Icon(
                          _obscureAuth ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye,
                          size: 16,
                        ),
                        onPressed: () => setState(() => _obscureAuth = !_obscureAuth),
                      ),
                    ),
                  ),
                ],
              ],
              if (_secretKey.isNotEmpty) ...[
                const SizedBox(height: 10),
                TextField(
                  key: const Key('mcp_secret_field'),
                  controller: _secretValCtrl,
                  obscureText: true,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: InputDecoration(
                    labelText: '凭证密钥 ($_secretKey)',
                    hintText: '仅存 credentials.json，不入 config.json',
                  ),
                ),
              ],
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                initialValue: _trustLevel,
                isExpanded: true,
                decoration: const InputDecoration(labelText: '调用审批策略'),
                items: const [
                  DropdownMenuItem(
                    value: 'confirm',
                    child: Text('每次调用确认（推荐）', overflow: TextOverflow.ellipsis),
                  ),
                  DropdownMenuItem(
                    value: 'auto',
                    child: Text('自动放行（仅限信任的只读服务）', overflow: TextOverflow.ellipsis),
                  ),
                ],
                onChanged: (v) {
                  if (v != null) setState(() => _trustLevel = v);
                },
              ),
              if (_errText != null) ...[
                const SizedBox(height: 8),
                Text(_errText!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
              ],
              const SizedBox(height: 14),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: _saving ? null : () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const Key('mcp_save_button'),
                    onPressed: _saving ? null : () => unawaited(_save()),
                    child: Text(_saving ? '保存中…' : '保存并热加载'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _CinemaConfigDialog extends StatefulWidget {
  const _CinemaConfigDialog({
    required this.controller,
    required this.initial,
    this.externalMode = true,
  });

  final AppController controller;
  final CinemaSettings initial;
  final bool externalMode;

  @override
  State<_CinemaConfigDialog> createState() => _CinemaConfigDialogState();
}

class _CinemaConfigDialogState extends State<_CinemaConfigDialog> {
  late final TextEditingController _urlCtrl;
  late final TextEditingController _cmdCtrl;
  late final TextEditingController _argsCtrl;
  late final TextEditingController _cwdCtrl;
  late final TextEditingController _startTimeoutCtrl;
  late final TextEditingController _relayGridFramesCtrl;
  late final TextEditingController _relayThresholdCtrl;
  late final TextEditingController _proactiveCooldownCtrl;
  late bool _syncPauseResume;
  String? _errText;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _urlCtrl = TextEditingController(text: widget.initial.bridgeUrl);
    _cmdCtrl = TextEditingController(text: widget.initial.command);
    _argsCtrl = TextEditingController(text: widget.initial.args.join(' '));
    _cwdCtrl = TextEditingController(text: widget.initial.cwd ?? '');
    _startTimeoutCtrl = TextEditingController(text: '${widget.initial.startTimeoutMs}');
    _relayGridFramesCtrl = TextEditingController(text: '${widget.initial.relayGridFrames}');
    _relayThresholdCtrl = TextEditingController(text: '${widget.initial.relayThreshold}');
    _proactiveCooldownCtrl = TextEditingController(text: '${widget.initial.proactiveCooldownMin}');
    _syncPauseResume = widget.initial.syncPauseResume;
  }

  @override
  void dispose() {
    _urlCtrl.dispose();
    _cmdCtrl.dispose();
    _argsCtrl.dispose();
    _cwdCtrl.dispose();
    _startTimeoutCtrl.dispose();
    _relayGridFramesCtrl.dispose();
    _relayThresholdCtrl.dispose();
    _proactiveCooldownCtrl.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    int? startTimeout;
    if (widget.externalMode) {
      startTimeout = int.tryParse(_startTimeoutCtrl.text.trim());
      if (startTimeout == null || startTimeout < 1000 || startTimeout > 30000) {
        setState(() => _errText = '拉起超时须为 1000..30000 之间的毫秒整数');
        return;
      }
    }
    final relayGridFrames = int.tryParse(_relayGridFramesCtrl.text.trim());
    if (relayGridFrames == null || relayGridFrames < 4 || relayGridFrames > 18) {
      setState(() => _errText = '分镜节奏须为 4..18 之间的帧数整数');
      return;
    }
    final relayThreshold = int.tryParse(_relayThresholdCtrl.text.trim());
    if (relayThreshold == null || relayThreshold < 10 || relayThreshold > 95) {
      setState(() => _errText = '暂存水位须为 10..95 之间的整数');
      return;
    }
    final proactiveCooldownMin = int.tryParse(_proactiveCooldownCtrl.text.trim());
    if (proactiveCooldownMin == null || proactiveCooldownMin < 1 || proactiveCooldownMin > 60) {
      setState(() => _errText = '主动搭话冷却须为 1..60 之间的分钟整数');
      return;
    }
    setState(() {
      _saving = true;
      _errText = null;
    });
    try {
      final cinemaPatch = <String, dynamic>{
        'relayGridFrames': relayGridFrames,
        'relayThreshold': relayThreshold,
        'proactiveCooldownMin': proactiveCooldownMin,
        'syncPauseResume': _syncPauseResume,
      };
      if (widget.externalMode) {
        final rawArgs = _argsCtrl.text.trim();
        final args = rawArgs.isEmpty
            ? const <String>[]
            : rawArgs.split(RegExp(r'\s+')).where((s) => s.isNotEmpty).toList(growable: false);
        cinemaPatch.addAll({
          'bridgeUrl': _urlCtrl.text.trim(),
          'command': _cmdCtrl.text.trim(),
          'args': args,
          'cwd': _cwdCtrl.text.trim(),
          'startTimeoutMs': startTimeout!,
        });
      }
      await widget.controller.patchSettings({'cinema': cinemaPatch});
      await widget.controller.refreshCinemaBridgeStatus();
      if (mounted) Navigator.of(context).pop();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _errText = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _errText = '保存失败，请检查网络连接';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 440),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                widget.externalMode ? '放映伴看外部采集配置' : '放映伴看参数微调',
                style: TextStyle(
                  fontSize: 16.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                widget.externalMode
                    ? '指向外部本地或远程采集服务（如 cowatch serve）；使用项目虚拟环境时可填 .venv/bin/python 并配合工作目录。'
                    : '调整静默暂存水位、主动搭话冷却与暂停同步行为。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
              ),
              const SizedBox(height: 12),
              if (widget.externalMode) ...[
                TextField(
                  key: const Key('cinema_bridge_url_field'),
                  controller: _urlCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '桥接服务地址（bridgeUrl）',
                    hintText: 'http://127.0.0.1:18765',
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  key: const Key('cinema_command_field'),
                  controller: _cmdCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '启动命令（command）',
                    hintText: 'cowatch 或 .venv/bin/python',
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  key: const Key('cinema_args_field'),
                  controller: _argsCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '启动参数（args，空格分隔）',
                    hintText: 'serve 或 -u -m cowatch.cli serve',
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  key: const Key('cinema_cwd_field'),
                  controller: _cwdCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '工作目录（cwd，可选，支持 ~/...）',
                    hintText: '~/workspace/screen-share',
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  key: const Key('cinema_start_timeout_field'),
                  controller: _startTimeoutCtrl,
                  keyboardType: TextInputType.number,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '自动拉起等待上限（毫秒，1000..30000）',
                    hintText: '8000',
                  ),
                ),
                const SizedBox(height: 10),
              ],
              TextField(
                key: const Key('cinema_relay_grid_frames_field'),
                controller: _relayGridFramesCtrl,
                keyboardType: TextInputType.number,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                decoration: const InputDecoration(
                  labelText: '分镜节奏（攒满多少帧发一次，4..18）',
                  hintText: '9',
                ),
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const Key('cinema_relay_threshold_field'),
                      controller: _relayThresholdCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: '台词兜底水位（条，10..95）',
                        hintText: '75',
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: TextField(
                      key: const Key('cinema_proactive_cooldown_field'),
                      controller: _proactiveCooldownCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: '开口冷却（分钟，1..60）',
                        hintText: '2',
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              _QuietSwitchTile(
                contentPadding: EdgeInsets.zero,
                title: '开/关伴看时同步 /resume 与 /pause',
                value: _syncPauseResume,
                onChanged: (v) => setState(() => _syncPauseResume = v),
              ),
              if (_errText != null) ...[
                const SizedBox(height: 8),
                Text(_errText!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
              ],
              const SizedBox(height: 14),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: _saving ? null : () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const Key('cinema_save_config_button'),
                    onPressed: _saving ? null : () => unawaited(_save()),
                    child: Text(_saving ? '保存中…' : '保存'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _StickerUploadDialog extends StatefulWidget {
  const _StickerUploadDialog({
    required this.controller,
    this.imagePicker,
  });

  final AppController controller;
  final ImageFilePicker? imagePicker;

  @override
  State<_StickerUploadDialog> createState() => _StickerUploadDialogState();
}

class _StickerUploadDialogState extends State<_StickerUploadDialog> {
  final _idCtrl = TextEditingController();
  final _labelCtrl = TextEditingController();
  final _packCtrl = TextEditingController(text: 'default');
  PickedImage? _pickedImage;
  String? _errText;
  bool _uploading = false;

  @override
  void dispose() {
    _idCtrl.dispose();
    _labelCtrl.dispose();
    _packCtrl.dispose();
    super.dispose();
  }

  Future<void> _pickImage() async {
    final picker = widget.imagePicker ?? defaultPlatformImagePicker;
    final res = await picker();
    if (res != null && mounted) {
      setState(() => _pickedImage = res);
    }
  }

  Future<void> _upload() async {
    final id = _idCtrl.text.trim();
    final label = _labelCtrl.text.trim();
    if (_pickedImage == null || id.isEmpty || label.isEmpty) {
      setState(() => _errText = '请选择图片并填写 ID 与语义说明');
      return;
    }
    setState(() {
      _uploading = true;
      _errText = null;
    });
    try {
      await widget.controller.uploadSticker(
        bytes: _pickedImage!.bytes,
        filename: _pickedImage!.filename,
        mimeType: _pickedImage!.mimeType,
        id: id,
        label: label,
        pack: _packCtrl.text.trim().isEmpty ? 'default' : _packCtrl.text.trim(),
      );
      if (mounted) Navigator.of(context).pop();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _uploading = false;
        _errText = e.isEndpointUnavailable
            ? '当前服务端暂未开启在线上传贴纸，可将图片放入服务端 stickers/ 目录。'
            : e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _uploading = false;
        _errText = '上传失败，请稍后重试';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Text(
                '上传表情贴纸',
                style: TextStyle(fontSize: 16.5, fontWeight: FontWeight.w500),
              ),
              const SizedBox(height: 6),
              Text(
                '支持 PNG / WebP / GIF（≤ 2 MB），也可将图片直接放入服务端 stickers/ 目录。',
                style: TextStyle(fontSize: 12.5, color: colors.inkQuiet, height: 1.45),
              ),
              const SizedBox(height: 14),
              OutlinedButton.icon(
                onPressed: _uploading ? null : () => unawaited(_pickImage()),
                icon: const Icon(PhosphorIconsLight.image, size: 17),
                label: Text(_pickedImage == null ? '选择贴纸图片' : _pickedImage!.filename),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _idCtrl,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13.5),
                decoration: const InputDecoration(
                  labelText: '贴纸 ID',
                  hintText: '例如 cat-nod（小写字母/数字/-）',
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _labelCtrl,
                decoration: const InputDecoration(
                  labelText: '贴纸语义说明（≤ 20 字）',
                  hintText: '例如 轻轻点头',
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _packCtrl,
                decoration: const InputDecoration(labelText: '分组名（可选）'),
              ),
              if (_errText != null) ...[
                const SizedBox(height: 10),
                Text(
                  _errText!,
                  style: TextStyle(color: colors.dangerInk, fontSize: 12.5),
                ),
              ],
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: _uploading ? null : () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: _uploading ? null : () => unawaited(_upload()),
                    child: const Text('上传'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String _formatTokenCount(int? tokens) {
  if (tokens == null || tokens <= 0) return '-';
  if (tokens >= 1000000) {
    final v = tokens / 1000000;
    return v == v.truncateToDouble() ? '${v.toInt()}M' : '${v.toStringAsFixed(1)}M';
  }
  if (tokens >= 1000) {
    final v = tokens / 1000;
    return v == v.truncateToDouble() ? '${v.toInt()}K' : '${v.toStringAsFixed(1)}K';
  }
  return '$tokens';
}

String _modalityLabel(String mod) => switch (mod) {
      'text' => '文本',
      'image' => '识图',
      'audio' => '音频',
      'video' => '视频',
      'pdf' => 'PDF',
      _ => mod,
    };

String _formatEpochTime(int? ms) {
  if (ms == null || ms <= 0) return '尚未同步';
  final dt = DateTime.fromMillisecondsSinceEpoch(ms).toLocal();
  String p2(int n) => n.toString().padLeft(2, '0');
  return '${dt.year}-${p2(dt.month)}-${p2(dt.day)} ${p2(dt.hour)}:${p2(dt.minute)}';
}

String _defaultBaseUrlForKind(String kind) => switch (kind) {
      'openai' => 'https://api.openai.com/v1',
      'openrouter' => 'https://openrouter.ai/api/v1',
      'anthropic' => 'https://api.anthropic.com',
      'google' => 'https://generativelanguage.googleapis.com/v1beta',
      _ => '',
    };

/// 模型服务商池：左侧服务商列表 + 右侧地址/密钥/连通测试/模型标签与元数据覆盖。
class _ModelProvidersSection extends StatefulWidget {
  const _ModelProvidersSection({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_ModelProvidersSection> createState() => _ModelProvidersSectionState();
}

class _ModelProvidersSectionState extends State<_ModelProvidersSection> {
  final _baseUrlCtrl = TextEditingController();
  final _apiKeyCtrl = TextEditingController();
  final _vertexProjectCtrl = TextEditingController();
  final _vertexLocationCtrl = TextEditingController();
  String? _selectedId;
  bool _obscureKey = true;
  bool _saving = false;
  bool _testing = false;
  bool _probing = false;
  bool _discovering = false;
  String? _feedback;
  bool _feedbackOk = true;
  Map<String, DiscoveredModelView> _discoveredById = const <String, DiscoveredModelView>{};

  @override
  void initState() {
    super.initState();
    _ensureSelection();
  }

  @override
  void didUpdateWidget(covariant _ModelProvidersSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.snap != widget.snap) {
      _ensureSelection(keepInput: true);
    }
  }

  void _ensureSelection({bool keepInput = false}) {
    final providers = widget.snap?.providers ?? const <String, ProviderSettingsView>{};
    if (providers.isEmpty) {
      _selectedId = null;
      return;
    }
    final prev = _selectedId;
    if (prev == null || !providers.containsKey(prev)) {
      final chatP = widget.snap?.chatSlot?.provider;
      _selectedId = (chatP != null && providers.containsKey(chatP)) ? chatP : providers.keys.first;
      _syncInputsFor(_selectedId!);
    } else if (!keepInput) {
      _syncInputsFor(prev);
    }
  }

  void _syncInputsFor(String id) {
    final p = widget.snap?.providers[id];
    final savedUrl = p?.baseUrl?.trim() ?? '';
    _baseUrlCtrl.text = savedUrl.isNotEmpty ? savedUrl : _defaultBaseUrlForKind(p?.kind ?? '');
    _vertexProjectCtrl.text = p?.vertexProject?.trim() ?? '';
    _vertexLocationCtrl.text = p?.vertexLocation?.trim() ?? '';
    _apiKeyCtrl.clear();
    _feedback = null;
    _discoveredById = const <String, DiscoveredModelView>{};
    unawaited(_refreshDiscoveredSilently(id));
  }

  @override
  void dispose() {
    _baseUrlCtrl.dispose();
    _apiKeyCtrl.dispose();
    _vertexProjectCtrl.dispose();
    _vertexLocationCtrl.dispose();
    super.dispose();
  }

  Future<void> _saveBaseUrl(ProviderSettingsView p) async {
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      final baseUrl = _baseUrlCtrl.text.trim();
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            p.id: {
              'kind': p.kind,
              'baseUrl': baseUrl,
              if (p.vertexProject != null && p.vertexProject!.isNotEmpty)
                'vertexProject': p.vertexProject,
              if (p.vertexLocation != null && p.vertexLocation!.isNotEmpty)
                'vertexLocation': p.vertexLocation,
              'authMode': p.authMode,
              'models': p.models,
              if (p.modelOverrides.isNotEmpty)
                'modelOverrides': {for (final e in p.modelOverrides.entries) e.key: e.value.toJson()},
            },
          },
        },
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _discoveredById = const <String, DiscoveredModelView>{};
        _feedbackOk = true;
        _feedback = '服务地址已更新';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '保存失败，请检查网络连接';
      });
    }
  }

  Future<void> _saveApiKey(ProviderSettingsView p) async {
    final key = _apiKeyCtrl.text.trim();
    if (key.isEmpty) {
      setState(() {
        _feedbackOk = false;
        _feedback = '请先输入新的 API 密钥';
      });
      return;
    }
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      await widget.controller.patchSettings({
        'credentials': {
          p.id: {'apiKey': key},
        },
      });
      if (!mounted) return;
      _apiKeyCtrl.clear();
      setState(() {
        _saving = false;
        _discoveredById = const <String, DiscoveredModelView>{};
        _feedbackOk = true;
        _feedback = 'API 密钥已更新并安全存储';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '密钥更新失败';
      });
    }
  }

  Future<void> _testConnection(ProviderSettingsView p) async {
    final testModel = p.models.isNotEmpty
        ? p.models.first
        : (widget.snap?.chatSlot?.provider == p.id ? widget.snap!.chatSlot!.model : '');
    if (testModel.isEmpty) {
      setState(() {
        _feedbackOk = false;
        _feedback = '请先为该服务商添加至少一个模型再测连通';
      });
      return;
    }
    setState(() {
      _testing = true;
      _feedback = null;
    });
    try {
      final res = await widget.controller.testLlmModel(provider: p.id, model: testModel);
      if (!mounted || res == null) return;
      setState(() {
        _testing = false;
        _feedbackOk = res.ok;
        _feedback = res.ok ? '连通正常 · ${res.latencyMs} ms ($testModel)' : (res.error ?? '连通测试失败');
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _testing = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _testing = false;
        _feedbackOk = false;
        _feedback = '连通测试失败';
      });
    }
  }

  Future<void> _probeCapabilities(ProviderSettingsView p, {String? targetModel}) async {
    final testModel = (targetModel != null && targetModel.trim().isNotEmpty)
        ? targetModel.trim()
        : (p.models.isNotEmpty
            ? p.models.first
            : (widget.snap?.chatSlot?.provider == p.id ? widget.snap!.chatSlot!.model : ''));
    if (testModel.isEmpty) {
      setState(() {
        _feedbackOk = false;
        _feedback = '请先为该服务商添加至少一个模型再探测能力';
      });
      return;
    }
    setState(() {
      _probing = true;
      _feedback = null;
    });
    try {
      final res = await widget.controller.testLlmModel(
        provider: p.id,
        model: testModel,
        probe: const <String>['text', 'image', 'audio', 'video'],
        force: true,
      );
      if (!mounted || res == null) return;
      final refreshed = await widget.controller
          .loadLlmModels(provider: p.id)
          .catchError((_) => const <DiscoveredModelView>[]);
      if (!mounted) return;
      final summaryBits = <String>[];
      for (final entry in const [('image', '图'), ('audio', '音'), ('video', '视')]) {
        final cap = res.capabilities[entry.$1];
        if (cap == null) continue;
        final label = _probeVerdictShortLabel(cap);
        summaryBits.add('${entry.$2}:$label');
      }
      final dropDetails = res.capabilities.entries
          .where((e) => e.value.verdict == 'silently_dropped' && (e.value.detail?.isNotEmpty ?? false))
          .map((e) => '${_modalityShortLabel(e.key)}：${e.value.detail}')
          .join('；');
      setState(() {
        _probing = false;
        if (refreshed.isNotEmpty) {
          _discoveredById = {for (final m in refreshed) m.id: m};
        }
        _feedbackOk = res.ok;
        if (!res.ok) {
          _feedback = res.error ?? '多模态能力探测失败';
        } else {
          final base = '能力探测完成 · ${res.latencyMs} ms ($testModel)${summaryBits.isNotEmpty ? ' · ${summaryBits.join(' / ')}' : ''}';
          _feedback = dropDetails.isNotEmpty ? '$base\n$dropDetails' : base;
        }
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _feedbackOk = false;
        _feedback = '多模态能力探测失败';
      });
    }
  }

  Future<void> _discoverModels(ProviderSettingsView p) async {
    setState(() {
      _discovering = true;
      _feedback = null;
    });
    try {
      final list = await widget.controller.loadLlmModels(provider: p.id);
      if (!mounted) return;
      setState(() {
        _discovering = false;
        _discoveredById = {for (final m in list) m.id: m};
        _feedbackOk = true;
        _feedback = '已获取 ${list.length} 个模型及其上下文/模态信息';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _discovering = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _discovering = false;
        _feedbackOk = false;
        _feedback = '拉取模型列表失败';
      });
    }
  }

  Future<void> _saveVertexGcp(ProviderSettingsView p) async {
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      final project = _vertexProjectCtrl.text.trim();
      final location = _vertexLocationCtrl.text.trim();
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            p.id: {
              'kind': p.kind,
              if (p.baseUrl != null && p.baseUrl!.isNotEmpty) 'baseUrl': p.baseUrl,
              if (project.isNotEmpty) 'vertexProject': project,
              if (location.isNotEmpty) 'vertexLocation': location,
              'authMode': p.authMode,
              'models': p.models,
              if (p.modelOverrides.isNotEmpty)
                'modelOverrides': {for (final e in p.modelOverrides.entries) e.key: e.value.toJson()},
            },
          },
        },
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = true;
        _feedback = 'GCP Vertex 参数已更新';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '保存失败，请检查网络连接';
      });
    }
  }

  Future<void> _updateProviderModels(ProviderSettingsView p, List<String> nextModels) async {
    await widget.controller.patchSettings({
      'llm': {
        'providers': {
          p.id: {
            'kind': p.kind,
            if (p.baseUrl != null && p.baseUrl!.isNotEmpty) 'baseUrl': p.baseUrl,
            if (p.vertexProject != null && p.vertexProject!.isNotEmpty)
              'vertexProject': p.vertexProject,
            if (p.vertexLocation != null && p.vertexLocation!.isNotEmpty)
              'vertexLocation': p.vertexLocation,
            'authMode': p.authMode,
            'models': nextModels,
            if (p.modelOverrides.isNotEmpty)
              'modelOverrides': {for (final e in p.modelOverrides.entries) e.key: e.value.toJson()},
          },
        },
      },
    });
  }

  Future<void> _openAddModelDialog(ProviderSettingsView p) async {
    final added = await showDialog<String>(
      context: context,
      builder: (_) => _AddModelDialog(
        provider: p,
        controller: widget.controller,
        initialDiscovered: _discoveredById,
        onDiscovered: (map) {
          if (!mounted) return;
          setState(() => _discoveredById = map);
        },
      ),
    );
    if (added != null && added.isNotEmpty && !p.models.contains(added)) {
      await _updateProviderModels(p, [...p.models, added]);
    }
  }

  Future<void> _openModelOverrideDialog(ProviderSettingsView p, String modelId) async {
    final discovered = _discoveredById[modelId];
    final existing = p.modelOverrides[modelId];
    await showDialog<void>(
      context: context,
      builder: (_) => _ModelMetadataOverrideDialog(
        provider: p,
        modelId: modelId,
        discovered: discovered,
        existing: existing,
        controller: widget.controller,
        onProbed: () => unawaited(_refreshDiscoveredSilently(p.id)),
      ),
    );
  }

  Future<void> _refreshDiscoveredSilently(String providerId) async {
    try {
      final list = await widget.controller.loadLlmModels(provider: providerId);
      if (!mounted || _selectedId != providerId) return;
      setState(() {
        _discoveredById = {for (final m in list) m.id: m};
      });
    } catch (_) {
      // 刷新失败静默忽略，不影响主界面
    }
  }

  Future<void> _openAddProviderDialog() async {
    final existingIds = (widget.snap?.providers.keys ?? const Iterable<String>.empty()).toSet();
    final createdId = await showDialog<String>(
      context: context,
      builder: (_) => _AddProviderDialog(
        controller: widget.controller,
        existingProviderIds: existingIds,
      ),
    );
    if (createdId != null && mounted) {
      setState(() {
        _selectedId = createdId;
        _syncInputsFor(createdId);
      });
    }
  }

  Future<void> _startOAuthLogin(String kind, {String? providerId}) async {
    final authedId = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (_) => OAuthLoginDialog(
        controller: widget.controller,
        kind: kind,
        providerId: providerId,
      ),
    );
    if (authedId != null && mounted) {
      setState(() {
        _selectedId = authedId;
        _syncInputsFor(authedId);
        _feedbackOk = true;
        _feedback = '官方账号授权成功，已安全保存凭证';
      });
    }
  }

  Future<void> _disconnectOAuth(ProviderSettingsView p) async {
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      await widget.controller.disconnectLlmOAuth(p.id);
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = true;
        _feedback = '已断开官方账号授权';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '断开授权失败，请检查网络连接';
      });
    }
  }

  Future<void> _deleteProvider(ProviderSettingsView p) async {
    await widget.controller.patchSettings({
      'llm': {
        'deleteProviderIds': [p.id],
      },
    });
    if (mounted) {
      setState(() => _ensureSelection());
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final snap = widget.snap;
    final providers = snap?.providers ?? const <String, ProviderSettingsView>{};
    final selected = _selectedId != null ? providers[_selectedId] : null;
    final isChatProvider = selected != null && snap?.chatSlot?.provider == selected.id;

    Widget buildProviderList() {
      return _SurfaceBox(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (var i = 0; i < providers.length; i++) ...[
              if (i > 0) Divider(height: 1, color: colors.hairline),
              Builder(
                builder: (context) {
                  final p = providers.values.elementAt(i);
                  final active = p.id == _selectedId;
                  final configured = p.authStatus == 'configured';
                  final isDefault = snap?.chatSlot?.provider == p.id;
                  return InkWell(
                    key: Key('provider_item_${p.id}'),
                    onTap: () => setState(() {
                      _selectedId = p.id;
                      _syncInputsFor(p.id);
                    }),
                    child: Container(
                      color: active ? colors.accentSoft : Colors.transparent,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              p.id,
                              style: TextStyle(
                                fontSize: 13,
                                fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                                color: colors.inkDeep,
                              ),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (isDefault) ...[
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(5),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Text('主', style: TextStyle(fontSize: 10, color: colors.inkQuiet)),
                            ),
                            const SizedBox(width: 6),
                          ],
                          Container(
                            width: 7,
                            height: 7,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: configured ? colors.statusSuccess : colors.hairlineWarm,
                            ),
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ],
            if (providers.isNotEmpty) Divider(height: 1, color: colors.hairline),
            InkWell(
              key: const Key('add_provider_button'),
              onTap: () => unawaited(_openAddProviderDialog()),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                child: Row(
                  children: [
                    Icon(PhosphorIconsLight.plus, size: 14, color: colors.accent),
                    const SizedBox(width: 6),
                    Text('添加服务商', style: TextStyle(fontSize: 12.5, color: colors.accent)),
                  ],
                ),
              ),
            ),
          ],
        ),
      );
    }

    Widget buildDetail(ProviderSettingsView p) {
      final configured = p.authStatus == 'configured';
      final modelSet = <String>[
        ...p.models,
        if (snap?.chatSlot?.provider == p.id &&
            snap!.chatSlot!.model.isNotEmpty &&
            !p.models.contains(snap.chatSlot!.model))
          snap.chatSlot!.model,
      ];
      return _SurfaceBox(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Text(p.id, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: colors.inkDeep)),
                            const SizedBox(width: 6),
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(5),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Text(p.kind, style: PsyberTheme.monoStyle.copyWith(fontSize: 10.5, color: colors.inkQuiet)),
                            ),
                          ],
                        ),
                        const SizedBox(height: 3),
                        Row(
                          children: [
                            Container(
                              width: 6.5,
                              height: 6.5,
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: configured ? colors.statusSuccess : colors.thresholdAmber,
                              ),
                            ),
                            const SizedBox(width: 5),
                            Text(
                              p.authMode == 'oauth'
                                  ? (configured
                                      ? (p.kind == 'openai'
                                          ? '已通过官方账号授权（自动续期）'
                                          : '已通过官方账号授权')
                                      : '官方账号授权已断开')
                                  : (configured ? '密钥已配置' : '尚未配置密钥'),
                              style: TextStyle(fontSize: 11.5, color: configured ? colors.statusSuccess : colors.thresholdAmber),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                  if (!isChatProvider && providers.length > 1)
                    IconButton(
                      icon: Icon(PhosphorIconsLight.trash, size: 16, color: colors.dangerInk),
                      tooltip: '移除服务商',
                      onPressed: () => unawaited(_deleteProvider(p)),
                    ),
                ],
              ),
              const SizedBox(height: 12),
              Text(
                p.kind == 'google-vertex' ? '自定义端点（可选，留空走官方 Vertex）' : '服务地址',
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep),
              ),
              const SizedBox(height: 6),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _baseUrlCtrl,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                      decoration: InputDecoration(
                        hintText: p.kind == 'google-vertex'
                            ? '留空默认走官方 Vertex AI v1'
                            : (_defaultBaseUrlForKind(p.kind).isNotEmpty
                                ? _defaultBaseUrlForKind(p.kind)
                                : 'https://api.example.com/v1'),
                        isDense: true,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton(
                    onPressed: _saving ? null : () => unawaited(_saveBaseUrl(p)),
                    child: const Text('更新', style: TextStyle(fontSize: 12)),
                  ),
                ],
              ),
              if (supportsOfficialOAuth(p.kind)) ...[
                const SizedBox(height: 12),
                Text('官方账号授权', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  children: [
                    OutlinedButton.icon(
                      key: Key('provider_oauth_login_${p.id}'),
                      onPressed: _saving
                          ? null
                          : () => unawaited(_startOAuthLogin(p.kind, providerId: p.id)),
                      icon: const Icon(PhosphorIconsLight.signIn, size: 14),
                      label: Text(
                        p.authMode == 'oauth' && configured
                            ? '重新授权'
                            : (p.kind == 'openai' ? '使用 ChatGPT 账号授权' : '使用 OpenRouter 账号授权'),
                        style: const TextStyle(fontSize: 12),
                      ),
                    ),
                    if (p.authMode == 'oauth' && configured)
                      TextButton(
                        key: Key('provider_oauth_disconnect_${p.id}'),
                        onPressed: _saving ? null : () => unawaited(_disconnectOAuth(p)),
                        child: Text('断开授权', style: TextStyle(fontSize: 12, color: colors.dangerInk)),
                      ),
                  ],
                ),
              ],
              const SizedBox(height: 12),
              Text(
                p.kind == 'google-vertex'
                    ? 'Vertex Express API Key'
                    : (p.authMode == 'oauth' ? 'API 密钥（可选，填入将切换为手动 Key）' : 'API 密钥'),
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep),
              ),
              const SizedBox(height: 6),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _apiKeyCtrl,
                      obscureText: _obscureKey,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                      decoration: InputDecoration(
                        hintText: configured
                            ? '填入新的密钥才会覆盖'
                            : (p.kind == 'google-vertex'
                                ? '请输入 Vertex Express API Key'
                                : '请输入 API Key'),
                        isDense: true,
                        suffixIcon: IconButton(
                          icon: Icon(_obscureKey ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye, size: 16),
                          onPressed: () => setState(() => _obscureKey = !_obscureKey),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton(
                    onPressed: _saving ? null : () => unawaited(_saveApiKey(p)),
                    child: const Text('更新', style: TextStyle(fontSize: 12)),
                  ),
                ],
              ),
              if (p.kind == 'google-vertex') ...[
                const SizedBox(height: 12),
                Text(
                  'GCP ADC 参数（可选，未填 Express Key 时走本机 gcloud 凭证）',
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep),
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        key: Key('provider_vertex_project_${p.id}'),
                        controller: _vertexProjectCtrl,
                        style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                        decoration: const InputDecoration(
                          labelText: 'Project ID',
                          hintText: 'my-gcp-project',
                          isDense: true,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    SizedBox(
                      width: 128,
                      child: TextField(
                        key: Key('provider_vertex_location_${p.id}'),
                        controller: _vertexLocationCtrl,
                        style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                        decoration: const InputDecoration(
                          labelText: 'Location',
                          hintText: 'global',
                          isDense: true,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    OutlinedButton(
                      onPressed: _saving ? null : () => unawaited(_saveVertexGcp(p)),
                      child: const Text('更新', style: TextStyle(fontSize: 12)),
                    ),
                  ],
                ),
              ],
              const SizedBox(height: 6),
              Wrap(
                spacing: 8,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  TextButton(
                    key: const Key('test_llm_button'),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    onPressed: (_testing || _probing) ? null : () => unawaited(_testConnection(p)),
                    child: Text(_testing ? '检测中…' : '检测连接', style: const TextStyle(fontSize: 12)),
                  ),
                  TextButton(
                    key: const Key('probe_provider_capabilities_button'),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    onPressed: (_testing || _probing) ? null : () => unawaited(_probeCapabilities(p)),
                    child: Text(_probing ? '探测中…' : '探测图/音能力', style: const TextStyle(fontSize: 12)),
                  ),
                ],
              ),
              if (_feedback != null) ...[
                const SizedBox(height: 4),
                Text(
                  _feedback!,
                  style: TextStyle(fontSize: 11.5, color: _feedbackOk ? colors.statusSuccess : colors.dangerInk),
                ),
              ],
              const SizedBox(height: 12),
              Row(
                children: [
                  Text('模型', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                  const Spacer(),
                  TextButton(
                    onPressed: _discovering ? null : () => unawaited(_discoverModels(p)),
                    style: TextButton.styleFrom(padding: const EdgeInsets.symmetric(horizontal: 6), minimumSize: Size.zero),
                    child: Text(_discovering ? '拉取中…' : '拉取能力信息', style: const TextStyle(fontSize: 11.5)),
                  ),
                  const SizedBox(width: 4),
                  OutlinedButton(
                    onPressed: () => unawaited(_openAddModelDialog(p)),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: const Text('添加模型', style: TextStyle(fontSize: 11.5)),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              if (modelSet.isEmpty)
                Text('暂未登记模型，点击「添加模型」或「拉取能力信息」后即可在模型配置页分配。', style: TextStyle(fontSize: 12, color: colors.inkQuiet))
              else
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final modelId in modelSet)
                      Builder(
                        builder: (context) {
                          final ov = p.modelOverrides[modelId];
                          final disc = _discoveredById[modelId];
                          final ctx = ov?.contextWindow ?? disc?.contextWindow;
                          final caps = disc?.resolvedCapabilities;
                          final mods = ov?.inputModalities ?? disc?.inputModalities ?? const <String>[];
                          final capBadges = <Widget>[];
                          if (caps != null) {
                            for (final mod in const ['image', 'audio', 'video']) {
                              final st = caps.modality(mod);
                              if (st.isSupported || (st.isProbed && st.isUnsupported)) {
                                capBadges.add(_CapabilityMiniBadge(modality: mod, state: st));
                              }
                            }
                          } else {
                            if (mods.contains('image')) {
                              capBadges.add(
                                const _CapabilityMiniBadge(
                                  modality: 'image',
                                  state: ModalityCapabilityView(status: 'supported', source: 'catalog'),
                                ),
                              );
                            }
                            if (mods.contains('audio')) {
                              capBadges.add(
                                const _CapabilityMiniBadge(
                                  modality: 'audio',
                                  state: ModalityCapabilityView(status: 'supported', source: 'catalog'),
                                ),
                              );
                            }
                            if (mods.contains('video')) {
                              capBadges.add(
                                const _CapabilityMiniBadge(
                                  modality: 'video',
                                  state: ModalityCapabilityView(status: 'supported', source: 'catalog'),
                                ),
                              );
                            }
                          }
                          final metaBits = <String>[
                            if (ctx != null) _formatTokenCount(ctx),
                            if (ov != null) '已覆写',
                          ];
                          return InkWell(
                            borderRadius: BorderRadius.circular(8),
                            onTap: () => unawaited(_openModelOverrideDialog(p, modelId)),
                            child: Container(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(8),
                                border: Border.all(color: ov != null ? colors.accentBorder : colors.hairline),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Text(modelId, style: PsyberTheme.monoStyle.copyWith(fontSize: 11.5, color: colors.inkDeep)),
                                  if (metaBits.isNotEmpty) ...[
                                    const SizedBox(width: 5),
                                    Text(metaBits.join('·'), style: TextStyle(fontSize: 10, color: colors.inkQuiet)),
                                  ],
                                  if (capBadges.isNotEmpty) ...[
                                    const SizedBox(width: 5),
                                    ...capBadges.expand((w) => [w, const SizedBox(width: 3)]).take(capBadges.length * 2 - 1),
                                  ],
                                  if (p.models.contains(modelId)) ...[
                                    const SizedBox(width: 4),
                                    GestureDetector(
                                      onTap: () => unawaited(
                                        _updateProviderModels(p, p.models.where((m) => m != modelId).toList()),
                                      ),
                                      child: Icon(PhosphorIconsLight.x, size: 12, color: colors.inkFaint),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          );
                        },
                      ),
                  ],
                ),
              const SizedBox(height: 8),
              Text(
                '点击任意模型标签可手动覆盖上下文长度、最大输出或识图/音频/视频能力（优先级高于 models.dev 自动匹配）。',
                style: TextStyle(fontSize: 11, color: colors.inkFaint),
              ),
            ],
          ),
        ),
      );
    }

    return LayoutBuilder(
      builder: (context, constraints) {
        final wide = constraints.maxWidth >= 500;
        if (providers.isEmpty) {
          return ListView(
            padding: const EdgeInsets.all(20),
            children: [
              _SurfaceBox(
                child: Padding(
                  padding: const EdgeInsets.all(18),
                  child: Column(
                    children: [
                      Text('尚未添加模型服务商', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                      const SizedBox(height: 6),
                      Text(
                        '支持官方合规账号一键授权，或手动填写任意兼容 API Key。',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                      const SizedBox(height: 12),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        alignment: WrapAlignment.center,
                        children: [
                          FilledButton.icon(
                            key: const Key('oauth_quick_openai'),
                            onPressed: () => unawaited(_startOAuthLogin('openai')),
                            icon: const Icon(PhosphorIconsLight.signIn, size: 15),
                            label: const Text('使用 ChatGPT 账号登录'),
                          ),
                          OutlinedButton.icon(
                            key: const Key('oauth_quick_openrouter'),
                            onPressed: () => unawaited(_startOAuthLogin('openrouter')),
                            icon: const Icon(PhosphorIconsLight.key, size: 15),
                            label: const Text('使用 OpenRouter 账号登录'),
                          ),
                          OutlinedButton.icon(
                            key: const Key('add_provider_button'),
                            onPressed: () => unawaited(_openAddProviderDialog()),
                            icon: const Icon(PhosphorIconsLight.plus, size: 15),
                            label: const Text('手动添加服务商'),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ],
          );
        }
        if (wide) {
          return ListView(
            padding: const EdgeInsets.all(18),
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(width: 168, child: buildProviderList()),
                  const SizedBox(width: 12),
                  Expanded(child: selected != null ? buildDetail(selected) : const SizedBox.shrink()),
                ],
              ),
            ],
          );
        }
        return ListView(
          padding: const EdgeInsets.all(16),
          children: [
            buildProviderList(),
            const SizedBox(height: 12),
            if (selected != null) buildDetail(selected),
          ],
        );
      },
    );
  }
}

class _AddModelDialog extends StatefulWidget {
  const _AddModelDialog({
    required this.provider,
    required this.controller,
    required this.initialDiscovered,
    required this.onDiscovered,
  });

  final ProviderSettingsView provider;
  final AppController controller;
  final Map<String, DiscoveredModelView> initialDiscovered;
  final ValueChanged<Map<String, DiscoveredModelView>> onDiscovered;

  @override
  State<_AddModelDialog> createState() => _AddModelDialogState();
}

class _AddModelDialogState extends State<_AddModelDialog> {
  final _ctrl = TextEditingController();
  late Map<String, DiscoveredModelView> _discovered;
  bool _loading = false;
  String? _loadError;

  @override
  void initState() {
    super.initState();
    _discovered = Map<String, DiscoveredModelView>.from(widget.initialDiscovered);
    unawaited(_fetchModels());
  }

  Future<void> _fetchModels() async {
    setState(() {
      _loading = true;
      _loadError = null;
    });
    try {
      final list = await widget.controller.loadLlmModels(provider: widget.provider.id);
      if (!mounted) return;
      final map = {for (final m in list) m.id: m};
      setState(() {
        _discovered = map;
        _loading = false;
      });
      widget.onDiscovered(map);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadError = '拉取模型列表失败，可直接手动输入模型 ID';
      });
    }
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final p = widget.provider;
    final query = _ctrl.text.trim().toLowerCase();
    final filtered = _discovered.values
        .where((m) => !p.models.contains(m.id))
        .where(
          (m) =>
              query.isEmpty ||
              m.id.toLowerCase().contains(query) ||
              m.name.toLowerCase().contains(query),
        )
        .take(60)
        .toList(growable: false);

    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '添加模型到 ${p.id}',
                      style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: colors.inkDeep),
                    ),
                  ),
                  TextButton(
                    onPressed: _loading ? null : () => unawaited(_fetchModels()),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 6),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: Text(_loading ? '拉取中…' : '刷新列表', style: const TextStyle(fontSize: 11.5)),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _ctrl,
                autofocus: true,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                decoration: const InputDecoration(
                  labelText: '模型 ID（支持输入关键词筛选下方列表）',
                  hintText: '例如 gemini-decision-1 / claude-sonnet-4-5',
                  isDense: true,
                ),
                onChanged: (_) => setState(() {}),
                onSubmitted: (v) => Navigator.of(context).pop(v.trim()),
              ),
              if (_loading && _discovered.isEmpty) ...[
                const SizedBox(height: 12),
                Row(
                  children: [
                    const SizedBox(
                      width: 13,
                      height: 13,
                      child: CircularProgressIndicator(strokeWidth: 1.8),
                    ),
                    const SizedBox(width: 8),
                    Text('正在拉取可用模型…', style: TextStyle(fontSize: 11.5, color: colors.inkQuiet)),
                  ],
                ),
              ] else if (_loadError != null && _discovered.isEmpty) ...[
                const SizedBox(height: 8),
                Text(_loadError!, style: TextStyle(fontSize: 11.5, color: colors.inkQuiet)),
              ] else if (_discovered.isNotEmpty) ...[
                const SizedBox(height: 10),
                Text(
                  '从已拉取列表点选（匹配 ${filtered.length} / ${_discovered.length}）：',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
                const SizedBox(height: 6),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 180),
                  child: SingleChildScrollView(
                    child: Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        for (final m in filtered)
                          ActionChip(
                            label: Text(m.id, style: PsyberTheme.monoStyle.copyWith(fontSize: 11)),
                            onPressed: () => Navigator.of(context).pop(m.id),
                          ),
                      ],
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 14),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: () => Navigator.of(context).pop(_ctrl.text.trim()),
                    child: const Text('添加'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ProviderPresetOption {
  const _ProviderPresetOption({
    required this.keyId,
    required this.kind,
    required this.defaultId,
    required this.title,
    required this.subtitle,
    required this.badge,
    required this.modelHint,
    this.isCustom = false,
  });

  final String keyId;
  final String kind;
  final String defaultId;
  final String title;
  final String subtitle;
  final String badge;
  final String modelHint;
  final bool isCustom;
}

const List<_ProviderPresetOption> _officialApiKeyProviderPresets = [
  _ProviderPresetOption(
    keyId: 'anthropic',
    kind: 'anthropic',
    defaultId: 'anthropic',
    title: 'Anthropic',
    subtitle: 'Claude 官方接口',
    badge: 'A\\',
    modelHint: '例如 claude-sonnet-4-5',
  ),
  _ProviderPresetOption(
    keyId: 'openai',
    kind: 'openai',
    defaultId: 'openai',
    title: 'OpenAI',
    subtitle: 'GPT / o 系列官方接口',
    badge: 'OA',
    modelHint: '例如 gpt-4o',
  ),
  _ProviderPresetOption(
    keyId: 'google',
    kind: 'google',
    defaultId: 'google',
    title: 'Google Gemini',
    subtitle: 'AI Studio · 含免费额度',
    badge: 'G',
    modelHint: '例如 gemini-2.5-flash',
  ),
  _ProviderPresetOption(
    keyId: 'google_vertex',
    kind: 'google-vertex',
    defaultId: 'vertex',
    title: 'Google Vertex AI',
    subtitle: 'Express Key / GCP ADC',
    badge: 'VX',
    modelHint: '例如 gemini-2.5-flash',
  ),
];

const _ProviderPresetOption _customCompatProviderPreset = _ProviderPresetOption(
  keyId: 'openai_compat',
  kind: 'openai-compat',
  defaultId: 'custom',
  title: 'OpenAI 兼容接口',
  subtitle: 'DeepSeek / 硅基流动 / OneAPI / 本地 Ollama 等',
  badge: '+',
  modelHint: '例如 deepseek-chat',
  isCustom: true,
);

class _AddProviderDialog extends StatefulWidget {
  const _AddProviderDialog({
    required this.controller,
    this.existingProviderIds = const <String>{},
  });

  final AppController controller;
  final Set<String> existingProviderIds;

  @override
  State<_AddProviderDialog> createState() => _AddProviderDialogState();
}

class _AddProviderDialogState extends State<_AddProviderDialog> {
  final _idCtrl = TextEditingController();
  final _baseUrlCtrl = TextEditingController();
  final _apiKeyCtrl = TextEditingController();
  final _modelCtrl = TextEditingController();
  final _vertexProjectCtrl = TextEditingController();
  final _vertexLocationCtrl = TextEditingController();

  _ProviderPresetOption? _selectedPreset;
  bool _obscureKey = true;
  bool _showAdvanced = false;
  bool _saving = false;
  String? _err;

  @override
  void dispose() {
    _idCtrl.dispose();
    _baseUrlCtrl.dispose();
    _apiKeyCtrl.dispose();
    _modelCtrl.dispose();
    _vertexProjectCtrl.dispose();
    _vertexLocationCtrl.dispose();
    super.dispose();
  }

  String _suggestUniqueId(String base) {
    if (!widget.existingProviderIds.contains(base)) return base;
    var index = 2;
    while (widget.existingProviderIds.contains('$base-$index')) {
      index += 1;
    }
    return '$base-$index';
  }

  void _selectPreset(_ProviderPresetOption preset) {
    setState(() {
      _selectedPreset = preset;
      _idCtrl.text = preset.isCustom ? '' : _suggestUniqueId(preset.defaultId);
      _baseUrlCtrl.text = _defaultBaseUrlForKind(preset.kind);
      _apiKeyCtrl.clear();
      _modelCtrl.clear();
      _vertexProjectCtrl.clear();
      _vertexLocationCtrl.clear();
      _showAdvanced = false;
      _obscureKey = true;
      _err = null;
    });
  }

  Future<void> _launchOAuth(String kind) async {
    if (_saving) return;
    final nav = Navigator.of(context);
    final authedId = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (_) => OAuthLoginDialog(
        controller: widget.controller,
        kind: kind,
      ),
    );
    if (authedId != null && mounted) {
      nav.pop(authedId);
    }
  }

  Future<void> _save() async {
    final preset = _selectedPreset;
    if (preset == null) return;
    final id = _idCtrl.text.trim();
    if (id.isEmpty) {
      setState(() => _err = '请填写服务商标识 ID（如 deepseek / siliconflow / vertex）');
      return;
    }
    final baseUrl = _baseUrlCtrl.text.trim();
    if (preset.kind == 'openai-compat' && baseUrl.isEmpty) {
      setState(() => _err = '兼容接口请填写服务地址 Base URL');
      return;
    }
    setState(() {
      _saving = true;
      _err = null;
    });
    try {
      final initModel = _modelCtrl.text.trim();
      final key = _apiKeyCtrl.text.trim();
      final vertexProject = _vertexProjectCtrl.text.trim();
      final vertexLocation = _vertexLocationCtrl.text.trim();
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            id: {
              'kind': preset.kind,
              if (baseUrl.isNotEmpty) 'baseUrl': baseUrl,
              if (preset.kind == 'google-vertex' && vertexProject.isNotEmpty)
                'vertexProject': vertexProject,
              if (preset.kind == 'google-vertex' && vertexLocation.isNotEmpty)
                'vertexLocation': vertexLocation,
              'authMode': 'api_key',
              if (initModel.isNotEmpty) 'models': [initModel],
            },
          },
        },
        if (key.isNotEmpty)
          'credentials': {
            id: {'apiKey': key},
          },
      });
      if (mounted) Navigator.of(context).pop(id);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _err = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _err = '添加失败，请检查网络连接';
      });
    }
  }

  Widget _buildPickerCard({
    required Key cardKey,
    required String title,
    required String subtitle,
    required Widget trailing,
    required VoidCallback onTap,
  }) {
    final colors = context.colors;
    return Material(
      color: colors.mineralCanvas,
      borderRadius: BorderRadius.circular(11),
      child: InkWell(
        key: cardKey,
        borderRadius: BorderRadius.circular(11),
        onTap: _saving ? null : onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(11),
            border: Border.all(color: colors.hairline),
          ),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      title,
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2.5),
                    Text(
                      subtitle,
                      style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              trailing,
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildBadgeBox({required Widget child, bool accent = false}) {
    final colors = context.colors;
    return Container(
      width: 30,
      height: 30,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: accent ? colors.accentSoft : colors.letterSurface,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: accent ? colors.accentBorder : colors.hairline),
      ),
      child: child,
    );
  }

  Widget _buildTwoColPair({required Widget left, required Widget right, required bool twoCols}) {
    if (!twoCols) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          left,
          const SizedBox(height: 8),
          right,
        ],
      );
    }
    return Row(
      children: [
        Expanded(child: left),
        const SizedBox(width: 8),
        Expanded(child: right),
      ],
    );
  }

  Widget _buildStep1Picker(BuildContext context) {
    final colors = context.colors;
    return LayoutBuilder(
      builder: (context, constraints) {
        final twoCols = constraints.maxWidth >= 380;
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    '添加模型服务商',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 16.5,
                      fontWeight: FontWeight.w500,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
                IconButton(
                  icon: const Icon(PhosphorIconsLight.x, size: 17),
                  tooltip: '关闭',
                  padding: EdgeInsets.zero,
                  constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Text(
              '账号一键授权（OAuth）',
              style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: colors.inkQuiet),
            ),
            const SizedBox(height: 7),
            _buildTwoColPair(
              twoCols: twoCols,
              left: _buildPickerCard(
                cardKey: const Key('add_provider_oauth_openai'),
                title: 'ChatGPT 账号',
                subtitle: 'OpenAI 官方 OAuth · 自动续期',
                trailing: _buildBadgeBox(
                  accent: true,
                  child: Icon(PhosphorIconsLight.signIn, size: 15, color: colors.inkDeep),
                ),
                onTap: () => unawaited(_launchOAuth('openai')),
              ),
              right: _buildPickerCard(
                cardKey: const Key('add_provider_oauth_openrouter'),
                title: 'OpenRouter 账号',
                subtitle: '官方 OAuth PKCE · 免填 Key',
                trailing: _buildBadgeBox(
                  accent: true,
                  child: Icon(PhosphorIconsLight.key, size: 15, color: colors.inkDeep),
                ),
                onTap: () => unawaited(_launchOAuth('openrouter')),
              ),
            ),
            const SizedBox(height: 14),
            Text(
              '官方 API Key',
              style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: colors.inkQuiet),
            ),
            const SizedBox(height: 7),
            _buildTwoColPair(
              twoCols: twoCols,
              left: _buildOfficialPresetCard(_officialApiKeyProviderPresets[0]),
              right: _buildOfficialPresetCard(_officialApiKeyProviderPresets[1]),
            ),
            const SizedBox(height: 8),
            _buildTwoColPair(
              twoCols: twoCols,
              left: _buildOfficialPresetCard(_officialApiKeyProviderPresets[2]),
              right: _buildOfficialPresetCard(_officialApiKeyProviderPresets[3]),
            ),
            const SizedBox(height: 14),
            Text(
              '自定义接口',
              style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: colors.inkQuiet),
            ),
            const SizedBox(height: 7),
            _buildPickerCard(
              cardKey: Key('add_provider_preset_${_customCompatProviderPreset.keyId}'),
              title: _customCompatProviderPreset.title,
              subtitle: _customCompatProviderPreset.subtitle,
              trailing: _buildBadgeBox(
                child: Icon(PhosphorIconsLight.plus, size: 15, color: colors.inkQuiet),
              ),
              onTap: () => _selectPreset(_customCompatProviderPreset),
            ),
          ],
        );
      },
    );
  }

  Widget _buildOfficialPresetCard(_ProviderPresetOption preset) {
    final colors = context.colors;
    return _buildPickerCard(
      cardKey: Key('add_provider_preset_${preset.keyId}'),
      title: preset.title,
      subtitle: preset.subtitle,
      trailing: _buildBadgeBox(
        child: Text(
          preset.badge,
          style: PsyberTheme.monoStyle.copyWith(
            fontSize: 11,
            fontWeight: FontWeight.w600,
            color: colors.inkDeep,
          ),
        ),
      ),
      onTap: () => _selectPreset(preset),
    );
  }

  Widget _buildStep2Form(BuildContext context, _ProviderPresetOption preset) {
    final colors = context.colors;
    final isVertex = preset.kind == 'google-vertex';
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            IconButton(
              key: const Key('add_provider_back_button'),
              icon: const Icon(PhosphorIconsLight.caretLeft, size: 18),
              tooltip: '返回重选',
              padding: EdgeInsets.zero,
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              onPressed: _saving
                  ? null
                  : () => setState(() {
                        _selectedPreset = null;
                        _err = null;
                      }),
            ),
            const SizedBox(width: 4),
            Expanded(
              child: Text(
                preset.title,
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 16,
                  fontWeight: FontWeight.w500,
                  color: colors.inkDeep,
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(5),
                border: Border.all(color: colors.hairline),
              ),
              child: Text(
                preset.kind,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 10.5, color: colors.inkQuiet),
              ),
            ),
          ],
        ),
        const SizedBox(height: 12),
        if (preset.isCustom) ...[
          TextField(
            key: const Key('add_provider_id_field'),
            controller: _idCtrl,
            autofocus: true,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: const InputDecoration(
              labelText: '服务商标识 ID',
              hintText: '例如 deepseek / siliconflow / ollama',
              isDense: true,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_base_url_field'),
            controller: _baseUrlCtrl,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: const InputDecoration(
              labelText: '服务地址 Base URL',
              hintText: 'https://api.example.com/v1',
              isDense: true,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_api_key_field'),
            controller: _apiKeyCtrl,
            obscureText: _obscureKey,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: 'API 密钥（可选，本地模型可留空）',
              isDense: true,
              suffixIcon: IconButton(
                icon: Icon(_obscureKey ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye, size: 16),
                onPressed: () => setState(() => _obscureKey = !_obscureKey),
              ),
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_model_field'),
            controller: _modelCtrl,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: '初始模型 ID（可选）',
              hintText: preset.modelHint,
              isDense: true,
            ),
          ),
        ] else ...[
          TextField(
            key: const Key('add_provider_api_key_field'),
            controller: _apiKeyCtrl,
            autofocus: true,
            obscureText: _obscureKey,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: isVertex ? 'Vertex Express API Key' : 'API 密钥',
              hintText: isVertex ? '填写 Express API Key（或展开高级改用本机 ADC）' : '稍后也可在详情页补充',
              isDense: true,
              suffixIcon: IconButton(
                icon: Icon(_obscureKey ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye, size: 16),
                onPressed: () => setState(() => _obscureKey = !_obscureKey),
              ),
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_model_field'),
            controller: _modelCtrl,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: '初始模型 ID（可选）',
              hintText: preset.modelHint,
              isDense: true,
            ),
          ),
          const SizedBox(height: 10),
          InkWell(
            key: const Key('add_provider_advanced_toggle'),
            borderRadius: BorderRadius.circular(6),
            onTap: () => setState(() => _showAdvanced = !_showAdvanced),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(
                children: [
                  Icon(
                    _showAdvanced ? PhosphorIconsLight.caretDown : PhosphorIconsLight.caretRight,
                    size: 13,
                    color: colors.inkQuiet,
                  ),
                  const SizedBox(width: 5),
                  Text(
                    isVertex
                        ? '高级设置（自定义 ID / 改用 GCP ADC / 端点）'
                        : '高级设置（自定义 ID / 反代地址）',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ],
              ),
            ),
          ),
          if (_showAdvanced) ...[
            const SizedBox(height: 8),
            TextField(
              key: const Key('add_provider_id_field'),
              controller: _idCtrl,
              style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
              decoration: InputDecoration(
                labelText: '服务商标识 ID',
                hintText: preset.defaultId,
                isDense: true,
              ),
            ),
            if (isVertex) ...[
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const Key('add_provider_vertex_project_field'),
                      controller: _vertexProjectCtrl,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: 'GCP Project ID（ADC）',
                        hintText: 'my-gcp-project',
                        isDense: true,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  SizedBox(
                    width: 132,
                    child: TextField(
                      key: const Key('add_provider_vertex_location_field'),
                      controller: _vertexLocationCtrl,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: 'Location',
                        hintText: 'global',
                        isDense: true,
                      ),
                    ),
                  ),
                ],
              ),
            ],
            const SizedBox(height: 10),
            TextField(
              key: const Key('add_provider_base_url_field'),
              controller: _baseUrlCtrl,
              style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
              decoration: InputDecoration(
                labelText: isVertex ? '自定义端点 Base URL（可选）' : '服务地址 Base URL',
                hintText: isVertex
                    ? '留空默认走官方 Vertex AI v1'
                    : _defaultBaseUrlForKind(preset.kind),
                isDense: true,
              ),
            ),
          ],
        ],
        if (_err != null) ...[
          const SizedBox(height: 8),
          Text(_err!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
        ],
        const SizedBox(height: 14),
        Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            TextButton(
              onPressed: _saving ? null : () => Navigator.of(context).pop(),
              child: const Text('取消'),
            ),
            const SizedBox(width: 8),
            FilledButton(
              key: const Key('add_provider_save_button'),
              onPressed: _saving ? null : () => unawaited(_save()),
              child: Text(_saving ? '保存中…' : '添加'),
            ),
          ],
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final preset = _selectedPreset;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: preset == null ? 500 : 440),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: preset == null ? _buildStep1Picker(context) : _buildStep2Form(context, preset),
        ),
      ),
    );
  }
}

class _ModelMetadataOverrideDialog extends StatefulWidget {
  const _ModelMetadataOverrideDialog({
    required this.provider,
    required this.modelId,
    required this.controller,
    this.discovered,
    this.existing,
    this.onProbed,
  });

  final ProviderSettingsView provider;
  final String modelId;
  final DiscoveredModelView? discovered;
  final ModelMetadataOverrideView? existing;
  final AppController controller;
  final VoidCallback? onProbed;

  @override
  State<_ModelMetadataOverrideDialog> createState() => _ModelMetadataOverrideDialogState();
}

class _ModelMetadataOverrideDialogState extends State<_ModelMetadataOverrideDialog> {
  late final TextEditingController _ctxCtrl;
  late final TextEditingController _outCtrl;
  late Set<String> _inputMods;
  late bool _reasoning;
  late bool _toolCall;
  bool _saving = false;
  bool _probing = false;
  String? _probeError;
  Map<String, ProbeCapabilityResult> _liveProbe = const <String, ProbeCapabilityResult>{};

  @override
  void initState() {
    super.initState();
    final ov = widget.existing;
    final disc = widget.discovered;
    _ctxCtrl = TextEditingController(text: (ov?.contextWindow ?? disc?.contextWindow)?.toString() ?? '');
    _outCtrl = TextEditingController(text: (ov?.maxTokens ?? disc?.maxTokens)?.toString() ?? '');
    _inputMods = Set<String>.from(ov?.inputModalities ?? disc?.inputModalities ?? const ['text']);
    _reasoning = ov?.reasoning ?? disc?.reasoning ?? false;
    _toolCall = ov?.toolCall ?? disc?.toolCall ?? true;
  }

  @override
  void dispose() {
    _ctxCtrl.dispose();
    _outCtrl.dispose();
    super.dispose();
  }

  ModalityCapabilityView? _codeLimitFallbackForKind(String kind, String mod) {
    if ((kind == 'anthropic' || kind == 'openai') && (mod == 'audio' || mod == 'video')) {
      return const ModalityCapabilityView(
        status: 'unsupported',
        source: 'code_limit',
        reason: '当前协议路线暂不支持该模态',
      );
    }
    if ((kind == 'openai-compat' || kind == 'openrouter') && mod == 'video') {
      return const ModalityCapabilityView(
        status: 'unsupported',
        source: 'code_limit',
        reason: '当前协议路线暂不支持原生视频输入',
      );
    }
    return null;
  }

  ModalityCapabilityView _effectiveModalityState(String mod) {
    final live = _liveProbe[mod];
    if (live != null) return live.toModalityView();
    final caps = widget.discovered?.resolvedCapabilities;
    if (caps != null) return caps.modality(mod);
    final codeLimit = _codeLimitFallbackForKind(widget.provider.kind, mod);
    if (codeLimit != null) return codeLimit;
    final hasMod = _inputMods.contains(mod);
    return ModalityCapabilityView(
      status: hasMod ? 'supported' : 'unknown',
      source: widget.existing != null ? 'override' : 'catalog',
    );
  }

  Future<void> _runProbe(List<String> modalities) async {
    if (_probing) return;
    setState(() {
      _probing = true;
      _probeError = null;
    });
    try {
      final res = await widget.controller.testLlmModel(
        provider: widget.provider.id,
        model: widget.modelId,
        probe: modalities,
        force: true,
      );
      if (!mounted || res == null) return;
      setState(() {
        _probing = false;
        if (!res.ok) {
          _probeError = res.error ?? '多模态能力探测失败';
        }
        if (res.capabilities.isNotEmpty) {
          _liveProbe = <String, ProbeCapabilityResult>{
            ..._liveProbe,
            ...res.capabilities,
          };
        }
      });
      widget.onProbed?.call();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _probeError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _probeError = '多模态能力探测失败';
      });
    }
  }

  Future<void> _save({bool clear = false}) async {
    setState(() => _saving = true);
    final nextOverrides = Map<String, Map<String, dynamic>>.fromEntries(
      widget.provider.modelOverrides.entries.map((e) => MapEntry(e.key, e.value.toJson())),
    );
    if (clear) {
      nextOverrides.remove(widget.modelId);
    } else {
      final ctx = int.tryParse(_ctxCtrl.text.trim());
      final out = int.tryParse(_outCtrl.text.trim());
      final allowedMods = _inputMods
          .where(
            (mod) =>
                !((mod == 'image' || mod == 'audio' || mod == 'video') &&
                    _effectiveModalityState(mod).isCodeLimited),
          )
          .toList();
      nextOverrides[widget.modelId] = {
        if (ctx != null && ctx > 0) 'contextWindow': ctx,
        if (out != null && out > 0) 'maxTokens': out,
        'inputModalities': allowedMods.isEmpty ? ['text'] : allowedMods,
        'reasoning': _reasoning,
        'toolCall': _toolCall,
      };
    }
    try {
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            widget.provider.id: {
              'kind': widget.provider.kind,
              if (widget.provider.baseUrl != null && widget.provider.baseUrl!.isNotEmpty)
                'baseUrl': widget.provider.baseUrl,
              if (widget.provider.vertexProject != null && widget.provider.vertexProject!.isNotEmpty)
                'vertexProject': widget.provider.vertexProject,
              if (widget.provider.vertexLocation != null && widget.provider.vertexLocation!.isNotEmpty)
                'vertexLocation': widget.provider.vertexLocation,
              'authMode': widget.provider.authMode,
              'models': widget.provider.models,
              'modelOverrides': nextOverrides,
            },
          },
        },
      });
      if (mounted) Navigator.of(context).pop();
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text('模型能力配置', style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w600, color: colors.inkDeep)),
              const SizedBox(height: 3),
              Text(
                '${widget.provider.id} / ${widget.modelId}',
                style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkQuiet),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _ctxCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(labelText: '上下文窗口 (tokens)', hintText: '128000', isDense: true),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: TextField(
                      controller: _outCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(labelText: '最大输出 (tokens)', hintText: '16384', isDense: true),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Text('多模态能力实测（探针）', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                  const Spacer(),
                  OutlinedButton(
                    key: const Key('probe_model_capabilities_button'),
                    onPressed: _probing
                        ? null
                        : () => unawaited(_runProbe(const <String>['text', 'image', 'audio', 'video'])),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: Text(_probing ? '探测中…' : '探测多模态能力', style: const TextStyle(fontSize: 11.5)),
                  ),
                ],
              ),
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final mod in const ['image', 'audio', 'video'])
                    Builder(
                      builder: (context) {
                        final st = _effectiveModalityState(mod);
                        final canReprobe = !st.isCodeLimited && !_probing;
                        return InkWell(
                          key: Key('probe_modality_badge_$mod'),
                          borderRadius: BorderRadius.circular(8),
                          onTap: canReprobe ? () => unawaited(_runProbe(<String>[mod])) : null,
                          child: _CapabilityDetailPill(modality: mod, state: st),
                        );
                      },
                    ),
                ],
              ),
              for (final mod in const ['image', 'audio', 'video'])
                if (_effectiveModalityState(mod).reason?.isNotEmpty ?? false) ...[
                  const SizedBox(height: 4),
                  Text(
                    '${_modalityShortLabel(mod)}：${_effectiveModalityState(mod).reason}',
                    style: TextStyle(
                      fontSize: 11,
                      color: _effectiveModalityState(mod).verdict == 'silently_dropped'
                          ? colors.dangerInk
                          : colors.inkQuiet,
                    ),
                  ),
                ],
              if (_probeError != null) ...[
                const SizedBox(height: 4),
                Text(_probeError!, style: TextStyle(fontSize: 11.5, color: colors.dangerInk)),
              ],
              const SizedBox(height: 12),
              Text('输入模态手动覆写（一次保存全部勾选）', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final mod in const ['text', 'image', 'audio', 'video', 'pdf'])
                    Builder(
                      builder: (context) {
                        final blockedByCode = (mod == 'image' || mod == 'audio' || mod == 'video') &&
                            _effectiveModalityState(mod).isCodeLimited;
                        return Tooltip(
                          message: blockedByCode
                              ? (_effectiveModalityState(mod).reason ?? '当前协议路线暂不支持该模态')
                              : _modalityLabel(mod),
                          child: FilterChip(
                            label: Text(
                              blockedByCode ? '${_modalityLabel(mod)}(协议不支持)' : _modalityLabel(mod),
                              style: const TextStyle(fontSize: 11.5),
                            ),
                            selected: !blockedByCode && _inputMods.contains(mod),
                            onSelected: blockedByCode
                                ? null
                                : (v) => setState(() {
                                      if (v) {
                                        _inputMods.add(mod);
                                      } else if (mod != 'text') {
                                        _inputMods.remove(mod);
                                      }
                                    }),
                          ),
                        );
                      },
                    ),
                ],
              ),
              const SizedBox(height: 8),
              _QuietSwitchTile(
                contentPadding: const EdgeInsets.symmetric(vertical: 4),
                title: '支持深度思考 / Reasoning',
                value: _reasoning,
                onChanged: (v) => setState(() => _reasoning = v),
              ),
              _QuietSwitchTile(
                contentPadding: const EdgeInsets.symmetric(vertical: 4),
                title: '支持工具调用 / Tool Call',
                value: _toolCall,
                onChanged: (v) => setState(() => _toolCall = v),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  if (widget.existing != null)
                    TextButton(
                      onPressed: _saving ? null : () => unawaited(_save(clear: true)),
                      child: Text('恢复自动匹配', style: TextStyle(fontSize: 12, color: colors.dangerInk)),
                    ),
                  const Spacer(),
                  TextButton(onPressed: _saving ? null : () => Navigator.of(context).pop(), child: const Text('取消')),
                  const SizedBox(width: 8),
                  FilledButton(onPressed: _saving ? null : () => unawaited(_save()), child: const Text('保存覆盖')),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 模型配置页：按角色槽位分配模型 + 主对话内联可折叠参数摘要 + models.dev 目录同步。
class _ModelAllocationSection extends StatefulWidget {
  const _ModelAllocationSection({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_ModelAllocationSection> createState() => _ModelAllocationSectionState();
}

class _ModelAllocationSectionState extends State<_ModelAllocationSection> {
  bool _chatParamsExpanded = false;
  bool _syncingCatalog = false;
  String? _syncHint;

  List<ModelSlotView> _availableCandidates(SettingsSnapshot? snap) {
    final out = <ModelSlotView>[];
    final seen = <String>{};
    void addSlot(ModelSlotView? s) {
      if (s == null || s.provider.isEmpty || s.model.isEmpty) return;
      final key = '${s.provider}/${s.model}';
      if (seen.add(key)) out.add(s);
    }

    if (snap != null) {
      for (final p in snap.providers.values) {
        for (final m in p.models) {
          addSlot(ModelSlotView(provider: p.id, model: m));
        }
      }
      addSlot(snap.chatSlot);
      for (final c in snap.chatCandidates) {
        addSlot(c);
      }
      addSlot(snap.memoryTaskSlot);
      addSlot(snap.digestSlot);
      addSlot(snap.cinemaDigestSlot);
      addSlot(snap.decisionSlot);
      addSlot(snap.embeddingSlot);
      addSlot(snap.imageGenSlot);
      for (final f in snap.fallbackSlots) {
        addSlot(f);
      }
    }
    return out;
  }

  Future<void> _setSlot(String slotKey, ModelSlotView? value) async {
    await widget.controller.patchSettings({
      'llm': {
        'slots': {slotKey: value?.toJson()},
      },
    });
  }

  Future<void> _setChatCandidates(List<ModelSlotView> next) async {
    await widget.controller.patchSettings({
      'llm': {
        'slots': {
          'chatCandidates': [for (final s in next) s.toJson()],
        },
      },
    });
  }

  Future<void> _openAddChatCandidateDialog(
    List<ModelSlotView> current,
    List<ModelSlotView> allCandidates,
  ) async {
    final existingKeys = {for (final s in current) '${s.provider}::${s.model}'};
    final pickable = allCandidates
        .where((s) => !existingKeys.contains('${s.provider}::${s.model}'))
        .toList(growable: false);
    final colors = context.colors;
    final picked = await showDialog<ModelSlotView>(
      context: context,
      builder: (ctx) => Dialog(
        backgroundColor: colors.letterSurface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: BorderSide(color: colors.hairline),
        ),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 380),
          child: Padding(
            padding: const EdgeInsets.all(18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  '添加聊天快捷切换模型',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  '仅添加到此处的模型会出现在聊天框的快捷模型下拉菜单中。',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
                const SizedBox(height: 10),
                if (pickable.isEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 12),
                    child: Text(
                      '所有已登记模型都已加入，可先在「模型服务商」中添加更多模型。',
                      style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                    ),
                  )
                else
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 260),
                    child: SingleChildScrollView(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          for (final s in pickable)
                            ListTile(
                              key: Key('pick_chat_candidate_${s.provider}_${s.model}'),
                              dense: true,
                              contentPadding: const EdgeInsets.symmetric(horizontal: 6),
                              title: Text(
                                s.model,
                                style: PsyberTheme.monoStyle.copyWith(
                                  fontSize: 12.5,
                                  color: colors.inkDeep,
                                ),
                                overflow: TextOverflow.ellipsis,
                              ),
                              subtitle: Text(
                                s.provider,
                                style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                              ),
                              onTap: () => Navigator.of(ctx).pop(s),
                            ),
                        ],
                      ),
                    ),
                  ),
                const SizedBox(height: 8),
                Align(
                  alignment: Alignment.centerRight,
                  child: TextButton(
                    onPressed: () => Navigator.of(ctx).pop(),
                    child: const Text('取消'),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    if (picked != null && mounted) {
      await _setChatCandidates([...current, picked]);
    }
  }

  Future<void> _syncCatalog() async {
    if (_syncingCatalog) return;
    setState(() {
      _syncingCatalog = true;
      _syncHint = null;
    });
    try {
      final res = await widget.controller.syncModelCatalog();
      if (!mounted || res == null) return;
      setState(() {
        _syncingCatalog = false;
        _syncHint = res.ok ? '已同步 ${res.count} 个模型元数据' : (res.error ?? '同步失败，继续使用本地快照');
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _syncingCatalog = false;
        _syncHint = '同步失败，继续使用本地快照';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final snap = widget.snap;
    final candidates = _availableCandidates(snap);

    String thinkingText(String level) => switch (level) {
          'off' => '关闭',
          'low' => '轻度',
          'medium' => '标准',
          'high' => '深度',
          'xhigh' => '极深',
          _ => '标准',
        };

    Widget buildSlotRow({
      required String slotKey,
      required String title,
      required String subtitle,
      required ModelSlotView? current,
      required String emptyLabel,
      bool allowClear = true,
      Widget? belowTitle,
      List<ModelSlotView>? rowCandidates,
    }) {
      final pickerCandidates = rowCandidates ?? candidates;
      final currentVal = (current != null && current.provider.isNotEmpty && current.model.isNotEmpty)
          ? '${current.provider}/${current.model}'
          : '';
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Text(title, style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                          if (allowClear) ...[
                            const SizedBox(width: 6),
                            Text('可选', style: TextStyle(fontSize: 11, color: colors.inkFaint)),
                          ],
                        ],
                      ),
                      const SizedBox(height: 2),
                      Text(subtitle, style: TextStyle(fontSize: 11.5, color: colors.inkQuiet)),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                SizedBox(
                  width: 218,
                  child: DropdownButtonFormField<String>(
                    key: Key('slot_picker_$slotKey'),
                    initialValue: currentVal.isEmpty ? '' : currentVal,
                    isExpanded: true,
                    decoration: const InputDecoration(
                      isDense: true,
                      contentPadding: EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    ),
                    items: [
                      if (allowClear || currentVal.isEmpty)
                        DropdownMenuItem<String>(
                          value: '',
                          child: Text(emptyLabel, style: TextStyle(fontSize: 12, color: colors.inkQuiet), overflow: TextOverflow.ellipsis),
                        ),
                      for (final c in pickerCandidates)
                        DropdownMenuItem<String>(
                          value: '${c.provider}/${c.model}',
                          child: Text(
                            '${c.provider}/${c.model}',
                            style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                    ],
                    onChanged: (val) {
                      if (val == null || val.isEmpty) {
                        if (allowClear) unawaited(_setSlot(slotKey, null));
                        return;
                      }
                      final idx = val.indexOf('/');
                      if (idx > 0) {
                        unawaited(_setSlot(slotKey, ModelSlotView(provider: val.substring(0, idx), model: val.substring(idx + 1))));
                      }
                    },
                  ),
                ),
              ],
            ),
            if (belowTitle != null) belowTitle,
          ],
        ),
      );
    }

    final ctxText = snap?.chatContextLimit != null ? _formatTokenCount(snap!.chatContextLimit) : '跟随模型';
    final fbCount = snap?.fallbackSlots.length ?? 0;

    return ListView(
      padding: const EdgeInsets.all(20),
      children: [
        const _SectionLabel('模型分配'),
        _SurfaceBox(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              buildSlotRow(
                slotKey: 'chat',
                title: '主对话',
                subtitle: '日常聊天与工具调用的默认模型',
                current: snap?.chatSlot,
                emptyLabel: '请先在「模型服务商」添加模型',
                allowClear: false,
                belowTitle: Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      InkWell(
                        key: const Key('chat_params_toggle'),
                        borderRadius: BorderRadius.circular(6),
                        onTap: () => setState(() => _chatParamsExpanded = !_chatParamsExpanded),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 3),
                          child: Row(
                            children: [
                              Icon(
                                _chatParamsExpanded ? PhosphorIconsLight.caretDown : PhosphorIconsLight.caretRight,
                                size: 13,
                                color: colors.inkQuiet,
                              ),
                              const SizedBox(width: 4),
                              Expanded(
                                child: Text(
                                  '参数 · 思考 ${thinkingText(snap?.thinkingLevel ?? 'medium')} · 上下文 $ctxText${fbCount > 0 ? ' · 备用 $fbCount 个' : ''}',
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      if (_chatParamsExpanded) ...[
                        const SizedBox(height: 8),
                        Text(
                          '思考深度',
                          style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                        ),
                        const SizedBox(height: 5),
                        Row(
                          children: [
                            for (final entry in const [
                              ('off', '关闭'),
                              ('low', '轻度'),
                              ('medium', '标准'),
                              ('high', '深度'),
                              ('xhigh', '极深'),
                            ])
                              Expanded(
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(horizontal: 2),
                                  child: InkWell(
                                    key: Key('thinking_level_${entry.$1}'),
                                    borderRadius: BorderRadius.circular(8),
                                    onTap: () => unawaited(
                                      widget.controller.patchSettings({
                                        'llm': {
                                          'thinking': {
                                            'enabled': entry.$1 != 'off',
                                            'level': entry.$1,
                                          },
                                        },
                                      }),
                                    ),
                                    child: Container(
                                      padding: const EdgeInsets.symmetric(vertical: 6),
                                      alignment: Alignment.center,
                                      decoration: BoxDecoration(
                                        color: (snap?.thinkingLevel ?? 'medium') == entry.$1
                                            ? colors.accentSoft
                                            : colors.mineralCanvas,
                                        borderRadius: BorderRadius.circular(8),
                                        border: Border.all(
                                          color: (snap?.thinkingLevel ?? 'medium') == entry.$1
                                              ? colors.accentBorder
                                              : colors.hairline,
                                        ),
                                      ),
                                      child: Text(
                                        entry.$2,
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          fontWeight: (snap?.thinkingLevel ?? 'medium') == entry.$1
                                              ? FontWeight.w600
                                              : FontWeight.w400,
                                          color: colors.inkDeep,
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            Text(
                              '上下文换段上限',
                              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                            ),
                            if (snap?.chatContextLimit != null &&
                                !const [60000, 120000, 150000, 200000]
                                    .contains(snap!.chatContextLimit)) ...[
                              const Spacer(),
                              Text(
                                '当前自定义 ${_formatTokenCount(snap.chatContextLimit)}',
                                style: TextStyle(fontSize: 10.5, color: colors.inkFaint),
                              ),
                            ],
                          ],
                        ),
                        const SizedBox(height: 5),
                        Row(
                          children: [
                            for (final entry in const <(int?, String, String)>[
                              (60000, '60K', 'chat_context_limit_60000'),
                              (120000, '120K', 'chat_context_limit_120000'),
                              (150000, '150K', 'chat_context_limit_150000'),
                              (200000, '200K', 'chat_context_limit_200000'),
                              (null, '跟随模型', 'chat_context_limit_auto'),
                            ])
                              Expanded(
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(horizontal: 2),
                                  child: InkWell(
                                    key: Key(entry.$3),
                                    borderRadius: BorderRadius.circular(8),
                                    onTap: () => unawaited(
                                      widget.controller.patchSettings({
                                        'llm': {
                                          'contextLimits': {
                                            'chat': entry.$1,
                                          },
                                        },
                                      }),
                                    ),
                                    child: Container(
                                      padding: const EdgeInsets.symmetric(vertical: 6),
                                      alignment: Alignment.center,
                                      decoration: BoxDecoration(
                                        color: snap?.chatContextLimit == entry.$1
                                            ? colors.accentSoft
                                            : colors.mineralCanvas,
                                        borderRadius: BorderRadius.circular(8),
                                        border: Border.all(
                                          color: snap?.chatContextLimit == entry.$1
                                              ? colors.accentBorder
                                              : colors.hairline,
                                        ),
                                      ),
                                      child: Text(
                                        entry.$2,
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          fontWeight: snap?.chatContextLimit == entry.$1
                                              ? FontWeight.w600
                                              : FontWeight.w400,
                                          color: colors.inkDeep,
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                        const SizedBox(height: 4),
                        Text(
                          '达到上限时触发 /wrap 存记忆换段（取模型窗口 75% 与此项的较小值）',
                          style: TextStyle(fontSize: 10.5, color: colors.inkFaint),
                        ),
                      ],
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              '聊天快捷切换 · 仅此处选中的模型会出现在聊天框下拉菜单',
                              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          const SizedBox(width: 6),
                          InkWell(
                            key: const Key('add_chat_candidate_button'),
                            borderRadius: BorderRadius.circular(6),
                            onTap: () => unawaited(
                              _openAddChatCandidateDialog(
                                snap?.chatCandidates ?? const <ModelSlotView>[],
                                candidates,
                              ),
                            ),
                            child: Padding(
                              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(PhosphorIconsLight.plus, size: 12, color: colors.accent),
                                  const SizedBox(width: 3),
                                  Text(
                                    '添加',
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      fontWeight: FontWeight.w500,
                                      color: colors.accent,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      if (snap == null || snap.chatCandidates.isEmpty)
                        Text(
                          '暂未添加，聊天框仅显示当前主对话模型',
                          style: TextStyle(fontSize: 11, color: colors.inkFaint),
                        )
                      else
                        Wrap(
                          spacing: 6,
                          runSpacing: 6,
                          children: [
                            for (final c in snap.chatCandidates)
                              Container(
                                key: Key('chat_candidate_chip_${c.provider}_${c.model}'),
                                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                                decoration: BoxDecoration(
                                  color: colors.mineralCanvas,
                                  borderRadius: BorderRadius.circular(8),
                                  border: Border.all(color: colors.hairline),
                                ),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Text(
                                      '${c.provider}/${c.model}',
                                      style: PsyberTheme.monoStyle.copyWith(
                                        fontSize: 11,
                                        color: colors.inkDeep,
                                      ),
                                    ),
                                    const SizedBox(width: 4),
                                    GestureDetector(
                                      key: Key('remove_chat_candidate_${c.provider}_${c.model}'),
                                      onTap: () => unawaited(
                                        _setChatCandidates(
                                          snap.chatCandidates
                                              .where(
                                                (item) =>
                                                    item.provider != c.provider ||
                                                    item.model != c.model,
                                              )
                                              .toList(growable: false),
                                        ),
                                      ),
                                      child: Icon(
                                        PhosphorIconsLight.x,
                                        size: 11.5,
                                        color: colors.inkFaint,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                          ],
                        ),
                    ],
                  ),
                ),
              ),
              Divider(height: 1, color: colors.hairline),
              buildSlotRow(
                slotKey: 'memory_task',
                title: '静默整理与梗概',
                subtitle: '睡前整理记忆卡片与日/周梗概，可选性价比更高的小模型',
                current: snap?.memoryTaskSlot,
                emptyLabel: '默认跟随主对话模型',
              ),
              Divider(height: 1, color: colors.hairline),
              buildSlotRow(
                slotKey: 'decision',
                title: '决策门控',
                subtitle: '判断日/周反思触发与按轮记忆召回；推荐 Google gemini-decision-1，也可选 OpenRouter 等轻量模型',
                current: snap?.decisionSlot,
                emptyLabel: '默认跟随摘要/整理模型',
              ),
              Divider(height: 1, color: colors.hairline),
              buildSlotRow(
                slotKey: 'digest',
                title: '附件摘要',
                subtitle: '发图/短视频/音频时并行生成文字摘要供后续轮次与睡前整理记忆，不破缓存',
                current: snap?.digestSlot,
                emptyLabel: '未配置（不生成附件摘要）',
              ),
              Divider(height: 1, color: colors.hairline),
              buildSlotRow(
                slotKey: 'cinema_digest',
                title: '伴看剧情摘要',
                subtitle: '伴看逐轮摘要、滚动前情与散场全篇总结；推荐带逻辑思考的多模态轻模型',
                current: snap?.cinemaDigestSlot,
                emptyLabel: '默认跟随附件摘要模型',
              ),
              Divider(height: 1, color: colors.hairline),
              buildSlotRow(
                slotKey: 'embedding',
                title: 'Embedding',
                subtitle: '记忆向量检索；不配则退回关键词检索',
                current: snap?.embeddingSlot,
                emptyLabel: '未配置（关键词检索）',
              ),
              Divider(height: 1, color: colors.hairline),
              buildSlotRow(
                slotKey: 'image_gen',
                title: '生图',
                subtitle: '供自主生图能力使用（当前仅支持 Google 类型服务商）；不配则不启用',
                current: snap?.imageGenSlot,
                emptyLabel: '未配置',
                rowCandidates: candidates.where((c) {
                  final isCurrent = snap?.imageGenSlot != null &&
                      c.provider == snap!.imageGenSlot!.provider &&
                      c.model == snap.imageGenSlot!.model;
                  return isCurrent || snap?.providers[c.provider]?.kind == 'google';
                }).toList(growable: false),
              ),
            ],
          ),
        ),
        const SizedBox(height: 16),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('models.dev 模型元数据目录', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                      const SizedBox(height: 2),
                      Text(
                        _syncHint ??
                            '已收录 ${snap?.systemInfo?.catalogModelCount ?? 0} 个模型能力定义 · 自动补齐上下文与识图/音频模态',
                        style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                OutlinedButton(
                  key: const Key('sync_model_catalog_button'),
                  onPressed: _syncingCatalog ? null : () => unawaited(_syncCatalog()),
                  child: Text(_syncingCatalog ? '同步中…' : '同步目录', style: const TextStyle(fontSize: 12)),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// 独立用量页：时间范围分段切换 + 概览指标 + 按模型与每日明细。
class _UsageSection extends StatefulWidget {
  const _UsageSection({required this.controller});
  final AppController controller;

  @override
  State<_UsageSection> createState() => _UsageSectionState();
}

class _UsageSectionState extends State<_UsageSection> {
  int? _selectedDays = 7;
  bool _loading = false;
  UsageStatsSnapshot? _stats;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load(7));
  }

  Future<void> _load(int? days) async {
    setState(() {
      _selectedDays = days;
      _loading = true;
      _error = null;
    });
    try {
      final res = await widget.controller.loadUsageStats(days: days);
      if (!mounted) return;
      setState(() {
        _stats = res;
        _loading = false;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = '暂时无法拉取用量统计';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final stats = _stats;
    final bucket = stats?.activeBucket;
    String fmtUsd(double v) => '\$${v.toStringAsFixed(4)}';
    String fmtPct(double r) => '${(r * 100).toStringAsFixed(1)}%';

    return ListView(
      key: const Key('usage_stats_section'),
      padding: const EdgeInsets.all(20),
      children: [
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            child: Row(
              children: [
                Text('时间范围', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                const Spacer(),
                Wrap(
                  spacing: 4,
                  children: [
                    for (final entry in const <(int?, String)>[
                      (1, '今天'),
                      (7, '7 天'),
                      (30, '30 天'),
                      (90, '90 天'),
                      (null, '全部'),
                    ])
                      InkWell(
                        key: Key('usage_range_${entry.$1 ?? 'all'}'),
                        borderRadius: BorderRadius.circular(7),
                        onTap: _loading ? null : () => unawaited(_load(entry.$1)),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                          decoration: BoxDecoration(
                            color: _selectedDays == entry.$1 ? colors.accentSoft : colors.mineralCanvas,
                            borderRadius: BorderRadius.circular(7),
                            border: Border.all(
                              color: _selectedDays == entry.$1 ? colors.accentBorder : colors.hairline,
                            ),
                          ),
                          child: Text(
                            entry.$2,
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: _selectedDays == entry.$1 ? FontWeight.w600 : FontWeight.w400,
                              color: colors.inkDeep,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 14),
        if (_loading && stats == null)
          const Padding(
            padding: EdgeInsets.all(28),
            child: Center(child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))),
          )
        else if (_error != null)
          _SurfaceBox(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Text(_error!, style: TextStyle(fontSize: 12.5, color: colors.dangerInk)),
            ),
          )
        else if (bucket == null || bucket.turnCount == 0)
          _SurfaceBox(
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 38, horizontal: 20),
              child: Column(
                children: [
                  Icon(PhosphorIconsLight.chartBar, size: 28, color: colors.inkFaint),
                  const SizedBox(height: 8),
                  Text('暂无用量数据', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: colors.inkDeep)),
                  const SizedBox(height: 4),
                  Text('这段时间还没有用量，换个时间范围看看。', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                ],
              ),
            ),
          )
        else ...[
          Row(
            children: [
              Expanded(
                child: _UsageMetricTile(
                  label: '估算费用',
                  value: fmtUsd(bucket.estimatedCostUsd),
                  sub: '${bucket.turnCount} 轮对话',
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _UsageMetricTile(
                  label: 'Prompt Cache 命中率',
                  value: fmtPct(bucket.cacheHitRate),
                  sub: '读 ${_formatTokenCount(bucket.cacheReadTokens)} · 写 ${_formatTokenCount(bucket.cacheWriteTokens)}',
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: _UsageMetricTile(
                  label: '输入 Token',
                  value: _formatTokenCount(bucket.inputTokens),
                  sub: '今日 ${fmtUsd(stats!.today.estimatedCostUsd)}',
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _UsageMetricTile(
                  label: '输出 Token',
                  value: _formatTokenCount(bucket.outputTokens),
                  sub: '累计 ${fmtUsd(stats.total.estimatedCostUsd)}',
                ),
              ),
            ],
          ),
          if (stats.byModel.isNotEmpty) ...[
            const SizedBox(height: 16),
            const _SectionLabel('按模型分布'),
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  children: [
                    for (var i = 0; i < stats.byModel.length; i++) ...[
                      if (i > 0) Divider(height: 12, color: colors.hairline),
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              stats.byModel[i].model,
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          Text(
                            '${stats.byModel[i].bucket.turnCount} 轮 · ${fmtUsd(stats.byModel[i].bucket.estimatedCostUsd)}',
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
          if (stats.daily.isNotEmpty) ...[
            const SizedBox(height: 16),
            const _SectionLabel('每日明细'),
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  children: [
                    for (var i = 0; i < stats.daily.length && i < 14; i++) ...[
                      if (i > 0) Divider(height: 10, color: colors.hairline),
                      Row(
                        children: [
                          Text(stats.daily[i].date, style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep)),
                          const Spacer(),
                          Text(
                            '${stats.daily[i].bucket.turnCount} 轮 · 命中 ${fmtPct(stats.daily[i].bucket.cacheHitRate)} · ${fmtUsd(stats.daily[i].bucket.estimatedCostUsd)}',
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
        ],
      ],
    );
  }
}

/// 本机授权目录配置卡片：管理 bash / fs_read / fs_write / fs_edit 共用的 allowedDirs 白名单。
class _AllowedDirsCard extends StatefulWidget {
  const _AllowedDirsCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_AllowedDirsCard> createState() => _AllowedDirsCardState();
}

class _AllowedDirsCardState extends State<_AllowedDirsCard> {
  final _dirCtrl = TextEditingController();
  bool _saving = false;
  String? _error;
  String? _feedback;

  @override
  void dispose() {
    _dirCtrl.dispose();
    super.dispose();
  }

  Future<void> _saveDirs(List<String> nextDirs, {String? successMsg}) async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
      _feedback = null;
    });
    try {
      await widget.controller.patchSettings({
        'bash': {'allowedDirs': nextDirs},
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedback = successMsg;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = '保存授权目录失败，请检查网络连接';
      });
    }
  }

  Future<void> _handleAdd() async {
    final snap = widget.snap;
    if (snap == null) return;
    final raw = _dirCtrl.text.trim();
    if (raw.isEmpty) {
      setState(() {
        _error = '请输入文件夹路径（须以 / 或 ~/ 开头）';
        _feedback = null;
      });
      return;
    }
    final current = snap.bash.allowedDirs;
    if (current.contains(raw)) {
      setState(() {
        _error = '该目录已在授权列表中';
        _feedback = null;
      });
      return;
    }
    await _saveDirs([...current, raw], successMsg: '已添加授权目录');
    if (mounted && _error == null) {
      _dirCtrl.clear();
    }
  }

  Future<void> _handleRemove(String dir) async {
    final snap = widget.snap;
    if (snap == null) return;
    final next = snap.bash.allowedDirs.where((d) => d != dir).toList(growable: false);
    await _saveDirs(next, successMsg: '已移除授权目录');
  }

  Future<void> _copyDeskDir(String deskDir) async {
    await Clipboard.setData(ClipboardData(text: deskDir));
    if (!mounted) return;
    setState(() {
      _error = null;
      _feedback = '已复制默认书桌路径';
    });
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final bash = widget.snap?.bash ?? const BashSettings();
    final dirs = bash.allowedDirs;
    final deskDir = bash.deskDir;

    return _SurfaceBox(
      child: Padding(
        key: const Key('allowed_dirs_section'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              '授权目录内 fs_read、bash 只读命令与可逆 trash 免审批；写入与编辑仍需确认。敏感目录（memory/、private/、~/.ssh 等）始终硬拦截。',
              style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
            ),
            if (deskDir != null && deskDir.isNotEmpty) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: colors.hairline),
                ),
                child: Row(
                  children: [
                    Icon(PhosphorIconsLight.folderSimple, size: 15, color: colors.inkQuiet),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        deskDir,
                        key: const Key('allowed_dir_desk_path'),
                        style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                      decoration: BoxDecoration(
                        color: colors.celadonWash,
                        borderRadius: BorderRadius.circular(6),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Text(
                        '默认书桌',
                        style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                      ),
                    ),
                    const SizedBox(width: 4),
                    IconButton(
                      icon: Icon(PhosphorIconsLight.copy, size: 14, color: colors.inkQuiet),
                      tooltip: '复制路径',
                      constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                      padding: EdgeInsets.zero,
                      onPressed: () => unawaited(_copyDeskDir(deskDir)),
                    ),
                  ],
                ),
              ),
            ],
            if (dirs.isEmpty) ...[
              const SizedBox(height: 10),
              Text(
                '尚未添加额外授权目录，目前仅默认书桌目录免审。',
                style: TextStyle(fontSize: 12, color: colors.inkFaint),
              ),
            ] else ...[
              const SizedBox(height: 10),
              for (var i = 0; i < dirs.length; i++) ...[
                if (i > 0) Divider(height: 1, color: colors.hairline),
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 6),
                  child: Row(
                    children: [
                      Icon(PhosphorIconsLight.folderSimple, size: 15, color: colors.inkQuiet),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          dirs[i],
                          key: Key('allowed_dir_item_$i'),
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5, color: colors.inkDeep),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      IconButton(
                        key: Key('allowed_dir_delete_$i'),
                        icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                        tooltip: '移除授权目录',
                        constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                        padding: EdgeInsets.zero,
                        onPressed: _saving ? null : () => unawaited(_handleRemove(dirs[i])),
                      ),
                    ],
                  ),
                ),
              ],
            ],
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: TextField(
                    key: const Key('allowed_dir_input'),
                    controller: _dirCtrl,
                    enabled: !_saving && widget.snap != null,
                    style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                    decoration: const InputDecoration(
                      hintText: '~/Documents/notes 或 /Users/...',
                      isDense: true,
                    ),
                    onSubmitted: (_) => unawaited(_handleAdd()),
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const Key('allowed_dir_add_button'),
                  onPressed: (_saving || widget.snap == null) ? null : () => unawaited(_handleAdd()),
                  style: FilledButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                  ),
                  child: Text(_saving ? '保存中…' : '添加', style: const TextStyle(fontSize: 12.5)),
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(
                _error!,
                key: const Key('allowed_dir_error'),
                style: TextStyle(fontSize: 12, color: colors.dangerInk),
              ),
            ],
            if (_feedback != null) ...[
              const SizedBox(height: 8),
              Text(
                _feedback!,
                key: const Key('allowed_dir_feedback'),
                style: TextStyle(fontSize: 12, color: colors.statusSuccess),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// 内置原生联网搜索卡片（Tavily Key 配置与总开关；配置后 web_search 自动常驻 Tier 1）。
class _WebSearchCard extends StatefulWidget {
  const _WebSearchCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_WebSearchCard> createState() => _WebSearchCardState();
}

class _WebSearchCardState extends State<_WebSearchCard> {
  bool _busy = false;

  Future<void> _toggleEnabled(bool nextEnabled) async {
    setState(() => _busy = true);
    try {
      await widget.controller.patchSettings({
        'webSearch': {'enabled': nextEnabled},
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openKeyDialog(BuildContext context, bool configured) async {
    final result = await showDialog<({String action, String key})>(
      context: context,
      builder: (_) => _TavilyKeyDialog(configured: configured),
    );
    if (result == null) return;
    if (result.action == 'save' && result.key.isEmpty) return;

    setState(() => _busy = true);
    try {
      await widget.controller.patchSettings({
        'webSearchSecrets': {
          'tavilyApiKey': result.action == 'clear' ? null : result.key,
        },
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final ws = widget.snap?.webSearch ?? const WebSearchSettings();
    final statusLabel = ws.isReady
        ? '已就绪 · 常驻'
        : (!ws.enabled ? '已关闭' : '未配置密钥');
    final statusColor = ws.isReady ? colors.statusSuccess : colors.inkQuiet;

    return _SurfaceBox(
      child: Padding(
        key: const Key('web_search_settings_card'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          'Tavily 联网搜索',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                        decoration: BoxDecoration(
                          color: ws.isReady ? colors.celadonWash : colors.mineralCanvas,
                          borderRadius: BorderRadius.circular(6),
                          border: Border.all(color: colors.hairline),
                        ),
                        child: Text(
                          statusLabel,
                          style: TextStyle(fontSize: 10.5, color: statusColor),
                        ),
                      ),
                    ],
                  ),
                ),
                Transform.scale(
                  scale: 0.78,
                  alignment: Alignment.centerRight,
                  child: CupertinoSwitch(
                    key: const Key('web_search_enabled_switch'),
                    value: ws.enabled,
                    activeTrackColor: colors.accent,
                    inactiveTrackColor: colors.hairline,
                    thumbColor: ws.enabled ? colors.onAccent : colors.letterSurface,
                    onChanged: _busy ? null : (v) => unawaited(_toggleEnabled(v)),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              ws.isReady
                  ? '原生 web_search 已常驻常用工具栏，查新闻与公开资料无需先绕一轮工具检索，也不受外部 MCP 断连影响。'
                  : '填入 Tavily API Key 后即自动启用原生 web_search（Tier 1 常驻，无需挂载外部 MCP）。',
              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet, height: 1.45),
            ),
            const SizedBox(height: 10),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton.icon(
                key: const Key('web_search_configure_key_button'),
                onPressed: _busy ? null : () => unawaited(_openKeyDialog(context, ws.tavilyKeyConfigured)),
                icon: const Icon(PhosphorIconsLight.key, size: 15),
                label: Text(
                  ws.tavilyKeyConfigured ? '更换或清除 API Key' : '配置 Tavily API Key',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Tavily API Key 配置弹窗（独立 StatefulWidget 妥善管理 TextEditingController 生命周期，避免退场动画提前 dispose）。
class _TavilyKeyDialog extends StatefulWidget {
  const _TavilyKeyDialog({required this.configured});

  final bool configured;

  @override
  State<_TavilyKeyDialog> createState() => _TavilyKeyDialogState();
}

class _TavilyKeyDialogState extends State<_TavilyKeyDialog> {
  final TextEditingController _keyCtrl = TextEditingController();
  bool _obscure = true;

  @override
  void dispose() {
    _keyCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        widget.configured ? '更换 Tavily API Key' : '配置 Tavily API Key',
        style: TextStyle(fontSize: 15, color: colors.inkDeep),
      ),
      content: SizedBox(
        width: 360,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '密钥仅加密保存于本机 0600 credentials.json，配置后 Psyber 可直接调用 web_search 实时联网搜索。',
              style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const Key('web_search_tavily_key_input'),
              controller: _keyCtrl,
              obscureText: _obscure,
              autofocus: true,
              style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5, color: colors.inkDeep),
              decoration: InputDecoration(
                labelText: 'Tavily API Key',
                hintText: 'tvly-...',
                isDense: true,
                suffixIcon: IconButton(
                  icon: Icon(
                    _obscure ? PhosphorIconsLight.eye : PhosphorIconsLight.eyeSlash,
                    size: 16,
                  ),
                  onPressed: () => setState(() => _obscure = !_obscure),
                ),
              ),
            ),
          ],
        ),
      ),
      actions: [
        if (widget.configured)
          TextButton(
            key: const Key('web_search_clear_key_button'),
            onPressed: () => Navigator.of(context).pop((action: 'clear', key: '')),
            child: Text('清除密钥', style: TextStyle(color: colors.dangerInk)),
          ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          key: const Key('web_search_save_key_button'),
          onPressed: () => Navigator.of(context).pop((action: 'save', key: _keyCtrl.text.trim())),
          child: const Text('保存'),
        ),
      ],
    );
  }
}

/// 内置看风景工具卡片（Windy Webcams API Key 配置；配置后自动注册 Tier 3 工具 world_webcam）。
class _WorldWebcamCard extends StatefulWidget {
  const _WorldWebcamCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_WorldWebcamCard> createState() => _WorldWebcamCardState();
}

class _WorldWebcamCardState extends State<_WorldWebcamCard> {
  bool _busy = false;

  Future<void> _openKeyDialog(BuildContext context, bool configured) async {
    final result = await showDialog<({String action, String key})>(
      context: context,
      builder: (_) => _WindyKeyDialog(configured: configured),
    );
    if (result == null) return;
    if (result.action == 'save' && result.key.isEmpty) return;

    setState(() => _busy = true);
    try {
      final updated = await widget.controller.patchSettings({
        'worldWebcamSecrets': {
          'windyApiKey': result.action == 'clear' ? null : result.key,
        },
      });
      if (updated == null && context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              result.action == 'clear'
                  ? '当前未连接服务端，无法清除 Windy API Key'
                  : '当前未连接服务端，无法保存 Windy API Key',
            ),
          ),
        );
      }
    } catch (err) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              result.action == 'clear'
                  ? '清除 Windy API Key 失败：$err'
                  : '保存 Windy API Key 失败：$err',
            ),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final wc = widget.snap?.worldWebcam ?? const WorldWebcamSettings();
    final statusLabel = wc.isReady ? '已就绪 · 按需调用' : '未配置密钥';
    final statusColor = wc.isReady ? colors.statusSuccess : colors.inkQuiet;

    return _SurfaceBox(
      child: Padding(
        key: const Key('world_webcam_settings_card'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Wrap(
              spacing: 8,
              runSpacing: 6,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  'Windy 全球实景摄像头',
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w500,
                    color: colors.inkDeep,
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                  decoration: BoxDecoration(
                    color: wc.isReady ? colors.celadonWash : colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(6),
                    border: Border.all(color: colors.hairline),
                  ),
                  child: Text(
                    statusLabel,
                    style: TextStyle(fontSize: 10.5, color: statusColor),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              wc.isReady
                  ? '内置 world_webcam 已就绪（Tier 3 按需调用，零 Prompt 开销），Psyber 可随时透过公开实景摄像头看看世界角落的此刻风景。'
                  : '填入 Windy Webcams API Key 后自动启用内置 world_webcam（Tier 3 按需检索，未配置时不占用任何提示词空间）。',
              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet, height: 1.45),
            ),
            const SizedBox(height: 10),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton.icon(
                key: const Key('world_webcam_configure_key_button'),
                onPressed: _busy ? null : () => unawaited(_openKeyDialog(context, wc.windyKeyConfigured)),
                icon: const Icon(PhosphorIconsLight.key, size: 15),
                label: Text(
                  wc.windyKeyConfigured ? '更换或清除 API Key' : '配置 Windy API Key',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Windy Webcams API Key 配置弹窗。
class _WindyKeyDialog extends StatefulWidget {
  const _WindyKeyDialog({required this.configured});

  final bool configured;

  @override
  State<_WindyKeyDialog> createState() => _WindyKeyDialogState();
}

class _WindyKeyDialogState extends State<_WindyKeyDialog> {
  final TextEditingController _keyCtrl = TextEditingController();
  bool _obscure = true;

  @override
  void dispose() {
    _keyCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        widget.configured ? '更换 Windy API Key' : '配置 Windy API Key',
        style: TextStyle(fontSize: 15, color: colors.inkDeep),
      ),
      content: SingleChildScrollView(
        child: SizedBox(
          width: 360,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '密钥仅保存于本机 0600 credentials.json，配置后 Psyber 可通过 world_webcam 查看世界各地的公开实景定时抓拍。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key('world_webcam_windy_key_input'),
                controller: _keyCtrl,
                obscureText: _obscure,
                autofocus: true,
                textInputAction: TextInputAction.done,
                onSubmitted: (raw) {
                  final trimmed = raw.trim();
                  if (trimmed.isNotEmpty) {
                    Navigator.of(context).pop((action: 'save', key: trimmed));
                  }
                },
                style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5, color: colors.inkDeep),
                decoration: InputDecoration(
                  labelText: 'Windy API Key',
                  hintText: '在 api.windy.com 申请的 Webcams Key',
                  isDense: true,
                  suffixIcon: IconButton(
                    icon: Icon(
                      _obscure ? PhosphorIconsLight.eye : PhosphorIconsLight.eyeSlash,
                      size: 16,
                    ),
                    onPressed: () => setState(() => _obscure = !_obscure),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
      actions: [
        if (widget.configured)
          TextButton(
            key: const Key('world_webcam_clear_key_button'),
            onPressed: () => Navigator.of(context).pop((action: 'clear', key: '')),
            child: Text('清除密钥', style: TextStyle(color: colors.dangerInk)),
          ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          key: const Key('world_webcam_save_key_button'),
          onPressed: () => Navigator.of(context).pop((action: 'save', key: _keyCtrl.text.trim())),
          child: const Text('保存'),
        ),
      ],
    );
  }
}

/// 单台 MCP 服务器卡片项：支持总开关一键启停、重连、移除与展开微调子工具。
class _McpServerItemTile extends StatefulWidget {
  const _McpServerItemTile({
    required this.server,
    required this.serverTools,
    required this.busy,
    required this.onToggleServer,
    required this.onReconnect,
    required this.onDelete,
    required this.onToggleChildTool,
  });

  final McpServerView server;
  final List<ToolCatalogItemView> serverTools;
  final bool busy;
  final ValueChanged<bool> onToggleServer;
  final VoidCallback onReconnect;
  final VoidCallback onDelete;
  final void Function(ToolCatalogItemView tool, bool nextEnabled) onToggleChildTool;

  @override
  State<_McpServerItemTile> createState() => _McpServerItemTileState();
}

class _McpServerItemTileState extends State<_McpServerItemTile> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final server = widget.server;
    final childTools = widget.serverTools;
    final enabledChildCount = childTools.where((t) => t.enabled).length;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          server.id,
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: server.enabled ? colors.inkDeep : colors.inkQuiet,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                        decoration: BoxDecoration(
                          color: server.status == 'connected'
                              ? colors.celadonWash
                              : colors.mineralCanvas,
                          borderRadius: BorderRadius.circular(6),
                          border: Border.all(color: colors.hairline),
                        ),
                        child: Text(
                          server.status == 'connected'
                              ? '已连接 · ${server.toolCount} 工具'
                              : (server.status == 'disabled' || !server.enabled ? '已停用' : '降级'),
                          style: TextStyle(
                            fontSize: 10.5,
                            color: server.status == 'connected'
                                ? colors.statusSuccess
                                : colors.inkQuiet,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '${server.transport} · ${server.trustLevel == 'auto' ? '自动放行' : '需审批'}'
                    '${server.lastError != null && server.enabled ? ' · ${server.lastError}' : ''}',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            const SizedBox(width: 6),
            Transform.scale(
              scale: 0.76,
              alignment: Alignment.centerRight,
              child: CupertinoSwitch(
                key: Key('mcp_toggle_${server.id}'),
                value: server.enabled,
                activeTrackColor: colors.accent,
                inactiveTrackColor: colors.hairline,
                thumbColor: server.enabled ? colors.onAccent : colors.letterSurface,
                onChanged: widget.busy ? null : widget.onToggleServer,
              ),
            ),
            IconButton(
              key: Key('mcp_reconnect_${server.id}'),
              icon: Icon(
                PhosphorIconsLight.arrowClockwise,
                size: 16,
                color: server.enabled ? colors.inkQuiet : colors.inkFaint,
              ),
              tooltip: server.enabled ? '重连' : '已停用',
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              padding: EdgeInsets.zero,
              onPressed: (server.enabled && !widget.busy) ? widget.onReconnect : null,
            ),
            IconButton(
              key: Key('mcp_delete_${server.id}'),
              icon: Icon(
                PhosphorIconsLight.trash,
                size: 16,
                color: colors.dangerInk,
              ),
              tooltip: '移除',
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              padding: EdgeInsets.zero,
              onPressed: widget.busy ? null : widget.onDelete,
            ),
          ],
        ),
        if (server.enabled && childTools.isNotEmpty) ...[
          const SizedBox(height: 6),
          InkWell(
            key: Key('mcp_tools_expand_${server.id}'),
            borderRadius: BorderRadius.circular(6),
            onTap: () => setState(() => _expanded = !_expanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4, horizontal: 2),
              child: Row(
                children: [
                  Icon(
                    _expanded ? PhosphorIconsLight.caretDown : PhosphorIconsLight.caretRight,
                    size: 13,
                    color: colors.inkQuiet,
                  ),
                  const SizedBox(width: 4),
                  Text(
                    '子工具（已启用 $enabledChildCount / ${childTools.length}）',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ],
              ),
            ),
          ),
          if (_expanded) ...[
            const SizedBox(height: 4),
            Container(
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: colors.hairline),
              ),
              child: Column(
                children: [
                  for (var i = 0; i < childTools.length; i++) ...[
                    if (i > 0) Divider(height: 1, color: colors.hairline),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                      child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  childTools[i].name.replaceFirst('mcp.${server.id}.', ''),
                                  style: PsyberTheme.monoStyle.copyWith(
                                    fontSize: 12,
                                    color: colors.inkDeep,
                                  ),
                                  overflow: TextOverflow.ellipsis,
                                ),
                                if (childTools[i].description.isNotEmpty) ...[
                                  const SizedBox(height: 2),
                                  Text(
                                    childTools[i].description,
                                    style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ],
                              ],
                            ),
                          ),
                          const SizedBox(width: 8),
                          Transform.scale(
                            scale: 0.72,
                            alignment: Alignment.centerRight,
                            child: CupertinoSwitch(
                              key: Key('tool_switch_${childTools[i].name}'),
                              value: childTools[i].enabled,
                              activeTrackColor: colors.accent,
                              inactiveTrackColor: colors.hairline,
                              thumbColor: childTools[i].enabled
                                  ? colors.onAccent
                                  : colors.letterSurface,
                              onChanged: widget.busy ? null : (v) => widget.onToggleChildTool(childTools[i], v),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ],
      ],
    );
  }
}

/// 全量内置工具清单卡片：按分类默认折叠以缩短页面，核心元工具锁定常驻不可关闭，扩展工具可按需开关。
class _AllToolsCatalogCard extends StatefulWidget {
  const _AllToolsCatalogCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_AllToolsCatalogCard> createState() => _AllToolsCatalogCardState();
}

class _AllToolsCatalogCardState extends State<_AllToolsCatalogCard> {
  final Set<String> _expandedGroups = <String>{};
  bool _busy = false;

  Future<void> _toggleTool(ToolCatalogItemView tool, bool nextEnabled) async {
    if (tool.locked || _busy) return;
    setState(() => _busy = true);
    try {
      final disabled = Set<String>.from(widget.snap?.disabledTools ?? const <String>[]);
      if (nextEnabled) {
        disabled.remove(tool.name);
      } else {
        disabled.add(tool.name);
      }
      await widget.controller.patchSettings({'disabledTools': disabled.toList()});
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    // 外部 MCP 工具已收归独立的「MCP 扩展」栏各自服务器卡片下，避免此处重复冗长
    final tools = (widget.snap?.tools ?? const <ToolCatalogItemView>[])
        .where((t) => !t.name.startsWith('mcp.'))
        .toList(growable: false);
    if (tools.isEmpty) {
      return _SurfaceBox(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Text('正在加载工具清单…', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
        ),
      );
    }

    final enabledCount = tools.where((t) => t.enabled).length;
    final grouped = <String, List<ToolCatalogItemView>>{};
    for (final t in tools) {
      grouped.putIfAbsent(t.category, () => <ToolCatalogItemView>[]).add(t);
    }
    final allExpanded = grouped.keys.every(_expandedGroups.contains);

    return Column(
      key: const Key('all_tools_catalog'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 8),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '已启用 $enabledCount / 共 ${tools.length} 项 · 核心常驻工具不可关闭',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
              ),
              TextButton(
                key: const Key('tools_expand_all_toggle'),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: () {
                  setState(() {
                    if (allExpanded) {
                      _expandedGroups.clear();
                    } else {
                      _expandedGroups.addAll(grouped.keys);
                    }
                  });
                },
                child: Text(
                  allExpanded ? '全部收起' : '全部展开',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
              ),
            ],
          ),
        ),
        _SurfaceBox(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var gIdx = 0; gIdx < grouped.length; gIdx++) ...[
                if (gIdx > 0) Divider(height: 1, color: colors.hairline),
                Builder(
                  builder: (context) {
                    final category = grouped.keys.elementAt(gIdx);
                    final items = grouped[category]!;
                    final catEnabled = items.where((t) => t.enabled).length;
                    final isExpanded = _expandedGroups.contains(category);
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        InkWell(
                          key: Key('tool_group_$category'),
                          onTap: () {
                            setState(() {
                              if (isExpanded) {
                                _expandedGroups.remove(category);
                              } else {
                                _expandedGroups.add(category);
                              }
                            });
                          },
                          child: Container(
                            color: isExpanded ? colors.mineralCanvas : Colors.transparent,
                            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                            child: Row(
                              children: [
                                Icon(
                                  isExpanded
                                      ? PhosphorIconsLight.caretDown
                                      : PhosphorIconsLight.caretRight,
                                  size: 14,
                                  color: colors.inkQuiet,
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    category,
                                    style: TextStyle(
                                      fontSize: 12.5,
                                      fontWeight: FontWeight.w500,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                ),
                                Text(
                                  '$catEnabled / ${items.length}',
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                ),
                              ],
                            ),
                          ),
                        ),
                        if (isExpanded)
                          for (var i = 0; i < items.length; i++) ...[
                            Divider(height: 1, color: colors.hairline),
                            Builder(
                              builder: (context) {
                                final tool = items[i];
                                return Padding(
                                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
                                  child: Row(
                                    crossAxisAlignment: CrossAxisAlignment.center,
                                    children: [
                                      Expanded(
                                        child: Column(
                                          crossAxisAlignment: CrossAxisAlignment.start,
                                          children: [
                                            Row(
                                              children: [
                                                Flexible(
                                                  child: Text(
                                                    tool.name,
                                                    style: PsyberTheme.monoStyle.copyWith(
                                                      fontSize: 12.5,
                                                      fontWeight: FontWeight.w500,
                                                      color: colors.inkDeep,
                                                    ),
                                                    overflow: TextOverflow.ellipsis,
                                                  ),
                                                ),
                                                if (tool.security == 'confirm' ||
                                                    (tool.security == 'guarded' &&
                                                        (tool.name == 'bash' ||
                                                            tool.name.startsWith('fs_')))) ...[
                                                  const SizedBox(width: 6),
                                                  Container(
                                                    padding: const EdgeInsets.symmetric(
                                                      horizontal: 5,
                                                      vertical: 1,
                                                    ),
                                                    decoration: BoxDecoration(
                                                      color: colors.mineralCanvas,
                                                      borderRadius: BorderRadius.circular(5),
                                                      border: Border.all(color: colors.hairline),
                                                    ),
                                                    child: Text(
                                                      tool.security == 'confirm' ? '需审批' : '按需审批',
                                                      style: TextStyle(
                                                        fontSize: 10,
                                                        color: colors.inkQuiet,
                                                      ),
                                                    ),
                                                  ),
                                                ],
                                              ],
                                            ),
                                            if (tool.description.isNotEmpty) ...[
                                              const SizedBox(height: 2),
                                              Text(
                                                tool.description,
                                                style: TextStyle(
                                                  fontSize: 11.5,
                                                  color: colors.inkQuiet,
                                                ),
                                                maxLines: 2,
                                                overflow: TextOverflow.ellipsis,
                                              ),
                                            ],
                                          ],
                                        ),
                                      ),
                                      const SizedBox(width: 10),
                                      if (tool.locked)
                                        Container(
                                          key: Key('tool_locked_${tool.name}'),
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 4,
                                          ),
                                          decoration: BoxDecoration(
                                            color: colors.mineralCanvas,
                                            borderRadius: BorderRadius.circular(7),
                                            border: Border.all(color: colors.hairline),
                                          ),
                                          child: Row(
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              Icon(
                                                PhosphorIconsLight.lockSimple,
                                                size: 12,
                                                color: colors.inkQuiet,
                                              ),
                                              const SizedBox(width: 4),
                                              Text(
                                                '核心常驻',
                                                style: TextStyle(
                                                  fontSize: 11,
                                                  color: colors.inkQuiet,
                                                ),
                                              ),
                                            ],
                                          ),
                                        )
                                      else
                                        Transform.scale(
                                          scale: 0.76,
                                          alignment: Alignment.centerRight,
                                          child: CupertinoSwitch(
                                            key: Key('tool_switch_${tool.name}'),
                                            value: tool.enabled,
                                            activeTrackColor: colors.accent,
                                            inactiveTrackColor: colors.hairline,
                                            thumbColor: tool.enabled
                                                ? colors.onAccent
                                                : colors.letterSurface,
                                            onChanged: _busy ? null : (v) => unawaited(_toggleTool(tool, v)),
                                          ),
                                        ),
                                    ],
                                  ),
                                );
                              },
                            ),
                          ],
                      ],
                    );
                  },
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 8),
      ],
    );
  }
}

/// 关于与数据页：版本号、配置文件与记忆目录路径（一键复制）、模型元数据目录同步状态。
class _AboutDataSection extends StatefulWidget {
  const _AboutDataSection({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_AboutDataSection> createState() => _AboutDataSectionState();
}

class _AboutDataSectionState extends State<_AboutDataSection> {
  String? _copiedHint;
  bool _syncing = false;
  String? _syncMsg;

  Future<void> _copyPath(String label, String? path) async {
    if (path == null || path.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: path));
    if (!mounted) return;
    setState(() => _copiedHint = '已复制$label路径');
  }

  Future<void> _syncNow() async {
    if (_syncing) return;
    setState(() {
      _syncing = true;
      _syncMsg = null;
    });
    try {
      final res = await widget.controller.syncModelCatalog();
      if (!mounted || res == null) return;
      setState(() {
        _syncing = false;
        _syncMsg = res.ok ? '同步成功：共 ${res.count} 个模型' : (res.error ?? '同步失败');
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _syncing = false;
        _syncMsg = '同步失败，请稍后重试';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final info = widget.snap?.systemInfo;

    Widget rowItem({
      required String label,
      required String value,
      bool mono = false,
      Widget? trailing,
    }) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        child: Row(
          children: [
            Text(label, style: TextStyle(fontSize: 13.5, color: colors.inkDeep)),
            const SizedBox(width: 14),
            Expanded(
              child: Text(
                value,
                textAlign: TextAlign.right,
                style: (mono ? PsyberTheme.monoStyle : const TextStyle()).copyWith(
                  fontSize: mono ? 12 : 13,
                  color: colors.inkQuiet,
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            if (trailing != null) ...[
              const SizedBox(width: 8),
              trailing,
            ],
          ],
        ),
      );
    }

    return ListView(
      key: const Key('about_data_section'),
      padding: const EdgeInsets.all(20),
      children: [
        _SurfaceBox(
          child: Column(
            children: [
              rowItem(label: '版本', value: info?.version ?? '0.1.0', mono: true),
              Divider(height: 1, color: colors.hairline),
              rowItem(
                label: '配置文件',
                value: info?.configPath ?? '未返回',
                mono: true,
                trailing: info?.configPath != null
                    ? IconButton(
                        icon: Icon(PhosphorIconsLight.copy, size: 15, color: colors.inkQuiet),
                        tooltip: '复制路径',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () => unawaited(_copyPath('配置文件', info!.configPath)),
                      )
                    : null,
              ),
              Divider(height: 1, color: colors.hairline),
              rowItem(
                label: '记忆与存储位置',
                value: info?.memoryDir ?? info?.dataDir ?? '未返回',
                mono: true,
                trailing: (info?.memoryDir ?? info?.dataDir) != null
                    ? IconButton(
                        icon: Icon(PhosphorIconsLight.copy, size: 15, color: colors.inkQuiet),
                        tooltip: '复制路径',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () => unawaited(_copyPath('存储位置', info?.memoryDir ?? info?.dataDir)),
                      )
                    : null,
              ),
              Divider(height: 1, color: colors.hairline),
              rowItem(
                label: '模型能力目录',
                value: '${info?.catalogModelCount ?? 0} 个模型 · ${_formatEpochTime(info?.catalogUpdatedAt)}',
                trailing: OutlinedButton(
                  onPressed: _syncing ? null : () => unawaited(_syncNow()),
                  style: OutlinedButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  child: Text(_syncing ? '同步中…' : '同步', style: const TextStyle(fontSize: 11.5)),
                ),
              ),
            ],
          ),
        ),
        if (_copiedHint != null) ...[
          const SizedBox(height: 10),
          Text(_copiedHint!, style: TextStyle(fontSize: 12, color: colors.statusSuccess)),
        ],
        if (_syncMsg != null) ...[
          const SizedBox(height: 8),
          Text(_syncMsg!, style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
        ],
        const SizedBox(height: 20),
        const _SectionLabel('媒体缓存与自动清理'),
        _MediaCleanupCard(controller: widget.controller, snap: widget.snap),
        const SizedBox(height: 20),
        const _SectionLabel('云端加密备份与导入导出'),
        CloudBackupCard(controller: widget.controller, snap: widget.snap),
      ],
    );
  }
}

/// 引用感知的媒体缓存清理设置：保护记忆、收藏、书桌、抽屉与架子引用，仅清理超期未引用磁盘文件。
class _MediaCleanupCard extends StatefulWidget {
  const _MediaCleanupCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_MediaCleanupCard> createState() => _MediaCleanupCardState();
}

class _MediaCleanupCardState extends State<_MediaCleanupCard> {
  static const List<int> _chatDaysPresets = <int>[7, 14, 30, 90, 0];
  static const List<int> _transientHoursPresets = <int>[12, 24, 48, 72, 0];

  final TextEditingController _customDaysCtrl = TextEditingController();

  bool _enabled = true;
  int _chatMediaTtlDays = 30;
  int _transientTtlHours = 24;
  bool _saving = false;
  String? _feedback;
  String? _error;

  @override
  void initState() {
    super.initState();
    _syncFromSnap(widget.snap);
  }

  @override
  void didUpdateWidget(covariant _MediaCleanupCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_saving && oldWidget.snap?.mediaCleanup != widget.snap?.mediaCleanup) {
      _syncFromSnap(widget.snap);
    }
  }

  @override
  void dispose() {
    _customDaysCtrl.dispose();
    super.dispose();
  }

  void _syncFromSnap(SettingsSnapshot? snap) {
    final cfg = snap?.mediaCleanup ?? const MediaCleanupSettings();
    _enabled = cfg.enabled;
    _chatMediaTtlDays = cfg.chatMediaTtlDays;
    _transientTtlHours = cfg.transientTtlHours;
    _customDaysCtrl.text = '$_chatMediaTtlDays';
  }

  Future<void> _savePatch(Map<String, dynamic> patch) async {
    if (_saving) return;
    final prevEnabled = _enabled;
    final prevChatDays = _chatMediaTtlDays;
    final prevTransientHours = _transientTtlHours;
    setState(() {
      if (patch.containsKey('enabled')) {
        _enabled = patch['enabled'] as bool;
      }
      if (patch.containsKey('chatMediaTtlDays')) {
        _chatMediaTtlDays = patch['chatMediaTtlDays'] as int;
        _customDaysCtrl.text = '$_chatMediaTtlDays';
      }
      if (patch.containsKey('transientTtlHours')) {
        _transientTtlHours = patch['transientTtlHours'] as int;
      }
      _saving = true;
      _feedback = null;
      _error = null;
    });
    try {
      final updated = await widget.controller.patchSettings(<String, dynamic>{
        'mediaCleanup': patch,
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        if (updated != null) {
          _syncFromSnap(updated);
        }
        _feedback = '已保存';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _enabled = prevEnabled;
        _chatMediaTtlDays = prevChatDays;
        _transientTtlHours = prevTransientHours;
        _customDaysCtrl.text = '$prevChatDays';
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _enabled = prevEnabled;
        _chatMediaTtlDays = prevChatDays;
        _transientTtlHours = prevTransientHours;
        _customDaysCtrl.text = '$prevChatDays';
        _error = '保存失败，请稍后重试';
      });
    }
  }

  Future<void> _applyCustomChatDays() async {
    final parsed = int.tryParse(_customDaysCtrl.text.trim());
    if (parsed == null || parsed < 0 || parsed > 3650) {
      setState(() {
        _feedback = null;
        _error = '请输入 0–3650 之间的整数天数（0 表示永不清理）';
      });
      return;
    }
    if (parsed == _chatMediaTtlDays) {
      setState(() {
        _error = null;
        _feedback = '当前已是该设置';
      });
      return;
    }
    await _savePatch(<String, dynamic>{'chatMediaTtlDays': parsed});
  }

  Widget _buildOptionChip({
    required BuildContext context,
    required Key key,
    required String label,
    required bool selected,
    required VoidCallback? onTap,
  }) {
    final colors = context.colors;
    return InkWell(
      key: key,
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? colors.accent : colors.mineralCanvas,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(
            color: selected ? colors.accent : colors.hairline,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? colors.onAccent : colors.inkDeep,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return _SurfaceBox(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _QuietSwitchTile(
            key: const Key('media_cleanup_enabled_switch'),
            title: '自动清理过期未引用媒体',
            subtitle: '每日睡后自动扫描；仅清理超期且未被引用的磁盘文件，文字摘要与记忆始终保留',
            value: _enabled,
            onChanged: (next) {
              if (_saving) return;
              unawaited(_savePatch(<String, dynamic>{'enabled': next}));
            },
          ),
          if (_enabled) ...[
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          '聊天与创作媒体保留',
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      Text(
                        _chatMediaTtlDays == 0 ? '永不清理' : '$_chatMediaTtlDays 天',
                        key: const Key('media_cleanup_chat_days_value'),
                        style: PsyberTheme.monoStyle.copyWith(
                          fontSize: 12,
                          color: colors.accent,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '包含聊天图片、语音、视频与生图原件；被记忆、书桌、抽屉、收藏或架子引用的文件永久保留。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: _chatDaysPresets.map((days) {
                      final label = days == 0 ? '永不清理' : '$days 天';
                      return _buildOptionChip(
                        context: context,
                        key: Key('media_cleanup_chat_days_$days'),
                        label: label,
                        selected: _chatMediaTtlDays == days,
                        onTap: _saving
                            ? null
                            : () => unawaited(
                                  _savePatch(<String, dynamic>{'chatMediaTtlDays': days}),
                                ),
                      );
                    }).toList(growable: false),
                  ),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      Text(
                        '自定义天数',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                      const SizedBox(width: 8),
                      SizedBox(
                        width: 78,
                        child: TextField(
                          key: const Key('media_cleanup_chat_days_input'),
                          controller: _customDaysCtrl,
                          enabled: !_saving,
                          keyboardType: TextInputType.number,
                          inputFormatters: <TextInputFormatter>[
                            FilteringTextInputFormatter.digitsOnly,
                          ],
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 12,
                            color: colors.inkDeep,
                          ),
                          decoration: InputDecoration(
                            isDense: true,
                            hintText: '0–3650',
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 7,
                            ),
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(8),
                              borderSide: BorderSide(color: colors.hairline),
                            ),
                            enabledBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(8),
                              borderSide: BorderSide(color: colors.hairline),
                            ),
                          ),
                          onSubmitted: (_) => unawaited(_applyCustomChatDays()),
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        '天（0 为永不清理）',
                        style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                      ),
                      const Spacer(),
                      OutlinedButton(
                        key: const Key('media_cleanup_chat_days_apply'),
                        onPressed: _saving ? null : () => unawaited(_applyCustomChatDays()),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: const Text('应用', style: TextStyle(fontSize: 11.5)),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          '伴看帧与瞬态音频保留',
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      Text(
                        _transientTtlHours == 0 ? '永不清理' : '$_transientTtlHours 小时',
                        key: const Key('media_cleanup_transient_hours_value'),
                        style: PsyberTheme.monoStyle.copyWith(
                          fontSize: 12,
                          color: colors.accent,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '放映伴看画面帧与系统伴音切片等临时媒体；到期后自动释放空间。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: _transientHoursPresets.map((hours) {
                      final label = hours == 0 ? '永不清理' : '$hours 小时';
                      return _buildOptionChip(
                        context: context,
                        key: Key('media_cleanup_transient_hours_$hours'),
                        label: label,
                        selected: _transientTtlHours == hours,
                        onTap: _saving
                            ? null
                            : () => unawaited(
                                  _savePatch(<String, dynamic>{'transientTtlHours': hours}),
                                ),
                      );
                    }).toList(growable: false),
                  ),
                ],
              ),
            ),
          ],
          if (_feedback != null || _error != null) ...[
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
              child: Text(
                _error ?? _feedback!,
                key: const Key('media_cleanup_status_text'),
                style: TextStyle(
                  fontSize: 12,
                  color: _error != null ? colors.dangerInk : colors.statusSuccess,
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// 伴生余光感知设置与透明感知账本：用户划定采集上限与擦除权，系统绝不内置管家提醒规则。
class _PerceptionSection extends StatefulWidget {
  const _PerceptionSection({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_PerceptionSection> createState() => _PerceptionSectionState();
}

class _PerceptionSectionState extends State<_PerceptionSection> {
  final _cityCtrl = TextEditingController();
  bool _hydrated = false;
  bool _enabled = false;
  bool _deskEnabled = false;
  bool _deskLocalFallback = true;
  int _deskPollIntervalSec = 60;
  int _deskIdleThresholdMin = 5;
  int _deskStreakGraceMin = 10;
  bool _placeEnabled = false;
  bool _phoneEnabled = false;
  bool _weatherEnabled = false;
  int _weatherPollIntervalMin = 45;
  int _weatherTempSwingThresholdC = 6;
  bool _musicEnabled = false;
  bool _musicIncludeTrackInfo = true;
  bool _routineEnabled = false;
  bool _ambientEnabled = false;
  String _ambientRegion = 'CN';
  bool _ambientAutoSyncTimezone = false;
  bool _presenceEnabled = false;
  bool _housePresenceEnabled = false;
  bool _calendarBusyEnabled = false;
  bool _habitEnabled = false;
  int _habitWorkdayWindowDays = 21;
  int _habitOffdayWindowDays = 56;
  bool _logEnabled = true;
  Map<String, String> _deskAppCategories = <String, String>{};

  bool _saving = false;
  bool _savingAppCategory = false;
  String? _feedback;
  String? _error;

  static const List<(String, String)> _kDeskCategoryOptions = <(String, String)>[
    ('coding', '开发'),
    ('writing', '写作文档'),
    ('browser', '浏览'),
    ('chat', '聊天'),
    ('meeting', '会议'),
    ('media', '影音'),
    ('other', '保持其他'),
  ];

  static String _deskCategoryLabel(String category) {
    for (final opt in _kDeskCategoryOptions) {
      if (opt.$1 == category) return opt.$2;
    }
    return category;
  }

  PerceptionLedgerView? _ledger;
  bool _loadingLedger = false;
  int _ledgerRequestSeq = 0;
  String? _ledgerError;
  bool _clearing = false;
  bool _recomputingHabit = false;
  bool _shortcutHelpExpanded = false;
  String? _copiedHint;

  IosGeofenceState? _geofenceState;
  bool _geofenceBusy = false;
  String? _geofenceFeedback;
  String? _geofenceError;

  @override
  void initState() {
    super.initState();
    _syncFromSnap(widget.snap);
    unawaited(_loadLedger());
    if (widget.controller.perceptionReporter.supportsIosGeofence) {
      unawaited(_loadGeofenceState());
    }
  }

  Future<void> _loadGeofenceState() async {
    final st = await widget.controller.perceptionReporter.loadIosGeofenceState();
    if (!mounted || st == null) return;
    setState(() => _geofenceState = st);
  }

  Future<void> _markPlace(String value, String label) async {
    if (_geofenceBusy) return;
    setState(() {
      _geofenceBusy = true;
      _geofenceFeedback = null;
      _geofenceError = null;
    });
    final res = await widget.controller.perceptionReporter.markCurrentPlaceAsGeofence(
      value: value,
      label: label,
    );
    if (!mounted) return;
    setState(() {
      _geofenceBusy = false;
      if (res.state != null) _geofenceState = res.state;
      if (res.ok) {
        _geofenceFeedback = '已将当前位置在本地标记为「$label」（经纬度绝不上传）';
      } else {
        _geofenceError = res.error ?? '标记失败，请稍后重试';
      }
    });
    if (res.ok) {
      unawaited(_loadLedger());
    }
  }

  Future<void> _promptCustomGeofence() async {
    final labelCtrl = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('自定义语义地点'),
        content: TextField(
          key: const Key('perception_custom_geofence_field'),
          controller: labelCtrl,
          autofocus: true,
          decoration: const InputDecoration(
            labelText: '地点名称（如 健身房 / 父母家 / 书店）',
            isDense: true,
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            key: const Key('perception_custom_geofence_confirm'),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('标记此处'),
          ),
        ],
      ),
    );
    final label = labelCtrl.text.trim();
    labelCtrl.dispose();
    if (ok == true && label.isNotEmpty && mounted) {
      await _markPlace(label, label);
    }
  }

  Future<void> _removeGeofence(String id) async {
    if (_geofenceBusy) return;
    setState(() {
      _geofenceBusy = true;
      _geofenceFeedback = null;
      _geofenceError = null;
    });
    final next = await widget.controller.perceptionReporter.removeIosGeofence(id);
    if (!mounted) return;
    setState(() {
      _geofenceBusy = false;
      if (next != null) _geofenceState = next;
      _geofenceFeedback = '已移除该本地地理围栏';
    });
  }

  @override
  void didUpdateWidget(covariant _PerceptionSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.snap?.perception != widget.snap?.perception) {
      _syncFromSnap(widget.snap);
    }
  }

  void _syncFromSnap(SettingsSnapshot? snap) {
    final p = snap?.perception;
    if (p == null) return;
    if (!_hydrated) {
      _cityCtrl.text = p.weatherCity;
      _hydrated = true;
    }
    _enabled = p.enabled;
    _deskEnabled = p.deskEnabled;
    _deskLocalFallback = p.deskLocalFallback;
    _deskPollIntervalSec = p.deskPollIntervalSec;
    _deskIdleThresholdMin = p.deskIdleThresholdMin;
    _deskStreakGraceMin = p.deskStreakGraceMin;
    _deskAppCategories = Map<String, String>.from(p.deskAppCategories);
    _placeEnabled = p.placeEnabled;
    _phoneEnabled = p.phoneEnabled;
    _weatherEnabled = p.weatherEnabled;
    _weatherPollIntervalMin = p.weatherPollIntervalMin;
    _weatherTempSwingThresholdC = p.weatherTempSwingThresholdC;
    _musicEnabled = p.musicEnabled;
    _musicIncludeTrackInfo = p.musicIncludeTrackInfo;
    _routineEnabled = p.routineEnabled;
    _ambientEnabled = p.ambientEnabled;
    _ambientRegion = p.ambientRegion;
    _ambientAutoSyncTimezone = p.ambientAutoSyncTimezone;
    _presenceEnabled = p.presenceEnabled;
    _housePresenceEnabled = p.housePresenceEnabled;
    _calendarBusyEnabled = p.calendarBusyEnabled;
    _habitEnabled = p.habitEnabled;
    _habitWorkdayWindowDays = p.habitWorkdayWindowDays;
    _habitOffdayWindowDays = p.habitOffdayWindowDays;
    _logEnabled = p.logEnabled;
  }

  @override
  void dispose() {
    _cityCtrl.dispose();
    super.dispose();
  }

  Future<void> _savePerception() async {
    setState(() {
      _saving = true;
      _feedback = null;
      _error = null;
    });
    try {
      await widget.controller.patchSettings({
        'perception': {
          'enabled': _enabled,
          'desk': {
            'enabled': _deskEnabled,
            'localFallback': _deskLocalFallback,
            'pollIntervalSec': _deskPollIntervalSec,
            'idleThresholdMin': _deskIdleThresholdMin,
            'streakGraceMin': _deskStreakGraceMin,
          },
          'place': {'enabled': _placeEnabled},
          'phone': {'enabled': _phoneEnabled},
          'weather': {
            'enabled': _weatherEnabled,
            'city': _cityCtrl.text.trim(),
            'pollIntervalMin': _weatherPollIntervalMin,
            'tempSwingThresholdC': _weatherTempSwingThresholdC,
          },
          'music': {
            'enabled': _musicEnabled,
            'includeTrackInfo': _musicIncludeTrackInfo,
          },
          'routine': {'enabled': _routineEnabled},
          'ambient': {
            'enabled': _ambientEnabled,
            'region': _ambientRegion,
            'autoSyncTimezone': _ambientAutoSyncTimezone,
          },
          'presence': {'enabled': _presenceEnabled},
          'housePresence': {'enabled': _housePresenceEnabled},
          'calendarBusy': {'enabled': _calendarBusyEnabled},
          'habit': {
            'enabled': _habitEnabled,
            'workdayWindowDays': _habitWorkdayWindowDays,
            'offdayWindowDays': _habitOffdayWindowDays,
          },
          'logEnabled': _logEnabled,
        },
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedback = '感知采集上限已保存并即时生效';
      });
      unawaited(_loadLedger());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = '保存感知配置失败，请检查网络连接';
      });
    }
  }

  List<UnclassifiedDeskAppView> _mergedUnclassifiedDeskApps(
    List<UnclassifiedDeskAppView> localItems,
  ) {
    final configuredLower = _deskAppCategories.keys
        .map((k) => k.trim().toLowerCase())
        .toSet();
    final merged = <String, UnclassifiedDeskAppView>{};
    void ingest(UnclassifiedDeskAppView item) {
      final key = item.appName.trim().toLowerCase();
      if (key.isEmpty || configuredLower.contains(key)) return;
      final prev = merged[key];
      if (prev == null) {
        merged[key] = item;
      } else {
        merged[key] = UnclassifiedDeskAppView(
          appName: prev.appName,
          count: item.count > prev.count ? item.count : prev.count,
          lastSeenAt: item.lastSeenAt > prev.lastSeenAt ? item.lastSeenAt : prev.lastSeenAt,
        );
      }
    }
    for (final item in _ledger?.unclassifiedDeskApps ?? const <UnclassifiedDeskAppView>[]) {
      ingest(item);
    }
    for (final item in localItems) {
      ingest(item);
    }
    final list = merged.values.toList()
      ..sort((a, b) => b.lastSeenAt.compareTo(a.lastSeenAt));
    return list.length > 20 ? list.sublist(0, 20) : list;
  }

  Future<void> _assignDeskAppCategory(String appName, String category) async {
    if (_savingAppCategory) return;
    final trimmed = appName.trim();
    if (trimmed.isEmpty) return;
    final next = Map<String, String>.from(_deskAppCategories)
      ..removeWhere((k, _) => k.trim().toLowerCase() == trimmed.toLowerCase());
    next[trimmed] = category;
    setState(() {
      _savingAppCategory = true;
      _feedback = null;
      _error = null;
    });
    try {
      await widget.controller.updateDeskAppCategories(next);
      if (!mounted) return;
      setState(() {
        _deskAppCategories = next;
        _savingAppCategory = false;
        _feedback = '已将「$trimmed」归类为「${_deskCategoryLabel(category)}」';
      });
      unawaited(_loadLedger());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = '保存应用分类失败，请检查网络连接';
      });
    }
  }

  Future<void> _removeDeskAppCategory(String appName) async {
    if (_savingAppCategory) return;
    final next = Map<String, String>.from(_deskAppCategories)..remove(appName);
    setState(() {
      _savingAppCategory = true;
      _feedback = null;
      _error = null;
    });
    try {
      await widget.controller.updateDeskAppCategories(next);
      if (!mounted) return;
      setState(() {
        _deskAppCategories = next;
        _savingAppCategory = false;
        _feedback = '已移除「$appName」的自定义分类';
      });
      unawaited(_loadLedger());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = '移除应用分类失败，请检查网络连接';
      });
    }
  }

  Future<void> _loadLedger() async {
    if (_loadingLedger) return;
    final reqSeq = ++_ledgerRequestSeq;
    setState(() {
      _loadingLedger = true;
      _ledgerError = null;
    });
    try {
      final res = await widget.controller.loadPerceptionLedger(limit: 30);
      if (!mounted || reqSeq != _ledgerRequestSeq) return;
      setState(() {
        _ledger = res;
        _loadingLedger = false;
      });
    } on ApiException catch (e) {
      if (!mounted || reqSeq != _ledgerRequestSeq) return;
      setState(() {
        _loadingLedger = false;
        _ledgerError = e.isEndpointUnavailable ? '当前服务端版本暂未开启透明感知账本' : e.message;
      });
    } catch (_) {
      if (!mounted || reqSeq != _ledgerRequestSeq) return;
      setState(() {
        _loadingLedger = false;
        _ledgerError = '暂时无法读取感知账本';
      });
    }
  }

  Future<void> _clearScope(String scope, String label) async {
    if (_clearing || _recomputingHabit) return;
    if (scope == 'all') {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('清空全部感知账本'),
          content: const Text('将彻底删除全部感知历史记录、当前余光快照及本地调试日志（perception.jsonl），此操作不可恢复。'),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(false),
              child: const Text('取消'),
            ),
            FilledButton(
              key: const Key('perception_clear_all_confirm'),
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('确认清空'),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;
    }
    setState(() {
      _clearing = true;
      _feedback = null;
      _error = null;
    });
    try {
      final deleted = await widget.controller.clearPerceptionLedger(scope);
      if (!mounted) return;
      // 作废此前在途的账本 GET，防止旧快照覆盖刚清空的状态
      _ledgerRequestSeq += 1;
      setState(() {
        _loadingLedger = false;
        _clearing = false;
        _feedback = '已清空$label（移除 ${deleted ?? 0} 条记录）';
      });
      await _loadLedger();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _clearing = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _clearing = false;
        _error = '擦除账本失败，请稍后重试';
      });
    }
  }

  Future<void> _recomputeHabit() async {
    if (_recomputingHabit || _clearing) return;
    setState(() {
      _recomputingHabit = true;
      _feedback = null;
      _error = null;
    });
    try {
      final nextProfile = await widget.controller.recomputeHabitProfile();
      if (!mounted) return;
      // 作废此前在途的账本 GET 并直接应用返回值，避免旧响应覆写或被 _loadingLedger 吞掉
      _ledgerRequestSeq += 1;
      setState(() {
        _loadingLedger = false;
        _recomputingHabit = false;
        if (_ledger != null && nextProfile != null) {
          _ledger = _ledger!.copyWith(habitProfile: nextProfile);
        }
        _feedback = '已重新纳入历史时间戳并计算作息与互动节律基线（保留当日触发冷却）';
      });
      if (_ledger == null || nextProfile == null) {
        await _loadLedger();
      }
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _recomputingHabit = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _recomputingHabit = false;
        _error = '重算失败，请稍后重试';
      });
    }
  }

  String _domainLabel(String domain) => switch (domain) {
        'desk' => '桌面',
        'place' => '位置',
        'phone' => '手机',
        'weather' => '天气',
        'music' => '音乐',
        'routine' => '节律',
        'ambient' => '环境',
        'presence' => '在场',
        'calendar_busy' => '忙闲',
        'habit' => '习惯',
        _ => domain,
      };

  String _habitConfidenceLabel(String confidence) => switch (confidence) {
        'high' => '高置信',
        'medium' => '中置信',
        'low' => '波动较大',
        _ => '样本不足',
      };

  int _stepHabitWindowDays(int current, int delta, int min, int max) {
    if (delta > 0) {
      final next = ((current ~/ 7) + 1) * 7;
      return next.clamp(min, max);
    }
    final next = ((current - 1) ~/ 7) * 7;
    return next.clamp(min, max);
  }

  Widget _buildHabitBucketRow(BuildContext context, String title, HabitBucketStatsView stats) {
    final colors = context.colors;
    final startText = stats.activeStart?.text ?? '—';
    final endText = stats.activeEnd?.text ?? '—';
    final peaksText = stats.peakChatWindows.isEmpty
        ? '暂无显著高频段'
        : stats.peakChatWindows.map((w) => w.label).join('、');
    const tabular = [FontFeature.tabularFigures()];
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 2,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                title,
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: colors.inkDeep),
              ),
              Text(
                '近 ${stats.windowDays} 天有效样本 ${stats.sampleDays} 天 · ${_habitConfidenceLabel(stats.confidence)}',
                style: TextStyle(fontSize: 11, color: colors.inkQuiet, fontFeatures: tabular),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            stats.confidence == 'insufficient'
                ? '需至少 ${stats.minSampleDays} 天有效活跃样本后再建立基线。'
                : '常规开始：$startText · 常规收尾：$endText · 高频互动：$peaksText',
            style: TextStyle(fontSize: 11.5, color: colors.inkDeep, fontFeatures: tabular),
          ),
        ],
      ),
    );
  }

  List<(String, String)> _buildSnapshotLines(PerceptionLedgerView ledger) {
    final lines = <(String, String)>[];
    final snap = ledger.snapshot;
    final desk = snap['desk'];
    if (desk is Map) {
      final inCall = desk['inCall'] == true;
      final state = desk['state'] as String? ?? '';
      final streakMin = (desk['activeStreakMin'] as num?)?.toInt() ?? 0;
      final domCat = desk['dominantCategory'] as String? ?? '';
      final idleSec = (desk['idleSec'] as num?)?.toInt() ?? 0;
      final text = inCall
          ? '正在通话/会议中'
          : switch (state) {
              'locked' => '已锁屏',
              'idle' => '空闲约 ${(idleSec / 60).floor().clamp(1, 999)} 分钟',
              _ => streakMin >= 5 ? '连续活跃约 $streakMin 分钟（$domCat）' : '活跃中（$domCat）',
            };
      lines.add(('桌面', text));
    }
    final place = snap['place'];
    if (place is Map) {
      final label = place['label'] as String? ?? place['value'] as String? ?? '';
      if (label.isNotEmpty) lines.add(('位置', label));
    }
    final phone = snap['phone'];
    if (phone is Map) {
      final focus = phone['focus'] as String? ?? 'off';
      final label = phone['label'] as String? ?? focus;
      lines.add(('手机', focus == 'off' ? '未开启专注' : label));
    }
    final music = snap['music'];
    if (music is Map) {
      final state = music['state'] as String? ?? 'stopped';
      final title = music['title'] as String?;
      final artist = music['artist'] as String?;
      if (state == 'playing') {
        final track = (title != null && title.isNotEmpty)
            ? (artist != null && artist.isNotEmpty ? '《$title》- $artist' : '《$title》')
            : '正在听音乐';
        lines.add(('音乐', track));
      }
    }
    final routine = snap['routine'];
    if (routine is Map) {
      final sleep = routine['sleepSummary'];
      if (sleep is Map && (sleep['label'] as String? ?? '').isNotEmpty) {
        lines.add(('节律', sleep['label'] as String));
      } else if (routine['wokeUpAt'] is num) {
        lines.add(('节律', '已记录起床信号'));
      }
    }
    final cal = snap['calendarBusy'];
    if (cal is Map) {
      if (cal['inBusy'] == true) {
        lines.add(('忙闲', '忙碌中'));
      } else if (cal['windows'] is List && (cal['windows'] as List).isNotEmpty) {
        lines.add(('忙闲', '已同步 ${(cal['windows'] as List).length} 段脱敏忙闲'));
      }
    }
    final ambient = snap['ambient'];
    if (ambient is Map) {
      final clientTz = ambient['clientTimezone'] as String? ?? '';
      if (clientTz.isNotEmpty) lines.add(('时区', clientTz));
    }
    final presence = snap['presence'];
    if (presence is Map) {
      final platform = presence['platform'] as String? ?? '';
      final state = presence['state'] as String? ?? '';
      if (platform.isNotEmpty) {
        lines.add(('当前端', '$platform · ${state == 'active' ? '活跃' : '后台'}'));
      }
    }
    final weather = snap['weather'];
    if (weather is Map) {
      final loc = weather['locationLabel'] as String? ?? '当地';
      final cond = weather['conditionLabel'] as String? ?? '';
      final temp = weather['temperatureC'];
      final aqi = weather['usAqi'];
      final aqiSuffix = (aqi is num && aqi >= 150) ? ' · AQI ${aqi.toInt()}' : '';
      lines.add(('天气', '$loc $cond ${temp ?? ''}°C$aqiSuffix'.trim()));
    }
    return lines;
  }

  Widget _buildStepperRow({
    required String label,
    required String valueText,
    required VoidCallback? onDec,
    required VoidCallback? onInc,
  }) {
    final colors = context.colors;
    return Row(
      children: [
        Expanded(
          child: Text(label, style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
        ),
        IconButton(
          icon: Icon(Icons.remove_circle_outline_rounded, size: 17, color: colors.inkQuiet),
          constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
          padding: EdgeInsets.zero,
          onPressed: onDec,
        ),
        SizedBox(
          width: 48,
          child: Text(
            valueText,
            textAlign: TextAlign.center,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
          ),
        ),
        IconButton(
          icon: Icon(Icons.add_circle_outline_rounded, size: 17, color: colors.inkQuiet),
          constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
          padding: EdgeInsets.zero,
          onPressed: onInc,
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final residentLabel = widget.controller.identityNotifier.value.displayResidentName;
    final ledger = _ledger;
    final baseUrl = widget.controller.profileNotifier.value?.baseUrl ?? 'http://127.0.0.1:3721';
    final cleanBase = baseUrl.endsWith('/') ? baseUrl.substring(0, baseUrl.length - 1) : baseUrl;
    final reportEndpoint = '$cleanBase/api/v1/perception/report';

    return ListView(
      key: const Key('perception_settings_section'),
      padding: const EdgeInsets.all(20),
      children: [
        const _SectionLabel('同屋在场感（仅限 Psyber 屋内 · 独立可选）'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: _QuietSwitchTile(
              key: const Key('perception_house_presence_switch'),
              contentPadding: const EdgeInsets.symmetric(vertical: 4),
              title: '开启同屋可见（书架 / 唱片机 / 书桌）',
              subtitle:
                  '可选，不监控其他应用。开启后 $residentLabel 可感知书架、唱片机与书桌动态，关闭即刻清空。',
              value: _housePresenceEnabled,
              onChanged: (v) {
                setState(() => _housePresenceEnabled = v);
                unawaited(_savePerception());
              },
            ),
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('感知采集上限（默认全部关闭）'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _QuietSwitchTile(
                  key: const Key('perception_enabled_switch'),
                  contentPadding: const EdgeInsets.symmetric(vertical: 4),
                  title: '启用伴生余光感知',
                  subtitle: '仅你显式开启的维度会被采集；系统绝不内置管家式催促规则，何时开口由 $residentLabel 自己决定',
                  value: _enabled,
                  onChanged: (v) {
                    setState(() => _enabled = v);
                    unawaited(_savePerception());
                  },
                ),
                if (_enabled) ...[
                  Divider(height: 16, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_desk_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '桌面忙闲与通话占用',
                    subtitle: '桌面客户端本地采样空闲、锁屏、通话占用与粗分类，绝不读取窗口标题、网址或按键',
                    value: _deskEnabled,
                    onChanged: (v) {
                      setState(() => _deskEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_deskEnabled) ...[
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 4, 4, 8),
                      child: Column(
                        children: [
                          ValueListenableBuilder<bool>(
                            valueListenable: widget.controller.clientDeskSendAppNameNotifier,
                            builder: (context, sendAppName, _) => _QuietSwitchTile(
                              key: const Key('perception_desk_local_redact_switch'),
                              contentPadding: const EdgeInsets.symmetric(vertical: 2),
                              title: '客户端就地脱敏（不发送具体 App 名）',
                              subtitle: '开启后仅把前台应用在本地归类为 7 种粗分类再发给服务端',
                              value: !sendAppName,
                              onChanged: (redact) {
                                widget.controller.setClientDeskSendAppName(!redact);
                              },
                            ),
                          ),
                          _QuietSwitchTile(
                            key: const Key('perception_desk_local_fallback_switch'),
                            contentPadding: const EdgeInsets.symmetric(vertical: 2),
                            title: '无客户端上报时由服务端本机兜底',
                            subtitle: '同机部署关窗不断感知；服务端部署在远程 Linux 时可关闭',
                            value: _deskLocalFallback,
                            onChanged: (v) {
                              setState(() => _deskLocalFallback = v);
                              unawaited(_savePerception());
                            },
                          ),
                          _buildStepperRow(
                            label: '空闲判定阈值',
                            valueText: '${_deskIdleThresholdMin}m',
                            onDec: _saving || _deskIdleThresholdMin <= 1
                                ? null
                                : () {
                                    setState(() => _deskIdleThresholdMin -= 1);
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _deskIdleThresholdMin >= 60
                                ? null
                                : () {
                                    setState(() => _deskIdleThresholdMin += 1);
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '连续活跃容错间隔（倒水不断链）',
                            valueText: '${_deskStreakGraceMin}m',
                            onDec: _saving || _deskStreakGraceMin <= 1
                                ? null
                                : () {
                                    setState(() => _deskStreakGraceMin -= 1);
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _deskStreakGraceMin >= 60
                                ? null
                                : () {
                                    setState(() => _deskStreakGraceMin += 1);
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '本机采样间隔',
                            valueText: '${_deskPollIntervalSec}s',
                            onDec: _saving || _deskPollIntervalSec <= 15
                                ? null
                                : () {
                                    setState(() => _deskPollIntervalSec = (_deskPollIntervalSec - 15).clamp(15, 600));
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _deskPollIntervalSec >= 600
                                ? null
                                : () {
                                    setState(() => _deskPollIntervalSec = (_deskPollIntervalSec + 15).clamp(15, 600));
                                    unawaited(_savePerception());
                                  },
                          ),
                          const SizedBox(height: 8),
                          ValueListenableBuilder<List<UnclassifiedDeskAppView>>(
                            valueListenable: widget.controller.localUnclassifiedDeskAppsNotifier,
                            builder: (context, localUnclassified, _) {
                              final unclassified = _mergedUnclassifiedDeskApps(localUnclassified);
                              final customEntries = _deskAppCategories.entries.toList()
                                ..sort((a, b) => a.key.toLowerCase().compareTo(b.key.toLowerCase()));
                              return Column(
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  if (unclassified.isNotEmpty)
                                    Container(
                                      key: const Key('perception_unclassified_apps_card'),
                                      margin: const EdgeInsets.only(bottom: 8),
                                      padding: const EdgeInsets.all(10),
                                      decoration: BoxDecoration(
                                        color: colors.mineralCanvas,
                                        borderRadius: BorderRadius.circular(10),
                                        border: Border.all(color: colors.hairline),
                                      ),
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.stretch,
                                        children: [
                                          Text(
                                            '探测到未分类的桌面应用（点选归类）',
                                            style: TextStyle(
                                              fontSize: 12.5,
                                              fontWeight: FontWeight.w600,
                                              color: colors.inkDeep,
                                            ),
                                          ),
                                          const SizedBox(height: 3),
                                          Text(
                                            '归类后即时生效；选「保持其他」可不再提醒。',
                                            style: TextStyle(
                                              fontSize: 11.5,
                                              color: colors.inkQuiet,
                                            ),
                                          ),
                                          const SizedBox(height: 8),
                                          ...unclassified.map((item) => Padding(
                                                padding: const EdgeInsets.only(bottom: 8),
                                                child: Column(
                                                  crossAxisAlignment: CrossAxisAlignment.start,
                                                  children: [
                                                    Row(
                                                      children: [
                                                        Flexible(
                                                          child: Text(
                                                            item.appName,
                                                            overflow: TextOverflow.ellipsis,
                                                            style: TextStyle(
                                                              fontSize: 12.5,
                                                              fontWeight: FontWeight.w600,
                                                              color: colors.inkDeep,
                                                            ),
                                                          ),
                                                        ),
                                                        const SizedBox(width: 6),
                                                        Text(
                                                          '命中 ${item.count} 次',
                                                          style: TextStyle(
                                                            fontSize: 11,
                                                            color: colors.inkFaint,
                                                          ),
                                                        ),
                                                      ],
                                                    ),
                                                    const SizedBox(height: 5),
                                                    Wrap(
                                                      spacing: 5,
                                                      runSpacing: 5,
                                                      children: _kDeskCategoryOptions.map((opt) {
                                                        return InkWell(
                                                          borderRadius: BorderRadius.circular(6),
                                                          onTap: _savingAppCategory
                                                              ? null
                                                              : () => unawaited(
                                                                    _assignDeskAppCategory(
                                                                      item.appName,
                                                                      opt.$1,
                                                                    ),
                                                                  ),
                                                          child: Container(
                                                            padding: const EdgeInsets.symmetric(
                                                              horizontal: 8,
                                                              vertical: 3.5,
                                                            ),
                                                            decoration: BoxDecoration(
                                                              color: colors.letterSurface,
                                                              borderRadius: BorderRadius.circular(6),
                                                              border: Border.all(color: colors.hairline),
                                                            ),
                                                            child: Text(
                                                              opt.$2,
                                                              style: TextStyle(
                                                                fontSize: 11.5,
                                                                color: opt.$1 == 'other'
                                                                    ? colors.inkQuiet
                                                                    : colors.inkDeep,
                                                              ),
                                                            ),
                                                          ),
                                                        );
                                                      }).toList(growable: false),
                                                    ),
                                                  ],
                                                ),
                                              )),
                                        ],
                                      ),
                                    )
                                  else if (customEntries.isEmpty)
                                    Padding(
                                      padding: const EdgeInsets.only(bottom: 4),
                                      child: Text(
                                        '未命中内置分类的常用桌面应用会自动出现在这里，供你一键归类。',
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          color: colors.inkFaint,
                                        ),
                                      ),
                                    ),
                                  if (customEntries.isNotEmpty)
                                    Container(
                                      key: const Key('perception_custom_app_categories_card'),
                                      padding: const EdgeInsets.all(10),
                                      decoration: BoxDecoration(
                                        color: colors.mineralCanvas,
                                        borderRadius: BorderRadius.circular(10),
                                        border: Border.all(color: colors.hairline),
                                      ),
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.stretch,
                                        children: [
                                          Text(
                                            '已自定义应用分类（${customEntries.length}）',
                                            style: TextStyle(
                                              fontSize: 12.5,
                                              fontWeight: FontWeight.w600,
                                              color: colors.inkDeep,
                                            ),
                                          ),
                                          const SizedBox(height: 6),
                                          Wrap(
                                            spacing: 6,
                                            runSpacing: 6,
                                            children: customEntries.map((entry) {
                                              return Container(
                                                padding: const EdgeInsets.fromLTRB(8, 3, 4, 3),
                                                decoration: BoxDecoration(
                                                  color: colors.letterSurface,
                                                  borderRadius: BorderRadius.circular(7),
                                                  border: Border.all(color: colors.hairline),
                                                ),
                                                child: Row(
                                                  mainAxisSize: MainAxisSize.min,
                                                  children: [
                                                    Text(
                                                      entry.key,
                                                      style: TextStyle(
                                                        fontSize: 12,
                                                        fontWeight: FontWeight.w500,
                                                        color: colors.inkDeep,
                                                      ),
                                                    ),
                                                    const SizedBox(width: 4),
                                                    PopupMenuButton<String>(
                                                      tooltip: '修改分类',
                                                      enabled: !_savingAppCategory,
                                                      onSelected: (cat) => unawaited(
                                                        _assignDeskAppCategory(entry.key, cat),
                                                      ),
                                                      itemBuilder: (_) => _kDeskCategoryOptions
                                                          .map(
                                                            (opt) => PopupMenuItem<String>(
                                                              value: opt.$1,
                                                              child: Text(opt.$2),
                                                            ),
                                                          )
                                                          .toList(growable: false),
                                                      child: Container(
                                                        padding: const EdgeInsets.symmetric(
                                                          horizontal: 5,
                                                          vertical: 1,
                                                        ),
                                                        decoration: BoxDecoration(
                                                          color: colors.mineralCanvas,
                                                          borderRadius: BorderRadius.circular(4),
                                                        ),
                                                        child: Text(
                                                          _deskCategoryLabel(entry.value),
                                                          style: TextStyle(
                                                            fontSize: 11,
                                                            color: colors.inkQuiet,
                                                          ),
                                                        ),
                                                      ),
                                                    ),
                                                    const SizedBox(width: 2),
                                                    InkWell(
                                                      borderRadius: BorderRadius.circular(10),
                                                      onTap: _savingAppCategory
                                                          ? null
                                                          : () => unawaited(
                                                                _removeDeskAppCategory(entry.key),
                                                              ),
                                                      child: Padding(
                                                        padding: const EdgeInsets.all(2),
                                                        child: Icon(
                                                          Icons.close_rounded,
                                                          size: 13,
                                                          color: colors.inkFaint,
                                                        ),
                                                      ),
                                                    ),
                                                  ],
                                                ),
                                              );
                                            }).toList(growable: false),
                                          ),
                                        ],
                                      ),
                                    ),
                                ],
                              );
                            },
                          ),
                        ],
                      ),
                    ),
                  ],
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_place_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '语义地点（iOS 内置地理围栏 / 快捷指令）',
                    subtitle: '仅收 home / work / out 等语义标签，坐标仅留手机本地，服务端硬拦截 GPS 经纬度',
                    value: _placeEnabled,
                    onChanged: (v) {
                      setState(() => _placeEnabled = v);
                      unawaited(_savePerception());
                      if (v && widget.controller.perceptionReporter.supportsIosGeofence) {
                        unawaited(_loadGeofenceState());
                      }
                    },
                  ),
                  if (_placeEnabled && widget.controller.perceptionReporter.supportsIosGeofence) ...[
                    Container(
                      key: const Key('ios_geofence_card'),
                      margin: const EdgeInsets.fromLTRB(6, 4, 4, 8),
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Text(
                            '手机本地地理围栏（无需配置定位快捷指令）',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w500,
                              color: colors.inkDeep,
                            ),
                          ),
                          const SizedBox(height: 6),
                          Wrap(
                            spacing: 6,
                            runSpacing: 6,
                            children: [
                              OutlinedButton(
                                key: const Key('ios_geofence_mark_home'),
                                onPressed: _geofenceBusy ? null : () => unawaited(_markPlace('home', '在家')),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: const Text('把此处设为「家」', style: TextStyle(fontSize: 11.5)),
                              ),
                              OutlinedButton(
                                key: const Key('ios_geofence_mark_work'),
                                onPressed: _geofenceBusy ? null : () => unawaited(_markPlace('work', '公司')),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: const Text('把此处设为「公司」', style: TextStyle(fontSize: 11.5)),
                              ),
                              OutlinedButton(
                                key: const Key('ios_geofence_mark_custom'),
                                onPressed: _geofenceBusy ? null : () => unawaited(_promptCustomGeofence()),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: const Text('自定义地点', style: TextStyle(fontSize: 11.5)),
                              ),
                            ],
                          ),
                          if (_geofenceState != null && _geofenceState!.geofences.isNotEmpty) ...[
                            const SizedBox(height: 8),
                            Wrap(
                              spacing: 6,
                              runSpacing: 6,
                              children: [
                                for (final fence in _geofenceState!.geofences)
                                  InputChip(
                                    key: Key('ios_geofence_chip_${fence.value}'),
                                    label: Text(
                                      '${fence.label} · 半径 ${fence.radiusMeters}m',
                                      style: TextStyle(fontSize: 11.5, color: colors.inkDeep),
                                    ),
                                    onDeleted: _geofenceBusy
                                        ? null
                                        : () => unawaited(_removeGeofence(fence.id)),
                                    materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    visualDensity: VisualDensity.compact,
                                  ),
                              ],
                            ),
                          ],
                          if (_geofenceState?.authorization == 'whenInUse') ...[
                            const SizedBox(height: 6),
                            Text(
                              '当前定位权限为「使用 App 期间」。如需关闭 App 后仍自动感应到家/离家，请在 iPhone 设置中改为「始终」。',
                              style: TextStyle(fontSize: 11, color: colors.inkQuiet, height: 1.4),
                            ),
                          ],
                          if (_geofenceError != null) ...[
                            const SizedBox(height: 6),
                            Text(_geofenceError!, style: TextStyle(fontSize: 11.5, color: colors.dangerInk)),
                          ],
                          if (_geofenceFeedback != null) ...[
                            const SizedBox(height: 6),
                            Text(
                              _geofenceFeedback!,
                              style: TextStyle(fontSize: 11.5, color: colors.statusSuccess),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_phone_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '手机专注态（iOS 快捷指令动作）',
                    subtitle: '接收工作 / 驾驶 / 睡眠等专注模式开启与结束边沿',
                    value: _phoneEnabled,
                    onChanged: (v) {
                      setState(() => _phoneEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_weather_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '天气与剧变边沿',
                    subtitle: '免 Key Open-Meteo，仅在突降阵雨、雷暴或 24h 剧烈温差时触发变化事件',
                    value: _weatherEnabled,
                    onChanged: (v) {
                      setState(() => _weatherEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_weatherEnabled) ...[
                    const SizedBox(height: 6),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            key: const Key('perception_weather_city_field'),
                            controller: _cityCtrl,
                            style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                            decoration: const InputDecoration(
                              labelText: '城市名（如 Shanghai / 上海）',
                              isDense: true,
                            ),
                            onSubmitted: (_) => unawaited(_savePerception()),
                          ),
                        ),
                        const SizedBox(width: 8),
                        FilledButton(
                          key: const Key('perception_weather_save_btn'),
                          onPressed: _saving ? null : () => unawaited(_savePerception()),
                          style: FilledButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                          ),
                          child: const Text('保存', style: TextStyle(fontSize: 12.5)),
                        ),
                      ],
                    ),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 6, 4, 4),
                      child: Column(
                        children: [
                          _buildStepperRow(
                            label: '24h 剧烈温差阈值',
                            valueText: '$_weatherTempSwingThresholdC℃',
                            onDec: _saving || _weatherTempSwingThresholdC <= 3
                                ? null
                                : () {
                                    setState(() => _weatherTempSwingThresholdC -= 1);
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _weatherTempSwingThresholdC >= 15
                                ? null
                                : () {
                                    setState(() => _weatherTempSwingThresholdC += 1);
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '天气轮询间隔',
                            valueText: '${_weatherPollIntervalMin}m',
                            onDec: _saving || _weatherPollIntervalMin <= 15
                                ? null
                                : () {
                                    setState(() => _weatherPollIntervalMin = (_weatherPollIntervalMin - 15).clamp(15, 360));
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _weatherPollIntervalMin >= 360
                                ? null
                                : () {
                                    setState(() => _weatherPollIntervalMin = (_weatherPollIntervalMin + 15).clamp(15, 360));
                                    unawaited(_savePerception());
                                  },
                          ),
                        ],
                      ),
                    ),
                  ],
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_music_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '音乐两态（正在听 / 停了）',
                    subtitle: '桌面端余光读取 Apple Music / Spotify 播放状态（暂停满 2 分钟才报停，绝不刷屏）',
                    value: _musicEnabled,
                    onChanged: (v) {
                      setState(() => _musicEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_musicEnabled)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 0, 4, 6),
                      child: _QuietSwitchTile(
                        key: const Key('perception_music_track_info_switch'),
                        contentPadding: const EdgeInsets.symmetric(vertical: 2),
                        title: '附带歌名与歌手',
                        subtitle: '关闭后仅保留“正在听音乐 / 停了”，不上传具体曲目名',
                        value: _musicIncludeTrackInfo,
                        onChanged: (v) {
                          setState(() => _musicIncludeTrackInfo = v);
                          unawaited(_savePerception());
                        },
                      ),
                    ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_routine_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '生活节律边沿（起床 / 睡前 / 低电）',
                    subtitle: '接收早晨闹钟停起床、深夜插电准备休息、低电量预警与昨晚睡眠粗档位',
                    value: _routineEnabled,
                    onChanged: (v) {
                      setState(() => _routineEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_ambient_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '零隐私环境增强（时区 / 调休 / AQI 与日落）',
                    subtitle: '不采集隐私内容：识别法定节假日与调休补班、按手机实际地理位置识别所在时区（坐标不离机）、补齐天气 AQI 与日落',
                    value: _ambientEnabled,
                    onChanged: (v) {
                      setState(() => _ambientEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_ambientEnabled)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 2, 4, 6),
                      child: Column(
                        children: [
                          _QuietSwitchTile(
                            key: const Key('perception_ambient_sync_tz_switch'),
                            contentPadding: const EdgeInsets.symmetric(vertical: 2),
                            title: '跨时区自动同步睡眠窗',
                            subtitle: '出差旅行到达新时区时按手机定位自动更新服务端时区（不读系统手动时区设置），防止半夜误醒',
                            value: _ambientAutoSyncTimezone,
                            onChanged: (v) {
                              setState(() => _ambientAutoSyncTimezone = v);
                              unawaited(_savePerception());
                            },
                          ),
                          _QuietSwitchTile(
                            key: const Key('perception_ambient_cn_holiday_switch'),
                            contentPadding: const EdgeInsets.symmetric(vertical: 2),
                            title: '启用中国法定节假日与调休识别',
                            subtitle: '周六调休补班或长假期间自动标注，避免周末/工作日错位',
                            value: _ambientRegion == 'CN',
                            onChanged: (v) {
                              setState(() => _ambientRegion = v ? 'CN' : 'NONE');
                              unawaited(_savePerception());
                            },
                          ),
                        ],
                      ),
                    ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_presence_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '多端在场感',
                    subtitle: '记录当前活跃的是手机还是电脑（仅更新快照，不写入账本历史）',
                    value: _presenceEnabled,
                    onChanged: (v) {
                      setState(() => _presenceEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_calendar_busy_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '脱敏日程忙闲时段',
                    subtitle: '仅接收纯忙闲时间块，服务端硬拦截任何标题、地点或参会人等日程明细',
                    value: _calendarBusyEnabled,
                    onChanged: (v) {
                      setState(() => _calendarBusyEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_habit_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '本地作息与互动节律基线（0-token 统计）',
                    subtitle: '仅统计互动与桌面时间戳（绝不读正文），分工作日/休息日推算常规活跃与高频时段；关闭时不计算、不落盘',
                    value: _habitEnabled,
                    onChanged: (v) {
                      setState(() => _habitEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_habitEnabled)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 2, 4, 6),
                      child: Column(
                        children: [
                          _buildStepperRow(
                            label: '工作日回溯窗口',
                            valueText: '${_habitWorkdayWindowDays}天',
                            onDec: _saving || _habitWorkdayWindowDays <= 14
                                ? null
                                : () {
                                    setState(
                                      () => _habitWorkdayWindowDays = _stepHabitWindowDays(
                                        _habitWorkdayWindowDays,
                                        -7,
                                        14,
                                        45,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _habitWorkdayWindowDays >= 45
                                ? null
                                : () {
                                    setState(
                                      () => _habitWorkdayWindowDays = _stepHabitWindowDays(
                                        _habitWorkdayWindowDays,
                                        7,
                                        14,
                                        45,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '休息日回溯窗口',
                            valueText: '${_habitOffdayWindowDays}天',
                            onDec: _saving || _habitOffdayWindowDays <= 28
                                ? null
                                : () {
                                    setState(
                                      () => _habitOffdayWindowDays = _stepHabitWindowDays(
                                        _habitOffdayWindowDays,
                                        -7,
                                        28,
                                        90,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _habitOffdayWindowDays >= 90
                                ? null
                                : () {
                                    setState(
                                      () => _habitOffdayWindowDays = _stepHabitWindowDays(
                                        _habitOffdayWindowDays,
                                        7,
                                        28,
                                        90,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                          ),
                        ],
                      ),
                    ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_log_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '记录本地调试日志',
                    subtitle: '写入 <dataDir>/logs/perception.jsonl，便于排查采样边沿与触发器护栏',
                    value: _logEnabled,
                    onChanged: (v) {
                      setState(() => _logEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                ],
                if (_error != null) ...[
                  const SizedBox(height: 8),
                  Text(_error!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
                ],
                if (_feedback != null) ...[
                  const SizedBox(height: 8),
                  Text(_feedback!, style: TextStyle(fontSize: 12, color: colors.statusSuccess)),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('透明感知账本与擦除权'),
        _SurfaceBox(
          child: Padding(
            key: const Key('perception_ledger_card'),
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        ledger == null
                            ? '此刻 $residentLabel 看得到什么'
                            : '此刻 $residentLabel 看得到什么 · 已设条件触发器 ${ledger.triggerCount} 条',
                        style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: colors.inkDeep),
                      ),
                    ),
                    IconButton(
                      key: const Key('perception_ledger_refresh_btn'),
                      tooltip: '刷新账本',
                      icon: Icon(PhosphorIconsLight.arrowClockwise, size: 16, color: colors.inkQuiet),
                      constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                      padding: EdgeInsets.zero,
                      onPressed: _loadingLedger ? null : () => unawaited(_loadLedger()),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                if (_loadingLedger && ledger == null)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 16),
                    child: Center(child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))),
                  )
                else if (_ledgerError != null)
                  Text(_ledgerError!, style: TextStyle(fontSize: 12, color: colors.inkQuiet))
                else if (ledger != null) ...[
                  Builder(
                    builder: (context) {
                      final lines = _buildSnapshotLines(ledger);
                      if (lines.isEmpty) {
                        return Text(
                          '当前没有任何余光快照（关闭或尚未收到新状态）。',
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        );
                      }
                      return Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: [
                          for (final item in lines)
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(8),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Text(
                                '${item.$1}：${item.$2}',
                                style: TextStyle(fontSize: 12, color: colors.inkDeep),
                              ),
                            ),
                        ],
                      );
                    },
                  ),
                  const SizedBox(height: 12),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: [
                      OutlinedButton(
                        key: const Key('perception_clear_desk'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('desk', '桌面记录')),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text('清桌面 (${ledger.countOf('desk')})', style: const TextStyle(fontSize: 11.5)),
                      ),
                      OutlinedButton(
                        key: const Key('perception_clear_mobile'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('mobile', '位置/手机/节律记录')),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text(
                          '清移动 (${ledger.countOf('place') + ledger.countOf('phone') + ledger.countOf('routine')})',
                          style: const TextStyle(fontSize: 11.5),
                        ),
                      ),
                      if (ledger.countOf('music') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_music'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('music', '音乐记录')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清音乐 (${ledger.countOf('music')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      if (ledger.countOf('calendar_busy') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_calendar'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('calendar_busy', '日程忙闲记录')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清忙闲 (${ledger.countOf('calendar_busy')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      if (ledger.countOf('ambient') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_ambient'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('ambient', '环境记录')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清环境 (${ledger.countOf('ambient')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      OutlinedButton(
                        key: const Key('perception_clear_weather'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('weather', '天气记录')),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text('清天气 (${ledger.countOf('weather')})', style: const TextStyle(fontSize: 11.5)),
                      ),
                      if (ledger.habitProfile != null || ledger.countOf('habit') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_habit'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('habit', '作息与互动节律基线')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清习惯 (${ledger.countOf('habit')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      OutlinedButton(
                        key: const Key('perception_clear_all'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('all', '全部账本与日志')),
                        style: OutlinedButton.styleFrom(
                          foregroundColor: colors.dangerInk,
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text('全部清空 (${ledger.totalCount})', style: const TextStyle(fontSize: 11.5)),
                      ),
                    ],
                  ),
                  if (ledger.habitProfile != null) ...[
                    const SizedBox(height: 12),
                    Container(
                      key: const Key('perception_habit_profile_card'),
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Wrap(
                            alignment: WrapAlignment.spaceBetween,
                            crossAxisAlignment: WrapCrossAlignment.center,
                            spacing: 8,
                            runSpacing: 4,
                            children: [
                              Text(
                                '作息与互动节律（统计推算）',
                                style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: colors.inkDeep),
                              ),
                              Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Tooltip(
                                    message: '清除此前删除水位，重新纳入历史纯时间戳计算（保留当日触发冷却）',
                                    child: TextButton(
                                      key: const Key('perception_habit_card_recompute_btn'),
                                      onPressed: _clearing || _recomputingHabit
                                          ? null
                                          : () => unawaited(_recomputeHabit()),
                                      style: TextButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                      child: Text(
                                        _recomputingHabit ? '重算中…' : '重算',
                                        style: const TextStyle(fontSize: 11.5),
                                      ),
                                    ),
                                  ),
                                  TextButton(
                                    key: const Key('perception_habit_card_clear_btn'),
                                    onPressed: _clearing || _recomputingHabit
                                        ? null
                                        : () => unawaited(_clearScope('habit', '作息与互动节律基线')),
                                    style: TextButton.styleFrom(
                                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                                      minimumSize: Size.zero,
                                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    ),
                                    child: const Text('一键清除', style: TextStyle(fontSize: 11.5)),
                                  ),
                                ],
                              ),
                            ],
                          ),
                          const SizedBox(height: 3),
                          Text(
                            '依据：${ledger.habitProfile!.dataBasis == 'desk_and_chat' ? '桌面活跃 + 对话时间戳' : '仅对话时间戳'}（纯本地 0-token 统计，绝不读取正文）',
                            style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                          ),
                          const SizedBox(height: 8),
                          _buildHabitBucketRow(context, '工作日', ledger.habitProfile!.workday),
                          const SizedBox(height: 6),
                          _buildHabitBucketRow(context, '休息日', ledger.habitProfile!.offday),
                        ],
                      ),
                    ),
                  ],
                  if (ledger.recentEvents.isNotEmpty) ...[
                    const SizedBox(height: 12),
                    Divider(height: 1, color: colors.hairline),
                    const SizedBox(height: 8),
                    for (final ev in ledger.recentEvents.take(15))
                      Padding(
                        padding: const EdgeInsets.only(bottom: 6),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(5),
                              ),
                              child: Text(
                                _domainLabel(ev.domain),
                                style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                ev.summary,
                                style: TextStyle(fontSize: 12, color: colors.inkDeep),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Text(
                              _formatEpochTime(ev.createdAt),
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 10.5, color: colors.inkFaint),
                            ),
                          ],
                        ),
                      ),
                  ],
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 14),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                InkWell(
                  onTap: () => setState(() => _shortcutHelpExpanded = !_shortcutHelpExpanded),
                  child: Row(
                    children: [
                      Icon(
                        _shortcutHelpExpanded ? PhosphorIconsLight.caretDown : PhosphorIconsLight.caretRight,
                        size: 14,
                        color: colors.inkQuiet,
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          'iPhone 快捷指令接入（原生动作 10 秒配完 / HTTP 备用）',
                          style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500, color: colors.inkDeep),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_shortcutHelpExpanded) ...[
                  const SizedBox(height: 8),
                  Text(
                    '推荐（iOS 16+）：打开快捷指令 → 自动化 → 选「专注模式开/关」「闹钟停止」或「充电器连接」→ 搜 Psyber 选择「向 Psyber 汇报状态」→ 下拉选状态即可，自动复用已配对连接，无需手填 URL 或 Token。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkDeep, height: 1.45),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          'HTTP 备用：POST $reportEndpoint',
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 11.5, color: colors.inkQuiet),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      IconButton(
                        icon: Icon(PhosphorIconsLight.copy, size: 15, color: colors.inkQuiet),
                        tooltip: '复制端点地址',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () async {
                          await Clipboard.setData(ClipboardData(text: reportEndpoint));
                          if (mounted) setState(() => _copiedHint = '已复制上报端点 URL');
                        },
                      ),
                    ],
                  ),
                  Text(
                    '手动 HTTP 时加头 Authorization: Bearer <设备Token>，JSON 如 {"sensor":"phone","value":"work"} 或 {"sensor":"routine","value":"woke_up"}。完整图文步骤见 docs/howto/perception-shortcuts.md。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet, height: 1.45),
                  ),
                  if (_copiedHint != null) ...[
                    const SizedBox(height: 4),
                    Text(_copiedHint!, style: TextStyle(fontSize: 11.5, color: colors.statusSuccess)),
                  ],
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// 用户自定义提示词卡片：编辑个人沟通偏好，并展示最近最多 5 个真实发送过的历史版本。
class _UserPromptCard extends StatefulWidget {
  const _UserPromptCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_UserPromptCard> createState() => _UserPromptCardState();
}

class _UserPromptCardState extends State<_UserPromptCard> {
  final _ctrl = TextEditingController();
  String _lastSyncedText = '';
  bool _hydrated = false;
  bool _saving = false;
  bool _historyExpanded = false;
  String? _feedback;
  String? _error;

  @override
  void initState() {
    super.initState();
    _syncFromSnap(widget.snap);
  }

  @override
  void didUpdateWidget(covariant _UserPromptCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.snap?.userPrompt != widget.snap?.userPrompt) {
      _syncFromSnap(widget.snap);
    }
  }

  void _syncFromSnap(SettingsSnapshot? snap) {
    if (snap == null) return;
    final serverText = snap.userPrompt;
    if (!_hydrated || _ctrl.text == _lastSyncedText) {
      _ctrl.text = serverText;
      _lastSyncedText = serverText;
      _hydrated = true;
    }
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  String _formatDay(int? ms) {
    if (ms == null || ms <= 0) return '-';
    final dt = DateTime.fromMillisecondsSinceEpoch(ms).toLocal();
    String p2(int n) => n.toString().padLeft(2, '0');
    return '${dt.year}-${p2(dt.month)}-${p2(dt.day)}';
  }

  Future<void> _savePrompt(String nextValue, {required bool cleared}) async {
    if (_saving) return;
    final trimmed = nextValue.trim();
    if (cleared && (widget.snap?.userPrompt ?? '').trim().isEmpty) {
      _ctrl.clear();
      setState(() {
        _feedback = null;
        _error = null;
      });
      return;
    }
    setState(() {
      _saving = true;
      _feedback = null;
      _error = null;
    });
    try {
      final updated = await widget.controller.patchSettings({'userPrompt': trimmed});
      if (!mounted) return;
      final synced = updated?.userPrompt ?? trimmed;
      _lastSyncedText = synced;
      _ctrl.text = cleared ? '' : synced;
      setState(() {
        _saving = false;
        _feedback = cleared
            ? '已清空，下一轮对话起不再生效'
            : '已保存，下一轮对话起生效并计入版本记录';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = '保存失败，请检查网络连接';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final snap = widget.snap;
    final history = snap?.userPromptHistory ?? const <UserPromptHistoryItem>[];
    final latest = history.isNotEmpty ? history.first : null;
    final savedText = (snap?.userPrompt ?? '').trim();
    final draftText = _ctrl.text.trim();
    final hasUnsavedChanges = draftText != savedText;
    final pendingNextTurn = latest == null
        ? savedText.isNotEmpty
        : savedText != latest.content.trim();

    final statusParts = <String>[];
    if (latest != null) {
      statusParts.add('最近生效 v${latest.version} · ${_formatDay(latest.lastSentAt)}');
    }
    if (hasUnsavedChanges) {
      statusParts.add('有未保存修改');
    } else if (pendingNextTurn) {
      statusParts.add('已保存，下轮发送后记为新版本');
    } else if (latest == null) {
      statusParts.add('保存后下一轮生效，留空则不注入；不覆盖安全底线');
    }

    return _SurfaceBox(
      child: Padding(
        key: const Key('user_prompt_card'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              statusParts.join(' · '),
              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
            ),
            const SizedBox(height: 8),
            TextField(
              key: const Key('user_prompt_field'),
              controller: _ctrl,
              minLines: 4,
              maxLines: 7,
              maxLength: 8000,
              onChanged: (_) => setState(() {
                _feedback = null;
                _error = null;
              }),
              style: TextStyle(fontSize: 13, color: colors.inkDeep, height: 1.45),
              decoration: const InputDecoration(
                hintText: '写下你希望的相处方式或偏好（如语气、称呼、回复节奏等）…',
                alignLabelWithHint: true,
              ),
            ),
            const SizedBox(height: 6),
            Row(
              children: [
                OutlinedButton(
                  key: const Key('user_prompt_clear_button'),
                  onPressed: _saving || (draftText.isEmpty && savedText.isEmpty)
                      ? null
                      : () => unawaited(_savePrompt('', cleared: true)),
                  child: const Text('清空', style: TextStyle(fontSize: 12)),
                ),
                const Spacer(),
                FilledButton(
                  key: const Key('user_prompt_save_button'),
                  onPressed: _saving || !hasUnsavedChanges
                      ? null
                      : () => unawaited(_savePrompt(_ctrl.text, cleared: false)),
                  child: Text(
                    _saving ? '保存中…' : '保存并生效',
                    style: const TextStyle(fontSize: 12),
                  ),
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(_error!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
            ],
            if (_feedback != null) ...[
              const SizedBox(height: 8),
              Text(_feedback!, style: TextStyle(fontSize: 12, color: colors.statusSuccess)),
            ],
            if (history.isNotEmpty) ...[
              const SizedBox(height: 12),
              Divider(height: 1, color: colors.hairline),
              const SizedBox(height: 8),
              InkWell(
                key: const Key('user_prompt_history_toggle'),
                borderRadius: BorderRadius.circular(6),
                onTap: () => setState(() => _historyExpanded = !_historyExpanded),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 3),
                  child: Row(
                    children: [
                      Icon(
                        _historyExpanded
                            ? PhosphorIconsLight.caretDown
                            : PhosphorIconsLight.caretRight,
                        size: 13,
                        color: colors.inkQuiet,
                      ),
                      const SizedBox(width: 5),
                      Text(
                        '最近生效过的版本（${history.length} / 5）',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w500,
                          color: colors.inkDeep,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              if (_historyExpanded) ...[
                const SizedBox(height: 8),
                for (var i = 0; i < history.length; i++) ...[
                  if (i > 0) const SizedBox(height: 8),
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: colors.mineralCanvas,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Text(
                              'v${history[i].version}',
                              style: PsyberTheme.monoStyle.copyWith(
                                fontSize: 11.5,
                                fontWeight: FontWeight.w600,
                                color: colors.inkDeep,
                              ),
                            ),
                            const SizedBox(width: 8),
                            Text(
                              _formatDay(history[i].firstSentAt) ==
                                      _formatDay(history[i].lastSentAt)
                                  ? _formatDay(history[i].firstSentAt)
                                  : '${_formatDay(history[i].firstSentAt)} ~ ${_formatDay(history[i].lastSentAt)}',
                              style: PsyberTheme.monoStyle.copyWith(
                                fontSize: 11,
                                color: colors.inkQuiet,
                              ),
                            ),
                            const Spacer(),
                            Text(
                              '${history[i].sentTurns} 轮',
                              style: TextStyle(fontSize: 11, color: colors.inkFaint),
                            ),
                          ],
                        ),
                        const SizedBox(height: 5),
                        Text(
                          history[i].content.trim().isEmpty
                              ? '（已清空自定义提示词）'
                              : history[i].content.trim(),
                          maxLines: 4,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.4,
                            color: history[i].content.trim().isEmpty
                                ? colors.inkFaint
                                : colors.inkQuiet,
                            fontStyle: history[i].content.trim().isEmpty
                                ? FontStyle.italic
                                : FontStyle.normal,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ],
            ],
          ],
        ),
      ),
    );
  }
}

/// 已配对设备端展示的「配对新设备」二维码弹窗（5 分钟一次性配对码 + 候选局域网地址）。
class _PairNewDeviceQrDialog extends StatefulWidget {
  const _PairNewDeviceQrDialog({required this.controller});

  final AppController controller;

  @override
  State<_PairNewDeviceQrDialog> createState() => _PairNewDeviceQrDialogState();
}

class _PairNewDeviceQrDialogState extends State<_PairNewDeviceQrDialog> {
  IssuedPairCodeView? _issued;
  bool _loading = true;
  String? _error;
  String? _copiedHint;
  Timer? _countdownTimer;

  @override
  void initState() {
    super.initState();
    unawaited(_issue());
  }

  @override
  void dispose() {
    _countdownTimer?.cancel();
    super.dispose();
  }

  Future<void> _issue() async {
    _countdownTimer?.cancel();
    setState(() {
      _loading = true;
      _error = null;
      _copiedHint = null;
    });
    try {
      final res = await widget.controller.issueNewDevicePairCode();
      if (!mounted) return;
      if (res == null) {
        setState(() {
          _loading = false;
          _error = '当前未连接到服务端';
        });
        return;
      }
      setState(() {
        _issued = res;
        _loading = false;
      });
      _countdownTimer = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = '生成配对二维码失败，请确认服务端在线';
      });
    }
  }

  String _formatRemaining(int expiresAtMs) {
    final diffSec =
        ((expiresAtMs - DateTime.now().millisecondsSinceEpoch) / 1000).ceil();
    if (diffSec <= 0) return '已过期，请重新生成';
    final min = diffSec ~/ 60;
    final sec = diffSec % 60;
    return '剩余 ${min.toString().padLeft(2, '0')}:${sec.toString().padLeft(2, '0')}';
  }

  Future<void> _copy(String label, String value) async {
    await Clipboard.setData(ClipboardData(text: value));
    if (!mounted) return;
    setState(() => _copiedHint = '已复制$label');
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final issued = _issued;

    return Dialog(
      key: const Key('pair_new_device_qr_dialog'),
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 380),
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Text(
                    '扫码配对新设备',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 16.5,
                      fontWeight: FontWeight.w500,
                      color: colors.inkDeep,
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    icon: const Icon(PhosphorIconsLight.x, size: 17),
                    constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                    padding: EdgeInsets.zero,
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Text(
                '用手机端 Psyber 扫描二维码即可自动填入地址并完成一次性绑定，二维码不含长期密钥。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
              ),
              const SizedBox(height: 14),
              if (_loading)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 48),
                  child: Center(
                    child: SizedBox(
                      width: 22,
                      height: 22,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  ),
                )
              else if (_error != null)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 20),
                  child: Text(
                    _error!,
                    style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                  ),
                )
              else if (issued != null) ...[
                Center(
                  child: QrCodeView(
                    key: const Key('pair_qr_code_view'),
                    data: issued.qrPayload,
                    size: 196,
                  ),
                ),
                const SizedBox(height: 12),
                Center(
                  child: Text(
                    issued.code,
                    key: const Key('pair_qr_code_text'),
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 20,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 2.2,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
                const SizedBox(height: 4),
                Center(
                  child: Text(
                    _formatRemaining(issued.expiresAt),
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ),
                if (issued.urls.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text(
                    '候选地址：${issued.urls.join(' · ')}',
                    textAlign: TextAlign.center,
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 11,
                      color: colors.inkQuiet,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
                if (_copiedHint != null) ...[
                  const SizedBox(height: 6),
                  Center(
                    child: Text(
                      _copiedHint!,
                      style: TextStyle(fontSize: 11.5, color: colors.statusSuccess),
                    ),
                  ),
                ],
                const SizedBox(height: 14),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        onPressed: () => unawaited(_copy('配对码', issued.code)),
                        child: const Text('复制配对码', style: TextStyle(fontSize: 12)),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: OutlinedButton(
                        onPressed: () => unawaited(_copy('二维码内容', issued.qrPayload)),
                        child: const Text('复制二维码内容', style: TextStyle(fontSize: 12)),
                      ),
                    ),
                  ],
                ),
              ],
              const SizedBox(height: 10),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton.icon(
                    onPressed: _loading ? null : () => unawaited(_issue()),
                    icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 15),
                    label: const Text('重新生成', style: TextStyle(fontSize: 12.5)),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String _modalityShortLabel(String mod) => switch (mod) {
      'image' => '图',
      'audio' => '音',
      'video' => '视',
      'text' => '文',
      _ => mod,
    };

String _probeVerdictShortLabel(ProbeCapabilityResult cap) {
  if (cap.source == 'code_limit') return '协议受限';
  if (cap.status == 'supported') return '实测支持';
  return switch (cap.verdict) {
    'silently_dropped' => '疑似丢块',
    'protocol_rejected' => '协议拒绝',
    'transient_error' => '临时错误',
    'inconclusive' => '建议重测',
    _ => '不支持',
  };
}

String _capabilityStateTooltip(String modality, ModalityCapabilityView state) {
  final name = _modalityLabel(modality);
  final formats = state.verifiedFormats.isNotEmpty
      ? '（已验格式：${state.verifiedFormats.join('/')}）'
      : '';
  if (state.isCodeLimited) {
    return '$name · 协议受限：${state.reason ?? '当前协议路线暂不支持'}';
  }
  if (state.isProbed) {
    if (state.isSupported) {
      return '$name · 实测通过$formats';
    }
    return '$name · 实测不支持：${state.reason ?? '探测未通过'}';
  }
  if (state.isOverridden) {
    return '$name · 已手动覆写（${state.isSupported ? '启用' : '关闭'}）';
  }
  if (state.isSupported) {
    return '$name · 目录/规则推断支持（点开模型可实测验证）';
  }
  if (state.status == 'unknown') {
    return '$name · 能力未知（点开模型可实测验证）';
  }
  return '$name · 目录标注不支持';
}

class _CapabilityMiniBadge extends StatelessWidget {
  const _CapabilityMiniBadge({
    required this.modality,
    required this.state,
  });

  final String modality;
  final ModalityCapabilityView state;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final short = _modalityShortLabel(modality);
    final isVerifiedOk = state.isProbed && state.isSupported;
    final isVerifiedFail = state.isProbed && state.isUnsupported;
    final label = isVerifiedOk
        ? '$short✓'
        : isVerifiedFail
            ? '$short✕'
            : short;
    final fg = isVerifiedOk
        ? colors.statusSuccess
        : isVerifiedFail
            ? colors.dangerInk
            : colors.inkQuiet;
    final bg = isVerifiedOk
        ? colors.statusSuccess.withValues(alpha: 0.12)
        : isVerifiedFail
            ? colors.dangerInk.withValues(alpha: 0.10)
            : colors.hairline.withValues(alpha: 0.45);
    return Tooltip(
      message: _capabilityStateTooltip(modality, state),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: BorderRadius.circular(4),
        ),
        child: Text(
          label,
          style: TextStyle(fontSize: 9.5, fontWeight: FontWeight.w500, color: fg),
        ),
      ),
    );
  }
}

class _CapabilityDetailPill extends StatelessWidget {
  const _CapabilityDetailPill({
    required this.modality,
    required this.state,
  });

  final String modality;
  final ModalityCapabilityView state;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final short = _modalityShortLabel(modality);
    final String statusText;
    final Color fg;
    final Color border;
    if (state.isCodeLimited) {
      statusText = '协议不支持';
      fg = colors.inkFaint;
      border = colors.hairline;
    } else if (state.isProbed && state.isSupported) {
      final fmts = state.verifiedFormats.isNotEmpty ? ' · ${state.verifiedFormats.join('/')}' : '';
      statusText = '实测通过$fmts';
      fg = colors.statusSuccess;
      border = colors.statusSuccess.withValues(alpha: 0.45);
    } else if (state.isProbed && state.isUnsupported) {
      statusText = switch (state.verdict) {
        'silently_dropped' => '疑似丢块',
        'transient_error' => '临时错误',
        'inconclusive' => '建议重测',
        _ => '实测不支持',
      };
      fg = colors.dangerInk;
      border = colors.dangerInk.withValues(alpha: 0.45);
    } else if (state.isOverridden) {
      statusText = state.isSupported ? '手动开启' : '手动关闭';
      fg = colors.inkDeep;
      border = colors.accentBorder;
    } else if (state.isSupported) {
      statusText = '推测支持';
      fg = colors.inkQuiet;
      border = colors.hairline;
    } else if (state.status == 'unknown') {
      statusText = '未探测';
      fg = colors.inkQuiet;
      border = colors.hairline;
    } else {
      statusText = '目录不支持';
      fg = colors.inkQuiet;
      border = colors.hairline;
    }
    return Tooltip(
      message: state.isCodeLimited
          ? _capabilityStateTooltip(modality, state)
          : '${_capabilityStateTooltip(modality, state)}\n点击单独重测该模态',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
        decoration: BoxDecoration(
          color: colors.mineralCanvas,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(color: border),
        ),
        child: Text(
          '$short · $statusText',
          style: TextStyle(fontSize: 11, color: fg, fontWeight: FontWeight.w500),
        ),
      ),
    );
  }
}

/// Mem-mcp（对外记忆 MCP 服务 / 出差互斥模式）开关与基础配置卡片。
class _MemoryMcpCard extends StatefulWidget {
  const _MemoryMcpCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_MemoryMcpCard> createState() => _MemoryMcpCardState();
}

class _MemoryMcpCardState extends State<_MemoryMcpCard> {
  bool _busy = false;
  bool _advancedExpanded = false;
  String? _error;
  String? _feedback;

  Future<void> _patchMemoryMcp(Map<String, dynamic> patch) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
      _feedback = null;
    });
    try {
      await widget.controller.patchSettings({'memoryMcp': patch});
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = '更新 Mem-mcp 设置失败，请检查网络连接');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _copyEndpoint(String endpoint) async {
    await Clipboard.setData(ClipboardData(text: endpoint));
    if (!mounted) return;
    setState(() {
      _error = null;
      _feedback = '已复制 MCP 端点地址';
    });
  }

  Widget _buildModeChip({
    required Key key,
    required String label,
    required bool selected,
    required VoidCallback? onTap,
  }) {
    final colors = context.colors;
    return Expanded(
      child: InkWell(
        key: key,
        onTap: onTap,
        borderRadius: BorderRadius.circular(8),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: selected ? colors.accentSoft : colors.mineralCanvas,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(
              color: selected ? colors.accentBorder : colors.hairline,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
              color: selected ? colors.inkDeep : colors.inkQuiet,
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final cfg = widget.snap?.memoryMcp ?? const MemoryMcpSettings();
    final rawBase = widget.controller.profileNotifier.value?.baseUrl.trim() ?? '';
    final cleanBase = rawBase.endsWith('/')
        ? rawBase.substring(0, rawBase.length - 1)
        : rawBase;
    final endpoint = cleanBase.isNotEmpty ? '$cleanBase/mcp' : '/mcp';

    return _SurfaceBox(
      child: Column(
        key: const Key('memory_mcp_settings_card'),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _QuietSwitchTile(
            key: const Key('memory_mcp_enabled_switch'),
            title: '开启 Mem-mcp（出差互斥模式）',
            subtitle: '向外部 MCP 客户端开放记忆接口（/mcp）；开启期间暂停本机主动唤醒与聊天写入，关闭后自动重建索引恢复对话',
            value: cfg.enabled,
            onChanged: (v) {
              if (_busy) return;
              unawaited(_patchMemoryMcp({'enabled': v}));
            },
          ),
          Divider(height: 1, color: colors.hairline),
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Text(
                      '访问权限',
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w500,
                        color: colors.inkDeep,
                      ),
                    ),
                    const Spacer(),
                    Text(
                      cfg.enabled ? '服务运行中' : '未启用',
                      style: TextStyle(
                        fontSize: 11.5,
                        color: cfg.enabled ? colors.statusSuccess : colors.inkQuiet,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    _buildModeChip(
                      key: const Key('memory_mcp_mode_read_only'),
                      label: '只读（推荐）',
                      selected: !cfg.isReadWrite,
                      onTap: _busy || !cfg.isReadWrite
                          ? null
                          : () => unawaited(_patchMemoryMcp({'accessMode': 'read_only'})),
                    ),
                    const SizedBox(width: 8),
                    _buildModeChip(
                      key: const Key('memory_mcp_mode_read_write'),
                      label: '读写',
                      selected: cfg.isReadWrite,
                      onTap: _busy || cfg.isReadWrite
                          ? null
                          : () => unawaited(_patchMemoryMcp({'accessMode': 'read_write'})),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                  decoration: BoxDecoration(
                    color: colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: colors.hairline),
                  ),
                  child: Row(
                    children: [
                      Icon(PhosphorIconsLight.link, size: 14, color: colors.inkQuiet),
                      const SizedBox(width: 7),
                      Expanded(
                        child: Text(
                          endpoint,
                          key: const Key('memory_mcp_endpoint_text'),
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 11.5,
                            color: colors.inkDeep,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (cfg.tokens.isNotEmpty) ...[
                        const SizedBox(width: 6),
                        Text(
                          '${cfg.tokens.length} 个令牌',
                          style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                        ),
                      ],
                      const SizedBox(width: 4),
                      IconButton(
                        key: const Key('memory_mcp_copy_endpoint_button'),
                        icon: Icon(PhosphorIconsLight.copy, size: 14, color: colors.inkQuiet),
                        tooltip: '复制端点地址',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () => unawaited(_copyEndpoint(endpoint)),
                      ),
                    ],
                  ),
                ),
                if (_error != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _error!,
                    key: const Key('memory_mcp_error_text'),
                    style: TextStyle(fontSize: 12, color: colors.dangerInk),
                  ),
                ],
                if (_feedback != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _feedback!,
                    style: TextStyle(fontSize: 12, color: colors.statusSuccess),
                  ),
                ],
              ],
            ),
          ),
          Divider(height: 1, color: colors.hairline),
          InkWell(
            key: const Key('memory_mcp_advanced_toggle'),
            onTap: () => setState(() => _advancedExpanded = !_advancedExpanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      '安全与高级选项',
                      style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                    ),
                  ),
                  Icon(
                    _advancedExpanded ? Icons.expand_less : Icons.expand_more,
                    size: 18,
                    color: colors.inkQuiet,
                  ),
                ],
              ),
            ),
          ),
          if (_advancedExpanded) ...[
            Divider(height: 1, color: colors.hairline),
            _QuietSwitchTile(
              key: const Key('memory_mcp_allow_remote_switch'),
              title: '允许局域网 / 远程接入',
              subtitle: '关闭时仅允许本机回环地址（127.0.0.1）访问 /mcp',
              value: cfg.allowRemote,
              onChanged: (v) {
                if (_busy) return;
                unawaited(_patchMemoryMcp({'allowRemote': v}));
              },
            ),
            Divider(height: 1, color: colors.hairline),
            _QuietSwitchTile(
              key: const Key('memory_mcp_protect_core_switch'),
              title: '保护 core/ 核心文件',
              subtitle: '读写模式下仍禁止外部客户端直接修改核心人格与锚点文件',
              value: cfg.protectCoreFiles,
              onChanged: (v) {
                if (_busy) return;
                unawaited(_patchMemoryMcp({'protectCoreFiles': v}));
              },
            ),
            Divider(height: 1, color: colors.hairline),
            _QuietSwitchTile(
              key: const Key('memory_mcp_replay_tools_switch'),
              title: '启用历史记忆搬家工具',
              subtitle: '向外部客户端暴露历史迁移专用工具（日常使用建议关闭）',
              value: cfg.replayToolsEnabled,
              onChanged: (v) {
                if (_busy) return;
                unawaited(_patchMemoryMcp({'replayToolsEnabled': v}));
              },
            ),
          ],
        ],
      ),
    );
  }
}
