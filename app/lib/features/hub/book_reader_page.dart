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

part 'reader_toc_search.dart';
part 'reader_annotations.dart';
part 'reader_chapter_view.dart';
part 'reader_overlay_chrome.dart';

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
  List<HubRecentNoteHint> _unreadNoteHints = const <HubRecentNoteHint>[];
  final Set<String> _dismissedHintNoteIds = <String>{};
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


  // 沉浸式顶栏显隐（开始滑动自动收起，单击正文唤出）
  bool _showChrome = true;
  double? _chromeScrollAnchor;
  bool _programmaticScrolling = false;
  bool _hasUserScrolled = false;
  bool _unreadBannerExpanded = false;

  List<HubRecentNoteHint> get _unreadHints => _unreadNoteHints
      .where(
        (h) =>
            !_dismissedHintNoteIds.contains(h.noteId) &&
            h.chapterIndex != null &&
            h.chapterIndex! >= 1 &&
            (h.isReplyToUser ||
                h.inReadRange ||
                h.chapterIndex! < _chapterIndex ||
                (h.chapterIndex == _chapterIndex && (h.paraIndex ?? 0) <= _currentParaIndex)),
      )
      .toList(growable: false);

  Set<int> get _unreadHintChapters =>
      _unreadHints.map((h) => h.chapterIndex!).toSet();

  Map<int, HubRecentNoteHint> _unreadHintByChapter() {
    final byCh = <int, HubRecentNoteHint>{};
    for (final hint in _unreadHints) {
      final ch = hint.chapterIndex;
      if (ch != null) {
        byCh.putIfAbsent(ch, () => hint);
      }
    }
    return byCh;
  }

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
        _hasUserScrolled &&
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
      final userCoord = toc.userCoord;
      final alreadySyncedAtTarget =
          userCoord != null &&
          (userCoord.status == 'doing' || userCoord.status == 'done') &&
          userCoord.chapterIndex == targetCh &&
          userCoord.paraIndex == clampedPara;
      _programmaticScrolling = false;
      _hasUserScrolled = false;
      _unreadBannerExpanded = false;
      if (alreadySyncedAtTarget) {
        _lastSyncedChapter = targetCh;
        _lastSyncedPara = clampedPara;
      } else {
        _lastSyncedChapter = -1;
        _lastSyncedPara = -1;
      }
      setState(() {
        _toc = toc;
        _unreadNoteHints = toc.effectiveRecentNoteHints;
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

        _selectedText = '';
        _selectionClearedAt = null;
        _hasSelectionNotifier.value = false;
        _chromeScrollAnchor = 0.0;
        _loading = false;
      });
      _scheduleScrollToParagraph(targetCh, clampedPara, detail.paragraphs.length);
      if (!alreadySyncedAtTarget) {
        _scheduleProgressSync(immediate: true);
      }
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
          if (toc != null) {
            _toc = toc;
            _unreadNoteHints = toc.effectiveRecentNoteHints;
          }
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
    _programmaticScrolling = false;
    setState(() {
      _loading = true;
      _loadingNextChapter = false;
      _loadingPrevChapter = false;
      _error = null;
      _nextChapterError = null;
      _prevChapterError = null;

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
      _programmaticScrolling = false;
      _hasUserScrolled = false;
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
        double targetAlignment = 0.12;
        if (_isWideViewport && mounted) {
          final mq = MediaQuery.of(context);
          final vpHeight = mq.size.height;
          targetAlignment = vpHeight > 0
              ? ((mq.padding.top + 116.0) / vpHeight).clamp(0.16, 0.36)
              : 0.16;
        }
        _programmaticScrolling = true;
        unawaited(
          Scrollable.ensureVisible(
            ctx,
            alignment: targetAlignment,
            duration: Duration.zero,
          ).whenComplete(() {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (!mounted || seq != _loadSeq) return;
              _programmaticScrolling = false;
              if (_scrollController.hasClients) {
                _chromeScrollAnchor = _scrollController.position.pixels;
              }
            });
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
          _chromeScrollAnchor = _scrollController.position.pixels;
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted && seq == _loadSeq) {
              _programmaticScrolling = false;
            }
          });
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

    // 3. 仅在用户主动滚动后才根据视口位置更新当前段落，避免初始定位/重排引发进度漂移
    if (!_programmaticScrolling && _hasUserScrolled) {
      _updateVisiblePosition();
    }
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

  void _updateVisiblePosition() {
    final vpBox = _viewportKey.currentContext?.findRenderObject() as RenderBox?;
    if (vpBox == null || !vpBox.attached) return;
    final vpTop = vpBox.localToGlobal(Offset.zero).dy;
    final topThreshold =
        (mounted ? MediaQuery.paddingOf(context).top : 0.0) + (_isWideViewport ? 108.0 : 48.0);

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

  void _setState(VoidCallback fn) => setState(fn);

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
                                    segments: <ButtonSegment<int>>[
                                      ButtonSegment<int>(
                                        value: 0,
                                        label: Row(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            const Text('本章批注'),
                                            if (_unreadHints.isNotEmpty) ...[
                                              const SizedBox(width: 5),
                                              _buildUnreadDot(
                                                colors,
                                                key: const Key('reader_notes_tab_unread_dot'),
                                              ),
                                            ],
                                          ],
                                        ),
                                      ),
                                      const ButtonSegment<int>(value: 1, label: Text('边读边聊')),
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
