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
import 'reader_palette.dart';
import 'reader_panels.dart';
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

enum _ReaderBottomTab { toc, notes, progress, theme, typography }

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
  final ScrollController _tocScrollCtrl = ScrollController();
  final GlobalKey _viewportKey = GlobalKey();

  // 移动端底部 5-Tab 统一面板与「返回原进度」状态
  _ReaderBottomTab? _activeBottomTab;
  ({int chapterIndex, int paraIndex})? _returnOrigin;
  double? _progressDragFraction;
  bool _tocAtBottom = false;
  final Set<String> _collapsedTocKeys = <String>{};

  // 书内关键词检索（「搜本书」）状态
  bool _tocSearchMode = false;
  final TextEditingController _bookSearchCtrl = TextEditingController();
  Timer? _bookSearchDebounce;
  bool _bookSearchLoading = false;
  String? _bookSearchError;
  HubBookSearchResult? _bookSearchResult;
  int _bookSearchSeq = 0;

  HubBookTocView? _toc;
  HubRecentNoteHint? _recentNoteHint;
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

  void _mutatePrefs(ReaderPreferences Function(ReaderPreferences current) update) {
    _updatePrefs(update(_prefs));
  }

  ReaderPalette _paletteFor(BuildContext ctx) =>
      ReaderPalette.resolve(PsyberTheme.of(ctx), _prefs.themePreset);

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
    _tocScrollCtrl.addListener(_onTocScrollChanged);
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
    _bookSearchDebounce?.cancel();
    if (_loadedChapters.isNotEmpty &&
        (_chapterIndex != _lastSyncedChapter || _currentParaIndex != _lastSyncedPara)) {
      unawaited(_flushProgressSync(allowAfterDispose: true));
    }
    _scrollController.removeListener(_onScrollChanged);
    _scrollController.dispose();
    _tocScrollCtrl.removeListener(_onTocScrollChanged);
    _tocScrollCtrl.dispose();
    _bookSearchCtrl.dispose();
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
        _recentNoteHint = toc.recentNoteHint;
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

  Future<bool> _goToChapter(int nextChapter, {int targetPara = 0}) async {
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
      if (!mounted || seq != _loadSeq) return false;
      if (detail == null) {
        setState(() {
          _loading = false;
          _error = '切换章节失败';
        });
        return false;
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
      return true;
    } on ApiException catch (e) {
      if (!mounted || seq != _loadSeq) return false;
      setState(() {
        _loading = false;
        _error = e.message;
      });
      return false;
    } catch (_) {
      if (!mounted || seq != _loadSeq) return false;
      setState(() {
        _loading = false;
        _error = '切换章节失败';
      });
      return false;
    }
  }

  void _onTocScrollChanged() {
    if (!_tocScrollCtrl.hasClients) return;
    final pos = _tocScrollCtrl.position;
    final atBottom = pos.maxScrollExtent > 40 && pos.pixels >= pos.maxScrollExtent - 60;
    if (atBottom != _tocAtBottom && mounted) {
      setState(() => _tocAtBottom = atBottom);
    }
  }

  Future<void> _jumpToChapterWithOrigin(
    int nextChapter, {
    int targetPara = 0,
    bool recordSameChapterOrigin = false,
  }) async {
    final clamped = nextChapter.clamp(1, _totalChapters);
    final originBefore = (chapterIndex: _chapterIndex, paraIndex: _currentParaIndex);
    final loadedSameChapter =
        clamped == _chapterIndex ? _loadedChapters[clamped] : null;
    final canScrollInPlace = loadedSameChapter != null && targetPara > 0;

    bool ok;
    if (canScrollInPlace) {
      final clampedPara = targetPara
          .clamp(0, math.max(0, loadedSameChapter.paragraphs.length - 1))
          .toInt();
      if (clampedPara != _currentParaIndex) {
        setState(() {
          _currentParaIndex = clampedPara;
          _chromeScrollAnchor =
              _scrollController.hasClients ? _scrollController.position.pixels : 0.0;
        });
        _scheduleScrollToParagraph(clamped, clampedPara, loadedSameChapter.paragraphs.length);
        _scheduleProgressSync(immediate: true);
      }
      ok = true;
    } else {
      ok = await _goToChapter(clamped, targetPara: targetPara);
    }
    if (!ok || !mounted) return;

    final currentOrigin = _returnOrigin;
    final movedChapter = clamped != originBefore.chapterIndex;
    final movedParaSameChapter = recordSameChapterOrigin &&
        clamped == originBefore.chapterIndex &&
        _currentParaIndex != originBefore.paraIndex;
    if (currentOrigin != null &&
        clamped == currentOrigin.chapterIndex &&
        (clamped != originBefore.chapterIndex ||
            (_currentParaIndex - currentOrigin.paraIndex).abs() <= 1)) {
      setState(() => _returnOrigin = null);
    } else if (currentOrigin == null && (movedChapter || movedParaSameChapter)) {
      setState(() => _returnOrigin = originBefore);
    }
  }

  Future<void> _returnToOrigin() async {
    final origin = _returnOrigin;
    if (origin == null) return;
    setState(() {
      _progressDragFraction = null;
    });
    final ok = await _goToChapter(origin.chapterIndex, targetPara: origin.paraIndex);
    if (ok && mounted) {
      setState(() => _returnOrigin = null);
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

    // 0. 移动端开始滑动阅读后自动收起顶部/底部栏（宽屏常驻不隐藏；底部面板展开、多选、划词或初始定位跳转中保持常驻）
    if (!_isWideViewport &&
        _showChrome &&
        _activeBottomTab == null &&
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
    if (_activeBottomTab != null) {
      setState(() {
        _activeBottomTab = null;
        _progressDragFraction = null;
      });
      return;
    }
    setState(() {
      _showChrome = !_showChrome;
      if (!_showChrome) {
        _activeBottomTab = null;
        _progressDragFraction = null;
      }
      _chromeScrollAnchor = _showChrome && _scrollController.hasClients
          ? _scrollController.position.pixels
          : null;
    });
  }

  void _enterMultiSelectMode({({int chapterIndex, int paraIndex})? initial}) {
    setState(() {
      _multiSelectMode = true;
      _showChrome = true;
      _activeBottomTab = null;
      _progressDragFraction = null;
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
      if (_showSidePanel) {
        setState(() {
          _sideTab = 1;
          _selectedPara = null;
          _multiSelectMode = false;
          _selectedParas.clear();
          _chatInputCtrl.text = prompt;
          _chatInputCtrl.selection = TextSelection.collapsed(offset: prompt.length);
        });
      } else {
        setState(() {
          _selectedPara = null;
          _multiSelectMode = false;
          _selectedParas.clear();
        });
        widget.controller.openFloatChatWithDraft(prompt);
      }
      return;
    }
    setState(() {
      _selectedPara = null;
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

  Future<void> _runBookSearch(String rawQuery, {VoidCallback? onUpdated}) async {
    final trimmed = rawQuery.trim();
    final seq = ++_bookSearchSeq;
    if (trimmed.isEmpty) {
      if (!mounted) return;
      setState(() {
        _bookSearchLoading = false;
        _bookSearchError = null;
        _bookSearchResult = null;
      });
      onUpdated?.call();
      return;
    }
    if (mounted) {
      setState(() {
        _bookSearchLoading = true;
        _bookSearchError = null;
      });
      onUpdated?.call();
    }
    try {
      final res = await widget.controller.searchHubBook(widget.itemId, trimmed, limit: 60);
      if (!mounted || seq != _bookSearchSeq) return;
      setState(() {
        _bookSearchLoading = false;
        _bookSearchResult = res;
      });
      onUpdated?.call();
    } on ApiException catch (e) {
      if (!mounted || seq != _bookSearchSeq) return;
      setState(() {
        _bookSearchLoading = false;
        _bookSearchError = e.message;
      });
      onUpdated?.call();
    } catch (_) {
      if (!mounted || seq != _bookSearchSeq) return;
      setState(() {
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
                    if (n.locked) {
                      matched = true;
                    } else {
                      final q = n.quoteText?.trim() ?? '';
                      if (q.isNotEmpty &&
                          (q == cleanQuote ||
                              q.contains(cleanQuote) ||
                              cleanQuote.contains(q))) {
                        matched = true;
                      }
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
                            if (mounted) setState(() => _tocSearchMode = next);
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
                        if (mounted) setState(() {});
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
          builder: (ctx, _, __) => ReaderTypographySheet(
            appColors: appColors,
            prefs: prefs,
            onMutatePrefs: _mutatePrefs,
            onEnsureFontReady: _ensureReaderFontReady,
          ),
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
      if (note.locked) continue;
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
        segStyle = TextStyle(
          color: isAccented ? palette.punctuationAccent : null,
          backgroundColor: hlColor?.withValues(alpha: palette.highlightBgAlpha),
          decoration: hlColor != null ? TextDecoration.underline : null,
          decorationColor: hlColor?.withValues(alpha: 0.78),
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
                      Builder(
                        builder: (_) {
                          final activeFootnotes = isFootnoteDef
                              ? const <String, String>{}
                              : chapterFootnotes.notes;
                          // 已有正文可点下划线的批注直接点击划线弹卡，不再在段下堆放胶囊；
                          // 仅对防剧透未拆阅批注、插图批注或无原文匹配的段落批注保留轻入口。
                          final visibleInlineNotes = paraNotes
                              .where(
                                (n) =>
                                    n.locked ||
                                    imgToken != null ||
                                    !_noteHasInlineHighlightInParagraph(
                                      n,
                                      text,
                                      activeFootnotes,
                                    ),
                              )
                              .toList(growable: false);
                          if (visibleInlineNotes.isEmpty) {
                            return const SizedBox.shrink();
                          }
                          return SelectionContainer.disabled(
                            child: Padding(
                              padding: const EdgeInsets.only(top: 4, left: 6, right: 6),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: visibleInlineNotes
                                    .map(
                                      (n) => _buildInlineParaNote(
                                        colors,
                                        n,
                                        chapterIndex: ch,
                                        paraIndex: paraIdx,
                                        paraText: text,
                                        paraNotes: paraNotes,
                                      ),
                                    )
                                    .toList(growable: false),
                              ),
                            ),
                          );
                        },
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

  bool _noteHasInlineHighlightInParagraph(
    HubNoteView note,
    String text,
    Map<String, String> activeFootnotes,
  ) {
    if (note.locked) return false;
    final q = note.quoteText?.trim();
    if (q == null || q.isEmpty) return false;
    if (text.contains(q)) return true;
    if (_findQuoteRangeIgnoringFootnotes(text, q, activeFootnotes) != null) return true;
    if (q.contains('\n')) {
      for (final line in q.split('\n')) {
        final trimmed = line.trim();
        if (trimmed.length < 2) continue;
        if (text.contains(trimmed)) return true;
        if (_findQuoteRangeIgnoringFootnotes(text, trimmed, activeFootnotes) != null) {
          return true;
        }
      }
    }
    return false;
  }

  Widget _buildInlineParaNote(
    PsyberColors colors,
    HubNoteView note, {
    required int chapterIndex,
    required int paraIndex,
    required String paraText,
    required List<HubNoteView> paraNotes,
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

    final imgFallback = parseBookImageToken(paraText);
    final rawQuote = (note.quoteText ?? '').trim();
    final quoteForStack = rawQuote.isNotEmpty
        ? rawQuote
        : (imgFallback != null
            ? (imgFallback.alt != null ? '[插图：${imgFallback.alt}]' : '[插图]')
            : paraText.trim());
    final isResident = note.actor == 'resident';
    final tint = isResident ? colors.statusSuccess : colors.accent;
    final bodyPreview = (note.body ?? '').replaceAll(RegExp(r'\s*\n+\s*'), ' ').trim();
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          borderRadius: BorderRadius.circular(999),
          onTap: () => unawaited(
            _showHighlightCardStack(
              chapterIndex: chapterIndex,
              paraIndex: paraIndex,
              quoteText: quoteForStack,
              initialNotes: <HubNoteView>[note],
            ),
          ),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            decoration: BoxDecoration(
              color: isResident
                  ? colors.celadonWash.withValues(alpha: 0.65)
                  : colors.letterSurface.withValues(alpha: 0.72),
              borderRadius: BorderRadius.circular(999),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                Container(
                  width: 6,
                  height: 6,
                  decoration: BoxDecoration(color: tint, shape: BoxShape.circle),
                ),
                const SizedBox(width: 7),
                Text(
                  '$who · ${note.noteType == 'excerpt' ? '摘录' : '批注'}',
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w600,
                    color: tint,
                  ),
                ),
                if (bodyPreview.isNotEmpty) ...[
                  const SizedBox(width: 7),
                  Expanded(
                    child: Text(
                      bodyPreview,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                  ),
                ] else
                  const Spacer(),
                const SizedBox(width: 4),
                Icon(
                  PhosphorIconsLight.caretRight,
                  size: 12,
                  color: colors.inkFaint,
                ),
              ],
            ),
          ),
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
                                onPressed: () => setState(() => _showSidePanel = !_showSidePanel),
                                icon: Icon(
                                  _showSidePanel
                                      ? PhosphorIconsLight.sidebarSimple
                                      : PhosphorIconsLight.chatCircleDots,
                                  size: 20,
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
            onTap: () => setState(() => _returnOrigin = null),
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
              onSelect: (next) => setState(() => _tocSearchMode = next),
            ),
          ),
          if (_tocSearchMode)
            Expanded(
              child: _buildBookSearchBody(
                colors,
                onTapHit: (hit) {
                  _bookSearchDebounce?.cancel();
                  setState(() => _activeBottomTab = null);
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
                    setState(() {
                      if (!_collapsedTocKeys.remove(tocKey)) {
                        _collapsedTocKeys.add(tocKey);
                      }
                    });
                  },
                  onSelectEntry: (entry) {
                    setState(() => _activeBottomTab = null);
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
                  Row(
                    children: [
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: () => unawaited(
                            _openNoteComposer(
                              chapterIndex: _chapterIndex,
                              paraIndex: _currentParaIndex,
                            ),
                          ),
                          icon: const Icon(PhosphorIconsLight.plus, size: 15),
                          label: const Text('记一笔', style: TextStyle(fontSize: 12.5)),
                          style: OutlinedButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                          ),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: OutlinedButton.icon(
                          key: const Key('reader_book_detail_button'),
                          onPressed: () {
                            setState(() => _activeBottomTab = null);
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
                ],
              ),
            ),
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
                        onChanged: (v) => setState(() => _progressDragFraction = v),
                        onChangeEnd: (v) {
                          final target = _chapterForProgressFraction(v);
                          setState(() => _progressDragFraction = null);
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
                                  setState(() {
                                    _progressDragFraction = null;
                                    _activeBottomTab = active ? null : item.tab;
                                  });
                                },
                                child: Column(
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: [
                                    Icon(
                                      item.icon,
                                      size: 20,
                                      color: active ? colors.accent : colors.inkQuiet,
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

  @override
  Widget build(BuildContext context) {
    final palette = _paletteFor(context);
    final colors = palette.colors;
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    final mediaPadding = MediaQuery.paddingOf(context);
    final topSafe = mediaPadding.top;
    final chromeVisible = isWide || _showChrome || _multiSelectMode;
    final showMobileChromeOverlays = !isWide && !_loading && _error == null;
    final mobileDockVisible = showMobileChromeOverlays && _showChrome && !_multiSelectMode;
    final mobilePanelOpen = mobileDockVisible && _activeBottomTab != null;
    final nextOverlayState = _detailPageOpen
        ? const ReaderOverlayState()
        : ReaderOverlayState(
            active: true,
            wideSidePanelOpen: isWide && _showSidePanel,
            multiSelectMode: _multiSelectMode,
            hasMobileFooter: showMobileChromeOverlays && !_multiSelectMode,
            bottomBarVisible: mobileDockVisible,
            bottomPanelOpen: mobilePanelOpen,
            returnOriginVisible: _returnOrigin != null && !_multiSelectMode,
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
                if (mobilePanelOpen)
                  Positioned.fill(
                    child: GestureDetector(
                      key: const Key('reader_mobile_panel_scrim'),
                      behavior: HitTestBehavior.opaque,
                      onTap: () => setState(() {
                        _activeBottomTab = null;
                        _progressDragFraction = null;
                      }),
                      child: ColoredBox(
                        color: Colors.black.withValues(alpha: colors.isDark ? 0.28 : 0.14),
                      ),
                    ),
                  ),
                _buildTopChrome(colors, isWide),
                if (_recentNoteHint != null && !_multiSelectMode)
                  Positioned(
                    top: topSafe + (isWide ? 106 : (chromeVisible ? 64 : 40)),
                    left: 16,
                    right: 16,
                    child: Center(
                      child: Material(
                        key: const Key('reader_recent_note_hint_pill'),
                        color: colors.slipPaper.withValues(alpha: 0.96),
                        elevation: 2,
                        borderRadius: BorderRadius.circular(999),
                        child: Container(
                          padding: const EdgeInsets.fromLTRB(12, 6, 6, 6),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(999),
                            border: Border.all(
                              color: colors.thresholdAmber.withValues(alpha: 0.45),
                            ),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                PhosphorIconsLight.notePencil,
                                size: 14,
                                color: colors.thresholdAmber,
                              ),
                              const SizedBox(width: 6),
                              Flexible(
                                child: Text(
                                  _recentNoteHint!.isReplyToUser
                                      ? '${_residentName()}在${_recentNoteHint!.anchorLabel ?? '你读过的章节'}接了你的纸条'
                                      : '${_residentName()}在你读过的${_recentNoteHint!.anchorLabel ?? '章节'}新贴了纸条',
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 12, color: colors.inkDeep),
                                ),
                              ),
                              if (_recentNoteHint!.chapterIndex != null &&
                                  _recentNoteHint!.chapterIndex! >= 1) ...[
                                const SizedBox(width: 8),
                                TextButton(
                                  key: const Key('reader_recent_note_hint_jump'),
                                  style: TextButton.styleFrom(
                                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                                    minimumSize: const Size(0, 26),
                                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                  ),
                                  onPressed: () {
                                    final hint = _recentNoteHint!;
                                    setState(() => _recentNoteHint = null);
                                    unawaited(
                                      _jumpToChapterWithOrigin(
                                        hint.chapterIndex!,
                                        targetPara: hint.paraIndex ?? 0,
                                        recordSameChapterOrigin: true,
                                      ),
                                    );
                                  },
                                  child: const Text('去看看', style: TextStyle(fontSize: 12)),
                                ),
                              ],
                              IconButton(
                                key: const Key('reader_recent_note_hint_dismiss'),
                                tooltip: '收起',
                                constraints: const BoxConstraints.tightFor(width: 24, height: 24),
                                padding: EdgeInsets.zero,
                                icon: Icon(PhosphorIconsLight.x, size: 13, color: colors.inkQuiet),
                                onPressed: () => setState(() => _recentNoteHint = null),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                if (_returnOrigin != null && !_multiSelectMode && !mobileDockVisible)
                  _buildStandaloneReturnOriginPill(colors, isWide),
                if (showMobileChromeOverlays && !_multiSelectMode)
                  _buildMobileBottomDock(colors, constraints.maxHeight),
                if (_multiSelectMode) _buildMultiSelectBar(colors),
              ],
            ),
          ),
        ),
      ),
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

