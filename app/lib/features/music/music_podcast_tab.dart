import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'music_comments_sheet.dart';
import 'music_cover_art.dart';
import 'music_track_tile.dart';

/// Spec 13 Phase 3 · 唱片机「播客」分区：
/// - 展示最近收听（含断点进度条与一键继续收听）、我的订阅（含订阅切换）、推荐播客；
/// - 点开任意播客进入 `PodcastRadioDetailPane`（含正序/倒序切换与分页加载单期节目）。
class MusicPodcastTab extends StatefulWidget {
  const MusicPodcastTab({
    super.key,
    required this.controller,
    required this.isVisible,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool isVisible;
  final VoidCallback? onDiscussInChat;

  @override
  State<MusicPodcastTab> createState() => _MusicPodcastTabState();
}

class _MusicPodcastTabState extends State<MusicPodcastTab> {
  bool _loading = false;
  bool _hasLoaded = false;
  String? _error;

  List<PodcastRecentItemView> _recent = const <PodcastRecentItemView>[];
  List<PodcastRadioView> _subscribed = const <PodcastRadioView>[];
  List<PodcastRadioView> _recommend = const <PodcastRadioView>[];
  PodcastRadioView? _openedRadio;
  int _reqEpoch = 0;

  @override
  void initState() {
    super.initState();
    if (widget.isVisible) {
      unawaited(_loadAll());
    }
  }

  @override
  void didUpdateWidget(covariant MusicPodcastTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isVisible && !oldWidget.isVisible && !_hasLoaded) {
      unawaited(_loadAll());
    }
  }

  Future<void> _loadAll() async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = ++_reqEpoch;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = widget.controller.api;
      final results = await Future.wait<dynamic>([
        api.getRecentPodcasts(profile, limit: 12).catchError((_) => const <PodcastRecentItemView>[]),
        api.getSubscribedPodcasts(profile).catchError((_) => const <PodcastRadioView>[]),
        api.getRecommendPodcasts(profile, limit: 12).catchError((_) => const <PodcastRadioView>[]),
      ]);
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _recent = results[0] as List<PodcastRecentItemView>;
        _subscribed = results[1] as List<PodcastRadioView>;
        _recommend = results[2] as List<PodcastRadioView>;
        _loading = false;
        _hasLoaded = true;
      });
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _loading = false;
        _hasLoaded = true;
      });
    }
  }

  Future<void> _toggleSubscribe(PodcastRadioView radio, bool nextSubscribed) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    try {
      final ok = await widget.controller.api.subscribePodcast(
        profile,
        rid: radio.id,
        subscribe: nextSubscribed,
      );
      if (!mounted || !ok) return;
      setState(() {
        if (nextSubscribed) {
          if (!_subscribed.any((r) => r.id == radio.id)) {
            _subscribed = [radio.copyWith(subscribed: true), ..._subscribed];
          }
        } else {
          _subscribed = _subscribed.where((r) => r.id != radio.id).toList(growable: false);
        }
        _recommend = _recommend
            .map((r) => r.id == radio.id ? r.copyWith(subscribed: nextSubscribed) : r)
            .toList(growable: false);
        if (_openedRadio?.id == radio.id) {
          _openedRadio = _openedRadio!.copyWith(subscribed: nextSubscribed);
        }
      });
    } catch (_) {
      // 静默忽略网络偶发异常
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    if (_openedRadio != null) {
      final radio = _openedRadio!;
      return PodcastRadioDetailPane(
        controller: widget.controller,
        radio: radio,
        onBack: () => setState(() => _openedRadio = null),
        onSubscriptionChanged: (sub) {
          setState(() {
            _openedRadio = radio.copyWith(subscribed: sub);
            if (sub) {
              if (!_subscribed.any((r) => r.id == radio.id)) {
                _subscribed = [radio.copyWith(subscribed: true), ..._subscribed];
              }
            } else {
              _subscribed = _subscribed.where((r) => r.id != radio.id).toList(growable: false);
            }
            _recommend = _recommend
                .map((r) => r.id == radio.id ? r.copyWith(subscribed: sub) : r)
                .toList(growable: false);
          });
        },
        onDiscussInChat: widget.onDiscussInChat,
      );
    }

    if (_loading && !_hasLoaded) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_error != null && _recent.isEmpty && _subscribed.isEmpty && _recommend.isEmpty) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(_error!, style: TextStyle(color: colors.inkQuiet)),
            const SizedBox(height: 10),
            TextButton(onPressed: _loadAll, child: const Text('重试')),
          ],
        ),
      );
    }

    return ListenableBuilder(
      listenable: widget.controller.musicController,
      builder: (context, _) {
        final music = widget.controller.musicController;
        final isLoggedIn = music.overview.neteaseAuth.isLoggedIn;
        final currentId = music.state.currentTrack?.id;
        return RefreshIndicator(
          onRefresh: _loadAll,
          child: ListView(
            key: const Key('music_podcast_tab_list'),
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 116),
            children: [
              if (_recent.isNotEmpty) ...[
                const _SectionHeader(title: '最近收听', subtitle: '自动记录断点进度'),
                const SizedBox(height: 8),
                for (final item in _recent)
                  _RecentPodcastTile(
                    item: item,
                    isActive: currentId == item.program.id,
                    onPlay: () {
                      final resumePos = item.completed ? 0.0 : item.positionSec;
                      unawaited(
                        music.playTrack(
                          item.program.toTrackView(),
                          startPositionSec: resumePos,
                        ),
                      );
                    },
                  ),
                const SizedBox(height: 18),
              ],
              _SectionHeader(
                title: '我的订阅',
                subtitle: isLoggedIn ? '${_subscribed.length} 档播客' : '登录网易云后同步',
              ),
              const SizedBox(height: 8),
              if (!isLoggedIn)
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
                  decoration: BoxDecoration(
                    color: colors.letterSurface,
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: colors.hairline),
                  ),
                  child: Text(
                    '在「我的」页扫码登录网易云后，可同步你订阅的播客电台。',
                    style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                  ),
                )
              else if (_subscribed.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Text(
                    '暂无已订阅播客，去下面推荐或搜索里逛逛吧',
                    style: TextStyle(fontSize: 13, color: colors.inkFaint),
                  ),
                )
              else
                for (final radio in _subscribed)
                  _PodcastRadioTile(
                    radio: radio,
                    onTap: () => setState(() => _openedRadio = radio),
                    onToggleSubscribe: () =>
                        unawaited(_toggleSubscribe(radio, !radio.subscribed)),
                  ),
              const SizedBox(height: 18),
              const _SectionHeader(title: '推荐播客', subtitle: '精选电台与深度对谈'),
              const SizedBox(height: 8),
              if (_recommend.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Text(
                    '暂无推荐播客',
                    style: TextStyle(fontSize: 13, color: colors.inkFaint),
                  ),
                )
              else
                for (final radio in _recommend)
                  _PodcastRadioTile(
                    radio: radio,
                    onTap: () => setState(() => _openedRadio = radio),
                    onToggleSubscribe: isLoggedIn
                        ? () => unawaited(_toggleSubscribe(radio, !radio.subscribed))
                        : null,
                  ),
            ],
          ),
        );
      },
    );
  }
}

/// 播客节目单详情页（可从播客 Tab 或搜索页内联打开）。
class PodcastRadioDetailPane extends StatefulWidget {
  const PodcastRadioDetailPane({
    super.key,
    required this.controller,
    required this.radio,
    required this.onBack,
    this.onSubscriptionChanged,
    this.onDiscussInChat,
  });

  final AppController controller;
  final PodcastRadioView radio;
  final VoidCallback onBack;
  final ValueChanged<bool>? onSubscriptionChanged;
  final VoidCallback? onDiscussInChat;

  @override
  State<PodcastRadioDetailPane> createState() => _PodcastRadioDetailPaneState();
}

class _PodcastRadioDetailPaneState extends State<PodcastRadioDetailPane> {
  static const int _pageSize = 30;
  late PodcastRadioView _radio;
  List<PodcastProgramView> _programs = const <PodcastProgramView>[];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasMore = false;
  bool _asc = false;
  int _totalCount = 0;
  String? _error;
  bool _subBusy = false;
  int _reqEpoch = 0;

  @override
  void initState() {
    super.initState();
    _radio = widget.radio;
    unawaited(_loadInitial());
  }

  Future<void> _loadInitial() async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = ++_reqEpoch;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = widget.controller.api;
      final results = await Future.wait<dynamic>([
        api.getPodcastDetail(profile, _radio.id).catchError((_) => null),
        api.getPodcastPrograms(profile, _radio.id, limit: _pageSize, offset: 0, asc: _asc),
      ]);
      if (!mounted || epoch != _reqEpoch) return;
      final detail = results[0] as PodcastRadioView?;
      final page = results[1] as PodcastProgramsPageView;
      setState(() {
        if (detail != null) _radio = detail;
        _programs = page.programs;
        _totalCount = page.count > 0 ? page.count : page.programs.length;
        _hasMore = page.hasMore;
        _loading = false;
      });
    } catch (err) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        _error = err.toString().replaceFirst('Exception: ', '');
        _loading = false;
      });
    }
  }

  Future<void> _loadMore() async {
    if (_loadingMore || !_hasMore) return;
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final epoch = _reqEpoch;
    setState(() => _loadingMore = true);
    try {
      final page = await widget.controller.api.getPodcastPrograms(
        profile,
        _radio.id,
        limit: _pageSize,
        offset: _programs.length,
        asc: _asc,
      );
      if (!mounted || epoch != _reqEpoch) return;
      setState(() {
        final seen = _programs.map((p) => p.id).toSet();
        final merged = [
          ..._programs,
          ...page.programs.where((p) => seen.add(p.id)),
        ];
        _programs = merged;
        _hasMore = page.hasMore;
        _loadingMore = false;
      });
    } catch (_) {
      if (!mounted || epoch != _reqEpoch) return;
      setState(() => _loadingMore = false);
    }
  }

  Future<void> _toggleSubscribe() async {
    if (_subBusy) return;
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final nextSub = !_radio.subscribed;
    setState(() => _subBusy = true);
    try {
      final ok = await widget.controller.api.subscribePodcast(
        profile,
        rid: _radio.id,
        subscribe: nextSub,
      );
      if (!mounted) return;
      if (ok) {
        setState(() => _radio = _radio.copyWith(subscribed: nextSub));
        widget.onSubscriptionChanged?.call(nextSub);
      }
    } finally {
      if (mounted) setState(() => _subBusy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ListenableBuilder(
      listenable: Listenable.merge([
        widget.controller.musicController,
        widget.controller.identityNotifier,
      ]),
      builder: (context, _) {
        final music = widget.controller.musicController;
        final residentName =
            widget.controller.identityNotifier.value.displayResidentName;
        final currentId = music.state.currentTrack?.id;
        final isLoggedIn = music.overview.neteaseAuth.isLoggedIn;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 16, 10),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  IconButton(
                    key: const Key('podcast_detail_back_btn'),
                    tooltip: '返回',
                    onPressed: widget.onBack,
                    icon: Icon(PhosphorIconsLight.arrowLeft, size: 19, color: colors.inkDeep),
                  ),
                  MusicCoverArt(
                    coverUrl: _radio.coverUrl,
                    size: 64,
                    borderRadius: 10,
                    fallbackIcon: PhosphorIconsLight.microphoneStage,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          _radio.title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 15.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          [
                            if (_radio.host.isNotEmpty) _radio.host,
                            if (_radio.category.isNotEmpty) _radio.category,
                            if (_totalCount > 0) '共 $_totalCount 期',
                          ].join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        ),
                        if (_radio.description.isNotEmpty) ...[
                          const SizedBox(height: 4),
                          Text(
                            _radio.description,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12, color: colors.inkFaint, height: 1.35),
                          ),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  if (isLoggedIn)
                    OutlinedButton.icon(
                      key: const Key('podcast_detail_subscribe_btn'),
                      onPressed: _subBusy ? null : _toggleSubscribe,
                      style: OutlinedButton.styleFrom(
                        foregroundColor: _radio.subscribed ? colors.inkQuiet : colors.accent,
                        side: BorderSide(
                          color: _radio.subscribed ? colors.hairline : colors.accent,
                        ),
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        minimumSize: const Size(0, 32),
                      ),
                      icon: Icon(
                        _radio.subscribed ? PhosphorIconsFill.check : PhosphorIconsLight.plus,
                        size: 14,
                      ),
                      label: Text(_radio.subscribed ? '已订阅' : '订阅', style: const TextStyle(fontSize: 12)),
                    ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
              child: Row(
                children: [
                  Text(
                    '单期节目',
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  ),
                  const Spacer(),
                  InkWell(
                    key: const Key('podcast_detail_sort_btn'),
                    borderRadius: BorderRadius.circular(999),
                    onTap: () {
                      setState(() => _asc = !_asc);
                      unawaited(_loadInitial());
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      decoration: BoxDecoration(
                        color: colors.letterSurface,
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            _asc
                                ? PhosphorIconsLight.sortAscending
                                : PhosphorIconsLight.sortDescending,
                            size: 13,
                            color: colors.inkQuiet,
                          ),
                          const SizedBox(width: 4),
                          Text(
                            _asc ? '正序' : '倒序',
                            style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                  : _error != null
                      ? Center(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                              const SizedBox(height: 8),
                              TextButton(onPressed: _loadInitial, child: const Text('重试')),
                            ],
                          ),
                        )
                      : _programs.isEmpty
                          ? Center(
                              child: Text(
                                '暂无单期节目',
                                style: TextStyle(fontSize: 13.5, color: colors.inkFaint),
                              ),
                            )
                          : ListView.builder(
                              padding: const EdgeInsets.fromLTRB(12, 6, 12, 116),
                              itemCount: _programs.length + (_hasMore ? 1 : 0),
                              itemBuilder: (context, idx) {
                                if (idx == _programs.length) {
                                  return Padding(
                                    padding: const EdgeInsets.symmetric(vertical: 12),
                                    child: Center(
                                      child: _loadingMore
                                          ? const SizedBox(
                                              width: 18,
                                              height: 18,
                                              child: CircularProgressIndicator(strokeWidth: 2),
                                            )
                                          : TextButton(
                                              onPressed: _loadMore,
                                              child: const Text('加载更多单期'),
                                            ),
                                    ),
                                  );
                                }
                                final prog = _programs[idx];
                                final isActive = currentId == prog.id;
                                final resProg = prog.residentProgress;
                                final userProg = prog.userProgress;
                                final resNote = resProg?.note?.trim() ?? '';
                                final userNote = userProg?.note?.trim() ?? '';
                                final hasResStatus = resProg != null &&
                                    (resProg.completed ||
                                        resProg.positionSec > 0 ||
                                        resNote.isNotEmpty);
                                final resLabel = resProg == null
                                    ? ''
                                    : resProg.completed
                                        ? '$residentName 已听'
                                        : resProg.positionSec > 0
                                            ? '$residentName 听到 ${formatMusicDuration(resProg.positionSec)}'
                                            : '$residentName 有备忘';
                                final metaText = [
                                  if (prog.publishedAt != null && prog.publishedAt! > 0)
                                    _formatPodcastDate(prog.publishedAt!),
                                  if (prog.durationSec > 0)
                                    formatMusicDuration(prog.durationSec),
                                ].join(' · ');

                                return ListTile(
                                  key: Key('podcast_program_tile_${prog.id}'),
                                  dense: true,
                                  contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                                  shape: RoundedRectangleBorder(
                                    borderRadius: BorderRadius.circular(10),
                                  ),
                                  tileColor: isActive ? colors.accentSoft : null,
                                  leading: SizedBox(
                                    width: 30,
                                    child: Center(
                                      child: isActive
                                          ? Icon(
                                              PhosphorIconsFill.waveform,
                                              size: 16,
                                              color: colors.accent,
                                            )
                                          : Text(
                                              '${prog.serialNum ?? (idx + 1)}',
                                              style: TextStyle(
                                                fontSize: 12,
                                                color: colors.inkFaint,
                                                fontFeatures: const [FontFeature.tabularFigures()],
                                              ),
                                            ),
                                    ),
                                  ),
                                  title: Text(
                                    prog.title,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 13.5,
                                      fontWeight: isActive ? FontWeight.w600 : FontWeight.w500,
                                      color: isActive ? colors.accent : colors.inkDeep,
                                    ),
                                  ),
                                  subtitle: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      const SizedBox(height: 2),
                                      Wrap(
                                        spacing: 6,
                                        runSpacing: 4,
                                        crossAxisAlignment: WrapCrossAlignment.center,
                                        children: [
                                          if (metaText.isNotEmpty)
                                            Text(
                                              metaText,
                                              style: TextStyle(
                                                fontSize: 11.5,
                                                color: colors.inkQuiet,
                                                fontFeatures: const [FontFeature.tabularFigures()],
                                              ),
                                            ),
                                          if (hasResStatus)
                                            _PodcastStatusPill(
                                              key: Key('podcast_program_resident_badge_${prog.id}'),
                                              label: resLabel,
                                              completed: resProg.completed,
                                              bgColor: resProg.completed
                                                  ? colors.celadonWash
                                                  : colors.accentSoft,
                                              fgColor: resProg.completed
                                                  ? colors.statusSuccess
                                                  : colors.accent,
                                            ),
                                          if (userProg?.completed == true)
                                            _PodcastStatusPill(
                                              key: Key('podcast_program_user_badge_${prog.id}'),
                                              label: '我已听',
                                              completed: true,
                                              bgColor: colors.letterSurface,
                                              fgColor: colors.inkQuiet,
                                            ),
                                        ],
                                      ),
                                      if (resNote.isNotEmpty) ...[
                                        const SizedBox(height: 4),
                                        Text(
                                          '“$resNote”',
                                          key: Key('podcast_program_resident_note_${prog.id}'),
                                          maxLines: 2,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: 12,
                                            color: colors.inkQuiet,
                                            height: 1.35,
                                          ),
                                        ),
                                      ],
                                      if (userNote.isNotEmpty) ...[
                                        const SizedBox(height: 3),
                                        Text(
                                          '我：“$userNote”',
                                          key: Key('podcast_program_user_note_${prog.id}'),
                                          maxLines: 2,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: 12,
                                            color: colors.inkQuiet,
                                            height: 1.35,
                                          ),
                                        ),
                                      ],
                                    ],
                                  ),
                                  trailing: IconButton(
                                    tooltip: '查看节目评论',
                                    visualDensity: VisualDensity.compact,
                                    onPressed: () => unawaited(
                                      showMusicCommentsSheet(
                                        context,
                                        controller: widget.controller,
                                        trackId: prog.id,
                                        trackTitle: prog.title,
                                        trackArtist: prog.host.isNotEmpty ? prog.host : prog.radioTitle,
                                        resourceType: 'program',
                                        onDiscussInChat: widget.onDiscussInChat,
                                      ),
                                    ),
                                    icon: Icon(
                                      PhosphorIconsLight.chatCircleText,
                                      size: 16,
                                      color: colors.inkFaint,
                                    ),
                                  ),
                                  onTap: () {
                                    final queue = _programs
                                        .map((p) => p.toTrackView())
                                        .toList(growable: false);
                                    unawaited(
                                      music.playTrack(prog.toTrackView(), queue: queue),
                                    );
                                  },
                                );
                              },
                            ),
            ),
          ],
        );
      },
    );
  }
}

class _PodcastStatusPill extends StatelessWidget {
  const _PodcastStatusPill({
    super.key,
    required this.label,
    required this.completed,
    required this.bgColor,
    required this.fgColor,
  });

  final String label;
  final bool completed;
  final Color bgColor;
  final Color fgColor;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
      decoration: BoxDecoration(
        color: bgColor,
        borderRadius: BorderRadius.circular(999),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (completed) ...[
            Icon(PhosphorIconsFill.checkCircle, size: 11, color: fgColor),
            const SizedBox(width: 3),
          ],
          Text(
            label,
            style: TextStyle(
              fontSize: 10.5,
              fontWeight: FontWeight.w500,
              color: fgColor,
              height: 1.2,
            ),
          ),
        ],
      ),
    );
  }
}

class _SectionHeader extends StatelessWidget {
  const _SectionHeader({required this.title, required this.subtitle});

  final String title;
  final String subtitle;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Row(
      children: [
        Text(
          title,
          style: TextStyle(
            fontSize: 14.5,
            fontWeight: FontWeight.w600,
            color: colors.inkDeep,
          ),
        ),
        const SizedBox(width: 8),
        Text(
          subtitle,
          style: TextStyle(fontSize: 12, color: colors.inkFaint),
        ),
      ],
    );
  }
}

class _RecentPodcastTile extends StatelessWidget {
  const _RecentPodcastTile({
    required this.item,
    required this.isActive,
    required this.onPlay,
  });

  final PodcastRecentItemView item;
  final bool isActive;
  final VoidCallback onPlay;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final prog = item.program;
    final dur = prog.durationSec;
    final ratio = dur > 0 ? (item.positionSec / dur).clamp(0.0, 1.0) : 0.0;
    final statusLabel = item.completed
        ? '已听完 · 重新收听'
        : item.positionSec > 5
            ? '继续收听 · ${formatMusicDuration(item.positionSec)}${dur > 0 ? ' / ${formatMusicDuration(dur)}' : ''}'
            : (dur > 0 ? formatMusicDuration(dur) : '点击收听');

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: onPlay,
        child: Container(
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(
            color: isActive ? colors.accentSoft : colors.letterSurface,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: isActive ? colors.accent.withValues(alpha: 0.35) : colors.hairline,
            ),
          ),
          child: Row(
            children: [
              MusicCoverArt(
                coverUrl: prog.coverUrl,
                size: 46,
                borderRadius: 8,
                fallbackIcon: PhosphorIconsLight.microphoneStage,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      prog.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w500,
                        color: isActive ? colors.accent : colors.inkDeep,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${prog.radioTitle.isNotEmpty ? prog.radioTitle : prog.host} · $statusLabel',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: colors.inkQuiet,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                    if (dur > 0) ...[
                      const SizedBox(height: 6),
                      ClipRRect(
                        borderRadius: BorderRadius.circular(999),
                        child: LinearProgressIndicator(
                          value: item.completed ? 1.0 : ratio,
                          minHeight: 3,
                          backgroundColor: colors.hairline,
                          color: colors.accent,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Icon(
                PhosphorIconsFill.playCircle,
                size: 26,
                color: colors.accent,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _PodcastRadioTile extends StatelessWidget {
  const _PodcastRadioTile({
    required this.radio,
    required this.onTap,
    this.onToggleSubscribe,
  });

  final PodcastRadioView radio;
  final VoidCallback onTap;
  final VoidCallback? onToggleSubscribe;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      leading: MusicCoverArt(
        coverUrl: radio.coverUrl,
        size: 46,
        borderRadius: 8,
        fallbackIcon: PhosphorIconsLight.microphoneStage,
      ),
      title: Text(
        radio.title,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: 13.5,
          fontWeight: FontWeight.w500,
          color: colors.inkDeep,
        ),
      ),
      subtitle: Text(
        [
          if (radio.host.isNotEmpty) radio.host,
          if (radio.programCount > 0) '${radio.programCount} 期',
          if (radio.category.isNotEmpty) radio.category,
        ].join(' · '),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
      ),
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (onToggleSubscribe != null)
            IconButton(
              tooltip: radio.subscribed ? '取消订阅' : '订阅播客',
              visualDensity: VisualDensity.compact,
              onPressed: onToggleSubscribe,
              icon: Icon(
                radio.subscribed
                    ? PhosphorIconsFill.bookmarkSimple
                    : PhosphorIconsLight.bookmarkSimple,
                size: 17,
                color: radio.subscribed ? colors.accent : colors.inkFaint,
              ),
            ),
          Icon(PhosphorIconsLight.caretRight, size: 16, color: colors.inkFaint),
        ],
      ),
      onTap: onTap,
    );
  }
}

String _formatPodcastDate(int epochMs) {
  final dt = DateTime.fromMillisecondsSinceEpoch(epochMs);
  final m = dt.month.toString().padLeft(2, '0');
  final d = dt.day.toString().padLeft(2, '0');
  return '${dt.year}-$m-$d';
}
