import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'hub_models.dart';

/// 暖纸上下滚动电子书阅读器 + 选段摘录/双向防剧透批注 + 「一起读」实时伴读（Spec 07 §7.3）。
class BookReaderPage extends StatefulWidget {
  const BookReaderPage({
    super.key,
    required this.controller,
    required this.itemId,
    required this.bookTitle,
    this.initialChapter = 1,
    this.initialPara = 0,
    this.onDiscussInChat,
  });

  final AppController controller;
  final String itemId;
  final String bookTitle;
  final int initialChapter;
  final int initialPara;
  final VoidCallback? onDiscussInChat;

  @override
  State<BookReaderPage> createState() => _BookReaderPageState();
}

class _BookReaderPageState extends State<BookReaderPage> {
  final ScrollController _scrollController = ScrollController();
  final TextEditingController _chatInputCtrl = TextEditingController();
  final ScrollController _chatScrollCtrl = ScrollController();

  HubBookTocView? _toc;
  HubBookChapterDetail? _chapter;
  int _chapterIndex = 1;
  int _currentParaIndex = 0;
  int? _selectedParaIndex;
  bool _loading = true;
  String? _error;
  bool _readingActionBusy = false;
  bool _sendingChat = false;

  // 阅读排版设置（暖纸轻量偏好）
  double _fontSize = 16.5;
  double _lineHeight = 1.85;

  // 宽屏右侧伴读栏状态（0=本章批注, 1=边读边聊）
  bool _showSidePanel = true;
  int _sideTab = 0;

  Timer? _syncDebounce;
  int _loadSeq = 0;
  int _lastSyncedChapter = -1;
  int _lastSyncedPara = -1;
  DateTime? _lastLocalSyncAt;

  bool get _isCoReadingThisBook {
    final active = widget.controller.activeActivityNotifier.value;
    if (active == null || active.slug != 'reading') return false;
    return (active.metadata['itemId'] as String?) == widget.itemId;
  }

  @override
  void initState() {
    super.initState();
    _chapterIndex = widget.initialChapter < 1 ? 1 : widget.initialChapter;
    _currentParaIndex = widget.initialPara < 0 ? 0 : widget.initialPara;
    _scrollController.addListener(_onScrollChanged);
    widget.controller.hubRevisionNotifier.addListener(_onHubUpdated);
    widget.controller.activeActivityNotifier.addListener(_onActivityChanged);
    unawaited(_loadInitial());
  }

  @override
  void dispose() {
    _syncDebounce?.cancel();
    if (_chapter != null &&
        (_chapterIndex != _lastSyncedChapter || _currentParaIndex != _lastSyncedPara)) {
      unawaited(_flushProgressSync(allowAfterDispose: true));
    }
    _scrollController.removeListener(_onScrollChanged);
    _scrollController.dispose();
    _chatInputCtrl.dispose();
    _chatScrollCtrl.dispose();
    widget.controller.hubRevisionNotifier.removeListener(_onHubUpdated);
    widget.controller.activeActivityNotifier.removeListener(_onActivityChanged);
    super.dispose();
  }

  void _onHubUpdated() {
    if (!mounted) return;
    if (_lastLocalSyncAt != null &&
        DateTime.now().difference(_lastLocalSyncAt!) < const Duration(seconds: 2)) {
      return;
    }
    unawaited(_refreshCurrentChapterSilent());
  }

  void _onActivityChanged() {
    if (!mounted) return;
    setState(() {});
  }

  Future<void> _loadInitial() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final toc = await widget.controller.getHubBookToc(widget.itemId);
      if (!mounted) return;
      if (toc == null || !toc.hasContent || toc.chapterCount == 0) {
        setState(() {
          _toc = toc;
          _loading = false;
          _error = '这本书尚未导入可读电子书正文';
        });
        return;
      }
      final targetCh = _chapterIndex.clamp(1, toc.chapterCount);
      final detail = await widget.controller.getHubBookChapter(widget.itemId, targetCh);
      if (!mounted) return;
      setState(() {
        _toc = toc;
        _chapter = detail;
        _chapterIndex = targetCh;
        _currentParaIndex = _currentParaIndex.clamp(
          0,
          math.max(0, (detail?.paragraphs.length ?? 1) - 1),
        );
        _loading = false;
      });
      _scheduleInitialScrollOffset();
      _scheduleProgressSync(immediate: true);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = '加载电子书章节失败';
      });
    }
  }

  Future<void> _refreshCurrentChapterSilent() async {
    final ch = _chapterIndex;
    try {
      final results = await Future.wait([
        widget.controller.getHubBookToc(widget.itemId),
        widget.controller.getHubBookChapter(widget.itemId, ch),
      ]);
      if (!mounted || ch != _chapterIndex) return;
      final toc = results[0] as HubBookTocView?;
      final detail = results[1] as HubBookChapterDetail?;
      if (detail != null) {
        setState(() {
          if (toc != null) _toc = toc;
          _chapter = detail;
        });
      }
    } catch (_) {
      // 静默刷新失败忽略
    }
  }

  Future<void> _goToChapter(int nextChapter, {int targetPara = 0}) async {
    final total = _toc?.chapterCount ?? _chapter?.totalChapters ?? 1;
    final clamped = nextChapter.clamp(1, total);
    final seq = ++_loadSeq;
    setState(() {
      _loading = true;
      _error = null;
      _selectedParaIndex = null;
    });
    try {
      final detail = await widget.controller.getHubBookChapter(widget.itemId, clamped);
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _chapterIndex = clamped;
        _chapter = detail;
        _currentParaIndex = targetPara.clamp(0, math.max(0, (detail?.paragraphs.length ?? 1) - 1));
        _loading = false;
      });
      if (_scrollController.hasClients) {
        _scrollController.jumpTo(0);
      }
      _scheduleInitialScrollOffset();
      _scheduleProgressSync(immediate: true);
    } on ApiException catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = '切换章节失败';
      });
    }
  }

  void _scheduleInitialScrollOffset() {
    if (_currentParaIndex <= 0) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scrollController.hasClients) return;
      final totalParas = _chapter?.paragraphs.length ?? 0;
      if (totalParas <= 1) return;
      final maxExtent = _scrollController.position.maxScrollExtent;
      if (maxExtent <= 0) return;
      final frac = (_currentParaIndex / (totalParas - 1)).clamp(0.0, 1.0);
      _scrollController.jumpTo((maxExtent * frac).clamp(0.0, maxExtent));
    });
  }

  void _onScrollChanged() {
    final detail = _chapter;
    if (detail == null || detail.paragraphs.isEmpty || !_scrollController.hasClients) return;
    final pos = _scrollController.position;
    final maxExtent = pos.maxScrollExtent;
    final frac = maxExtent <= 0 ? 0.0 : (pos.pixels / maxExtent).clamp(0.0, 1.0);
    final estPara = (frac * (detail.paragraphs.length - 1)).round().clamp(0, detail.paragraphs.length - 1);
    if (estPara != _currentParaIndex) {
      _currentParaIndex = estPara;
      _scheduleProgressSync();
    }
  }

  void _scheduleProgressSync({bool immediate = false}) {
    _syncDebounce?.cancel();
    if (immediate) {
      unawaited(_flushProgressSync());
      return;
    }
    _syncDebounce = Timer(const Duration(milliseconds: 1400), () {
      unawaited(_flushProgressSync());
    });
  }

  Future<void> _flushProgressSync({bool allowAfterDispose = false}) async {
    if (!allowAfterDispose && !mounted) return;
    final ch = _chapterIndex;
    final para = _currentParaIndex;
    if (ch == _lastSyncedChapter && para == _lastSyncedPara) return;
    _lastSyncedChapter = ch;
    _lastSyncedPara = para;
    _lastLocalSyncAt = DateTime.now();
    try {
      if (_isCoReadingThisBook) {
        await widget.controller.updateReadingViewport(
          itemId: widget.itemId,
          chapterIndex: ch,
          paraIndex: para,
          syncProgress: true,
        );
      } else {
        final curStatus = _toc?.userCoord?.status;
        await widget.controller.updateHubUserParticipant(
          widget.itemId,
          <String, Object?>{
            'status': curStatus == 'done' ? 'done' : 'doing',
            'chapter': ch,
            'para': para,
          },
        );
      }
      _lastLocalSyncAt = DateTime.now();
    } catch (_) {
      // 进度静默同步失败不打扰阅读
    }
  }

  Future<void> _toggleCoReading() async {
    if (_readingActionBusy) return;
    setState(() => _readingActionBusy = true);
    try {
      if (_isCoReadingThisBook) {
        await widget.controller.endReadingActivity();
        _showToast('已结束一起读');
      } else {
        await widget.controller.startReadingActivity(
          itemId: widget.itemId,
          chapterIndex: _chapterIndex,
          paraIndex: _currentParaIndex,
        );
        _showToast('已开启「一起读」，Psyber 此刻能看见你正在看的段落');
      }
    } on ApiException catch (e) {
      _showToast(e.message);
    } catch (_) {
      _showToast('切换一起读状态失败');
    } finally {
      if (mounted) setState(() => _readingActionBusy = false);
    }
  }

  Future<void> _markBookFinished() async {
    final total = _toc?.chapterCount ?? _chapter?.totalChapters ?? _chapterIndex;
    final lastPara = (_chapter?.paragraphs.length ?? 1) - 1;
    try {
      await widget.controller.updateHubUserParticipant(
        widget.itemId,
        <String, Object?>{
          'status': 'done',
          'chapter': total,
          'para': lastPara < 0 ? 0 : lastPara,
        },
      );
      _showToast('已标记为「读过」');
      await _refreshCurrentChapterSilent();
    } catch (_) {
      _showToast('更新状态失败');
    }
  }

  void _showToast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(msg), duration: const Duration(seconds: 2)));
  }

  Future<void> _openNoteComposer({
    required int paraIndex,
    String? quoteText,
    String noteType = 'note',
  }) async {
    final result = await showDialog<({String body, String quote, String noteType, bool spoilerGuard})?>(
      context: context,
      builder: (_) => _ReaderNoteDialog(
        chapterIndex: _chapterIndex,
        paraIndex: paraIndex,
        initialQuote: quoteText ?? '',
        initialNoteType: noteType,
      ),
    );
    if (result == null || result.body.isEmpty || !mounted) return;
    try {
      await widget.controller.addHubNote(
        widget.itemId,
        body: result.body,
        noteType: result.noteType,
        quoteText: result.quote.isEmpty ? null : result.quote,
        chapter: _chapterIndex,
        para: paraIndex,
        spoilerGuard: result.spoilerGuard,
      );
      _showToast('已保存批注');
      setState(() => _selectedParaIndex = null);
      await _refreshCurrentChapterSilent();
    } on ApiException catch (e) {
      _showToast(e.message);
    } catch (_) {
      _showToast('保存批注失败');
    }
  }

  Future<void> _openLockedNote(HubNoteView note) async {
    try {
      await widget.controller.openHubNote(widget.itemId, note.id);
      await _refreshCurrentChapterSilent();
    } on ApiException catch (e) {
      _showToast(e.message);
    } catch (_) {
      _showToast('拆阅批注失败');
    }
  }

  void _discussParagraph(int paraIndex, String paraText) {
    final clipped = paraText.length > 180 ? '${paraText.substring(0, 180)}…' : paraText;
    final prompt = '读到《${widget.bookTitle}》第 $_chapterIndex 章：\n「$clipped」\n';
    final isWide = MediaQuery.sizeOf(context).width >= 920;
    if (isWide) {
      setState(() {
        _showSidePanel = true;
        _sideTab = 1;
        _selectedParaIndex = null;
        _chatInputCtrl.text = prompt;
        _chatInputCtrl.selection = TextSelection.collapsed(offset: prompt.length);
      });
      return;
    }
    widget.controller.stageComposerQuote(prompt);
    if (widget.onDiscussInChat != null) {
      Navigator.of(context).pop();
      widget.onDiscussInChat!.call();
    } else {
      Navigator.of(context).pop();
      _showToast('已带入对话输入框');
    }
  }

  Future<void> _sendSideChat() async {
    final text = _chatInputCtrl.text.trim();
    if (text.isEmpty || _sendingChat) return;
    setState(() => _sendingChat = true);
    _chatInputCtrl.clear();
    try {
      // 如果开着一起读，发消息前确保最新视口已同步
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
      if (mounted) setState(() => _sendingChat = false);
    }
  }

  void _showTocSheet() {
    final toc = _toc;
    if (toc == null || toc.chapters.isEmpty) return;
    final colors = context.colors;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: colors.letterSurface,
      builder: (ctx) => DraggableScrollableSheet(
        expand: false,
        initialChildSize: 0.65,
        minChildSize: 0.4,
        maxChildSize: 0.9,
        builder: (ctx, sc) => Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 14, 14, 10),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      '目录 · 共 ${toc.chapterCount} 章',
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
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
            Expanded(
              child: ListView.separated(
                controller: sc,
                itemCount: toc.chapters.length,
                separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                itemBuilder: (ctx, idx) {
                  final ch = toc.chapters[idx];
                  final isCur = ch.chapterIndex == _chapterIndex;
                  final isResident = toc.residentCoord?.chapterIndex == ch.chapterIndex;
                  return ListTile(
                    dense: true,
                    selected: isCur,
                    title: Text(
                      ch.title,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: isCur ? FontWeight.w600 : FontWeight.w400,
                        color: isCur ? colors.accent : colors.inkDeep,
                      ),
                    ),
                    subtitle: Text(
                      '${ch.charCount} 字${isResident ? ' · Psyber 读到这里' : ''}',
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                    trailing: isCur
                        ? Icon(PhosphorIconsLight.bookmarkSimple, size: 16, color: colors.accent)
                        : null,
                    onTap: () {
                      Navigator.of(ctx).pop();
                      unawaited(_goToChapter(ch.chapterIndex));
                    },
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }

  void _showTypographyMenu() {
    final colors = context.colors;
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: colors.letterSurface,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) => Padding(
          padding: const EdgeInsets.fromLTRB(20, 18, 20, 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('暖纸排版', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: colors.inkDeep)),
              const SizedBox(height: 14),
              Row(
                children: [
                  Text('字号', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                  Expanded(
                    child: Slider(
                      value: _fontSize,
                      min: 14.0,
                      max: 22.0,
                      divisions: 8,
                      label: _fontSize.toStringAsFixed(1),
                      onChanged: (v) {
                        setLocal(() {});
                        setState(() => _fontSize = v);
                      },
                    ),
                  ),
                  Text('${_fontSize.toStringAsFixed(0)}', style: TextStyle(fontSize: 13, color: colors.inkDeep)),
                ],
              ),
              Row(
                children: [
                  Text('行距', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                  Expanded(
                    child: Slider(
                      value: _lineHeight,
                      min: 1.5,
                      max: 2.2,
                      divisions: 7,
                      label: _lineHeight.toStringAsFixed(2),
                      onChanged: (v) {
                        setLocal(() {});
                        setState(() => _lineHeight = v);
                      },
                    ),
                  ),
                  Text(_lineHeight.toStringAsFixed(1), style: TextStyle(fontSize: 13, color: colors.inkDeep)),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _showMobileNotesSheet() {
    final colors = context.colors;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: colors.letterSurface,
      builder: (ctx) => DraggableScrollableSheet(
        expand: false,
        initialChildSize: 0.65,
        minChildSize: 0.4,
        maxChildSize: 0.9,
        builder: (ctx, _) => _buildNotesPane(inBottomSheet: true),
      ),
    );
  }

  Map<int, List<HubNoteView>> _groupNotesByPara(List<HubNoteView> notes) {
    final map = <int, List<HubNoteView>>{};
    for (final n in notes) {
      final decoded = decodeBookProgress(n.anchorOrder);
      final pIdx = decoded.chapterIndex == _chapterIndex ? decoded.paraIndex : 0;
      map.putIfAbsent(pIdx, () => <HubNoteView>[]).add(n);
    }
    return map;
  }

  Widget _buildProgressStrip(PsyberColors colors) {
    final total = _toc?.chapterCount ?? _chapter?.totalChapters ?? 1;
    final userFrac = total > 0 ? (_chapterIndex / total).clamp(0.0, 1.0) : 0.0;
    final residentCh = _toc?.residentCoord?.chapterIndex ?? 0;
    final residentFrac = total > 0 && residentCh > 0 ? (residentCh / total).clamp(0.0, 1.0) : null;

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
                    if (residentFrac != null)
                      Positioned(
                        left: (w * residentFrac - 4).clamp(0.0, (w - 8).clamp(0.0, w)),
                        child: Tooltip(
                          message: 'Psyber 在第 $residentCh 章',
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
                  '第 $_chapterIndex / $total 章${_chapter != null ? ' · ${_chapter!.title}' : ''}',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (residentCh > 0)
                Text(
                  'Psyber 第 $residentCh 章',
                  style: TextStyle(fontSize: 11, color: colors.statusSuccess),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildReaderBody(PsyberColors colors) {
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

    final detail = _chapter;
    if (detail == null) return const SizedBox.shrink();
    final notesByPara = _groupNotesByPara(detail.notes);
    final totalChapters = _toc?.chapterCount ?? detail.totalChapters;

    return ListView.builder(
      key: Key('book_reader_scroll_ch_${detail.chapterIndex}'),
      controller: _scrollController,
      padding: const EdgeInsets.fromLTRB(22, 26, 22, 64),
      itemCount: detail.paragraphs.length + 2,
      itemBuilder: (ctx, index) {
        if (index == 0) {
          return Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 680),
              child: Padding(
                padding: const EdgeInsets.only(bottom: 24),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '第 ${detail.chapterIndex} 章',
                      style: TextStyle(
                        fontSize: 12.5,
                        letterSpacing: 1.2,
                        color: colors.accent,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      detail.title,
                      style: TextStyle(
                        fontSize: _fontSize + 6,
                        fontWeight: FontWeight.w700,
                        height: 1.35,
                        color: colors.inkDeep,
                      ),
                    ),
                    const SizedBox(height: 10),
                    Text(
                      '点击任意段落可摘录、留批注或发给 Psyber 聊',
                      style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                    ),
                    const SizedBox(height: 12),
                    Divider(color: colors.hairline),
                  ],
                ),
              ),
            ),
          );
        }

        if (index == detail.paragraphs.length + 1) {
          return Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 680),
              child: Padding(
                padding: const EdgeInsets.only(top: 28),
                child: Column(
                  children: [
                    Divider(color: colors.hairline),
                    const SizedBox(height: 18),
                    Wrap(
                      spacing: 12,
                      runSpacing: 10,
                      alignment: WrapAlignment.center,
                      children: [
                        OutlinedButton.icon(
                          onPressed: _chapterIndex > 1
                              ? () => unawaited(_goToChapter(_chapterIndex - 1))
                              : null,
                          icon: const Icon(PhosphorIconsLight.arrowLeft, size: 16),
                          label: const Text('上一章'),
                        ),
                        OutlinedButton.icon(
                          onPressed: _showTocSheet,
                          icon: const Icon(PhosphorIconsLight.listBullets, size: 16),
                          label: Text('目录 ($_chapterIndex/$totalChapters)'),
                        ),
                        if (_chapterIndex < totalChapters)
                          FilledButton.icon(
                            onPressed: () => unawaited(_goToChapter(_chapterIndex + 1)),
                            icon: const Icon(PhosphorIconsLight.arrowRight, size: 16),
                            label: const Text('下一章'),
                          )
                        else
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
          );
        }

        final paraIdx = index - 1;
        final text = detail.paragraphs[paraIdx];
        final paraNotes = notesByPara[paraIdx] ?? const <HubNoteView>[];
        final isSelected = _selectedParaIndex == paraIdx;

        return Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 680),
            child: Padding(
              padding: const EdgeInsets.only(bottom: 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  InkWell(
                    borderRadius: BorderRadius.circular(8),
                    onTap: () {
                      setState(() {
                        _selectedParaIndex = isSelected ? null : paraIdx;
                        _currentParaIndex = paraIdx;
                      });
                      _scheduleProgressSync();
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                      decoration: BoxDecoration(
                        color: isSelected
                            ? colors.accent.withValues(alpha: 0.08)
                            : Colors.transparent,
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: Text(
                        text,
                        style: TextStyle(
                          fontSize: _fontSize,
                          height: _lineHeight,
                          color: colors.inkDeep,
                        ),
                      ),
                    ),
                  ),
                  if (isSelected)
                    Padding(
                      padding: const EdgeInsets.only(top: 6, left: 10, right: 10),
                      child: Wrap(
                        spacing: 8,
                        runSpacing: 6,
                        children: [
                          ActionChip(
                            avatar: Icon(PhosphorIconsLight.quotes, size: 15, color: colors.inkDeep),
                            label: const Text('摘录', style: TextStyle(fontSize: 12)),
                            onPressed: () => unawaited(
                              _openNoteComposer(
                                paraIndex: paraIdx,
                                quoteText: text,
                                noteType: 'excerpt',
                              ),
                            ),
                          ),
                          ActionChip(
                            avatar: Icon(PhosphorIconsLight.notePencil, size: 15, color: colors.inkDeep),
                            label: const Text('写批注', style: TextStyle(fontSize: 12)),
                            onPressed: () => unawaited(
                              _openNoteComposer(
                                paraIndex: paraIdx,
                                quoteText: text.length <= 120 ? text : null,
                                noteType: 'note',
                              ),
                            ),
                          ),
                          ActionChip(
                            avatar: Icon(PhosphorIconsLight.chatCircleText, size: 15, color: colors.accent),
                            label: Text(
                              '带这段去聊',
                              style: TextStyle(fontSize: 12, color: colors.accent),
                            ),
                            onPressed: () => _discussParagraph(paraIdx, text),
                          ),
                        ],
                      ),
                    ),
                  if (paraNotes.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 4, left: 10, right: 10),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: paraNotes
                            .map((n) => _buildInlineParaNote(colors, n))
                            .toList(growable: false),
                      ),
                    ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _buildInlineParaNote(PsyberColors colors, HubNoteView note) {
    final who = note.actor == 'resident' ? 'Psyber' : '我';
    if (note.locked) {
      return Padding(
        padding: const EdgeInsets.only(bottom: 6),
        child: InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: () => unawaited(_openLockedNote(note)),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
            decoration: BoxDecoration(
              color: colors.celadonWash,
              borderRadius: BorderRadius.circular(8),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                Icon(PhosphorIconsLight.lockSimple, size: 14, color: colors.statusSuccess),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    '$who 在这里留了一条防剧透批注 · 点此拆阅',
                    style: TextStyle(fontSize: 12, color: colors.statusSuccess),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(8),
          border: Border(
            left: BorderSide(
              color: note.actor == 'resident' ? colors.statusSuccess : colors.accent,
              width: 3,
            ),
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '$who · ${note.noteType == 'excerpt' ? '摘录' : '批注'}',
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w600,
                color: note.actor == 'resident' ? colors.statusSuccess : colors.accent,
              ),
            ),
            const SizedBox(height: 3),
            Text(
              note.body ?? '',
              style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkDeep),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildNotesPane({bool inBottomSheet = false}) {
    final colors = context.colors;
    final notes = _chapter?.notes ?? const <HubNoteView>[];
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
              TextButton.icon(
                onPressed: () => unawaited(_openNoteComposer(paraIndex: _currentParaIndex)),
                icon: const Icon(PhosphorIconsLight.plus, size: 15),
                label: const Text('记一笔', style: TextStyle(fontSize: 12.5)),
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
        Expanded(
          child: notes.isEmpty
              ? Center(
                  child: Text(
                    '这一章还没有批注\n点正文任意一段即可摘录或写批注',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 12.5, height: 1.6, color: colors.inkQuiet),
                  ),
                )
              : ListView.separated(
                  padding: const EdgeInsets.all(14),
                  itemCount: notes.length,
                  separatorBuilder: (_, __) => const SizedBox(height: 10),
                  itemBuilder: (ctx, idx) {
                    final n = notes[idx];
                    final who = n.actor == 'resident' ? 'Psyber' : '我';
                    if (n.locked) {
                      return InkWell(
                        borderRadius: BorderRadius.circular(10),
                        onTap: () => unawaited(_openLockedNote(n)),
                        child: Container(
                          padding: const EdgeInsets.all(12),
                          decoration: BoxDecoration(
                            color: colors.celadonWash,
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(color: colors.hairline),
                          ),
                          child: Row(
                            children: [
                              Icon(PhosphorIconsLight.lockSimple, size: 16, color: colors.statusSuccess),
                              const SizedBox(width: 8),
                              Expanded(
                                child: Text(
                                  '$who 在 ${n.anchorLabel ?? '后面'} 留了防剧透批注 · 点此提前拆阅',
                                  style: TextStyle(fontSize: 12.5, color: colors.statusSuccess),
                                ),
                              ),
                            ],
                          ),
                        ),
                      );
                    }
                    return Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Text(
                                who,
                                style: TextStyle(
                                  fontSize: 12,
                                  fontWeight: FontWeight.w600,
                                  color: n.actor == 'resident' ? colors.statusSuccess : colors.accent,
                                ),
                              ),
                              if (n.anchorLabel != null) ...[
                                const SizedBox(width: 6),
                                Text(
                                  n.anchorLabel!,
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                ),
                              ],
                            ],
                          ),
                          if (n.quoteText != null && n.quoteText!.isNotEmpty) ...[
                            const SizedBox(height: 6),
                            Container(
                              padding: const EdgeInsets.only(left: 8),
                              decoration: BoxDecoration(
                                border: Border(left: BorderSide(color: colors.hairline, width: 2)),
                              ),
                              child: Text(
                                n.quoteText!,
                                style: TextStyle(
                                  fontSize: 12,
                                  fontStyle: FontStyle.italic,
                                  color: colors.inkQuiet,
                                ),
                                maxLines: 3,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                          ],
                          const SizedBox(height: 6),
                          Text(
                            n.body ?? '',
                            style: TextStyle(fontSize: 13, height: 1.55, color: colors.inkDeep),
                          ),
                        ],
                      ),
                    );
                  },
                ),
        ),
      ],
    );
  }

  Widget _buildSideChatPane() {
    final colors = context.colors;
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
                    '开启「一起读」后，Psyber 能直接看见你此刻屏幕上的段落',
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

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isWide = MediaQuery.sizeOf(context).width >= 920;

    return Scaffold(
      backgroundColor: colors.mineralCanvas,
      appBar: AppBar(
        backgroundColor: colors.letterSurface,
        foregroundColor: colors.inkDeep,
        elevation: 0,
        titleSpacing: 4,
        title: Text(
          widget.bookTitle,
          style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w600, color: colors.inkDeep),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        actions: [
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
            tooltip: '目录',
            onPressed: _showTocSheet,
            icon: const Icon(PhosphorIconsLight.listBullets, size: 20),
          ),
          IconButton(
            tooltip: '字号与行距',
            onPressed: _showTypographyMenu,
            icon: const Icon(PhosphorIconsLight.textAa, size: 20),
          ),
          if (isWide)
            IconButton(
              tooltip: _showSidePanel ? '收起伴读栏' : '展开伴读栏',
              onPressed: () => setState(() => _showSidePanel = !_showSidePanel),
              icon: Icon(
                _showSidePanel ? PhosphorIconsLight.sidebarSimple : PhosphorIconsLight.chatCircleDots,
                size: 20,
              ),
            )
          else
            IconButton(
              tooltip: '本章批注',
              onPressed: _showMobileNotesSheet,
              icon: const Icon(PhosphorIconsLight.notePencil, size: 20),
            ),
          const SizedBox(width: 6),
        ],
      ),
      body: Column(
        children: [
          _buildProgressStrip(colors),
          Expanded(
            child: Row(
              children: [
                Expanded(child: _buildReaderBody(colors)),
                if (isWide && _showSidePanel) ...[
                  VerticalDivider(width: 1, color: colors.hairline),
                  SizedBox(
                    width: 340,
                    child: Container(
                      color: colors.letterSurface,
                      child: Column(
                        children: [
                          Padding(
                            padding: const EdgeInsets.all(10),
                            child: SegmentedButton<int>(
                              segments: const <ButtonSegment<int>>[
                                ButtonSegment<int>(value: 0, label: Text('本章批注')),
                                ButtonSegment<int>(value: 1, label: Text('边读边聊')),
                              ],
                              selected: <int>{_sideTab},
                              onSelectionChanged: (s) => setState(() => _sideTab = s.first),
                            ),
                          ),
                          Divider(height: 1, color: colors.hairline),
                          Expanded(
                            child: _sideTab == 0 ? _buildNotesPane() : _buildSideChatPane(),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _ReaderNoteDialog extends StatefulWidget {
  const _ReaderNoteDialog({
    required this.chapterIndex,
    required this.paraIndex,
    required this.initialQuote,
    required this.initialNoteType,
  });

  final int chapterIndex;
  final int paraIndex;
  final String initialQuote;
  final String initialNoteType;

  @override
  State<_ReaderNoteDialog> createState() => _ReaderNoteDialogState();
}

class _ReaderNoteDialogState extends State<_ReaderNoteDialog> {
  late final TextEditingController _bodyCtrl;
  late final TextEditingController _quoteCtrl;
  late String _selectedType;
  bool _spoilerGuard = true;

  @override
  void initState() {
    super.initState();
    _bodyCtrl = TextEditingController();
    _quoteCtrl = TextEditingController(text: widget.initialQuote);
    _selectedType = widget.initialNoteType;
  }

  @override
  void dispose() {
    _bodyCtrl.dispose();
    _quoteCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(_selectedType == 'excerpt' ? '摘录这一段' : '写一条批注'),
      content: SizedBox(
        width: 440,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '锚点：第 ${widget.chapterIndex} 章 · 第 ${widget.paraIndex + 1} 段',
                style: TextStyle(fontSize: 12, color: context.colors.inkQuiet),
              ),
              const SizedBox(height: 10),
              SegmentedButton<String>(
                segments: const <ButtonSegment<String>>[
                  ButtonSegment<String>(value: 'note', label: Text('批注心得')),
                  ButtonSegment<String>(value: 'excerpt', label: Text('原文摘录')),
                ],
                selected: <String>{_selectedType},
                onSelectionChanged: (s) => setState(() => _selectedType = s.first),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _quoteCtrl,
                maxLines: 3,
                decoration: const InputDecoration(
                  labelText: '引用原文（可选）',
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _bodyCtrl,
                maxLines: 4,
                autofocus: true,
                decoration: InputDecoration(
                  labelText: _selectedType == 'excerpt' ? '摘录随感（必填）' : '批注内容（必填）',
                  hintText: '写下此刻的感受或吐槽…',
                  border: const OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 8),
              CheckboxListTile(
                value: _spoilerGuard,
                onChanged: (v) => setState(() => _spoilerGuard = v ?? true),
                contentPadding: EdgeInsets.zero,
                controlAffinity: ListTileControlAffinity.leading,
                title: const Text('按进度防剧透折叠', style: TextStyle(fontSize: 13)),
                subtitle: const Text('对方读到这一段之前会自动折叠隐藏', style: TextStyle(fontSize: 11.5)),
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(null), child: const Text('取消')),
        FilledButton(
          onPressed: () {
            final b = _bodyCtrl.text.trim();
            if (b.isEmpty) return;
            Navigator.of(context).pop((
              body: b,
              quote: _quoteCtrl.text.trim(),
              noteType: _selectedType,
              spoilerGuard: _spoilerGuard,
            ));
          },
          child: const Text('保存'),
        ),
      ],
    );
  }
}
