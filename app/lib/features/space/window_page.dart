import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';

/// 「双人窗台」：用户与居民共享的一扇世界实景窗。
///
/// - 两人看到同一扇当前打开的窗；任一方换窗都会通过 SSE `webcam_window.updated` 实时同步。
/// - 支持按分类 / 两位国家码随机推窗、刷新实景、收藏常看窗景，以及一键截图发到对话里一起聊。
class WindowPage extends StatefulWidget {
  const WindowPage({
    super.key,
    required this.controller,
    this.isWide = false,
    this.active = false,
    this.bottomClearance = 24,
  });

  final AppController controller;
  final bool isWide;
  final bool active;
  final double bottomClearance;

  @override
  State<WindowPage> createState() => _WindowPageState();
}

class _CategoryOption {
  const _CategoryOption(this.id, this.label);
  final String? id;
  final String label;
}

const List<_CategoryOption> _kWebcamCategories = <_CategoryOption>[
  _CategoryOption(null, '随机'),
  _CategoryOption('beach', '海滩'),
  _CategoryOption('coast', '海岸'),
  _CategoryOption('mountain', '山景'),
  _CategoryOption('forest', '森林'),
  _CategoryOption('port', '港口'),
  _CategoryOption('city', '城市'),
  _CategoryOption('lake', '湖泊'),
  _CategoryOption('river', '河流'),
  _CategoryOption('village', '村落'),
  _CategoryOption('landscape', '风光'),
  _CategoryOption('square', '广场'),
  _CategoryOption('observatory', '天文台'),
];

class _WindowPageState extends State<WindowPage> {
  final TextEditingController _countryController = TextEditingController();

  WebcamWindowState? _state;
  bool _loading = false;
  bool _opening = false;
  bool _sharing = false;
  bool _togglingFavorite = false;
  String? _error;

  String? _selectedCategory;
  int _imageBust = 0;
  bool _forceRefreshNextImage = false;
  bool _hasLoadedOnce = false;
  bool _dirty = false;
  int _loadEpoch = 0;
  int _openEpoch = 0;
  int _stateSeq = 0;
  int _appliedStateSeq = 0;
  int _favoritesVersion = 0;
  String? _lastProfileKey;

  String? _profileKeyOf(ConnectionProfile? profile) {
    if (profile == null) return null;
    return '${profile.baseUrl}\n${profile.token}';
  }

  @override
  void initState() {
    super.initState();
    _lastProfileKey = _profileKeyOf(widget.controller.profileNotifier.value);
    widget.controller.webcamWindowRevisionNotifier.addListener(_onSseUpdated);
    widget.controller.profileNotifier.addListener(_onProfileChanged);
    if (widget.active) {
      widget.controller.markWebcamWindowSeen();
      unawaited(_load());
    }
  }

  @override
  void didUpdateWidget(covariant WindowPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active && !oldWidget.active) {
      widget.controller.markWebcamWindowSeen();
      if (!_hasLoadedOnce || _dirty) {
        unawaited(_load(bumpImage: _dirty));
      }
    }
  }

  @override
  void dispose() {
    widget.controller.webcamWindowRevisionNotifier
        .removeListener(_onSseUpdated);
    widget.controller.profileNotifier.removeListener(_onProfileChanged);
    _countryController.dispose();
    super.dispose();
  }

  void _onProfileChanged() {
    if (!mounted) return;
    final profile = widget.controller.profileNotifier.value;
    final nextKey = _profileKeyOf(profile);
    if (nextKey == _lastProfileKey) return;
    _lastProfileKey = nextKey;
    _loadEpoch += 1;
    _openEpoch += 1;
    _stateSeq += 1;
    _appliedStateSeq = _stateSeq;
    _favoritesVersion += 1;
    setState(() {
      _state = null;
      _loading = false;
      _opening = false;
      _sharing = false;
      _togglingFavorite = false;
      _error = null;
      _hasLoadedOnce = false;
      _dirty = false;
      _imageBust += 1;
      _forceRefreshNextImage = false;
    });
    if (profile != null && widget.active) {
      unawaited(_load());
    }
  }

  void _onSseUpdated() {
    if (!mounted) return;
    if (!widget.active) {
      _dirty = true;
      return;
    }
    widget.controller.markWebcamWindowSeen();
    unawaited(_load(silent: true, bumpImage: true));
  }

  Future<void> _load({
    bool silent = false,
    bool bumpImage = false,
    bool forceRefreshImage = false,
  }) async {
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) return;
    final profileKey = _profileKeyOf(profile);
    final loadEpoch = ++_loadEpoch;
    final seq = ++_stateSeq;
    final favVersion = _favoritesVersion;
    if (!silent && mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final result = await widget.controller.loadWebcamWindow();
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      if (result == null) return;
      if (seq < _appliedStateSeq) return;
      _appliedStateSeq = seq;
      final mergedFavorites = _favoritesVersion != favVersion
          ? (_state?.favorites ?? result.favorites)
          : result.favorites;
      setState(() {
        _state = WebcamWindowState(
          keyConfigured: result.keyConfigured,
          window: result.window,
          favorites: mergedFavorites,
        );
        _hasLoadedOnce = true;
        _dirty = false;
        _error = null;
        if (bumpImage || forceRefreshImage) {
          _imageBust += 1;
          _forceRefreshNextImage = forceRefreshImage;
        }
      });
      if (widget.active) {
        widget.controller.markWebcamWindowSeen();
      }
    } catch (e) {
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey ||
          seq < _appliedStateSeq) {
        return;
      }
      final msg = _friendlyError(e);
      if (_state == null) {
        setState(() {
          _error = msg;
        });
      } else if (!silent) {
        _showSnack(msg);
      }
    } finally {
      if (mounted &&
          loadEpoch == _loadEpoch &&
          _profileKeyOf(widget.controller.profileNotifier.value) ==
              profileKey &&
          _loading) {
        setState(() {
          _loading = false;
        });
      }
    }
  }

  Future<void> _openWindow({String? webcamId}) async {
    if (_opening) return;
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) {
      _showSnack('请先连接 Psyber 服务端');
      return;
    }
    final rawCountry = _countryController.text.trim().toUpperCase();
    if (webcamId == null &&
        rawCountry.isNotEmpty &&
        !RegExp(r'^[A-Z]{2}$').hasMatch(rawCountry)) {
      _showSnack('国家码请填写两位字母，例如 JP、IS、CH、US');
      return;
    }
    final profileKey = _profileKeyOf(profile);
    // _openEpoch 独立管理 _opening 收尾，避免自己触发的 SSE _load 抢占后把遮罩永久卡死
    final openEpoch = ++_openEpoch;
    final seq = ++_stateSeq;
    final favVersion = _favoritesVersion;
    setState(() {
      _opening = true;
      _error = null;
    });
    try {
      final next = await widget.controller.openWebcamWindow(
        webcamId: webcamId,
        country: webcamId == null && rawCountry.isNotEmpty ? rawCountry : null,
        category: webcamId == null ? _selectedCategory : null,
      );
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      if (next == null) {
        _showSnack('请先连接 Psyber 服务端');
        return;
      }
      if (seq < _appliedStateSeq) return;
      _appliedStateSeq = seq;
      final mergedFavorites = _favoritesVersion != favVersion
          ? (_state?.favorites ?? next.favorites)
          : next.favorites;
      setState(() {
        _state = WebcamWindowState(
          keyConfigured: next.keyConfigured,
          window: next.window,
          favorites: mergedFavorites,
        );
        _hasLoadedOnce = true;
        _dirty = false;
        _imageBust += 1;
        _forceRefreshNextImage = false;
      });
    } catch (e) {
      if (!mounted ||
          openEpoch != _openEpoch ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      _showSnack(_friendlyError(e));
    } finally {
      if (mounted &&
          openEpoch == _openEpoch &&
          _profileKeyOf(widget.controller.profileNotifier.value) ==
              profileKey &&
          _opening) {
        setState(() {
          _opening = false;
        });
      }
    }
  }

  void _refreshCurrentImage() {
    setState(() {
      _imageBust += 1;
      _forceRefreshNextImage = true;
    });
  }

  Future<void> _toggleFavorite(WebcamWindowSnapshot cam) async {
    if (_togglingFavorite) return;
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) {
      _showSnack('请先连接 Psyber 服务端');
      return;
    }
    final profileKey = _profileKeyOf(profile);
    final currentFavs = _state?.favorites ?? const <WebcamFavoriteItem>[];
    final isFav = currentFavs.any((f) => f.webcamId == cam.webcamId);
    setState(() {
      _togglingFavorite = true;
    });
    try {
      final updated = isFav
          ? await widget.controller.removeWebcamFavorite(cam.webcamId)
          : await widget.controller.addWebcamFavorite(
              webcamId: cam.webcamId,
              title: cam.title,
              location: cam.locationLabel,
              detailUrl: cam.detailUrl,
            );
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      _favoritesVersion += 1;
      setState(() {
        _state = WebcamWindowState(
          keyConfigured: _state?.keyConfigured ?? true,
          window: _state?.window,
          favorites: updated,
        );
        _togglingFavorite = false;
      });
      _showSnack(isFav ? '已取消收藏这扇窗' : '已收藏到常看窗台');
    } catch (e) {
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      setState(() {
        _togglingFavorite = false;
      });
      _showSnack(_friendlyError(e));
    }
  }

  Future<void> _removeFavoriteItem(WebcamFavoriteItem item) async {
    if (_togglingFavorite) return;
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) {
      _showSnack('请先连接 Psyber 服务端');
      return;
    }
    final profileKey = _profileKeyOf(profile);
    setState(() {
      _togglingFavorite = true;
    });
    try {
      final updated =
          await widget.controller.removeWebcamFavorite(item.webcamId);
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      _favoritesVersion += 1;
      setState(() {
        _state = WebcamWindowState(
          keyConfigured: _state?.keyConfigured ?? true,
          window: _state?.window,
          favorites: updated,
        );
      });
    } catch (e) {
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      _showSnack(_friendlyError(e));
    } finally {
      if (mounted &&
          _profileKeyOf(widget.controller.profileNotifier.value) ==
              profileKey &&
          _togglingFavorite) {
        setState(() {
          _togglingFavorite = false;
        });
      }
    }
  }

  String _extForMime(String mimeType) {
    final normalized = mimeType.split(';').first.trim().toLowerCase();
    return switch (normalized) {
      'image/png' => '.png',
      'image/webp' => '.webp',
      'image/gif' => '.gif',
      _ => '.jpg',
    };
  }

  Future<void> _shareToChat(WebcamWindowSnapshot cam) async {
    if (_sharing) return;
    final profile = widget.controller.profileNotifier.value;
    if (profile == null) {
      _showSnack('请先连接 Psyber 服务端');
      return;
    }
    final profileKey = _profileKeyOf(profile);
    setState(() {
      _sharing = true;
    });
    try {
      final snap = await widget.controller.snapshotWebcamToMedia(cam.webcamId);
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      if (snap == null || snap.mediaHash.isEmpty) {
        throw StateError('未能保存窗台截图');
      }
      final loc = cam.locationLabel;
      final caption = loc.isNotEmpty
          ? '看看窗外：${cam.title}（$loc）'
          : '看看窗外：${cam.title}';
      widget.controller.stageComposerAttachment(
        mediaHash: snap.mediaHash,
        filename: '${cam.title}${_extForMime(snap.mimeType)}',
        draftText: caption,
      );
      setState(() {
        _sharing = false;
      });
      widget.controller.requestNavigateToSpace('chat');
    } catch (e) {
      if (!mounted ||
          _profileKeyOf(widget.controller.profileNotifier.value) !=
              profileKey) {
        return;
      }
      setState(() {
        _sharing = false;
      });
      _showSnack(_friendlyError(e));
    }
  }

  Future<void> _copyDetailUrl(String url) async {
    if (url.trim().isEmpty) return;
    await Clipboard.setData(ClipboardData(text: url.trim()));
    if (!mounted) return;
    _showSnack('已复制 Windy 原页链接');
  }

  void _showSnack(String message) {
    final messenger = ScaffoldMessenger.maybeOf(context);
    messenger?.hideCurrentSnackBar();
    messenger?.showSnackBar(
      SnackBar(
        content: Text(message),
        behavior: SnackBarBehavior.floating,
        duration: const Duration(seconds: 2),
      ),
    );
  }

  String _friendlyError(Object err) {
    if (err is ApiException) {
      if (err.code == 'WINDY_KEY_NOT_CONFIGURED') {
        return '请先在「设置 → 工具与设备 → 世界窗台」填入 Windy API Key';
      }
      if (err.code == 'NO_WEBCAM_FOUND') {
        return '这个条件附近暂时没找到开着的摄像头，换个分类或国家试试';
      }
      if (err.message.trim().isNotEmpty) {
        return err.message.trim();
      }
    }
    final raw = '$err';
    if (raw.contains('WINDY_KEY_NOT_CONFIGURED')) {
      return '请先在「设置 → 工具与设备 → 世界窗台」填入 Windy API Key';
    }
    if (raw.contains('NO_WEBCAM_FOUND')) {
      return '这个条件附近暂时没找到开着的摄像头，换个分类或国家试试';
    }
    return raw.replaceFirst(
      RegExp(r'^[A-Za-z_]+Exception(?:\([^)]*\))?:\s*'),
      '',
    );
  }

  String _relativeTime(int ms) {
    if (ms <= 0) return '';
    final diff = DateTime.now()
        .difference(DateTime.fromMillisecondsSinceEpoch(ms));
    if (diff.inSeconds < 45) return '刚刚';
    if (diff.inMinutes < 60) return '${diff.inMinutes} 分钟前';
    if (diff.inHours < 24) return '${diff.inHours} 小时前';
    return '${diff.inDays} 天前';
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ListenableBuilder(
      listenable: widget.controller.identityNotifier,
      builder: (context, _) {
        final residentName =
            widget.controller.identityNotifier.value.displayResidentName;
        final connected = widget.controller.profileNotifier.value != null;
        final state = _state;
        final keyConfigured = state?.keyConfigured ?? true;
        final cam = state?.window;
        final favorites = state?.favorites ?? const <WebcamFavoriteItem>[];
        final isFav =
            cam != null && favorites.any((f) => f.webcamId == cam.webcamId);

        final maxWidth = widget.isWide ? 820.0 : double.infinity;

        return ColoredBox(
          color: colors.mineralCanvas,
          child: RefreshIndicator(
            color: colors.accent,
            onRefresh: () => _load(bumpImage: true, forceRefreshImage: true),
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: EdgeInsets.fromLTRB(
                widget.isWide ? 28 : 16,
                widget.isWide ? 62 : 12,
                widget.isWide ? 28 : 16,
                widget.bottomClearance + 28,
              ),
              children: [
                Center(
                  child: ConstrainedBox(
                    constraints: BoxConstraints(maxWidth: maxWidth),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        _buildHeader(colors, cam, residentName),
                        const SizedBox(height: 14),
                        if (!connected && state == null)
                          _buildDisconnectedCard(colors)
                        else if (_loading && state == null)
                          _buildLoadingCard(colors)
                        else if (_error != null && state == null)
                          _buildErrorCard(colors, _error!)
                        else if (!keyConfigured)
                          _buildUnconfiguredCard(colors)
                        else ...[
                          _buildWindowPostcard(
                            colors: colors,
                            cam: cam,
                            residentName: residentName,
                            isFavorite: isFav,
                          ),
                          const SizedBox(height: 16),
                          _buildFilterBar(colors),
                          if (favorites.isNotEmpty) ...[
                            const SizedBox(height: 20),
                            _buildFavoritesSection(
                              colors: colors,
                              favorites: favorites,
                              activeWebcamId: cam?.webcamId,
                            ),
                          ],
                        ],
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _buildHeader(
    PsyberColors colors,
    WebcamWindowSnapshot? cam,
    String residentName,
  ) {
    final String subtitle;
    if (cam == null) {
      subtitle = '你和 $residentName 共享的一扇世界实景窗';
    } else {
      final who = cam.openedBy == 'resident' ? residentName : '你';
      final when = _relativeTime(cam.openedAtMs);
      subtitle = when.isNotEmpty ? '$who 在 $when 推开了这扇窗' : '$who 推开了这扇窗';
    }

    return Row(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '双人窗台',
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 22,
                  fontWeight: FontWeight.w500,
                  color: colors.inkDeep,
                  height: 1.2,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                subtitle,
                style: TextStyle(
                  fontSize: 13,
                  color: colors.inkQuiet,
                  height: 1.35,
                ),
              ),
            ],
          ),
        ),
        if (cam != null)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            decoration: BoxDecoration(
              color: cam.openedBy == 'resident'
                  ? colors.accentSoft
                  : colors.celadonWash,
              borderRadius: BorderRadius.circular(999),
              border: Border.all(
                color: cam.openedBy == 'resident'
                    ? colors.accentBorder
                    : colors.hairline,
                width: 0.7,
              ),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  cam.openedBy == 'resident'
                      ? PhosphorIconsLight.sparkle
                      : PhosphorIconsLight.compass,
                  size: 13,
                  color: cam.openedBy == 'resident'
                      ? colors.accent
                      : colors.inkQuiet,
                ),
                const SizedBox(width: 5),
                Text(
                  cam.openedBy == 'resident' ? '$residentName 选的窗' : '你选的窗',
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w500,
                    color: cam.openedBy == 'resident'
                        ? colors.accent
                        : colors.inkQuiet,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _buildDisconnectedCard(PsyberColors colors) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 38),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: colors.hairline, width: 0.7),
      ),
      child: Column(
        children: [
          Icon(
            PhosphorIconsLight.plugs,
            size: 28,
            color: colors.inkQuiet,
          ),
          const SizedBox(height: 12),
          Text(
            '尚未连接到 Psyber 服务端',
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 16.5,
              fontWeight: FontWeight.w500,
              color: colors.inkDeep,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            '连接完成后，这里会同步你和居民共享的世界实景窗台。',
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 13, color: colors.inkQuiet),
          ),
        ],
      ),
    );
  }

  Widget _buildLoadingCard(PsyberColors colors) {
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 64),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: colors.hairline, width: 0.7),
      ),
      child: Column(
        children: [
          SizedBox(
            width: 22,
            height: 22,
            child: CircularProgressIndicator(
              strokeWidth: 2,
              color: colors.accent,
            ),
          ),
          const SizedBox(height: 12),
          Text(
            '正在拉开窗帘…',
            style: TextStyle(fontSize: 13, color: colors.inkQuiet),
          ),
        ],
      ),
    );
  }

  Widget _buildErrorCard(PsyberColors colors, String message) {
    return Container(
      padding: const EdgeInsets.all(24),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: colors.hairline, width: 0.7),
      ),
      child: Column(
        children: [
          Icon(PhosphorIconsLight.cloudSlash, size: 28, color: colors.inkQuiet),
          const SizedBox(height: 10),
          Text(
            message,
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 13.5, color: colors.inkDeep),
          ),
          const SizedBox(height: 14),
          OutlinedButton.icon(
            onPressed: _load,
            icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 15),
            label: const Text('重试'),
          ),
        ],
      ),
    );
  }

  Widget _buildUnconfiguredCard(PsyberColors colors) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 34),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: colors.hairline, width: 0.7),
      ),
      child: Column(
        children: [
          Container(
            width: 48,
            height: 48,
            decoration: BoxDecoration(
              color: colors.celadonWash,
              shape: BoxShape.circle,
            ),
            child: Icon(
              PhosphorIconsLight.binoculars,
              size: 24,
              color: colors.accent,
            ),
          ),
          const SizedBox(height: 14),
          Text(
            '窗台还没接通外面的世界',
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 17,
              fontWeight: FontWeight.w500,
              color: colors.inkDeep,
            ),
          ),
          const SizedBox(height: 8),
          Text(
            '前往「设置 → 工具与设备 → 世界窗台」填入免费的 Windy Webcams API Key，\n就能和居民一起随时推开世界各地的实时风景窗。',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 13,
              color: colors.inkQuiet,
              height: 1.55,
            ),
          ),
          const SizedBox(height: 16),
          OutlinedButton.icon(
            onPressed: _load,
            icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 15),
            label: const Text('已配置，刷新看看'),
          ),
        ],
      ),
    );
  }

  Widget _buildWindowPostcard({
    required PsyberColors colors,
    required WebcamWindowSnapshot? cam,
    required String residentName,
    required bool isFavorite,
  }) {
    if (cam == null) {
      return Container(
        padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 42),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: colors.hairline, width: 0.7),
        ),
        child: Column(
          children: [
            Icon(
              PhosphorIconsLight.sunHorizon,
              size: 32,
              color: colors.accent,
            ),
            const SizedBox(height: 12),
            Text(
              '窗台还是空的',
              style: PsyberTheme.editorialSerif.copyWith(
                fontSize: 17,
                fontWeight: FontWeight.w500,
                color: colors.inkDeep,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              '选个喜欢的风景分类，或者直接随机推开一扇窗看看外面现在是什么天气。',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: colors.inkQuiet),
            ),
            const SizedBox(height: 18),
            FilledButton.icon(
              onPressed: _opening ? null : () => _openWindow(),
              style: FilledButton.styleFrom(
                backgroundColor: colors.accent,
                foregroundColor: colors.onAccent,
                padding:
                    const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
              ),
              icon: _opening
                  ? SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: colors.onAccent,
                      ),
                    )
                  : const Icon(PhosphorIconsLight.compass, size: 16),
              label: Text(_opening ? '正在寻窗…' : '随机推开一扇窗'),
            ),
          ],
        ),
      );
    }

    final imageUrl = widget.controller.webcamImageUrl(
      cam.webcamId,
      refresh: _forceRefreshNextImage,
      cacheBust: _imageBust,
    );

    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: colors.hairline, width: 0.7),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          AspectRatio(
            aspectRatio: 16 / 9,
            child: Stack(
              fit: StackFit.expand,
              children: [
                ColoredBox(color: colors.celadonWash),
                if (imageUrl != null)
                  Image.network(
                    imageUrl,
                    key: ValueKey<String>('${cam.webcamId}_$_imageBust'),
                    fit: BoxFit.cover,
                    loadingBuilder: (context, child, progress) {
                      if (progress == null) return child;
                      return Center(
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: colors.accent,
                        ),
                      );
                    },
                    errorBuilder: (context, error, stackTrace) {
                      return Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              PhosphorIconsLight.imageBroken,
                              size: 28,
                              color: colors.inkQuiet,
                            ),
                            const SizedBox(height: 8),
                            Text(
                              '画面暂时加载失败',
                              style: TextStyle(
                                fontSize: 12.5,
                                color: colors.inkQuiet,
                              ),
                            ),
                            const SizedBox(height: 8),
                            TextButton.icon(
                              onPressed: _refreshCurrentImage,
                              icon: const Icon(
                                PhosphorIconsLight.arrowClockwise,
                                size: 14,
                              ),
                              label: const Text('重新加载'),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
                if (_opening)
                  ColoredBox(
                    color: Colors.black.withValues(alpha: 0.28),
                    child: const Center(
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: Colors.white,
                      ),
                    ),
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(18, 16, 18, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            cam.title,
                            style: PsyberTheme.editorialSerif.copyWith(
                              fontSize: 17,
                              fontWeight: FontWeight.w500,
                              color: colors.inkDeep,
                              height: 1.3,
                            ),
                          ),
                          if (cam.locationLabel.isNotEmpty) ...[
                            const SizedBox(height: 4),
                            Row(
                              children: [
                                Icon(
                                  PhosphorIconsLight.mapPin,
                                  size: 13.5,
                                  color: colors.inkQuiet,
                                ),
                                const SizedBox(width: 4),
                                Flexible(
                                  child: Text(
                                    cam.locationLabel,
                                    style: TextStyle(
                                      fontSize: 13,
                                      color: colors.inkQuiet,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ],
                        ],
                      ),
                    ),
                    if (cam.detailUrl.isNotEmpty)
                      Tooltip(
                        message: '复制 Windy 原页链接',
                        child: IconButton(
                          onPressed: () => _copyDetailUrl(cam.detailUrl),
                          icon: Icon(
                            PhosphorIconsLight.linkSimple,
                            size: 17,
                            color: colors.inkQuiet,
                          ),
                          visualDensity: VisualDensity.compact,
                        ),
                      ),
                  ],
                ),
                if (cam.categories.isNotEmpty ||
                    (cam.latitude != null && cam.longitude != null)) ...[
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      for (final cat in cam.categories.take(4))
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 8,
                            vertical: 3,
                          ),
                          decoration: BoxDecoration(
                            color: colors.celadonWash,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            cat,
                            style: TextStyle(
                              fontSize: 11,
                              color: colors.inkQuiet,
                            ),
                          ),
                        ),
                      if (cam.latitude != null && cam.longitude != null)
                        Text(
                          '${cam.latitude!.toStringAsFixed(2)}, ${cam.longitude!.toStringAsFixed(2)}',
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 11,
                            color: colors.inkFaint,
                          ),
                        ),
                    ],
                  ),
                ],
                const SizedBox(height: 14),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    FilledButton.icon(
                      onPressed: _opening ? null : () => _openWindow(),
                      style: FilledButton.styleFrom(
                        backgroundColor: colors.accent,
                        foregroundColor: colors.onAccent,
                        padding: const EdgeInsets.symmetric(
                          horizontal: 14,
                          vertical: 10,
                        ),
                        textStyle: const TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      icon: const Icon(PhosphorIconsLight.shuffle, size: 15),
                      label: Text(_opening ? '换窗中…' : '换一扇窗'),
                    ),
                    OutlinedButton.icon(
                      onPressed: _opening ? null : _refreshCurrentImage,
                      style: OutlinedButton.styleFrom(
                        foregroundColor: colors.inkDeep,
                        side: BorderSide(color: colors.hairline, width: 0.8),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 10,
                        ),
                        textStyle: const TextStyle(fontSize: 13),
                      ),
                      icon: const Icon(
                        PhosphorIconsLight.arrowClockwise,
                        size: 15,
                      ),
                      label: const Text('刷新画面'),
                    ),
                    OutlinedButton.icon(
                      onPressed:
                          _togglingFavorite ? null : () => _toggleFavorite(cam),
                      style: OutlinedButton.styleFrom(
                        foregroundColor:
                            isFavorite ? colors.accent : colors.inkDeep,
                        side: BorderSide(
                          color:
                              isFavorite ? colors.accentBorder : colors.hairline,
                          width: 0.8,
                        ),
                        backgroundColor:
                            isFavorite ? colors.accentSoft : Colors.transparent,
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 10,
                        ),
                        textStyle: const TextStyle(fontSize: 13),
                      ),
                      icon: Icon(
                        isFavorite
                            ? PhosphorIconsLight.bookmarkSimple
                            : PhosphorIconsLight.bookmark,
                        size: 15,
                      ),
                      label: Text(isFavorite ? '已收藏' : '收藏'),
                    ),
                    OutlinedButton.icon(
                      onPressed: _sharing ? null : () => _shareToChat(cam),
                      style: OutlinedButton.styleFrom(
                        foregroundColor: colors.inkDeep,
                        side: BorderSide(color: colors.hairline, width: 0.8),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 10,
                        ),
                        textStyle: const TextStyle(fontSize: 13),
                      ),
                      icon: _sharing
                          ? SizedBox(
                              width: 13,
                              height: 13,
                              child: CircularProgressIndicator(
                                strokeWidth: 1.8,
                                color: colors.accent,
                              ),
                            )
                          : const Icon(
                              PhosphorIconsLight.paperPlaneTilt,
                              size: 15,
                            ),
                      label: Text(
                        _sharing ? '准备中…' : '带去和 $residentName 聊',
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                Text(
                  '实景由 Windy Webcams 提供 · 画面为公开实况快照',
                  style: TextStyle(fontSize: 11, color: colors.inkFaint),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildFilterBar(PsyberColors colors) {
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: colors.hairline, width: 0.7),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '想看哪里的风景',
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w500,
              color: colors.inkQuiet,
            ),
          ),
          const SizedBox(height: 10),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final opt in _kWebcamCategories)
                Builder(
                  builder: (context) {
                    final isSelected = _selectedCategory == opt.id;
                    return ChoiceChip(
                      label: Text(opt.label),
                      selected: isSelected,
                      onSelected: (selected) {
                        setState(() {
                          _selectedCategory = selected ? opt.id : null;
                        });
                      },
                      selectedColor: colors.accent,
                      backgroundColor: colors.celadonWash,
                      side: BorderSide(
                        color: isSelected ? colors.accent : colors.hairline,
                        width: 0.8,
                      ),
                      labelStyle: TextStyle(
                        fontSize: 12,
                        color: isSelected ? colors.onAccent : colors.inkDeep,
                        fontWeight:
                            isSelected ? FontWeight.w600 : FontWeight.w400,
                      ),
                      visualDensity: VisualDensity.compact,
                      showCheckmark: false,
                    );
                  },
                ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: TextField(
                  controller: _countryController,
                  textCapitalization: TextCapitalization.characters,
                  maxLength: 2,
                  style: PsyberTheme.monoStyle.copyWith(
                    fontSize: 13,
                    color: colors.inkDeep,
                  ),
                  decoration: InputDecoration(
                    counterText: '',
                    isDense: true,
                    hintText: '可选两位国家码，如 JP / IS / CH / US',
                    hintStyle: TextStyle(fontSize: 12.5, color: colors.inkFaint),
                    filled: true,
                    fillColor: colors.mineralCanvas,
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 10,
                    ),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(10),
                      borderSide:
                          BorderSide(color: colors.hairline, width: 0.7),
                    ),
                    enabledBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(10),
                      borderSide:
                          BorderSide(color: colors.hairline, width: 0.7),
                    ),
                    focusedBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(10),
                      borderSide: BorderSide(color: colors.accent, width: 1),
                    ),
                  ),
                  onSubmitted: (_) => _openWindow(),
                ),
              ),
              const SizedBox(width: 10),
              FilledButton(
                onPressed: _opening ? null : () => _openWindow(),
                style: FilledButton.styleFrom(
                  backgroundColor: colors.accent,
                  foregroundColor: colors.onAccent,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 11,
                  ),
                  textStyle: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                child: const Text('推开'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildFavoritesSection({
    required PsyberColors colors,
    required List<WebcamFavoriteItem> favorites,
    required String? activeWebcamId,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 2, bottom: 8),
          child: Text(
            '收藏的窗（${favorites.length}）',
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w500,
              color: colors.inkQuiet,
            ),
          ),
        ),
        Material(
          color: colors.letterSurface,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(16),
            side: BorderSide(color: colors.hairline, width: 0.7),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            children: [
              for (int i = 0; i < favorites.length; i++) ...[
                if (i > 0)
                  Divider(height: 1, thickness: 0.6, color: colors.hairline),
                _buildFavoriteRow(
                  colors: colors,
                  item: favorites[i],
                  isActive: favorites[i].webcamId == activeWebcamId,
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildFavoriteRow({
    required PsyberColors colors,
    required WebcamFavoriteItem item,
    required bool isActive,
  }) {
    return InkWell(
      onTap: _opening ? null : () => _openWindow(webcamId: item.webcamId),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 11, 8, 11),
        child: Row(
          children: [
            Icon(
              isActive
                  ? PhosphorIconsLight.eye
                  : PhosphorIconsLight.bookmarkSimple,
              size: 16,
              color: isActive ? colors.accent : colors.inkQuiet,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    item.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 13.5,
                      fontWeight: isActive ? FontWeight.w600 : FontWeight.w500,
                      color: isActive ? colors.accent : colors.inkDeep,
                    ),
                  ),
                  if (item.location.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(
                      item.location,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                    ),
                  ],
                ],
              ),
            ),
            IconButton(
              tooltip: '移除收藏',
              onPressed:
                  _togglingFavorite ? null : () => _removeFavoriteItem(item),
              icon: Icon(
                PhosphorIconsLight.x,
                size: 15,
                color: colors.inkFaint,
              ),
              visualDensity: VisualDensity.compact,
            ),
          ],
        ),
      ),
    );
  }
}
