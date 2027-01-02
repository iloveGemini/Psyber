part of 'api_client.dart';

mixin _HttpChatApiMixin on _HttpPsyberApiBase {
  @override
  Future<DoorStatus> getDoor(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/door');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return DoorStatus.fromJson(json);
  }

  @override
  Future<HistoryPage> getHistory(
    ConnectionProfile profile, {
    String? beforeId,
    int limit = 50,
  }) async {
    final query = <String, String>{'limit': '$limit'};
    if (beforeId != null && beforeId.isNotEmpty) {
      query['before'] = beforeId;
    }
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/history')
        .replace(queryParameters: query);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HistoryPage.fromJson(json);
  }

  @override
  Future<UploadedMedia> uploadMedia(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final boundary = '----psyber${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/media');
    final timeout = bytes.length > 2 * 1024 * 1024
        ? const Duration(seconds: 60)
        : const Duration(seconds: 20);
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.postUrl(uri).timeout(timeout);
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final header = '--$boundary\r\n'
          'Content-Disposition: form-data; name="file"; filename="$filename"\r\n'
          'Content-Type: $mimeType\r\n\r\n';
      final footer = '\r\n--$boundary--\r\n';
      req.add(utf8.encode(header));
      req.add(bytes);
      req.add(utf8.encode(footer));
      final res = await req.close().timeout(timeout);
      final rawText = await utf8.decodeStream(res).timeout(timeout);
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
          message: errMap['message'] as String? ?? '上传失败（HTTP ${res.statusCode}）',
        );
      }
      return UploadedMedia.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<List<StickerView>> listStickers(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/stickers');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    if (raw is! List<dynamic>) return const <StickerView>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(StickerView.fromJson)
        .toList(growable: false);
  }

  @override
  Future<StickerView> uploadSticker(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
    required String id,
    required String label,
    String pack = 'default',
  }) async {
    final boundary = '----psyberstk${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/stickers');
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      void writeField(String name, String value) {
        req.add(
          utf8.encode(
            '--$boundary\r\nContent-Disposition: form-data; name="$name"\r\n\r\n$value\r\n',
          ),
        );
      }

      writeField('id', id);
      writeField('label', label);
      writeField('pack', pack);
      final fileHeader = '--$boundary\r\n'
          'Content-Disposition: form-data; name="file"; filename="$filename"\r\n'
          'Content-Type: $mimeType\r\n\r\n';
      req.add(utf8.encode(fileHeader));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));

      final res = await req.close().timeout(const Duration(seconds: 20));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 20));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '贴纸上传失败（HTTP ${res.statusCode}）',
        );
      }
      return StickerView.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<SendMessageResult> sendMessage(
    ConnectionProfile profile, {
    required String clientMessageId,
    required String content,
    List<String>? attachments,
    String? stickerId,
    VideoClipInfo? videoClip,
    VoiceClipInfo? voiceClip,
    bool urgent = false,
    bool doorNote = false,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages');
    final payload = <String, dynamic>{
      'clientMessageId': clientMessageId,
      'content': content,
    };
    if (attachments != null && attachments.isNotEmpty) {
      payload['attachments'] = attachments;
    }
    if (stickerId != null && stickerId.isNotEmpty) {
      payload['stickerId'] = stickerId;
    }
    if (videoClip != null) {
      payload['videoClip'] = videoClip.toJson();
    }
    if (voiceClip != null) {
      payload['voiceClip'] = voiceClip.toJson();
    }
    if (urgent) {
      payload['urgent'] = true;
    }
    if (doorNote) {
      payload['doorNote'] = true;
    }
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
    return SendMessageResult.fromJson(json);
  }

  @override
  Future<void> deleteMessage(ConnectionProfile profile, String messageId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<TimelineItem> retractMessage(
    ConnectionProfile profile,
    String messageId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/retract',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return TimelineItem.fromJson(
      (json['message'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
    );
  }

  @override
  Future<void> retryAttachmentDigest(
    ConnectionProfile profile,
    String messageId, {
    String? kind,
  }) async {
    final query = (kind != null && kind.trim().isNotEmpty)
        ? '?kind=${Uri.encodeQueryComponent(kind.trim())}'
        : '';
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/digest$query',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: (kind != null && kind.trim().isNotEmpty)
          ? <String, dynamic>{'kind': kind.trim()}
          : const <String, dynamic>{},
    );
  }

  @override
  Future<int?> openShare(ConnectionProfile profile, String shareId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/shares/$shareId/open',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return (json['openedAt'] as num?)?.toInt();
  }

  @override
  Future<int?> openDoorNote(ConnectionProfile profile, String messageId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/door-notes/$messageId/open',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return (json['openedAt'] as num?)?.toInt();
  }

  @override
  Future<UserStatus> getUserStatus(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/user-status');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      return UserStatus.fromJson(json);
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return UserStatus.initial;
      rethrow;
    }
  }

  @override
  Future<UserStatus> updateUserStatus(
    ConnectionProfile profile, {
    String? moodText,
    bool clearMood = false,
    bool? undisturbed,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/user-status');
    final payload = <String, dynamic>{};
    if (clearMood) {
      payload['moodText'] = null;
    } else if (moodText != null) {
      payload['moodText'] = moodText;
    }
    if (undisturbed != null) {
      payload['undisturbed'] = undisturbed;
    }
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
    return UserStatus.fromJson(json);
  }

  @override
  Future<String?> retryTurn(ConnectionProfile profile, String turnId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/retry',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return json['turnId'] as String?;
  }

  @override
  Future<WrapUpResult> wrapUpSession(ConnectionProfile profile) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/wrap-up',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      // 同步存记忆换段会等待旧段整理落盘，放宽超时避免长段落中途误报超时
      timeout: const Duration(seconds: 180),
    );
    return WrapUpResult.fromJson(json);
  }

  @override
  Future<TimelineItem> editMessage(
    ConnectionProfile profile,
    String messageId,
    String content,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/edit',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'content': content},
    );
    return TimelineItem.fromJson(
      (json['message'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
    );
  }

  @override
  Future<void> rerollMessage(ConnectionProfile profile, String messageId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/reroll',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
  }

  @override
  Future<TimelineItem> switchMessageVersion(
    ConnectionProfile profile,
    String messageId,
    int version,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/version',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'version': version},
    );
    return TimelineItem.fromJson(
      (json['activated'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
    );
  }

  @override
  Future<void> abortTurn(ConnectionProfile profile, String turnId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/abort',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<List<RecallTraceItem>> getTurnRecall(
    ConnectionProfile profile,
    String turnId,
  ) async {
    final detail = await getTurnRecallDetail(profile, turnId);
    return detail.items;
  }

  @override
  Future<TurnRecallSnapshot> getTurnRecallDetail(
    ConnectionProfile profile,
    String turnId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/recall',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    final items = raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(RecallTraceItem.fromJson)
            .toList(growable: false)
        : const <RecallTraceItem>[];
    final rawLog = json['log'];
    final log = rawLog is Map<String, dynamic>
        ? TurnRecallLogView.fromJson(rawLog)
        : null;
    return TurnRecallSnapshot(items: items, log: log);
  }

  @override
  Future<void> submitRecallFeedback(
    ConnectionProfile profile, {
    required String turnId,
    required String verdict,
    String? cardPath,
    String? note,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/recall/feedback');
    final payload = <String, dynamic>{
      'turnId': turnId,
      'verdict': verdict,
    };
    if (cardPath != null && cardPath.isNotEmpty) {
      payload['cardPath'] = cardPath;
    }
    if (note != null && note.trim().isNotEmpty) {
      payload['note'] = note.trim();
    }
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
  }

  @override
  Future<void> resolveToolApproval(
    ConnectionProfile profile, {
    required String turnId,
    required String approvalId,
    required String decision,
    String scope = 'once',
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/approval',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'approvalId': approvalId,
        'decision': decision,
        'scope': scope,
      },
    );
  }

  @override
  Future<void> resolveAskUser(
    ConnectionProfile profile, {
    required String turnId,
    required String askId,
    required String action,
    List<String>? selectedOptions,
    String? text,
    String? reason,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/ask-user',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'askId': askId,
        'action': action,
        if (selectedOptions != null) 'selectedOptions': selectedOptions,
        if (text != null) 'text': text,
        if (reason != null) 'reason': reason,
      },
    );
  }

  @override
  Stream<SseEventFrame> openEventStream(
    ConnectionProfile profile, {
    required bool foreground,
    String? lastEventId,
  }) {
    late final StreamController<SseEventFrame> controller;
    HttpClient? client;
    StreamSubscription<SseEventFrame>? innerSub;
    var canceled = false;

    controller = StreamController<SseEventFrame>(
      onListen: () async {
        client = _clientFactory();
        try {
          final query = <String, String>{
            'foreground': foreground ? 'true' : 'false',
            if (lastEventId != null && lastEventId.isNotEmpty) 'lastEventId': lastEventId,
          };
          final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/stream')
              .replace(queryParameters: query);
          final req = await client!.getUrl(uri);
          req.headers.set(HttpHeaders.acceptHeader, 'text/event-stream');
          req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
          if (lastEventId != null && lastEventId.isNotEmpty) {
            req.headers.set('Last-Event-ID', lastEventId);
          }
          final res = await req.close();
          if (canceled) return;
          if (res.statusCode != 200) {
            _recordHttpEvent(
              method: 'GET',
              uri: uri,
              statusCode: res.statusCode,
              durationMs: 0,
              event: 'sse.http_error',
              code: 'SSE_HTTP_${res.statusCode}',
            );
            controller.addError(
              ApiException(
                statusCode: res.statusCode,
                code: 'SSE_HTTP_${res.statusCode}',
                message: '实时通道连接失败（HTTP ${res.statusCode}）',
              ),
            );
            await controller.close();
            return;
          }
          final lines = res.transform(utf8.decoder).transform(const LineSplitter());
          innerSub = parseSseLines(lines).listen(
            controller.add,
            onError: (Object err, StackTrace st) {
              if (!canceled) controller.addError(err, st);
            },
            onDone: () {
              if (!controller.isClosed) {
                unawaited(controller.close());
              }
            },
          );
        } catch (err, st) {
          if (!canceled && !controller.isClosed) {
            controller.addError(err, st);
            await controller.close();
          }
        }
      },
      onCancel: () async {
        canceled = true;
        await innerSub?.cancel();
        client?.close(force: true);
      },
    );

    return controller.stream;
  }
}
