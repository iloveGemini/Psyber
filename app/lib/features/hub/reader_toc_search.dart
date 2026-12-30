part of 'book_reader_page.dart';

extension _BookReaderTocSearch on _BookReaderPageState {
  Future<void> _runBookSearch(String rawQuery, {VoidCallback? onUpdated}) async {
    final trimmed = rawQuery.trim();
    final seq = ++_bookSearchSeq;
    if (trimmed.isEmpty) {
      if (!mounted) return;
      _setState(() {
        _bookSearchLoading = false;
        _bookSearchError = null;
        _bookSearchResult = null;
      });
      onUpdated?.call();
      return;
    }
    if (mounted) {
      _setState(() {
        _bookSearchLoading = true;
        _bookSearchError = null;
      });
      onUpdated?.call();
    }
    try {
      final res = await widget.controller.searchHubBook(widget.itemId, trimmed, limit: 60);
      if (!mounted || seq != _bookSearchSeq) return;
      _setState(() {
        _bookSearchLoading = false;
        _bookSearchResult = res;
      });
      onUpdated?.call();
    } on ApiException catch (e) {
      if (!mounted || seq != _bookSearchSeq) return;
      _setState(() {
        _bookSearchLoading = false;
        _bookSearchError = e.message;
      });
      onUpdated?.call();
    } catch (_) {
      if (!mounted || seq != _bookSearchSeq) return;
      _setState(() {
        _bookSearchLoading = false;
        _bookSearchError = '搜索全书失败，请稍后再试';
      });
      onUpdated?.call();
    }
  }

  void _onBookSearchChanged(String value, {VoidCallback? onUpdated}) {
    _bookSearchDebounce?.cancel();
    if (value.trim().isEmpty) {
      unawaited(_runBookSearch('', onUpdated: onUpdated));
      return;
    }
    _bookSearchDebounce = Timer(const Duration(milliseconds: 260), () {
      unawaited(_runBookSearch(value, onUpdated: onUpdated));
    });
  }

  Widget _buildTocModeSwitcher(
    PsyberColors colors, {
    required bool isSearch,
    required ValueChanged<bool> onSelect,
  }) {
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: colors.hairline),
      ),
      child: Row(
        children: [
          Expanded(
            child: InkWell(
              key: const Key('reader_toc_mode_search'),
              borderRadius: BorderRadius.circular(999),
              onTap: () => onSelect(true),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 160),
                padding: const EdgeInsets.symmetric(vertical: 7),
                decoration: BoxDecoration(
                  color: isSearch ? colors.letterSurface : Colors.transparent,
                  borderRadius: BorderRadius.circular(999),
                  boxShadow: isSearch
                      ? [
                          BoxShadow(
                            color: Colors.black.withValues(alpha: 0.06),
                            blurRadius: 6,
                            offset: const Offset(0, 1),
                          ),
                        ]
                      : null,
                ),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(
                      PhosphorIconsLight.magnifyingGlass,
                      size: 14,
                      color: isSearch ? colors.inkDeep : colors.inkQuiet,
                    ),
                    const SizedBox(width: 5),
                    Text(
                      '搜本书',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: isSearch ? FontWeight.w600 : FontWeight.w400,
                        color: isSearch ? colors.inkDeep : colors.inkQuiet,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          Expanded(
            child: InkWell(
              key: const Key('reader_toc_mode_toc'),
              borderRadius: BorderRadius.circular(999),
              onTap: () => onSelect(false),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 160),
                padding: const EdgeInsets.symmetric(vertical: 7),
                decoration: BoxDecoration(
                  color: !isSearch ? colors.letterSurface : Colors.transparent,
                  borderRadius: BorderRadius.circular(999),
                  boxShadow: !isSearch
                      ? [
                          BoxShadow(
                            color: Colors.black.withValues(alpha: 0.06),
                            blurRadius: 6,
                            offset: const Offset(0, 1),
                          ),
                        ]
                      : null,
                ),
                child: Center(
                  child: Text(
                    '目录',
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: !isSearch ? FontWeight.w600 : FontWeight.w400,
                      color: !isSearch ? colors.inkDeep : colors.inkQuiet,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBookSearchBody(
    PsyberColors colors, {
    required void Function(HubBookSearchHit hit) onTapHit,
    VoidCallback? onUpdated,
  }) {
    final res = _bookSearchResult;
    final hasQuery = _bookSearchCtrl.text.trim().isNotEmpty;
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
          child: TextField(
            key: const Key('reader_book_search_input'),
            controller: _bookSearchCtrl,
            textInputAction: TextInputAction.search,
            inputFormatters: <TextInputFormatter>[LengthLimitingTextInputFormatter(200)],
            style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
            decoration: InputDecoration(
              hintText: '搜索本书正文关键词…',
              hintStyle: TextStyle(fontSize: 13, color: colors.inkQuiet),
              prefixIcon: Icon(
                PhosphorIconsLight.magnifyingGlass,
                size: 16,
                color: colors.inkQuiet,
              ),
              suffixIcon: hasQuery
                  ? IconButton(
                      icon: Icon(PhosphorIconsLight.xCircle, size: 16, color: colors.inkQuiet),
                      onPressed: () {
                        _bookSearchCtrl.clear();
                        _onBookSearchChanged('', onUpdated: onUpdated);
                      },
                    )
                  : null,
              filled: true,
              fillColor: colors.mineralCanvas,
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: BorderSide(color: colors.hairline),
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: BorderSide(color: colors.hairline),
              ),
              focusedBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: BorderSide(color: colors.accent),
              ),
            ),
            onChanged: (v) => _onBookSearchChanged(v, onUpdated: onUpdated),
            onSubmitted: (v) {
              _bookSearchDebounce?.cancel();
              unawaited(_runBookSearch(v, onUpdated: onUpdated));
            },
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        Expanded(
          child: _bookSearchLoading
              ? Center(
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: colors.accent,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        '正在检索全书…',
                        style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                      ),
                    ],
                  ),
                )
              : _bookSearchError != null
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(20),
                        child: Text(
                          _bookSearchError!,
                          style: TextStyle(fontSize: 12.5, color: colors.accent),
                        ),
                      ),
                    )
                  : res == null || !hasQuery
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(24),
                            child: Text(
                              '输入关键词检索全书',
                              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                            ),
                          ),
                        )
                      : res.hits.isEmpty
                          ? Center(
                              child: Padding(
                                padding: const EdgeInsets.all(24),
                                child: Text(
                                  '未在全书中找到「${res.query}」',
                                  style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                                ),
                              ),
                            )
                          : Column(
                              children: [
                                Container(
                                  width: double.infinity,
                                  padding: const EdgeInsets.fromLTRB(18, 8, 18, 6),
                                  child: Text(
                                    '共找到 ${res.totalMatches} 处${res.truncated ? '（仅展示前 ${res.hits.length} 条）' : ''}',
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.inkQuiet,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                    ),
                                  ),
                                ),
                                Expanded(
                                  child: ListView.separated(
                                    padding: const EdgeInsets.only(bottom: 16),
                                    itemCount: res.hits.length,
                                    separatorBuilder: (_, __) =>
                                        Divider(height: 1, color: colors.hairline),
                                    itemBuilder: (ctx, idx) {
                                      final hit = res.hits[idx];
                                      final safeStart =
                                          hit.matchStart.clamp(0, hit.snippet.length);
                                      final safeEnd = (safeStart + hit.matchLength)
                                          .clamp(safeStart, hit.snippet.length);
                                      return InkWell(
                                        key: Key('reader_book_search_hit_$idx'),
                                        onTap: () => onTapHit(hit),
                                        child: Padding(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 18,
                                            vertical: 11,
                                          ),
                                          child: Column(
                                            crossAxisAlignment: CrossAxisAlignment.start,
                                            children: [
                                              Row(
                                                children: [
                                                  Expanded(
                                                    child: Text(
                                                      hit.chapterTitle,
                                                      maxLines: 1,
                                                      overflow: TextOverflow.ellipsis,
                                                      style: TextStyle(
                                                        fontSize: 12.5,
                                                        fontWeight: FontWeight.w600,
                                                        color: colors.inkDeep,
                                                      ),
                                                    ),
                                                  ),
                                                  const SizedBox(width: 8),
                                                  Text(
                                                    '第 ${hit.chapterIndex} 章 · 第 ${hit.paraIndex + 1} 段',
                                                    style: TextStyle(
                                                      fontSize: 11,
                                                      color: colors.inkQuiet,
                                                      fontFeatures: PsyberTheme.tabularFigures,
                                                    ),
                                                  ),
                                                ],
                                              ),
                                              const SizedBox(height: 5),
                                              Text.rich(
                                                TextSpan(
                                                  style: TextStyle(
                                                    fontSize: 13,
                                                    height: 1.55,
                                                    color: colors.inkQuiet,
                                                  ),
                                                  children: [
                                                    if (safeStart > 0)
                                                      TextSpan(
                                                        text: hit.snippet.substring(0, safeStart),
                                                      ),
                                                    if (safeEnd > safeStart)
                                                      TextSpan(
                                                        text: hit.snippet
                                                            .substring(safeStart, safeEnd),
                                                        style: TextStyle(
                                                          color: colors.accent,
                                                          backgroundColor: colors.accentSoft,
                                                          fontWeight: FontWeight.w600,
                                                        ),
                                                      ),
                                                    if (safeEnd < hit.snippet.length)
                                                      TextSpan(
                                                        text: hit.snippet.substring(safeEnd),
                                                      ),
                                                  ],
                                                ),
                                                maxLines: 3,
                                                overflow: TextOverflow.ellipsis,
                                              ),
                                            ],
                                          ),
                                        ),
                                      );
                                    },
                                  ),
                                ),
                              ],
                            ),
        ),
      ],
    );
  }

  void _showTocSheet() {
    final toc = _toc;
    if (toc == null || toc.chapters.isEmpty) return;
    final colors = _paletteFor(context).colors;
    var searchMode = _tocSearchMode;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: colors.letterSurface,
      builder: (ctx) => Theme(
        data: PsyberTheme.fromColors(colors),
        child: DraggableScrollableSheet(
          expand: false,
          initialChildSize: 0.68,
          minChildSize: 0.4,
          maxChildSize: 0.9,
          builder: (ctx, sc) => StatefulBuilder(
            builder: (sheetCtx, setSheetState) => Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 14, 10, 10),
                  child: Row(
                    children: [
                      Expanded(
                        child: _buildTocModeSwitcher(
                          colors,
                          isSearch: searchMode,
                          onSelect: (next) {
                            searchMode = next;
                            if (mounted) _setState(() => _tocSearchMode = next);
                            setSheetState(() {});
                          },
                        ),
                      ),
                      const SizedBox(width: 6),
                      IconButton(
                        onPressed: () => Navigator.of(ctx).pop(),
                        icon: const Icon(PhosphorIconsLight.x, size: 18),
                      ),
                    ],
                  ),
                ),
                if (searchMode)
                  Expanded(
                    child: _buildBookSearchBody(
                      colors,
                      onUpdated: () {
                        if (sheetCtx.mounted) setSheetState(() {});
                      },
                      onTapHit: (hit) {
                        _bookSearchDebounce?.cancel();
                        Navigator.of(ctx).pop();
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
                    padding: const EdgeInsets.fromLTRB(18, 0, 18, 8),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            widget.bookTitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 14.5,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                        ),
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
                    child: _buildTocChapterList(
                      colors,
                      toc: toc,
                      controller: sc,
                      onToggleCollapse: (tocKey) {
                        if (!_collapsedTocKeys.remove(tocKey)) {
                          _collapsedTocKeys.add(tocKey);
                        }
                        if (mounted) _setState(() {});
                        setSheetState(() {});
                      },
                      onSelectEntry: (entry) {
                        Navigator.of(ctx).pop();
                        unawaited(_jumpToChapterWithOrigin(
                          entry.chapterIndex,
                          targetPara: entry.paraIndex,
                        ));
                      },
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    ).whenComplete(() {
      _bookSearchDebounce?.cancel();
    });
  }

  Widget _buildTocChapterList(
    PsyberColors colors, {
    required HubBookTocView toc,
    required ScrollController controller,
    required ValueChanged<String> onToggleCollapse,
    required ValueChanged<HubBookTocEntry> onSelectEntry,
    EdgeInsetsGeometry padding = EdgeInsets.zero,
  }) {
    final chapterByIndex = <int, HubBookChapterSummary>{
      for (final c in toc.chapters) c.chapterIndex: c,
    };
    final all = toc.tocEntries.isNotEmpty
        ? toc.tocEntries
        : toc.chapters
            .map((c) => HubBookTocEntry(
                  title: c.title,
                  chapterIndex: c.chapterIndex,
                  paraIndex: 0,
                  depth: c.depth,
                ))
            .toList(growable: false);
    final hasHierarchy = all.any((c) => c.depth > 0);

    // 确定当前活跃的目录条目（同章有 #fragment 子条目时，按当前段落落点选中最精确的一项）
    int activeTocIndex = -1;
    for (var i = 0; i < all.length; i++) {
      final e = all[i];
      if (e.chapterIndex != _chapterIndex) continue;
      if (activeTocIndex == -1 || e.paraIndex <= _currentParaIndex) {
        activeTocIndex = i;
      }
    }

    final seenChapters = <int>{};
    final visible = <({
      HubBookTocEntry entry,
      int tocIndex,
      String tocKey,
      bool isPrimary,
      bool hasChildren,
      bool isCollapsed,
    })>[];
    int? hiddenAboveDepth;
    for (var i = 0; i < all.length; i++) {
      final e = all[i];
      final isPrimary = seenChapters.add(e.chapterIndex);
      final d = e.depth.clamp(0, 3);
      if (hiddenAboveDepth != null) {
        if (d > hiddenAboveDepth) continue;
        hiddenAboveDepth = null;
      }
      final tocKey = '${e.chapterIndex}:${e.paraIndex}:$i';
      final hasChildren = i + 1 < all.length && all[i + 1].depth.clamp(0, 3) > d;
      final isCollapsed = hasChildren && _collapsedTocKeys.contains(tocKey);
      if (isCollapsed) {
        hiddenAboveDepth = d;
      }
      visible.add((
        entry: e,
        tocIndex: i,
        tocKey: tocKey,
        isPrimary: isPrimary,
        hasChildren: hasChildren,
        isCollapsed: isCollapsed,
      ));
    }

    return ListView.separated(
      controller: controller,
      padding: padding,
      itemCount: visible.length,
      separatorBuilder: (_, idx) {
        final nextDepth = idx + 1 < visible.length
            ? visible[idx + 1].entry.depth.clamp(0, 3)
            : 0;
        final indent = hasHierarchy ? 18.0 + nextDepth * 18.0 : 18.0;
        return Divider(height: 1, indent: indent, endIndent: 18, color: colors.hairline);
      },
      itemBuilder: (ctx, idx) {
        final item = visible[idx];
        final e = item.entry;
        final ch = chapterByIndex[e.chapterIndex];
        final depth = hasHierarchy ? e.depth.clamp(0, 3) : 0;
        final isCur = item.tocIndex == activeTocIndex;
        final isResident =
            item.isPrimary && toc.residentCoord?.chapterIndex == e.chapterIndex;
        final leftPad = 18.0 + depth * 18.0;
        final titleSize = hasHierarchy
            ? (depth == 0 ? 14.5 : (depth == 1 ? 14.0 : 13.5))
            : 14.0;
        final titleWeight = isCur
            ? FontWeight.w600
            : (hasHierarchy && depth == 0
                ? FontWeight.w600
                : (hasHierarchy && depth == 1 ? FontWeight.w500 : FontWeight.w400));
        final itemKey = item.isPrimary
            ? Key('reader_toc_item_${e.chapterIndex}')
            : Key('reader_toc_item_${e.chapterIndex}_p${e.paraIndex}');
        final toggleKey = item.isPrimary
            ? Key('reader_toc_toggle_${e.chapterIndex}')
            : Key('reader_toc_toggle_${e.chapterIndex}_p${e.paraIndex}');

        return InkWell(
          key: itemKey,
          onTap: () => onSelectEntry(e),
          child: Container(
            color: isCur ? colors.accentSoft.withValues(alpha: 0.45) : Colors.transparent,
            padding: EdgeInsets.fromLTRB(
              item.hasChildren ? math.max(8.0, leftPad - 22.0) : leftPad,
              10,
              18,
              10,
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                if (item.hasChildren)
                  GestureDetector(
                    key: toggleKey,
                    behavior: HitTestBehavior.opaque,
                    onTap: () => onToggleCollapse(item.tocKey),
                    child: Padding(
                      padding: const EdgeInsets.only(right: 4, top: 2, bottom: 2),
                      child: SizedBox(
                        width: 18,
                        height: 18,
                        child: Icon(
                          item.isCollapsed
                              ? PhosphorIconsLight.caretRight
                              : PhosphorIconsLight.caretDown,
                          size: 13,
                          color: colors.inkQuiet,
                        ),
                      ),
                    ),
                  ),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        e.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: titleSize,
                          fontWeight: titleWeight,
                          color: isCur ? colors.accent : colors.inkDeep,
                        ),
                      ),
                      if (item.isPrimary && ch != null) ...[
                        const SizedBox(height: 2),
                        Text(
                          '${ch.charCount} 字${isResident ? ' · ${_residentName()} 读到这里' : ''}',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: colors.inkQuiet,
                            fontFeatures: PsyberTheme.tabularFigures,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (item.isPrimary && _unreadHintChapters.contains(e.chapterIndex)) ...[
                  const SizedBox(width: 8),
                  Tooltip(
                    message: '${_residentName()} 在本章有新批注',
                    child: Container(
                      key: Key('reader_toc_unread_dot_${e.chapterIndex}'),
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(
                        color: colors.thresholdAmber,
                        shape: BoxShape.circle,
                      ),
                    ),
                  ),
                ],
                if (isCur) ...[
                  const SizedBox(width: 8),
                  Icon(
                    PhosphorIconsLight.bookmarkSimple,
                    size: 16,
                    color: colors.accent,
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}
