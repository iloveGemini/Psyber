import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../core/state/app_controller.dart';
import '../../../shared/media_actions.dart';
import '../../../shared/rich_message_text.dart';
import '../../../shared/theme.dart';
import '../../space/desk_file_preview.dart';
import '../../space/desk_page.dart';
import '../../space/space_models.dart';
import '../../space/space_widgets.dart';

/// Spec 09 · Psyber 写入或搬上共享书桌时直出的可点开暖纸书桌卡（DeskCard）。
class DeskCard extends StatelessWidget {
  const DeskCard({
    super.key,
    required this.card,
    required this.controller,
  });

  final DeskCardItem card;
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final fileDesc = card.isMarkdown
        ? null
        : classifyDeskFile(card.path, mimeType: card.mimeType);
    final rawThumbUrl = (fileDesc != null && fileDesc.isRasterImage)
        ? controller.deskRawUrl(card.path, includeToken: false, peek: true)
        : null;
    final thumbHeaders = rawThumbUrl != null
        ? buildMediaAuthHeaders(controller.profileNotifier.value, rawThumbUrl)
        : null;
    final leadingIcon = card.isCapsuleConcealed
        ? PhosphorIconsLight.seal
        : card.pinned
            ? PhosphorIconsLight.pushPin
            : card.kind == 'checklist'
                ? PhosphorIconsLight.checkSquareOffset
                : (fileDesc != null ? fileDesc.icon : PhosphorIconsLight.desk);

    return Container(
      key: Key('desk_card_${card.path}'),
      margin: const EdgeInsets.symmetric(vertical: 6),
      decoration: BoxDecoration(
        color: colors.slipPaper,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairlineWarm),
      ),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: () {
          unawaited(
            Navigator.of(context).push<void>(
              MaterialPageRoute<void>(
                builder: (_) => DeskPage(
                  controller: controller,
                  initialFilePath: card.path,
                ),
              ),
            ),
          );
        },
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 11, 14, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  Icon(
                    leadingIcon,
                    size: 16,
                    color: (card.capsuleState == 'ready' || card.pinned)
                        ? colors.thresholdAmber
                        : colors.accent,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      card.title,
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (fileDesc != null) ...[
                    const SizedBox(width: 6),
                    Container(
                      key: Key('desk_card_badge_${card.path}'),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: colors.celadonWash,
                        borderRadius: BorderRadius.circular(6),
                      ),
                      child: Text(
                        fileDesc.badgeLabel,
                        style: TextStyle(
                          fontSize: 10,
                          fontWeight: FontWeight.w600,
                          color: colors.inkQuiet,
                        ),
                      ),
                    ),
                  ],
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: colors.accentSoft,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Text(
                      '${card.actionLabel} · 点开看',
                      style: TextStyle(
                        fontSize: 10.5,
                        color: colors.accent,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                ],
              ),
              if (card.isCapsuleConcealed) ...[
                const SizedBox(height: 6),
                SpaceCapsuleBadge(
                  capsuleState: card.capsuleState,
                  unlockAt: card.unlockAt,
                ),
              ] else if (rawThumbUrl != null) ...[
                const SizedBox(height: 8),
                ClipRRect(
                  borderRadius: BorderRadius.circular(10),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 160),
                    child: Image.network(
                      rawThumbUrl,
                      headers: thumbHeaders,
                      fit: BoxFit.cover,
                      width: double.infinity,
                      cacheWidth: 720,
                      errorBuilder: (_, __, ___) => const SizedBox.shrink(),
                    ),
                  ),
                ),
              ] else if (card.excerpt != null && card.excerpt!.trim().isNotEmpty) ...[
                const SizedBox(height: 6),
                Text(
                  card.excerpt!,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12.5,
                    height: 1.5,
                    color: colors.inkQuiet,
                  ),
                ),
              ] else if (fileDesc != null && (card.size ?? 0) > 0) ...[
                const SizedBox(height: 5),
                Text(
                  '${card.path} · ${formatDeskFileSize(card.size!)}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontFeatures: PsyberTheme.tabularFigures,
                    color: colors.inkQuiet,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// Spec 09 · 单轮超过 5 张书桌卡时折叠展示的余量入口卡片。
class DeskCardsFoldTile extends StatelessWidget {
  const DeskCardsFoldTile({
    super.key,
    required this.extraCount,
    required this.controller,
  });

  final int extraCount;
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      key: const Key('desk_cards_fold_tile'),
      margin: const EdgeInsets.symmetric(vertical: 4),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairlineWarm),
      ),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: () {
          unawaited(
            Navigator.of(context).push<void>(
              MaterialPageRoute<void>(
                builder: (_) => DeskPage(controller: controller),
              ),
            ),
          );
        },
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          child: Row(
            children: [
              Icon(PhosphorIconsLight.desk, size: 15, color: colors.inkQuiet),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  '以及其余 $extraCount 个书桌文件',
                  style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                ),
              ),
              Text(
                '去书桌看',
                style: TextStyle(fontSize: 11.5, color: colors.accent),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Spec 09 · 用户从「我的抽屉」递出的一次性会话级分享卡（原件留抽屉）。
class UserShareCard extends StatefulWidget {
  const UserShareCard({
    super.key,
    required this.share,
    this.profile,
  });

  final UserShareCardItem share;
  final ConnectionProfile? profile;

  @override
  State<UserShareCard> createState() => _UserShareCardState();
}

class _UserShareCardState extends State<UserShareCard> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 6),
      decoration: BoxDecoration(
        color: colors.slipPaper,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairlineWarm),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          InkWell(
            onTap: () => setState(() => _open = !_open),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              child: Row(
                children: [
                  Icon(
                    _open
                        ? PhosphorIconsLight.envelopeSimpleOpen
                        : PhosphorIconsLight.envelopeSimple,
                    size: 16,
                    color: colors.thresholdAmber,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      widget.share.title,
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: colors.thresholdAmberSoft,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Text(
                      _open ? '收起' : '抽屉递阅 · 仅本次',
                      style: TextStyle(
                        fontSize: 10.5,
                        color: colors.thresholdAmber,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (_open) ...[
            Divider(height: 1, color: colors.hairlineWarm),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 12, 14, 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  RichMessageText(
                    text: widget.share.content,
                    mediaProfile: widget.profile,
                    baseStyle: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 14,
                      height: 1.65,
                      color: colors.inkDeep,
                    ),
                  ),
                  if (widget.share.images.isNotEmpty) ...[
                    Builder(
                      builder: (_) {
                        final inlineHashes = extractInlineMediaHashes(widget.share.content);
                        final extraImages = widget.share.images.where((ref) {
                          final h = ref.startsWith('media:') ? ref.substring(6).toLowerCase() : '';
                          return h.isEmpty || !inlineHashes.contains(h);
                        }).toList(growable: false);
                        if (extraImages.isEmpty) return const SizedBox.shrink();
                        return Padding(
                          padding: const EdgeInsets.only(top: 10),
                          child: SpaceImageStrip(
                            profile: widget.profile,
                            imageRefs: extraImages,
                            thumbSize: 80,
                          ),
                        );
                      },
                    ),
                  ],
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }
}
