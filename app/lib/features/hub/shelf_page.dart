import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/desktop_media.dart';
import '../../core/media/image_picker.dart';
import '../../core/music/music_controller.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../core/storage/session_storage.dart';
import '../../core/models/models.dart';
import '../../shared/theme.dart';
import 'book_file_picker.dart';
import 'book_reader_page.dart';
import 'book_shelf_views.dart';
import 'hub_models.dart';
import 'reader_font_loader.dart';
import 'shelf_detail_page.dart';

/// 作品列表与直达消费基座（Spec 07 / Spec 12）：
/// - 传入 [fixedKind]（`'book'` / `'music'` / `'screen'`）时作为独立生活空间页（书架 / 唱片机 / 影院）；
/// - [fixedKind] 为空时保留旧版三品类切换壳以兼容独立调用与历史测试。
class ShelfPage extends StatefulWidget {
  const ShelfPage({
    super.key,
    required this.controller,
    this.fixedKind,
    this.spaceTitle,
    this.headerBanner,
    this.scrollableHeader = false,
    this.embedded = false,
    this.isWide = false,
    this.showEmbeddedTitle = true,
    this.reserveMacTopInset = true,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.bookFilePicker,
    this.bookFilesPicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final String? fixedKind;
  final String? spaceTitle;
  final Widget? headerBanner;
  final bool scrollableHeader;
  final bool embedded;
  final bool isWide;
  /// 嵌入二级子面板（如唱片机「双人唱片架」子页）时可关闭重复标题与 macOS 顶部窗口安全区留白。
  final bool showEmbeddedTitle;
  final bool reserveMacTopInset;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final BookFilePicker? bookFilePicker;
  final BookFilesPicker? bookFilesPicker;
  final VoidCallback? onDiscussInChat;

  @override
  State<ShelfPage> createState() => _ShelfPageState();
}

class _ShelfPageState extends State<ShelfPage> {
  late String _selectedKind;
  bool _loading = true;
  String? _error;
  bool _tmdbConfigured = false;
  String? _statusFilter;
  String _musicShelfSection = 'all'; // 'all' | 'playlists' | 'records' | 'noted'
  final TextEditingController _searchCtrl = TextEditingController();
  List<HubItemSummary> _items = const <HubItemSummary>[];
  ({String id, String title})? _activeDetail;
  String? _playingItemId;
  String? _advancingEpisodeItemId;
  BookShelfViewMode _bookViewMode = BookShelfViewMode.shelf;
  String? _selectedHeroBookId;
  String? _mobileSpinePreviewBookId;
  Map<String, int> _bookStatusCounts = const <String, int>{};
  int? _bookTotalCount;
  final ScrollController _bookScrollCtrl = ScrollController();
  int _loadSeq = 0;

  @override
  void initState() {
    super.initState();
    _selectedKind = widget.fixedKind ?? 'screen';
    widget.controller.hubRevisionNotifier.addListener(_onHubUpdated);
    ReaderFontManager.instance.revision.addListener(_onReaderFontUpdated);
    unawaited(ReaderFontManager.instance.ensureFontReady(ReaderFontFamily.serif));
    unawaited(_loadAll());
  }

  @override
  void didUpdateWidget(covariant ShelfPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.fixedKind != null && widget.fixedKind != _selectedKind) {
      _selectedKind = widget.fixedKind!;
      _statusFilter = null;
      _activeDetail = null;
      _mobileSpinePreviewBookId = null;
      _items = const <HubItemSummary>[];
      unawaited(_loadAll());
    }
  }

  @override
  void dispose() {
    widget.controller.hubRevisionNotifier.removeListener(_onHubUpdated);
    ReaderFontManager.instance.revision.removeListener(_onReaderFontUpdated);
    _bookScrollCtrl.dispose();
    _searchCtrl.dispose();
    super.dispose();
  }

  void _onReaderFontUpdated() {
    if (mounted) setState(() {});
  }

  void _onHubUpdated() {
    if (!mounted) return;
    unawaited(_loadItems(silent: true));
  }

  Future<void> _loadAll() async {
    await Future.wait([
      _loadItems(),
      if (widget.fixedKind == null || widget.fixedKind == 'screen') _loadTmdbStatus(),
    ]);
  }

  Future<void> _loadTmdbStatus() async {
    try {
      final ok = await widget.controller.getHubTmdbKeyConfigured();
      if (mounted) setState(() => _tmdbConfigured = ok);
    } catch (_) {
      // 忽略状态探测失败
    }
  }

  Future<void> _loadItems({bool silent = false}) async {
    final seq = ++_loadSeq;
    final kind = _selectedKind;
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final list = await widget.controller.listHubItems(
        kind: kind,
        status: _statusFilter,
        query: _searchCtrl.text.trim().isEmpty ? null : _searchCtrl.text.trim(),
      );
      if (!mounted || seq != _loadSeq) return;
      final ordered = _sortItemsForDisplay(kind, list);
      final isUnfilteredBook = kind == 'book' && _statusFilter == null && _searchCtrl.text.trim().isEmpty;
      setState(() {
        _items = ordered;
        if (isUnfilteredBook) {
          _applyBookCounts(ordered);
        }
        _loading = false;
        _error = null;
      });
      if (kind == 'book' && !isUnfilteredBook) {
        unawaited(_refreshBookCounts(seq));
      }
    } on ApiException catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = '读取架子列表失败';
      });
    }
  }

  void _applyBookCounts(List<HubItemSummary> allBooks) {
    final counts = <String, int>{};
    for (final s in allBooks) {
      final st = s.userParticipant?.status;
      if (st != null && st.isNotEmpty) {
        counts[st] = (counts[st] ?? 0) + 1;
      }
    }
    _bookStatusCounts = counts;
    _bookTotalCount = allBooks.length;
  }

  Future<void> _refreshBookCounts(int seq) async {
    try {
      final allBooks = await widget.controller.listHubItems(kind: 'book');
      if (!mounted || seq != _loadSeq || _selectedKind != 'book') return;
      setState(() => _applyBookCounts(allBooks));
    } catch (_) {
      // 忽略筛选态下统计刷新失败
    }
  }

  void _switchKind(String nextKind) {
    if (_selectedKind == nextKind) return;
    setState(() {
      _selectedKind = nextKind;
      _statusFilter = null;
      _musicShelfSection = 'all';
      _activeDetail = null;
      _mobileSpinePreviewBookId = null;
      _items = const <HubItemSummary>[];
    });
    unawaited(_loadItems());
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

  Future<void> _playMusicItem(HubItemRecord item) async {
    if (_playingItemId != null) return;
    setState(() => _playingItemId = item.id);
    try {
      await widget.controller.playHubMusicItem(item.id);
      if (mounted) _toast('已在唱片角开始播放《${item.title}》');
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('启动播放失败，请稍后重试');
    } finally {
      if (mounted) setState(() => _playingItemId = null);
    }
  }

  Future<void> _enqueueMusicItemNext(HubItemRecord item) async {
    String? trackId;
    final extRef = item.externalRef?.trim() ?? '';
    final songMatch = RegExp(r'^netease:song/(\d+)$').firstMatch(extRef);
    if (songMatch != null) {
      trackId = 'netease:${songMatch.group(1)}';
    } else if (item.tracks.isNotEmpty) {
      final raw = item.tracks.first.neteaseId.trim();
      if (raw.isNotEmpty) {
        trackId = raw.startsWith('netease:') ? raw : 'netease:$raw';
      }
    }
    if (trackId == null || trackId.isEmpty) {
      _toast('该唱片暂无可插播的单曲 ID');
      return;
    }
    final track = MusicTrackView(
      id: trackId,
      source: 'netease',
      externalId: trackId.replaceFirst('netease:', ''),
      title: item.title,
      artist: item.creator?.trim().isNotEmpty == true ? item.creator!.trim() : '未知歌手',
      coverUrl: _resolveCoverUrl(item),
    );
    final result = await widget.controller.musicController.enqueueNext(track);
    if (!mounted) return;
    switch (result) {
      case MusicEnqueueNextResult.playedNow:
        _toast('已在唱片角开始播放《${item.title}》');
      case MusicEnqueueNextResult.added:
        _toast('已排到下一首《${item.title}》');
      case MusicEnqueueNextResult.alreadyCurrent:
        _toast('《${item.title}》正在播放中');
      case MusicEnqueueNextResult.failed:
        _toast('加入下一首失败，请稍后重试');
    }
  }

  List<HubItemSummary> _visibleItems() {
    if (_selectedKind != 'music' || _musicShelfSection == 'all') return _items;
    return _items.where((s) {
      final mt = s.item.musicType;
      return switch (_musicShelfSection) {
        'playlists' => mt == 'playlist',
        'records' => mt != 'playlist',
        'noted' => s.noteCount > 0,
        _ => true,
      };
    }).toList(growable: false);
  }

  Future<void> _openTmdbKeyDialog() async {
    final keyCtrl = TextEditingController();
    final action = await showDialog<String>(
      context: context,
      builder: (ctx) {
        final colors = ctx.colors;
        return AlertDialog(
          backgroundColor: colors.letterSurface,
          title: Text('TMDB 建档凭证', style: TextStyle(fontSize: 16, color: colors.inkDeep)),
          content: SizedBox(
            width: 420,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  _tmdbConfigured
                      ? '当前状态：已配置（仅加密保存于服务端 0600 credentials.json，不回显明文）。'
                      : '当前状态：未配置。填入 TMDB v3 API Key 或 v4 Read Access Token 后，伴看与新建影视会自动拉取海报、简介与主演。',
                  style: TextStyle(fontSize: 12.5, height: 1.45, color: colors.inkQuiet),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: keyCtrl,
                  obscureText: true,
                  decoration: const InputDecoration(
                    labelText: '新的 TMDB Key / Read Access Token',
                    isDense: true,
                  ),
                ),
              ],
            ),
          ),
          actions: [
            if (_tmdbConfigured)
              TextButton(
                onPressed: () => Navigator.of(ctx).pop('clear'),
                child: Text('清除凭证', style: TextStyle(color: colors.dangerInk)),
              ),
            TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.of(ctx).pop('save'), child: const Text('保存')),
          ],
        );
      },
    );

    if (action == 'clear' && mounted) {
      try {
        final configured = await widget.controller.setHubTmdbKey(null);
        if (mounted) {
          setState(() => _tmdbConfigured = configured);
          _toast('已清除 TMDB 凭证');
        }
      } on ApiException catch (e) {
        if (mounted) _toast(e.message);
      }
    } else if (action == 'save' && mounted) {
      final k = keyCtrl.text.trim();
      if (k.isNotEmpty) {
        try {
          final configured = await widget.controller.setHubTmdbKey(k);
          if (mounted) {
            setState(() => _tmdbConfigured = configured);
            _toast('TMDB 凭证已保存');
          }
        } on ApiException catch (e) {
          if (mounted) _toast(e.message);
        }
      }
    }
    keyCtrl.dispose();
  }

  Future<void> _openAddItemDialog() async {
    if (_selectedKind == 'music') {
      await _openAddMusicDialog();
      return;
    }
    if (_selectedKind == 'book') {
      await _openAddBookDialog();
      return;
    }
    await _openAddScreenDialog();
  }

  Future<void> _openAddBookDialog() async {
    final created = await showDialog<List<HubItemSummary>?>(
      context: context,
      builder: (_) => _AddBookDialog(
        controller: widget.controller,
        bookFilePicker: widget.bookFilePicker,
        bookFilesPicker: widget.bookFilesPicker,
      ),
    );
    if (created != null && created.isNotEmpty && mounted) {
      if (created.length == 1) {
        _toast('《${created.first.item.title}》已放上书架');
      } else {
        _toast('已导入 ${created.length} 本书到书架');
      }
      unawaited(_loadItems(silent: true));
    }
  }

  Future<void> _openAddScreenDialog() async {
    final titleCtrl = TextEditingController();
    String status = 'want';
    List<TmdbSearchCandidate> candidates = const <TmdbSearchCandidate>[];
    TmdbSearchCandidate? selectedCandidate;
    bool searching = false;
    String? searchHint;

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          final colors = ctx.colors;
          Future<void> searchTmdb() async {
            final q = titleCtrl.text.trim();
            if (q.isEmpty) return;
            setDialogState(() {
              searching = true;
              searchHint = null;
            });
            try {
              final list = await widget.controller.searchHubTmdb(q);
              if (!ctx.mounted) return;
              setDialogState(() {
                candidates = list;
                searching = false;
                if (list.isEmpty) searchHint = 'TMDB 未查到结果，直接添加即可';
              });
            } on ApiException catch (e) {
              if (!ctx.mounted) return;
              setDialogState(() {
                searching = false;
                searchHint = e.message;
              });
            } catch (_) {
              if (!ctx.mounted) return;
              setDialogState(() {
                searching = false;
                searchHint = '搜索失败，可直接建档';
              });
            }
          }

          return AlertDialog(
            backgroundColor: colors.letterSurface,
            title: Text('往架子上加一部影视', style: TextStyle(fontSize: 16, color: colors.inkDeep)),
            content: SizedBox(
              width: 440,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            key: const Key('add_hub_title_input'),
                            controller: titleCtrl,
                            autofocus: true,
                            decoration: const InputDecoration(
                              labelText: '片名',
                              hintText: '例如：漫长的季节 / 星际穿越',
                              isDense: true,
                            ),
                            onChanged: (_) {
                              if (selectedCandidate != null) {
                                setDialogState(() => selectedCandidate = null);
                              }
                            },
                          ),
                        ),
                        if (_tmdbConfigured) ...[
                          const SizedBox(width: 8),
                          OutlinedButton(
                            onPressed: searching ? null : () => unawaited(searchTmdb()),
                            child: Text(searching ? '搜中…' : '搜 TMDB'),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 12),
                    Text('我的状态', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: ['want', 'doing', 'done'].map((s) {
                        return ChoiceChip(
                          label: Text(hubStatusLabel(s, kind: 'screen')),
                          selected: status == s,
                          onSelected: (_) => setDialogState(() => status = s),
                        );
                      }).toList(growable: false),
                    ),
                    if (searchHint != null) ...[
                      const SizedBox(height: 8),
                      Text(searchHint!, style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                    ],
                    if (candidates.isNotEmpty) ...[
                      const SizedBox(height: 10),
                      Text('挑一条 TMDB 档案（可选）', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                      const SizedBox(height: 4),
                      ConstrainedBox(
                        constraints: const BoxConstraints(maxHeight: 190),
                        child: ListView.separated(
                          shrinkWrap: true,
                          itemCount: candidates.length,
                          separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                          itemBuilder: (_, i) {
                            final c = candidates[i];
                            final isSel = selectedCandidate?.tmdbId == c.tmdbId &&
                                selectedCandidate?.mediaType == c.mediaType;
                            return ListTile(
                              dense: true,
                              selected: isSel,
                              contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                              title: Text(
                                '${c.title}${c.year != null ? '（${c.year}）' : ''}',
                                style: TextStyle(fontSize: 13, color: colors.inkDeep),
                              ),
                              subtitle: Text(
                                '${c.mediaType == 'tv' ? '剧集' : '电影'}${c.originalTitle != null ? ' · ${c.originalTitle}' : ''}',
                                style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                              ),
                              trailing: isSel
                                  ? Icon(PhosphorIconsLight.checkCircle, size: 17, color: colors.accent)
                                  : null,
                              onTap: () {
                                setDialogState(() {
                                  selectedCandidate = c;
                                  titleCtrl.text = c.title;
                                });
                              },
                            );
                          },
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
              FilledButton(
                key: const Key('confirm_add_hub_item'),
                onPressed: () => Navigator.of(ctx).pop(true),
                child: const Text('放上架子'),
              ),
            ],
          );
        },
      ),
    );

    if (confirmed == true && mounted) {
      final t = titleCtrl.text.trim();
      if (t.isNotEmpty) {
        try {
          await widget.controller.createHubItem(
            kind: 'screen',
            title: t,
            status: status,
            tmdbId: selectedCandidate?.tmdbId,
            mediaType: selectedCandidate?.mediaType,
          );
          await _loadItems(silent: true);
        } on ApiException catch (e) {
          if (mounted) _toast(e.message);
        }
      }
    }
    titleCtrl.dispose();
  }

  /// 添加音乐弹窗：支持「搜网易云（单曲/专辑/歌单）」「导入我的网易云歌单」「新建双人主题歌单」。
  Future<void> _openAddMusicDialog() async {
    String tab = 'search'; // 'search' | 'my_playlists' | 'custom_playlist'
    String searchType = 'track'; // 'track' | 'album' | 'playlist'
    String status = 'want';
    final queryCtrl = TextEditingController();
    final playlistNameCtrl = TextEditingController();
    final playlistDescCtrl = TextEditingController();
    List<HubMusicSearchCandidate> searchResults = const <HubMusicSearchCandidate>[];
    List<MusicPlaylistSummaryView> myPlaylists = const <MusicPlaylistSummaryView>[];
    bool loadedMyPlaylists = false;
    bool busy = false;
    int searchSeq = 0;
    String? hint;

    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          final colors = ctx.colors;

          Future<void> doSearch() async {
            final q = queryCtrl.text.trim();
            if (q.isEmpty) return;
            final seq = ++searchSeq;
            final typeSnapshot = searchType;
            setDialogState(() {
              busy = true;
              hint = null;
            });
            try {
              final list = await widget.controller.searchHubMusic(q, type: typeSnapshot);
              if (!ctx.mounted || seq != searchSeq || searchType != typeSnapshot) return;
              setDialogState(() {
                searchResults = list;
                busy = false;
                if (list.isEmpty) hint = '网易云未找到匹配结果，换个关键词试试';
              });
            } on ApiException catch (e) {
              if (!ctx.mounted || seq != searchSeq) return;
              setDialogState(() {
                busy = false;
                hint = e.message;
              });
            } catch (_) {
              if (!ctx.mounted || seq != searchSeq) return;
              setDialogState(() {
                busy = false;
                hint = '搜索失败，请确认网易云音源已开启';
              });
            }
          }

          Future<void> loadMyPlaylists() async {
            if (loadedMyPlaylists) return;
            setDialogState(() {
              busy = true;
              hint = null;
            });
            try {
              final list = await widget.controller.listHubNeteasePlaylists();
              if (!ctx.mounted) return;
              setDialogState(() {
                myPlaylists = list;
                loadedMyPlaylists = true;
                busy = false;
                if (list.isEmpty) hint = '暂无可导入的网易云歌单（在唱片胶囊扫码登录后可读取你的个人歌单）';
              });
            } on ApiException catch (e) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = e.message;
              });
            } catch (_) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = '读取网易云歌单失败';
              });
            }
          }

          Future<void> addCandidate(HubMusicSearchCandidate c) async {
            setDialogState(() => busy = true);
            try {
              await widget.controller.createHubItem(
                kind: 'music',
                title: c.title,
                creator: c.artist,
                status: status,
                musicType: c.musicType,
                neteaseId: c.neteaseId,
                albumName: c.album,
                durationSec: c.durationSec,
                coverUrl: c.coverUrl,
                overview: c.overview,
              );
              if (ctx.mounted) Navigator.of(ctx).pop();
              if (mounted) {
                _toast('已把《${c.title}》放上音乐架子');
                unawaited(_loadItems(silent: true));
              }
            } on ApiException catch (e) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = e.message;
              });
            } catch (_) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = '添加失败，请稍后重试';
              });
            }
          }

          Future<void> importPlaylist(MusicPlaylistSummaryView pl) async {
            setDialogState(() => busy = true);
            final rawId = pl.id.startsWith('netease:')
                ? pl.id.substring('netease:'.length)
                : pl.id;
            try {
              await widget.controller.createHubItem(
                kind: 'music',
                title: pl.name,
                status: status,
                musicType: 'playlist',
                neteaseId: rawId,
                coverUrl: pl.coverUrl,
              );
              if (ctx.mounted) Navigator.of(ctx).pop();
              if (mounted) {
                _toast('已导入歌单《${pl.name}》');
                unawaited(_loadItems(silent: true));
              }
            } on ApiException catch (e) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = e.message;
              });
            } catch (_) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = '导入歌单失败';
              });
            }
          }

          Future<void> createCustomPlaylist() async {
            final name = playlistNameCtrl.text.trim();
            if (name.isEmpty) {
              setDialogState(() => hint = '请先给主题歌单起个名字');
              return;
            }
            setDialogState(() => busy = true);
            try {
              await widget.controller.createHubItem(
                kind: 'music',
                title: name,
                musicType: 'playlist',
                isCustomPlaylist: true,
                overview: playlistDescCtrl.text.trim().isEmpty
                    ? null
                    : playlistDescCtrl.text.trim(),
                status: 'doing',
              );
              if (ctx.mounted) Navigator.of(ctx).pop();
              if (mounted) {
                _toast('已新建双人主题歌单《$name》');
                unawaited(_loadItems(silent: true));
              }
            } on ApiException catch (e) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = e.message;
              });
            } catch (_) {
              if (!ctx.mounted) return;
              setDialogState(() {
                busy = false;
                hint = '新建主题歌单失败';
              });
            }
          }

          return AlertDialog(
            backgroundColor: colors.letterSurface,
            title: Text('往架子上加音乐', style: TextStyle(fontSize: 16, color: colors.inkDeep)),
            content: SizedBox(
              width: 480,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        ChoiceChip(
                          key: const Key('add_music_tab_search'),
                          label: const Text('搜网易云'),
                          selected: tab == 'search',
                          onSelected: (_) => setDialogState(() {
                            tab = 'search';
                            hint = null;
                          }),
                        ),
                        ChoiceChip(
                          key: const Key('add_music_tab_playlists'),
                          label: const Text('导入我的歌单'),
                          selected: tab == 'my_playlists',
                          onSelected: (_) {
                            setDialogState(() {
                              tab = 'my_playlists';
                              hint = null;
                            });
                            unawaited(loadMyPlaylists());
                          },
                        ),
                        ChoiceChip(
                          key: const Key('add_music_tab_custom'),
                          label: const Text('新建双人歌单'),
                          selected: tab == 'custom_playlist',
                          onSelected: (_) => setDialogState(() {
                            tab = 'custom_playlist';
                            hint = null;
                          }),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    if (tab == 'search') ...[
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: [
                          for (final t in hubMusicTypes)
                            ChoiceChip(
                              key: Key('add_music_type_$t'),
                              label: Text(hubMusicTypeLabel(t)),
                              selected: searchType == t,
                              onSelected: (_) => setDialogState(() {
                                searchSeq += 1;
                                searchType = t;
                                busy = false;
                                searchResults = const <HubMusicSearchCandidate>[];
                                hint = null;
                              }),
                            ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              key: const Key('add_music_search_input'),
                              controller: queryCtrl,
                              autofocus: true,
                              decoration: InputDecoration(
                                labelText: '搜网易云${hubMusicTypeLabel(searchType)}',
                                hintText: searchType == 'album'
                                    ? '例如：范特西 / 冀西南林路行'
                                    : searchType == 'playlist'
                                        ? '例如：雨天听的民谣'
                                        : '例如：晴天 / 富士山下',
                                isDense: true,
                              ),
                              onSubmitted: (_) => unawaited(doSearch()),
                            ),
                          ),
                          const SizedBox(width: 8),
                          OutlinedButton(
                            key: const Key('add_music_search_button'),
                            onPressed: busy ? null : () => unawaited(doSearch()),
                            child: Text(busy ? '搜中…' : '搜索'),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text('初始状态：', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                          for (final s in const ['want', 'doing', 'done'])
                            ChoiceChip(
                              label: Text(hubStatusLabel(s, kind: 'music')),
                              selected: status == s,
                              onSelected: (_) => setDialogState(() => status = s),
                            ),
                        ],
                      ),
                      if (hint != null) ...[
                        const SizedBox(height: 8),
                        Text(hint!, style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                      ],
                      if (searchResults.isNotEmpty) ...[
                        const SizedBox(height: 8),
                        ConstrainedBox(
                          constraints: const BoxConstraints(maxHeight: 240),
                          child: ListView.separated(
                            shrinkWrap: true,
                            itemCount: searchResults.length,
                            separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                            itemBuilder: (_, i) {
                              final c = searchResults[i];
                              final subParts = <String>[
                                if (c.artist.isNotEmpty) c.artist,
                                if (c.album != null) '《${c.album}》',
                                if (c.year != null) '${c.year}',
                                if (c.trackCount != null && c.trackCount! > 0) '${c.trackCount} 首',
                                if (c.durationSec != null && c.durationSec! > 0)
                                  hubFormatDuration(c.durationSec),
                              ];
                              return ListTile(
                                dense: true,
                                contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                                title: Text(
                                  c.title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                                ),
                                subtitle: Text(
                                  subParts.join(' · '),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                ),
                                trailing: FilledButton.tonal(
                                  key: Key('add_music_candidate_${c.neteaseId}'),
                                  onPressed: busy ? null : () => unawaited(addCandidate(c)),
                                  style: FilledButton.styleFrom(
                                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                                    minimumSize: Size.zero,
                                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                  ),
                                  child: const Text('放上架', style: TextStyle(fontSize: 12)),
                                ),
                              );
                            },
                          ),
                        ),
                      ],
                    ] else if (tab == 'my_playlists') ...[
                      if (busy && !loadedMyPlaylists)
                        const Padding(
                          padding: EdgeInsets.symmetric(vertical: 20),
                          child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                        )
                      else if (hint != null)
                        Text(hint!, style: TextStyle(fontSize: 12.5, color: colors.inkQuiet))
                      else
                        ConstrainedBox(
                          constraints: const BoxConstraints(maxHeight: 260),
                          child: ListView.separated(
                            shrinkWrap: true,
                            itemCount: myPlaylists.length,
                            separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                            itemBuilder: (_, i) {
                              final pl = myPlaylists[i];
                              return ListTile(
                                dense: true,
                                contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                                title: Text(
                                  pl.name,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
                                ),
                                subtitle: Text(
                                  '${pl.trackCount} 首${pl.creatorName != null && pl.creatorName!.isNotEmpty ? ' · ${pl.creatorName}' : ''}',
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                ),
                                trailing: FilledButton.tonal(
                                  onPressed: busy ? null : () => unawaited(importPlaylist(pl)),
                                  style: FilledButton.styleFrom(
                                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                                    minimumSize: Size.zero,
                                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                  ),
                                  child: const Text('导入', style: TextStyle(fontSize: 12)),
                                ),
                              );
                            },
                          ),
                        ),
                    ] else ...[
                      TextField(
                        key: const Key('custom_playlist_name_input'),
                        controller: playlistNameCtrl,
                        autofocus: true,
                        decoration: const InputDecoration(
                          labelText: '主题歌单名称',
                          hintText: '例如：雨天一起听 / 深夜开车',
                          isDense: true,
                        ),
                      ),
                      const SizedBox(height: 10),
                      TextField(
                        controller: playlistDescCtrl,
                        minLines: 2,
                        maxLines: 3,
                        decoration: const InputDecoration(
                          labelText: '歌单简介（选填）',
                          hintText: '写一句这张歌单的氛围或主题',
                          isDense: true,
                        ),
                      ),
                      if (hint != null) ...[
                        const SizedBox(height: 8),
                        Text(hint!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
                      ],
                    ],
                  ],
                ),
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('关闭')),
              if (tab == 'custom_playlist')
                FilledButton(
                  key: const Key('confirm_create_custom_playlist'),
                  onPressed: busy ? null : () => unawaited(createCustomPlaylist()),
                  child: Text(busy ? '创建中…' : '新建主题歌单'),
                ),
            ],
          );
        },
      ),
    );

    WidgetsBinding.instance.addPostFrameCallback((_) {
      queryCtrl.dispose();
      playlistNameCtrl.dispose();
      playlistDescCtrl.dispose();
    });
  }

  /// Spec 12 §3.1：书架默认将「在读」且最近阅读的书置顶。
  List<HubItemSummary> _sortItemsForDisplay(String kind, List<HubItemSummary> raw) {
    if (kind != 'book' || raw.length <= 1) return raw;
    final indexed = raw.asMap().entries.toList(growable: false);
    indexed.sort((a, b) {
      final aDoing = a.value.userParticipant?.status == 'doing' ? 0 : 1;
      final bDoing = b.value.userParticipant?.status == 'doing' ? 0 : 1;
      if (aDoing != bDoing) return aDoing.compareTo(bDoing);
      if (aDoing == 0) {
        final aTs = a.value.userParticipant?.updatedAt ?? a.value.item.updatedAt;
        final bTs = b.value.userParticipant?.updatedAt ?? b.value.item.updatedAt;
        if (aTs != bTs) return bTs.compareTo(aTs);
      }
      return a.key.compareTo(b.key);
    });
    return indexed.map((e) => e.value).toList(growable: false);
  }

  Future<void> _openBookReader(HubItemSummary summary) async {
    final decoded = decodeBookProgress(summary.userParticipant?.progressValue ?? 0);
    final initialChapter = decoded.chapterIndex > 0 ? decoded.chapterIndex : 1;
    final initialPara = decoded.chapterIndex > 0 ? decoded.paraIndex : 0;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) => BookReaderPage(
          controller: widget.controller,
          itemId: summary.item.id,
          bookTitle: summary.item.title,
          initialChapter: initialChapter,
          initialPara: initialPara,
          onDiscussInChat: widget.onDiscussInChat,
        ),
      ),
    );
    if (mounted) {
      unawaited(_loadItems(silent: true));
    }
  }

  Future<void> _launchWatchSource(HubItemRecord item) async {
    final ws = item.watchSource;
    if (ws == null || !ws.canLaunch) return;
    final res = await DesktopMediaBridge.launchWatchSource(
      appName: ws.appName,
      bundleId: ws.bundleId,
      url: ws.url,
    );
    if (!mounted) return;
    if (!res.ok && res.message != null && res.message!.isNotEmpty) {
      _toast(res.message!);
    }
  }

  Future<void> _advanceScreenEpisode(HubItemSummary summary) async {
    if (_advancingEpisodeItemId != null) return;
    final item = summary.item;
    final user = summary.userParticipant;
    final decoded = decodeScreenProgress(user?.progressValue ?? 0);
    var season = decoded.season;
    var currentEp = decoded.episode;
    if (currentEp == 0 && (user?.progressLabel?.isNotEmpty ?? false)) {
      final label = user!.progressLabel!;
      final se = RegExp(r'S(\d{1,2})\s*E(\d{1,4})', caseSensitive: false).firstMatch(label);
      if (se != null) {
        season = int.tryParse(se.group(1) ?? '') ?? season;
        currentEp = int.tryParse(se.group(2) ?? '') ?? currentEp;
      } else {
        final cn = RegExp(r'第\s*(\d{1,4})\s*[集话期]').firstMatch(label);
        if (cn != null) {
          currentEp = int.tryParse(cn.group(1) ?? '') ?? currentEp;
        }
      }
    }
    final nextEp = currentEp + 1;
    final maxEp = item.episodes;
    if (maxEp != null && maxEp > 0 && currentEp >= maxEp) {
      _toast('已经是第 $maxEp 集了');
      return;
    }
    setState(() => _advancingEpisodeItemId = item.id);
    try {
      await widget.controller.updateHubUserParticipant(item.id, <String, Object?>{
        'status': user?.status ?? 'doing',
        if (season > 0) 'season': season,
        'episode': nextEp,
      });
      if (mounted) {
        final epLabel = season > 0
            ? 'S${season}E${nextEp.toString().padLeft(2, '0')}'
            : '第 $nextEp 集';
        _toast('《${item.title}》已记到 $epLabel');
        unawaited(_loadItems(silent: true));
      }
    } on ApiException catch (e) {
      if (mounted) _toast(e.message);
    } catch (_) {
      if (mounted) _toast('更新集数失败，请稍后重试');
    } finally {
      if (mounted) setState(() => _advancingEpisodeItemId = null);
    }
  }

  Future<void> _showBookContextMenu(
    BuildContext cardContext,
    Offset globalPosition,
    HubItemSummary summary,
  ) async {
    final overlay = Overlay.maybeOf(cardContext)?.context.findRenderObject() as RenderBox?;
    if (overlay == null) return;
    final selected = await showMenu<String>(
      context: cardContext,
      position: RelativeRect.fromRect(
        Rect.fromLTWH(globalPosition.dx, globalPosition.dy, 1, 1),
        Offset.zero & overlay.size,
      ),
      items: const <PopupMenuEntry<String>>[
        PopupMenuItem<String>(
          value: 'read',
          child: Row(
            children: [
              Icon(PhosphorIconsLight.bookOpenText, size: 15),
              SizedBox(width: 8),
              Text('继续阅读', style: TextStyle(fontSize: 13)),
            ],
          ),
        ),
        PopupMenuItem<String>(
          value: 'detail',
          child: Row(
            children: [
              Icon(PhosphorIconsLight.notebook, size: 15),
              SizedBox(width: 8),
              Text('书籍手账与批注', style: TextStyle(fontSize: 13)),
            ],
          ),
        ),
      ],
    );
    if (!mounted || selected == null) return;
    if (selected == 'read') {
      unawaited(_openBookReader(summary));
    } else if (selected == 'detail') {
      unawaited(_openDetail(summary));
    }
  }

  Future<void> _openDetail(HubItemSummary summary) async {
    if (widget.embedded && widget.isWide) {
      setState(() {
        _activeDetail = (id: summary.item.id, title: summary.item.title);
      });
      return;
    }
    await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => ShelfDetailPage(
          controller: widget.controller,
          itemId: summary.item.id,
          initialTitle: summary.item.title,
          imagePicker: widget.imagePicker,
          bookFilePicker: widget.bookFilePicker,
          onDiscussInChat: widget.onDiscussInChat,
        ),
      ),
    );
    if (mounted) {
      unawaited(_loadItems(silent: true));
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    if (widget.embedded && _activeDetail != null) {
      final active = _activeDetail!;
      return ShelfDetailPage(
        key: ValueKey('shelf_inline_detail_${active.id}'),
        controller: widget.controller,
        itemId: active.id,
        initialTitle: active.title,
        embedded: true,
        isWide: widget.isWide,
        desktopSidebarCollapsed: widget.desktopSidebarCollapsed,
        bottomClearance: widget.bottomClearance,
        imagePicker: widget.imagePicker,
        bookFilePicker: widget.bookFilePicker,
        onDiscussInChat: widget.onDiscussInChat,
        onClose: (deleted) {
          if (!mounted) return;
          setState(() => _activeDetail = null);
          unawaited(_loadItems(silent: true));
        },
      );
    }

    final isMusic = _selectedKind == 'music';
    final isBook = _selectedKind == 'book';
    final effectiveSpaceTitle = widget.spaceTitle ??
        switch (widget.fixedKind) {
          'book' => '书架',
          'music' => '唱片机',
          'screen' => '影院',
          _ => '架子',
        };
    final titleRow = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Flexible(
          child: Text(
            effectiveSpaceTitle,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: bookShelfSerifStyle(
              fontSize: 18,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
        ),
        if (widget.fixedKind == null) ...[
          const SizedBox(width: 10),
          _buildKindSwitcher(colors),
        ],
      ],
    );
    final tmdbBtn = IconButton(
      key: const Key('hub_tmdb_key_button'),
      tooltip: _tmdbConfigured ? 'TMDB 已配置' : '配置 TMDB API Key',
      onPressed: () => unawaited(_openTmdbKeyDialog()),
      icon: Stack(
        clipBehavior: Clip.none,
        children: [
          Icon(PhosphorIconsLight.key, size: 19, color: colors.inkQuiet),
          Positioned(
            right: -2,
            top: -2,
            child: Container(
              width: 7,
              height: 7,
              decoration: BoxDecoration(
                color: _tmdbConfigured ? colors.statusSuccess : colors.thresholdAmber,
                shape: BoxShape.circle,
              ),
            ),
          ),
        ],
      ),
    );
    final addBtn = IconButton(
      key: const Key('add_hub_item_button'),
      tooltip: isMusic
          ? '添加音乐或主题歌单'
          : isBook
              ? '导入电子书或手动建书档'
              : '添加影视',
      onPressed: () => unawaited(_openAddItemDialog()),
      icon: Icon(PhosphorIconsLight.plus, size: 20, color: colors.accent),
    );

    final searchAndFilters = Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ValueListenableBuilder<TextEditingValue>(
            valueListenable: _searchCtrl,
            builder: (context, searchVal, _) => TextField(
              controller: _searchCtrl,
              decoration: InputDecoration(
                hintText: isMusic
                    ? '搜歌名、歌手、专辑或歌单…'
                    : isBook
                        ? '搜书名、作者或标签…'
                        : '搜片名、导演或类型…',
                prefixIcon: Icon(PhosphorIconsLight.magnifyingGlass, size: 17, color: colors.inkQuiet),
                suffixIcon: searchVal.text.isNotEmpty
                    ? IconButton(
                        icon: Icon(PhosphorIconsLight.x, size: 15, color: colors.inkQuiet),
                        onPressed: () {
                          _searchCtrl.clear();
                          unawaited(_loadItems());
                        },
                      )
                    : null,
                isDense: true,
                filled: true,
                fillColor: colors.letterSurface,
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(10),
                  borderSide: BorderSide(color: colors.hairline),
                ),
                enabledBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(10),
                  borderSide: BorderSide(color: colors.hairline),
                ),
              ),
              onSubmitted: (_) => unawaited(_loadItems()),
            ),
          ),
          const SizedBox(height: 10),
          if (isMusic) ...[
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: [
                  for (final (secKey, secLabel) in const [
                    ('all', '全部唱片'),
                    ('playlists', '双人主题歌单'),
                    ('records', '珍藏唱片'),
                    ('noted', '有乐评 / 摘录'),
                  ]) ...[
                    ChoiceChip(
                      key: Key('music_shelf_section_$secKey'),
                      label: Text(secLabel, style: const TextStyle(fontSize: 12)),
                      selected: _musicShelfSection == secKey,
                      visualDensity: VisualDensity.compact,
                      onSelected: (_) => setState(() => _musicShelfSection = secKey),
                    ),
                    const SizedBox(width: 6),
                  ],
                ],
              ),
            ),
            const SizedBox(height: 6),
          ],
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                _filterChip('全部', null),
                const SizedBox(width: 6),
                for (final s in (isMusic
                    ? const ['doing', 'done', 'want', 'paused', 'dropped']
                    : hubParticipantStatuses)) ...[
                  _filterChip(hubStatusLabel(s, kind: _selectedKind), s),
                  const SizedBox(width: 6),
                ],
              ],
            ),
          ),
        ],
      ),
    );
    final errorRetryView = Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(_error ?? '', style: TextStyle(color: colors.inkQuiet)),
          const SizedBox(height: 8),
          TextButton(
            onPressed: () => unawaited(_loadItems()),
            child: const Text('重试'),
          ),
        ],
      ),
    );

    final body = Center(
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: isBook ? 960 : 820),
        child: isBook
            ? _buildBookShelfBody(errorRetryView)
            : Column(
                children: [
                  if (widget.scrollableHeader)
                    Expanded(
                      child: RefreshIndicator(
                        onRefresh: () => _loadItems(silent: true),
                        child: CustomScrollView(
                          physics: const AlwaysScrollableScrollPhysics(),
                          slivers: [
                            if (widget.headerBanner != null)
                              SliverToBoxAdapter(
                                child: Padding(
                                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
                                  child: widget.headerBanner!,
                                ),
                              ),
                            SliverToBoxAdapter(child: searchAndFilters),
                            if (_loading)
                              const SliverFillRemaining(
                                hasScrollBody: false,
                                child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                              )
                            else if (_error != null)
                              SliverFillRemaining(
                                hasScrollBody: false,
                                child: errorRetryView,
                              )
                            else if (_items.isEmpty)
                              SliverFillRemaining(
                                hasScrollBody: false,
                                child: Padding(
                                  padding: EdgeInsets.only(bottom: widget.bottomClearance),
                                  child: _buildEmptyState(),
                                ),
                              )
                            else if (_visibleItems().isEmpty)
                              SliverFillRemaining(
                                hasScrollBody: false,
                                child: Padding(
                                  padding: EdgeInsets.only(bottom: widget.bottomClearance),
                                  child: _buildEmptyState(),
                                ),
                              )
                            else
                              SliverPadding(
                                padding: EdgeInsets.fromLTRB(16, 4, 16, 28 + widget.bottomClearance),
                                sliver: SliverList.separated(
                                  itemCount: _visibleItems().length,
                                  separatorBuilder: (_, __) => const SizedBox(height: 10),
                                  itemBuilder: (_, idx) => _buildItemCard(_visibleItems()[idx]),
                                ),
                              ),
                          ],
                        ),
                      ),
                    )
                  else ...[
                    if (widget.headerBanner != null)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                        child: widget.headerBanner!,
                      ),
                    searchAndFilters,
                    Expanded(
                      child: _loading
                          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                          : _error != null
                              ? errorRetryView
                              : _visibleItems().isEmpty
                                  ? _buildEmptyState()
                                  : RefreshIndicator(
                                      onRefresh: () => _loadItems(silent: true),
                                      child: ListView.separated(
                                        padding: EdgeInsets.fromLTRB(16, 4, 16, 28 + widget.bottomClearance),
                                        itemCount: _visibleItems().length,
                                        separatorBuilder: (_, __) => const SizedBox(height: 10),
                                        itemBuilder: (_, idx) => _buildItemCard(_visibleItems()[idx]),
                                      ),
                                    ),
                    ),
                  ],
                ],
              ),
      ),
    );

    if (widget.embedded) {
      final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
      final showMobileActions = !widget.isWide;
      final leftPad = (widget.isWide && widget.desktopSidebarCollapsed)
          ? (isMacOs ? 120.0 : 56.0)
          : 12.0;
      final rightPad = widget.isWide ? 56.0 : 8.0;
      final topPad = (isMacOs &&
              !widget.isWide &&
              widget.reserveMacTopInset &&
              !widget.hasTopActivityBanner)
          ? 28.0
          : (widget.showEmbeddedTitle ? 8.0 : 4.0);
      return ColoredBox(
        color: colors.mineralCanvas,
        child: SafeArea(
          top: widget.reserveMacTopInset,
          bottom: false,
          child: Column(
            children: [
              Padding(
                padding: EdgeInsets.fromLTRB(leftPad, topPad, rightPad, 4),
                child: Row(
                  children: [
                    if (showMobileActions && widget.onOpenMobileStatus != null) ...[
                      IconButton(
                        key: const Key('shelf_mobile_status_button'),
                        tooltip: '打开侧边栏',
                        onPressed: widget.onOpenMobileStatus,
                        icon: Icon(
                          PhosphorIconsLight.sidebarSimple,
                          size: 20,
                          color: colors.inkDeep,
                        ),
                        constraints: const BoxConstraints.tightFor(width: 38, height: 38),
                        padding: EdgeInsets.zero,
                      ),
                      const SizedBox(width: 4),
                    ],
                    if (widget.showEmbeddedTitle)
                      Expanded(
                        child: Align(
                          alignment: Alignment.centerLeft,
                          child: titleRow,
                        ),
                      )
                    else
                      const Spacer(),
                    if (!isMusic && !isBook) tmdbBtn,
                    addBtn,
                    if (showMobileActions && widget.onOpenRightActivity != null)
                      IconButton(
                        key: const Key('shelf_mobile_activity_button'),
                        tooltip: '最近活动',
                        onPressed: widget.onOpenRightActivity,
                        icon: Icon(
                          PhosphorIconsLight.squaresFour,
                          size: 20,
                          color: colors.inkDeep,
                        ),
                        constraints: const BoxConstraints.tightFor(width: 38, height: 38),
                        padding: EdgeInsets.zero,
                      ),
                  ],
                ),
              ),
              Expanded(child: body),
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
        title: titleRow,
        actions: [
          if (!isMusic && !isBook) tmdbBtn,
          addBtn,
          const SizedBox(width: 4),
        ],
      ),
      body: body,
    );
  }

  Widget _buildKindSwitcher(PsyberColors colors) {
    return Container(
      padding: const EdgeInsets.all(2),
      decoration: BoxDecoration(
        color: colors.celadonWash,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: colors.hairline),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final kind in hubActiveKinds)
            InkWell(
              key: Key('hub_kind_tab_$kind'),
              borderRadius: BorderRadius.circular(6),
              onTap: () => _switchKind(kind),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                decoration: BoxDecoration(
                  color: _selectedKind == kind ? colors.letterSurface : Colors.transparent,
                  borderRadius: BorderRadius.circular(6),
                ),
                child: Text(
                  hubKindLabel(kind),
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: _selectedKind == kind ? FontWeight.w600 : FontWeight.w400,
                    color: _selectedKind == kind ? colors.inkDeep : colors.inkQuiet,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _filterChip(String label, String? statusValue) {
    final selected = _statusFilter == statusValue;
    return ChoiceChip(
      label: Text(label, style: const TextStyle(fontSize: 12.5)),
      selected: selected,
      onSelected: (_) {
        setState(() => _statusFilter = statusValue);
        unawaited(_loadItems());
      },
    );
  }

  Widget _buildBookShelfBody(Widget errorRetryView) {
    final token = widget.controller.profileNotifier.value?.token;
    final residentName = _residentName();
    final readingBooks = _items
        .where((s) => s.userParticipant?.status == 'doing')
        .toList(growable: false);
    final showHero = !_loading &&
        _error == null &&
        readingBooks.isNotEmpty &&
        _searchCtrl.text.trim().isEmpty &&
        (_statusFilter == null || _statusFilter == 'doing');
    final activeHero = showHero
        ? readingBooks.firstWhere(
            (s) => s.item.id == _selectedHeroBookId,
            orElse: () => readingBooks.first,
          )
        : null;
    final isMobileSpine = !widget.isWide && _bookViewMode == BookShelfViewMode.spine;
    HubItemSummary? mobileSpinePreview;
    if (isMobileSpine && _mobileSpinePreviewBookId != null) {
      for (final s in _items) {
        if (s.item.id == _mobileSpinePreviewBookId) {
          mobileSpinePreview = s;
          break;
        }
      }
    }
    final displayHero = (isMobileSpine && activeHero != null)
        ? (mobileSpinePreview ?? activeHero)
        : activeHero;
    final isSpinePreviewOverride = isMobileSpine &&
        activeHero != null &&
        mobileSpinePreview != null &&
        mobileSpinePreview.item.id != activeHero.item.id;
    // 手机端书脊模式：所有书保留在整面木书墙里，点击书脊直接替换顶上展台卡（无顶卡时弹轻抽览窗）
    final shelfItems = (activeHero == null || isMobileSpine)
        ? _items
        : _items.where((s) => s.item.id != activeHero.item.id).toList(growable: false);

    void handleBookPrimaryTap(HubItemSummary summary) {
      if (summary.item.bookHasContent) {
        unawaited(_openBookReader(summary));
      } else {
        unawaited(_openDetail(summary));
      }
    }

    return RefreshIndicator(
      onRefresh: () => _loadItems(silent: true),
      child: CustomScrollView(
        controller: _bookScrollCtrl,
        physics: const AlwaysScrollableScrollPhysics(),
        slivers: [
          if (widget.headerBanner != null)
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
                child: widget.headerBanner!,
              ),
            ),
          if (displayHero != null)
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 16),
                child: BookDeskHeroSection(
                  readingBooks: readingBooks,
                  activeBook: displayHero,
                  residentName: residentName,
                  coverUrl: _resolveCoverUrl(displayHero.item),
                  authToken: token,
                  headerLabel: isSpinePreviewOverride ? '书脊抽览' : '案头在读',
                  isPreviewOverride: isSpinePreviewOverride,
                  onResetPreview: isSpinePreviewOverride
                      ? () => setState(() => _mobileSpinePreviewBookId = null)
                      : null,
                  onSelectHero: (id) => setState(() {
                    _selectedHeroBookId = id;
                    _mobileSpinePreviewBookId = null;
                  }),
                  onPrimaryTap: handleBookPrimaryTap,
                  onOpenDetail: (s) => unawaited(_openDetail(s)),
                ),
              ),
            ),
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 14),
              child: BookShelfToolbar(
                searchController: _searchCtrl,
                statusFilter: _statusFilter,
                viewMode: _bookViewMode,
                statusCounts: _bookStatusCounts,
                totalCount: _bookTotalCount ?? _items.length,
                onStatusSelected: (status) {
                  setState(() {
                    _statusFilter = status;
                    _mobileSpinePreviewBookId = null;
                  });
                  unawaited(_loadItems());
                },
                onSearchSubmitted: () {
                  setState(() => _mobileSpinePreviewBookId = null);
                  unawaited(_loadItems());
                },
                onSearchCleared: () {
                  _searchCtrl.clear();
                  setState(() => _mobileSpinePreviewBookId = null);
                  unawaited(_loadItems());
                },
                onViewModeChanged: (mode) => setState(() {
                  _bookViewMode = mode;
                  if (mode != BookShelfViewMode.spine) {
                    _mobileSpinePreviewBookId = null;
                  }
                }),
              ),
            ),
          ),
          if (_loading)
            const SliverFillRemaining(
              hasScrollBody: false,
              child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
            )
          else if (_error != null)
            SliverFillRemaining(
              hasScrollBody: false,
              child: errorRetryView,
            )
          else if (_items.isEmpty)
            SliverFillRemaining(
              hasScrollBody: false,
              child: Padding(
                padding: EdgeInsets.only(bottom: widget.bottomClearance),
                child: _buildEmptyState(),
              ),
            )
          else if (shelfItems.isNotEmpty)
            SliverToBoxAdapter(
              child: Padding(
                padding: EdgeInsets.fromLTRB(16, 2, 16, 28 + widget.bottomClearance),
                child: switch (_bookViewMode) {
                  BookShelfViewMode.shelf => BookCoverShelfGrid(
                      items: shelfItems,
                      residentName: residentName,
                      resolveCoverUrl: _resolveCoverUrl,
                      authToken: token,
                      onPrimaryTap: handleBookPrimaryTap,
                      onOpenDetail: (s) => unawaited(_openDetail(s)),
                      onContextMenu: (ctx, pos, s) =>
                          unawaited(_showBookContextMenu(ctx, pos, s)),
                    ),
                  BookShelfViewMode.spine => BookSpineShelfView(
                      items: shelfItems,
                      residentName: residentName,
                      resolveCoverUrl: _resolveCoverUrl,
                      authToken: token,
                      inlinePreview: !isMobileSpine,
                      selectedBookId: isMobileSpine
                          ? (displayHero?.item.id ?? _mobileSpinePreviewBookId)
                          : null,
                      onSelectBook: isMobileSpine
                          ? (summary) {
                              final heroVisible = activeHero != null &&
                                  (!_bookScrollCtrl.hasClients ||
                                      _bookScrollCtrl.offset < 130);
                              if (heroVisible) {
                                if (summary.item.id == displayHero?.item.id) {
                                  handleBookPrimaryTap(summary);
                                } else {
                                  setState(
                                    () => _mobileSpinePreviewBookId = summary.item.id,
                                  );
                                }
                                return;
                              }
                              setState(() => _mobileSpinePreviewBookId = summary.item.id);
                              unawaited(
                                showBookSpinePreviewSheet(
                                  context: context,
                                  summary: summary,
                                  residentName: residentName,
                                  coverUrl: _resolveCoverUrl(summary.item),
                                  authToken: token,
                                  onPrimaryTap: () => handleBookPrimaryTap(summary),
                                  onOpenDetail: () => unawaited(_openDetail(summary)),
                                ).whenComplete(() {
                                  if (mounted &&
                                      _mobileSpinePreviewBookId == summary.item.id) {
                                    setState(() => _mobileSpinePreviewBookId = null);
                                  }
                                }),
                              );
                            }
                          : null,
                      onPrimaryTap: handleBookPrimaryTap,
                      onOpenDetail: (s) => unawaited(_openDetail(s)),
                    ),
                  BookShelfViewMode.list => BookRefinedListView(
                      items: shelfItems,
                      residentName: residentName,
                      resolveCoverUrl: _resolveCoverUrl,
                      authToken: token,
                      onPrimaryTap: handleBookPrimaryTap,
                      onOpenDetail: (s) => unawaited(_openDetail(s)),
                      onContextMenu: (ctx, pos, s) =>
                          unawaited(_showBookContextMenu(ctx, pos, s)),
                    ),
                },
              ),
            )
          else
            SliverToBoxAdapter(
              child: SizedBox(height: 28 + widget.bottomClearance),
            ),
        ],
      ),
    );
  }

  Widget _buildEmptyState() {
    final colors = context.colors;
    final isMusic = _selectedKind == 'music';
    final isBook = _selectedKind == 'book';
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              isMusic
                  ? PhosphorIconsLight.vinylRecord
                  : isBook
                      ? PhosphorIconsLight.bookOpenText
                      : PhosphorIconsLight.filmSlate,
              size: 36,
              color: colors.inkFaint,
            ),
            const SizedBox(height: 10),
            Text(
              isMusic
                  ? '唱片机里还没有收歌'
                  : isBook
                      ? '书架上还是空的'
                      : '影院片单还是空的',
              style: TextStyle(fontSize: 15, fontWeight: FontWeight.w500, color: colors.inkDeep),
            ),
            const SizedBox(height: 6),
            Text(
              isMusic
                  ? '听过的歌会自动收录，也可手动添加。'
                  : isBook
                      ? '可导入电子书直读，或手动建档。'
                      : '伴看追剧会自动归档，也可手动加入。',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkQuiet),
            ),
            const SizedBox(height: 14),
            FilledButton.tonalIcon(
              onPressed: () => unawaited(_openAddItemDialog()),
              icon: const Icon(PhosphorIconsLight.plus, size: 16),
              label: Text(
                isMusic
                    ? '添加音乐或主题歌单'
                    : isBook
                        ? '放一本书上书架'
                        : '加入一部影视',
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildItemCard(HubItemSummary summary) {
    final colors = context.colors;
    final item = summary.item;
    final coverUrl = _resolveCoverUrl(item);
    final token = widget.controller.profileNotifier.value?.token;
    final residentName = _residentName();
    final isMusic = item.isMusic;
    final isBook = item.isBook;
    final isScreen = item.isScreen;
    final isMusicTrack = isMusic && (item.musicType == null || item.musicType == 'track');
    final isPlayingBusy = _playingItemId == item.id;
    final canQuickPlay = isMusic &&
        (isMusicTrack || item.tracks.isNotEmpty);
    final isDirectReadBook = isBook && item.bookHasContent;
    final bookProgressFrac = estimateBookProgressFraction(summary);
    final canQuickAdvanceEp = isScreen &&
        summary.userParticipant?.status == 'doing' &&
        item.mediaType != 'movie';
    final isAdvancingEp = _advancingEpisodeItemId == item.id;

    void handlePrimaryTap() {
      if (isDirectReadBook) {
        unawaited(_openBookReader(summary));
      } else if (isMusicTrack) {
        unawaited(_playMusicItem(item));
      } else {
        unawaited(_openDetail(summary));
      }
    }

    final coverBox = Container(
      width: isMusic ? 66 : 58,
      height: isMusic ? 66 : 84,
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
                size: 22,
                color: colors.inkFaint,
              ),
            )
          : isBook
              ? Stack(
                  children: [
                    Positioned(
                      left: 7,
                      top: 0,
                      bottom: 0,
                      child: Container(width: 1, color: colors.hairlineWarm),
                    ),
                    Center(
                      child: Icon(
                        PhosphorIconsLight.bookOpenText,
                        size: 22,
                        color: colors.inkFaint,
                      ),
                    ),
                  ],
                )
              : Icon(
                  isMusic ? PhosphorIconsLight.vinylRecord : PhosphorIconsLight.filmSlate,
                  size: 22,
                  color: colors.inkFaint,
                ),
    );

    final cardBody = Material(
      color: colors.letterSurface,
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        key: Key('hub_item_card_${item.id}'),
        borderRadius: BorderRadius.circular(14),
        onTap: handlePrimaryTap,
        onLongPress: (isDirectReadBook || isMusicTrack)
            ? () => unawaited(_openDetail(summary))
            : null,
        child: Container(
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: colors.hairline),
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (isMusic && !isMusicTrack && canQuickPlay)
                GestureDetector(
                  onTap: isPlayingBusy ? null : () => unawaited(_playMusicItem(item)),
                  child: Stack(
                    alignment: Alignment.center,
                    children: [
                      coverBox,
                      Container(
                        width: 26,
                        height: 26,
                        decoration: BoxDecoration(
                          color: Colors.black.withValues(alpha: 0.42),
                          shape: BoxShape.circle,
                        ),
                        child: const Icon(
                          PhosphorIconsFill.play,
                          size: 13,
                          color: Colors.white,
                        ),
                      ),
                    ],
                  ),
                )
              else
                coverBox,
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        if (isMusic) ...[
                          Container(
                            margin: const EdgeInsets.only(right: 6),
                            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                            decoration: BoxDecoration(
                              color: colors.celadonWash,
                              borderRadius: BorderRadius.circular(5),
                            ),
                            child: Text(
                              hubMusicTypeLabel(
                                item.musicType,
                                isCustomPlaylist: item.isCustomPlaylist,
                              ),
                              style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                            ),
                          ),
                        ] else if (isBook) ...[
                          Container(
                            margin: const EdgeInsets.only(right: 6),
                            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                            decoration: BoxDecoration(
                              color: item.bookHasContent ? colors.slipPaper : colors.celadonWash,
                              borderRadius: BorderRadius.circular(5),
                              border: item.bookHasContent
                                  ? Border.all(color: colors.hairlineWarm)
                                  : null,
                            ),
                            child: Text(
                              item.bookHasContent
                                  ? (item.bookFormat ?? 'TXT').toUpperCase()
                                  : '手账',
                              style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                            ),
                          ),
                        ],
                        Expanded(
                          child: Text(
                            item.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                              color: colors.inkDeep,
                            ),
                          ),
                        ),
                        if (summary.hasUnreadUpdate) ...[
                          Container(
                            key: Key('hub_unread_${item.id}'),
                            margin: const EdgeInsets.only(left: 6, right: 6),
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                            decoration: BoxDecoration(
                              color: colors.accentSoft,
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Container(
                                  width: 5.5,
                                  height: 5.5,
                                  decoration: BoxDecoration(
                                    color: colors.accent,
                                    shape: BoxShape.circle,
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Text(
                                  switch (summary.unreadReason) {
                                    'note' => '新批注',
                                    'progress' => '新感想',
                                    'track' => '新曲目',
                                    'item' => '新上架',
                                    _ => '有更新',
                                  },
                                  style: TextStyle(
                                    fontSize: 10,
                                    fontWeight: FontWeight.w600,
                                    color: colors.accent,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                        if (item.year != null)
                          Text(
                            '${item.year}',
                            style: TextStyle(fontSize: 12, color: colors.inkFaint),
                          ),
                      ],
                    ),
                    if (item.tags.isNotEmpty ||
                        item.creator != null ||
                        item.albumName != null ||
                        item.tracks.isNotEmpty) ...[
                      const SizedBox(height: 3),
                      Text(
                        isMusic
                            ? [
                                if (item.creator != null) item.creator!,
                                if (item.albumName != null) '《${item.albumName}》',
                                if (item.musicType != 'track' &&
                                    (item.trackCount ?? item.tracks.length) > 0)
                                  '${item.trackCount ?? item.tracks.length} 首',
                                if (item.durationSec != null && item.durationSec! > 0)
                                  hubFormatDuration(item.durationSec),
                              ].join(' · ')
                            : [
                                if (item.creator != null) item.creator!,
                                if (item.tags.isNotEmpty) item.tags.take(3).join(' / '),
                              ].join(' · '),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ],
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        _actorBadge('我', item.kind, summary.userParticipant),
                        _actorBadge(residentName, item.kind, summary.residentParticipant),
                        if (!isMusic && !isBook && summary.plotCount > 0)
                          _metaPill('剧情 ${summary.plotCount}'),
                        if (isBook && item.bookHasContent && (item.chapterCount ?? 0) > 0)
                          _metaPill('${item.chapterCount} 章'),
                        if (summary.noteCount > 0)
                          _metaPill(isMusic ? '乐评 ${summary.noteCount}' : '批注 ${summary.noteCount}'),
                      ],
                    ),
                    if (isDirectReadBook && bookProgressFrac != null) ...[
                      const SizedBox(height: 8),
                      ClipRRect(
                        borderRadius: BorderRadius.circular(2),
                        child: LinearProgressIndicator(
                          key: Key('hub_book_progress_${item.id}'),
                          value: bookProgressFrac,
                          minHeight: 3,
                          backgroundColor: colors.hairline.withValues(alpha: 0.7),
                          valueColor: AlwaysStoppedAnimation<Color>(colors.accent),
                        ),
                      ),
                    ],
                    if (item.isScreen &&
                        (item.watchSource?.canLaunch == true || canQuickAdvanceEp) &&
                        MediaQuery.sizeOf(context).width < 540) ...[
                      const SizedBox(height: 8),
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          if (item.watchSource?.canLaunch == true)
                            Tooltip(
                              message: item.watchSource!.displayLabel.isNotEmpty
                                  ? '继续观看（${item.watchSource!.displayLabel}）'
                                  : '继续观看',
                              child: FilledButton.tonalIcon(
                                key: Key('hub_screen_watch_${item.id}'),
                                onPressed: () => unawaited(_launchWatchSource(item)),
                                icon: const Icon(PhosphorIconsLight.play, size: 12.5),
                                label: const Text('继续观看', style: TextStyle(fontSize: 11.5)),
                                style: FilledButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                              ),
                            ),
                          if (canQuickAdvanceEp)
                            OutlinedButton(
                              key: Key('hub_screen_next_ep_${item.id}'),
                              onPressed: isAdvancingEp
                                  ? null
                                  : () => unawaited(_advanceScreenEpisode(summary)),
                              style: OutlinedButton.styleFrom(
                                padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                                minimumSize: Size.zero,
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                side: BorderSide(color: colors.hairline),
                              ),
                              child: Text(
                                isAdvancingEp ? '…' : '+1 集',
                                style: TextStyle(fontSize: 11.5, color: colors.inkDeep),
                              ),
                            ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
              if (isDirectReadBook) ...[
                const SizedBox(width: 4),
                IconButton(
                  key: Key('hub_book_detail_${item.id}'),
                  tooltip: '书籍手账与批注',
                  onPressed: () => unawaited(_openDetail(summary)),
                  icon: Icon(
                    PhosphorIconsLight.notebook,
                    size: 19,
                    color: colors.inkQuiet,
                  ),
                  constraints: const BoxConstraints.tightFor(width: 34, height: 34),
                  padding: EdgeInsets.zero,
                ),
              ] else if (isMusicTrack) ...[
                const SizedBox(width: 4),
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (isPlayingBusy)
                      const Padding(
                        padding: EdgeInsets.all(8),
                        child: SizedBox(
                          width: 15,
                          height: 15,
                          child: CircularProgressIndicator(strokeWidth: 1.8),
                        ),
                      ),
                    IconButton(
                      key: Key('hub_music_enqueue_next_${item.id}'),
                      tooltip: '排到下一首',
                      visualDensity: VisualDensity.compact,
                      constraints: const BoxConstraints.tightFor(width: 34, height: 34),
                      padding: EdgeInsets.zero,
                      onPressed: () => unawaited(_enqueueMusicItemNext(item)),
                      icon: Icon(
                        PhosphorIconsLight.listPlus,
                        size: 19,
                        color: colors.inkQuiet,
                      ),
                    ),
                    IconButton(
                      key: Key('hub_music_detail_${item.id}'),
                      tooltip: '乐评与详情',
                      onPressed: () => unawaited(_openDetail(summary)),
                      icon: Icon(
                        PhosphorIconsLight.notebook,
                        size: 18,
                        color: colors.inkQuiet,
                      ),
                      constraints: const BoxConstraints.tightFor(width: 34, height: 34),
                      padding: EdgeInsets.zero,
                    ),
                  ],
                ),
              ] else if (canQuickPlay) ...[
                const SizedBox(width: 4),
                IconButton(
                  key: Key('hub_music_play_${item.id}'),
                  tooltip: '整张送去播放',
                  onPressed: isPlayingBusy ? null : () => unawaited(_playMusicItem(item)),
                  icon: isPlayingBusy
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 1.8),
                        )
                      : Icon(PhosphorIconsLight.playCircle, size: 24, color: colors.accent),
                ),
              ] else if (item.isScreen &&
                  (item.watchSource?.canLaunch == true || canQuickAdvanceEp) &&
                  MediaQuery.sizeOf(context).width >= 540) ...[
                const SizedBox(width: 6),
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (item.watchSource?.canLaunch == true) ...[
                      Tooltip(
                        message: item.watchSource!.displayLabel.isNotEmpty
                            ? '继续观看（${item.watchSource!.displayLabel}）'
                            : '继续观看',
                        child: FilledButton.tonalIcon(
                          key: Key('hub_screen_watch_${item.id}'),
                          onPressed: () => unawaited(_launchWatchSource(item)),
                          icon: const Icon(PhosphorIconsLight.play, size: 12.5),
                          label: const Text('继续观看', style: TextStyle(fontSize: 11.5)),
                          style: FilledButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                        ),
                      ),
                      if (canQuickAdvanceEp) const SizedBox(width: 6),
                    ],
                    if (canQuickAdvanceEp)
                      OutlinedButton(
                        key: Key('hub_screen_next_ep_${item.id}'),
                        onPressed: isAdvancingEp
                            ? null
                            : () => unawaited(_advanceScreenEpisode(summary)),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          side: BorderSide(color: colors.hairline),
                        ),
                        child: Text(
                          isAdvancingEp ? '…' : '+1 集',
                          style: TextStyle(fontSize: 11.5, color: colors.inkDeep),
                        ),
                      ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );

    if (!isDirectReadBook) return cardBody;
    return GestureDetector(
      behavior: HitTestBehavior.translucent,
      onSecondaryTapDown: (details) => unawaited(
        _showBookContextMenu(context, details.globalPosition, summary),
      ),
      child: cardBody,
    );
  }

  Widget _actorBadge(String who, String kind, HubParticipantRecord? p) {
    final colors = context.colors;
    final text = p == null
        ? '$who：未标'
        : '$who：${hubStatusLabel(p.status, kind: kind)}${p.progressLabel != null ? ' · ${p.progressLabel}' : ''}';
    final active = p?.status == 'doing' || p?.status == 'done';
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: active ? colors.accentSoft : colors.celadonWash,
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 11,
          fontWeight: FontWeight.w500,
          color: active ? colors.accent : colors.inkQuiet,
        ),
      ),
    );
  }

  Widget _metaPill(String text) {
    final colors = context.colors;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: colors.slipPaper,
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(text, style: TextStyle(fontSize: 11, color: colors.inkQuiet)),
    );
  }
}

class _AddBookDialog extends StatefulWidget {
  const _AddBookDialog({
    required this.controller,
    this.bookFilePicker,
    this.bookFilesPicker,
  });

  final AppController controller;
  final BookFilePicker? bookFilePicker;
  final BookFilesPicker? bookFilesPicker;

  @override
  State<_AddBookDialog> createState() => _AddBookDialogState();
}

class _AddBookDialogState extends State<_AddBookDialog> {
  int _tab = 0; // 0=导入电子书, 1=手动建档
  final _titleCtrl = TextEditingController();
  final _creatorCtrl = TextEditingController();
  final _yearCtrl = TextEditingController();
  final _publisherCtrl = TextEditingController();
  final _overviewCtrl = TextEditingController();
  final _localPathCtrl = TextEditingController();
  String _status = 'want';
  final List<PickedBookFile> _pickedFiles = <PickedBookFile>[];
  final List<HubItemSummary> _alreadyImported = <HubItemSummary>[];
  bool _picking = false;
  bool _submitting = false;
  int _importDoneCount = 0;
  int _importTotalCount = 0;
  String? _importingFilename;
  String? _errText;

  @override
  void dispose() {
    _titleCtrl.dispose();
    _creatorCtrl.dispose();
    _yearCtrl.dispose();
    _publisherCtrl.dispose();
    _overviewCtrl.dispose();
    _localPathCtrl.dispose();
    super.dispose();
  }

  String _fileDedupeKey(PickedBookFile f) => f.localPath ?? f.filename;

  String _formatBytes(int byteCount) {
    if (byteCount >= 1024 * 1024) {
      return '${(byteCount / (1024 * 1024)).toStringAsFixed(1)} MB';
    }
    return '${(byteCount / 1024).ceil()} KB';
  }

  Future<void> _pickFiles() async {
    if (_picking || _submitting) return;
    setState(() => _picking = true);
    try {
      final List<PickedBookFile> newlyPicked;
      if (widget.bookFilesPicker != null) {
        newlyPicked = await widget.bookFilesPicker!();
      } else if (widget.bookFilePicker != null) {
        final single = await widget.bookFilePicker!();
        newlyPicked = single != null ? <PickedBookFile>[single] : const <PickedBookFile>[];
      } else {
        newlyPicked = await defaultPlatformBookFilesPicker();
      }
      if (!mounted || newlyPicked.isEmpty) return;
      setState(() {
        final existingKeys = _pickedFiles.map(_fileDedupeKey).toSet();
        for (final f in newlyPicked) {
          if (existingKeys.add(_fileDedupeKey(f))) {
            _pickedFiles.add(f);
          }
        }
        if (_pickedFiles.length > 1) {
          _titleCtrl.clear();
          _creatorCtrl.clear();
        }
        _errText = null;
      });
    } finally {
      if (mounted) {
        setState(() => _picking = false);
      }
    }
  }

  Future<void> _submit() async {
    if (_submitting || _picking) return;
    setState(() {
      _submitting = true;
      _errText = null;
    });
    try {
      if (_tab == 0) {
        if (_pickedFiles.isEmpty && _localPathCtrl.text.trim().isEmpty) {
          setState(() {
            _submitting = false;
            _errText = '请先选择 EPUB / TXT / MD 电子书，或填写授权目录内的本地文件路径';
          });
          return;
        }
        if (_pickedFiles.length <= 1) {
          final single = _pickedFiles.isEmpty ? null : _pickedFiles.first;
          final res = await widget.controller.importHubBook(
            bytes: single?.bytes,
            filename: single?.filename,
            localFilePath: single == null ? _localPathCtrl.text.trim() : null,
            title: _titleCtrl.text.trim().isEmpty ? null : _titleCtrl.text.trim(),
            creator: _creatorCtrl.text.trim().isEmpty ? null : _creatorCtrl.text.trim(),
            status: _status,
          );
          if (res == null) {
            if (mounted) {
              setState(() {
                _submitting = false;
                _errText = '未连接服务器，导入失败';
              });
            }
            return;
          }
          _alreadyImported.add(res);
          if (mounted) {
            Navigator.of(context).pop(List<HubItemSummary>.unmodifiable(_alreadyImported));
          }
          return;
        }

        final batch = List<PickedBookFile>.from(_pickedFiles);
        final failedFiles = <PickedBookFile>[];
        final failedReasons = <String>[];
        var batchSuccess = 0;
        setState(() {
          _importDoneCount = 0;
          _importTotalCount = batch.length;
          _importingFilename = batch.first.filename;
        });
        for (var i = 0; i < batch.length; i++) {
          final file = batch[i];
          if (mounted) {
            setState(() {
              _importDoneCount = i;
              _importingFilename = file.filename;
            });
          }
          try {
            final res = await widget.controller.importHubBook(
              bytes: file.bytes,
              filename: file.filename,
              status: _status,
            );
            if (res != null) {
              _alreadyImported.add(res);
              batchSuccess += 1;
            } else {
              failedFiles.add(file);
              failedReasons.add('${file.filename}（未连接服务器）');
            }
          } on ApiException catch (e) {
            failedFiles.add(file);
            failedReasons.add('${file.filename}（${e.message}）');
          } catch (_) {
            failedFiles.add(file);
            failedReasons.add('${file.filename}（导入失败）');
          }
        }
        if (!mounted) return;
        if (failedFiles.isEmpty) {
          Navigator.of(context).pop(List<HubItemSummary>.unmodifiable(_alreadyImported));
          return;
        }
        setState(() {
          _pickedFiles
            ..clear()
            ..addAll(failedFiles);
          _titleCtrl.clear();
          _creatorCtrl.clear();
          _submitting = false;
          _importDoneCount = 0;
          _importTotalCount = 0;
          _importingFilename = null;
          _errText = batchSuccess > 0
              ? '已导入 $batchSuccess 本，${failedFiles.length} 本失败：${failedReasons.join('；')}'
              : '导入失败：${failedReasons.join('；')}';
        });
      } else {
        if (_titleCtrl.text.trim().isEmpty) {
          setState(() {
            _submitting = false;
            _errText = '书名不能为空';
          });
          return;
        }
        final parsedYear = int.tryParse(_yearCtrl.text.trim());
        final res = await widget.controller.createHubItem(
          kind: 'book',
          title: _titleCtrl.text.trim(),
          creator: _creatorCtrl.text.trim().isEmpty ? null : _creatorCtrl.text.trim(),
          year: parsedYear,
          publisher: _publisherCtrl.text.trim().isEmpty ? null : _publisherCtrl.text.trim(),
          overview: _overviewCtrl.text.trim().isEmpty ? null : _overviewCtrl.text.trim(),
          status: _status,
          autoEnrich: false,
        );
        if (res == null) {
          if (mounted) {
            setState(() {
              _submitting = false;
              _errText = '未连接服务器，添加书籍失败';
            });
          }
          return;
        }
        _alreadyImported.add(res);
        if (mounted) {
          Navigator.of(context).pop(List<HubItemSummary>.unmodifiable(_alreadyImported));
        }
      }
    } on ApiException catch (e) {
      if (mounted) {
        setState(() {
          _submitting = false;
          _errText = e.message;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _submitting = false;
          _errText = '添加书籍失败';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isMulti = _pickedFiles.length > 1;
    final totalBytes = _pickedFiles.fold<int>(0, (sum, f) => sum + f.bytes.length);
    return PopScope<List<HubItemSummary>?>(
      canPop: !_submitting && _alreadyImported.isEmpty,
      onPopInvokedWithResult: (didPop, _) {
        if (didPop || _submitting) return;
        if (_alreadyImported.isNotEmpty) {
          Navigator.of(context).pop(List<HubItemSummary>.unmodifiable(_alreadyImported));
        }
      },
      child: AlertDialog(
        title: const Text('放书上架子'),
      content: SizedBox(
        width: 460,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SegmentedButton<int>(
                segments: const <ButtonSegment<int>>[
                  ButtonSegment<int>(value: 0, label: Text('导入电子书')),
                  ButtonSegment<int>(value: 1, label: Text('手动建档（纸质/外站）')),
                ],
                selected: <int>{_tab},
                onSelectionChanged: _submitting
                    ? null
                    : (s) => setState(() {
                        _tab = s.first;
                        _errText = null;
                      }),
              ),
              const SizedBox(height: 12),
              if (_tab == 0) ...[
                Row(
                  children: [
                    FilledButton.tonalIcon(
                      key: const Key('hub_pick_book_file_button'),
                      onPressed: (_submitting || _picking) ? null : _pickFiles,
                      icon: const Icon(PhosphorIconsLight.fileArrowUp, size: 16),
                      label: Text(_pickedFiles.isEmpty ? '选择 EPUB / TXT / MD（可多选）' : '继续添加'),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        _pickedFiles.isNotEmpty
                            ? '已选 ${_pickedFiles.length} 本（${_formatBytes(totalBytes)}）'
                            : 'EPUB 自动提取封面与目录',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ),
                    if (_pickedFiles.isNotEmpty)
                      TextButton(
                        key: const Key('hub_clear_picked_books_button'),
                        onPressed: _submitting
                            ? null
                            : () => setState(() {
                                _pickedFiles.clear();
                                _errText = null;
                              }),
                        style: TextButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: const Text('清空', style: TextStyle(fontSize: 12)),
                      ),
                  ],
                ),
                if (_pickedFiles.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Container(
                    decoration: BoxDecoration(
                      color: colors.celadonWash,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxHeight: 160),
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: _pickedFiles.length,
                        separatorBuilder: (_, __) => Divider(height: 1, color: colors.hairline),
                        itemBuilder: (_, i) {
                          final f = _pickedFiles[i];
                          return Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                            child: Row(
                              children: [
                                Icon(PhosphorIconsLight.bookOpenText, size: 14, color: colors.inkQuiet),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    f.filename,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(fontSize: 12.5, color: colors.inkDeep),
                                  ),
                                ),
                                const SizedBox(width: 8),
                                Text(
                                  _formatBytes(f.bytes.length),
                                  style: TextStyle(fontSize: 11, color: colors.inkFaint),
                                ),
                                const SizedBox(width: 4),
                                IconButton(
                                  key: Key('hub_remove_picked_book_$i'),
                                  tooltip: '移除',
                                  onPressed: _submitting
                                      ? null
                                      : () => setState(() {
                                          _pickedFiles.removeAt(i);
                                          _errText = null;
                                        }),
                                  icon: Icon(PhosphorIconsLight.x, size: 13, color: colors.inkQuiet),
                                  constraints: const BoxConstraints.tightFor(width: 24, height: 24),
                                  padding: EdgeInsets.zero,
                                ),
                              ],
                            ),
                          );
                        },
                      ),
                    ),
                  ),
                ],
                if (isMulti) ...[
                  const SizedBox(height: 8),
                  Text(
                    '批量导入将自动读取信息，并统一应用下方状态。',
                    style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                  ),
                ] else ...[
                  const SizedBox(height: 10),
                  TextField(
                    controller: _localPathCtrl,
                    enabled: _pickedFiles.isEmpty && !_submitting,
                    decoration: const InputDecoration(
                      labelText: '或输入授权书库目录内本地路径（可选）',
                      hintText: '需先在 config.json hub.libraryDirs 授权目录',
                      isDense: true,
                      border: OutlineInputBorder(),
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _titleCtrl,
                    enabled: !_submitting,
                    decoration: const InputDecoration(
                      labelText: '自定义书名（留空自动读取）',
                      isDense: true,
                      border: OutlineInputBorder(),
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _creatorCtrl,
                    enabled: !_submitting,
                    decoration: const InputDecoration(
                      labelText: '作者（留空自动读取）',
                      isDense: true,
                      border: OutlineInputBorder(),
                    ),
                  ),
                ],
                if (_submitting && _importTotalCount > 1) ...[
                  const SizedBox(height: 10),
                  LinearProgressIndicator(
                    value: (_importDoneCount / _importTotalCount).clamp(0.0, 1.0),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    '正在导入 ${_importDoneCount + 1}/$_importTotalCount：${_importingFilename ?? ''}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ],
              ] else ...[
                TextField(
                  controller: _titleCtrl,
                  enabled: !_submitting,
                  decoration: const InputDecoration(
                    labelText: '书名（必填）',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                Row(
                  children: [
                    Expanded(
                      flex: 2,
                      child: TextField(
                        controller: _creatorCtrl,
                        enabled: !_submitting,
                        decoration: const InputDecoration(
                          labelText: '作者',
                          isDense: true,
                          border: OutlineInputBorder(),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: TextField(
                        controller: _yearCtrl,
                        enabled: !_submitting,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                          labelText: '出版年',
                          isDense: true,
                          border: OutlineInputBorder(),
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: _publisherCtrl,
                  enabled: !_submitting,
                  decoration: const InputDecoration(
                    labelText: '出版社（可选）',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: _overviewCtrl,
                  enabled: !_submitting,
                  maxLines: 3,
                  decoration: const InputDecoration(
                    labelText: '简介（可选）',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
              ],
              const SizedBox(height: 12),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final s in const ['want', 'doing', 'done', 'paused'])
                    ChoiceChip(
                      label: Text(hubStatusLabel(s, kind: 'book')),
                      selected: _status == s,
                      onSelected: _submitting ? null : (_) => setState(() => _status = s),
                    ),
                ],
              ),
              if (_errText != null) ...[
                const SizedBox(height: 10),
                Text(_errText!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: _submitting
              ? null
              : () => Navigator.of(context).pop(
                    _alreadyImported.isEmpty
                        ? null
                        : List<HubItemSummary>.unmodifiable(_alreadyImported),
                  ),
          child: Text(_alreadyImported.isEmpty ? '取消' : '关闭'),
        ),
        FilledButton(
          key: const Key('hub_confirm_add_book_button'),
          onPressed: _submitting ? null : _submit,
          child: _submitting
              ? const SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Text(
                  _tab == 0
                      ? (isMulti ? '导入全部（${_pickedFiles.length}）' : '导入上架')
                      : '保存上架',
                ),
        ),
      ],
    ),
    );
  }
}
