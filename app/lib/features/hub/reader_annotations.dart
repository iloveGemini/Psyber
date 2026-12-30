part of 'book_reader_page.dart';

extension _BookReaderAnnotations on _BookReaderPageState {
  void _enterMultiSelectMode({({int chapterIndex, int paraIndex})? initial}) {
    _setState(() {
      _multiSelectMode = true;
      _showChrome = true;
      _activeBottomTab = null;
      _progressDragFraction = null;
      _chromeScrollAnchor = _scrollController.hasClients
          ? _scrollController.position.pixels
          : null;

      _selectedText = '';
      _selectionClearedAt = null;
      _hasSelectionNotifier.value = false;
      if (initial != null) {
        _selectedParas.add(initial);
      }
    });
  }

  void _exitMultiSelectMode() {
    _setState(() {
      _multiSelectMode = false;
      _selectedText = '';
      _selectionClearedAt = null;
      _hasSelectionNotifier.value = false;
      _selectedParas.clear();
      _chromeScrollAnchor = _showChrome && _scrollController.hasClients
          ? _scrollController.position.pixels
          : null;
    });
  }

  void _toggleParaMultiSelect(int chapterIndex, int paraIndex) {
    final key = (chapterIndex: chapterIndex, paraIndex: paraIndex);
    _setState(() {
      if (!_selectedParas.remove(key)) {
        _selectedParas.add(key);
      }
      _chapterIndex = chapterIndex;
      _currentParaIndex = paraIndex;
    });
    _scheduleProgressSync();
  }

  ({int chapterIndex, int paraIndex, String text, int count})? _collectMultiSelectPayload() {
    if (_selectedParas.isEmpty) return null;
    final ordered = _selectedParas.toList()
      ..sort((a, b) => a.chapterIndex != b.chapterIndex
          ? a.chapterIndex.compareTo(b.chapterIndex)
          : a.paraIndex.compareTo(b.paraIndex));
    final parts = <String>[];
    for (final item in ordered) {
      final detail = _loadedChapters[item.chapterIndex];
      if (detail == null || item.paraIndex < 0 || item.paraIndex >= detail.paragraphs.length) {
        continue;
      }
      final raw = detail.paragraphs[item.paraIndex];
      final img = parseBookImageToken(raw);
      parts.add(img != null ? (img.alt != null ? '[插图：${img.alt}]' : '[插图]') : raw);
    }
    if (parts.isEmpty) return null;
    return (
      chapterIndex: ordered.first.chapterIndex,
      paraIndex: ordered.first.paraIndex,
      text: parts.join('\n'),
      count: parts.length,
    );
  }

  ({int chapterIndex, int paraIndex}) _resolveAnchorForSelectedText(String selected) {
    final firstLine = selected
        .split('\n')
        .map((s) => s.trim())
        .firstWhere((s) => s.isNotEmpty, orElse: () => selected.trim());
    if (firstLine.isNotEmpty) {
      final probe = firstLine.length > 40 ? firstLine.substring(0, 40) : firstLine;
      final strippedProbe = probe.replaceAll(_footnoteInlineRefRe, '');
      final searchOrder = <int>[
        _chapterIndex,
        for (int ch = _minLoadedChapter; ch <= _maxLoadedChapter; ch++)
          if (ch != _chapterIndex) ch,
      ];
      for (final ch in searchOrder) {
        final detail = _loadedChapters[ch];
        if (detail == null) continue;
        for (int p = 0; p < detail.paragraphs.length; p++) {
          final para = detail.paragraphs[p];
          if (para.contains(probe)) {
            return (chapterIndex: ch, paraIndex: p);
          }
          if (strippedProbe.isNotEmpty &&
              para.replaceAll(_footnoteInlineRefRe, '').contains(strippedProbe)) {
            return (chapterIndex: ch, paraIndex: p);
          }
        }
      }
    }
    return (chapterIndex: _chapterIndex, paraIndex: _currentParaIndex);
  }

  Widget _buildSelectionContextMenu(
    BuildContext context,
    SelectableRegionState selectableRegionState,
  ) {
    final selected = _selectedText.trim();
    if (selected.isEmpty) {
      return const SizedBox.shrink();
    }
    final anchor = _resolveAnchorForSelectedText(selected);
    return AdaptiveTextSelectionToolbar.buttonItems(
      anchors: selectableRegionState.contextMenuAnchors,
      buttonItems: <ContextMenuButtonItem>[
        ContextMenuButtonItem(
          label: '摘录',
          onPressed: () {
            selectableRegionState.clearSelection();
            _selectedText = '';
            unawaited(
              _openNoteComposer(
                chapterIndex: anchor.chapterIndex,
                paraIndex: anchor.paraIndex,
                quoteText: selected,
                noteType: 'excerpt',
              ),
            );
          },
        ),
        ContextMenuButtonItem(
          label: '写批注',
          onPressed: () {
            selectableRegionState.clearSelection();
            _selectedText = '';
            unawaited(
              _openNoteComposer(
                chapterIndex: anchor.chapterIndex,
                paraIndex: anchor.paraIndex,
                quoteText: selected,
                noteType: 'note',
              ),
            );
          },
        ),
        ContextMenuButtonItem(
          label: '带这段去聊',
          onPressed: () {
            selectableRegionState.clearSelection();
            _selectedText = '';
            _discussParagraph(anchor.chapterIndex, anchor.paraIndex, selected);
          },
        ),
        ContextMenuButtonItem(
          label: '多选段落',
          onPressed: () {
            selectableRegionState.clearSelection();
            _selectedText = '';
            _enterMultiSelectMode(initial: anchor);
          },
        ),
        ContextMenuButtonItem(
          label: '复制',
          onPressed: () {
            selectableRegionState.clearSelection();
            _selectedText = '';
            unawaited(Clipboard.setData(ClipboardData(text: selected)));
            _showToast('已复制选中文字');
          },
        ),
      ],
    );
  }

  Future<void> _openReplyNoteComposer(
    HubNoteView rootNote, {
    int? chapterIndex,
  }) async {
    final colors = _paletteFor(context).colors;
    final parentWho = rootNote.actor == 'resident' ? _residentName() : '我';
    final preview = (rootNote.body ?? '').trim();
    final text = await showDialog<String>(
      context: context,
      builder: (_) => Theme(
        data: PsyberTheme.fromColors(colors),
        child: _ReaderNoteReplyDialog(
          title: '贴在$parentWho的纸条下面接茬',
          parentPreview: preview,
        ),
      ),
    );
    if (text != null && text.trim().isNotEmpty && mounted) {
      try {
        await widget.controller.addHubNote(
          widget.itemId,
          body: text.trim(),
          replyToNoteId: rootNote.id,
        );
        _showToast('已贴上接茬纸条');
        await _refreshActiveChapterSilent(chapterIndex: chapterIndex ?? _chapterIndex);
      } on ApiException catch (e) {
        _showToast(e.message);
      } catch (_) {
        _showToast('贴回复纸条失败');
      }
    }
  }

  Future<void> _openNoteComposer({
    required int chapterIndex,
    required int paraIndex,
    String? quoteText,
    String noteType = 'note',
  }) async {
    final colors = _paletteFor(context).colors;
    final result = await showDialog<({String body, String quote, String noteType, bool spoilerGuard})?>(
      context: context,
      builder: (_) => Theme(
        data: PsyberTheme.fromColors(colors),
        child: ReaderNoteDialog(
          chapterIndex: chapterIndex,
          paraIndex: paraIndex,
          initialQuote: quoteText ?? '',
          initialNoteType: noteType,
        ),
      ),
    );
    if (result == null || result.body.isEmpty || !mounted) return;
    try {
      await widget.controller.addHubNote(
        widget.itemId,
        body: result.body,
        noteType: result.noteType,
        quoteText: result.quote.isEmpty ? null : result.quote,
        chapter: chapterIndex,
        para: paraIndex,
        spoilerGuard: result.spoilerGuard,
      );
      _showToast('已保存批注');
      _setState(() {

        _multiSelectMode = false;
        _selectedParas.clear();
      });
      await _refreshActiveChapterSilent(chapterIndex: chapterIndex);
    } on ApiException catch (e) {
      _showToast(e.message);
    } catch (_) {
      _showToast('保存批注失败');
    }
  }

  Future<void> _openLockedNote(HubNoteView note, {int? chapterIndex}) async {
    try {
      await widget.controller.openHubNote(widget.itemId, note.id);
      await _refreshActiveChapterSilent(chapterIndex: chapterIndex ?? _chapterIndex);
    } on ApiException catch (e) {
      _showToast(e.message);
    } catch (_) {
      _showToast('拆阅批注失败');
    }
  }

  void _discussParagraph(int chapterIndex, int paraIndex, String paraText) {
    final img = parseBookImageToken(paraText);
    final displayText = img != null
        ? (img.alt != null ? '[插图：${img.alt}]' : '[插图]')
        : (paraText.length > 600 ? '${paraText.substring(0, 600)}…' : paraText);
    final prompt = '读到《${widget.bookTitle}》第 $chapterIndex 章：\n「$displayText」\n';
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    if (isWide) {
      if (_showSidePanel) {
        _setState(() {
          _sideTab = 1;
          _multiSelectMode = false;
          _selectedParas.clear();
          _chatInputCtrl.text = prompt;
          _chatInputCtrl.selection = TextSelection.collapsed(offset: prompt.length);
        });
      } else {
        _setState(() {
          _multiSelectMode = false;
          _selectedParas.clear();
        });
        widget.controller.openFloatChatWithDraft(prompt);
      }
      return;
    }
    _setState(() {
      _multiSelectMode = false;
      _selectedParas.clear();
      _activeBottomTab = null;
      _progressDragFraction = null;
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      widget.controller.openFloatChatWithDraft(prompt);
    });
  }

  Future<void> _sendSideChat() async {
    final text = _chatInputCtrl.text.trim();
    if (text.isEmpty || _sendingChat) return;
    _setState(() => _sendingChat = true);
    _chatInputCtrl.clear();
    try {
      if (_isCoReadingThisBook) {
        await widget.controller.updateReadingViewport(
          itemId: widget.itemId,
          chapterIndex: _chapterIndex,
          paraIndex: _currentParaIndex,
          syncProgress: true,
        );
      }
      await widget.controller.sendMessage(text);
    } catch (_) {
      _showToast('发送消息失败');
    } finally {
      if (mounted) _setState(() => _sendingChat = false);
    }
  }

  void _showImageLightbox(String url, Map<String, String> headers, String? caption) {
    final colors = _paletteFor(context).colors;
    unawaited(
      runWithPsyberLightboxOverlay(
        () => showDialog<void>(
      context: context,
      builder: (ctx) => Theme(
        data: PsyberTheme.fromColors(colors),
        child: Dialog(
          backgroundColor: colors.letterSurface,
          insetPadding: const EdgeInsets.all(20),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 880, maxHeight: 720),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 10, 8, 6),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          caption ?? '正文插图',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      IconButton(
                        onPressed: () => Navigator.of(ctx).pop(),
                        icon: const Icon(PhosphorIconsLight.x, size: 18),
                      ),
                    ],
                  ),
                ),
                Divider(height: 1, color: colors.hairline),
                Flexible(
                  child: InteractiveViewer(
                    minScale: 0.75,
                    maxScale: 4.0,
                    child: Padding(
                      padding: const EdgeInsets.all(14),
                      child: Image.network(
                        url,
                        headers: headers,
                        fit: BoxFit.contain,
                        errorBuilder: (_, __, ___) => Padding(
                          padding: const EdgeInsets.all(24),
                          child: Text('插图加载失败', style: TextStyle(color: colors.inkQuiet)),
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
    ),
      ),
    );
  }

  Future<void> _showHighlightCardStack({
    required int chapterIndex,
    required int paraIndex,
    required String quoteText,
    required List<HubNoteView> initialNotes,
  }) async {
    final palette = _paletteFor(context);
    final colors = palette.colors;
    final cleanQuote = quoteText.trim();
    if (cleanQuote.isEmpty) return;
    final initialNoteIds = initialNotes.map((n) => n.id).toSet();
    final unlockedInSessionIds = <String>{};

    await showGeneralDialog<void>(
      context: context,
      barrierDismissible: true,
      barrierLabel: '关闭划线批注卡片',
      barrierColor: Colors.black.withValues(alpha: 0.52),
      transitionDuration: const Duration(milliseconds: 180),
      pageBuilder: (dialogCtx, _, __) {
        return Theme(
          data: PsyberTheme.fromColors(colors),
          child: StatefulBuilder(
            builder: (ctx, setDialogState) {
              // 每次重建取最新章节批注，拆阅防剧透批注后可原地刷新；
              // 已解锁批注仅按 initialNoteIds 或引用重叠归入，避免串入同段其他划线或跨段短词批注
              final latestChapterNotes =
                  _loadedChapters[chapterIndex]?.notes ?? const <HubNoteView>[];
              final matchedIds = <String>{};
              final paraNotes = <HubNoteView>[];
              for (final n in latestChapterNotes) {
                var matched =
                    initialNoteIds.contains(n.id) || unlockedInSessionIds.contains(n.id);
                if (!matched) {
                  final decoded = decodeBookProgress(n.anchorOrder);
                  final nPara = decoded.chapterIndex == chapterIndex ? decoded.paraIndex : 0;
                  if (nPara == paraIndex) {
                    final q = n.quoteText?.trim() ?? '';
                    if (n.locked && q.isEmpty) {
                      // 仅对无 quoteText 的旧锁定批注兜底；有引文的锁定批注按引文重叠匹配，避免同段串卡
                      matched = true;
                    } else if (q.isNotEmpty &&
                        (q == cleanQuote ||
                            q.contains(cleanQuote) ||
                            cleanQuote.contains(q))) {
                      matched = true;
                    }
                  }
                }
                if (matched) {
                  matchedIds.add(n.id);
                  paraNotes.add(n);
                }
              }
              // 把挂载在当前划线主纸条下的接茬子纸条一并收入叠卡（子纸条本身不重复携带 quoteText）
              for (final n in latestChapterNotes) {
                if (!matchedIds.contains(n.id) &&
                    n.replyToNoteId != null &&
                    matchedIds.contains(n.replyToNoteId)) {
                  matchedIds.add(n.id);
                  paraNotes.add(n);
                }
              }
              final stackNotes = paraNotes.isNotEmpty ? paraNotes : initialNotes;
              final fontFamily = ReaderFontManager.instance.primaryFontFamily(_prefs.fontFamily);
              final fontFallback =
                  ReaderFontManager.instance.fontFamilyFallback(_prefs.fontFamily);

              Widget buildActionBtn({
                required Key key,
                required IconData icon,
                required String label,
                required VoidCallback onTap,
                Color? tint,
              }) {
                final fg = tint ?? colors.inkDeep;
                return Expanded(
                  child: InkWell(
                    key: key,
                    borderRadius: BorderRadius.circular(10),
                    onTap: onTap,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 8),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(icon, size: 19, color: fg),
                          const SizedBox(height: 4),
                          Text(
                            label,
                            style: TextStyle(fontSize: 11.5, color: fg),
                          ),
                        ],
                      ),
                    ),
                  ),
                );
              }

              return SafeArea(
                child: Material(
                  type: MaterialType.transparency,
                  child: Center(
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 20),
                      child: ConstrainedBox(
                        constraints: BoxConstraints(
                          maxWidth: 460,
                          maxHeight: MediaQuery.sizeOf(ctx).height * 0.84,
                        ),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Flexible(
                              child: SingleChildScrollView(
                                child: Column(
                                  key: const Key('reader_highlight_stack_dialog'),
                                  mainAxisSize: MainAxisSize.min,
                                  crossAxisAlignment: CrossAxisAlignment.stretch,
                                  children: [
                                    // 顶卡：原文划线引用 + 4 动作栏
                                    Container(
                                      key: const Key('reader_highlight_quote_card'),
                                      padding: const EdgeInsets.fromLTRB(18, 16, 18, 10),
                                      decoration: BoxDecoration(
                                        color: colors.letterSurface,
                                        borderRadius: BorderRadius.circular(16),
                                        border: Border.all(color: colors.hairline),
                                        boxShadow: [
                                          BoxShadow(
                                            color: Colors.black.withValues(alpha: 0.16),
                                            blurRadius: 20,
                                            offset: const Offset(0, 8),
                                          ),
                                        ],
                                      ),
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.start,
                                        children: [
                                          Text(
                                            '“',
                                            style: TextStyle(
                                              fontSize: 34,
                                              height: 0.85,
                                              fontWeight: FontWeight.w700,
                                              color: colors.inkQuiet.withValues(alpha: 0.5),
                                            ),
                                          ),
                                          const SizedBox(height: 6),
                                          Text(
                                            cleanQuote,
                                            style: TextStyle(
                                              fontSize: 16,
                                              height: 1.65,
                                              color: colors.inkDeep,
                                              fontFamily: fontFamily,
                                              fontFamilyFallback: fontFallback,
                                            ),
                                          ),
                                          const SizedBox(height: 10),
                                          Text(
                                            '第 $chapterIndex 章 · 第 ${paraIndex + 1} 段 · 共 ${stackNotes.length} 条批注',
                                            style: TextStyle(
                                              fontSize: 11.5,
                                              color: colors.inkQuiet,
                                              fontFeatures: PsyberTheme.tabularFigures,
                                            ),
                                          ),
                                          const SizedBox(height: 12),
                                          Divider(height: 1, color: colors.hairline),
                                          const SizedBox(height: 4),
                                          Row(
                                            children: [
                                              buildActionBtn(
                                                key: const Key('reader_highlight_action_copy'),
                                                icon: PhosphorIconsLight.copy,
                                                label: '复制',
                                                onTap: () {
                                                  Clipboard.setData(
                                                    ClipboardData(text: cleanQuote),
                                                  );
                                                  Navigator.of(dialogCtx).pop();
                                                  _showToast('已复制划线内容');
                                                },
                                              ),
                                              buildActionBtn(
                                                key: const Key('reader_highlight_action_note'),
                                                icon: PhosphorIconsLight.notePencil,
                                                label: '写批注',
                                                onTap: () {
                                                  Navigator.of(dialogCtx).pop();
                                                  unawaited(
                                                    _openNoteComposer(
                                                      chapterIndex: chapterIndex,
                                                      paraIndex: paraIndex,
                                                      quoteText: cleanQuote,
                                                      noteType: 'note',
                                                    ),
                                                  );
                                                },
                                              ),
                                              buildActionBtn(
                                                key: const Key('reader_highlight_action_excerpt'),
                                                icon: PhosphorIconsLight.bookmarkSimple,
                                                label: '摘录',
                                                onTap: () {
                                                  Navigator.of(dialogCtx).pop();
                                                  unawaited(
                                                    _openNoteComposer(
                                                      chapterIndex: chapterIndex,
                                                      paraIndex: paraIndex,
                                                      quoteText: cleanQuote,
                                                      noteType: 'excerpt',
                                                    ),
                                                  );
                                                },
                                              ),
                                              buildActionBtn(
                                                key: const Key('reader_highlight_action_chat'),
                                                icon: PhosphorIconsLight.chatCircleText,
                                                label: '带这段去聊',
                                                tint: colors.accent,
                                                onTap: () {
                                                  Navigator.of(dialogCtx).pop();
                                                  _discussParagraph(
                                                    chapterIndex,
                                                    paraIndex,
                                                    cleanQuote,
                                                  );
                                                },
                                              ),
                                            ],
                                          ),
                                        ],
                                      ),
                                    ),
                                    // 下方逐张批注卡（两层接茬结构，支持防剧透原地拆阅与贴在下面接茬）
                                    for (final thread in groupHubNotesTwoLevel(stackNotes)) ...[
                                      const SizedBox(height: 12),
                                      _buildHighlightStackNoteCard(
                                        colors,
                                        thread.root,
                                        replies: thread.replies,
                                        topQuote: cleanQuote,
                                        onUnlock: (target) async {
                                          unlockedInSessionIds.add(target.id);
                                          await _openLockedNote(
                                            target,
                                            chapterIndex: chapterIndex,
                                          );
                                          if (ctx.mounted) {
                                            setDialogState(() {});
                                          }
                                        },
                                        onReply: (rootNote) async {
                                          await _openReplyNoteComposer(
                                            rootNote,
                                            chapterIndex: chapterIndex,
                                          );
                                          if (ctx.mounted) {
                                            setDialogState(() {});
                                          }
                                        },
                                      ),
                                    ],
                                  ],
                                ),
                              ),
                            ),
                            const SizedBox(height: 14),
                            // 底部圆形 × 关闭按钮
                            Material(
                              key: const Key('reader_highlight_stack_close'),
                              color: colors.inkDeep.withValues(alpha: 0.86),
                              shape: const CircleBorder(),
                              child: InkWell(
                                customBorder: const CircleBorder(),
                                onTap: () => Navigator.of(dialogCtx).pop(),
                                child: SizedBox(
                                  width: 44,
                                  height: 44,
                                  child: Icon(
                                    PhosphorIconsLight.x,
                                    size: 20,
                                    color: colors.letterSurface,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              );
            },
          ),
        );
      },
    );
  }

  Widget _buildHighlightStackNoteCard(
    PsyberColors colors,
    HubNoteView note, {
    List<HubNoteView> replies = const <HubNoteView>[],
    required String topQuote,
    required Future<void> Function(HubNoteView target) onUnlock,
    required Future<void> Function(HubNoteView rootNote) onReply,
  }) {
    final isResident = note.actor == 'resident';
    final who = isResident ? _residentName() : '我';
    final accent = isResident ? colors.statusSuccess : colors.accent;
    final badge = note.noteType == 'excerpt' ? '摘录' : '批注';
    final initial = who.isNotEmpty ? who.characters.first : (isResident ? 'T' : '我');
    final noteQuote = note.quoteText?.trim() ?? '';

    return Container(
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: colors.hairline),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.12),
            blurRadius: 16,
            offset: const Offset(0, 6),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 24,
                height: 24,
                decoration: BoxDecoration(
                  color: isResident ? colors.celadonWash : colors.accentSoft,
                  shape: BoxShape.circle,
                ),
                alignment: Alignment.center,
                child: Text(
                  initial,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w600,
                    color: accent,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  who,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
              ),
              if (!note.locked)
                InkWell(
                  key: Key('reader_stack_reply_note_${note.id}'),
                  borderRadius: BorderRadius.circular(8),
                  onTap: () => unawaited(onReply(note)),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          PhosphorIconsLight.arrowBendDownRight,
                          size: 12.5,
                          color: colors.inkQuiet,
                        ),
                        const SizedBox(width: 3),
                        Text(
                          '接茬',
                          style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                        ),
                      ],
                    ),
                  ),
                ),
              const SizedBox(width: 4),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                decoration: BoxDecoration(
                  color: isResident ? colors.celadonWash : colors.accentSoft,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Text(
                  badge,
                  style: TextStyle(fontSize: 11, color: accent),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (note.locked)
            InkWell(
              borderRadius: BorderRadius.circular(10),
              onTap: () => unawaited(onUnlock(note)),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                decoration: BoxDecoration(
                  color: colors.celadonWash,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: colors.hairline),
                ),
                child: Row(
                  children: [
                    Icon(PhosphorIconsLight.lockSimple, size: 15, color: colors.statusSuccess),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        '$who 在这里留了一条防剧透批注 · 点此拆阅',
                        style: TextStyle(fontSize: 12.5, color: colors.statusSuccess),
                      ),
                    ),
                  ],
                ),
              ),
            )
          else ...[
            if (noteQuote.isNotEmpty && noteQuote != topQuote)
              Container(
                margin: const EdgeInsets.only(bottom: 8),
                padding: const EdgeInsets.fromLTRB(10, 5, 10, 5),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(6),
                  border: Border(left: BorderSide(color: accent, width: 2.5)),
                ),
                child: Text(
                  noteQuote,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 12, height: 1.5, color: colors.inkQuiet),
                ),
              ),
            Text(
              (note.body ?? '').trim().isNotEmpty ? note.body!.trim() : '（仅划线摘录）',
              style: TextStyle(fontSize: 14, height: 1.65, color: colors.inkDeep),
            ),
          ],
          if (replies.isNotEmpty) ...[
            const SizedBox(height: 10),
            Container(
              margin: const EdgeInsets.only(left: 6),
              padding: const EdgeInsets.only(left: 10),
              decoration: BoxDecoration(
                border: Border(left: BorderSide(color: colors.hairlineWarm, width: 2)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var i = 0; i < replies.length; i++) ...[
                    if (i > 0) const SizedBox(height: 8),
                    Builder(
                      builder: (ctx) {
                        final r = replies[i];
                        final rRes = r.actor == 'resident';
                        final rWho = rRes ? _residentName() : '我';
                        return Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              rWho,
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                                color: rRes ? colors.statusSuccess : colors.accent,
                              ),
                            ),
                            const SizedBox(height: 3),
                            if (r.locked)
                              InkWell(
                                onTap: () => unawaited(onUnlock(r)),
                                child: Text(
                                  '$rWho 留了一条防剧透接茬 · 点此拆阅',
                                  style: TextStyle(fontSize: 12, color: colors.statusSuccess),
                                ),
                              )
                            else
                              Text(
                                r.body ?? '',
                                style: TextStyle(
                                  fontSize: 13.5,
                                  height: 1.55,
                                  color: colors.inkDeep,
                                ),
                              ),
                          ],
                        );
                      },
                    ),
                  ],
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  Map<int, List<HubNoteView>> _groupNotesByPara(
    int chapterIndex,
    List<HubNoteView> notes, {
    List<String> paragraphs = const <String>[],
  }) {
    final map = <int, List<HubNoteView>>{};
    for (final n in notes) {
      final decoded = decodeBookProgress(n.anchorOrder);
      var pIdx = decoded.chapterIndex == chapterIndex ? decoded.paraIndex : 0;
      if (paragraphs.isNotEmpty) {
        pIdx = pIdx.clamp(0, paragraphs.length - 1);
        // 若旧批注 anchorOrder 偏了一段但 quoteText 在本章某段内，自动吸附到原文所在段以恢复下划线
        final rawQuote = n.quoteText?.trim() ?? '';
        if (!n.locked && rawQuote.length >= 4) {
          final firstLine = rawQuote.split('\n').first.trim();
          final probe = firstLine.length >= 4 ? firstLine : rawQuote;
          if (!paragraphs[pIdx].contains(probe)) {
            for (var i = 0; i < paragraphs.length; i++) {
              if (paragraphs[i].contains(probe)) {
                pIdx = i;
                break;
              }
            }
          }
        }
      }
      map.putIfAbsent(pIdx, () => <HubNoteView>[]).add(n);
    }
    return map;
  }

  Widget _buildUnreadDot(PsyberColors colors, {Key? key}) {
    return Container(
      key: key,
      width: 6,
      height: 6,
      decoration: BoxDecoration(
        color: colors.thresholdAmber,
        shape: BoxShape.circle,
      ),
    );
  }

  Widget _buildUnreadNotesBanner(PsyberColors colors, {EdgeInsetsGeometry? margin}) {
    final hints = _unreadHints;
    if (hints.isEmpty) return const SizedBox.shrink();
    final hasOverflow = hints.length > 4;
    final visibleHints = _unreadBannerExpanded || !hasOverflow
        ? hints
        : hints.take(4).toList(growable: false);
    return Container(
      key: const Key('reader_unread_notes_banner'),
      margin: margin ?? const EdgeInsets.fromLTRB(12, 10, 12, 8),
      padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
      decoration: BoxDecoration(
        color: colors.slipPaper,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.thresholdAmber.withValues(alpha: 0.38)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              _buildUnreadDot(colors),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  '${_residentName()} 有 ${hints.length} 条新批注/接茬',
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
              ),
              IconButton(
                key: const Key('reader_unread_notes_dismiss'),
                tooltip: '忽略全部提示',
                constraints: const BoxConstraints.tightFor(width: 24, height: 24),
                padding: EdgeInsets.zero,
                icon: Icon(PhosphorIconsLight.x, size: 13, color: colors.inkQuiet),
                onPressed: () => _setState(() {
                  _dismissedHintNoteIds.addAll(hints.map((h) => h.noteId));
                  _unreadBannerExpanded = false;
                }),
              ),
            ],
          ),
          const SizedBox(height: 4),
          for (final hint in visibleHints)
            InkWell(
              key: Key('reader_unread_note_item_${hint.noteId}'),
              borderRadius: BorderRadius.circular(8),
              onTap: () {
                _setState(() {
                  _dismissedHintNoteIds.add(hint.noteId);
                  _activeBottomTab = null;
                });
                unawaited(
                  _jumpToChapterWithOrigin(
                    hint.chapterIndex!,
                    targetPara: hint.paraIndex ?? 0,
                    recordSameChapterOrigin: true,
                  ),
                );
              },
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 5),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        hint.isReplyToUser
                            ? '在${hint.anchorLabel ?? '第 ${hint.chapterIndex} 章'}接了你的纸条'
                            : '在${hint.anchorLabel ?? '第 ${hint.chapterIndex} 章'}新贴了纸条',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkDeep),
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      '去看看',
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w500,
                        color: colors.accent,
                      ),
                    ),
                    Icon(PhosphorIconsLight.caretRight, size: 12, color: colors.accent),
                  ],
                ),
              ),
            ),
          if (hasOverflow)
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton(
                key: const Key('reader_unread_notes_expand'),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                  minimumSize: const Size(0, 24),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: () => _setState(() {
                  _unreadBannerExpanded = !_unreadBannerExpanded;
                }),
                child: Text(
                  _unreadBannerExpanded ? '收起' : '展开其余 ${hints.length - 4} 条',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildNotesPane(PsyberColors colors, {bool inBottomSheet = false}) {
    final notes = _activeChapter?.notes ?? const <HubNoteView>[];
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 10, 10),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '第 $_chapterIndex 章批注（${notes.length}）',
                  style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: colors.inkDeep),
                ),
              ),

              if (inBottomSheet)
                IconButton(
                  onPressed: () => Navigator.of(context).pop(),
                  icon: const Icon(PhosphorIconsLight.x, size: 17),
                ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        _buildUnreadNotesBanner(colors),
        Expanded(
          child: ReaderNotesListView(
            colors: colors,
            notes: notes,
            residentName: _residentName(),
            onOpenLockedNote: (n) => unawaited(_openLockedNote(n)),
            onReplyNote: (n) => unawaited(_openReplyNoteComposer(n)),
          ),
        ),
      ],
    );
  }

  Widget _buildSideChatPane(PsyberColors colors) {
    return Column(
      children: [
        if (!_isCoReadingThisBook)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            color: colors.celadonWash,
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    '开启「一起读」后，${_residentName()} 可看见当前阅读段落',
                    style: TextStyle(fontSize: 11.5, color: colors.statusSuccess),
                  ),
                ),
                TextButton(
                  onPressed: _readingActionBusy ? null : _toggleCoReading,
                  child: const Text('开启', style: TextStyle(fontSize: 12)),
                ),
              ],
            ),
          ),
        Expanded(
          child: ValueListenableBuilder<List<TimelineItem>>(
            valueListenable: widget.controller.timelineNotifier,
            builder: (ctx, items, _) {
              final recent = items
                  .where((e) => e.kind == 'chat' && e.content.trim().isNotEmpty)
                  .toList(growable: false);
              final tail = recent.length > 20 ? recent.sublist(recent.length - 20) : recent;
              if (tail.isEmpty) {
                return Center(
                  child: Text(
                    '随手聊聊这一页吧',
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  ),
                );
              }
              return ListView.separated(
                controller: _chatScrollCtrl,
                padding: const EdgeInsets.all(12),
                itemCount: tail.length,
                separatorBuilder: (_, __) => const SizedBox(height: 10),
                itemBuilder: (ctx, i) {
                  final msg = tail[i];
                  final isUser = msg.role == 'user';
                  return Align(
                    alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
                    child: Container(
                      constraints: const BoxConstraints(maxWidth: 280),
                      padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
                      decoration: BoxDecoration(
                        color: isUser ? colors.accent.withValues(alpha: 0.12) : colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Text(
                        msg.content.trim(),
                        style: TextStyle(fontSize: 13, height: 1.5, color: colors.inkDeep),
                      ),
                    ),
                  );
                },
              );
            },
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        Padding(
          padding: const EdgeInsets.all(10),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Expanded(
                child: TextField(
                  controller: _chatInputCtrl,
                  minLines: 1,
                  maxLines: 4,
                  textInputAction: TextInputAction.send,
                  onSubmitted: (_) => unawaited(_sendSideChat()),
                  decoration: const InputDecoration(
                    hintText: '聊聊正在看的这一段…',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              IconButton.filled(
                onPressed: _sendingChat ? null : _sendSideChat,
                icon: const Icon(PhosphorIconsLight.paperPlaneTilt, size: 17),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _ReaderNoteReplyDialog extends StatefulWidget {
  const _ReaderNoteReplyDialog({
    required this.title,
    required this.parentPreview,
  });

  final String title;
  final String parentPreview;

  @override
  State<_ReaderNoteReplyDialog> createState() => _ReaderNoteReplyDialogState();
}

class _ReaderNoteReplyDialogState extends State<_ReaderNoteReplyDialog> {
  final TextEditingController _ctrl = TextEditingController();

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
      title: Text(
        widget.title,
        style: TextStyle(fontSize: 15.5, color: colors.inkDeep),
      ),
      content: SizedBox(
        width: 380,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (widget.parentPreview.isNotEmpty) ...[
                Container(
                  padding: const EdgeInsets.fromLTRB(10, 6, 10, 6),
                  decoration: BoxDecoration(
                    color: colors.celadonWash.withValues(alpha: 0.65),
                    borderRadius: BorderRadius.circular(8),
                    border: Border(left: BorderSide(color: colors.accent, width: 2.5)),
                  ),
                  child: Text(
                    widget.parentPreview,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 12, height: 1.45, color: colors.inkQuiet),
                  ),
                ),
                const SizedBox(height: 10),
              ],
              TextField(
                key: const Key('reader_note_reply_field'),
                controller: _ctrl,
                minLines: 2,
                maxLines: 5,
                autofocus: true,
                decoration: const InputDecoration(
                  labelText: '接一句纸条',
                  hintText: '顺着这条批注接着聊…',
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
          key: const Key('reader_note_reply_submit'),
          onPressed: () => Navigator.of(context).pop(_ctrl.text),
          child: const Text('贴上去'),
        ),
      ],
    );
  }
}
