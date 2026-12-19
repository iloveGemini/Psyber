import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../shared/glass_surface.dart';
import '../../../shared/theme.dart';

/// 输入框 `/` 快捷指令标识（Spec 10 §4）。
enum SlashCommandId {
  wrap,
  note,
  urgent,
}

/// 附着在单条待发消息上的修饰芯片（互斥，发完自动清空）。
enum ComposerMessageModifier {
  note,
  urgent,
}

@immutable
class SlashCommandSpec {
  const SlashCommandSpec({
    required this.id,
    required this.command,
    required this.aliases,
    required this.title,
    required this.subtitle,
    required this.icon,
  });

  final SlashCommandId id;
  final String command;
  final List<String> aliases;
  final String title;
  final String subtitle;
  final IconData icon;

  bool matches(String query) {
    final q = query.trim().toLowerCase();
    if (q.isEmpty) return true;
    if (command.toLowerCase().contains(q)) return true;
    if (title.toLowerCase().contains(q)) return true;
    for (final alias in aliases) {
      if (alias.toLowerCase().contains(q)) return true;
    }
    return false;
  }
}

const List<SlashCommandSpec> kSlashCommandSpecs = <SlashCommandSpec>[
  SlashCommandSpec(
    id: SlashCommandId.wrap,
    command: '/wrap',
    aliases: <String>['/换段', '/存记忆', 'wrap', '换段', '存记忆'],
    title: '存记忆换段',
    subtitle: '把当前这段收拢进长期记忆，开启新一段',
    icon: PhosphorIconsLight.bookmarkSimple,
  ),
  SlashCommandSpec(
    id: SlashCommandId.note,
    command: '/note',
    aliases: <String>['/纸条', '/留纸条', 'note', '纸条', '留纸条'],
    title: '留一张门缝纸条',
    subtitle: '塞进门缝，不打扰也不要求立刻回复',
    icon: PhosphorIconsLight.envelopeSimpleOpen,
  ),
  SlashCommandSpec(
    id: SlashCommandId.urgent,
    command: '/urgent',
    aliases: <String>['/紧急', '/有急事', 'urgent', '紧急', '有急事'],
    title: '紧急直达',
    subtitle: '关门或对方自设勿扰时直达，仅限本条',
    icon: PhosphorIconsLight.lightning,
  ),
];

/// 若输入框以半角 `/` 或全角 `／` 开头且尚未包含空白字符，则返回 `/` 后的过滤词；否则返回 `null`。
String? extractSlashCommandQuery(String text) {
  if (text.isEmpty) return null;
  final first = text[0];
  if (first != '/' && first != '／') return null;
  if (RegExp(r'\s').hasMatch(text)) return null;
  return text.substring(1).toLowerCase();
}

/// 判定 `/urgent` 在当前门态与对方勿扰状态下是否应当显示并可用：
/// 仅在门关着（closed）或对方自设勿扰生效（非冷静期/告别态）时可用。
bool isUrgentSlashAvailable({
  required DoorState doorState,
  required bool residentDndActive,
}) {
  if (doorState == DoorState.coolingOff || doorState == DoorState.departed) {
    return false;
  }
  return doorState == DoorState.closed || residentDndActive;
}

/// 判定某条斜杠指令在当前门态与回复状态是否可用。
bool isSlashCommandEnabled(
  SlashCommandSpec spec, {
  required DoorState doorState,
  bool residentDndActive = false,
  required bool wrappingUp,
  required bool replying,
}) {
  if (spec.id == SlashCommandId.urgent &&
      !isUrgentSlashAvailable(
        doorState: doorState,
        residentDndActive: residentDndActive,
      )) {
    return false;
  }
  if (spec.id == SlashCommandId.wrap && (wrappingUp || replying)) {
    return false;
  }
  return true;
}

/// 返回当前状态下应当展示在 `/` 菜单中的指令列表。
List<SlashCommandSpec> visibleSlashCommands({
  required DoorState doorState,
  required bool residentDndActive,
}) {
  final showUrgent = isUrgentSlashAvailable(
    doorState: doorState,
    residentDndActive: residentDndActive,
  );
  return kSlashCommandSpecs
      .where((spec) => spec.id != SlashCommandId.urgent || showUrgent)
      .toList(growable: false);
}

/// 按输入词过滤候选指令（传入 `doorState` 时会自动按当前门态/勿扰隐藏不可用的 `/urgent`）。
List<SlashCommandSpec> filterSlashCommands(
  String query, {
  DoorState? doorState,
  bool residentDndActive = false,
}) {
  final base = doorState == null
      ? kSlashCommandSpecs
      : visibleSlashCommands(
          doorState: doorState,
          residentDndActive: residentDndActive,
        );
  return base.where((spec) => spec.matches(query)).toList(growable: false);
}

/// 行内修饰斜杠指令解析结果（如 `/note 晚点聊` 或 `/urgent 急事`）。
@immutable
class InlineModifierCommandMatch {
  const InlineModifierCommandMatch({
    required this.modifier,
    required this.remainingText,
  });

  final ComposerMessageModifier modifier;
  final String remainingText;
}

const Set<String> _kNoteInlineTokens = <String>{'note', '纸条', '留纸条'};
const Set<String> _kUrgentInlineTokens = <String>{'urgent', '紧急', '有急事'};

/// 解析行内斜杠修饰前缀（例如 `/note 晚点聊`、`／纸条 晚点聊`、`/urgent 急事`）。
/// 需在指令词后出现空白字符才触发，避免打断菜单过滤；`/urgent` 仅在可用状态下匹配。
InlineModifierCommandMatch? parseInlineModifierCommand(
  String text, {
  required DoorState doorState,
  required bool residentDndActive,
}) {
  if (text.isEmpty) return null;
  final first = text[0];
  if (first != '/' && first != '／') return null;
  final match = RegExp(r'^[/／](\S+)[\s\u3000]+([\s\S]*)$').firstMatch(text);
  if (match == null) return null;
  final token = match.group(1)!.toLowerCase();
  final rest = match.group(2) ?? '';
  if (_kNoteInlineTokens.contains(token)) {
    return InlineModifierCommandMatch(
      modifier: ComposerMessageModifier.note,
      remainingText: rest,
    );
  }
  if (_kUrgentInlineTokens.contains(token) &&
      isUrgentSlashAvailable(
        doorState: doorState,
        residentDndActive: residentDndActive,
      )) {
    return InlineModifierCommandMatch(
      modifier: ComposerMessageModifier.urgent,
      remainingText: rest,
    );
  }
  return null;
}

/// 浮动在输入台上方的 `/` 快捷指令玻璃浮层（Spec 10 §4）。
class SlashCommandMenu extends StatelessWidget {
  const SlashCommandMenu({
    super.key,
    required this.commands,
    required this.selectedIndex,
    required this.doorState,
    this.residentDndActive = false,
    this.activeModifier,
    this.contextUsage,
    this.wrappingUp = false,
    this.replying = false,
    required this.onSelect,
  });

  final List<SlashCommandSpec> commands;
  final int selectedIndex;
  final DoorState doorState;
  final bool residentDndActive;
  final ComposerMessageModifier? activeModifier;
  final ContextUsageInfo? contextUsage;
  final bool wrappingUp;
  final bool replying;
  final ValueChanged<SlashCommandSpec> onSelect;

  bool _isCommandEnabled(SlashCommandSpec spec) => isSlashCommandEnabled(
        spec,
        doorState: doorState,
        residentDndActive: residentDndActive,
        wrappingUp: wrappingUp,
        replying: replying,
      );

  @override
  Widget build(BuildContext context) {
    if (commands.isEmpty) return const SizedBox.shrink();
    final colors = context.colors;
    final ratio = contextUsage?.ratio ?? 0.0;
    final percent = (ratio * 100).round().clamp(0, 100);
    final highContext = ratio >= 0.8;

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: PsyberGlassSurface(
        key: const Key('slash_command_menu'),
        borderRadius: BorderRadius.circular(16),
        blurSigma: 20,
        tintOpacity: colors.isDark ? 0.84 : 0.90,
        borderColor: colors.hairline,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 6),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var i = 0; i < commands.length; i++)
                _buildRow(
                  context,
                  colors: colors,
                  spec: commands[i],
                  selected: i == selectedIndex,
                  enabled: _isCommandEnabled(commands[i]),
                  percent: percent,
                  highContext: highContext,
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildRow(
    BuildContext context, {
    required PsyberColors colors,
    required SlashCommandSpec spec,
    required bool selected,
    required bool enabled,
    required int percent,
    required bool highContext,
  }) {
    final Color iconColor = !enabled
        ? colors.inkFaint
        : switch (spec.id) {
            SlashCommandId.urgent => colors.dangerInk,
            SlashCommandId.note => colors.thresholdAmber,
            SlashCommandId.wrap => colors.accent,
          };

    final String subtitleText = (spec.id == SlashCommandId.urgent && doorState == DoorState.coolingOff)
        ? '冷静期期间不可用，请先写门缝纸条'
        : (spec.id == SlashCommandId.wrap && replying && !wrappingUp)
            ? '回复完成后再收拢这段记忆'
            : spec.subtitle;

    Widget? trailing;
    if (spec.id == SlashCommandId.wrap) {
      if (wrappingUp) {
        trailing = Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            SizedBox(
              width: 11,
              height: 11,
              child: CircularProgressIndicator(
                strokeWidth: 1.8,
                color: colors.inkQuiet,
              ),
            ),
            const SizedBox(width: 5),
            Text(
              '换段中…',
              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
            ),
          ],
        );
      } else if (replying) {
        trailing = _buildStatusPill(
          colors,
          label: '回复中',
          bg: colors.mineralCanvas,
          fg: colors.inkFaint,
        );
      } else if (contextUsage != null) {
        trailing = Container(
          key: const Key('slash_wrap_context_badge'),
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
          decoration: BoxDecoration(
            color: highContext ? colors.dangerSoft : colors.celadonWash,
            borderRadius: BorderRadius.circular(999),
            border: Border.all(
              color: highContext
                  ? colors.dangerInk.withValues(alpha: 0.35)
                  : colors.hairline,
            ),
          ),
          child: Text(
            '$percent%',
            style: PsyberTheme.monoStyle.copyWith(
              fontSize: 11,
              fontWeight: FontWeight.w600,
              fontFeatures: PsyberTheme.tabularFigures,
              color: highContext ? colors.dangerInk : colors.inkQuiet,
            ),
          ),
        );
      }
    } else if (spec.id == SlashCommandId.note &&
        activeModifier == ComposerMessageModifier.note) {
      trailing = _buildStatusPill(
        colors,
        label: '已启用',
        bg: colors.thresholdAmberSoft,
        fg: colors.thresholdAmber,
      );
    } else if (spec.id == SlashCommandId.urgent) {
      if (doorState == DoorState.coolingOff) {
        trailing = _buildStatusPill(
          colors,
          label: '冷静期',
          bg: colors.mineralCanvas,
          fg: colors.inkFaint,
        );
      } else if (activeModifier == ComposerMessageModifier.urgent) {
        trailing = _buildStatusPill(
          colors,
          label: '已启用',
          bg: colors.dangerSoft,
          fg: colors.dangerInk,
        );
      }
    }

    return Material(
      color: selected && enabled
          ? colors.celadonWash.withValues(alpha: colors.isDark ? 0.55 : 0.85)
          : Colors.transparent,
      borderRadius: BorderRadius.circular(11),
      child: InkWell(
        key: Key('slash_cmd_${spec.id.name}'),
        borderRadius: BorderRadius.circular(11),
        onTap: enabled ? () => onSelect(spec) : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          child: Row(
            children: [
              Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: !enabled
                      ? colors.mineralCanvas
                      : iconColor.withValues(alpha: 0.11),
                  borderRadius: BorderRadius.circular(8),
                ),
                alignment: Alignment.center,
                child: Icon(spec.icon, size: 15, color: iconColor),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        Text(
                          spec.command,
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: enabled ? colors.inkDeep : colors.inkFaint,
                          ),
                        ),
                        const SizedBox(width: 6),
                        Flexible(
                          child: Text(
                            spec.title,
                            style: TextStyle(
                              fontSize: 13,
                              fontWeight: FontWeight.w500,
                              color: enabled ? colors.inkDeep : colors.inkFaint,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 1.5),
                    Text(
                      subtitleText,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: enabled ? colors.inkQuiet : colors.inkFaint,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              if (trailing != null) ...[
                const SizedBox(width: 8),
                trailing,
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildStatusPill(
    PsyberColors colors, {
    required String label,
    required Color bg,
    required Color fg,
  }) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 10.5,
          fontWeight: FontWeight.w500,
          color: fg,
        ),
      ),
    );
  }
}

/// 输入框内的单条消息修饰芯片：`[纸条 ×]` / `[紧急 ×]`。
class ComposerModifierChip extends StatelessWidget {
  const ComposerModifierChip({
    super.key,
    required this.modifier,
    required this.onClear,
  });

  final ComposerMessageModifier modifier;
  final VoidCallback onClear;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isUrgent = modifier == ComposerMessageModifier.urgent;
    final bg = isUrgent ? colors.dangerSoft : colors.thresholdAmberSoft;
    final fg = isUrgent ? colors.dangerInk : colors.thresholdAmber;
    final borderColor = isUrgent
        ? colors.dangerInk.withValues(alpha: 0.35)
        : colors.thresholdAmber.withValues(alpha: 0.4);
    final label = isUrgent ? '紧急' : '纸条';
    final icon = isUrgent
        ? PhosphorIconsLight.lightning
        : PhosphorIconsLight.envelopeSimpleOpen;

    return Container(
      key: Key('composer_modifier_chip_${modifier.name}'),
      padding: const EdgeInsets.fromLTRB(8, 3.5, 5, 3.5),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: borderColor),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 13, color: fg),
          const SizedBox(width: 4),
          Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w600,
              color: fg,
            ),
          ),
          const SizedBox(width: 4),
          InkWell(
            key: const Key('clear_composer_modifier_chip'),
            borderRadius: BorderRadius.circular(999),
            onTap: onClear,
            child: Padding(
              padding: const EdgeInsets.all(1.5),
              child: Icon(PhosphorIconsLight.x, size: 12, color: fg),
            ),
          ),
        ],
      ),
    );
  }
}
