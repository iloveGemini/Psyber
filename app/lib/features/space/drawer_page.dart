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

/// Spec 09 · 「抽屉」双向对称私密空间（我的抽屉：随手记/私藏匣 · TA 的抽屉：露标题与查阅请求）。
class DrawerPage extends StatefulWidget {
  const DrawerPage({
    super.key,
    required this.controller,
    this.initialTab = 0,
    this.imagePicker,
  });

  final AppController controller;
  /// 0 = 我的抽屉，1 = TA 的抽屉
  final int initialTab;
  final ImageFilePicker? imagePicker;

  @override
  State<DrawerPage> createState() => _DrawerPageState();
}

class _DrawerPageState extends State<DrawerPage> {
  late int _topTab; // 0: 我的抽屉, 1: TA 的抽屉
  int _mySubTab = 0; // 0: 随手记/日记, 1: 私藏匣
  String? _collectionKindFilter;
  bool _loading = true;
  String? _error;

  List<UserDrawerNoteSummary> _myNotes = const <UserDrawerNoteSummary>[];
  List<UserCollectionItem> _collections = const <UserCollectionItem>[];
  List<ResidentDrawerEntrySummary> _residentEntries = const <ResidentDrawerEntrySummary>[];
  DrawerRequestsBundle _requests = const DrawerRequestsBundle();

  @override
  void initState() {
    super.initState();
    _topTab = widget.initialTab;
    widget.controller.drawerRevisionNotifier.addListener(_onDrawerUpdated);
    unawaited(_loadAll());
  }

  @override
  void dispose() {
    widget.controller.drawerRevisionNotifier.removeListener(_onDrawerUpdated);
    super.dispose();
  }

  void _onDrawerUpdated() {
    if (!mounted) return;
    unawaited(_loadAll(silent: true));
  }

  Future<void> _loadAll({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final results = await Future.wait<dynamic>([
        widget.controller.listMyDrawerNotes(),
        widget.controller.listMyCollections(kind: _collectionKindFilter),
        widget.controller.listResidentDrawer(),
        widget.controller.listDrawerRequests(),
      ]);
      if (!mounted) return;
      setState(() {
        _myNotes = results[0] as List<UserDrawerNoteSummary>;
        _collections = results[1] as List<UserCollectionItem>;
        _residentEntries = results[2] as List<ResidentDrawerEntrySummary>;
        _requests = results[3] as DrawerRequestsBundle;
        _loading = false;
        _error = null;
      });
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
        _error = '读取抽屉失败，请稍后重试';
      });
    }
  }

  Future<void> _openMyNoteSheet({String? noteId}) async {
    UserDrawerNoteDetail? detail;
    if (noteId != null) {
      try {
        detail = await widget.controller.loadMyDrawerNote(noteId);
      } catch (e) {
        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('打开失败：$e')));
        return;
      }
      if (!mounted || detail == null) return;
    }

    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (ctx) => _MyDrawerNoteSheet(
        controller: widget.controller,
        initialDetail: detail,
        imagePicker: widget.imagePicker,
        onChanged: () => unawaited(_loadAll(silent: true)),
      ),
    );
  }

  Future<void> _editCollectionNote(UserCollectionItem item) async {
    final ctrl = TextEditingController(text: item.note);
    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('修改收藏批注'),
        content: TextField(
          controller: ctrl,
          maxLines: 3,
          decoration: const InputDecoration(
            hintText: '写一句当时为什么存下它…',
            border: OutlineInputBorder(),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('保存')),
        ],
      ),
    );
    if (saved == true) {
      await widget.controller.updateMyCollection(item.id, note: ctrl.text.trim());
      if (mounted) unawaited(_loadAll(silent: true));
    }
    ctrl.dispose();
  }

  Future<void> _requestResidentEntry(ResidentDrawerEntrySummary entry) async {
    final reasonCtrl = TextEditingController();
    final residentName = widget.controller.identityNotifier.value.residentSubject;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('向$residentName请求看看'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('篇目：《${entry.title}》'),
            const SizedBox(height: 10),
            TextField(
              controller: reasonCtrl,
              maxLines: 2,
              decoration: const InputDecoration(
                hintText: '可选：附一句想说的话（比如“有点好奇这篇”）',
                border: OutlineInputBorder(),
              ),
            ),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('算了')),
          FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('发请求')),
        ],
      ),
    );
    if (confirmed == true) {
      try {
        await widget.controller.requestResidentDrawerEntry(
          targetPath: entry.path,
          reason: reasonCtrl.text.trim(),
        );
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text('已发请求，等$residentName自己决定要不要给你看')),
          );
          unawaited(_loadAll(silent: true));
        }
      } catch (e) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('发起失败：$e')));
        }
      }
    }
    reasonCtrl.dispose();
  }

  Future<void> _decideIncoming(DrawerAccessRequestItem req, String decision) async {
    try {
      await widget.controller.decideIncomingDrawerRequest(
        req.id,
        decision: decision,
      );
      if (!mounted) return;
      final tip = switch (decision) {
        'approve_once' => '已作为一次性分享卡发进聊天（原件留在你的抽屉）',
        'move_to_desk' => '已搬上共享书桌',
        _ => '已礼貌告知暂不方便看',
      };
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tip)));
      unawaited(_loadAll(silent: true));
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('操作失败：$e')));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final residentName = widget.controller.identityNotifier.value.residentSubject;
    final pendingIncoming = _requests.incoming.where((r) => r.isPending).toList(growable: false);

    return Scaffold(
      backgroundColor: colors.mineralCanvas,
      appBar: AppBar(
        backgroundColor: colors.mineralCanvas,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        title: Text(
          '抽屉',
          style: PsyberTheme.editorialSerif.copyWith(
            fontSize: 18,
            fontWeight: FontWeight.w600,
            color: colors.inkDeep,
          ),
        ),
        actions: [
          if (_topTab == 0 && _mySubTab == 0)
            Padding(
              padding: const EdgeInsets.only(right: 12),
              child: TextButton.icon(
                key: const Key('drawer_new_note_btn'),
                onPressed: () => unawaited(_openMyNoteSheet()),
                icon: Icon(PhosphorIconsLight.notePencil, size: 16, color: colors.accent),
                label: Text(
                  '记一笔',
                  style: TextStyle(color: colors.accent, fontWeight: FontWeight.w500),
                ),
              ),
            ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
            child: Row(
              children: [
                Expanded(
                  child: _SegmentButton(
                    key: const Key('drawer_tab_mine'),
                    label: '我的抽屉',
                    icon: PhosphorIconsLight.lockSimple,
                    selected: _topTab == 0,
                    onTap: () => setState(() => _topTab = 0),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: _SegmentButton(
                    key: const Key('drawer_tab_resident'),
                    label: '$residentName的抽屉',
                    icon: PhosphorIconsLight.seal,
                    selected: _topTab == 1,
                    badgeCount: pendingIncoming.length,
                    onTap: () => setState(() => _topTab = 1),
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                : _error != null
                    ? Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                            const SizedBox(height: 10),
                            TextButton(onPressed: _loadAll, child: const Text('重试')),
                          ],
                        ),
                      )
                    : _topTab == 0
                        ? _buildMyDrawer(context)
                        : _buildResidentDrawer(context, residentName, pendingIncoming),
          ),
        ],
      ),
    );
  }

  Widget _buildMyDrawer(BuildContext context) {
    final colors = context.colors;
    return RefreshIndicator(
      onRefresh: () => _loadAll(silent: true),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 36),
        children: [
          Row(
            children: [
              ChoiceChip(
                key: const Key('drawer_subtab_notes'),
                label: Text('随手记 · 日记 (${_myNotes.length})'),
                selected: _mySubTab == 0,
                onSelected: (_) => setState(() => _mySubTab = 0),
              ),
              const SizedBox(width: 8),
              ChoiceChip(
                key: const Key('drawer_subtab_collections'),
                label: Text('私藏匣 (${_collections.length})'),
                selected: _mySubTab == 1,
                onSelected: (_) => setState(() => _mySubTab = 1),
              ),
            ],
          ),
          const SizedBox(height: 12),
          if (_mySubTab == 0) ...[
            if (_myNotes.isEmpty)
              Container(
                padding: const EdgeInsets.all(22),
                decoration: BoxDecoration(
                  color: colors.letterSurface,
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: colors.hairline),
                ),
                child: Column(
                  children: [
                    Icon(PhosphorIconsLight.notebook, size: 28, color: colors.inkFaint),
                    const SizedBox(height: 10),
                    Text(
                      '只属于你的私密抽屉',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      '默认连标题也完全隐身，对方绝看不到。写完可以随时「摆上书桌」永久共享，或「递给 TA 看一次」。',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 12.5, height: 1.55, color: colors.inkQuiet),
                    ),
                    const SizedBox(height: 14),
                    OutlinedButton(
                      onPressed: () => unawaited(_openMyNoteSheet()),
                      child: const Text('写第一条随手记'),
                    ),
                  ],
                ),
              )
            else
              for (final note in _myNotes)
                Container(
                  margin: const EdgeInsets.only(bottom: 10),
                  decoration: BoxDecoration(
                    color: note.isCapsuleConcealed ? colors.slipPaper : colors.letterSurface,
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(
                      color: note.isCapsuleReady
                          ? colors.thresholdAmber.withValues(alpha: 0.55)
                          : colors.hairline,
                    ),
                  ),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(14),
                    onTap: () => unawaited(_openMyNoteSheet(noteId: note.id)),
                    child: Padding(
                      padding: const EdgeInsets.all(14),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Icon(
                                note.isCapsuleConcealed
                                    ? PhosphorIconsLight.seal
                                    : note.isChecklist
                                        ? PhosphorIconsLight.checkSquareOffset
                                        : PhosphorIconsLight.notebook,
                                size: 15,
                                color: note.isCapsuleReady ? colors.thresholdAmber : colors.accent,
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                child: Text(
                                  note.title,
                                  style: PsyberTheme.editorialSerif.copyWith(
                                    fontSize: 14.5,
                                    fontWeight: FontWeight.w600,
                                    color: colors.inkDeep,
                                  ),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                              const SizedBox(width: 6),
                              Container(
                                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                                decoration: BoxDecoration(
                                  color: note.visibleTitle
                                      ? colors.thresholdAmberSoft
                                      : colors.hairline.withValues(alpha: 0.45),
                                  borderRadius: BorderRadius.circular(8),
                                ),
                                child: Text(
                                  note.visibleTitle ? '露标题' : '藏深处',
                                  style: TextStyle(
                                    fontSize: 10.5,
                                    color: note.visibleTitle
                                        ? colors.thresholdAmber
                                        : colors.inkQuiet,
                                  ),
                                ),
                              ),
                            ],
                          ),
                          if (note.capsuleState != 'none') ...[
                            const SizedBox(height: 6),
                            SpaceCapsuleBadge(
                              capsuleState: note.capsuleState,
                              unlockAt: note.unlockAt,
                            ),
                          ],
                          if (note.isCapsuleConcealed) ...[
                            const SizedBox(height: 6),
                            Text(
                              note.isCapsuleReady
                                  ? '约定的拆封时间到了，轻点打开火漆信封…'
                                  : '时间胶囊火漆封存中，正文暂不剧透',
                              style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkQuiet),
                            ),
                          ] else ...[
                            if (note.excerpt.isNotEmpty) ...[
                              const SizedBox(height: 6),
                              Text(
                                note.excerpt,
                                maxLines: 3,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(fontSize: 13, height: 1.55, color: colors.inkQuiet),
                              ),
                            ],
                            if (note.images.isNotEmpty) ...[
                              const SizedBox(height: 8),
                              SpaceImageStrip(
                                profile: widget.controller.profileNotifier.value,
                                imageRefs: note.images,
                                thumbSize: 56,
                              ),
                            ],
                          ],
                          const SizedBox(height: 8),
                          Row(
                            children: [
                              if (!note.isCapsuleConcealed && note.checklistSummary != null)
                                Text(
                                  '已完成 ${note.checklistSummary!.done}/${note.checklistSummary!.total}',
                                  style: TextStyle(fontSize: 11, color: colors.accent),
                                ),
                              const Spacer(),
                              Text(
                                _formatShortTime(note.updatedAt),
                                style: TextStyle(fontSize: 11, color: colors.inkFaint),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
          ] else ...[
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: [
                  for (final entry in const <(String?, String)>[
                    (null, '全部'),
                    ('quote', '原话'),
                    ('share', '分享卡'),
                    ('image', '图片'),
                    ('hub_note', '架子批注'),
                  ])
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: FilterChip(
                        label: Text(entry.$2),
                        selected: _collectionKindFilter == entry.$1,
                        onSelected: (_) {
                          setState(() => _collectionKindFilter = entry.$1);
                          unawaited(_loadAll(silent: true));
                        },
                      ),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 10),
            if (_collections.isEmpty)
              Container(
                padding: const EdgeInsets.all(22),
                decoration: BoxDecoration(
                  color: colors.letterSurface,
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: colors.hairline),
                ),
                child: Column(
                  children: [
                    Icon(PhosphorIconsLight.bookmarkSimple, size: 28, color: colors.inkFaint),
                    const SizedBox(height: 10),
                    Text(
                      '私藏匣里还是空的',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      '聊天里遇到戳中的一句话或图片，长按或悬停点「收进我的抽屉」，就会安安静静收在这里。',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 12.5, height: 1.55, color: colors.inkQuiet),
                    ),
                  ],
                ),
              )
            else
              for (final item in _collections)
                Container(
                  margin: const EdgeInsets.only(bottom: 10),
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: colors.slipPaper,
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: colors.hairlineWarm),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                            decoration: BoxDecoration(
                              color: colors.thresholdAmberSoft,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Text(
                              item.kindLabel,
                              style: TextStyle(fontSize: 10.5, color: colors.thresholdAmber),
                            ),
                          ),
                          if (item.title != null && item.title!.isNotEmpty) ...[
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                item.title!,
                                style: PsyberTheme.editorialSerif.copyWith(
                                  fontSize: 13.5,
                                  fontWeight: FontWeight.w600,
                                  color: colors.inkDeep,
                                ),
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                          ] else
                            const Spacer(),
                          IconButton(
                            tooltip: '修改批注',
                            visualDensity: VisualDensity.compact,
                            onPressed: () => unawaited(_editCollectionNote(item)),
                            icon: Icon(
                              PhosphorIconsLight.pencilSimple,
                              size: 15,
                              color: colors.inkQuiet,
                            ),
                          ),
                          IconButton(
                            tooltip: '移除',
                            visualDensity: VisualDensity.compact,
                            onPressed: () async {
                              await widget.controller.deleteMyCollection(item.id);
                              if (mounted) unawaited(_loadAll(silent: true));
                            },
                            icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                      if (item.excerpt.isNotEmpty) ...[
                        const SizedBox(height: 6),
                        Text(
                          item.excerpt,
                          style: PsyberTheme.editorialSerif.copyWith(
                            fontSize: 14,
                            height: 1.65,
                            color: colors.inkDeep,
                          ),
                        ),
                      ],
                      if (item.mediaUrl != null && item.mediaUrl!.isNotEmpty) ...[
                        const SizedBox(height: 8),
                        if (item.kind == 'voice')
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                            decoration: BoxDecoration(
                              color: colors.mineralCanvas,
                              borderRadius: BorderRadius.circular(10),
                              border: Border.all(color: colors.hairline),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(PhosphorIconsLight.waveform, size: 15, color: colors.accent),
                                const SizedBox(width: 6),
                                Text(
                                  '语音收藏已留档',
                                  style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                                ),
                              ],
                            ),
                          )
                        else
                          SpaceImageStrip(
                            profile: widget.controller.profileNotifier.value,
                            imageRefs: <String>[item.mediaUrl!],
                            thumbSize: 92,
                          ),
                      ],
                      if (item.note.isNotEmpty) ...[
                        const SizedBox(height: 8),
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                          decoration: BoxDecoration(
                            color: colors.mineralCanvas.withValues(alpha: 0.7),
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: Text(
                            '批注：${item.note}',
                            style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                          ),
                        ),
                      ],
                      const SizedBox(height: 6),
                      Align(
                        alignment: Alignment.centerRight,
                        child: Text(
                          _formatShortTime(item.sourceCreatedAt ?? item.createdAt),
                          style: TextStyle(fontSize: 11, color: colors.inkFaint),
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

  Widget _buildResidentDrawer(
    BuildContext context,
    String residentName,
    List<DrawerAccessRequestItem> pendingIncoming,
  ) {
    final colors = context.colors;
    return RefreshIndicator(
      onRefresh: () => _loadAll(silent: true),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 36),
        children: [
          if (pendingIncoming.isNotEmpty) ...[
            Text(
              '$residentName想看看你的抽屉',
              style: TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w600,
                color: colors.thresholdAmber,
              ),
            ),
            const SizedBox(height: 8),
            for (final req in pendingIncoming)
              Container(
                key: Key('incoming_drawer_req_${req.id}'),
                margin: const EdgeInsets.only(bottom: 10),
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: colors.slipPaper,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: colors.thresholdAmber.withValues(alpha: 0.4)),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '$residentName想看看你抽屉里的《${req.targetTitle}》',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    if (req.reason.isNotEmpty) ...[
                      const SizedBox(height: 4),
                      Text(
                        '「${req.reason}」',
                        style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                      ),
                    ],
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: [
                        FilledButton.tonal(
                          onPressed: () => unawaited(_decideIncoming(req, 'approve_once')),
                          child: const Text('给看这一次'),
                        ),
                        OutlinedButton(
                          onPressed: () => unawaited(_decideIncoming(req, 'move_to_desk')),
                          child: const Text('摆上书桌'),
                        ),
                        TextButton(
                          onPressed: () => unawaited(_decideIncoming(req, 'decline')),
                          child: Text('先不给看', style: TextStyle(color: colors.inkQuiet)),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            const SizedBox(height: 12),
          ],
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                Icon(PhosphorIconsLight.seal, size: 16, color: colors.thresholdAmber),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '这里只列出$residentName抽屉里露出标题的条目；双方都无法直接翻看彼此抽屉，想看可以礼貌发请求。',
                    style: TextStyle(fontSize: 12, height: 1.45, color: colors.inkQuiet),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 12),
          if (_residentEntries.isEmpty)
            Container(
              padding: const EdgeInsets.all(22),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(14),
                border: Border.all(color: colors.hairline),
              ),
              child: Text(
                '$residentName的抽屉里暂时没有露出标题的随笔。',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 13, color: colors.inkQuiet),
              ),
            )
          else
            for (final entry in _residentEntries)
              Container(
                margin: const EdgeInsets.only(bottom: 10),
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                decoration: BoxDecoration(
                  color: colors.slipPaper,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: colors.hairlineWarm),
                ),
                child: Row(
                  children: [
                    Icon(PhosphorIconsLight.lock, size: 16, color: colors.thresholdAmber),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            entry.title,
                            style: PsyberTheme.editorialSerif.copyWith(
                              fontSize: 14.5,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            _formatShortTime(entry.updatedAt),
                            style: TextStyle(fontSize: 11, color: colors.inkFaint),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 8),
                    if (entry.hasPendingRequest)
                      TextButton(
                        onPressed: () async {
                          await widget.controller
                              .cancelOutgoingDrawerRequest(entry.pendingRequestId!);
                          if (mounted) unawaited(_loadAll(silent: true));
                        },
                        child: Text(
                          '等待回应 · 撤回',
                          style: TextStyle(fontSize: 12, color: colors.thresholdAmber),
                        ),
                      )
                    else
                      OutlinedButton(
                        key: Key('request_resident_entry_${entry.path}'),
                        onPressed: () => unawaited(_requestResidentEntry(entry)),
                        child: const Text('请求看看'),
                      ),
                  ],
                ),
              ),
          if (_requests.outgoing.where((r) => !r.isPending).isNotEmpty) ...[
            const SizedBox(height: 16),
            Text(
              '近期查阅请求记录',
              style: TextStyle(fontSize: 12, color: colors.inkFaint),
            ),
            const SizedBox(height: 6),
            for (final r in _requests.outgoing.where((r) => !r.isPending).take(8))
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        '《${r.targetTitle}》',
                        style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Text(
                      r.statusLabel,
                      style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                    ),
                  ],
                ),
              ),
          ],
        ],
      ),
    );
  }
}

class _MyDrawerNoteSheet extends StatefulWidget {
  const _MyDrawerNoteSheet({
    required this.controller,
    required this.initialDetail,
    this.imagePicker,
    required this.onChanged,
  });

  final AppController controller;
  final UserDrawerNoteDetail? initialDetail;
  final ImageFilePicker? imagePicker;
  final VoidCallback onChanged;

  @override
  State<_MyDrawerNoteSheet> createState() => _MyDrawerNoteSheetState();
}

class _MyDrawerNoteSheetState extends State<_MyDrawerNoteSheet> {
  UserDrawerNoteDetail? _detail;
  late final TextEditingController _titleCtrl;
  late final TextEditingController _contentCtrl;
  late String _kind;
  late bool _visibleTitle;
  late List<String> _images;
  String? _unlockAt;
  bool _editing = false;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _detail = widget.initialDetail;
    final d = _detail;
    _titleCtrl = TextEditingController(text: d?.title ?? '');
    _contentCtrl = TextEditingController(text: d?.content ?? '');
    _kind = d?.kind ?? 'note';
    _visibleTitle = d?.visibleTitle ?? false;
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
    if (_busy) return;
    final title = _titleCtrl.text.trim();
    final content = _contentCtrl.text;
    if (title.isEmpty && content.trim().isEmpty) return;
    setState(() => _busy = true);
    try {
      final d = _detail;
      if (d == null) {
        await widget.controller.createMyDrawerNote(
          title: title.isEmpty ? null : title,
          kind: _kind,
          content: content,
          visibleTitle: _visibleTitle,
          images: _images,
          unlockAt: _unlockAt,
        );
      } else {
        final hadUnlock = d.unlockAt != null && d.unlockAt!.isNotEmpty;
        final hasUnlock = _unlockAt != null && _unlockAt!.trim().isNotEmpty;
        await widget.controller.updateMyDrawerNote(
          d.id,
          title: title.isEmpty ? null : title,
          kind: _kind,
          content: content,
          visibleTitle: _visibleTitle,
          images: _images,
          unlockAt: hasUnlock ? _unlockAt : null,
          clearUnlockAt: hadUnlock && !hasUnlock,
        );
      }
      widget.onChanged();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('保存失败：$e')));
    }
  }

  Future<bool> _unseal() async {
    final d = _detail;
    if (d == null || _busy) return false;
    setState(() => _busy = true);
    try {
      final unsealed = await widget.controller.unsealMyDrawerNote(d.id);
      if (!mounted) return false;
      if (unsealed != null && !unsealed.isCapsuleConcealed) {
        setState(() {
          _detail = unsealed;
          _titleCtrl.text = unsealed.title;
          _contentCtrl.text = unsealed.content;
          _images = List<String>.of(unsealed.images);
          _unlockAt = unsealed.unlockAt;
          _busy = false;
        });
        widget.onChanged();
        return true;
      }
      setState(() => _busy = false);
      return false;
    } catch (e) {
      if (!mounted) return false;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('拆封失败：$e')));
      return false;
    }
  }

  Future<void> _moveToDesk() async {
    final d = _detail;
    if (d == null || _busy) return;
    setState(() => _busy = true);
    try {
      await widget.controller.moveMyDrawerNoteToDesk(d.id);
      widget.onChanged();
      if (mounted) {
        Navigator.of(context).pop();
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('已摆上共享「书桌」（永久共享）')),
        );
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('失败：$e')));
    }
  }

  Future<void> _shareOnce() async {
    final d = _detail;
    if (d == null || _busy) return;
    final msgCtrl = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('递给 TA 看这一次'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('原件会继续留在你的抽屉里，不会放上共享书桌。', style: TextStyle(fontSize: 12.5)),
            const SizedBox(height: 10),
            TextField(
              controller: msgCtrl,
              decoration: const InputDecoration(
                hintText: '可选：顺手附一句话',
                border: OutlineInputBorder(),
              ),
            ),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('递出分享卡')),
        ],
      ),
    );
    if (ok == true) {
      setState(() => _busy = true);
      try {
        await widget.controller.shareMyDrawerNoteOnce(d.id, message: msgCtrl.text.trim());
        if (mounted) {
          Navigator.of(context).pop();
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(content: Text('已折成一次性分享卡发进聊天')),
          );
        }
      } catch (e) {
        if (mounted) {
          setState(() => _busy = false);
          ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('发送失败：$e')));
        }
      }
    }
    msgCtrl.dispose();
  }

  Future<void> _delete() async {
    final d = _detail;
    if (d == null || _busy) return;
    setState(() => _busy = true);
    try {
      await widget.controller.deleteMyDrawerNote(d.id);
      widget.onChanged();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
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
                    isNew ? '写进我的抽屉' : (_editing ? '编辑抽屉笔记' : d.title),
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
            const SizedBox(height: 8),
            if (_editing) ...[
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: [
                  ChoiceChip(
                    label: const Text('随手记 / 日记'),
                    selected: _kind == 'note',
                    onSelected: (_) => setState(() => _kind = 'note'),
                  ),
                  ChoiceChip(
                    label: const Text('私人清单'),
                    selected: _kind == 'checklist',
                    onSelected: (_) {
                      setState(() {
                        _kind = 'checklist';
                        if (_contentCtrl.text.trim().isEmpty) _contentCtrl.text = '- [ ] ';
                      });
                    },
                  ),
                  FilterChip(
                    label: Text(_visibleTitle ? '露标题（允许 TA 请求）' : '藏深处（完全隐身）'),
                    selected: _visibleTitle,
                    onSelected: (v) => setState(() => _visibleTitle = v),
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
                  hintText: '标题（可留空）',
                  isDense: true,
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _contentCtrl,
                minLines: 6,
                maxLines: 14,
                decoration: const InputDecoration(
                  hintText: '安心写给自己看，默认完全私密…',
                  border: OutlineInputBorder(),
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
                      onPressed: _busy ? null : _delete,
                      icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                      label: Text('删除', style: TextStyle(color: colors.dangerInk)),
                    ),
                  const Spacer(),
                  FilledButton(
                    key: const Key('drawer_save_note_btn'),
                    onPressed: _busy ? null : _save,
                    child: Text(_busy ? '保存中…' : (_unlockAt != null ? '火漆封存进抽屉' : '收进抽屉')),
                  ),
                ],
              ),
            ] else
              AnimatedSwitcher(
                duration: const Duration(milliseconds: 300),
                child: concealed
                    ? Column(
                        key: const ValueKey('drawer_capsule_sealed'),
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          SpaceWaxSealEnvelope(
                            title: d.title,
                            capsuleState: d.capsuleState,
                            isDesk: false,
                            unlockAt: d.unlockAt,
                            busy: _busy,
                            onUnseal: _unseal,
                          ),
                          const SizedBox(height: 12),
                          Row(
                            children: [
                              OutlinedButton.icon(
                                onPressed: _busy ? null : _moveToDesk,
                                icon: const Icon(PhosphorIconsLight.desk, size: 15),
                                label: const Text('把胶囊摆上书桌'),
                              ),
                              const Spacer(),
                              TextButton.icon(
                                onPressed: _busy ? null : _delete,
                                icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                                label: Text('删除', style: TextStyle(color: colors.dangerInk)),
                              ),
                            ],
                          ),
                        ],
                      )
                    : Column(
                        key: const ValueKey('drawer_note_open'),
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
                          const SizedBox(height: 14),
                          Wrap(
                            spacing: 8,
                            runSpacing: 8,
                            alignment: WrapAlignment.spaceBetween,
                            children: [
                              FilledButton.tonalIcon(
                                onPressed: _busy ? null : _shareOnce,
                                icon: const Icon(PhosphorIconsLight.envelopeSimple, size: 15),
                                label: const Text('递给 TA 看一次'),
                              ),
                              OutlinedButton.icon(
                                onPressed: _busy ? null : _moveToDesk,
                                icon: const Icon(PhosphorIconsLight.desk, size: 15),
                                label: const Text('摆上书桌'),
                              ),
                              TextButton.icon(
                                onPressed: _busy ? null : _delete,
                                icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                                label: Text('删除', style: TextStyle(color: colors.dangerInk)),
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

class _SegmentButton extends StatelessWidget {
  const _SegmentButton({
    super.key,
    required this.label,
    required this.icon,
    required this.selected,
    required this.onTap,
    this.badgeCount = 0,
  });

  final String label;
  final IconData icon;
  final bool selected;
  final VoidCallback onTap;
  final int badgeCount;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Material(
      color: selected ? colors.slipPaper : colors.letterSurface,
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(12),
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected ? colors.accent.withValues(alpha: 0.45) : colors.hairline,
            ),
          ),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(
                icon,
                size: 15,
                color: selected ? colors.accent : colors.inkQuiet,
              ),
              const SizedBox(width: 6),
              Flexible(
                child: Text(
                  label,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                    color: selected ? colors.inkDeep : colors.inkQuiet,
                  ),
                ),
              ),
              if (badgeCount > 0) ...[
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                  decoration: BoxDecoration(
                    color: colors.thresholdAmber,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    '$badgeCount',
                    style: const TextStyle(fontSize: 10.5, color: Colors.white),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

String _formatShortTime(int ms) {
  if (ms <= 0) return '';
  final dt = DateTime.fromMillisecondsSinceEpoch(ms);
  final mm = dt.month.toString().padLeft(2, '0');
  final dd = dt.day.toString().padLeft(2, '0');
  final hh = dt.hour.toString().padLeft(2, '0');
  final min = dt.minute.toString().padLeft(2, '0');
  return '$mm-$dd $hh:$min';
}
