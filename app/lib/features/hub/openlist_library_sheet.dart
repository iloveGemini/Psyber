import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';
import 'hub_models.dart';

/// 绑定模式下从 OpenList 片库选中的路径结果。
@immutable
class OpenListSelectedTarget {
  const OpenListSelectedTarget({
    required this.path,
    required this.isDir,
    required this.name,
  });

  final String path;
  final bool isDir;
  final String name;
}

/// 打开 OpenList 影院片库浏览/配置弹窗：
/// - `bindMode == false`：日常浏览、单条/整目录温和 TMDB 刮削入架、直接唤起 IINA 播放（可选联动一起看/独看）；
/// - `bindMode == true`：为已有影院片单条目选择对应的 OpenList 电影文件或剧集目录。
Future<OpenListSelectedTarget?> showOpenListLibraryDialog(
  BuildContext context,
  AppController controller, {
  bool bindMode = false,
  String? bindTargetTitle,
}) {
  return showDialog<OpenListSelectedTarget?>(
    context: context,
    builder: (_) => _OpenListLibraryDialog(
      controller: controller,
      bindMode: bindMode,
      bindTargetTitle: bindTargetTitle,
    ),
  );
}

/// 打开 OpenList 剧集目录选集弹窗，点选任意一集立即用 IINA 播放（默认联动一起看/独看）。
Future<void> showOpenListEpisodePickerDialog(
  BuildContext context,
  AppController controller,
  HubItemRecord item, {
  String? initialLaunchMode,
}) {
  return showDialog<void>(
    context: context,
    builder: (_) => _OpenListEpisodePickerDialog(
      controller: controller,
      item: item,
      initialLaunchMode: initialLaunchMode,
    ),
  );
}

class _OpenListLibraryDialog extends StatefulWidget {
  const _OpenListLibraryDialog({
    required this.controller,
    required this.bindMode,
    this.bindTargetTitle,
  });

  final AppController controller;
  final bool bindMode;
  final String? bindTargetTitle;

  @override
  State<_OpenListLibraryDialog> createState() => _OpenListLibraryDialogState();
}

class _OpenListLibraryDialogState extends State<_OpenListLibraryDialog> {
  HubOpenListConfig? _config;
  bool _loadingConfig = true;
  bool _showSettings = false;

  // 配置表单状态
  final _baseUrlCtrl = TextEditingController(text: 'http://127.0.0.1:5244');
  final _rootPathCtrl = TextEditingController(text: '/');
  final _usernameCtrl = TextEditingController();
  final _passwordCtrl = TextEditingController();
  final _tokenCtrl = TextEditingController();
  bool _enabled = true;
  String _authMode = 'guest';
  bool _savingConfig = false;
  bool _testing = false;
  String? _testMessage;
  bool _testOk = false;

  // 片库浏览状态
  bool _loadingDir = false;
  String _currentPath = '/';
  String _rootPath = '/';
  List<HubOpenListEntry> _entries = const <HubOpenListEntry>[];
  String? _browseError;
  String? _busyPath;
  bool _batchImporting = false;
  String? _bannerNotice;
  bool _bannerIsWarning = false;
  String? _conflictPathsDir;
  final Set<String> _sessionConflictPaths = <String>{};
  String _launchMode = 'play_only'; // 'play_only' | 'together' | 'solo'

  @override
  void initState() {
    super.initState();
    unawaited(_init());
  }

  @override
  void dispose() {
    _baseUrlCtrl.dispose();
    _rootPathCtrl.dispose();
    _usernameCtrl.dispose();
    _passwordCtrl.dispose();
    _tokenCtrl.dispose();
    super.dispose();
  }

  Future<void> _init() async {
    setState(() {
      _loadingConfig = true;
      _browseError = null;
    });
    try {
      final cfg = await widget.controller.getHubOpenListConfig();
      if (!mounted) return;
      final resolved = cfg ?? const HubOpenListConfig();
      _applyConfigToForm(resolved);
      setState(() {
        _config = resolved;
        _loadingConfig = false;
        _showSettings = !resolved.enabled;
        _rootPath = resolved.rootPath;
        _currentPath = resolved.rootPath;
      });
      if (resolved.enabled) {
        await _loadDir(resolved.rootPath);
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadingConfig = false;
        _showSettings = true;
        _browseError = _formatError(e);
      });
    }
  }

  void _applyConfigToForm(HubOpenListConfig cfg) {
    _enabled = cfg.enabled;
    _baseUrlCtrl.text = cfg.baseUrl;
    _rootPathCtrl.text = cfg.rootPath;
    _authMode = cfg.authMode;
    _usernameCtrl.text = cfg.username;
    _passwordCtrl.clear();
    _tokenCtrl.clear();
  }

  String _formatError(Object err) {
    if (err is ApiException) return err.message;
    return err.toString();
  }

  Map<String, Object?> _buildConfigPayload({bool forTest = false}) {
    final tokenText = _tokenCtrl.text.trim();
    final passwordText = _passwordCtrl.text;
    return <String, Object?>{
      if (!forTest) 'enabled': _enabled,
      'baseUrl': _baseUrlCtrl.text.trim(),
      'rootPath': _rootPathCtrl.text.trim().isEmpty ? '/' : _rootPathCtrl.text.trim(),
      'authMode': _authMode,
      'username': _usernameCtrl.text.trim(),
      if (tokenText.isNotEmpty) 'token': tokenText,
      if (passwordText.isNotEmpty) 'password': passwordText,
    };
  }

  Future<void> _testConnection() async {
    if (_testing) return;
    setState(() {
      _testing = true;
      _testMessage = null;
      _testOk = false;
    });
    try {
      final res = await widget.controller.testHubOpenListConnection(
        draft: _buildConfigPayload(forTest: true),
      );
      if (!mounted) return;
      setState(() {
        _testOk = res?.ok == true;
        _testMessage = res != null
            ? '连接成功 · ${res.rootPath} 下共 ${res.itemCount} 项'
            : '未能连接 OpenList';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _testOk = false;
        _testMessage = _formatError(e);
      });
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  Future<void> _saveConfig() async {
    if (_savingConfig) return;
    setState(() {
      _savingConfig = true;
      _testMessage = null;
    });
    try {
      final updated = await widget.controller.updateHubOpenListConfig(
        _buildConfigPayload(forTest: false),
      );
      if (!mounted) return;
      if (updated != null) {
        _applyConfigToForm(updated);
        setState(() {
          _config = updated;
          _rootPath = updated.rootPath;
          _currentPath = updated.rootPath;
          _showSettings = !updated.enabled;
        });
        if (updated.enabled) {
          await _loadDir(updated.rootPath, refresh: true);
        }
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _testOk = false;
        _testMessage = _formatError(e);
      });
    } finally {
      if (mounted) setState(() => _savingConfig = false);
    }
  }

  Future<void> _loadDir(
    String path, {
    bool refresh = false,
    bool clearBanner = true,
  }) async {
    setState(() {
      _loadingDir = true;
      _browseError = null;
      if (clearBanner) {
        _bannerNotice = null;
        _bannerIsWarning = false;
      }
    });
    try {
      final res = await widget.controller.browseHubOpenList(
        path: path,
        refresh: refresh,
      );
      if (!mounted) return;
      if (res != null) {
        setState(() {
          if (refresh || _conflictPathsDir != res.path) {
            _conflictPathsDir = res.path;
            _sessionConflictPaths.clear();
          }
          _currentPath = res.path;
          _rootPath = res.rootPath;
          _entries = res.entries;
        });
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _browseError = _formatError(e));
    } finally {
      if (mounted) setState(() => _loadingDir = false);
    }
  }

  Future<void> _playEntry(HubOpenListEntry entry) async {
    if (_busyPath != null) return;
    setState(() {
      _busyPath = entry.path;
      _bannerNotice = null;
      _bannerIsWarning = false;
    });
    try {
      final mode = _launchMode == 'play_only' ? null : _launchMode;
      final res = await widget.controller.launchOpenListPath(
        path: entry.path,
        isDir: entry.isDir,
        title: entry.parsed.title.isNotEmpty ? entry.parsed.title : entry.name,
        startCinemaMode: mode,
      );
      if (!mounted) return;
      if (res.ok) {
        setState(() {
          _bannerIsWarning = false;
          _bannerNotice = '已唤起 ${res.launchedTarget ?? "IINA"}';
        });
      } else {
        setState(() {
          _bannerIsWarning = true;
          _bannerNotice = res.message ?? '未能唤起 IINA';
        });
      }
    } finally {
      if (mounted) setState(() => _busyPath = null);
    }
  }

  Future<void> _importEntry(
    HubOpenListEntry entry, {
    bool replaceWatchSource = false,
  }) async {
    if (_busyPath != null || _batchImporting) return;
    setState(() {
      _busyPath = entry.path;
      _bannerNotice = null;
      _bannerIsWarning = false;
    });
    HubOpenListSkippedEntry? pendingConflict;
    try {
      final res = await widget.controller.importFromHubOpenList(<String, Object?>{
        'mode': 'single',
        'path': entry.path,
        'isDir': entry.isDir,
        'status': 'want',
        if (replaceWatchSource) 'replaceWatchSource': true,
      });
      if (!mounted) return;
      final rlHint = (res != null && res.rateLimited && (res.rateLimitMessage?.trim().isNotEmpty ?? false))
          ? '（${res.rateLimitMessage!.trim()}，稍后可在详情页重试刮削）'
          : '';
      if (res != null && res.imported.isNotEmpty) {
        _sessionConflictPaths.remove(entry.path);
        final item = res.imported.first.item;
        setState(() {
          _bannerIsWarning = rlHint.isNotEmpty;
          _bannerNotice = '《${item.title}》已收入影院片单$rlHint';
        });
      } else if (res != null && res.merged.isNotEmpty) {
        _sessionConflictPaths.remove(entry.path);
        final m = res.merged.first;
        setState(() {
          _bannerIsWarning = rlHint.isNotEmpty;
          _bannerNotice = m.replacedWatchSource
              ? '《${m.item.item.title}》已替换为新片源$rlHint'
              : '《${m.item.item.title}》已合并到现有片单并挂上片源$rlHint';
        });
      } else if (res != null && res.skipped.isNotEmpty) {
        final skipped = res.skipped.first;
        if (skipped.isWatchSourceConflict && !replaceWatchSource) {
          pendingConflict = skipped;
          setState(() => _bannerNotice = '片库中已存在《${skipped.title}》且已有其他片源');
        } else {
          _sessionConflictPaths.remove(entry.path);
          setState(() {
            _bannerIsWarning = rlHint.isNotEmpty;
            _bannerNotice = '该片源已在影院片单中$rlHint';
          });
        }
      } else if (res != null && res.skippedCount > 0) {
        _sessionConflictPaths.remove(entry.path);
        setState(() {
          _bannerIsWarning = rlHint.isNotEmpty;
          _bannerNotice = '该片源已在影院片单中$rlHint';
        });
      } else if (res != null && res.errors.isNotEmpty) {
        setState(() {
          _bannerIsWarning = true;
          _bannerNotice = res.errors.first;
        });
      }
      await _loadDir(_currentPath, clearBanner: false);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _bannerIsWarning = true;
        _bannerNotice = _formatError(e);
      });
    } finally {
      if (mounted) setState(() => _busyPath = null);
    }
    if (pendingConflict != null && mounted) {
      final existingWsLabel = pendingConflict.existingWatchSource?.displayLabel ?? '';
      final wsDesc = existingWsLabel.isNotEmpty ? '（当前片源：$existingWsLabel）' : '';
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (ctx) {
          final colors = ctx.colors;
          return AlertDialog(
            backgroundColor: colors.letterSurface,
            title: Text(
              '发现已有同名作品',
              style: TextStyle(fontSize: 16, color: colors.inkDeep),
            ),
            content: Text(
              '片库里已有《${pendingConflict!.title}》$wsDesc，不会重复建档。要将它的片源替换为当前 OpenList 文件吗？',
              style: TextStyle(fontSize: 13.5, height: 1.5, color: colors.inkQuiet),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(false),
                child: const Text('保留原片源'),
              ),
              FilledButton(
                style: FilledButton.styleFrom(
                  backgroundColor: colors.accent,
                  foregroundColor: colors.onAccent,
                ),
                onPressed: () => Navigator.of(ctx).pop(true),
                child: const Text('替换片源'),
              ),
            ],
          );
        },
      );
      if (confirmed == true && mounted) {
        await _importEntry(entry, replaceWatchSource: true);
      }
    }
  }

  Future<void> _importCurrentDirectory() async {
    if (_batchImporting || _loadingDir) return;
    setState(() {
      _batchImporting = true;
      _bannerIsWarning = false;
      _bannerNotice = '正在温和刮削本目录片源（单批最多 30 部），请稍候…';
    });
    try {
      final skipPaths = (_conflictPathsDir == _currentPath && _sessionConflictPaths.isNotEmpty)
          ? _sessionConflictPaths.toList(growable: false)
          : const <String>[];
      final res = await widget.controller.importFromHubOpenList(<String, Object?>{
        'mode': 'directory',
        'dirPath': _currentPath,
        'status': 'want',
        if (skipPaths.isNotEmpty) 'skipPaths': skipPaths,
      });
      if (!mounted) return;
      if (res != null) {
        final conflictEntries =
            res.skipped.where((s) => s.isWatchSourceConflict).toList(growable: false);
        if (conflictEntries.isNotEmpty) {
          _conflictPathsDir = _currentPath;
          for (final s in conflictEntries) {
            if (s.path.trim().isNotEmpty) {
              _sessionConflictPaths.add(s.path.trim());
            }
          }
        }
        final conflicts = conflictEntries.length;
        final alreadySkipped = res.alreadyImportedCount + (res.skippedCount - conflicts);
        final parts = <String>[
          '新收入 ${res.imported.length} 部',
          if (res.merged.isNotEmpty) '合并 ${res.merged.length} 部',
          if (conflicts > 0) '片源冲突跳过 $conflicts 部',
          if (alreadySkipped > 0) '已过滤已有 $alreadySkipped 部',
          if (res.errors.isNotEmpty)
            (!res.rateLimited && res.remainingCount == 0
                ? '失败 ${res.errors.length} 部（未入库，再点「导入本目录」可重试）'
                : '失败 ${res.errors.length} 部'),
          if (res.remainingCount > 0)
            '剩余 ${res.remainingCount} 部未导入（再点「导入本目录」继续）',
        ];
        if (res.rateLimited && (res.rateLimitMessage?.trim().isNotEmpty ?? false)) {
          parts.add(res.rateLimitMessage!.trim());
        } else if (res.errors.isNotEmpty) {
          parts.add('首条错误：${res.errors.first}');
        }
        setState(() {
          _bannerIsWarning = res.rateLimited || res.errors.isNotEmpty;
          _bannerNotice = parts.join(' · ');
        });
      }
      await _loadDir(_currentPath, clearBanner: false);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _bannerIsWarning = true;
        _bannerNotice = _formatError(e);
      });
    } finally {
      if (mounted) setState(() => _batchImporting = false);
    }
  }

  List<({String label, String path})> _breadcrumbs() {
    final normRoot = _rootPath.trim().isEmpty ? '/' : _rootPath.trim();
    final normCur = _currentPath.trim().isEmpty ? normRoot : _currentPath.trim();
    final rootLabel = normRoot == '/' ? '片库' : normRoot.split('/').where((s) => s.isNotEmpty).last;
    final crumbs = <({String label, String path})>[(label: rootLabel, path: normRoot)];
    if (normCur == normRoot) return crumbs;
    final rel = normRoot == '/'
        ? normCur.replaceFirst(RegExp(r'^/+'), '')
        : normCur.startsWith('$normRoot/')
            ? normCur.substring(normRoot.length + 1)
            : '';
    if (rel.isEmpty) return crumbs;
    var acc = normRoot == '/' ? '' : normRoot;
    for (final seg in rel.split('/').where((s) => s.isNotEmpty)) {
      acc = '$acc/$seg';
      crumbs.add((label: seg, path: acc));
    }
    return crumbs;
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final titleText = _showSettings
        ? 'OpenList 片库设置'
        : widget.bindMode
            ? (widget.bindTargetTitle?.trim().isNotEmpty == true
                ? '为《${widget.bindTargetTitle}》绑定片源'
                : '选择 OpenList 片源')
            : 'OpenList 片库';

    return Dialog(
      key: const Key('openlist_library_dialog'),
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 640, maxHeight: 620),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 14, 10, 10),
              child: Row(
                children: [
                  Icon(PhosphorIconsLight.hardDrives, size: 18, color: colors.inkDeep),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      titleText,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                  ),
                  if (!_loadingConfig && (_config?.enabled == true))
                    IconButton(
                      key: const Key('openlist_toggle_settings_button'),
                      tooltip: _showSettings ? '返回片库' : '连接设置',
                      onPressed: () => setState(() {
                        _showSettings = !_showSettings;
                        _testMessage = null;
                      }),
                      icon: Icon(
                        _showSettings ? PhosphorIconsLight.folderOpen : PhosphorIconsLight.gearSix,
                        size: 18,
                        color: colors.inkQuiet,
                      ),
                    ),
                  IconButton(
                    tooltip: '关闭',
                    onPressed: () => Navigator.of(context).pop(),
                    icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Flexible(
              child: _loadingConfig
                  ? const Center(
                      child: Padding(
                        padding: EdgeInsets.all(40),
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                    )
                  : _showSettings
                      ? _buildSettingsBody()
                      : _buildBrowseBody(),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildSettingsBody() {
    final colors = context.colors;
    final cfg = _config;
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(18, 14, 18, 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_browseError != null) ...[
            Container(
              width: double.infinity,
              margin: const EdgeInsets.only(bottom: 10),
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: colors.celadonWash,
                borderRadius: BorderRadius.circular(8),
              ),
              child: Text(
                _browseError!,
                key: const Key('openlist_settings_error_banner'),
                style: TextStyle(fontSize: 12, color: colors.thresholdAmber),
              ),
            ),
          ],
          SwitchListTile(
            key: const Key('openlist_enabled_switch'),
            contentPadding: EdgeInsets.zero,
            dense: true,
            title: Text('启用 OpenList 只读片库', style: TextStyle(fontSize: 13.5, color: colors.inkDeep)),
            value: _enabled,
            onChanged: (v) => setState(() => _enabled = v),
          ),
          const SizedBox(height: 8),
          TextField(
            key: const Key('openlist_base_url_field'),
            controller: _baseUrlCtrl,
            decoration: const InputDecoration(
              labelText: 'OpenList 服务地址',
              hintText: 'http://127.0.0.1:5244',
              isDense: true,
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('openlist_root_path_field'),
            controller: _rootPathCtrl,
            decoration: const InputDecoration(
              labelText: '影视根目录',
              hintText: '/ 或 /夸克TV/电影',
              isDense: true,
            ),
          ),
          const SizedBox(height: 14),
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              for (final opt in const [
                (value: 'guest', label: '游客免密'),
                (value: 'password', label: '账号密码'),
                (value: 'token', label: 'API Token'),
              ])
                ChoiceChip(
                  key: Key('openlist_auth_${opt.value}'),
                  label: Text(opt.label, style: const TextStyle(fontSize: 12)),
                  selected: _authMode == opt.value,
                  onSelected: (_) => setState(() => _authMode = opt.value),
                ),
            ],
          ),
          if (_authMode == 'password') ...[
            const SizedBox(height: 12),
            TextField(
              key: const Key('openlist_username_field'),
              controller: _usernameCtrl,
              decoration: const InputDecoration(
                labelText: 'OpenList 用户名',
                isDense: true,
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              key: const Key('openlist_password_field'),
              controller: _passwordCtrl,
              obscureText: true,
              decoration: InputDecoration(
                labelText: cfg?.passwordConfigured == true ? '密码（已保存，留空不改）' : '密码',
                isDense: true,
              ),
            ),
          ] else if (_authMode == 'token') ...[
            const SizedBox(height: 12),
            TextField(
              key: const Key('openlist_token_field'),
              controller: _tokenCtrl,
              obscureText: true,
              decoration: InputDecoration(
                labelText: cfg?.tokenConfigured == true ? 'API Token（已保存，留空不改）' : 'API Token',
                isDense: true,
              ),
            ),
          ],
          if (_testMessage != null) ...[
            const SizedBox(height: 12),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: _testOk ? colors.statusSuccessSoft : colors.celadonWash,
                borderRadius: BorderRadius.circular(8),
              ),
              child: Text(
                _testMessage!,
                style: TextStyle(
                  fontSize: 12,
                  color: _testOk ? colors.statusSuccess : colors.thresholdAmber,
                ),
              ),
            ),
          ],
          const SizedBox(height: 16),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              OutlinedButton.icon(
                key: const Key('openlist_test_button'),
                onPressed: (_testing || _savingConfig) ? null : () => unawaited(_testConnection()),
                icon: const Icon(PhosphorIconsLight.plugsConnected, size: 14),
                label: Text(_testing ? '测试中…' : '测试连接', style: const TextStyle(fontSize: 12.5)),
              ),
              const SizedBox(width: 8),
              FilledButton(
                key: const Key('openlist_save_button'),
                onPressed: (_savingConfig || _testing) ? null : () => unawaited(_saveConfig()),
                child: Text(_savingConfig ? '保存中…' : '保存', style: const TextStyle(fontSize: 12.5)),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildBrowseBody() {
    final colors = context.colors;
    final crumbs = _breadcrumbs();
    final hasUnlinked = _entries.any((e) => !e.isLinked);

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 10, 12, 8),
          child: Row(
            children: [
              Expanded(
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      for (int i = 0; i < crumbs.length; i++) ...[
                        if (i > 0)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 2),
                            child: Icon(PhosphorIconsLight.caretRight, size: 12, color: colors.inkFaint),
                          ),
                        InkWell(
                          borderRadius: BorderRadius.circular(6),
                          onTap: _loadingDir
                              ? null
                              : () => unawaited(_loadDir(crumbs[i].path)),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
                            child: Text(
                              crumbs[i].label,
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: i == crumbs.length - 1 ? FontWeight.w600 : FontWeight.w400,
                                color: i == crumbs.length - 1 ? colors.inkDeep : colors.inkQuiet,
                              ),
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              IconButton(
                tooltip: '刷新目录',
                onPressed: _loadingDir ? null : () => unawaited(_loadDir(_currentPath, refresh: true)),
                icon: Icon(PhosphorIconsLight.arrowsClockwise, size: 16, color: colors.inkQuiet),
                visualDensity: VisualDensity.compact,
              ),
              if (!widget.bindMode && _entries.isNotEmpty) ...[
                const SizedBox(width: 4),
                FilledButton.tonalIcon(
                  key: const Key('openlist_batch_import_button'),
                  onPressed: (_batchImporting || _loadingDir || !hasUnlinked)
                      ? null
                      : () => unawaited(_importCurrentDirectory()),
                  icon: const Icon(PhosphorIconsLight.sparkle, size: 14),
                  label: Text(
                    _batchImporting ? '刮削中…' : '导入本目录',
                    style: const TextStyle(fontSize: 12),
                  ),
                  style: FilledButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                ),
              ],
            ],
          ),
        ),
        if (!widget.bindMode)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: Row(
              children: [
                Text('点播联动', style: TextStyle(fontSize: 11.5, color: colors.inkQuiet)),
                const SizedBox(width: 8),
                for (final opt in const [
                  (id: 'play_only', label: '仅 IINA 播放'),
                  (id: 'together', label: '播并一起看'),
                  (id: 'solo', label: '播并独看'),
                ]) ...[
                  Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: ChoiceChip(
                      label: Text(opt.label, style: const TextStyle(fontSize: 11.5)),
                      visualDensity: VisualDensity.compact,
                      selected: _launchMode == opt.id,
                      onSelected: (_) => setState(() => _launchMode = opt.id),
                    ),
                  ),
                ],
              ],
            ),
          ),
        if (_bannerNotice != null)
          Container(
            width: double.infinity,
            margin: const EdgeInsets.fromLTRB(14, 0, 14, 8),
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            decoration: BoxDecoration(
              color: _bannerIsWarning ? colors.thresholdAmberSoft : colors.celadonWash,
              borderRadius: BorderRadius.circular(8),
            ),
            child: Text(
              _bannerNotice!,
              key: const Key('openlist_banner_notice'),
              style: TextStyle(
                fontSize: 12,
                color: _bannerIsWarning ? colors.thresholdAmber : colors.inkDeep,
              ),
            ),
          ),
        Divider(height: 1, color: colors.hairline),
        Flexible(
          child: _loadingDir
              ? const Center(
                  child: Padding(
                    padding: EdgeInsets.all(36),
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                )
              : _browseError != null
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              _browseError!,
                              textAlign: TextAlign.center,
                              style: TextStyle(fontSize: 12.5, color: colors.thresholdAmber),
                            ),
                            const SizedBox(height: 10),
                            OutlinedButton(
                              onPressed: () => unawaited(_loadDir(_currentPath, refresh: true)),
                              child: const Text('重试', style: TextStyle(fontSize: 12)),
                            ),
                          ],
                        ),
                      ),
                    )
                  : _entries.isEmpty
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(32),
                            child: Text(
                              '当前目录下没有可播放的视频文件或子文件夹',
                              style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                            ),
                          ),
                        )
                      : ListView.separated(
                          shrinkWrap: true,
                          padding: const EdgeInsets.symmetric(vertical: 6),
                          itemCount: _entries.length,
                          separatorBuilder: (_, __) =>
                              Divider(height: 1, indent: 46, color: colors.hairline),
                          itemBuilder: (_, idx) => _buildEntryTile(_entries[idx]),
                        ),
        ),
      ],
    );
  }

  Widget _buildEntryTile(HubOpenListEntry entry) {
    final colors = context.colors;
    final isBusy = _busyPath == entry.path;
    final sizeLabel = entry.isDir ? '' : hubFormatBytes(entry.size);
    final metaParts = <String>[
      if (entry.parsed.year != null) '${entry.parsed.year}',
      if (sizeLabel.isNotEmpty) sizeLabel,
      if (entry.hasSubtitle) '含外挂字幕',
      if (entry.isLinked) '已在片单',
    ];

    return ListTile(
      dense: true,
      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 2),
      leading: Icon(
        entry.isDir ? PhosphorIconsLight.folder : PhosphorIconsLight.filmStrip,
        size: 19,
        color: entry.isDir ? colors.accent : colors.inkDeep,
      ),
      title: Text(
        entry.isDir
            ? entry.name
            : (entry.parsed.title.isNotEmpty ? entry.parsed.title : entry.name),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w500, color: colors.inkDeep),
      ),
      subtitle: Text(
        entry.isDir
            ? (metaParts.isEmpty ? '文件夹' : metaParts.join(' · '))
            : (metaParts.isEmpty ? entry.name : '${metaParts.join(' · ')} · ${entry.name}'),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: 11.5,
          color: entry.isLinked ? colors.statusSuccess : colors.inkQuiet,
          fontFeatures: PsyberTheme.tabularFigures,
        ),
      ),
      onTap: entry.isDir
          ? () => unawaited(_loadDir(entry.path))
          : widget.bindMode
              ? () => Navigator.of(context).pop(
                    OpenListSelectedTarget(path: entry.path, isDir: false, name: entry.name),
                  )
              : () => unawaited(_playEntry(entry)),
      trailing: isBusy
          ? const SizedBox(
              width: 18,
              height: 18,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : widget.bindMode
              ? FilledButton.tonal(
                  onPressed: () => Navigator.of(context).pop(
                    OpenListSelectedTarget(
                      path: entry.path,
                      isDir: entry.isDir,
                      name: entry.name,
                    ),
                  ),
                  style: FilledButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  child: Text(
                    entry.isDir ? '绑定此剧集' : '绑定',
                    style: const TextStyle(fontSize: 12),
                  ),
                )
              : Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (!entry.isDir)
                      IconButton(
                        tooltip: '在 IINA 播放',
                        visualDensity: VisualDensity.compact,
                        onPressed: () => unawaited(_playEntry(entry)),
                        icon: Icon(PhosphorIconsLight.playCircle, size: 19, color: colors.accent),
                      ),
                    if (!entry.isLinked)
                      IconButton(
                        tooltip: entry.isDir ? '按剧集收入影院并刮削' : '收入影院并刮削',
                        visualDensity: VisualDensity.compact,
                        onPressed: () => unawaited(_importEntry(entry)),
                        icon: Icon(PhosphorIconsLight.plusCircle, size: 19, color: colors.inkQuiet),
                      )
                    else
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 6),
                        child: Icon(PhosphorIconsLight.checkCircle, size: 17, color: colors.statusSuccess),
                      ),
                  ],
                ),
    );
  }
}

class _OpenListEpisodePickerDialog extends StatefulWidget {
  const _OpenListEpisodePickerDialog({
    required this.controller,
    required this.item,
    this.initialLaunchMode,
  });

  final AppController controller;
  final HubItemRecord item;
  final String? initialLaunchMode;

  @override
  State<_OpenListEpisodePickerDialog> createState() => _OpenListEpisodePickerDialogState();
}

class _OpenListEpisodePickerDialogState extends State<_OpenListEpisodePickerDialog> {
  bool _loading = true;
  String? _error;
  List<HubOpenListEpisode> _episodes = const <HubOpenListEpisode>[];
  String? _currentFilePath;
  String? _launchingPath;
  late String _launchMode;

  @override
  void initState() {
    super.initState();
    final active = widget.controller.activeActivityNotifier.value;
    _launchMode = widget.initialLaunchMode ??
        (active != null && active.isSoloCinema ? 'solo' : 'together');
    unawaited(_loadEpisodes());
  }

  Future<void> _loadEpisodes() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      // 仅预加载选集目录，不改写上次实播集数记录
      final playback = await widget.controller.resolveHubOpenListPlayback(
        itemId: widget.item.id,
        recordLastFile: false,
      );
      if (!mounted) return;
      setState(() {
        _episodes = playback?.episodes ?? const <HubOpenListEpisode>[];
        _currentFilePath = playback?.filePath;
        _loading = false;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '读取剧集目录失败：$e';
        _loading = false;
      });
    }
  }

  Future<void> _playEpisode(HubOpenListEpisode ep) async {
    if (_launchingPath != null) return;
    setState(() => _launchingPath = ep.path);
    try {
      final res = await widget.controller.launchHubWatchSource(
        widget.item,
        episodePath: ep.path,
        startCinemaMode: _launchMode == 'play_only' ? null : _launchMode,
      );
      if (!mounted) return;
      if (res.ok) {
        Navigator.of(context).pop();
      } else {
        setState(() => _error = res.message ?? '未能唤起 IINA');
      }
    } finally {
      if (mounted) setState(() => _launchingPath = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Dialog(
      key: const Key('openlist_episode_picker_dialog'),
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 500, maxHeight: 540),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 14, 10, 10),
              child: Row(
                children: [
                  Icon(PhosphorIconsLight.playlist, size: 18, color: colors.inkDeep),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '《${widget.item.title}》选集',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: '关闭',
                    onPressed: () => Navigator.of(context).pop(),
                    icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
              child: Row(
                children: [
                  for (final opt in const [
                    (id: 'play_only', label: '仅 IINA 播放'),
                    (id: 'together', label: '播并一起看'),
                    (id: 'solo', label: '播并独看'),
                  ])
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ChoiceChip(
                        label: Text(opt.label, style: const TextStyle(fontSize: 11.5)),
                        visualDensity: VisualDensity.compact,
                        selected: _launchMode == opt.id,
                        onSelected: (_) => setState(() => _launchMode = opt.id),
                      ),
                    ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Flexible(
              child: _loading
                  ? const Center(
                      child: Padding(
                        padding: EdgeInsets.all(36),
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                    )
                  : _error != null
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(24),
                            child: Text(
                              _error!,
                              style: TextStyle(fontSize: 12.5, color: colors.thresholdAmber),
                            ),
                          ),
                        )
                      : _episodes.isEmpty
                          ? Center(
                              child: Padding(
                                padding: const EdgeInsets.all(28),
                                child: Text(
                                  '该剧集目录下暂无可播放的视频',
                                  style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                                ),
                              ),
                            )
                          : ListView.separated(
                              shrinkWrap: true,
                              padding: const EdgeInsets.symmetric(vertical: 6),
                              itemCount: _episodes.length,
                              separatorBuilder: (_, __) =>
                                  Divider(height: 1, indent: 16, color: colors.hairline),
                              itemBuilder: (_, idx) {
                                final ep = _episodes[idx];
                                final isCurrent = ep.path == _currentFilePath;
                                final isBusy = _launchingPath == ep.path;
                                final sizeStr = hubFormatBytes(ep.size);
                                return ListTile(
                                  dense: true,
                                  selected: isCurrent,
                                  selectedTileColor: colors.celadonWash,
                                  title: Text(
                                    ep.label,
                                    style: TextStyle(
                                      fontSize: 13.5,
                                      fontWeight: isCurrent ? FontWeight.w600 : FontWeight.w400,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                  subtitle: Text(
                                    [
                                      if (sizeStr.isNotEmpty) sizeStr,
                                      if (ep.hasSubtitle) '外挂字幕',
                                      ep.name,
                                    ].join(' · '),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.inkQuiet,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                    ),
                                  ),
                                  trailing: isBusy
                                      ? const SizedBox(
                                          width: 18,
                                          height: 18,
                                          child: CircularProgressIndicator(strokeWidth: 2),
                                        )
                                      : Icon(
                                          PhosphorIconsLight.playCircle,
                                          size: 19,
                                          color: isCurrent ? colors.accent : colors.inkQuiet,
                                        ),
                                  onTap: () => unawaited(_playEpisode(ep)),
                                );
                              },
                            ),
            ),
          ],
        ),
      ),
    );
  }
}
