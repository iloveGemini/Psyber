part of 'api_client.dart';

mixin _HttpSpaceApiMixin on _HttpPsyberApiBase {
  @override
  Future<SpaceUnseenSummary> getSpaceUnseen(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/space/unseen');
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return SpaceUnseenSummary.fromJson(json);
  }

  @override
  Future<DeskOverview> getDeskOverview(
    ConnectionProfile profile, {
    int doorLimit = 30,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk')
        .replace(queryParameters: <String, String>{'doorLimit': '$doorLimit'});
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return DeskOverview.fromJson(json);
  }

  @override
  Future<DeskNoteDetail> getDeskFile(
    ConnectionProfile profile,
    String path, {
    bool markSeen = true,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/file')
        .replace(
          queryParameters: <String, String>{
            'path': path,
            if (!markSeen) 'peek': '1',
          },
        );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<List<int>> getDeskRawBytes(
    ConnectionProfile profile,
    String path,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/raw')
        .replace(queryParameters: <String, String>{'path': path});
    final client = _clientFactory();
    const timeout = Duration(seconds: 25);
    client.connectionTimeout = timeout;
    try {
      final req = await client.openUrl('GET', uri).timeout(timeout);
      if (profile.token.isNotEmpty) {
        req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      }
      const maxRawBytes = 25 * 1024 * 1024;
      final res = await req.close().timeout(timeout);
      final builder = BytesBuilder(copy: false);
      await for (final part in res.timeout(timeout)) {
        builder.add(part);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (builder.length > 64 * 1024) break;
        } else if (builder.length > maxRawBytes) {
          throw const ApiException(
            statusCode: 413,
            code: 'FILE_TOO_LARGE',
            message: '文件过大（超过 25 MB 限制）',
          );
        }
      }
      final bytes = builder.takeBytes();
      if (res.statusCode < 200 || res.statusCode >= 300) {
        var code = 'HTTP_${res.statusCode}';
        var message = '下载书桌文件失败（HTTP ${res.statusCode}）';
        try {
          final decoded = jsonDecode(utf8.decode(bytes));
          if (decoded is Map<String, dynamic>) {
            final err = decoded['error'];
            if (err is Map<String, dynamic>) {
              final errCode = err['code'] as String?;
              final errMsg = err['message'] as String?;
              if (errCode != null && errCode.trim().isNotEmpty) code = errCode.trim();
              if (errMsg != null && errMsg.trim().isNotEmpty) message = errMsg.trim();
            }
          }
        } catch (_) {
          // 保留默认错误文案
        }
        throw ApiException(
          statusCode: res.statusCode,
          code: code,
          message: message,
        );
      }
      return bytes;
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<DeskNoteDetail> createDeskNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool pinned = false,
    List<String> images = const <String>[],
    String? unlockAt,
    String? folder,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/notes');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        'kind': kind,
        'content': content,
        'pinned': pinned,
        if (images.isNotEmpty) 'images': images,
        if (unlockAt != null && unlockAt.trim().isNotEmpty) 'unlockAt': unlockAt.trim(),
        if (folder != null && folder.trim().isNotEmpty) 'folder': folder.trim(),
      },
    );
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DeskNoteDetail> updateDeskFile(
    ConnectionProfile profile, {
    required String path,
    String? title,
    String? content,
    String? kind,
    bool? pinned,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/file');
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'path': path,
        if (title != null) 'title': title,
        if (content != null) 'content': content,
        if (kind != null) 'kind': kind,
        if (pinned != null) 'pinned': pinned,
        if (images != null) 'images': images,
        if (clearUnlockAt)
          'unlockAt': null
        else if (unlockAt != null)
          'unlockAt': unlockAt,
      },
    );
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DeskNoteDetail> unsealDeskNote(ConnectionProfile profile, String path) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/unseal');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{'path': path},
    );
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteDeskFile(ConnectionProfile profile, String path) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/file')
        .replace(queryParameters: <String, String>{'path': path});
    await _requestJson(method: 'DELETE', uri: uri, bearerToken: profile.token);
  }

  @override
  Future<UserDrawerNoteDetail> moveDeskToUserDrawer(
    ConnectionProfile profile,
    String path,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/move-to-drawer');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{'path': path},
    );
    final raw = json['note'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<List<UserDrawerNoteSummary>> listMyDrawerNotes(
    ConnectionProfile profile, {
    String? kind,
    String? query,
  }) async {
    final params = <String, String>{
      if (kind != null && kind.isNotEmpty) 'kind': kind,
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
    };
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes')
        .replace(queryParameters: params.isEmpty ? null : params);
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['items'];
    if (raw is! List) return const <UserDrawerNoteSummary>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(UserDrawerNoteSummary.fromJson)
        .toList(growable: false);
  }

  @override
  Future<UserDrawerNoteDetail> getMyDrawerNote(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}',
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserDrawerNoteDetail> createMyDrawerNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool visibleTitle = false,
    List<String> images = const <String>[],
    String? unlockAt,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        'kind': kind,
        'content': content,
        'visibleTitle': visibleTitle,
        if (images.isNotEmpty) 'images': images,
        if (unlockAt != null && unlockAt.trim().isNotEmpty) 'unlockAt': unlockAt.trim(),
      },
    );
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserDrawerNoteDetail> updateMyDrawerNote(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? content,
    String? kind,
    bool? visibleTitle,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null) 'title': title,
        if (content != null) 'content': content,
        if (kind != null) 'kind': kind,
        if (visibleTitle != null) 'visibleTitle': visibleTitle,
        if (images != null) 'images': images,
        if (clearUnlockAt)
          'unlockAt': null
        else if (unlockAt != null)
          'unlockAt': unlockAt,
      },
    );
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserDrawerNoteDetail> unsealMyDrawerNote(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}/unseal',
    );
    final json = await _requestJson(method: 'POST', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteMyDrawerNote(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}',
    );
    await _requestJson(method: 'DELETE', uri: uri, bearerToken: profile.token);
  }

  @override
  Future<DeskNoteDetail> moveMyDrawerNoteToDesk(
    ConnectionProfile profile,
    String id,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}/move-to-desk',
    );
    final json = await _requestJson(method: 'POST', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> shareMyDrawerNoteOnce(
    ConnectionProfile profile,
    String id, {
    String? message,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}/share-once',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (message != null && message.trim().isNotEmpty) 'message': message.trim(),
      },
    );
  }

  @override
  Future<List<UserCollectionItem>> listMyCollections(
    ConnectionProfile profile, {
    String? kind,
    String? query,
    int limit = 50,
  }) async {
    final params = <String, String>{
      'limit': '$limit',
      if (kind != null && kind.isNotEmpty) 'kind': kind,
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
    };
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections')
        .replace(queryParameters: params);
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['items'];
    if (raw is! List) return const <UserCollectionItem>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(UserCollectionItem.fromJson)
        .toList(growable: false);
  }

  @override
  Future<UserCollectionItem> createMyCollection(
    ConnectionProfile profile, {
    required String kind,
    String? title,
    String excerpt = '',
    String note = '',
    String? mediaHash,
    String? sourceEventId,
    String? sourceSessionId,
    String? sourceHubItemId,
    String? sourceAuthor,
    int? sourceCreatedAt,
    List<String> tags = const <String>[],
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'kind': kind,
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        'excerpt': excerpt,
        'note': note,
        if (mediaHash != null && mediaHash.isNotEmpty) 'mediaHash': mediaHash,
        if (sourceEventId != null && sourceEventId.isNotEmpty) 'sourceEventId': sourceEventId,
        if (sourceSessionId != null && sourceSessionId.isNotEmpty) 'sourceSessionId': sourceSessionId,
        if (sourceHubItemId != null && sourceHubItemId.isNotEmpty) 'sourceHubItemId': sourceHubItemId,
        if (sourceAuthor != null && sourceAuthor.isNotEmpty) 'sourceAuthor': sourceAuthor,
        if (sourceCreatedAt != null) 'sourceCreatedAt': sourceCreatedAt,
        if (tags.isNotEmpty) 'tags': tags,
      },
    );
    final raw = json['item'];
    return UserCollectionItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserCollectionItem> updateMyCollection(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? note,
    List<String>? tags,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections/${Uri.encodeComponent(id)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null) 'title': title,
        if (note != null) 'note': note,
        if (tags != null) 'tags': tags,
      },
    );
    final raw = json['item'];
    return UserCollectionItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteMyCollection(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections/${Uri.encodeComponent(id)}',
    );
    await _requestJson(method: 'DELETE', uri: uri, bearerToken: profile.token);
  }

  @override
  Future<List<ResidentDrawerEntrySummary>> listResidentDrawer(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/resident');
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['items'];
    if (raw is! List) return const <ResidentDrawerEntrySummary>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(ResidentDrawerEntrySummary.fromJson)
        .toList(growable: false);
  }

  @override
  Future<DrawerRequestsBundle> listDrawerRequests(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests');
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return DrawerRequestsBundle.fromJson(json);
  }

  @override
  Future<DrawerAccessRequestItem> requestResidentDrawerEntry(
    ConnectionProfile profile, {
    required String targetPath,
    String reason = '',
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'targetPath': targetPath,
        if (reason.trim().isNotEmpty) 'reason': reason.trim(),
      },
    );
    final raw = json['request'];
    return DrawerAccessRequestItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DrawerAccessRequestItem> decideIncomingDrawerRequest(
    ConnectionProfile profile,
    String requestId, {
    required String decision,
    String replyNote = '',
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests/${Uri.encodeComponent(requestId)}/decide',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'decision': decision,
        if (replyNote.trim().isNotEmpty) 'replyNote': replyNote.trim(),
      },
    );
    final raw = json['request'];
    return DrawerAccessRequestItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DrawerAccessRequestItem> cancelOutgoingDrawerRequest(
    ConnectionProfile profile,
    String requestId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests/${Uri.encodeComponent(requestId)}/cancel',
    );
    final json = await _requestJson(method: 'POST', uri: uri, bearerToken: profile.token);
    final raw = json['request'];
    return DrawerAccessRequestItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }
}
