part of '../settings_panel.dart';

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
  const _SurfaceBox({super.key, required this.child});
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
