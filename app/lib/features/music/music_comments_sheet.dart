import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';

/// 按 Unicode 码点安全截取前 [maxCodePoints] 个字符，避免把 Emoji 等代理对切碎成乱码。
String _takeCodePoints(String input, int maxCodePoints) {
  if (maxCodePoints <= 0 || input.isEmpty) return '';
  final runes = input.runes;
  if (runes.length <= maxCodePoints) return input;
  return String.fromCharCodes(runes.take(maxCodePoints));
}

/// 弹出单曲或播客节目的网易云评论面板（支持最热/推荐/最新、楼层回复与「和 TA 聊聊这条评论」）。
Future<void> showMusicCommentsSheet(
  BuildContext context, {
  required AppController controller,
  required String trackId,
  required String trackTitle,
  String? trackArtist,
  String resourceType = 'song',
  VoidCallback? onDiscussInChat,
}) {
  final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
  if (isWide) {
    return showDialog<void>(
      context: context,
      builder: (dialogContext) => Dialog(
        backgroundColor: context.colors.letterSurface,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        clipBehavior: Clip.antiAlias,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 560, maxHeight: 680),
          child: _MusicCommentsSheetFrame(
            controller: controller,
            trackId: trackId,
            trackTitle: trackTitle,
            trackArtist: trackArtist,
            resourceType: resourceType,
            onClose: () => Navigator.of(dialogContext).pop(),
            onDiscussInChat: () {
              Navigator.of(dialogContext).pop();
              onDiscussInChat?.call();
            },
          ),
        ),
      ),
    );
  }
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: context.colors.letterSurface,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
    ),
    builder: (sheetContext) => FractionallySizedBox(
      heightFactor: 0.86,
      child: _MusicCommentsSheetFrame(
        controller: controller,
        trackId: trackId,
        trackTitle: trackTitle,
        trackArtist: trackArtist,
        resourceType: resourceType,
        onClose: () => Navigator.of(sheetContext).pop(),
        onDiscussInChat: () {
          Navigator.of(sheetContext).pop();
          onDiscussInChat?.call();
        },
      ),
    ),
  );
}

class _MusicCommentsSheetFrame extends StatelessWidget {
  const _MusicCommentsSheetFrame({
    required this.controller,
    required this.trackId,
    required this.trackTitle,
    this.trackArtist,
    required this.resourceType,
    required this.onClose,
    this.onDiscussInChat,
  });

  final AppController controller;
  final String trackId;
  final String trackTitle;
  final String? trackArtist;
  final String resourceType;
  final VoidCallback onClose;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 14, 10, 10),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      trackTitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    if (trackArtist != null && trackArtist!.trim().isNotEmpty)
                      Text(
                        trackArtist!.trim(),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                  ],
                ),
              ),
              IconButton(
                key: const Key('music_comments_close_btn'),
                tooltip: '关闭',
                onPressed: onClose,
                icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
              ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        Expanded(
          child: MusicCommentsPanel(
            controller: controller,
            trackId: trackId,
            trackTitle: trackTitle,
            trackArtist: trackArtist,
            resourceType: resourceType,
            onDiscussInChat: onDiscussInChat,
          ),
        ),
      ],
    );
  }
}

/// 可嵌入的网易云评论列表面板（供评论弹窗与沉浸播放页共用）。
class MusicCommentsPanel extends StatefulWidget {
  const MusicCommentsPanel({
    super.key,
    required this.controller,
    required this.trackId,
    required this.trackTitle,
    this.trackArtist,
    this.resourceType = 'song',
    this.onDiscussInChat,
  });

  final AppController controller;
  final String trackId;
  final String trackTitle;
  final String? trackArtist;
  final String resourceType;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicCommentsPanel> createState() => _MusicCommentsPanelState();
}

class _MusicCommentsPanelState extends State<MusicCommentsPanel> {
  String _sort = 'hot';
  int _pageNo = 1;
  String _cursor = '';
  int _totalCount = 0;
  bool _hasMore = false;
  bool _loading = false;
  bool _loadingMore = false;
  String? _error;
  List<MusicCommentV2View> _comments = const <MusicCommentV2View>[];
  int _reqEpoch = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_loadPage(reset: true));
  }

  @override
  void didUpdateWidget(covariant MusicCommentsPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.trackId != widget.trackId ||
        oldWidget.resourceType != widget.resourceType) {
      unawaited(_loadPage(reset: true));
    }
  }

  Future<void> _loadPage({required bool reset}) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null || widget.trackId.trim().isEmpty) return;
    if (reset) {
      _pageNo = 1;
      _cursor = '';
    }
    final epoch = ++_reqEpoch;
    setState(() {
      if (reset) {
        _loading = true;
        _error = null;
      } else {
        _loadingMore = true;
      }
    });
    try {
      final page = await widget.controller.api.getMusicComments(
        profile,
        id: widget.trackId,
        resourceType: widget.resourceType,
        sort: _sort,
        pageNo: reset ? 1 : _pageNo + 1,
        pageSize: 20,
        cursor: (!reset && _sort == 'latest' && _cursor.isNotEmpty) ? _cursor : null,
      );
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _totalCount = page.totalCount;
        _hasMore = page.hasMore;
        _cursor = page.cursor;
        if (reset) {
          _pageNo = 1;
          _comments = page.comments;
        } else {
          _pageNo += 1;
          final seen = _comments.map((c) => c.commentId).toSet();
          _comments = <MusicCommentV2View>[
            ..._comments,
            ...page.comments.where((c) => c.commentId.isEmpty || seen.add(c.commentId)),
          ];
        }
        _loading = false;
        _loadingMore = false;
      });
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  Future<void> _toggleLike(int idx) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null || idx < 0 || idx >= _comments.length) return;
    final current = _comments[idx];
    if (current.commentId.isEmpty) return;
    final epoch = _reqEpoch;
    final nextLiked = !current.liked;
    final nextCount = (current.likedCount + (nextLiked ? 1 : -1)).clamp(0, 1 << 30);
    setState(() {
      final copy = List<MusicCommentV2View>.from(_comments);
      copy[idx] = current.copyWith(liked: nextLiked, likedCount: nextCount);
      _comments = copy;
    });
    try {
      final ok = await widget.controller.api.toggleMusicCommentLike(
        profile,
        id: widget.trackId,
        resourceType: widget.resourceType,
        commentId: current.commentId,
        like: nextLiked,
      );
      if (!ok && mounted && epoch == _reqEpoch) {
        _revertLike(current);
      }
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      _revertLike(current);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(err.toString().replaceFirst('Exception: ', '')),
          behavior: SnackBarBehavior.floating,
        ),
      );
    }
  }

  void _revertLike(MusicCommentV2View original) {
    final idx = _comments.indexWhere((c) => c.commentId == original.commentId);
    if (idx < 0) return;
    setState(() {
      final copy = List<MusicCommentV2View>.from(_comments);
      copy[idx] = original;
      _comments = copy;
    });
  }

  void _discussComment(MusicCommentV2View comment) {
    final snippet = comment.content.runes.length > 120
        ? '${_takeCodePoints(comment.content, 120)}…'
        : comment.content;
    final artistPart =
        (widget.trackArtist ?? '').trim().isNotEmpty ? '（${widget.trackArtist!.trim()}）' : '';
    final draft =
        '在听《${widget.trackTitle}》$artistPart，看到「${comment.userName}」的评论挺有意思：「$snippet」';
    widget.controller.openFloatChatWithDraft(draft);
    widget.onDiscussInChat?.call();
  }

  void _openFloor(MusicCommentV2View parent) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: context.colors.letterSurface,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
      ),
      builder: (_) => FractionallySizedBox(
        heightFactor: 0.72,
        child: _CommentFloorSheet(
          controller: widget.controller,
          trackId: widget.trackId,
          resourceType: widget.resourceType,
          parent: parent,
          onDiscuss: _discussComment,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    const sorts = <(String, String)>[
      ('hot', '最热'),
      ('recommend', '推荐'),
      ('latest', '最新'),
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
          child: Row(
            children: [
              Text(
                _totalCount > 0 ? '评论 · $_totalCount' : '评论',
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkQuiet,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              const Spacer(),
              for (final (key, label) in sorts)
                Padding(
                  padding: const EdgeInsets.only(left: 6),
                  child: InkWell(
                    key: Key('music_comments_sort_$key'),
                    borderRadius: BorderRadius.circular(999),
                    onTap: () {
                      if (_sort == key) return;
                      setState(() => _sort = key);
                      unawaited(_loadPage(reset: true));
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      decoration: BoxDecoration(
                        color: _sort == key ? colors.accentSoft : Colors.transparent,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        label,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: _sort == key ? FontWeight.w600 : FontWeight.w400,
                          color: _sort == key ? colors.inkDeep : colors.inkQuiet,
                        ),
                      ),
                    ),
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
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              _error!,
                              textAlign: TextAlign.center,
                              style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                            ),
                            const SizedBox(height: 10),
                            OutlinedButton(
                              onPressed: () => unawaited(_loadPage(reset: true)),
                              child: const Text('重试'),
                            ),
                          ],
                        ),
                      ),
                    )
                  : _comments.isEmpty
                      ? Center(
                          child: Text(
                            '还没有评论',
                            style: TextStyle(fontSize: 13, color: colors.inkFaint),
                          ),
                        )
                      : ListView.separated(
                          padding: const EdgeInsets.fromLTRB(16, 4, 16, 20),
                          itemCount: _comments.length + (_hasMore ? 1 : 0),
                          separatorBuilder: (_, __) => Divider(
                            height: 18,
                            color: colors.hairline.withValues(alpha: 0.7),
                          ),
                          itemBuilder: (context, idx) {
                            if (idx == _comments.length) {
                              return Center(
                                child: TextButton(
                                  key: const Key('music_comments_load_more'),
                                  onPressed: _loadingMore
                                      ? null
                                      : () => unawaited(_loadPage(reset: false)),
                                  child: _loadingMore
                                      ? const SizedBox(
                                          width: 16,
                                          height: 16,
                                          child: CircularProgressIndicator(strokeWidth: 2),
                                        )
                                      : const Text('加载更多'),
                                ),
                              );
                            }
                            final item = _comments[idx];
                            return _CommentRow(
                              comment: item,
                              onToggleLike: () => unawaited(_toggleLike(idx)),
                              onOpenFloor: item.replyCount > 0 ? () => _openFloor(item) : null,
                              onDiscuss: () => _discussComment(item),
                            );
                          },
                        ),
        ),
      ],
    );
  }
}

class _CommentRow extends StatelessWidget {
  const _CommentRow({
    required this.comment,
    this.onToggleLike,
    this.onOpenFloor,
    required this.onDiscuss,
  });

  final MusicCommentV2View comment;
  final VoidCallback? onToggleLike;
  final VoidCallback? onOpenFloor;
  final VoidCallback onDiscuss;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final metaParts = <String>[
      if (comment.timeStr.isNotEmpty) comment.timeStr,
      if (comment.ipLocation != null && comment.ipLocation!.isNotEmpty)
        comment.ipLocation!,
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            _CommentAvatar(
              url: comment.userAvatar,
              name: comment.userName,
            ),
            const SizedBox(width: 9),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    comment.userName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  ),
                  if (metaParts.isNotEmpty)
                    Text(
                      metaParts.join(' · '),
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.inkFaint,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                ],
              ),
            ),
            if (onToggleLike != null)
              InkWell(
                borderRadius: BorderRadius.circular(8),
                onTap: onToggleLike,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (comment.likedCount > 0) ...[
                        Text(
                          '${comment.likedCount}',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: comment.liked ? colors.dangerInk : colors.inkQuiet,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                        const SizedBox(width: 4),
                      ],
                      Icon(
                        comment.liked
                            ? PhosphorIconsFill.thumbsUp
                            : PhosphorIconsLight.thumbsUp,
                        size: 14,
                        color: comment.liked ? colors.dangerInk : colors.inkQuiet,
                      ),
                    ],
                  ),
                ),
              ),
          ],
        ),
        const SizedBox(height: 6),
        Padding(
          padding: const EdgeInsets.only(left: 35),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SelectionArea(
                child: Text(
                  comment.content,
                  style: TextStyle(
                    fontSize: 14,
                    height: 1.55,
                    color: colors.inkDeep,
                  ),
                ),
              ),
              if (comment.beReplied.isNotEmpty) ...[
                const SizedBox(height: 6),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                  decoration: BoxDecoration(
                    color: colors.celadonWash,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    '@${comment.beReplied.first.userName}：${comment.beReplied.first.content}',
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.45,
                      color: colors.inkQuiet,
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 6),
              Wrap(
                spacing: 12,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  if (onOpenFloor != null)
                    InkWell(
                      key: Key('music_comment_floor_${comment.commentId}'),
                      borderRadius: BorderRadius.circular(6),
                      onTap: onOpenFloor,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 2),
                        child: Text(
                          '查看 ${comment.replyCount} 条回复 ›',
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.accent,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                    ),
                  InkWell(
                    key: Key('music_comment_discuss_${comment.commentId}'),
                    borderRadius: BorderRadius.circular(6),
                    onTap: onDiscuss,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 2),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            PhosphorIconsLight.chatCircle,
                            size: 13,
                            color: colors.inkQuiet,
                          ),
                          const SizedBox(width: 4),
                          Text(
                            '和 TA 聊这条',
                            style: TextStyle(
                              fontSize: 12,
                              color: colors.inkQuiet,
                            ),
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
      ],
    );
  }
}

class _CommentAvatar extends StatelessWidget {
  const _CommentAvatar({required this.url, required this.name});

  final String? url;
  final String name;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final clean = url?.trim() ?? '';
    final trimmedName = name.trim();
    final initial = trimmedName.isNotEmpty ? _takeCodePoints(trimmedName, 1) : '听';
    if (clean.startsWith('http://') || clean.startsWith('https://')) {
      return ClipOval(
        child: Image.network(
          clean,
          width: 26,
          height: 26,
          fit: BoxFit.cover,
          errorBuilder: (_, __, ___) => _fallback(colors, initial),
        ),
      );
    }
    return _fallback(colors, initial);
  }

  Widget _fallback(PsyberColors colors, String initial) {
    return Container(
      width: 26,
      height: 26,
      decoration: BoxDecoration(
        color: colors.celadonWash,
        shape: BoxShape.circle,
      ),
      alignment: Alignment.center,
      child: Text(
        initial,
        style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: colors.inkQuiet),
      ),
    );
  }
}

class _CommentFloorSheet extends StatefulWidget {
  const _CommentFloorSheet({
    required this.controller,
    required this.trackId,
    required this.resourceType,
    required this.parent,
    required this.onDiscuss,
  });

  final AppController controller;
  final String trackId;
  final String resourceType;
  final MusicCommentV2View parent;
  final void Function(MusicCommentV2View comment) onDiscuss;

  @override
  State<_CommentFloorSheet> createState() => _CommentFloorSheetState();
}

class _CommentFloorSheetState extends State<_CommentFloorSheet> {
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasMore = false;
  int _nextTime = -1;
  String? _error;
  List<MusicCommentV2View> _replies = const <MusicCommentV2View>[];

  @override
  void initState() {
    super.initState();
    unawaited(_loadFloor(reset: true));
  }

  Future<void> _loadFloor({required bool reset}) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    setState(() {
      if (reset) {
        _loading = true;
        _error = null;
      } else {
        _loadingMore = true;
      }
    });
    try {
      final floor = await widget.controller.api.getMusicCommentFloor(
        profile,
        parentCommentId: widget.parent.commentId,
        id: widget.trackId,
        resourceType: widget.resourceType,
        limit: 20,
        time: reset ? -1 : _nextTime,
      );
      if (!mounted) return;
      setState(() {
        _hasMore = floor.hasMore;
        _nextTime = floor.time;
        if (reset) {
          _replies = floor.comments;
        } else {
          final seen = _replies.map((c) => c.commentId).toSet();
          _replies = <MusicCommentV2View>[
            ..._replies,
            ...floor.comments.where((c) => c.commentId.isEmpty || seen.add(c.commentId)),
          ];
        }
        _loading = false;
        _loadingMore = false;
      });
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 14, 10, 10),
          child: Row(
            children: [
              Text(
                '回复详情',
                style: TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const Spacer(),
              IconButton(
                onPressed: () => Navigator.of(context).pop(),
                icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
              ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 10),
          child: _CommentRow(
            comment: widget.parent,
            onDiscuss: () {
              Navigator.of(context).pop();
              widget.onDiscuss(widget.parent);
            },
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        Expanded(
          child: _loading
              ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
              : _error != null
                  ? Center(
                      child: Text(
                        _error!,
                        style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                      ),
                    )
                  : _replies.isEmpty
                      ? Center(
                          child: Text(
                            '暂无更多回复',
                            style: TextStyle(fontSize: 13, color: colors.inkFaint),
                          ),
                        )
                      : ListView.separated(
                          padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
                          itemCount: _replies.length + (_hasMore ? 1 : 0),
                          separatorBuilder: (_, __) => Divider(
                            height: 16,
                            color: colors.hairline.withValues(alpha: 0.7),
                          ),
                          itemBuilder: (context, idx) {
                            if (idx == _replies.length) {
                              return Center(
                                child: TextButton(
                                  onPressed: _loadingMore
                                      ? null
                                      : () => unawaited(_loadFloor(reset: false)),
                                  child: _loadingMore
                                      ? const SizedBox(
                                          width: 16,
                                          height: 16,
                                          child: CircularProgressIndicator(strokeWidth: 2),
                                        )
                                      : const Text('加载更多回复'),
                                ),
                              );
                            }
                            final reply = _replies[idx];
                            return _CommentRow(
                              comment: reply,
                              onDiscuss: () {
                                Navigator.of(context).pop();
                                widget.onDiscuss(reply);
                              },
                            );
                          },
                        ),
        ),
      ],
    );
  }
}
