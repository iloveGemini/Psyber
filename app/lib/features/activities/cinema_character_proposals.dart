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

/// 伴看主演表导入弹窗：从 TMDB 检索主演（优先复用「架子」已绑定条目），
/// 默认勾选前 6 位尚未入表的主演，支持改搜剧名、切换候选剧目、行内微调角色名与别名。
Future<CinemaCastImportResult?> showCinemaCastImportDialog(
  BuildContext context,
  AppController controller, {
  String? initialDrama,
}) {
  return showDialog<CinemaCastImportResult>(
    context: context,
    builder: (ctx) => _CinemaCastImportDialog(
      controller: controller,
      initialDrama: initialDrama,
    ),
  );
}

class _EditableCastSelection {
  _EditableCastSelection({
    required this.candidate,
    required this.name,
    required this.aliases,
    required this.selected,
  });

  final CinemaCastCandidate candidate;
  String name;
  String aliases;
  bool selected;
}

class _CinemaCastImportDialog extends StatefulWidget {
  const _CinemaCastImportDialog({
    required this.controller,
    this.initialDrama,
  });

  final AppController controller;
  final String? initialDrama;

  @override
  State<_CinemaCastImportDialog> createState() => _CinemaCastImportDialogState();
}

class _CinemaCastImportDialogState extends State<_CinemaCastImportDialog> {
  static const Set<String> _placeholderTitles = <String>{
    '一起看视频',
    '一起看',
    '视频',
    '未命名',
  };

  late final TextEditingController _searchCtrl;
  final TextEditingController _tmdbKeyCtrl = TextEditingController();
  bool _loading = true;
  bool _importing = false;
  bool _binding = false;
  bool _savingKey = false;
  int _loadSeq = 0;
  String? _error;
  String? _bindNotice;
  CinemaCastCandidatesResponse? _resp;
  List<_EditableCastSelection> _items = <_EditableCastSelection>[];

  bool get _needsBind {
    final r = _resp;
    final tmdb = r?.tmdb;
    if (r == null || tmdb == null) return false;
    final bound = r.boundItem;
    if (bound != null &&
        bound.tmdbId == tmdb.tmdbId &&
        bound.mediaType == tmdb.mediaType) {
      return false;
    }
    return r.matchedFrom != 'hub';
  }

  String? get _effectiveSourceAlias {
    final respSource = (_resp?.sourceDrama ?? '').trim();
    if (!_isPlaceholderDrama(respSource)) return respSource;
    final init = (widget.initialDrama ?? '').trim();
    if (!_isPlaceholderDrama(init)) return init;
    final q = _searchCtrl.text.trim();
    if (!_isPlaceholderDrama(q)) return q;
    return null;
  }

  bool _isPlaceholderDrama(String? raw) {
    final t = (raw ?? '').trim();
    return t.isEmpty || _placeholderTitles.contains(t);
  }

  @override
  void initState() {
    super.initState();
    final initial = (widget.initialDrama ?? '').trim();
    _searchCtrl = TextEditingController(
      text: _isPlaceholderDrama(initial) ? '' : initial,
    );
    unawaited(_loadCandidates());
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    _tmdbKeyCtrl.dispose();
    super.dispose();
  }

  int get _selectedCount => _items.where((e) => e.selected).length;

  Future<void> _loadCandidates({
    String? dramaOverride,
    String? query,
    int? tmdbId,
    String? mediaType,
    CinemaCastSearchCandidate? selectedCandidate,
    String? preserveBindNotice,
  }) async {
    final seq = ++_loadSeq;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final resp = await widget.controller.fetchCinemaCastCandidates(
        drama: dramaOverride ?? widget.initialDrama,
        query: query,
        tmdbId: tmdbId,
        mediaType: mediaType,
      );
      if (!mounted || seq != _loadSeq) return;
      if (resp == null) {
        setState(() {
          _loading = false;
          _error = '尚未连接到服务端';
        });
        return;
      }
      final preservedCandidates =
          (resp.searchCandidates.isEmpty && selectedCandidate != null && (_resp?.searchCandidates.isNotEmpty ?? false))
              ? _resp!.searchCandidates
              : resp.searchCandidates;
      final resolvedTmdb = selectedCandidate != null
          ? CinemaCastTmdbMatch(
              tmdbId: selectedCandidate.tmdbId,
              mediaType: selectedCandidate.mediaType,
              title: selectedCandidate.title,
              year: selectedCandidate.year ?? resp.tmdb?.year,
            )
          : resp.tmdb;
      final normalizedResp = CinemaCastCandidatesResponse(
        keyConfigured: resp.keyConfigured,
        drama: resp.drama,
        sourceDrama: resp.sourceDrama.isNotEmpty ? resp.sourceDrama : (_resp?.sourceDrama ?? ''),
        matchedFrom: resp.matchedFrom,
        tmdb: resolvedTmdb,
        boundItem: resp.boundItem ?? (query == null ? _resp?.boundItem : null),
        searchCandidates: preservedCandidates,
        cast: resp.cast,
      );

      var preselected = 0;
      final nextItems = normalizedResp.cast.map((c) {
        var checked = false;
        if (!c.alreadyExists && preselected < 6) {
          checked = true;
          preselected += 1;
        }
        return _EditableCastSelection(
          candidate: c,
          name: c.suggestedName,
          aliases: c.suggestedAliases,
          selected: checked,
        );
      }).toList(growable: false);
      if (_searchCtrl.text.trim().isEmpty && !_isPlaceholderDrama(normalizedResp.drama)) {
        _searchCtrl.text = normalizedResp.drama;
      }
      setState(() {
        _resp = normalizedResp;
        _items = nextItems;
        _bindNotice = preserveBindNotice;
        _loading = false;
      });
    } catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = '拉取主演表失败：$e';
      });
    }
  }

  Future<void> _saveTmdbKey() async {
    final key = _tmdbKeyCtrl.text.trim();
    if (key.isEmpty || _savingKey) return;
    setState(() {
      _savingKey = true;
      _error = null;
    });
    try {
      await widget.controller.setHubTmdbKey(key);
      if (!mounted) return;
      _tmdbKeyCtrl.clear();
      await _loadCandidates(query: _searchCtrl.text.trim());
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '保存 TMDB Key 失败：$e');
    } finally {
      if (mounted) setState(() => _savingKey = false);
    }
  }

  Future<void> _editCandidate(int index) async {
    final item = _items[index];
    final nameCtrl = TextEditingController(text: item.name);
    final aliasCtrl = TextEditingController(text: item.aliases);
    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: ctx.colors.letterSurface,
        title: const Text('调整导入名称', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
        content: SizedBox(
          width: 300,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                key: Key('cinema_cast_edit_name_$index'),
                controller: nameCtrl,
                decoration: const InputDecoration(
                  labelText: '角色名（必填）',
                  isDense: true,
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                key: Key('cinema_cast_edit_aliases_$index'),
                controller: aliasCtrl,
                decoration: const InputDecoration(
                  labelText: '角色别名（可选，仅填剧中别称）',
                  isDense: true,
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            key: Key('cinema_cast_edit_save_$index'),
            onPressed: () {
              if (nameCtrl.text.trim().isEmpty) return;
              Navigator.of(ctx).pop(true);
            },
            child: const Text('确定'),
          ),
        ],
      ),
    );
    if (saved == true && mounted) {
      setState(() {
        item.name = nameCtrl.text.trim();
        item.aliases = aliasCtrl.text.trim();
      });
    }
    unawaited(
      Future<void>.delayed(const Duration(milliseconds: 300), () {
        nameCtrl.dispose();
        aliasCtrl.dispose();
      }),
    );
  }

  Future<void> _bindCurrentMatch() async {
    final r = _resp;
    final tmdb = r?.tmdb;
    if (r == null || tmdb == null || _binding || _importing) return;
    setState(() {
      _binding = true;
      _error = null;
      _bindNotice = null;
    });
    try {
      final res = await widget.controller.bindCinemaTmdb(
        tmdbId: tmdb.tmdbId,
        mediaType: tmdb.mediaType,
        sourceAlias: _effectiveSourceAlias,
        titleHint: tmdb.title,
      );
      if (!mounted) return;
      if (res == null) {
        setState(() {
          _error = '尚未连接到服务端';
        });
        return;
      }
      final canonical = res.drama.isNotEmpty ? res.drama : tmdb.title;
      await _loadCandidates(
        dramaOverride: canonical,
        tmdbId: tmdb.tmdbId,
        mediaType: tmdb.mediaType,
        preserveBindNotice: '已绑定《$canonical》',
      );
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '绑定失败：$e';
      });
    } finally {
      if (mounted) {
        setState(() {
          _binding = false;
        });
      }
    }
  }

  Future<void> _submitImport() async {
    final selected = _items.where((e) => e.selected && e.name.trim().isNotEmpty).toList();
    if (selected.isEmpty || _importing) return;
    setState(() {
      _importing = true;
      _error = null;
    });
    try {
      final tmdb = _resp?.tmdb;
      final shouldBind = _needsBind && tmdb != null;
      final drama = !_isPlaceholderDrama(_resp?.drama)
          ? _resp!.drama.trim()
          : (!_isPlaceholderDrama(widget.initialDrama)
              ? widget.initialDrama!.trim()
              : tmdb?.title);
      final result = await widget.controller.importCinemaCast(
        drama: drama,
        bindTmdbId: shouldBind ? tmdb.tmdbId : null,
        bindMediaType: shouldBind ? tmdb.mediaType : null,
        bindSourceAlias: shouldBind ? _effectiveSourceAlias : null,
        bindTitleHint: shouldBind ? tmdb.title : null,
        items: selected
            .map(
              (e) => CinemaCastImportItem(
                name: e.name.trim(),
                aliases: e.aliases.trim(),
                profilePath: e.candidate.profilePath,
              ),
            )
            .toList(growable: false),
      );
      if (!mounted) return;
      Navigator.of(context).pop(result);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _importing = false;
        _error = '导入失败：$e';
      });
    }
  }

  Widget _buildAvatar(BuildContext context, CinemaCastCandidate c, ConnectionProfile? profile) {
    final colors = context.colors;
    const size = 40.0;
    final rel = c.photoProxyUrl;
    if (rel == null || rel.isEmpty || profile == null) {
      return Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          color: colors.mineralCanvas,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(color: colors.hairline),
        ),
        alignment: Alignment.center,
        child: Icon(PhosphorIconsLight.user, size: 17, color: colors.inkFaint),
      );
    }
    return ClipRRect(
      borderRadius: BorderRadius.circular(8),
      child: Image.network(
        profile.resolveMediaUrl(rel),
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
          child: Icon(PhosphorIconsLight.user, size: 17, color: colors.inkFaint),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final profile = widget.controller.profileNotifier.value;
    final resp = _resp;
    final tmdb = resp?.tmdb;
    final selectedCount = _selectedCount;

    return Dialog(
      key: const Key('cinema_cast_import_dialog'),
      backgroundColor: colors.mineralCanvas,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: colors.hairline),
      ),
      insetPadding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 500, maxHeight: 640),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 10, 10),
              child: Row(
                children: [
                  Icon(PhosphorIconsLight.usersThree, size: 18, color: colors.accent),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '导入主演表',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                  ),
                  IconButton(
                    icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                    onPressed: _importing ? null : () => Navigator.of(context).pop(),
                    tooltip: '关闭',
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 8),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const Key('cinema_cast_search_field'),
                      controller: _searchCtrl,
                      textInputAction: TextInputAction.search,
                      onSubmitted: (v) {
                        if (_loading || _importing) return;
                        unawaited(_loadCandidates(query: v.trim()));
                      },
                      decoration: const InputDecoration(
                        hintText: '输入剧名或片名搜索 TMDB 主演',
                        isDense: true,
                        contentPadding: EdgeInsets.symmetric(horizontal: 10, vertical: 9),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton(
                    key: const Key('cinema_cast_search_button'),
                    onPressed: _loading || _importing
                        ? null
                        : () => unawaited(_loadCandidates(query: _searchCtrl.text.trim())),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                      minimumSize: Size.zero,
                    ),
                    child: const Text('搜索', style: TextStyle(fontSize: 12.5)),
                  ),
                ],
              ),
            ),
            if (tmdb != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 0, 14, 8),
                child: Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                      decoration: BoxDecoration(
                        color: colors.celadonWash,
                        borderRadius: BorderRadius.circular(5),
                        border: Border.all(color: colors.accentBorder),
                      ),
                      child: Text(
                        resp?.matchedFrom == 'hub' ? '来自架子' : 'TMDB',
                        style: TextStyle(
                          fontSize: 10.5,
                          color: colors.accent,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        '《${tmdb.title}》${tmdb.year != null ? ' (${tmdb.year})' : ''} · ${tmdb.mediaType == 'movie' ? '电影' : '剧集'}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkDeep),
                      ),
                    ),
                    if (_needsBind) ...[
                      const SizedBox(width: 6),
                      OutlinedButton(
                        key: const Key('cinema_cast_bind_button'),
                        onPressed: (_loading || _importing || _binding)
                            ? null
                            : () => unawaited(_bindCurrentMatch()),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text(
                          _binding ? '绑定中…' : '绑定',
                          style: const TextStyle(fontSize: 11.5),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            if (_bindNotice != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 0, 14, 6),
                child: Text(
                  _bindNotice!,
                  key: const Key('cinema_cast_bind_notice'),
                  style: TextStyle(fontSize: 11.5, color: colors.statusSuccess),
                ),
              ),
            if (resp != null && resp.searchCandidates.length > 1)
              SizedBox(
                height: 32,
                child: ListView.separated(
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                  scrollDirection: Axis.horizontal,
                  itemCount: resp.searchCandidates.length.clamp(0, 6),
                  separatorBuilder: (_, __) => const SizedBox(width: 6),
                  itemBuilder: (_, idx) {
                    final cand = resp.searchCandidates[idx];
                    final isCurrent = tmdb != null &&
                        cand.tmdbId == tmdb.tmdbId &&
                        cand.mediaType == tmdb.mediaType;
                    return ChoiceChip(
                      key: Key('cinema_cast_switch_${cand.tmdbId}'),
                      label: Text(
                        '${cand.title}${cand.year != null ? ' (${cand.year})' : ''}',
                        style: const TextStyle(fontSize: 11),
                      ),
                      selected: isCurrent,
                      visualDensity: VisualDensity.compact,
                      onSelected: _loading || _importing || isCurrent
                          ? null
                          : (_) => unawaited(
                                _loadCandidates(
                                  tmdbId: cand.tmdbId,
                                  mediaType: cand.mediaType,
                                  selectedCandidate: cand,
                                ),
                              ),
                    );
                  },
                ),
              ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 6, 14, 4),
                child: Text(
                  _error!,
                  style: TextStyle(fontSize: 12, color: colors.thresholdAmber),
                ),
              ),
            if (selectedCount > 8)
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 6, 14, 4),
                child: Container(
                  key: const Key('cinema_cast_over_limit_warning'),
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                  decoration: BoxDecoration(
                    color: colors.thresholdAmberSoft,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    '已选 $selectedCount 人，超过 8 人参考栏头像会变小，建议优先挑核心主演。',
                    style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                  ),
                ),
              ),
            Expanded(
              child: _loading
                  ? const Center(
                      child: Padding(
                        padding: EdgeInsets.all(24),
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                    )
                  : (resp != null && !resp.keyConfigured)
                      ? Padding(
                          padding: const EdgeInsets.all(16),
                          child: Container(
                            padding: const EdgeInsets.all(14),
                            decoration: BoxDecoration(
                              color: colors.letterSurface,
                              borderRadius: BorderRadius.circular(10),
                              border: Border.all(color: colors.hairline),
                            ),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  '尚未配置 TMDB API Key',
                                  style: TextStyle(
                                    fontSize: 13.5,
                                    fontWeight: FontWeight.w600,
                                    color: colors.inkDeep,
                                  ),
                                ),
                                const SizedBox(height: 6),
                                Text(
                                  '与「架子」共用同一个免费 TMDB Key（v3 API Key 或 Read Access Token）。配置后即可一键拉取剧集主演与头像。',
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: colors.inkQuiet,
                                    height: 1.45,
                                  ),
                                ),
                                const SizedBox(height: 10),
                                Row(
                                  children: [
                                    Expanded(
                                      child: TextField(
                                        key: const Key('cinema_cast_tmdb_key_field'),
                                        controller: _tmdbKeyCtrl,
                                        obscureText: true,
                                        decoration: const InputDecoration(
                                          hintText: '粘贴 TMDB Key',
                                          isDense: true,
                                        ),
                                      ),
                                    ),
                                    const SizedBox(width: 8),
                                    FilledButton(
                                      key: const Key('cinema_cast_tmdb_key_save_button'),
                                      onPressed: _savingKey ? null : _saveTmdbKey,
                                      child: Text(_savingKey ? '保存中…' : '保存并搜索'),
                                    ),
                                  ],
                                ),
                              ],
                            ),
                          ),
                        )
                      : _items.isEmpty
                          ? Center(
                              child: Padding(
                                padding: const EdgeInsets.all(24),
                                child: Text(
                                  '暂未找到主演信息，可尝试在上方输入完整剧名重新搜索。',
                                  textAlign: TextAlign.center,
                                  style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                                ),
                              ),
                            )
                          : ListView.separated(
                              padding: const EdgeInsets.fromLTRB(14, 8, 14, 10),
                              itemCount: _items.length,
                              separatorBuilder: (_, __) => const SizedBox(height: 6),
                              itemBuilder: (_, idx) {
                                final item = _items[idx];
                                final c = item.candidate;
                                return Container(
                                  key: Key('cinema_cast_item_$idx'),
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                                  decoration: BoxDecoration(
                                    color: colors.letterSurface,
                                    borderRadius: BorderRadius.circular(9),
                                    border: Border.all(
                                      color: item.selected ? colors.accentBorder : colors.hairline,
                                    ),
                                  ),
                                  child: Row(
                                    children: [
                                      Checkbox(
                                        key: Key('cinema_cast_checkbox_$idx'),
                                        value: item.selected,
                                        visualDensity: VisualDensity.compact,
                                        onChanged: _importing
                                            ? null
                                            : (v) => setState(() => item.selected = v == true),
                                      ),
                                      _buildAvatar(context, c, profile),
                                      const SizedBox(width: 10),
                                      Expanded(
                                        child: Column(
                                          crossAxisAlignment: CrossAxisAlignment.start,
                                          children: [
                                            Row(
                                              children: [
                                                Flexible(
                                                  child: Text(
                                                    item.name,
                                                    maxLines: 1,
                                                    overflow: TextOverflow.ellipsis,
                                                    style: TextStyle(
                                                      fontSize: 13,
                                                      fontWeight: FontWeight.w600,
                                                      color: colors.inkDeep,
                                                    ),
                                                  ),
                                                ),
                                                if (c.alreadyExists) ...[
                                                  const SizedBox(width: 6),
                                                  Container(
                                                    padding: const EdgeInsets.symmetric(
                                                      horizontal: 5,
                                                      vertical: 1,
                                                    ),
                                                    decoration: BoxDecoration(
                                                      color: colors.statusSuccessSoft,
                                                      borderRadius: BorderRadius.circular(4),
                                                    ),
                                                    child: Text(
                                                      '已在表内',
                                                      style: TextStyle(
                                                        fontSize: 10,
                                                        color: colors.statusSuccess,
                                                      ),
                                                    ),
                                                  ),
                                                ],
                                                if (c.episodeCount != null &&
                                                    c.episodeCount! > 0) ...[
                                                  const SizedBox(width: 6),
                                                  Text(
                                                    '${c.episodeCount} 集',
                                                    style: TextStyle(
                                                      fontSize: 10.5,
                                                      color: colors.inkFaint,
                                                    ),
                                                  ),
                                                ],
                                              ],
                                            ),
                                            if ((c.actorName.isNotEmpty && c.actorName != item.name) ||
                                                item.aliases.isNotEmpty)
                                              Text(
                                                [
                                                  if (c.actorName.isNotEmpty &&
                                                      c.actorName != item.name)
                                                    '演员：${c.actorName}',
                                                  if (item.aliases.isNotEmpty)
                                                    '别名：${item.aliases}',
                                                ].join(' · '),
                                                maxLines: 1,
                                                overflow: TextOverflow.ellipsis,
                                                style: TextStyle(
                                                  fontSize: 11.5,
                                                  color: colors.inkQuiet,
                                                ),
                                              ),
                                          ],
                                        ),
                                      ),
                                      IconButton(
                                        key: Key('cinema_cast_edit_$idx'),
                                        tooltip: '调整角色名或别名',
                                        icon: Icon(
                                          PhosphorIconsLight.pencilSimple,
                                          size: 15,
                                          color: colors.inkQuiet,
                                        ),
                                        visualDensity: VisualDensity.compact,
                                        onPressed: _importing
                                            ? null
                                            : () => unawaited(_editCandidate(idx)),
                                      ),
                                    ],
                                  ),
                                );
                              },
                            ),
            ),
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
              child: Row(
                children: [
                  if (_items.isNotEmpty) ...[
                    TextButton(
                      key: const Key('cinema_cast_toggle_all_button'),
                      onPressed: (_importing || _items.every((e) => e.candidate.alreadyExists))
                          ? null
                          : () => setState(() {
                                final allSelected =
                                    _items.every((e) => e.candidate.alreadyExists || e.selected);
                                for (final it in _items) {
                                  if (!it.candidate.alreadyExists) {
                                    it.selected = !allSelected;
                                  }
                                }
                              }),
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      child: const Text('切换未入表全选', style: TextStyle(fontSize: 12)),
                    ),
                  ],
                  const Spacer(),
                  TextButton(
                    onPressed: _importing ? null : () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const Key('cinema_cast_import_submit_button'),
                    onPressed: (_importing || _binding || selectedCount == 0) ? null : _submitImport,
                    child: _importing
                        ? const SizedBox(
                            width: 14,
                            height: 14,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Text(_needsBind ? '导入并绑定 ($selectedCount)' : '导入已选 ($selectedCount)'),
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
