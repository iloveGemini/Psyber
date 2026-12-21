import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/media_actions.dart';
import '../../shared/rich_message_text.dart';
import '../../shared/theme.dart';

final RegExp _sha256HexRe = RegExp(r'^[a-fA-F0-9]{64}$');

/// 将书桌/抽屉里的图片引用（`media:<sha256>`、`/api/v1/media/<hash>` 或纯 `<hash>`）解析为带鉴权的 URL。
String? resolveSpaceMediaUrl(ConnectionProfile? profile, String ref) {
  if (profile == null) return null;
  final trimmed = ref.trim();
  if (trimmed.isEmpty) return null;
  if (trimmed.startsWith('media:')) {
    final hash = trimmed.substring(6).trim();
    if (_sha256HexRe.hasMatch(hash)) {
      return profile.resolveMediaUrl('/api/v1/media/${hash.toLowerCase()}');
    }
    return null;
  }
  if (_sha256HexRe.hasMatch(trimmed)) {
    return profile.resolveMediaUrl('/api/v1/media/${trimmed.toLowerCase()}');
  }
  if (trimmed.startsWith('/api/v1/media/')) {
    return profile.resolveMediaUrl(trimmed);
  }
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  return null;
}

String formatDateYmd(DateTime dt) {
  final y = dt.year.toString().padLeft(4, '0');
  final m = dt.month.toString().padLeft(2, '0');
  final d = dt.day.toString().padLeft(2, '0');
  return '$y-$m-$d';
}

String formatCapsuleDateLabel(String? raw) {
  if (raw == null || raw.trim().isEmpty) return '';
  final trimmed = raw.trim();
  if (trimmed.length >= 10 && RegExp(r'^\d{4}-\d{2}-\d{2}').hasMatch(trimmed)) {
    return trimmed.substring(0, 10);
  }
  final parsed = DateTime.tryParse(trimmed);
  if (parsed == null) return trimmed;
  return formatDateYmd(parsed.toLocal());
}

int? remainingDaysUntilUnlock(String? raw) {
  if (raw == null || raw.trim().isEmpty) return null;
  final trimmed = raw.trim();
  DateTime? target;
  final dateOnly = RegExp(r'^(\d{4})-(\d{2})-(\d{2})$').firstMatch(trimmed);
  if (dateOnly != null) {
    target = DateTime(
      int.parse(dateOnly.group(1)!),
      int.parse(dateOnly.group(2)!),
      int.parse(dateOnly.group(3)!),
    );
  } else {
    target = DateTime.tryParse(trimmed)?.toLocal();
  }
  if (target == null) return null;
  final now = DateTime.now();
  final diffHours = target.difference(now).inHours;
  if (diffHours <= 0) return 0;
  return (diffHours / 24).ceil();
}

/// 书桌/抽屉列表卡上的轻量时间胶囊徽章（无红字催命，温柔克制）。
class SpaceCapsuleBadge extends StatelessWidget {
  const SpaceCapsuleBadge({
    super.key,
    required this.capsuleState,
    this.unlockAt,
  });

  final String capsuleState;
  final String? unlockAt;

  @override
  Widget build(BuildContext context) {
    if (capsuleState == 'none') return const SizedBox.shrink();
    final colors = context.colors;
    final dateLabel = formatCapsuleDateLabel(unlockAt);
    final isReady = capsuleState == 'ready';
    final isSealed = capsuleState == 'sealed';

    final bgColor = isReady
        ? colors.thresholdAmberSoft
        : isSealed
            ? colors.accentSoft
            : colors.mineralCanvas;
    final fgColor = isReady
        ? colors.thresholdAmber
        : isSealed
            ? colors.accent
            : colors.inkQuiet;
    final icon = isReady
        ? PhosphorIconsLight.sparkle
        : isSealed
            ? PhosphorIconsLight.seal
            : PhosphorIconsLight.envelopeSimpleOpen;
    final text = isReady
        ? '已到期 · 可拆封'
        : isSealed
            ? '火漆封存${dateLabel.isNotEmpty ? " · $dateLabel" : ""}'
            : '已拆封胶囊';

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: bgColor,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: fgColor.withValues(alpha: 0.25)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 11, color: fgColor),
          const SizedBox(width: 4),
          Text(
            text,
            style: TextStyle(
              fontSize: 10.5,
              color: fgColor,
              fontWeight: isReady ? FontWeight.w600 : FontWeight.w500,
            ),
          ),
        ],
      ),
    );
  }
}

/// 已拆封胶囊纸眉纪念提示条。
class SpaceCapsuleUnsealedBanner extends StatelessWidget {
  const SpaceCapsuleUnsealedBanner({
    super.key,
    this.unlockAt,
    this.unsealedAt,
  });

  final String? unlockAt;
  final String? unsealedAt;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final unsealedLabel = formatCapsuleDateLabel(unsealedAt);
    final targetLabel = formatCapsuleDateLabel(unlockAt);
    final text = unsealedLabel.isNotEmpty
        ? '时间胶囊 · 已于 $unsealedLabel 拆封${targetLabel.isNotEmpty ? "（原定 $targetLabel）" : ""}'
        : '时间胶囊 · 已拆封';
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: colors.thresholdAmberSoft.withValues(alpha: 0.65),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairlineWarm),
      ),
      child: Row(
        children: [
          Icon(PhosphorIconsLight.sealCheck, size: 14, color: colors.thresholdAmber),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              text,
              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
            ),
          ),
        ],
      ),
    );
  }
}

/// 时间胶囊火漆封存视图 + 拆封动效（适用于书桌与我的抽屉两端）。
class SpaceWaxSealEnvelope extends StatefulWidget {
  const SpaceWaxSealEnvelope({
    super.key,
    required this.title,
    required this.capsuleState,
    required this.isDesk,
    this.unlockAt,
    this.busy = false,
    required this.onUnseal,
  });

  final String title;
  final String capsuleState; // sealed | ready
  final bool isDesk;
  final String? unlockAt;
  final bool busy;
  final Future<bool> Function() onUnseal;

  @override
  State<SpaceWaxSealEnvelope> createState() => _SpaceWaxSealEnvelopeState();
}

class _SpaceWaxSealEnvelopeState extends State<SpaceWaxSealEnvelope>
    with SingleTickerProviderStateMixin {
  late final AnimationController _breakCtrl;
  late final Animation<double> _scaleAnim;
  late final Animation<double> _opacityAnim;
  bool _breaking = false;

  @override
  void initState() {
    super.initState();
    _breakCtrl = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 360),
    );
    _scaleAnim = Tween<double>(begin: 1.0, end: 1.32).animate(
      CurvedAnimation(parent: _breakCtrl, curve: Curves.easeOutCubic),
    );
    _opacityAnim = Tween<double>(begin: 1.0, end: 0.0).animate(
      CurvedAnimation(parent: _breakCtrl, curve: Curves.easeOut),
    );
  }

  @override
  void dispose() {
    _breakCtrl.dispose();
    super.dispose();
  }

  Future<void> _triggerUnseal({required bool requireConfirm}) async {
    if (_breaking || widget.busy) return;
    if (requireConfirm) {
      final dateLabel = formatCapsuleDateLabel(widget.unlockAt);
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('提前拆开火漆？'),
          content: Text(
            dateLabel.isNotEmpty
                ? '还没到约定的 $dateLabel，确定现在就提前拆开这封时间胶囊吗？'
                : '还没到约定时间，确定现在就提前拆开这封时间胶囊吗？',
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(false),
              child: const Text('再等等'),
            ),
            FilledButton(
              key: const Key('capsule_confirm_early_unseal_btn'),
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('提前拆封'),
            ),
          ],
        ),
      );
      if (ok != true || !mounted) return;
    }

    setState(() => _breaking = true);
    unawaited(HapticFeedback.mediumImpact());
    try {
      await _breakCtrl.forward();
      final ok = await widget.onUnseal();
      if (!ok && mounted) {
        _breakCtrl.reset();
        setState(() => _breaking = false);
      }
    } catch (_) {
      if (mounted) {
        _breakCtrl.reset();
        setState(() => _breaking = false);
      }
      rethrow;
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isReady = widget.capsuleState == 'ready';
    final dateLabel = formatCapsuleDateLabel(widget.unlockAt);
    final daysLeft = remainingDaysUntilUnlock(widget.unlockAt);
    final subtitle = isReady
        ? '约定的日期到了，轻触火漆印章拆封这封信'
        : daysLeft != null && daysLeft > 0
            ? '封存至 $dateLabel · 大约还有 $daysLeft 天'
            : '封存至 ${dateLabel.isNotEmpty ? dateLabel : "未来某一天"}';

    return Container(
      key: const Key('capsule_wax_envelope'),
      padding: const EdgeInsets.fromLTRB(20, 22, 20, 20),
      decoration: BoxDecoration(
        color: colors.slipPaper,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(
          color: isReady
              ? colors.thresholdAmber.withValues(alpha: 0.65)
              : colors.hairlineWarm,
          width: isReady ? 1.4 : 1.0,
        ),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            widget.isDesk ? '书桌时间胶囊 · 写给未来的我们' : '抽屉时间胶囊 · 写给未来的自己',
            style: TextStyle(
              fontSize: 11.5,
              letterSpacing: 0.4,
              color: colors.inkQuiet,
            ),
          ),
          const SizedBox(height: 8),
          Text(
            widget.title,
            textAlign: TextAlign.center,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 17,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
          const SizedBox(height: 20),
          AnimatedBuilder(
            animation: _breakCtrl,
            builder: (context, child) => Opacity(
              opacity: _opacityAnim.value,
              child: Transform.scale(
                scale: _scaleAnim.value,
                child: child,
              ),
            ),
            child: GestureDetector(
              key: const Key('capsule_wax_seal_tap'),
              onTap: isReady ? () => unawaited(_triggerUnseal(requireConfirm: false)) : null,
              child: Container(
                width: 86,
                height: 86,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: RadialGradient(
                    colors: isReady
                        ? <Color>[
                            colors.thresholdAmber,
                            colors.accent,
                          ]
                        : <Color>[
                            colors.accent.withValues(alpha: 0.88),
                            colors.dangerInk.withValues(alpha: 0.78),
                          ],
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: (isReady ? colors.thresholdAmber : colors.accent)
                          .withValues(alpha: isReady ? 0.35 : 0.18),
                      blurRadius: isReady ? 18 : 10,
                      offset: const Offset(0, 4),
                    ),
                  ],
                  border: Border.all(
                    color: colors.slipPaper.withValues(alpha: 0.7),
                    width: 2.5,
                  ),
                ),
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(
                      isReady ? PhosphorIconsLight.sparkle : PhosphorIconsLight.seal,
                      size: 28,
                      color: colors.slipPaper,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      isReady ? '拆封' : '火漆',
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w600,
                        color: colors.slipPaper,
                        letterSpacing: 1.0,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          const SizedBox(height: 16),
          Text(
            subtitle,
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 12.5,
              height: 1.5,
              color: isReady ? colors.thresholdAmber : colors.inkQuiet,
              fontWeight: isReady ? FontWeight.w600 : FontWeight.normal,
            ),
          ),
          const SizedBox(height: 16),
          if (isReady)
            FilledButton.icon(
              key: const Key('capsule_unseal_btn'),
              onPressed: (_breaking || widget.busy)
                  ? null
                  : () => unawaited(_triggerUnseal(requireConfirm: false)),
              icon: const Icon(PhosphorIconsLight.envelopeSimpleOpen, size: 16),
              label: Text(_breaking || widget.busy ? '正在拆封…' : '拆开火漆读信'),
            )
          else
            TextButton(
              key: const Key('capsule_early_unseal_btn'),
              onPressed: (_breaking || widget.busy)
                  ? null
                  : () => unawaited(_triggerUnseal(requireConfirm: true)),
              child: Text(
                '等不及了，提前拆封',
                style: TextStyle(fontSize: 12, color: colors.inkFaint),
              ),
            ),
        ],
      ),
    );
  }
}

/// 编辑器中的「封存为时间胶囊」日期选择行（含快捷预设 + 自定义日期选择）。
class SpaceCapsuleDatePickerRow extends StatelessWidget {
  const SpaceCapsuleDatePickerRow({
    super.key,
    required this.unlockAt,
    required this.onChanged,
  });

  final String? unlockAt;
  final ValueChanged<String?> onChanged;

  Future<void> _pickDate(BuildContext context) async {
    final now = DateTime.now();
    final tomorrow = DateTime(now.year, now.month, now.day + 1);
    final currentParsed = unlockAt != null ? DateTime.tryParse(unlockAt!) : null;
    final initial = currentParsed != null && currentParsed.isAfter(now)
        ? currentParsed
        : DateTime(now.year, now.month, now.day + 30);
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: tomorrow,
      lastDate: DateTime(now.year + 20, 12, 31),
      helpText: '选择时间胶囊拆封日期',
    );
    if (picked != null) {
      onChanged(formatDateYmd(picked));
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final hasCapsule = unlockAt != null && unlockAt!.trim().isNotEmpty;
    final now = DateTime.now();
    final weekLater = formatDateYmd(DateTime(now.year, now.month, now.day + 7));
    final monthLater = formatDateYmd(DateTime(now.year, now.month + 1, now.day));
    final yearLater = formatDateYmd(DateTime(now.year + 1, now.month, now.day));

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            FilterChip(
              key: const Key('capsule_toggle_chip'),
              avatar: Icon(
                PhosphorIconsLight.seal,
                size: 14,
                color: hasCapsule ? colors.accent : colors.inkQuiet,
              ),
              label: Text(
                hasCapsule ? '时间胶囊 · ${formatCapsuleDateLabel(unlockAt)}' : '封存为时间胶囊',
              ),
              selected: hasCapsule,
              onSelected: (enabled) {
                if (enabled) {
                  onChanged(monthLater);
                } else {
                  onChanged(null);
                }
              },
            ),
            if (hasCapsule) ...[
              ActionChip(
                label: const Text('一周后'),
                visualDensity: VisualDensity.compact,
                onPressed: () => onChanged(weekLater),
              ),
              ActionChip(
                label: const Text('一月后'),
                visualDensity: VisualDensity.compact,
                onPressed: () => onChanged(monthLater),
              ),
              ActionChip(
                label: const Text('明年今日'),
                visualDensity: VisualDensity.compact,
                onPressed: () => onChanged(yearLater),
              ),
              ActionChip(
                label: const Text('选日期'),
                visualDensity: VisualDensity.compact,
                onPressed: () => unawaited(_pickDate(context)),
              ),
            ],
          ],
        ),
      ],
    );
  }
}

/// 书桌/抽屉/分享卡/私藏匣通用的图片画廊条（点击弹出大图灯箱）。
Map<String, String>? _spaceMediaAuthHeaders(ConnectionProfile? profile, String url) {
  if (profile == null) return null;
  final token = profile.token.trim();
  if (token.isEmpty) return null;
  final cleanBase = profile.baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
  if (cleanBase.isEmpty || !url.startsWith('$cleanBase/')) return null;
  return <String, String>{'Authorization': 'Bearer $token'};
}

class SpaceImageStrip extends StatelessWidget {
  const SpaceImageStrip({
    super.key,
    required this.profile,
    required this.imageRefs,
    this.thumbSize = 84,
    this.onRemoveAt,
    this.onInsertRef,
    this.controller,
  });

  final ConnectionProfile? profile;
  final List<String> imageRefs;
  final double thumbSize;
  final ValueChanged<int>? onRemoveAt;
  final ValueChanged<String>? onInsertRef;
  final AppController? controller;

  void _openLightbox(BuildContext context, MediaActionTarget target) {
    final p = profile;
    if (p == null) return;
    unawaited(
      openPsyberImageLightbox(
        context,
        profile: p,
        target: target,
        controller: controller,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final resolved = <({int index, String ref, String url})>[];
    for (var i = 0; i < imageRefs.length; i++) {
      final url = resolveSpaceMediaUrl(profile, imageRefs[i]);
      if (url != null) resolved.add((index: i, ref: imageRefs[i], url: url));
    }
    if (resolved.isEmpty) return const SizedBox.shrink();
    final colors = context.colors;
    final p = profile;

    return SizedBox(
      height: thumbSize,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: resolved.length,
        separatorBuilder: (_, __) => const SizedBox(width: 8),
        itemBuilder: (context, idx) {
          final item = resolved[idx];
          final headers = _spaceMediaAuthHeaders(profile, item.url);
          final target = MediaActionTarget(
            kind: MediaActionKind.image,
            mediaUrl: item.url,
            mediaHash: extractMediaHashFromRef(item.ref),
          );
          Widget thumb = InkWell(
            onTap: () => _openLightbox(context, target),
            borderRadius: BorderRadius.circular(10),
            child: Container(
              width: thumbSize,
              height: thumbSize,
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: colors.hairlineWarm),
              ),
              clipBehavior: Clip.antiAlias,
              child: Image.network(
                item.url,
                headers: headers,
                fit: BoxFit.cover,
                errorBuilder: (_, __, ___) => Center(
                  child: Icon(
                    PhosphorIconsLight.imageBroken,
                    size: 20,
                    color: colors.inkFaint,
                  ),
                ),
              ),
            ),
          );
          if (onRemoveAt == null && p != null) {
            thumb = MediaHoverOverlay(
              profile: p,
              target: target,
              controller: controller,
              child: thumb,
            );
          }
          return Stack(
            clipBehavior: Clip.none,
            children: [
              thumb,
              if (onRemoveAt != null)
                Positioned(
                  top: 4,
                  right: 4,
                  child: GestureDetector(
                    key: Key('space_remove_image_${item.index}'),
                    onTap: () => onRemoveAt!(item.index),
                    child: Container(
                      width: 20,
                      height: 20,
                      decoration: BoxDecoration(
                        color: Colors.black.withValues(alpha: 0.65),
                        shape: BoxShape.circle,
                      ),
                      child: const Icon(
                        PhosphorIconsLight.x,
                        size: 12,
                        color: Colors.white,
                      ),
                    ),
                  ),
                ),
              if (onInsertRef != null)
                Positioned(
                  bottom: 4,
                  right: 4,
                  child: Tooltip(
                    message: '插入正文图文混排',
                    child: GestureDetector(
                      key: Key('space_insert_image_${item.index}'),
                      onTap: () => onInsertRef!(item.ref),
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
                        decoration: BoxDecoration(
                          color: Colors.black.withValues(alpha: 0.68),
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: const Text(
                          '插图',
                          style: TextStyle(fontSize: 9.5, color: Colors.white),
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    );
  }
}

/// 书桌/抽屉编辑器中的图片附件上传栏（复用 /api/v1/media，上限 6 张）。
class SpaceImagePickerBar extends StatefulWidget {
  const SpaceImagePickerBar({
    super.key,
    required this.controller,
    required this.images,
    required this.onChanged,
    this.onInsertRef,
    this.onRemovedRef,
    this.imagePicker,
    this.maxImages = 6,
  });

  final AppController controller;
  final List<String> images;
  final ValueChanged<List<String>> onChanged;
  final ValueChanged<String>? onInsertRef;
  final ValueChanged<String>? onRemovedRef;
  final ImageFilePicker? imagePicker;
  final int maxImages;

  @override
  State<SpaceImagePickerBar> createState() => _SpaceImagePickerBarState();
}

class _SpaceImagePickerBarState extends State<SpaceImagePickerBar> {
  bool _uploading = false;

  Future<void> _pickAndUpload() async {
    if (_uploading || widget.images.length >= widget.maxImages) return;
    final picker = widget.imagePicker ?? defaultPlatformImagePicker;
    final picked = await picker();
    if (picked == null || !mounted) return;
    setState(() => _uploading = true);
    try {
      final uploaded = await widget.controller.uploadImage(
        bytes: picked.bytes,
        filename: picked.filename,
        mimeType: picked.mimeType,
      );
      if (!mounted) return;
      if (uploaded != null && uploaded.hash.isNotEmpty) {
        final ref = 'media:${uploaded.hash}';
        if (!widget.images.contains(ref)) {
          widget.onChanged(<String>[...widget.images, ref]);
        }
      }
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(e.message)));
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        const SnackBar(content: Text('图片上传失败，请稍后重试')),
      );
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final canAddMore = widget.images.length < widget.maxImages;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (widget.images.isNotEmpty) ...[
          SpaceImageStrip(
            profile: widget.controller.profileNotifier.value,
            imageRefs: widget.images,
            thumbSize: 72,
            onRemoveAt: (idx) {
              final removedRef = widget.images[idx];
              final next = List<String>.of(widget.images)..removeAt(idx);
              widget.onChanged(next);
              widget.onRemovedRef?.call(removedRef);
            },
            onInsertRef: widget.onInsertRef,
          ),
          const SizedBox(height: 8),
        ],
        Row(
          children: [
            OutlinedButton.icon(
              key: const Key('space_add_image_btn'),
              onPressed: (_uploading || !canAddMore) ? null : () => unawaited(_pickAndUpload()),
              icon: _uploading
                  ? const SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 1.8),
                    )
                  : const Icon(PhosphorIconsLight.image, size: 15),
              label: Text(
                _uploading
                    ? '上传中…'
                    : widget.images.isEmpty
                        ? '贴张照片'
                        : '再贴一张（${widget.images.length}/${widget.maxImages}）',
              ),
              style: OutlinedButton.styleFrom(
                visualDensity: VisualDensity.compact,
                foregroundColor: colors.inkQuiet,
                side: BorderSide(color: colors.hairline),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

/// 在光标处（或文末）插入内联媒体插画标记 `![插画](media:<hash>)`，避免产生多余空行。
void insertInlineMediaRef(TextEditingController ctrl, String ref) {
  final token = '![插画]($ref)';
  final cur = ctrl.text;
  final sel = ctrl.selection;
  final insertAt = sel.isValid && sel.baseOffset >= 0
      ? sel.baseOffset.clamp(0, cur.length)
      : cur.length;
  final prefix =
      insertAt > 0 && !cur.substring(0, insertAt).endsWith('\n') ? '\n' : '';
  final suffix =
      insertAt < cur.length && !cur.substring(insertAt).startsWith('\n')
          ? '\n'
          : '';
  final nextText =
      '${cur.substring(0, insertAt)}$prefix$token$suffix${cur.substring(insertAt)}';
  ctrl.value = TextEditingValue(
    text: nextText,
    selection: TextSelection.collapsed(
      offset: insertAt + prefix.length + token.length + suffix.length,
    ),
  );
}

/// 当从底部附件条移除一张仍被正文引用的插画时，轻声提醒正文标记仍保留。
void hintIfInlineMediaRetained(
  BuildContext context,
  String bodyText,
  String removedRef,
) {
  final hash = removedRef.startsWith('media:')
      ? removedRef.substring(6).toLowerCase()
      : '';
  if (hash.length != 64) return;
  if (!extractInlineMediaHashes(bodyText).contains(hash)) return;
  ScaffoldMessenger.maybeOf(context)
    ?..hideCurrentSnackBar()
    ..showSnackBar(
      const SnackBar(
        content: Text('已从附件条移除；正文里的插画标记仍保留，如需彻底删除请一并删掉对应行'),
        duration: Duration(seconds: 3),
      ),
    );
}
