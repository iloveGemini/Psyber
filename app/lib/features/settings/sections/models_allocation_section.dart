part of '../settings_panel.dart';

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
