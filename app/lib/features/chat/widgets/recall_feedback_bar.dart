import 'package:flutter/material.dart';

import '../../../core/models/models.dart';
import '../../../core/state/app_controller.dart';
import '../../../shared/theme.dart';

/// 可开关召回标注浮条（Spec 04 §5.4 · NG-4）：
/// 仅在评测模式开启且 recallCount > 0 时渲染单行胶囊「想起 N 张卡」，
/// 点击后懒加载 GET /api/v1/turns/:turnId/recall，展示轨道标签、标题、正文摘要与全文弹窗，
/// 支持单点标「准 / 噪声」与补充「漏召」。
class RecallFeedbackBar extends StatefulWidget {
  const RecallFeedbackBar({
    super.key,
    required this.controller,
    required this.turnId,
    required this.recallCount,
  });

  final AppController controller;
  final String turnId;
  final int recallCount;

  @override
  State<RecallFeedbackBar> createState() => _RecallFeedbackBarState();
}

class _RecallFeedbackBarState extends State<RecallFeedbackBar> {
  bool _expanded = false;
  bool _loading = false;
  List<RecallTraceItem>? _items;
  TurnRecallLogView? _log;
  String? _error;
  final Set<int> _expandedIndices = <int>{};

  @override
  void didUpdateWidget(covariant RecallFeedbackBar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.turnId != widget.turnId) {
      _expanded = false;
      _loading = false;
      _items = null;
      _log = null;
      _error = null;
      _expandedIndices.clear();
    }
  }

  Future<void> _toggle() async {
    if (_expanded) {
      setState(() => _expanded = false);
      return;
    }
    setState(() {
      _expanded = true;
      _error = null;
    });
    if (_items != null) return;

    setState(() => _loading = true);
    try {
      final loaded = await widget.controller.loadTurnRecallDetail(widget.turnId);
      if (!mounted) return;
      setState(() {
        _items = loaded.items;
        _log = loaded.log;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '读取召回记录失败';
        _loading = false;
      });
    }
  }

  Future<void> _markVerdict(int index, String verdict) async {
    final current = _items;
    if (current == null) return;
    final target = current[index];
    try {
      await widget.controller.submitRecallFeedback(
        turnId: widget.turnId,
        cardPath: target.cardPath,
        verdict: verdict,
      );
      if (!mounted) return;
      final updated = List<RecallTraceItem>.from(current);
      updated[index] = target.copyWith(feedback: verdict);
      setState(() {
        _items = updated;
        _error = null;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = '提交标注失败，请稍后重试');
    }
  }

  Future<void> _promptMissedNote() async {
    final note = await showDialog<String>(
      context: context,
      builder: (_) => const _MissedNoteDialog(),
    );
    if (note == null || note.isEmpty) return;
    try {
      await widget.controller.submitRecallFeedback(
        turnId: widget.turnId,
        verdict: 'missed',
        note: note,
      );
      if (!mounted) return;
      setState(() => _error = null);
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = '提交漏召备注失败，请稍后重试');
    }
  }

  void _showFullContentDialog(RecallTraceItem item) {
    final injected = item.excerpt.trim();
    final full = (item.fullContent ?? '').trim();
    if (injected.isEmpty && full.isEmpty) return;
    showDialog<void>(
      context: context,
      builder: (_) => _RecallContentDialog(
        item: item,
        injectedContent: injected,
        fullContent: full,
      ),
    );
  }

  String _summaryLine() {
    final log = _log;
    final parts = <String>[];
    if (log?.gateScore != null) {
      parts.add('门控 ${log!.gateScore!.toStringAsFixed(2)}');
    }
    final count = _items?.length ?? widget.recallCount;
    if (log != null && log.topCandidatesCount > 0) {
      parts.add('召回 $count 条（Top ${log.topCandidatesCount} 候选）');
    } else if (parts.isNotEmpty) {
      parts.add('召回 $count 条');
    }
    return parts.join(' · ');
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final summary = _summaryLine();
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            key: Key('recall_capsule_${widget.turnId}'),
            borderRadius: BorderRadius.circular(12),
            onTap: _toggle,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: colors.hairline),
              ),
              child: Text(
                '想起 ${widget.recallCount} 张卡',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
              ),
            ),
          ),
          if (_expanded) ...[
            const SizedBox(height: 6),
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: colors.hairline),
              ),
              child: _loading
                  ? const SizedBox(
                      height: 18,
                      width: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : _error != null
                      ? Text(
                          _error!,
                          style: TextStyle(fontSize: 12, color: colors.dangerInk),
                        )
                      : Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            if (summary.isNotEmpty)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: Text(
                                  summary,
                                  style: TextStyle(
                                    fontSize: 11,
                                    color: colors.inkQuiet,
                                  ),
                                ),
                              ),
                            for (var i = 0; i < (_items?.length ?? 0); i++)
                              _RecallTraceRow(
                                turnId: widget.turnId,
                                index: i,
                                item: _items![i],
                                expanded: _expandedIndices.contains(i),
                                showDivider: i < (_items!.length - 1),
                                onToggleExpand: () {
                                  setState(() {
                                    if (_expandedIndices.contains(i)) {
                                      _expandedIndices.remove(i);
                                    } else {
                                      _expandedIndices.add(i);
                                    }
                                  });
                                },
                                onOpenFull: () => _showFullContentDialog(_items![i]),
                                onMarkUseful: () => _markVerdict(i, 'useful'),
                                onMarkNoisy: () => _markVerdict(i, 'noisy'),
                              ),
                            Align(
                              alignment: Alignment.centerRight,
                              child: TextButton(
                                onPressed: _promptMissedNote,
                                style: TextButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: const Text('补充漏召', style: TextStyle(fontSize: 12)),
                              ),
                            ),
                          ],
                        ),
            ),
          ],
        ],
      ),
    );
  }
}

class _RecallTraceRow extends StatelessWidget {
  const _RecallTraceRow({
    required this.turnId,
    required this.index,
    required this.item,
    required this.expanded,
    required this.showDivider,
    required this.onToggleExpand,
    required this.onOpenFull,
    required this.onMarkUseful,
    required this.onMarkNoisy,
  });

  final String turnId;
  final int index;
  final RecallTraceItem item;
  final bool expanded;
  final bool showDivider;
  final VoidCallback onToggleExpand;
  final VoidCallback onOpenFull;
  final VoidCallback onMarkUseful;
  final VoidCallback onMarkNoisy;

  String _trackLabel(String track) {
    switch (track) {
      case 'verbatim_event':
        return '原话';
      case 'entity_direct':
        return '专名';
      case 'same_activity':
        return '同活动';
      case 'daily_recent':
        return '近期日常';
      case 'linked_hop':
        return '关联延伸';
      case 'cold_direct':
        return '点名回忆';
      case 'lesson_hint':
        return '经验索引';
      case 'lesson_pin':
        return '经验固化';
      default:
        return '相关记忆';
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final displayTitle = item.title.trim().isNotEmpty ? item.title.trim() : item.cardPath;
    final excerpt = item.excerpt.trim();
    final hasFull = (item.fullContent != null && item.fullContent!.trim().isNotEmpty) ||
        excerpt.isNotEmpty;

    return Padding(
      padding: EdgeInsets.only(bottom: showDivider ? 8 : 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              Expanded(
                child: InkWell(
                  borderRadius: BorderRadius.circular(6),
                  onTap: onToggleExpand,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 2),
                    child: Row(
                      children: [
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                          decoration: BoxDecoration(
                            color: colors.letterSurface,
                            borderRadius: BorderRadius.circular(4),
                            border: Border.all(color: colors.hairline),
                          ),
                          child: Text(
                            _trackLabel(item.track),
                            style: TextStyle(
                              fontSize: 10.5,
                              color: colors.inkQuiet,
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            displayTitle,
                            style: TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w500,
                              color: colors.inkDeep,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 6),
              _VerdictChip(
                key: Key('recall_useful_${turnId}_$index'),
                label: '准',
                selected: item.feedback == 'useful',
                onTap: onMarkUseful,
              ),
              const SizedBox(width: 4),
              _VerdictChip(
                key: Key('recall_noisy_${turnId}_$index'),
                label: '噪声',
                selected: item.feedback == 'noisy',
                onTap: onMarkNoisy,
              ),
            ],
          ),
          if (excerpt.isNotEmpty)
            InkWell(
              borderRadius: BorderRadius.circular(6),
              onTap: onToggleExpand,
              child: Padding(
                padding: const EdgeInsets.only(top: 4, bottom: 2),
                child: Text(
                  excerpt,
                  style: TextStyle(
                    fontSize: 11.5,
                    height: 1.45,
                    color: colors.inkQuiet,
                  ),
                  maxLines: expanded ? null : 3,
                  overflow: expanded ? TextOverflow.visible : TextOverflow.ellipsis,
                ),
              ),
            ),
          if (expanded) ...[
            const SizedBox(height: 4),
            Wrap(
              spacing: 10,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  item.cardPath,
                  style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                ),
                Text(
                  item.rerankScore != null
                      ? '分 ${item.finalScore.toStringAsFixed(2)} (重排 ${item.rerankScore!.toStringAsFixed(2)})'
                      : '分 ${item.finalScore.toStringAsFixed(2)}',
                  style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                ),
                if (hasFull)
                  InkWell(
                    borderRadius: BorderRadius.circular(4),
                    onTap: onOpenFull,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 1),
                      child: Text(
                        item.isVerbatim ? '对比注入与原文' : '查看全文',
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w500,
                          color: colors.inkDeep,
                          decoration: TextDecoration.underline,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ],
          if (showDivider) ...[
            const SizedBox(height: 8),
            Divider(height: 1, color: colors.hairline),
          ],
        ],
      ),
    );
  }
}

class _RecallContentDialog extends StatelessWidget {
  const _RecallContentDialog({
    required this.item,
    required this.injectedContent,
    required this.fullContent,
  });

  final RecallTraceItem item;
  final String injectedContent;
  final String fullContent;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final displayTitle = item.title.trim().isNotEmpty ? item.title.trim() : item.cardPath;
    final showBoth = injectedContent.isNotEmpty &&
        fullContent.isNotEmpty &&
        injectedContent != fullContent;
    final singleBody = injectedContent.isNotEmpty ? injectedContent : fullContent;
    final fullSectionLabel = item.isVerbatim ? '原始上下文参考（未全部注入）' : '卡片全文参考';

    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(displayTitle, style: const TextStyle(fontSize: 16)),
          const SizedBox(height: 2),
          Text(
            item.cardPath,
            style: TextStyle(fontSize: 11, color: colors.inkQuiet),
          ),
        ],
      ),
      content: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 520, maxHeight: 460),
        child: SingleChildScrollView(
          child: showBoth
              ? Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      '实际注入给 Psyber 的内容',
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkQuiet,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: SelectableText(
                        injectedContent,
                        style: TextStyle(
                          fontSize: 13,
                          height: 1.55,
                          color: colors.inkDeep,
                        ),
                      ),
                    ),
                    const SizedBox(height: 14),
                    Text(
                      fullSectionLabel,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkQuiet,
                      ),
                    ),
                    const SizedBox(height: 6),
                    SelectableText(
                      fullContent,
                      style: TextStyle(
                        fontSize: 12.5,
                        height: 1.55,
                        color: colors.inkQuiet,
                      ),
                    ),
                  ],
                )
              : SelectableText(
                  singleBody,
                  style: TextStyle(
                    fontSize: 13,
                    height: 1.55,
                    color: colors.inkDeep,
                  ),
                ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('关闭'),
        ),
      ],
    );
  }
}

class _VerdictChip extends StatelessWidget {
  const _VerdictChip({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
        decoration: BoxDecoration(
          color: selected ? colors.accentSoft : colors.letterSurface,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(
            color: selected ? colors.accentBorder : colors.hairline,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 11.5,
            fontWeight: selected ? FontWeight.w600 : FontWeight.normal,
            color: colors.inkDeep,
          ),
        ),
      ),
    );
  }
}

class _MissedNoteDialog extends StatefulWidget {
  const _MissedNoteDialog();

  @override
  State<_MissedNoteDialog> createState() => _MissedNoteDialogState();
}

class _MissedNoteDialogState extends State<_MissedNoteDialog> {
  late final TextEditingController _ctrl;

  @override
  void initState() {
    super.initState();
    _ctrl = TextEditingController();
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: const Text('补充漏召备注', style: TextStyle(fontSize: 16.5)),
      content: TextField(
        controller: _ctrl,
        decoration: const InputDecoration(
          hintText: '简述本轮本该想起但没想起的内容',
        ),
        autofocus: true,
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: () => Navigator.of(context).pop(_ctrl.text.trim()),
          child: const Text('提交'),
        ),
      ],
    );
  }
}
