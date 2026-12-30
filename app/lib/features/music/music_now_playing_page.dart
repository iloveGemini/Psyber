import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/music/music_controller.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import '../hub/shelf_page.dart';
import 'music_comments_sheet.dart';
import 'music_vinyl_turntable.dart';

/// 沉浸播放详情页（Spec 13 §6.3 · 物理唱盘舞台）：
/// - 宽屏：左物理黑胶唱盘/极简唱臂/播控/实体白噪音控制台，右三合一 Tab（渐隐双语歌词或文稿 / 评论 / 双人记事）；
/// - 窄屏：顶部切换「播放 / 歌词 / 评论 / 记事」，点击歌词可直接跳转进度。
class MusicNowPlayingPage extends StatefulWidget {
  const MusicNowPlayingPage({
    super.key,
    required this.controller,
    this.onOpenQueue,
    this.onDiscussInChat,
  });

  final AppController controller;
  final VoidCallback? onOpenQueue;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicNowPlayingPage> createState() => _MusicNowPlayingPageState();
}

class _MusicNowPlayingPageState extends State<MusicNowPlayingPage> {
  double? _scrubSec;
  int _rightTab = 0; // 0: 歌词/文稿, 1: 评论, 2: 双人记事
  int _mobileTab = 0; // 0: 播放, 1: 歌词/文稿, 2: 评论, 3: 双人记事
  final ScrollController _lyricsScroll = ScrollController();
  String _lastScrolledLyricTrackId = '';
  int _lastScrolledLyricIdx = -1;
  String _transcriptTrackId = '';
  PodcastTranscriptStatusView? _transcript;
  bool _transcriptLoading = false;
  Timer? _transcriptPollTimer;


  static const _qualityLabels = <String, String>{
    'standard': '标准',
    'higher': '较高',
    'exhigh': '极高',
    'lossless': '无损',
  };

  @override
  void dispose() {
    _transcriptPollTimer?.cancel();
    _transcriptPollTimer = null;
    _lyricsScroll.dispose();
    super.dispose();
  }

  void _ensureTranscriptLoaded(String programId) {
    if (_transcriptTrackId == programId) return;
    _transcriptTrackId = programId;
    _transcript = null;
    _transcriptLoading = true;
    _transcriptPollTimer?.cancel();
    _transcriptPollTimer = null;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _transcriptTrackId != programId) return;
      unawaited(_fetchTranscript(programId, showSpinner: false));
    });
  }

  Future<void> _fetchTranscript(String programId, {bool showSpinner = false}) async {
    if (showSpinner && mounted) {
      setState(() => _transcriptLoading = true);
    }
    try {
      final res = await widget.controller.musicController.getPodcastTranscript(programId);
      if (!mounted || _transcriptTrackId != programId) return;
      setState(() {
        _transcript = res;
        _transcriptLoading = false;
      });
      if (res?.status == 'running') {
        _scheduleTranscriptPoll(programId);
      } else {
        _transcriptPollTimer?.cancel();
        _transcriptPollTimer = null;
      }
    } catch (_) {
      if (!mounted || _transcriptTrackId != programId) return;
      setState(() => _transcriptLoading = false);
    }
  }

  Future<void> _triggerTranscription(String programId, {bool force = false}) async {
    if (!mounted) return;
    setState(() => _transcriptLoading = true);
    try {
      final res = await widget.controller.musicController.triggerPodcastTranscription(
        programId,
        force: force,
      );
      if (!mounted || _transcriptTrackId != programId) return;
      setState(() {
        _transcript = res;
        _transcriptLoading = false;
      });
      if (res?.status == 'running') {
        _scheduleTranscriptPoll(programId);
      }
    } catch (err) {
      if (!mounted || _transcriptTrackId != programId) return;
      setState(() {
        _transcript = PodcastTranscriptStatusView(
          programId: programId,
          status: 'failed',
          error: err.toString().replaceFirst('Exception: ', ''),
        );
        _transcriptLoading = false;
      });
    }
  }

  void _scheduleTranscriptPoll(String programId) {
    _transcriptPollTimer?.cancel();
    _transcriptPollTimer = Timer(const Duration(seconds: 3), () {
      if (!mounted || _transcriptTrackId != programId) return;
      unawaited(_fetchTranscript(programId));
    });
  }

  String _formatClock(double sec) {
    final safe = sec.isFinite && sec > 0 ? sec.floor() : 0;
    final mins = safe ~/ 60;
    final rem = safe % 60;
    return '${mins.toString().padLeft(2, '0')}:${rem.toString().padLeft(2, '0')}';
  }

  IconData _playModeIcon(String mode) {
    return switch (mode) {
      'single' => PhosphorIconsLight.repeatOnce,
      'random' => PhosphorIconsLight.shuffle,
      _ => PhosphorIconsLight.repeat,
    };
  }

  String _playModeLabel(String mode) {
    return switch (mode) {
      'single' => '单曲循环',
      'random' => '随机播放',
      'loop' => '列表循环',
      _ => '顺序播放',
    };
  }

  Future<void> _selectQuality(String quality) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    try {
      await widget.controller.patchSettings({
        'music': {'neteaseQuality': quality},
      });
      await widget.controller.musicController.updateNeteaseQuality(quality);
    } catch (err) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('切换音质失败：$err'),
          behavior: SnackBarBehavior.floating,
        ),
      );
    }
  }

  void _maybeAutoScrollLyric(String trackId, int activeIdx) {
    if (trackId != _lastScrolledLyricTrackId) {
      _lastScrolledLyricTrackId = trackId;
      _lastScrolledLyricIdx = -1;
    }
    if (activeIdx < 0 || activeIdx == _lastScrolledLyricIdx) return;
    _lastScrolledLyricIdx = activeIdx;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_lyricsScroll.hasClients) return;
      final target = math.max(0.0, activeIdx * 48.0 - 110.0);
      final clamped = target.clamp(0.0, _lyricsScroll.position.maxScrollExtent);
      _lyricsScroll.animateTo(
        clamped,
        duration: const Duration(milliseconds: 260),
        curve: Curves.easeOutCubic,
      );
    });
  }

  Widget _buildPlaybackPane(
    BuildContext context,
    MusicController music, {
    required bool compact,
  }) {
    final colors = context.colors;
    final state = music.state;
    final track = state.currentTrack;
    final isNoise = state.soundTrackMode == 'noise';
    final queue = state.queue;

    final noiseOption = MusicSoundscapeConsole.optionFor(state.activeNoiseTrack);
    final noiseLabel = noiseOption.label;
    final headline = isNoise
        ? '白噪音 · $noiseLabel'
        : (track != null ? track.title : '唱片机静候中');
    final subtitle = isNoise
        ? (music.isPlaying ? '伴生声景播放中' : '已暂停')
        : (track != null
            ? [
                if (track.artist.trim().isNotEmpty) track.artist.trim(),
                if ((track.album ?? '').trim().isNotEmpty) track.album!.trim(),
              ].join(' · ')
            : '挑选一首歌或开启白噪音');

    final artSize = compact ? 208.0 : 248.0;

    return SingleChildScrollView(
      padding: EdgeInsets.fromLTRB(compact ? 20 : 26, 8, compact ? 20 : 26, 24),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          MusicVinylTurntable(
            coverUrl: isNoise ? null : track?.coverUrl,
            isPlaying: music.isPlaying,
            isNoise: isNoise,
            noiseLabel: noiseLabel,
            size: artSize,
            fallbackIcon: isNoise
                ? noiseOption.icon
                : PhosphorIconsLight.vinylRecord,
          ),
          const SizedBox(height: 20),
          Text(
            headline,
            textAlign: TextAlign.center,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: compact ? 19 : 21,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            subtitle,
            textAlign: TextAlign.center,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 13, color: colors.inkQuiet),
          ),
          if (!isNoise && track != null) ...[
            const SizedBox(height: 20),
            ListenableBuilder(
              listenable: music.progressTickNotifier,
              builder: (context, _) {
                final rawDuration = music.durationSec > 0
                    ? music.durationSec
                    : (track.durationSec > 0 ? track.durationSec : 0.0);
                final sliderMax = math.max(1.0, rawDuration);
                final sliderVal = (_scrubSec ?? music.positionSec).clamp(0.0, sliderMax);
                return Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    SliderTheme(
                      data: SliderTheme.of(context).copyWith(
                        trackHeight: 3,
                        thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 5.5),
                        overlayShape: const RoundSliderOverlayShape(overlayRadius: 12),
                        activeTrackColor: colors.accent,
                        inactiveTrackColor: colors.hairline,
                        thumbColor: colors.accent,
                      ),
                      child: Slider(
                        value: sliderVal,
                        min: 0,
                        max: sliderMax,
                        onChanged: rawDuration > 0 ? (v) => setState(() => _scrubSec = v) : null,
                        onChangeEnd: rawDuration > 0
                            ? (v) {
                                setState(() => _scrubSec = null);
                                unawaited(music.seek(v));
                              }
                            : null,
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 6),
                      child: Row(
                        children: [
                          Text(
                            _formatClock(sliderVal),
                            style: TextStyle(
                              fontSize: 11.5,
                              color: colors.inkQuiet,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                          const Spacer(),
                          Text(
                            _formatClock(rawDuration),
                            style: TextStyle(
                              fontSize: 11.5,
                              color: colors.inkQuiet,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                );
              },
            ),
          ] else
            const SizedBox(height: 22),
          const SizedBox(height: 12),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              IconButton(
                tooltip: _playModeLabel(state.playMode),
                onPressed: () => unawaited(music.cyclePlayMode()),
                icon: Icon(_playModeIcon(state.playMode), size: 20, color: colors.inkQuiet),
              ),
              const SizedBox(width: 8),
              IconButton(
                tooltip: '上一首',
                onPressed: queue.length > 1 ? () => unawaited(music.playPrev()) : null,
                icon: Icon(
                  PhosphorIconsLight.skipBack,
                  size: 24,
                  color: queue.length > 1 ? colors.inkDeep : colors.inkFaint,
                ),
              ),
              const SizedBox(width: 10),
              IconButton(
                key: const Key('now_playing_toggle_btn'),
                tooltip: music.isPlaying ? '暂停' : '播放',
                iconSize: 48,
                onPressed: () => unawaited(music.togglePlay()),
                icon: Icon(
                  music.isPlaying
                      ? PhosphorIconsFill.pauseCircle
                      : PhosphorIconsFill.playCircle,
                  size: 48,
                  color: colors.accent,
                ),
              ),
              const SizedBox(width: 10),
              IconButton(
                tooltip: '下一首',
                onPressed: (queue.length > 1 || music.isRoaming)
                    ? () => unawaited(music.playNext())
                    : null,
                icon: Icon(
                  PhosphorIconsLight.skipForward,
                  size: 24,
                  color: (queue.length > 1 || music.isRoaming)
                      ? colors.inkDeep
                      : colors.inkFaint,
                ),
              ),
              const SizedBox(width: 8),
              if (track != null &&
                  !isNoise &&
                  track.source == 'netease' &&
                  music.overview.neteaseAuth.isLoggedIn)
                IconButton(
                  tooltip: music.isCurrentLiked ? '取消红心' : '喜欢',
                  onPressed: () => unawaited(music.toggleLikeCurrent()),
                  icon: Icon(
                    music.isCurrentLiked
                        ? PhosphorIconsFill.heart
                        : PhosphorIconsLight.heart,
                    size: 20,
                    color: music.isCurrentLiked ? colors.dangerInk : colors.inkQuiet,
                  ),
                )
              else
                const SizedBox(width: 40),
            ],
          ),
          if (track != null && !isNoise && track.isPodcast) ...[
            const SizedBox(height: 12),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              alignment: WrapAlignment.center,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                OutlinedButton.icon(
                  key: const Key('now_playing_skip_back_15_btn'),
                  onPressed: () => unawaited(music.seekBy(-15)),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: colors.inkDeep,
                    side: BorderSide(color: colors.hairline),
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    minimumSize: const Size(0, 30),
                  ),
                  icon: const Icon(PhosphorIconsLight.clockCounterClockwise, size: 14),
                  label: const Text('-15s', style: TextStyle(fontSize: 12)),
                ),
                for (final speed in const <double>[0.8, 1.0, 1.25, 1.5, 2.0])
                  InkWell(
                    key: Key('now_playing_speed_$speed'),
                    borderRadius: BorderRadius.circular(999),
                    onTap: () => unawaited(music.setPlaybackRate(speed)),
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                      decoration: BoxDecoration(
                        color: (music.playbackRate - speed).abs() < 0.05
                            ? colors.accentSoft
                            : colors.letterSurface,
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(
                          color: (music.playbackRate - speed).abs() < 0.05
                              ? colors.accent.withValues(alpha: 0.45)
                              : colors.hairline,
                        ),
                      ),
                      child: Text(
                        '${speed == speed.roundToDouble() ? speed.toStringAsFixed(1) : speed}x',
                        style: TextStyle(
                          fontSize: 11.5,
                          fontWeight: (music.playbackRate - speed).abs() < 0.05
                              ? FontWeight.w600
                              : FontWeight.w400,
                          color: (music.playbackRate - speed).abs() < 0.05
                              ? colors.accent
                              : colors.inkQuiet,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                  ),
                OutlinedButton.icon(
                  key: const Key('now_playing_skip_forward_15_btn'),
                  onPressed: () => unawaited(music.seekBy(15)),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: colors.inkDeep,
                    side: BorderSide(color: colors.hairline),
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    minimumSize: const Size(0, 30),
                  ),
                  icon: const Icon(PhosphorIconsLight.clockClockwise, size: 14),
                  label: const Text('+15s', style: TextStyle(fontSize: 12)),
                ),
              ],
            ),
          ],
          if (track != null &&
              (music.isFmMode || (!isNoise && track.source == 'netease'))) ...[
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 6,
              alignment: WrapAlignment.center,
              children: [
                if (music.isFmMode)
                  ActionChip(
                    avatar: Icon(PhosphorIconsLight.trash, size: 14, color: colors.inkQuiet),
                    label: const Text('不喜欢', style: TextStyle(fontSize: 12)),
                    onPressed: () => unawaited(music.trashCurrentFmTrack()),
                  ),
                if (!isNoise && track.source == 'netease')
                  PopupMenuButton<String>(
                    tooltip: '音质偏好',
                    onSelected: (q) => unawaited(_selectQuality(q)),
                    itemBuilder: (_) => _qualityLabels.entries
                        .map(
                          (e) => PopupMenuItem<String>(
                            value: e.key,
                            child: Row(
                              children: [
                                Expanded(child: Text(e.value)),
                                if (music.neteaseQuality == e.key)
                                  Icon(PhosphorIconsLight.check, size: 15, color: colors.accent),
                              ],
                            ),
                          ),
                        )
                        .toList(growable: false),
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                      decoration: BoxDecoration(
                        color: colors.celadonWash,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        '音质 · ${_qualityLabels[music.neteaseQuality] ?? music.neteaseQuality}',
                        style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                      ),
                    ),
                  ),
              ],
            ),
          ],
          const SizedBox(height: 18),
          MusicSoundscapeConsole(
            activeNoiseId: state.activeNoiseTrack,
            isNoisePlaying: isNoise && music.isPlaying,
            onToggleNoise: (id) {
              if (isNoise && state.activeNoiseTrack == id && music.isPlaying) {
                unawaited(music.togglePlay());
              } else {
                unawaited(music.startWhiteNoise(id));
              }
            },
          ),
        ],
      ),
    );
  }

  Widget _buildLyricsPane(BuildContext context, MusicController music) {
    final colors = context.colors;
    final track = music.state.currentTrack;
    if (track != null && music.state.soundTrackMode != 'noise' && track.isPodcast) {
      return _buildPodcastTranscriptPane(context, music, track);
    }
    final lines = music.lyrics;

    if (lines.isEmpty) {
      return Center(
        child: Text(
          music.state.soundTrackMode == 'noise' ? '伴生声景无歌词' : '暂无时间轴歌词',
          style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
        ),
      );
    }

    return Column(
      children: [
        if (music.hasTranslatedLyrics)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                InkWell(
                  key: const Key('now_playing_tlyric_toggle'),
                  borderRadius: BorderRadius.circular(999),
                  onTap: music.toggleTranslatedLyrics,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    decoration: BoxDecoration(
                      color: music.showTranslatedLyrics
                          ? colors.accentSoft
                          : colors.celadonWash,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      music.showTranslatedLyrics ? '译 · 开' : '译 · 关',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: music.showTranslatedLyrics
                            ? colors.inkDeep
                            : colors.inkQuiet,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        Expanded(
          child: ListenableBuilder(
            listenable: music.progressTickNotifier,
            builder: (context, _) {
              final activeIdx = music.activeLyricIndex;
              _maybeAutoScrollLyric(music.state.currentTrack?.id ?? '', activeIdx);
              return ShaderMask(
            shaderCallback: (bounds) => const LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: [
                Colors.transparent,
                Colors.black,
                Colors.black,
                Colors.transparent,
              ],
              stops: [0.0, 0.08, 0.88, 1.0],
            ).createShader(bounds),
            blendMode: BlendMode.dstIn,
            child: ListView.builder(
              controller: _lyricsScroll,
              padding: const EdgeInsets.fromLTRB(28, 32, 28, 84),
              itemCount: lines.length,
              itemBuilder: (context, idx) {
                final line = lines[idx];
                final isActive = idx == activeIdx;
                final translated = music.showTranslatedLyrics
                    ? music.translatedTextFor(line.timeSec)
                    : null;
                return InkWell(
                  borderRadius: BorderRadius.circular(10),
                  onTap: () => unawaited(music.seek(line.timeSec)),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.center,
                      children: [
                        AnimatedDefaultTextStyle(
                          duration: const Duration(milliseconds: 220),
                          curve: Curves.easeOutCubic,
                          style: TextStyle(
                            fontSize: isActive ? 17 : 14.5,
                            height: 1.55,
                            fontWeight: isActive ? FontWeight.w600 : FontWeight.w400,
                            color: isActive
                                ? colors.inkDeep
                                : colors.inkQuiet.withValues(alpha: 0.78),
                          ),
                          child: Text(
                            line.text,
                            textAlign: TextAlign.center,
                          ),
                        ),
                        if (translated != null && translated.isNotEmpty) ...[
                          const SizedBox(height: 3),
                          Text(
                            translated,
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              fontSize: 12.5,
                              height: 1.45,
                              color: isActive
                                  ? colors.inkQuiet
                                  : colors.inkFaint,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                );
              },
            ),
              );
            },
          ),
        ),
      ],
    );
  }

  Widget _buildPodcastTranscriptPane(
    BuildContext context,
    MusicController music,
    MusicTrackView track,
  ) {
    final colors = context.colors;
    _ensureTranscriptLoaded(track.id);
    final tr = _transcript;
    final status = tr?.status ?? 'none';
    return ListView(
      key: const Key('podcast_transcript_pane'),
      padding: const EdgeInsets.fromLTRB(20, 12, 20, 32),
      children: [
        if (track.description != null && track.description!.trim().isNotEmpty) ...[
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '节目简介',
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkQuiet,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  track.description!.trim(),
                  style: TextStyle(
                    fontSize: 13,
                    height: 1.55,
                    color: colors.inkDeep,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 14),
        ],
        Row(
          children: [
            Text(
              '离线转写文稿',
              style: TextStyle(
                fontSize: 14,
                fontWeight: FontWeight.w600,
                color: colors.inkDeep,
              ),
            ),
            const Spacer(),
            if (status == 'ready')
              TextButton.icon(
                onPressed: _transcriptLoading
                    ? null
                    : () => unawaited(_triggerTranscription(track.id, force: true)),
                icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 14),
                label: const Text('重新转写', style: TextStyle(fontSize: 12)),
              ),
          ],
        ),
        const SizedBox(height: 8),
        if (_transcriptLoading && tr == null)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 28),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
          )
        else if (status == 'running')
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Row(
              children: [
                const SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Text(
                    '正在本地离线转写中（Apple 原生语音识别，无需联网）…',
                    style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                  ),
                ),
              ],
            ),
          )
        else if (status == 'unavailable')
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Text(
              tr?.error?.isNotEmpty == true
                  ? tr!.error!
                  : '当前服务端环境暂不支持 Apple 原生离线转写（需 macOS 26+）。',
              style: TextStyle(fontSize: 13, color: colors.inkQuiet, height: 1.5),
            ),
          )
        else if (status == 'failed')
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  tr?.error?.isNotEmpty == true ? '转写失败：${tr!.error}' : '转写失败，请稍后重试',
                  style: TextStyle(fontSize: 13, color: colors.dangerInk),
                ),
                const SizedBox(height: 10),
                OutlinedButton.icon(
                  key: const Key('podcast_transcribe_retry_btn'),
                  onPressed: _transcriptLoading
                      ? null
                      : () => unawaited(_triggerTranscription(track.id, force: true)),
                  icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 15),
                  label: const Text('重试离线转写'),
                ),
              ],
            ),
          )
        else if (status == 'ready' && tr != null && tr.segments.isNotEmpty)
          ListenableBuilder(
            listenable: music.progressTickNotifier,
            builder: (context, _) {
              final pos = music.positionSec;
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final seg in tr.segments)
                    Builder(
                      builder: (context) {
                        final isCurrent = pos >= seg.startSec &&
                            pos <= (seg.endSec > seg.startSec ? seg.endSec : seg.startSec + 4);
                        return InkWell(
                          borderRadius: BorderRadius.circular(8),
                          onTap: () => unawaited(music.seek(seg.startSec)),
                          child: Container(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                            decoration: BoxDecoration(
                              color: isCurrent ? colors.accentSoft : Colors.transparent,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                SizedBox(
                                  width: 48,
                                  child: Text(
                                    _formatClock(seg.startSec),
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: isCurrent ? colors.accent : colors.inkFaint,
                                      fontFeatures: const [FontFeature.tabularFigures()],
                                    ),
                                  ),
                                ),
                                Expanded(
                                  child: Text(
                                    seg.text,
                                    style: TextStyle(
                                      fontSize: 13.5,
                                      height: 1.5,
                                      fontWeight: isCurrent ? FontWeight.w600 : FontWeight.w400,
                                      color: isCurrent ? colors.inkDeep : colors.inkQuiet,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        );
                      },
                    ),
                ],
              );
            },
          )
        else if (status == 'ready' && tr?.fullText != null && tr!.fullText!.isNotEmpty)
          Text(
            tr.fullText!,
            style: TextStyle(fontSize: 13.5, height: 1.65, color: colors.inkDeep),
          )
        else
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '尚未生成本期节目的离线文稿。点击下方按钮将调用本机 Apple 原生语音引擎进行离线转写，生成后可点击任意段落跳转播放。',
                  style: TextStyle(fontSize: 13, color: colors.inkQuiet, height: 1.5),
                ),
                const SizedBox(height: 12),
                FilledButton.icon(
                  key: const Key('podcast_transcribe_trigger_btn'),
                  onPressed: _transcriptLoading
                      ? null
                      : () => unawaited(_triggerTranscription(track.id)),
                  style: FilledButton.styleFrom(
                    backgroundColor: colors.accent,
                    foregroundColor: Colors.white,
                  ),
                  icon: const Icon(PhosphorIconsLight.waveform, size: 16),
                  label: const Text('生成离线文稿'),
                ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _buildCommentsPane(MusicTrackView? track) {
    if (track == null || track.id.startsWith('local:')) {
      return Center(
        child: Text(
          '当前曲目暂无在线评论',
          style: TextStyle(fontSize: 13.5, color: context.colors.inkFaint),
        ),
      );
    }
    return MusicCommentsPanel(
      controller: widget.controller,
      trackId: track.id,
      trackTitle: track.title,
      trackArtist: track.artist,
      resourceType: track.isPodcast ? 'program' : 'song',
      onDiscussInChat: () {
        Navigator.of(context).pop();
        widget.onDiscussInChat?.call();
      },
    );
  }

  Widget _buildDualNotesPane() {
    return ShelfPage(
      controller: widget.controller,
      fixedKind: 'music',
      spaceTitle: '双人唱片架',
      embedded: true,
      isWide: false,
      showEmbeddedTitle: false,
      reserveMacTopInset: false,
      onDiscussInChat: () {
        Navigator.of(context).pop();
        widget.onDiscussInChat?.call();
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;

    return Scaffold(
      key: const Key('music_now_playing_page'),
      backgroundColor: colors.mineralCanvas,
      appBar: AppBar(
        backgroundColor: colors.mineralCanvas,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        leading: IconButton(
          key: const Key('now_playing_close_btn'),
          tooltip: '返回',
          icon: Icon(PhosphorIconsLight.caretDown, color: colors.inkDeep),
          onPressed: () => Navigator.of(context).pop(),
        ),
        // 窄屏下将 4 个视图标签移到 AppBar.bottom，避免与右侧「一起听」胶囊和队列按钮争抢宽度导致溢出
        bottom: isWide
            ? null
            : PreferredSize(
                preferredSize: const Size.fromHeight(44),
                child: Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        for (final (idx, label) in [
                          (0, '播放'),
                          (1, widget.controller.musicController.isCurrentPodcast ? '文稿' : '歌词'),
                          (2, '评论'),
                          (3, '记事'),
                        ])
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 4),
                            child: InkWell(
                              key: Key('now_playing_mobile_tab_$idx'),
                              borderRadius: BorderRadius.circular(999),
                              onTap: () => setState(() {
                                _mobileTab = idx;
                                if (idx == 1) _lastScrolledLyricIdx = -1;
                              }),
                              child: Container(
                                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                                decoration: BoxDecoration(
                                  color: _mobileTab == idx
                                      ? colors.accentSoft
                                      : Colors.transparent,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Text(
                                  label,
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: _mobileTab == idx
                                        ? FontWeight.w600
                                        : FontWeight.w400,
                                    color: _mobileTab == idx
                                        ? colors.inkDeep
                                        : colors.inkQuiet,
                                  ),
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
        actions: [
          ListenableBuilder(
            listenable: widget.controller.musicController,
            builder: (context, _) {
              final music = widget.controller.musicController;
              final active = music.listenTogether;
              return Padding(
                padding: const EdgeInsets.only(right: 2),
                child: Tooltip(
                  message: active ? '正在一起听（点击收起耳机）' : '递出另一只耳机（一起听）',
                  child: InkWell(
                    key: const Key('now_playing_listen_together_btn'),
                    borderRadius: BorderRadius.circular(999),
                    onTap: () => unawaited(music.setListenTogether(!active)),
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                      decoration: BoxDecoration(
                        color: active ? colors.accentSoft : Colors.transparent,
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(
                          color: active ? colors.accent.withValues(alpha: 0.45) : colors.hairline,
                        ),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            active ? PhosphorIconsFill.headphones : PhosphorIconsLight.headphones,
                            size: 14,
                            color: active ? colors.accent : colors.inkQuiet,
                          ),
                          const SizedBox(width: 4),
                          Text(
                            active ? '一起听中' : '一起听',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                              color: active ? colors.accent : colors.inkQuiet,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              );
            },
          ),
          if (widget.onOpenQueue != null)
            IconButton(
              key: const Key('now_playing_queue_btn'),
              tooltip: '播放队列',
              icon: Icon(PhosphorIconsLight.queue, color: colors.inkDeep),
              onPressed: widget.onOpenQueue,
            ),
          const SizedBox(width: 6),
        ],
      ),
      body: ListenableBuilder(
        listenable: widget.controller.musicController,
        builder: (context, _) {
          final music = widget.controller.musicController;
          final track = music.state.currentTrack;

          if (!isWide) {
            return switch (_mobileTab) {
              1 => _buildLyricsPane(context, music),
              2 => _buildCommentsPane(track),
              3 => _buildDualNotesPane(),
              _ => _buildPlaybackPane(context, music, compact: true),
            };
          }

          return Row(
            children: [
              SizedBox(
                width: 420,
                child: Center(
                  child: _buildPlaybackPane(context, music, compact: false),
                ),
              ),
              VerticalDivider(width: 1, color: colors.hairline),
              Expanded(
                child: Column(
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 10, 20, 10),
                      child: Center(
                        child: Container(
                          padding: const EdgeInsets.all(3),
                          decoration: BoxDecoration(
                            color: colors.celadonWash.withValues(alpha: 0.85),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              for (final (idx, label) in [
                                (0, track?.isPodcast == true ? '文稿' : '歌词'),
                                (1, '评论'),
                                (2, '双人记事'),
                              ])
                                InkWell(
                                  key: Key('now_playing_tab_$idx'),
                                  borderRadius: BorderRadius.circular(999),
                                  onTap: () => setState(() {
                                    _rightTab = idx;
                                    if (idx == 0) _lastScrolledLyricIdx = -1;
                                  }),
                                  child: Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 16,
                                      vertical: 6,
                                    ),
                                    decoration: BoxDecoration(
                                      color: _rightTab == idx
                                          ? colors.letterSurface
                                          : Colors.transparent,
                                      borderRadius: BorderRadius.circular(999),
                                    ),
                                    child: Text(
                                      label,
                                      style: TextStyle(
                                        fontSize: 13,
                                        fontWeight: _rightTab == idx
                                            ? FontWeight.w600
                                            : FontWeight.w400,
                                        color: _rightTab == idx
                                            ? colors.inkDeep
                                            : colors.inkQuiet,
                                      ),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                    ),
                    Expanded(
                      child: switch (_rightTab) {
                        1 => _buildCommentsPane(track),
                        2 => _buildDualNotesPane(),
                        _ => _buildLyricsPane(context, music),
                      },
                    ),
                  ],
                ),
              ),
            ],
          );
        },
      ),
    );
  }
}
