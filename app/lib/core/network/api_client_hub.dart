part of 'api_client.dart';

mixin _HttpHubApiMixin on _HttpPsyberApiBase {
  @override
  Future<List<HubItemSummary>> listHubItems(
    ConnectionProfile profile, {
    String kind = 'screen',
    String? status,
    String? actor,
    String? query,
    int? limit,
  }) async {
    final qp = <String, String>{
      'kind': kind,
      if (status != null && status.isNotEmpty) 'status': status,
      if (actor != null && actor.isNotEmpty) 'actor': actor,
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
      if (limit != null && limit > 0) 'limit': '$limit',
    };
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items')
        .replace(queryParameters: qp);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    if (raw is! List<dynamic>) return const <HubItemSummary>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(HubItemSummary.fromJson)
        .toList(growable: false);
  }

  @override
  Future<HubItemSummary> createHubItem(
    ConnectionProfile profile, {
    String kind = 'screen',
    required String title,
    String? status,
    int? tmdbId,
    String? mediaType,
    String? musicType,
    String? neteaseId,
    bool isCustomPlaylist = false,
    String? creator,
    int? year,
    String? overview,
    List<String>? tags,
    String? isbn,
    String? publisher,
    String? albumName,
    int? durationSec,
    String? coverUrl,
    List<HubMusicTrackEntry>? tracks,
    bool autoEnrich = true,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'kind': kind,
        'title': title.trim(),
        if (status != null && status.isNotEmpty) 'status': status,
        if (tmdbId != null) 'tmdbId': tmdbId,
        if (mediaType != null && mediaType.isNotEmpty) 'mediaType': mediaType,
        if (musicType != null && musicType.isNotEmpty) 'musicType': musicType,
        if (neteaseId != null && neteaseId.isNotEmpty) 'neteaseId': neteaseId,
        if (isCustomPlaylist) 'isCustomPlaylist': true,
        if (creator != null && creator.trim().isNotEmpty) 'creator': creator.trim(),
        if (year != null) 'year': year,
        if (overview != null && overview.trim().isNotEmpty) 'overview': overview.trim(),
        if (tags != null && tags.isNotEmpty) 'tags': tags,
        if (isbn != null && isbn.trim().isNotEmpty) 'isbn': isbn.trim(),
        if (publisher != null && publisher.trim().isNotEmpty) 'publisher': publisher.trim(),
        if (albumName != null && albumName.trim().isNotEmpty) 'albumName': albumName.trim(),
        if (durationSec != null && durationSec > 0) 'durationSec': durationSec,
        if (coverUrl != null && coverUrl.trim().isNotEmpty) 'coverUrl': coverUrl.trim(),
        if (tracks != null) 'tracks': tracks.map((t) => t.toJson()).toList(growable: false),
        'autoEnrich': autoEnrich,
      },
    );
    return HubItemSummary.fromJson(json);
  }

  @override
  Future<HubItemDetail> getHubItemDetail(
    ConnectionProfile profile,
    String itemId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubItemDetail.fromJson(json);
  }

  @override
  Future<HubItemRecord> patchHubItem(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['item'];
    return HubItemRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteHubItem(ConnectionProfile profile, String itemId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<HubMergeResult> mergeHubItems(
    ConnectionProfile profile,
    String targetItemId, {
    required String sourceItemId,
    bool? preferSourceWatchSource,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(targetItemId)}/merge',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'sourceItemId': sourceItemId,
        if (preferSourceWatchSource != null)
          'preferSourceWatchSource': preferSourceWatchSource,
      },
    );
    return HubMergeResult.fromJson(json);
  }

  @override
  Future<HubItemRecord?> enrichHubItem(
    ConnectionProfile profile,
    String itemId, {
    int? tmdbId,
    String? mediaType,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/enrich',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (tmdbId != null) 'tmdbId': tmdbId,
        if (mediaType != null && mediaType.isNotEmpty) 'mediaType': mediaType,
      },
    );
    final raw = json['item'];
    return raw is Map<String, dynamic> ? HubItemRecord.fromJson(raw) : null;
  }

  @override
  Future<List<TmdbSearchCandidate>> searchHubTmdb(
    ConnectionProfile profile,
    String query,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/tmdb/search')
        .replace(queryParameters: <String, String>{'q': query.trim()});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['candidates'];
    if (raw is! List<dynamic>) return const <TmdbSearchCandidate>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(TmdbSearchCandidate.fromJson)
        .toList(growable: false);
  }

  @override
  Future<List<HubMusicSearchCandidate>> searchHubMusic(
    ConnectionProfile profile,
    String query, {
    String type = 'track',
    int limit = 15,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/music/search')
        .replace(queryParameters: <String, String>{
      'q': query.trim(),
      'type': type,
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['candidates'];
    if (raw is! List<dynamic>) return const <HubMusicSearchCandidate>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(HubMusicSearchCandidate.fromJson)
        .toList(growable: false);
  }

  @override
  Future<List<MusicPlaylistSummaryView>> listHubNeteasePlaylists(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/music/netease-playlists',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    if (raw is! List<dynamic>) return const <MusicPlaylistSummaryView>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(MusicPlaylistSummaryView.fromJson)
        .toList(growable: false);
  }

  @override
  Future<MusicPlaybackStateView> playHubMusicItem(
    ConnectionProfile profile,
    String itemId, {
    String? trackId,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/play',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (trackId != null && trackId.isNotEmpty) 'trackId': trackId,
      },
    );
    final rawState = json['state'];
    return MusicPlaybackStateView.fromJson(
      rawState is Map<String, dynamic> ? rawState : const <String, dynamic>{},
    );
  }

  @override
  Future<HubMusicLyricsView> getHubMusicLyrics(
    ConnectionProfile profile,
    String itemId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/lyrics',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubMusicLyricsView.fromJson(json);
  }

  @override
  Future<HubItemRecord> addHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId, {
    required String neteaseId,
    String? title,
    String? artist,
    String? album,
    int? durationSec,
    String? coverUrl,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/tracks',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'neteaseId': neteaseId.trim(),
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        if (artist != null && artist.trim().isNotEmpty) 'artist': artist.trim(),
        if (album != null && album.trim().isNotEmpty) 'album': album.trim(),
        if (durationSec != null && durationSec > 0) 'durationSec': durationSec,
        if (coverUrl != null && coverUrl.trim().isNotEmpty) 'coverUrl': coverUrl.trim(),
      },
    );
    final raw = json['item'];
    return HubItemRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubItemRecord> removeHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId,
    String trackId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/tracks/${Uri.encodeComponent(trackId)}',
    );
    final json = await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['item'];
    return HubItemRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<bool> getHubTmdbKeyConfigured(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/tmdb-key');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return json['configured'] == true;
  }

  @override
  Future<bool> setHubTmdbKey(ConnectionProfile profile, String? key) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/tmdb-key');
    final json = await _requestJson(
      method: 'PUT',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{'key': key},
    );
    return json['configured'] == true;
  }

  @override
  Future<HubOpenListConfig> getHubOpenListConfig(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/config');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubOpenListConfig.fromJson(json);
  }

  @override
  Future<HubOpenListConfig> updateHubOpenListConfig(
    ConnectionProfile profile,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/config');
    final json = await _requestJson(
      method: 'PUT',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    return HubOpenListConfig.fromJson(json);
  }

  @override
  Future<HubOpenListTestResult> testHubOpenListConnection(
    ConnectionProfile profile, {
    Map<String, Object?>? draft,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/test');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: draft ?? const <String, Object?>{},
    );
    return HubOpenListTestResult.fromJson(json);
  }

  @override
  Future<HubOpenListBrowseResult> browseHubOpenList(
    ConnectionProfile profile, {
    String? path,
    bool refresh = false,
  }) async {
    final base = '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/list';
    final uri = Uri.parse(base).replace(
      queryParameters: <String, String>{
        if (path != null && path.trim().isNotEmpty) 'path': path.trim(),
        if (refresh) 'refresh': '1',
      },
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubOpenListBrowseResult.fromJson(json);
  }

  @override
  Future<HubOpenListImportResult> importFromHubOpenList(
    ConnectionProfile profile,
    Map<String, Object?> payload,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/import');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
      // 30 部影片含 TMDB 详情、主演中文名补查与海报下载时易超 90s，放宽到 180s
      timeout: const Duration(seconds: 180),
    );
    return HubOpenListImportResult.fromJson(json);
  }

  @override
  Future<HubOpenListPlayback> resolveHubOpenListPlayback(
    ConnectionProfile profile, {
    String? itemId,
    String? path,
    bool? isDir,
    String? episodePath,
    int? season,
    int? episode,
    bool? recordLastFile,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/resolve');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (itemId != null && itemId.trim().isNotEmpty) 'itemId': itemId.trim(),
        if (path != null && path.trim().isNotEmpty) 'path': path.trim(),
        if (isDir != null) 'isDir': isDir,
        if (episodePath != null && episodePath.trim().isNotEmpty) 'episodePath': episodePath.trim(),
        if (season != null) 'season': season,
        if (episode != null) 'episode': episode,
        if (recordLastFile != null) 'recordLastFile': recordLastFile,
      },
    );
    return HubOpenListPlayback.fromJson(json);
  }

  @override
  Future<HubParticipantRecord> updateHubUserParticipant(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/participants/user',
    );
    final json = await _requestJson(
      method: 'PUT',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['participant'];
    return HubParticipantRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubNoteView> addHubNote(
    ConnectionProfile profile,
    String itemId, {
    required String body,
    String noteType = 'note',
    String? quoteText,
    int? season,
    int? episode,
    int? chapter,
    int? para,
    String? anchorLabel,
    bool? spoilerGuard,
    String? replyToNoteId,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'body': body,
        'noteType': noteType,
        if (quoteText != null && quoteText.trim().isNotEmpty) 'quoteText': quoteText.trim(),
        if (season != null) 'season': season,
        if (episode != null) 'episode': episode,
        if (chapter != null) 'chapter': chapter,
        if (para != null) 'para': para,
        if (anchorLabel != null && anchorLabel.trim().isNotEmpty) 'anchorLabel': anchorLabel.trim(),
        if (spoilerGuard != null) 'spoilerGuard': spoilerGuard,
        if (replyToNoteId != null && replyToNoteId.trim().isNotEmpty)
          'replyToNoteId': replyToNoteId.trim(),
      },
    );
    final raw = json['note'];
    return HubNoteView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubNoteView> updateHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes/${Uri.encodeComponent(noteId)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['note'];
    return HubNoteView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes/${Uri.encodeComponent(noteId)}',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<HubNoteView> openHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes/${Uri.encodeComponent(noteId)}/open',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['note'];
    return HubNoteView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubPlotEntryView> revealHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/plots/${Uri.encodeComponent(plotId)}/reveal',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['plot'];
    return HubPlotEntryView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubPlotEntryView> resynthesizeHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/plots/${Uri.encodeComponent(plotId)}/resynthesize',
    );
    // 摘要模型含 1 次短退避重试，给足 120s 防止客户端提前超时中断
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 120),
    );
    final raw = json['plot'];
    return HubPlotEntryView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/plots/${Uri.encodeComponent(plotId)}',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<HubItemSummary> importHubBook(
    ConnectionProfile profile, {
    List<int>? bytes,
    String? filename,
    String? localFilePath,
    String? itemId,
    String? title,
    String? creator,
    String? status,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/book/import');
    if (bytes == null) {
      final json = await _requestJson(
        method: 'POST',
        uri: uri,
        bearerToken: profile.token,
        timeout: const Duration(seconds: 60),
        body: <String, Object?>{
          if (localFilePath != null && localFilePath.trim().isNotEmpty)
            'localFilePath': localFilePath.trim(),
          if (itemId != null && itemId.trim().isNotEmpty) 'itemId': itemId.trim(),
          if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
          if (creator != null && creator.trim().isNotEmpty) 'creator': creator.trim(),
          if (status != null && status.trim().isNotEmpty) 'status': status.trim(),
        },
      );
      return HubItemSummary.fromJson(json);
    }

    final boundary = '----psyberbook${DateTime.now().microsecondsSinceEpoch}';
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      void addField(String name, String? val) {
        if (val == null || val.trim().isEmpty) return;
        req.add(utf8.encode(
          '--$boundary\r\n'
          'Content-Disposition: form-data; name="$name"\r\n\r\n'
          '${val.trim()}\r\n',
        ));
      }

      addField('itemId', itemId);
      addField('title', title);
      addField('creator', creator);
      addField('status', status);

      final safeName = (filename ?? 'book.epub').replaceAll('"', '_');
      req.add(utf8.encode(
        '--$boundary\r\n'
        'Content-Disposition: form-data; name="file"; filename="$safeName"\r\n'
        'Content-Type: application/octet-stream\r\n\r\n',
      ));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));

      final res = await req.close().timeout(const Duration(seconds: 60));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 60));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '导入电子书失败（HTTP ${res.statusCode}）',
        );
      }
      return HubItemSummary.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<HubItemRecord> uploadHubItemCover(
    ConnectionProfile profile,
    String itemId, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final boundary = '----psybercover${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/cover',
    );
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final safeName = filename.replaceAll('"', '_');
      req.add(utf8.encode(
        '--$boundary\r\n'
        'Content-Disposition: form-data; name="file"; filename="$safeName"\r\n'
        'Content-Type: $mimeType\r\n\r\n',
      ));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));
      final res = await req.close().timeout(const Duration(seconds: 30));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 30));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '上传封面失败（HTTP ${res.statusCode}）',
        );
      }
      final raw = map['item'];
      return HubItemRecord.fromJson(
        raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
      );
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<HubBookTocView> getHubBookToc(ConnectionProfile profile, String itemId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/toc',
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return HubBookTocView.fromJson(json);
  }

  @override
  Future<HubBookChapterDetail> getHubBookChapter(
    ConnectionProfile profile,
    String itemId,
    int chapterIndex,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/chapters/$chapterIndex',
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return HubBookChapterDetail.fromJson(json);
  }

  @override
  Future<HubBookSearchResult> searchHubBook(
    ConnectionProfile profile,
    String itemId,
    String query, {
    int limit = 50,
  }) async {
    final base = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/search',
    );
    final uri = base.replace(
      queryParameters: <String, String>{
        'q': query.trim(),
        'limit': '$limit',
      },
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return HubBookSearchResult.fromJson(json);
  }

  @override
  Future<HubBookTocView> reindexHubBook(ConnectionProfile profile, String itemId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/reindex',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 60),
    );
    return HubBookTocView.fromJson(json);
  }

  @override
  Future<ActivitySessionView> startReadingActivity(
    ConnectionProfile profile, {
    required String itemId,
    int? chapterIndex,
    int? paraIndex,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/reading/start');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'itemId': itemId,
        if (chapterIndex != null) 'chapterIndex': chapterIndex,
        if (paraIndex != null) 'paraIndex': paraIndex,
      },
    );
    final raw = json['session'];
    return ActivitySessionView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<ActivitySessionView> updateReadingViewport(
    ConnectionProfile profile, {
    required String itemId,
    required int chapterIndex,
    required int paraIndex,
    bool syncProgress = true,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/reading/viewport');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'itemId': itemId,
        'chapterIndex': chapterIndex,
        'paraIndex': paraIndex,
        'syncProgress': syncProgress,
      },
    );
    final raw = json['session'];
    return ActivitySessionView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> endReadingActivity(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/reading/end');
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  // ==================== Spec 09：共享书桌与双向对称抽屉 ====================
}
