import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/rich_message_text.dart';
import '../../shared/theme.dart';
import 'space_models.dart';
import 'space_widgets.dart';

/// Spec 09 · 「书桌」共享桌面页（复用 <dataDir>/desk/ 共享文件树）。
class DeskPage extends StatefulWidget {
  const DeskPage({
    super.key,
    required this.controller,
    this.initialFilePath,
    this.imagePicker,
    this.embedded = false,
    this.compactEmbeddedHeader = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
  });

  final AppController controller;
  final String? initialFilePath;
  final ImageFilePicker? imagePicker;
  final bool embedded;
  final bool compactEmbeddedHeader;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;

  @override
  State<DeskPage> createState() => _DeskPageState();
}

class _DeskPageState extends State<DeskPage> {
  bool _loading = true;
  String? _error;
  DeskOverview _overview = const DeskOverview();
  final Set<String> _collapsedFolders = <String>{};
  final TextEditingController _filterCtrl = TextEditingController();
  String _treeFilter = '';
  bool _openedInitialPath = false;

  // Spec 10 Phase 3：宽屏 Master-Detail 右侧详情态
  DeskNoteDetail? _selectedNote;
  bool _creatingNewNote = false;
  String? _creatingFolder;
  bool _creatingPinned = false;
  String? _creatingTitle;
  String? _creatingContent;
  ({String relPath, bool isRasterImage, String? textPreview})? _selectedRawFile;
  bool _loadingDetail = false;
  int _detailSessionId = 0;
  int _detailLoadSeq = 0;

  bool _isSplitViewport(BuildContext context, [double? paneWidth]) {
    if (MediaQuery.sizeOf(context).width < PsyberTheme.desktopBreakpoint) {
      return false;
    }
    return paneWidth == null || paneWidth >= 640;
  }

  void _clearSelection() {
    _detailLoadSeq += 1;
    setState(() {
      _selectedNote = null;
      _creatingNewNote = false;
      _creatingFolder = null;
      _creatingPinned = false;
      _creatingTitle = null;
      _creatingContent = null;
      _selectedRawFile = null;
      _loadingDetail = false;
    });
  }

  List<String> _collectExistingFolders() {
    final folders = <String>{};
    void collectFromPath(String rawPath) {
      final parts = rawPath
          .split('/')
          .where((s) => s.trim().isNotEmpty)
          .toList(growable: false);
      for (var i = 1; i < parts.length; i++) {
        folders.add(parts.sublist(0, i).join('/'));
      }
    }

    for (final item in _overview.items) {
      collectFromPath(item.path);
    }
    for (final file in _overview.files) {
      collectFromPath(file.path);
    }
    final sorted = folders.toList()..sort();
    return sorted;
  }

  @override
  void initState() {
    super.initState();
    widget.controller.deskRevisionNotifier.addListener(_onDeskUpdated);
    unawaited(_load());
  }

  @override
  void dispose() {
    _filterCtrl.dispose();
    widget.controller.deskRevisionNotifier.removeListener(_onDeskUpdated);
    super.dispose();
  }

  void _onDeskUpdated() {
    if (!mounted) return;
    unawaited(_load(silent: true));
  }

  Future<void> _load({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final data = await widget.controller.loadDeskOverview();
      if (!mounted) return;
      DeskNoteSummary? updatedSelection;
      setState(() {
        _overview = data;
        _loading = false;
        _error = null;
        if (_selectedNote != null) {
          final matched = data.items
              .where((i) => i.path == _selectedNote!.path)
              .toList(growable: false);
          if (matched.isEmpty) {
            _selectedNote = null;
          } else {
            final m = matched.first;
            if (m.updatedAt != _selectedNote!.updatedAt ||
                m.capsuleState != _selectedNote!.capsuleState ||
                m.pinned != _selectedNote!.pinned) {
              updatedSelection = m;
            }
          }
        }
        if (_selectedRawFile != null &&
            data.files.every((f) => f.path != _selectedRawFile!.relPath)) {
          _selectedRawFile = null;
        }
      });
      if (updatedSelection != null) {
        final targetPath = updatedSelection!.path;
        final seqAtStart = _detailLoadSeq;
        unawaited(
          widget.controller
              .loadDeskFile(targetPath, markSeen: false)
              .then((refreshed) {
            if (!mounted ||
                refreshed == null ||
                seqAtStart != _detailLoadSeq ||
                _selectedNote?.path != targetPath) {
              return;
            }
            setState(() => _selectedNote = refreshed);
          }).catchError((_) {}),
        );
      }
      if (!_openedInitialPath &&
          widget.initialFilePath != null &&
          widget.initialFilePath!.trim().isNotEmpty) {
        _openedInitialPath = true;
        final target = widget.initialFilePath!.trim();
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) {
            if (target.toLowerCase().endsWith('.md')) {
              unawaited(_openNoteEditor(path: target));
            } else {
              unawaited(_openRawFilePreview(target));
            }
          }
        });
      }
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
        _error = '读取书桌失败，请稍后重试';
      });
    }
  }

  Future<void> _openNoteEditor({
    String? path,
    String? folder,
    bool initialPinned = false,
    String? initialTitle,
    String? initialContent,
  }) async {
    final useSplit = _isSplitViewport(context);
    final reqSeq = ++_detailLoadSeq;
    if (useSplit && path == null) {
      setState(() {
        _creatingNewNote = true;
        _creatingFolder = folder;
        _creatingPinned = initialPinned;
        _creatingTitle = initialTitle;
        _creatingContent = initialContent;
        _selectedNote = null;
        _selectedRawFile = null;
        _loadingDetail = false;
        _detailSessionId += 1;
      });
      return;
    }

    if (useSplit && path != null) {
      setState(() {
        _loadingDetail = true;
        _creatingNewNote = false;
        _creatingFolder = null;
        _creatingPinned = false;
        _creatingTitle = null;
        _creatingContent = null;
        _selectedRawFile = null;
      });
    }

    DeskNoteDetail? detail;
    if (path != null) {
      try {
        detail = await widget.controller.loadDeskFile(path);
      } catch (e) {
        if (!mounted || reqSeq != _detailLoadSeq) return;
        if (useSplit) setState(() => _loadingDetail = false);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('打开失败：$e')),
        );
        return;
      }
      if (!mounted || reqSeq != _detailLoadSeq || detail == null) {
        if (mounted && reqSeq == _detailLoadSeq && useSplit) {
          setState(() => _loadingDetail = false);
        }
        return;
      }
    }

    if (!mounted || reqSeq != _detailLoadSeq) return;
    if (useSplit) {
      setState(() {
        _selectedNote = detail;
        _creatingNewNote = detail == null;
        _creatingFolder = detail == null ? folder : null;
        _selectedRawFile = null;
        _loadingDetail = false;
        _detailSessionId += 1;
      });
      return;
    }

    final existingFolders = _collectExistingFolders();
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      elevation: 0,
      shape: const RoundedRectangleBorder(),
      builder: (ctx) => _DeskNoteSheet(
        controller: widget.controller,
        initialDetail: detail,
        initialFolder: folder,
        initialPinned: initialPinned,
        initialTitle: initialTitle,
        initialContent: initialContent,
        existingFolders: existingFolders,
        imagePicker: widget.imagePicker,
        onChanged: () => unawaited(_load(silent: true)),
      ),
    );
  }

  Future<void> _openRawFilePreview(String relPath, {bool? isImage}) async {
    final useSplit = _isSplitViewport(context);
    final reqSeq = ++_detailLoadSeq;
    final lower = relPath.toLowerCase();
    final rasterImage = (isImage ?? false) ||
        lower.endsWith('.png') ||
        lower.endsWith('.jpg') ||
        lower.endsWith('.jpeg') ||
        lower.endsWith('.webp') ||
        lower.endsWith('.gif') ||
        lower.endsWith('.bmp');
    if (useSplit) {
      setState(() {
        _loadingDetail = !rasterImage;
        _creatingNewNote = false;
        _selectedNote = null;
      });
    }
    String? textPreview;
    if (!rasterImage) {
      try {
        final detail = await widget.controller.loadDeskFile(relPath);
        if (!mounted || reqSeq != _detailLoadSeq) return;
        textPreview = detail?.raw ?? detail?.content ?? '';
      } catch (e) {
        if (!mounted || reqSeq != _detailLoadSeq) return;
        if (useSplit) setState(() => _loadingDetail = false);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('预览文件失败：$e')),
        );
        return;
      }
    }
    if (!mounted || reqSeq != _detailLoadSeq) return;
    if (useSplit) {
      setState(() {
        _selectedRawFile = (
          relPath: relPath,
          isRasterImage: rasterImage,
          textPreview: textPreview,
        );
        _selectedNote = null;
        _creatingNewNote = false;
        _loadingDetail = false;
        _detailSessionId += 1;
      });
      return;
    }
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      elevation: 0,
      shape: const RoundedRectangleBorder(),
      builder: (_) => _DeskRawFileSheet(
        controller: widget.controller,
        relPath: relPath,
        isRasterImage: rasterImage,
        textPreview: textPreview,
        onDeleted: () => unawaited(_load(silent: true)),
      ),
    );
  }

  Future<void> _toggleChecklistItemOnCard(DeskNoteSummary summary, int lineIndex) async {
    try {
      final detail = await widget.controller.loadDeskFile(summary.path);
      if (detail == null) return;
      final lines = detail.content.split('\n');
      var checkIdx = -1;
      for (var i = 0; i < lines.length; i++) {
        final match = RegExp(r'^(\s*[-*]\s+\[)([ xX])(\]\s+.*)$').firstMatch(lines[i]);
        if (match == null) continue;
        checkIdx += 1;
        if (checkIdx == lineIndex) {
          final nextMark = match.group(2) == ' ' ? 'x' : ' ';
          lines[i] = '${match.group(1)}$nextMark${match.group(3)}';
          break;
        }
      }
      await widget.controller.updateDeskFile(
        path: summary.path,
        content: lines.join('\n'),
      );
      if (mounted) unawaited(_load(silent: true));
    } catch (_) {
      // 忽略瞬时勾选报错
    }
  }

  List<Widget> _buildTreeWidgets(
    BuildContext context,
    _DeskTreeFolderNode folder, {
    required int depth,
    required String residentName,
    required bool isSplit,
  }) {
    final colors = context.colors;
    final widgets = <Widget>[];
    final hasFilter = _treeFilter.trim().isNotEmpty;

    final subfolders = folder.children.values.toList()
      ..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));

    for (final child in subfolders) {
      final isCollapsed = !hasFilter && _collapsedFolders.contains(child.path);
      widgets.add(
        Padding(
          padding: EdgeInsets.only(left: depth * 14.0, bottom: 4),
          child: Container(
            decoration: depth > 0
                ? BoxDecoration(
                    border: Border(
                      left: BorderSide(
                        color: colors.hairline.withValues(alpha: 0.75),
                        width: 1,
                      ),
                    ),
                  )
                : null,
            padding: EdgeInsets.only(left: depth > 0 ? 8.0 : 0),
            child: InkWell(
              key: Key('desk_folder_${child.path}'),
              borderRadius: BorderRadius.circular(10),
              onTap: () {
                setState(() {
                  if (_collapsedFolders.contains(child.path)) {
                    _collapsedFolders.remove(child.path);
                  } else {
                    _collapsedFolders.add(child.path);
                  }
                });
              },
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
                child: Row(
                  children: [
                    Icon(
                      isCollapsed
                          ? PhosphorIconsLight.caretRight
                          : PhosphorIconsLight.caretDown,
                      size: 13,
                      color: colors.inkQuiet,
                    ),
                    const SizedBox(width: 5),
                    Icon(
                      isCollapsed
                          ? PhosphorIconsLight.folder
                          : PhosphorIconsLight.folderOpen,
                      size: 16,
                      color: colors.thresholdAmber,
                    ),
                    const SizedBox(width: 7),
                    Expanded(
                      child: Text(
                        child.name,
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w500,
                          color: colors.inkDeep,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Text(
                      '${child.totalCount}',
                      style: TextStyle(
                        fontSize: 11.5,
                        fontFeatures: PsyberTheme.tabularFigures,
                        color: colors.inkFaint,
                      ),
                    ),
                    const SizedBox(width: 4),
                    IconButton(
                      key: Key('desk_folder_new_${child.path}'),
                      tooltip: '在此文件夹新建纸页',
                      visualDensity: VisualDensity.compact,
                      constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                      padding: EdgeInsets.zero,
                      onPressed: () =>
                          unawaited(_openNoteEditor(folder: child.path)),
                      icon: Icon(
                        PhosphorIconsLight.plus,
                        size: 15,
                        color: colors.inkQuiet,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
      if (!isCollapsed) {
        widgets.addAll(
          _buildTreeWidgets(
            context,
            child,
            depth: depth + 1,
            residentName: residentName,
            isSplit: isSplit,
          ),
        );
      }
    }

    for (final item in folder.notes) {
      widgets.add(
        Padding(
          padding: EdgeInsets.only(left: depth * 14.0),
          child: Container(
            decoration: depth > 0
                ? BoxDecoration(
                    border: Border(
                      left: BorderSide(
                        color: colors.hairline.withValues(alpha: 0.75),
                        width: 1,
                      ),
                    ),
                  )
                : null,
            padding: EdgeInsets.only(left: depth > 0 ? 8.0 : 0),
            child: _DeskNoteCard(
              key: Key('desk_tree_note_${item.path}'),
              controller: widget.controller,
              item: item,
              residentName: residentName,
              selected: isSplit &&
                  !_creatingNewNote &&
                  _selectedNote?.path == item.path,
              onTap: () => unawaited(_openNoteEditor(path: item.path)),
            ),
          ),
        ),
      );
    }

    final sortedFiles = folder.files.toList()
      ..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
    for (final f in sortedFiles) {
      widgets.add(
        Padding(
          padding: EdgeInsets.only(left: depth * 14.0),
          child: Container(
            decoration: depth > 0
                ? BoxDecoration(
                    border: Border(
                      left: BorderSide(
                        color: colors.hairline.withValues(alpha: 0.75),
                        width: 1,
                      ),
                    ),
                  )
                : null,
            padding: EdgeInsets.only(left: depth > 0 ? 8.0 : 0),
            child: Container(
              margin: const EdgeInsets.only(bottom: 8),
              decoration: BoxDecoration(
                color: isSplit && _selectedRawFile?.relPath == f.path
                    ? colors.userBubble
                    : colors.letterSurface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(
                  color: isSplit && _selectedRawFile?.relPath == f.path
                      ? colors.accentBorder
                      : colors.hairline.withValues(alpha: 0.8),
                ),
              ),
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                key: Key('desk_raw_file_${f.path}'),
                onTap: () => unawaited(
                  _openRawFilePreview(f.path, isImage: f.isImage),
                ),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  child: Row(
                    children: [
                      Icon(
                        f.isImage
                            ? PhosphorIconsLight.image
                            : PhosphorIconsLight.fileText,
                        size: 16,
                        color: colors.inkQuiet,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          f.name.isNotEmpty ? f.name : f.path,
                          style: TextStyle(fontSize: 13, color: colors.inkDeep),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (f.hasUnreadUpdate) ...[
                        Container(
                          key: Key('desk_unread_${f.path}'),
                          width: 7,
                          height: 7,
                          margin: const EdgeInsets.only(right: 8),
                          decoration: BoxDecoration(
                            color: colors.accent,
                            shape: BoxShape.circle,
                          ),
                        ),
                      ],
                      Text(
                        '${(f.size / 1024).clamp(0.1, 9999).toStringAsFixed(1)} KB',
                        style: TextStyle(
                          fontSize: 11,
                          fontFeatures: PsyberTheme.tabularFigures,
                          color: colors.inkFaint,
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

    return widgets;
  }

  Widget _buildListContent(
    BuildContext context, {
    required String residentName,
    required List<DeskNoteSummary> pinned,
    required List<DeskNoteSummary> regular,
    required bool isSplit,
  }) {
    final colors = context.colors;
    if (_loading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_error != null) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(_error!, style: TextStyle(color: colors.inkQuiet)),
            const SizedBox(height: 12),
            TextButton(onPressed: _load, child: const Text('重试')),
          ],
        ),
      );
    }

    final treeRoot = _buildDeskTree(regular, _overview.files, _treeFilter);
    final hasAnyTreeContent = regular.isNotEmpty || _overview.files.isNotEmpty;

    return RefreshIndicator(
      onRefresh: () => _load(silent: true),
      child: ListView(
        padding: EdgeInsets.fromLTRB(
          16,
          8,
          16,
          36 + widget.bottomClearance,
        ),
        children: [
          Row(
            children: [
              Expanded(
                child: _SectionHeader(
                  icon: PhosphorIconsLight.pushPin,
                  title: '桌边置顶便利贴',
                  trailing: pinned.isEmpty ? null : '${pinned.length} 张',
                ),
              ),
              TextButton.icon(
                key: const Key('desk_pin_new_sticky_btn'),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  minimumSize: const Size(0, 26),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: () => unawaited(_openNoteEditor(initialPinned: true)),
                icon: Icon(PhosphorIconsLight.plus, size: 13.5, color: colors.thresholdAmber),
                label: Text(
                  '粘一张',
                  style: TextStyle(fontSize: 12, color: colors.thresholdAmber),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          if (pinned.isEmpty)
            Padding(
              padding: const EdgeInsets.only(bottom: 16),
              child: Text(
                '还没有置顶便利贴，随时往桌顶啪叽粘一张提醒或吐槽…',
                style: TextStyle(fontSize: 12, color: colors.inkFaint),
              ),
            )
          else ...[
            for (final item in pinned)
              _DeskPinnedCard(
                controller: widget.controller,
                item: item,
                residentName: residentName,
                selected: isSplit &&
                    !_creatingNewNote &&
                    _selectedNote?.path == item.path,
                onTap: () => unawaited(_openNoteEditor(path: item.path)),
                onReplySticky: () => unawaited(
                  _openNoteEditor(
                    initialPinned: true,
                    initialTitle: '回：${item.title}',
                  ),
                ),
                onToggleCheck: (idx) =>
                    unawaited(_toggleChecklistItemOnCard(item, idx)),
              ),
            const SizedBox(height: 18),
          ],
          _SectionHeader(
            icon: PhosphorIconsLight.folderSimple,
            title: '共享文件树',
            trailing: treeRoot.totalCount == 0 ? null : '${treeRoot.totalCount} 项',
          ),
          if (hasAnyTreeContent || _treeFilter.isNotEmpty) ...[
            const SizedBox(height: 8),
            TextField(
              key: const Key('desk_tree_filter_field'),
              controller: _filterCtrl,
              onChanged: (v) => setState(() => _treeFilter = v),
              style: TextStyle(fontSize: 13, color: colors.inkDeep),
              decoration: InputDecoration(
                hintText: '筛选文件名、路径或标题…',
                hintStyle: TextStyle(fontSize: 12.5, color: colors.inkFaint),
                prefixIcon: Icon(
                  PhosphorIconsLight.magnifyingGlass,
                  size: 15,
                  color: colors.inkQuiet,
                ),
                prefixIconConstraints:
                    const BoxConstraints(minWidth: 34, minHeight: 34),
                suffixIcon: _treeFilter.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清除筛选',
                        onPressed: () {
                          _filterCtrl.clear();
                          setState(() => _treeFilter = '');
                        },
                        icon: Icon(
                          PhosphorIconsLight.x,
                          size: 14,
                          color: colors.inkQuiet,
                        ),
                      ),
                isDense: true,
                filled: true,
                fillColor: colors.letterSurface,
                contentPadding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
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
              ),
            ),
          ],
          const SizedBox(height: 8),
          if (!hasAnyTreeContent && pinned.isEmpty)
            _EmptyHintCard(
              icon: PhosphorIconsLight.desk,
              title: '书桌现在干干净净',
              subtitle: '可以随手写一张便签、贴一张今日清单，或从「抽屉」把想共享的笔记摆上桌。',
              actionLabel: '写第一张纸条',
              onAction: () => unawaited(_openNoteEditor()),
            )
          else if (treeRoot.totalCount == 0 && _treeFilter.trim().isNotEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 24),
              child: Center(
                child: Text(
                  '没有匹配「${_treeFilter.trim()}」的文件',
                  style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                ),
              ),
            )
          else
            ..._buildTreeWidgets(
              context,
              treeRoot,
              depth: 0,
              residentName: residentName,
              isSplit: isSplit,
            ),
        ],
      ),
    );
  }

  Widget _buildDetailPane(BuildContext context) {
    final colors = context.colors;
    if (_loadingDetail) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_creatingNewNote) {
      return _DeskNoteSheet(
        key: ValueKey('desk_inline_new_$_detailSessionId'),
        controller: widget.controller,
        initialDetail: null,
        initialFolder: _creatingFolder,
        initialPinned: _creatingPinned,
        initialTitle: _creatingTitle,
        initialContent: _creatingContent,
        existingFolders: _collectExistingFolders(),
        imagePicker: widget.imagePicker,
        inline: true,
        onClose: _clearSelection,
        onSavedDetail: (saved) {
          setState(() {
            _creatingNewNote = false;
            _creatingFolder = null;
            _creatingPinned = false;
            _creatingTitle = null;
            _creatingContent = null;
            _selectedNote = saved;
            _detailSessionId += 1;
          });
        },
        onChanged: () => unawaited(_load(silent: true)),
      );
    }
    if (_selectedNote != null) {
      return _DeskNoteSheet(
        key: ValueKey('desk_inline_${_selectedNote!.path}_$_detailSessionId'),
        controller: widget.controller,
        initialDetail: _selectedNote,
        imagePicker: widget.imagePicker,
        inline: true,
        onClose: _clearSelection,
        onSavedDetail: (saved) {
          setState(() => _selectedNote = saved);
        },
        onChanged: () => unawaited(_load(silent: true)),
      );
    }
    if (_selectedRawFile != null) {
      final raw = _selectedRawFile!;
      return _DeskRawFileSheet(
        key: ValueKey('desk_inline_raw_${raw.relPath}_$_detailSessionId'),
        controller: widget.controller,
        relPath: raw.relPath,
        isRasterImage: raw.isRasterImage,
        textPreview: raw.textPreview,
        inline: true,
        onClose: _clearSelection,
        onDeleted: () {
          _clearSelection();
          unawaited(_load(silent: true));
        },
      );
    }
    return Center(
      key: const Key('desk_detail_empty_state'),
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(PhosphorIconsLight.desk, size: 32, color: colors.inkFaint),
            const SizedBox(height: 12),
            Text(
              '从左侧挑一张纸页展开，或顺手写一张摆上桌',
              textAlign: TextAlign.center,
              style: PsyberTheme.editorialSerif.copyWith(
                fontSize: 15,
                color: colors.inkQuiet,
              ),
            ),
            const SizedBox(height: 14),
            OutlinedButton.icon(
              onPressed: () => unawaited(_openNoteEditor()),
              icon: const Icon(PhosphorIconsLight.notePencil, size: 15),
              label: const Text('写一张放到书桌'),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
    final leftHeaderPad =
        (!widget.compactEmbeddedHeader && widget.isWide && widget.desktopSidebarCollapsed)
            ? (isMacOs ? 120.0 : 56.0)
            : 16.0;
    final residentName = widget.controller.identityNotifier.value.residentSubject;
    final pinned = _overview.items.where((i) => i.pinned).toList(growable: false);
    final regular = _overview.items.where((i) => !i.pinned).toList(growable: false);

    final newNoteButton = Material(
      color: colors.celadonWash,
      borderRadius: BorderRadius.circular(18),
      child: InkWell(
        key: const Key('desk_new_note_btn'),
        borderRadius: BorderRadius.circular(18),
        onTap: () => unawaited(_openNoteEditor()),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(PhosphorIconsLight.notePencil, size: 15, color: colors.inkDeep),
              const SizedBox(width: 5),
              Text(
                '写一张',
                style: TextStyle(
                  fontSize: 12.5,
                  color: colors.inkDeep,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ],
          ),
        ),
      ),
    );

    final responsiveBody = LayoutBuilder(
      builder: (context, constraints) {
        final isSplit = _isSplitViewport(context, constraints.maxWidth);
        if (isSplit) {
          final leftWidth = constraints.maxWidth >= 960 ? 356.0 : 304.0;
          return Row(
            children: [
              SizedBox(
                width: leftWidth,
                child: Column(
                  children: [
                    if (widget.embedded)
                      Padding(
                        padding: EdgeInsets.fromLTRB(
                          leftHeaderPad,
                          widget.compactEmbeddedHeader ? 10 : 16,
                          14,
                          8,
                        ),
                        child: Row(
                          children: [
                            Expanded(
                              child: widget.compactEmbeddedHeader
                                  ? Text(
                                      '你与$residentName共用的桌面',
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: colors.inkQuiet,
                                      ),
                                    )
                                  : Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          '书桌',
                                          style: PsyberTheme.editorialSerif.copyWith(
                                            fontSize: 20,
                                            fontWeight: FontWeight.w600,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                        const SizedBox(height: 2),
                                        Text(
                                          '你与$residentName共用的桌面',
                                          style: TextStyle(
                                            fontSize: 11.5,
                                            color: colors.inkQuiet,
                                          ),
                                        ),
                                      ],
                                    ),
                            ),
                            newNoteButton,
                          ],
                        ),
                      ),
                    Expanded(
                      child: _buildListContent(
                        context,
                        residentName: residentName,
                        pinned: pinned,
                        regular: regular,
                        isSplit: true,
                      ),
                    ),
                  ],
                ),
              ),
              VerticalDivider(width: 1, thickness: 1, color: colors.hairline),
              Expanded(
                child: KeyedSubtree(
                  key: const Key('desk_master_detail_pane'),
                  child: _buildDetailPane(context),
                ),
              ),
            ],
          );
        }

        final narrowList = Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 820),
            child: _buildListContent(
              context,
              residentName: residentName,
              pinned: pinned,
              regular: regular,
              isSplit: false,
            ),
          ),
        );

        if (!widget.embedded) return narrowList;

        return Column(
          children: [
            Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 820),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          '你与$residentName共用的桌面',
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        ),
                      ),
                      newNoteButton,
                    ],
                  ),
                ),
              ),
            ),
            Expanded(child: narrowList),
          ],
        );
      },
    );

    if (widget.embedded) {
      return ColoredBox(
        color: colors.mineralCanvas,
        child: responsiveBody,
      );
    }

    return Scaffold(
      backgroundColor: colors.mineralCanvas,
      appBar: AppBar(
        backgroundColor: colors.mineralCanvas,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '书桌',
              style: PsyberTheme.editorialSerif.copyWith(
                fontSize: 18,
                fontWeight: FontWeight.w600,
                color: colors.inkDeep,
              ),
            ),
            Text(
              '你与$residentName共用的桌面 · 放上来即永久共享',
              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
            ),
          ],
        ),
        actions: [
          Padding(
            padding: const EdgeInsets.only(right: 12),
            child: newNoteButton,
          ),
        ],
      ),
      body: responsiveBody,
    );
  }
}

class _DeskPinnedCard extends StatefulWidget {
  const _DeskPinnedCard({
    required this.controller,
    required this.item,
    required this.residentName,
    this.selected = false,
    required this.onTap,
    required this.onReplySticky,
    required this.onToggleCheck,
  });

  final AppController controller;
  final DeskNoteSummary item;
  final String residentName;
  final bool selected;
  final VoidCallback onTap;
  final VoidCallback onReplySticky;
  final ValueChanged<int> onToggleCheck;

  @override
  State<_DeskPinnedCard> createState() => _DeskPinnedCardState();
}

class _DeskPinnedCardState extends State<_DeskPinnedCard> {
  List<({bool done, String text})> _checks = const [];

  @override
  void initState() {
    super.initState();
    if (widget.item.isChecklist && !widget.item.isCapsuleConcealed) {
      unawaited(_loadChecks());
    }
  }

  @override
  void didUpdateWidget(covariant _DeskPinnedCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.item.isChecklist &&
        !widget.item.isCapsuleConcealed &&
        (oldWidget.item.updatedAt != widget.item.updatedAt ||
            oldWidget.item.path != widget.item.path)) {
      unawaited(_loadChecks());
    }
  }

  Future<void> _loadChecks() async {
    try {
      final detail = await widget.controller.loadDeskFile(
        widget.item.path,
        markSeen: false,
      );
      if (!mounted || detail == null) return;
      final parsed = <({bool done, String text})>[];
      for (final line in detail.content.split('\n')) {
        final m = RegExp(r'^\s*[-*]\s+\[([ xX])\]\s+(.+)$').firstMatch(line);
        if (m != null) {
          parsed.add((done: m.group(1) != ' ', text: m.group(2)!.trim()));
        }
      }
      setState(() => _checks = parsed);
    } catch (_) {
      // ignore
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(
        color: widget.selected ? colors.userBubble : colors.slipPaper,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: widget.selected
              ? colors.accentBorder
              : colors.hairlineWarm.withValues(alpha: 0.85),
        ),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: widget.onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(PhosphorIconsLight.pushPin, size: 14, color: colors.thresholdAmber),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      widget.item.title,
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                  ),
                  if (widget.item.hasUnreadUpdate)
                    Container(
                      key: Key('desk_unread_${widget.item.path}'),
                      width: 7,
                      height: 7,
                      margin: const EdgeInsets.only(right: 8),
                      decoration: BoxDecoration(
                        color: colors.accent,
                        shape: BoxShape.circle,
                      ),
                    ),
                  if (widget.item.capsuleState != 'none')
                    SpaceCapsuleBadge(
                      capsuleState: widget.item.capsuleState,
                      unlockAt: widget.item.unlockAt,
                    )
                  else if (widget.item.checklistSummary != null)
                    Text(
                      '${widget.item.checklistSummary!.done}/${widget.item.checklistSummary!.total}',
                      style: TextStyle(
                        fontSize: 11.5,
                        fontFeatures: PsyberTheme.tabularFigures,
                        color: colors.thresholdAmber,
                      ),
                    ),
                ],
              ),
              const SizedBox(height: 8),
              if (widget.item.isCapsuleConcealed)
                Text(
                  widget.item.isCapsuleReady
                      ? '约定的拆封时间到了，点开火漆读信…'
                      : '火漆封存中，约定于 ${formatCapsuleDateLabel(widget.item.unlockAt)} 拆封',
                  style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkQuiet),
                )
              else if (widget.item.isChecklist && _checks.isNotEmpty)
                for (var i = 0; i < _checks.length && i < 6; i++)
                  InkWell(
                    onTap: () => widget.onToggleCheck(i),
                    borderRadius: BorderRadius.circular(6),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 3),
                      child: Row(
                        children: [
                          Icon(
                            _checks[i].done
                                ? PhosphorIconsLight.checkSquare
                                : PhosphorIconsLight.square,
                            size: 16,
                            color: _checks[i].done ? colors.inkFaint : colors.thresholdAmber,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              _checks[i].text,
                              style: TextStyle(
                                fontSize: 13.5,
                                color: _checks[i].done ? colors.inkFaint : colors.inkDeep,
                                decoration:
                                    _checks[i].done ? TextDecoration.lineThrough : null,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  )
              else if (widget.item.excerpt.isNotEmpty)
                Text(
                  widget.item.excerpt,
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 13, height: 1.55, color: colors.inkQuiet),
                ),
              const SizedBox(height: 8),
              Row(
                children: [
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    decoration: BoxDecoration(
                      color: widget.item.coauthored
                          ? colors.statusSuccessSoft
                          : (widget.item.isByUser
                              ? colors.accentSoft
                              : colors.thresholdAmberSoft),
                      borderRadius: BorderRadius.circular(7),
                    ),
                    child: Text(
                      widget.item.coauthored
                          ? '一起写的'
                          : (widget.item.isByUser
                              ? '我粘的'
                              : '${widget.residentName}粘的'),
                      style: TextStyle(
                        fontSize: 10.5,
                        color: widget.item.coauthored
                            ? colors.statusSuccess
                            : (widget.item.isByUser
                                ? colors.accent
                                : colors.thresholdAmber),
                      ),
                    ),
                  ),
                  const Spacer(),
                  if (!widget.item.isCapsuleConcealed)
                    InkWell(
                      key: Key('desk_pinned_reply_${widget.item.path}'),
                      borderRadius: BorderRadius.circular(6),
                      onTap: widget.onReplySticky,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              PhosphorIconsLight.pushPinSimple,
                              size: 12,
                              color: colors.inkQuiet,
                            ),
                            const SizedBox(width: 3),
                            Text(
                              '回粘一张',
                              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                            ),
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _DeskNoteCard extends StatelessWidget {
  const _DeskNoteCard({
    super.key,
    required this.controller,
    required this.item,
    required this.residentName,
    this.selected = false,
    required this.onTap,
  });

  final AppController controller;
  final DeskNoteSummary item;
  final String residentName;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(
        color: selected
            ? colors.userBubble
            : (item.isCapsuleConcealed ? colors.slipPaper : colors.letterSurface),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: selected
              ? colors.accentBorder
              : (item.isCapsuleReady
                  ? colors.thresholdAmber.withValues(alpha: 0.55)
                  : colors.hairline.withValues(alpha: 0.8)),
        ),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(
                    item.isCapsuleConcealed
                        ? PhosphorIconsLight.seal
                        : item.isChecklist
                            ? PhosphorIconsLight.checkSquareOffset
                            : PhosphorIconsLight.fileText,
                    size: 15,
                    color: item.isCapsuleReady ? colors.thresholdAmber : colors.accent,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      item.title,
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (item.hasUnreadUpdate)
                    Container(
                      key: Key('desk_unread_${item.path}'),
                      width: 7,
                      height: 7,
                      margin: const EdgeInsets.only(left: 6),
                      decoration: BoxDecoration(
                        color: colors.accent,
                        shape: BoxShape.circle,
                      ),
                    ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                    decoration: BoxDecoration(
                      color: item.coauthored
                          ? colors.statusSuccessSoft
                          : (item.isByUser ? colors.accentSoft : colors.thresholdAmberSoft),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      item.coauthored
                          ? '共创'
                          : (item.isByUser ? '你放上的' : '$residentName留下的'),
                      style: TextStyle(
                        fontSize: 10.5,
                        color: item.coauthored
                            ? colors.statusSuccess
                            : (item.isByUser ? colors.accent : colors.thresholdAmber),
                      ),
                    ),
                  ),
                ],
              ),
              if (item.capsuleState != 'none') ...[
                const SizedBox(height: 6),
                SpaceCapsuleBadge(
                  capsuleState: item.capsuleState,
                  unlockAt: item.unlockAt,
                ),
              ],
              if (item.isCapsuleConcealed) ...[
                const SizedBox(height: 6),
                Text(
                  item.isCapsuleReady
                      ? '约定的拆封时间到了，轻点打开火漆信封…'
                      : '时间胶囊火漆封存中，正文暂不剧透',
                  style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkQuiet),
                ),
              ] else ...[
                if (item.excerpt.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    item.excerpt,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 13, height: 1.55, color: colors.inkQuiet),
                  ),
                ],
                if (item.images.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  SpaceImageStrip(
                    profile: controller.profileNotifier.value,
                    imageRefs: item.images,
                    thumbSize: 56,
                  ),
                ],
              ],
              const SizedBox(height: 8),
              Row(
                children: [
                  if (!item.isCapsuleConcealed && item.checklistSummary != null)
                    Text(
                      '已完成 ${item.checklistSummary!.done}/${item.checklistSummary!.total}',
                      style: TextStyle(fontSize: 11, color: colors.accent),
                    ),
                  const Spacer(),
                  Text(
                    _formatShortDate(item.updatedAt),
                    style: TextStyle(fontSize: 11, color: colors.inkFaint),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _DeskTreeFolderNode {
  _DeskTreeFolderNode({
    required this.name,
    required this.path,
  });

  final String name;
  final String path;
  final Map<String, _DeskTreeFolderNode> children = <String, _DeskTreeFolderNode>{};
  final List<DeskNoteSummary> notes = <DeskNoteSummary>[];
  final List<DeskFileSummary> files = <DeskFileSummary>[];

  int get totalCount {
    var count = notes.length + files.length;
    for (final child in children.values) {
      count += child.totalCount;
    }
    return count;
  }
}

_DeskTreeFolderNode _buildDeskTree(
  List<DeskNoteSummary> regular,
  List<DeskFileSummary> files,
  String filter,
) {
  final root = _DeskTreeFolderNode(name: '', path: '');
  final q = filter.trim().toLowerCase();

  _DeskTreeFolderNode ensureFolder(List<String> folderParts) {
    var current = root;
    for (var i = 0; i < folderParts.length; i++) {
      final seg = folderParts[i];
      final folderPath = folderParts.sublist(0, i + 1).join('/');
      current = current.children.putIfAbsent(
        seg,
        () => _DeskTreeFolderNode(name: seg, path: folderPath),
      );
    }
    return current;
  }

  for (final item in regular) {
    if (q.isNotEmpty) {
      final matched = item.path.toLowerCase().contains(q) ||
          item.title.toLowerCase().contains(q) ||
          item.excerpt.toLowerCase().contains(q);
      if (!matched) continue;
    }
    final parts = item.path
        .split('/')
        .where((s) => s.trim().isNotEmpty)
        .toList(growable: false);
    final folderParts = parts.length > 1 ? parts.sublist(0, parts.length - 1) : const <String>[];
    ensureFolder(folderParts).notes.add(item);
  }

  for (final file in files) {
    if (q.isNotEmpty) {
      final matched = file.path.toLowerCase().contains(q) ||
          file.name.toLowerCase().contains(q);
      if (!matched) continue;
    }
    final parts = file.path
        .split('/')
        .where((s) => s.trim().isNotEmpty)
        .toList(growable: false);
    final folderParts = parts.length > 1 ? parts.sublist(0, parts.length - 1) : const <String>[];
    ensureFolder(folderParts).files.add(file);
  }

  return root;
}

class _DeskNoteSheet extends StatefulWidget {
  const _DeskNoteSheet({
    super.key,
    required this.controller,
    required this.initialDetail,
    this.initialFolder,
    this.initialPinned = false,
    this.initialTitle,
    this.initialContent,
    this.existingFolders = const <String>[],
    this.imagePicker,
    required this.onChanged,
    this.inline = false,
    this.onClose,
    this.onSavedDetail,
  });

  final AppController controller;
  final DeskNoteDetail? initialDetail;
  final String? initialFolder;
  final bool initialPinned;
  final String? initialTitle;
  final String? initialContent;
  final List<String> existingFolders;
  final ImageFilePicker? imagePicker;
  final VoidCallback onChanged;
  final bool inline;
  final VoidCallback? onClose;
  final ValueChanged<DeskNoteDetail>? onSavedDetail;

  @override
  State<_DeskNoteSheet> createState() => _DeskNoteSheetState();
}

class _DeskNoteSheetState extends State<_DeskNoteSheet> {
  DeskNoteDetail? _detail;
  late final TextEditingController _folderCtrl;
  late final TextEditingController _titleCtrl;
  late final TextEditingController _contentCtrl;
  late String _kind;
  late bool _pinned;
  late List<String> _images;
  String? _unlockAt;
  bool _editing = false;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _detail = widget.initialDetail;
    final d = _detail;
    _folderCtrl = TextEditingController(text: widget.initialFolder ?? '');
    _titleCtrl = TextEditingController(text: d?.title ?? widget.initialTitle ?? '');
    _contentCtrl = TextEditingController(text: d?.content ?? widget.initialContent ?? '');
    _kind = d?.kind ?? 'note';
    _pinned = d?.pinned ?? widget.initialPinned;
    _images = List<String>.of(d?.images ?? const <String>[]);
    _unlockAt = d?.unlockAt;
    _editing = d == null;
    _syncWritingPresence();
  }

  void _syncWritingPresence() {
    if (_editing) {
      unawaited(
        widget.controller.perceptionReporter.setInAppActivity('writing', detail: '书桌'),
      );
    } else {
      unawaited(widget.controller.perceptionReporter.clearInAppActivity('writing'));
    }
  }

  @override
  void didUpdateWidget(covariant _DeskNoteSheet oldWidget) {
    super.didUpdateWidget(oldWidget);
    final next = widget.initialDetail;
    if (next != null &&
        next != oldWidget.initialDetail &&
        !_editing &&
        !_saving) {
      _detail = next;
      _titleCtrl.text = next.title;
      _contentCtrl.text = next.content;
      _kind = next.kind;
      _pinned = next.pinned;
      _images = List<String>.of(next.images);
      _unlockAt = next.unlockAt;
    }
  }

  @override
  void dispose() {
    unawaited(widget.controller.perceptionReporter.clearInAppActivity('writing'));
    _folderCtrl.dispose();
    _titleCtrl.dispose();
    _contentCtrl.dispose();
    super.dispose();
  }

  void _closeView() {
    if (widget.inline) {
      if (_editing && _detail != null) {
        setState(() {
          _editing = false;
          _titleCtrl.text = _detail!.title;
          _contentCtrl.text = _detail!.content;
          _kind = _detail!.kind;
          _pinned = _detail!.pinned;
          _images = List<String>.of(_detail!.images);
          _unlockAt = _detail!.unlockAt;
        });
        _syncWritingPresence();
      } else {
        widget.onClose?.call();
      }
      return;
    }
    Navigator.of(context).pop();
  }

  Future<void> _save() async {
    if (_saving) return;
    final title = _titleCtrl.text.trim();
    final content = _contentCtrl.text;
    if (title.isEmpty && content.trim().isEmpty) return;
    setState(() => _saving = true);
    try {
      final d = _detail;
      DeskNoteDetail? saved;
      if (d == null) {
        final folderText = _folderCtrl.text.trim();
        saved = await widget.controller.createDeskNote(
          title: title.isEmpty ? null : title,
          kind: _kind,
          content: content,
          pinned: _pinned,
          images: _images,
          unlockAt: _unlockAt,
          folder: folderText.isEmpty ? null : folderText,
        );
      } else {
        final hadUnlock = d.unlockAt != null && d.unlockAt!.isNotEmpty;
        final hasUnlock = _unlockAt != null && _unlockAt!.trim().isNotEmpty;
        saved = await widget.controller.updateDeskFile(
          path: d.path,
          title: title.isEmpty ? null : title,
          kind: _kind,
          content: content,
          pinned: _pinned,
          images: _images,
          unlockAt: hasUnlock ? _unlockAt : null,
          clearUnlockAt: hadUnlock && !hasUnlock,
        );
      }
      widget.onChanged();
      if (!mounted) return;
      if (widget.inline) {
        setState(() {
          if (saved != null) {
            _detail = saved;
            _titleCtrl.text = saved.title;
            _contentCtrl.text = saved.content;
            _kind = saved.kind;
            _pinned = saved.pinned;
            _images = List<String>.of(saved.images);
            _unlockAt = saved.unlockAt;
          }
          _editing = false;
          _saving = false;
        });
        _syncWritingPresence();
        if (saved != null) widget.onSavedDetail?.call(saved);
      } else {
        Navigator.of(context).pop();
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('保存失败：$e')),
      );
    }
  }

  Future<bool> _unseal() async {
    final d = _detail;
    if (d == null || _saving) return false;
    setState(() => _saving = true);
    try {
      final unsealed = await widget.controller.unsealDeskNote(d.path);
      if (!mounted) return false;
      if (unsealed != null && !unsealed.isCapsuleConcealed) {
        setState(() {
          _detail = unsealed;
          _titleCtrl.text = unsealed.title;
          _contentCtrl.text = unsealed.content;
          _images = List<String>.of(unsealed.images);
          _unlockAt = unsealed.unlockAt;
          _saving = false;
        });
        widget.onSavedDetail?.call(unsealed);
        widget.onChanged();
        return true;
      }
      setState(() => _saving = false);
      return false;
    } catch (e) {
      if (!mounted) return false;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('拆封失败：$e')),
      );
      return false;
    }
  }

  Future<void> _moveToDrawer() async {
    final d = _detail;
    if (d == null || _saving || !d.canUserMoveToDrawer) return;
    setState(() => _saving = true);
    try {
      await widget.controller.moveDeskToUserDrawer(d.path);
      widget.onChanged();
      if (mounted) {
        if (widget.inline) {
          widget.onClose?.call();
        } else {
          Navigator.of(context).pop();
        }
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('已收进「我的抽屉」')),
        );
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('操作失败：$e')));
    }
  }

  Future<void> _copyToCollections() async {
    final d = _detail;
    if (d == null || _saving) return;
    setState(() => _saving = true);
    try {
      await widget.controller.createMyCollection(
        kind: 'quote',
        title: d.title,
        excerpt: d.content.trim().isEmpty ? d.excerpt : d.content.trim(),
        sourceAuthor: d.author,
        sourceCreatedAt: d.createdAt,
      );
      if (mounted) {
        setState(() => _saving = false);
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('已复制收进「我的抽屉 · 私藏匣」（书桌原件保留）')),
        );
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('收藏失败：$e')));
    }
  }

  Future<void> _delete() async {
    final d = _detail;
    if (d == null || _saving) return;
    setState(() => _saving = true);
    try {
      await widget.controller.deleteDeskFile(d.path);
      widget.onChanged();
      if (mounted) {
        if (widget.inline) {
          widget.onClose?.call();
        } else {
          Navigator.of(context).pop();
        }
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('删除失败：$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final bottomInset = widget.inline ? 0.0 : MediaQuery.of(context).viewInsets.bottom;
    final d = _detail;
    final isNew = d == null;
    final concealed = d != null && d.isCapsuleConcealed;

    final inner = SingleChildScrollView(
      padding: widget.inline
          ? const EdgeInsets.fromLTRB(28, 14, 56, 32)
          : EdgeInsets.zero,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  isNew ? '写一张放到书桌' : (_editing ? '编辑书桌纸页' : d.title),
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: widget.inline ? 18 : 16,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (!isNew && !_editing && !concealed)
                IconButton(
                  tooltip: '编辑',
                  onPressed: () {
                    setState(() => _editing = true);
                    _syncWritingPresence();
                  },
                  icon: Icon(PhosphorIconsLight.pencilSimple, size: 18, color: colors.inkQuiet),
                ),
              IconButton(
                tooltip: widget.inline && _editing && !isNew ? '取消编辑' : '关闭',
                onPressed: _closeView,
                icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
              ),
            ],
          ),
            const SizedBox(height: 10),
            if (_editing) ...[
              Wrap(
                spacing: 8,
                runSpacing: 6,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  ChoiceChip(
                    label: const Text('随手记'),
                    selected: _kind == 'note',
                    onSelected: (_) => setState(() => _kind = 'note'),
                  ),
                  ChoiceChip(
                    label: const Text('便利贴清单'),
                    selected: _kind == 'checklist',
                    onSelected: (_) {
                      setState(() {
                        _kind = 'checklist';
                        if (_contentCtrl.text.trim().isEmpty) {
                          _contentCtrl.text = '- [ ] ';
                        }
                      });
                    },
                  ),
                  FilterChip(
                    label: const Text('置顶到桌边'),
                    selected: _pinned,
                    onSelected: (v) => setState(() => _pinned = v),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              SpaceCapsuleDatePickerRow(
                unlockAt: _unlockAt,
                onChanged: (v) => setState(() => _unlockAt = v),
              ),
              if (isNew) ...[
                const SizedBox(height: 10),
                if (widget.existingFolders.isNotEmpty) ...[
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: [
                      ChoiceChip(
                        label: const Text('根目录'),
                        selected: _folderCtrl.text.trim().isEmpty,
                        onSelected: (_) => setState(() => _folderCtrl.clear()),
                      ),
                      for (final folder in widget.existingFolders)
                        ChoiceChip(
                          label: Text(folder),
                          selected: _folderCtrl.text.trim() == folder,
                          onSelected: (_) => setState(() => _folderCtrl.text = folder),
                        ),
                    ],
                  ),
                  const SizedBox(height: 8),
                ],
                TextField(
                  key: const Key('desk_note_folder_input'),
                  controller: _folderCtrl,
                  onChanged: (_) => setState(() {}),
                  decoration: const InputDecoration(
                    hintText: '所属文件夹（留空放在根目录，如 trips/kyoto）',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
              ],
              const SizedBox(height: 10),
              TextField(
                key: const Key('desk_note_title_input'),
                controller: _titleCtrl,
                decoration: const InputDecoration(
                  hintText: '标题（可留空自动生成）',
                  isDense: true,
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                key: const Key('desk_note_content_input'),
                controller: _contentCtrl,
                minLines: 6,
                maxLines: 14,
                decoration: InputDecoration(
                  hintText: _kind == 'checklist'
                      ? '用 - [ ] 写清单项，每行一条'
                      : '随手写点什么放到书桌上，对方下次聊天时会自然看到…',
                  border: const OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 10),
              SpaceImagePickerBar(
                controller: widget.controller,
                images: _images,
                imagePicker: widget.imagePicker,
                onChanged: (next) => setState(() => _images = next),
                onInsertRef: (ref) => insertInlineMediaRef(_contentCtrl, ref),
                onRemovedRef: (ref) =>
                    hintIfInlineMediaRetained(context, _contentCtrl.text, ref),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  if (!isNew)
                    TextButton.icon(
                      onPressed: _saving ? null : _delete,
                      icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                      label: Text('删除', style: TextStyle(color: colors.dangerInk)),
                    ),
                  const Spacer(),
                  FilledButton(
                    key: const Key('desk_save_note_btn'),
                    onPressed: _saving ? null : _save,
                    child: Text(_saving ? '保存中…' : (_unlockAt != null ? '火漆封存放到书桌' : '放到书桌')),
                  ),
                ],
              ),
            ] else
              AnimatedSwitcher(
                duration: const Duration(milliseconds: 300),
                child: concealed
                    ? Column(
                        key: const ValueKey('desk_capsule_sealed'),
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          SpaceWaxSealEnvelope(
                            title: d.title,
                            capsuleState: d.capsuleState,
                            isDesk: true,
                            unlockAt: d.unlockAt,
                            busy: _saving,
                            onUnseal: _unseal,
                          ),
                          const SizedBox(height: 12),
                          Row(
                            children: [
                              if (d.canUserMoveToDrawer)
                                OutlinedButton.icon(
                                  key: const Key('desk_move_to_drawer_btn'),
                                  onPressed: _saving ? null : _moveToDrawer,
                                  icon: const Icon(PhosphorIconsLight.archiveTray, size: 15),
                                  label: const Text('收进我的抽屉'),
                                ),
                              const Spacer(),
                              TextButton.icon(
                                onPressed: _saving ? null : _delete,
                                icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                                label: Text('移到废纸篓', style: TextStyle(color: colors.dangerInk)),
                              ),
                            ],
                          ),
                        ],
                      )
                    : Column(
                        key: const ValueKey('desk_note_open'),
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          if (d!.isCapsuleUnsealed)
                            SpaceCapsuleUnsealedBanner(
                              unlockAt: d.unlockAt,
                              unsealedAt: d.unsealedAt,
                            ),
                          Container(
                            padding: const EdgeInsets.all(14),
                            decoration: BoxDecoration(
                              color: colors.slipPaper,
                              borderRadius: BorderRadius.circular(14),
                              border: Border.all(color: colors.hairlineWarm),
                            ),
                            child: RichMessageText(
                              text: d.content,
                              mediaProfile: widget.controller.profileNotifier.value,
                              baseStyle: PsyberTheme.editorialSerif.copyWith(
                                fontSize: 15,
                                height: 1.7,
                                color: colors.inkDeep,
                              ),
                            ),
                          ),
                          if (d.images.isNotEmpty) ...[
                            Builder(
                              builder: (_) {
                                final inlineHashes = extractInlineMediaHashes(d.content);
                                final extraImages = d.images.where((ref) {
                                  final h = ref.startsWith('media:')
                                      ? ref.substring(6).toLowerCase()
                                      : '';
                                  return h.isEmpty || !inlineHashes.contains(h);
                                }).toList(growable: false);
                                if (extraImages.isEmpty) return const SizedBox.shrink();
                                return Padding(
                                  padding: const EdgeInsets.only(top: 12),
                                  child: SpaceImageStrip(
                                    profile: widget.controller.profileNotifier.value,
                                    imageRefs: extraImages,
                                    thumbSize: 96,
                                  ),
                                );
                              },
                            ),
                          ],
                          const SizedBox(height: 12),
                          if (!d.canUserMoveToDrawer)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 10),
                              child: Text(
                                d.coauthored
                                    ? '这是你们共同编辑过的共创笔记，双方均不可单方面收回抽屉；可复制收藏到私藏匣留底。'
                                    : '这是对方放上书桌的笔记，不能收走移入你的抽屉；可复制收藏到私藏匣留底。',
                                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                              ),
                            ),
                          Row(
                            children: [
                              if (d.canUserMoveToDrawer)
                                OutlinedButton.icon(
                                  key: const Key('desk_move_to_drawer_btn'),
                                  onPressed: _saving ? null : _moveToDrawer,
                                  icon: const Icon(PhosphorIconsLight.archiveTray, size: 15),
                                  label: const Text('收进我的抽屉'),
                                )
                              else
                                OutlinedButton.icon(
                                  key: const Key('desk_copy_to_collections_btn'),
                                  onPressed: _saving ? null : _copyToCollections,
                                  icon: const Icon(PhosphorIconsLight.bookmarkSimple, size: 15),
                                  label: const Text('收进私藏匣'),
                                ),
                              const Spacer(),
                              TextButton.icon(
                                onPressed: _saving ? null : _delete,
                                icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                                label: Text('移到废纸篓', style: TextStyle(color: colors.dangerInk)),
                              ),
                            ],
                          ),
                        ],
                      ),
              ),
          ],
        ),
      );

    if (widget.inline) {
      return Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 680),
          child: inner,
        ),
      );
    }

    return Container(
      margin: const EdgeInsets.only(top: 56),
      padding: EdgeInsets.fromLTRB(18, 16, 18, 18 + bottomInset),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
        border: Border.all(color: colors.hairlineWarm),
      ),
      child: inner,
    );
  }
}

class _SectionHeader extends StatelessWidget {
  const _SectionHeader({
    required this.icon,
    required this.title,
    this.trailing,
  });

  final IconData icon;
  final String title;
  final String? trailing;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Row(
      children: [
        Icon(icon, size: 15, color: colors.inkQuiet),
        const SizedBox(width: 6),
        Text(
          title,
          style: TextStyle(
            fontSize: 12.5,
            fontWeight: FontWeight.w600,
            color: colors.inkQuiet,
            letterSpacing: 0.3,
          ),
        ),
        const Spacer(),
        if (trailing != null)
          Text(
            trailing!,
            style: TextStyle(
              fontSize: 11.5,
              fontFeatures: PsyberTheme.tabularFigures,
              color: colors.inkFaint,
            ),
          ),
      ],
    );
  }
}

class _EmptyHintCard extends StatelessWidget {
  const _EmptyHintCard({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.actionLabel,
    required this.onAction,
  });

  final IconData icon;
  final String title;
  final String subtitle;
  final String actionLabel;
  final VoidCallback onAction;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        children: [
          Icon(icon, size: 28, color: colors.inkFaint),
          const SizedBox(height: 10),
          Text(
            title,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 15,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            subtitle,
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkQuiet),
          ),
          const SizedBox(height: 14),
          OutlinedButton(onPressed: onAction, child: Text(actionLabel)),
        ],
      ),
    );
  }
}

class _DeskRawFileSheet extends StatefulWidget {
  const _DeskRawFileSheet({
    super.key,
    required this.controller,
    required this.relPath,
    required this.isRasterImage,
    this.textPreview,
    required this.onDeleted,
    this.inline = false,
    this.onClose,
  });

  final AppController controller;
  final String relPath;
  final bool isRasterImage;
  final String? textPreview;
  final VoidCallback onDeleted;
  final bool inline;
  final VoidCallback? onClose;

  @override
  State<_DeskRawFileSheet> createState() => _DeskRawFileSheetState();
}

class _DeskRawFileSheetState extends State<_DeskRawFileSheet> {
  bool _deleting = false;

  void _closeView() {
    if (widget.inline) {
      widget.onClose?.call();
      return;
    }
    Navigator.of(context).pop();
  }

  Future<void> _delete() async {
    if (_deleting) return;
    setState(() => _deleting = true);
    try {
      await widget.controller.deleteDeskFile(widget.relPath);
      widget.onDeleted();
      if (mounted) _closeView();
    } catch (e) {
      if (!mounted) return;
      setState(() => _deleting = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('删除失败：$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final rawUrl = widget.controller.deskRawUrl(widget.relPath);
    final inner = SingleChildScrollView(
      padding: widget.inline
          ? const EdgeInsets.fromLTRB(28, 14, 56, 32)
          : EdgeInsets.zero,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  widget.relPath,
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: widget.inline ? 17 : 15.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              IconButton(
                tooltip: '关闭',
                onPressed: _closeView,
                icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (widget.isRasterImage && rawUrl != null)
            ClipRRect(
              borderRadius: BorderRadius.circular(12),
              child: Image.network(rawUrl, fit: BoxFit.contain),
            )
          else
            Container(
              key: const Key('desk_raw_preview_text'),
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: colors.hairline),
              ),
              child: SelectableText(
                widget.textPreview ?? '',
                style: TextStyle(
                  fontSize: 13,
                  height: 1.55,
                  color: colors.inkDeep,
                  fontFamily: 'monospace',
                ),
              ),
            ),
          const SizedBox(height: 12),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: _deleting ? null : _delete,
              icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
              label: Text('移到废纸篓', style: TextStyle(color: colors.dangerInk)),
            ),
          ),
        ],
      ),
    );

    if (widget.inline) {
      return Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 680),
          child: inner,
        ),
      );
    }

    return Container(
      margin: const EdgeInsets.only(top: 72),
      padding: const EdgeInsets.fromLTRB(18, 16, 18, 22),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
        border: Border.all(color: colors.hairlineWarm),
      ),
      child: inner,
    );
  }
}

String _formatShortDate(int ms) {
  if (ms <= 0) return '';
  final dt = DateTime.fromMillisecondsSinceEpoch(ms);
  final mm = dt.month.toString().padLeft(2, '0');
  final dd = dt.day.toString().padLeft(2, '0');
  final hh = dt.hour.toString().padLeft(2, '0');
  final min = dt.minute.toString().padLeft(2, '0');
  return '$mm-$dd $hh:$min';
}
