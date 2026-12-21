import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/desktop_media.dart';
import '../../core/media/image_picker.dart';
import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/media_actions.dart';
import '../../shared/rich_message_text.dart';
import '../../shared/theme.dart';
import '../chat/widgets/video_tile.dart';
import '../chat/widgets/voice_tile.dart';
import 'space_models.dart';
import 'space_widgets.dart';

/// 抽屉展示范围：
/// - `all`：完整 4 格（随手记 / 私藏匣 / 门缝纸条 / TA 的抽屉），用于独立打开；
/// - `myOnly`：嵌在「书桌 → 我的抽屉」时仅展示自己的 3 个私密格子；
/// - `residentOnly`：嵌在「书桌 → TA 的抽屉」时直接展示露标题清单与双向查阅请求。
enum DrawerDisplayScope {
  all,
  myOnly,
  residentOnly,
}

/// Spec 09 · 「抽屉」双向对称私密空间（我的抽屉：随手记/私藏匣 · TA 的抽屉：露标题与查阅请求）。
class DrawerPage extends StatefulWidget {
  const DrawerPage({
    super.key,
    required this.controller,
    this.initialTab = 0,
    this.imagePicker,
    this.embedded = false,
    this.scope = DrawerDisplayScope.all,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.requestedTab,
    this.requestedTabSeq = 0,
  });

  final AppController controller;
  /// 0 = 随手记，1 = TA 的抽屉（兼容旧调用），2 = 门缝纸条，3 = TA 的抽屉
  final int initialTab;
  final ImageFilePicker? imagePicker;
  final bool embedded;
  final DrawerDisplayScope scope;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final int? requestedTab;
  final int requestedTabSeq;

  @override
  State<DrawerPage> createState() => _DrawerPageState();
}

class _DrawerPageState extends State<DrawerPage> {
  /// 单行 4 项：0 = 随手记, 1 = 私藏匣, 2 = 门缝纸条, 3 = TA 的抽屉
  late int _activeTab;
  String? _collectionKindFilter;
  bool _loading = true;
  String? _error;

  List<UserDrawerNoteSummary> _myNotes = const <UserDrawerNoteSummary>[];
  List<UserCollectionItem> _collections = const <UserCollectionItem>[];
  List<DeskDoorNoteItem> _doorNotes = const <DeskDoorNoteItem>[];
  List<ResidentDrawerEntrySummary> _residentEntries = const <ResidentDrawerEntrySummary>[];
  DrawerRequestsBundle _requests = const DrawerRequestsBundle();

  // Spec 10 Phase 3：宽屏 Master-Detail 右侧详情态
  UserDrawerNoteDetail? _selectedNote;
  bool _creatingNewNote = false;
  UserCollectionItem? _selectedCollection;
  DeskDoorNoteItem? _selectedDoorNote;
  bool _loadingDetail = false;
  int _detailSessionId = 0;
  int _detailLoadSeq = 0;

  bool _isSplitViewport(BuildContext context, [double? paneWidth]) {
    if (MediaQuery.sizeOf(context).width < PsyberTheme.desktopBreakpoint) {
      return false;
    }
    return paneWidth == null || paneWidth >= 640;
  }

  void _clearNoteSelection() {
    _detailLoadSeq += 1;
    setState(() {
      _selectedNote = null;
      _creatingNewNote = false;
      _loadingDetail = false;
    });
  }

  int _normalizeInitialTab(int raw) {
    if (widget.scope == DrawerDisplayScope.residentOnly) return 3;
    if (widget.scope == DrawerDisplayScope.myOnly) {
      return raw.clamp(0, 2);
    }
    return raw == 1 ? 3 : raw.clamp(0, 3);
  }

  @override
  void initState() {
    super.initState();
    _activeTab = _normalizeInitialTab(widget.initialTab);
    widget.controller.drawerRevisionNotifier.addListener(_onDrawerUpdated);
    if (widget.scope != DrawerDisplayScope.residentOnly) {
      widget.controller.doorNotifier.addListener(_onDrawerUpdated);
    }
    unawaited(_loadAll());
  }

  @override
  void didUpdateWidget(covariant DrawerPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.scope != widget.scope) {
      if (oldWidget.scope != DrawerDisplayScope.residentOnly) {
        widget.controller.doorNotifier.removeListener(_onDrawerUpdated);
      }
      if (widget.scope != DrawerDisplayScope.residentOnly) {
        widget.controller.doorNotifier.addListener(_onDrawerUpdated);
      }
      unawaited(_loadAll(silent: true));
    }
    if (widget.requestedTab != null &&
        widget.requestedTabSeq != oldWidget.requestedTabSeq) {
      final target = _normalizeInitialTab(widget.requestedTab!);
      if (_activeTab != target) {
        setState(() => _activeTab = target);
      }
    }
  }

  @override
  void dispose() {
    widget.controller.drawerRevisionNotifier.removeListener(_onDrawerUpdated);
    if (widget.scope != DrawerDisplayScope.residentOnly) {
      widget.controller.doorNotifier.removeListener(_onDrawerUpdated);
    }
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
      final needMyData = widget.scope != DrawerDisplayScope.residentOnly;
      final needResidentData = widget.scope != DrawerDisplayScope.myOnly;
      final results = await Future.wait<dynamic>([
        if (needMyData)
          widget.controller.listMyDrawerNotes()
        else
          Future<List<UserDrawerNoteSummary>>.value(const <UserDrawerNoteSummary>[]),
        if (needMyData)
          widget.controller.listMyCollections(kind: _collectionKindFilter)
        else
          Future<List<UserCollectionItem>>.value(const <UserCollectionItem>[]),
        if (needResidentData)
          widget.controller.listResidentDrawer()
        else
          Future<List<ResidentDrawerEntrySummary>>.value(
            const <ResidentDrawerEntrySummary>[],
          ),
        if (needResidentData)
          widget.controller.listDrawerRequests()
        else
          Future<DrawerRequestsBundle>.value(const DrawerRequestsBundle()),
        if (needMyData)
          widget.controller
              .loadDeskOverview()
              .catchError((_) => const DeskOverview())
        else
          Future<DeskOverview>.value(const DeskOverview()),
      ]);
      if (!mounted) return;
      final nextNotes = results[0] as List<UserDrawerNoteSummary>;
      final nextCollections = results[1] as List<UserCollectionItem>;
      final deskOverview = results[4] as DeskOverview;
      UserDrawerNoteSummary? updatedSelection;
      setState(() {
        _myNotes = nextNotes;
        _collections = nextCollections;
        _residentEntries = results[2] as List<ResidentDrawerEntrySummary>;
        _requests = results[3] as DrawerRequestsBundle;
        _doorNotes = deskOverview.doorNotes;
        _loading = false;
        _error = null;
        if (_selectedNote != null) {
          final matched = nextNotes
              .where((n) => n.id == _selectedNote!.id)
              .toList(growable: false);
          if (matched.isEmpty) {
            _selectedNote = null;
          } else {
            final m = matched.first;
            if (m.updatedAt != _selectedNote!.updatedAt ||
                m.capsuleState != _selectedNote!.capsuleState) {
              updatedSelection = m;
            }
          }
        }
        if (_selectedCollection != null) {
          final matched = nextCollections
              .where((c) => c.id == _selectedCollection!.id)
              .toList(growable: false);
          _selectedCollection = matched.isEmpty ? null : matched.first;
        }
        if (_selectedDoorNote != null) {
          final matched = deskOverview.doorNotes
              .where((n) => n.id == _selectedDoorNote!.id)
              .toList(growable: false);
          _selectedDoorNote = matched.isEmpty ? null : matched.first;
        }
      });
      if (updatedSelection != null) {
        final targetId = updatedSelection!.id;
        final seqAtStart = _detailLoadSeq;
        unawaited(
          widget.controller.loadMyDrawerNote(targetId).then((refreshed) {
            if (!mounted ||
                refreshed == null ||
                seqAtStart != _detailLoadSeq ||
                _selectedNote?.id != targetId) {
              return;
            }
            setState(() => _selectedNote = refreshed);
          }).catchError((_) {}),
        );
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
        _error = '读取抽屉失败，请稍后重试';
      });
    }
  }

  Future<void> _openMyNoteSheet({String? noteId}) async {
    final useSplit = _isSplitViewport(context);
    final reqSeq = ++_detailLoadSeq;
    if (useSplit && noteId == null) {
      setState(() {
        _creatingNewNote = true;
        _selectedNote = null;
        _loadingDetail = false;
        _detailSessionId += 1;
      });
      return;
    }

    if (useSplit && noteId != null) {
      setState(() {
        _loadingDetail = true;
        _creatingNewNote = false;
      });
    }

    UserDrawerNoteDetail? detail;
    if (noteId != null) {
      try {
        detail = await widget.controller.loadMyDrawerNote(noteId);
      } catch (e) {
        if (!mounted || reqSeq != _detailLoadSeq) return;
        if (useSplit) setState(() => _loadingDetail = false);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('打开失败：$e')));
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

  Widget _buildNotesDetailPane(BuildContext context) {
    final colors = context.colors;
    if (_loadingDetail) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_creatingNewNote) {
      return _MyDrawerNoteSheet(
        key: ValueKey('drawer_inline_new_$_detailSessionId'),
        controller: widget.controller,
        initialDetail: null,
        imagePicker: widget.imagePicker,
        inline: true,
        onClose: _clearNoteSelection,
        onSavedDetail: (saved) {
          setState(() {
            _creatingNewNote = false;
            _selectedNote = saved;
            _detailSessionId += 1;
          });
        },
        onChanged: () => unawaited(_loadAll(silent: true)),
      );
    }
    if (_selectedNote != null) {
      return _MyDrawerNoteSheet(
        key: ValueKey('drawer_inline_${_selectedNote!.id}_$_detailSessionId'),
        controller: widget.controller,
        initialDetail: _selectedNote,
        imagePicker: widget.imagePicker,
        inline: true,
        onClose: _clearNoteSelection,
        onSavedDetail: (saved) {
          setState(() => _selectedNote = saved);
        },
        onChanged: () => unawaited(_loadAll(silent: true)),
      );
    }
    return Center(
      key: const Key('drawer_detail_empty_state'),
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(PhosphorIconsLight.notebook, size: 32, color: colors.inkFaint),
            const SizedBox(height: 12),
            Text(
              '从左侧打开一条随手记，或写一笔收进自己的抽屉',
              textAlign: TextAlign.center,
              style: PsyberTheme.editorialSerif.copyWith(
                fontSize: 15,
                color: colors.inkQuiet,
              ),
            ),
            const SizedBox(height: 14),
            OutlinedButton.icon(
              onPressed: () => unawaited(_openMyNoteSheet()),
              icon: const Icon(PhosphorIconsLight.notePencil, size: 15),
              label: const Text('记一笔'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildCollectionDetailPane(BuildContext context) {
    final colors = context.colors;
    final item = _selectedCollection;
    if (item == null) {
      return Center(
        key: const Key('drawer_collection_empty_state'),
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(PhosphorIconsLight.bookmarkSimple, size: 32, color: colors.inkFaint),
              const SizedBox(height: 12),
              Text(
                '从左侧点选一条私藏，展开阅读与批注',
                textAlign: TextAlign.center,
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 15,
                  color: colors.inkQuiet,
                ),
              ),
            ],
          ),
        ),
      );
    }
    return Align(
      key: const Key('drawer_collection_detail_pane'),
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 680),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(28, 14, 56, 32),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: colors.thresholdAmberSoft,
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      item.kindLabel,
                      style: TextStyle(fontSize: 11, color: colors.thresholdAmber),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      (item.title != null && item.title!.isNotEmpty)
                          ? item.title!
                          : '私藏摘录',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 18,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  IconButton(
                    tooltip: '关闭',
                    onPressed: () => setState(() => _selectedCollection = null),
                    icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                  ),
                ],
              ),
              const SizedBox(height: 14),
              if (item.excerpt.isNotEmpty)
                Container(
                  padding: const EdgeInsets.all(16),
                  decoration: BoxDecoration(
                    color: colors.slipPaper,
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: colors.hairlineWarm),
                  ),
                  child: SelectableText(
                    item.excerpt,
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 15,
                      height: 1.75,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
              if (item.mediaUrl != null && item.mediaUrl!.isNotEmpty) ...[
                const SizedBox(height: 12),
                _buildCollectionMediaDetailWidget(item, colors, isSheet: false),
              ],
              if (item.note.isNotEmpty) ...[
                const SizedBox(height: 14),
                Container(
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: colors.letterSurface,
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: colors.hairline),
                  ),
                  child: Text(
                    '批注：${item.note}',
                    style: TextStyle(fontSize: 13, height: 1.55, color: colors.inkQuiet),
                  ),
                ),
              ],
              const SizedBox(height: 16),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  OutlinedButton.icon(
                    onPressed: () => unawaited(_editCollectionNote(item)),
                    icon: const Icon(PhosphorIconsLight.pencilSimple, size: 15),
                    label: const Text('修改批注'),
                  ),
                  if (_canSaveCollectionMedia(item))
                    _buildSaveMediaButton(item, context),
                  TextButton.icon(
                    onPressed: () async {
                      await widget.controller.deleteMyCollection(item.id);
                      if (mounted) {
                        setState(() => _selectedCollection = null);
                        unawaited(_loadAll(silent: true));
                      }
                    },
                    icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                    label: Text('移除私藏', style: TextStyle(color: colors.dangerInk)),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  MediaActionTarget _buildCollectionMediaTarget(
    UserCollectionItem item,
    ConnectionProfile profile,
  ) {
    final kind = switch (item.kind) {
      'voice' => MediaActionKind.voice,
      'video' => MediaActionKind.video,
      _ => MediaActionKind.image,
    };
    final rawRef = item.mediaUrl ?? '';
    final hash = (item.mediaHash != null && item.mediaHash!.isNotEmpty)
        ? item.mediaHash
        : extractMediaHashFromRef(rawRef);
    return MediaActionTarget(
      kind: kind,
      mediaUrl: profile.resolveMediaUrl(rawRef),
      mediaHash: hash,
      title: item.title,
      excerpt: item.excerpt,
      sourceEventId: item.sourceEventId,
      sourceSessionId: item.sourceSessionId,
      sourceAuthor: item.sourceAuthor,
      sourceCreatedAt: item.sourceCreatedAt,
    );
  }

  bool _canSaveCollectionMedia(UserCollectionItem item) {
    return item.mediaUrl != null &&
        item.mediaUrl!.isNotEmpty &&
        widget.controller.profileNotifier.value != null &&
        DesktopMediaBridge.supportsSaveMedia;
  }

  Widget _buildSaveMediaButton(UserCollectionItem item, BuildContext actionCtx) {
    final profile = widget.controller.profileNotifier.value!;
    final isDesktop = defaultTargetPlatform == TargetPlatform.macOS ||
        defaultTargetPlatform == TargetPlatform.windows ||
        defaultTargetPlatform == TargetPlatform.linux;
    final label = isDesktop
        ? '保存到「下载」'
        : (item.kind == 'voice' ? '存到文件 / 分享' : '保存到相册');
    return OutlinedButton.icon(
      onPressed: () => unawaited(
        performSaveMedia(
          actionCtx,
          profile: profile,
          target: _buildCollectionMediaTarget(item, profile),
        ),
      ),
      icon: const Icon(PhosphorIconsLight.downloadSimple, size: 15),
      label: Text(label),
    );
  }

  Widget _buildCollectionMediaDetailWidget(
    UserCollectionItem item,
    PsyberColors colors, {
    required bool isSheet,
  }) {
    final mediaUrl = item.mediaUrl;
    if (mediaUrl == null || mediaUrl.isEmpty) return const SizedBox.shrink();
    final profile = widget.controller.profileNotifier.value;
    final hash = (item.mediaHash != null && item.mediaHash!.isNotEmpty)
        ? item.mediaHash
        : extractMediaHashFromRef(mediaUrl);
    final surface = isSheet ? colors.mineralCanvas : colors.letterSurface;

    if (item.kind == 'voice') {
      if (profile != null && hash != null && hash.isNotEmpty) {
        return Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color: surface,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: colors.hairline),
          ),
          child: VoiceTile(
            voiceClip: VoiceClipInfo(mediaHash: hash, durationSec: 0),
            profile: profile,
            foregroundColor: colors.inkDeep,
            mediaTarget: _buildCollectionMediaTarget(item, profile),
          ),
        );
      }
      return Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        decoration: BoxDecoration(
          color: surface,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: colors.hairline),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(PhosphorIconsLight.waveform, size: 16, color: colors.accent),
            const SizedBox(width: 8),
            Text(
              '语音收藏已留档',
              style: TextStyle(fontSize: 13, color: colors.inkQuiet),
            ),
          ],
        ),
      );
    }

    if (item.kind == 'video') {
      if (profile != null && hash != null && hash.isNotEmpty) {
        return Align(
          alignment: Alignment.centerLeft,
          child: VideoTile(
            videoClip: VideoClipInfo(
              durationSec: 0,
              frameHashes: const <String>[],
              mediaHash: hash,
            ),
            profile: profile,
            mediaTarget: _buildCollectionMediaTarget(item, profile),
          ),
        );
      }
      return Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        decoration: BoxDecoration(
          color: surface,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: colors.hairline),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(PhosphorIconsLight.filmStrip, size: 16, color: colors.accent),
            const SizedBox(width: 8),
            Text(
              '视频收藏已留档',
              style: TextStyle(fontSize: 13, color: colors.inkQuiet),
            ),
          ],
        ),
      );
    }

    return SpaceImageStrip(
      profile: profile,
      imageRefs: <String>[mediaUrl],
      thumbSize: 136,
    );
  }

  Future<void> _openCollectionDetailSheet(UserCollectionItem item) async {
    final colors = context.colors;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      elevation: 0,
      shape: const RoundedRectangleBorder(),
      builder: (sheetCtx) => Container(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(sheetCtx).height * 0.85,
        ),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
          border: Border.all(color: colors.hairline),
        ),
        child: SafeArea(
          top: false,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                      decoration: BoxDecoration(
                        color: colors.thresholdAmberSoft,
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: Text(
                        item.kindLabel,
                        style: TextStyle(fontSize: 11, color: colors.thresholdAmber),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        (item.title != null && item.title!.isNotEmpty)
                            ? item.title!
                            : '私藏摘录',
                        style: PsyberTheme.editorialSerif.copyWith(
                          fontSize: 17,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    IconButton(
                      tooltip: '关闭',
                      onPressed: () => Navigator.of(sheetCtx).pop(),
                      icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                if (item.excerpt.isNotEmpty)
                  Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: colors.slipPaper,
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: colors.hairlineWarm),
                    ),
                    child: SelectableText(
                      item.excerpt,
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 14.5,
                        height: 1.75,
                        color: colors.inkDeep,
                      ),
                    ),
                  ),
                if (item.mediaUrl != null && item.mediaUrl!.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  _buildCollectionMediaDetailWidget(item, colors, isSheet: true),
                ],
                if (item.note.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: colors.mineralCanvas.withValues(alpha: 0.7),
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: Text(
                      '批注：${item.note}',
                      style: TextStyle(fontSize: 13, height: 1.55, color: colors.inkQuiet),
                    ),
                  ),
                ],
                const SizedBox(height: 10),
                Align(
                  alignment: Alignment.centerRight,
                  child: Text(
                    _formatShortTime(item.sourceCreatedAt ?? item.createdAt),
                    style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                  ),
                ),
                const SizedBox(height: 12),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    OutlinedButton.icon(
                      onPressed: () {
                        Navigator.of(sheetCtx).pop();
                        unawaited(_editCollectionNote(item));
                      },
                      icon: const Icon(PhosphorIconsLight.pencilSimple, size: 15),
                      label: const Text('修改批注'),
                    ),
                    if (_canSaveCollectionMedia(item))
                      _buildSaveMediaButton(item, context),
                    TextButton.icon(
                      onPressed: () async {
                        Navigator.of(sheetCtx).pop();
                        await widget.controller.deleteMyCollection(item.id);
                        if (mounted) {
                          if (_selectedCollection?.id == item.id) {
                            setState(() => _selectedCollection = null);
                          }
                          unawaited(_loadAll(silent: true));
                        }
                      },
                      icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                      label: Text('移除私藏', style: TextStyle(color: colors.dangerInk)),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildDoorNoteDetailPane(BuildContext context, String residentName) {
    final colors = context.colors;
    final note = _selectedDoorNote;
    if (note == null) {
      return Center(
        key: const Key('drawer_door_note_empty_state'),
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(PhosphorIconsLight.envelopeSimple, size: 32, color: colors.inkFaint),
              const SizedBox(height: 12),
              Text(
                '从左侧点选一张门缝纸条，展开细读',
                textAlign: TextAlign.center,
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 15,
                  color: colors.inkQuiet,
                ),
              ),
            ],
          ),
        ),
      );
    }
    final isFromUser = note.role == 'user';
    final isPending = isFromUser
        ? note.readByResident != true
        : note.openedAt == null;
    final statusLabel = isFromUser
        ? (note.readByResident == true ? '对方已读' : '留在门缝下')
        : (note.openedAt != null ? '已拆阅' : '未拆阅');
    return Align(
      key: const Key('drawer_door_note_detail_pane'),
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 680),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(28, 14, 56, 32),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Icon(
                    PhosphorIconsLight.envelopeSimple,
                    size: 17,
                    color: isPending ? colors.thresholdAmber : colors.inkQuiet,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      isFromUser ? '你塞进门缝的纸条' : '$residentName留给你的纸条',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 17,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: isPending
                          ? colors.thresholdAmberSoft
                          : colors.hairline.withValues(alpha: 0.45),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      statusLabel,
                      style: TextStyle(
                        fontSize: 11,
                        color: isPending ? colors.thresholdAmber : colors.inkQuiet,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: '关闭',
                    onPressed: () => setState(() => _selectedDoorNote = null),
                    icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                  ),
                ],
              ),
              const SizedBox(height: 14),
              Container(
                padding: const EdgeInsets.all(18),
                decoration: BoxDecoration(
                  color: colors.slipPaper,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(
                    color: isPending
                        ? colors.thresholdAmber.withValues(alpha: 0.45)
                        : colors.hairlineWarm,
                  ),
                ),
                child: SelectableText(
                  note.content,
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: 15,
                    height: 1.8,
                    color: colors.inkDeep,
                  ),
                ),
              ),
              const SizedBox(height: 12),
              Align(
                alignment: Alignment.centerRight,
                child: Text(
                  _formatShortTime(note.createdAt),
                  style: TextStyle(
                    fontSize: 11.5,
                    fontFeatures: PsyberTheme.tabularFigures,
                    color: colors.inkFaint,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<int?> _markResidentDoorNoteOpenedIfNeeded(DeskDoorNoteItem note) async {
    if (note.role != 'assistant') return note.openedAt;
    if (note.openedAt != null) return note.openedAt;
    final openedAt = await widget.controller.openDoorNote(note.id);
    if (openedAt == null) return null;
    if (!mounted) return openedAt;
    final updated = DeskDoorNoteItem(
      id: note.id,
      role: note.role,
      content: note.content,
      createdAt: note.createdAt,
      openedAt: openedAt,
      readByResident: note.readByResident,
    );
    setState(() {
      _doorNotes = _doorNotes
          .map((item) => item.id == note.id ? updated : item)
          .toList(growable: false);
      if (_selectedDoorNote?.id == note.id) {
        _selectedDoorNote = updated;
      }
    });
    return openedAt;
  }

  Future<void> _openDoorNoteDetailSheet(
    DeskDoorNoteItem note,
    String residentName,
  ) async {
    final colors = context.colors;
    final isFromUser = note.role == 'user';
    int? currentOpenedAt = note.openedAt;
    var sheetAlive = true;
    StateSetter? setSheetState;
    unawaited(
      _markResidentDoorNoteOpenedIfNeeded(note).then((openedAt) {
        if (openedAt == null) return;
        currentOpenedAt = openedAt;
        if (sheetAlive && setSheetState != null) {
          setSheetState!(() {});
        }
      }),
    );
    try {
      await showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        backgroundColor: Colors.transparent,
        elevation: 0,
        shape: const RoundedRectangleBorder(),
        builder: (sheetCtx) => StatefulBuilder(
          builder: (sheetCtx, setModalState) {
            setSheetState = setModalState;
            final isPending = isFromUser
                ? note.readByResident != true
                : currentOpenedAt == null;
            final statusLabel = isFromUser
                ? (note.readByResident == true ? '对方已读' : '留在门缝下')
                : (currentOpenedAt != null ? '已拆阅' : '未拆阅');
            return Container(
              constraints: BoxConstraints(
                maxHeight: MediaQuery.sizeOf(sheetCtx).height * 0.82,
              ),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
                border: Border.all(color: colors.hairline),
              ),
              child: SafeArea(
                top: false,
                child: SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          Icon(
                            PhosphorIconsLight.envelopeSimple,
                            size: 16,
                            color: isPending ? colors.thresholdAmber : colors.inkQuiet,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              isFromUser ? '你塞进门缝的纸条' : '$residentName留给你的纸条',
                              style: PsyberTheme.editorialSerif.copyWith(
                                fontSize: 16,
                                fontWeight: FontWeight.w600,
                                color: colors.inkDeep,
                              ),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          const SizedBox(width: 8),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                            decoration: BoxDecoration(
                              color: isPending
                                  ? colors.thresholdAmberSoft
                                  : colors.hairline.withValues(alpha: 0.45),
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Text(
                              statusLabel,
                              style: TextStyle(
                                fontSize: 11,
                                color: isPending ? colors.thresholdAmber : colors.inkQuiet,
                              ),
                            ),
                          ),
                          IconButton(
                            tooltip: '关闭',
                            onPressed: () => Navigator.of(sheetCtx).pop(),
                            icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      Container(
                        padding: const EdgeInsets.all(16),
                        decoration: BoxDecoration(
                          color: colors.slipPaper,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(
                            color: isPending
                                ? colors.thresholdAmber.withValues(alpha: 0.45)
                                : colors.hairlineWarm,
                          ),
                        ),
                        child: SelectableText(
                          note.content,
                          style: PsyberTheme.editorialSerif.copyWith(
                            fontSize: 14.5,
                            height: 1.78,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      const SizedBox(height: 10),
                      Align(
                        alignment: Alignment.centerRight,
                        child: Text(
                          _formatShortTime(note.createdAt),
                          style: TextStyle(
                            fontSize: 11.5,
                            fontFeatures: PsyberTheme.tabularFigures,
                            color: colors.inkFaint,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            );
          },
        ),
      );
    } finally {
      sheetAlive = false;
      setSheetState = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
    final isScoped = widget.scope != DrawerDisplayScope.all;
    final leftHeaderPad =
        (!isScoped && widget.isWide && widget.desktopSidebarCollapsed)
            ? (isMacOs ? 120.0 : 56.0)
            : 16.0;
    final rightHeaderPad = (!isScoped && widget.isWide) ? 56.0 : 16.0;
    final residentName = widget.controller.identityNotifier.value.residentSubject;
    final pendingIncoming = _requests.incoming.where((r) => r.isPending).toList(growable: false);
    final effectiveTab = widget.scope == DrawerDisplayScope.residentOnly
        ? 3
        : (widget.scope == DrawerDisplayScope.myOnly ? _activeTab.clamp(0, 2) : _activeTab);
    final newNoteBtn = effectiveTab == 0
        ? Material(
            color: colors.celadonWash,
            borderRadius: BorderRadius.circular(18),
            child: InkWell(
              key: const Key('drawer_new_note_btn'),
              borderRadius: BorderRadius.circular(18),
              onTap: () => unawaited(_openMyNoteSheet()),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(PhosphorIconsLight.notePencil, size: 15, color: colors.inkDeep),
                    const SizedBox(width: 5),
                    Text(
                      '记一笔',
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
          )
        : const SizedBox.shrink();

    final contentColumn = LayoutBuilder(
      builder: (context, constraints) {
        final isSplit = _isSplitViewport(context, constraints.maxWidth);
        final unreadIncomingDoorNotes = _doorNotes
            .where((n) => n.role == 'assistant' && n.openedAt == null)
            .length;
        final mobileResidentLabel =
            residentName.runes.length <= 4 ? '$residentName的' : 'TA的';
        final segmentNotes = _SegmentButton(
          key: const Key('drawer_subtab_notes'),
          label: isSplit ? '随手记 (${_myNotes.length})' : '随手记',
          icon: PhosphorIconsLight.notebook,
          showIcon: isSplit,
          selected: effectiveTab == 0,
          compact: isSplit,
          onTap: () => setState(() => _activeTab = 0),
        );
        final segmentCollections = _SegmentButton(
          key: const Key('drawer_subtab_collections'),
          label: isSplit ? '私藏匣 (${_collections.length})' : '私藏匣',
          icon: PhosphorIconsLight.bookmarkSimple,
          showIcon: isSplit,
          selected: effectiveTab == 1,
          compact: isSplit,
          onTap: () => setState(() => _activeTab = 1),
        );
        final segmentDoorNotes = _SegmentButton(
          key: const Key('drawer_subtab_door_notes'),
          label: isSplit ? '门缝纸条 (${_doorNotes.length})' : '纸条',
          icon: PhosphorIconsLight.envelopeSimple,
          showIcon: isSplit,
          selected: effectiveTab == 2,
          compact: isSplit,
          badgeCount: unreadIncomingDoorNotes,
          dotOnly: !isSplit,
          onTap: () => setState(() => _activeTab = 2),
        );
        final segmentResident = _SegmentButton(
          key: const Key('drawer_tab_resident'),
          label: isSplit ? '$residentName的抽屉' : mobileResidentLabel,
          icon: PhosphorIconsLight.seal,
          showIcon: isSplit,
          selected: effectiveTab == 3,
          compact: isSplit,
          badgeCount: pendingIncoming.length,
          dotOnly: !isSplit,
          onTap: () => setState(() => _activeTab = 3),
        );
        final scopeSubtitle = switch (widget.scope) {
          DrawerDisplayScope.myOnly => '仅自己可见的私密格子',
          DrawerDisplayScope.residentOnly => '露标题清单与双向查阅请求',
          DrawerDisplayScope.all => '各自收着的私密格子',
        };
        final headerBar = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (widget.embedded)
              Padding(
                padding: EdgeInsets.fromLTRB(
                  leftHeaderPad,
                  (isSplit && !isScoped) ? 16 : 8,
                  rightHeaderPad,
                  (isSplit && !isScoped) ? 8 : 6,
                ),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 30),
                  child: Row(
                    children: [
                      Expanded(
                        child: (isSplit && !isScoped)
                            ? Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    '抽屉',
                                    style: PsyberTheme.editorialSerif.copyWith(
                                      fontSize: 20,
                                      fontWeight: FontWeight.w600,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    scopeSubtitle,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.inkQuiet,
                                    ),
                                  ),
                                ],
                              )
                            : Text(
                                scopeSubtitle,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: colors.inkQuiet,
                                ),
                              ),
                      ),
                      newNoteBtn,
                    ],
                  ),
                ),
              ),
            if (widget.scope != DrawerDisplayScope.residentOnly)
              Padding(
                padding: EdgeInsets.fromLTRB(
                  isSplit ? leftHeaderPad : 16,
                  2,
                  16,
                  10,
                ),
                child: Container(
                  padding: const EdgeInsets.all(3),
                  decoration: BoxDecoration(
                    color: colors.celadonWash,
                    borderRadius: BorderRadius.circular(11),
                  ),
                  child: isSplit
                      ? Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            segmentNotes,
                            const SizedBox(width: 2),
                            segmentCollections,
                            const SizedBox(width: 2),
                            segmentDoorNotes,
                            if (widget.scope == DrawerDisplayScope.all) ...[
                              const SizedBox(width: 2),
                              segmentResident,
                            ],
                          ],
                        )
                      : Row(
                          children: [
                            Expanded(child: segmentNotes),
                            const SizedBox(width: 2),
                            Expanded(child: segmentCollections),
                            const SizedBox(width: 2),
                            Expanded(child: segmentDoorNotes),
                            if (widget.scope == DrawerDisplayScope.all) ...[
                              const SizedBox(width: 2),
                              Expanded(child: segmentResident),
                            ],
                          ],
                        ),
                ),
              ),
          ],
        );

        Widget mainBody;
        if (_loading) {
          mainBody = const Center(child: CircularProgressIndicator(strokeWidth: 2));
        } else if (_error != null) {
          mainBody = Center(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                const SizedBox(height: 10),
                TextButton(onPressed: _loadAll, child: const Text('重试')),
              ],
            ),
          );
        } else if (effectiveTab == 3) {
          mainBody = Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 820),
              child: _buildResidentDrawer(context, residentName, pendingIncoming),
            ),
          );
        } else if (isSplit) {
          final leftWidth = constraints.maxWidth >= 960 ? 356.0 : 304.0;
          mainBody = Row(
            children: [
              SizedBox(
                width: leftWidth,
                child: effectiveTab == 2
                    ? _buildDoorNotesView(context, residentName, isSplit: true)
                    : _buildMyDrawer(context, isSplit: true),
              ),
              VerticalDivider(width: 1, thickness: 1, color: colors.hairline),
              Expanded(
                child: KeyedSubtree(
                  key: const Key('drawer_master_detail_pane'),
                  child: effectiveTab == 0
                      ? _buildNotesDetailPane(context)
                      : effectiveTab == 1
                          ? _buildCollectionDetailPane(context)
                          : _buildDoorNoteDetailPane(context, residentName),
                ),
              ),
            ],
          );
        } else if (effectiveTab == 2) {
          mainBody = Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 820),
              child: _buildDoorNotesView(context, residentName, isSplit: false),
            ),
          );
        } else {
          mainBody = Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 820),
              child: _buildMyDrawer(context, isSplit: false),
            ),
          );
        }

        if (isSplit) {
          return Column(
            children: [
              headerBar,
              Divider(height: 1, thickness: 1, color: colors.hairline),
              Expanded(child: mainBody),
            ],
          );
        }

        return Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 820),
            child: Column(
              children: [
                headerBar,
                Expanded(child: mainBody),
              ],
            ),
          ),
        );
      },
    );

    if (widget.embedded) {
      return ColoredBox(color: colors.mineralCanvas, child: contentColumn);
    }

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
          if (_activeTab == 0)
            Padding(
              padding: const EdgeInsets.only(right: 12),
              child: newNoteBtn,
            ),
        ],
      ),
      body: contentColumn,
    );
  }

  Widget _buildMyDrawer(BuildContext context, {required bool isSplit}) {
    final colors = context.colors;
    return RefreshIndicator(
      onRefresh: () => _loadAll(silent: true),
      child: ListView(
        padding: EdgeInsets.fromLTRB(16, 4, 16, 36 + widget.bottomClearance),
        children: [
          if (_activeTab == 0) ...[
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
                    color: isSplit &&
                            !_creatingNewNote &&
                            _selectedNote?.id == note.id
                        ? colors.userBubble
                        : (note.isCapsuleConcealed
                            ? colors.slipPaper
                            : colors.letterSurface),
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(
                      color: isSplit &&
                              !_creatingNewNote &&
                              _selectedNote?.id == note.id
                          ? colors.accentBorder
                          : (note.isCapsuleReady
                              ? colors.thresholdAmber.withValues(alpha: 0.55)
                              : colors.hairline.withValues(alpha: 0.8)),
                    ),
                  ),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(12),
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
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                for (final entry in const <(String?, String)>[
                  (null, '全部'),
                  ('quote', '原话'),
                  ('share', '分享卡'),
                  ('image', '图片'),
                  ('voice', '语音'),
                  ('video', '视频'),
                  ('hub_note', '架子批注'),
                ])
                  FilterChip(
                    label: Text(entry.$2),
                    visualDensity: VisualDensity.compact,
                    materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    selected: _collectionKindFilter == entry.$1,
                    onSelected: (_) {
                      setState(() => _collectionKindFilter = entry.$1);
                      unawaited(_loadAll(silent: true));
                    },
                  ),
              ],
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
                  decoration: BoxDecoration(
                    color: isSplit && _selectedCollection?.id == item.id
                        ? colors.userBubble
                        : colors.slipPaper,
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(
                      color: isSplit && _selectedCollection?.id == item.id
                          ? colors.accentBorder
                          : colors.hairlineWarm.withValues(alpha: 0.85),
                    ),
                  ),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(12),
                    onTap: isSplit
                        ? () => setState(() => _selectedCollection = item)
                        : () => unawaited(_openCollectionDetailSheet(item)),
                    child: Padding(
                      padding: const EdgeInsets.all(14),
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
                          maxLines: 3,
                          overflow: TextOverflow.ellipsis,
                          style: PsyberTheme.editorialSerif.copyWith(
                            fontSize: 13.5,
                            height: 1.55,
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
                        else if (item.kind == 'video')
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
                                Icon(PhosphorIconsLight.filmStrip, size: 15, color: colors.accent),
                                const SizedBox(width: 6),
                                Text(
                                  '视频收藏已留档',
                                  style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                                ),
                              ],
                            ),
                          )
                        else
                          SpaceImageStrip(
                            profile: widget.controller.profileNotifier.value,
                            imageRefs: <String>[item.mediaUrl!],
                            thumbSize: 56,
                          ),
                      ],
                      if (item.note.isNotEmpty) ...[
                        const SizedBox(height: 8),
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                          decoration: BoxDecoration(
                            color: colors.mineralCanvas.withValues(alpha: 0.7),
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: Text(
                            '批注：${item.note}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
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
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildDoorNotesView(
    BuildContext context,
    String residentName, {
    required bool isSplit,
  }) {
    final colors = context.colors;
    return RefreshIndicator(
      onRefresh: () => _loadAll(silent: true),
      child: ListView(
        key: const Key('drawer_door_notes_list'),
        padding: EdgeInsets.fromLTRB(16, isSplit ? 10 : 4, 16, 36 + widget.bottomClearance),
        children: [
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: Row(
              children: [
                Icon(
                  PhosphorIconsLight.envelopeSimple,
                  size: 15,
                  color: colors.inkQuiet,
                ),
                const SizedBox(width: 6),
                Text(
                  '门缝纸条',
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkQuiet,
                    letterSpacing: 0.3,
                  ),
                ),
                const Spacer(),
                if (_doorNotes.isNotEmpty)
                  Text(
                    '${_doorNotes.length} 张',
                    style: TextStyle(
                      fontSize: 11.5,
                      fontFeatures: PsyberTheme.tabularFigures,
                      color: colors.inkFaint,
                    ),
                  ),
              ],
            ),
          ),
          if (_doorNotes.isEmpty)
            Container(
              padding: const EdgeInsets.all(22),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(color: colors.hairline),
              ),
              child: Column(
                children: [
                  Icon(
                    PhosphorIconsLight.envelopeSimple,
                    size: 28,
                    color: colors.inkFaint,
                  ),
                  const SizedBox(height: 10),
                  Text(
                    '门缝下还没有纸条',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    '门关着时从门缝塞进来的纸条，和$residentName留给你的字句，都会安安静静收在这里。',
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.55,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
              ),
            )
          else
            for (final note in _doorNotes)
              Builder(
                builder: (context) {
                  final isFromUser = note.role == 'user';
                  final isPending = isFromUser
                      ? note.readByResident != true
                      : note.openedAt == null;
                  final isSelected = isSplit && _selectedDoorNote?.id == note.id;
                  final statusLabel = isFromUser
                      ? (note.readByResident == true ? '对方已读' : '留在门缝下')
                      : (note.openedAt != null ? '已拆阅' : '未拆阅');
                  return Container(
                    key: Key('drawer_door_note_${note.id}'),
                    margin: const EdgeInsets.only(bottom: 10),
                    decoration: BoxDecoration(
                      color: isSelected ? colors.userBubble : colors.slipPaper,
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(
                        color: isSelected
                            ? colors.accentBorder
                            : isPending
                                ? colors.thresholdAmber.withValues(alpha: 0.45)
                                : colors.hairlineWarm.withValues(alpha: 0.85),
                      ),
                    ),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(12),
                      onTap: isSplit
                          ? () {
                              setState(() => _selectedDoorNote = note);
                              unawaited(_markResidentDoorNoteOpenedIfNeeded(note));
                            }
                          : () => unawaited(_openDoorNoteDetailSheet(note, residentName)),
                      child: Padding(
                        padding: const EdgeInsets.all(14),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                Icon(
                                  PhosphorIconsLight.envelopeSimple,
                                  size: 14.5,
                                  color: isPending
                                      ? colors.thresholdAmber
                                      : colors.inkQuiet,
                                ),
                                const SizedBox(width: 6),
                                Expanded(
                                  child: Text(
                                    isFromUser
                                        ? '你塞进门缝的纸条'
                                        : '$residentName留给你的纸条',
                                    style: TextStyle(
                                      fontSize: 12,
                                      fontWeight: FontWeight.w500,
                                      color: colors.inkQuiet,
                                    ),
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ),
                                const SizedBox(width: 8),
                                Container(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 7,
                                    vertical: 2,
                                  ),
                                  decoration: BoxDecoration(
                                    color: isPending
                                        ? colors.thresholdAmberSoft
                                        : colors.hairline.withValues(alpha: 0.45),
                                    borderRadius: BorderRadius.circular(8),
                                  ),
                                  child: Text(
                                    statusLabel,
                                    style: TextStyle(
                                      fontSize: 10.5,
                                      color: isPending
                                          ? colors.thresholdAmber
                                          : colors.inkQuiet,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                            const SizedBox(height: 6),
                            Text(
                              note.content,
                              maxLines: 3,
                              overflow: TextOverflow.ellipsis,
                              style: PsyberTheme.editorialSerif.copyWith(
                                fontSize: 13.5,
                                height: 1.55,
                                color: colors.inkDeep,
                              ),
                            ),
                            const SizedBox(height: 6),
                            Align(
                              alignment: Alignment.centerRight,
                              child: Text(
                                _formatShortTime(note.createdAt),
                                style: TextStyle(
                                  fontSize: 11,
                                  fontFeatures: PsyberTheme.tabularFigures,
                                  color: colors.inkFaint,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  );
                },
              ),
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
        padding: EdgeInsets.fromLTRB(16, 4, 16, 36 + widget.bottomClearance),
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
    super.key,
    required this.controller,
    required this.initialDetail,
    this.imagePicker,
    required this.onChanged,
    this.inline = false,
    this.onClose,
    this.onSavedDetail,
  });

  final AppController controller;
  final UserDrawerNoteDetail? initialDetail;
  final ImageFilePicker? imagePicker;
  final VoidCallback onChanged;
  final bool inline;
  final VoidCallback? onClose;
  final ValueChanged<UserDrawerNoteDetail>? onSavedDetail;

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
    _syncWritingPresence();
  }

  void _syncWritingPresence() {
    if (_editing) {
      unawaited(
        widget.controller.perceptionReporter.setInAppActivity('writing', detail: '抽屉'),
      );
    } else {
      unawaited(widget.controller.perceptionReporter.clearInAppActivity('writing'));
    }
  }

  @override
  void didUpdateWidget(covariant _MyDrawerNoteSheet oldWidget) {
    super.didUpdateWidget(oldWidget);
    final next = widget.initialDetail;
    if (next != null &&
        next != oldWidget.initialDetail &&
        !_editing &&
        !_busy) {
      _detail = next;
      _titleCtrl.text = next.title;
      _contentCtrl.text = next.content;
      _kind = next.kind;
      _visibleTitle = next.visibleTitle;
      _images = List<String>.of(next.images);
      _unlockAt = next.unlockAt;
    }
  }

  @override
  void dispose() {
    unawaited(widget.controller.perceptionReporter.clearInAppActivity('writing'));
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
          _visibleTitle = _detail!.visibleTitle;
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
    if (_busy) return;
    final title = _titleCtrl.text.trim();
    final content = _contentCtrl.text;
    if (title.isEmpty && content.trim().isEmpty) return;
    setState(() => _busy = true);
    try {
      final d = _detail;
      UserDrawerNoteDetail? saved;
      if (d == null) {
        saved = await widget.controller.createMyDrawerNote(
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
        saved = await widget.controller.updateMyDrawerNote(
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
      if (!mounted) return;
      if (widget.inline) {
        setState(() {
          if (saved != null) {
            _detail = saved;
            _titleCtrl.text = saved.title;
            _contentCtrl.text = saved.content;
            _kind = saved.kind;
            _visibleTitle = saved.visibleTitle;
            _images = List<String>.of(saved.images);
            _unlockAt = saved.unlockAt;
          }
          _editing = false;
          _busy = false;
        });
        _syncWritingPresence();
        if (saved != null) widget.onSavedDetail?.call(saved);
      } else {
        Navigator.of(context).pop();
      }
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
        widget.onSavedDetail?.call(unsealed);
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
        if (widget.inline) {
          widget.onClose?.call();
        } else {
          Navigator.of(context).pop();
        }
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
          if (widget.inline) {
            setState(() => _busy = false);
          } else {
            Navigator.of(context).pop();
          }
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
      if (mounted) {
        if (widget.inline) {
          widget.onClose?.call();
        } else {
          Navigator.of(context).pop();
        }
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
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
                  isNew ? '写进我的抽屉' : (_editing ? '编辑抽屉笔记' : d.title),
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
                onInsertRef: (ref) => insertInlineMediaRef(_contentCtrl, ref),
                onRemovedRef: (ref) =>
                    hintIfInlineMediaRetained(context, _contentCtrl.text, ref),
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

class _SegmentButton extends StatelessWidget {
  const _SegmentButton({
    super.key,
    required this.label,
    required this.icon,
    required this.selected,
    required this.onTap,
    this.showIcon = true,
    this.badgeCount = 0,
    this.dotOnly = false,
    this.compact = false,
  });

  final String label;
  final IconData icon;
  final bool selected;
  final VoidCallback onTap;
  final bool showIcon;
  final int badgeCount;
  final bool dotOnly;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(8.5),
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 140),
        curve: Curves.easeOut,
        padding: EdgeInsets.symmetric(
          vertical: 6.5,
          horizontal: compact ? 13 : 6,
        ),
        decoration: BoxDecoration(
          color: selected ? colors.letterSurface : Colors.transparent,
          borderRadius: BorderRadius.circular(8.5),
          boxShadow: selected
              ? [
                  BoxShadow(
                    color: Colors.black.withValues(
                      alpha: colors.isDark ? 0.22 : 0.05,
                    ),
                    blurRadius: 4,
                    offset: const Offset(0, 1),
                  ),
                ]
              : null,
        ),
        child: Row(
          mainAxisSize: compact ? MainAxisSize.min : MainAxisSize.max,
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            if (showIcon) ...[
              Icon(
                icon,
                size: 14.5,
                color: selected ? colors.inkDeep : colors.inkQuiet,
              ),
              const SizedBox(width: 5),
            ],
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                  fontFeatures: PsyberTheme.tabularFigures,
                  color: selected ? colors.inkDeep : colors.inkQuiet,
                ),
              ),
            ),
            if (badgeCount > 0) ...[
              SizedBox(width: dotOnly ? 4 : 5),
              if (dotOnly)
                Container(
                  width: 6,
                  height: 6,
                  decoration: BoxDecoration(
                    color: colors.thresholdAmber,
                    shape: BoxShape.circle,
                  ),
                )
              else
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 5.5, vertical: 1),
                  decoration: BoxDecoration(
                    color: colors.thresholdAmber,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    '$badgeCount',
                    style: const TextStyle(
                      fontSize: 10,
                      fontWeight: FontWeight.w600,
                      fontFeatures: PsyberTheme.tabularFigures,
                      color: Colors.white,
                    ),
                  ),
                ),
            ],
          ],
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
