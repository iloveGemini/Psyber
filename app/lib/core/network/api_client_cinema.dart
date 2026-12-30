part of 'api_client.dart';

mixin _HttpCinemaApiMixin on _HttpPsyberApiBase {
  @override
  Future<ActivitySessionView?> getActiveActivity(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities?probe=0');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      final raw = json['activeSession'];
      if (raw is Map<String, dynamic>) {
        return ActivitySessionView.fromJson(raw);
      }
      return null;
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return null;
      rethrow;
    }
  }

  @override
  Future<CinemaBridgeInfo?> getCinemaBridgeStatus(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      final rawCinema = json['cinema'];
      if (rawCinema is Map<String, dynamic>) {
        return CinemaBridgeInfo.fromJson(rawCinema);
      }
      return null;
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return null;
      rethrow;
    }
  }

  @override
  Future<CinemaStartResult> startCinemaActivity(
    ConnectionProfile profile, {
    String? title,
    String mode = 'together',
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/start',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        if (mode == 'solo' || mode == 'together') 'mode': mode,
      },
      // 自动拉起本地采集服务并等待就绪可能需要数秒，放宽超时避免提前报错
      timeout: const Duration(seconds: 35),
    );
    final raw = json['session'];
    if (raw is Map<String, dynamic>) {
      final rawBridge = json['bridge'];
      return CinemaStartResult(
        session: ActivitySessionView.fromJson(raw),
        bridge: rawBridge is Map<String, dynamic>
            ? CinemaBridgeInfo.fromJson(rawBridge)
            : null,
      );
    }
    throw const ApiException(
      statusCode: 500,
      code: 'INVALID_RESPONSE',
      message: '启动伴看返回格式异常',
    );
  }

  @override
  Future<ActivitySessionView> setCinemaWatchMode(
    ConnectionProfile profile,
    String mode, {
    String? sessionId,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/watch-mode',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'mode': mode,
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
      },
    );
    final raw = json['session'];
    if (raw is Map<String, dynamic>) {
      return ActivitySessionView.fromJson(raw);
    }
    throw const ApiException(
      statusCode: 500,
      code: 'INVALID_RESPONSE',
      message: '切换观影模式返回格式异常',
    );
  }

  @override
  Future<CinemaWindowList> listCinemaWindows(ConnectionProfile profile) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/windows',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return CinemaWindowList.fromJson(json);
  }

  @override
  Future<void> selectCinemaWindow(ConnectionProfile profile, int windowId) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/window',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'windowId': windowId},
    );
  }

  @override
  Future<void> setCinemaMode(ConnectionProfile profile, String mode) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/mode',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'mode': mode},
    );
  }

  @override
  Future<void> setCinemaOverlayMode(
    ConnectionProfile profile, {
    required bool enabled,
    String? sessionId,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/overlay',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'enabled': enabled,
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
      },
    );
  }

  @override
  Future<void> endCinemaActivity(
    ConnectionProfile profile, {
    String? sessionId,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/end',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
        'reason': 'user_ended',
      },
    );
  }

  @override
  Future<CinemaCharactersSnapshot> listCinemaCharacters(
    ConnectionProfile profile, {
    String? drama,
  }) async {
    final query = (drama != null && drama.trim().isNotEmpty)
        ? '?drama=${Uri.encodeQueryComponent(drama.trim())}'
        : '';
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/characters$query',
    );
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      return CinemaCharactersSnapshot.fromJson(json);
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) {
        return const CinemaCharactersSnapshot(
          drama: '',
          characters: <CinemaCharacterItem>[],
          proposals: <CinemaCharacterProposal>[],
        );
      }
      rethrow;
    }
  }

  @override
  Future<void> deleteCinemaCharacter(
    ConnectionProfile profile,
    String name, {
    String? drama,
  }) async {
    final query = (drama != null && drama.trim().isNotEmpty)
        ? '?drama=${Uri.encodeQueryComponent(drama.trim())}'
        : '';
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/characters/${Uri.encodeComponent(name)}$query',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<List<CinemaCharacterProposal>> decideCinemaProposal(
    ConnectionProfile profile,
    String proposalId, {
    required String action,
    String? name,
    String? aliases,
    String? visualTraits,
    String? currentOutfit,
    String? speechRelations,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/proposals/${Uri.encodeComponent(proposalId)}/decide',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'action': action,
        if (name != null) 'name': name,
        if (aliases != null) 'aliases': aliases,
        if (visualTraits != null) 'visual_traits': visualTraits,
        if (currentOutfit != null) 'current_outfit': currentOutfit,
        if (speechRelations != null) 'speech_relations': speechRelations,
      },
    );
    final raw = json['proposals'];
    if (raw is! List<dynamic>) return const <CinemaCharacterProposal>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(CinemaCharacterProposal.fromJson)
        .where((p) => p.id.isNotEmpty)
        .toList(growable: false);
  }

  @override
  Future<CinemaCastCandidatesResponse> fetchCinemaCastCandidates(
    ConnectionProfile profile, {
    String? drama,
    String? query,
    int? tmdbId,
    String? mediaType,
    int limit = 20,
  }) async {
    final qp = <String, String>{
      if (drama != null && drama.trim().isNotEmpty) 'drama': drama.trim(),
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
      if (tmdbId != null && tmdbId > 0) 'tmdbId': '$tmdbId',
      if (mediaType != null && mediaType.trim().isNotEmpty) 'mediaType': mediaType.trim(),
      'limit': '$limit',
    };
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/cast/candidates',
    ).replace(queryParameters: qp);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 20),
    );
    return CinemaCastCandidatesResponse.fromJson(json);
  }

  @override
  Future<CinemaBindResult> bindCinemaTmdb(
    ConnectionProfile profile, {
    required int tmdbId,
    required String mediaType,
    String? sourceAlias,
    String? titleHint,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/bind',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, dynamic>{
        'tmdbId': tmdbId,
        'mediaType': mediaType,
        if (sourceAlias != null && sourceAlias.trim().isNotEmpty)
          'sourceAlias': sourceAlias.trim(),
        if (titleHint != null && titleHint.trim().isNotEmpty)
          'titleHint': titleHint.trim(),
      },
      timeout: const Duration(seconds: 25),
    );
    return CinemaBindResult.fromJson(json);
  }

  @override
  Future<CinemaCastImportResult> importCinemaCast(
    ConnectionProfile profile, {
    String? drama,
    bool overwriteAvatar = false,
    int? bindTmdbId,
    String? bindMediaType,
    String? bindSourceAlias,
    String? bindTitleHint,
    required List<CinemaCastImportItem> items,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/cast/import',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, dynamic>{
        if (drama != null && drama.trim().isNotEmpty) 'drama': drama.trim(),
        'overwriteAvatar': overwriteAvatar,
        if (bindTmdbId != null && bindTmdbId > 0 && bindMediaType != null && bindMediaType.isNotEmpty)
          'bindTmdb': <String, dynamic>{
            'tmdbId': bindTmdbId,
            'mediaType': bindMediaType,
            if (bindSourceAlias != null && bindSourceAlias.trim().isNotEmpty)
              'sourceAlias': bindSourceAlias.trim(),
            if (bindTitleHint != null && bindTitleHint.trim().isNotEmpty)
              'titleHint': bindTitleHint.trim(),
          },
        'items': items.map((e) => e.toJson()).toList(growable: false),
      },
      timeout: const Duration(seconds: 40),
    );
    return CinemaCastImportResult.fromJson(json);
  }

  @override
  Future<PendingCinemaAudioDraft> captureCinemaAudioClip(
    ConnectionProfile profile, {
    int durationSec = 15,
    double secondsAgo = 0,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/audio-clip',
    );
    final res = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, dynamic>{
        'durationSec': durationSec,
        if (secondsAgo > 0) 'secondsAgo': secondsAgo,
      },
    );
    final hash = (res['hash'] as String? ?? '').trim();
    final url = (res['url'] as String? ?? '').trim();
    final dur = (res['durationSec'] as num?)?.toDouble() ?? durationSec.toDouble();
    final mime = (res['mimeType'] as String? ?? 'audio/mp4').trim();
    final src = (res['source'] as String? ?? 'system_audio').trim();
    if (hash.isEmpty) {
      throw const ApiException(
        statusCode: 500,
        code: 'EMPTY_AUDIO_CLIP',
        message: '未能获取到有效的伴看音频片段',
      );
    }
    return PendingCinemaAudioDraft(
      mediaHash: hash,
      url: url,
      durationSec: dur > 0 ? dur : durationSec.toDouble(),
      mimeType: mime.isNotEmpty ? mime : 'audio/mp4',
      source: src.isNotEmpty ? src : 'system_audio',
      label: '伴看剧声',
    );
  }

  @override
  Future<WebcamWindowState> getWebcamWindow(ConnectionProfile profile) async {
    final base = HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl);
    final map = await _requestJson(
      method: 'GET',
      uri: Uri.parse('$base/api/v1/webcams/window'),
      bearerToken: profile.token,
    );
    return WebcamWindowState.fromJson(map);
  }

  @override
  Future<WebcamWindowState> openWebcamWindow(
    ConnectionProfile profile, {
    String? webcamId,
    String? country,
    String? category,
    double? lat,
    double? lng,
    int? radiusKm,
  }) async {
    final base = HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl);
    final body = <String, dynamic>{
      if (webcamId != null && webcamId.trim().isNotEmpty)
        'webcamId': webcamId.trim(),
      if (country != null && country.trim().isNotEmpty)
        'country': country.trim(),
      if (category != null && category.trim().isNotEmpty)
        'category': category.trim(),
      if (lat != null && lng != null)
        'near': <String, dynamic>{
          'lat': lat,
          'lng': lng,
          if (radiusKm != null) 'radiusKm': radiusKm,
        },
    };
    final map = await _requestJson(
      method: 'POST',
      uri: Uri.parse('$base/api/v1/webcams/window/open'),
      bearerToken: profile.token,
      body: body,
      timeout: const Duration(seconds: 30),
    );
    return WebcamWindowState.fromJson(map);
  }

  @override
  Future<WebcamSnapshotResult> snapshotWebcamToMedia(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    final base = HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl);
    final encodedId = Uri.encodeComponent(webcamId.trim());
    final map = await _requestJson(
      method: 'POST',
      uri: Uri.parse('$base/api/v1/webcams/$encodedId/snapshot'),
      bearerToken: profile.token,
      timeout: const Duration(seconds: 30),
    );
    return WebcamSnapshotResult.fromJson(map);
  }

  @override
  Future<List<WebcamFavoriteItem>> addWebcamFavorite(
    ConnectionProfile profile, {
    required String webcamId,
    String? title,
    String? location,
    String? detailUrl,
  }) async {
    final base = HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl);
    final map = await _requestJson(
      method: 'POST',
      uri: Uri.parse('$base/api/v1/webcams/favorites'),
      bearerToken: profile.token,
      body: <String, dynamic>{
        'webcamId': webcamId.trim(),
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        if (location != null && location.trim().isNotEmpty)
          'location': location.trim(),
        if (detailUrl != null && detailUrl.trim().isNotEmpty)
          'detailUrl': detailUrl.trim(),
      },
    );
    final raw = map['favorites'];
    return raw is List
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(WebcamFavoriteItem.fromJson)
            .toList()
        : const <WebcamFavoriteItem>[];
  }

  @override
  Future<List<WebcamFavoriteItem>> removeWebcamFavorite(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    final base = HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl);
    final encodedId = Uri.encodeComponent(webcamId.trim());
    final map = await _requestJson(
      method: 'DELETE',
      uri: Uri.parse('$base/api/v1/webcams/favorites/$encodedId'),
      bearerToken: profile.token,
    );
    final raw = map['favorites'];
    return raw is List
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(WebcamFavoriteItem.fromJson)
            .toList()
        : const <WebcamFavoriteItem>[];
  }
}
