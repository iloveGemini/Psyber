import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/rich_message_text.dart';
import '../../shared/theme.dart';
import 'space_models.dart';
import 'space_widgets.dart';

/// Spec 09 · 「书桌」共享桌面页（复用 <dataDir>/desk/ + 门缝纸条投影）。
class DeskPage extends StatefulWidget {
  const DeskPage({
    super.key,
    required this.controller,
    this.initialFilePath,
    this.imagePicker,
  });

  final AppController controller;
  final String? initialFilePath;
  final ImageFilePicker? imagePicker;

  @override
  State<DeskPage> createState() => _DeskPageState();
}

class _DeskPageState extends State<DeskPage> {
  bool _loading = true;
  String? _error;
  DeskOverview _overview = const DeskOverview();
  bool _doorNotesExpanded = false;
  bool _filesExpanded = false;
  bool _openedInitialPath = false;

  @override
  void initState() {
    super.initState();
    widget.controller.deskRevisionNotifier.addListener(_onDeskUpdated);
    unawaited(_load());
  }

  @override
  void dispose() {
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
      setState(() {
        _overview = data;
        _loading = false;
        _error = null;
      });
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

  Future<void> _openNoteEditor({String? path}) async {
    DeskNoteDetail? detail;
    if (path != null) {
      try {
        detail = await widget.controller.loadDeskFile(path);
      } catch (e) {
        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('打开失败：$e')),
        );
        return;
      }
      if (!mounted || detail == null) return;
    }

    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (ctx) => _DeskNoteSheet(
        controller: widget.controller,
        initialDetail: detail,
        imagePicker: widget.imagePicker,
        onChanged: () => unawaited(_load(silent: true)),
      ),
    );
  }

  Future<void> _openRawFilePreview(String relPath, {bool? isImage}) async {
    final lower = relPath.toLowerCase();
    final rasterImage = (isImage ?? false) ||
        lower.endsWith('.png') ||
        lower.endsWith('.jpg') ||
        lower.endsWith('.jpeg') ||
        lower.endsWith('.webp') ||
        lower.endsWith('.gif') ||
        lower.endsWith('.bmp');
    String? textPreview;
    if (!rasterImage) {
      try {
        final detail = await widget.controller.loadDeskFile(relPath);
        if (!mounted) return;
        textPreview = detail?.raw ?? detail?.content ?? '';
      } catch (e) {
        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('预览文件失败：$e')),
        );
        return;
      }
    }
    if (!mounted) return;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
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

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final residentName = widget.controller.identityNotifier.value.residentSubject;
    final pinned = _overview.items.where((i) => i.pinned).toList(growable: false);
    final regular = _overview.items.where((i) => !i.pinned).toList(growable: false);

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
            child: TextButton.icon(
              key: const Key('desk_new_note_btn'),
              onPressed: () => unawaited(_openNoteEditor()),
              icon: Icon(PhosphorIconsLight.notePencil, size: 16, color: colors.accent),
              label: Text(
                '写一张',
                style: TextStyle(color: colors.accent, fontWeight: FontWeight.w500),
              ),
            ),
          ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
          : _error != null
              ? Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                      const SizedBox(height: 12),
                      TextButton(onPressed: _load, child: const Text('重试')),
                    ],
                  ),
                )
              : RefreshIndicator(
                  onRefresh: () => _load(silent: true),
                  child: ListView(
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 36),
                    children: [
                      if (pinned.isNotEmpty) ...[
                        _SectionHeader(
                          icon: PhosphorIconsLight.pushPin,
                          title: '桌边置顶便利贴',
                          trailing: '${pinned.length} 张',
                        ),
                        const SizedBox(height: 8),
                        for (final item in pinned)
                          _DeskPinnedCard(
                            controller: widget.controller,
                            item: item,
                            residentName: residentName,
                            onTap: () => unawaited(_openNoteEditor(path: item.path)),
                            onToggleCheck: (idx) =>
                                unawaited(_toggleChecklistItemOnCard(item, idx)),
                          ),
                        const SizedBox(height: 18),
                      ],
                      _SectionHeader(
                        icon: PhosphorIconsLight.notepad,
                        title: '桌面纸页',
                        trailing: regular.isEmpty ? null : '${regular.length} 份',
                      ),
                      const SizedBox(height: 8),
                      if (regular.isEmpty && pinned.isEmpty)
                        _EmptyHintCard(
                          icon: PhosphorIconsLight.desk,
                          title: '书桌现在干干净净',
                          subtitle: '可以随手写一张便签、贴一张今日清单，或从「抽屉」把想共享的笔记摆上桌。',
                          actionLabel: '写第一张纸条',
                          onAction: () => unawaited(_openNoteEditor()),
                        )
                      else
                        for (final item in regular)
                          _DeskNoteCard(
                            controller: widget.controller,
                            item: item,
                            residentName: residentName,
                            onTap: () => unawaited(_openNoteEditor(path: item.path)),
                          ),
                      if (_overview.doorNotes.isNotEmpty) ...[
                        const SizedBox(height: 18),
                        InkWell(
                          onTap: () => setState(() => _doorNotesExpanded = !_doorNotesExpanded),
                          borderRadius: BorderRadius.circular(10),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 6),
                            child: _SectionHeader(
                              icon: PhosphorIconsLight.tray,
                              title: '门缝纸条',
                              trailing:
                                  '${_overview.doorNotes.length} 张 ${_doorNotesExpanded ? "▴" : "▾"}',
                            ),
                          ),
                        ),
                        if (_doorNotesExpanded) ...[
                          const SizedBox(height: 6),
                          for (final note in _overview.doorNotes)
                            Container(
                              margin: const EdgeInsets.only(bottom: 8),
                              padding: const EdgeInsets.all(12),
                              decoration: BoxDecoration(
                                color: colors.slipPaper,
                                borderRadius: BorderRadius.circular(12),
                                border: Border.all(color: colors.hairlineWarm),
                              ),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Row(
                                    children: [
                                      Text(
                                        note.role == 'user' ? '你留下的纸条' : '$residentName留下的纸条',
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          color: colors.thresholdAmber,
                                          fontWeight: FontWeight.w500,
                                        ),
                                      ),
                                      const Spacer(),
                                      Text(
                                        _formatShortDate(note.createdAt),
                                        style: TextStyle(fontSize: 11, color: colors.inkFaint),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 6),
                                  Text(
                                    note.content,
                                    style: TextStyle(
                                      fontSize: 13.5,
                                      height: 1.55,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                        ],
                      ],
                      if (_overview.files.isNotEmpty) ...[
                        const SizedBox(height: 18),
                        InkWell(
                          onTap: () => setState(() => _filesExpanded = !_filesExpanded),
                          borderRadius: BorderRadius.circular(10),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 6),
                            child: _SectionHeader(
                              icon: PhosphorIconsLight.paperclip,
                              title: '桌角文件',
                              trailing:
                                  '${_overview.files.length} 个 ${_filesExpanded ? "▴" : "▾"}',
                            ),
                          ),
                        ),
                        if (_filesExpanded) ...[
                          const SizedBox(height: 6),
                          for (final f in _overview.files)
                            Container(
                              margin: const EdgeInsets.only(bottom: 8),
                              decoration: BoxDecoration(
                                color: colors.letterSurface,
                                borderRadius: BorderRadius.circular(12),
                                border: Border.all(color: colors.hairline),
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
                                          f.path,
                                          style: TextStyle(fontSize: 13, color: colors.inkDeep),
                                          overflow: TextOverflow.ellipsis,
                                        ),
                                      ),
                                      Text(
                                        '${(f.size / 1024).clamp(0.1, 9999).toStringAsFixed(1)} KB',
                                        style: TextStyle(fontSize: 11, color: colors.inkFaint),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ],
                    ],
                  ),
                ),
    );
  }
}

class _DeskPinnedCard extends StatefulWidget {
  const _DeskPinnedCard({
    required this.controller,
    required this.item,
    required this.residentName,
    required this.onTap,
    required this.onToggleCheck,
  });

  final AppController controller;
  final DeskNoteSummary item;
  final String residentName;
  final VoidCallback onTap;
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
      final detail = await widget.controller.loadDeskFile(widget.item.path);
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
        color: colors.slipPaper,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairlineWarm),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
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
                  if (widget.item.capsuleState != 'none')
                    SpaceCapsuleBadge(
                      capsuleState: widget.item.capsuleState,
                      unlockAt: widget.item.unlockAt,
                    )
                  else if (widget.item.checklistSummary != null)
                    Text(
                      '${widget.item.checklistSummary!.done}/${widget.item.checklistSummary!.total}',
                      style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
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
            ],
          ),
        ),
      ),
    );
  }
}

class _DeskNoteCard extends StatelessWidget {
  const _DeskNoteCard({
    required this.controller,
    required this.item,
    required this.residentName,
    required this.onTap,
  });

  final AppController controller;
  final DeskNoteSummary item;
  final String residentName;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(
        color: item.isCapsuleConcealed ? colors.slipPaper : colors.letterSurface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
          color: item.isCapsuleReady
              ? colors.thresholdAmber.withValues(alpha: 0.55)
              : colors.hairline,
        ),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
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

class _DeskNoteSheet extends StatefulWidget {
  const _DeskNoteSheet({
    required this.controller,
    required this.initialDetail,
    this.imagePicker,
    required this.onChanged,
  });

  final AppController controller;
  final DeskNoteDetail? initialDetail;
  final ImageFilePicker? imagePicker;
  final VoidCallback onChanged;

  @override
  State<_DeskNoteSheet> createState() => _DeskNoteSheetState();
}

class _DeskNoteSheetState extends State<_DeskNoteSheet> {
  DeskNoteDetail? _detail;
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
    _titleCtrl = TextEditingController(text: d?.title ?? '');
    _contentCtrl = TextEditingController(text: d?.content ?? '');
    _kind = d?.kind ?? 'note';
    _pinned = d?.pinned ?? false;
    _images = List<String>.of(d?.images ?? const <String>[]);
    _unlockAt = d?.unlockAt;
    _editing = d == null;
  }

  @override
  void dispose() {
    _titleCtrl.dispose();
    _contentCtrl.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_saving) return;
    final title = _titleCtrl.text.trim();
    final content = _contentCtrl.text;
    if (title.isEmpty && content.trim().isEmpty) return;
    setState(() => _saving = true);
    try {
      final d = _detail;
      if (d == null) {
        await widget.controller.createDeskNote(
          title: title.isEmpty ? null : title,
          kind: _kind,
          content: content,
          pinned: _pinned,
          images: _images,
          unlockAt: _unlockAt,
        );
      } else {
        final hadUnlock = d.unlockAt != null && d.unlockAt!.isNotEmpty;
        final hasUnlock = _unlockAt != null && _unlockAt!.trim().isNotEmpty;
        await widget.controller.updateDeskFile(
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
      if (mounted) Navigator.of(context).pop();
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
        Navigator.of(context).pop();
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
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('删除失败：$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;
    final d = _detail;
    final isNew = d == null;
    final concealed = d != null && d.isCapsuleConcealed;

    return Container(
      margin: const EdgeInsets.only(top: 56),
      padding: EdgeInsets.fromLTRB(18, 16, 18, 18 + bottomInset),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
        border: Border.all(color: colors.hairlineWarm),
      ),
      child: SingleChildScrollView(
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
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (!isNew && !_editing && !concealed)
                  IconButton(
                    tooltip: '编辑',
                    onPressed: () => setState(() => _editing = true),
                    icon: Icon(PhosphorIconsLight.pencilSimple, size: 18, color: colors.inkQuiet),
                  ),
                IconButton(
                  tooltip: '关闭',
                  onPressed: () => Navigator.of(context).pop(),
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
              const SizedBox(height: 10),
              TextField(
                controller: _titleCtrl,
                decoration: const InputDecoration(
                  hintText: '标题（可留空自动生成）',
                  isDense: true,
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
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
                              baseStyle: PsyberTheme.editorialSerif.copyWith(
                                fontSize: 15,
                                height: 1.7,
                                color: colors.inkDeep,
                              ),
                            ),
                          ),
                          if (d.images.isNotEmpty) ...[
                            const SizedBox(height: 12),
                            SpaceImageStrip(
                              profile: widget.controller.profileNotifier.value,
                              imageRefs: d.images,
                              thumbSize: 96,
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
      ),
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
            style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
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
    required this.controller,
    required this.relPath,
    required this.isRasterImage,
    this.textPreview,
    required this.onDeleted,
  });

  final AppController controller;
  final String relPath;
  final bool isRasterImage;
  final String? textPreview;
  final VoidCallback onDeleted;

  @override
  State<_DeskRawFileSheet> createState() => _DeskRawFileSheetState();
}

class _DeskRawFileSheetState extends State<_DeskRawFileSheet> {
  bool _deleting = false;

  Future<void> _delete() async {
    if (_deleting) return;
    setState(() => _deleting = true);
    try {
      await widget.controller.deleteDeskFile(widget.relPath);
      widget.onDeleted();
      if (mounted) Navigator.of(context).pop();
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
    return Container(
      margin: const EdgeInsets.only(top: 72),
      padding: const EdgeInsets.fromLTRB(18, 16, 18, 22),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
        border: Border.all(color: colors.hairlineWarm),
      ),
      child: SingleChildScrollView(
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
                      fontSize: 15.5,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                IconButton(
                  tooltip: '关闭',
                  onPressed: () => Navigator.of(context).pop(),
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
      ),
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
