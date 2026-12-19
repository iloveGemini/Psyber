import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/media/image_picker.dart';
import '../../../core/models/models.dart';
import '../../../core/network/api_client.dart';
import '../../../core/state/app_controller.dart';
import '../../../shared/glass_surface.dart';
import '../../../shared/theme.dart';

/// 左侧栏顶部「双人状态卡」：
/// - 上方：Psyber 头像（点击弹出查看/更换头像 + 模型与思考设置浮窗）、门状态与完整心绪短句；
/// - 下方：用户头像（点击弹出查看/更换头像浮窗）、主动挂出的完整心绪短句与一键「勿扰」开关。
class DualStatusCard extends StatefulWidget {
  const DualStatusCard({
    super.key,
    required this.controller,
    this.imagePicker,
    this.onOpenModelSettings,
  });

  final AppController controller;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onOpenModelSettings;

  @override
  State<DualStatusCard> createState() => _DualStatusCardState();
}

class _DualStatusCardState extends State<DualStatusCard> {
  static const int _moodMaxLen = 60;
  static const _thinkingOptions = <(String, String)>[
    ('off', '关闭'),
    ('low', '轻度'),
    ('medium', '标准'),
    ('high', '深度'),
    ('xhigh', '极深'),
  ];

  final GlobalKey _residentAvatarKey = GlobalKey();
  final GlobalKey _userAvatarKey = GlobalKey();

  bool _editingMood = false;
  bool _saving = false;
  bool _uploadingAvatar = false;
  late final TextEditingController _moodController;

  bool get _isDesktopOrWeb {
    if (kIsWeb) return true;
    return defaultTargetPlatform == TargetPlatform.macOS ||
        defaultTargetPlatform == TargetPlatform.windows ||
        defaultTargetPlatform == TargetPlatform.linux;
  }

  @override
  void initState() {
    super.initState();
    _moodController = TextEditingController(
      text: widget.controller.userStatusNotifier.value.moodText ?? '',
    );
  }

  @override
  void dispose() {
    _moodController.dispose();
    super.dispose();
  }

  String _describeDoor(DoorStatus door, bool isReplying) {
    if (isReplying) return '正在回复';
    switch (door.state) {
      case DoorState.open:
        return '门开着';
      case DoorState.quiet:
        return '门虚掩';
      case DoorState.closed:
        return '门关着';
      case DoorState.coolingOff:
        return '冷静期';
      case DoorState.departed:
        return '已告别';
    }
  }

  String _thinkingLabel(String level) => switch (level) {
        'off' => '关闭',
        'low' => '轻度',
        'high' => '深度',
        'xhigh' => '极深',
        _ => '标准',
      };

  String _shortModelName(String? rawModel) {
    if (rawModel == null || rawModel.trim().isEmpty) return '';
    final trimmed = rawModel.trim();
    final afterSlash = trimmed.contains('/') ? trimmed.split('/').last : trimmed;
    final afterDot =
        afterSlash.contains('·') ? afterSlash.split('·').last.trim() : afterSlash;
    return afterDot;
  }

  List<ModelSlotView> _resolvedModelOptions(SettingsSnapshot? settingsSnap) {
    if (settingsSnap == null) return const <ModelSlotView>[];
    final seen = <String>{};
    final out = <ModelSlotView>[];
    void addSlot(ModelSlotView? slot) {
      if (slot == null || slot.model.trim().isEmpty) return;
      final key = '${slot.provider}::${slot.model.trim()}';
      if (seen.add(key)) out.add(slot);
    }

    addSlot(settingsSnap.chatSlot);
    for (final s in settingsSnap.chatCandidates) {
      addSlot(s);
    }
    return out;
  }

  bool _isSameSlot(ModelSlotView a, ModelSlotView? b) {
    if (b == null) return false;
    return a.provider == b.provider && a.model == b.model;
  }

  Future<void> _selectChatSlot(ModelSlotView nextSlot) async {
    try {
      await widget.controller.patchSettings({
        'llm': {
          'slots': {'chat': nextSlot.toJson()},
        },
      });
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text('切换模型失败，请稍后重试')),
        );
      }
    }
  }

  Future<void> _selectThinkingLevel(String level) async {
    try {
      await widget.controller.patchSettings({
        'llm': {
          'thinking': {
            'enabled': level != 'off',
            'level': level,
          },
        },
      });
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text('更新思考深度失败，请稍后重试')),
        );
      }
    }
  }

  Future<void> _toggleUndisturbed(bool next) async {
    if (_saving) return;
    setState(() => _saving = true);
    try {
      await widget.controller.updateUserStatus(undisturbed: next);
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text('更新勿扰状态失败，请稍后重试')),
        );
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _saveMood({bool clear = false}) async {
    if (_saving) return;
    setState(() => _saving = true);
    try {
      final text = _moodController.text.trim();
      await widget.controller.updateUserStatus(
        moodText: clear ? null : text,
        clearMood: clear || text.isEmpty,
      );
      if (mounted) {
        if (clear) _moodController.clear();
        setState(() => _editingMood = false);
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text('保存心绪失败，请稍后重试')),
        );
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _pickAndUploadAvatar(String who) async {
    if (_uploadingAvatar) return;
    final picker = widget.imagePicker ?? defaultPlatformImagePicker;
    final picked = await picker();
    if (picked == null || !mounted) return;
    setState(() => _uploadingAvatar = true);
    try {
      await widget.controller.uploadAvatar(
        who: who,
        bytes: picked.bytes,
        filename: picked.filename,
        mimeType: picked.mimeType,
      );
      if (!mounted) return;
      final residentLabel = widget.controller.identityNotifier.value.residentSubject;
      ScaffoldMessenger.maybeOf(context)
        ?..hideCurrentSnackBar()
        ..showSnackBar(
          SnackBar(
            content: Text(who == 'resident' ? '$residentLabel头像已更新' : '我的头像已更新'),
            duration: const Duration(seconds: 2),
          ),
        );
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(content: Text(e.message)),
      );
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        const SnackBar(content: Text('头像上传失败，请稍后重试')),
      );
    } finally {
      if (mounted) setState(() => _uploadingAvatar = false);
    }
  }

  void _openFullAvatarPreview({
    required String title,
    required String? resolvedUrl,
    required ConnectionProfile? profile,
    required IconData fallbackIcon,
  }) {
    unawaited(
      showDialog<void>(
        context: context,
        builder: (ctx) {
          final colors = ctx.colors;
          return Dialog(
            backgroundColor: colors.letterSurface,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(18),
              side: BorderSide(color: colors.hairline),
            ),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 360),
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        Text(
                          title,
                          style: TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        const Spacer(),
                        IconButton(
                          icon: const Icon(PhosphorIconsLight.x, size: 17),
                          padding: EdgeInsets.zero,
                          constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                          onPressed: () => Navigator.of(ctx).pop(),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    AspectRatio(
                      aspectRatio: 1,
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(14),
                        child: Container(
                          color: colors.mineralCanvas,
                          alignment: Alignment.center,
                          child: (resolvedUrl != null && profile != null)
                              ? Image.network(
                                  resolvedUrl,
                                  headers: {'Authorization': 'Bearer ${profile.token}'},
                                  fit: BoxFit.contain,
                                  errorBuilder: (_, __, ___) => Icon(
                                    fallbackIcon,
                                    size: 56,
                                    color: colors.inkQuiet,
                                  ),
                                )
                              : Icon(fallbackIcon, size: 56, color: colors.inkQuiet),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
  }

  Future<void> _openAvatarPopover({
    required String who,
    required GlobalKey anchorKey,
    required String displayName,
    required String? subtitle,
    required String? imageUrl,
    required ConnectionProfile? profile,
    required IconData fallbackIcon,
    required Color bgColor,
    required SettingsSnapshot? settingsSnap,
  }) async {
    final isResident = who == 'resident';
    final isDesktop =
        _isDesktopOrWeb || MediaQuery.sizeOf(context).width >= 720;
    final hasImage = imageUrl != null && imageUrl.isNotEmpty && profile != null;
    final resolvedUrl = hasImage ? profile.resolveMediaUrl(imageUrl) : null;

    Widget buildBody(BuildContext popupCtx) {
      final colors = popupCtx.colors;
      final modelOptions = isResident ? _resolvedModelOptions(settingsSnap) : const <ModelSlotView>[];
      final effectiveThinking = settingsSnap == null
          ? 'medium'
          : (settingsSnap.thinkingEnabled ? settingsSnap.thinkingLevel : 'off');
      final currentSlot = settingsSnap?.chatSlot;

      return Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Container(
                width: 52,
                height: 52,
                decoration: BoxDecoration(
                  color: bgColor,
                  shape: BoxShape.circle,
                  border: Border.all(color: colors.hairline),
                ),
                clipBehavior: Clip.antiAlias,
                child: resolvedUrl != null
                    ? Image.network(
                        resolvedUrl,
                        headers: {'Authorization': 'Bearer ${profile!.token}'},
                        fit: BoxFit.cover,
                        gaplessPlayback: true,
                        errorBuilder: (_, __, ___) => Icon(
                          fallbackIcon,
                          size: 24,
                          color: colors.inkDeep,
                        ),
                      )
                    : Icon(fallbackIcon, size: 24, color: colors.inkDeep),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      displayName,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    if (subtitle != null && subtitle.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        subtitle,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  key: Key('avatar_view_button_$who'),
                  onPressed: resolvedUrl == null
                      ? null
                      : () {
                          Navigator.of(popupCtx).pop();
                          _openFullAvatarPreview(
                            title: '$displayName头像',
                            resolvedUrl: resolvedUrl,
                            profile: profile,
                            fallbackIcon: fallbackIcon,
                          );
                        },
                  icon: const Icon(PhosphorIconsLight.eye, size: 14),
                  label: const Text('查看原图', style: TextStyle(fontSize: 12.5)),
                  style: OutlinedButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    side: BorderSide(color: colors.hairline),
                    foregroundColor: colors.inkDeep,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: FilledButton.tonalIcon(
                  key: Key('avatar_change_button_$who'),
                  onPressed: _uploadingAvatar
                      ? null
                      : () {
                          Navigator.of(popupCtx).pop();
                          unawaited(_pickAndUploadAvatar(who));
                        },
                  icon: const Icon(PhosphorIconsLight.image, size: 14),
                  label: const Text('更换头像', style: TextStyle(fontSize: 12.5)),
                  style: FilledButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    backgroundColor: colors.accentSoft,
                    foregroundColor: colors.inkDeep,
                  ),
                ),
              ),
            ],
          ),
          if (isResident) ...[
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 12),
              child: Divider(height: 1, color: colors.hairline),
            ),
            Row(
              children: [
                Text(
                  '模型与思考',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
                const Spacer(),
                if (widget.onOpenModelSettings != null)
                  InkWell(
                    key: const Key('quick_open_model_settings'),
                    borderRadius: BorderRadius.circular(6),
                    onTap: () {
                      Navigator.of(popupCtx).pop();
                      widget.onOpenModelSettings!();
                    },
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                      child: Text(
                        '配置模型',
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.inkQuiet,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
            if (modelOptions.isNotEmpty) ...[
              const SizedBox(height: 8),
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 180),
                child: SingleChildScrollView(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      for (final slot in modelOptions)
                        _buildModelOptionTile(
                          popupCtx,
                          slot: slot,
                          selected: _isSameSlot(slot, currentSlot),
                          onTap: () {
                            Navigator.of(popupCtx).pop();
                            unawaited(_selectChatSlot(slot));
                          },
                        ),
                    ],
                  ),
                ),
              ),
            ],
            const SizedBox(height: 10),
            Row(
              children: [
                Text(
                  '思考深度',
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w500,
                    color: colors.inkQuiet,
                  ),
                ),
                const Spacer(),
                Text(
                  _thinkingLabel(effectiveThinking),
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
              ],
            ),
            const SizedBox(height: 7),
            _buildThinkingSegmentedRow(popupCtx, effectiveThinking),
          ],
        ],
      );
    }

    if (isDesktop) {
      double top = 84;
      double left = 18;
      const popoverWidth = 296.0;
      final anchorCtx = anchorKey.currentContext;
      if (anchorCtx != null) {
        final box = anchorCtx.findRenderObject() as RenderBox?;
        final overlay = Overlay.maybeOf(context)?.context.findRenderObject() as RenderBox?;
        if (box != null && box.hasSize && overlay != null && overlay.hasSize) {
          final bottomLeft = box.localToGlobal(Offset(0, box.size.height), ancestor: overlay);
          top = (bottomLeft.dy + 8).clamp(16.0, math.max(16.0, overlay.size.height - 320.0));
          left = bottomLeft.dx.clamp(12.0, math.max(12.0, overlay.size.width - popoverWidth - 12.0));
        }
      }

      await showGeneralDialog<void>(
        context: context,
        barrierDismissible: true,
        barrierLabel: '关闭头像浮窗',
        barrierColor: Colors.transparent,
        transitionDuration: const Duration(milliseconds: 130),
        pageBuilder: (dialogCtx, _, __) {
          final colors = dialogCtx.colors;
          final maxHeight = math.max(160.0, MediaQuery.sizeOf(dialogCtx).height - top - 16.0);
          return Stack(
            children: [
              Positioned(
                left: left,
                top: top,
                width: popoverWidth,
                child: Material(
                  key: Key(isResident ? 'composer_thinking_popover' : 'user_avatar_popover'),
                  color: Colors.transparent,
                  elevation: 8,
                  shadowColor: Colors.black.withValues(alpha: colors.isDark ? 0.34 : 0.12),
                  borderRadius: BorderRadius.circular(16),
                  child: PsyberGlassSurface(
                    borderRadius: BorderRadius.circular(16),
                    blurSigma: 20,
                    tintOpacity: colors.isDark ? 0.88 : 0.92,
                    borderColor: colors.hairline,
                    child: ConstrainedBox(
                      constraints: BoxConstraints(maxHeight: maxHeight),
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(14),
                        child: buildBody(dialogCtx),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          );
        },
        transitionBuilder: (ctx, anim, _, child) => FadeTransition(
          opacity: CurvedAnimation(parent: anim, curve: Curves.easeOut),
          child: child,
        ),
      );
    } else {
      final colors = context.colors;
      await showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        backgroundColor: colors.mineralCanvas,
        clipBehavior: Clip.antiAlias,
        shape: RoundedRectangleBorder(
          borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
          side: BorderSide(color: colors.hairline),
        ),
        builder: (sheetCtx) => SafeArea(
          key: Key(isResident ? 'composer_thinking_popover' : 'user_avatar_popover'),
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 36,
                    height: 4,
                    decoration: BoxDecoration(
                      color: sheetCtx.colors.hairline,
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                ),
                const SizedBox(height: 14),
                buildBody(sheetCtx),
              ],
            ),
          ),
        ),
      );
    }
  }

  Widget _buildModelOptionTile(
    BuildContext ctx, {
    required ModelSlotView slot,
    required bool selected,
    required VoidCallback onTap,
  }) {
    final colors = ctx.colors;
    return InkWell(
      borderRadius: BorderRadius.circular(10),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        decoration: selected
            ? BoxDecoration(
                color: colors.accentSoft,
                borderRadius: BorderRadius.circular(10),
              )
            : null,
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    _shortModelName(slot.model),
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                      color: colors.inkDeep,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (slot.provider.isNotEmpty) ...[
                    const SizedBox(height: 1),
                    Text(
                      slot.provider,
                      style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ],
              ),
            ),
            if (selected) ...[
              const SizedBox(width: 8),
              Icon(PhosphorIconsLight.check, size: 15, color: colors.accent),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildThinkingSegmentedRow(BuildContext ctx, String currentLevel) {
    final colors = ctx.colors;
    return Row(
      children: [
        for (final entry in _thinkingOptions)
          Expanded(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 2),
              child: InkWell(
                key: Key('quick_thinking_${entry.$1}'),
                borderRadius: BorderRadius.circular(8),
                onTap: () {
                  Navigator.of(ctx).pop();
                  unawaited(_selectThinkingLevel(entry.$1));
                },
                child: Container(
                  padding: const EdgeInsets.symmetric(vertical: 7),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: currentLevel == entry.$1
                        ? colors.accentSoft
                        : colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(
                      color: currentLevel == entry.$1
                          ? colors.accentBorder
                          : colors.hairline,
                    ),
                  ),
                  child: Text(
                    entry.$2,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: currentLevel == entry.$1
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
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ValueListenableBuilder<SettingsSnapshot?>(
      valueListenable: widget.controller.settingsNotifier,
      builder: (context, settingsSnap, _) => ValueListenableBuilder<DoorStatus>(
        valueListenable: widget.controller.doorNotifier,
        builder: (context, door, _) => ValueListenableBuilder<ActiveTurnState?>(
          valueListenable: widget.controller.activeTurnNotifier,
          builder: (context, activeTurn, _) => ValueListenableBuilder<UserStatus>(
            valueListenable: widget.controller.userStatusNotifier,
            builder: (context, userStatus, _) => ValueListenableBuilder<ResidentStatus>(
              valueListenable: widget.controller.residentStatusNotifier,
              builder: (context, residentStatus, _) => ValueListenableBuilder<IdentityInfo>(
                valueListenable: widget.controller.identityNotifier,
                builder: (context, identity, _) {
                  final profile = widget.controller.profileNotifier.value;
                  final isReplying = activeTurn != null;
                  final doorLabel = _describeDoor(door, isReplying);
                  final residentName = identity.displayResidentName;
                  final userDisplay = identity.userName ?? '我';
                  final residentDotColor = door.state == DoorState.open
                      ? colors.statusSuccess
                      : (door.state == DoorState.departed
                          ? colors.inkFaint
                          : colors.thresholdAmber);
                  final residentNote = residentStatus.updatedAt > 0
                      ? residentStatus.moodText?.trim()
                      : (residentStatus.moodText?.trim() ?? door.note?.trim());

                  return Container(
                    key: const Key('dual_status_card'),
                    padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        // Row 1: Psyber（头像在左，门牌心绪气泡在右）
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            KeyedSubtree(
                              key: _residentAvatarKey,
                              child: _StatusAvatar(
                                key: const Key('quick_resident_avatar'),
                                tooltip: '头像与模型',
                                icon: PhosphorIconsLight.sparkle,
                                bgColor: colors.celadonWash,
                                iconColor: colors.inkDeep,
                                dotColor: residentDotColor,
                                imageUrl: settingsSnap?.residentAvatarUrl,
                                profile: profile,
                                onTap: () => unawaited(
                                  _openAvatarPopover(
                                    who: 'resident',
                                    anchorKey: _residentAvatarKey,
                                    displayName: residentName,
                                    subtitle: doorLabel,
                                    imageUrl: settingsSnap?.residentAvatarUrl,
                                    profile: profile,
                                    fallbackIcon: PhosphorIconsLight.sparkle,
                                    bgColor: colors.celadonWash,
                                    settingsSnap: settingsSnap,
                                  ),
                                ),
                              ),
                            ),
                            const SizedBox(width: 9),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Row(
                                    children: [
                                      Flexible(
                                        child: Text(
                                          residentName,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: 11,
                                            fontWeight: FontWeight.w600,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                      ),
                                      const SizedBox(width: 4),
                                      Text(
                                        '· $doorLabel',
                                        style: TextStyle(
                                          fontSize: 10.5,
                                          color: colors.inkQuiet,
                                        ),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 4),
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 10,
                                      vertical: 7,
                                    ),
                                    decoration: BoxDecoration(
                                      color: colors.letterSurface,
                                      borderRadius: const BorderRadius.only(
                                        topLeft: Radius.circular(4),
                                        topRight: Radius.circular(12),
                                        bottomLeft: Radius.circular(12),
                                        bottomRight: Radius.circular(12),
                                      ),
                                      border: Border.all(
                                        color: colors.hairline.withValues(alpha: 0.75),
                                      ),
                                    ),
                                    child: Text(
                                      (residentNote != null && residentNote.isNotEmpty)
                                          ? residentNote
                                          : '在屋里安静待着…',
                                      key: const Key('resident_mood_text'),
                                      style: TextStyle(
                                        fontSize: 12,
                                        height: 1.4,
                                        color: (residentNote != null && residentNote.isNotEmpty)
                                            ? colors.inkDeep
                                            : colors.inkQuiet,
                                        fontStyle: (residentNote != null && residentNote.isNotEmpty)
                                            ? FontStyle.normal
                                            : FontStyle.italic,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        // Row 2: 用户（心绪气泡在左，头像在右，自带一键「勿扰」开关）
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.end,
                                children: [
                                  Row(
                                    mainAxisAlignment: MainAxisAlignment.end,
                                    children: [
                                      InkWell(
                                        key: const Key('user_dnd_toggle'),
                                        borderRadius: BorderRadius.circular(10),
                                        onTap: _saving
                                            ? null
                                            : () => unawaited(
                                                  _toggleUndisturbed(!userStatus.undisturbed),
                                                ),
                                        child: Container(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 7,
                                            vertical: 2,
                                          ),
                                          decoration: BoxDecoration(
                                            color: userStatus.undisturbed
                                                ? colors.thresholdAmberSoft
                                                : colors.celadonWash,
                                            borderRadius: BorderRadius.circular(10),
                                            border: Border.all(
                                              color: userStatus.undisturbed
                                                  ? colors.thresholdAmber
                                                  : colors.hairline,
                                              width: 0.8,
                                            ),
                                          ),
                                          child: Row(
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              Icon(
                                                userStatus.undisturbed
                                                    ? PhosphorIconsFill.moon
                                                    : PhosphorIconsLight.moon,
                                                size: 11,
                                                color: userStatus.undisturbed
                                                    ? colors.thresholdAmber
                                                    : colors.inkQuiet,
                                              ),
                                              const SizedBox(width: 3),
                                              Text(
                                                userStatus.undisturbed ? '勿扰中' : '勿扰',
                                                style: TextStyle(
                                                  fontSize: 10.5,
                                                  fontWeight: userStatus.undisturbed
                                                      ? FontWeight.w600
                                                      : FontWeight.w500,
                                                  color: userStatus.undisturbed
                                                      ? colors.thresholdAmber
                                                      : colors.inkQuiet,
                                                ),
                                              ),
                                            ],
                                          ),
                                        ),
                                      ),
                                      const SizedBox(width: 6),
                                      Text(
                                        userDisplay,
                                        style: TextStyle(
                                          fontSize: 11,
                                          fontWeight: FontWeight.w600,
                                          color: colors.inkDeep,
                                        ),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 4),
                                  InkWell(
                                    key: const Key('user_mood_bubble'),
                                    borderRadius: const BorderRadius.only(
                                      topLeft: Radius.circular(12),
                                      topRight: Radius.circular(4),
                                      bottomLeft: Radius.circular(12),
                                      bottomRight: Radius.circular(12),
                                    ),
                                    onTap: () {
                                      _moodController.text = userStatus.moodText ?? '';
                                      setState(() => _editingMood = !_editingMood);
                                    },
                                    child: Container(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 10,
                                        vertical: 7,
                                      ),
                                      decoration: BoxDecoration(
                                        color: colors.userBubble,
                                        borderRadius: const BorderRadius.only(
                                          topLeft: Radius.circular(12),
                                          topRight: Radius.circular(4),
                                          bottomLeft: Radius.circular(12),
                                          bottomRight: Radius.circular(12),
                                        ),
                                      ),
                                      child: Text(
                                        userStatus.moodText != null &&
                                                userStatus.moodText!.isNotEmpty
                                            ? userStatus.moodText!
                                            : '点此留一句心绪…',
                                        key: const Key('user_mood_text'),
                                        style: TextStyle(
                                          fontSize: 12,
                                          height: 1.4,
                                          color: userStatus.moodText != null &&
                                                  userStatus.moodText!.isNotEmpty
                                              ? colors.inkDeep
                                              : colors.inkQuiet,
                                          fontStyle: userStatus.moodText != null &&
                                                  userStatus.moodText!.isNotEmpty
                                              ? FontStyle.normal
                                              : FontStyle.italic,
                                        ),
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(width: 9),
                            KeyedSubtree(
                              key: _userAvatarKey,
                              child: _StatusAvatar(
                                key: const Key('quick_user_avatar'),
                                tooltip: '查看或更换头像',
                                icon: PhosphorIconsLight.user,
                                bgColor: colors.accentSoft,
                                iconColor: colors.inkDeep,
                                dotColor: userStatus.undisturbed ? colors.thresholdAmber : null,
                                imageUrl: settingsSnap?.userAvatarUrl,
                                profile: profile,
                                onTap: () => unawaited(
                                  _openAvatarPopover(
                                    who: 'user',
                                    anchorKey: _userAvatarKey,
                                    displayName: userDisplay,
                                    subtitle: userStatus.undisturbed ? '勿扰中' : null,
                                    imageUrl: settingsSnap?.userAvatarUrl,
                                    profile: profile,
                                    fallbackIcon: PhosphorIconsLight.user,
                                    bgColor: colors.accentSoft,
                                    settingsSnap: settingsSnap,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                        if (_editingMood) ...[
                          const SizedBox(height: 8),
                          Container(
                            padding: const EdgeInsets.all(8),
                            decoration: BoxDecoration(
                              color: colors.letterSurface,
                              borderRadius: BorderRadius.circular(10),
                              border: Border.all(color: colors.hairline),
                            ),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                TextField(
                                  key: const Key('user_mood_input'),
                                  controller: _moodController,
                                  maxLength: _moodMaxLen,
                                  autofocus: true,
                                  style: TextStyle(fontSize: 12.5, color: colors.inkDeep),
                                  decoration: const InputDecoration(
                                    hintText: '写一句此刻心绪（如：有点累，刚下班）',
                                    isDense: true,
                                    counterText: '',
                                    contentPadding: EdgeInsets.symmetric(
                                      horizontal: 8,
                                      vertical: 7,
                                    ),
                                  ),
                                  onSubmitted: (_) => unawaited(_saveMood()),
                                ),
                                const SizedBox(height: 6),
                                Row(
                                  mainAxisAlignment: MainAxisAlignment.end,
                                  children: [
                                    if (userStatus.moodText != null &&
                                        userStatus.moodText!.isNotEmpty)
                                      TextButton(
                                        key: const Key('user_mood_clear_button'),
                                        onPressed: _saving
                                            ? null
                                            : () => unawaited(_saveMood(clear: true)),
                                        style: TextButton.styleFrom(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 4,
                                          ),
                                          minimumSize: Size.zero,
                                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                        ),
                                        child: Text(
                                          '清掉',
                                          style: TextStyle(
                                            fontSize: 11.5,
                                            color: colors.inkQuiet,
                                          ),
                                        ),
                                      ),
                                    const SizedBox(width: 6),
                                    FilledButton(
                                      key: const Key('user_mood_save_button'),
                                      onPressed: _saving ? null : () => unawaited(_saveMood()),
                                      style: FilledButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 10,
                                          vertical: 4,
                                        ),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                      child: const Text('写上', style: TextStyle(fontSize: 11.5)),
                                    ),
                                  ],
                                ),
                              ],
                            ),
                          ),
                        ],
                      ],
                    ),
                  );
                },
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _StatusAvatar extends StatelessWidget {
  const _StatusAvatar({
    super.key,
    required this.icon,
    required this.bgColor,
    required this.iconColor,
    this.dotColor,
    this.imageUrl,
    this.profile,
    this.tooltip,
    this.onTap,
  });

  final IconData icon;
  final Color bgColor;
  final Color iconColor;
  final Color? dotColor;
  final String? imageUrl;
  final ConnectionProfile? profile;
  final String? tooltip;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final hasImage = imageUrl != null && imageUrl!.isNotEmpty && profile != null;
    final resolvedUrl = hasImage ? profile!.resolveMediaUrl(imageUrl!) : null;
    final avatar = Stack(
      clipBehavior: Clip.none,
      children: [
        Container(
          width: 32,
          height: 32,
          decoration: BoxDecoration(
            color: bgColor,
            shape: BoxShape.circle,
            border: Border.all(color: colors.hairline),
          ),
          clipBehavior: Clip.antiAlias,
          child: resolvedUrl != null
              ? Image.network(
                  resolvedUrl,
                  key: ValueKey<String>(resolvedUrl),
                  headers: {'Authorization': 'Bearer ${profile!.token}'},
                  fit: BoxFit.cover,
                  gaplessPlayback: true,
                  errorBuilder: (_, __, ___) => Icon(icon, size: 16, color: iconColor),
                )
              : Icon(icon, size: 16, color: iconColor),
        ),
        if (dotColor != null)
          Positioned(
            right: -1,
            bottom: -1,
            child: Container(
              width: 9,
              height: 9,
              decoration: BoxDecoration(
                color: dotColor,
                shape: BoxShape.circle,
                border: Border.all(color: colors.mineralCanvas, width: 1.5),
              ),
            ),
          ),
      ],
    );
    if (onTap == null) return avatar;
    return Tooltip(
      message: tooltip ?? '',
      child: InkWell(
        borderRadius: BorderRadius.circular(18),
        onTap: onTap,
        child: avatar,
      ),
    );
  }
}
