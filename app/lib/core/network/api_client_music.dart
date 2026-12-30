part of 'api_client.dart';

mixin _HttpMusicApiMixin on _HttpPsyberApiBase {
  @override
  Future<MusicOverviewView> getMusicState(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/state');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicOverviewView.fromJson(json);
  }

  @override
  Future<MusicPlaybackStateView> updateMusicState(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/state');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['state'];
    return raw is Map<String, dynamic>
        ? MusicPlaybackStateView.fromJson(raw)
        : const MusicPlaybackStateView();
  }

  @override
  Future<MusicPlaybackStateView> enqueueMusicRelayNext(
    ConnectionProfile profile, {
    required MusicTrackView track,
    String? note,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/relay/next');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'track': track.toJson(),
        if (note != null && note.trim().isNotEmpty) 'note': note.trim(),
      },
    );
    final raw = json['state'];
    return raw is Map<String, dynamic>
        ? MusicPlaybackStateView.fromJson(raw)
        : const MusicPlaybackStateView();
  }

  @override
  Future<List<MusicTrackView>> searchMusic(
    ConnectionProfile profile, {
    required String query,
    String source = 'all',
    int limit = 15,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search')
        .replace(queryParameters: {
      'q': query,
      'source': source,
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<MusicTrackView> parseMusicTrack(
    ConnectionProfile profile,
    String trackId,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/parse')
        .replace(queryParameters: {'id': trackId});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['track'];
    if (raw is Map<String, dynamic>) {
      return MusicTrackView.fromJson(raw);
    }
    throw const ApiException(
        statusCode: 404, code: 'NOT_FOUND', message: '未找到曲目流地址');
  }

  @override
  Future<List<MusicPlaylistSummaryView>> getMusicPlaylists(
    ConnectionProfile profile, {
    String source = 'netease',
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/playlists')
        .replace(queryParameters: {'source': source});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicPlaylistSummaryView.fromJson)
            .toList(growable: false)
        : const <MusicPlaylistSummaryView>[];
  }

  @override
  Future<List<MusicTrackView>> getMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final page = await getMusicPlaylistTracksPage(
      profile,
      playlistId,
      limit: limit,
      offset: offset,
    );
    return page.tracks;
  }

  @override
  Future<MusicPlaylistTracksPageView> getMusicPlaylistTracksPage(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final encodedId = Uri.encodeComponent(playlistId);
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/playlists/$encodedId/tracks',
    ).replace(queryParameters: {'limit': '$limit', 'offset': '$offset'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    final tracks = raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
    final total = (json['total'] as num?)?.toInt();
    final hasMore = json['hasMore'] == true;
    return MusicPlaylistTracksPageView(
      tracks: tracks,
      total: total,
      limit: (json['limit'] as num?)?.toInt() ?? limit,
      offset: (json['offset'] as num?)?.toInt() ?? offset,
      hasMore: hasMore,
    );
  }

  @override
  Future<List<MusicSearchPlaylistView>> searchMusicPlaylists(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search')
        .replace(queryParameters: {
      'q': query,
      'type': 'playlist',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicSearchPlaylistView.fromJson)
            .toList(growable: false)
        : const <MusicSearchPlaylistView>[];
  }

  @override
  Future<List<MusicSearchAlbumView>> searchMusicAlbums(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search')
        .replace(queryParameters: {
      'q': query,
      'type': 'album',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['albums'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicSearchAlbumView.fromJson)
            .toList(growable: false)
        : const <MusicSearchAlbumView>[];
  }

  @override
  Future<MusicAlbumDetailView> getMusicAlbumDetail(
    ConnectionProfile profile,
    String albumId,
  ) async {
    final encodedId = Uri.encodeComponent(albumId);
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/albums/$encodedId',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['album'];
    if (raw is Map<String, dynamic>) {
      return MusicAlbumDetailView.fromJson(raw);
    }
    throw const ApiException(
      statusCode: 404,
      code: 'NOT_FOUND',
      message: '未找到该专辑',
    );
  }

  @override
  Future<List<MusicRecentSongItemView>> getMusicRecentSongs(
    ConnectionProfile profile, {
    int limit = 50,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/recent')
        .replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicRecentSongItemView.fromJson)
            .toList(growable: false)
        : const <MusicRecentSongItemView>[];
  }

  @override
  Future<MusicCommentsPageView> getMusicComments(
    ConnectionProfile profile, {
    required String id,
    String resourceType = 'song',
    String sort = 'hot',
    int pageNo = 1,
    int pageSize = 20,
    String? cursor,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/comments')
        .replace(queryParameters: {
      'id': id,
      'resourceType': resourceType,
      'sort': sort,
      'pageNo': '$pageNo',
      'pageSize': '$pageSize',
      if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicCommentsPageView.fromJson(json);
  }

  @override
  Future<MusicCommentFloorPageView> getMusicCommentFloor(
    ConnectionProfile profile, {
    required String parentCommentId,
    required String id,
    String resourceType = 'song',
    int limit = 20,
    int time = -1,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/comments/floor')
        .replace(queryParameters: {
      'parentCommentId': parentCommentId,
      'id': id,
      'resourceType': resourceType,
      'limit': '$limit',
      'time': '$time',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicCommentFloorPageView.fromJson(json);
  }

  @override
  Future<bool> toggleMusicCommentLike(
    ConnectionProfile profile, {
    required String id,
    String resourceType = 'song',
    required String commentId,
    required bool like,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/comments/like');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'id': id,
        'resourceType': resourceType,
        'commentId': commentId,
        'like': like,
      },
    );
    return json['ok'] == true;
  }

  @override
  Future<List<MusicTrackView>> getMusicRecommend(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/recommend');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<List<MusicTrackView>> getMusicFm(
    ConnectionProfile profile, {
    List<String> excludeIds = const <String>[],
  }) async {
    final base = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/fm');
    final cleaned = excludeIds
        .map((id) => id.trim())
        .where((id) => id.isNotEmpty)
        .take(50)
        .toList(growable: false);
    final uri = cleaned.isEmpty
        ? base
        : base.replace(queryParameters: {'exclude': cleaned.join(',')});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<bool> trashMusicFmTrack(ConnectionProfile profile, String trackId) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/fm/trash');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'id': trackId},
    );
    return json['ok'] == true;
  }

  @override
  Future<List<MusicTrackView>> getMusicIntelligence(
    ConnectionProfile profile, {
    required String trackId,
    required String playlistId,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/intelligence')
        .replace(queryParameters: {'id': trackId, 'pid': playlistId});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<List<String>> getMusicLikes(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/like');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['ids'];
    return raw is List<dynamic>
        ? raw.whereType<String>().toList(growable: false)
        : const <String>[];
  }

  @override
  Future<bool> toggleMusicLike(
    ConnectionProfile profile, {
    required String trackId,
    required bool like,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/like');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'id': trackId, 'like': like},
    );
    return json['ok'] == true;
  }

  @override
  Future<MusicQrView> createMusicQrLogin(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/auth/qr');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicQrView.fromJson(json);
  }

  @override
  Future<MusicQrCheckView> checkMusicQrLogin(
    ConnectionProfile profile,
    String unikey,
  ) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/auth/qr/check')
        .replace(queryParameters: {'key': unikey});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicQrCheckView.fromJson(json);
  }

  @override
  Future<NeteaseAuthStatusView> logoutMusicNetease(ConnectionProfile profile) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/auth/logout');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['auth'];
    return raw is Map<String, dynamic>
        ? NeteaseAuthStatusView.fromJson(raw)
        : const NeteaseAuthStatusView();
  }

  @override
  Future<MusicHandoversPageView> getMusicHandovers(
    ConnectionProfile profile, {
    String status = 'pending',
    int limit = 20,
  }) async {
    final uri = Uri.parse('${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/handovers')
        .replace(queryParameters: {'status': status, 'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicHandoversPageView.fromJson(json);
  }

  @override
  Future<MusicHandoverView?> actOnMusicHandover(
    ConnectionProfile profile,
    String handoverId, {
    required String action,
  }) async {
    final encodedId = Uri.encodeComponent(handoverId);
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/handovers/$encodedId/action',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'action': action},
    );
    final raw = json['handover'];
    return raw is Map<String, dynamic> ? MusicHandoverView.fromJson(raw) : null;
  }

  @override
  Future<ResidentMusicOverviewView> getResidentMusicState(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/state',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return ResidentMusicOverviewView.fromJson(json);
  }

  @override
  Future<List<ResidentMusicLikeView>> getResidentMusicLikes(
    ConnectionProfile profile, {
    int limit = 100,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/likes',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentMusicLikeView.fromJson)
            .where((e) => e.trackId.isNotEmpty)
            .toList(growable: false)
        : const <ResidentMusicLikeView>[];
  }

  @override
  Future<List<ResidentMusicPlaylistView>> getResidentMusicPlaylists(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/playlists',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentMusicPlaylistView.fromJson)
            .where((e) => e.id.isNotEmpty)
            .toList(growable: false)
        : const <ResidentMusicPlaylistView>[];
  }

  @override
  Future<ResidentMusicPlaylistTracksPageView> getResidentMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final encodedId = Uri.encodeComponent(playlistId);
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/playlists/$encodedId/tracks',
    ).replace(queryParameters: {'limit': '$limit', 'offset': '$offset'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return ResidentMusicPlaylistTracksPageView.fromJson(json);
  }

  @override
  Future<List<ResidentPodcastSubView>> getResidentPodcastSubs(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/podcasts',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentPodcastSubView.fromJson)
            .where((e) => e.radioId.isNotEmpty)
            .toList(growable: false)
        : const <ResidentPodcastSubView>[];
  }

  @override
  Future<List<ResidentMusicHistoryItemView>> getResidentMusicHistory(
    ConnectionProfile profile, {
    int limit = 50,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/history',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentMusicHistoryItemView.fromJson)
            .where((e) => e.trackId.isNotEmpty)
            .toList(growable: false)
        : const <ResidentMusicHistoryItemView>[];
  }

  @override
  Future<List<PodcastRadioView>> getSubscribedPodcasts(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/subscribed',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcasts'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRadioView.fromJson)
            .where((r) => r.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRadioView>[];
  }

  @override
  Future<bool> subscribePodcast(
    ConnectionProfile profile, {
    required String rid,
    required bool subscribe,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(rid)}/subscribe',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'subscribe': subscribe},
    );
    return json['ok'] == true;
  }

  @override
  Future<List<PodcastRadioView>> getRecommendPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/recommend',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcasts'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRadioView.fromJson)
            .where((r) => r.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRadioView>[];
  }

  @override
  Future<List<PodcastRecentItemView>> getRecentPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/recent',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRecentItemView.fromJson)
            .where((item) => item.program.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRecentItemView>[];
  }

  @override
  Future<List<PodcastRadioView>> searchPodcasts(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search',
    ).replace(queryParameters: {
      'q': query,
      'type': 'podcast',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcasts'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRadioView.fromJson)
            .where((r) => r.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRadioView>[];
  }

  @override
  Future<List<PodcastProgramView>> searchVoices(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search',
    ).replace(queryParameters: {
      'q': query,
      'type': 'voice',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['voices'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastProgramView.fromJson)
            .where((p) => p.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastProgramView>[];
  }

  @override
  Future<PodcastRadioView?> getPodcastDetail(
    ConnectionProfile profile,
    String rid,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(rid)}',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcast'];
    return raw is Map<String, dynamic> ? PodcastRadioView.fromJson(raw) : null;
  }

  @override
  Future<PodcastProgramsPageView> getPodcastPrograms(
    ConnectionProfile profile,
    String rid, {
    int limit = 30,
    int offset = 0,
    bool asc = false,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(rid)}/programs',
    ).replace(queryParameters: {
      'limit': '$limit',
      'offset': '$offset',
      'asc': asc ? 'true' : 'false',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return PodcastProgramsPageView.fromJson(json);
  }

  @override
  Future<PodcastProgressView?> getPodcastProgress(
    ConnectionProfile profile,
    String programId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/progress',
    ).replace(queryParameters: {'actor': 'user', 'programId': programId});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['progress'];
    return raw is Map<String, dynamic>
        ? PodcastProgressView.fromJson(raw)
        : null;
  }

  @override
  Future<PodcastProgressView?> savePodcastProgress(
    ConnectionProfile profile, {
    required String programId,
    String? radioId,
    required double positionSec,
    double? durationSec,
    bool completed = false,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/progress',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'programId': programId,
        if (radioId != null && radioId.isNotEmpty) 'radioId': radioId,
        'positionSec': positionSec,
        if (durationSec != null && durationSec > 0) 'durationSec': durationSec,
        'completed': completed,
      },
    );
    final raw = json['progress'];
    return raw is Map<String, dynamic>
        ? PodcastProgressView.fromJson(raw)
        : null;
  }

  @override
  Future<PodcastTranscriptStatusView> getPodcastTranscript(
    ConnectionProfile profile,
    String programId,
  ) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(programId)}/transcript',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    if (json.isEmpty) {
      return PodcastTranscriptStatusView(programId: programId);
    }
    return PodcastTranscriptStatusView.fromJson(json);
  }

  @override
  Future<PodcastTranscriptStatusView> triggerPodcastTranscription(
    ConnectionProfile profile,
    String programId, {
    String? locale,
    bool force = false,
  }) async {
    final uri = Uri.parse(
      '${HttpPsyberApiClient.normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(programId)}/transcript',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 30),
      body: {
        if (locale != null && locale.isNotEmpty) 'language': locale,
        if (force) 'force': true,
      },
    );
    if (json.isEmpty) {
      return PodcastTranscriptStatusView(programId: programId);
    }
    return PodcastTranscriptStatusView.fromJson(json);
  }
}
