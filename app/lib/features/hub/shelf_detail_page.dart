import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'book_file_picker.dart';
import 'book_reader_page.dart';
import 'hub_models.dart';
import 'openlist_library_sheet.dart';

/// 「架子」作品详情页（Spec 07 §7.1–7.3：影视 / 音乐 / 书房）。
class ShelfDetailPage extends StatefulWidget {
  const ShelfDetailPage({
    super.key,
    required this.controller,
    required this.itemId,
    this.initialTitle,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onClose,
    this.imagePicker,
    this.bookFilePicker,
    this.onDiscussInChat,
    this.onOpenBookReader,
  });

  final AppController controller;
  final String itemId;
  final String? initialTitle;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final ValueChanged<bool>? onClose;
  final ImageFilePicker? imagePicker;
  final BookFilePicker? bookFilePicker;
  final VoidCallback? onDiscussInChat;
  final void Function(int? chapter, int? para)? onOpenBookReader;

  @override
  State<ShelfDetailPage> createState() => _ShelfDetailPageState();
}

class _ShelfDetailPageState extends State<ShelfDetailPage> {
  bool _loading = true;
  bool _busyAction = false;
  String? _error;
  HubItemDetail? _detail;

  /// 本地单次提前展开的剧情正文缓存（按 Spec 07 §7.1 不落库回执）
  final Map<String, HubPlotEntryView> _revealedPlots = <String, HubPlotEntryView>{};
  final Set<String> _resynthesizingPlotIds = <String>{};
  final Set<String> _deletingPlotIds = <String>{};
  bool _playingMusic = false;
  bool _lyricsExpanded = false;
  bool _loadingLyrics = false;
  HubMusicLyricsView? _lyrics;
  String? _lyricsError;
  HubBookTocView? _bookToc;
  bool _loadingBookToc = false;
  bool _tocExpanded = false;

  @override
  void initState() {
    super.initState();
    widget.controller.hubRevisionNotifier.addListener(_onHubUpdated);
    unawaited(_load());
  }

  @override
  void dispose() {
    widget.controller.hubRevisionNotifier.removeListener(_onHubUpdated);
    super.dispose();
  }

  void _onHubUpdated() {
    if (!mounted) return;
    unawaited(_load(silent: true));
  }

  Future<void> _load({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final d = await widget.controller.getHubItemDetail(widget.itemId);
      if (!mounted) return;
      setState(() {
        _detail = d;
        _loading = false;
        _error = null;
      });
      if (d != null && d.item.isBook && d.item.bookHasContent) {
        unawaited(_loadBookToc());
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
        _error = '读取作品详情失败';
      });
    }
  }

  String _residentName() {
    final name = widget.controller.identityNotifier.value.residentName?.trim();
    return (name != null && name.isNotEmpty)
        ? name
        : widget.controller.identityNotifier.value.residentSubject;
  }

  String? _resolveCoverUrl(HubItemRecord item) {
    final raw = item.coverUrl;
    final profile = widget.controller.profileNotifier.value;
    if (raw == null || raw.isEmpty || profile == null) return null;
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    return '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}$raw';
  }

  void _toast(String msg) {
    final messenger = ScaffoldMessenger.maybeOf(context);
    messenger?.hideCurrentSnackBar();
    messenger?.showSnackBar(
      SnackBar(content: Text(msg), duration: const Duration(seconds: 2)),
    );
  }

  Future<void> _runEnrich({int? tmdbId, String? mediaType}) async {
    final isMusic = _detail?.item.isMusic == true;
    setState(() => _busyAction = true);
    try {
      final updated = await widget.controller.enrichHubItem(
        widget.itemId,
        tmdbId: tmdbId,
        mediaType: mediaType,
      );
      await _load(silent: true);
      if (!mounted) return;
      final status = updated?.enrichStatus ?? '';
      if (isMusic) {
        if (status == 'done') {
          _toast('已同步网易云最新资料');
        } else if (status == 'not_found') {
          _toast('网易云未查到该条目信息');
        } else {
          _toast('网易云同步失败，请稍后重试');
        }
      } else if (status == 'done') {
        _toast('已更新 TMDB 资料（手改过的字段未覆盖）');
      } else if (status == 'no_key') {
        _toast('尚未配置 TMDB API Key，请在架子右上角填入');
      } else if (status == 'not_found') {
        _toast('TMDB 未查到同名作品，可点「换匹配」手动搜');
      } else {
        _toast('TMDB 补全失败，请稍后重试');
      }
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } finally {
      if (mounted) setState(() => _busyAction = false);
    }
  }

  Future<void> _playMusic({String? trackId, String? trackTitle}) async {
    if (_playingMusic) return;
    setState(() => _playingMusic = true);
    try {
      await widget.controller.playHubMusicItem(widget.itemId, trackId: trackId);
      if (mounted) {
        final label = trackTitle ?? _detail?.item.title ?? '音乐';
        _toast('已在唱片角开始播放《$label》');
      }
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('播放失败，请稍后重试');
    } finally {
      if (mounted) setState(() => _playingMusic = false);
    }
  }

  Future<void> _toggleLyrics() async {
    if (_lyricsExpanded) {
      setState(() => _lyricsExpanded = false);
      return;
    }
    setState(() => _lyricsExpanded = true);
    if (_lyrics != null || _loadingLyrics) return;
    setState(() {
      _loadingLyrics = true;
      _lyricsError = null;
    });
    try {
      final res = await widget.controller.getHubMusicLyrics(widget.itemId);
      if (!mounted) return;
      setState(() {
        _lyrics = res;
        _loadingLyrics = false;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loadingLyrics = false;
        _lyricsError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loadingLyrics = false;
        _lyricsError = '获取歌词失败';
      });
    }
  }

  Future<void> _openAddPlaylistTrackDialog() async {
    final queryCtrl = TextEditingController();
    List<HubMusicSearchCandidate> results = const <HubMusicSearchCandidate>[];
    bool searching = false;
    String? err;

    final picked = await showDialog<HubMusicSearchCandidate>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          final colors = ctx.colors;
          Future<void> doSearch() async {
            final q = queryCtrl.text.trim();
            if (q.isEmpty) return;
            setDialogState(() {
              searching = true;
              err = null;
            });
            try {
              final list = await widget.controller.searchHubMusic(q, type: 'track');
              if (!ctx.mounted) return;
              setDialogState(() {
                results = list;
                searching = false;
                if (list.isEmpty) err = '未找到匹配的网易云单曲';
              });
            } on ApiException catch (e) {
              if (!ctx.mounted) return;
              setDialogState(() {
                searching = false;
                err = e.message;
              });
            } catch (_) {
              if (!ctx.mounted) return;
              setDialogState(() {
                searching = false;
                err = '搜索失败';
              });
            }
          }

          return AlertDialog(
            backgroundColor: colors.letterSurface,
            title: Text('往主题歌单添一首歌', style: TextStyle(fontSize: 16, color: colors.inkDeep)),
            content: SizedBox(
              width: 440,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          key: const Key('playlist_add_track_input'),
                          controller: queryCtrl,
                          autofocus: true,
                          decoration: const InputDecoration(
                            labelText: '搜网易云单曲',
                            hintText: '输入歌名或歌手',
                            isDense: true,
                          ),
                          onSubmitted: (_) => unawaited(doSearch()),
                        ),
                      ),
                      const SizedBox(width: 8),
                      OutlinedButton(
                        key: const Key('playlist_add_track_search_btn'),
                        onPressed: searching ? null : () => unawaited(doSearch()),
                        child: Text(searching ? '搜中…' : '搜索'),
                      ),
                    ],
                  ),
                  if (err != null) ...[
                    const SizedBox(height: 8),
                    Text(err!, style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                  ],
                  if (results.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxHeight: 240),
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: results.length,
                        separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                        itemBuilder: (_, i) {
                          final c = results[i];
                          return ListTile(
                            dense: true,
                            contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                            title: Text(
                              c.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 13, color: colors.inkDeep),
                            ),
                            subtitle: Text(
                              [c.artist, if (c.album != null) '《${c.album}》'].join(' · '),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                            ),
                            trailing: FilledButton.tonal(
                              key: Key('playlist_pick_track_${c.neteaseId}'),
                              onPressed: () => Navigator.of(ctx).pop(c),
                              style: FilledButton.styleFrom(
                                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                                minimumSize: Size.zero,
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              ),
                              child: const Text('添加', style: TextStyle(fontSize: 12)),
                            ),
                          );
                        },
                      ),
                    ),
                  ],
                ],
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('关闭')),
            ],
          );
        },
      ),
    );

    if (picked != null && mounted) {
      try {
        await widget.controller.addHubPlaylistTrack(
          widget.itemId,
          neteaseId: picked.neteaseId,
          title: picked.title,
          artist: picked.artist,
          album: picked.album,
          durationSec: picked.durationSec,
          coverUrl: picked.coverUrl,
        );
        await _load(silent: true);
        if (mounted) _toast('已加入《${picked.title}》');
      } on ApiException catch (e) {
        if (mounted) _toast(e.message);
      } catch (_) {
        if (mounted) _toast('添加歌曲失败');
      }
    }
    WidgetsBinding.instance.addPostFrameCallback((_) => queryCtrl.dispose());
  }

  Future<void> _removePlaylistTrack(HubMusicTrackEntry track) async {
    try {
      await widget.controller.removeHubPlaylistTrack(widget.itemId, track.neteaseId);
      await _load(silent: true);
      if (mounted) _toast('已从歌单移除《${track.title}》');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('移除失败');
    }
  }

  Future<void> _openTmdbPicker() async {
    final detail = _detail;
    if (detail == null) return;
    final queryCtrl = TextEditingController(text: detail.item.title);
    List<TmdbSearchCandidate> results = const <TmdbSearchCandidate>[];
    String? searchErr;
    bool searching = false;

    final picked = await showDialog<TmdbSearchCandidate>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          final colors = ctx.colors;
          Future<void> doSearch() async {
            final q = queryCtrl.text.trim();
            if (q.isEmpty) return;
            setDialogState(() {
              searching = true;
              searchErr = null;
            });
            try {
              final list = await widget.controller.searchHubTmdb(q);
              setDialogState(() {
                results = list;
                searching = false;
                if (list.isEmpty) searchErr = '未找到匹配候选';
              });
            } on ApiException catch (e) {
              setDialogState(() {
                searching = false;
                searchErr = e.message;
              });
            } catch (_) {
              setDialogState(() {
                searching = false;
                searchErr = '搜索失败';
              });
            }
          }

          return AlertDialog(
            backgroundColor: colors.letterSurface,
            title: Text(
              '选择 TMDB 匹配',
              style: TextStyle(fontSize: 16, color: colors.inkDeep),
            ),
            content: SizedBox(
              width: 440,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: queryCtrl,
                          decoration: const InputDecoration(
                            hintText: '片名或英文原名',
                            isDense: true,
                          ),
                          onSubmitted: (_) => unawaited(doSearch()),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        onPressed: searching ? null : () => unawaited(doSearch()),
                        child: Text(searching ? '搜索中' : '搜索'),
                      ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  if (searchErr != null)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 8),
                      child: Text(
                        searchErr!,
                        style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                      ),
                    ),
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 280),
                    child: results.isEmpty
                        ? Center(
                            child: Text(
                              '输入片名并点「搜索」挑一条准确条目',
                              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                            ),
                          )
                        : ListView.separated(
                            shrinkWrap: true,
                            itemCount: results.length,
                            separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                            itemBuilder: (_, idx) {
                              final c = results[idx];
                              final kindTag = c.mediaType == 'tv' ? '剧集' : '电影';
                              return ListTile(
                                dense: true,
                                contentPadding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                                title: Text(
                                  '${c.title}${c.year != null ? '（${c.year}）' : ''}',
                                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                                ),
                                subtitle: Text(
                                  '$kindTag${c.originalTitle != null ? ' · ${c.originalTitle}' : ''}'
                                  '${c.overview != null ? '\n${c.overview}' : ''}',
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                ),
                                onTap: () => Navigator.of(ctx).pop(c),
                              );
                            },
                          ),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(),
                child: const Text('取消'),
              ),
            ],
          );
        },
      ),
    );
    queryCtrl.dispose();
    if (picked != null && mounted) {
      await _runEnrich(tmdbId: picked.tmdbId, mediaType: picked.mediaType);
    }
  }

  Future<void> _openEditObjectiveDialog() async {
    final detail = _detail;
    if (detail == null) return;
    final item = detail.item;
    final isMusic = item.isMusic;
    final isBook = item.isBook;
    final titleCtrl = TextEditingController(text: item.title);
    final subtitleCtrl = TextEditingController(text: item.subtitle ?? '');
    final creatorCtrl = TextEditingController(text: item.creator ?? '');
    final yearCtrl = TextEditingController(text: item.year?.toString() ?? '');
    final overviewCtrl = TextEditingController(text: item.overview ?? '');

    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) {
        final colors = ctx.colors;
        return AlertDialog(
          backgroundColor: colors.letterSurface,
          title: Text(
            isMusic
                ? '编辑音乐资料'
                : isBook
                    ? '编辑书籍资料'
                    : '编辑作品资料',
            style: TextStyle(fontSize: 16, color: colors.inkDeep),
          ),
          content: SizedBox(
            width: 440,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    isMusic
                        ? '你手改过的字段会自动锁定，以后网易云同步不会覆盖。'
                        : isBook
                            ? '手改字段会自动锁定，重新导入电子书时不会覆盖。'
                            : '你手改过的字段会自动锁定，以后 TMDB 补全不会覆盖。',
                    style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: titleCtrl,
                    decoration: InputDecoration(
                      labelText: isMusic
                          ? '名称'
                          : isBook
                              ? '书名'
                              : '片名',
                      isDense: true,
                    ),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: subtitleCtrl,
                    decoration: InputDecoration(
                      labelText: isMusic ? '副标题 / 收录信息' : '原名 / 副标题',
                      isDense: true,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        flex: 2,
                        child: TextField(
                          controller: creatorCtrl,
                          decoration: InputDecoration(
                            labelText: isMusic
                                ? '歌手 / 创建者'
                                : isBook
                                    ? '作者'
                                    : '导演 / 主创',
                            isDense: true,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: TextField(
                          controller: yearCtrl,
                          keyboardType: TextInputType.number,
                          decoration: const InputDecoration(labelText: '年份', isDense: true),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: overviewCtrl,
                    minLines: 3,
                    maxLines: 6,
                    decoration: InputDecoration(labelText: isMusic ? '简介' : '无剧透简介', isDense: true),
                  ),
                ],
              ),
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('保存')),
          ],
        );
      },
    );

    if (saved == true && mounted) {
      final patch = <String, Object?>{};
      final t = titleCtrl.text.trim();
      if (t.isNotEmpty && t != item.title) patch['title'] = t;
      final sub = subtitleCtrl.text.trim();
      if (sub != (item.subtitle ?? '')) patch['subtitle'] = sub.isEmpty ? null : sub;
      final cr = creatorCtrl.text.trim();
      if (cr != (item.creator ?? '')) patch['creator'] = cr.isEmpty ? null : cr;
      final yrStr = yearCtrl.text.trim();
      if (yrStr.isNotEmpty) {
        final parsedYr = int.tryParse(yrStr);
        final minYear = isBook ? 1400 : 1880;
        if (parsedYr == null || parsedYr < minYear || parsedYr > 2100) {
          _toast('年份格式无效（请填 $minYear–2100 的四位数字，或留空）');
          titleCtrl.dispose();
          subtitleCtrl.dispose();
          creatorCtrl.dispose();
          yearCtrl.dispose();
          overviewCtrl.dispose();
          return;
        }
        if (parsedYr != item.year) patch['year'] = parsedYr;
      } else if (item.year != null) {
        patch['year'] = null;
      }
      final ov = overviewCtrl.text.trim();
      if (ov != (item.overview ?? '')) patch['overview'] = ov.isEmpty ? null : ov;

      if (patch.isNotEmpty) {
        try {
          await widget.controller.patchHubItem(widget.itemId, patch);
          await _load(silent: true);
          if (mounted) _toast('已保存并锁定修改字段');
        } on ApiException catch (e) {
          if (mounted) _toast(e.message);
        }
      }
    }
    titleCtrl.dispose();
    subtitleCtrl.dispose();
    creatorCtrl.dispose();
    yearCtrl.dispose();
    overviewCtrl.dispose();
  }

  Future<void> _openEditUserStatusDialog() async {
    final detail = _detail;
    if (detail == null) return;
    final kind = detail.item.kind;
    final isMusic = detail.item.isMusic;
    final isBook = detail.item.isBook;
    final cur = detail.userParticipant;
    String status = cur?.status ?? (isMusic ? 'done' : 'doing');
    String? stance = cur?.stance;
    final progressCtrl = TextEditingController(text: cur?.progressLabel ?? '');
    final impressionCtrl = TextEditingController(text: cur?.impression ?? '');

    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          final colors = ctx.colors;
          return AlertDialog(
            backgroundColor: colors.letterSurface,
            title: Text(
              isMusic
                  ? '更新我的听歌记录'
                  : isBook
                      ? '更新我的阅读记录'
                      : '更新我的观看记录',
              style: TextStyle(fontSize: 16, color: colors.inkDeep),
            ),
            content: SizedBox(
              width: 420,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('状态', style: TextStyle(fontSize: 12.5, color: colors.inkQuiet)),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: hubParticipantStatuses.map((s) {
                        final selected = status == s;
                        return ChoiceChip(
                          label: Text(hubStatusLabel(s, kind: kind)),
                          selected: selected,
                          onSelected: (_) => setDialogState(() => status = s),
                        );
                      }).toList(growable: false),
                    ),
                    if (!isMusic) ...[
                      const SizedBox(height: 12),
                      TextField(
                        controller: progressCtrl,
                        decoration: InputDecoration(
                          labelText: '当前进度（选填）',
                          hintText: isBook ? '例如 第 5 章 或 第 3 章 第 12 段' : '例如 S1E04 23:40 或 第 5 集',
                          isDense: true,
                        ),
                      ),
                    ],
                    const SizedBox(height: 12),
                    Text('态度（选填）', style: TextStyle(fontSize: 12.5, color: colors.inkQuiet)),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: hubStances.map((st) {
                        final selected = stance == st;
                        return ChoiceChip(
                          label: Text(hubStanceLabel(st)),
                          selected: selected,
                          onSelected: (_) =>
                              setDialogState(() => stance = selected ? null : st),
                        );
                      }).toList(growable: false),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: impressionCtrl,
                      minLines: 2,
                      maxLines: 4,
                      decoration: InputDecoration(
                        labelText: isMusic ? '一句话听后感（选填）' : '一句话感想（选填）',
                        hintText: isMusic
                            ? '随手记一句整体感受，歌词摘录和长乐评写到下面'
                            : '随手记一句整体感受，长心得写到下面批注里',
                        isDense: true,
                      ),
                    ),
                  ],
                ),
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
              FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('保存')),
            ],
          );
        },
      ),
    );

    if (saved == true && mounted) {
      try {
        await widget.controller.updateHubUserParticipant(widget.itemId, <String, Object?>{
          'status': status,
          if (!isMusic)
            'progressLabel': progressCtrl.text.trim().isEmpty ? null : progressCtrl.text.trim(),
          'stance': stance,
          'impression': impressionCtrl.text.trim().isEmpty ? null : impressionCtrl.text.trim(),
        });
        await _load(silent: true);
        if (mounted) _toast('已更新我的记录');
      } on ApiException catch (e) {
        if (mounted) _toast(e.message);
      }
    }
    progressCtrl.dispose();
    impressionCtrl.dispose();
  }

  Future<void> _openReplyNoteDialog(HubNoteView rootNote) async {
    final parentWho = rootNote.actor == 'user' ? '我' : _residentName();
    final parentPreview = (rootNote.body ?? '').trim();
    final replyText = await showDialog<String>(
      context: context,
      builder: (_) => _HubNoteReplyDialog(
        title: '贴在$parentWho的纸条下面接茬',
        parentPreview: parentPreview,
        fieldKey: const Key('hub_note_reply_field'),
        submitKey: const Key('hub_note_reply_submit'),
      ),
    );
    if (replyText != null && replyText.trim().isNotEmpty && mounted) {
      try {
        await widget.controller.addHubNote(
          widget.itemId,
          body: replyText.trim(),
          replyToNoteId: rootNote.id,
        );
        await _load(silent: true);
      } on ApiException catch (e) {
        if (mounted) _toast(e.message);
      } catch (_) {
        if (mounted) _toast('贴回复纸条失败');
      }
    }
  }

  Future<void> _openAddOrEditNoteDialog({
    HubNoteView? existing,
    String? prefillQuote,
    String? prefillAnchor,
  }) async {
    final isMusic = _detail?.item.isMusic == true;
    final isBook = _detail?.item.isBook == true;
    final requireQuote = isBook && existing?.replyToNoteId == null;
    final bodyCtrl = TextEditingController(text: existing?.body ?? '');
    final quoteCtrl = TextEditingController(text: existing?.quoteText ?? prefillQuote ?? '');
    final anchorCtrl = TextEditingController(
      text: existing?.anchorLabel ??
          prefillAnchor ??
          (isMusic ? '' : (_detail?.userParticipant?.progressLabel ?? '')),
    );
    bool spoilerGuard = existing?.spoilerGuard ?? (!isMusic);
    String? quoteError;

    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          final colors = ctx.colors;
          return AlertDialog(
            backgroundColor: colors.letterSurface,
            title: Text(
              existing == null
                  ? (isMusic ? '写一条乐评 / 歌词摘录' : '写一条批注 / 心得')
                  : (isMusic ? '编辑乐评' : '编辑批注'),
              style: TextStyle(fontSize: 16, color: colors.inkDeep),
            ),
            content: SizedBox(
              width: 440,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    TextField(
                      controller: anchorCtrl,
                      decoration: InputDecoration(
                        labelText: isMusic ? '位置标记（选填）' : '位置锚点（选填，用于防剧透比对）',
                        hintText: isMusic ? '例如 副歌 / 尾奏 / 第 3 首' : '例如 S1E03 / 第 5 集 / 结局',
                        isDense: true,
                      ),
                    ),
                    const SizedBox(height: 8),
                    TextField(
                      controller: quoteCtrl,
                      minLines: 1,
                      maxLines: 3,
                      onChanged: (_) {
                        if (quoteError != null) {
                          setDialogState(() => quoteError = null);
                        }
                      },
                      decoration: InputDecoration(
                        labelText: isMusic
                            ? '歌词摘录（选填）'
                            : isBook
                                ? (requireQuote ? '引用原文（必填）' : '引用原文（选填）')
                                : '台词摘录（选填）',
                        errorText: quoteError,
                        isDense: true,
                      ),
                    ),
                    const SizedBox(height: 8),
                    TextField(
                      controller: bodyCtrl,
                      minLines: 3,
                      maxLines: 8,
                      autofocus: true,
                      decoration: InputDecoration(
                        labelText: isMusic ? '你的听后感或乐评' : '你的想法或心得',
                        isDense: true,
                      ),
                    ),
                    if (!isMusic) ...[
                      const SizedBox(height: 6),
                      SwitchListTile.adaptive(
                        contentPadding: EdgeInsets.zero,
                        dense: true,
                        title: Text(
                          '对进度落后的${_residentName()}折叠防剧透',
                          style: TextStyle(fontSize: 13, color: colors.inkDeep),
                        ),
                        value: spoilerGuard,
                        onChanged: (v) => setDialogState(() => spoilerGuard = v),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
              FilledButton(
                onPressed: () {
                  if (requireQuote && quoteCtrl.text.trim().isEmpty) {
                    setDialogState(() => quoteError = '书房批注需要填写正文引文');
                    return;
                  }
                  Navigator.of(ctx).pop(true);
                },
                child: const Text('保存'),
              ),
            ],
          );
        },
      ),
    );

    if (saved == true && mounted) {
      final body = bodyCtrl.text.trim();
      if (body.isNotEmpty) {
        try {
          if (existing == null) {
            await widget.controller.addHubNote(
              widget.itemId,
              body: body,
              noteType: quoteCtrl.text.trim().isNotEmpty ? 'excerpt' : 'note',
              quoteText: quoteCtrl.text.trim().isEmpty ? null : quoteCtrl.text.trim(),
              anchorLabel: anchorCtrl.text.trim().isEmpty ? null : anchorCtrl.text.trim(),
              spoilerGuard: spoilerGuard,
            );
          } else {
            await widget.controller.updateHubNote(widget.itemId, existing.id, <String, Object?>{
              'body': body,
              'quoteText': quoteCtrl.text.trim().isEmpty ? null : quoteCtrl.text.trim(),
              'anchorLabel': anchorCtrl.text.trim().isEmpty ? null : anchorCtrl.text.trim(),
              'spoilerGuard': spoilerGuard,
            });
          }
          await _load(silent: true);
        } on ApiException catch (e) {
          if (mounted) _toast(e.message);
        }
      }
    }
    bodyCtrl.dispose();
    quoteCtrl.dispose();
    anchorCtrl.dispose();
  }

  Future<void> _openSpoilerNote(HubNoteView note) async {
    try {
      await widget.controller.openHubNote(widget.itemId, note.id);
      await _load(silent: true);
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    }
  }

  Future<void> _revealPlot(HubPlotEntryView plot) async {
    try {
      final revealed = await widget.controller.revealHubPlot(widget.itemId, plot.id);
      if (!mounted || revealed == null) return;
      setState(() {
        _revealedPlots[plot.id] = revealed;
      });
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    }
  }

  Future<void> _resynthesizePlot(HubPlotEntryView plot) async {
    if (_resynthesizingPlotIds.contains(plot.id) || _deletingPlotIds.contains(plot.id)) {
      return;
    }
    setState(() => _resynthesizingPlotIds.add(plot.id));
    try {
      final updated = await widget.controller.resynthesizeHubPlot(widget.itemId, plot.id);
      if (!mounted) return;
      if (updated != null && _revealedPlots.containsKey(plot.id)) {
        if (!updated.locked) {
          setState(() => _revealedPlots[plot.id] = updated);
        } else {
          // 之前提前展开过的条目重跑后按最新正文重新展开一次，避免界面停留在旧实录缓存
          try {
            final refreshed = await widget.controller.revealHubPlot(widget.itemId, plot.id);
            if (mounted && refreshed != null) {
              setState(() => _revealedPlots[plot.id] = refreshed);
            }
          } catch (_) {
            if (mounted) setState(() => _revealedPlots.remove(plot.id));
          }
        }
      }
      await _load(silent: true);
      if (mounted) _toast('已重新总结分集剧情');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('重新总结失败，已保留原内容');
    } finally {
      if (mounted) {
        setState(() => _resynthesizingPlotIds.remove(plot.id));
      }
    }
  }

  Future<void> _confirmDeletePlot(HubPlotEntryView plot) async {
    if (_resynthesizingPlotIds.contains(plot.id) || _deletingPlotIds.contains(plot.id)) {
      return;
    }
    final label = plot.anchorLabel.isEmpty ? '正片' : plot.anchorLabel;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: ctx.colors.letterSurface,
        title: const Text('删除分集剧情'),
        content: Text('确定删除「$label」这条分集剧情吗？不会影响原本的伴看聊天记录。'),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: ctx.colors.dangerInk),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;

    setState(() => _deletingPlotIds.add(plot.id));
    try {
      await widget.controller.deleteHubPlot(widget.itemId, plot.id);
      if (!mounted) return;
      setState(() => _revealedPlots.remove(plot.id));
      await _load(silent: true);
      if (mounted) _toast('已删除分集剧情');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('删除分集剧情失败');
    } finally {
      if (mounted) {
        setState(() => _deletingPlotIds.remove(plot.id));
      }
    }
  }

  Future<void> _openMergeItemDialog() async {
    final detail = _detail;
    if (detail == null) return;
    final current = detail.item;
    if (!current.isScreen && !current.isMusic) return;

    List<HubItemSummary> allCandidates;
    try {
      allCandidates = await widget.controller.listHubItems(kind: current.kind, limit: 200);
    } catch (_) {
      if (mounted) _toast('拉取同品类条目失败');
      return;
    }
    if (!mounted) return;
    final others = allCandidates.where((s) => s.item.id != current.id).toList();
    if (others.isEmpty) {
      _toast('暂时没有其他可合并的条目');
      return;
    }

    int suspectScore(HubItemRecord other) {
      var score = 0;
      if (current.externalRef != null &&
          current.externalRef!.isNotEmpty &&
          current.externalRef == other.externalRef) {
        score += 100;
      }
      final curTitle = current.title.trim().toLowerCase();
      final othTitle = other.title.trim().toLowerCase();
      if (curTitle.isNotEmpty && othTitle.isNotEmpty) {
        if (curTitle == othTitle) {
          score += 60;
        } else if (curTitle.contains(othTitle) || othTitle.contains(curTitle)) {
          score += 25;
        }
      }
      if (current.year != null && other.year != null && current.year == other.year) {
        score += 15;
      }
      return score;
    }

    others.sort((a, b) {
      final sa = suspectScore(a.item);
      final sb = suspectScore(b.item);
      if (sa != sb) return sb.compareTo(sa);
      return b.item.updatedAt.compareTo(a.item.updatedAt);
    });

    final picked = await showDialog<HubItemSummary>(
      context: context,
      builder: (_) => _MergeItemPickerDialog(
        targetTitle: current.title,
        candidates: others,
        suspectScore: suspectScore,
      ),
    );
    if (picked == null || !mounted) return;

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) {
        final colors = ctx.colors;
        return AlertDialog(
          backgroundColor: colors.letterSurface,
          title: const Text('确认合并'),
          content: Text(
            '将《${picked.item.title}》的双方进度、批注、剧情和缺失片源并入当前《${current.title}》，并移除《${picked.item.title}》。',
            style: TextStyle(fontSize: 13.5, height: 1.5, color: colors.inkQuiet),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
            FilledButton(
              style: FilledButton.styleFrom(
                backgroundColor: colors.accent,
                foregroundColor: colors.onAccent,
              ),
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('确认合并'),
            ),
          ],
        );
      },
    );
    if (confirmed != true || !mounted) return;

    setState(() => _busyAction = true);
    try {
      final res = await widget.controller.mergeHubItems(
        current.id,
        sourceItemId: picked.item.id,
      );
      if (!mounted) return;
      if (res != null) {
        setState(() => _detail = res.detail);
        _toast('已合并《${picked.item.title}》到当前条目');
      }
      await _load(silent: true);
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('合并失败，请稍后重试');
    } finally {
      if (mounted) setState(() => _busyAction = false);
    }
  }

  Future<void> _confirmDeleteItem() async {
    final detail = _detail;
    if (detail == null) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: ctx.colors.letterSurface,
        title: const Text('从架子上移除'),
        content: Text('确定删除《${detail.item.title}》吗？它的双方进度、批注与已归档分集剧情会一并删除。'),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: ctx.colors.dangerInk),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed == true && mounted) {
      try {
        await widget.controller.deleteHubItem(widget.itemId);
        if (mounted) {
          if (widget.onClose != null) {
            widget.onClose!(true);
          } else {
            Navigator.of(context).pop(true);
          }
        }
      } on ApiException catch (e) {
        if (mounted) _toast(e.message);
      }
    }
  }

  Future<void> _launchWatchSource(HubItemRecord item, {String? startCinemaMode}) async {
    final ws = item.watchSource;
    if (ws == null || !ws.canLaunch) return;
    final res = await widget.controller.launchHubWatchSource(
      item,
      startCinemaMode: startCinemaMode,
    );
    if (!mounted) return;
    if (!res.ok && res.message != null && res.message!.isNotEmpty) {
      _toast(res.message!);
    }
  }

  Future<void> _bindOpenListSource() async {
    final detail = _detail;
    if (detail == null) return;
    final picked = await showOpenListLibraryDialog(
      context,
      widget.controller,
      bindMode: true,
      bindTargetTitle: detail.item.title,
    );
    if (picked == null || !mounted) return;
    try {
      await widget.controller.patchHubItem(widget.itemId, <String, Object?>{
        'watchSource': <String, Object?>{
          'kind': 'openlist',
          'appName': 'IINA',
          'bundleId': 'com.colliderli.iina',
          'openlistPath': picked.path,
          'openlistIsDir': picked.isDir,
          'openlistLastFile': null,
        },
      });
      if (!mounted) return;
      await _load(silent: true);
      if (mounted) _toast('已绑定 OpenList 片源：${picked.name}');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (e) {
      if (mounted) _toast('绑定片源失败：$e');
    }
  }

  Future<void> _unbindOpenListSource() async {
    try {
      await widget.controller.patchHubItem(widget.itemId, <String, Object?>{
        'watchSource': <String, Object?>{
          'openlistPath': null,
          'openlistIsDir': false,
          'openlistLastFile': null,
          'appName': null,
          'bundleId': null,
        },
      });
      if (!mounted) return;
      await _load(silent: true);
      if (mounted) _toast('已解绑 OpenList 片源');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (e) {
      if (mounted) _toast('解绑片源失败：$e');
    }
  }

  Future<void> _openEditWatchSourceDialog() async {
    final detail = _detail;
    if (detail == null) return;
    final ws = detail.item.watchSource;
    bool cleared = false;
    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => _WatchSourceUrlDialog(
        initialUrl: ws?.url ?? '',
        desktopAppLabel: ws?.hasApp == true ? (ws!.appName ?? ws.bundleId) : null,
        onSave: (raw) async {
          final rawUrl = raw.trim();
          try {
            await widget.controller.patchHubItem(widget.itemId, <String, Object?>{
              'watchSource': <String, Object?>{
                'url': rawUrl.isEmpty ? null : rawUrl,
              },
            });
            cleared = rawUrl.isEmpty;
            return null;
          } on ApiException catch (e) {
            return e.message;
          } catch (e) {
            return '保存失败：$e';
          }
        },
      ),
    );
    if (saved != true || !mounted) return;
    await _load(silent: true);
    if (mounted) _toast(cleared ? '已清空来源链接' : '已保存观看来源链接');
  }

  Widget _buildWatchSourceBar(HubItemDetail detail) {
    final colors = context.colors;
    final ws = detail.item.watchSource;
    final isOpenList = ws?.isOpenList == true;
    final hasApp = ws?.hasApp == true;
    final hasUrl = ws?.hasUrl == true;
    final openListDisplay = isOpenList
        ? 'IINA · OpenList（${ws!.openlistPath!.split('/').where((s) => s.isNotEmpty).lastOrNull ?? ws.openlistPath!}）'
        : null;
    final labelParts = <String>[
      if (openListDisplay != null)
        openListDisplay
      else if (hasApp)
        ws!.appName?.trim().isNotEmpty == true ? ws.appName!.trim() : ws.bundleId!,
      if (hasUrl) '已配链接',
    ];
    final sourceSummary = labelParts.isEmpty ? '暂未记录观看来源' : labelParts.join(' · ');
    return Container(
      key: const Key('hub_detail_watch_source_card'),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      child: isOpenList
          ? Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Icon(
                      PhosphorIconsLight.hardDrives,
                      size: 17,
                      color: colors.accent,
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '观看来源',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                          const SizedBox(height: 1),
                          Text(
                            sourceSummary,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    FilledButton.tonalIcon(
                      key: const Key('hub_detail_watch_source_launch'),
                      onPressed: () => unawaited(_launchWatchSource(detail.item)),
                      icon: const Icon(PhosphorIconsLight.play, size: 13),
                      label: const Text('IINA 播放', style: TextStyle(fontSize: 12)),
                      style: FilledButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                    ),
                    FilledButton.icon(
                      key: const Key('hub_detail_openlist_cowatch'),
                      onPressed: () => unawaited(
                        _launchWatchSource(detail.item, startCinemaMode: 'together'),
                      ),
                      icon: const Icon(PhosphorIconsLight.filmStrip, size: 13),
                      label: const Text('一起看', style: TextStyle(fontSize: 12)),
                      style: FilledButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                    ),
                    if (ws!.openlistIsDir)
                      OutlinedButton(
                        key: const Key('hub_detail_openlist_episodes'),
                        onPressed: () => unawaited(
                          showOpenListEpisodePickerDialog(context, widget.controller, detail.item),
                        ),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: const Text('选集', style: TextStyle(fontSize: 12)),
                      ),
                    TextButton(
                      key: const Key('hub_detail_openlist_bind'),
                      onPressed: () => unawaited(_bindOpenListSource()),
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      child: const Text('换片源', style: TextStyle(fontSize: 12)),
                    ),
                    TextButton(
                      key: const Key('hub_detail_openlist_unbind'),
                      onPressed: () => unawaited(_unbindOpenListSource()),
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      child: const Text('解绑', style: TextStyle(fontSize: 12)),
                    ),
                    TextButton(
                      key: const Key('hub_detail_watch_source_edit'),
                      onPressed: () => unawaited(_openEditWatchSourceDialog()),
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      child: Text(
                        hasUrl ? '编辑链接' : '补充链接',
                        style: const TextStyle(fontSize: 12),
                      ),
                    ),
                  ],
                ),
              ],
            )
          : Row(
              children: [
                Icon(
                  PhosphorIconsLight.televisionSimple,
                  size: 17,
                  color: ws?.canLaunch == true ? colors.accent : colors.inkQuiet,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '观看来源',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      const SizedBox(height: 1),
                      Text(
                        sourceSummary,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ],
                  ),
                ),
                TextButton(
                  key: const Key('hub_detail_openlist_bind'),
                  onPressed: () => unawaited(_bindOpenListSource()),
                  style: TextButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  child: const Text('绑定片库', style: TextStyle(fontSize: 12)),
                ),
                TextButton(
                  key: const Key('hub_detail_watch_source_edit'),
                  onPressed: () => unawaited(_openEditWatchSourceDialog()),
                  style: TextButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  child: Text(
                    hasUrl ? '编辑链接' : '补充链接',
                    style: const TextStyle(fontSize: 12),
                  ),
                ),
                if (ws?.canLaunch == true) ...[
                  const SizedBox(width: 6),
                  FilledButton.tonalIcon(
                    key: const Key('hub_detail_watch_source_launch'),
                    onPressed: () => unawaited(_launchWatchSource(detail.item)),
                    icon: const Icon(PhosphorIconsLight.play, size: 13),
                    label: const Text('继续观看', style: TextStyle(fontSize: 12)),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                  ),
                ],
              ],
            ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final detail = _detail;
    final titleText = detail?.item.title ?? widget.initialTitle ?? '作品详情';
    final isMusic = detail?.item.isMusic == true;
    final isBook = detail?.item.isBook == true;
    final isCustomPlaylist = detail?.item.isCustomPlaylist == true;
    final detailActions = <Widget>[
      if (detail != null) ...[
        if (!isCustomPlaylist && !isBook)
          IconButton(
            tooltip: isMusic ? '同步网易云资料' : '重拉 TMDB 资料',
            onPressed: _busyAction ? null : () => unawaited(_runEnrich()),
            icon: Icon(PhosphorIconsLight.arrowsClockwise, size: 19, color: colors.inkQuiet),
          ),
        PopupMenuButton<String>(
          icon: Icon(PhosphorIconsLight.dotsThreeVertical, size: 20, color: colors.inkQuiet),
          onSelected: (value) {
            if (value == 'edit') unawaited(_openEditObjectiveDialog());
            if (value == 'cover') unawaited(_changeCover());
            if (value == 'tmdb') unawaited(_openTmdbPicker());
            if (value == 'merge') unawaited(_openMergeItemDialog());
            if (value == 'attach_book') unawaited(_attachBookFile());
            if (value == 'reindex_book') unawaited(_reindexBook());
            if (value == 'delete') unawaited(_confirmDeleteItem());
          },
          itemBuilder: (_) => [
            const PopupMenuItem(value: 'edit', child: Text('编辑资料')),
            const PopupMenuItem(value: 'cover', child: Text('上传 / 更换封面')),
            if (isBook)
              PopupMenuItem(
                value: 'attach_book',
                child: Text(detail.item.bookHasContent ? '更换电子书文件' : '导入电子书（EPUB/TXT/MD）'),
              ),
            if (isBook && detail.item.bookHasContent)
              const PopupMenuItem(value: 'reindex_book', child: Text('重新解析章节目录')),
            if (!isMusic && !isBook) const PopupMenuItem(value: 'tmdb', child: Text('换一个 TMDB 匹配')),
            if (!isBook) const PopupMenuItem(value: 'merge', child: Text('合并重复条目…')),
            const PopupMenuItem(value: 'delete', child: Text('从架子上删除')),
          ],
        ),
      ],
    ];

    final bodyContent = _loading
        ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
        : _error != null || detail == null
            ? Center(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(_error ?? '未找到作品', style: TextStyle(color: colors.inkQuiet)),
                    const SizedBox(height: 8),
                    TextButton(onPressed: () => unawaited(_load()), child: const Text('重试')),
                  ],
                ),
              )
            : Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 820),
                  child: RefreshIndicator(
                    onRefresh: () => _load(silent: true),
                    child: ListView(
                      padding: EdgeInsets.fromLTRB(16, 8, 16, 36 + widget.bottomClearance),
                      children: [
                        _buildObjectiveCard(detail),
                        if (detail.item.isScreen) ...[
                          const SizedBox(height: 12),
                          _buildWatchSourceBar(detail),
                        ],
                        const SizedBox(height: 16),
                        _buildDualStatusSection(detail),
                        const SizedBox(height: 18),
                        if (detail.item.isMusic) ...[
                          if (detail.item.musicType == 'track')
                            _buildMusicLyricsSection(detail)
                          else
                            _buildMusicTracksSection(detail),
                        ] else if (detail.item.isBook) ...[
                          _buildBookSection(detail),
                        ] else if (detail.item.isScreen) ...[
                          _buildPlotsSection(detail),
                        ],
                        const SizedBox(height: 18),
                        _buildNotesSection(detail),
                      ],
                    ),
                  ),
                ),
              );

    if (widget.embedded) {
      final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
      final leftPad = (widget.isWide && widget.desktopSidebarCollapsed)
          ? (isMacOs ? 120.0 : 56.0)
          : 8.0;
      final rightPad = widget.isWide ? 56.0 : 8.0;
      final topPad = (!widget.isWide && isMacOs) ? 28.0 : 8.0;
      return ColoredBox(
        color: colors.mineralCanvas,
        child: SafeArea(
          bottom: false,
          child: Column(
            children: [
              Padding(
                padding: EdgeInsets.fromLTRB(leftPad, topPad, rightPad, 4),
                child: Row(
                  children: [
                    IconButton(
                      key: const Key('shelf_detail_back_button'),
                      tooltip: '返回架子',
                      onPressed: () => widget.onClose?.call(false),
                      icon: Icon(PhosphorIconsLight.arrowLeft, size: 19, color: colors.inkDeep),
                    ),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Text(
                        titleText,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                    ),
                    ...detailActions,
                  ],
                ),
              ),
              Expanded(child: bodyContent),
            ],
          ),
        ),
      );
    }

    return Scaffold(
      backgroundColor: colors.mineralCanvas,
      appBar: AppBar(
        backgroundColor: colors.mineralCanvas,
        surfaceTintColor: Colors.transparent,
        title: Text(
          titleText,
          style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: colors.inkDeep),
        ),
        actions: detailActions,
      ),
      body: bodyContent,
    );
  }

  Widget _buildObjectiveCard(HubItemDetail detail) {
    final colors = context.colors;
    final item = detail.item;
    final coverUrl = _resolveCoverUrl(item);
    final token = widget.controller.profileNotifier.value?.token;
    final isMusic = item.isMusic;
    final isBook = item.isBook;
    final enrichLabel = hubEnrichStatusLabel(item.enrichStatus, kind: item.kind);
    final canPlay = isMusic && (item.musicType == 'track' || item.tracks.isNotEmpty);

    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairline),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: isMusic ? 96 : 86,
            height: isMusic ? 96 : 124,
            decoration: BoxDecoration(
              color: colors.celadonWash,
              borderRadius: BorderRadius.circular(isMusic ? 10 : 8),
              border: Border.all(color: colors.hairline),
            ),
            clipBehavior: Clip.antiAlias,
            child: coverUrl != null && token != null
                ? Image.network(
                    coverUrl,
                    headers: {'Authorization': 'Bearer $token'},
                    fit: BoxFit.cover,
                    errorBuilder: (_, __, ___) => Icon(
                      isMusic
                          ? PhosphorIconsLight.vinylRecord
                          : isBook
                              ? PhosphorIconsLight.bookOpenText
                              : PhosphorIconsLight.filmSlate,
                      size: 28,
                      color: colors.inkFaint,
                    ),
                  )
                : Icon(
                    isMusic
                        ? PhosphorIconsLight.vinylRecord
                        : isBook
                            ? PhosphorIconsLight.bookOpenText
                            : PhosphorIconsLight.filmSlate,
                    size: 28,
                    color: colors.inkFaint,
                  ),
          ),
          const SizedBox(width: 14),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  item.title,
                  style: TextStyle(
                    fontSize: 18,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
                if (item.subtitle != null) ...[
                  const SizedBox(height: 2),
                  Text(
                    item.subtitle!,
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  ),
                ],
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  runSpacing: 4,
                  children: [
                    if (isMusic)
                      _tagChip(
                        hubMusicTypeLabel(
                          item.musicType,
                          isCustomPlaylist: item.isCustomPlaylist,
                        ),
                        accent: item.isCustomPlaylist,
                      ),
                    if (isBook)
                      _tagChip(
                        item.bookHasContent
                            ? '${(item.bookFormat ?? 'TXT').toUpperCase()} · 共 ${item.chapterCount ?? 0} 章'
                            : '纸质 / 外站手账',
                        accent: item.bookHasContent,
                      ),
                    if (item.year != null) _tagChip('${item.year}'),
                    if (isMusic && item.durationSec != null && item.durationSec! > 0)
                      _tagChip(hubFormatDuration(item.durationSec)),
                    if (isMusic &&
                        item.musicType != 'track' &&
                        (item.trackCount ?? item.tracks.length) > 0)
                      _tagChip('共 ${item.trackCount ?? item.tracks.length} 首'),
                    if (!isMusic && item.mediaType == 'tv')
                      _tagChip(
                        item.episodes != null ? '剧集 · 共 ${item.episodes} 集' : '剧集',
                      ),
                    if (!isMusic && item.mediaType == 'movie')
                      _tagChip(
                        item.runtimeMin != null ? '电影 · ${item.runtimeMin} 分钟' : '电影',
                      ),
                    for (final tag in item.tags.take(4)) _tagChip(tag),
                    if (enrichLabel.isNotEmpty && item.enrichStatus != 'done')
                      _tagChip(enrichLabel, amber: true),
                  ],
                ),
                if (item.creator != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    isMusic
                        ? '${item.musicType == 'playlist' ? '创建者' : '歌手'}：${item.creator}'
                        : isBook
                            ? '作者：${item.creator}'
                            : '主创 / 导演：${item.creator}',
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  ),
                ],
                if (isBook && item.bookPublisher != null) ...[
                  const SizedBox(height: 3),
                  Text(
                    '出版社：${item.bookPublisher}',
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  ),
                ],
                if (isMusic && item.albumName != null) ...[
                  const SizedBox(height: 3),
                  Text(
                    '所属专辑：《${item.albumName}》',
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  ),
                ],
                if (!isMusic && item.cast.isNotEmpty) ...[
                  const SizedBox(height: 4),
                  Text(
                    '主演：${item.cast.join(' / ')}',
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                  ),
                ],
                if (item.overview != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    item.overview!,
                    style: TextStyle(fontSize: 13, height: 1.5, color: colors.inkDeep),
                  ),
                ],
                if (canPlay) ...[
                  const SizedBox(height: 10),
                  FilledButton.tonalIcon(
                    key: const Key('hub_detail_play_music_button'),
                    onPressed: _playingMusic ? null : () => unawaited(_playMusic()),
                    icon: _playingMusic
                        ? const SizedBox(
                            width: 14,
                            height: 14,
                            child: CircularProgressIndicator(strokeWidth: 1.8),
                          )
                        : const Icon(PhosphorIconsLight.play, size: 15),
                    label: Text(
                      item.musicType == 'track' ? '在唱片角播放' : '整张送唱片角播放',
                      style: const TextStyle(fontSize: 12.5),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildDualStatusSection(HubItemDetail detail) {
    final kind = detail.item.kind;
    return LayoutBuilder(
      builder: (context, constraints) {
        final wide = constraints.maxWidth >= 560;
        final userCard = _buildParticipantCard(
          label: '我',
          kind: kind,
          participant: detail.userParticipant,
          editable: true,
        );
        final residentCard = _buildParticipantCard(
          label: _residentName(),
          kind: kind,
          participant: detail.residentParticipant,
          editable: false,
        );
        if (wide) {
          return Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(child: userCard),
              const SizedBox(width: 12),
              Expanded(child: residentCard),
            ],
          );
        }
        return Column(
          children: [
            userCard,
            const SizedBox(height: 10),
            residentCard,
          ],
        );
      },
    );
  }

  Widget _buildParticipantCard({
    required String label,
    required String kind,
    required HubParticipantRecord? participant,
    required bool editable,
  }) {
    final colors = context.colors;
    final isMusic = kind == 'music';
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                label,
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const SizedBox(width: 8),
              _tagChip(
                hubStatusLabel(participant?.status, kind: kind),
                accent: participant?.status == 'doing' || participant?.status == 'done',
              ),
              if (participant?.stance != null) ...[
                const SizedBox(width: 6),
                _tagChip(hubStanceLabel(participant!.stance), amber: true),
              ],
              const Spacer(),
              if (editable)
                TextButton.icon(
                  key: const Key('edit_user_status_button'),
                  style: TextButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  onPressed: () => unawaited(_openEditUserStatusDialog()),
                  icon: Icon(PhosphorIconsLight.pencilSimple, size: 14, color: colors.accent),
                  label: Text('编辑', style: TextStyle(fontSize: 12, color: colors.accent)),
                ),
            ],
          ),
          if (participant?.progressLabel != null) ...[
            const SizedBox(height: 6),
            Text(
              isMusic ? '记录：${participant!.progressLabel}' : '进度：${participant!.progressLabel}',
              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
            ),
          ],
          const SizedBox(height: 6),
          Text(
            participant?.impression ?? (isMusic ? '暂无听后感' : '暂无感想'),
            style: TextStyle(
              fontSize: 13,
              height: 1.45,
              color: participant?.impression != null ? colors.inkDeep : colors.inkFaint,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildMusicLyricsSection(HubItemDetail detail) {
    final colors = context.colors;
    return Column(
      key: const Key('hub_music_lyrics_section'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Text(
              '歌词与一键摘录',
              style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: colors.inkDeep),
            ),
            const Spacer(),
            TextButton.icon(
              key: const Key('hub_toggle_lyrics_button'),
              onPressed: () => unawaited(_toggleLyrics()),
              icon: Icon(
                _lyricsExpanded ? PhosphorIconsLight.caretUp : PhosphorIconsLight.musicNotes,
                size: 15,
              ),
              label: Text(_lyricsExpanded ? '收起歌词' : '展开歌词'),
            ),
          ],
        ),
        if (_lyricsExpanded) ...[
          const SizedBox(height: 6),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: _loadingLyrics
                ? const Padding(
                    padding: EdgeInsets.symmetric(vertical: 16),
                    child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                  )
                : _lyricsError != null
                    ? Text(_lyricsError!, style: TextStyle(fontSize: 12.5, color: colors.inkQuiet))
                    : (_lyrics == null || _lyrics!.lines.isEmpty)
                        ? Text('暂无歌词',
                            style: TextStyle(fontSize: 12.5, color: colors.inkQuiet))
                        : Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '点击歌词可摘录',
                                style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                              ),
                              const SizedBox(height: 8),
                              ConstrainedBox(
                                constraints: const BoxConstraints(maxHeight: 280),
                                child: ListView.builder(
                                  shrinkWrap: true,
                                  itemCount: _lyrics!.lines.length,
                                  itemBuilder: (_, idx) {
                                    final line = _lyrics!.lines[idx];
                                    return InkWell(
                                      borderRadius: BorderRadius.circular(6),
                                      onTap: () => unawaited(
                                        _openAddOrEditNoteDialog(
                                          prefillQuote: line.text,
                                          prefillAnchor: line.timeSec > 0
                                              ? hubFormatDuration(line.timeSec.round())
                                              : null,
                                        ),
                                      ),
                                      child: Padding(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 6,
                                          vertical: 4,
                                        ),
                                        child: Text(
                                          line.text,
                                          style: TextStyle(
                                            fontSize: 13,
                                            height: 1.45,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                      ),
                                    );
                                  },
                                ),
                              ),
                            ],
                          ),
          ),
        ],
      ],
    );
  }

  Widget _buildMusicTracksSection(HubItemDetail detail) {
    final colors = context.colors;
    final item = detail.item;
    final tracks = item.tracks;
    final isCustom = item.isCustomPlaylist;
    return Column(
      key: const Key('hub_music_tracks_section'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Text(
              '曲目表（${tracks.length}）',
              style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: colors.inkDeep),
            ),
            const Spacer(),
            if (isCustom)
              FilledButton.tonalIcon(
                key: const Key('hub_playlist_add_track_button'),
                onPressed: () => unawaited(_openAddPlaylistTrackDialog()),
                icon: const Icon(PhosphorIconsLight.plus, size: 15),
                label: const Text('添一首歌'),
              ),
          ],
        ),
        const SizedBox(height: 8),
        if (tracks.isEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Text(
              isCustom ? '歌单里还没有歌' : '暂无曲目表',
              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
            ),
          )
        else
          Material(
            color: colors.letterSurface,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
              side: BorderSide(color: colors.hairline),
            ),
            clipBehavior: Clip.antiAlias,
            child: ListView.separated(
              shrinkWrap: true,
              physics: const NeverScrollableScrollPhysics(),
              itemCount: tracks.length,
              separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
              itemBuilder: (_, idx) {
                final t = tracks[idx];
                final addedByLabel = t.addedBy == 'resident'
                    ? '${_residentName()}添加'
                    : t.addedBy == 'user'
                        ? '我添加'
                        : null;
                final sub = <String>[
                  t.artist,
                  if (t.durationSec != null && t.durationSec! > 0) hubFormatDuration(t.durationSec),
                  if (addedByLabel != null) addedByLabel,
                ].join(' · ');
                return ListTile(
                  key: Key('hub_track_row_${t.neteaseId}'),
                  dense: true,
                  leading: SizedBox(
                    width: 24,
                    child: Text(
                      '${idx + 1}',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 12, color: colors.inkFaint),
                    ),
                  ),
                  title: Text(
                    t.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                  ),
                  subtitle: Text(
                    sub,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                  trailing: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      IconButton(
                        tooltip: '从这首开始播',
                        constraints: const BoxConstraints.tightFor(width: 30, height: 30),
                        padding: EdgeInsets.zero,
                        icon: Icon(PhosphorIconsLight.playCircle, size: 19, color: colors.accent),
                        onPressed: _playingMusic
                            ? null
                            : () => unawaited(_playMusic(trackId: t.neteaseId, trackTitle: t.title)),
                      ),
                      if (isCustom)
                        IconButton(
                          key: Key('hub_track_remove_${t.neteaseId}'),
                          tooltip: '从歌单移除',
                          constraints: const BoxConstraints.tightFor(width: 30, height: 30),
                          padding: EdgeInsets.zero,
                          icon: Icon(PhosphorIconsLight.x, size: 15, color: colors.inkQuiet),
                          onPressed: () => unawaited(_removePlaylistTrack(t)),
                        ),
                    ],
                  ),
                  onTap: _playingMusic
                      ? null
                      : () => unawaited(_playMusic(trackId: t.neteaseId, trackTitle: t.title)),
                );
              },
            ),
          ),
      ],
    );
  }

  Widget _buildPlotsSection(HubItemDetail detail) {
    final colors = context.colors;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '伴看分集剧情（${detail.plots.length}）',
          style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: colors.inkDeep),
        ),
        const SizedBox(height: 8),
        if (detail.plots.isEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Text(
              '观影伴看结束后，会自动按集归档在这里。',
              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
            ),
          )
        else
          ...detail.plots.map((raw) {
            final plot = _revealedPlots[raw.id] ?? raw;
            final isResynthesizing = _resynthesizingPlotIds.contains(plot.id);
            final isDeleting = _deletingPlotIds.contains(plot.id);
            final isBusy = isResynthesizing || isDeleting;
            final isConcatFallback = plot.source != 'cinema_digest';
            final canResynthesize =
                !plot.locked &&
                plot.activitySessionId != null &&
                plot.activitySessionId!.trim().isNotEmpty;
            return Container(
              key: Key('hub_plot_${plot.id}'),
              margin: const EdgeInsets.only(bottom: 8),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: plot.locked ? colors.slipPaper : colors.letterSurface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(
                  color: plot.locked ? colors.hairlineWarm : colors.hairline,
                ),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.center,
                    children: [
                      Expanded(
                        child: Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            _tagChip(plot.anchorLabel.isEmpty ? '正片' : plot.anchorLabel, accent: true),
                            if (isConcatFallback)
                              _tagChip('伴看实录 · 未总结', amber: true)
                            else
                              Text(
                                '伴看摘要',
                                style: TextStyle(fontSize: 11, color: colors.inkFaint),
                              ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 4),
                      if (canResynthesize) ...[
                        if (isResynthesizing)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 6),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                SizedBox(
                                  width: 12,
                                  height: 12,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 1.6,
                                    color: colors.accent,
                                  ),
                                ),
                                const SizedBox(width: 5),
                                Text(
                                  '总结中…',
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                ),
                              ],
                            ),
                          )
                        else if (isConcatFallback)
                          TextButton.icon(
                            key: Key('resynthesize_plot_${plot.id}'),
                            style: TextButton.styleFrom(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                              minimumSize: Size.zero,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            ),
                            onPressed: isBusy ? null : () => unawaited(_resynthesizePlot(plot)),
                            icon: Icon(
                              PhosphorIconsLight.arrowsClockwise,
                              size: 13.5,
                              color: colors.accent,
                            ),
                            label: Text(
                              '重新总结',
                              style: TextStyle(fontSize: 12, color: colors.accent),
                            ),
                          )
                        else
                          IconButton(
                            key: Key('resynthesize_plot_${plot.id}'),
                            tooltip: '重新总结',
                            constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                            padding: EdgeInsets.zero,
                            icon: Icon(
                              PhosphorIconsLight.arrowsClockwise,
                              size: 14.5,
                              color: colors.inkQuiet,
                            ),
                            onPressed: isBusy ? null : () => unawaited(_resynthesizePlot(plot)),
                          ),
                      ],
                      IconButton(
                        key: Key('delete_plot_${plot.id}'),
                        tooltip: '删除',
                        constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                        padding: EdgeInsets.zero,
                        icon: Icon(
                          PhosphorIconsLight.trash,
                          size: 15,
                          color: colors.inkQuiet,
                        ),
                        onPressed: isBusy ? null : () => unawaited(_confirmDeletePlot(plot)),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  if (plot.locked)
                    Row(
                      children: [
                        Icon(PhosphorIconsLight.eyeSlash, size: 15, color: colors.thresholdAmber),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            '超出你当前进度，已自动防剧透折叠',
                            style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                          ),
                        ),
                        TextButton(
                          key: Key('reveal_plot_${plot.id}'),
                          onPressed: () => unawaited(_revealPlot(plot)),
                          child: const Text('提前看'),
                        ),
                      ],
                    )
                  else
                    Text(
                      plot.body ?? '',
                      style: TextStyle(fontSize: 13.5, height: 1.55, color: colors.inkDeep),
                    ),
                ],
              ),
            );
          }),
      ],
    );
  }

  Widget _buildNotesSection(HubItemDetail detail) {
    final colors = context.colors;
    final isMusic = detail.item.isMusic;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Text(
              isMusic
                  ? '双人乐评与歌词摘录（${detail.notes.length}）'
                  : '双人批注与摘录（${detail.notes.length}）',
              style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: colors.inkDeep),
            ),
            const Spacer(),
            FilledButton.tonalIcon(
              key: const Key('add_hub_note_button'),
              onPressed: () => unawaited(_openAddOrEditNoteDialog()),
              icon: const Icon(PhosphorIconsLight.plus, size: 15),
              label: Text(isMusic ? '写乐评' : '写批注'),
            ),
          ],
        ),
        const SizedBox(height: 8),
        if (detail.notes.isEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: colors.hairline),
            ),
            child: Text(
              isMusic ? '暂无乐评' : '暂无批注',
              style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
            ),
          )
        else
          ...groupHubNotesTwoLevel(detail.notes).map((thread) {
            final note = thread.root;
            final replies = thread.replies;
            final isMine = note.actor == 'user';
            final authorLabel = isMine ? '我' : _residentName();
            return Container(
              key: Key('hub_note_${note.id}'),
              margin: const EdgeInsets.only(bottom: 10),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: note.locked ? colors.slipPaper : colors.letterSurface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(
                  color: note.locked ? colors.hairlineWarm : colors.hairline,
                ),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Text(
                        authorLabel,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      if (note.anchorLabel != null) ...[
                        const SizedBox(width: 6),
                        _tagChip(note.anchorLabel!),
                      ],
                      if (note.openedByOtherAt != null) ...[
                        const SizedBox(width: 6),
                        Text(
                          isMine ? '${_residentName()}已拆阅' : '已拆阅',
                          style: TextStyle(fontSize: 11, color: colors.inkFaint),
                        ),
                      ],
                      const Spacer(),
                      if (!note.locked)
                        TextButton.icon(
                          key: Key('reply_note_${note.id}'),
                          style: TextButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 0),
                            minimumSize: const Size(0, 26),
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          onPressed: () => unawaited(_openReplyNoteDialog(note)),
                          icon: Icon(
                            PhosphorIconsLight.arrowBendDownRight,
                            size: 13,
                            color: colors.inkQuiet,
                          ),
                          label: Text(
                            '接茬',
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ),
                      if (isMine) ...[
                        IconButton(
                          tooltip: '编辑',
                          constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                          padding: EdgeInsets.zero,
                          icon: Icon(PhosphorIconsLight.pencilSimple, size: 15, color: colors.inkQuiet),
                          onPressed: () => unawaited(_openAddOrEditNoteDialog(existing: note)),
                        ),
                        IconButton(
                          tooltip: '删除',
                          constraints: const BoxConstraints.tightFor(width: 28, height: 28),
                          padding: EdgeInsets.zero,
                          icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.inkQuiet),
                          onPressed: () async {
                            try {
                              await widget.controller.deleteHubNote(widget.itemId, note.id);
                              await _load(silent: true);
                            } on ApiException catch (e) {
                              if (mounted) _toast(e.message);
                            } catch (_) {
                              if (mounted) _toast('删除批注失败');
                            }
                          },
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 6),
                  if (note.locked)
                    Row(
                      children: [
                        Icon(PhosphorIconsLight.lockSimple, size: 15, color: colors.thresholdAmber),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            '$authorLabel在${note.anchorLabel ?? '后面进度'}留了一条批注 · 追到这里自动展开',
                            style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                          ),
                        ),
                        TextButton(
                          key: Key('open_note_${note.id}'),
                          onPressed: () => unawaited(_openSpoilerNote(note)),
                          child: const Text('拆开看'),
                        ),
                      ],
                    )
                  else ...[
                    if (note.quoteText != null) ...[
                      Container(
                        width: double.infinity,
                        margin: const EdgeInsets.only(bottom: 6),
                        padding: const EdgeInsets.fromLTRB(10, 6, 10, 6),
                        decoration: BoxDecoration(
                          color: colors.celadonWash,
                          borderRadius: BorderRadius.circular(8),
                          border: Border(
                            left: BorderSide(color: colors.accent, width: 2.5),
                          ),
                        ),
                        child: Text(
                          note.quoteText!,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontStyle: FontStyle.italic,
                            color: colors.inkQuiet,
                          ),
                        ),
                      ),
                    ],
                    Text(
                      note.body ?? '',
                      style: TextStyle(fontSize: 13.5, height: 1.5, color: colors.inkDeep),
                    ),
                  ],
                  if (replies.isNotEmpty) ...[
                    const SizedBox(height: 10),
                    Container(
                      margin: const EdgeInsets.only(left: 10),
                      padding: const EdgeInsets.only(left: 10),
                      decoration: BoxDecoration(
                        border: Border(
                          left: BorderSide(color: colors.hairlineWarm, width: 2),
                        ),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          for (var i = 0; i < replies.length; i++) ...[
                            if (i > 0) const SizedBox(height: 8),
                            Builder(
                              builder: (ctx) {
                                final r = replies[i];
                                final rMine = r.actor == 'user';
                                final rAuthor = rMine ? '我' : _residentName();
                                return Container(
                                  key: Key('hub_note_${r.id}'),
                                  padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
                                  decoration: BoxDecoration(
                                    color: colors.slipPaper.withValues(alpha: 0.72),
                                    borderRadius: BorderRadius.circular(10),
                                    border: Border.all(
                                      color: colors.hairline.withValues(alpha: 0.7),
                                    ),
                                  ),
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Row(
                                        children: [
                                          Text(
                                            rAuthor,
                                            style: TextStyle(
                                              fontSize: 12,
                                              fontWeight: FontWeight.w600,
                                              color: rMine ? colors.accent : colors.statusSuccess,
                                            ),
                                          ),
                                          const Spacer(),
                                          if (rMine)
                                            IconButton(
                                              tooltip: '删除回复',
                                              constraints: const BoxConstraints.tightFor(
                                                width: 24,
                                                height: 24,
                                              ),
                                              padding: EdgeInsets.zero,
                                              icon: Icon(
                                                PhosphorIconsLight.trash,
                                                size: 13.5,
                                                color: colors.inkFaint,
                                              ),
                                              onPressed: () async {
                                                try {
                                                  await widget.controller
                                                      .deleteHubNote(widget.itemId, r.id);
                                                  await _load(silent: true);
                                                } on ApiException catch (e) {
                                                  if (mounted) _toast(e.message);
                                                }
                                              },
                                            ),
                                        ],
                                      ),
                                      const SizedBox(height: 3),
                                      if (r.locked)
                                        Row(
                                          children: [
                                            Expanded(
                                              child: Text(
                                                '$rAuthor留了一条防剧透接茬纸条',
                                                style: TextStyle(
                                                  fontSize: 12,
                                                  color: colors.inkQuiet,
                                                ),
                                              ),
                                            ),
                                            TextButton(
                                              key: Key('open_note_${r.id}'),
                                              onPressed: () => unawaited(_openSpoilerNote(r)),
                                              child: const Text('拆开看'),
                                            ),
                                          ],
                                        )
                                      else
                                        Text(
                                          r.body ?? '',
                                          style: TextStyle(
                                            fontSize: 13,
                                            height: 1.5,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                    ],
                                  ),
                                );
                              },
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            );
          }),
      ],
    );
  }

  Future<void> _loadBookToc() async {
    if (_loadingBookToc) return;
    setState(() => _loadingBookToc = true);
    try {
      final toc = await widget.controller.getHubBookToc(widget.itemId);
      if (mounted) {
        setState(() {
          _bookToc = toc;
          _loadingBookToc = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _loadingBookToc = false);
    }
  }

  Future<void> _openBookReader({int? chapter, int? para}) async {
    if (widget.onOpenBookReader != null) {
      widget.onOpenBookReader!(chapter, para);
      return;
    }
    final detail = _detail;
    if (detail == null) return;
    final userPart = detail.userParticipant;
    final decoded = userPart != null
        ? decodeBookProgress(userPart.progressValue)
        : (chapterIndex: 0, paraIndex: 0);
    final startCh = chapter ?? (decoded.chapterIndex > 0 ? decoded.chapterIndex : 1);
    final startPara = para ?? (chapter == null ? decoded.paraIndex : 0);

    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) => BookReaderPage(
          controller: widget.controller,
          itemId: detail.item.id,
          bookTitle: detail.item.title,
          initialChapter: startCh,
          initialPara: startPara,
          onDiscussInChat: widget.onDiscussInChat,
        ),
      ),
    );
    if (mounted) {
      unawaited(_load(silent: true));
    }
  }

  Future<void> _attachBookFile() async {
    if (_busyAction) return;
    final picker = widget.bookFilePicker ?? defaultPlatformBookFilePicker;
    final picked = await picker();
    if (picked == null || !mounted) return;
    setState(() => _busyAction = true);
    try {
      await widget.controller.importHubBook(
        itemId: widget.itemId,
        bytes: picked.bytes,
        filename: picked.filename,
      );
      await _load(silent: true);
      if (mounted) _toast('已导入电子书《${picked.filename}》');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('导入电子书失败');
    } finally {
      if (mounted) setState(() => _busyAction = false);
    }
  }

  Future<void> _reindexBook() async {
    if (_busyAction) return;
    setState(() => _busyAction = true);
    try {
      final toc = await widget.controller.reindexHubBook(widget.itemId);
      if (mounted) {
        setState(() => _bookToc = toc);
        await _load(silent: true);
        _toast('已重新解析目录（共 ${toc?.chapterCount ?? 0} 章）');
      }
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('重新解析失败');
    } finally {
      if (mounted) setState(() => _busyAction = false);
    }
  }

  Future<void> _changeCover() async {
    if (_busyAction) return;
    final picker = widget.imagePicker ?? defaultPlatformImagePicker;
    final picked = await picker();
    if (picked == null || picked.bytes.isEmpty || !mounted) return;
    setState(() => _busyAction = true);
    try {
      await widget.controller.uploadHubItemCover(
        widget.itemId,
        bytes: picked.bytes,
        filename: picked.filename,
        mimeType: picked.mimeType,
      );
      await _load(silent: true);
      if (mounted) _toast('封面已更新');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('上传封面失败');
    } finally {
      if (mounted) setState(() => _busyAction = false);
    }
  }

  Widget _buildBookSection(HubItemDetail detail) {
    final colors = context.colors;
    final item = detail.item;
    final hasContent = item.bookHasContent;
    final userPart = detail.userParticipant;
    final decodedUser = userPart != null
        ? decodeBookProgress(userPart.progressValue)
        : (chapterIndex: 0, paraIndex: 0);
    final chapters = _bookToc?.chapters ?? const <HubBookChapterSummary>[];

    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(PhosphorIconsLight.bookOpenText, size: 17, color: colors.inkDeep),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  hasContent
                      ? '暖纸书房 · ${item.chapterCount ?? chapters.length} 章${item.bookTotalChars != null ? ' · 约 ${(item.bookTotalChars! / 10000).toStringAsFixed(1)} 万字' : ''}'
                      : '纸质 / 外站书手账',
                  style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: colors.inkDeep),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (hasContent) ...[
            Wrap(
              spacing: 10,
              runSpacing: 8,
              children: [
                FilledButton.icon(
                  key: const Key('hub_book_open_reader_button'),
                  onPressed: _busyAction ? null : () => unawaited(_openBookReader()),
                  icon: const Icon(PhosphorIconsLight.bookOpen, size: 16),
                  label: Text(
                    decodedUser.chapterIndex > 0
                        ? '继续阅读（第 ${decodedUser.chapterIndex} 章）'
                        : '开始阅读',
                  ),
                ),
                OutlinedButton.icon(
                  onPressed: _loadingBookToc
                      ? null
                      : () {
                          setState(() => _tocExpanded = !_tocExpanded);
                          if (_tocExpanded && _bookToc == null) {
                            unawaited(_loadBookToc());
                          }
                        },
                  icon: Icon(
                    _tocExpanded ? PhosphorIconsLight.caretUp : PhosphorIconsLight.listBullets,
                    size: 16,
                  ),
                  label: Text(_tocExpanded ? '收起目录' : '展开目录'),
                ),
              ],
            ),
            if (_tocExpanded) ...[
              const SizedBox(height: 12),
              Divider(height: 1, color: colors.hairline),
              if (_loadingBookToc)
                const Padding(
                  padding: EdgeInsets.all(14),
                  child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                )
              else if (chapters.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(12),
                  child: Text('暂无章节', style: TextStyle(fontSize: 12.5, color: colors.inkQuiet)),
                )
              else
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 280),
                  child: ListView.separated(
                    shrinkWrap: true,
                    itemCount: chapters.length,
                    separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                    itemBuilder: (ctx, idx) {
                      final ch = chapters[idx];
                      final isUserCh = decodedUser.chapterIndex == ch.chapterIndex;
                      final isResidentCh = _bookToc?.residentCoord?.chapterIndex == ch.chapterIndex;
                      return ListTile(
                        dense: true,
                        contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                        title: Text(
                          '${ch.chapterIndex}. ${ch.title}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: isUserCh ? FontWeight.w600 : FontWeight.w400,
                            color: colors.inkDeep,
                          ),
                        ),
                        subtitle: Text(
                          '${ch.charCount} 字${isUserCh ? ' · 我在这里' : ''}${isResidentCh ? ' · ${_residentName()} 在这里' : ''}',
                          style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                        ),
                        trailing: Icon(PhosphorIconsLight.caretRight, size: 14, color: colors.inkFaint),
                        onTap: () => unawaited(_openBookReader(chapter: ch.chapterIndex, para: 0)),
                      );
                    },
                  ),
                ),
            ],
          ] else ...[
            Text(
              '导入电子书后可在此阅读与伴读。',
              style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkQuiet),
            ),
            const SizedBox(height: 10),
            FilledButton.tonalIcon(
              key: const Key('hub_book_attach_file_button'),
              onPressed: _busyAction ? null : () => unawaited(_attachBookFile()),
              icon: const Icon(PhosphorIconsLight.fileArrowUp, size: 16),
              label: const Text('导入电子书（EPUB / TXT / MD）'),
            ),
          ],
        ],
      ),
    );
  }

  Widget _tagChip(String text, {bool accent = false, bool amber = false}) {
    final colors = context.colors;
    final bg = amber
        ? colors.thresholdAmberSoft
        : accent
            ? colors.accentSoft
            : colors.celadonWash;
    final fg = amber
        ? colors.thresholdAmber
        : accent
            ? colors.accent
            : colors.inkQuiet;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        text,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: fg),
      ),
    );
  }
}

/// 独立管理 TextEditingController 生命周期，并在弹窗内提交与报错，避免输入无效链接时丢失内容。
class _WatchSourceUrlDialog extends StatefulWidget {
  const _WatchSourceUrlDialog({
    required this.initialUrl,
    required this.onSave,
    this.desktopAppLabel,
  });

  final String initialUrl;
  final String? desktopAppLabel;
  final Future<String?> Function(String url) onSave;

  @override
  State<_WatchSourceUrlDialog> createState() => _WatchSourceUrlDialogState();
}

class _WatchSourceUrlDialogState extends State<_WatchSourceUrlDialog> {
  late final TextEditingController _urlCtrl;
  bool _saving = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _urlCtrl = TextEditingController(text: widget.initialUrl);
  }

  @override
  void dispose() {
    _urlCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    final err = await widget.onSave(_urlCtrl.text);
    if (!mounted) return;
    if (err != null && err.isNotEmpty) {
      setState(() {
        _saving = false;
        _error = err;
      });
      return;
    }
    Navigator.of(context).pop<bool>(true);
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        '观看来源链接',
        style: TextStyle(fontSize: 16, color: colors.inkDeep),
      ),
      content: SizedBox(
        width: 420,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (widget.desktopAppLabel != null && widget.desktopAppLabel!.isNotEmpty) ...[
              Text(
                '已自动记录桌面端应用：${widget.desktopAppLabel}',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
              ),
              const SizedBox(height: 8),
            ],
            TextField(
              key: const Key('watch_source_url_input'),
              controller: _urlCtrl,
              enabled: !_saving,
              decoration: InputDecoration(
                labelText: '平台分享链接 / 网页链接（可选，供移动端拉起）',
                hintText: 'https://...',
                errorText: _error,
                errorMaxLines: 2,
                isDense: true,
              ),
              onSubmitted: (_) => unawaited(_submit()),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: _saving ? null : () => Navigator.of(context).pop<bool>(false),
          child: const Text('取消'),
        ),
        FilledButton(
          key: const Key('watch_source_save_button'),
          onPressed: _saving ? null : () => unawaited(_submit()),
          child: Text(_saving ? '保存中…' : '保存'),
        ),
      ],
    );
  }
}

class _HubNoteReplyDialog extends StatefulWidget {
  const _HubNoteReplyDialog({
    required this.title,
    required this.parentPreview,
    required this.fieldKey,
    required this.submitKey,
  });

  final String title;
  final String parentPreview;
  final Key fieldKey;
  final Key submitKey;

  @override
  State<_HubNoteReplyDialog> createState() => _HubNoteReplyDialogState();
}

class _HubNoteReplyDialogState extends State<_HubNoteReplyDialog> {
  final TextEditingController _ctrl = TextEditingController();

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        widget.title,
        style: TextStyle(fontSize: 15.5, color: colors.inkDeep),
      ),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (widget.parentPreview.isNotEmpty) ...[
                Container(
                  padding: const EdgeInsets.fromLTRB(10, 6, 10, 6),
                  decoration: BoxDecoration(
                    color: colors.celadonWash.withValues(alpha: 0.65),
                    borderRadius: BorderRadius.circular(8),
                    border: Border(left: BorderSide(color: colors.accent, width: 2.5)),
                  ),
                  child: Text(
                    widget.parentPreview,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 12, height: 1.45, color: colors.inkQuiet),
                  ),
                ),
                const SizedBox(height: 10),
              ],
              TextField(
                key: widget.fieldKey,
                controller: _ctrl,
                minLines: 2,
                maxLines: 6,
                autofocus: true,
                decoration: const InputDecoration(
                  labelText: '接一句纸条',
                  hintText: '顺着这条吐槽聊下去…',
                  isDense: true,
                ),
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          key: widget.submitKey,
          onPressed: () => Navigator.of(context).pop(_ctrl.text),
          child: const Text('贴上去'),
        ),
      ],
    );
  }
}

class _MergeItemPickerDialog extends StatefulWidget {
  const _MergeItemPickerDialog({
    required this.targetTitle,
    required this.candidates,
    required this.suspectScore,
  });

  final String targetTitle;
  final List<HubItemSummary> candidates;
  final int Function(HubItemRecord other) suspectScore;

  @override
  State<_MergeItemPickerDialog> createState() => _MergeItemPickerDialogState();
}

class _MergeItemPickerDialogState extends State<_MergeItemPickerDialog> {
  final TextEditingController _searchCtrl = TextEditingController();

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final q = _searchCtrl.text.trim().toLowerCase();
    final filtered = q.isEmpty
        ? widget.candidates
        : widget.candidates.where((s) {
            return s.item.title.toLowerCase().contains(q) ||
                (s.item.subtitle?.toLowerCase().contains(q) ?? false) ||
                (s.item.year?.toString().contains(q) ?? false);
          }).toList();
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        '合并重复条目到《${widget.targetTitle}》',
        style: TextStyle(fontSize: 15.5, color: colors.inkDeep),
      ),
      content: SizedBox(
        width: 440,
        height: 360,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            TextField(
              controller: _searchCtrl,
              onChanged: (_) => setState(() {}),
              decoration: const InputDecoration(
                hintText: '搜索片名 / 副标题 / 年份',
                isDense: true,
              ),
            ),
            const SizedBox(height: 10),
            Expanded(
              child: filtered.isEmpty
                  ? Center(
                      child: Text(
                        '没有匹配的条目',
                        style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                      ),
                    )
                  : ListView.separated(
                      itemCount: filtered.length,
                      separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                      itemBuilder: (_, idx) {
                        final entry = filtered[idx];
                        final item = entry.item;
                        final isSuspect = widget.suspectScore(item) >= 60;
                        final metaParts = <String>[
                          if (item.year != null) '${item.year}',
                          if (entry.noteCount > 0) '${entry.noteCount} 条批注',
                          if (entry.plotCount > 0) '${entry.plotCount} 条剧情',
                          if (item.watchSource != null &&
                              item.watchSource!.displayLabel.isNotEmpty)
                            item.watchSource!.displayLabel,
                        ];
                        return ListTile(
                          dense: true,
                          contentPadding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                          title: Row(
                            children: [
                              Expanded(
                                child: Text(
                                  item.title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                                ),
                              ),
                              if (isSuspect)
                                Container(
                                  margin: const EdgeInsets.only(left: 6),
                                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                  decoration: BoxDecoration(
                                    color: colors.celadonWash,
                                    borderRadius: BorderRadius.circular(8),
                                  ),
                                  child: Text(
                                    '疑似重复',
                                    style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                                  ),
                                ),
                            ],
                          ),
                          subtitle: metaParts.isNotEmpty
                              ? Text(
                                  metaParts.join(' · '),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                                )
                              : null,
                          onTap: () => Navigator.of(context).pop(entry),
                        );
                      },
                    ),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
      ],
    );
  }
}
