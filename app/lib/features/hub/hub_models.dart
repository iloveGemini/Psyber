/// 「架子」（Activity Hub Phase 1a 影视 + Phase 1b 音乐 + Phase 2 书房）数据模型
/// 对应 docs/spec/07-activity-hub.md §7.1–7.3。
library;

const List<String> hubActiveKinds = <String>['screen', 'music', 'book'];
const List<String> hubAllKinds = <String>['screen', 'music', 'book'];
const List<String> hubMusicTypes = <String>['track', 'album', 'playlist'];
const int hubBookChapterStride = 100000;

int encodeBookProgress(int chapterIndex, [int paraIndex = 0]) {
  if (chapterIndex <= 0) return 0;
  final p = paraIndex.clamp(0, hubBookChapterStride - 1);
  return chapterIndex * hubBookChapterStride + p;
}

({int chapterIndex, int paraIndex}) decodeBookProgress(int progressValue) {
  if (progressValue < hubBookChapterStride) {
    return (chapterIndex: 0, paraIndex: 0);
  }
  return (
    chapterIndex: progressValue ~/ hubBookChapterStride,
    paraIndex: progressValue % hubBookChapterStride,
  );
}

({int season, int episode, int sec}) decodeScreenProgress(int progressValue) {
  if (progressValue <= 0) {
    return (season: 0, episode: 0, sec: 0);
  }
  final season = progressValue ~/ 1000000;
  final rem = progressValue % 1000000;
  final episode = rem ~/ 10000;
  final sec = rem % 10000;
  return (season: season, episode: episode, sec: sec);
}

/// 书架卡片 / 「最近在读」展示用的轻量阅读进度比例（0.0..1.0）；无法估算时返回 null。
double? estimateBookProgressFraction(HubItemSummary summary) {
  final item = summary.item;
  if (!item.isBook || !item.bookHasContent) return null;
  final user = summary.userParticipant;
  if (user == null) return null;
  if (user.status == 'done') return 1.0;
  final pctMatch = RegExp(r'(\d{1,3})\s*%').firstMatch(user.progressLabel ?? '');
  if (pctMatch != null) {
    final pct = int.tryParse(pctMatch.group(1) ?? '');
    if (pct != null) return (pct / 100.0).clamp(0.0, 1.0);
  }
  final totalCh = item.chapterCount ?? 0;
  final decoded = decodeBookProgress(user.progressValue);
  if (decoded.chapterIndex > 0 && totalCh > 0) {
    return ((decoded.chapterIndex - 1) / totalCh).clamp(0.02, 0.99);
  }
  return null;
}

const List<String> hubParticipantStatuses = <String>[
  'want',
  'doing',
  'done',
  'paused',
  'dropped',
];

const List<String> hubStances = <String>['loved', 'liked', 'mixed', 'meh'];

String hubKindLabel(String kind) => switch (kind) {
      'screen' => '影视',
      'music' => '音乐',
      'book' => '书',
      _ => '作品',
    };

String hubStatusLabel(String? status, {String kind = 'screen'}) {
  if (kind == 'music') {
    return switch (status) {
      'want' => '想听',
      'doing' => '常听',
      'done' => '听过',
      'paused' => '搁置',
      'dropped' => '暂放',
      _ => '未标记',
    };
  }
  if (kind == 'book') {
    return switch (status) {
      'want' => '想读',
      'doing' => '在读',
      'done' => '读过',
      'paused' => '搁置',
      'dropped' => '弃坑',
      _ => '未标记',
    };
  }
  return switch (status) {
    'want' => '想看',
    'doing' => '在看',
    'done' => '看过',
    'paused' => '搁置',
    'dropped' => '弃坑',
    _ => '未标记',
  };
}

String hubMusicTypeLabel(String? musicType, {bool isCustomPlaylist = false}) {
  if (musicType == 'playlist' && isCustomPlaylist) return '主题歌单';
  return switch (musicType) {
    'album' => '专辑',
    'playlist' => '歌单',
    _ => '单曲',
  };
}

String hubFormatDuration(int? sec) {
  if (sec == null || sec <= 0) return '';
  final mins = sec ~/ 60;
  final rem = sec % 60;
  return '${mins.toString().padLeft(2, '0')}:${rem.toString().padLeft(2, '0')}';
}

String hubStanceLabel(String? stance) => switch (stance) {
      'loved' => '很喜欢',
      'liked' => '不错',
      'mixed' => '复杂',
      'meh' => '一般',
      _ => '',
    };

String hubEnrichStatusLabel(String status, {String kind = 'screen'}) {
  if (kind == 'music') {
    return switch (status) {
      'pending' => '网易云同步中',
      'not_found' => '网易云未查到',
      'failed' => '网易云同步失败',
      'done' => '已建档',
      _ => '',
    };
  }
  return switch (status) {
    'pending' => 'TMDB 补全中',
    'no_key' => '未配 TMDB Key',
    'not_found' => 'TMDB 未查到',
    'failed' => 'TMDB 补全失败',
    'done' => 'TMDB 已建档',
    _ => '',
  };
}

class HubMusicTrackEntry {
  const HubMusicTrackEntry({
    required this.id,
    required this.neteaseId,
    required this.title,
    required this.artist,
    this.album,
    this.durationSec,
    this.coverUrl,
    this.addedBy,
    this.addedAt,
  });

  final String id;
  final String neteaseId;
  final String title;
  final String artist;
  final String? album;
  final int? durationSec;
  final String? coverUrl;
  final String? addedBy;
  final int? addedAt;

  factory HubMusicTrackEntry.fromJson(Map<String, dynamic> json) {
    final rawId = (json['id'] ?? '').toString();
    final rawNcm = _optStr(json['neteaseId']) ??
        (rawId.startsWith('netease:') ? rawId.substring('netease:'.length) : rawId);
    return HubMusicTrackEntry(
      id: rawId.isNotEmpty ? rawId : 'netease:$rawNcm',
      neteaseId: rawNcm,
      title: (json['title'] ?? '').toString(),
      artist: (json['artist'] ?? '未知歌手').toString(),
      album: _optStr(json['album']),
      durationSec: _optInt(json['durationSec']),
      coverUrl: _optStr(json['coverUrl']),
      addedBy: _optStr(json['addedBy']),
      addedAt: _optInt(json['addedAt']),
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
        'id': id,
        'neteaseId': neteaseId,
        'title': title,
        'artist': artist,
        if (album != null) 'album': album,
        if (durationSec != null) 'durationSec': durationSec,
        if (coverUrl != null) 'coverUrl': coverUrl,
      };
}

class HubMusicSearchCandidate {
  const HubMusicSearchCandidate({
    required this.musicType,
    required this.neteaseId,
    required this.title,
    required this.artist,
    this.album,
    this.year,
    this.durationSec,
    this.trackCount,
    this.coverUrl,
    this.overview,
    this.tags = const <String>[],
  });

  final String musicType; // 'track' | 'album' | 'playlist'
  final String neteaseId;
  final String title;
  final String artist;
  final String? album;
  final int? year;
  final int? durationSec;
  final int? trackCount;
  final String? coverUrl;
  final String? overview;
  final List<String> tags;

  factory HubMusicSearchCandidate.fromJson(Map<String, dynamic> json) {
    return HubMusicSearchCandidate(
      musicType: (json['musicType'] ?? 'track').toString(),
      neteaseId: (json['neteaseId'] ?? '').toString(),
      title: (json['title'] ?? '').toString(),
      artist: (json['artist'] ?? '').toString(),
      album: _optStr(json['album']),
      year: _optInt(json['year']),
      durationSec: _optInt(json['durationSec']),
      trackCount: _optInt(json['trackCount']),
      coverUrl: _optStr(json['coverUrl']),
      overview: _optStr(json['overview']),
      tags: _strList(json['tags']),
    );
  }
}

class HubMusicLyricLine {
  const HubMusicLyricLine({required this.timeSec, required this.text});

  final double timeSec;
  final String text;

  factory HubMusicLyricLine.fromJson(Map<String, dynamic> json) {
    final rawT = json['timeSec'];
    final timeSec = rawT is num ? rawT.toDouble() : double.tryParse('$rawT') ?? 0;
    return HubMusicLyricLine(
      timeSec: timeSec,
      text: (json['text'] ?? '').toString(),
    );
  }
}

class HubMusicLyricsView {
  const HubMusicLyricsView({
    required this.itemId,
    required this.neteaseId,
    this.rawLrc,
    this.lines = const <HubMusicLyricLine>[],
  });

  final String itemId;
  final String neteaseId;
  final String? rawLrc;
  final List<HubMusicLyricLine> lines;

  factory HubMusicLyricsView.fromJson(Map<String, dynamic> json) {
    final rawLines = json['lines'] is List<dynamic>
        ? json['lines'] as List<dynamic>
        : const <dynamic>[];
    return HubMusicLyricsView(
      itemId: (json['itemId'] ?? '').toString(),
      neteaseId: (json['neteaseId'] ?? '').toString(),
      rawLrc: _optStr(json['rawLrc']),
      lines: rawLines
          .whereType<Map<String, dynamic>>()
          .map(HubMusicLyricLine.fromJson)
          .toList(growable: false),
    );
  }
}

/// 书籍导入或换封面时服务端持久化下来的书脊装帧配方。
class HubBookSpineStyle {
  const HubBookSpineStyle({
    this.version = 4,
    required this.pattern,
    required this.primaryColor,
    this.secondaryColor,
    this.tertiaryColor,
    this.splitRatio,
    this.source = 'cover_sampled',
  });

  final int version;
  /// 'split_h' | 'obi' | 'tri_band' | 'gradient' | 'framed' | 'linen'
  final String pattern;
  final String primaryColor;
  final String? secondaryColor;
  final String? tertiaryColor;
  final double? splitRatio;
  final String source;

  factory HubBookSpineStyle.fromJson(Map<String, dynamic> json) {
    final rawRatio = json['splitRatio'];
    final parsedRatio = rawRatio is num
        ? rawRatio.toDouble()
        : (rawRatio is String ? double.tryParse(rawRatio) : null);
    final splitRatio =
        (parsedRatio != null && parsedRatio.isFinite) ? parsedRatio : null;
    return HubBookSpineStyle(
      version: _optInt(json['version']) ?? 1,
      pattern: _optStr(json['pattern']) ?? 'linen',
      primaryColor: _optStr(json['primaryColor']) ?? '#435C6B',
      secondaryColor: _optStr(json['secondaryColor']),
      tertiaryColor: _optStr(json['tertiaryColor']),
      splitRatio: splitRatio,
      source: _optStr(json['source']) ?? 'cover_sampled',
    );
  }
}

/// Spec 12 §4.2 · 影视观看来源（记录原生视频 App、用户手填链接或 OpenList 稳定片源路径，供一键拉起续看）。
class HubWatchSource {
  const HubWatchSource({
    required this.kind,
    this.appName,
    this.bundleId,
    this.url,
    this.openlistPath,
    this.openlistIsDir = false,
    this.openlistLastFile,
    this.updatedAt = 0,
    this.userEdited = false,
  });

  final String kind; // 'app' | 'url' | 'openlist'
  final String? appName;
  final String? bundleId;
  final String? url;
  final String? openlistPath;
  final bool openlistIsDir;
  final String? openlistLastFile;
  final int updatedAt;
  final bool userEdited;

  bool get isOpenList =>
      kind == 'openlist' && openlistPath != null && openlistPath!.trim().isNotEmpty;
  bool get hasApp => bundleId != null && bundleId!.trim().isNotEmpty;
  bool get hasUrl => url != null && url!.trim().isNotEmpty;
  bool get canLaunch => isOpenList || hasApp || hasUrl;

  String get displayLabel {
    if (isOpenList) {
      return openlistIsDir ? 'IINA · OpenList 剧集' : 'IINA · OpenList';
    }
    if (appName != null && appName!.trim().isNotEmpty) {
      return appName!.trim();
    }
    if (hasUrl) {
      final uri = Uri.tryParse(url!.trim());
      if (uri != null && uri.host.trim().isNotEmpty) {
        return uri.host.trim();
      }
      return '网页链接';
    }
    if (hasApp) return bundleId!.trim();
    return '';
  }

  factory HubWatchSource.fromJson(Map<String, dynamic> json) {
    final rawKind = _optStr(json['kind']);
    final bundleId = _optStr(json['bundleId']);
    final url = _optStr(json['url']);
    final openlistPath = _optStr(json['openlistPath']);
    final kind = rawKind == 'openlist' || (openlistPath != null && openlistPath.isNotEmpty)
        ? 'openlist'
        : rawKind == 'url'
            ? 'url'
            : rawKind == 'app'
                ? 'app'
                : ((url != null && url.isNotEmpty) && (bundleId == null || bundleId.isEmpty)
                    ? 'url'
                    : 'app');
    return HubWatchSource(
      kind: kind,
      appName: _optStr(json['appName']),
      bundleId: bundleId,
      url: url,
      openlistPath: openlistPath,
      openlistIsDir: json['openlistIsDir'] == true,
      openlistLastFile: _optStr(json['openlistLastFile']),
      updatedAt: _optInt(json['updatedAt']) ?? 0,
      userEdited: json['userEdited'] == true,
    );
  }
}

/// OpenList 只读影视片库配置视图（敏感 Token/密码只返 configured 布尔值）。
class HubOpenListConfig {
  const HubOpenListConfig({
    this.enabled = false,
    this.baseUrl = 'http://127.0.0.1:5244',
    this.rootPath = '/',
    this.authMode = 'guest',
    this.username = '',
    this.timeoutMs = 10000,
    this.tokenConfigured = false,
    this.passwordConfigured = false,
  });

  final bool enabled;
  final String baseUrl;
  final String rootPath;
  final String authMode; // 'guest' | 'token' | 'password'
  final String username;
  final int timeoutMs;
  final bool tokenConfigured;
  final bool passwordConfigured;

  factory HubOpenListConfig.fromJson(Map<String, dynamic> json) {
    return HubOpenListConfig(
      enabled: json['enabled'] == true,
      baseUrl: _optStr(json['baseUrl']) ?? 'http://127.0.0.1:5244',
      rootPath: _optStr(json['rootPath']) ?? '/',
      authMode: _optStr(json['authMode']) ?? 'guest',
      username: _optStr(json['username']) ?? '',
      timeoutMs: _optInt(json['timeoutMs']) ?? 10000,
      tokenConfigured: json['tokenConfigured'] == true,
      passwordConfigured: json['passwordConfigured'] == true,
    );
  }
}

class HubOpenListTestResult {
  const HubOpenListTestResult({
    required this.ok,
    required this.rootPath,
    required this.userBasePath,
    required this.itemCount,
  });

  final bool ok;
  final String rootPath;
  final String userBasePath;
  final int itemCount;

  factory HubOpenListTestResult.fromJson(Map<String, dynamic> json) {
    return HubOpenListTestResult(
      ok: json['ok'] == true,
      rootPath: _optStr(json['rootPath']) ?? '/',
      userBasePath: _optStr(json['userBasePath']) ?? '/',
      itemCount: _optInt(json['itemCount']) ?? 0,
    );
  }
}

class HubOpenListParsedMedia {
  const HubOpenListParsedMedia({
    required this.title,
    this.year,
    this.season,
    this.episode,
    this.mediaType = 'movie',
  });

  final String title;
  final int? year;
  final int? season;
  final int? episode;
  final String mediaType;

  factory HubOpenListParsedMedia.fromJson(Map<String, dynamic> json) {
    return HubOpenListParsedMedia(
      title: _optStr(json['title']) ?? '',
      year: _optInt(json['year']),
      season: _optInt(json['season']),
      episode: _optInt(json['episode']),
      mediaType: _optStr(json['mediaType']) ?? 'movie',
    );
  }
}

class HubOpenListEntry {
  const HubOpenListEntry({
    required this.name,
    required this.path,
    required this.isDir,
    required this.isVideo,
    this.size = 0,
    this.modified,
    this.hasSubtitle = false,
    required this.parsed,
    this.linkedItemId,
    this.linkedItemTitle,
  });

  final String name;
  final String path;
  final bool isDir;
  final bool isVideo;
  final int size;
  final String? modified;
  final bool hasSubtitle;
  final HubOpenListParsedMedia parsed;
  final String? linkedItemId;
  final String? linkedItemTitle;

  bool get isLinked => linkedItemId != null && linkedItemId!.isNotEmpty;

  factory HubOpenListEntry.fromJson(Map<String, dynamic> json) {
    final parsedRaw = json['parsed'];
    return HubOpenListEntry(
      name: _optStr(json['name']) ?? '',
      path: _optStr(json['path']) ?? '/',
      isDir: json['isDir'] == true,
      isVideo: json['isVideo'] == true,
      size: _optInt(json['size']) ?? 0,
      modified: _optStr(json['modified']),
      hasSubtitle: json['hasSubtitle'] == true,
      parsed: parsedRaw is Map<String, dynamic>
          ? HubOpenListParsedMedia.fromJson(parsedRaw)
          : HubOpenListParsedMedia(title: _optStr(json['name']) ?? ''),
      linkedItemId: _optStr(json['linkedItemId']),
      linkedItemTitle: _optStr(json['linkedItemTitle']),
    );
  }
}

class HubOpenListBrowseResult {
  const HubOpenListBrowseResult({
    required this.path,
    required this.rootPath,
    this.entries = const <HubOpenListEntry>[],
  });

  final String path;
  final String rootPath;
  final List<HubOpenListEntry> entries;

  factory HubOpenListBrowseResult.fromJson(Map<String, dynamic> json) {
    final rawEntries = json['entries'];
    return HubOpenListBrowseResult(
      path: _optStr(json['path']) ?? '/',
      rootPath: _optStr(json['rootPath']) ?? '/',
      entries: rawEntries is List<dynamic>
          ? rawEntries
              .whereType<Map<String, dynamic>>()
              .map(HubOpenListEntry.fromJson)
              .toList(growable: false)
          : const <HubOpenListEntry>[],
    );
  }
}

class HubOpenListEpisode {
  const HubOpenListEpisode({
    required this.name,
    required this.path,
    this.size = 0,
    this.season,
    this.episode,
    required this.label,
    this.hasSubtitle = false,
  });

  final String name;
  final String path;
  final int size;
  final int? season;
  final int? episode;
  final String label;
  final bool hasSubtitle;

  factory HubOpenListEpisode.fromJson(Map<String, dynamic> json) {
    return HubOpenListEpisode(
      name: _optStr(json['name']) ?? '',
      path: _optStr(json['path']) ?? '',
      size: _optInt(json['size']) ?? 0,
      season: _optInt(json['season']),
      episode: _optInt(json['episode']),
      label: _optStr(json['label']) ?? _optStr(json['name']) ?? '',
      hasSubtitle: json['hasSubtitle'] == true,
    );
  }
}

class HubOpenListPlayback {
  const HubOpenListPlayback({
    required this.filePath,
    required this.fileName,
    required this.playUrl,
    required this.iinaUrl,
    this.subtitleUrl,
    this.subtitleName,
    this.size = 0,
    this.isDirSource = false,
    this.season,
    this.episode,
    this.episodes = const <HubOpenListEpisode>[],
    this.itemId,
    this.title,
  });

  final String filePath;
  final String fileName;
  final String playUrl;
  final String iinaUrl;
  final String? subtitleUrl;
  final String? subtitleName;
  final int size;
  final bool isDirSource;
  final int? season;
  final int? episode;
  final List<HubOpenListEpisode> episodes;
  final String? itemId;
  final String? title;

  factory HubOpenListPlayback.fromJson(Map<String, dynamic> json) {
    final rawEps = json['episodes'];
    return HubOpenListPlayback(
      filePath: _optStr(json['filePath']) ?? '',
      fileName: _optStr(json['fileName']) ?? '',
      playUrl: _optStr(json['playUrl']) ?? '',
      iinaUrl: _optStr(json['iinaUrl']) ?? '',
      subtitleUrl: _optStr(json['subtitleUrl']),
      subtitleName: _optStr(json['subtitleName']),
      size: _optInt(json['size']) ?? 0,
      isDirSource: json['isDirSource'] == true,
      season: _optInt(json['season']),
      episode: _optInt(json['episode']),
      episodes: rawEps is List<dynamic>
          ? rawEps
              .whereType<Map<String, dynamic>>()
              .map(HubOpenListEpisode.fromJson)
              .toList(growable: false)
          : const <HubOpenListEpisode>[],
      itemId: _optStr(json['itemId']),
      title: _optStr(json['title']),
    );
  }
}

class HubOpenListMergedEntry {
  const HubOpenListMergedEntry({
    required this.path,
    required this.item,
    this.replacedWatchSource = false,
  });

  final String path;
  final HubItemSummary item;
  final bool replacedWatchSource;

  factory HubOpenListMergedEntry.fromJson(Map<String, dynamic> json) {
    final rawItem = json['item'];
    return HubOpenListMergedEntry(
      path: _optStr(json['path']) ?? '',
      item: HubItemSummary.fromJson(
        rawItem is Map<String, dynamic> ? rawItem : const <String, dynamic>{},
      ),
      replacedWatchSource: json['replacedWatchSource'] == true,
    );
  }
}

class HubOpenListSkippedEntry {
  const HubOpenListSkippedEntry({
    required this.path,
    required this.itemId,
    required this.title,
    this.reason = 'same_path',
    this.existingWatchSource,
  });

  final String path;
  final String itemId;
  final String title;
  final String reason; // 'same_path' | 'watch_source_conflict'
  final HubWatchSource? existingWatchSource;

  bool get isWatchSourceConflict => reason == 'watch_source_conflict';

  factory HubOpenListSkippedEntry.fromJson(Map<String, dynamic> json) {
    final rawWs = json['existingWatchSource'];
    return HubOpenListSkippedEntry(
      path: _optStr(json['path']) ?? '',
      itemId: _optStr(json['itemId']) ?? '',
      title: _optStr(json['title']) ?? '',
      reason: _optStr(json['reason']) ?? 'same_path',
      existingWatchSource: rawWs is Map<String, dynamic>
          ? HubWatchSource.fromJson(rawWs)
          : null,
    );
  }
}

class HubOpenListImportResult {
  const HubOpenListImportResult({
    this.imported = const <HubItemSummary>[],
    this.merged = const <HubOpenListMergedEntry>[],
    this.skipped = const <HubOpenListSkippedEntry>[],
    int? skippedCount,
    this.errors = const <String>[],
    this.totalCandidates,
    this.alreadyImportedCount = 0,
    this.remainingCount = 0,
    this.stoppedReason,
    this.rateLimited = false,
    this.rateLimitMessage,
  }) : _skippedCount = skippedCount;

  final List<HubItemSummary> imported;
  final List<HubOpenListMergedEntry> merged;
  final List<HubOpenListSkippedEntry> skipped;
  final int? _skippedCount;
  int get skippedCount => _skippedCount ?? skipped.length;
  final List<String> errors;
  final int? totalCandidates;
  final int alreadyImportedCount;
  final int remainingCount;
  final String? stoppedReason; // 'max_items' | 'rate_limited' | 'aborted'
  final bool rateLimited;
  final String? rateLimitMessage;

  factory HubOpenListImportResult.fromJson(Map<String, dynamic> json) {
    final rawImp = json['imported'];
    final rawMerged = json['merged'];
    final rawSkip = json['skipped'];
    final rawErr = json['errors'];
    final skippedList = rawSkip is List<dynamic>
        ? rawSkip
            .whereType<Map<String, dynamic>>()
            .map(HubOpenListSkippedEntry.fromJson)
            .toList(growable: false)
        : const <HubOpenListSkippedEntry>[];
    return HubOpenListImportResult(
      imported: rawImp is List<dynamic>
          ? rawImp
              .whereType<Map<String, dynamic>>()
              .map(HubItemSummary.fromJson)
              .toList(growable: false)
          : const <HubItemSummary>[],
      merged: rawMerged is List<dynamic>
          ? rawMerged
              .whereType<Map<String, dynamic>>()
              .map(HubOpenListMergedEntry.fromJson)
              .toList(growable: false)
          : const <HubOpenListMergedEntry>[],
      skipped: skippedList,
      skippedCount: skippedList.length,
      errors: rawErr is List<dynamic>
          ? rawErr
              .whereType<Map<String, dynamic>>()
              .map((e) => _optStr(e['error']) ?? _optStr(e['path']) ?? '导入失败')
              .toList(growable: false)
          : const <String>[],
      totalCandidates: _optInt(json['totalCandidates']),
      alreadyImportedCount: _optInt(json['alreadyImportedCount']) ?? 0,
      remainingCount: _optInt(json['remainingCount']) ?? 0,
      stoppedReason: _optStr(json['stoppedReason']),
      rateLimited: json['rateLimited'] == true,
      rateLimitMessage: _optStr(json['rateLimitMessage']),
    );
  }
}

class HubMergeResult {
  const HubMergeResult({
    required this.detail,
    required this.mergedFromId,
    this.movedParticipants = 0,
    this.movedNotes = 0,
    this.movedPlots = 0,
    this.movedActivityLinks = 0,
  });

  final HubItemDetail detail;
  final String mergedFromId;
  final int movedParticipants;
  final int movedNotes;
  final int movedPlots;
  final int movedActivityLinks;

  factory HubMergeResult.fromJson(Map<String, dynamic> json) {
    final rawDetail = json['detail'];
    final rawMoved = json['moved'];
    final moved = rawMoved is Map<String, dynamic> ? rawMoved : const <String, dynamic>{};
    return HubMergeResult(
      detail: HubItemDetail.fromJson(
        rawDetail is Map<String, dynamic> ? rawDetail : const <String, dynamic>{},
      ),
      mergedFromId: _optStr(json['mergedFromId']) ?? '',
      movedParticipants: _optInt(moved['participants']) ?? 0,
      movedNotes: _optInt(moved['notes']) ?? 0,
      movedPlots: _optInt(moved['plots']) ?? 0,
      movedActivityLinks: _optInt(moved['activityLinks']) ?? 0,
    );
  }
}

String hubFormatBytes(int bytes) {
  if (bytes <= 0) return '';
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes >= gb) return '${(bytes / gb).toStringAsFixed(1)} GB';
  if (bytes >= mb) return '${(bytes / mb).toStringAsFixed(0)} MB';
  if (bytes >= kb) return '${(bytes / kb).toStringAsFixed(0)} KB';
  return '$bytes B';
}

class HubItemRecord {
  const HubItemRecord({
    required this.id,
    required this.kind,
    required this.title,
    this.subtitle,
    this.creator,
    this.year,
    this.overview,
    this.coverMediaHash,
    this.coverUrl,
    this.tags = const <String>[],
    this.externalRef,
    this.memoryThreadPath,
    this.mediaType,
    this.tmdbId,
    this.cast = const <String>[],
    this.seasons,
    this.episodes,
    this.runtimeMin,
    this.watchSource,
    this.musicType,
    this.neteaseId,
    this.albumName,
    this.albumId,
    this.durationSec,
    this.trackCount,
    this.isCustomPlaylist = false,
    this.tracks = const <HubMusicTrackEntry>[],
    this.bookFormat,
    this.bookHasContent = false,
    this.chapterCount,
    this.bookTotalChars,
    this.bookFileName,
    this.bookIsbn,
    this.bookPublisher,
    this.bookSpineStyle,
    this.lockedFields = const <String>[],
    this.enrichStatus = 'none',
    this.createdBy = 'user',
    this.createdAt = 0,
    this.updatedAt = 0,
  });

  final String id;
  final String kind;
  final String title;
  final String? subtitle;
  final String? creator;
  final int? year;
  final String? overview;
  final String? coverMediaHash;
  final String? coverUrl;
  final List<String> tags;
  final String? externalRef;
  final String? memoryThreadPath;
  // 影视专属字段
  final String? mediaType;
  final int? tmdbId;
  final List<String> cast;
  final int? seasons;
  final int? episodes;
  final int? runtimeMin;
  final HubWatchSource? watchSource;
  // 音乐专属字段（Phase 1b）
  final String? musicType; // 'track' | 'album' | 'playlist'
  final String? neteaseId;
  final String? albumName;
  final String? albumId;
  final int? durationSec;
  final int? trackCount;
  final bool isCustomPlaylist;
  final List<HubMusicTrackEntry> tracks;
  // 书房专属字段（Phase 2）
  final String? bookFormat;
  final bool bookHasContent;
  final int? chapterCount;
  final int? bookTotalChars;
  final String? bookFileName;
  final String? bookIsbn;
  final String? bookPublisher;
  final HubBookSpineStyle? bookSpineStyle;
  final List<String> lockedFields;
  final String enrichStatus;
  final String createdBy;
  final int createdAt;
  final int updatedAt;

  bool get isScreen => kind == 'screen';
  bool get isMusic => kind == 'music';
  bool get isBook => kind == 'book';

  factory HubItemRecord.fromJson(Map<String, dynamic> json) {
    final meta = json['meta'] is Map<String, dynamic>
        ? json['meta'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawTracks = meta['tracks'] is List<dynamic>
        ? meta['tracks'] as List<dynamic>
        : const <dynamic>[];
    return HubItemRecord(
      id: (json['id'] ?? '').toString(),
      kind: (json['kind'] ?? 'screen').toString(),
      title: (json['title'] ?? '').toString(),
      subtitle: _optStr(json['subtitle']),
      creator: _optStr(json['creator']),
      year: _optInt(json['year']),
      overview: _optStr(json['overview']),
      coverMediaHash: _optStr(json['coverMediaHash']),
      coverUrl: _optStr(json['coverUrl']),
      tags: _strList(json['tags']),
      externalRef: _optStr(json['externalRef']),
      memoryThreadPath: _optStr(json['memoryThreadPath']),
      mediaType: _optStr(meta['mediaType']),
      tmdbId: _optInt(meta['tmdbId']),
      cast: _strList(meta['cast']),
      seasons: _optInt(meta['seasons']),
      episodes: _optInt(meta['episodes']),
      runtimeMin: _optInt(meta['runtimeMin']),
      watchSource: meta['watchSource'] is Map<String, dynamic>
          ? HubWatchSource.fromJson(meta['watchSource'] as Map<String, dynamic>)
          : null,
      musicType: _optStr(meta['musicType']),
      neteaseId: _optStr(meta['neteaseId']),
      albumName: _optStr(meta['albumName']),
      albumId: _optStr(meta['albumId']),
      durationSec: _optInt(meta['durationSec']),
      trackCount: _optInt(meta['trackCount']),
      isCustomPlaylist: meta['isCustomPlaylist'] == true,
      tracks: rawTracks
          .whereType<Map<String, dynamic>>()
          .map(HubMusicTrackEntry.fromJson)
          .toList(growable: false),
      bookFormat: _optStr(meta['format']),
      bookHasContent: meta['hasContent'] == true,
      chapterCount: _optInt(meta['chapterCount']),
      bookTotalChars: _optInt(meta['totalChars']),
      bookFileName: _optStr(meta['fileName']),
      bookIsbn: _optStr(meta['isbn']),
      bookPublisher: _optStr(meta['publisher']),
      bookSpineStyle: meta['spineStyle'] is Map<String, dynamic>
          ? HubBookSpineStyle.fromJson(meta['spineStyle'] as Map<String, dynamic>)
          : null,
      lockedFields: _strList(json['lockedFields']),
      enrichStatus: (json['enrichStatus'] ?? 'none').toString(),
      createdBy: (json['createdBy'] ?? 'user').toString(),
      createdAt: _optInt(json['createdAt']) ?? 0,
      updatedAt: _optInt(json['updatedAt']) ?? 0,
    );
  }
}

class HubParticipantRecord {
  const HubParticipantRecord({
    required this.itemId,
    required this.actor,
    required this.status,
    this.mode = 'solo',
    this.progressUnit,
    this.progressValue = 0,
    this.furthestProgressValue = 0,
    this.progressMax,
    this.progressLabel,
    this.stance,
    this.impression,
    this.updatedAt = 0,
  });

  final String itemId;
  final String actor;
  final String status;
  final String mode;
  final String? progressUnit;
  final int progressValue;
  final int furthestProgressValue;
  final int? progressMax;
  final String? progressLabel;
  final String? stance;
  final String? impression;
  final int updatedAt;

  factory HubParticipantRecord.fromJson(Map<String, dynamic> json) {
    final progressValue = _optInt(json['progressValue']) ?? 0;
    final rawFurthest = _optInt(json['furthestProgressValue']) ?? 0;
    return HubParticipantRecord(
      itemId: (json['itemId'] ?? '').toString(),
      actor: (json['actor'] ?? 'user').toString(),
      status: (json['status'] ?? 'want').toString(),
      mode: (json['mode'] ?? 'solo').toString(),
      progressUnit: _optStr(json['progressUnit']),
      progressValue: progressValue,
      furthestProgressValue: rawFurthest > progressValue ? rawFurthest : progressValue,
      progressMax: _optInt(json['progressMax']),
      progressLabel: _optStr(json['progressLabel']),
      stance: _optStr(json['stance']),
      impression: _optStr(json['impression']),
      updatedAt: _optInt(json['updatedAt']) ?? 0,
    );
  }
}

class HubRecentNoteHint {
  const HubRecentNoteHint({
    required this.noteId,
    required this.anchorOrder,
    this.anchorLabel,
    this.chapterIndex,
    this.paraIndex,
    this.isReplyToUser = false,
    this.inReadRange = false,
    this.updatedAt = 0,
  });

  final String noteId;
  final int anchorOrder;
  final String? anchorLabel;
  final int? chapterIndex;
  final int? paraIndex;
  final bool isReplyToUser;
  final bool inReadRange;
  final int updatedAt;

  factory HubRecentNoteHint.fromJson(Map<String, dynamic> json) {
    return HubRecentNoteHint(
      noteId: (json['noteId'] ?? '').toString(),
      anchorOrder: _optInt(json['anchorOrder']) ?? 0,
      anchorLabel: _optStr(json['anchorLabel']),
      chapterIndex: _optInt(json['chapterIndex']),
      paraIndex: _optInt(json['paraIndex']),
      isReplyToUser: json['isReplyToUser'] == true,
      inReadRange: json['inReadRange'] == true,
      updatedAt: _optInt(json['updatedAt']) ?? 0,
    );
  }
}

class HubNoteView {
  const HubNoteView({
    required this.id,
    required this.itemId,
    required this.actor,
    required this.noteType,
    this.anchorOrder = 0,
    this.anchorLabel,
    this.spoilerGuard = true,
    this.locked = false,
    this.quoteText,
    this.body,
    this.openedByOtherAt,
    this.replyToNoteId,
    this.createdAt = 0,
    this.updatedAt = 0,
  });

  final String id;
  final String itemId;
  final String actor;
  final String noteType;
  final int anchorOrder;
  final String? anchorLabel;
  final bool spoilerGuard;
  final bool locked;
  final String? quoteText;
  final String? body;
  final int? openedByOtherAt;
  final String? replyToNoteId;
  final int createdAt;
  final int updatedAt;

  factory HubNoteView.fromJson(Map<String, dynamic> json) {
    return HubNoteView(
      id: (json['id'] ?? '').toString(),
      itemId: (json['itemId'] ?? '').toString(),
      actor: (json['actor'] ?? 'user').toString(),
      noteType: (json['noteType'] ?? 'note').toString(),
      anchorOrder: _optInt(json['anchorOrder']) ?? 0,
      anchorLabel: _optStr(json['anchorLabel']),
      spoilerGuard: json['spoilerGuard'] != false,
      locked: json['locked'] == true,
      quoteText: _optStr(json['quoteText']),
      body: _optStr(json['body']),
      openedByOtherAt: _optInt(json['openedByOtherAt']),
      replyToNoteId: _optStr(json['replyToNoteId']),
      createdAt: _optInt(json['createdAt']) ?? 0,
      updatedAt: _optInt(json['updatedAt']) ?? 0,
    );
  }
}

/// 将批注列表规整为「主纸条 + 按时间顺序排开的接茬小纸条」两层扁平结构。
/// 找不到根纸条的孤立回复自动提升为独立主纸条，避免丢失内容。
List<({HubNoteView root, List<HubNoteView> replies})> groupHubNotesTwoLevel(
  List<HubNoteView> notes,
) {
  final byId = <String, HubNoteView>{for (final n in notes) n.id: n};
  final repliesByRoot = <String, List<HubNoteView>>{};
  final roots = <HubNoteView>[];
  for (final n in notes) {
    final parentId = n.replyToNoteId;
    if (parentId != null && parentId.isNotEmpty && byId.containsKey(parentId)) {
      repliesByRoot.putIfAbsent(parentId, () => <HubNoteView>[]).add(n);
    } else {
      roots.add(n);
    }
  }
  return <({HubNoteView root, List<HubNoteView> replies})>[
    for (final root in roots)
      (
        root: root,
        replies: (repliesByRoot[root.id] ?? <HubNoteView>[])
          ..sort((a, b) => a.createdAt.compareTo(b.createdAt)),
      ),
  ];
}

class HubPlotEntryView {
  const HubPlotEntryView({
    required this.id,
    required this.itemId,
    this.anchorOrder = 0,
    this.anchorLabel = '',
    this.source = 'cinema_digest',
    this.activitySessionId,
    this.locked = false,
    this.body,
    this.createdAt = 0,
  });

  final String id;
  final String itemId;
  final int anchorOrder;
  final String anchorLabel;
  final String source;
  final String? activitySessionId;
  final bool locked;
  final String? body;
  final int createdAt;

  factory HubPlotEntryView.fromJson(Map<String, dynamic> json) {
    return HubPlotEntryView(
      id: (json['id'] ?? '').toString(),
      itemId: (json['itemId'] ?? '').toString(),
      anchorOrder: _optInt(json['anchorOrder']) ?? 0,
      anchorLabel: (json['anchorLabel'] ?? '').toString(),
      source: (json['source'] ?? 'cinema_digest').toString(),
      activitySessionId: _optStr(json['activitySessionId']),
      locked: json['locked'] == true,
      body: _optStr(json['body']),
      createdAt: _optInt(json['createdAt']) ?? 0,
    );
  }
}

class HubItemSummary {
  const HubItemSummary({
    required this.item,
    this.userParticipant,
    this.residentParticipant,
    this.noteCount = 0,
    this.plotCount = 0,
    this.hasUnreadUpdate = false,
    this.unreadReason,
    this.recentNoteHint,
  });

  final HubItemRecord item;
  final HubParticipantRecord? userParticipant;
  final HubParticipantRecord? residentParticipant;
  final int noteCount;
  final int plotCount;
  final bool hasUnreadUpdate;
  final String? unreadReason;
  final HubRecentNoteHint? recentNoteHint;

  factory HubItemSummary.fromJson(Map<String, dynamic> json) {
    final parts = json['participants'] is Map<String, dynamic>
        ? json['participants'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawHint = json['recentNoteHint'];
    return HubItemSummary(
      item: HubItemRecord.fromJson(
        json['item'] is Map<String, dynamic>
            ? json['item'] as Map<String, dynamic>
            : const <String, dynamic>{},
      ),
      userParticipant: parts['user'] is Map<String, dynamic>
          ? HubParticipantRecord.fromJson(parts['user'] as Map<String, dynamic>)
          : null,
      residentParticipant: parts['resident'] is Map<String, dynamic>
          ? HubParticipantRecord.fromJson(parts['resident'] as Map<String, dynamic>)
          : null,
      noteCount: _optInt(json['noteCount']) ?? 0,
      plotCount: _optInt(json['plotCount']) ?? 0,
      hasUnreadUpdate: json['hasUnreadUpdate'] == true,
      unreadReason: _optStr(json['unreadReason']),
      recentNoteHint: rawHint is Map<String, dynamic>
          ? HubRecentNoteHint.fromJson(rawHint)
          : null,
    );
  }
}

class HubItemDetail {
  const HubItemDetail({
    required this.item,
    this.userParticipant,
    this.residentParticipant,
    this.notes = const <HubNoteView>[],
    this.plots = const <HubPlotEntryView>[],
  });

  final HubItemRecord item;
  final HubParticipantRecord? userParticipant;
  final HubParticipantRecord? residentParticipant;
  final List<HubNoteView> notes;
  final List<HubPlotEntryView> plots;

  factory HubItemDetail.fromJson(Map<String, dynamic> json) {
    final parts = json['participants'] is Map<String, dynamic>
        ? json['participants'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawNotes = json['notes'] is List<dynamic> ? json['notes'] as List<dynamic> : const <dynamic>[];
    final rawPlots = json['plots'] is List<dynamic> ? json['plots'] as List<dynamic> : const <dynamic>[];
    return HubItemDetail(
      item: HubItemRecord.fromJson(
        json['item'] is Map<String, dynamic>
            ? json['item'] as Map<String, dynamic>
            : const <String, dynamic>{},
      ),
      userParticipant: parts['user'] is Map<String, dynamic>
          ? HubParticipantRecord.fromJson(parts['user'] as Map<String, dynamic>)
          : null,
      residentParticipant: parts['resident'] is Map<String, dynamic>
          ? HubParticipantRecord.fromJson(parts['resident'] as Map<String, dynamic>)
          : null,
      notes: rawNotes
          .whereType<Map<String, dynamic>>()
          .map(HubNoteView.fromJson)
          .toList(growable: false),
      plots: rawPlots
          .whereType<Map<String, dynamic>>()
          .map(HubPlotEntryView.fromJson)
          .toList(growable: false),
    );
  }
}

class TmdbSearchCandidate {
  const TmdbSearchCandidate({
    required this.tmdbId,
    required this.mediaType,
    required this.title,
    this.originalTitle,
    this.year,
    this.overview,
    this.posterUrl,
  });

  final int tmdbId;
  final String mediaType;
  final String title;
  final String? originalTitle;
  final int? year;
  final String? overview;
  final String? posterUrl;

  factory TmdbSearchCandidate.fromJson(Map<String, dynamic> json) {
    return TmdbSearchCandidate(
      tmdbId: _optInt(json['tmdbId']) ?? 0,
      mediaType: (json['mediaType'] ?? 'tv').toString(),
      title: (json['title'] ?? '').toString(),
      originalTitle: _optStr(json['originalTitle']),
      year: _optInt(json['year']),
      overview: _optStr(json['overview']),
      posterUrl: _optStr(json['posterUrl']),
    );
  }
}

class HubBookChapterSummary {
  const HubBookChapterSummary({
    required this.chapterIndex,
    required this.title,
    this.charCount = 0,
    this.paraCount = 0,
    this.depth = 0,
  });

  final int chapterIndex;
  final String title;
  final int charCount;
  final int paraCount;
  final int depth;

  factory HubBookChapterSummary.fromJson(Map<String, dynamic> json) {
    return HubBookChapterSummary(
      chapterIndex: _optInt(json['chapterIndex']) ?? 1,
      title: (json['title'] ?? '').toString(),
      charCount: _optInt(json['charCount']) ?? 0,
      paraCount: _optInt(json['paraCount']) ?? 0,
      depth: _optInt(json['depth']) ?? 0,
    );
  }
}

class HubBookParticipantCoord {
  const HubBookParticipantCoord({
    required this.chapterIndex,
    required this.paraIndex,
    required this.status,
  });

  final int chapterIndex;
  final int paraIndex;
  final String status;

  factory HubBookParticipantCoord.fromJson(Map<String, dynamic> json) {
    return HubBookParticipantCoord(
      chapterIndex: _optInt(json['chapterIndex']) ?? 0,
      paraIndex: _optInt(json['paraIndex']) ?? 0,
      status: (json['status'] ?? 'want').toString(),
    );
  }
}

class HubBookTocEntry {
  const HubBookTocEntry({
    required this.title,
    required this.chapterIndex,
    this.paraIndex = 0,
    this.depth = 0,
  });

  final String title;
  final int chapterIndex;
  final int paraIndex;
  final int depth;

  factory HubBookTocEntry.fromJson(Map<String, dynamic> json) {
    return HubBookTocEntry(
      title: (json['title'] ?? '').toString(),
      chapterIndex: _optInt(json['chapterIndex']) ?? 1,
      paraIndex: _optInt(json['paraIndex']) ?? 0,
      depth: _optInt(json['depth']) ?? 0,
    );
  }
}

class HubBookTocView {
  const HubBookTocView({
    required this.itemId,
    required this.title,
    this.format,
    this.hasContent = false,
    this.chapterCount = 0,
    this.totalChars = 0,
    this.chapters = const <HubBookChapterSummary>[],
    this.tocEntries = const <HubBookTocEntry>[],
    this.userCoord,
    this.residentCoord,
    this.recentNoteHint,
    this.recentNoteHints = const <HubRecentNoteHint>[],
  });

  final String itemId;
  final String title;
  final String? format;
  final bool hasContent;
  final int chapterCount;
  final int totalChars;
  final List<HubBookChapterSummary> chapters;
  final List<HubBookTocEntry> tocEntries;
  final HubBookParticipantCoord? userCoord;
  final HubBookParticipantCoord? residentCoord;
  final HubRecentNoteHint? recentNoteHint;
  final List<HubRecentNoteHint> recentNoteHints;

  /// 兼容仅传单条 `recentNoteHint` 的构造方式，统一返回去重后的提示列表。
  List<HubRecentNoteHint> get effectiveRecentNoteHints => recentNoteHints.isNotEmpty
      ? recentNoteHints
      : (recentNoteHint != null
            ? <HubRecentNoteHint>[recentNoteHint!]
            : const <HubRecentNoteHint>[]);

  factory HubBookTocView.fromJson(Map<String, dynamic> json) {
    final rawChapters = json['chapters'] is List<dynamic>
        ? json['chapters'] as List<dynamic>
        : const <dynamic>[];
    final rawTocEntries = json['tocEntries'] is List<dynamic>
        ? json['tocEntries'] as List<dynamic>
        : const <dynamic>[];
    final parts = json['participants'] is Map<String, dynamic>
        ? json['participants'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawUser = parts['user'];
    final rawResident = parts['resident'];
    final rawHint = json['recentNoteHint'];
    final parsedHint = rawHint is Map<String, dynamic>
        ? HubRecentNoteHint.fromJson(rawHint)
        : null;
    final rawHints = json['recentNoteHints'] is List<dynamic>
        ? json['recentNoteHints'] as List<dynamic>
        : const <dynamic>[];
    final parsedHints = rawHints
        .whereType<Map<String, dynamic>>()
        .map(HubRecentNoteHint.fromJson)
        .toList(growable: false);
    return HubBookTocView(
      itemId: (json['itemId'] ?? '').toString(),
      title: (json['title'] ?? '').toString(),
      format: _optStr(json['format']),
      hasContent: json['hasContent'] == true,
      chapterCount: _optInt(json['chapterCount']) ?? rawChapters.length,
      totalChars: _optInt(json['totalChars']) ?? 0,
      chapters: rawChapters
          .whereType<Map<String, dynamic>>()
          .map(HubBookChapterSummary.fromJson)
          .toList(growable: false),
      tocEntries: rawTocEntries
          .whereType<Map<String, dynamic>>()
          .map(HubBookTocEntry.fromJson)
          .toList(growable: false),
      userCoord: rawUser is Map<String, dynamic>
          ? HubBookParticipantCoord.fromJson(rawUser)
          : null,
      residentCoord: rawResident is Map<String, dynamic>
          ? HubBookParticipantCoord.fromJson(rawResident)
          : null,
      recentNoteHint: parsedHint,
      recentNoteHints: parsedHints.isNotEmpty
          ? parsedHints
          : (parsedHint != null
                ? <HubRecentNoteHint>[parsedHint]
                : const <HubRecentNoteHint>[]),
    );
  }
}

class HubBookChapterDetail {
  const HubBookChapterDetail({
    required this.itemId,
    required this.chapterIndex,
    required this.title,
    this.charCount = 0,
    this.paraCount = 0,
    this.totalChapters = 1,
    this.paragraphs = const <String>[],
    this.notes = const <HubNoteView>[],
    this.footnotes = const <String, String>{},
  });

  final String itemId;
  final int chapterIndex;
  final String title;
  final int charCount;
  final int paraCount;
  final int totalChapters;
  final List<String> paragraphs;
  final List<HubNoteView> notes;
  final Map<String, String> footnotes;

  factory HubBookChapterDetail.fromJson(Map<String, dynamic> json) {
    final rawParas = json['paragraphs'] is List<dynamic>
        ? json['paragraphs'] as List<dynamic>
        : const <dynamic>[];
    final rawNotes = json['notes'] is List<dynamic>
        ? json['notes'] as List<dynamic>
        : const <dynamic>[];
    final rawFootnotes = json['footnotes'];
    final footnotes = <String, String>{};
    if (rawFootnotes is Map) {
      for (final e in rawFootnotes.entries) {
        final k = e.key?.toString().trim() ?? '';
        final v = e.value is String ? (e.value as String).trim() : '';
        if (k.isNotEmpty && v.isNotEmpty) {
          footnotes[k] = v;
        }
      }
    }
    return HubBookChapterDetail(
      itemId: (json['itemId'] ?? '').toString(),
      chapterIndex: _optInt(json['chapterIndex']) ?? 1,
      title: (json['title'] ?? '').toString(),
      charCount: _optInt(json['charCount']) ?? 0,
      paraCount: _optInt(json['paraCount']) ?? rawParas.length,
      totalChapters: _optInt(json['totalChapters']) ?? 1,
      paragraphs: rawParas.whereType<String>().toList(growable: false),
      notes: rawNotes
          .whereType<Map<String, dynamic>>()
          .map(HubNoteView.fromJson)
          .toList(growable: false),
      footnotes: footnotes,
    );
  }
}

/// 书内全文检索的单条命中。
class HubBookSearchHit {
  const HubBookSearchHit({
    required this.chapterIndex,
    required this.chapterTitle,
    required this.paraIndex,
    required this.snippet,
    required this.matchStart,
    required this.matchLength,
  });

  final int chapterIndex;
  final String chapterTitle;
  final int paraIndex;
  final String snippet;
  final int matchStart;
  final int matchLength;

  factory HubBookSearchHit.fromJson(Map<String, dynamic> json) {
    return HubBookSearchHit(
      chapterIndex: _optInt(json['chapterIndex']) ?? 1,
      chapterTitle: (json['chapterTitle'] ?? '').toString(),
      paraIndex: _optInt(json['paraIndex']) ?? 0,
      snippet: (json['snippet'] ?? '').toString(),
      matchStart: _optInt(json['matchStart']) ?? 0,
      matchLength: _optInt(json['matchLength']) ?? 0,
    );
  }
}

/// 书内全文检索结果。
class HubBookSearchResult {
  const HubBookSearchResult({
    required this.itemId,
    required this.query,
    this.totalMatches = 0,
    this.truncated = false,
    this.hits = const <HubBookSearchHit>[],
  });

  final String itemId;
  final String query;
  final int totalMatches;
  final bool truncated;
  final List<HubBookSearchHit> hits;

  factory HubBookSearchResult.fromJson(Map<String, dynamic> json) {
    final rawHits = json['hits'] is List<dynamic>
        ? json['hits'] as List<dynamic>
        : const <dynamic>[];
    return HubBookSearchResult(
      itemId: (json['itemId'] ?? '').toString(),
      query: (json['query'] ?? '').toString(),
      totalMatches: _optInt(json['totalMatches']) ?? 0,
      truncated: json['truncated'] == true,
      hits: rawHits
          .whereType<Map<String, dynamic>>()
          .map(HubBookSearchHit.fromJson)
          .toList(growable: false),
    );
  }
}

String? _optStr(Object? v) {
  if (v is! String) return null;
  final t = v.trim();
  return t.isEmpty ? null : t;
}

int? _optInt(Object? v) {
  if (v is int) return v;
  if (v is num) return v.toInt();
  if (v is String) return int.tryParse(v.trim());
  return null;
}

List<String> _strList(Object? v) {
  if (v is! List<dynamic>) return const <String>[];
  return v
      .whereType<String>()
      .map((e) => e.trim())
      .where((e) => e.isNotEmpty)
      .toList(growable: false);
}
