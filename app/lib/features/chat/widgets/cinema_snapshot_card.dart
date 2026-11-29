import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../shared/theme.dart';

/// 伴看观影卡：挂在用户消息气泡下方，默认以克制的微缩胶囊呈现本轮送给 AI 的画面与台词摘要；
/// 轻点后展开完整观影卡弹窗，查看当轮 2×2 四宫格、时间轴台词与可折叠原始注入文本。
class CinemaSnapshotCard extends StatelessWidget {
  const CinemaSnapshotCard({
    super.key,
    required this.messageId,
    required this.snapshot,
    this.profile,
  });

  final String messageId;
  final CinemaTurnSnapshot snapshot;
  final ConnectionProfile? profile;

  String _compactProgress() {
    final raw = snapshot.progress?.trim() ?? '';
    if (raw.isEmpty) return '';
    return raw.split('/').first.trim();
  }

  String _buildSummarySubtitle() {
    if (!snapshot.bridgeConnected) {
      return '采集未连通 · 仅同步进度';
    }
    final parts = <String>[];
    if (snapshot.hasGridImage) {
      parts.add('四宫格');
    }
    if (snapshot.subtitlesCount > 0) {
      parts.add('${snapshot.subtitlesCount} 条台词');
    }
    if (snapshot.sceneTextsCount > 0) {
      parts.add('${snapshot.sceneTextsCount} 条字卡');
    }
    if (snapshot.isPaused) {
      parts.add('已暂停');
    }
    if (parts.isEmpty) {
      return '已同步观影状态';
    }
    return parts.join(' · ');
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
              child: _CinemaSnapshotDetailContent(
                snapshot: snapshot,
                profile: profile,
              ),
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
          builder: (_, scrollController) => _CinemaSnapshotDetailContent(
            snapshot: snapshot,
            profile: profile,
            scrollController: scrollController,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final shortProg = _compactProgress();

    // 连发无新画面/台词时折叠为极简单行胶囊，避免连续贴重图刷屏
    if (snapshot.reusedGrid && snapshot.bridgeConnected) {
      final reuseLabel = shortProg.isNotEmpty
          ? '沿用 $shortProg 画面'
          : '沿用上一帧画面';
      return Align(
        alignment: Alignment.centerRight,
        child: Material(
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

    return Align(
      alignment: Alignment.centerRight,
      child: ConstrainedBox(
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
                  color: snapshot.bridgeConnected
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
                            color: snapshot.bridgeConnected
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
    this.scrollController,
  });

  final CinemaTurnSnapshot snapshot;
  final ConnectionProfile? profile;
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
    unawaited(
      showDialog<void>(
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
                      errorBuilder: (_, __, ___) => const Padding(
                        padding: EdgeInsets.all(24),
                        child: Text(
                          '四宫格快照已过期或无法读取',
                          style: TextStyle(fontSize: 13, color: Colors.white70),
                        ),
                      ),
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
    final gridPath = snap.resolvedGridPath;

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
                    ),
                ],
              ),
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
              if (gridPath != null && widget.profile != null) ...[
                const SizedBox(height: 12),
                GestureDetector(
                  key: const Key('cinema_snapshot_detail_grid'),
                  onTap: () => _openFullscreenGrid(context, gridPath),
                  child: Container(
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(color: colors.hairline),
                    ),
                    clipBehavior: Clip.antiAlias,
                    child: Stack(
                      children: [
                        Image.network(
                          widget.profile!.resolveMediaUrl(gridPath),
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
                              '四宫格快照已过期或无法读取',
                              style: TextStyle(
                                fontSize: 12,
                                color: colors.inkQuiet,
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
                const SizedBox(height: 5),
                Text(
                  '本轮随消息送给 AI 的 2×2 四宫格（#1左上 → #4右下；跨轮不留存进对话历史）',
                  style: TextStyle(fontSize: 11, color: colors.inkFaint),
                ),
              ],
              const SizedBox(height: 14),
              Text(
                '本轮送出的台词与画面时间轴',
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
                    ? Column(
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
                              child: SelectableText(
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
                    child: SelectableText(
                      snap.rawPromptBlock!,
                      style: TextStyle(
                        fontSize: 11.5,
                        height: 1.48,
                        color: colors.inkQuiet,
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
