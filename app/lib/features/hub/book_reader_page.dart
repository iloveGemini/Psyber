import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../core/storage/session_storage.dart';
import '../../shared/media_actions.dart';
import '../../shared/theme.dart';
import 'hub_models.dart';
import 'reader_font_loader.dart';
import 'shelf_detail_page.dart';

final RegExp _bookImageTokenRe = RegExp(
  r'^\[image:media:([a-fA-F0-9]{64})(?:\|([^\]]+))?\]$',
);

final RegExp _footnoteDefStartRe = RegExp(
  r'^\s*(?:\[(\d{1,3})\]|〔(\d{1,3})〕)\s*(.+)$',
  dotAll: true,
);
final RegExp _footnoteDefSplitRe = RegExp(
  r'(?<=[。！？；.!?）)”"」』\n\r\s])(?=\[\d{1,3}\]|〔\d{1,3}〕)',
);
final RegExp _footnoteInlineRefRe = RegExp(
  r'\[(\d{1,3})\]|〔(\d{1,3})〕',
);
final RegExp _quoteParenAccentRe = RegExp(
  r'“[^“”\n]+”|「[^「」\n]+」|『[^『』\n]+』|（[^（）\n]+）',
);

({String hash, String? alt})? parseBookImageToken(String paragraph) {
  final match = _bookImageTokenRe.firstMatch(paragraph.trim());
  if (match == null) return null;
  final hash = match.group(1)!.toLowerCase();
  final rawAlt = match.group(2)?.trim();
  return (hash: hash, alt: (rawAlt != null && rawAlt.isNotEmpty) ? rawAlt : null);
}

/// 暖纸无感连续上下滚动电子书阅读器 + 正文插图 + 选段摘录/双向防剧透批注 + 「一起读」实时伴读（Spec 07 §7.3）。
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
  final GlobalKey _viewportKey = GlobalKey();

  HubBookTocView? _toc;
  final Map<int, HubBookChapterDetail> _loadedChapters = <int, HubBookChapterDetail>{};
  final Map<int, ({Map<String, String> notes, Set<int> defParaIndices})> _chapterFootnotesCache =
      <int, ({Map<String, String> notes, Set<int> defParaIndices})>{};
  final Map<int, GlobalKey> _chapterHeaderKeys = <int, GlobalKey>{};
  final Map<({int chapter, int para}), GlobalKey> _paraKeys = <({int chapter, int para}), GlobalKey>{};

  int _anchorChapter = 1;
  int _minLoadedChapter = 1;
  int _maxLoadedChapter = 1;
  Key _centerKey = const ValueKey<String>('reader_center_1_0');

  int _chapterIndex = 1;
  int _currentParaIndex = 0;
  // 仅用于正文插图卡展开「写批注 / 带这段去聊」
  ({int chapterIndex, int paraIndex})? _selectedPara;

  // 沉浸式顶栏显隐（开始滑动自动收起，单击正文唤出）
  bool _showChrome = true;
  double? _chromeScrollAnchor;
  bool _programmaticScrolling = false;

  // 自由划线选字与多段复选状态
  String _selectedText = '';
  DateTime? _selectionClearedAt;
  final ValueNotifier<bool> _hasSelectionNotifier = ValueNotifier<bool>(false);
  bool _multiSelectMode = false;
  final Set<({int chapterIndex, int paraIndex})> _selectedParas =
      <({int chapterIndex, int paraIndex})>{};

  bool _loading = true;
  bool _loadingNextChapter = false;
  bool _loadingPrevChapter = false;
  String? _nextChapterError;
  String? _prevChapterError;
  String? _error;
  bool _readingActionBusy = false;
  bool _sendingChat = false;

  // 宽屏右侧伴读栏状态（0=本章批注, 1=边读边聊）
  bool _showSidePanel = true;
  bool _detailPageOpen = false;
  ReaderOverlayState? _lastReportedOverlayState;
  int _sideTab = 0;

  Timer? _syncDebounce;
  int _loadSeq = 0;
  int _lastSyncedChapter = -1;
  int _lastSyncedPara = -1;
  DateTime? _lastLocalSyncAt;

  ReaderPreferences get _prefs => widget.controller.readerPreferencesNotifier.value;
  double get _fontSize => _prefs.fontSize;
  double get _lineHeight => _prefs.lineHeight;

  void _updatePrefs(ReaderPreferences next) {
    widget.controller.setReaderPreferences(next);
  }

  _ReaderPalette _paletteFor(BuildContext ctx) =>
      _ReaderPalette.resolve(PsyberTheme.of(ctx), _prefs.themePreset);

  double get _contentMaxWidth => _prefs.marginPreset.desktopMaxWidth;

  double get _horizontalPadding =>
      _isWideViewport ? 24.0 : _prefs.marginPreset.mobileHorizontalPadding;

  HubBookChapterDetail? get _activeChapter => _loadedChapters[_chapterIndex];

  int get _totalChapters => _toc?.chapterCount ?? _activeChapter?.totalChapters ?? 1;

  bool get _isWideViewport =>
      mounted && MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;

  bool get _isCoReadingThisBook {
    final active = widget.controller.activeActivityNotifier.value;
    if (active == null || active.slug != 'reading') return false;
    return (active.metadata['itemId'] as String?) == widget.itemId;
  }

  String _residentName() => widget.controller.identityNotifier.value.displayResidentName;

  @override
  void initState() {
    super.initState();
    _chapterIndex = widget.initialChapter < 1 ? 1 : widget.initialChapter;
    _currentParaIndex = widget.initialPara < 0 ? 0 : widget.initialPara;
    _scrollController.addListener(_onScrollChanged);
    widget.controller.hubRevisionNotifier.addListener(_onHubUpdated);
    widget.controller.activeActivityNotifier.addListener(_onActivityChanged);
    widget.controller.identityNotifier.addListener(_onActivityChanged);
    widget.controller.readerPreferencesNotifier.addListener(_onActivityChanged);
    ReaderFontManager.instance.revision.addListener(_onActivityChanged);
    unawaited(_ensureReaderFontReady(_prefs.fontFamily));
    unawaited(
      widget.controller.perceptionReporter.setInAppActivity(
        'reading',
        detail: widget.bookTitle,
      ),
    );
    unawaited(_loadInitial());
  }

  @override
  void dispose() {
    final controller = widget.controller;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      controller.updateReaderOverlayState(const ReaderOverlayState());
    });
    unawaited(widget.controller.perceptionReporter.clearInAppActivity('reading'));
    _syncDebounce?.cancel();
    if (_loadedChapters.isNotEmpty &&
        (_chapterIndex != _lastSyncedChapter || _currentParaIndex != _lastSyncedPara)) {
      unawaited(_flushProgressSync(allowAfterDispose: true));
    }
    _scrollController.removeListener(_onScrollChanged);
    _scrollController.dispose();
    _chatInputCtrl.dispose();
    _chatScrollCtrl.dispose();
    _hasSelectionNotifier.dispose();
    widget.controller.hubRevisionNotifier.removeListener(_onHubUpdated);
    widget.controller.activeActivityNotifier.removeListener(_onActivityChanged);
    widget.controller.identityNotifier.removeListener(_onActivityChanged);
    widget.controller.readerPreferencesNotifier.removeListener(_onActivityChanged);
    ReaderFontManager.instance.revision.removeListener(_onActivityChanged);
    super.dispose();
  }

  GlobalKey _headerKeyFor(int chapterIndex) =>
      _chapterHeaderKeys.putIfAbsent(chapterIndex, () => GlobalKey(debugLabel: 'ch_hdr_$chapterIndex'));

  GlobalKey _paraKeyFor(int chapterIndex, int paraIndex) =>
      _paraKeys.putIfAbsent(
        (chapter: chapterIndex, para: paraIndex),
        () => GlobalKey(debugLabel: 'ch_${chapterIndex}_p_$paraIndex'),
      );

  void _onHubUpdated() {
    if (!mounted) return;
    if (_lastLocalSyncAt != null &&
        DateTime.now().difference(_lastLocalSyncAt!) < const Duration(seconds: 2)) {
      return;
    }
    unawaited(_refreshActiveChapterSilent());
  }

  void _onActivityChanged() {
    if (!mounted) return;
    setState(() {});
  }

  Future<void> _ensureReaderFontReady(
    ReaderFontFamily font, {
    bool notifyFailure = false,
  }) async {
    final ok = await ReaderFontManager.instance.ensureFontReady(font);
    if (!ok && notifyFailure && mounted && _prefs.fontFamily == font) {
      _showToast(
        font == ReaderFontFamily.serif
            ? '宋体系统字体暂未下载成功，已暂用预装明朝体'
            : '楷体系统字体暂未下载成功，请连网后重试',
      );
    }
  }

  Future<void> _loadInitial() async {
    final seq = ++_loadSeq;
    setState(() {
      _loading = true;
      _loadingNextChapter = false;
      _loadingPrevChapter = false;
      _error = null;
      _nextChapterError = null;
      _prevChapterError = null;
    });
    try {
      final toc = await widget.controller.getHubBookToc(widget.itemId);
      if (!mounted || seq != _loadSeq) return;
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
      if (!mounted || seq != _loadSeq) return;
      if (detail == null) {
        setState(() {
          _toc = toc;
          _loading = false;
          _error = '加载电子书章节失败';
        });
        return;
      }
      final clampedPara = _currentParaIndex
          .clamp(0, math.max(0, detail.paragraphs.length - 1))
          .toInt();
      setState(() {
        _toc = toc;
        _loadedChapters
          ..clear()
          ..[targetCh] = detail;
        _chapterFootnotesCache.clear();
        _chapterHeaderKeys.clear();
        _paraKeys.clear();
        _anchorChapter = targetCh;
        _minLoadedChapter = targetCh;
        _maxLoadedChapter = targetCh;
        _centerKey = ValueKey<String>('reader_center_${targetCh}_$seq');
        _chapterIndex = targetCh;
        _currentParaIndex = clampedPara;
        _selectedPara = null;
        _selectedText = '';
        _selectionClearedAt = null;
        _hasSelectionNotifier.value = false;
        _chromeScrollAnchor = 0.0;
        _loading = false;
      });
      _scheduleScrollToParagraph(targetCh, clampedPara, detail.paragraphs.length);
      _scheduleProgressSync(immediate: true);
      // 主动预取下一章，滚到章末无需等待即可无感滑入下一章
      if (targetCh < toc.chapterCount) {
        unawaited(_loadNextChapter(expectedSeq: seq, autoFillBudget: 3));
      }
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
        _error = '加载电子书章节失败';
      });
    }
  }

  Future<void> _refreshActiveChapterSilent({int? chapterIndex}) async {
    final ch = chapterIndex ?? _chapterIndex;
    try {
      final results = await Future.wait([
        widget.controller.getHubBookToc(widget.itemId),
        widget.controller.getHubBookChapter(widget.itemId, ch),
      ]);
      if (!mounted) return;
      final toc = results[0] as HubBookTocView?;
      final detail = results[1] as HubBookChapterDetail?;
      if (detail != null && _loadedChapters.containsKey(ch)) {
        setState(() {
          if (toc != null) _toc = toc;
          _loadedChapters[ch] = detail;
          _chapterFootnotesCache.remove(ch);
        });
      }
    } catch (_) {
      // 静默刷新失败忽略
    }
  }

  Future<void> _goToChapter(int nextChapter, {int targetPara = 0}) async {
    final total = _totalChapters;
    final clamped = nextChapter.clamp(1, total);
    final seq = ++_loadSeq;
    setState(() {
      _loading = true;
      _loadingNextChapter = false;
      _loadingPrevChapter = false;
      _error = null;
      _nextChapterError = null;
      _prevChapterError = null;
      _selectedPara = null;
      _selectedText = '';
      _selectionClearedAt = null;
      _hasSelectionNotifier.value = false;
      _selectedParas.clear();
      _multiSelectMode = false;
      _chromeScrollAnchor = 0.0;
    });
    try {
      final detail = await widget.controller.getHubBookChapter(widget.itemId, clamped);
      if (!mounted || seq != _loadSeq) return;
      if (detail == null) {
        setState(() {
          _loading = false;
          _error = '切换章节失败';
        });
        return;
      }
      final clampedPara =
          targetPara.clamp(0, math.max(0, detail.paragraphs.length - 1)).toInt();
      setState(() {
        _loadedChapters
          ..clear()
          ..[clamped] = detail;
        _chapterFootnotesCache.clear();
        _chapterHeaderKeys.clear();
        _paraKeys.clear();
        _anchorChapter = clamped;
        _minLoadedChapter = clamped;
        _maxLoadedChapter = clamped;
        _centerKey = ValueKey<String>('reader_center_${clamped}_$seq');
        _chapterIndex = clamped;
        _currentParaIndex = clampedPara;
        _loading = false;
      });
      _scheduleScrollToParagraph(clamped, clampedPara, detail.paragraphs.length);
      _scheduleProgressSync(immediate: true);
      if (clamped < total) {
        unawaited(_loadNextChapter(expectedSeq: seq, autoFillBudget: 3));
      }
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

  Future<void> _loadNextChapter({int? expectedSeq, int autoFillBudget = 0}) async {
    final seq = expectedSeq ?? _loadSeq;
    final nextCh = _maxLoadedChapter + 1;
    if (_loadingNextChapter || nextCh > _totalChapters || _loadedChapters.containsKey(nextCh)) {
      return;
    }
    setState(() {
      _loadingNextChapter = true;
      _nextChapterError = null;
    });
    try {
      final detail = await widget.controller.getHubBookChapter(widget.itemId, nextCh);
      if (!mounted || seq != _loadSeq) return;
      if (detail != null) {
        setState(() {
          _loadedChapters[nextCh] = detail;
          _chapterFootnotesCache.remove(nextCh);
          if (nextCh > _maxLoadedChapter) {
            _maxLoadedChapter = nextCh;
          }
          _loadingNextChapter = false;
        });
        // 短章（如封面/扉页/版权页）连排后若仍未撑满视口，自动续载下一章避免滚不动卡死
        if (autoFillBudget > 0 && _maxLoadedChapter < _totalChapters) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (!mounted || seq != _loadSeq || !_scrollController.hasClients) return;
            final pos = _scrollController.position;
            if (pos.maxScrollExtent - pos.pixels < 600) {
              unawaited(_loadNextChapter(expectedSeq: seq, autoFillBudget: autoFillBudget - 1));
            }
          });
        }
      } else {
        setState(() => _loadingNextChapter = false);
      }
    } on ApiException catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loadingNextChapter = false;
        _nextChapterError = e.message;
      });
    } catch (_) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loadingNextChapter = false;
        _nextChapterError = '加载下一章失败';
      });
    }
  }

  Future<void> _loadPrevChapter({int? expectedSeq}) async {
    final seq = expectedSeq ?? _loadSeq;
    final prevCh = _minLoadedChapter - 1;
    if (_loadingPrevChapter || prevCh < 1 || _loadedChapters.containsKey(prevCh)) {
      return;
    }
    setState(() {
      _loadingPrevChapter = true;
      _prevChapterError = null;
    });
    try {
      final detail = await widget.controller.getHubBookChapter(widget.itemId, prevCh);
      if (!mounted || seq != _loadSeq) return;
      if (detail != null) {
        setState(() {
          _loadedChapters[prevCh] = detail;
          _chapterFootnotesCache.remove(prevCh);
          if (prevCh < _minLoadedChapter) {
            _minLoadedChapter = prevCh;
          }
          _loadingPrevChapter = false;
        });
      } else {
        setState(() => _loadingPrevChapter = false);
      }
    } on ApiException catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loadingPrevChapter = false;
        _prevChapterError = e.message;
      });
    } catch (_) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loadingPrevChapter = false;
        _prevChapterError = '加载上一章失败';
      });
    }
  }

  void _scheduleScrollToParagraph(int chapterIndex, int paraIndex, int totalParas, {int attempt = 0}) {
    if (paraIndex <= 0) return;
    final seq = _loadSeq;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || seq != _loadSeq) return;
      final ctx = _paraKeys[(chapter: chapterIndex, para: paraIndex)]?.currentContext;
      if (ctx != null) {
        _programmaticScrolling = true;
        unawaited(
          Scrollable.ensureVisible(
            ctx,
            alignment: 0.12,
            duration: Duration.zero,
          ).whenComplete(() {
            _programmaticScrolling = false;
            if (mounted && _scrollController.hasClients) {
              _chromeScrollAnchor = _scrollController.position.pixels;
            }
          }),
        );
        return;
      }
      // 目标段落在首帧尚未被 SliverList 挂载时，按段落占比先粗跳再精确定位（最多重试 3 次）
      if (attempt < 3 && _scrollController.hasClients && totalParas > 1) {
        final pos = _scrollController.position;
        final fraction = (paraIndex / totalParas).clamp(0.0, 1.0);
        final targetOffset = (pos.maxScrollExtent * fraction).clamp(0.0, pos.maxScrollExtent);
        if ((targetOffset - pos.pixels).abs() > 1.0) {
          _programmaticScrolling = true;
          _scrollController.jumpTo(targetOffset);
          _programmaticScrolling = false;
          _chromeScrollAnchor = _scrollController.position.pixels;
        }
        _scheduleScrollToParagraph(chapterIndex, paraIndex, totalParas, attempt: attempt + 1);
      }
    });
  }

  void _onScrollChanged() {
    if (!_scrollController.hasClients || _loadedChapters.isEmpty) return;
    final pos = _scrollController.position;

    // 0. 移动端开始滑动阅读后自动收起顶部信息栏（宽屏常驻不隐藏；多选、划词或初始定位跳转中保持常驻）
    if (!_isWideViewport &&
        _showChrome &&
        !_multiSelectMode &&
        _selectedText.isEmpty &&
        !_programmaticScrolling) {
      final anchor = _chromeScrollAnchor ?? pos.pixels;
      _chromeScrollAnchor ??= anchor;
      if ((pos.pixels - anchor).abs() > 18) {
        setState(() {
          _showChrome = false;
          _chromeScrollAnchor = null;
        });
      }
    }

    // 1. 接近底部时无感预加载下一章
    if (!_loadingNextChapter &&
        _nextChapterError == null &&
        _maxLoadedChapter < _totalChapters &&
        pos.pixels >= pos.maxScrollExtent - 600) {
      unawaited(_loadNextChapter(autoFillBudget: 2));
    }
    // 2. 接近顶部时无感向上预加载上一章（center 锚点保证 0px 跳动）
    if (!_loadingPrevChapter &&
        _prevChapterError == null &&
        _minLoadedChapter > 1 &&
        pos.pixels <= pos.minScrollExtent + 600) {
      unawaited(_loadPrevChapter());
    }

    // 3. 根据当前视口位置实时识别可见章节与段落
    _updateVisiblePosition();
  }

  void _handleReaderTap() {
    if (_isWideViewport) return;
    if (_multiSelectMode) return;
    if (_selectedText.isNotEmpty) return;
    if (_selectionClearedAt != null &&
        DateTime.now().difference(_selectionClearedAt!) < const Duration(milliseconds: 220)) {
      return;
    }
    setState(() {
      _showChrome = !_showChrome;
      _chromeScrollAnchor = _showChrome && _scrollController.hasClients
          ? _scrollController.position.pixels
          : null;
    });
  }

  void _enterMultiSelectMode({({int chapterIndex, int paraIndex})? initial}) {
    setState(() {
      _multiSelectMode = true;
      _showChrome = true;
      _chromeScrollAnchor = _scrollController.hasClients
          ? _scrollController.position.pixels
          : null;
      _selectedPara = null;
      _selectedText = '';
      _selectionClearedAt = null;
      _hasSelectionNotifier.value = false;
      if (initial != null) {
        _selectedParas.add(initial);
      }
    });
  }

  void _exitMultiSelectMode() {
    setState(() {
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
    setState(() {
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

  void _updateVisiblePosition() {
    final vpBox = _viewportKey.currentContext?.findRenderObject() as RenderBox?;
    if (vpBox == null || !vpBox.attached) return;
    final vpTop = vpBox.localToGlobal(Offset.zero).dy;
    final topThreshold = (mounted ? MediaQuery.paddingOf(context).top : 0.0) + 48.0;

    int? visibleChapter;
    int visiblePara = 0;
    int? fallbackChapter;
    int fallbackPara = 0;

    // 直接扫描各已加载章节当前挂载的标题头与段落，避免长章标题头滑出卸载后进度冻结或误跳下一章
    for (int ch = _minLoadedChapter; ch <= _maxLoadedChapter; ch++) {
      final hdrBox = _chapterHeaderKeys[ch]?.currentContext?.findRenderObject() as RenderBox?;
      if (hdrBox != null && hdrBox.attached) {
        final top = hdrBox.localToGlobal(Offset.zero).dy - vpTop;
        final bottom = top + hdrBox.size.height;
        fallbackChapter = ch;
        fallbackPara = 0;
        if (bottom >= topThreshold) {
          visibleChapter = ch;
          visiblePara = 0;
          break;
        }
      }

      final detail = _loadedChapters[ch];
      if (detail == null) continue;
      for (int p = 0; p < detail.paragraphs.length; p++) {
        final pBox = _paraKeys[(chapter: ch, para: p)]?.currentContext?.findRenderObject() as RenderBox?;
        if (pBox == null || !pBox.attached) continue;
        final top = pBox.localToGlobal(Offset.zero).dy - vpTop;
        final bottom = top + pBox.size.height;
        fallbackChapter = ch;
        fallbackPara = p;
        if (bottom >= topThreshold) {
          visibleChapter = ch;
          visiblePara = p;
          break;
        }
      }
      if (visibleChapter != null) break;
    }

    int? resolvedChapter = visibleChapter ?? fallbackChapter;
    if (resolvedChapter == null) return;
    int resolvedPara = visibleChapter != null ? visiblePara : fallbackPara;

    // 末章短于一屏时，滚到底部仍会有上一章留在视口顶部；此时已无向下滚动余地，切到末章避免进度卡死
    if (_scrollController.hasClients &&
        _maxLoadedChapter >= _totalChapters &&
        resolvedChapter < _maxLoadedChapter) {
      final pos = _scrollController.position;
      if (pos.maxScrollExtent > pos.minScrollExtent && pos.pixels >= pos.maxScrollExtent - 24) {
        resolvedChapter = _maxLoadedChapter;
        resolvedPara = 0;
      }
    }

    final chapterChanged = resolvedChapter != _chapterIndex;
    final paraChanged = resolvedPara != _currentParaIndex;
    if (chapterChanged || paraChanged) {
      final prevPct = (_computeBookProgressFraction(_chapterIndex, _currentParaIndex) * 100).round();
      _chapterIndex = resolvedChapter;
      _currentParaIndex = resolvedPara;
      final nextPct = (_computeBookProgressFraction(_chapterIndex, _currentParaIndex) * 100).round();
      if ((chapterChanged || nextPct != prevPct) && mounted) {
        setState(() {});
      }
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
        _showToast('已开启「一起读」，${_residentName()} 此刻能看见你正在看的段落');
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
    final total = _totalChapters;
    final lastDetail = _loadedChapters[total] ?? _activeChapter;
    final lastPara = (lastDetail?.paragraphs.length ?? 1) - 1;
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
      await _refreshActiveChapterSilent(chapterIndex: total);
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
        child: _ReaderNoteDialog(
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
      setState(() {
        _selectedPara = null;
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
      setState(() {
        _showSidePanel = true;
        _sideTab = 1;
        _selectedPara = null;
        _multiSelectMode = false;
        _selectedParas.clear();
        _chatInputCtrl.text = prompt;
        _chatInputCtrl.selection = TextSelection.collapsed(offset: prompt.length);
      });
      return;
    }
    if (_multiSelectMode) {
      setState(() {
        _multiSelectMode = false;
        _selectedParas.clear();
      });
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

  void _showTocSheet() {
    final toc = _toc;
    if (toc == null || toc.chapters.isEmpty) return;
    final colors = _paletteFor(context).colors;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: colors.letterSurface,
      builder: (ctx) => Theme(
        data: PsyberTheme.fromColors(colors),
        child: DraggableScrollableSheet(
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
                        '${ch.charCount} 字${isResident ? ' · ${_residentName()} 读到这里' : ''}',
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.inkQuiet,
                          fontFeatures: PsyberTheme.tabularFigures,
                        ),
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
      ),
    );
  }

  void _showTypographyMenu() {
    final appColors = PsyberTheme.of(context);
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      barrierColor: Colors.black.withValues(alpha: 0.16),
      backgroundColor: Colors.transparent,
      elevation: 0,
      constraints: const BoxConstraints(maxWidth: 560),
      builder: (ctx) => ValueListenableBuilder<ReaderPreferences>(
        valueListenable: widget.controller.readerPreferencesNotifier,
        builder: (ctx, prefs, _) => ValueListenableBuilder<int>(
          valueListenable: ReaderFontManager.instance.revision,
          builder: (ctx, _, __) {
            final palette = _ReaderPalette.resolve(appColors, prefs.themePreset);
            final colors = palette.colors;
            final isDefault = prefs == const ReaderPreferences();
            return Theme(
            data: PsyberTheme.fromColors(colors),
            child: Container(
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: const BorderRadius.vertical(top: Radius.circular(18)),
                border: Border(top: BorderSide(color: colors.hairline)),
              ),
              child: SafeArea(
                top: false,
                child: SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Text(
                            '阅读主题与排版',
                            style: TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                          const Spacer(),
                          if (!isDefault)
                            TextButton(
                              key: const Key('reader_prefs_reset'),
                              onPressed: () => _updatePrefs(const ReaderPreferences()),
                              style: TextButton.styleFrom(
                                visualDensity: VisualDensity.compact,
                                foregroundColor: colors.inkQuiet,
                              ),
                              child: const Text('恢复默认', style: TextStyle(fontSize: 12.5)),
                            ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      SingleChildScrollView(
                        scrollDirection: Axis.horizontal,
                        child: Row(
                          children: ReaderThemePreset.values.map((preset) {
                            final selected = prefs.themePreset == preset;
                            final preview = _ReaderPalette.resolve(appColors, preset);
                            return Padding(
                              padding: const EdgeInsets.only(right: 10),
                              child: InkWell(
                                key: Key('reader_theme_${preset.name}'),
                                borderRadius: BorderRadius.circular(12),
                                onTap: () => _updatePrefs(prefs.copyWith(themePreset: preset)),
                                child: AnimatedContainer(
                                  duration: const Duration(milliseconds: 140),
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                                  decoration: BoxDecoration(
                                    color: selected
                                        ? colors.accentSoft
                                        : colors.mineralCanvas.withValues(alpha: 0.55),
                                    borderRadius: BorderRadius.circular(12),
                                    border: Border.all(
                                      color: selected ? colors.accent : colors.hairline,
                                      width: selected ? 1.4 : 1.0,
                                    ),
                                  ),
                                  child: Column(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      Container(
                                        width: 28,
                                        height: 28,
                                        decoration: BoxDecoration(
                                          color: preview.colors.mineralCanvas,
                                          shape: BoxShape.circle,
                                          border: Border.all(
                                            color: preview.colors.hairline,
                                            width: 1.2,
                                          ),
                                        ),
                                        alignment: Alignment.center,
                                        child: Text(
                                          '文',
                                          style: TextStyle(
                                            fontSize: 12.5,
                                            fontWeight: FontWeight.w500,
                                            color: preview.colors.inkDeep,
                                            fontFamily: ReaderFontManager.instance
                                                .primaryFontFamily(prefs.fontFamily),
                                            fontFamilyFallback: ReaderFontManager.instance
                                                .fontFamilyFallback(prefs.fontFamily),
                                          ),
                                        ),
                                      ),
                                      const SizedBox(height: 5),
                                      Text(
                                        preset.label,
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                                          color: selected ? colors.inkDeep : colors.inkQuiet,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            );
                          }).toList(growable: false),
                        ),
                      ),
                      const SizedBox(height: 16),
                      Row(
                        children: [
                          SizedBox(
                            width: 42,
                            child: Text('字体', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                          ),
                          Expanded(
                            child: Row(
                              children: ReaderFontFamily.values.map((font) {
                                final selected = prefs.fontFamily == font;
                                final loadingFont = ReaderFontManager.instance.isLoading(font);
                                return Expanded(
                                  child: Padding(
                                    padding: const EdgeInsets.only(right: 8),
                                    child: InkWell(
                                      key: Key('reader_font_${font.name}'),
                                      borderRadius: BorderRadius.circular(9),
                                      onTap: () {
                                        _updatePrefs(prefs.copyWith(fontFamily: font));
                                        unawaited(
                                          _ensureReaderFontReady(font, notifyFailure: true),
                                        );
                                      },
                                      child: Container(
                                        height: 34,
                                        alignment: Alignment.center,
                                        decoration: BoxDecoration(
                                          color: selected ? colors.accentSoft : Colors.transparent,
                                          borderRadius: BorderRadius.circular(9),
                                          border: Border.all(
                                            color: selected ? colors.accent : colors.hairline,
                                          ),
                                        ),
                                        child: Row(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            if (loadingFont) ...[
                                              SizedBox(
                                                width: 11,
                                                height: 11,
                                                child: CircularProgressIndicator(
                                                  strokeWidth: 1.5,
                                                  color: selected
                                                      ? colors.accent
                                                      : colors.inkQuiet,
                                                ),
                                              ),
                                              const SizedBox(width: 5),
                                            ],
                                            Text(
                                              font.label,
                                              style: TextStyle(
                                                fontSize: 13,
                                                fontWeight:
                                                    selected ? FontWeight.w600 : FontWeight.w400,
                                                color: selected ? colors.inkDeep : colors.inkQuiet,
                                                fontFamily: ReaderFontManager.instance
                                                    .primaryFontFamily(font),
                                                fontFamilyFallback: ReaderFontManager.instance
                                                    .fontFamilyFallback(font),
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                    ),
                                  ),
                                );
                              }).toList(growable: false),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          SizedBox(
                            width: 42,
                            child: Text('字号', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                          ),
                          IconButton(
                            tooltip: '减小字号',
                            visualDensity: VisualDensity.compact,
                            onPressed: prefs.fontSize > 14.0
                                ? () => _updatePrefs(prefs.copyWith(fontSize: prefs.fontSize - 0.5))
                                : null,
                            icon: Text('A-', style: TextStyle(fontSize: 12.5, color: colors.inkDeep)),
                          ),
                          Expanded(
                            child: Slider(
                              value: prefs.fontSize,
                              min: 14.0,
                              max: 24.0,
                              divisions: 20,
                              label: prefs.fontSize.toStringAsFixed(1),
                              onChanged: (v) => _updatePrefs(prefs.copyWith(fontSize: v)),
                            ),
                          ),
                          IconButton(
                            tooltip: '增大字号',
                            visualDensity: VisualDensity.compact,
                            onPressed: prefs.fontSize < 24.0
                                ? () => _updatePrefs(prefs.copyWith(fontSize: prefs.fontSize + 0.5))
                                : null,
                            icon: Text('A+', style: TextStyle(fontSize: 13, color: colors.inkDeep)),
                          ),
                          SizedBox(
                            width: 34,
                            child: Text(
                              prefs.fontSize.toStringAsFixed(1),
                              textAlign: TextAlign.right,
                              style: TextStyle(
                                fontSize: 12.5,
                                color: colors.inkDeep,
                                fontFeatures: PsyberTheme.tabularFigures,
                              ),
                            ),
                          ),
                        ],
                      ),
                      Row(
                        children: [
                          SizedBox(
                            width: 42,
                            child: Text('行距', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                          ),
                          Expanded(
                            child: Slider(
                              value: prefs.lineHeight,
                              min: 1.5,
                              max: 2.2,
                              divisions: 14,
                              label: prefs.lineHeight.toStringAsFixed(2),
                              onChanged: (v) => _updatePrefs(prefs.copyWith(lineHeight: v)),
                            ),
                          ),
                          SizedBox(
                            width: 34,
                            child: Text(
                              prefs.lineHeight.toStringAsFixed(2),
                              textAlign: TextAlign.right,
                              style: TextStyle(
                                fontSize: 12.5,
                                color: colors.inkDeep,
                                fontFeatures: PsyberTheme.tabularFigures,
                              ),
                            ),
                          ),
                        ],
                      ),
                      Row(
                        children: [
                          SizedBox(
                            width: 42,
                            child: Text('字距', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                          ),
                          Expanded(
                            child: Slider(
                              value: prefs.letterSpacing,
                              min: 0.0,
                              max: 1.4,
                              divisions: 14,
                              label: prefs.letterSpacing.toStringAsFixed(1),
                              onChanged: (v) => _updatePrefs(prefs.copyWith(letterSpacing: v)),
                            ),
                          ),
                          SizedBox(
                            width: 34,
                            child: Text(
                              prefs.letterSpacing.toStringAsFixed(1),
                              textAlign: TextAlign.right,
                              style: TextStyle(
                                fontSize: 12.5,
                                color: colors.inkDeep,
                                fontFeatures: PsyberTheme.tabularFigures,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Row(
                        children: [
                          SizedBox(
                            width: 42,
                            child: Text('边距', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                          ),
                          Expanded(
                            child: Row(
                              children: ReaderMarginPreset.values.map((m) {
                                final selected = prefs.marginPreset == m;
                                return Expanded(
                                  child: Padding(
                                    padding: const EdgeInsets.only(right: 8),
                                    child: InkWell(
                                      key: Key('reader_margin_${m.name}'),
                                      borderRadius: BorderRadius.circular(9),
                                      onTap: () => _updatePrefs(prefs.copyWith(marginPreset: m)),
                                      child: Container(
                                        height: 32,
                                        alignment: Alignment.center,
                                        decoration: BoxDecoration(
                                          color: selected ? colors.accentSoft : Colors.transparent,
                                          borderRadius: BorderRadius.circular(9),
                                          border: Border.all(
                                            color: selected ? colors.accent : colors.hairline,
                                          ),
                                        ),
                                        child: Text(
                                          m.label,
                                          style: TextStyle(
                                            fontSize: 12.5,
                                            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                                            color: selected ? colors.inkDeep : colors.inkQuiet,
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                );
                              }).toList(growable: false),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          SizedBox(
                            width: 42,
                            child: Text('版式', style: TextStyle(fontSize: 13, color: colors.inkQuiet)),
                          ),
                          Expanded(
                            child: Wrap(
                              spacing: 8,
                              runSpacing: 8,
                              children: [
                                FilterChip(
                                  key: const Key('reader_toggle_indent'),
                                  label: const Text('首行缩进', style: TextStyle(fontSize: 12.5)),
                                  selected: prefs.firstLineIndent,
                                  onSelected: (v) => _updatePrefs(prefs.copyWith(firstLineIndent: v)),
                                  visualDensity: VisualDensity.compact,
                                ),
                                FilterChip(
                                  key: const Key('reader_toggle_justify'),
                                  label: const Text('两端对齐', style: TextStyle(fontSize: 12.5)),
                                  selected: prefs.justifyAlign,
                                  onSelected: (v) => _updatePrefs(prefs.copyWith(justifyAlign: v)),
                                  visualDensity: VisualDensity.compact,
                                ),
                                FilterChip(
                                  key: const Key('reader_toggle_accent_punctuation'),
                                  label: const Text('引号括号着墨', style: TextStyle(fontSize: 12.5)),
                                  selected: prefs.accentPunctuation,
                                  onSelected: (v) =>
                                      _updatePrefs(prefs.copyWith(accentPunctuation: v)),
                                  visualDensity: VisualDensity.compact,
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
            ),
          );
          },
        ),
      ),
    );
  }

  Future<void> _openBookDetailPage() async {
    setState(() => _detailPageOpen = true);
    ({int? chapter, int? para})? jumpTarget;
    bool? deleted;
    try {
      deleted = await Navigator.of(context).push<bool>(
        MaterialPageRoute<bool>(
          builder: (detailCtx) => ShelfDetailPage(
            controller: widget.controller,
            itemId: widget.itemId,
            initialTitle: widget.bookTitle,
            onDiscussInChat: widget.onDiscussInChat,
            onOpenBookReader: (chapter, para) {
              jumpTarget = (chapter: chapter, para: para);
              Navigator.of(detailCtx).pop(false);
            },
          ),
        ),
      );
    } finally {
      if (mounted) {
        setState(() => _detailPageOpen = false);
      }
    }
    if (!mounted) return;
    if (deleted == true) {
      unawaited(Navigator.of(context).maybePop());
      return;
    }
    final target = jumpTarget;
    if (target != null && target.chapter != null) {
      unawaited(_goToChapter(target.chapter!, targetPara: target.para ?? 0));
    } else {
      unawaited(_refreshActiveChapterSilent());
    }
  }

  void _showMobileNotesSheet() {
    final colors = _paletteFor(context).colors;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: colors.letterSurface,
      builder: (ctx) => Theme(
        data: PsyberTheme.fromColors(colors),
        child: DraggableScrollableSheet(
          expand: false,
          initialChildSize: 0.65,
          minChildSize: 0.4,
          maxChildSize: 0.9,
          builder: (ctx, _) => _buildNotesPane(colors, inBottomSheet: true),
        ),
      ),
    );
  }

  Map<int, List<HubNoteView>> _groupNotesByPara(int chapterIndex, List<HubNoteView> notes) {
    final map = <int, List<HubNoteView>>{};
    for (final n in notes) {
      final decoded = decodeBookProgress(n.anchorOrder);
      final pIdx = decoded.chapterIndex == chapterIndex ? decoded.paraIndex : 0;
      map.putIfAbsent(pIdx, () => <HubNoteView>[]).add(n);
    }
    return map;
  }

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
                    child: SelectableText(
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

  void _appendTextWithFootnotes(
    List<InlineSpan> spans,
    String segment,
    TextStyle? segmentStyle,
    Map<String, String> footnotes,
    PsyberColors colors, {
    required bool interactive,
  }) {
    if (segment.isEmpty) return;
    if (footnotes.isEmpty) {
      spans.add(TextSpan(text: segment, style: segmentStyle));
      return;
    }
    var cursor = 0;
    for (final m in _footnoteInlineRefRe.allMatches(segment)) {
      final num = m.group(1) ?? m.group(2);
      final noteContent = num != null ? footnotes[num] : null;
      if (num == null || noteContent == null) continue;
      if (m.start > cursor) {
        spans.add(TextSpan(text: segment.substring(cursor, m.start), style: segmentStyle));
      }
      spans.add(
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
      );
      cursor = m.end;
    }
    if (cursor < segment.length) {
      spans.add(TextSpan(text: segment.substring(cursor), style: segmentStyle));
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
    _ReaderPalette palette,
    String text,
    List<HubNoteView> highlightNotes, {
    Map<String, String> footnotes = const <String, String>{},
    bool isFootnoteDef = false,
    bool interactiveFootnotes = true,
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

    final ranges = <({int start, int end, bool isResident})>[];
    for (final note in highlightNotes) {
      if (note.locked) continue;
      final q = note.quoteText?.trim();
      if (q == null || q.isEmpty) continue;
      final isResident = note.actor == 'resident';
      final directIdx = text.indexOf(q);
      if (directIdx >= 0) {
        ranges.add((start: directIdx, end: directIdx + q.length, isResident: isResident));
        continue;
      }
      final fallbackRange = _findQuoteRangeIgnoringFootnotes(text, q, activeFootnotes);
      if (fallbackRange != null) {
        ranges.add((start: fallbackRange.start, end: fallbackRange.end, isResident: isResident));
        continue;
      }
      if (q.contains('\n')) {
        for (final line in q.split('\n')) {
          final trimmed = line.trim();
          if (trimmed.length < 2) continue;
          final idx = text.indexOf(trimmed);
          if (idx >= 0) {
            ranges.add((start: idx, end: idx + trimmed.length, isResident: isResident));
            continue;
          }
          final lineFallback = _findQuoteRangeIgnoringFootnotes(text, trimmed, activeFootnotes);
          if (lineFallback != null) {
            ranges.add((
              start: lineFallback.start,
              end: lineFallback.end,
              isResident: isResident,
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
    final merged = <({int start, int end, bool isResident})>[];
    for (final r in ranges) {
      if (merged.isEmpty || r.start >= merged.last.end) {
        merged.add(r);
      } else if (r.end > merged.last.end) {
        final prev = merged.removeLast();
        merged.add((start: prev.start, end: r.end, isResident: prev.isResident && r.isResident));
      }
    }

    final spans = <InlineSpan>[];
    if (shouldIndent) {
      spans.add(
        WidgetSpan(
          child: SizedBox(width: _fontSize * 2),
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

      ({int start, int end, bool isResident})? activeHighlight;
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
        segStyle = TextStyle(
          color: isAccented ? palette.punctuationAccent : null,
          backgroundColor: hlColor?.withValues(alpha: palette.highlightBgAlpha),
          decoration: hlColor != null ? TextDecoration.underline : null,
          decorationColor: hlColor?.withValues(alpha: 0.78),
          decorationThickness: hlColor != null ? 1.4 : null,
        );
      }

      _appendTextWithFootnotes(
        spans,
        text.substring(segStart, segEnd),
        segStyle,
        activeFootnotes,
        colors,
        interactive: interactiveFootnotes,
      );
    }

    return Text.rich(
      TextSpan(style: baseStyle, children: spans),
      textAlign: textAlign,
    );
  }

  List<Widget> _buildChapterItems(_ReaderPalette palette, HubBookChapterDetail detail) {
    final colors = palette.colors;
    final hPad = _horizontalPadding;
    final maxW = _contentMaxWidth;
    final ch = detail.chapterIndex;
    final notesByPara = _groupNotesByPara(ch, detail.notes);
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
    for (int paraIdx = 0; paraIdx < detail.paragraphs.length; paraIdx++) {
      final text = detail.paragraphs[paraIdx];
      final paraNotes = notesByPara[paraIdx] ?? const <HubNoteView>[];
      final extraMultiNotes = multiLineHighlightsByPara[paraIdx];
      final highlightNotes = (extraMultiNotes == null || extraMultiNotes.isEmpty)
          ? paraNotes
          : <HubNoteView>[...paraNotes, ...extraMultiNotes];
      final isImageSelected =
          _selectedPara?.chapterIndex == ch && _selectedPara?.paraIndex == paraIdx;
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
                              isSelected: false,
                            ),
                          )
                        : _buildParagraphText(
                            palette,
                            text,
                            highlightNotes,
                            footnotes: chapterFootnotes.notes,
                            isFootnoteDef: isFootnoteDef,
                            interactiveFootnotes: false,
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
            isSelected: isImageSelected,
          ),
        );
      } else {
        paragraphWidget = Padding(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
          child: _buildParagraphText(
            palette,
            text,
            highlightNotes,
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
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    paragraphWidget,
                    if (imgToken != null && isImageSelected)
                      SelectionContainer.disabled(
                        child: Padding(
                          padding: const EdgeInsets.only(top: 6, left: 6, right: 6),
                          child: Wrap(
                            spacing: 8,
                            runSpacing: 6,
                            children: [
                              ActionChip(
                                avatar: Icon(PhosphorIconsLight.notePencil, size: 15, color: colors.inkDeep),
                                label: const Text('写批注', style: TextStyle(fontSize: 12)),
                                onPressed: () => unawaited(
                                  _openNoteComposer(
                                    chapterIndex: ch,
                                    paraIndex: paraIdx,
                                    quoteText: imgToken.alt != null ? '[插图：${imgToken.alt}]' : '[插图]',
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
                                onPressed: () => _discussParagraph(ch, paraIdx, text),
                              ),
                            ],
                          ),
                        ),
                      ),
                    if (paraNotes.isNotEmpty)
                      SelectionContainer.disabled(
                        child: Padding(
                          padding: const EdgeInsets.only(top: 4, left: 6, right: 6),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: paraNotes
                                .map((n) => _buildInlineParaNote(colors, n, chapterIndex: ch))
                                .toList(growable: false),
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
    required bool isSelected,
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
        color: isSelected
            ? colors.accent.withValues(alpha: 0.08)
            : colors.letterSurface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(
          color: isSelected ? colors.accent.withValues(alpha: 0.45) : colors.hairline,
        ),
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
            onLongPress: () {
              setState(() {
                _selectedPara =
                    isSelected ? null : (chapterIndex: chapterIndex, paraIndex: paraIndex);
                _chapterIndex = chapterIndex;
                _currentParaIndex = paraIndex;
              });
              _scheduleProgressSync();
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
              InkWell(
                borderRadius: BorderRadius.circular(6),
                onTap: () {
                  setState(() {
                    _selectedPara =
                        isSelected ? null : (chapterIndex: chapterIndex, paraIndex: paraIndex);
                    _chapterIndex = chapterIndex;
                    _currentParaIndex = paraIndex;
                  });
                  _scheduleProgressSync();
                },
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  child: Text(
                    isSelected ? '收起' : '批注 / 聊聊',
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

  Widget _buildReaderBody(_ReaderPalette palette) {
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
            if (notification.depth == 0 && notification.dragDetails != null) {
              _chromeScrollAnchor = notification.metrics.pixels;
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

  Widget _buildInlineParaNote(
    PsyberColors colors,
    HubNoteView note, {
    required int chapterIndex,
  }) {
    final who = note.actor == 'resident' ? _residentName() : '我';
    if (note.locked) {
      return Padding(
        padding: const EdgeInsets.only(bottom: 6),
        child: InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: () => unawaited(_openLockedNote(note, chapterIndex: chapterIndex)),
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
              TextButton.icon(
                onPressed: () => unawaited(
                  _openNoteComposer(
                    chapterIndex: _chapterIndex,
                    paraIndex: _currentParaIndex,
                  ),
                ),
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
                    '这一章还没有批注\n长按划词或多选段落即可摘录与批注',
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
                    final who = n.actor == 'resident' ? _residentName() : '我';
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
                    '开启「一起读」后，${_residentName()} 能直接看见你此刻屏幕上的段落',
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
                                  : () => setState(() => _selectedParas.clear()),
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
                            if (isWide)
                              IconButton(
                                tooltip: _showSidePanel ? '收起伴读栏' : '展开伴读栏',
                                onPressed: () => setState(() => _showSidePanel = !_showSidePanel),
                                icon: Icon(
                                  _showSidePanel
                                      ? PhosphorIconsLight.sidebarSimple
                                      : PhosphorIconsLight.chatCircleDots,
                                  size: 20,
                                ),
                              )
                            else
                              IconButton(
                                tooltip: '本章批注',
                                onPressed: _showMobileNotesSheet,
                                icon: const Icon(PhosphorIconsLight.notePencil, size: 20),
                              ),
                          ],
                          const SizedBox(width: 6),
                        ],
                      ),
                    ),
                    _buildProgressStrip(colors),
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

  @override
  Widget build(BuildContext context) {
    final palette = _paletteFor(context);
    final colors = palette.colors;
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    final mediaPadding = MediaQuery.paddingOf(context);
    final topSafe = mediaPadding.top;
    final chromeVisible = isWide || _showChrome || _multiSelectMode;
    final showMobileChromeOverlays = !isWide && !_loading && _error == null;
    final nextOverlayState = _detailPageOpen
        ? const ReaderOverlayState()
        : ReaderOverlayState(
            active: true,
            wideSidePanelOpen: isWide && _showSidePanel,
            multiSelectMode: _multiSelectMode,
            hasMobileFooter: showMobileChromeOverlays && !_multiSelectMode,
          );
    if (_lastReportedOverlayState != nextOverlayState) {
      _lastReportedOverlayState = nextOverlayState;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        widget.controller.updateReaderOverlayState(nextOverlayState);
      });
    }
    final overlayStyle = colors.isDark
        ? SystemUiOverlayStyle.light
        : SystemUiOverlayStyle.dark;

    return Theme(
      data: PsyberTheme.fromColors(colors),
      child: AnnotatedRegion<SystemUiOverlayStyle>(
        value: overlayStyle,
        child: Scaffold(
          backgroundColor: colors.mineralCanvas,
          body: LayoutBuilder(
            builder: (context, constraints) => Stack(
              children: [
                Row(
                  children: [
                    Expanded(child: _buildReaderBody(palette)),
                    if (isWide && _showSidePanel) ...[
                      VerticalDivider(width: 1, color: colors.hairline),
                      SizedBox(
                        width: 340,
                        child: Container(
                          color: colors.letterSurface,
                          child: AnimatedPadding(
                            duration: const Duration(milliseconds: 220),
                            curve: Curves.easeOutCubic,
                            padding: EdgeInsets.only(
                              top: chromeVisible ? topSafe + 98 : topSafe,
                            ),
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
                                  child: _sideTab == 0
                                      ? _buildNotesPane(colors)
                                      : _buildSideChatPane(colors),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
                if (showMobileChromeOverlays) _buildMobileSubtleHeader(colors),
                if (showMobileChromeOverlays && !_multiSelectMode)
                  _buildMobileSubtleFooter(colors),
                _buildTopChrome(colors, isWide),
                if (_multiSelectMode) _buildMultiSelectBar(colors),
              ],
            ),
          ),
        ),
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

/// 阅读器局部纸张与高亮配色（独立于全局 App 主题，保持静室信笺克制质感）。
class _ReaderPalette {
  const _ReaderPalette({
    required this.colors,
    required this.userHighlight,
    required this.residentHighlight,
    required this.punctuationAccent,
  });

  final PsyberColors colors;
  final Color userHighlight;
  final Color residentHighlight;
  final Color punctuationAccent;

  double get highlightBgAlpha => colors.isDark ? 0.22 : 0.18;

  static _ReaderPalette resolve(PsyberColors appColors, ReaderThemePreset preset) {
    switch (preset) {
      case ReaderThemePreset.followApp:
        return _ReaderPalette(
          colors: appColors,
          userHighlight: appColors.isDark
              ? const Color(0xFFC9A46C)
              : const Color(0xFFB8864B),
          residentHighlight: appColors.statusSuccess,
          punctuationAccent: appColors.isDark
              ? const Color(0xFFC98F73)
              : const Color(0xFF9E5A42),
        );
      case ReaderThemePreset.warmPaper:
        return _ReaderPalette(
          colors: PsyberColors.light.copyWith(
            mineralCanvas: const Color(0xFFF7F5F0),
            letterSurface: const Color(0xFFFFFFFF),
            celadonWash: const Color(0xFFEFECE5),
            inkDeep: const Color(0xFF242320),
            inkQuiet: const Color(0xFF6E6B64),
            inkFaint: const Color(0xFF9B978E),
            hairline: const Color(0xFFE6E2D8),
            accent: const Color(0xFF3D3A34),
            onAccent: const Color(0xFFFFFFFF),
            accentSoft: const Color(0xFFECE8DF),
            accentBorder: const Color(0xFFD4CEC2),
            statusSuccess: const Color(0xFF55755D),
            isDark: false,
          ),
          userHighlight: const Color(0xFFB8864B),
          residentHighlight: const Color(0xFF55755D),
          punctuationAccent: const Color(0xFF9E5A42),
        );
      case ReaderThemePreset.vintagePaper:
        return _ReaderPalette(
          colors: PsyberColors.light.copyWith(
            mineralCanvas: const Color(0xFFEFE6D5),
            letterSurface: const Color(0xFFF6EFE1),
            celadonWash: const Color(0xFFE6DAC4),
            inkDeep: const Color(0xFF352B21),
            inkQuiet: const Color(0xFF7A6A58),
            inkFaint: const Color(0xFFA2917D),
            hairline: const Color(0xFFDFD3BE),
            accent: const Color(0xFF5A4531),
            onAccent: const Color(0xFFFAF5EC),
            accentSoft: const Color(0xFFE5D7BF),
            accentBorder: const Color(0xFFCCBA9E),
            statusSuccess: const Color(0xFF4E7258),
            isDark: false,
          ),
          userHighlight: const Color(0xFFA86B2D),
          residentHighlight: const Color(0xFF4E7258),
          punctuationAccent: const Color(0xFFA2644C),
        );
      case ReaderThemePreset.celadonPaper:
        return _ReaderPalette(
          colors: PsyberColors.light.copyWith(
            mineralCanvas: const Color(0xFFE8EFE9),
            letterSurface: const Color(0xFFF1F6F2),
            celadonWash: const Color(0xFFDCE7DE),
            inkDeep: const Color(0xFF243028),
            inkQuiet: const Color(0xFF5F7065),
            inkFaint: const Color(0xFF8A9A8F),
            hairline: const Color(0xFFD2DFD4),
            accent: const Color(0xFF364B3E),
            onAccent: const Color(0xFFF4F9F5),
            accentSoft: const Color(0xFFD7E5DA),
            accentBorder: const Color(0xFFB8CDBE),
            statusSuccess: const Color(0xFF3F6F52),
            isDark: false,
          ),
          userHighlight: const Color(0xFF9C7A3C),
          residentHighlight: const Color(0xFF3F6F52),
          punctuationAccent: const Color(0xFF8C6444),
        );
      case ReaderThemePreset.obsidianNight:
        return _ReaderPalette(
          colors: PsyberColors.dark.copyWith(
            mineralCanvas: const Color(0xFF1F1F1D),
            letterSurface: const Color(0xFF292927),
            celadonWash: const Color(0xFF343431),
            inkDeep: const Color(0xFFD8D8D2),
            inkQuiet: const Color(0xFF8E8E87),
            inkFaint: const Color(0xFF676761),
            hairline: const Color(0xFF3B3B37),
            accent: const Color(0xFFD6D5CE),
            onAccent: const Color(0xFF222220),
            accentSoft: const Color(0xFF393935),
            accentBorder: const Color(0xFF52524C),
            statusSuccess: const Color(0xFF6E9C7B),
            isDark: true,
          ),
          userHighlight: const Color(0xFFC9A46C),
          residentHighlight: const Color(0xFF6E9C7B),
          punctuationAccent: const Color(0xFFC98F73),
        );
      case ReaderThemePreset.deepInk:
        return _ReaderPalette(
          colors: PsyberColors.dark.copyWith(
            mineralCanvas: const Color(0xFF141413),
            letterSurface: const Color(0xFF1D1D1B),
            celadonWash: const Color(0xFF262623),
            inkDeep: const Color(0xFFAFAEA7),
            inkQuiet: const Color(0xFF6E6D67),
            inkFaint: const Color(0xFF51504B),
            hairline: const Color(0xFF2C2C29),
            accent: const Color(0xFFB8B7AF),
            onAccent: const Color(0xFF181817),
            accentSoft: const Color(0xFF2B2B28),
            accentBorder: const Color(0xFF42423D),
            statusSuccess: const Color(0xFF5B8467),
            isDark: true,
          ),
          userHighlight: const Color(0xFFA6895B),
          residentHighlight: const Color(0xFF5B8467),
          punctuationAccent: const Color(0xFFB4826A),
        );
    }
  }
}
