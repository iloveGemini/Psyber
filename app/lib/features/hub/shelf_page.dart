import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'hub_models.dart';
import 'shelf_detail_page.dart';

/// 「架子」首页（Spec 07 §7.1 · Phase 1a 只做影视 + cinema 自动归档）。
class ShelfPage extends StatefulWidget {
  const ShelfPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;

  @override
  State<ShelfPage> createState() => _ShelfPageState();
}

class _ShelfPageState extends State<ShelfPage> {
  bool _loading = true;
  String? _error;
  bool _tmdbConfigured = false;
  String? _statusFilter;
  final TextEditingController _searchCtrl = TextEditingController();
  List<HubItemSummary> _items = const <HubItemSummary>[];
  ({String id, String title})? _activeDetail;

  @override
  void initState() {
    super.initState();
    widget.controller.hubRevisionNotifier.addListener(_onHubUpdated);
    unawaited(_loadAll());
  }

  @override
  void dispose() {
    widget.controller.hubRevisionNotifier.removeListener(_onHubUpdated);
    _searchCtrl.dispose();
    super.dispose();
  }

  void _onHubUpdated() {
    if (!mounted) return;
    unawaited(_loadItems(silent: true));
  }

  Future<void> _loadAll() async {
    await Future.wait([
      _loadItems(),
      _loadTmdbStatus(),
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
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final list = await widget.controller.listHubItems(
        status: _statusFilter,
        query: _searchCtrl.text.trim().isEmpty ? null : _searchCtrl.text.trim(),
      );
      if (!mounted) return;
      setState(() {
        _items = list;
        _loading = false;
        _error = null;
      });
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
        _error = '读取架子列表失败';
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
                      ? '当前状态：已配置（仅加密权保存于服务端 0600 credentials.json，不回显明文）。'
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
              setDialogState(() {
                candidates = list;
                searching = false;
                if (list.isEmpty) searchHint = 'TMDB 未查到结果，直接添加即可';
              });
            } on ApiException catch (e) {
              setDialogState(() {
                searching = false;
                searchHint = e.message;
              });
            } catch (_) {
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
                          label: Text(hubStatusLabel(s)),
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
        onClose: (deleted) {
          if (!mounted) return;
          setState(() => _activeDetail = null);
          unawaited(_loadItems(silent: true));
        },
      );
    }

    final titleRow = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Flexible(
          child: Text(
            '架子',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 18,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
          ),
        ),
        const SizedBox(width: 8),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
          decoration: BoxDecoration(
            color: colors.celadonWash,
            borderRadius: BorderRadius.circular(6),
          ),
          child: Text('影视', style: TextStyle(fontSize: 11, color: colors.inkQuiet)),
        ),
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
      tooltip: '添加影视',
      onPressed: () => unawaited(_openAddItemDialog()),
      icon: Icon(PhosphorIconsLight.plus, size: 20, color: colors.accent),
    );

    final body = Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 820),
          child: Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    ValueListenableBuilder<TextEditingValue>(
                      valueListenable: _searchCtrl,
                      builder: (context, searchVal, _) => TextField(
                        controller: _searchCtrl,
                        decoration: InputDecoration(
                          hintText: '搜片名、导演或类型…',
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
                    SingleChildScrollView(
                      scrollDirection: Axis.horizontal,
                      child: Row(
                        children: [
                          _filterChip('全部', null),
                          const SizedBox(width: 6),
                          for (final s in hubParticipantStatuses) ...[
                            _filterChip(hubStatusLabel(s), s),
                            const SizedBox(width: 6),
                          ],
                        ],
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
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(_error!, style: TextStyle(color: colors.inkQuiet)),
                                const SizedBox(height: 8),
                                TextButton(
                                  onPressed: () => unawaited(_loadItems()),
                                  child: const Text('重试'),
                                ),
                              ],
                            ),
                          )
                        : _items.isEmpty
                            ? _buildEmptyState()
                            : RefreshIndicator(
                                onRefresh: () => _loadItems(silent: true),
                                child: ListView.separated(
                                  padding: EdgeInsets.fromLTRB(16, 4, 16, 28 + widget.bottomClearance),
                                  itemCount: _items.length,
                                  separatorBuilder: (_, __) => const SizedBox(height: 10),
                                  itemBuilder: (_, idx) => _buildItemCard(_items[idx]),
                                ),
                              ),
              ),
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
      final topPad = (isMacOs && !widget.isWide && !widget.hasTopActivityBanner)
          ? 28.0
          : 8.0;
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
                    Expanded(
                      child: Align(
                        alignment: Alignment.centerLeft,
                        child: titleRow,
                      ),
                    ),
                    tmdbBtn,
                    addBtn,
                    if (showMobileActions && widget.onOpenRightActivity != null)
                      IconButton(
                        key: const Key('shelf_mobile_activity_button'),
                        tooltip: '常用活动',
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
          tmdbBtn,
          addBtn,
          const SizedBox(width: 4),
        ],
      ),
      body: body,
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

  Widget _buildEmptyState() {
    final colors = context.colors;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(PhosphorIconsLight.filmSlate, size: 36, color: colors.inkFaint),
            const SizedBox(height: 10),
            Text(
              '架子上还是空的',
              style: TextStyle(fontSize: 15, fontWeight: FontWeight.w500, color: colors.inkDeep),
            ),
            const SizedBox(height: 6),
            Text(
              '用观影伴看一起追剧时会自动归档到这里，也可以点右上角「+」手动放一部上来。',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkQuiet),
            ),
            const SizedBox(height: 14),
            FilledButton.tonalIcon(
              onPressed: () => unawaited(_openAddItemDialog()),
              icon: const Icon(PhosphorIconsLight.plus, size: 16),
              label: const Text('放一部影视上架子'),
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

    return Material(
      color: colors.letterSurface,
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        key: Key('hub_item_card_${item.id}'),
        borderRadius: BorderRadius.circular(14),
        onTap: () => unawaited(_openDetail(summary)),
        child: Container(
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: colors.hairline),
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: 58,
                height: 84,
                decoration: BoxDecoration(
                  color: colors.celadonWash,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: colors.hairline),
                ),
                clipBehavior: Clip.antiAlias,
                child: coverUrl != null && token != null
                    ? Image.network(
                        coverUrl,
                        headers: {'Authorization': 'Bearer $token'},
                        fit: BoxFit.cover,
                        errorBuilder: (_, __, ___) =>
                            Icon(PhosphorIconsLight.filmSlate, size: 22, color: colors.inkFaint),
                      )
                    : Icon(PhosphorIconsLight.filmSlate, size: 22, color: colors.inkFaint),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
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
                        if (item.year != null)
                          Text(
                            '${item.year}',
                            style: TextStyle(fontSize: 12, color: colors.inkFaint),
                          ),
                      ],
                    ),
                    if (item.tags.isNotEmpty || item.creator != null) ...[
                      const SizedBox(height: 3),
                      Text(
                        [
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
                        _actorBadge('我', summary.userParticipant),
                        _actorBadge(residentName, summary.residentParticipant),
                        if (summary.plotCount > 0)
                          _metaPill('剧情 ${summary.plotCount}'),
                        if (summary.noteCount > 0)
                          _metaPill('批注 ${summary.noteCount}'),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _actorBadge(String who, HubParticipantRecord? p) {
    final colors = context.colors;
    final text = p == null
        ? '$who：未标'
        : '$who：${hubStatusLabel(p.status)}${p.progressLabel != null ? ' · ${p.progressLabel}' : ''}';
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
