import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/diagnostics/client_diagnostics_buffer.dart';
import '../../core/diagnostics/diagnostics_exporter.dart';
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

part 'sections/settings_primitives.dart';
part 'sections/appearance_section.dart';
part 'sections/models_providers_section.dart';
part 'sections/models_allocation_section.dart';
part 'sections/usage_section.dart';
part 'sections/mcp_tools_section.dart';
part 'sections/cinema_section.dart';
part 'sections/perception_pulse_section.dart';
part 'sections/diagnostics_section.dart';
part 'sections/space_data_section.dart';

/// 设置分组：服务商池与模型槽位拆分，辅以用量、作息、余光感知、外观、工具/设备、独立 MCP 扩展、运行诊断与关于数据。
enum SettingsSection {
  modelProviders,
  modelUsage,
  usage,
  rhythmNotify,
  perception,
  appearance,
  toolsDevices,
  mcpExtensions,
  diagnostics,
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
        SettingsSection.diagnostics => '运行诊断',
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
        SettingsSection.diagnostics => PhosphorIconsLight.heartbeat,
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
      case SettingsSection.diagnostics:
        return '健康、日志与耗时';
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

  Widget _buildCinemaSection(BuildContext context, SettingsSnapshot? snap) {
    final colors = context.colors;
    final cinema = snap?.cinema ?? const CinemaSettings();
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
                          '当前：内置进程内引擎 · 节奏与暂停同步参数微调',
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
            ListTile(
              key: const Key('cinema_builtin_params_tile'),
              dense: true,
              title: Text(
                '内置采集参数',
                style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
              ),
              subtitle: Text(
                '由 Psyber 进程内直接采集画面、字幕与系统音频（仅 macOS）。',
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
                    ),
                  ),
                ),
                child: const Text('参数微调', style: TextStyle(fontSize: 12)),
              ),
            ),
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
          case SettingsSection.diagnostics:
            return _DiagnosticsSection(controller: widget.controller);
          case SettingsSection.about:
            return _AboutDataSection(controller: widget.controller, snap: snap);
        }
      },
    );
  }
}
