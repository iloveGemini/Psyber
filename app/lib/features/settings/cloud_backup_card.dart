import 'dart:async';
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/desktop_media.dart';
import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';

typedef PickLocalBackupFileFn = Future<({String filename, List<int> bytes})?> Function();
typedef SaveExportedBackupFileFn = Future<String> Function(String filename, List<int> bytes);

/// 云端加密备份（iCloud Drive / 同步目录）与一键导入导出卡片。
///
/// 核心数据采用 AES-256-GCM + scrypt 口令对称加密轻轮转；
/// 媒体/贴纸目录采用单份增量镜像；口令仅写入后端 `0600 credentials.json`，前端绝不回显。
class CloudBackupCard extends StatefulWidget {
  const CloudBackupCard({
    super.key,
    required this.controller,
    required this.snap,
    this.pickLocalBackupFile,
    this.saveExportedFile,
  });

  final AppController controller;
  final SettingsSnapshot? snap;
  final PickLocalBackupFileFn? pickLocalBackupFile;
  final SaveExportedBackupFileFn? saveExportedFile;

  @override
  State<CloudBackupCard> createState() => _CloudBackupCardState();
}

class _CloudBackupCardState extends State<CloudBackupCard> {
  static const int _minPassphraseLength = 8;
  static const int _maxUploadBytes = 512 * 1024 * 1024;
  static const List<int> _keepDailyPresets = <int>[7, 14, 30];
  static const List<int> _keepWeeklyPresets = <int>[0, 4, 8];

  final TextEditingController _targetDirCtrl = TextEditingController();
  final TextEditingController _passphraseCtrl = TextEditingController();

  bool _enabled = false;
  int _keepDaily = 7;
  int _keepWeekly = 4;
  bool _syncMedia = true;
  bool _syncStickers = true;
  bool _syncLibrary = false;
  bool _passphraseConfigured = false;
  String _defaultIcloudDir = '';
  String _lastSyncedTargetDir = '';

  bool _obscurePassphrase = true;
  bool _saving = false;
  bool _runningBackup = false;
  bool _exporting = false;
  bool _importing = false;
  bool _loadingStatus = false;

  CloudBackupStatusView? _status;
  String? _feedback;
  String? _error;
  String? _lastExportedPath;

  bool get _anyActionBusy => _runningBackup || _exporting || _importing;

  @override
  void initState() {
    super.initState();
    _syncFromSnap(widget.snap, syncTargetDir: true);
    unawaited(_refreshStatus());
  }

  @override
  void didUpdateWidget(covariant CloudBackupCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_saving && oldWidget.snap?.backup != widget.snap?.backup) {
      final targetDirChangedExternally =
          oldWidget.snap?.backup.cloud.targetDir != widget.snap?.backup.cloud.targetDir;
      final passphraseChangedExternally =
          oldWidget.snap?.backup.passphraseConfigured !=
          widget.snap?.backup.passphraseConfigured;
      _syncFromSnap(widget.snap, syncTargetDir: targetDirChangedExternally);
      if (targetDirChangedExternally || passphraseChangedExternally) {
        unawaited(_refreshStatus());
      }
    }
  }

  @override
  void dispose() {
    _targetDirCtrl.dispose();
    _passphraseCtrl.dispose();
    super.dispose();
  }

  void _syncFromSnap(SettingsSnapshot? snap, {bool syncTargetDir = false}) {
    final backup = snap?.backup ?? const BackupSettings();
    final cloud = backup.cloud;
    _enabled = cloud.enabled;
    _keepDaily = cloud.keepDaily;
    _keepWeekly = cloud.keepWeekly;
    _syncMedia = cloud.syncMedia;
    _syncStickers = cloud.syncStickers;
    _syncLibrary = cloud.syncLibrary;
    _passphraseConfigured = backup.passphraseConfigured;
    _defaultIcloudDir = backup.defaultIcloudDir;
    // 仅在目标目录自身保存/外部变化时覆盖输入框，避免保存开关或口令冲掉用户未保存的路径草稿
    if (syncTargetDir || _targetDirCtrl.text == _lastSyncedTargetDir) {
      if (_targetDirCtrl.text != cloud.targetDir) {
        _targetDirCtrl.text = cloud.targetDir;
      }
      _lastSyncedTargetDir = cloud.targetDir;
    }
  }

  Future<void> _refreshStatus() async {
    if (_loadingStatus) return;
    setState(() => _loadingStatus = true);
    try {
      final st = await widget.controller.loadBackupStatus();
      if (!mounted) return;
      setState(() {
        _status = st;
        if (st != null) {
          _passphraseConfigured = st.passphraseConfigured;
          if (_defaultIcloudDir.isEmpty && st.defaultIcloudDir.isNotEmpty) {
            _defaultIcloudDir = st.defaultIcloudDir;
          }
        }
      });
    } catch (_) {
      // 状态查询失败不阻断设置页展示
    } finally {
      if (mounted) {
        setState(() => _loadingStatus = false);
      }
    }
  }

  Future<void> _saveCloudPatch(
    Map<String, dynamic> cloudPatch, {
    String? successMsg,
    bool syncTargetDir = false,
  }) async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
      _feedback = null;
    });
    try {
      final updated = await widget.controller.patchSettings(<String, dynamic>{
        'backup': <String, dynamic>{
          'cloud': cloudPatch,
        },
      });
      if (!mounted) return;
      if (updated == null) {
        setState(() => _error = '当前未连接后端，无法保存设置');
        return;
      }
      _syncFromSnap(updated, syncTargetDir: syncTargetDir);
      setState(() {
        _feedback = successMsg ?? '云端备份设置已保存';
      });
      unawaited(_refreshStatus());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '保存失败：$e');
    } finally {
      if (mounted) {
        setState(() => _saving = false);
      }
    }
  }

  Future<void> _savePassphrase() async {
    // 仅用 trim() 拦截纯空白输入，保留口令真实首尾空格
    final raw = _passphraseCtrl.text;
    if (raw.trim().isEmpty || raw.length < _minPassphraseLength) {
      setState(() {
        _feedback = null;
        _error = '加密口令至少需要 $_minPassphraseLength 个字符（且不能全为空格）';
      });
      return;
    }
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
      _feedback = null;
    });
    try {
      final updated = await widget.controller.patchSettings(<String, dynamic>{
        'backupSecrets': <String, dynamic>{'passphrase': raw},
      });
      if (!mounted) return;
      if (updated == null) {
        setState(() => _error = '当前未连接后端，无法保存口令');
        return;
      }
      _passphraseCtrl.clear();
      _syncFromSnap(updated);
      setState(() {
        _feedback = '加密口令已保存到后端 credentials.json（0600），前端不保留明文';
      });
      unawaited(_refreshStatus());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '保存口令失败：$e');
    } finally {
      if (mounted) {
        setState(() => _saving = false);
      }
    }
  }

  Future<void> _clearPassphrase() async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
      _feedback = null;
    });
    try {
      final updated = await widget.controller.patchSettings(<String, dynamic>{
        'backupSecrets': <String, dynamic>{'passphrase': null},
      });
      if (!mounted) return;
      if (updated == null) {
        setState(() => _error = '当前未连接后端，无法清除口令');
        return;
      }
      _passphraseCtrl.clear();
      _syncFromSnap(updated);
      setState(() {
        _feedback = '已清除已保存的加密口令';
      });
      unawaited(_refreshStatus());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '清除口令失败：$e');
    } finally {
      if (mounted) {
        setState(() => _saving = false);
      }
    }
  }

  Future<void> _runBackupNow() async {
    if (_anyActionBusy) return;
    if (!_passphraseConfigured) {
      setState(() {
        _feedback = null;
        _error = '请先配置并保存加密口令后再执行备份';
      });
      return;
    }
    setState(() {
      _runningBackup = true;
      _error = null;
      _feedback = null;
    });
    try {
      final res = await widget.controller.runCloudBackup();
      if (!mounted) return;
      if (res == null) {
        setState(() => _error = '当前未连接后端，无法执行备份');
        return;
      }
      final sizeText = _formatBytes(res.snapshotBytes);
      final assetText = res.copiedFiles > 0 ? '，增量同步媒体 ${res.copiedFiles} 个' : '';
      setState(() {
        _feedback = '云端备份完成：${res.snapshotFilename}（$sizeText$assetText）';
      });
      unawaited(_refreshStatus());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '云端备份失败：$e');
    } finally {
      if (mounted) {
        setState(() => _runningBackup = false);
      }
    }
  }

  File _resolveUniqueOutputFile(Directory dir, String safeName) {
    var candidate = File('${dir.path}/$safeName');
    if (!candidate.existsSync()) return candidate;
    final suffix = safeName.endsWith('.tar.gz.enc') ? '.tar.gz.enc' : '';
    final stem = suffix.isNotEmpty
        ? safeName.substring(0, safeName.length - suffix.length)
        : safeName;
    for (var i = 2; i < 1000; i++) {
      candidate = File('${dir.path}/$stem-$i$suffix');
      if (!candidate.existsSync()) return candidate;
    }
    return File('${dir.path}/$stem-${DateTime.now().millisecondsSinceEpoch}$suffix');
  }

  Future<String> _defaultSaveExportedFile(String filename, List<int> bytes) async {
    if (kIsWeb) {
      throw UnsupportedError('Web 端暂不支持直接落盘导出，请在桌面客户端操作或使用 CLI');
    }
    if (Platform.isIOS || Platform.isAndroid) {
      throw UnsupportedError('移动端暂不支持直接写入系统下载目录，请在桌面客户端导出或使用 CLI');
    }
    final safeName = filename.replaceAll(RegExp(r'[/\\\r\n\0]'), '_');
    final home = Platform.isWindows
        ? (Platform.environment['USERPROFILE'] ?? Platform.environment['HOME'] ?? '')
        : (Platform.environment['HOME'] ?? '');
    Directory dir;
    if (home.isNotEmpty) {
      final downloads = Directory('$home${Platform.pathSeparator}Downloads');
      dir = downloads.existsSync() ? downloads : Directory.systemTemp;
    } else {
      dir = Directory.systemTemp;
    }
    final outFile = _resolveUniqueOutputFile(dir, safeName);
    await outFile.writeAsBytes(bytes, flush: true);
    return outFile.path;
  }

  Future<void> _exportNow() async {
    if (_anyActionBusy) return;
    if (!_passphraseConfigured) {
      setState(() {
        _feedback = null;
        _error = '请先配置并保存加密口令后再导出加密包';
      });
      return;
    }
    setState(() {
      _exporting = true;
      _error = null;
      _feedback = null;
      _lastExportedPath = null;
    });
    try {
      final exported = await widget.controller.exportBackup();
      if (!mounted) return;
      if (exported == null) {
        setState(() => _error = '当前未连接后端，无法导出备份');
        return;
      }
      final saver = widget.saveExportedFile ?? _defaultSaveExportedFile;
      final savedPath = await saver(exported.filename, exported.bytes);
      if (!mounted) return;
      setState(() {
        _lastExportedPath = savedPath;
        _feedback = '已导出加密备份包（${_formatBytes(exported.bytes.length)}）：$savedPath';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '导出失败：$e');
    } finally {
      if (mounted) {
        setState(() => _exporting = false);
      }
    }
  }

  Future<({String filename, List<int> bytes})?> _defaultPickLocalBackupFile() async {
    if (kIsWeb || !Platform.isMacOS) return null;
    final res = await Process.run(
      'osascript',
      <String>[
        '-e',
        'POSIX path of (choose file with prompt "选择 Psyber 加密备份包 (.tar.gz.enc)")',
      ],
    );
    if (res.exitCode != 0) {
      final stderrText = (res.stderr as String? ?? '').trim();
      final isUserCancel =
          stderrText.contains('User canceled') || stderrText.contains('(-128)');
      if (!isUserCancel && stderrText.isNotEmpty) {
        throw StateError('无法打开文件选择器：$stderrText');
      }
      return null;
    }
    final chosenPath = (res.stdout as String? ?? '').trim();
    if (chosenPath.isEmpty) return null;
    final file = File(chosenPath);
    final stat = await file.stat();
    if (stat.type != FileSystemEntityType.file) {
      throw StateError('请选择有效的普通备份文件（不支持目录或特殊文件）');
    }
    if (stat.size > _maxUploadBytes) {
      throw StateError('备份包超过 512 MB 上传上限，请改用离线 CLI 恢复');
    }
    final bytes = await file.readAsBytes();
    final filename = chosenPath.split(Platform.pathSeparator).last;
    return (filename: filename, bytes: bytes);
  }

  Future<({bool confirmed, String? passphrase, String? manualPath})?> _showImportConfirmDialog({
    required String sourceLabel,
    bool allowManualPath = false,
  }) {
    return showDialog<({bool confirmed, String? passphrase, String? manualPath})>(
      context: context,
      builder: (ctx) => _ImportConfirmDialog(
        sourceLabel: sourceLabel,
        allowManualPath: allowManualPath,
        passphraseConfigured: _passphraseConfigured,
      ),
    );
  }

  Future<void> _importFromLocalFile() async {
    if (_anyActionBusy) return;
    ({String filename, List<int> bytes})? picked;
    try {
      final picker = widget.pickLocalBackupFile ?? _defaultPickLocalBackupFile;
      picked = await picker();
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '读取本地备份包失败：$e');
      return;
    }
    if (!mounted) return;
    if (picked == null) {
      // 非 macOS 或无自定义选择器时，允许直接指定云盘快照路径兜底
      if (widget.pickLocalBackupFile == null && (kIsWeb || !Platform.isMacOS)) {
        final choice = await _showImportConfirmDialog(
          sourceLabel: '手动指定云端快照目录内的文件',
          allowManualPath: true,
        );
        if (!mounted || choice == null || !choice.confirmed) return;
        final manualPath = choice.manualPath ?? '';
        if (manualPath.isEmpty) {
          setState(() => _error = '请输入有效的备份文件路径');
          return;
        }
        await _executeImportPath(manualPath, passphrase: choice.passphrase);
      }
      return;
    }

    final choice = await _showImportConfirmDialog(sourceLabel: picked.filename);
    if (!mounted || choice == null || !choice.confirmed) return;
    setState(() {
      _importing = true;
      _error = null;
      _feedback = null;
    });
    try {
      final res = await widget.controller.importBackupBytes(
        bytes: picked.bytes,
        filename: picked.filename,
        passphrase: choice.passphrase,
      );
      if (!mounted) return;
      if (res == null) {
        setState(() => _error = '当前未连接后端，无法导入恢复');
        return;
      }
      setState(() {
        _feedback = res.staged
            ? '已校验并暂存恢复（${picked!.filename}，快照日 ${res.restoredDay}，${res.restoredItems.length} 项），重启后端后自动生效'
            : '已从 ${picked!.filename} 恢复（快照日 ${res.restoredDay}，恢复 ${res.restoredItems.length} 项），建议重启后端生效';
      });
      unawaited(_refreshStatus());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '导入恢复失败：$e');
    } finally {
      if (mounted) {
        setState(() => _importing = false);
      }
    }
  }

  Future<void> _importFromSnapshot(CloudBackupSnapshotItem item) async {
    if (_anyActionBusy) return;
    final choice = await _showImportConfirmDialog(
      sourceLabel: '${item.filename}（${item.localDay}）',
    );
    if (!mounted || choice == null || !choice.confirmed) return;
    await _executeImportPath(item.fullPath, passphrase: choice.passphrase);
  }

  Future<void> _executeImportPath(String snapshotPath, {String? passphrase}) async {
    setState(() {
      _importing = true;
      _error = null;
      _feedback = null;
    });
    try {
      final res = await widget.controller.importBackupPath(
        snapshotPath: snapshotPath,
        passphrase: passphrase,
      );
      if (!mounted) return;
      if (res == null) {
        setState(() => _error = '当前未连接后端，无法导入恢复');
        return;
      }
      final assetHint = res.restoredAssetFiles > 0 ? '、补回媒体 ${res.restoredAssetFiles} 个' : '';
      setState(() {
        _feedback = res.staged
            ? '已校验并暂存快照（${res.restoredDay}，核心 ${res.restoredItems.length} 项），重启后端后自动生效'
            : '已恢复快照（${res.restoredDay}，核心 ${res.restoredItems.length} 项$assetHint），建议重启后端生效';
      });
      unawaited(_refreshStatus());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '导入恢复失败：$e');
    } finally {
      if (mounted) {
        setState(() => _importing = false);
      }
    }
  }

  String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(2)} MB';
  }

  Widget _buildOptionChip({
    required BuildContext context,
    required Key key,
    required String label,
    required bool selected,
    required VoidCallback? onTap,
  }) {
    final colors = context.colors;
    return InkWell(
      key: key,
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? colors.accent : colors.mineralCanvas,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(
            color: selected ? colors.accent : colors.hairline,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? colors.onAccent : colors.inkDeep,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final st = _status;
    final snapshots = st?.snapshots ?? const <CloudBackupSnapshotItem>[];
    final latest = snapshots.isNotEmpty ? snapshots.first : null;
    final pending = st?.pendingRestore;

    return Container(
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          // 1. 总开关
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '每日睡后自动云端加密备份',
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        '核心数据（数据库/记忆/书桌/私密/配置）AES-256-GCM 加密轻轮转，媒体与贴纸单份增量镜像至指定云盘或同步目录',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.4),
                      ),
                      if (_enabled && !_passphraseConfigured) ...[
                        const SizedBox(height: 6),
                        Text(
                          '提示：已开启自动备份，但尚未配置加密口令，睡后将跳过执行',
                          key: const Key('cloud_backup_missing_passphrase_hint'),
                          style: TextStyle(fontSize: 11.5, color: colors.thresholdAmber),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                CupertinoSwitch(
                  key: const Key('cloud_backup_enabled_switch'),
                  value: _enabled,
                  activeTrackColor: colors.accent,
                  onChanged: _saving
                      ? null
                      : (next) {
                          unawaited(_saveCloudPatch(
                            <String, dynamic>{'enabled': next},
                            successMsg: next ? '已开启每日睡后自动云端备份' : '已关闭自动云端备份（仍可手动导出）',
                          ));
                        },
                ),
              ],
            ),
          ),

          Divider(height: 1, color: colors.hairline),

          // 2. 口令配置
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(
                      '加密口令',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    Container(
                      key: const Key('cloud_backup_passphrase_badge'),
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                      decoration: BoxDecoration(
                        color: _passphraseConfigured
                            ? colors.statusSuccessSoft
                            : colors.thresholdAmberSoft,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        _passphraseConfigured ? '已配置（0600 credentials.json）' : '未配置',
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w500,
                          color: _passphraseConfigured
                              ? colors.statusSuccess
                              : colors.thresholdAmber,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                LayoutBuilder(
                  builder: (context, constraints) {
                    final inputField = TextField(
                      key: const Key('cloud_backup_passphrase_input'),
                      controller: _passphraseCtrl,
                      obscureText: _obscurePassphrase,
                      style: TextStyle(fontSize: 13, color: colors.inkDeep),
                      decoration: InputDecoration(
                        hintText: _passphraseConfigured
                            ? '输入新口令以更新（至少 $_minPassphraseLength 位）'
                            : '设置备份加密口令（至少 $_minPassphraseLength 位，忘记将无法解密）',
                        hintStyle: TextStyle(fontSize: 12, color: colors.inkFaint),
                        isDense: true,
                        contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: colors.hairline),
                        ),
                        suffixIcon: IconButton(
                          tooltip: _obscurePassphrase ? '显示口令' : '隐藏口令',
                          icon: Icon(
                            _obscurePassphrase
                                ? PhosphorIconsRegular.eye
                                : PhosphorIconsRegular.eyeSlash,
                            size: 16,
                            color: colors.inkQuiet,
                          ),
                          onPressed: () =>
                              setState(() => _obscurePassphrase = !_obscurePassphrase),
                        ),
                      ),
                    );
                    final actions = <Widget>[
                      FilledButton(
                        key: const Key('cloud_backup_passphrase_save_btn'),
                        onPressed: _saving ? null : () => unawaited(_savePassphrase()),
                        child: const Text('保存口令'),
                      ),
                      if (_passphraseConfigured)
                        OutlinedButton(
                          key: const Key('cloud_backup_passphrase_clear_btn'),
                          onPressed: _saving ? null : () => unawaited(_clearPassphrase()),
                          child: const Text('清除'),
                        ),
                    ];
                    if (constraints.maxWidth < 420) {
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          inputField,
                          const SizedBox(height: 8),
                          Wrap(spacing: 8, runSpacing: 6, children: actions),
                        ],
                      );
                    }
                    return Row(
                      children: [
                        Expanded(child: inputField),
                        const SizedBox(width: 8),
                        actions.first,
                        if (actions.length > 1) ...[
                          const SizedBox(width: 6),
                          actions[1],
                        ],
                      ],
                    );
                  },
                ),
              ],
            ),
          ),

          Divider(height: 1, color: colors.hairline),

          // 3. 目标目录与轮转策略
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '云盘同步目录',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                ),
                const SizedBox(height: 6),
                LayoutBuilder(
                  builder: (context, constraints) {
                    final dirField = TextField(
                      key: const Key('cloud_backup_target_dir_input'),
                      controller: _targetDirCtrl,
                      style: TextStyle(fontSize: 12, color: colors.inkDeep),
                      decoration: InputDecoration(
                        hintText: _defaultIcloudDir.isNotEmpty
                            ? '留空默认：$_defaultIcloudDir'
                            : '留空使用 macOS 默认 iCloud Drive/PsyberBackups',
                        hintStyle: TextStyle(fontSize: 11, color: colors.inkFaint),
                        isDense: true,
                        contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: colors.hairline),
                        ),
                      ),
                    );
                    final saveBtn = OutlinedButton(
                      key: const Key('cloud_backup_save_dir_btn'),
                      onPressed: _saving
                          ? null
                          : () => unawaited(_saveCloudPatch(
                                <String, dynamic>{'targetDir': _targetDirCtrl.text.trim()},
                                successMsg: '目标目录已更新',
                                syncTargetDir: true,
                              )),
                      child: const Text('保存目录'),
                    );
                    if (constraints.maxWidth < 420) {
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          dirField,
                          const SizedBox(height: 8),
                          Align(alignment: Alignment.centerLeft, child: saveBtn),
                        ],
                      );
                    }
                    return Row(
                      children: [
                        Expanded(child: dirField),
                        const SizedBox(width: 8),
                        saveBtn,
                      ],
                    );
                  },
                ),
                if (st != null && st.resolvedRootDir.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    '实际写入：${st.resolvedRootDir}',
                    style: TextStyle(fontSize: 11, color: colors.inkFaint),
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (!st.targetDirWritable) ...[
                    const SizedBox(height: 2),
                    Text(
                      '警告：当前目标目录不可写，请检查目录权限或更换路径',
                      key: const Key('cloud_backup_not_writable_warning'),
                      style: TextStyle(fontSize: 11, color: colors.dangerInk),
                    ),
                  ],
                ],
                if (_defaultIcloudDir.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      TextButton.icon(
                        key: const Key('cloud_backup_fill_icloud_btn'),
                        style: TextButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        onPressed: _saving
                            ? null
                            : () => unawaited(_saveCloudPatch(
                                  <String, dynamic>{'targetDir': _defaultIcloudDir},
                                  successMsg: '已填入 iCloud Drive 默认备份路径',
                                  syncTargetDir: true,
                                )),
                        icon: Icon(PhosphorIconsRegular.cloud, size: 14, color: colors.accent),
                        label: Text(
                          '填入 iCloud 默认路径',
                          style: TextStyle(fontSize: 12, color: colors.accent),
                        ),
                      ),
                    ],
                  ),
                ],
                const SizedBox(height: 12),
                Text(
                  '轮转保留（日快照 / 额外周归档）',
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkQuiet),
                ),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final d in _keepDailyPresets)
                      _buildOptionChip(
                        context: context,
                        key: Key('cloud_backup_daily_$d'),
                        label: '日 $d 天',
                        selected: _keepDaily == d,
                        onTap: _saving
                            ? null
                            : () => unawaited(_saveCloudPatch(<String, dynamic>{'keepDaily': d})),
                      ),
                    const SizedBox(width: 6),
                    for (final w in _keepWeeklyPresets)
                      _buildOptionChip(
                        context: context,
                        key: Key('cloud_backup_weekly_$w'),
                        label: w == 0 ? '周不保留' : '额外 $w 周',
                        selected: _keepWeekly == w,
                        onTap: _saving
                            ? null
                            : () => unawaited(_saveCloudPatch(<String, dynamic>{'keepWeekly': w})),
                      ),
                  ],
                ),
                const SizedBox(height: 12),
                Text(
                  '媒体单份增量镜像（不重复打包）',
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkQuiet),
                ),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    _buildOptionChip(
                      context: context,
                      key: const Key('cloud_backup_sync_media'),
                      label: _syncMedia ? '✓ media/' : 'media/',
                      selected: _syncMedia,
                      onTap: _saving
                          ? null
                          : () => unawaited(
                              _saveCloudPatch(<String, dynamic>{'syncMedia': !_syncMedia})),
                    ),
                    _buildOptionChip(
                      context: context,
                      key: const Key('cloud_backup_sync_stickers'),
                      label: _syncStickers ? '✓ stickers/' : 'stickers/',
                      selected: _syncStickers,
                      onTap: _saving
                          ? null
                          : () => unawaited(
                              _saveCloudPatch(<String, dynamic>{'syncStickers': !_syncStickers})),
                    ),
                    _buildOptionChip(
                      context: context,
                      key: const Key('cloud_backup_sync_library'),
                      label: _syncLibrary ? '✓ library/' : 'library/',
                      selected: _syncLibrary,
                      onTap: _saving
                          ? null
                          : () => unawaited(
                              _saveCloudPatch(<String, dynamic>{'syncLibrary': !_syncLibrary})),
                    ),
                  ],
                ),
              ],
            ),
          ),

          Divider(height: 1, color: colors.hairline),

          // 4. 状态与一键操作
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (pending != null) ...[
                  Container(
                    key: const Key('cloud_backup_pending_restore_banner'),
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    margin: const EdgeInsets.only(bottom: 10),
                    decoration: BoxDecoration(
                      color: colors.thresholdAmberSoft,
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      '待生效恢复：已暂存快照 ${pending.restoredDay}（${pending.restoredItems.length} 项），请重启后端进程完成原子切换',
                      style: TextStyle(fontSize: 12, color: colors.thresholdAmber),
                    ),
                  ),
                ],
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        st == null
                            ? '云端状态：加载中…'
                            : '本地 SQLite 备份 ${st.localSqliteBackupCount} 份 · 云端加密快照 ${snapshots.length} 份'
                                '${latest != null ? '（最新 ${latest.localDay}，${_formatBytes(latest.sizeBytes)}）' : ''}',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ),
                    IconButton(
                      key: const Key('cloud_backup_refresh_btn'),
                      tooltip: '刷新备份状态',
                      icon: Icon(
                        PhosphorIconsRegular.arrowsClockwise,
                        size: 16,
                        color: colors.inkQuiet,
                      ),
                      onPressed: _loadingStatus ? null : () => unawaited(_refreshStatus()),
                    ),
                  ],
                ),
                if (st?.lastRun != null) ...[
                  const SizedBox(height: 2),
                  Text(
                    st!.lastRun!.ok
                        ? '最近运行：成功（${st.lastRun!.snapshotFilename ?? '-'}）'
                        : '最近运行失败：${st.lastRun!.error ?? '未知错误'}',
                    style: TextStyle(
                      fontSize: 11,
                      color: st.lastRun!.ok ? colors.statusSuccess : colors.dangerInk,
                    ),
                  ),
                ],
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    FilledButton.icon(
                      key: const Key('cloud_backup_run_now_btn'),
                      onPressed: _anyActionBusy ? null : () => unawaited(_runBackupNow()),
                      icon: const Icon(PhosphorIconsRegular.cloudArrowUp, size: 16),
                      label: Text(_runningBackup ? '备份中…' : '立即云端备份'),
                    ),
                    OutlinedButton.icon(
                      key: const Key('cloud_backup_export_btn'),
                      onPressed: _anyActionBusy ? null : () => unawaited(_exportNow()),
                      icon: const Icon(PhosphorIconsRegular.export, size: 16),
                      label: Text(_exporting ? '导出中…' : '一键导出加密包'),
                    ),
                    OutlinedButton.icon(
                      key: const Key('cloud_backup_import_btn'),
                      onPressed: _anyActionBusy ? null : () => unawaited(_importFromLocalFile()),
                      icon: const Icon(PhosphorIconsRegular.downloadSimple, size: 16),
                      label: Text(_importing ? '恢复中…' : '一键导入恢复'),
                    ),
                  ],
                ),
                if (_feedback != null) ...[
                  const SizedBox(height: 10),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.center,
                    children: [
                      Expanded(
                        child: Text(
                          _feedback!,
                          key: const Key('cloud_backup_feedback_text'),
                          style: TextStyle(fontSize: 12, color: colors.statusSuccess),
                        ),
                      ),
                      if (_lastExportedPath != null && DesktopMediaBridge.supportsRevealInFinder)
                        TextButton(
                          onPressed: () =>
                              unawaited(DesktopMediaBridge.revealInFinder(_lastExportedPath!)),
                          child: const Text('在访达中显示'),
                        ),
                    ],
                  ),
                ],
                if (_error != null) ...[
                  const SizedBox(height: 10),
                  Text(
                    _error!,
                    key: const Key('cloud_backup_error_text'),
                    style: TextStyle(fontSize: 12, color: colors.dangerInk),
                  ),
                ],
                if (snapshots.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  Text(
                    '云端最近快照（点击可暂存恢复）',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                      color: colors.inkQuiet,
                    ),
                  ),
                  const SizedBox(height: 6),
                  for (final item in snapshots.take(5))
                    Padding(
                      padding: const EdgeInsets.only(bottom: 4),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              '${item.localDay} · ${item.filename}（${_formatBytes(item.sizeBytes)}）',
                              style: TextStyle(fontSize: 12, color: colors.inkDeep),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          TextButton(
                            key: Key('cloud_backup_restore_${item.localDay}'),
                            onPressed: _anyActionBusy
                                ? null
                                : () => unawaited(_importFromSnapshot(item)),
                            child: const Text('从此快照恢复'),
                          ),
                        ],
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
}

/// 独立管理 TextEditingController 生命周期的导入确认弹窗，防止退场动画期间提前 dispose。
class _ImportConfirmDialog extends StatefulWidget {
  const _ImportConfirmDialog({
    required this.sourceLabel,
    required this.allowManualPath,
    required this.passphraseConfigured,
  });

  final String sourceLabel;
  final bool allowManualPath;
  final bool passphraseConfigured;

  @override
  State<_ImportConfirmDialog> createState() => _ImportConfirmDialogState();
}

class _ImportConfirmDialogState extends State<_ImportConfirmDialog> {
  final TextEditingController _passCtrl = TextEditingController();
  final TextEditingController _pathCtrl = TextEditingController();
  String? _localError;

  @override
  void dispose() {
    _passCtrl.dispose();
    _pathCtrl.dispose();
    super.dispose();
  }

  void _handleConfirm() {
    if (widget.allowManualPath && _pathCtrl.text.trim().isEmpty) {
      setState(() => _localError = '请输入有效的云端快照文件路径');
      return;
    }
    if (!widget.passphraseConfigured && _passCtrl.text.trim().isEmpty) {
      setState(() => _localError = '当前尚未保存加密口令，请输入解密口令');
      return;
    }
    Navigator.of(context).pop((
      confirmed: true,
      passphrase: _passCtrl.text.trim().isEmpty ? null : _passCtrl.text,
      manualPath: _pathCtrl.text.trim().isEmpty ? null : _pathCtrl.text.trim(),
    ));
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        '确认导入恢复备份',
        style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: colors.inkDeep),
      ),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '来源：${widget.sourceLabel}',
                style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: colors.inkDeep),
              ),
              const SizedBox(height: 8),
              Text(
                '• 在线导入会先校验并暂存到 .pending_restore/，不会立刻改写运行中的数据库\n'
                '• 重启后端时自动备份旧库（含 WAL）与原目录到 backups/pre-restore-* 后原子切换\n'
                '• 保留当前 credentials.json、已配对设备与 MCP 令牌，不会覆盖 API Key',
                style: TextStyle(fontSize: 12, height: 1.5, color: colors.inkQuiet),
              ),
              if (widget.allowManualPath) ...[
                const SizedBox(height: 12),
                TextField(
                  key: const Key('cloud_backup_import_path_input'),
                  controller: _pathCtrl,
                  onChanged: (_) {
                    if (_localError != null) setState(() => _localError = null);
                  },
                  decoration: const InputDecoration(
                    labelText: '云端快照文件路径（须位于 snapshots/ 内）',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
              ],
              const SizedBox(height: 12),
              TextField(
                key: const Key('cloud_backup_import_passphrase_input'),
                controller: _passCtrl,
                obscureText: true,
                onChanged: (_) {
                  if (_localError != null) setState(() => _localError = null);
                },
                decoration: InputDecoration(
                  labelText: widget.passphraseConfigured
                      ? '解密口令（留空则使用已保存口令）'
                      : '解密口令（必填）',
                  isDense: true,
                  border: const OutlineInputBorder(),
                ),
              ),
              if (_localError != null) ...[
                const SizedBox(height: 8),
                Text(
                  _localError!,
                  key: const Key('cloud_backup_import_dialog_error'),
                  style: TextStyle(fontSize: 12, color: colors.dangerInk),
                ),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(null),
          child: const Text('取消'),
        ),
        FilledButton(
          key: const Key('cloud_backup_import_confirm_btn'),
          onPressed: _handleConfirm,
          child: const Text('确认暂存恢复'),
        ),
      ],
    );
  }
}
