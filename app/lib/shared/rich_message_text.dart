import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../core/models/models.dart';
import 'link_opener.dart';
import 'media_actions.dart';
import 'theme.dart';

final RegExp _inlineMediaTokenPattern = RegExp(
  r'!\[([^\]\n]*)\]\((?:media:|/api/v1/media/)([a-fA-F0-9]{64})\)|\[image:media:([a-fA-F0-9]{64})(?:\|([^\]\n]+))?\]',
);

/// 提取正文中内联嵌入的 `media:<sha256>`（含 Markdown 图片与 `[image:media:<hash>]`）哈希集合，
/// 自动跳过围栏代码块，供书桌/抽屉底部画廊条去重，避免同一张图在正文和底部附件条重复显示。
Set<String> extractInlineMediaHashes(String text) {
  final out = <String>{};
  var inFence = false;
  for (final line in text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')) {
    if (line.trimLeft().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (final m in _inlineMediaTokenPattern.allMatches(line)) {
      final hash = (m.group(2) ?? m.group(3) ?? '').toLowerCase();
      if (hash.length == 64) out.add(hash);
    }
  }
  return out;
}

final RegExp _markdownChecklistTogglePattern = RegExp(
  r'^(\s*[-*]\s+\[)([ xX])(\]\s+.+)$',
);

/// 切换 Markdown 正文中第 [targetIndex] 个任务清单项（0-based），严格跳过围栏代码块，
/// 与 [RichMessageText] 的 `_parseBlocks` 索引规则保持一致。未找到时返回 `null`。
String? toggleMarkdownChecklistItem(String content, int targetIndex) {
  if (targetIndex < 0) return null;
  final lines = content.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  var inFence = false;
  var seen = -1;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].trimLeft().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    final match = _markdownChecklistTogglePattern.firstMatch(lines[i]);
    if (match == null) continue;
    seen += 1;
    if (seen == targetIndex) {
      final nextMark = match.group(2) == ' ' ? 'x' : ' ';
      lines[i] = '${match.group(1)}$nextMark${match.group(3)}';
      return lines.join('\n');
    }
  }
  return null;
}

/// 零第三方依赖的轻量正文渲染器：
/// 支持段落拆分、分隔线、标题、代码块（带一键复制）、引用块、GFM 表格、任务勾选列表（`- [ ]`/`- [x]`）、
/// 加粗、斜体、行内代码、内联本地媒体插画（`![说明](media:<hash>)` / `[image:media:<hash>]`，需传 `mediaProfile`），
/// 以及可点富文本链接（`[标题](https://...)`、裸网址、`psyber://desk/<path>`、`psyber://hub/<id>`），保持文字可选中复制。
class RichMessageText extends StatelessWidget {
  const RichMessageText({
    super.key,
    required this.text,
    this.baseStyle,
    this.selectable = true,
    this.onLinkTap,
    this.mediaProfile,
    this.onToggleChecklistItem,
  });

  final String text;
  final TextStyle? baseStyle;
  final bool selectable;
  final ValueChanged<String>? onLinkTap;
  final ConnectionProfile? mediaProfile;
  final ValueChanged<int>? onToggleChecklistItem;

  Widget _buildRichText(
    String rawText,
    TextStyle style,
    PsyberColors colors,
    ValueChanged<String>? effectiveOnLinkTap, {
    StrutStyle? strutStyle,
    TextAlign textAlign = TextAlign.start,
  }) {
    return _InlineRichText(
      text: rawText,
      baseStyle: style,
      colors: colors,
      strutStyle: strutStyle,
      textAlign: textAlign,
      onLinkTap: effectiveOnLinkTap,
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final effectiveOnLinkTap = onLinkTap ?? PsyberLinkScope.maybeOf(context);
    final style = baseStyle ??
        TextStyle(
          fontSize: 15.5,
          height: 1.72,
          color: colors.inkDeep,
        );
    final strutStyle = StrutStyle(
      fontSize: style.fontSize,
      height: style.height,
      forceStrutHeight: true,
      leadingDistribution: TextLeadingDistribution.even,
    );
    final blocks = _parseBlocks(text);
    final Widget content;
    if (blocks.length == 1 && blocks.first is _ParagraphBlock) {
      content = _buildRichText(
        (blocks.first as _ParagraphBlock).text,
        style,
        colors,
        effectiveOnLinkTap,
        strutStyle: strutStyle,
      );
    } else {
      var sawTable = false;
      var sawChecklist = false;
      content = Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          for (var i = 0; i < blocks.length; i++) ...[
            if (i > 0) SizedBox(height: _blockGap(blocks[i - 1], blocks[i])),
            _buildBlock(
              context,
              blocks[i],
              style,
              strutStyle,
              colors,
              effectiveOnLinkTap,
              blockKey: switch (blocks[i]) {
                _TableBlock() => !sawTable
                    ? () {
                        sawTable = true;
                        return const Key('rich_markdown_table');
                      }()
                    : ValueKey<String>('rich_markdown_table_$i'),
                _ChecklistBlock(:final items) => !sawChecklist
                    ? () {
                        sawChecklist = true;
                        return const Key('rich_markdown_checklist');
                      }()
                    : ValueKey<String>('rich_markdown_checklist_${items.first.checkIndex}'),
                _ => null,
              },
            ),
          ],
        ],
      );
    }

    // Use SelectionArea + Text.rich instead of SelectableText.rich to avoid
    // Flutter 3.50.x macOS crash -[AXPlatformNodeCocoa startEditing] (flutter#196761)
    // triggered by AX clients (e.g. WeChat Input Method) during streaming updates.
    if (selectable) {
      return SelectionArea(child: content);
    }
    return content;
  }

  double _blockGap(_ContentBlock prev, _ContentBlock curr) {
    if (curr is _HeadingBlock) return curr.level <= 2 ? 20 : 16;
    if (prev is _HeadingBlock) return prev.level <= 2 ? 8 : 6;
    if (prev is _DividerBlock || curr is _DividerBlock) return 14;
    if (prev is _CodeBlock || curr is _CodeBlock) return 14;
    if (prev is _QuoteBlock || curr is _QuoteBlock) return 14;
    if (prev is _TableBlock || curr is _TableBlock) return 14;
    if (prev is _ChecklistBlock || curr is _ChecklistBlock) return 12;
    if (prev is _ImageBlock || curr is _ImageBlock) return 12;
    return 14;
  }

  Widget _buildBlock(
    BuildContext context,
    _ContentBlock block,
    TextStyle style,
    StrutStyle strutStyle,
    PsyberColors colors,
    ValueChanged<String>? effectiveOnLinkTap, {
    Key? blockKey,
  }) {
    switch (block) {
      case _DividerBlock():
        return Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Divider(
            height: 1,
            thickness: 1,
            color: colors.hairline.withValues(alpha: 0.85),
          ),
        );
      case _HeadingBlock(:final level, :final text):
        final baseSize = style.fontSize ?? 15.5;
        final headingSize = switch (level) {
          1 => baseSize + 4.0,
          2 => baseSize + 2.5,
          3 => baseSize + 1.0,
          _ => baseSize,
        };
        final headingBase =
            level <= 2 ? style.merge(PsyberTheme.editorialSerif) : style;
        final headingStyle = headingBase.copyWith(
          fontSize: headingSize,
          height: level <= 2 ? 1.38 : 1.44,
          letterSpacing: level == 1 ? -0.2 : (level == 2 ? -0.15 : null),
          fontWeight: FontWeight.w600,
        );
        return _buildRichText(
          text,
          headingStyle,
          colors,
          effectiveOnLinkTap,
        );
      case _CodeBlock(:final language, :final code):
        return _CodeBlockCard(language: language, code: code);
      case _QuoteBlock(:final text):
        final quoteStyle = style.copyWith(
          fontSize: (style.fontSize ?? 15.5) - 0.5,
          height: 1.68,
          color: colors.inkQuiet,
        );
        return Container(
          padding: const EdgeInsets.fromLTRB(13, 7, 10, 7),
          decoration: BoxDecoration(
            color: colors.celadonWash.withValues(alpha: 0.5),
            borderRadius: const BorderRadius.only(
              topRight: Radius.circular(6),
              bottomRight: Radius.circular(6),
            ),
            border: Border(
              left: BorderSide(
                color: colors.hairlineWarm,
                width: 2.5,
              ),
            ),
          ),
          child: _buildRichText(
            text,
            quoteStyle,
            colors,
            effectiveOnLinkTap,
            strutStyle: strutStyle,
          ),
        );
      case _TableBlock(:final headers, :final alignments, :final rows):
        return _buildTableBlock(
          key: blockKey,
          headers: headers,
          alignments: alignments,
          rows: rows,
          style: style,
          colors: colors,
          effectiveOnLinkTap: effectiveOnLinkTap,
        );
      case _ChecklistBlock(:final items):
        return _buildChecklistBlock(
          key: blockKey,
          items: items,
          style: style,
          strutStyle: strutStyle,
          colors: colors,
          effectiveOnLinkTap: effectiveOnLinkTap,
        );
      case _ImageBlock(:final hash, :final caption):
        return _InlineMediaImageCard(
          profile: mediaProfile,
          hash: hash,
          caption: caption,
        );
      case _ParagraphBlock(:final text):
        return _buildRichText(
          text,
          style,
          colors,
          effectiveOnLinkTap,
          strutStyle: strutStyle,
        );
    }
  }

  Widget _buildTableBlock({
    Key? key,
    required List<String> headers,
    required List<TextAlign> alignments,
    required List<List<String>> rows,
    required TextStyle style,
    required PsyberColors colors,
    required ValueChanged<String>? effectiveOnLinkTap,
  }) {
    final colCount = headers.length;
    final cellStyle = style.copyWith(
      fontSize: ((style.fontSize ?? 15.5) - 1.5).clamp(12.0, 15.0),
      height: 1.5,
      fontFeatures: PsyberTheme.tabularFigures,
    );
    final headerStyle = cellStyle.copyWith(
      fontWeight: FontWeight.w600,
      color: colors.inkDeep,
    );
    TextAlign alignFor(int idx) =>
        idx < alignments.length ? alignments[idx] : TextAlign.left;
    Alignment boxAlignFor(int idx) => switch (alignFor(idx)) {
          TextAlign.right => Alignment.centerRight,
          TextAlign.center => Alignment.center,
          _ => Alignment.centerLeft,
        };

    return Container(
      key: key ?? const Key('rich_markdown_table'),
      width: double.infinity,
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairline),
      ),
      clipBehavior: Clip.antiAlias,
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Table(
          defaultColumnWidth: const IntrinsicColumnWidth(),
          defaultVerticalAlignment: TableCellVerticalAlignment.middle,
          border: TableBorder(
            horizontalInside: BorderSide(
              color: colors.hairline.withValues(alpha: 0.75),
              width: 0.8,
            ),
            verticalInside: BorderSide(
              color: colors.hairline.withValues(alpha: 0.55),
              width: 0.8,
            ),
          ),
          children: [
            TableRow(
              decoration: BoxDecoration(
                color: colors.celadonWash.withValues(
                  alpha: colors.isDark ? 0.65 : 0.78,
                ),
              ),
              children: [
                for (var c = 0; c < colCount; c++)
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                    child: Align(
                      alignment: boxAlignFor(c),
                      child: _buildRichText(
                        headers[c],
                        headerStyle,
                        colors,
                        effectiveOnLinkTap,
                        textAlign: alignFor(c),
                      ),
                    ),
                  ),
              ],
            ),
            for (var r = 0; r < rows.length; r++)
              TableRow(
                decoration: r.isOdd
                    ? BoxDecoration(
                        color: colors.mineralCanvas.withValues(alpha: 0.45),
                      )
                    : null,
                children: [
                  for (var c = 0; c < colCount; c++)
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 7.5,
                      ),
                      child: Align(
                        alignment: boxAlignFor(c),
                        child: _buildRichText(
                          c < rows[r].length ? rows[r][c] : '',
                          cellStyle,
                          colors,
                          effectiveOnLinkTap,
                          textAlign: alignFor(c),
                        ),
                      ),
                    ),
                ],
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildChecklistBlock({
    Key? key,
    required List<_ChecklistEntry> items,
    required TextStyle style,
    required StrutStyle strutStyle,
    required PsyberColors colors,
    required ValueChanged<String>? effectiveOnLinkTap,
  }) {
    final toggle = onToggleChecklistItem;
    return Column(
      key: key ?? const Key('rich_markdown_checklist'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (var idx = 0; idx < items.length; idx++) ...[
          if (idx > 0) const SizedBox(height: 6),
          Padding(
            padding: EdgeInsets.only(left: (items[idx].indent.clamp(0, 3)) * 16.0),
            child: InkWell(
              key: Key('rich_checklist_item_${items[idx].checkIndex}'),
              borderRadius: BorderRadius.circular(6),
              onTap: toggle == null ? null : () => toggle(items[idx].checkIndex),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 2, horizontal: 2),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Padding(
                      padding: const EdgeInsets.only(top: 4),
                      child: AnimatedContainer(
                        duration: const Duration(milliseconds: 140),
                        width: 16,
                        height: 16,
                        decoration: BoxDecoration(
                          color: items[idx].checked
                              ? colors.accent
                              : Colors.transparent,
                          borderRadius: BorderRadius.circular(4.5),
                          border: Border.all(
                            color: items[idx].checked
                                ? colors.accent
                                : colors.inkQuiet.withValues(alpha: 0.55),
                            width: 1.3,
                          ),
                        ),
                        child: items[idx].checked
                            ? Icon(
                                PhosphorIconsBold.check,
                                size: 10.5,
                                color: colors.onAccent,
                              )
                            : null,
                      ),
                    ),
                    const SizedBox(width: 9),
                    Expanded(
                      child: _buildRichText(
                        items[idx].text,
                        items[idx].checked
                            ? style.copyWith(
                                color: colors.inkQuiet,
                                decoration: TextDecoration.lineThrough,
                                decorationColor:
                                    colors.inkQuiet.withValues(alpha: 0.6),
                              )
                            : style,
                        colors,
                        effectiveOnLinkTap,
                        strutStyle: strutStyle,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ],
    );
  }
}

/// 负责托管并按生命周期释放段落内的链接 TapGestureRecognizer，防止手势泄漏。
class _InlineRichText extends StatefulWidget {
  const _InlineRichText({
    required this.text,
    required this.baseStyle,
    required this.colors,
    this.strutStyle,
    this.textAlign = TextAlign.start,
    this.onLinkTap,
  });

  final String text;
  final TextStyle baseStyle;
  final PsyberColors colors;
  final StrutStyle? strutStyle;
  final TextAlign textAlign;
  final ValueChanged<String>? onLinkTap;

  @override
  State<_InlineRichText> createState() => _InlineRichTextState();
}

class _InlineRichTextState extends State<_InlineRichText> {
  final List<TapGestureRecognizer> _recognizers = <TapGestureRecognizer>[];

  void _disposeRecognizers() {
    for (final rec in _recognizers) {
      rec.dispose();
    }
    _recognizers.clear();
  }

  @override
  void dispose() {
    _disposeRecognizers();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    _disposeRecognizers();
    final spans = _parseInline(
      widget.text,
      widget.baseStyle,
      colors: widget.colors,
      onLinkTap: widget.onLinkTap,
      registerRecognizer: (rec) => _recognizers.add(rec),
    );
    final rootSpan = TextSpan(style: widget.baseStyle, children: spans);
    return Text.rich(
      rootSpan,
      strutStyle: widget.strutStyle,
      textAlign: widget.textAlign,
    );
  }
}

class _CodeBlockCard extends StatefulWidget {
  const _CodeBlockCard({required this.language, required this.code});

  final String language;
  final String code;

  @override
  State<_CodeBlockCard> createState() => _CodeBlockCardState();
}

class _CodeBlockCardState extends State<_CodeBlockCard> {
  bool _copied = false;
  Timer? _resetTimer;

  @override
  void dispose() {
    _resetTimer?.cancel();
    super.dispose();
  }

  void _handleCopy() {
    unawaited(Clipboard.setData(ClipboardData(text: widget.code)));
    _resetTimer?.cancel();
    setState(() => _copied = true);
    _resetTimer = Timer(const Duration(milliseconds: 1400), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: colors.codeSurface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairline),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            color: colors.celadonWash.withValues(alpha: colors.isDark ? 0.55 : 0.72),
            padding: const EdgeInsets.fromLTRB(12, 6, 8, 6),
            child: Row(
              children: [
                Text(
                  widget.language.isEmpty ? 'code' : widget.language,
                  style: PsyberTheme.monoStyle.copyWith(
                    fontSize: 11.5,
                    color: colors.inkQuiet,
                  ),
                ),
                const Spacer(),
                InkWell(
                  borderRadius: BorderRadius.circular(6),
                  onTap: _handleCopy,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          _copied ? PhosphorIconsLight.check : PhosphorIconsLight.copy,
                          size: 13,
                          color: _copied ? colors.statusSuccess : colors.inkQuiet,
                        ),
                        const SizedBox(width: 4),
                        Text(
                          _copied ? '已复制' : '复制',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: _copied ? colors.statusSuccess : colors.inkQuiet,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: colors.hairline),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.all(12),
            child: Text(
              widget.code,
              style: PsyberTheme.monoStyle.copyWith(
                fontSize: 13,
                height: 1.54,
                color: colors.inkDeep,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

sealed class _ContentBlock {
  const _ContentBlock();
}

class _ParagraphBlock extends _ContentBlock {
  const _ParagraphBlock(this.text);
  final String text;
}

class _HeadingBlock extends _ContentBlock {
  const _HeadingBlock({required this.level, required this.text});
  final int level;
  final String text;
}

class _DividerBlock extends _ContentBlock {
  const _DividerBlock();
}

class _QuoteBlock extends _ContentBlock {
  const _QuoteBlock(this.text);
  final String text;
}

class _CodeBlock extends _ContentBlock {
  const _CodeBlock({required this.language, required this.code});
  final String language;
  final String code;
}

class _ImageBlock extends _ContentBlock {
  const _ImageBlock({required this.hash, this.caption});
  final String hash;
  final String? caption;
}

class _TableBlock extends _ContentBlock {
  const _TableBlock({
    required this.headers,
    required this.alignments,
    required this.rows,
  });
  final List<String> headers;
  final List<TextAlign> alignments;
  final List<List<String>> rows;
}

class _ChecklistEntry {
  const _ChecklistEntry({
    required this.checkIndex,
    required this.checked,
    required this.text,
    required this.indent,
  });
  final int checkIndex;
  final bool checked;
  final String text;
  final int indent;
}

class _ChecklistBlock extends _ContentBlock {
  const _ChecklistBlock(this.items);
  final List<_ChecklistEntry> items;
}

class _InlineMediaImageCard extends StatelessWidget {
  const _InlineMediaImageCard({
    required this.profile,
    required this.hash,
    this.caption,
  });

  final ConnectionProfile? profile;
  final String hash;
  final String? caption;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final p = profile;
    final cleanCaption = caption?.trim() ?? '';
    if (p == null) {
      return Container(
        key: Key('rich_media_placeholder_$hash'),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        decoration: BoxDecoration(
          color: colors.mineralCanvas,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: colors.hairlineWarm),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(PhosphorIconsLight.image, size: 15, color: colors.inkQuiet),
            const SizedBox(width: 6),
            Text(
              cleanCaption.isNotEmpty ? cleanCaption : '本地插画',
              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
            ),
          ],
        ),
      );
    }

    final url = p.resolveMediaUrl('/api/v1/media/${hash.toLowerCase()}');
    final token = p.token.trim();
    final headers = token.isNotEmpty
        ? <String, String>{'Authorization': 'Bearer $token'}
        : null;
    final target = MediaActionTarget(
      kind: MediaActionKind.image,
      mediaUrl: url,
      mediaHash: hash.toLowerCase(),
    );

    return Column(
      key: Key('rich_media_image_$hash'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        InkWell(
          borderRadius: BorderRadius.circular(12),
          onTap: () => unawaited(
            openPsyberImageLightbox(
              context,
              profile: p,
              target: target,
            ),
          ),
          child: Container(
            constraints: const BoxConstraints(maxHeight: 360),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairlineWarm),
            ),
            clipBehavior: Clip.antiAlias,
            child: Image.network(
              url,
              headers: headers,
              fit: BoxFit.contain,
              loadingBuilder: (ctx, child, progress) {
                if (progress == null) return child;
                return SizedBox(
                  height: 140,
                  width: 220,
                  child: Center(
                    child: SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(
                        strokeWidth: 1.8,
                        color: colors.accent,
                      ),
                    ),
                  ),
                );
              },
              errorBuilder: (_, __, ___) => Padding(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 18),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(PhosphorIconsLight.imageBroken, size: 18, color: colors.inkFaint),
                    const SizedBox(width: 8),
                    Text(
                      cleanCaption.isNotEmpty ? '插画暂不可用：$cleanCaption' : '插画暂不可用',
                      style: TextStyle(fontSize: 12.5, color: colors.inkFaint),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
        if (cleanCaption.isNotEmpty) ...[
          const SizedBox(height: 5),
          Text(
            cleanCaption,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 12,
              height: 1.45,
              color: colors.inkQuiet,
            ),
          ),
        ],
      ],
    );
  }
}

final RegExp _dividerPattern = RegExp(r'^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$');
final RegExp _headingPattern = RegExp(r'^(#{1,4})\s+(.+)$');
final RegExp _checklistLinePattern = RegExp(r'^(\s*)[-*]\s+\[([ xX])\]\s+(.+)$');
final RegExp _tableAlignCellPattern = RegExp(r'^:?-{1,}:?$');

bool _isEscapedAt(String text, int index) {
  var backslashes = 0;
  for (var j = index - 1; j >= 0 && text[j] == '\\'; j -= 1) {
    backslashes += 1;
  }
  return backslashes.isOdd;
}

/// 按 GFM 管道语法拆分单行表格单元格，跳过配对行内反引号与真正转义的 `\|`（正确区分 `\\|`）。
List<String> _splitMarkdownTableRow(String line) {
  var trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.substring(1);
  if (trimmed.endsWith('|') && !_isEscapedAt(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.substring(0, trimmed.length - 1);
  }
  final cells = <String>[];
  final buf = StringBuffer();
  var inCode = false;
  for (var idx = 0; idx < trimmed.length; idx++) {
    final ch = trimmed[idx];
    if (ch == '\\' && idx + 1 < trimmed.length && trimmed[idx + 1] == '|') {
      buf.write('|');
      idx += 1;
      continue;
    }
    if (ch == '\\' && idx + 1 < trimmed.length && trimmed[idx + 1] == '\\') {
      buf.write(r'\\');
      idx += 1;
      continue;
    }
    if (ch == '`') {
      // 仅当后续仍存在配对反引号时才切入代码跨度，避免孤立反引号吞掉整行后续管道符
      if (inCode || trimmed.indexOf('`', idx + 1) != -1) {
        inCode = !inCode;
      }
      buf.write(ch);
      continue;
    }
    if (ch == '|' && !inCode) {
      cells.add(buf.toString().trim());
      buf.clear();
      continue;
    }
    buf.write(ch);
  }
  cells.add(buf.toString().trim());
  return cells;
}

List<TextAlign>? _parseTableSeparator(String line, int expectedCols) {
  if (!line.contains('|') && !line.contains('-')) return null;
  final rawCells = _splitMarkdownTableRow(line);
  if (rawCells.length < 2 && !line.trim().startsWith('|')) return null;
  if (rawCells.length != expectedCols) return null;
  final aligns = <TextAlign>[];
  for (final cell in rawCells) {
    final c = cell.trim();
    if (!_tableAlignCellPattern.hasMatch(c)) return null;
    final left = c.startsWith(':');
    final right = c.endsWith(':');
    if (left && right) {
      aligns.add(TextAlign.center);
    } else if (right) {
      aligns.add(TextAlign.right);
    } else {
      aligns.add(TextAlign.left);
    }
  }
  return aligns;
}

List<_ContentBlock> _parseBlocks(String input) {
  final lines = input.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  final blocks = <_ContentBlock>[];
  final paraBuffer = <String>[];
  final quoteBuffer = <String>[];
  final checklistBuffer = <_ChecklistEntry>[];
  var nextChecklistIndex = 0;

  void flushParagraph() {
    if (paraBuffer.isEmpty) return;
    blocks.add(_ParagraphBlock(paraBuffer.join('\n')));
    paraBuffer.clear();
  }

  void flushQuote() {
    if (quoteBuffer.isEmpty) return;
    blocks.add(_QuoteBlock(quoteBuffer.join('\n')));
    quoteBuffer.clear();
  }

  void flushChecklist() {
    if (checklistBuffer.isEmpty) return;
    blocks.add(_ChecklistBlock(List<_ChecklistEntry>.of(checklistBuffer)));
    checklistBuffer.clear();
  }

  var i = 0;
  while (i < lines.length) {
    final line = lines[i];
    final trimmedLeft = line.trimLeft();

    if (trimmedLeft.startsWith('```')) {
      flushParagraph();
      flushQuote();
      flushChecklist();
      final language = trimmedLeft.substring(3).trim();
      final codeLines = <String>[];
      i += 1;
      while (i < lines.length && !lines[i].trimLeft().startsWith('```')) {
        codeLines.add(lines[i]);
        i += 1;
      }
      blocks.add(_CodeBlock(language: language, code: codeLines.join('\n')));
      i += 1;
      continue;
    }

    if (line.trim().isEmpty) {
      flushParagraph();
      flushQuote();
      flushChecklist();
      i += 1;
      continue;
    }

    if (_dividerPattern.hasMatch(line)) {
      flushParagraph();
      flushQuote();
      flushChecklist();
      blocks.add(const _DividerBlock());
      i += 1;
      continue;
    }

    final headingMatch = _headingPattern.firstMatch(trimmedLeft);
    if (headingMatch != null) {
      flushParagraph();
      flushQuote();
      flushChecklist();
      blocks.add(
        _HeadingBlock(
          level: headingMatch.group(1)!.length,
          text: headingMatch.group(2)!.trim(),
        ),
      );
      i += 1;
      continue;
    }

    if (trimmedLeft.startsWith('> ')) {
      flushParagraph();
      flushChecklist();
      quoteBuffer.add(trimmedLeft.substring(2));
      i += 1;
      continue;
    }

    if (quoteBuffer.isNotEmpty) {
      flushQuote();
    }

    final checklistMatch = _checklistLinePattern.firstMatch(line);
    if (checklistMatch != null) {
      flushParagraph();
      final indentSpaces = checklistMatch.group(1)!.length;
      final checked = checklistMatch.group(2) != ' ';
      final itemText = checklistMatch.group(3)!.trim();
      checklistBuffer.add(
        _ChecklistEntry(
          checkIndex: nextChecklistIndex++,
          checked: checked,
          text: itemText,
          indent: indentSpaces ~/ 2,
        ),
      );
      i += 1;
      continue;
    }

    if (checklistBuffer.isNotEmpty) {
      flushChecklist();
    }

    if (i + 1 < lines.length && line.contains('|')) {
      final headerCells = _splitMarkdownTableRow(line);
      if (headerCells.isNotEmpty) {
        final aligns = _parseTableSeparator(lines[i + 1], headerCells.length);
        if (aligns != null) {
          flushParagraph();
          final rows = <List<String>>[];
          i += 2;
          while (i < lines.length &&
              lines[i].trim().isNotEmpty &&
              lines[i].contains('|') &&
              !lines[i].trimLeft().startsWith('```') &&
              _checklistLinePattern.firstMatch(lines[i]) == null) {
            rows.add(_splitMarkdownTableRow(lines[i]));
            i += 1;
          }
          blocks.add(
            _TableBlock(
              headers: headerCells,
              alignments: aligns,
              rows: rows,
            ),
          );
          continue;
        }
      }
    }

    final mediaMatches = _inlineMediaTokenPattern.allMatches(line).toList(growable: false);
    if (mediaMatches.isNotEmpty) {
      var cursor = 0;
      for (final m in mediaMatches) {
        final before = line.substring(cursor, m.start).trim();
        if (before.isNotEmpty) {
          paraBuffer.add(before);
        }
        flushParagraph();
        final hash = (m.group(2) ?? m.group(3) ?? '').toLowerCase();
        final rawCaption = (m.group(1) ?? m.group(4) ?? '').trim();
        if (hash.length == 64) {
          blocks.add(_ImageBlock(hash: hash, caption: rawCaption.isEmpty ? null : rawCaption));
        }
        cursor = m.end;
      }
      final after = line.substring(cursor).trim();
      if (after.isNotEmpty) {
        paraBuffer.add(after);
      }
      i += 1;
      continue;
    }
    paraBuffer.add(line);
    i += 1;
  }

  flushQuote();
  flushChecklist();
  flushParagraph();
  if (blocks.isEmpty) {
    blocks.add(const _ParagraphBlock(''));
  }
  return blocks;
}

final RegExp _inlinePattern = RegExp(
  r'''(`[^`\n]+`|\[[^\]\n]+\]\((?:[^()\s\n]|\([^)\s\n]*\))+\)|https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+|\*\*[^*\n]+\*\*|\*[^*\n]+\*)''',
);
final RegExp _markdownLinkPattern = RegExp(
  r'^\[([^\]\n]+)\]\(((?:[^()\s\n]|\([^)\s\n]*\))+)\)$',
);

(String, String) _splitTrailingUrlPunct(String raw) {
  var cut = raw.length;
  final openParens = '('.allMatches(raw).length;
  var closeParens = ')'.allMatches(raw).length;
  while (cut > 0) {
    final ch = raw[cut - 1];
    if (ch == ')') {
      if (closeParens > openParens) {
        closeParens -= 1;
        cut -= 1;
        continue;
      }
      break;
    }
    if ('''.,;:!?'"'''.contains(ch)) {
      cut -= 1;
      continue;
    }
    break;
  }
  return (raw.substring(0, cut), raw.substring(cut));
}

List<InlineSpan> _parseInline(
  String text,
  TextStyle baseStyle, {
  PsyberColors? colors,
  ValueChanged<String>? onLinkTap,
  void Function(TapGestureRecognizer)? registerRecognizer,
}) {
  final spans = <InlineSpan>[];
  var cursor = 0;

  TextSpan buildLinkSpan(String label, String url) {
    final accent = colors?.accent ?? PsyberTheme.accent;
    TapGestureRecognizer? recognizer;
    if (onLinkTap != null) {
      recognizer = TapGestureRecognizer()..onTap = () => onLinkTap(url);
      registerRecognizer?.call(recognizer);
    }
    return TextSpan(
      text: label,
      style: TextStyle(
        color: accent,
        decoration: TextDecoration.underline,
        decorationColor: accent.withValues(alpha: 0.45),
        decorationThickness: 1.1,
      ),
      mouseCursor: onLinkTap != null ? SystemMouseCursors.click : null,
      recognizer: recognizer,
    );
  }

  for (final match in _inlinePattern.allMatches(text)) {
    if (match.start > cursor) {
      spans.add(TextSpan(text: text.substring(cursor, match.start)));
    }
    final token = match.group(0)!;
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      spans.add(
        TextSpan(
          text: ' ${token.substring(1, token.length - 1)} ',
          style: PsyberTheme.monoStyle.copyWith(
            fontSize: (baseStyle.fontSize ?? 15.5) - 1.5,
            backgroundColor: colors?.codeSurface ?? PsyberTheme.codeSurface,
            color: colors?.inkDeep ?? PsyberTheme.inkDeep,
          ),
        ),
      );
    } else if (token.startsWith('[')) {
      final lm = _markdownLinkPattern.firstMatch(token);
      if (lm != null) {
        final label = lm.group(1)!;
        final rawUrl = lm.group(2)!;
        final parsed = parsePsyberLink(rawUrl);
        if (parsed.kind != PsyberLinkKind.invalid) {
          spans.add(buildLinkSpan(label, rawUrl));
        } else {
          spans.add(TextSpan(text: token));
        }
      } else {
        spans.add(TextSpan(text: token));
      }
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      final (cleanUrl, suffix) = _splitTrailingUrlPunct(token);
      final parsed = parsePsyberLink(cleanUrl);
      if (parsed.kind == PsyberLinkKind.externalUrl) {
        spans.add(buildLinkSpan(cleanUrl, cleanUrl));
        if (suffix.isNotEmpty) {
          spans.add(TextSpan(text: suffix));
        }
      } else {
        spans.add(TextSpan(text: token));
      }
    } else if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      final inner = token.substring(2, token.length - 2);
      const boldStyle = TextStyle(fontWeight: FontWeight.w600);
      spans.add(
        TextSpan(
          style: boldStyle,
          children: _parseInline(
            inner,
            baseStyle.merge(boldStyle),
            colors: colors,
            onLinkTap: onLinkTap,
            registerRecognizer: registerRecognizer,
          ),
        ),
      );
    } else if (token.startsWith('*') && token.endsWith('*') && token.length >= 2) {
      final inner = token.substring(1, token.length - 1);
      const italicStyle = TextStyle(fontStyle: FontStyle.italic);
      spans.add(
        TextSpan(
          style: italicStyle,
          children: _parseInline(
            inner,
            baseStyle.merge(italicStyle),
            colors: colors,
            onLinkTap: onLinkTap,
            registerRecognizer: registerRecognizer,
          ),
        ),
      );
    } else {
      spans.add(TextSpan(text: token));
    }
    cursor = match.end;
  }
  if (cursor < text.length) {
    spans.add(TextSpan(text: text.substring(cursor)));
  }
  return spans;
}
