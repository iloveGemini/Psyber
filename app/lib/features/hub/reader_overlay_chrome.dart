part of 'book_reader_page.dart';

extension _BookReaderOverlayChrome on _BookReaderPageState {
  /// 优先按全书字数加权计算阅读进度（0.0..1.0），无正文/字数时回退按章比。
  double _computeBookProgressFraction(int chapterIndex, int paraIndex) {
    final toc = _toc;
    if (toc != null && toc.totalChars > 0 && toc.chapters.isNotEmpty) {
      var charsBefore = 0;
      var chapterChars = 0;
      var paraCount = 0;
      for (final ch in toc.chapters) {
        if (ch.chapterIndex < chapterIndex) {
          charsBefore += ch.charCount;
        } else if (ch.chapterIndex == chapterIndex) {
          chapterChars = ch.charCount;
          paraCount = ch.paraCount;
        }
      }
      final paraFrac = paraCount > 0 ? (paraIndex / paraCount).clamp(0.0, 1.0) : 0.0;
      return ((charsBefore + chapterChars * paraFrac) / toc.totalChars).clamp(0.0, 1.0);
    }
    final total = _totalChapters;
    if (total <= 0) return 0.0;
    return ((chapterIndex - 1) / total).clamp(0.0, 1.0);
  }

  HubBookChapterSummary? _chapterForProgressFraction(double frac) {
    final toc = _toc;
    if (toc == null || toc.chapters.isEmpty) return null;
    final clamped = frac.clamp(0.0, 1.0);
    if (toc.totalChars > 0) {
      final targetChar = (toc.totalChars * clamped).round();
      var acc = 0;
      for (final ch in toc.chapters) {
        acc += ch.charCount;
        if (targetChar <= acc) return ch;
      }
      return toc.chapters.last;
    }
    final idx = (clamped * (toc.chapters.length - 1)).round().clamp(0, toc.chapters.length - 1);
    return toc.chapters[idx];
  }

  int _paraIndexForChapterFraction(HubBookChapterSummary chapter, double frac) {
    final paraCount = chapter.paraCount;
    if (paraCount <= 1) return 0;
    final clamped = frac.clamp(0.0, 1.0);
    final toc = _toc;
    if (toc != null && toc.totalChars > 0 && chapter.charCount > 0) {
      var charsBefore = 0;
      for (final ch in toc.chapters) {
        if (ch.chapterIndex < chapter.chapterIndex) {
          charsBefore += ch.charCount;
        }
      }
      final localFrac =
          ((clamped * toc.totalChars - charsBefore) / chapter.charCount).clamp(0.0, 1.0);
      return (localFrac * (paraCount - 1)).round().clamp(0, paraCount - 1);
    }
    return (clamped * (paraCount - 1)).round().clamp(0, paraCount - 1);
  }

  String _formatRemainingReadingTime(double frac) {
    final toc = _toc;
    if (toc == null || toc.totalChars <= 0) {
      return '共 $_totalChapters 章';
    }
    final remainingChars = ((1.0 - frac.clamp(0.0, 1.0)) * toc.totalChars).round();
    if (remainingChars <= 0) return '即将读完';
    final minutes = math.max(1, (remainingChars / 400).ceil());
    if (minutes < 60) return '约 $minutes 分钟读完';
    final hours = minutes ~/ 60;
    final remMin = minutes % 60;
    if (remMin == 0) return '约 $hours 小时读完';
    return '约 $hours 小时 $remMin 分';
  }

  Widget _buildProgressStrip(PsyberColors colors) {
    final total = _totalChapters;
    final userFrac = _computeBookProgressFraction(_chapterIndex, _currentParaIndex);
    final userPct = (userFrac * 100).round();
    final residentCoord = _toc?.residentCoord;
    final residentCh = residentCoord?.chapterIndex ?? 0;
    final residentFrac = residentCoord != null && residentCh > 0
        ? _computeBookProgressFraction(residentCh, residentCoord.paraIndex)
        : null;
    final residentPct = residentFrac != null ? (residentFrac * 100).round() : null;
    final activeTitle = _activeChapter?.title;

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 6),
      decoration: BoxDecoration(
        color: colors.letterSurface.withValues(alpha: 0.72),
        border: Border(bottom: BorderSide(color: colors.hairline)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          LayoutBuilder(
            builder: (ctx, constraints) {
              final w = constraints.maxWidth;
              return SizedBox(
                height: 10,
                child: Stack(
                  alignment: Alignment.centerLeft,
                  children: [
                    Container(
                      height: 3,
                      width: w,
                      decoration: BoxDecoration(
                        color: colors.hairline,
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                    Container(
                      height: 3,
                      width: w * userFrac,
                      decoration: BoxDecoration(
                        color: colors.accent,
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                    for (final entry in _unreadHintByChapter().entries)
                      Positioned(
                        left: (w *
                                    _computeBookProgressFraction(
                                      entry.key,
                                      entry.value.paraIndex ?? 0,
                                    ) -
                                3)
                            .clamp(0.0, (w - 6).clamp(0.0, w)),
                        child: Tooltip(
                          message:
                              '${_residentName()} 在${entry.value.anchorLabel ?? '第 ${entry.key} 章'}有新批注',
                          child: Container(
                            key: Key('reader_progress_unread_dot_${entry.key}'),
                            width: 6,
                            height: 6,
                            decoration: BoxDecoration(
                              color: colors.thresholdAmber,
                              shape: BoxShape.circle,
                              border: Border.all(color: colors.letterSurface, width: 1),
                            ),
                          ),
                        ),
                      ),
                    if (residentFrac != null)
                      Positioned(
                        left: (w * residentFrac - 4).clamp(0.0, (w - 8).clamp(0.0, w)),
                        child: Tooltip(
                          message: '${_residentName()} 在第 $residentCh 章（$residentPct%）',
                          child: Container(
                            width: 8,
                            height: 8,
                            decoration: BoxDecoration(
                              color: colors.statusSuccess,
                              shape: BoxShape.circle,
                              border: Border.all(color: colors.letterSurface, width: 1.5),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              );
            },
          ),
          const SizedBox(height: 2),
          Row(
            children: [
              Expanded(
                child: Text(
                  '第 $_chapterIndex / $total 章 · $userPct%${activeTitle != null ? ' · $activeTitle' : ''}',
                  style: TextStyle(
                    fontSize: 11.5,
                    color: colors.inkQuiet,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (residentCh > 0)
                Text(
                  '${_residentName()} 第 $residentCh 章',
                  style: TextStyle(
                    fontSize: 11,
                    color: colors.statusSuccess,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildTopChrome(PsyberColors colors, bool isWide) {
    final visible = isWide || _showChrome || _multiSelectMode;
    return Positioned(
      top: 0,
      left: 0,
      right: 0,
      child: AnimatedSlide(
        key: const Key('reader_top_chrome'),
        offset: visible ? Offset.zero : const Offset(0, -1),
        duration: const Duration(milliseconds: 220),
        curve: Curves.easeOutCubic,
        child: AnimatedOpacity(
          opacity: visible ? 1.0 : 0.0,
          duration: const Duration(milliseconds: 180),
          child: IgnorePointer(
            ignoring: !visible,
            child: Material(
              color: colors.letterSurface,
              elevation: visible ? 0.5 : 0,
              shadowColor: colors.hairline,
              child: SafeArea(
                bottom: false,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    SizedBox(
                      height: kToolbarHeight,
                      child: Row(
                        children: [
                          if (Navigator.of(context).canPop())
                            IconButton(
                              tooltip: '返回',
                              onPressed: () => Navigator.of(context).maybePop(),
                              icon: Icon(PhosphorIconsLight.arrowLeft, size: 20, color: colors.inkDeep),
                            )
                          else
                            const SizedBox(width: 14),
                          Expanded(
                            child: Text(
                              _multiSelectMode
                                  ? '已选 ${_selectedParas.length} 段'
                                  : widget.bookTitle,
                              style: TextStyle(
                                fontSize: 15.5,
                                fontWeight: FontWeight.w600,
                                color: colors.inkDeep,
                              ),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (_multiSelectMode) ...[
                            TextButton(
                              key: const Key('reader_multiselect_clear'),
                              onPressed: _selectedParas.isEmpty
                                  ? null
                                  : () => _setState(() => _selectedParas.clear()),
                              child: const Text('清空', style: TextStyle(fontSize: 13)),
                            ),
                            TextButton(
                              key: const Key('reader_multiselect_done'),
                              onPressed: _exitMultiSelectMode,
                              child: const Text('完成', style: TextStyle(fontSize: 13)),
                            ),
                          ] else ...[
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: _isCoReadingThisBook
                                  ? FilledButton.icon(
                                      key: const Key('reader_coread_toggle'),
                                      onPressed: _readingActionBusy ? null : _toggleCoReading,
                                      icon: const Icon(PhosphorIconsLight.bookOpen, size: 15),
                                      label: const Text('一起读中', style: TextStyle(fontSize: 12.5)),
                                      style: FilledButton.styleFrom(
                                        backgroundColor: colors.statusSuccess,
                                        padding: const EdgeInsets.symmetric(horizontal: 10),
                                      ),
                                    )
                                  : OutlinedButton.icon(
                                      key: const Key('reader_coread_toggle'),
                                      onPressed: _readingActionBusy ? null : _toggleCoReading,
                                      icon: const Icon(PhosphorIconsLight.bookOpen, size: 15),
                                      label: const Text('一起读', style: TextStyle(fontSize: 12.5)),
                                      style: OutlinedButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(horizontal: 10),
                                      ),
                                    ),
                            ),
                            IconButton(
                              key: const Key('reader_multiselect_toggle'),
                              tooltip: '多选段落',
                              onPressed: () => _enterMultiSelectMode(),
                              icon: const Icon(PhosphorIconsLight.checkSquareOffset, size: 20),
                            ),
                            if (isWide) ...[
                              IconButton(
                                tooltip: '目录',
                                onPressed: _showTocSheet,
                                icon: const Icon(PhosphorIconsLight.listBullets, size: 20),
                              ),
                              IconButton(
                                key: const Key('reader_typography_button'),
                                tooltip: '主题与排版',
                                onPressed: _showTypographyMenu,
                                icon: const Icon(PhosphorIconsLight.textAa, size: 20),
                              ),
                              IconButton(
                                key: const Key('reader_book_detail_button'),
                                tooltip: '书籍手账与批注',
                                onPressed: () => unawaited(_openBookDetailPage()),
                                icon: const Icon(PhosphorIconsLight.notebook, size: 20),
                              ),
                              IconButton(
                                tooltip: _showSidePanel ? '收起伴读栏' : '展开伴读栏',
                                onPressed: () => _setState(() => _showSidePanel = !_showSidePanel),
                                icon: Stack(
                                  clipBehavior: Clip.none,
                                  children: [
                                    Icon(
                                      _showSidePanel
                                          ? PhosphorIconsLight.sidebarSimple
                                          : PhosphorIconsLight.chatCircleDots,
                                      size: 20,
                                    ),
                                    if (!_showSidePanel && _unreadHints.isNotEmpty)
                                      Positioned(
                                        right: -2,
                                        top: -2,
                                        child: _buildUnreadDot(colors),
                                      ),
                                  ],
                                ),
                              ),
                            ],
                          ],
                          const SizedBox(width: 6),
                        ],
                      ),
                    ),
                    if (isWide)
                      _buildProgressStrip(colors)
                    else
                      Divider(height: 1, color: colors.hairline),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildMultiSelectBar(PsyberColors colors) {
    final payload = _collectMultiSelectPayload();
    final count = payload?.count ?? 0;
    return Positioned(
      left: 0,
      right: 0,
      bottom: 0,
      child: Material(
        key: const Key('reader_multiselect_bar'),
        color: colors.letterSurface,
        elevation: 4,
        child: Container(
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: colors.hairline)),
          ),
          child: SafeArea(
            top: false,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
              child: Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 680),
                  child: Wrap(
                    spacing: 10,
                    runSpacing: 8,
                    alignment: WrapAlignment.center,
                    children: [
                      OutlinedButton.icon(
                        onPressed: payload != null
                            ? () => unawaited(
                                  _openNoteComposer(
                                    chapterIndex: payload.chapterIndex,
                                    paraIndex: payload.paraIndex,
                                    quoteText: payload.text,
                                    noteType: 'excerpt',
                                  ),
                                )
                            : null,
                        icon: const Icon(PhosphorIconsLight.quotes, size: 15),
                        label: const Text('摘录', style: TextStyle(fontSize: 13)),
                      ),
                      OutlinedButton.icon(
                        onPressed: payload != null
                            ? () => unawaited(
                                  _openNoteComposer(
                                    chapterIndex: payload.chapterIndex,
                                    paraIndex: payload.paraIndex,
                                    quoteText: payload.text,
                                    noteType: 'note',
                                  ),
                                )
                            : null,
                        icon: const Icon(PhosphorIconsLight.notePencil, size: 15),
                        label: const Text('写批注', style: TextStyle(fontSize: 13)),
                      ),
                      FilledButton.icon(
                        onPressed: payload != null
                            ? () => _discussParagraph(
                                  payload.chapterIndex,
                                  payload.paraIndex,
                                  payload.text,
                                )
                            : null,
                        icon: const Icon(PhosphorIconsLight.chatCircleText, size: 15),
                        label: Text(
                          count > 1 ? '带这 $count 段去聊' : '带这段去聊',
                          style: const TextStyle(fontSize: 13),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildMobileSubtleHeader(PsyberColors colors) {
    final headerTitle = _activeChapter?.title ?? widget.bookTitle;
    return Positioned(
      top: 0,
      left: 0,
      right: 0,
      child: IgnorePointer(
        child: SelectionContainer.disabled(
          child: Column(
            key: const Key('reader_mobile_header'),
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: double.infinity,
                color: colors.mineralCanvas,
                child: SafeArea(
                  bottom: false,
                  child: Container(
                    height: 26,
                    alignment: Alignment.centerLeft,
                    padding: const EdgeInsets.symmetric(horizontal: 22),
                    child: Text(
                      headerTitle,
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.inkQuiet.withValues(alpha: 0.72),
                        letterSpacing: 0.2,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ),
              ),
              Container(
                height: 10,
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[
                      colors.mineralCanvas,
                      colors.mineralCanvas.withValues(alpha: 0.0),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildMobileSubtleFooter(PsyberColors colors) {
    final total = _totalChapters;
    final userFrac = _computeBookProgressFraction(_chapterIndex, _currentParaIndex);
    final userPct = (userFrac * 100).round();
    final residentCh = _toc?.residentCoord?.chapterIndex ?? 0;

    return Positioned(
      left: 0,
      right: 0,
      bottom: 0,
      child: IgnorePointer(
        child: SelectionContainer.disabled(
          child: Column(
            key: const Key('reader_mobile_footer'),
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                height: 8,
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[
                      colors.mineralCanvas.withValues(alpha: 0.0),
                      colors.mineralCanvas,
                    ],
                  ),
                ),
              ),
              Container(
                width: double.infinity,
                color: colors.mineralCanvas,
                child: SafeArea(
                  top: false,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(22, 2, 22, 6),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        ClipRRect(
                          borderRadius: BorderRadius.circular(1),
                          child: LinearProgressIndicator(
                            value: userFrac,
                            minHeight: 1.5,
                            backgroundColor: colors.hairline.withValues(alpha: 0.65),
                            valueColor: AlwaysStoppedAnimation<Color>(
                              colors.accent.withValues(alpha: 0.55),
                            ),
                          ),
                        ),
                        const SizedBox(height: 5),
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                '第 $_chapterIndex / $total 章 · $userPct%',
                                style: TextStyle(
                                  fontSize: 11,
                                  color: colors.inkQuiet.withValues(alpha: 0.78),
                                  fontFeatures: PsyberTheme.tabularFigures,
                                ),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                            if (_isCoReadingThisBook)
                              Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Container(
                                    width: 6,
                                    height: 6,
                                    decoration: BoxDecoration(
                                      color: colors.statusSuccess,
                                      shape: BoxShape.circle,
                                    ),
                                  ),
                                  const SizedBox(width: 4),
                                  Text(
                                    '一起读中',
                                    style: TextStyle(
                                      fontSize: 11,
                                      color: colors.statusSuccess.withValues(alpha: 0.88),
                                    ),
                                  ),
                                ],
                              )
                            else if (residentCh > 0)
                              Text(
                                '${_residentName()} 第 $residentCh 章',
                                style: TextStyle(
                                  fontSize: 11,
                                  color: colors.statusSuccess.withValues(alpha: 0.85),
                                  fontFeatures: PsyberTheme.tabularFigures,
                                ),
                              ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildReturnOriginChip(PsyberColors colors) {
    final origin = _returnOrigin;
    if (origin == null) return const SizedBox.shrink();
    return Material(
      key: const Key('reader_return_origin_pill'),
      color: colors.inkDeep,
      elevation: 4,
      shadowColor: Colors.black.withValues(alpha: 0.18),
      borderRadius: BorderRadius.circular(999),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          InkWell(
            borderRadius: const BorderRadius.horizontal(left: Radius.circular(999)),
            onTap: () => unawaited(_returnToOrigin()),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    PhosphorIconsLight.arrowUUpLeft,
                    size: 14,
                    color: colors.letterSurface,
                  ),
                  const SizedBox(width: 6),
                  Text(
                    '返回原进度 · 第 ${origin.chapterIndex} 章',
                    style: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w500,
                      color: colors.letterSurface,
                      fontFeatures: PsyberTheme.tabularFigures,
                    ),
                  ),
                ],
              ),
            ),
          ),
          Container(
            width: 1,
            height: 14,
            color: colors.letterSurface.withValues(alpha: 0.22),
          ),
          InkWell(
            key: const Key('reader_return_origin_dismiss'),
            borderRadius: const BorderRadius.horizontal(right: Radius.circular(999)),
            onTap: () => _setState(() => _returnOrigin = null),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(8, 8, 10, 8),
              child: Icon(
                PhosphorIconsLight.x,
                size: 13,
                color: colors.letterSurface.withValues(alpha: 0.8),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildStandaloneReturnOriginPill(PsyberColors colors, bool isWide) {
    final bottomSafe = MediaQuery.paddingOf(context).bottom;
    return Positioned(
      left: 0,
      right: 0,
      bottom: isWide ? bottomSafe + 24 : bottomSafe + 48,
      child: Center(child: _buildReturnOriginChip(colors)),
    );
  }

  Widget _buildMobileDockPanel(PsyberColors colors, double viewportHeight) {
    final tab = _activeBottomTab;
    if (tab == null) return const SizedBox.shrink();

    final bottomSafe = MediaQuery.paddingOf(context).bottom;
    final returnPillInset = _returnOrigin != null ? 120.0 : 74.0;
    final maxPanelHeight = math.max(120.0, viewportHeight - bottomSafe - returnPillInset);
    final listPanelMaxHeight = math.min(viewportHeight * 0.62, maxPanelHeight);

    final Widget content;
    final bool needsScrollWrapper;
    switch (tab) {
      case _ReaderBottomTab.toc:
        content = _buildMobileTocPanel(colors, listPanelMaxHeight);
        needsScrollWrapper = false;
      case _ReaderBottomTab.notes:
        content = _buildMobileNotesPanel(colors, listPanelMaxHeight);
        needsScrollWrapper = false;
      case _ReaderBottomTab.progress:
        content = _buildMobileProgressPanel(colors);
        needsScrollWrapper = true;
      case _ReaderBottomTab.theme:
        content = _buildMobileThemePanel(colors);
        needsScrollWrapper = true;
      case _ReaderBottomTab.typography:
        content = _buildMobileTypographyPanel(colors);
        needsScrollWrapper = true;
    }

    return ConstrainedBox(
      constraints: BoxConstraints(maxHeight: maxPanelHeight),
      child: Container(
        key: Key('reader_mobile_panel_${tab.name}'),
        width: double.infinity,
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: const BorderRadius.vertical(top: Radius.circular(18)),
          border: Border(top: BorderSide(color: colors.hairline)),
          boxShadow: <BoxShadow>[
            BoxShadow(
              color: Colors.black.withValues(alpha: colors.isDark ? 0.28 : 0.08),
              blurRadius: 16,
              offset: const Offset(0, -4),
            ),
          ],
        ),
        child: Material(
          type: MaterialType.transparency,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 8, bottom: 4),
                child: Container(
                  width: 32,
                  height: 3.5,
                  decoration: BoxDecoration(
                    color: colors.hairline,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              if (needsScrollWrapper)
                Flexible(
                  child: SingleChildScrollView(
                    child: content,
                  ),
                )
              else
                Flexible(child: content),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildMobileTocPanel(PsyberColors colors, double maxHeight) {
    final toc = _toc;
    if (toc == null || toc.chapters.isEmpty) {
      return SizedBox(
        height: 160,
        child: Center(
          child: Text('暂无目录信息', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
        ),
      );
    }
    return SizedBox(
      height: math.min(maxHeight, 480.0),
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
            child: _buildTocModeSwitcher(
              colors,
              isSearch: _tocSearchMode,
              onSelect: (next) => _setState(() => _tocSearchMode = next),
            ),
          ),
          if (_tocSearchMode)
            Expanded(
              child: _buildBookSearchBody(
                colors,
                onTapHit: (hit) {
                  _bookSearchDebounce?.cancel();
                  _setState(() => _activeBottomTab = null);
                  unawaited(
                    _jumpToChapterWithOrigin(
                      hit.chapterIndex,
                      targetPara: hit.paraIndex,
                      recordSameChapterOrigin: true,
                    ),
                  );
                },
              ),
            )
          else ...[
          Padding(
            padding: const EdgeInsets.fromLTRB(18, 2, 18, 10),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    widget.bookTitle,
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  '共 ${toc.chapterCount} 章',
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.inkQuiet,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: colors.hairline),
          Expanded(
            child: Stack(
              children: [
                _buildTocChapterList(
                  colors,
                  toc: toc,
                  controller: _tocScrollCtrl,
                  padding: const EdgeInsets.only(bottom: 52),
                  onToggleCollapse: (tocKey) {
                    _setState(() {
                      if (!_collapsedTocKeys.remove(tocKey)) {
                        _collapsedTocKeys.add(tocKey);
                      }
                    });
                  },
                  onSelectEntry: (entry) {
                    _setState(() => _activeBottomTab = null);
                    unawaited(_jumpToChapterWithOrigin(
                      entry.chapterIndex,
                      targetPara: entry.paraIndex,
                    ));
                  },
                ),
                Positioned(
                  left: 0,
                  right: 0,
                  bottom: 10,
                  child: Center(
                    child: Material(
                      key: const Key('reader_toc_jump_pill'),
                      color: colors.mineralCanvas,
                      elevation: 2,
                      shadowColor: Colors.black.withValues(alpha: 0.12),
                      shape: StadiumBorder(side: BorderSide(color: colors.hairline)),
                      child: InkWell(
                        customBorder: const StadiumBorder(),
                        onTap: () {
                          if (!_tocScrollCtrl.hasClients) return;
                          final pos = _tocScrollCtrl.position;
                          final target = _tocAtBottom
                              ? ((_chapterIndex - 1) / math.max(1, toc.chapters.length) *
                                      pos.maxScrollExtent)
                                  .clamp(0.0, pos.maxScrollExtent)
                              : pos.maxScrollExtent;
                          unawaited(
                            _tocScrollCtrl.animateTo(
                              target,
                              duration: const Duration(milliseconds: 260),
                              curve: Curves.easeOutCubic,
                            ),
                          );
                        },
                        child: Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                _tocAtBottom
                                    ? PhosphorIconsLight.arrowUp
                                    : PhosphorIconsLight.arrowDown,
                                size: 13,
                                color: colors.inkDeep,
                              ),
                              const SizedBox(width: 5),
                              Text(
                                _tocAtBottom ? '回当前章' : '去底部',
                                style: TextStyle(fontSize: 12, color: colors.inkDeep),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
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

  Widget _buildMobileNotesPanel(PsyberColors colors, double maxHeight) {
    final notes = _activeChapter?.notes ?? const <HubNoteView>[];
    final userFrac = _computeBookProgressFraction(_chapterIndex, _currentParaIndex);
    final userPct = (userFrac * 100).round();
    final residentCh = _toc?.residentCoord?.chapterIndex ?? 0;

    return SizedBox(
      height: math.min(maxHeight, 480.0),
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 6, 16, 10),
            child: Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(14),
                border: Border.all(color: colors.hairline),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    widget.bookTitle,
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '第 $_chapterIndex / $_totalChapters 章 · $userPct%${residentCh > 0 ? ' · ${_residentName()} 第 $residentCh 章' : ''}',
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.inkQuiet,
                      fontFeatures: PsyberTheme.tabularFigures,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const SizedBox(height: 10),
                  SizedBox(
                    width: double.infinity,
                    child: OutlinedButton.icon(
                      key: const Key('reader_book_detail_button'),
                      onPressed: () {
                        _setState(() => _activeBottomTab = null);
                        unawaited(_openBookDetailPage());
                      },
                      icon: const Icon(PhosphorIconsLight.notebook, size: 15),
                      label: const Text('书籍手账', style: TextStyle(fontSize: 12.5)),
                      style: OutlinedButton.styleFrom(
                        visualDensity: VisualDensity.compact,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          _buildUnreadNotesBanner(
            colors,
            margin: const EdgeInsets.fromLTRB(16, 0, 16, 10),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(18, 0, 18, 8),
            child: Row(
              children: [
                Text(
                  '第 $_chapterIndex 章批注（${notes.length}）',
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkQuiet,
                    fontFeatures: PsyberTheme.tabularFigures,
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: ReaderNotesListView(
              colors: colors,
              notes: notes,
              residentName: _residentName(),
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
              onOpenLockedNote: (n) => unawaited(_openLockedNote(n)),
              onReplyNote: (n) => unawaited(_openReplyNoteComposer(n)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildMobileProgressPanel(PsyberColors colors) {
    final total = _totalChapters;
    final actualFrac = _computeBookProgressFraction(_chapterIndex, _currentParaIndex);
    final displayFrac = (_progressDragFraction ?? actualFrac).clamp(0.0, 1.0);
    final displayPct = (displayFrac * 100).round();
    final previewChapter = _progressDragFraction != null
        ? _chapterForProgressFraction(displayFrac)
        : null;
    final previewChIdx = previewChapter?.chapterIndex ?? _chapterIndex;
    final previewTitle = previewChapter?.title ?? _activeChapter?.title ?? '第 $previewChIdx 章';
    final residentCoord = _toc?.residentCoord;
    final residentCh = residentCoord?.chapterIndex ?? 0;
    final residentFrac = residentCoord != null && residentCh > 0
        ? _computeBookProgressFraction(residentCh, residentCoord.paraIndex)
        : null;
    final notesCount = _activeChapter?.notes.length ?? 0;

    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 14),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: Column(
                  children: [
                    Text(
                      '$displayPct%',
                      style: TextStyle(
                        fontSize: 20,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                        fontFeatures: PsyberTheme.tabularFigures,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      _formatRemainingReadingTime(displayFrac),
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.inkQuiet,
                        fontFeatures: PsyberTheme.tabularFigures,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              Container(width: 1, height: 28, color: colors.hairline),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  child: Column(
                    children: [
                      Text(
                        '第 $previewChIdx / $total 章',
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                          fontFeatures: PsyberTheme.tabularFigures,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        previewTitle,
                        style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ),
                ),
              ),
              Container(width: 1, height: 28, color: colors.hairline),
              Expanded(
                child: Column(
                  children: [
                    Text(
                      residentCh > 0 ? '第 $residentCh 章' : '$notesCount 条',
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: residentCh > 0 ? colors.statusSuccess : colors.inkDeep,
                        fontFeatures: PsyberTheme.tabularFigures,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      residentCh > 0 ? '${_residentName()} 进度' : '本章批注',
                      style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          LayoutBuilder(
            builder: (ctx, constraints) {
              final w = constraints.maxWidth;
              return Container(
                height: 36,
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(18),
                  border: Border.all(color: colors.hairline),
                ),
                child: Stack(
                  alignment: Alignment.center,
                  children: [
                    for (final entry in _unreadHintByChapter().entries)
                      Positioned(
                        left: (16 +
                                (w - 32) *
                                    _computeBookProgressFraction(
                                      entry.key,
                                      entry.value.paraIndex ?? 0,
                                    ) -
                                3)
                            .clamp(12.0, math.max(12.0, w - 18)),
                        child: IgnorePointer(
                          child: Container(
                            key: Key('reader_progress_unread_dot_${entry.key}'),
                            width: 6,
                            height: 6,
                            decoration: BoxDecoration(
                              color: colors.thresholdAmber,
                              shape: BoxShape.circle,
                              border: Border.all(color: colors.letterSurface, width: 1),
                            ),
                          ),
                        ),
                      ),
                    if (residentFrac != null)
                      Positioned(
                        left: (16 + (w - 32) * residentFrac - 4).clamp(12.0, math.max(12.0, w - 20)),
                        child: IgnorePointer(
                          child: Container(
                            width: 8,
                            height: 8,
                            decoration: BoxDecoration(
                              color: colors.statusSuccess,
                              shape: BoxShape.circle,
                              border: Border.all(color: colors.letterSurface, width: 1.5),
                            ),
                          ),
                        ),
                      ),
                    SliderTheme(
                      data: SliderTheme.of(ctx).copyWith(
                        trackHeight: 4,
                        thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 11),
                        overlayShape: const RoundSliderOverlayShape(overlayRadius: 18),
                        activeTrackColor: colors.accent,
                        inactiveTrackColor: colors.hairline,
                        thumbColor: colors.letterSurface,
                      ),
                      child: Slider(
                        key: const Key('reader_progress_slider'),
                        value: displayFrac,
                        min: 0.0,
                        max: 1.0,
                        onChanged: (v) => _setState(() => _progressDragFraction = v),
                        onChangeEnd: (v) {
                          final target = _chapterForProgressFraction(v);
                          _setState(() => _progressDragFraction = null);
                          if (target == null) return;
                          final targetPara = _paraIndexForChapterFraction(target, v);
                          unawaited(
                            _jumpToChapterWithOrigin(
                              target.chapterIndex,
                              targetPara: targetPara,
                              recordSameChapterOrigin:
                                  (targetPara - _currentParaIndex).abs() >= 3,
                            ),
                          );
                        },
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  key: const Key('reader_prev_chapter_button'),
                  onPressed: _chapterIndex > 1
                      ? () => unawaited(_jumpToChapterWithOrigin(_chapterIndex - 1))
                      : null,
                  icon: const Icon(PhosphorIconsLight.caretLeft, size: 15),
                  label: const Text('上一章', style: TextStyle(fontSize: 13)),
                  style: OutlinedButton.styleFrom(
                    shape: const StadiumBorder(),
                    padding: const EdgeInsets.symmetric(vertical: 9),
                  ),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: OutlinedButton.icon(
                  key: const Key('reader_next_chapter_button'),
                  onPressed: _chapterIndex < total
                      ? () => unawaited(_jumpToChapterWithOrigin(_chapterIndex + 1))
                      : null,
                  icon: const Icon(PhosphorIconsLight.caretRight, size: 15),
                  label: const Text('下一章', style: TextStyle(fontSize: 13)),
                  style: OutlinedButton.styleFrom(
                    shape: const StadiumBorder(),
                    padding: const EdgeInsets.symmetric(vertical: 9),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildMobileThemePanel(PsyberColors colors) {
    return ReaderMobileThemePanel(
      appColors: PsyberTheme.of(context),
      colors: colors,
      prefs: _prefs,
      onMutatePrefs: _mutatePrefs,
    );
  }

  Widget _buildMobileTypographyPanel(PsyberColors colors) {
    return ReaderMobileTypographyPanel(
      colors: colors,
      prefs: _prefs,
      onMutatePrefs: _mutatePrefs,
      onEnsureFontReady: _ensureReaderFontReady,
    );
  }

  Widget _buildMobileBottomDock(PsyberColors colors, double viewportHeight) {
    final visible = _showChrome;
    const tabs = <({_ReaderBottomTab tab, Key key, IconData icon, String label})>[
      (
        tab: _ReaderBottomTab.toc,
        key: Key('reader_tab_toc'),
        icon: PhosphorIconsLight.listBullets,
        label: '目录',
      ),
      (
        tab: _ReaderBottomTab.notes,
        key: Key('reader_tab_notes'),
        icon: PhosphorIconsLight.notePencil,
        label: '批注',
      ),
      (
        tab: _ReaderBottomTab.progress,
        key: Key('reader_tab_progress'),
        icon: PhosphorIconsLight.slidersHorizontal,
        label: '进度',
      ),
      (
        tab: _ReaderBottomTab.theme,
        key: Key('reader_tab_theme'),
        icon: PhosphorIconsLight.sun,
        label: '主题',
      ),
      (
        tab: _ReaderBottomTab.typography,
        key: Key('reader_tab_typography'),
        icon: PhosphorIconsLight.textAa,
        label: '排版',
      ),
    ];

    return Positioned(
      left: 0,
      right: 0,
      bottom: 0,
      child: AnimatedSlide(
        key: const Key('reader_mobile_bottom_dock'),
        offset: visible ? Offset.zero : const Offset(0, 1),
        duration: const Duration(milliseconds: 220),
        curve: Curves.easeOutCubic,
        child: AnimatedOpacity(
          opacity: visible ? 1.0 : 0.0,
          duration: const Duration(milliseconds: 180),
          child: IgnorePointer(
            ignoring: !visible,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (visible && _returnOrigin != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 10),
                    child: _buildReturnOriginChip(colors),
                  ),
                if (visible && _activeBottomTab != null)
                  _buildMobileDockPanel(colors, viewportHeight),
                Material(
                  color: colors.letterSurface,
                  elevation: 0,
                  child: Container(
                    decoration: BoxDecoration(
                      border: Border(top: BorderSide(color: colors.hairline)),
                    ),
                    child: SafeArea(
                      top: false,
                      child: SizedBox(
                        height: 54,
                        child: Row(
                          children: tabs.map((item) {
                            final active = _activeBottomTab == item.tab;
                            return Expanded(
                              child: InkWell(
                                key: item.key,
                                onTap: () {
                                  _setState(() {
                                    _progressDragFraction = null;
                                    _activeBottomTab = active ? null : item.tab;
                                  });
                                },
                                child: Column(
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: [
                                    Stack(
                                      clipBehavior: Clip.none,
                                      children: [
                                        Icon(
                                          item.icon,
                                          size: 20,
                                          color: active ? colors.accent : colors.inkQuiet,
                                        ),
                                        if (item.tab == _ReaderBottomTab.notes &&
                                            _unreadHints.isNotEmpty)
                                          Positioned(
                                            right: -3,
                                            top: -2,
                                            child: _buildUnreadDot(
                                              colors,
                                              key: const Key('reader_mobile_notes_tab_unread_dot'),
                                            ),
                                          ),
                                      ],
                                    ),
                                    const SizedBox(height: 2),
                                    Text(
                                      item.label,
                                      style: TextStyle(
                                        fontSize: 10.5,
                                        fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                                        color: active ? colors.accent : colors.inkQuiet,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            );
                          }).toList(growable: false),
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
}
