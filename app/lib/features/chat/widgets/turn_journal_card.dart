import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/media/voice_bridge.dart';
import '../../../core/models/models.dart';
import '../../../core/translation/translation_bridge.dart';
import '../../../shared/rich_message_text.dart';
import '../../../shared/theme.dart';

/// 模型切换点极淡分隔线（仅在相对上一条助手回复切了模型时呈现）。
class ModelSwitchDivider extends StatelessWidget {
  const ModelSwitchDivider({super.key, required this.model});

  final String model;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final shortName = model.contains('/') ? model.split('/').last : model;
    if (shortName.trim().isEmpty) return const SizedBox.shrink();
    return Padding(
      key: Key('model_switch_$shortName'),
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Center(
        child: Text(
          '已切换为 $shortName',
          style: TextStyle(
            fontSize: 11,
            color: colors.inkFaint,
          ),
        ),
      ),
    );
  }
}

/// 同轮「思考 + 多步工具调用」极简摘要行 + 竖向时间线详情层：
/// - 行内保留温和随机台词（按思考开头稳定哈希，同一条不乱跳），流式阶段旁附单行实时思绪预览；
/// - 点击后：移动端拉起圆角 BottomSheet，桌面端弹出轻弹层，支持苹果原生离线翻译原地切换原文/译文；
///   - 纯思考（无工具步骤）：直接展开并以 RichMessageText 渲染 Markdown；
///   - 多步思考/工具动作：默认折叠各步思考正文，点击按手风琴模式在固定最大高度（220px）的可滚动划窗中展开；
/// - 隐私敏感工具（look_at_screen）永不收入此卡，由下方 ScreenToolCard 独立展示。
class TurnJournalCard extends StatefulWidget {
  const TurnJournalCard({
    super.key,
    required this.thinking,
    this.progressTools = const <ToolProgressItem>[],
    this.summaryTools = const <ToolSummaryItem>[],
    this.journalSteps = const <TurnJournalStep>[],
    this.isStreaming = false,
    this.translationBridge,
  });

  /// 温和自然的流式思考台词（不强立人设，契合手账陪伴基调）。
  static const List<String> streamingThinkPhrases = <String>[
    '正在想…',
    '捋一下思路…',
    '先琢磨一下…',
    '整理下头绪…',
    '打个腹稿…',
    '稍微想一下…',
  ];

  /// 温和自然的思考完成台词（同一段思考按开头稳定哈希选取，刷新不闪烁）。
  static const List<String> finishedThinkPhrases = <String>[
    '想了一会儿',
    '捋了一遍思路',
    '刚才琢磨了下',
    '转了几个念头',
    '打了个腹稿',
    '心里过了一遍',
    '整理了下思绪',
    '稍微想了想',
  ];

  /// 与 Roxy 一致的稳定字符串哈希：让每段思考都有自己的台词，但重绘或重载时不跳变。
  static String pickPhrase(String seed, {required bool isStreaming}) {
    final phrases = isStreaming ? streamingThinkPhrases : finishedThinkPhrases;
    final trimmed = seed.trim();
    final key = trimmed.length > 32 ? trimmed.substring(0, 32) : trimmed;
    var hash = 0;
    for (var i = 0; i < key.length; i++) {
      hash = ((hash << 5) - hash + key.codeUnitAt(i)) & 0x7fffffff;
    }
    return phrases[hash % phrases.length];
  }

  /// 提取思考正文中最新的单行片段（过滤空行，取末尾正在想的那一句）。
  static String extractLatestSnippet(String thinking) {
    if (thinking.trim().isEmpty) return '';
    final lines = thinking.split('\n');
    for (var i = lines.length - 1; i >= 0; i--) {
      final line = lines[i].trim();
      if (line.isNotEmpty) return line;
    }
    return '';
  }

  final String thinking;
  final List<ToolProgressItem> progressTools;
  final List<ToolSummaryItem> summaryTools;
  final List<TurnJournalStep> journalSteps;
  final bool isStreaming;
  final TranslationBridge? translationBridge;

  @override
  State<TurnJournalCard> createState() => _TurnJournalCardState();
}

class _TurnJournalCardState extends State<TurnJournalCard> {
  DateTime? _streamStartedAt;
  int? _elapsedSec;
  String? _lockedStreamingPhrase;
  final ScrollController _tickerScrollController = ScrollController();
  String _lastTickerSnippet = '';

  @override
  void initState() {
    super.initState();
    if (widget.isStreaming) {
      _streamStartedAt = DateTime.now();
      _maybeLockStreamingPhrase();
    }
  }

  @override
  void dispose() {
    _tickerScrollController.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(covariant TurnJournalCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!oldWidget.isStreaming && widget.isStreaming) {
      _streamStartedAt = DateTime.now();
      _elapsedSec = null;
      _lockedStreamingPhrase = null;
      _maybeLockStreamingPhrase();
    } else if (oldWidget.isStreaming && !widget.isStreaming && _streamStartedAt != null) {
      final secs = DateTime.now().difference(_streamStartedAt!).inSeconds;
      _elapsedSec = secs > 0 ? secs : 1;
    } else if (widget.isStreaming) {
      _maybeLockStreamingPhrase();
    }
  }

  String _effectiveThinkingText() {
    final direct = widget.thinking.trim();
    if (direct.isNotEmpty) return direct;
    for (var i = widget.journalSteps.length - 1; i >= 0; i--) {
      final stepText = widget.journalSteps[i].thinking.trim();
      if (stepText.isNotEmpty) return stepText;
    }
    return '';
  }

  void _maybeLockStreamingPhrase() {
    if (_lockedStreamingPhrase != null) return;
    final text = _effectiveThinkingText();
    if (text.isNotEmpty) {
      _lockedStreamingPhrase = TurnJournalCard.pickPhrase(text, isStreaming: true);
    }
  }

  void _scheduleTickerScrollToEnd(String snippet) {
    if (snippet == _lastTickerSnippet) return;
    _lastTickerSnippet = snippet;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_tickerScrollController.hasClients) return;
      final maxExtent = _tickerScrollController.position.maxScrollExtent;
      if (maxExtent > 0) {
        _tickerScrollController.jumpTo(maxExtent);
      }
    });
  }

  List<_JournalToolStep> _collectAllTools() {
    final steps = <_JournalToolStep>[];
    for (final t in widget.progressTools) {
      if (t.isStandaloneCard) continue;
      steps.add(
        _JournalToolStep(
          label: t.label.isNotEmpty ? t.label : t.name,
          status: t.status,
          detail: t.detail,
        ),
      );
    }
    if (steps.isEmpty) {
      for (final s in widget.summaryTools) {
        if (s.isStandaloneCard) continue;
        steps.add(
          _JournalToolStep(
            label: s.label.isNotEmpty ? s.label : s.name,
            status: s.ok ? 'done' : 'error',
            detail: s.detail,
          ),
        );
      }
    }
    return steps;
  }

  List<_RenderedJournalStep> _collectRenderedSteps() {
    if (widget.journalSteps.isNotEmpty) {
      final rendered = <_RenderedJournalStep>[];
      for (final js in widget.journalSteps) {
        final tools = <_JournalToolStep>[];
        for (final t in js.progressTools) {
          if (t.isStandaloneCard) continue;
          tools.add(
            _JournalToolStep(
              label: t.label.isNotEmpty ? t.label : t.name,
              status: t.status,
              detail: t.detail,
            ),
          );
        }
        if (tools.isEmpty) {
          for (final s in js.summaryTools) {
            if (s.isStandaloneCard) continue;
            tools.add(
              _JournalToolStep(
                label: s.label.isNotEmpty ? s.label : s.name,
                status: s.ok ? 'done' : 'error',
                detail: s.detail,
              ),
            );
          }
        }
        if (js.thinking.trim().isNotEmpty || tools.isNotEmpty) {
          rendered.add(
            _RenderedJournalStep(
              thinking: js.thinking.trim(),
              tools: tools,
            ),
          );
        }
      }
      if (rendered.isNotEmpty) return rendered;
    }

    final fallbackTools = _collectAllTools();
    if (widget.thinking.trim().isEmpty && fallbackTools.isEmpty) {
      return const <_RenderedJournalStep>[];
    }
    return <_RenderedJournalStep>[
      _RenderedJournalStep(
        thinking: widget.thinking.trim(),
        tools: fallbackTools,
      ),
    ];
  }

  /// 将分步思考与工具调用展平为竖向时间线节点，保持时间先后顺序。
  List<_TimelineNode> _buildTimelineNodes(List<_RenderedJournalStep> steps) {
    final nodes = <_TimelineNode>[];
    for (final step in steps) {
      if (step.thinking.isNotEmpty) {
        if (step.tools.length == 1) {
          final tool = step.tools.first;
          nodes.add(
            _TimelineNode(
              title: tool.label,
              detail: tool.detail,
              body: step.thinking,
              status: tool.status,
            ),
          );
          continue;
        }
        nodes.add(
          _TimelineNode(
            body: step.thinking,
            status: widget.isStreaming ? 'running' : 'done',
          ),
        );
      }
      for (final tool in step.tools) {
        nodes.add(
          _TimelineNode(
            title: tool.label,
            detail: tool.detail,
            status: tool.status,
          ),
        );
      }
    }
    return nodes;
  }

  String _inlineSummaryText(
    List<_JournalToolStep> tools,
    bool hasThinking,
    String effectiveThinking,
  ) {
    if (widget.isStreaming) {
      final running = tools.where((t) => t.status == 'running').toList(growable: false);
      if (running.isNotEmpty) {
        return '正在${running.last.label}…';
      }
      if (hasThinking) {
        return _lockedStreamingPhrase ??
            TurnJournalCard.pickPhrase(effectiveThinking, isStreaming: true);
      }
      return '翻看手账…';
    }

    final finishedPhrase = hasThinking
        ? TurnJournalCard.pickPhrase(effectiveThinking, isStreaming: false)
        : '';
    final timePrefix = (_elapsedSec != null && _elapsedSec! > 0)
        ? (finishedPhrase.isNotEmpty
            ? '$finishedPhrase · ${_elapsedSec!}s'
            : '思考了 $_elapsedSec 秒')
        : finishedPhrase;

    if (tools.isEmpty) {
      return timePrefix.isNotEmpty ? timePrefix : '思考过程';
    }
    final firstLabel = tools.first.label;
    final toolPart = tools.length == 1 ? firstLabel : '$firstLabel 等 ${tools.length} 步';
    if (timePrefix.isEmpty) return toolPart;
    return '$timePrefix · $toolPart';
  }

  String _sheetTitle(
    List<_JournalToolStep> tools,
    bool hasThinking,
    String effectiveThinking,
  ) {
    if (widget.isStreaming) {
      if (hasThinking) {
        return _lockedStreamingPhrase ??
            TurnJournalCard.pickPhrase(effectiveThinking, isStreaming: true);
      }
      return '执行步骤';
    }
    if (_elapsedSec != null && _elapsedSec! > 0) {
      return '思考了 $_elapsedSec 秒';
    }
    if (hasThinking && tools.isNotEmpty) {
      return '思考与步骤（${tools.length} 步）';
    }
    if (tools.isNotEmpty) {
      return '执行步骤（${tools.length} 步）';
    }
    return TurnJournalCard.pickPhrase(effectiveThinking, isStreaming: false);
  }

  void _openDetailModal(
    BuildContext context, {
    required String title,
    required List<_TimelineNode> nodes,
  }) {
    final bridge = widget.translationBridge ?? NativeTranslationBridge.instance;
    final isWide = MediaQuery.sizeOf(context).width >= 720;
    if (isWide) {
      showDialog<void>(
        context: context,
        builder: (dialogCtx) {
          final colors = dialogCtx.colors;
          final maxH = MediaQuery.sizeOf(dialogCtx).height * 0.72;
          return Dialog(
            backgroundColor: colors.letterSurface,
            surfaceTintColor: Colors.transparent,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(20),
              side: BorderSide(color: colors.hairline),
            ),
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: 540, maxHeight: maxH),
              child: _JournalDetailContent(
                title: title,
                nodes: nodes,
                showDragHandle: false,
                translationBridge: bridge,
                onClose: () => Navigator.of(dialogCtx).pop(),
              ),
            ),
          );
        },
      );
      return;
    }

    final outerColors = context.colors;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: outerColors.letterSurface,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
        side: BorderSide(color: outerColors.hairline),
      ),
      builder: (sheetCtx) {
        final maxH = MediaQuery.sizeOf(sheetCtx).height * 0.78;
        return ConstrainedBox(
          constraints: BoxConstraints(maxHeight: maxH),
          child: SafeArea(
            top: false,
            child: _JournalDetailContent(
              title: title,
              nodes: nodes,
              showDragHandle: true,
              translationBridge: bridge,
              onClose: () => Navigator.of(sheetCtx).pop(),
            ),
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final renderedSteps = _collectRenderedSteps();
    final allTools = _collectAllTools();
    final effectiveThinking = _effectiveThinkingText();
    final hasThinking = renderedSteps.any((s) => s.thinking.isNotEmpty) ||
        effectiveThinking.isNotEmpty;
    if (!hasThinking && allTools.isEmpty && renderedSteps.isEmpty) {
      return const SizedBox.shrink();
    }

    final colors = context.colors;
    final nodes = _buildTimelineNodes(renderedSteps);
    final summaryText = _inlineSummaryText(allTools, hasThinking, effectiveThinking);
    final title = _sheetTitle(allTools, hasThinking, effectiveThinking);
    final hasRunningTool =
        widget.isStreaming && allTools.any((t) => t.status == 'running');
    final latestSnippet = (widget.isStreaming && hasThinking && !hasRunningTool)
        ? TurnJournalCard.extractLatestSnippet(effectiveThinking)
        : '';
    if (latestSnippet.isNotEmpty) {
      _scheduleTickerScrollToEnd(latestSnippet);
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: InkWell(
        key: const Key('thinking_toggle'),
        borderRadius: BorderRadius.circular(8),
        onTap: () => _openDetailModal(context, title: title, nodes: nodes),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 3),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                widget.isStreaming
                    ? PhosphorIconsLight.circleDashed
                    : PhosphorIconsLight.clock,
                size: 14.5,
                color: colors.inkQuiet,
              ),
              const SizedBox(width: 6),
              Flexible(
                flex: latestSnippet.isNotEmpty ? 0 : 1,
                child: Text(
                  summaryText,
                  style: TextStyle(
                    fontSize: 13,
                    color: colors.inkQuiet,
                    height: 1.35,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (latestSnippet.isNotEmpty) ...[
                const SizedBox(width: 8),
                Flexible(
                  child: IgnorePointer(
                    child: SingleChildScrollView(
                      key: const Key('thinking_stream_ticker'),
                      controller: _tickerScrollController,
                      scrollDirection: Axis.horizontal,
                      physics: const NeverScrollableScrollPhysics(),
                      child: Text(
                        '“$latestSnippet”',
                        maxLines: 1,
                        softWrap: false,
                        style: PsyberTheme.editorialSerif.copyWith(
                          fontSize: 11.5,
                          fontStyle: FontStyle.italic,
                          color: colors.inkFaint,
                          height: 1.35,
                        ),
                      ),
                    ),
                  ),
                ),
              ],
              const SizedBox(width: 4),
              Icon(
                PhosphorIconsLight.caretRight,
                size: 13,
                color: colors.inkFaint,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _JournalDetailContent extends StatefulWidget {
  const _JournalDetailContent({
    required this.title,
    required this.nodes,
    required this.showDragHandle,
    required this.translationBridge,
    required this.onClose,
  });

  final String title;
  final List<_TimelineNode> nodes;
  final bool showDragHandle;
  final TranslationBridge translationBridge;
  final VoidCallback onClose;

  @override
  State<_JournalDetailContent> createState() => _JournalDetailContentState();
}

class _JournalDetailContentState extends State<_JournalDetailContent> {
  int? _expandedIndex;

  // 按节点下标记录本地翻译态，支持原地无缝切换「译文 / 原文」。
  final Map<int, String> _translatedBodies = <int, String>{};
  final Set<int> _showingTranslated = <int>{};
  final Set<int> _translatingIndices = <int>{};
  final Map<int, String> _translationErrors = <int, String>{};

  bool get _isPureThinking =>
      widget.nodes.length == 1 &&
      (widget.nodes.first.title == null || widget.nodes.first.title!.isEmpty) &&
      widget.nodes.first.body != null &&
      widget.nodes.first.body!.isNotEmpty;

  Future<void> _toggleTranslateNode(int index, String sourceText) async {
    if (_translatingIndices.contains(index)) return;

    // 已在展示译文 -> 切回原文
    if (_showingTranslated.contains(index)) {
      setState(() {
        _showingTranslated.remove(index);
        _translationErrors.remove(index);
      });
      return;
    }

    // 已有译文缓存 -> 秒切回译文
    if (_translatedBodies.containsKey(index)) {
      setState(() {
        _showingTranslated.add(index);
        _translationErrors.remove(index);
      });
      return;
    }

    setState(() {
      _translatingIndices.add(index);
      _translationErrors.remove(index);
    });

    try {
      final translated = await widget.translationBridge.translate(sourceText);
      if (!mounted) return;
      setState(() {
        _translatingIndices.remove(index);
        _translatedBodies[index] = translated;
        _showingTranslated.add(index);
      });
    } on TranslationFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _translatingIndices.remove(index);
        _translationErrors[index] = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _translatingIndices.remove(index);
        _translationErrors[index] = '系统翻译暂时不可用，请稍后再试';
      });
    }
  }

  Widget _buildTranslateChip({
    required Key key,
    required bool isTranslating,
    required bool isShowingTranslated,
    required VoidCallback onTap,
    bool compact = false,
  }) {
    final colors = context.colors;
    return Material(
      color: isShowingTranslated
          ? colors.accent.withValues(alpha: 0.12)
          : colors.mineralCanvas,
      shape: StadiumBorder(
        side: BorderSide(
          color: isShowingTranslated
              ? colors.accent.withValues(alpha: 0.45)
              : colors.hairline,
        ),
      ),
      child: InkWell(
        key: key,
        customBorder: const StadiumBorder(),
        onTap: isTranslating ? null : onTap,
        child: Padding(
          padding: EdgeInsets.symmetric(
            horizontal: compact ? 8 : 10,
            vertical: compact ? 3 : 5,
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (isTranslating)
                SizedBox(
                  width: compact ? 11 : 12,
                  height: compact ? 11 : 12,
                  child: CircularProgressIndicator(
                    strokeWidth: 1.5,
                    color: colors.inkQuiet,
                  ),
                )
              else
                Icon(
                  PhosphorIconsLight.translate,
                  size: compact ? 12.5 : 13.5,
                  color: isShowingTranslated ? colors.accent : colors.inkQuiet,
                ),
              const SizedBox(width: 4),
              Text(
                isTranslating
                    ? '翻译中'
                    : (isShowingTranslated ? '原文' : '翻译'),
                style: TextStyle(
                  fontSize: compact ? 11.5 : 12,
                  fontWeight: FontWeight.w500,
                  color: isShowingTranslated ? colors.accent : colors.inkDeep,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final firstBodyIndex =
        widget.nodes.indexWhere((n) => n.body != null && n.body!.isNotEmpty);
    final pureShowingTranslated = _isPureThinking && _showingTranslated.contains(0);
    final pureTranslating = _isPureThinking && _translatingIndices.contains(0);
    final pureError = _isPureThinking ? _translationErrors[0] : null;
    final pureText = _isPureThinking
        ? (pureShowingTranslated
            ? (_translatedBodies[0] ?? widget.nodes.first.body!)
            : widget.nodes.first.body!)
        : '';

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (widget.showDragHandle)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(
                  color: colors.hairline,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
          ),
        Padding(
          padding: EdgeInsets.fromLTRB(16, widget.showDragHandle ? 12 : 16, 16, 12),
          child: Row(
            children: [
              Material(
                color: colors.mineralCanvas,
                shape: CircleBorder(side: BorderSide(color: colors.hairline)),
                child: InkWell(
                  customBorder: const CircleBorder(),
                  onTap: widget.onClose,
                  child: SizedBox(
                    width: 32,
                    height: 32,
                    child: Icon(
                      PhosphorIconsLight.x,
                      size: 15,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
              ),
              Expanded(
                child: Text(
                  widget.title,
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    fontSize: 15.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (_isPureThinking)
                _buildTranslateChip(
                  key: const Key('thinking_translate_button'),
                  isTranslating: pureTranslating,
                  isShowingTranslated: pureShowingTranslated,
                  onTap: () => unawaited(
                    _toggleTranslateNode(0, widget.nodes.first.body!),
                  ),
                )
              else
                const SizedBox(width: 32),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline.withValues(alpha: 0.7)),
        if (pureError != null)
          Container(
            key: const Key('thinking_translate_error'),
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
            color: colors.mineralCanvas,
            child: Text(
              pureError,
              style: TextStyle(
                fontSize: 12,
                color: colors.inkQuiet,
                height: 1.4,
              ),
            ),
          ),
        Flexible(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(20, 18, 20, 24),
            child: _isPureThinking
                ? Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (pureShowingTranslated)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: Text(
                            '已由 Apple 本地翻译',
                            key: const Key('thinking_translated_badge'),
                            style: TextStyle(
                              fontSize: 11.5,
                              color: colors.inkFaint,
                            ),
                          ),
                        ),
                      // Avoid SelectableText in-place text updates: Flutter 3.50.x macOS
                      // crashes with -[AXPlatformNodeCocoa startEditing] (flutter#196761)
                      // when AX is attached and a read-only textField node emits VALUE_CHANGED.
                      SelectionArea(
                        key: ValueKey('thinking_pure_sel_${pureShowingTranslated ? 'tr' : 'src'}'),
                        child: RichMessageText(
                          key: const Key('thinking_body'),
                          text: pureText,
                          selectable: false,
                          baseStyle: TextStyle(
                            fontSize: 13.5,
                            height: 1.68,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                    ],
                  )
                : Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      for (var i = 0; i < widget.nodes.length; i++)
                        _TimelineStepRow(
                          node: widget.nodes[i],
                          isLast: i == widget.nodes.length - 1,
                          expanded: _expandedIndex == i,
                          onToggleExpand: () {
                            setState(() {
                              _expandedIndex = (_expandedIndex == i) ? null : i;
                            });
                          },
                          translatedBody: _translatedBodies[i],
                          showingTranslated: _showingTranslated.contains(i),
                          translating: _translatingIndices.contains(i),
                          translationError: _translationErrors[i],
                          onToggleTranslate: (widget.nodes[i].body != null &&
                                  widget.nodes[i].body!.isNotEmpty)
                              ? () => unawaited(
                                    _toggleTranslateNode(i, widget.nodes[i].body!),
                                  )
                              : null,
                          translateButtonKey: i == firstBodyIndex
                              ? const Key('thinking_translate_button')
                              : Key('thinking_translate_button_$i'),
                          bodyKey: i == firstBodyIndex
                              ? const Key('thinking_body')
                              : Key('thinking_body_$i'),
                        ),
                    ],
                  ),
          ),
        ),
      ],
    );
  }
}

class _TimelineStepRow extends StatelessWidget {
  const _TimelineStepRow({
    required this.node,
    required this.isLast,
    required this.expanded,
    required this.onToggleExpand,
    this.translatedBody,
    this.showingTranslated = false,
    this.translating = false,
    this.translationError,
    this.onToggleTranslate,
    this.translateButtonKey,
    this.bodyKey,
  });

  final _TimelineNode node;
  final bool isLast;
  final bool expanded;
  final VoidCallback onToggleExpand;
  final String? translatedBody;
  final bool showingTranslated;
  final bool translating;
  final String? translationError;
  final VoidCallback? onToggleTranslate;
  final Key? translateButtonKey;
  final Key? bodyKey;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final hasTitle = node.title != null && node.title!.isNotEmpty;
    final hasBody = node.body != null && node.body!.isNotEmpty;
    final displayBody = (showingTranslated && translatedBody != null)
        ? translatedBody!
        : (node.body ?? '');
    final dotColor = switch (node.status) {
      'error' => colors.dangerInk,
      'running' => colors.accent,
      _ => colors.inkQuiet,
    };

    return Stack(
      children: [
        if (!isLast)
          Positioned(
            left: 9.25,
            top: 18,
            bottom: 2,
            child: Container(
              width: 1.5,
              color: colors.hairline,
            ),
          ),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(
              width: 20,
              child: Padding(
                padding: const EdgeInsets.only(top: 7),
                child: Center(
                  child: Container(
                    width: 7,
                    height: 7,
                    decoration: BoxDecoration(
                      color: dotColor,
                      shape: BoxShape.circle,
                    ),
                  ),
                ),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Padding(
                padding: EdgeInsets.only(bottom: isLast ? 0 : 18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (hasTitle)
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.baseline,
                        textBaseline: TextBaseline.alphabetic,
                        children: [
                          Flexible(
                            child: Text(
                              node.title!,
                              style: TextStyle(
                                fontSize: 14.5,
                                height: 1.45,
                                fontWeight: FontWeight.w500,
                                color: colors.inkDeep,
                              ),
                            ),
                          ),
                          if (node.status == 'running' || node.status == 'error') ...[
                            const SizedBox(width: 6),
                            Text(
                              node.status == 'running' ? '进行中' : '未成',
                              style: TextStyle(
                                fontSize: 11.5,
                                color: node.status == 'error'
                                    ? colors.dangerInk
                                    : colors.inkQuiet,
                              ),
                            ),
                          ],
                        ],
                      ),
                    if (node.detail != null && node.detail!.trim().isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 3),
                        child: Text(
                          node.detail!,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.45,
                            color: colors.inkQuiet,
                          ),
                        ),
                      ),
                    if (hasBody) ...[
                      if (hasTitle) const SizedBox(height: 4),
                      Row(
                        children: [
                          InkWell(
                            borderRadius: BorderRadius.circular(6),
                            onTap: onToggleExpand,
                            child: Padding(
                              padding: hasTitle
                                  ? const EdgeInsets.symmetric(vertical: 2)
                                  : EdgeInsets.zero,
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Text(
                                    expanded
                                        ? '收起思考'
                                        : (hasTitle ? '查看思考' : '思考片段'),
                                    style: hasTitle
                                        ? TextStyle(
                                            fontSize: 12.5,
                                            color: colors.inkQuiet,
                                            fontWeight: FontWeight.w500,
                                          )
                                        : TextStyle(
                                            fontSize: 14.5,
                                            height: 1.45,
                                            fontWeight: FontWeight.w500,
                                            color: colors.inkDeep,
                                          ),
                                  ),
                                  SizedBox(width: hasTitle ? 3 : 5),
                                  Icon(
                                    expanded
                                        ? PhosphorIconsLight.caretUp
                                        : PhosphorIconsLight.caretDown,
                                    size: hasTitle ? 12.5 : 14,
                                    color: hasTitle ? colors.inkFaint : colors.inkQuiet,
                                  ),
                                ],
                              ),
                            ),
                          ),
                          if (expanded && onToggleTranslate != null) ...[
                            const Spacer(),
                            InkWell(
                              key: translateButtonKey,
                              borderRadius: BorderRadius.circular(999),
                              onTap: translating ? null : onToggleTranslate,
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 6,
                                  vertical: 2,
                                ),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    if (translating)
                                      SizedBox(
                                        width: 11,
                                        height: 11,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 1.5,
                                          color: colors.inkQuiet,
                                        ),
                                      )
                                    else
                                      Icon(
                                        PhosphorIconsLight.translate,
                                        size: 12.5,
                                        color: showingTranslated
                                            ? colors.accent
                                            : colors.inkQuiet,
                                      ),
                                    const SizedBox(width: 3),
                                    Text(
                                      translating
                                          ? '翻译中'
                                          : (showingTranslated ? '原文' : '翻译'),
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        fontWeight: FontWeight.w500,
                                        color: showingTranslated
                                            ? colors.accent
                                            : colors.inkQuiet,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                      if (expanded && translationError != null)
                        Padding(
                          padding: const EdgeInsets.only(top: 4),
                          child: Text(
                            translationError!,
                            style: TextStyle(
                              fontSize: 11.5,
                              color: colors.inkQuiet,
                            ),
                          ),
                        ),
                      AnimatedSize(
                        duration: const Duration(milliseconds: 160),
                        curve: Curves.easeOutCubic,
                        alignment: Alignment.topCenter,
                        child: expanded
                            ? Container(
                                key: bodyKey,
                                width: double.infinity,
                                margin: const EdgeInsets.only(top: 6),
                                constraints: const BoxConstraints(maxHeight: 220),
                                decoration: BoxDecoration(
                                  color: colors.mineralCanvas,
                                  borderRadius: BorderRadius.circular(10),
                                  border: Border.all(
                                    color: colors.hairline.withValues(alpha: 0.85),
                                  ),
                                ),
                                child: SingleChildScrollView(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 12,
                                    vertical: 10,
                                  ),
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      if (showingTranslated)
                                        Padding(
                                          padding: const EdgeInsets.only(bottom: 6),
                                          child: Text(
                                            '已由 Apple 本地翻译',
                                            style: TextStyle(
                                              fontSize: 11,
                                              color: colors.inkFaint,
                                            ),
                                          ),
                                        ),
                                      // Match pure-thinking workaround for flutter#196761 on macOS AX.
                                      SelectionArea(
                                        key: ValueKey('thinking_step_sel_${showingTranslated ? 'tr' : 'src'}'),
                                        child: RichMessageText(
                                          text: displayBody,
                                          selectable: false,
                                          baseStyle: TextStyle(
                                            fontSize: 13,
                                            height: 1.62,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              )
                            : const SizedBox.shrink(),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

class _TimelineNode {
  const _TimelineNode({
    this.title,
    this.detail,
    this.body,
    this.status = 'done',
  });

  final String? title;
  final String? detail;
  final String? body;
  final String status;
}

class _RenderedJournalStep {
  const _RenderedJournalStep({required this.thinking, required this.tools});
  final String thinking;
  final List<_JournalToolStep> tools;
}

class _JournalToolStep {
  const _JournalToolStep({
    required this.label,
    required this.status,
    this.detail,
  });
  final String label;
  final String status;
  final String? detail;
}

/// 主动电脑声音聆听（`listen_system_audio`）或全曲听歌回放（`music_listen`）独立卡片：
/// - `listen_system_audio` 永不折叠进手账卡，清晰展示理由、状态与可回放音频；
/// - 支持内联播放已落盘的 `/api/v1/media/<hash>` 原声片段。
class AudioToolCard extends StatefulWidget {
  const AudioToolCard({
    super.key,
    required this.label,
    this.reason,
    this.audioUrl,
    this.durationSec,
    this.profile,
    this.isRunning = false,
    this.isMusicTrack = false,
    this.voiceBridge,
  });

  final String label;
  final String? reason;
  final String? audioUrl;
  final int? durationSec;
  final ConnectionProfile? profile;
  final bool isRunning;
  final bool isMusicTrack;
  final VoiceBridge? voiceBridge;

  @override
  State<AudioToolCard> createState() => _AudioToolCardState();
}

class _AudioToolCardState extends State<AudioToolCard> {
  bool _loading = false;

  VoiceBridge get _bridge => widget.voiceBridge ?? NativeVoiceBridge.instance;

  String _formatDur(int? sec) {
    if (sec == null || sec <= 0) return '';
    final m = sec ~/ 60;
    final s = (sec % 60).toString().padLeft(2, '0');
    return m > 0 ? '$m:$s' : '${sec}s';
  }

  Future<void> _togglePlay(bool isPlaying) async {
    final url = widget.audioUrl?.trim();
    final profile = widget.profile;
    if (_loading || url == null || url.isEmpty || profile == null) return;
    if (isPlaying) {
      await _bridge.stopAudio();
      return;
    }
    if (!_bridge.isSupported) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(
          const SnackBar(
            content: Text('当前平台暂不支持音频回放'),
            duration: Duration(seconds: 2),
          ),
        );
      return;
    }
    setState(() => _loading = true);
    try {
      await _bridge.playAudio(
        id: url,
        url: profile.resolveMediaUrl(url),
        token: profile.token,
      );
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context)
          ..hideCurrentSnackBar()
          ..showSnackBar(
            const SnackBar(
              content: Text('音频回放失败，请检查网络连接'),
              duration: Duration(seconds: 2),
            ),
          );
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final audioUrl = widget.audioUrl?.trim();
    final canPlay = !widget.isRunning &&
        audioUrl != null &&
        audioUrl.isNotEmpty &&
        widget.profile != null;
    final durText = _formatDur(widget.durationSec);

    return ValueListenableBuilder<VoicePlaybackState?>(
      valueListenable: _bridge.playbackNotifier,
      builder: (context, playback, _) {
        final isPlaying = canPlay && playback != null && playback.id == audioUrl && playback.playing;
        return Container(
          margin: const EdgeInsets.only(bottom: 8),
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          decoration: BoxDecoration(
            color: colors.celadonWash.withValues(alpha: 0.6),
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: colors.hairline),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                widget.isMusicTrack
                    ? PhosphorIconsLight.headphones
                    : PhosphorIconsLight.waveform,
                size: 15,
                color: colors.thresholdAmber,
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      widget.isRunning
                          ? (widget.isMusicTrack ? '正在戴耳机听歌…' : '正在凑过来听电脑声音…')
                          : widget.label,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                        color: colors.inkDeep,
                      ),
                    ),
                    if (widget.reason != null && widget.reason!.trim().isNotEmpty)
                      Text(
                        '理由：${widget.reason!.trim()}',
                        style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                      ),
                  ],
                ),
              ),
              if (canPlay) ...[
                const SizedBox(width: 10),
                InkWell(
                  key: Key('audio_tool_play_$audioUrl'),
                  borderRadius: BorderRadius.circular(14),
                  onTap: () => unawaited(_togglePlay(isPlaying)),
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                    decoration: BoxDecoration(
                      color: isPlaying
                          ? colors.thresholdAmber.withValues(alpha: 0.16)
                          : colors.mineralCanvas.withValues(alpha: 0.9),
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (_loading)
                          SizedBox(
                            width: 12,
                            height: 12,
                            child: CircularProgressIndicator(
                              strokeWidth: 1.5,
                              color: colors.thresholdAmber,
                            ),
                          )
                        else
                          Icon(
                            isPlaying ? PhosphorIconsFill.stop : PhosphorIconsFill.play,
                            size: 12,
                            color: colors.thresholdAmber,
                          ),
                        const SizedBox(width: 4),
                        Text(
                          isPlaying
                              ? '停止'
                              : (durText.isNotEmpty ? '回听 $durText' : '回听'),
                          style: TextStyle(
                            fontSize: 11,
                            color: colors.inkDeep,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ],
          ),
        );
      },
    );
  }
}

/// 隐私敏感工具（look_at_screen）独立卡片：永不混入聚合折叠卡，保障用户知情权。
class ScreenToolCard extends StatelessWidget {
  const ScreenToolCard({
    super.key,
    required this.label,
    this.reason,
    this.screenshotUrl,
    this.profile,
    this.isRunning = false,
  });

  final String label;
  final String? reason;
  final String? screenshotUrl;
  final ConnectionProfile? profile;
  final bool isRunning;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: colors.celadonWash.withValues(alpha: 0.6),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairline),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(
            PhosphorIconsLight.monitor,
            size: 15,
            color: colors.thresholdAmber,
          ),
          const SizedBox(width: 8),
          Flexible(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  isRunning ? '正在看一眼你的屏幕…' : label,
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w500,
                    color: colors.inkDeep,
                  ),
                ),
                if (reason != null && reason!.trim().isNotEmpty)
                  Text(
                    '理由：$reason',
                    style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                  ),
              ],
            ),
          ),
          if (!isRunning &&
              screenshotUrl != null &&
              screenshotUrl!.isNotEmpty &&
              profile != null) ...[
            const SizedBox(width: 10),
            ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: Image.network(
                profile!.resolveMediaUrl(screenshotUrl!),
                headers: {'Authorization': 'Bearer ${profile!.token}'},
                width: 44,
                height: 30,
                fit: BoxFit.cover,
                errorBuilder: (_, __, ___) => const SizedBox.shrink(),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
