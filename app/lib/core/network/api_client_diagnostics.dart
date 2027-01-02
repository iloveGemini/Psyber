part of 'api_client.dart';

String _parseExportFilename(String? contentDisposition) {
  if (contentDisposition == null || contentDisposition.trim().isEmpty) {
    return 'psyber-diag.json';
  }
  final m = RegExp(
    r'filename="?([^";]+)"?',
    caseSensitive: false,
  ).firstMatch(contentDisposition);
  final raw = m?.group(1)?.trim() ?? '';
  if (raw.isEmpty) return 'psyber-diag.json';
  return raw.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
}

mixin _HttpDiagnosticsApiMixin on _HttpPsyberApiBase {
  @override
  Future<DiagnosticsSummary> fetchDiagnosticsSummary(
    ConnectionProfile profile, {
    int days = 7,
  }) async {
    final safeDays = days.clamp(1, 90);
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/diagnostics/summary',
    ).replace(queryParameters: <String, String>{'days': '$safeDays'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return DiagnosticsSummary.fromJson(json);
  }

  @override
  Future<DiagnosticsLogsPage> fetchDiagnosticsLogs(
    ConnectionProfile profile, {
    String level = 'warn_error',
    String? module,
    String? turnId,
    String? q,
    int? beforeTs,
    String? beforeCursor,
    int limit = 80,
  }) async {
    final query = <String, String>{
      'level': level,
      'limit': '${limit.clamp(1, 200)}',
      if (module != null && module.trim().isNotEmpty) 'module': module.trim(),
      if (turnId != null && turnId.trim().isNotEmpty) 'turnId': turnId.trim(),
      if (q != null && q.trim().isNotEmpty) 'q': q.trim(),
      if (beforeTs != null && beforeTs >= 0) 'beforeTs': '$beforeTs',
      if (beforeCursor != null && beforeCursor.trim().isNotEmpty)
        'beforeCursor': beforeCursor.trim(),
    };
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/diagnostics/logs',
    ).replace(queryParameters: query);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return DiagnosticsLogsPage.fromJson(json);
  }

  @override
  Future<DiagnosticsExportResult> exportDiagnosticsBundle(
    ConnectionProfile profile, {
    List<Map<String, dynamic>>? clientLogs,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/diagnostics/export',
    );
    const timeout = Duration(seconds: 30);
    final sw = Stopwatch()..start();
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.postUrl(uri).timeout(timeout);
      req.headers.set(HttpHeaders.acceptHeader, 'application/json');
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.contentType = ContentType.json;
      final body = <String, dynamic>{
        if (clientLogs != null && clientLogs.isNotEmpty)
          'clientLogs': clientLogs.length > 200
              ? clientLogs.sublist(clientLogs.length - 200)
              : clientLogs,
      };
      req.write(jsonEncode(body));
      final res = await req.close().timeout(timeout);
      final rawText = await utf8.decodeStream(res).timeout(timeout);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final map = _safeDecodeMap(rawText);
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        _recordHttpEvent(
          method: 'POST',
          uri: uri,
          statusCode: res.statusCode,
          durationMs: sw.elapsedMilliseconds,
          event: 'http.error',
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
        );
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '导出诊断包失败（HTTP ${res.statusCode}）',
        );
      }
      final filename = _parseExportFilename(
        res.headers.value('content-disposition'),
      );
      return DiagnosticsExportResult(filename: filename, content: rawText);
    } on TimeoutException {
      _recordHttpEvent(
        method: 'POST',
        uri: uri,
        durationMs: sw.elapsedMilliseconds,
        event: 'http.timeout',
        code: 'TIMEOUT',
      );
      rethrow;
    } on ApiException {
      rethrow;
    } catch (err) {
      _recordHttpEvent(
        method: 'POST',
        uri: uri,
        durationMs: sw.elapsedMilliseconds,
        event: 'http.network_error',
        code: err.runtimeType.toString(),
      );
      rethrow;
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<DiagnosticsClearResult> clearDiagnosticsStats(
    ConnectionProfile profile,
    String scope,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/diagnostics/stats',
    ).replace(queryParameters: <String, String>{'scope': scope});
    // DELETE 严禁携带请求体，仅走 ?scope= 查询参数
    final json = await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
    return DiagnosticsClearResult.fromJson(json);
  }
}
