import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../shared/theme.dart';

/// Ring 1.5 活动伴看扩展渲染槽（ActivityPlugin UI Slot）：
/// 仅当服务端存在活跃会话（如观影伴看 cinema）时浮现在门楣下方；日常零占位。
class ActivityBannerSlot extends StatefulWidget {
  const ActivityBannerSlot({
    super.key,
    required this.session,
    required this.profile,
    required this.onEndActivity,
    this.pendingProposalsCount = 0,
    this.onOpenProposals,
    this.overlaySupported = false,
    this.overlayActive = false,
    this.overlayHotkeyLabel = '⌥ Space',
    this.onToggleOverlay,
    this.audioRewindEnabled = false,
    this.capturingAudio = false,
    this.onCaptureAudio,
    this.onResumeReading,
  });

  final ActivitySessionView session;
  final ConnectionProfile? profile;
  final Future<void> Function() onEndActivity;
  final int pendingProposalsCount;
  final VoidCallback? onOpenProposals;
  final bool overlaySupported;
  final bool overlayActive;
  final String overlayHotkeyLabel;
  final Future<void> Function()? onToggleOverlay;
  final bool audioRewindEnabled;
  final bool capturingAudio;
  final Future<void> Function()? onCaptureAudio;
  final VoidCallback? onResumeReading;

  @override
  State<ActivityBannerSlot> createState() => _ActivityBannerSlotState();
}

class _ActivityBannerSlotState extends State<ActivityBannerSlot> {
  bool _ending = false;

  @override
  void didUpdateWidget(covariant ActivityBannerSlot oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.session.id != widget.session.id && _ending) {
      _ending = false;
    }
  }

  Future<void> _handleEnd() async {
    if (_ending) return;
    final reqSessionId = widget.session.id;
    setState(() => _ending = true);
    try {
      await widget.onEndActivity();
    } catch (e) {
      if (!mounted || widget.session.id != reqSessionId) return;
      final messenger = ScaffoldMessenger.maybeOf(context);
      messenger
        ?..hideCurrentSnackBar()
        ..showSnackBar(
          SnackBar(
            content: Text('结束失败：$e'),
            duration: const Duration(seconds: 3),
          ),
        );
    } finally {
      if (mounted && widget.session.id == reqSessionId && _ending) {
        setState(() => _ending = false);
      }
    }
  }

  String _formatPosition(num? sec) {
    if (sec == null) return '';
    final total = sec.toInt().clamp(0, 864000);
    final m = (total ~/ 60).toString().padLeft(2, '0');
    final s = (total % 60).toString().padLeft(2, '0');
    return '$m:$s';
  }

  @override
  Widget build(BuildContext context) {
    final session = widget.session;
    final profile = widget.profile;
    final pendingProposalsCount = widget.pendingProposalsCount;
    final onOpenProposals = widget.onOpenProposals;
    final overlaySupported = widget.overlaySupported;
    final overlayActive = widget.overlayActive;
    final overlayHotkeyLabel = widget.overlayHotkeyLabel;
    final onToggleOverlay = widget.onToggleOverlay;
    final audioRewindEnabled = widget.audioRewindEnabled;
    final capturingAudio = widget.capturingAudio;
    final onCaptureAudio = widget.onCaptureAudio;
    final onResumeReading = widget.onResumeReading;
    final colors = context.colors;
    final isReading = session.slug == 'reading';
    final meta = session.metadata;
    final season = meta['season'];
    final episode = meta['episode'];
    final progressText = (meta['progress'] as String?)?.trim();
    final posSec = meta['positionSec'] as num?;
    final playbackState = meta['playbackState'] as String?;
    final isPaused = meta['isPaused'] == true || playbackState == 'paused';
    final bridgeConnected = meta['bridgeConnected'];
    final hasWindow = meta['hasWindow'];
    final frameUrl = meta['latestFrameUrl'] as String?;

    final subtitleParts = <String>[];
    if (isReading) {
      final ch = meta['chapterIndex'];
      final chTitle = (meta['chapterTitle'] as String?)?.trim();
      final pLabel = (meta['progressLabel'] as String?)?.trim();
      if (chTitle != null && chTitle.isNotEmpty) {
        subtitleParts.add(chTitle);
      } else if (ch != null) {
        subtitleParts.add('第 $ch 章');
      }
      if (pLabel != null && pLabel.isNotEmpty) {
        subtitleParts.add(pLabel);
      }
    } else {
      if (season != null || episode != null) {
        subtitleParts.add(
          '${season != null ? 'S$season' : ''}${episode != null ? 'E$episode' : ''}',
        );
      }
      if (progressText != null && progressText.isNotEmpty) {
        subtitleParts.add(progressText);
      } else if (posSec != null) {
        subtitleParts.add(_formatPosition(posSec));
      }
      if (isPaused) {
        subtitleParts.add('已暂停');
      }
      if (bridgeConnected == false) {
        subtitleParts.add('采集服务未连');
      } else if (hasWindow == false) {
        subtitleParts.add('暂未检测到视频窗口');
      }
    }

    return Container(
      key: const Key('activity_banner_slot'),
      decoration: BoxDecoration(
        color: colors.celadonWash,
        border: Border(bottom: BorderSide(color: colors.hairline)),
      ),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 820),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 8),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final hasOverlayButton = !isReading && overlaySupported && onToggleOverlay != null;
                final hasProposalsButton = !isReading && pendingProposalsCount > 0 && onOpenProposals != null;
                final hasResumeReadingButton = isReading && onResumeReading != null;
                final hasSecondaryActions =
                    hasOverlayButton || hasProposalsButton || hasResumeReadingButton;
                final stackActions = hasSecondaryActions && constraints.maxWidth < 500;

                final headerChildren = <Widget>[
                  if (!isReading && frameUrl != null && frameUrl.isNotEmpty && profile != null) ...[
                    ClipRRect(
                      borderRadius: BorderRadius.circular(6),
                      child: Image.network(
                        profile.resolveMediaUrl(frameUrl),
                        headers: {'Authorization': 'Bearer ${profile.token}'},
                        width: 52,
                        height: 32,
                        fit: BoxFit.cover,
                        errorBuilder: (_, __, ___) => Icon(
                          PhosphorIconsLight.filmStrip,
                          size: 18,
                          color: colors.inkDeep,
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                  ] else ...[
                    Icon(
                      isReading ? PhosphorIconsLight.bookOpenText : PhosphorIconsLight.filmStrip,
                      size: 18,
                      color: colors.inkDeep,
                    ),
                    const SizedBox(width: 8),
                  ],
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          isReading
                              ? (session.title.isEmpty ? '一起读进行中' : '正在一起读：${session.title}')
                              : (session.title.isEmpty ? '伴看进行中' : '正在一起看：${session.title}'),
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        if (session.isStale)
                          Text(
                            isReading ? '有一会儿没翻页了，要结束一起读吗？' : '暂停有一会儿了，要结束这场观影吗？',
                            style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          )
                        else if (subtitleParts.isNotEmpty)
                          Text(
                            subtitleParts.join(' · '),
                            style: TextStyle(
                              fontSize: 11.5,
                              color: (!isReading && (bridgeConnected == false || hasWindow == false))
                                  ? colors.thresholdAmber
                                  : colors.inkQuiet,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                      ],
                    ),
                  ),
                ];

                final hasAudioRewindButton =
                    audioRewindEnabled && onCaptureAudio != null && session.slug == 'cinema';
                final actionWidgets = <Widget>[
                  if (hasAudioRewindButton)
                    Tooltip(
                      message: '从伴看最近 60 秒缓存中捞回刚刚 15 秒剧声，挂到输入框待发区',
                      child: OutlinedButton.icon(
                        key: const Key('cinema_banner_audio_rewind_button'),
                        onPressed: capturingAudio ? null : () => unawaited(onCaptureAudio()),
                        icon: capturingAudio
                            ? SizedBox(
                                width: 12,
                                height: 12,
                                child: CircularProgressIndicator(
                                  strokeWidth: 1.6,
                                  color: colors.accent,
                                ),
                              )
                            : const Icon(PhosphorIconsLight.waveform, size: 13.5),
                        label: Text(
                          capturingAudio ? '回溯中…' : '捞 15s 剧声',
                          style: const TextStyle(fontSize: 11.5),
                        ),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                      ),
                    ),
                  if (hasOverlayButton)
                    Tooltip(
                      message: overlayActive
                          ? '退出全屏影院悬浮窗（快捷键 $overlayHotkeyLabel）'
                          : '开启全屏影院悬浮窗（可在全屏视频上方悬浮聊天，快捷键 $overlayHotkeyLabel）',
                      child: overlayActive
                          ? FilledButton.tonalIcon(
                              key: const Key('cinema_banner_overlay_button'),
                              onPressed: () => unawaited(onToggleOverlay()),
                              icon: const Icon(PhosphorIconsLight.pictureInPicture, size: 13.5),
                              label: const Text('悬浮中', style: TextStyle(fontSize: 11.5)),
                              style: FilledButton.styleFrom(
                                padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                                minimumSize: Size.zero,
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              ),
                            )
                          : OutlinedButton.icon(
                              key: const Key('cinema_banner_overlay_button'),
                              onPressed: () => unawaited(onToggleOverlay()),
                              icon: const Icon(PhosphorIconsLight.pictureInPicture, size: 13.5),
                              label: const Text('全屏悬浮', style: TextStyle(fontSize: 11.5)),
                              style: OutlinedButton.styleFrom(
                                padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                                minimumSize: Size.zero,
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              ),
                            ),
                    ),
                  if (hasProposalsButton)
                    FilledButton.tonalIcon(
                      key: const Key('cinema_banner_proposals_button'),
                      onPressed: onOpenProposals,
                      icon: const Icon(PhosphorIconsLight.userFocus, size: 13.5),
                      label: Text(
                        '$pendingProposalsCount 个角色待确认',
                        style: const TextStyle(fontSize: 11.5),
                      ),
                      style: FilledButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                    ),
                  if (hasResumeReadingButton)
                    FilledButton.tonalIcon(
                      key: const Key('reading_banner_resume_button'),
                      onPressed: onResumeReading,
                      icon: const Icon(PhosphorIconsLight.bookOpen, size: 13.5),
                      label: const Text('回到书页', style: TextStyle(fontSize: 11.5)),
                      style: FilledButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                    ),
                  TextButton(
                    key: const Key('end_activity_button'),
                    onPressed: _ending ? null : () => unawaited(_handleEnd()),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: Text(
                      _ending ? '结束中…' : (isReading ? '结束共读' : '结束伴看'),
                      style: const TextStyle(fontSize: 12),
                    ),
                  ),
                ];

                if (stackActions) {
                  return Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(children: headerChildren),
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        alignment: WrapAlignment.end,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: actionWidgets,
                      ),
                    ],
                  );
                }

                return Row(
                  children: [
                    ...headerChildren,
                    for (var i = 0; i < actionWidgets.length; i++) ...[
                      actionWidgets[i],
                      if (i < actionWidgets.length - 1) const SizedBox(width: 6),
                    ],
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}
