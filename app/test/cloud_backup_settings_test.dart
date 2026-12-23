import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/settings/cloud_backup_card.dart';
import 'package:psyber_app/shared/theme.dart';

class _StubCloudBackupApi extends Fake implements PsyberApiClient {
  SettingsSnapshot currentSettings = const SettingsSnapshot(
    backup: BackupSettings(
      cloud: CloudBackupSettings(
        enabled: false,
        targetDir: '',
        keepDaily: 7,
        keepWeekly: 4,
        syncMedia: true,
        syncStickers: true,
        syncLibrary: false,
      ),
      passphraseConfigured: false,
      defaultIcloudDir: '/Users/tester/Library/Mobile Documents/com~apple~CloudDocs/PsyberBackups',
    ),
  );

  CloudBackupStatusView currentStatus = const CloudBackupStatusView(
    enabled: false,
    passphraseConfigured: false,
    configuredTargetDir: '',
    defaultIcloudDir: '/Users/tester/Library/Mobile Documents/com~apple~CloudDocs/PsyberBackups',
    resolvedRootDir: '/Users/tester/Library/Mobile Documents/com~apple~CloudDocs/PsyberBackups/default',
    targetDirExists: true,
    targetDirWritable: true,
    localSqliteBackupCount: 3,
    snapshots: <CloudBackupSnapshotItem>[
      CloudBackupSnapshotItem(
        filename: 'psyber-core-20260417.tar.gz.enc',
        localDay: '2026-04-17',
        sizeBytes: 8192,
        mtimeMs: 1776400000000,
        fullPath: '/tmp/cloud/default/snapshots/psyber-core-20260417.tar.gz.enc',
      ),
    ],
  );

  final List<Map<String, dynamic>> patches = <Map<String, dynamic>>[];
  int runCount = 0;
  int exportCount = 0;
  int importBytesCount = 0;
  int importPathCount = 0;
  String? lastImportedPath;
  String? lastImportedFilename;
  String? lastImportPassphrase;

  @override
  Future<SettingsSnapshot> getSettings(ConnectionProfile profile) async => currentSettings;

  @override
  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    patches.add(Map<String, dynamic>.from(patch));
    var nextCloud = currentSettings.backup.cloud;
    var nextPassConfigured = currentSettings.backup.passphraseConfigured;

    final backupMap = patch['backup'];
    if (backupMap is Map<String, dynamic> && backupMap['cloud'] is Map<String, dynamic>) {
      final c = backupMap['cloud'] as Map<String, dynamic>;
      nextCloud = CloudBackupSettings(
        enabled: c.containsKey('enabled') ? c['enabled'] == true : nextCloud.enabled,
        targetDir: c.containsKey('targetDir') ? (c['targetDir'] as String? ?? '') : nextCloud.targetDir,
        keepDaily: (c['keepDaily'] as num?)?.toInt() ?? nextCloud.keepDaily,
        keepWeekly: (c['keepWeekly'] as num?)?.toInt() ?? nextCloud.keepWeekly,
        syncMedia: c.containsKey('syncMedia') ? c['syncMedia'] == true : nextCloud.syncMedia,
        syncStickers: c.containsKey('syncStickers') ? c['syncStickers'] == true : nextCloud.syncStickers,
        syncLibrary: c.containsKey('syncLibrary') ? c['syncLibrary'] == true : nextCloud.syncLibrary,
      );
    }

    final secretMap = patch['backupSecrets'];
    if (secretMap is Map<String, dynamic> && secretMap.containsKey('passphrase')) {
      final p = secretMap['passphrase'];
      nextPassConfigured = p is String && p.trim().isNotEmpty;
    }

    currentSettings = SettingsSnapshot(
      backup: BackupSettings(
        cloud: nextCloud,
        passphraseConfigured: nextPassConfigured,
        defaultIcloudDir: currentSettings.backup.defaultIcloudDir,
      ),
    );
    currentStatus = CloudBackupStatusView(
      enabled: nextCloud.enabled,
      passphraseConfigured: nextPassConfigured,
      configuredTargetDir: nextCloud.targetDir,
      defaultIcloudDir: currentStatus.defaultIcloudDir,
      resolvedRootDir: currentStatus.resolvedRootDir,
      targetDirExists: currentStatus.targetDirExists,
      targetDirWritable: currentStatus.targetDirWritable,
      localSqliteBackupCount: currentStatus.localSqliteBackupCount,
      snapshots: currentStatus.snapshots,
    );
    return currentSettings;
  }

  @override
  Future<CloudBackupStatusView> getBackupStatus(ConnectionProfile profile) async => currentStatus;

  @override
  Future<CloudBackupRunResult> runCloudBackup(
    ConnectionProfile profile, {
    String? passphrase,
    bool dryRun = false,
  }) async {
    runCount += 1;
    return const CloudBackupRunResult(
      ok: true,
      dryRun: false,
      targetRootDir: '/tmp/cloud/default',
      snapshotFilename: 'psyber-core-20260418.tar.gz.enc',
      snapshotPath: '/tmp/cloud/default/snapshots/psyber-core-20260418.tar.gz.enc',
      snapshotBytes: 12345,
      localDay: '2026-04-18',
      createdAt: 1776486400000,
      copiedFiles: 3,
      skippedFiles: 10,
      copiedBytes: 50000,
    );
  }

  @override
  Future<BackupExportResult> exportBackup(
    ConnectionProfile profile, {
    String? passphrase,
  }) async {
    exportCount += 1;
    return const BackupExportResult(
      filename: 'psyber-core-20260418.tar.gz.enc',
      bytes: <int>[80, 83, 89, 66, 69, 78, 67, 49, 1, 2, 3],
    );
  }

  @override
  Future<BackupImportResult> importBackupBytes(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    String? passphrase,
  }) async {
    importBytesCount += 1;
    lastImportedFilename = filename;
    lastImportPassphrase = passphrase;
    return const BackupImportResult(
      ok: true,
      restoredDay: '2026-04-18',
      instanceId: 'default',
      restoredItems: <String>['psyber.sqlite', 'memory', 'config.json'],
      restoredAssetFiles: 0,
      restartRecommended: true,
      staged: true,
      restartRequired: true,
    );
  }

  @override
  Future<BackupImportResult> importBackupPath(
    ConnectionProfile profile, {
    required String snapshotPath,
    String? passphrase,
    bool restoreAssets = true,
  }) async {
    importPathCount += 1;
    lastImportedPath = snapshotPath;
    lastImportPassphrase = passphrase;
    return const BackupImportResult(
      ok: true,
      restoredDay: '2026-04-17',
      instanceId: 'default',
      restoredItems: <String>['psyber.sqlite', 'memory'],
      restoredAssetFiles: 0,
      restartRecommended: true,
      staged: true,
      restartRequired: true,
    );
  }
}

void main() {
  AppController createController(_StubCloudBackupApi api) {
    final controller = AppController(
      api: api,
      storage: MemorySessionStorage(),
    );
    controller.profileNotifier.value = ConnectionProfile(
      baseUrl: Uri(scheme: 'http', host: 'localhost', port: 4321).toString(),
      token: 'test-token',
      deviceId: 'dev-1',
      instanceId: 'default',
      deviceName: 'Test Mac',
    );
    controller.settingsNotifier.value = api.currentSettings;
    return controller;
  }

  Widget wrapCard(
    AppController controller, {
    PickLocalBackupFileFn? pickLocalBackupFile,
    SaveExportedBackupFileFn? saveExportedFile,
  }) {
    return MaterialApp(
      theme: PsyberTheme.light(),
      home: Scaffold(
        body: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: ValueListenableBuilder<SettingsSnapshot?>(
            valueListenable: controller.settingsNotifier,
            builder: (context, snap, _) => CloudBackupCard(
              controller: controller,
              snap: snap,
              pickLocalBackupFile: pickLocalBackupFile,
              saveExportedFile: saveExportedFile,
            ),
          ),
        ),
      ),
    );
  }

  testWidgets('云端备份卡片支持口令配置、开关切换、立即备份与一键导入导出', (tester) async {
    final api = _StubCloudBackupApi();
    final controller = createController(api);
    addTearDown(controller.dispose);

    String? savedExportFilename;
    List<int>? savedExportBytes;

    await tester.pumpWidget(
      wrapCard(
        controller,
        saveExportedFile: (filename, bytes) async {
          savedExportFilename = filename;
          savedExportBytes = bytes;
          return '/tmp/downloads/$filename';
        },
        pickLocalBackupFile: () async => (
          filename: 'picked-backup.tar.gz.enc',
          bytes: <int>[80, 83, 89, 66, 69, 78, 67, 49],
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 初始状态：未配置口令，展示云端快照列表
    expect(find.text('未配置'), findsOneWidget);
    expect(find.textContaining('psyber-core-20260417.tar.gz.enc'), findsOneWidget);

    // 2. 短口令校验拦截（至少 8 位）
    await tester.enterText(find.byKey(const Key('cloud_backup_passphrase_input')), '1234567');
    await tester.tap(find.byKey(const Key('cloud_backup_passphrase_save_btn')));
    await tester.pumpAndSettle();
    expect(find.textContaining('至少需要 8 个字符'), findsOneWidget);
    expect(api.patches, isEmpty);

    // 3. 编辑了未保存目标目录草稿后保存口令，草稿不被冲掉
    await tester.enterText(find.byKey(const Key('cloud_backup_target_dir_input')), '/tmp/unsaved-draft');
    await tester.enterText(find.byKey(const Key('cloud_backup_passphrase_input')), 'my-secret-pass');
    await tester.tap(find.byKey(const Key('cloud_backup_passphrase_save_btn')));
    await tester.pumpAndSettle();
    expect(find.text('已配置（0600 credentials.json）'), findsOneWidget);
    expect(api.patches.last['backupSecrets'], <String, dynamic>{'passphrase': 'my-secret-pass'});
    final dirField = tester.widget<TextField>(find.byKey(const Key('cloud_backup_target_dir_input')));
    expect(dirField.controller?.text, '/tmp/unsaved-draft');

    // 4. 开启每日睡后自动云端备份开关
    await tester.tap(find.byKey(const Key('cloud_backup_enabled_switch')));
    await tester.pumpAndSettle();
    expect(
      (api.patches.last['backup'] as Map<String, dynamic>)['cloud'],
      <String, dynamic>{'enabled': true},
    );

    // 5. 立即云端备份
    await tester.tap(find.byKey(const Key('cloud_backup_run_now_btn')));
    await tester.pumpAndSettle();
    expect(api.runCount, 1);
    expect(find.textContaining('云端备份完成：psyber-core-20260418.tar.gz.enc'), findsOneWidget);

    // 6. 一键导出加密包
    await tester.tap(find.byKey(const Key('cloud_backup_export_btn')));
    await tester.pumpAndSettle();
    expect(api.exportCount, 1);
    expect(savedExportFilename, 'psyber-core-20260418.tar.gz.enc');
    expect(savedExportBytes, isNotEmpty);
    expect(find.textContaining('/tmp/downloads/psyber-core-20260418.tar.gz.enc'), findsOneWidget);

    // 7. 一键导入恢复（本地选包 + 确认弹窗）
    await tester.tap(find.byKey(const Key('cloud_backup_import_btn')));
    await tester.pumpAndSettle();
    expect(find.text('确认导入恢复备份'), findsOneWidget);
    await tester.enterText(
      find.byKey(const Key('cloud_backup_import_passphrase_input')),
      'override-pass',
    );
    await tester.tap(find.byKey(const Key('cloud_backup_import_confirm_btn')));
    await tester.pumpAndSettle();
    expect(api.importBytesCount, 1);
    expect(api.lastImportedFilename, 'picked-backup.tar.gz.enc');
    expect(api.lastImportPassphrase, 'override-pass');
    expect(find.textContaining('重启后端后自动生效'), findsOneWidget);

    // 8. 从云端快照列表直接暂存恢复
    await tester.ensureVisible(find.byKey(const Key('cloud_backup_restore_2026-04-17')));
    await tester.tap(find.byKey(const Key('cloud_backup_restore_2026-04-17')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('cloud_backup_import_confirm_btn')));
    await tester.pumpAndSettle();
    expect(api.importPathCount, 1);
    expect(api.lastImportedPath, '/tmp/cloud/default/snapshots/psyber-core-20260417.tar.gz.enc');
  });

  testWidgets('展示目录不可写警告与待重启生效恢复提示条', (tester) async {
    final api = _StubCloudBackupApi();
    api.currentStatus = const CloudBackupStatusView(
      enabled: true,
      passphraseConfigured: true,
      resolvedRootDir: '/readonly/PsyberBackups/default',
      targetDirExists: true,
      targetDirWritable: false,
      localSqliteBackupCount: 2,
      pendingRestore: PendingRestoreSummary(
        stagedAt: 1776486400000,
        restoredDay: '2026-04-16',
        instanceId: 'default',
        restoredItems: <String>['psyber.sqlite', 'memory/'],
      ),
    );
    final controller = createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(wrapCard(controller));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('cloud_backup_not_writable_warning')), findsOneWidget);
    expect(find.byKey(const Key('cloud_backup_pending_restore_banner')), findsOneWidget);
    expect(find.textContaining('2026-04-16'), findsOneWidget);
  });

  testWidgets('开启自动备份但未配口令显示提示、保存口令保留首尾空格且 360px 窄屏无溢出', (tester) async {
    tester.view.physicalSize = const Size(360, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = _StubCloudBackupApi();
    api.currentSettings = const SettingsSnapshot(
      backup: BackupSettings(
        cloud: CloudBackupSettings(enabled: true),
        passphraseConfigured: false,
      ),
    );
    api.currentStatus = const CloudBackupStatusView(
      enabled: true,
      passphraseConfigured: false,
      targetDirWritable: true,
    );
    final controller = createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(wrapCard(controller));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('cloud_backup_missing_passphrase_hint')), findsOneWidget);

    await tester.enterText(
      find.byKey(const Key('cloud_backup_passphrase_input')),
      '  my secret  ',
    );
    await tester.tap(find.byKey(const Key('cloud_backup_passphrase_save_btn')));
    await tester.pumpAndSettle();
    expect(api.patches.last['backupSecrets'], <String, dynamic>{'passphrase': '  my secret  '});
    expect(tester.takeException(), isNull);
  });
}
