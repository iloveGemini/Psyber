part of 'book_reader_page.dart';

extension _BookReaderChapterView on _BookReaderPageState {
  ({Map<String, String> notes, Set<int> defParaIndices}) _getChapterFootnotes(
    HubBookChapterDetail detail,
  ) {
    return _chapterFootnotesCache.putIfAbsent(detail.chapterIndex, () {
      final notes = <String, String>{...detail.footnotes};
      final defParaIndices = <int>{};
      for (int i = 0; i < detail.paragraphs.length; i++) {
        final trimmed = detail.paragraphs[i].trim();
        if (!_footnoteDefStartRe.hasMatch(trimmed)) continue;
        defParaIndices.add(i);
        for (final seg in trimmed.split(_footnoteDefSplitRe)) {
          final m = _footnoteDefStartRe.firstMatch(seg.trim());
          if (m == null) continue;
          final num = m.group(1) ?? m.group(2);
          final body = m.group(3)?.trim();
          if (num != null && body != null && body.isNotEmpty) {
            notes[num] = body;
          }
        }
      }
      return (notes: notes, defParaIndices: defParaIndices);
    });
  }

  /// 在忽略已解析角标（如 [1] / 〔1〕）的文本上定位子串，并映射回原段落字符区间，
  /// 解决用户跨越角标划词时 quoteText 不含角标导致无法高亮的问题。
  ({int start, int end})? _findQuoteRangeIgnoringFootnotes(
    String text,
    String quote,
    Map<String, String> activeFootnotes,
  ) {
    if (activeFootnotes.isEmpty) return null;
    final strippedQuote = quote.replaceAll(_footnoteInlineRefRe, '');
    if (strippedQuote.isEmpty) return null;
    final buf = StringBuffer();
    final indexMap = <int>[];
    var cursor = 0;
    for (final m in _footnoteInlineRefRe.allMatches(text)) {
      final num = m.group(1) ?? m.group(2);
      if (num == null || !activeFootnotes.containsKey(num)) continue;
      for (int i = cursor; i < m.start; i++) {
        buf.writeCharCode(text.codeUnitAt(i));
        indexMap.add(i);
      }
      cursor = m.end;
    }
    for (int i = cursor; i < text.length; i++) {
      buf.writeCharCode(text.codeUnitAt(i));
      indexMap.add(i);
    }
    final strippedText = buf.toString();
    final idx = strippedText.indexOf(strippedQuote);
    if (idx < 0 || idx + strippedQuote.length > indexMap.length) return null;
    return (
      start: indexMap[idx],
      end: indexMap[idx + strippedQuote.length - 1] + 1,
    );
  }

  void _showFootnoteSheet(String number, String content) {
    final colors = _paletteFor(context).colors;
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      elevation: 0,
      shape: const RoundedRectangleBorder(),
      constraints: const BoxConstraints(maxWidth: 560),
      builder: (ctx) => Theme(
        data: PsyberTheme.fromColors(colors),
        child: SafeArea(
          top: false,
          child: Container(
            margin: const EdgeInsets.fromLTRB(12, 0, 12, 12),
            padding: const EdgeInsets.fromLTRB(18, 14, 14, 18),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: colors.hairline),
              boxShadow: <BoxShadow>[
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.10),
                  blurRadius: 16,
                  offset: const Offset(0, 6),
                ),
              ],
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                      decoration: BoxDecoration(
                        color: colors.accent.withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(5),
                      ),
                      child: Text(
                        '注释 [$number]',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: colors.accent,
                        ),
                      ),
                    ),
                    const Spacer(),
                    IconButton(
                      tooltip: '关闭',
                      visualDensity: VisualDensity.compact,
                      onPressed: () => Navigator.of(ctx).pop(),
                      icon: Icon(PhosphorIconsLight.x, size: 17, color: colors.inkQuiet),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 280),
                  child: SingleChildScrollView(
                    child: SelectionArea(
                      child: Text(
                        content,
                        style: TextStyle(
                          fontSize: 14.5,
                          height: 1.7,
                          letterSpacing: 0.2,
                          color: colors.inkDeep,
                          fontFamily: ReaderFontManager.instance.primaryFontFamily(_prefs.fontFamily),
                          fontFamilyFallback:
                              ReaderFontManager.instance.fontFamilyFallback(_prefs.fontFamily),
                          locale: const Locale('zh', 'CN'),
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildFootnoteChip(
    PsyberColors colors,
    String number,
    String content, {
    required bool interactive,
  }) {
    final badge = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 1),
      child: Transform.translate(
        offset: const Offset(0, -4),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 4.5, vertical: 0.5),
          decoration: BoxDecoration(
            color: colors.accent.withValues(alpha: 0.12),
            borderRadius: BorderRadius.circular(4),
            border: Border.all(
              color: colors.accent.withValues(alpha: 0.35),
              width: 0.8,
            ),
          ),
          child: Text(
            number,
            style: TextStyle(
              fontSize: math.max(10.0, _fontSize * 0.64),
              height: 1.15,
              fontWeight: FontWeight.w600,
              color: colors.accent,
            ),
          ),
        ),
      ),
    );
    // 角标不参与正文自由划词复制，避免复制出孤立数字破坏选段与批注原文
    if (!interactive) return SelectionContainer.disabled(child: badge);
    return SelectionContainer.disabled(
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(
          key: Key('footnote_ref_$number'),
          behavior: HitTestBehavior.opaque,
          onTap: () => _showFootnoteSheet(number, content),
          child: badge,
        ),
      ),
    );
  }

  void _appendSegmentsWithFootnotes(
    List<ReaderParagraphSpanSegment> segments,
    String segment,
    TextStyle? segmentStyle,
    Map<String, String> footnotes,
    PsyberColors colors, {
    required bool interactive,
    VoidCallback? onTap,
  }) {
    if (segment.isEmpty) return;
    if (footnotes.isEmpty) {
      segments.add(ReaderParagraphSpanSegment.text(segment, style: segmentStyle, onTap: onTap));
      return;
    }
    var cursor = 0;
    for (final m in _footnoteInlineRefRe.allMatches(segment)) {
      final num = m.group(1) ?? m.group(2);
      final noteContent = num != null ? footnotes[num] : null;
      if (num == null || noteContent == null) continue;
      if (m.start > cursor) {
        segments.add(
          ReaderParagraphSpanSegment.text(
            segment.substring(cursor, m.start),
            style: segmentStyle,
            onTap: onTap,
          ),
        );
      }
      segments.add(
        ReaderParagraphSpanSegment.widget(
          WidgetSpan(
            alignment: PlaceholderAlignment.aboveBaseline,
            baseline: TextBaseline.alphabetic,
            child: _buildFootnoteChip(
              colors,
              num,
              noteContent,
              interactive: interactive,
            ),
          ),
        ),
      );
      cursor = m.end;
    }
    if (cursor < segment.length) {
      segments.add(
        ReaderParagraphSpanSegment.text(
          segment.substring(cursor),
          style: segmentStyle,
          onTap: onTap,
        ),
      );
    }
  }

  bool _shouldIndentParagraph(String text, {required bool isFootnoteDef}) {
    if (!_prefs.firstLineIndent || isFootnoteDef) return false;
    final trimmed = text.trim();
    if (trimmed.length <= 4) return false;
    if (text.startsWith('\u3000') || text.startsWith('  ')) return false;
    return true;
  }

  Widget _buildParagraphText(
    ReaderPalette palette,
    String text,
    List<HubNoteView> highlightNotes, {
    required int chapterIndex,
    required int paraIndex,
    Map<String, String> footnotes = const <String, String>{},
    bool isFootnoteDef = false,
    bool interactiveFootnotes = true,
    bool interactiveHighlights = true,
  }) {
    final colors = palette.colors;
    final fontFamily = ReaderFontManager.instance.primaryFontFamily(_prefs.fontFamily);
    final fontFallback = ReaderFontManager.instance.fontFamilyFallback(_prefs.fontFamily);
    final baseStyle = isFootnoteDef
        ? TextStyle(
            fontSize: math.max(12.5, _fontSize - 2.5),
            height: 1.65,
            letterSpacing: 0.1,
            color: colors.inkQuiet,
            fontFamily: fontFamily,
            fontFamilyFallback: fontFallback,
            locale: const Locale('zh', 'CN'),
          )
        : TextStyle(
            fontSize: _fontSize,
            height: _lineHeight,
            letterSpacing: _prefs.letterSpacing,
            color: colors.inkDeep,
            fontFamily: fontFamily,
            fontFamilyFallback: fontFallback,
            locale: const Locale('zh', 'CN'),
          );
    final textAlign =
        (_prefs.justifyAlign && !isFootnoteDef) ? TextAlign.justify : TextAlign.start;
    final shouldIndent = _shouldIndentParagraph(text, isFootnoteDef: isFootnoteDef);
    final activeFootnotes = isFootnoteDef ? const <String, String>{} : footnotes;

    final ranges = <({int start, int end, bool isResident, List<HubNoteView> notes})>[];
    for (final note in highlightNotes) {
      final q = note.quoteText?.trim();
      if (q == null || q.isEmpty) continue;
      final isResident = note.actor == 'resident';
      final directIdx = text.indexOf(q);
      if (directIdx >= 0) {
        ranges.add((
          start: directIdx,
          end: directIdx + q.length,
          isResident: isResident,
          notes: <HubNoteView>[note],
        ));
        continue;
      }
      final fallbackRange = _findQuoteRangeIgnoringFootnotes(text, q, activeFootnotes);
      if (fallbackRange != null) {
        ranges.add((
          start: fallbackRange.start,
          end: fallbackRange.end,
          isResident: isResident,
          notes: <HubNoteView>[note],
        ));
        continue;
      }
      if (q.contains('\n')) {
        for (final line in q.split('\n')) {
          final trimmed = line.trim();
          if (trimmed.length < 2) continue;
          final idx = text.indexOf(trimmed);
          if (idx >= 0) {
            ranges.add((
              start: idx,
              end: idx + trimmed.length,
              isResident: isResident,
              notes: <HubNoteView>[note],
            ));
            continue;
          }
          final lineFallback = _findQuoteRangeIgnoringFootnotes(text, trimmed, activeFootnotes);
          if (lineFallback != null) {
            ranges.add((
              start: lineFallback.start,
              end: lineFallback.end,
              isResident: isResident,
              notes: <HubNoteView>[note],
            ));
          }
        }
      }
    }

    final hasFootnoteMatch = activeFootnotes.isNotEmpty &&
        _footnoteInlineRefRe.allMatches(text).any((m) {
          final num = m.group(1) ?? m.group(2);
          return num != null && activeFootnotes.containsKey(num);
        });

    final accentRanges = (_prefs.accentPunctuation && !isFootnoteDef)
        ? _quoteParenAccentRe
            .allMatches(text)
            .map((m) => (start: m.start, end: m.end))
            .toList(growable: false)
        : const <({int start, int end})>[];

    if (ranges.isEmpty && accentRanges.isEmpty && !hasFootnoteMatch && !shouldIndent) {
      return Text(text, style: baseStyle, textAlign: textAlign);
    }

    ranges.sort((a, b) => a.start != b.start ? a.start.compareTo(b.start) : b.end.compareTo(a.end));
    final merged = <({int start, int end, bool isResident, List<HubNoteView> notes})>[];
    for (final r in ranges) {
      if (merged.isEmpty || r.start >= merged.last.end) {
        merged.add(r);
      } else {
        final prev = merged.removeLast();
        final combined = <HubNoteView>[...prev.notes];
        for (final n in r.notes) {
          if (!combined.any((e) => e.id == n.id)) combined.add(n);
        }
        merged.add((
          start: prev.start,
          end: math.max(prev.end, r.end),
          isResident: prev.isResident && r.isResident,
          notes: combined,
        ));
      }
    }

    final segments = <ReaderParagraphSpanSegment>[];
    if (shouldIndent) {
      segments.add(
        ReaderParagraphSpanSegment.widget(
          WidgetSpan(
            child: SizedBox(width: _fontSize * 2),
          ),
        ),
      );
    }

    final boundaries = <int>{0, text.length};
    for (final r in merged) {
      boundaries.add(r.start);
      boundaries.add(r.end);
    }
    for (final a in accentRanges) {
      boundaries.add(a.start);
      boundaries.add(a.end);
    }
    final sortedBounds = boundaries.toList()..sort();

    for (var i = 0; i + 1 < sortedBounds.length; i++) {
      final segStart = sortedBounds[i];
      final segEnd = sortedBounds[i + 1];
      if (segStart >= segEnd) continue;

      ({int start, int end, bool isResident, List<HubNoteView> notes})? activeHighlight;
      for (final r in merged) {
        if (r.start <= segStart && r.end >= segEnd) {
          activeHighlight = r;
          break;
        }
      }
      var isAccented = false;
      for (final a in accentRanges) {
        if (a.start <= segStart && a.end >= segEnd) {
          isAccented = true;
          break;
        }
      }

      TextStyle? segStyle;
      if (activeHighlight != null || isAccented) {
        final hlColor = activeHighlight != null
            ? (activeHighlight.isResident ? palette.residentHighlight : palette.userHighlight)
            : null;
        final allLocked =
            activeHighlight != null && activeHighlight.notes.every((n) => n.locked);
        segStyle = TextStyle(
          color: isAccented ? palette.punctuationAccent : null,
          backgroundColor: hlColor?.withValues(
            alpha: allLocked ? palette.highlightBgAlpha * 0.45 : palette.highlightBgAlpha,
          ),
          decoration: hlColor != null ? TextDecoration.underline : null,
          decorationStyle: allLocked ? TextDecorationStyle.dashed : TextDecorationStyle.solid,
          decorationColor: hlColor?.withValues(alpha: allLocked ? 0.65 : 0.78),
          decorationThickness: hlColor != null ? 1.4 : null,
        );
      }

      VoidCallback? onTapHighlight;
      if (activeHighlight != null && interactiveHighlights) {
        final tappedHighlight = activeHighlight;
        final tappedQuote = text.substring(tappedHighlight.start, tappedHighlight.end).trim();
        onTapHighlight = () {
          if (_selectedText.isNotEmpty) return;
          if (_selectionClearedAt != null &&
              DateTime.now().difference(_selectionClearedAt!) <
                  const Duration(milliseconds: 220)) {
            return;
          }
          unawaited(
            _showHighlightCardStack(
              chapterIndex: chapterIndex,
              paraIndex: paraIndex,
              quoteText: tappedQuote.isNotEmpty
                  ? tappedQuote
                  : (tappedHighlight.notes.first.quoteText ?? text),
              initialNotes: tappedHighlight.notes,
            ),
          );
        };
      }

      _appendSegmentsWithFootnotes(
        segments,
        text.substring(segStart, segEnd),
        segStyle,
        activeFootnotes,
        colors,
        interactive: interactiveFootnotes,
        onTap: onTapHighlight,
      );
    }

    return InteractiveParagraphText(
      baseStyle: baseStyle,
      textAlign: textAlign,
      segments: segments,
    );
  }

  List<Widget> _buildChapterItems(ReaderPalette palette, HubBookChapterDetail detail) {
    final colors = palette.colors;
    final hPad = _horizontalPadding;
    final maxW = _contentMaxWidth;
    final ch = detail.chapterIndex;
    final notesByPara = _groupNotesByPara(
      ch,
      detail.notes,
      paragraphs: detail.paragraphs,
    );
    final chapterFootnotes = _getChapterFootnotes(detail);
    final multiLineHighlightsByPara = <int, List<HubNoteView>>{};
    for (final n in detail.notes) {
      if (n.locked) continue;
      final q = n.quoteText;
      if (q == null || !q.contains('\n')) continue;
      final decoded = decodeBookProgress(n.anchorOrder);
      final anchorPara = decoded.chapterIndex == ch ? decoded.paraIndex : 0;
      final lineCount = q.split('\n').where((l) => l.trim().isNotEmpty).length;
      final endPara = math.min(detail.paragraphs.length - 1, anchorPara + lineCount + 2);
      for (int p = anchorPara + 1; p <= endPara; p++) {
        multiLineHighlightsByPara.putIfAbsent(p, () => <HubNoteView>[]).add(n);
      }
    }
    final totalChapters = _totalChapters;
    final topSafe = MediaQuery.paddingOf(context).top;
    final items = <Widget>[];

    // 章节标题头（居中书卷样式 + 细横线；禁止被划词选中；第 1 章与中心锚点章保持固定顶部留白，避免上滑预载上一章时中心锚点跳动）
    items.add(
      SelectionContainer.disabled(
        child: Padding(
          key: _headerKeyFor(ch),
          padding: EdgeInsets.fromLTRB(
            hPad,
            (ch == 1 || ch == _anchorChapter) ? topSafe + 112 : 20,
            hPad,
            0,
          ),
          child: Center(
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: maxW),
              child: Padding(
                padding: const EdgeInsets.only(bottom: 22),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    if (detail.title.replaceAll(RegExp(r'\s+'), '') != '第${ch}章') ...[
                      Text(
                        '第 $ch 章',
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 12,
                          letterSpacing: 2.0,
                          color: colors.inkQuiet,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      const SizedBox(height: 8),
                    ],
                    Text(
                      detail.title,
                      textAlign: TextAlign.center,
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: _fontSize + 6,
                        fontWeight: FontWeight.w600,
                        height: 1.38,
                        letterSpacing: 1.0,
                        color: colors.inkDeep,
                        fontFamily: ReaderFontManager.instance.primaryFontFamily(_prefs.fontFamily),
                        fontFamilyFallback:
                            ReaderFontManager.instance.fontFamilyFallback(_prefs.fontFamily),
                        locale: const Locale('zh', 'CN'),
                      ),
                    ),
                    const SizedBox(height: 14),
                    Divider(
                      height: 1,
                      thickness: 0.8,
                      color: colors.inkDeep.withValues(alpha: 0.22),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );

    // 段落与插图
    final normChapterTitle = detail.title.replaceAll(RegExp(r'[\s\u3000]+'), '').trim();
    for (int paraIdx = 0; paraIdx < detail.paragraphs.length; paraIdx++) {
      final text = detail.paragraphs[paraIdx];
      final paraNotes = notesByPara[paraIdx] ?? const <HubNoteView>[];
      // 章首已经展示了章节标题，正文首段若与章节标题完全相同且无批注则隐藏，不改变后续 paraIdx 坐标
      if (paraIdx == 0 &&
          paraNotes.isEmpty &&
          normChapterTitle.isNotEmpty &&
          text.replaceAll(RegExp(r'[\s\u3000]+'), '').trim() == normChapterTitle) {
        continue;
      }
      final extraMultiNotes = multiLineHighlightsByPara[paraIdx];
      final highlightNotes = (extraMultiNotes == null || extraMultiNotes.isEmpty)
          ? paraNotes
          : <HubNoteView>[...paraNotes, ...extraMultiNotes];
      final isMultiChecked = _multiSelectMode &&
          _selectedParas.contains((chapterIndex: ch, paraIndex: paraIdx));
      final imgToken = parseBookImageToken(text);
      final isFootnoteDef = chapterFootnotes.defParaIndices.contains(paraIdx);
      final paraBottomGap = isFootnoteDef
          ? 8.0
          : (_prefs.firstLineIndent ? 10.0 : 16.0);

      Widget paragraphWidget;
      if (_multiSelectMode) {
        paragraphWidget = SelectionContainer.disabled(
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: () => _toggleParaMultiSelect(ch, paraIdx),
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 140),
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: isMultiChecked
                    ? colors.accent.withValues(alpha: 0.10)
                    : colors.letterSurface.withValues(alpha: 0.35),
                borderRadius: BorderRadius.circular(8),
                border: Border.all(
                  color: isMultiChecked
                      ? colors.accent.withValues(alpha: 0.55)
                      : colors.hairline,
                ),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 5, right: 10),
                    child: Container(
                      width: 18,
                      height: 18,
                      decoration: BoxDecoration(
                        color: isMultiChecked ? colors.accent : Colors.transparent,
                        borderRadius: BorderRadius.circular(5),
                        border: Border.all(
                          color: isMultiChecked ? colors.accent : colors.inkQuiet,
                          width: 1.4,
                        ),
                      ),
                      alignment: Alignment.center,
                      child: isMultiChecked
                          ? Icon(PhosphorIconsLight.check, size: 12, color: colors.letterSurface)
                          : null,
                    ),
                  ),
                  Expanded(
                    child: imgToken != null
                        ? IgnorePointer(
                            child: _buildInlineBookImage(
                              colors: colors,
                              chapterIndex: ch,
                              paraIndex: paraIdx,
                              hash: imgToken.hash,
                              alt: imgToken.alt,
                              onDiscuss: null,
                            ),
                          )
                        : _buildParagraphText(
                            palette,
                            text,
                            highlightNotes,
                            chapterIndex: ch,
                            paraIndex: paraIdx,
                            footnotes: chapterFootnotes.notes,
                            isFootnoteDef: isFootnoteDef,
                            interactiveFootnotes: false,
                            interactiveHighlights: false,
                          ),
                  ),
                ],
              ),
            ),
          ),
        );
      } else if (imgToken != null) {
        paragraphWidget = SelectionContainer.disabled(
          child: _buildInlineBookImage(
            colors: colors,
            chapterIndex: ch,
            paraIndex: paraIdx,
            hash: imgToken.hash,
            alt: imgToken.alt,
            onDiscuss: () => _discussParagraph(ch, paraIdx, text),
          ),
        );
      } else {
        paragraphWidget = Padding(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
          child: _buildParagraphText(
            palette,
            text,
            highlightNotes,
            chapterIndex: ch,
            paraIndex: paraIdx,
            footnotes: chapterFootnotes.notes,
            isFootnoteDef: isFootnoteDef,
          ),
        );
      }

      items.add(
        Padding(
          key: _paraKeyFor(ch, paraIdx),
          padding: EdgeInsets.symmetric(horizontal: hPad),
          child: Center(
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: maxW),
              child: Padding(
                padding: EdgeInsets.only(bottom: paraBottomGap),
                child: paragraphWidget,
              ),
            ),
          ),
        ),
      );
    }

    // 章末静默分隔或全书读完收尾（禁止被划词选中）
    if (ch < totalChapters) {
      items.add(
        SelectionContainer.disabled(
          child: Padding(
            padding: EdgeInsets.fromLTRB(hPad, 20, hPad, 34),
            child: Center(
              child: ConstrainedBox(
                constraints: BoxConstraints(maxWidth: maxW),
                child: Row(
                  children: [
                    Expanded(child: Divider(color: colors.hairline)),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 14),
                      child: Text(
                        '· 第 $ch 章完 ·',
                        style: TextStyle(
                          fontSize: 11.5,
                          letterSpacing: 1.4,
                          color: colors.inkQuiet,
                        ),
                      ),
                    ),
                    Expanded(child: Divider(color: colors.hairline)),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
    } else {
      final bottomSafe = MediaQuery.paddingOf(context).bottom;
      final bottomInset = (_isWideViewport ? 88.0 : 124.0) + bottomSafe;
      items.add(
        SelectionContainer.disabled(
          child: Padding(
            padding: EdgeInsets.fromLTRB(hPad, 24, hPad, bottomInset),
            child: Center(
              child: ConstrainedBox(
                constraints: BoxConstraints(maxWidth: maxW),
                child: Column(
                  children: [
                    Divider(color: colors.hairline),
                    const SizedBox(height: 18),
                    Text(
                      '已读至全书末尾',
                      style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                    ),
                    const SizedBox(height: 14),
                    Wrap(
                      spacing: 12,
                      runSpacing: 10,
                      alignment: WrapAlignment.center,
                      children: [
                        OutlinedButton.icon(
                          onPressed: _showTocSheet,
                          icon: const Icon(PhosphorIconsLight.listBullets, size: 16),
                          label: Text('目录 ($totalChapters 章)'),
                        ),
                        FilledButton.icon(
                          onPressed: _markBookFinished,
                          icon: const Icon(PhosphorIconsLight.checkCircle, size: 16),
                          label: const Text('读完了 · 标记读过'),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
    }

    return items;
  }

  Widget _buildInlineBookImage({
    required PsyberColors colors,
    required int chapterIndex,
    required int paraIndex,
    required String hash,
    required String? alt,
    required VoidCallback? onDiscuss,
  }) {
    final profile = widget.controller.profileNotifier.value;
    final resolvedUrl = profile?.resolveMediaUrl('/api/v1/media/$hash');
    final headers = profile == null
        ? const <String, String>{}
        : <String, String>{'Authorization': 'Bearer ${profile.token}'};

    return Container(
      key: Key('book_inline_image_${chapterIndex}_$paraIndex'),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          GestureDetector(
            onTap: () {
              if (resolvedUrl != null) {
                _showImageLightbox(resolvedUrl, headers, alt);
              }
            },
            child: ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 460),
                child: resolvedUrl == null
                    ? _buildImagePlaceholder(colors, alt ?? '正文插图')
                    : Image.network(
                        resolvedUrl,
                        headers: headers,
                        fit: BoxFit.contain,
                        loadingBuilder: (ctx, child, progress) {
                          if (progress == null) return child;
                          return Container(
                            height: 160,
                            alignment: Alignment.center,
                            color: colors.mineralCanvas,
                            child: SizedBox(
                              width: 22,
                              height: 22,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                                color: colors.inkQuiet,
                              ),
                            ),
                          );
                        },
                        errorBuilder: (_, __, ___) =>
                            _buildImagePlaceholder(colors, '插图加载失败'),
                      ),
              ),
            ),
          ),
          const SizedBox(height: 6),
          Row(
            children: [
              Expanded(
                child: Text(
                  alt ?? '正文插图 · 点图可放大',
                  style: TextStyle(
                    fontSize: 12,
                    fontStyle: alt != null ? FontStyle.italic : FontStyle.normal,
                    color: colors.inkQuiet,
                  ),
                ),
              ),
              if (onDiscuss != null)
                InkWell(
                  borderRadius: BorderRadius.circular(6),
                  onTap: onDiscuss,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    child: Text(
                      '聊聊',
                      style: TextStyle(fontSize: 11.5, color: colors.accent),
                    ),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildImagePlaceholder(PsyberColors colors, String label) {
    return Container(
      height: 120,
      alignment: Alignment.center,
      padding: const EdgeInsets.all(12),
      color: colors.mineralCanvas,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(PhosphorIconsLight.image, size: 24, color: colors.inkQuiet),
          const SizedBox(height: 6),
          Text(
            label,
            style: TextStyle(fontSize: 12, color: colors.inkQuiet),
            textAlign: TextAlign.center,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }

  Widget _buildReaderBody(ReaderPalette palette) {
    final colors = palette.colors;
    if (_loading) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(PhosphorIconsLight.bookOpenText, size: 36, color: colors.inkQuiet),
              const SizedBox(height: 12),
              Text(_error!, style: TextStyle(color: colors.inkQuiet)),
              const SizedBox(height: 14),
              OutlinedButton(onPressed: _loadInitial, child: const Text('重试')),
            ],
          ),
        ),
      );
    }

    final anchorDetail = _loadedChapters[_anchorChapter];
    if (anchorDetail == null) return const SizedBox.shrink();

    final slivers = <Widget>[];

    // 1. 锚点之前（逆向 growth）：Viewport 从 center 向上逆序排布，因此越靠前的 sliver 越靠近列表最顶部
    if (_minLoadedChapter > 1) {
      slivers.add(
        SliverToBoxAdapter(
          child: SelectionContainer.disabled(
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 20),
              child: Center(
                child: _loadingPrevChapter
                    ? Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          SizedBox(
                            width: 14,
                            height: 14,
                            child: CircularProgressIndicator(strokeWidth: 2, color: colors.inkQuiet),
                          ),
                          const SizedBox(width: 8),
                          Text('正在载入上一章…', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                        ],
                      )
                    : _prevChapterError != null
                        ? OutlinedButton(
                            onPressed: () => unawaited(_loadPrevChapter()),
                            child: Text('$_prevChapterError · 点击重试'),
                          )
                        : TextButton(
                            onPressed: () => unawaited(_loadPrevChapter()),
                            child: Text(
                              '继续上滑载入第 ${_minLoadedChapter - 1} 章',
                              style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                            ),
                          ),
              ),
            ),
          ),
        ),
      );
    }

    // 前置章节按升序添加（_minLoadedChapter 在最顶，_anchorChapter - 1 紧贴 center 上方；章内反转保证 0px 跳动）
    for (int ch = _minLoadedChapter; ch <= _anchorChapter - 1; ch++) {
      final detail = _loadedChapters[ch];
      if (detail == null) continue;
      final reversedItems = _buildChapterItems(palette, detail).reversed.toList(growable: false);
      slivers.add(
        SliverList(
          delegate: SliverChildListDelegate(reversedItems),
        ),
      );
    }

    // 2. 中心锚点章
    slivers.add(
      SliverList(
        key: _centerKey,
        delegate: SliverChildListDelegate(_buildChapterItems(palette, anchorDetail)),
      ),
    );

    // 3. 锚点之后的章节（正常自上而下顺序）
    for (int ch = _anchorChapter + 1; ch <= _maxLoadedChapter; ch++) {
      final detail = _loadedChapters[ch];
      if (detail == null) continue;
      slivers.add(
        SliverList(
          delegate: SliverChildListDelegate(_buildChapterItems(palette, detail)),
        ),
      );
    }

    // 4. 底部续读状态指示（未到全书末章时）
    if (_maxLoadedChapter < _totalChapters) {
      final bottomSafe = MediaQuery.paddingOf(context).bottom;
      final bottomInset = (_isWideViewport ? 88.0 : 124.0) + bottomSafe;
      slivers.add(
        SliverToBoxAdapter(
          child: SelectionContainer.disabled(
            child: Padding(
              padding: EdgeInsets.fromLTRB(22, 8, 22, bottomInset),
              child: Center(
                child: _loadingNextChapter
                    ? Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          SizedBox(
                            width: 14,
                            height: 14,
                            child: CircularProgressIndicator(strokeWidth: 2, color: colors.inkQuiet),
                          ),
                          const SizedBox(width: 8),
                          Text('正在载入下一章…', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                        ],
                      )
                    : _nextChapterError != null
                        ? OutlinedButton(
                            onPressed: () => unawaited(_loadNextChapter()),
                            child: Text('$_nextChapterError · 点击重试'),
                          )
                        : const SizedBox(height: 24),
              ),
            ),
          ),
        ),
      );
    }

    return SelectionArea(
      onSelectionChanged: (content) {
        final next = (content?.plainText ?? '').trim();
        if (next.isEmpty && _selectedText.isNotEmpty) {
          _selectionClearedAt = DateTime.now();
        }
        _selectedText = next;
        final hasSel = next.isNotEmpty;
        if (_hasSelectionNotifier.value != hasSel) {
          _hasSelectionNotifier.value = hasSel;
        }
      },
      contextMenuBuilder: _buildSelectionContextMenu,
      child: ValueListenableBuilder<bool>(
        valueListenable: _hasSelectionNotifier,
        builder: (context, hasSelection, child) => GestureDetector(
          key: const Key('reader_body_tap_area'),
          behavior: HitTestBehavior.translucent,
          onTap: (hasSelection || _multiSelectMode) ? null : _handleReaderTap,
          child: child,
        ),
        child: NotificationListener<ScrollStartNotification>(
          onNotification: (notification) {
            if (notification.depth == 0 && !_programmaticScrolling) {
              _hasUserScrolled = true;
              if (notification.dragDetails != null) {
                _chromeScrollAnchor = notification.metrics.pixels;
              }
            }
            return false;
          },
          child: CustomScrollView(
            key: _viewportKey,
            controller: _scrollController,
            center: _centerKey,
            slivers: slivers,
          ),
        ),
      ),
    );
  }
}
