/// 「架子」（Activity Hub Phase 1a · 影视）数据模型（对应 docs/spec/07-activity-hub.md §7.1）。
library;

const List<String> hubParticipantStatuses = <String>[
  'want',
  'doing',
  'done',
  'paused',
  'dropped',
];

const List<String> hubStances = <String>['loved', 'liked', 'mixed', 'meh'];

String hubStatusLabel(String? status) => switch (status) {
      'want' => '想看',
      'doing' => '在看',
      'done' => '看过',
      'paused' => '搁置',
      'dropped' => '弃坑',
      _ => '未标记',
    };

String hubStanceLabel(String? stance) => switch (stance) {
      'loved' => '很喜欢',
      'liked' => '不错',
      'mixed' => '复杂',
      'meh' => '一般',
      _ => '',
    };

String hubEnrichStatusLabel(String status) => switch (status) {
      'pending' => 'TMDB 补全中',
      'no_key' => '未配 TMDB Key',
      'not_found' => 'TMDB 未查到',
      'failed' => 'TMDB 补全失败',
      'done' => 'TMDB 已建档',
      _ => '',
    };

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
  final String? mediaType;
  final int? tmdbId;
  final List<String> cast;
  final int? seasons;
  final int? episodes;
  final int? runtimeMin;
  final List<String> lockedFields;
  final String enrichStatus;
  final String createdBy;
  final int createdAt;
  final int updatedAt;

  factory HubItemRecord.fromJson(Map<String, dynamic> json) {
    final meta = json['meta'] is Map<String, dynamic>
        ? json['meta'] as Map<String, dynamic>
        : const <String, dynamic>{};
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
    this.progressValue = 0,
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
  final int progressValue;
  final int? progressMax;
  final String? progressLabel;
  final String? stance;
  final String? impression;
  final int updatedAt;

  factory HubParticipantRecord.fromJson(Map<String, dynamic> json) {
    return HubParticipantRecord(
      itemId: (json['itemId'] ?? '').toString(),
      actor: (json['actor'] ?? 'user').toString(),
      status: (json['status'] ?? 'want').toString(),
      mode: (json['mode'] ?? 'solo').toString(),
      progressValue: _optInt(json['progressValue']) ?? 0,
      progressMax: _optInt(json['progressMax']),
      progressLabel: _optStr(json['progressLabel']),
      stance: _optStr(json['stance']),
      impression: _optStr(json['impression']),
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
      createdAt: _optInt(json['createdAt']) ?? 0,
      updatedAt: _optInt(json['updatedAt']) ?? 0,
    );
  }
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
  });

  final HubItemRecord item;
  final HubParticipantRecord? userParticipant;
  final HubParticipantRecord? residentParticipant;
  final int noteCount;
  final int plotCount;

  factory HubItemSummary.fromJson(Map<String, dynamic> json) {
    final parts = json['participants'] is Map<String, dynamic>
        ? json['participants'] as Map<String, dynamic>
        : const <String, dynamic>{};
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

String? _optStr(Object? raw) {
  if (raw is! String) return null;
  final t = raw.trim();
  return t.isEmpty ? null : t;
}

int? _optInt(Object? raw) {
  if (raw is int) return raw;
  if (raw is num) return raw.toInt();
  return null;
}

List<String> _strList(Object? raw) {
  if (raw is! List<dynamic>) return const <String>[];
  return raw
      .whereType<String>()
      .map((s) => s.trim())
      .where((s) => s.isNotEmpty)
      .toList(growable: false);
}
