part of 'app_controller.dart';

extension AppControllerSettingsPairing on AppController {
  Future<List<DiscoveredServer>> discoverLanServers() => _lanDiscovery.discover();

  Future<LocalPairHint?> loadLocalDesktopPairHint() => _localPairHintLoader();

  /// 首次通过一次性配对码绑定后端并落盘长期 Token + instanceId（支持顺手记录同实例多候选地址）。
  Future<void> pairAndConnect({
    required String baseUrl,
    required String code,
    required String deviceName,
    required String platform,
    List<String> backupUrls = const <String>[],
  }) async {
    final clientId = await _storage.loadOrCreateClientId();
    var profile = await _api.pair(
      baseUrl: baseUrl,
      code: code,
      deviceName: deviceName,
      platform: platform,
      clientId: clientId,
    );
    if (backupUrls.isNotEmpty) {
      profile = profile.withMergedBackupUrls(backupUrls);
    }
    _manuallyDisconnected = false;
    await _storage.save(profile);
    if (_disposed) return;
    profileNotifier.value = profile;
    await connectAndSync();
  }

  /// 仅限本机桌面端免码配对：使用 0600 local_pair.json 启动密钥换取常规长期 Token。
  Future<void> localPairAndConnect({
    required String baseUrl,
    required String secret,
    required String deviceName,
    required String platform,
  }) async {
    final clientId = await _storage.loadOrCreateClientId();
    final profile = await _api.localPair(
      baseUrl: baseUrl,
      secret: secret,
      deviceName: deviceName,
      platform: platform,
      clientId: clientId,
    );
    _manuallyDisconnected = false;
    await _storage.save(profile);
    if (_disposed) return;
    profileNotifier.value = profile;
    await connectAndSync();
  }

  /// 通过扫码或粘贴二维码载荷完成配对：自动探测候选地址中首个可达节点再兑换 Token。
  Future<void> pairFromQrPayload({
    required String rawPayload,
    required String deviceName,
    required String platform,
  }) async {
    final parsed = parsePairQrPayload(rawPayload);
    if (parsed == null) {
      throw const ApiException(
        statusCode: 400,
        code: 'INVALID_QR_PAYLOAD',
        message: '二维码内容无效，请重新扫码',
      );
    }
    var chosenUrl = parsed.urls.first;
    if (parsed.urls.length > 1) {
      for (final candidate in parsed.urls) {
        try {
          await _api.checkHealth(candidate);
          chosenUrl = candidate;
          break;
        } catch (_) {
          // 继续尝试下一个候选地址
        }
      }
    }
    await pairAndConnect(
      baseUrl: chosenUrl,
      code: parsed.code,
      deviceName: deviceName,
      platform: platform,
      backupUrls: parsed.urls,
    );
  }

  /// 已配对设备为新设备签发 5 分钟一次性配对码与扫码二维码载荷。
  Future<IssuedPairCodeView?> issueNewDevicePairCode() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.issuePairCode(profile);
  }

  Future<void> completeGenesis({
    String? residentName,
    String? userName,
    String? userPronoun,
    required String timezone,
    String? sleepStart,
    String? sleepEnd,
    String? providerKind,
    String? baseUrl,
    String? modelName,
    String? apiKey,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.submitGenesis(
      profile,
      residentName: residentName,
      userName: userName,
      userPronoun: userPronoun,
      timezone: timezone,
      sleepStart: sleepStart,
      sleepEnd: sleepEnd,
      providerKind: providerKind,
      baseUrl: baseUrl,
      modelName: modelName,
      apiKey: apiKey,
    );
    if (_disposed) return;
    final genesis = await _api.getGenesis(profile);
    genesisNotifier.value = genesis;
    identityNotifier.value = genesis.toIdentityInfo();
    await refreshSnapshot();
    unawaited(loadSettings());
  }

  Future<SettingsSnapshot?> loadSettings({bool syncMemoryMcp = true}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final startRev = _memoryMcpRev;
    final startRecallEvalRev = _recallEvalModeRev;
    try {
      final snap = await _api.getSettings(profile);
      if (!_disposed) {
        final wasEnabled = settingsNotifier.value?.perception.enabled ?? false;
        settingsNotifier.value = snap;
        // 避免在途旧快照覆盖刚收到的 memory_mcp.updated SSE 实时状态
        if (syncMemoryMcp && startRev == _memoryMcpRev) {
          memoryMcpActiveNotifier.value = snap.memoryMcp.enabled;
        }
        if (startRecallEvalRev == _recallEvalModeRev) {
          recallEvalModeNotifier.value = snap.recallEvalMode;
        }
        perceptionReporter.syncConfiguration(
          triggerImmediate: snap.perception.enabled && !wasEnabled,
        );
        if (snap.identity != null) {
          identityNotifier.value = snap.identity!;
        }
        if (snap.residentStatus != null &&
            snap.residentStatus!.updatedAt >= residentStatusNotifier.value.updatedAt) {
          residentStatusNotifier.value = snap.residentStatus!;
        }
      }
      return snap;
    } on ApiException {
      return settingsNotifier.value;
    } catch (_) {
      return settingsNotifier.value;
    }
  }

  Future<SettingsSnapshot?> patchSettings(Map<String, dynamic> patch) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final touchesRecallEval = patch.containsKey('recallEvalMode');
    final startRecallEvalRev =
        touchesRecallEval ? ++_recallEvalModeRev : _recallEvalModeRev;
    final snap = await _api.updateSettings(profile, patch);
    if (_disposed) return snap;
    settingsNotifier.value = snap;
    _memoryMcpRev += 1;
    memoryMcpActiveNotifier.value = snap.memoryMcp.enabled;
    if (touchesRecallEval && startRecallEvalRev == _recallEvalModeRev) {
      recallEvalModeNotifier.value = snap.recallEvalMode;
    }
    perceptionReporter.syncConfiguration(
      triggerImmediate: patch.containsKey('perception') && snap.perception.enabled,
    );
    turnErrorNotifier.value = null;
    if (patch.containsKey('llm')) {
      unawaited(refreshSnapshot());
    }
    return snap;
  }

  Future<CloudBackupStatusView?> loadBackupStatus() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getBackupStatus(profile);
  }

  Future<CloudBackupRunResult?> runCloudBackup({
    String? passphrase,
    bool dryRun = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.runCloudBackup(
      profile,
      passphrase: passphrase,
      dryRun: dryRun,
    );
  }

  Future<BackupExportResult?> exportBackup({String? passphrase}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.exportBackup(profile, passphrase: passphrase);
  }

  Future<BackupImportResult?> importBackupBytes({
    required List<int> bytes,
    required String filename,
    String? passphrase,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importBackupBytes(
      profile,
      bytes: bytes,
      filename: filename,
      passphrase: passphrase,
    );
    if (!_disposed && res.ok) {
      unawaited(loadSettings());
    }
    return res;
  }

  Future<BackupImportResult?> importBackupPath({
    required String snapshotPath,
    String? passphrase,
    bool restoreAssets = true,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importBackupPath(
      profile,
      snapshotPath: snapshotPath,
      passphrase: passphrase,
      restoreAssets: restoreAssets,
    );
    if (!_disposed && res.ok) {
      unawaited(loadSettings());
    }
    return res;
  }

  Future<void> updateLlmSettings({
    required String providerKind,
    required String modelName,
    String? baseUrl,
    String? apiKey,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.updateLlmSettings(
      profile,
      providerKind: providerKind,
      modelName: modelName,
      baseUrl: baseUrl,
      apiKey: apiKey,
    );
    if (_disposed) return;
    turnErrorNotifier.value = null;
    unawaited(loadSettings());
  }

  Future<void> revokeOtherDevice(String deviceId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final snap = await _api.updateSettings(profile, {
      'revokeDeviceIds': [deviceId],
    });
    if (!_disposed) {
      settingsNotifier.value = snap;
    }
  }

  Future<UsageStatsSnapshot?> loadUsageStats({
    int? days,
    String scope = 'chat',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getUsageStats(profile, days: days, scope: scope);
  }

  Future<DiagnosticsSummary?> loadDiagnosticsSummary({int days = 7}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.fetchDiagnosticsSummary(profile, days: days);
  }

  Future<DiagnosticsLogsPage?> loadDiagnosticsLogs({
    String level = 'warn_error',
    String? module,
    String? turnId,
    String? q,
    int? beforeTs,
    String? beforeCursor,
    int limit = 80,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.fetchDiagnosticsLogs(
      profile,
      level: level,
      module: module,
      turnId: turnId,
      q: q,
      beforeTs: beforeTs,
      beforeCursor: beforeCursor,
      limit: limit,
    );
  }

  Future<DiagnosticsExportResult?> exportDiagnosticsBundle() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.exportDiagnosticsBundle(
      profile,
      clientLogs: diagnosticsBuffer.exportSanitizedJson(maxEntries: 200),
    );
  }

  Future<DiagnosticsClearResult?> clearDiagnosticsStats(String scope) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.clearDiagnosticsStats(profile, scope);
  }

  Future<List<DiscoveredModelView>> loadLlmModels({String? provider}) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <DiscoveredModelView>[];
    return _api.listLlmModels(profile, provider: provider);
  }

  Future<ModelCatalogSyncResult?> syncModelCatalog() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.syncModelCatalog(profile);
    if (!_disposed) {
      unawaited(loadSettings());
    }
    return res;
  }

  Future<LlmTestResult?> testLlmModel({
    required String provider,
    required String model,
    List<String>? probe,
    bool force = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.testLlmModel(
      profile,
      provider: provider,
      model: model,
      probe: probe,
      force: force,
    );
  }

  Future<OAuthSessionView?> startLlmOAuth({
    required String kind,
    String? providerId,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.startLlmOAuth(profile, kind: kind, providerId: providerId);
  }

  Future<OAuthSessionView?> getLlmOAuthSession(String sessionId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getLlmOAuthSession(profile, sessionId);
  }

  Future<void> submitLlmOAuthInput({
    required String sessionId,
    required String input,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.submitLlmOAuthInput(
      profile,
      sessionId: sessionId,
      input: input,
    );
  }

  Future<void> cancelLlmOAuthSession(String sessionId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      await _api.cancelLlmOAuthSession(profile, sessionId);
    } catch (_) {
      // 取消会话失败不阻塞弹窗关闭
    }
  }

  Future<SettingsSnapshot?> disconnectLlmOAuth(String providerId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final snap = await _api.disconnectLlmOAuth(profile, providerId);
    if (!_disposed) {
      settingsNotifier.value = snap;
    }
    return snap;
  }

  Future<NotificationTestResult?> testNotifications() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.testNotifications(profile);
  }

  Future<String?> uploadAvatar({
    required String who,
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final url = await _api.uploadAvatar(
      profile,
      who: who,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
    );
    if (!_disposed) {
      if (url.isNotEmpty) {
        final current = settingsNotifier.value ?? const SettingsSnapshot();
        settingsNotifier.value = current.copyWith(
          userAvatarUrl: who == 'user' ? url : null,
          residentAvatarUrl: who == 'resident' ? url : null,
        );
      }
      await loadSettings();
    }
    return url;
  }

  Future<List<McpPresetView>> loadMcpPresets() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <McpPresetView>[];
    return _api.getMcpPresets(profile);
  }

  Future<McpServerView?> reconnectMcpServer(String serverId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final updated = await _api.reconnectMcpServer(profile, serverId);
    if (!_disposed) {
      await loadSettings();
    }
    return updated;
  }

  Future<PerceptionLedgerView?> loadPerceptionLedger({int limit = 50}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getPerceptionLedger(profile, limit: limit);
  }

  ValueNotifier<List<UnclassifiedDeskAppView>> get localUnclassifiedDeskAppsNotifier =>
      perceptionReporter.localUnclassifiedDeskAppsNotifier;

  Future<SettingsSnapshot?> updateDeskAppCategories(Map<String, String> categories) {
    return patchSettings(<String, dynamic>{
      'perception': <String, dynamic>{
        'desk': <String, dynamic>{
          'appCategories': categories,
        },
      },
    });
  }

  Future<int?> clearPerceptionLedger(String scope) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final deleted = await _api.clearPerceptionLedger(profile, scope);
    if (scope == 'desk' || scope == 'all') {
      perceptionReporter.clearLocalUnclassifiedApps();
    }
    return deleted;
  }

  Future<HabitProfileSummaryView?> recomputeHabitProfile() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.recomputeHabitProfile(profile);
  }

  Future<List<RecallTraceItem>> loadTurnRecall(String turnId) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <RecallTraceItem>[];
    return _api.getTurnRecall(profile, turnId);
  }

  Future<TurnRecallSnapshot> loadTurnRecallDetail(String turnId) async {
    final profile = profileNotifier.value;
    if (profile == null) {
      return const TurnRecallSnapshot(items: <RecallTraceItem>[]);
    }
    return _api.getTurnRecallDetail(profile, turnId);
  }

  Future<void> submitRecallFeedback({
    required String turnId,
    required String verdict,
    String? cardPath,
    String? note,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.submitRecallFeedback(
      profile,
      turnId: turnId,
      verdict: verdict,
      cardPath: cardPath,
      note: note,
    );
  }

  void toggleRecallEvalMode(bool enabled) {
    final previous = recallEvalModeNotifier.value;
    if (previous == enabled) return;
    final rev = ++_recallEvalModeRev;
    recallEvalModeNotifier.value = enabled;
    unawaited(_persistRecallEvalMode(enabled, previous, rev));
  }

  Future<void> _persistRecallEvalMode(
    bool enabled,
    bool previous,
    int rev,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      final snap = await _api.updateSettings(profile, {
        'recallEvalMode': enabled,
      });
      if (_disposed) return;
      settingsNotifier.value = snap;
      if (rev == _recallEvalModeRev) {
        recallEvalModeNotifier.value = snap.recallEvalMode;
      }
    } catch (_) {
      if (!_disposed && rev == _recallEvalModeRev) {
        recallEvalModeNotifier.value = previous;
      }
    }
  }
}
