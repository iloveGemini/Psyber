import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/media/desktop_media.dart';
import '../../../core/models/models.dart';
import '../../../core/state/app_controller.dart';
import '../../../shared/media_actions.dart';
import '../../../shared/theme.dart';

/// 随手短视频渲染卡：
/// - 若已上传原始视频（`mediaHash` 非空）且当前端支持原生 AVKit 播放器，展示封面与「视频」徽章，点击直接弹出原生视频播放器；
/// - 否则（旧消息 / 超限回落抽帧 / 非苹果端）降级为关键帧轮播并标示帧数。
class VideoTile extends StatefulWidget {
  const VideoTile({
    super.key,
    required this.videoClip,
    required this.profile,
    this.controller,
    this.mediaTarget,
    this.onMoreMessageActions,
    this.showHoverActions = true,
  });

  final VideoClipInfo videoClip;
  final ConnectionProfile profile;
  final AppController? controller;
  final MediaActionTarget? mediaTarget;
  final VoidCallback? onMoreMessageActions;
  final bool showHoverActions;

  @override
  State<VideoTile> createState() => _VideoTileState();
}

class _VideoTileState extends State<VideoTile> {
  Timer? _timer;
  bool _playingFrames = false;
  bool _openingNativePlayer = false;
  int _frameIndex = 0;

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  MediaActionTarget? get _effectiveTarget {
    if (widget.mediaTarget != null) return widget.mediaTarget;
    final rawHash = widget.videoClip.mediaHash?.trim();
    if (rawHash == null || rawHash.isEmpty) return null;
    return MediaActionTarget(
      kind: MediaActionKind.video,
      mediaUrl: widget.profile.resolveMediaUrl('/api/v1/media/$rawHash'),
      mediaHash: rawHash,
      mimeType: widget.videoClip.mimeType ?? 'video/mp4',
      title: widget.videoClip.durationSec > 0
          ? '短视频 ${_formatDuration(widget.videoClip.durationSec)}'
          : '收藏视频',
    );
  }

  Future<void> _handleTap() async {
    final rawHash = widget.videoClip.mediaHash?.trim();
    if (rawHash != null &&
        rawHash.isNotEmpty &&
        DesktopMediaBridge.supportsNativeVideoPlayer) {
      if (_openingNativePlayer) return;
      setState(() => _openingNativePlayer = true);
      bool opened = false;
      try {
        opened = await DesktopMediaBridge.playVideo(
          url: widget.profile.resolveMediaUrl('/api/v1/media/$rawHash'),
          token: widget.profile.token,
          mediaHash: rawHash,
          mimeType: widget.videoClip.mimeType,
        );
      } finally {
        if (mounted) {
          setState(() => _openingNativePlayer = false);
        }
      }
      if (opened || !mounted) return;
    }
    _toggleFrameSlideshow();
  }

  void _toggleFrameSlideshow() {
    final total = widget.videoClip.frameHashes.length;
    if (total <= 1) return;
    if (_playingFrames) {
      _timer?.cancel();
      _timer = null;
      setState(() => _playingFrames = false);
      return;
    }
    setState(() {
      _playingFrames = true;
      _frameIndex = 0;
    });
    final intervalMs =
        ((widget.videoClip.durationSec * 1000) / total).round().clamp(350, 900);
    _timer = Timer.periodic(Duration(milliseconds: intervalMs), (timer) {
      if (!mounted) {
        timer.cancel();
        return;
      }
      setState(() {
        if (_frameIndex >= total - 1) {
          _playingFrames = false;
          _frameIndex = 0;
          timer.cancel();
          _timer = null;
        } else {
          _frameIndex += 1;
        }
      });
    });
  }

  String _formatDuration(double sec) {
    final s = sec.round().clamp(0, 3600);
    final mm = (s ~/ 60).toString();
    final ss = (s % 60).toString().padLeft(2, '0');
    return '$mm:$ss';
  }

  @override
  Widget build(BuildContext context) {
    final hashes = widget.videoClip.frameHashes;
    final hasRaw = widget.videoClip.hasRawVideo;
    if (hashes.isEmpty && !hasRaw) return const SizedBox.shrink();
    final activeHash = hashes.isNotEmpty
        ? hashes[_frameIndex.clamp(0, hashes.length - 1)]
        : null;
    final colors = context.colors;
    final target = _effectiveTarget;

    Widget card = GestureDetector(
      key: const Key('video_tile_card'),
      onTap: () => unawaited(_handleTap()),
      child: Container(
        width: 240,
        height: 160,
        decoration: BoxDecoration(
          color: Colors.black87,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: colors.hairline),
        ),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (activeHash != null)
              Image.network(
                widget.profile.resolveMediaUrl('/api/v1/media/$activeHash'),
                headers: {'Authorization': 'Bearer ${widget.profile.token}'},
                fit: BoxFit.cover,
                errorBuilder: (_, __, ___) => const Center(
                  child: Icon(
                    PhosphorIconsLight.filmStrip,
                    size: 28,
                    color: Colors.white70,
                  ),
                ),
              )
            else
              const Center(
                child: Icon(
                  PhosphorIconsLight.filmStrip,
                  size: 28,
                  color: Colors.white70,
                ),
              ),
            if (!_playingFrames)
              Center(
                child: Container(
                  width: 44,
                  height: 44,
                  decoration: const BoxDecoration(
                    color: Colors.black54,
                    shape: BoxShape.circle,
                  ),
                  child: _openingNativePlayer
                      ? const Padding(
                          padding: EdgeInsets.all(11),
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: Colors.white,
                          ),
                        )
                      : const Icon(
                          PhosphorIconsFill.play,
                          color: Colors.white,
                          size: 20,
                        ),
                ),
              ),
            Positioned(
              left: 8,
              top: 8,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                decoration: BoxDecoration(
                  color: Colors.black54,
                  borderRadius: BorderRadius.circular(6),
                ),
                child: Text(
                  hasRaw && !_playingFrames
                      ? '视频'
                      : '${_frameIndex + 1}/${hashes.length} 帧',
                  style: const TextStyle(fontSize: 10.5, color: Colors.white),
                ),
              ),
            ),
            if (widget.videoClip.durationSec > 0)
              Positioned(
                right: 8,
                bottom: 8,
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(
                    color: Colors.black54,
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    _formatDuration(widget.videoClip.durationSec),
                    style: const TextStyle(fontSize: 11, color: Colors.white),
                  ),
                ),
              ),
          ],
        ),
      ),
    );

    if (target != null) {
      card = SizedBox(
        width: 240,
        height: 160,
        child: MediaHoverOverlay(
          profile: widget.profile,
          target: target,
          controller: widget.controller,
          onMoreMessageActions: widget.onMoreMessageActions,
          showHoverControls: widget.showHoverActions,
          child: card,
        ),
      );
    }

    return card;
  }
}
