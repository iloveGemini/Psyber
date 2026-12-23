import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../shared/theme.dart';

/// 原生 ask_user 交互卡片：
/// - 支持 single_choice / multi_choice / text / confirm / sensitive_fill；
/// - 当 sensitive == true 时启用「安全盲填」模式：密文输入、显式安全徽标、提交后立刻清空内存文本，
///   后端直接转发至本机浏览器输入框，绝不经过大模型或落盘。
class AskUserCard extends StatefulWidget {
  const AskUserCard({
    super.key,
    required this.ask,
    required this.onSubmit,
    required this.onCancel,
    this.compact = false,
  });

  final PendingAskUser ask;
  final Future<bool> Function({
    List<String>? selectedOptions,
    String? text,
  }) onSubmit;
  final Future<bool> Function() onCancel;
  final bool compact;

  @override
  State<AskUserCard> createState() => _AskUserCardState();
}

class _AskUserCardState extends State<AskUserCard> {
  final TextEditingController _textController = TextEditingController();
  final Set<String> _selectedIds = <String>{};
  bool _obscureText = true;
  bool _submitting = false;
  String? _submitError;

  bool get _isSensitive => widget.ask.isSensitive;

  @override
  void initState() {
    super.initState();
    _obscureText = _isSensitive;
  }

  @override
  void didUpdateWidget(covariant AskUserCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.ask.askId != widget.ask.askId) {
      _textController.clear();
      _selectedIds.clear();
      _obscureText = _isSensitive;
      _submitting = false;
      _submitError = null;
    }
  }

  @override
  void dispose() {
    _textController.clear();
    _textController.dispose();
    super.dispose();
  }

  bool get _isChoiceKind =>
      widget.ask.kind == 'single_choice' || widget.ask.kind == 'multi_choice';

  bool get _isMultiChoice => widget.ask.kind == 'multi_choice';

  bool get _isConfirmKind => widget.ask.kind == 'confirm';

  bool get _showTextInput =>
      _isSensitive ||
      widget.ask.kind == 'text' ||
      widget.ask.allowCustomText;

  bool get _canSubmit {
    if (_submitting) return false;
    if (_isConfirmKind) return true;
    final trimmed = _textController.text.trim();
    if (_isSensitive) {
      return _textController.text.isNotEmpty;
    }
    if (widget.ask.kind == 'text') {
      return trimmed.isNotEmpty;
    }
    if (_isChoiceKind) {
      if (_selectedIds.isNotEmpty) return true;
      if (widget.ask.allowCustomText && trimmed.isNotEmpty) return true;
      return false;
    }
    return trimmed.isNotEmpty || _selectedIds.isNotEmpty;
  }

  void _toggleOption(String id) {
    setState(() {
      _submitError = null;
      if (_isMultiChoice) {
        if (!_selectedIds.remove(id)) {
          _selectedIds.add(id);
        }
      } else {
        if (_selectedIds.contains(id)) {
          _selectedIds.clear();
        } else {
          _selectedIds
            ..clear()
            ..add(id);
        }
      }
    });
  }

  String _buildBlindFillBannerText(AskUserBrowserFillView? fill) {
    if (fill == null) {
      return '安全盲填 · 内容仅直达本机浏览器，不经大模型、不落盘';
    }
    final server = fill.serverId?.trim().isNotEmpty == true
        ? fill.serverId!.trim()
        : 'huashu-chrome';
    final parts = <String>[server];
    if (fill.tabId != null) {
      parts.add('标签页 ${fill.tabId}');
    }
    if (fill.ref.trim().isNotEmpty) {
      parts.add('元素 ${fill.ref.trim()}');
    }
    if (fill.fieldLabel?.trim().isNotEmpty == true) {
      parts.add(fill.fieldLabel!.trim());
    }
    return '安全盲填 · 目标：${parts.join(' · ')}，仅直达本机浏览器，不经大模型、不落盘';
  }

  Future<void> _handleSubmit() async {
    if (!_canSubmit) return;
    final isSensitive = _isSensitive;
    setState(() {
      _submitting = true;
      _submitError = null;
    });
    final rawText = isSensitive
        ? _textController.text
        : _textController.text.trim();
    final selected = _selectedIds.isEmpty ? null : _selectedIds.toList();
    if (isSensitive) {
      _textController.clear();
    }
    final ok = await widget.onSubmit(
      selectedOptions: selected,
      text: rawText.isEmpty ? null : rawText,
    );
    if (!mounted || ok) return;
    setState(() {
      _submitting = false;
      _submitError = isSensitive
          ? '提交失败，请检查网络后重新输入或取消'
          : '提交失败，请检查网络后重试或取消';
    });
  }

  Future<void> _handleCancel() async {
    if (_submitting) return;
    final isSensitive = _isSensitive;
    setState(() {
      _submitting = true;
      _submitError = null;
    });
    if (isSensitive) {
      _textController.clear();
    }
    final ok = await widget.onCancel();
    if (!mounted || ok) return;
    setState(() {
      _submitting = false;
      _submitError = '取消失败，请检查网络后重试';
    });
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final ask = widget.ask;
    final isSensitive = _isSensitive;
    final submitLabel = ask.confirmLabel?.trim().isNotEmpty == true
        ? ask.confirmLabel!.trim()
        : (isSensitive
            ? (ask.browserFill?.pressEnter == true ? '安全盲填并提交' : '安全盲填到浏览器')
            : (_isConfirmKind ? '我已完成' : '提交回复'));

    final bgColor = isSensitive
        ? colors.accentSoft.withValues(alpha: 0.96)
        : colors.letterSurface;
    final borderColor = isSensitive ? colors.accentBorder : colors.hairline;

    return Padding(
      padding: widget.compact
          ? const EdgeInsets.fromLTRB(10, 6, 10, 4)
          : const EdgeInsets.fromLTRB(16, 0, 16, 8),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: PsyberTheme.readingMaxWidth),
          child: Container(
            key: const Key('ask_user_card'),
            padding: EdgeInsets.all(widget.compact ? 11 : 14),
            decoration: BoxDecoration(
              color: bgColor,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: borderColor),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Icon(
                      isSensitive
                          ? PhosphorIconsLight.shieldCheck
                          : PhosphorIconsLight.chatCircleDots,
                      size: 16,
                      color: colors.inkDeep,
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        ask.title.isNotEmpty
                            ? ask.title
                            : (isSensitive ? '需要安全盲填' : '需要你的回复'),
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                    ),
                    if (isSensitive)
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 7,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          color: colors.mineralCanvas.withValues(alpha: 0.72),
                          borderRadius: BorderRadius.circular(999),
                          border: Border.all(color: colors.accentBorder),
                        ),
                        child: Text(
                          '安全盲填',
                          style: TextStyle(
                            fontSize: 10.5,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                  ],
                ),
                if (ask.description != null &&
                    ask.description!.trim().isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    ask.description!.trim(),
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.45,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
                if (isSensitive) ...[
                  const SizedBox(height: 8),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 10,
                      vertical: 7,
                    ),
                    decoration: BoxDecoration(
                      color: colors.mineralCanvas.withValues(alpha: 0.65),
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Padding(
                          padding: const EdgeInsets.only(top: 1),
                          child: Icon(
                            PhosphorIconsLight.lockSimple,
                            size: 13,
                            color: colors.inkQuiet,
                          ),
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            _buildBlindFillBannerText(ask.browserFill),
                            key: const Key('ask_user_sensitive_target'),
                            style: TextStyle(
                              fontSize: 11.5,
                              height: 1.35,
                              color: colors.inkQuiet,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                if (_isChoiceKind && ask.options.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      for (final opt in ask.options)
                        _OptionChip(
                          option: opt,
                          selected: _selectedIds.contains(opt.id),
                          multi: _isMultiChoice,
                          onTap: () => _toggleOption(opt.id),
                        ),
                    ],
                  ),
                ],
                if (_showTextInput) ...[
                  const SizedBox(height: 10),
                  TextField(
                    key: const Key('ask_user_text_field'),
                    controller: _textController,
                    keyboardType:
                        isSensitive ? TextInputType.visiblePassword : null,
                    obscureText: isSensitive && _obscureText,
                    enableSuggestions: !isSensitive,
                    autocorrect: !isSensitive,
                    maxLines: isSensitive ? 1 : 3,
                    minLines: 1,
                    style: TextStyle(fontSize: 13, color: colors.inkDeep),
                    onChanged: (_) => setState(() => _submitError = null),
                    onSubmitted:
                        isSensitive ? (_) => unawaited(_handleSubmit()) : null,
                    decoration: InputDecoration(
                      isDense: true,
                      hintText: ask.placeholder?.trim().isNotEmpty == true
                          ? ask.placeholder!.trim()
                          : (isSensitive ? '请输入密码或验证码…' : '输入你的回复…'),
                      hintStyle: TextStyle(
                        fontSize: 12.5,
                        color: colors.inkFaint,
                      ),
                      filled: true,
                      fillColor: colors.mineralCanvas,
                      contentPadding: const EdgeInsets.symmetric(
                        horizontal: 11,
                        vertical: 10,
                      ),
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(10),
                        borderSide: BorderSide(color: colors.hairline),
                      ),
                      enabledBorder: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(10),
                        borderSide: BorderSide(color: colors.hairline),
                      ),
                      focusedBorder: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(10),
                        borderSide: BorderSide(color: colors.accentBorder),
                      ),
                      suffixIcon: isSensitive
                          ? IconButton(
                              tooltip: _obscureText ? '显示内容' : '隐藏内容',
                              icon: Icon(
                                _obscureText
                                    ? PhosphorIconsLight.eye
                                    : PhosphorIconsLight.eyeSlash,
                                size: 17,
                                color: colors.inkQuiet,
                              ),
                              onPressed: () =>
                                  setState(() => _obscureText = !_obscureText),
                            )
                          : null,
                    ),
                  ),
                ],
                if (_submitError != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _submitError!,
                    key: const Key('ask_user_submit_error'),
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.dangerInk,
                    ),
                  ),
                ],
                const SizedBox(height: 12),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    TextButton(
                      key: const Key('ask_user_cancel_button'),
                      onPressed:
                          _submitting ? null : () => unawaited(_handleCancel()),
                      child: Text(
                        '取消',
                        style: TextStyle(
                          fontSize: 12.5,
                          color: colors.inkQuiet,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    FilledButton(
                      key: const Key('ask_user_submit_button'),
                      onPressed:
                          _canSubmit ? () => unawaited(_handleSubmit()) : null,
                      child: Text(
                        submitLabel,
                        style: const TextStyle(fontSize: 12.5),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _OptionChip extends StatelessWidget {
  const _OptionChip({
    required this.option,
    required this.selected,
    required this.multi,
    required this.onTap,
  });

  final AskUserOptionView option;
  final bool selected;
  final bool multi;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Material(
      color: selected ? colors.accentSoft : colors.mineralCanvas,
      borderRadius: BorderRadius.circular(10),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: selected ? colors.accentBorder : colors.hairline,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                multi
                    ? (selected
                        ? PhosphorIconsLight.checkSquare
                        : PhosphorIconsLight.square)
                    : (selected
                        ? PhosphorIconsLight.radioButton
                        : PhosphorIconsLight.circle),
                size: 15,
                color: selected ? colors.inkDeep : colors.inkQuiet,
              ),
              const SizedBox(width: 6),
              Flexible(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      option.label,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight:
                            selected ? FontWeight.w600 : FontWeight.w500,
                        color: colors.inkDeep,
                      ),
                    ),
                    if (option.description != null &&
                        option.description!.trim().isNotEmpty)
                      Text(
                        option.description!.trim(),
                        style: TextStyle(
                          fontSize: 11,
                          color: colors.inkQuiet,
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
