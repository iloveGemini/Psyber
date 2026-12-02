import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';

/// 单条伴看角色变更待确认卡片：
/// 展示预抠人脸图（与旧头像对照）及 AI 填写的档案字段，提供「确认」「编辑」「认错了」三态操作。
class CinemaProposalCard extends StatefulWidget {
  const CinemaProposalCard({
    super.key,
    required this.proposal,
    required this.controller,
    this.compact = false,
  });

  final CinemaCharacterProposal proposal;
  final AppController controller;
  final bool compact;

  @override
  State<CinemaProposalCard> createState() => _CinemaProposalCardState();
}

class _CinemaProposalCardState extends State<CinemaProposalCard> {
  bool _busy = false;
  String? _error;

  Future<void> _decide(
    String action, {
    String? name,
    String? aliases,
    String? visualTraits,
    String? currentOutfit,
    String? speechRelations,
  }) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.controller.decideCinemaProposal(
        widget.proposal.id,
        action: action,
        name: name,
        aliases: aliases,
        visualTraits: visualTraits,
        currentOutfit: currentOutfit,
        speechRelations: speechRelations,
      );
    } catch (e) {
      if (mounted) {
        setState(() => _error = '操作失败：$e');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openEditDialog() async {
    final edited = await showDialog<_EditedProposalFields>(
      context: context,
      builder: (ctx) => _EditProposalDialog(proposal: widget.proposal),
    );
    if (edited != null && mounted) {
      await _decide(
        'edit_and_approve',
        name: edited.name,
        aliases: edited.aliases,
        visualTraits: edited.visualTraits,
        currentOutfit: edited.currentOutfit,
        speechRelations: edited.speechRelations,
      );
    }
  }

  Widget _buildAvatarThumb(
    BuildContext context,
    String? relUrl,
    ConnectionProfile? profile, {
    required String fallbackLabel,
  }) {
    final colors = context.colors;
    const size = 46.0;
    if (relUrl == null || relUrl.isEmpty || profile == null) {
      return Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          color: colors.mineralCanvas,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(color: colors.hairline),
        ),
        alignment: Alignment.center,
        child: Text(
          fallbackLabel,
          style: TextStyle(fontSize: 10.5, color: colors.inkFaint),
        ),
      );
    }
    return ClipRRect(
      borderRadius: BorderRadius.circular(8),
      child: Image.network(
        profile.resolveMediaUrl(relUrl),
        headers: {'Authorization': 'Bearer ${profile.token}'},
        width: size,
        height: size,
        fit: BoxFit.cover,
        errorBuilder: (_, __, ___) => Container(
          width: size,
          height: size,
          decoration: BoxDecoration(
            color: colors.mineralCanvas,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(color: colors.hairline),
          ),
          alignment: Alignment.center,
          child: Icon(PhosphorIconsLight.user, size: 18, color: colors.inkFaint),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final p = widget.proposal;
    final profile = widget.controller.profileNotifier.value;
    final titleText = p.kind == 'rename' && (p.oldName?.isNotEmpty ?? false)
        ? '${p.oldName} → ${p.name}'
        : p.name;

    final detailParts = <String>[
      if (p.aliases.isNotEmpty) '又称：${p.aliases}',
      if (p.visualTraits.isNotEmpty) p.visualTraits,
      if (p.currentOutfit.isNotEmpty) '装扮：${p.currentOutfit}',
      if (p.speechRelations.isNotEmpty) p.speechRelations,
    ];

    return Container(
      key: Key('cinema_proposal_card_${p.id}'),
      padding: EdgeInsets.all(widget.compact ? 10 : 12),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.accentBorder),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (p.kind == 'update_still' && p.hasExistingAvatar) ...[
                _buildAvatarThumb(
                  context,
                  p.existingAvatarUrl,
                  profile,
                  fallbackLabel: '旧照',
                ),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 14),
                  child: Icon(
                    PhosphorIconsLight.arrowRight,
                    size: 14,
                    color: colors.inkQuiet,
                  ),
                ),
              ],
              _buildAvatarThumb(
                context,
                p.previewUrl ?? (p.kind == 'rename' ? p.existingAvatarUrl : null),
                profile,
                fallbackLabel: '无图',
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                          decoration: BoxDecoration(
                            color: colors.celadonWash,
                            borderRadius: BorderRadius.circular(5),
                            border: Border.all(color: colors.accentBorder),
                          ),
                          child: Text(
                            p.kindLabel,
                            style: TextStyle(
                              fontSize: 10.5,
                              fontWeight: FontWeight.w500,
                              color: colors.accent,
                            ),
                          ),
                        ),
                        if (p.sourceProgress != null && p.sourceProgress!.isNotEmpty) ...[
                          const SizedBox(width: 6),
                          Text(
                            p.sourceProgress!,
                            style: TextStyle(fontSize: 11, color: colors.inkFaint),
                          ),
                        ],
                        if (p.drama.isNotEmpty) ...[
                          const SizedBox(width: 6),
                          Flexible(
                            child: Text(
                              '《${p.drama}》',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 10.5, color: colors.inkFaint),
                            ),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      titleText,
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    if (detailParts.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        detailParts.join(' · '),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.inkQuiet,
                          height: 1.35,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          if (_error != null) ...[
            const SizedBox(height: 6),
            Text(
              _error!,
              style: TextStyle(fontSize: 11, color: colors.thresholdAmber),
            ),
          ],
          const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                key: Key('cinema_proposal_reject_${p.id}'),
                onPressed: _busy ? null : () => _decide('reject'),
                style: TextButton.styleFrom(
                  foregroundColor: colors.inkQuiet,
                  padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: const Text('认错了', style: TextStyle(fontSize: 12)),
              ),
              const SizedBox(width: 4),
              TextButton(
                key: Key('cinema_proposal_edit_${p.id}'),
                onPressed: _busy ? null : _openEditDialog,
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: const Text('编辑', style: TextStyle(fontSize: 12)),
              ),
              const SizedBox(width: 6),
              FilledButton.tonal(
                key: Key('cinema_proposal_approve_${p.id}'),
                onPressed: _busy ? null : () => _decide('approve'),
                style: FilledButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 5),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: const Text('确认', style: TextStyle(fontSize: 12)),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// 轻弹窗集中审阅当前待确认的伴看角色变更提案（点伴看顶栏徽章呼出，不打断聊天）。
Future<void> showCinemaProposalsDialog(
  BuildContext context,
  AppController controller,
) async {
  unawaited(controller.refreshCinemaCharacters());
  await showDialog<void>(
    context: context,
    builder: (ctx) {
      final colors = ctx.colors;
      return Dialog(
        backgroundColor: colors.mineralCanvas,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: BorderSide(color: colors.hairline),
        ),
        insetPadding: const EdgeInsets.symmetric(horizontal: 24, vertical: 28),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 460, maxHeight: 580),
          child: ValueListenableBuilder<List<CinemaCharacterProposal>>(
            valueListenable: controller.cinemaProposalsNotifier,
            builder: (context, proposals, _) {
              return Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 14, 10, 10),
                    child: Row(
                      children: [
                        Icon(PhosphorIconsLight.userFocus, size: 18, color: colors.accent),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            '角色确认（防认错人）',
                            style: PsyberTheme.editorialSerif.copyWith(
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                        ),
                        IconButton(
                          icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                          onPressed: () => Navigator.of(ctx).pop(),
                          tooltip: '关闭',
                        ),
                      ],
                    ),
                  ),
                  Divider(height: 1, color: colors.hairline),
                  if (proposals.isEmpty)
                    Padding(
                      padding: const EdgeInsets.all(24),
                      child: Text(
                        '当前没有待确认的角色变更。',
                        style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                      ),
                    )
                  else
                    Flexible(
                      child: ListView.separated(
                        shrinkWrap: true,
                        padding: const EdgeInsets.all(14),
                        itemCount: proposals.length,
                        separatorBuilder: (_, __) => const SizedBox(height: 10),
                        itemBuilder: (_, idx) => CinemaProposalCard(
                          proposal: proposals[idx],
                          controller: controller,
                        ),
                      ),
                    ),
                ],
              );
            },
          ),
        ),
      );
    },
  );
}

class _EditedProposalFields {
  const _EditedProposalFields({
    required this.name,
    required this.aliases,
    required this.visualTraits,
    required this.currentOutfit,
    required this.speechRelations,
  });

  final String name;
  final String aliases;
  final String visualTraits;
  final String currentOutfit;
  final String speechRelations;
}

class _EditProposalDialog extends StatefulWidget {
  const _EditProposalDialog({required this.proposal});

  final CinemaCharacterProposal proposal;

  @override
  State<_EditProposalDialog> createState() => _EditProposalDialogState();
}

class _EditProposalDialogState extends State<_EditProposalDialog> {
  late final TextEditingController _nameCtrl;
  late final TextEditingController _aliasCtrl;
  late final TextEditingController _traitsCtrl;
  late final TextEditingController _outfitCtrl;
  late final TextEditingController _relCtrl;

  @override
  void initState() {
    super.initState();
    final p = widget.proposal;
    _nameCtrl = TextEditingController(text: p.name);
    _aliasCtrl = TextEditingController(text: p.aliases);
    _traitsCtrl = TextEditingController(text: p.visualTraits);
    _outfitCtrl = TextEditingController(text: p.currentOutfit);
    _relCtrl = TextEditingController(text: p.speechRelations);
  }

  @override
  void dispose() {
    _nameCtrl.dispose();
    _aliasCtrl.dispose();
    _traitsCtrl.dispose();
    _outfitCtrl.dispose();
    _relCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = widget.proposal;
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        p.kind == 'rename' ? '编辑角色归并名称' : '编辑并确认角色档案',
        style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w600),
      ),
      content: SizedBox(
        width: 340,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (p.kind == 'rename' && (p.oldName?.isNotEmpty ?? false))
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Text(
                    '原暂代称呼：${p.oldName}',
                    style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                  ),
                ),
              TextField(
                key: Key('cinema_proposal_edit_name_${p.id}'),
                controller: _nameCtrl,
                decoration: const InputDecoration(
                  labelText: '角色名（必填）',
                  hintText: '填写真实角色名',
                  isDense: true,
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                key: Key('cinema_proposal_edit_aliases_${p.id}'),
                controller: _aliasCtrl,
                decoration: const InputDecoration(
                  labelText: '别名 / 称呼',
                  isDense: true,
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _traitsCtrl,
                decoration: const InputDecoration(
                  labelText: '外貌特征',
                  isDense: true,
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _outfitCtrl,
                decoration: const InputDecoration(
                  labelText: '当前装扮',
                  isDense: true,
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _relCtrl,
                decoration: const InputDecoration(
                  labelText: '人物关系 / 备注',
                  isDense: true,
                ),
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          key: Key('cinema_proposal_edit_submit_${p.id}'),
          onPressed: () {
            final cleanName = _nameCtrl.text.trim();
            if (cleanName.isEmpty) return;
            Navigator.of(context).pop(
              _EditedProposalFields(
                name: cleanName,
                aliases: _aliasCtrl.text.trim(),
                visualTraits: _traitsCtrl.text.trim(),
                currentOutfit: _outfitCtrl.text.trim(),
                speechRelations: _relCtrl.text.trim(),
              ),
            );
          },
          child: const Text('保存并确认'),
        ),
      ],
    );
  }
}
