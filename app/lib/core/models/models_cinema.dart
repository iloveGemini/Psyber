part of 'models.dart';

/// 伴看条或全屏悬浮窗一键回溯剧声后暂存于待发区的伴看音频片段。
@immutable
class PendingCinemaAudioDraft {
  const PendingCinemaAudioDraft({
    required this.mediaHash,
    required this.url,
    required this.durationSec,
    this.mimeType = 'audio/mp4',
    this.source = 'system_audio',
    this.label = '伴看剧声',
  });

  final String mediaHash;
  final String url;
  final double durationSec;
  final String mimeType;
  final String source;
  final String label;
}

/// 伴看当轮实际送给 AI 的画面与台词快照（挂在用户消息上供透明查看）。
@immutable
class CinemaTurnSnapshot {
  const CinemaTurnSnapshot({
    required this.sessionId,
    required this.title,
    this.episodeTitle,
    this.progress,
    this.isPaused = false,
    this.hasWindow = true,
    this.contentMode,
    this.bridgeConnected = true,
    this.bridgeNote,
    this.gridMediaHash,
    this.gridMediaUrl,
    this.gridMediaHashes = const <String>[],
    this.gridMediaUrls = const <String>[],
    this.panelsCount,
    this.reusedGrid = false,
    this.charactersCount,
    this.subtitlesCount = 0,
    this.sceneTextsCount = 0,
    this.relaySegmentsCount = 0,
    this.weavedTimeline = const <String>[],
    this.rawPromptBlock,
    this.capturedAt = 0,
  });

  final String sessionId;
  final String title;
  final String? episodeTitle;
  final String? progress;
  final bool isPaused;
  final bool hasWindow;
  final String? contentMode;
  final bool bridgeConnected;
  final String? bridgeNote;
  final String? gridMediaHash;
  final String? gridMediaUrl;
  final List<String> gridMediaHashes;
  final List<String> gridMediaUrls;
  final int? panelsCount;
  final bool reusedGrid;
  final int? charactersCount;
  final int subtitlesCount;
  final int sceneTextsCount;
  final int relaySegmentsCount;
  final List<String> weavedTimeline;
  final String? rawPromptBlock;
  final int capturedAt;

  bool get hasGridImage => resolvedGridPaths.isNotEmpty;

  String? get resolvedGridPath {
    final all = resolvedGridPaths;
    return all.isEmpty ? null : all.first;
  }

  List<String> get resolvedGridPaths {
    final out = <String>[];
    if (gridMediaUrls.isNotEmpty) {
      for (final raw in gridMediaUrls) {
        final t = raw.trim();
        if (t.isNotEmpty && !out.contains(t)) out.add(t);
      }
    } else if (gridMediaHashes.isNotEmpty) {
      for (final raw in gridMediaHashes) {
        final t = raw.trim();
        if (t.isNotEmpty) {
          final u = '/api/v1/media/$t';
          if (!out.contains(u)) out.add(u);
        }
      }
    }
    if (out.isEmpty) {
      final url = gridMediaUrl?.trim() ?? '';
      if (url.isNotEmpty) {
        out.add(url);
      } else {
        final hash = gridMediaHash?.trim() ?? '';
        if (hash.isNotEmpty) out.add('/api/v1/media/$hash');
      }
    }
    return out;
  }

  String? get modeLabel {
    switch (contentMode) {
      case 'drama':
        return '影视模式';
      case 'variety':
        return '综艺模式';
      case 'auto':
        return '自动识别';
      default:
        return null;
    }
  }

  factory CinemaTurnSnapshot.fromJson(Map<String, dynamic> json) {
    String? clean(Object? v) {
      if (v is! String) return null;
      final t = v.trim();
      return t.isEmpty ? null : t;
    }

    final rawTimeline = json['weavedTimeline'];
    final timeline = rawTimeline is List<dynamic>
        ? rawTimeline
            .whereType<String>()
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(growable: false)
        : const <String>[];

    final rawGridHashes = json['gridMediaHashes'];
    final gridHashes = rawGridHashes is List<dynamic>
        ? rawGridHashes
            .whereType<String>()
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(growable: false)
        : const <String>[];
    final rawGridUrls = json['gridMediaUrls'];
    final gridUrls = rawGridUrls is List<dynamic>
        ? rawGridUrls
            .whereType<String>()
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(growable: false)
        : const <String>[];

    return CinemaTurnSnapshot(
      sessionId: (json['sessionId'] as String? ?? '').trim(),
      title: clean(json['title']) ?? '伴看视频',
      episodeTitle: clean(json['episodeTitle']),
      progress: clean(json['progress']),
      isPaused: json['isPaused'] == true,
      hasWindow: json['hasWindow'] != false,
      contentMode: clean(json['contentMode']),
      bridgeConnected: json['bridgeConnected'] != false,
      bridgeNote: clean(json['bridgeNote']),
      gridMediaHash: clean(json['gridMediaHash']),
      gridMediaUrl: clean(json['gridMediaUrl']),
      gridMediaHashes: gridHashes,
      gridMediaUrls: gridUrls,
      panelsCount: (json['panelsCount'] as num?)?.toInt(),
      reusedGrid: json['reusedGrid'] == true,
      charactersCount: (json['charactersCount'] as num?)?.toInt(),
      subtitlesCount: (json['subtitlesCount'] as num?)?.toInt() ?? 0,
      sceneTextsCount: (json['sceneTextsCount'] as num?)?.toInt() ?? 0,
      relaySegmentsCount: (json['relaySegmentsCount'] as num?)?.toInt() ?? 0,
      weavedTimeline: timeline,
      rawPromptBlock: clean(json['rawPromptBlock']),
      capturedAt: (json['capturedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class WatchInviteSource {
  const WatchInviteSource({
    required this.kind,
    this.appName,
    this.bundleId,
    this.url,
    this.openlistPath,
    this.openlistIsDir = false,
    this.openlistLastFile,
  });

  final String kind; // 'openlist' | 'app' | 'url'
  final String? appName;
  final String? bundleId;
  final String? url;
  final String? openlistPath;
  final bool openlistIsDir;
  final String? openlistLastFile;

  bool get isOpenList => kind == 'openlist';
  bool get hasOpenListPath => (openlistPath ?? '').trim().isNotEmpty;
  bool get hasUrl => (url ?? '').trim().isNotEmpty;
  bool get hasApp =>
      (appName ?? '').trim().isNotEmpty || (bundleId ?? '').trim().isNotEmpty;
  bool get canLaunch => (isOpenList && hasOpenListPath) || hasUrl || hasApp;

  String get badgeLabel {
    if (isOpenList && hasOpenListPath) return 'IINA · OpenList';
    if ((appName ?? '').trim().isNotEmpty) return appName!.trim();
    if (hasUrl) return '网页播放';
    if ((bundleId ?? '').trim().isNotEmpty) return bundleId!.trim();
    return '片源';
  }

  factory WatchInviteSource.fromJson(Map<String, dynamic> json) {
    String? clean(Object? v) {
      if (v is! String) return null;
      final t = v.trim();
      return t.isEmpty ? null : t;
    }

    final rawKind = (json['kind'] as String? ?? '').trim();
    final kind = (rawKind == 'openlist' || rawKind == 'app' || rawKind == 'url')
        ? rawKind
        : ((clean(json['openlistPath']) != null)
            ? 'openlist'
            : (clean(json['url']) != null ? 'url' : 'app'));
    return WatchInviteSource(
      kind: kind,
      appName: clean(json['appName']),
      bundleId: clean(json['bundleId']),
      url: clean(json['url']),
      openlistPath: clean(json['openlistPath']),
      openlistIsDir: json['openlistIsDir'] == true,
      openlistLastFile: clean(json['openlistLastFile']),
    );
  }
}

@immutable
class WatchInviteCardItem {
  const WatchInviteCardItem({
    required this.id,
    this.itemId,
    required this.title,
    this.year,
    this.mediaType,
    this.creator,
    this.coverUrl,
    this.note = '',
    this.episodePath,
    this.episodeLabel,
    this.watchSource,
    this.createdAt = 0,
  });

  final String id;
  final String? itemId;
  final String title;
  final int? year;
  final String? mediaType; // 'movie' | 'tv'
  final String? creator;
  final String? coverUrl;
  final String note;
  final String? episodePath;
  final String? episodeLabel;
  final WatchInviteSource? watchSource;
  final int createdAt;

  bool get canLaunchSource => watchSource?.canLaunch == true;
  bool get isOpenList =>
      watchSource?.isOpenList == true && watchSource?.hasOpenListPath == true;

  factory WatchInviteCardItem.fromJson(Map<String, dynamic> json) {
    String? clean(Object? v) {
      if (v is! String) return null;
      final t = v.trim();
      return t.isEmpty ? null : t;
    }

    final rawWs = json['watchSource'];
    return WatchInviteCardItem(
      id: (json['id'] as String? ?? '').trim(),
      itemId: clean(json['itemId']),
      title: (json['title'] as String? ?? '').trim(),
      year: (json['year'] as num?)?.toInt(),
      mediaType: clean(json['mediaType']),
      creator: clean(json['creator']),
      coverUrl: clean(json['coverUrl']),
      note: (json['note'] as String? ?? '').trim(),
      episodePath: clean(json['episodePath']),
      episodeLabel: clean(json['episodeLabel']),
      watchSource: rawWs is Map<String, dynamic>
          ? WatchInviteSource.fromJson(rawWs)
          : null,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
    );
  }
}

/// Ring 1.5 活动会话视图（如观影伴看 cinema）。
@immutable
class ActivitySessionView {
  const ActivitySessionView({
    required this.id,
    required this.slug,
    required this.title,
    required this.topicHint,
    required this.status,
    required this.startedAt,
    required this.lastHeartbeatAt,
    this.endedAt,
    this.metadata = const <String, dynamic>{},
  });

  final String id;
  final String slug;
  final String title;
  final String topicHint;
  final String status;
  final int startedAt;
  final int? endedAt;
  final int lastHeartbeatAt;
  final Map<String, dynamic> metadata;

  bool get isStale => status == 'stale';
  bool get isEnded => status == 'ended';
  String get watchMode => metadata['watchMode'] == 'solo' ? 'solo' : 'together';
  bool get isCinema => slug == 'cinema';
  bool get isSoloCinema => slug == 'cinema' && watchMode == 'solo';
  bool get isTogetherCinema => slug == 'cinema' && watchMode != 'solo';

  factory ActivitySessionView.fromJson(Map<String, dynamic> json) {
    final rawMeta = json['metadata'];
    return ActivitySessionView(
      id: json['id'] as String? ?? '',
      slug: json['slug'] as String? ?? 'activity',
      title: json['title'] as String? ?? '',
      topicHint: json['topicHint'] as String? ?? '',
      status: json['status'] as String? ?? 'active',
      startedAt: (json['startedAt'] as num?)?.toInt() ?? 0,
      endedAt: (json['endedAt'] as num?)?.toInt(),
      lastHeartbeatAt: (json['lastHeartbeatAt'] as num?)?.toInt() ?? 0,
      metadata: rawMeta is Map<String, dynamic>
          ? rawMeta
          : const <String, dynamic>{},
    );
  }
}

/// 观影伴看采集配置（对应后端 <dataDir>/config.json 的 cinema 节点）。
@immutable
class CinemaSettings {
  const CinemaSettings({
    this.timeoutMs = 2500,
    this.syncPauseResume = true,
    this.audioRewindEnabled = true,
    this.relayEnabled = true,
    this.relayPollIntervalSec = 10,
    this.relayGridFrames = 12,
    this.relayThreshold = 75,
    this.relayMaxChars = 3600,
    this.proactiveCommentEnabled = false,
    this.proactiveCooldownMin = 2,
  });

  final int timeoutMs;
  final bool syncPauseResume;
  final bool audioRewindEnabled;
  final bool relayEnabled;
  final int relayPollIntervalSec;
  final int relayGridFrames;
  final int relayThreshold;
  final int relayMaxChars;
  final bool proactiveCommentEnabled;
  final int proactiveCooldownMin;

  factory CinemaSettings.fromJson(Map<String, dynamic> json) {
    return CinemaSettings(
      timeoutMs: (json['timeoutMs'] as num?)?.toInt() ?? 2500,
      syncPauseResume: json['syncPauseResume'] != false,
      audioRewindEnabled: json['audioRewindEnabled'] != false,
      relayEnabled: json['relayEnabled'] != false,
      relayPollIntervalSec: (json['relayPollIntervalSec'] as num?)?.toInt() ?? 10,
      relayGridFrames: (json['relayGridFrames'] as num?)?.toInt() ?? 12,
      relayThreshold: (json['relayThreshold'] as num?)?.toInt() ?? 75,
      relayMaxChars: (json['relayMaxChars'] as num?)?.toInt() ?? 3600,
      proactiveCommentEnabled: json['proactiveCommentEnabled'] == true,
      proactiveCooldownMin: (json['proactiveCooldownMin'] as num?)?.toInt() ?? 2,
    );
  }
}

/// 进程内伴看采集引擎状态。
@immutable
class CinemaBridgeInfo {
  const CinemaBridgeInfo({
    required this.configured,
    required this.reachable,
    this.canAutoStart = false,
    this.managedByServer = false,
    this.audioRewindEnabled = true,
    this.relayEnabled = true,
    this.relaySegmentsCount = 0,
    this.relayChars = 0,
    this.proactiveCommentEnabled = false,
    this.error,
    this.hasWindow,
    this.activeDrama,
    this.episodeTitle,
    this.progress,
    this.contentMode,
    this.contentModeOverride,
  });

  final bool configured;
  final bool reachable;
  final bool canAutoStart;
  final bool managedByServer;
  final bool audioRewindEnabled;
  final bool relayEnabled;
  final int relaySegmentsCount;
  final int relayChars;
  final bool proactiveCommentEnabled;
  final String? error;
  final bool? hasWindow;
  final String? activeDrama;
  final String? episodeTitle;
  final String? progress;
  final String? contentMode;
  final String? contentModeOverride;

  factory CinemaBridgeInfo.fromJson(Map<String, dynamic> json) {
    final rawHealth = json['health'];
    final health = rawHealth is Map<String, dynamic> ? rawHealth : const <String, dynamic>{};
    return CinemaBridgeInfo(
      configured: json['configured'] == true,
      reachable: json['reachable'] == true,
      canAutoStart: json['canAutoStart'] == true,
      managedByServer: json['managedByServer'] == true,
      audioRewindEnabled: json['audioRewindEnabled'] != false,
      relayEnabled: json['relayEnabled'] != false,
      relaySegmentsCount: (json['relaySegmentsCount'] as num?)?.toInt() ?? 0,
      relayChars: (json['relayChars'] as num?)?.toInt() ?? 0,
      proactiveCommentEnabled: json['proactiveCommentEnabled'] == true,
      error: (json['error'] as String?)?.trim(),
      hasWindow: health['has_window'] is bool ? health['has_window'] as bool : null,
      activeDrama: (health['active_drama'] as String?)?.trim(),
      episodeTitle: (health['episode_title'] as String?)?.trim(),
      progress: (health['progress'] as String?)?.trim(),
      contentMode: (health['content_mode'] as String?)?.trim(),
      contentModeOverride: (health['content_mode_override'] as String?)?.trim(),
    );
  }
}

/// 开启观影伴看接口返回值：保留服务端当次自启/探测返回的 bridge 诊断信息。
@immutable
class CinemaStartResult {
  const CinemaStartResult({
    required this.session,
    this.bridge,
  });

  final ActivitySessionView session;
  final CinemaBridgeInfo? bridge;
}

/// 本地可伴看视频窗口列表及当前选中状态。
@immutable
class CinemaWindowList {
  const CinemaWindowList({
    this.windows = const <CinemaWindowItem>[],
    this.activeWindowId,
    this.selectionMode,
  });

  final List<CinemaWindowItem> windows;
  final int? activeWindowId;
  final String? selectionMode;

  bool get isAutoMode => selectionMode == 'auto';

  factory CinemaWindowList.fromJson(Map<String, dynamic> json) {
    final activeWindowId = (json['activeWindowId'] as num?)?.toInt();
    final rawMode = (json['selectionMode'] as String?)?.trim();
    final selectionMode =
        (rawMode != null && rawMode.isNotEmpty) ? rawMode : null;
    final raw = json['windows'];
    final windows = raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(
              (w) => CinemaWindowItem.fromJson(
                w,
                activeWindowId: activeWindowId,
                selectionMode: selectionMode,
              ),
            )
            .where((w) => w.windowId > 0)
            .toList(growable: false)
        : const <CinemaWindowItem>[];
    return CinemaWindowList(
      windows: List<CinemaWindowItem>.unmodifiable(windows),
      activeWindowId: activeWindowId,
      selectionMode: selectionMode,
    );
  }
}

/// 本地可伴看视频窗口条目。
@immutable
class CinemaWindowItem {
  const CinemaWindowItem({
    required this.windowId,
    required this.owner,
    required this.title,
    this.bundleId,
    this.isActive = false,
    this.selectionMode,
  });

  final int windowId;
  final String owner;
  final String title;
  final String? bundleId;
  final bool isActive;
  final String? selectionMode;

  factory CinemaWindowItem.fromJson(
    Map<String, dynamic> json, {
    int? activeWindowId,
    String? selectionMode,
  }) {
    final wid = (json['window_id'] as num?)?.toInt() ?? 0;
    final rawBundle = (json['bundle_id'] as String?)?.trim();
    return CinemaWindowItem(
      windowId: wid,
      owner: json['owner'] as String? ?? '',
      title: json['title'] as String? ?? '',
      bundleId: (rawBundle != null && rawBundle.isNotEmpty) ? rawBundle : null,
      isActive: activeWindowId != null && wid > 0 && wid == activeWindowId,
      selectionMode: selectionMode,
    );
  }
}

/// 观影伴看当前剧集已核实角色档案。
@immutable
class CinemaCharacterItem {
  const CinemaCharacterItem({
    required this.name,
    required this.drama,
    this.aliases = '',
    this.visualTraits = '',
    this.currentOutfit = '',
    this.speechRelations = '',
    this.hasAvatar = false,
    this.avatarUrl,
    this.avatarSource = '',
    this.verified = true,
  });

  final String name;
  final String drama;
  final String aliases;
  final String visualTraits;
  final String currentOutfit;
  final String speechRelations;
  final bool hasAvatar;
  final String? avatarUrl;
  final String avatarSource;
  final bool verified;

  factory CinemaCharacterItem.fromJson(Map<String, dynamic> json) {
    return CinemaCharacterItem(
      name: (json['name'] as String? ?? '').trim(),
      drama: (json['drama'] as String? ?? '').trim(),
      aliases: (json['aliases'] as String? ?? '').trim(),
      visualTraits: (json['visualTraits'] as String? ?? json['visual_traits'] as String? ?? '').trim(),
      currentOutfit: (json['currentOutfit'] as String? ?? json['current_outfit'] as String? ?? '').trim(),
      speechRelations: (json['speechRelations'] as String? ?? json['speech_relations'] as String? ?? '').trim(),
      hasAvatar: json['hasAvatar'] == true || json['has_avatar'] == true,
      avatarUrl: (json['avatarUrl'] as String?)?.trim(),
      avatarSource: (json['avatarSource'] as String? ?? json['avatar_source'] as String? ?? '').trim(),
      verified: json['verified'] != false,
    );
  }
}

/// 观影伴看待确认角色变更提案（create / update_still / rename）。
@immutable
class CinemaCharacterProposal {
  const CinemaCharacterProposal({
    required this.id,
    required this.kind,
    required this.drama,
    required this.name,
    this.oldName,
    this.aliases = '',
    this.visualTraits = '',
    this.currentOutfit = '',
    this.speechRelations = '',
    this.previewUrl,
    this.hasExistingAvatar = false,
    this.existingAvatarUrl,
    this.sourceProgress,
    this.fromPanel,
    this.createdAt = 0,
  });

  final String id;
  final String kind; // create | update_still | rename
  final String drama;
  final String name;
  final String? oldName;
  final String aliases;
  final String visualTraits;
  final String currentOutfit;
  final String speechRelations;
  final String? previewUrl;
  final bool hasExistingAvatar;
  final String? existingAvatarUrl;
  final String? sourceProgress;
  final int? fromPanel;
  final int createdAt;

  String get kindLabel {
    switch (kind) {
      case 'update_still':
        return '更新剧照';
      case 'rename':
        return '角色改名';
      default:
        return '新角色';
    }
  }

  factory CinemaCharacterProposal.fromJson(Map<String, dynamic> json) {
    return CinemaCharacterProposal(
      id: (json['id'] as String? ?? '').trim(),
      kind: (json['kind'] as String? ?? 'create').trim(),
      drama: (json['drama'] as String? ?? '').trim(),
      name: (json['name'] as String? ?? '').trim(),
      oldName: (json['oldName'] as String?)?.trim(),
      aliases: (json['aliases'] as String? ?? '').trim(),
      visualTraits: (json['visualTraits'] as String? ?? '').trim(),
      currentOutfit: (json['currentOutfit'] as String? ?? '').trim(),
      speechRelations: (json['speechRelations'] as String? ?? '').trim(),
      previewUrl: (json['previewUrl'] as String?)?.trim(),
      hasExistingAvatar: json['hasExistingAvatar'] == true,
      existingAvatarUrl: (json['existingAvatarUrl'] as String?)?.trim(),
      sourceProgress: (json['sourceProgress'] as String?)?.trim(),
      fromPanel: (json['fromPanel'] as num?)?.toInt(),
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
    );
  }
}

/// 观影角色表与待确认提案快照。
@immutable
class CinemaCharactersSnapshot {
  const CinemaCharactersSnapshot({
    required this.drama,
    required this.characters,
    required this.proposals,
  });

  final String drama;
  final List<CinemaCharacterItem> characters;
  final List<CinemaCharacterProposal> proposals;

  factory CinemaCharactersSnapshot.fromJson(Map<String, dynamic> json) {
    final rawChars = json['characters'];
    final rawProps = json['proposals'];
    return CinemaCharactersSnapshot(
      drama: (json['drama'] as String? ?? '').trim(),
      characters: rawChars is List<dynamic>
          ? rawChars
              .whereType<Map<String, dynamic>>()
              .map(CinemaCharacterItem.fromJson)
              .where((c) => c.name.isNotEmpty)
              .toList(growable: false)
          : const <CinemaCharacterItem>[],
      proposals: rawProps is List<dynamic>
          ? rawProps
              .whereType<Map<String, dynamic>>()
              .map(CinemaCharacterProposal.fromJson)
              .where((p) => p.id.isNotEmpty)
              .toList(growable: false)
          : const <CinemaCharacterProposal>[],
    );
  }
}

/// 伴看主演表导入：命中的 TMDB 影视条目信息。
@immutable
class CinemaCastTmdbMatch {
  const CinemaCastTmdbMatch({
    required this.tmdbId,
    required this.mediaType,
    required this.title,
    this.year,
  });

  final int tmdbId;
  final String mediaType; // tv | movie
  final String title;
  final int? year;

  factory CinemaCastTmdbMatch.fromJson(Map<String, dynamic> json) {
    return CinemaCastTmdbMatch(
      tmdbId: (json['tmdbId'] as num?)?.toInt() ?? 0,
      mediaType: (json['mediaType'] as String? ?? 'tv').trim(),
      title: (json['title'] as String? ?? '').trim(),
      year: (json['year'] as num?)?.toInt(),
    );
  }
}

/// 伴看主演表导入：可切换的 TMDB 影视搜索候选。
@immutable
class CinemaCastSearchCandidate {
  const CinemaCastSearchCandidate({
    required this.tmdbId,
    required this.mediaType,
    required this.title,
    this.originalTitle,
    this.year,
  });

  final int tmdbId;
  final String mediaType;
  final String title;
  final String? originalTitle;
  final int? year;

  factory CinemaCastSearchCandidate.fromJson(Map<String, dynamic> json) {
    final rawOrig = (json['originalTitle'] as String?)?.trim();
    return CinemaCastSearchCandidate(
      tmdbId: (json['tmdbId'] as num?)?.toInt() ?? 0,
      mediaType: (json['mediaType'] as String? ?? 'tv').trim(),
      title: (json['title'] as String? ?? '').trim(),
      originalTitle: (rawOrig != null && rawOrig.isNotEmpty) ? rawOrig : null,
      year: (json['year'] as num?)?.toInt(),
    );
  }
}

/// 伴看主演表导入：单个 TMDB 主演候选条目。
@immutable
class CinemaCastCandidate {
  const CinemaCastCandidate({
    required this.tmdbPersonId,
    required this.actorName,
    required this.characterName,
    required this.suggestedName,
    this.suggestedAliases = '',
    this.order = 0,
    this.episodeCount,
    this.profilePath,
    this.photoProxyUrl,
    this.alreadyExists = false,
    this.existingName,
    this.existingAvatarSource,
  });

  final int tmdbPersonId;
  final String actorName;
  final String characterName;
  final String suggestedName;
  final String suggestedAliases;
  final int order;
  final int? episodeCount;
  final String? profilePath;
  final String? photoProxyUrl;
  final bool alreadyExists;
  final String? existingName;
  final String? existingAvatarSource;

  factory CinemaCastCandidate.fromJson(Map<String, dynamic> json) {
    String? clean(Object? v) {
      if (v is! String) return null;
      final t = v.trim();
      return t.isEmpty ? null : t;
    }

    return CinemaCastCandidate(
      tmdbPersonId: (json['tmdbPersonId'] as num?)?.toInt() ?? 0,
      actorName: (json['actorName'] as String? ?? '').trim(),
      characterName: (json['characterName'] as String? ?? '').trim(),
      suggestedName: (json['suggestedName'] as String? ?? '').trim(),
      suggestedAliases: (json['suggestedAliases'] as String? ?? '').trim(),
      order: (json['order'] as num?)?.toInt() ?? 0,
      episodeCount: (json['episodeCount'] as num?)?.toInt(),
      profilePath: clean(json['profilePath']),
      photoProxyUrl: clean(json['photoProxyUrl']),
      alreadyExists: json['alreadyExists'] == true,
      existingName: clean(json['existingName']),
      existingAvatarSource: clean(json['existingAvatarSource']),
    );
  }
}

/// 伴看主演表候选拉取结果中已绑定的架子影视条目。
@immutable
class CinemaCastBoundItem {
  const CinemaCastBoundItem({
    required this.id,
    required this.title,
    required this.tmdbId,
    required this.mediaType,
  });

  final String id;
  final String title;
  final int tmdbId;
  final String mediaType;

  factory CinemaCastBoundItem.fromJson(Map<String, dynamic> json) {
    return CinemaCastBoundItem(
      id: (json['id'] as String? ?? '').trim(),
      title: (json['title'] as String? ?? '').trim(),
      tmdbId: (json['tmdbId'] as num?)?.toInt() ?? 0,
      mediaType: (json['mediaType'] as String? ?? 'tv').trim(),
    );
  }
}

/// 伴看主演表候选拉取结果。
@immutable
class CinemaCastCandidatesResponse {
  const CinemaCastCandidatesResponse({
    required this.keyConfigured,
    required this.drama,
    this.sourceDrama = '',
    this.matchedFrom,
    this.tmdb,
    this.boundItem,
    this.searchCandidates = const <CinemaCastSearchCandidate>[],
    this.cast = const <CinemaCastCandidate>[],
  });

  final bool keyConfigured;
  final String drama;
  final String sourceDrama;
  final String? matchedFrom; // explicit | hub | search
  final CinemaCastTmdbMatch? tmdb;
  final CinemaCastBoundItem? boundItem;
  final List<CinemaCastSearchCandidate> searchCandidates;
  final List<CinemaCastCandidate> cast;

  factory CinemaCastCandidatesResponse.fromJson(Map<String, dynamic> json) {
    final rawTmdb = json['tmdb'];
    final rawBound = json['boundItem'];
    final parsedBound = rawBound is Map<String, dynamic>
        ? CinemaCastBoundItem.fromJson(rawBound)
        : null;
    final rawSearch = json['searchCandidates'];
    final rawCast = json['cast'];
    final rawMatched = (json['matchedFrom'] as String?)?.trim();
    return CinemaCastCandidatesResponse(
      keyConfigured: json['keyConfigured'] == true,
      drama: (json['drama'] as String? ?? '').trim(),
      sourceDrama: (json['sourceDrama'] as String? ?? '').trim(),
      matchedFrom: (rawMatched != null && rawMatched.isNotEmpty) ? rawMatched : null,
      tmdb: rawTmdb is Map<String, dynamic>
          ? CinemaCastTmdbMatch.fromJson(rawTmdb)
          : null,
      boundItem: parsedBound != null && parsedBound.tmdbId > 0 ? parsedBound : null,
      searchCandidates: rawSearch is List<dynamic>
          ? rawSearch
              .whereType<Map<String, dynamic>>()
              .map(CinemaCastSearchCandidate.fromJson)
              .where((c) => c.tmdbId > 0)
              .toList(growable: false)
          : const <CinemaCastSearchCandidate>[],
      cast: rawCast is List<dynamic>
          ? rawCast
              .whereType<Map<String, dynamic>>()
              .map(CinemaCastCandidate.fromJson)
              .where((c) => c.suggestedName.isNotEmpty)
              .toList(growable: false)
          : const <CinemaCastCandidate>[],
    );
  }
}

/// 伴看原始剧名绑定 TMDB 条目的返回结果。
@immutable
class CinemaBindResult {
  const CinemaBindResult({
    required this.drama,
    this.itemId,
    this.tmdbId,
    this.mediaType,
  });

  final String drama;
  final String? itemId;
  final int? tmdbId;
  final String? mediaType;

  factory CinemaBindResult.fromJson(Map<String, dynamic> json) {
    final rawItem = json['item'];
    final itemMap = rawItem is Map<String, dynamic> ? rawItem : null;
    return CinemaBindResult(
      drama: (json['drama'] as String? ?? itemMap?['title'] as String? ?? '').trim(),
      itemId: (itemMap?['id'] as String?)?.trim(),
      tmdbId: (itemMap?['tmdbId'] as num?)?.toInt(),
      mediaType: (itemMap?['mediaType'] as String?)?.trim(),
    );
  }
}

/// 伴看主演表批量导入请求条目。
@immutable
class CinemaCastImportItem {
  const CinemaCastImportItem({
    required this.name,
    this.aliases = '',
    this.visualTraits = '',
    this.currentOutfit = '',
    this.speechRelations = '',
    this.profilePath,
  });

  final String name;
  final String aliases;
  final String visualTraits;
  final String currentOutfit;
  final String speechRelations;
  final String? profilePath;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'name': name.trim(),
        if (aliases.trim().isNotEmpty) 'aliases': aliases.trim(),
        if (visualTraits.trim().isNotEmpty) 'visualTraits': visualTraits.trim(),
        if (currentOutfit.trim().isNotEmpty) 'currentOutfit': currentOutfit.trim(),
        if (speechRelations.trim().isNotEmpty) 'speechRelations': speechRelations.trim(),
        if (profilePath != null && profilePath!.trim().isNotEmpty)
          'profilePath': profilePath!.trim(),
      };
}

/// 伴看主演表批量导入结果。
@immutable
class CinemaCastImportResult {
  const CinemaCastImportResult({
    required this.drama,
    required this.imported,
    required this.created,
    required this.updated,
    required this.skipped,
    this.errors = const <String>[],
    this.characters = const <CinemaCharacterItem>[],
  });

  final String drama;
  final int imported;
  final int created;
  final int updated;
  final int skipped;
  final List<String> errors;
  final List<CinemaCharacterItem> characters;

  factory CinemaCastImportResult.fromJson(Map<String, dynamic> json) {
    final rawChars = json['characters'];
    final rawErrs = json['errors'];
    final errs = <String>[];
    if (rawErrs is List<dynamic>) {
      for (final item in rawErrs) {
        if (item is String && item.trim().isNotEmpty) {
          errs.add(item.trim());
        } else if (item is Map<String, dynamic>) {
          final name = (item['name'] as String? ?? '').trim();
          final msg = (item['error'] as String? ?? '').trim();
          if (msg.isNotEmpty) {
            errs.add(name.isNotEmpty ? '$name：$msg' : msg);
          }
        }
      }
    }
    return CinemaCastImportResult(
      drama: (json['drama'] as String? ?? '').trim(),
      imported: (json['imported'] as num?)?.toInt() ?? 0,
      created: (json['created'] as num?)?.toInt() ?? 0,
      updated: (json['updated'] as num?)?.toInt() ?? 0,
      skipped: (json['skipped'] as num?)?.toInt() ?? 0,
      errors: List<String>.unmodifiable(errs),
      characters: rawChars is List<dynamic>
          ? rawChars
              .whereType<Map<String, dynamic>>()
              .map(CinemaCharacterItem.fromJson)
              .where((c) => c.name.isNotEmpty)
              .toList(growable: false)
          : const <CinemaCharacterItem>[],
    );
  }
}

@immutable
class WebcamWindowSnapshot {
  const WebcamWindowSnapshot({
    required this.webcamId,
    required this.title,
    this.city,
    this.region,
    this.country,
    this.countryCode,
    this.latitude,
    this.longitude,
    this.categories = const <String>[],
    this.lastUpdatedOn,
    required this.detailUrl,
    required this.openedBy,
    required this.openedAtMs,
  });

  final String webcamId;
  final String title;
  final String? city;
  final String? region;
  final String? country;
  final String? countryCode;
  final double? latitude;
  final double? longitude;
  final List<String> categories;
  final String? lastUpdatedOn;
  final String detailUrl;

  /// `'user'` 或 `'resident'`
  final String openedBy;
  final int openedAtMs;

  String get locationLabel {
    final parts = <String>[
      if (city != null && city!.trim().isNotEmpty) city!.trim(),
      if (region != null &&
          region!.trim().isNotEmpty &&
          region!.trim() != city?.trim())
        region!.trim(),
      if (country != null && country!.trim().isNotEmpty) country!.trim(),
    ];
    return parts.join(', ');
  }

  factory WebcamWindowSnapshot.fromJson(Map<String, dynamic> json) {
    final rawCats = json['categories'];
    final cats = rawCats is List
        ? rawCats.map((e) => '$e').where((e) => e.isNotEmpty).toList()
        : const <String>[];
    return WebcamWindowSnapshot(
      webcamId: json['webcamId'] as String? ?? '',
      title: json['title'] as String? ?? '',
      city: json['city'] as String?,
      region: json['region'] as String?,
      country: json['country'] as String?,
      countryCode: json['countryCode'] as String?,
      latitude: (json['latitude'] as num?)?.toDouble(),
      longitude: (json['longitude'] as num?)?.toDouble(),
      categories: cats,
      lastUpdatedOn: json['lastUpdatedOn'] as String?,
      detailUrl: json['detailUrl'] as String? ?? '',
      openedBy: json['openedBy'] as String? ?? 'user',
      openedAtMs: (json['openedAtMs'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class WebcamFavoriteItem {
  const WebcamFavoriteItem({
    required this.webcamId,
    required this.title,
    required this.location,
    required this.detailUrl,
    required this.savedAtMs,
  });

  final String webcamId;
  final String title;
  final String location;
  final String detailUrl;
  final int savedAtMs;

  factory WebcamFavoriteItem.fromJson(Map<String, dynamic> json) {
    return WebcamFavoriteItem(
      webcamId: json['webcamId'] as String? ?? '',
      title: json['title'] as String? ?? '',
      location: json['location'] as String? ?? '',
      detailUrl: json['detailUrl'] as String? ?? '',
      savedAtMs: (json['savedAtMs'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class WebcamWindowState {
  const WebcamWindowState({
    required this.keyConfigured,
    this.window,
    this.favorites = const <WebcamFavoriteItem>[],
  });

  final bool keyConfigured;
  final WebcamWindowSnapshot? window;
  final List<WebcamFavoriteItem> favorites;

  factory WebcamWindowState.fromJson(Map<String, dynamic> json) {
    final rawWindow = json['window'];
    final rawFavs = json['favorites'];
    return WebcamWindowState(
      keyConfigured: json['keyConfigured'] as bool? ?? true,
      window: rawWindow is Map<String, dynamic>
          ? WebcamWindowSnapshot.fromJson(rawWindow)
          : null,
      favorites: rawFavs is List
          ? rawFavs
              .whereType<Map<String, dynamic>>()
              .map(WebcamFavoriteItem.fromJson)
              .toList()
          : const <WebcamFavoriteItem>[],
    );
  }
}

@immutable
class WebcamSnapshotResult {
  const WebcamSnapshotResult({
    required this.mediaHash,
    required this.mimeType,
    this.window,
  });

  final String mediaHash;
  final String mimeType;
  final WebcamWindowSnapshot? window;

  factory WebcamSnapshotResult.fromJson(Map<String, dynamic> json) {
    final rawWindow = json['window'];
    return WebcamSnapshotResult(
      mediaHash: json['mediaHash'] as String? ?? '',
      mimeType: json['mimeType'] as String? ?? 'image/jpeg',
      window: rawWindow is Map<String, dynamic>
          ? WebcamWindowSnapshot.fromJson(rawWindow)
          : null,
    );
  }
}
