part of 'api_client.dart';

mixin _HttpSettingsApiMixin on _HttpPsyberApiBase {
  @override
  Future<HealthInfo> checkHealth(String baseUrl) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(baseUrl)}/api/v1/health');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      timeout: const Duration(milliseconds: 2500),
    );
    return HealthInfo.fromJson(json);
  }

  @override
  Future<ConnectionProfile> pair({
    required String baseUrl,
    required String code,
    required String deviceName,
    required String platform,
    String? clientId,
  }) async {
    final cleanBase = HttpPsyberApiClient.normalizeBaseUrl(baseUrl);
    final uri = Uri.parse('$cleanBase/api/v1/auth/pair');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      body: {
        'code': code.trim(),
        'deviceName': deviceName.trim(),
        'platform': platform,
        if (clientId != null && clientId.trim().isNotEmpty) 'clientId': clientId.trim(),
      },
    );
    return ConnectionProfile(
      baseUrl: cleanBase,
      token: json['token'] as String? ?? '',
      deviceId: json['deviceId'] as String? ?? '',
      instanceId: json['instanceId'] as String? ?? '',
      deviceName: deviceName.trim(),
    );
  }

  @override
  Future<ConnectionProfile> localPair({
    required String baseUrl,
    required String secret,
    required String deviceName,
    required String platform,
    String? clientId,
  }) async {
    final cleanBase = HttpPsyberApiClient.normalizeBaseUrl(baseUrl);
    final uri = Uri.parse('$cleanBase/api/v1/auth/local-pair');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      body: {
        'secret': secret.trim(),
        'deviceName': deviceName.trim(),
        'platform': platform,
        if (clientId != null && clientId.trim().isNotEmpty) 'clientId': clientId.trim(),
      },
    );
    return ConnectionProfile(
      baseUrl: cleanBase,
      token: json['token'] as String? ?? '',
      deviceId: json['deviceId'] as String? ?? '',
      instanceId: json['instanceId'] as String? ?? '',
      deviceName: deviceName.trim(),
    );
  }

  @override
  Future<IssuedPairCodeView> issuePairCode(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/auth/pair-code');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return IssuedPairCodeView.fromJson(json);
  }

  @override
  Future<GenesisStatus> getGenesis(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/genesis');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return GenesisStatus.fromJson(json);
  }

  @override
  Future<void> submitGenesis(
    ConnectionProfile profile, {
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
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/genesis');
    final payload = <String, dynamic>{'timezone': timezone};
    if (residentName != null && residentName.trim().isNotEmpty) {
      payload['residentName'] = residentName.trim();
    }
    if (userName != null && userName.trim().isNotEmpty) {
      payload['userName'] = userName.trim();
    }
    if (userPronoun != null && userPronoun.trim().isNotEmpty) {
      payload['userPronoun'] = userPronoun.trim();
    }
    if (sleepStart != null && sleepEnd != null) {
      payload['sleepWindow'] = {'start': sleepStart, 'end': sleepEnd};
    }
    if (providerKind != null &&
        providerKind.isNotEmpty &&
        modelName != null &&
        modelName.isNotEmpty) {
      final providerEntry = <String, dynamic>{
        'kind': providerKind,
        'authMode': 'api_key',
      };
      if (baseUrl != null && baseUrl.trim().isNotEmpty) {
        providerEntry['baseUrl'] = baseUrl.trim();
      }
      payload['llm'] = {
        'providers': {providerKind: providerEntry},
        'slots': {
          'chat': {'provider': providerKind, 'model': modelName},
        },
      };
      if (apiKey != null && apiKey.trim().isNotEmpty) {
        payload['credentials'] = {
          providerKind: {'apiKey': apiKey.trim()},
        };
      }
    }
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
  }

  @override
  Future<SettingsSnapshot> getSettings(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/settings');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return SettingsSnapshot.fromJson(json);
  }

  @override
  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/settings');
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final rawSettings = json['settings'];
    if (rawSettings is Map<String, dynamic>) {
      return SettingsSnapshot.fromJson(rawSettings);
    }
    return getSettings(profile);
  }

  @override
  Future<void> updateLlmSettings(
    ConnectionProfile profile, {
    required String providerKind,
    required String modelName,
    String? baseUrl,
    String? apiKey,
  }) async {
    final providerEntry = <String, dynamic>{
      'kind': providerKind,
      'authMode': 'api_key',
    };
    if (baseUrl != null && baseUrl.trim().isNotEmpty) {
      providerEntry['baseUrl'] = baseUrl.trim();
    }
    final payload = <String, dynamic>{
      'llm': {
        'providers': {providerKind: providerEntry},
        'slots': {
          'chat': {'provider': providerKind, 'model': modelName.trim()},
        },
      },
    };
    if (apiKey != null && apiKey.trim().isNotEmpty) {
      payload['credentials'] = {
        providerKind: {'apiKey': apiKey.trim()},
      };
    }
    await updateSettings(profile, payload);
  }

  @override
  Future<void> revokeDevice(ConnectionProfile profile, String deviceId) async {
    await updateSettings(profile, {
      'revokeDeviceIds': [deviceId],
    });
  }

  @override
  Future<UsageStatsSnapshot> getUsageStats(
    ConnectionProfile profile, {
    int? days,
    String scope = 'chat',
  }) async {
    final baseUri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/usage/stats');
    final query = <String, String>{
      'scope': scope == 'all' ? 'all' : 'chat',
      if (days != null) 'days': '$days',
    };
    final uri = baseUri.replace(queryParameters: query);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return UsageStatsSnapshot.fromJson(json);
  }

  @override
  Future<List<DiscoveredModelView>> listLlmModels(
    ConnectionProfile profile, {
    String? provider,
  }) async {
    final baseUri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/models');
    final uri = (provider != null && provider.trim().isNotEmpty)
        ? baseUri.replace(queryParameters: {'provider': provider.trim()})
        : baseUri;
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['models'];
    if (raw is! List<dynamic>) return const <DiscoveredModelView>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(DiscoveredModelView.fromJson)
        .toList(growable: false);
  }

  @override
  Future<ModelCatalogSyncResult> syncModelCatalog(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/catalog/sync');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      timeout: const Duration(seconds: 15),
    );
    return ModelCatalogSyncResult.fromJson(json);
  }

  @override
  Future<LlmTestResult> testLlmModel(
    ConnectionProfile profile, {
    required String provider,
    required String model,
    List<String>? probe,
    bool force = false,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/test');
    final hasProbe = probe != null && probe.isNotEmpty;
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'provider': provider,
        'model': model,
        if (hasProbe) 'probe': probe,
        if (hasProbe && force) 'force': true,
      },
      timeout: hasProbe ? const Duration(seconds: 60) : const Duration(seconds: 20),
    );
    return LlmTestResult.fromJson(json);
  }

  @override
  Future<OAuthSessionView> startLlmOAuth(
    ConnectionProfile profile, {
    required String kind,
    String? providerId,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/start');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'kind': kind,
        if (providerId != null && providerId.trim().isNotEmpty) 'providerId': providerId.trim(),
      },
      timeout: const Duration(seconds: 15),
    );
    return OAuthSessionView.fromJson(json);
  }

  @override
  Future<OAuthSessionView> getLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/sessions/$sessionId',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return OAuthSessionView.fromJson(json);
  }

  @override
  Future<void> submitLlmOAuthInput(
    ConnectionProfile profile, {
    required String sessionId,
    required String input,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/sessions/$sessionId/submit',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'input': input},
    );
  }

  @override
  Future<void> cancelLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/sessions/$sessionId',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<SettingsSnapshot> disconnectLlmOAuth(
    ConnectionProfile profile,
    String providerId,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/disconnect');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'providerId': providerId},
    );
    final rawSettings = json['settings'];
    if (rawSettings is Map<String, dynamic>) {
      return SettingsSnapshot.fromJson(rawSettings);
    }
    return getSettings(profile);
  }

  @override
  Future<NotificationTestResult> testNotifications(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/notifications/test');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      timeout: const Duration(seconds: 10),
    );
    return NotificationTestResult.fromJson(json);
  }

  @override
  Future<String> uploadAvatar(
    ConnectionProfile profile, {
    required String who,
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final boundary = '----psyberavt${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/avatars/$who');
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final header = '--$boundary\r\n'
          'Content-Disposition: form-data; name="file"; filename="$filename"\r\n'
          'Content-Type: $mimeType\r\n\r\n';
      req.add(utf8.encode(header));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));
      final res = await req.close().timeout(const Duration(seconds: 20));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 20));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        _recordHttpEvent(
          method: 'POST',
          uri: uri,
          statusCode: res.statusCode,
          durationMs: 0,
          event: 'http.error',
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
        );
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '头像上传失败（HTTP ${res.statusCode}）',
        );
      }
      return map['url'] as String? ?? '';
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<List<McpPresetView>> getMcpPresets(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/mcp/presets');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      final raw = json['presets'];
      if (raw is! List<dynamic>) return const <McpPresetView>[];
      return raw
          .whereType<Map<String, dynamic>>()
          .map(McpPresetView.fromJson)
          .toList(growable: false);
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return const <McpPresetView>[];
      rethrow;
    }
  }

  @override
  Future<McpServerView?> reconnectMcpServer(
    ConnectionProfile profile,
    String serverId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/mcp/$serverId/reconnect',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      timeout: const Duration(seconds: 15),
    );
    final raw = json['server'];
    return raw is Map<String, dynamic> ? McpServerView.fromJson(raw) : null;
  }

  @override
  Future<PerceptionLedgerView> getPerceptionLedger(
    ConnectionProfile profile, {
    int limit = 50,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/ledger',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return PerceptionLedgerView.fromJson(json);
  }

  @override
  Future<int> clearPerceptionLedger(
    ConnectionProfile profile,
    String scope,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/ledger/$scope',
    );
    final json = await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
    return (json['deletedCount'] as num?)?.toInt() ?? 0;
  }

  @override
  Future<HabitProfileSummaryView?> recomputeHabitProfile(ConnectionProfile profile) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/ledger/habit/recompute',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    return HabitProfileSummaryView.tryFromJson(json['habitProfile']);
  }

  @override
  Future<void> reportPerception(
    ConnectionProfile profile,
    Map<String, dynamic> payload,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/report',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
      timeout: const Duration(seconds: 8),
    );
  }

  @override
  Future<CloudBackupStatusView> getBackupStatus(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/status');
    final map = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return CloudBackupStatusView.fromJson(map);
  }

  @override
  Future<CloudBackupRunResult> runCloudBackup(
    ConnectionProfile profile, {
    String? passphrase,
    bool dryRun = false,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/run');
    final body = <String, dynamic>{'dryRun': dryRun};
    if (passphrase != null && passphrase.isNotEmpty) {
      body['passphrase'] = passphrase;
    }
    final map = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: body,
      timeout: const Duration(seconds: 90),
    );
    return CloudBackupRunResult.fromJson(map);
  }

  @override
  Future<BackupExportResult> exportBackup(
    ConnectionProfile profile, {
    String? passphrase,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/export');
    const timeout = Duration(seconds: 60);
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.postUrl(uri).timeout(timeout);
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.contentType = ContentType.json;
      final payload = <String, dynamic>{};
      if (passphrase != null && passphrase.isNotEmpty) {
        payload['passphrase'] = passphrase;
      }
      req.add(utf8.encode(jsonEncode(payload)));
      final res = await req.close().timeout(timeout);
      final builder = BytesBuilder(copy: false);
      await for (final chunk in res.timeout(timeout)) {
        builder.add(chunk);
      }
      final bytes = builder.takeBytes();
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final map = _safeDecodeMap(utf8.decode(bytes, allowMalformed: true));
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '导出失败（HTTP ${res.statusCode}）',
        );
      }
      final headerName = (res.headers.value('x-psyber-backup-filename') ?? '').trim();
      final filename = headerName.isNotEmpty ? headerName : 'psyber-core-export.tar.gz.enc';
      return BackupExportResult(filename: filename, bytes: bytes);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<BackupImportResult> importBackupBytes(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    String? passphrase,
  }) async {
    final rand = Random.secure();
    final nonce = List<int>.generate(12, (_) => rand.nextInt(256))
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join();
    final boundary = '----psyberBackup$nonce';
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/import');
    const timeout = Duration(seconds: 90);
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.postUrl(uri).timeout(timeout);
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final safeName = filename.replaceAll(RegExp(r'[\r\n"\\]'), '_');
      final sb = StringBuffer();
      if (passphrase != null && passphrase.isNotEmpty) {
        sb.write('--$boundary\r\n');
        sb.write('Content-Disposition: form-data; name="passphrase"\r\n\r\n');
        sb.write(passphrase);
        sb.write('\r\n');
      }
      sb.write('--$boundary\r\n');
      sb.write('Content-Disposition: form-data; name="file"; filename="$safeName"\r\n');
      sb.write('Content-Type: application/octet-stream\r\n\r\n');
      req.add(utf8.encode(sb.toString()));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));
      final res = await req.close().timeout(timeout);
      final rawText = await utf8.decodeStream(res).timeout(timeout);
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '导入恢复失败（HTTP ${res.statusCode}）',
        );
      }
      return BackupImportResult.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<BackupImportResult> importBackupPath(
    ConnectionProfile profile, {
    required String snapshotPath,
    String? passphrase,
    bool restoreAssets = true,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/import');
    final body = <String, dynamic>{
      'snapshotPath': snapshotPath,
      'restoreAssets': restoreAssets,
    };
    if (passphrase != null && passphrase.isNotEmpty) {
      body['passphrase'] = passphrase;
    }
    final map = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: body,
      timeout: const Duration(seconds: 90),
    );
    return BackupImportResult.fromJson(map);
  }
}
