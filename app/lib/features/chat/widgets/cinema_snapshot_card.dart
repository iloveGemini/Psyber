import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../shared/media_actions.dart';
import '../../../shared/theme.dart';
import 'voice_tile.dart';

/// 伴看观影卡：挂在用户消息气泡下方，默认以克制的微缩胶囊呈现本轮送给 AI 的画面与台词摘要；
/// 轻点后展开完整观影卡弹窗，查看当轮动态分镜图（1–2 张）、时间轴台词与可折叠原始注入文本。
class CinemaSnapshotCard extends StatelessWidget {
  const CinemaSnapshotCard({
    super.key,
    required this.messageId,
    required this.snapshot,
    this.profile,
    this.cinemaDigest,
    this.cinemaDigestStatus,
    this.timelineListenable,
    this.onRetryDigest,
    this.alignment = Alignment.centerRight,
  });

  final String messageId;
  final CinemaTurnSnapshot snapshot;
  final ConnectionProfile? profile;
  final String? cinemaDigest;
  final String? cinemaDigestStatus;
  final ValueListenable<List<TimelineItem>>? timelineListenable;
  final VoidCallback? onRetryDigest;
  final AlignmentGeometry alignment;

  String _compactProgress() {
    final raw = snapshot.progress?.trim() ?? '';
    if (raw.isEmpty) return '';
    return raw.split('/').first.trim();
  }

  String _buildSummarySubtitle() {
    if (!snapshot.bridgeConnected) {
      return '采集未连通 · 仅同步进度';
    }
    if (!snapshot.hasWindow) {
      return '暂未检测到视频窗口 · 画面未更新';
    }
    final parts = <String>[];
    if (snapshot.hasGridImage) {
      final gridCount = snapshot.resolvedGridPaths.length;
      final panels = snapshot.panelsCount;
      if (panels != null && panels > 0) {
        parts.add(gridCount > 1 ? '$panels 格分镜 · $gridCount 张' : '$panels 格分镜');
      } else {
        parts.add(gridCount > 1 ? '分镜图 · $gridCount 张' : '分镜图');
      }
    }
    if (snapshot.subtitlesCount > 0) {
      parts.add('${snapshot.subtitlesCount} 条台词');
    }
    if (snapshot.sceneTextsCount > 0) {
      parts.add('${snapshot.sceneTextsCount} 条字卡');
    }
    if (snapshot.subtitlesCount == 0 &&
        snapshot.sceneTextsCount == 0 &&
        snapshot.relaySegmentsCount > 0) {
      parts.add('${snapshot.relaySegmentsCount} 段新剧情');
    }
    if (snapshot.isPaused) {
      parts.add('已暂停');
    }
    if (parts.isEmpty) {
      return '已同步观影状态';
    }
    return parts.join(' · ');
  }

  Widget _buildDetailContent({ScrollController? scrollController}) {
    final listenable = timelineListenable;
    if (listenable == null) {
      return _CinemaSnapshotDetailContent(
        snapshot: snapshot,
        profile: profile,
        cinemaDigest: cinemaDigest,
        cinemaDigestStatus: cinemaDigestStatus,
        onRetryDigest: onRetryDigest,
        scrollController: scrollController,
      );
    }
    return ValueListenableBuilder<List<TimelineItem>>(
      valueListenable: listenable,
      builder: (_, items, __) {
        TimelineItem? liveItem;
        for (final it in items) {
          if (it.id == messageId) {
            liveItem = it;
            break;
          }
        }
        return _CinemaSnapshotDetailContent(
          snapshot: liveItem?.cinemaSnapshot ?? snapshot,
          profile: profile,
          cinemaDigest: liveItem?.cinemaDigest ?? cinemaDigest,
          cinemaDigestStatus: liveItem?.cinemaDigestStatus ?? cinemaDigestStatus,
          onRetryDigest: onRetryDigest,
          scrollController: scrollController,
        );
      },
    );
  }

  Widget? _buildDigestStatusIndicator(BuildContext context) {
    final status = cinemaDigestStatus;
    if (status == null) return null;
    final colors = context.colors;
    final mutedColor = colors.inkFaint;

    if (status == 'pending') {
      return Tooltip(
        message: '正在记下本轮剧情摘要…',
        child: SizedBox(
          key: Key('cinema_digest_status_pending_$messageId'),
          width: 18,
          height: 18,
          child: Center(
            child: SizedBox(
              width: 11,
              height: 11,
              child: CircularProgressIndicator(
                strokeWidth: 1.5,
                color: mutedColor,
              ),
            ),
          ),
        ),
      );
    }

    if (status == 'done') {
      final digestText = (cinemaDigest ?? '').trim();
      return Tooltip(
        message: digestText.isNotEmpty
            ? '已记剧情摘要：$digestText\n（轻点查看）'
            : '已生成本轮剧情摘要',
        child: InkWell(
          key: Key('cinema_digest_status_done_$messageId'),
          borderRadius: BorderRadius.circular(10),
          onTap: digestText.isEmpty
              ? null
              : () => unawaited(
                    showDialog<void>(
                      context: context,
                      builder: (ctx) => AlertDialog(
                        backgroundColor: colors.letterSurface,
                        title: Text(
                          '本轮剧情摘要',
                          style: PsyberTheme.editorialSerif.copyWith(
                            fontSize: 16,
                            color: colors.inkDeep,
                          ),
                        ),
                        content: ConstrainedBox(
                          constraints: const BoxConstraints(maxWidth: 380),
                          child: SelectionArea(
                            child: Text(
                              digestText,
                              style: TextStyle(
                                fontSize: 13.5,
                                height: 1.6,
                                color: colors.inkDeep,
                              ),
                            ),
                          ),
                        ),
                        actions: [
                          if (onRetryDigest != null)
                            TextButton(
                              key: Key('cinema_digest_dialog_retry_$messageId'),
                              onPressed: () {
                                Navigator.of(ctx).pop();
                                onRetryDigest!();
                              },
                              child: Text(
                                '重新生成',
                                style: TextStyle(
                                  fontSize: 12.5,
                                  color: colors.inkQuiet,
                                ),
                              ),
                            ),
                          TextButton(
                            onPressed: () => Navigator.of(ctx).pop(),
                            child: const Text('关闭', style: TextStyle(fontSize: 12.5)),
                          ),
                        ],
                      ),
                    ),
                  ),
          child: SizedBox(
            width: 18,
            height: 18,
            child: Icon(
              PhosphorIconsLight.check,
              size: 13,
              color: mutedColor,
            ),
          ),
        ),
      );
    }

    if (status == 'failed') {
      return Tooltip(
        message: onRetryDigest != null ? '剧情摘要生成失败，轻点重新生成' : '剧情摘要生成失败',
        child: InkWell(
          key: Key('cinema_digest_status_failed_$messageId'),
          borderRadius: BorderRadius.circular(10),
          onTap: onRetryDigest,
          child: SizedBox(
            width: 18,
            height: 18,
            child: Icon(
              PhosphorIconsLight.warningCircle,
              size: 13.5,
              color: mutedColor,
            ),
          ),
        ),
      );
    }

    return null;
  }

  Widget _wrapWithDigestIndicator(BuildContext context, Widget capsule) {
    final badge = _buildDigestStatusIndicator(context);
    if (badge == null) {
      return Align(alignment: alignment, child: capsule);
    }
    final isLeft = alignment == Alignment.centerLeft ||
        alignment == AlignmentDirectional.centerStart;
    return Align(
      alignment: alignment,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.end,
        children: isLeft
            ? [
                Flexible(child: capsule),
                const SizedBox(width: 5),
                badge,
              ]
            : [
                badge,
                const SizedBox(width: 5),
                Flexible(child: capsule),
              ],
      ),
    );
  }

  void _openDetail(BuildContext context) {
    final colors = context.colors;
    final isWide = MediaQuery.sizeOf(context).width >= 720;
    if (isWide) {
      unawaited(
        showDialog<void>(
          context: context,
          builder: (ctx) => Dialog(
            backgroundColor: colors.letterSurface,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(14),
              side: BorderSide(color: colors.hairline),
            ),
            insetPadding: const EdgeInsets.symmetric(horizontal: 28, vertical: 28),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 560, maxHeight: 680),
              child: _buildDetailContent(),
            ),
          ),
        ),
      );
      return;
    }

    unawaited(
      showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        backgroundColor: colors.letterSurface,
        shape: RoundedRectangleBorder(
          borderRadius: const BorderRadius.vertical(top: Radius.circular(16)),
          side: BorderSide(color: colors.hairline),
        ),
        builder: (ctx) => DraggableScrollableSheet(
          expand: false,
          initialChildSize: 0.72,
          minChildSize: 0.45,
          maxChildSize: 0.92,
          builder: (_, scrollController) =>
              _buildDetailContent(scrollController: scrollController),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final shortProg = _compactProgress();

    // 采集端显式回报丢失视频窗口时，优先给出醒目提示，不默默折叠成「沿用老画面」
    if (!snapshot.hasWindow && snapshot.bridgeConnected && snapshot.reusedGrid) {
      final lostLabel = shortProg.isNotEmpty
          ? '未检测到视频窗口 · $shortProg'
          : '暂未检测到视频窗口';
      return _wrapWithDigestIndicator(
        context,
        Material(
          color: Colors.transparent,
          child: InkWell(
            key: Key('cinema_snapshot_window_lost_$messageId'),
            borderRadius: BorderRadius.circular(10),
            onTap: () => _openDetail(context),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4.5),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(
                  color: colors.thresholdAmber.withValues(alpha: 0.45),
                ),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    PhosphorIconsLight.warningCircle,
                    size: 13,
                    color: colors.thresholdAmber,
                  ),
                  const SizedBox(width: 5),
                  Text(
                    lostLabel,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.thresholdAmber,
                    ),
                  ),
                  const SizedBox(width: 3),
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

    // 连发无新画面/台词时折叠为极简单行胶囊，避免连续贴重图刷屏
    if (snapshot.reusedGrid && snapshot.bridgeConnected) {
      final reuseLabel = shortProg.isNotEmpty
          ? '沿用 $shortProg 画面'
          : '沿用上一帧画面';
      return _wrapWithDigestIndicator(
        context,
        Material(
          color: Colors.transparent,
          child: InkWell(
            key: Key('cinema_snapshot_reused_$messageId'),
            borderRadius: BorderRadius.circular(10),
            onTap: () => _openDetail(context),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4.5),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: colors.hairline),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    PhosphorIconsLight.filmStrip,
                    size: 13,
                    color: colors.inkFaint,
                  ),
                  const SizedBox(width: 5),
                  Text(
                    reuseLabel,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.inkQuiet,
                    ),
                  ),
                  const SizedBox(width: 3),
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

    final gridPath = snapshot.resolvedGridPath;
    final headerText = shortProg.isNotEmpty
        ? '$shortProg · ${snapshot.title}'
        : snapshot.title;
    final subtitleText = _buildSummarySubtitle();

    return _wrapWithDigestIndicator(
      context,
      ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 320),
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            key: Key('cinema_snapshot_card_$messageId'),
            borderRadius: BorderRadius.circular(10),
            onTap: () => _openDetail(context),
            child: Container(
              padding: const EdgeInsets.fromLTRB(8, 7, 9, 7),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(
                  color: (snapshot.bridgeConnected && snapshot.hasWindow)
                      ? colors.hairline
                      : colors.thresholdAmber.withValues(alpha: 0.45),
                ),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (gridPath != null && profile != null)
                    ClipRRect(
                      borderRadius: BorderRadius.circular(6),
                      child: Image.network(
                        profile!.resolveMediaUrl(gridPath),
                        headers: {'Authorization': 'Bearer ${profile!.token}'},
                        width: 54,
                        height: 32,
                        fit: BoxFit.cover,
                        errorBuilder: (_, __, ___) => _ThumbFallback(
                          connected: snapshot.bridgeConnected,
                        ),
                      ),
                    )
                  else
                    _ThumbFallback(connected: snapshot.bridgeConnected),
                  const SizedBox(width: 8),
                  Flexible(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          headerText,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                            height: 1.25,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          subtitleText,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            color: (snapshot.bridgeConnected && snapshot.hasWindow)
                                ? colors.inkQuiet
                                : colors.thresholdAmber,
                            height: 1.2,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 6),
                  Icon(
                    PhosphorIconsLight.caretRight,
                    size: 13,
                    color: colors.inkFaint,
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _ThumbFallback extends StatelessWidget {
  const _ThumbFallback({required this.connected});

  final bool connected;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      width: 34,
      height: 32,
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(6),
        border: Border.all(color: colors.hairline, width: 0.5),
      ),
      alignment: Alignment.center,
      child: Icon(
        connected ? PhosphorIconsLight.filmStrip : PhosphorIconsLight.warningCircle,
        size: 15,
        color: connected ? colors.inkQuiet : colors.thresholdAmber,
      ),
    );
  }
}

class _CinemaSnapshotDetailContent extends StatefulWidget {
  const _CinemaSnapshotDetailContent({
    required this.snapshot,
    this.profile,
    this.cinemaDigest,
    this.cinemaDigestStatus,
    this.onRetryDigest,
    this.scrollController,
  });

  final CinemaTurnSnapshot snapshot;
  final ConnectionProfile? profile;
  final String? cinemaDigest;
  final String? cinemaDigestStatus;
  final VoidCallback? onRetryDigest;
  final ScrollController? scrollController;

  @override
  State<_CinemaSnapshotDetailContent> createState() =>
      _CinemaSnapshotDetailContentState();
}

class _CinemaSnapshotDetailContentState
    extends State<_CinemaSnapshotDetailContent> {
  bool _showRawPrompt = false;

  void _openFullscreenGrid(BuildContext context, String mediaPath) {
    final profile = widget.profile;
    if (profile == null) return;
    _openCinemaMediaLightbox(
      context,
      profile: profile,
      mediaPath: mediaPath,
      errorMessage: '分镜快照已过期或无法读取',
    );
  }

  Widget _buildMetaChip(BuildContext context, IconData icon, String label, {Color? tint}) {
    final colors = context.colors;
    final fg = tint ?? colors.inkQuiet;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3.5),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(
          color: tint != null ? tint.withValues(alpha: 0.4) : colors.hairline,
          width: 0.7,
        ),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 12.5, color: fg),
          const SizedBox(width: 4),
          Text(
            label,
            style: TextStyle(fontSize: 11.5, color: fg),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final snap = widget.snapshot;
    final gridPaths = snap.resolvedGridPaths;

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 14, 10, 10),
          child: Row(
            children: [
              Icon(
                PhosphorIconsLight.filmStrip,
                size: 18,
                color: colors.accent,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '本轮伴看所见',
                      style: PsyberTheme.editorialSerif.copyWith(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    if (snap.title.isNotEmpty)
                      Text(
                        snap.episodeTitle != null && snap.episodeTitle!.isNotEmpty
                            ? snap.episodeTitle!
                            : snap.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                  ],
                ),
              ),
              IconButton(
                icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                onPressed: () => Navigator.of(context).pop(),
                tooltip: '关闭',
              ),
            ],
          ),
        ),
        Divider(height: 1, color: colors.hairline),
        Flexible(
          child: ListView(
            controller: widget.scrollController,
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(18, 14, 18, 18),
            children: [
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  if (snap.progress != null && snap.progress!.isNotEmpty)
                    _buildMetaChip(
                      context,
                      PhosphorIconsLight.clock,
                      snap.isPaused ? '${snap.progress} · 已暂停' : snap.progress!,
                    ),
                  if (snap.modeLabel != null)
                    _buildMetaChip(
                      context,
                      PhosphorIconsLight.appWindow,
                      snap.modeLabel!,
                    ),
                  if ((snap.charactersCount ?? 0) > 0)
                    _buildMetaChip(
                      context,
                      PhosphorIconsLight.user,
                      '已带入 ${snap.charactersCount} 位角色',
                    ),
                  if (snap.relaySegmentsCount > 0)
                    _buildMetaChip(
                      context,
                      PhosphorIconsLight.clockCounterClockwise,
                      '含 ${snap.relaySegmentsCount} 段前情接力',
                    ),
                  if (snap.reusedGrid)
                    _buildMetaChip(
                      context,
                      PhosphorIconsLight.arrowClockwise,
                      '沿用上一帧',
                    ),
                  if (!snap.bridgeConnected)
                    _buildMetaChip(
                      context,
                      PhosphorIconsLight.warningCircle,
                      '采集未连通',
                      tint: colors.thresholdAmber,
                    )
                  else if (!snap.hasWindow)
                    _buildMetaChip(
                      context,
                      PhosphorIconsLight.warningCircle,
                      '暂未检测到视频窗口',
                      tint: colors.thresholdAmber,
                    ),
                ],
              ),
              if (widget.cinemaDigest != null && widget.cinemaDigest!.isNotEmpty) ...[
                const SizedBox(height: 10),
                Container(
                  key: const Key('cinema_snapshot_detail_digest'),
                  padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
                  decoration: BoxDecoration(
                    color: colors.celadonWash,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: colors.accentBorder),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              '本轮剧情摘要',
                              style: TextStyle(
                                fontSize: 11,
                                fontWeight: FontWeight.w600,
                                color: colors.accent,
                              ),
                            ),
                          ),
                          if (widget.onRetryDigest != null)
                            TextButton(
                              onPressed: widget.onRetryDigest,
                              style: TextButton.styleFrom(
                                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                minimumSize: Size.zero,
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              ),
                              child: Text(
                                '重新生成',
                                style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                              ),
                            ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        widget.cinemaDigest!,
                        style: TextStyle(
                          fontSize: 12.5,
                          height: 1.45,
                          color: colors.inkDeep,
                        ),
                      ),
                    ],
                  ),
                ),
              ] else if (widget.cinemaDigestStatus == 'pending') ...[
                const SizedBox(height: 8),
                Text(
                  '正在后台整理本轮剧情摘要…',
                  style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                ),
              ] else if (widget.cinemaDigestStatus == 'failed') ...[
                const SizedBox(height: 8),
                Row(
                  children: [
                    Text(
                      '本轮剧情摘要生成失败',
                      style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                    ),
                    if (widget.onRetryDigest != null) ...[
                      const SizedBox(width: 8),
                      TextButton(
                        onPressed: widget.onRetryDigest,
                        style: TextButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text(
                          '重新生成',
                          style: TextStyle(fontSize: 11.5, color: colors.accent),
                        ),
                      ),
                    ],
                  ],
                ),
              ],
              if (snap.bridgeNote != null && snap.bridgeNote!.isNotEmpty) ...[
                const SizedBox(height: 10),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
                  decoration: BoxDecoration(
                    color: colors.thresholdAmber.withValues(alpha: 0.10),
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(
                      color: colors.thresholdAmber.withValues(alpha: 0.35),
                    ),
                  ),
                  child: Text(
                    snap.bridgeNote!,
                    style: TextStyle(
                      fontSize: 12,
                      height: 1.45,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
              ],
              if (gridPaths.isNotEmpty && widget.profile != null) ...[
                for (var gIdx = 0; gIdx < gridPaths.length; gIdx++) ...[
                  const SizedBox(height: 12),
                  GestureDetector(
                    key: gIdx == 0
                        ? const Key('cinema_snapshot_detail_grid')
                        : Key('cinema_snapshot_detail_grid_$gIdx'),
                    onTap: () => _openFullscreenGrid(context, gridPaths[gIdx]),
                    child: Container(
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      clipBehavior: Clip.antiAlias,
                      child: Stack(
                        children: [
                          Image.network(
                            widget.profile!.resolveMediaUrl(gridPaths[gIdx]),
                            headers: {
                              'Authorization': 'Bearer ${widget.profile!.token}',
                            },
                            width: double.infinity,
                            fit: BoxFit.contain,
                            errorBuilder: (_, __, ___) => Container(
                              height: 120,
                              color: colors.mineralCanvas,
                              alignment: Alignment.center,
                              child: Text(
                                '分镜快照已过期或无法读取',
                                style: TextStyle(
                                  fontSize: 12,
                                  color: colors.inkQuiet,
                                ),
                              ),
                            ),
                          ),
                          if (gridPaths.length > 1)
                            Positioned(
                              left: 8,
                              bottom: 8,
                              child: Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 7,
                                  vertical: 3,
                                ),
                                decoration: BoxDecoration(
                                  color: Colors.black.withValues(alpha: 0.55),
                                  borderRadius: BorderRadius.circular(6),
                                ),
                                child: Text(
                                  '分镜 ${gIdx + 1} / ${gridPaths.length}',
                                  style: const TextStyle(
                                    fontSize: 10.5,
                                    color: Colors.white,
                                  ),
                                ),
                              ),
                            ),
                          Positioned(
                            right: 8,
                            bottom: 8,
                            child: Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 7,
                                vertical: 3,
                              ),
                              decoration: BoxDecoration(
                                color: Colors.black.withValues(alpha: 0.55),
                                borderRadius: BorderRadius.circular(6),
                              ),
                              child: const Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(
                                    PhosphorIconsLight.eye,
                                    size: 12,
                                    color: Colors.white,
                                  ),
                                  SizedBox(width: 4),
                                  Text(
                                    '查看大图',
                                    style: TextStyle(
                                      fontSize: 10.5,
                                      color: Colors.white,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ],
              const SizedBox(height: 14),
              Text(
                '台词与画面时间轴',
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w600,
                  color: colors.inkQuiet,
                ),
              ),
              const SizedBox(height: 6),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(11),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(9),
                  border: Border.all(color: colors.hairline, width: 0.7),
                ),
                child: snap.weavedTimeline.isNotEmpty
                    ? SelectionArea(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            for (var i = 0; i < snap.weavedTimeline.length; i++)
                              Padding(
                                padding: EdgeInsets.only(
                                  top: i == 0
                                      ? 0
                                      : (snap.weavedTimeline[i].startsWith('📍')
                                          ? 8
                                          : 3),
                                ),
                                child: Text(
                                  snap.weavedTimeline[i],
                                  style: TextStyle(
                                    fontSize: snap.weavedTimeline[i].startsWith('📍')
                                        ? 12
                                        : 12.5,
                                    fontWeight: snap.weavedTimeline[i].startsWith('📍')
                                        ? FontWeight.w600
                                        : FontWeight.w400,
                                    height: 1.5,
                                    color: snap.weavedTimeline[i].startsWith('📍')
                                        ? colors.accent
                                        : colors.inkDeep,
                                  ),
                                ),
                              ),
                          ],
                        ),
                      )
                    : Text(
                        snap.bridgeConnected
                            ? '本轮未采集到新台词或画面字卡'
                            : '采集未连通，本轮未附带新台词',
                        style: TextStyle(fontSize: 12.5, color: colors.inkFaint),
                      ),
              ),
              if (snap.rawPromptBlock != null &&
                  snap.rawPromptBlock!.trim().isNotEmpty) ...[
                const SizedBox(height: 12),
                InkWell(
                  key: const Key('cinema_snapshot_raw_toggle'),
                  borderRadius: BorderRadius.circular(8),
                  onTap: () => setState(() => _showRawPrompt = !_showRawPrompt),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 4),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          _showRawPrompt
                              ? PhosphorIconsLight.caretDown
                              : PhosphorIconsLight.caretRight,
                          size: 14,
                          color: colors.inkFaint,
                        ),
                        const SizedBox(width: 4),
                        Text(
                          '查看原始注入文本',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: colors.inkQuiet,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                if (_showRawPrompt)
                  Container(
                    key: const Key('cinema_snapshot_raw_content'),
                    margin: const EdgeInsets.only(top: 6),
                    width: double.infinity,
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: colors.mineralCanvas,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: colors.hairline, width: 0.7),
                    ),
                    child: SelectionArea(
                      child: Text(
                        snap.rawPromptBlock!,
                        style: TextStyle(
                          fontSize: 11.5,
                          height: 1.48,
                          color: colors.inkQuiet,
                        ),
                      ),
                    ),
                  ),
              ],
            ],
          ),
        ),
      ],
    );
  }
}

void _openCinemaMediaLightbox(
  BuildContext context, {
  required ConnectionProfile profile,
  required String mediaPath,
  String? title,
  required String errorMessage,
}) {
  final cleanTitle = title?.trim() ?? '';
  unawaited(
    runWithPsyberLightboxOverlay(
      () => showDialog<void>(
      context: context,
      builder: (ctx) => Dialog(
        backgroundColor: const Color(0xE61E201E),
        insetPadding: const EdgeInsets.all(20),
        child: Stack(
          children: [
            Positioned.fill(
              child: InteractiveViewer(
                minScale: 0.6,
                maxScale: 4.5,
                child: Center(
                  child: Image.network(
                    profile.resolveMediaUrl(mediaPath),
                    headers: {'Authorization': 'Bearer ${profile.token}'},
                    fit: BoxFit.contain,
                    errorBuilder: (_, __, ___) => Padding(
                      padding: const EdgeInsets.all(24),
                      child: Text(
                        errorMessage,
                        style: const TextStyle(fontSize: 13, color: Colors.white70),
                      ),
                    ),
                  ),
                ),
              ),
            ),
            if (cleanTitle.isNotEmpty)
              Positioned(
                top: 14,
                left: 16,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                  decoration: BoxDecoration(
                    color: Colors.black54,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    cleanTitle,
                    style: const TextStyle(
                      fontSize: 12,
                      color: Colors.white,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ),
              ),
            Positioned(
              top: 12,
              right: 12,
              child: IconButton(
                style: IconButton.styleFrom(backgroundColor: Colors.black54),
                icon: const Icon(PhosphorIconsLight.x, color: Colors.white),
                onPressed: () => Navigator.of(ctx).pop(),
              ),
            ),
          ],
        ),
      ),
    ),
    ),
  );
}

/// 伴看历史帧（与可选回溯剧声）回看胶囊：当 Psyber 调用 `cinema.get_frame_at` 回看历史画面或同时回溯剧声时，
/// 独立呈现在助手回复气泡上方，点击缩略图弹出全屏灯箱查看大图，附带音频时支持原地回放。
class CinemaLookbackFrameCard extends StatelessWidget {
  const CinemaLookbackFrameCard({
    super.key,
    required this.label,
    this.previewImageUrl,
    this.previewAudioUrl,
    this.previewDurationSec,
    this.profile,
    this.isRunning = false,
  });

  final String label;
  final String? previewImageUrl;
  final String? previewAudioUrl;
  final int? previewDurationSec;
  final ConnectionProfile? profile;
  final bool isRunning;

  static String _extractMediaHash(String url) {
    final trimmed = url.trim();
    if (trimmed.isEmpty) return '';
    final idx = trimmed.lastIndexOf('/');
    final raw = idx >= 0 ? trimmed.substring(idx + 1) : trimmed;
    final qIdx = raw.indexOf('?');
    return (qIdx >= 0 ? raw.substring(0, qIdx) : raw).trim();
  }

  void _openLightbox(BuildContext context, String mediaPath) {
    final activeProfile = profile;
    if (activeProfile == null) return;
    final title = label.trim().isNotEmpty ? label.trim() : '回看历史画面';
    _openCinemaMediaLightbox(
      context,
      profile: activeProfile,
      mediaPath: mediaPath,
      title: title,
      errorMessage: '回看画面已过期或无法读取',
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final mediaPath = previewImageUrl?.trim() ?? '';
    final hasImage = mediaPath.isNotEmpty;
    final audioPath = previewAudioUrl?.trim() ?? '';
    final audioHash = _extractMediaHash(audioPath);
    final hasAudio = !isRunning && audioHash.isNotEmpty && profile != null;
    final canOpenLightbox = !isRunning && hasImage && profile != null;
    final displayTitle = label.trim().isNotEmpty ? label.trim() : '回看了刚才的画面';

    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 320),
      child: Container(
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: colors.hairline),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Material(
              color: Colors.transparent,
              child: InkWell(
                borderRadius: BorderRadius.vertical(
                  top: const Radius.circular(10),
                  bottom: Radius.circular(hasAudio ? 0 : 10),
                ),
                onTap: canOpenLightbox ? () => _openLightbox(context, mediaPath) : null,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(8, 6.5, 9, 6.5),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (isRunning)
                        Container(
                          width: 34,
                          height: 32,
                          decoration: BoxDecoration(
                            color: colors.mineralCanvas,
                            borderRadius: BorderRadius.circular(6),
                            border: Border.all(color: colors.hairline, width: 0.5),
                          ),
                          alignment: Alignment.center,
                          child: SizedBox(
                            width: 13,
                            height: 13,
                            child: CircularProgressIndicator(
                              strokeWidth: 1.6,
                              color: colors.inkQuiet,
                            ),
                          ),
                        )
                      else if (hasImage && profile != null)
                        ClipRRect(
                          borderRadius: BorderRadius.circular(6),
                          child: Image.network(
                            profile!.resolveMediaUrl(mediaPath),
                            headers: {'Authorization': 'Bearer ${profile!.token}'},
                            width: 54,
                            height: 32,
                            fit: BoxFit.cover,
                            errorBuilder: (_, __, ___) =>
                                const _ThumbFallback(connected: true),
                          ),
                        )
                      else
                        const _ThumbFallback(connected: true),
                      const SizedBox(width: 8),
                      Flexible(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              displayTitle,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w500,
                                color: colors.inkDeep,
                                height: 1.25,
                              ),
                            ),
                            const SizedBox(height: 2),
                            Text(
                              isRunning
                                  ? '正在调取历史帧…'
                                  : hasAudio
                                      ? (canOpenLightbox ? '回看历史帧与剧声 · 点看大图' : '回看伴看剧声')
                                      : (canOpenLightbox ? '回看历史帧 · 点看大图' : '回看历史帧'),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 11,
                                color: colors.inkQuiet,
                                height: 1.2,
                              ),
                            ),
                          ],
                        ),
                      ),
                      if (canOpenLightbox) ...[
                        const SizedBox(width: 6),
                        Icon(
                          PhosphorIconsLight.caretRight,
                          size: 13,
                          color: colors.inkFaint,
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
            if (hasAudio) ...[
              Divider(height: 1, color: colors.hairline),
              Padding(
                padding: const EdgeInsets.fromLTRB(8, 5, 8, 6),
                child: VoiceTile(
                  key: const Key('cinema_lookback_audio_tile'),
                  voiceClip: VoiceClipInfo(
                    mediaHash: audioHash,
                    durationSec: (previewDurationSec ?? 15).toDouble(),
                    source: 'system_audio',
                  ),
                  profile: profile!,
                  foregroundColor: colors.inkDeep,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
