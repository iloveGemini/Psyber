import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/music/music_controller.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import '../../shared/glass_surface.dart';
import 'music_cover_art.dart';

/// Spec 13 Phase 2 · 唱片机顶部持久化「TA 递来一首歌」暖纸卡片：
/// 离线/锁屏重连后自动展示待收递歌，提供「立即播放」「下一首」「收起」，绝不打断当前播放。
class MusicHandoverStrip extends StatelessWidget {
  const MusicHandoverStrip({
    super.key,
    required this.controller,
  });

  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final music = controller.musicController;
    final handovers = music.pendingHandovers;
    if (handovers.isEmpty) return const SizedBox.shrink();

    final handover = handovers.first;
    final extraCount = handovers.length - 1;
    final residentName = controller.identityNotifier.value.displayResidentName;
    final subtitle = [
      if (handover.artist.trim().isNotEmpty) handover.artist.trim(),
      if (handover.album.trim().isNotEmpty) handover.album.trim(),
    ].join(' · ');

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 4),
      child: Container(
        key: Key('music_handover_card_${handover.id}'),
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
                Icon(
                  PhosphorIconsLight.vinylRecord,
                  size: 14,
                  color: colors.thresholdAmber,
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    '$residentName 递来一首歌',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: colors.inkQuiet,
                    ),
                  ),
                ),
                if (extraCount > 0)
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                    decoration: BoxDecoration(
                      color: colors.celadonWash,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      '+$extraCount',
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.inkQuiet,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                MusicCoverArt(
                  coverUrl: handover.coverUrl,
                  size: 46,
                  borderRadius: 9,
                ),
                const SizedBox(width: 11),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        handover.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14.5,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      if (subtitle.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          subtitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
            if (handover.note.trim().isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                '“${handover.note.trim()}”',
                style: TextStyle(
                  fontSize: 12.5,
                  height: 1.45,
                  color: colors.inkDeep.withValues(alpha: 0.85),
                ),
              ),
            ],
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 6,
              children: [
                FilledButton.icon(
                  key: Key('handover_play_now_${handover.id}'),
                  style: FilledButton.styleFrom(
                    backgroundColor: colors.accent,
                    foregroundColor: colors.onAccent,
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                    minimumSize: const Size(0, 32),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    textStyle: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500),
                  ),
                  onPressed: () => unawaited(music.acceptHandoverAndPlay(handover)),
                  icon: const Icon(PhosphorIconsFill.play, size: 13),
                  label: const Text('立即播放'),
                ),
                OutlinedButton.icon(
                  key: Key('handover_enqueue_next_${handover.id}'),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: colors.inkDeep,
                    side: BorderSide(color: colors.hairlineWarm),
                    padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
                    minimumSize: const Size(0, 32),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    textStyle: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500),
                  ),
                  onPressed: () {
                    unawaited(() async {
                      final result = await music.acceptHandoverEnqueueNext(handover);
                      if (!context.mounted) return;
                      final text = switch (result) {
                        MusicEnqueueNextResult.added => '已将《${handover.title}》加入下一首',
                        MusicEnqueueNextResult.playedNow => '已开始播放《${handover.title}》',
                        MusicEnqueueNextResult.alreadyCurrent => '正在播放《${handover.title}》',
                        MusicEnqueueNextResult.failed => '暂时无法加入《${handover.title}》，请稍后重试',
                      };
                      ScaffoldMessenger.of(context).showSnackBar(
                        SnackBar(
                          content: Text(text),
                          duration: const Duration(seconds: 2),
                          behavior: SnackBarBehavior.floating,
                        ),
                      );
                    }());
                  },
                  icon: const Icon(PhosphorIconsLight.queue, size: 13),
                  label: const Text('下一首播放'),
                ),
                TextButton(
                  key: Key('handover_dismiss_${handover.id}'),
                  style: TextButton.styleFrom(
                    foregroundColor: colors.inkQuiet,
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    minimumSize: const Size(0, 32),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    textStyle: const TextStyle(fontSize: 12.5),
                  ),
                  onPressed: () {
                    unawaited(() async {
                      final ok = await music.dismissHandover(handover);
                      if (!ok && context.mounted) {
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(
                            content: Text('收起失败，请稍后重试'),
                            duration: Duration(seconds: 2),
                            behavior: SnackBarBehavior.floating,
                          ),
                        );
                      }
                    }());
                  },
                  child: const Text('收起'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// 唱片机一级页顶部轻量「TA 的暖纸招牌卡」：
/// - 有待收递歌时优先渲染 `MusicHandoverStrip`；
/// - 无递歌但 TA 正在听（且当前不在「TA 的」Tab）时，渲染紧凑暖纸伴听卡并支持一键「一起听」；
/// - 两者皆静默时自动收起，零空壳占位。
class MusicCompanionSignboard extends StatelessWidget {
  const MusicCompanionSignboard({
    super.key,
    required this.controller,
    this.showLiveCompanion = true,
    this.onOpenResidentTab,
  });

  final AppController controller;
  final bool showLiveCompanion;
  final VoidCallback? onOpenResidentTab;

  @override
  Widget build(BuildContext context) {
    final music = controller.musicController;
    if (music.pendingHandovers.isNotEmpty) {
      return MusicHandoverStrip(controller: controller);
    }

    final playback = music.residentPlayback;
    final liveTrack = playback.track;
    if (!showLiveCompanion || !playback.isListening || liveTrack == null) {
      return const SizedBox.shrink();
    }

    final colors = context.colors;
    final residentName = controller.identityNotifier.value.displayResidentName;
    final note = playback.note?.trim() ?? '';

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
      child: Material(
        color: colors.slipPaper,
        borderRadius: BorderRadius.circular(14),
        child: InkWell(
          key: const Key('music_companion_live_card'),
          borderRadius: BorderRadius.circular(14),
          onTap: onOpenResidentTab,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: colors.hairlineWarm),
            ),
            child: Row(
              children: [
                MusicCoverArt(
                  coverUrl: liveTrack.coverUrl,
                  size: 42,
                  borderRadius: 9,
                  isActive: true,
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Row(
                        children: [
                          Container(
                            width: 6.5,
                            height: 6.5,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: colors.statusSuccess,
                            ),
                          ),
                          const SizedBox(width: 6),
                          Flexible(
                            child: Text(
                              '$residentName 正在听',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 11.5,
                                fontWeight: FontWeight.w600,
                                color: colors.inkQuiet,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 2),
                      Text(
                        '《${liveTrack.title}》${liveTrack.artist.trim().isNotEmpty ? ' · ${liveTrack.artist.trim()}' : ''}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: PsyberTheme.editorialSerif.copyWith(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      if (note.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          '“$note”',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.inkQuiet,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                FilledButton.icon(
                  key: const Key('music_companion_listen_together_btn'),
                  onPressed: () => unawaited(music.playTrack(liveTrack)),
                  style: FilledButton.styleFrom(
                    backgroundColor: colors.accent,
                    foregroundColor: colors.onAccent,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 7,
                    ),
                    minimumSize: const Size(0, 32),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(999),
                    ),
                    textStyle: const TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  icon: const Icon(PhosphorIconsLight.headphones, size: 13.5),
                  label: const Text('一起听'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Spec 13 Phase 2 · 非唱片机页顶部短暂轻弹的暖纸递歌提示条：
/// 自动 8 秒收起或点击/上滑关闭（不丢失持久化记录，进入唱片机仍可处理）。
class MusicHandoverToastBanner extends StatelessWidget {
  const MusicHandoverToastBanner({
    super.key,
    required this.controller,
    required this.handover,
    required this.onOpenTurntable,
  });

  final AppController controller;
  final MusicHandoverView handover;
  final VoidCallback onOpenTurntable;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final music = controller.musicController;
    final residentName = controller.identityNotifier.value.displayResidentName;
    final topSafe = MediaQuery.paddingOf(context).top;

    return Positioned(
      top: topSafe + 10,
      left: 16,
      right: 16,
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 460),
          child: Dismissible(
            key: Key('music_handover_toast_${handover.id}'),
            direction: DismissDirection.up,
            onDismissed: (_) => music.dismissBannerOnly(),
            child: PsyberGlassSurface(
              borderRadius: BorderRadius.circular(14),
              tintColor: colors.slipPaper.withValues(alpha: 0.92),
              borderColor: colors.hairlineWarm,
              child: Material(
                color: Colors.transparent,
                child: InkWell(
                  borderRadius: BorderRadius.circular(14),
                  onTap: () {
                    music.dismissBannerOnly();
                    onOpenTurntable();
                  },
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(11, 9, 8, 9),
                    child: Row(
                      children: [
                        MusicCoverArt(
                          coverUrl: handover.coverUrl,
                          size: 38,
                          borderRadius: 8,
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(
                                handover.isQueueNext
                                    ? (handover.startedNow
                                        ? '$residentName 放上了《${handover.title}》'
                                        : '$residentName 插播了《${handover.title}》到下一首')
                                    : '$residentName 递来《${handover.title}》',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w600,
                                  color: colors.inkDeep,
                                ),
                              ),
                              Text(
                                handover.note.trim().isNotEmpty
                                    ? handover.note.trim()
                                    : handover.artist,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(width: 6),
                        IconButton(
                          key: Key('handover_toast_play_${handover.id}'),
                          tooltip: '立即播放',
                          visualDensity: VisualDensity.compact,
                          constraints: const BoxConstraints.tightFor(width: 32, height: 32),
                          padding: EdgeInsets.zero,
                          onPressed: () {
                            if (handover.isQueueNext) {
                              music.dismissBannerOnly();
                              final isCurrent =
                                  music.state.soundTrackMode == 'music' &&
                                      music.state.currentTrack?.id ==
                                          handover.trackId;
                              if (isCurrent) {
                                if (!music.isPlaying) {
                                  unawaited(music.togglePlay());
                                } else {
                                  onOpenTurntable();
                                }
                              } else {
                                unawaited(music.playTrack(handover.toTrackView()));
                              }
                              return;
                            }
                            unawaited(music.acceptHandoverAndPlay(handover));
                          },
                          icon: Icon(
                            PhosphorIconsFill.playCircle,
                            size: 24,
                            color: colors.accent,
                          ),
                        ),
                        IconButton(
                          key: Key('handover_toast_close_${handover.id}'),
                          tooltip: '稍后看',
                          visualDensity: VisualDensity.compact,
                          constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                          padding: EdgeInsets.zero,
                          onPressed: music.dismissBannerOnly,
                          icon: Icon(
                            PhosphorIconsLight.x,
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
          ),
        ),
      ),
    );
  }
}

/// 主聊天时间线内嵌的「TA 递来一首歌 / 一期播客」暖纸卡片：
/// 允许用户在聊天流里直接立即播放/暂停、加入下一首或收起待收递歌，无需跳去唱片机页。
class ChatMusicHandoverCard extends StatelessWidget {
  const ChatMusicHandoverCard({
    super.key,
    required this.handover,
    required this.controller,
  });

  final MusicHandoverView handover;
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final music = controller.musicController;
    return AnimatedBuilder(
      animation: Listenable.merge([music, controller.identityNotifier]),
      builder: (context, _) {
        final colors = context.colors;
        final residentName = controller.identityNotifier.value.displayResidentName;
        final subtitle = [
          if (handover.artist.trim().isNotEmpty) handover.artist.trim(),
          if (handover.album.trim().isNotEmpty) handover.album.trim(),
        ].join(' · ');

        final isCurrent = music.state.soundTrackMode == 'music' &&
            music.state.currentTrack?.id == handover.trackId;
        final isCurrentPlaying = isCurrent && music.isPlaying;
        final isPending = music.pendingHandovers.any((h) => h.id == handover.id);
        final queue = music.state.queue;
        final curId = music.state.currentTrack?.id;
        final curIdx =
            curId == null ? -1 : queue.indexWhere((t) => t.id == curId);
        final isQueuedNext = !isCurrent &&
            !isPending &&
            curIdx >= 0 &&
            curIdx + 1 < queue.length &&
            queue[curIdx + 1].id == handover.trackId;

        final headerText = handover.isQueueNext
            ? (handover.startedNow
                ? '$residentName 放上了${handover.isPodcast ? '这期播客' : '这首歌'}'
                : '$residentName 插播${handover.isPodcast ? '一期播客' : '一首歌'}到下一首')
            : '$residentName 递来${handover.isPodcast ? '一期播客' : '一首歌'}';
        final primaryLabel = isCurrentPlaying
            ? '暂停'
            : (isCurrent ? '继续播放' : '立即播放');
        final primaryIcon = isCurrentPlaying
            ? PhosphorIconsFill.pause
            : PhosphorIconsFill.play;

        return Container(
          key: Key('chat_music_handover_card_${handover.id}'),
          margin: const EdgeInsets.only(top: 8),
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
                  Icon(
                    PhosphorIconsLight.vinylRecord,
                    size: 14,
                    color: colors.thresholdAmber,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      headerText,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: colors.inkQuiet,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  MusicCoverArt(
                    coverUrl: handover.coverUrl,
                    size: 46,
                    borderRadius: 9,
                    isActive: isCurrentPlaying,
                  ),
                  const SizedBox(width: 11),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          handover.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        if (subtitle.isNotEmpty) ...[
                          const SizedBox(height: 2),
                          Text(
                            subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
              ),
              if (handover.note.trim().isNotEmpty) ...[
                const SizedBox(height: 8),
                Text(
                  '“${handover.note.trim()}”',
                  style: TextStyle(
                    fontSize: 12.5,
                    height: 1.45,
                    color: colors.inkDeep.withValues(alpha: 0.85),
                  ),
                ),
              ],
              const SizedBox(height: 10),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: [
                  FilledButton.icon(
                    key: Key('chat_handover_play_${handover.id}'),
                    style: FilledButton.styleFrom(
                      backgroundColor: colors.accent,
                      foregroundColor: colors.onAccent,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                      minimumSize: const Size(0, 32),
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      textStyle: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500),
                    ),
                    onPressed: () {
                      if (isCurrent) {
                        unawaited(music.togglePlay());
                        return;
                      }
                      unawaited(() async {
                        final ok = isPending
                            ? await music.acceptHandoverAndPlay(handover)
                            : await music.playTrack(handover.toTrackView());
                        if (!ok && context.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            SnackBar(
                              content: Text('暂时无法播放《${handover.title}》，请稍后重试'),
                              duration: const Duration(seconds: 2),
                              behavior: SnackBarBehavior.floating,
                            ),
                          );
                        }
                      }());
                    },
                    icon: Icon(primaryIcon, size: 13),
                    label: Text(primaryLabel),
                  ),
                  OutlinedButton.icon(
                    key: Key('chat_handover_enqueue_${handover.id}'),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: colors.inkDeep,
                      side: BorderSide(color: colors.hairlineWarm),
                      padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
                      minimumSize: const Size(0, 32),
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      textStyle: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500),
                    ),
                    onPressed: isQueuedNext
                        ? null
                        : () {
                            unawaited(() async {
                              final result = isPending
                                  ? await music.acceptHandoverEnqueueNext(handover)
                                  : await music.enqueueNext(handover.toTrackView());
                              if (!context.mounted) return;
                              final text = switch (result) {
                                MusicEnqueueNextResult.added =>
                                  '已将《${handover.title}》加入下一首',
                                MusicEnqueueNextResult.playedNow =>
                                  '已开始播放《${handover.title}》',
                                MusicEnqueueNextResult.alreadyCurrent =>
                                  '正在播放《${handover.title}》',
                                MusicEnqueueNextResult.failed =>
                                  '暂时无法加入《${handover.title}》，请稍后重试',
                              };
                              ScaffoldMessenger.of(context).showSnackBar(
                                SnackBar(
                                  content: Text(text),
                                  duration: const Duration(seconds: 2),
                                  behavior: SnackBarBehavior.floating,
                                ),
                              );
                            }());
                          },
                    icon: const Icon(PhosphorIconsLight.queue, size: 13),
                    label: Text(isQueuedNext ? '已在下一首' : '下一首'),
                  ),
                  if (isPending)
                    TextButton(
                      key: Key('chat_handover_dismiss_${handover.id}'),
                      style: TextButton.styleFrom(
                        foregroundColor: colors.inkQuiet,
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        minimumSize: const Size(0, 32),
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        textStyle: const TextStyle(fontSize: 12.5),
                      ),
                      onPressed: () {
                        unawaited(() async {
                          final ok = await music.dismissHandover(handover);
                          if (!ok && context.mounted) {
                            ScaffoldMessenger.of(context).showSnackBar(
                              const SnackBar(
                                content: Text('收起失败，请稍后重试'),
                                duration: Duration(seconds: 2),
                                behavior: SnackBarBehavior.floating,
                              ),
                            );
                          }
                        }());
                      },
                      child: const Text('收起'),
                    ),
                ],
              ),
            ],
          ),
        );
      },
    );
  }
}
