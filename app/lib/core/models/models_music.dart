part of 'models.dart';

@immutable
class MusicSettings {
  const MusicSettings({
    this.enabled = true,
    this.neteaseEnabled = true,
    this.neteaseQuality = 'exhigh',
    this.localEnabled = true,
  });

  final bool enabled;
  final bool neteaseEnabled;
  final String neteaseQuality;
  final bool localEnabled;

  factory MusicSettings.fromJson(Map<String, dynamic> json) {
    final rawQuality = (json['neteaseQuality'] as String?)?.trim();
    return MusicSettings(
      enabled: json['enabled'] != false,
      neteaseEnabled: json['neteaseEnabled'] != false,
      neteaseQuality: (rawQuality != null && rawQuality.isNotEmpty) ? rawQuality : 'exhigh',
      localEnabled: json['localEnabled'] != false,
    );
  }
}

@immutable
class MusicTrackView {
  const MusicTrackView({
    required this.id,
    required this.source,
    required this.externalId,
    required this.title,
    required this.artist,
    this.album,
    this.durationSec = 0,
    this.coverUrl,
    this.streamUrl,
    this.lrcText,
    this.tlyricText,
    this.liked,
    this.resourceType,
    this.radioId,
    this.mainTrackId,
    this.description,
    this.isTrial = false,
    this.requiresVip = false,
    this.addedBy,
    this.addedNote,
    this.addedAt,
  });

  final String id;
  final String source;
  final String externalId;
  final String title;
  final String artist;
  final String? album;
  final double durationSec;
  final String? coverUrl;
  final String? streamUrl;
  final String? lrcText;
  final String? tlyricText;
  final bool? liked;
  final String? resourceType;
  final String? radioId;
  final String? mainTrackId;
  final String? description;
  final bool isTrial;
  final bool requiresVip;
  final String? addedBy;
  final String? addedNote;
  final int? addedAt;

  bool get isPodcast =>
      resourceType == 'program' ||
      source == 'netease_dj' ||
      id.startsWith('netease_dj:');

  factory MusicTrackView.fromJson(Map<String, dynamic> json) {
    return MusicTrackView(
      id: json['id'] as String? ?? '',
      source: json['source'] as String? ?? 'netease',
      externalId: json['externalId'] as String? ?? '',
      title: json['title'] as String? ?? '未知曲目',
      artist: json['artist'] as String? ?? '未知音乐人',
      album: json['album'] as String?,
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      coverUrl: json['coverUrl'] as String?,
      streamUrl: json['streamUrl'] as String?,
      lrcText: json['lrcText'] as String?,
      tlyricText: json['tlyricText'] as String?,
      liked: json['liked'] as bool?,
      resourceType: json['resourceType'] as String?,
      radioId: json['radioId'] as String?,
      mainTrackId: json['mainTrackId'] as String?,
      description: json['description'] as String?,
      isTrial: json['isTrial'] == true,
      requiresVip: json['requiresVip'] == true,
      addedBy: json['addedBy'] as String?,
      addedNote: json['addedNote'] as String?,
      addedAt: (json['addedAt'] as num?)?.toInt(),
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'source': source,
        'externalId': externalId,
        'title': title,
        'artist': artist,
        if (album != null) 'album': album,
        'durationSec': durationSec,
        if (coverUrl != null) 'coverUrl': coverUrl,
        if (streamUrl != null) 'streamUrl': streamUrl,
        if (lrcText != null) 'lrcText': lrcText,
        if (tlyricText != null) 'tlyricText': tlyricText,
        if (liked != null) 'liked': liked,
        if (resourceType != null) 'resourceType': resourceType,
        if (radioId != null) 'radioId': radioId,
        if (mainTrackId != null) 'mainTrackId': mainTrackId,
        if (description != null) 'description': description,
        if (isTrial) 'isTrial': true,
        if (requiresVip) 'requiresVip': true,
        if (addedBy != null) 'addedBy': addedBy,
        if (addedNote != null) 'addedNote': addedNote,
        if (addedAt != null) 'addedAt': addedAt,
      };

  MusicTrackView copyWith({
    String? coverUrl,
    String? streamUrl,
    bool clearStreamUrl = false,
    String? lrcText,
    String? tlyricText,
    bool? liked,
    double? durationSec,
    String? resourceType,
    String? radioId,
    String? mainTrackId,
    String? description,
    bool? isTrial,
    bool? requiresVip,
    String? addedBy,
    String? addedNote,
    bool clearAddedNote = false,
    int? addedAt,
  }) {
    return MusicTrackView(
      id: id,
      source: source,
      externalId: externalId,
      title: title,
      artist: artist,
      album: album,
      durationSec: durationSec ?? this.durationSec,
      coverUrl: coverUrl ?? this.coverUrl,
      streamUrl: clearStreamUrl ? null : (streamUrl ?? this.streamUrl),
      lrcText: lrcText ?? this.lrcText,
      tlyricText: tlyricText ?? this.tlyricText,
      liked: liked ?? this.liked,
      resourceType: resourceType ?? this.resourceType,
      radioId: radioId ?? this.radioId,
      mainTrackId: mainTrackId ?? this.mainTrackId,
      description: description ?? this.description,
      isTrial: isTrial ?? this.isTrial,
      requiresVip: requiresVip ?? this.requiresVip,
      addedBy: addedBy ?? this.addedBy,
      addedNote: clearAddedNote ? null : (addedNote ?? this.addedNote),
      addedAt: addedAt ?? this.addedAt,
    );
  }
}

@immutable
class MusicPlaylistTracksPageView {
  const MusicPlaylistTracksPageView({
    required this.tracks,
    this.total,
    required this.limit,
    required this.offset,
    required this.hasMore,
  });

  final List<MusicTrackView> tracks;
  final int? total;
  final int limit;
  final int offset;
  final bool hasMore;
}

@immutable
class MusicSearchPlaylistView {
  const MusicSearchPlaylistView({
    required this.id,
    required this.title,
    required this.creator,
    this.coverUrl,
    this.trackCount = 0,
    this.description,
    this.tags = const <String>[],
  });

  final String id;
  final String title;
  final String creator;
  final String? coverUrl;
  final int trackCount;
  final String? description;
  final List<String> tags;

  String get prefixedId => id.startsWith('netease:') ? id : 'netease:$id';

  factory MusicSearchPlaylistView.fromJson(Map<String, dynamic> json) {
    final rawTags = json['tags'];
    return MusicSearchPlaylistView(
      id: (json['id'] ?? '').toString(),
      title: json['title'] as String? ?? json['name'] as String? ?? '未命名歌单',
      creator: json['creator'] as String? ?? '网易云用户',
      coverUrl: json['coverUrl'] as String?,
      trackCount: (json['trackCount'] as num?)?.toInt() ?? 0,
      description: json['description'] as String?,
      tags: rawTags is List<dynamic>
          ? rawTags.whereType<String>().toList(growable: false)
          : const <String>[],
    );
  }
}

@immutable
class MusicSearchAlbumView {
  const MusicSearchAlbumView({
    required this.id,
    required this.title,
    required this.artist,
    this.year,
    this.coverUrl,
    this.trackCount = 0,
    this.description,
  });

  final String id;
  final String title;
  final String artist;
  final int? year;
  final String? coverUrl;
  final int trackCount;
  final String? description;

  factory MusicSearchAlbumView.fromJson(Map<String, dynamic> json) {
    return MusicSearchAlbumView(
      id: (json['id'] ?? '').toString(),
      title: json['title'] as String? ?? '未命名专辑',
      artist: json['artist'] as String? ?? '未知音乐人',
      year: (json['year'] as num?)?.toInt(),
      coverUrl: json['coverUrl'] as String?,
      trackCount: (json['trackCount'] as num?)?.toInt() ?? 0,
      description: json['description'] as String?,
    );
  }
}

@immutable
class MusicAlbumDetailView {
  const MusicAlbumDetailView({
    required this.id,
    required this.title,
    required this.artist,
    this.year,
    this.coverUrl,
    this.trackCount = 0,
    this.description,
    this.tracks = const <MusicTrackView>[],
  });

  final String id;
  final String title;
  final String artist;
  final int? year;
  final String? coverUrl;
  final int trackCount;
  final String? description;
  final List<MusicTrackView> tracks;

  factory MusicAlbumDetailView.fromJson(Map<String, dynamic> json) {
    final rawTracks = json['tracks'];
    return MusicAlbumDetailView(
      id: (json['id'] ?? '').toString(),
      title: json['title'] as String? ?? '未命名专辑',
      artist: json['artist'] as String? ?? '未知音乐人',
      year: (json['year'] as num?)?.toInt(),
      coverUrl: json['coverUrl'] as String?,
      trackCount: (json['trackCount'] as num?)?.toInt() ?? 0,
      description: json['description'] as String?,
      tracks: rawTracks is List<dynamic>
          ? rawTracks
              .whereType<Map<String, dynamic>>()
              .map(MusicTrackView.fromJson)
              .toList(growable: false)
          : const <MusicTrackView>[],
    );
  }
}

@immutable
class MusicRecentSongItemView {
  const MusicRecentSongItemView({
    required this.track,
    required this.playTime,
  });

  final MusicTrackView track;
  final int playTime;

  factory MusicRecentSongItemView.fromJson(Map<String, dynamic> json) {
    final rawTrack = json['track'];
    return MusicRecentSongItemView(
      track: rawTrack is Map<String, dynamic>
          ? MusicTrackView.fromJson(rawTrack)
          : const MusicTrackView(
              id: '',
              source: 'netease',
              externalId: '',
              title: '未知曲目',
              artist: '未知音乐人',
            ),
      playTime: (json['playTime'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class MusicCommentRepliedView {
  const MusicCommentRepliedView({
    required this.commentId,
    required this.userName,
    required this.content,
  });

  final String commentId;
  final String userName;
  final String content;

  factory MusicCommentRepliedView.fromJson(Map<String, dynamic> json) {
    return MusicCommentRepliedView(
      commentId: (json['commentId'] ?? '').toString(),
      userName: json['userName'] as String? ?? '听众',
      content: json['content'] as String? ?? '',
    );
  }
}

@immutable
class MusicCommentV2View {
  const MusicCommentV2View({
    required this.commentId,
    required this.userName,
    this.userAvatar,
    required this.content,
    required this.likedCount,
    required this.liked,
    required this.time,
    required this.timeStr,
    this.ipLocation,
    this.replyCount = 0,
    this.beReplied = const <MusicCommentRepliedView>[],
  });

  final String commentId;
  final String userName;
  final String? userAvatar;
  final String content;
  final int likedCount;
  final bool liked;
  final int time;
  final String timeStr;
  final String? ipLocation;
  final int replyCount;
  final List<MusicCommentRepliedView> beReplied;

  MusicCommentV2View copyWith({bool? liked, int? likedCount}) {
    return MusicCommentV2View(
      commentId: commentId,
      userName: userName,
      userAvatar: userAvatar,
      content: content,
      likedCount: likedCount ?? this.likedCount,
      liked: liked ?? this.liked,
      time: time,
      timeStr: timeStr,
      ipLocation: ipLocation,
      replyCount: replyCount,
      beReplied: beReplied,
    );
  }

  factory MusicCommentV2View.fromJson(Map<String, dynamic> json) {
    final rawReplied = json['beReplied'];
    return MusicCommentV2View(
      commentId: (json['commentId'] ?? '').toString(),
      userName: json['userName'] as String? ?? '听众',
      userAvatar: json['userAvatar'] as String?,
      content: json['content'] as String? ?? '',
      likedCount: (json['likedCount'] as num?)?.toInt() ?? 0,
      liked: json['liked'] == true,
      time: (json['time'] as num?)?.toInt() ?? 0,
      timeStr: json['timeStr'] as String? ?? '',
      ipLocation: json['ipLocation'] as String?,
      replyCount: (json['replyCount'] as num?)?.toInt() ?? 0,
      beReplied: rawReplied is List<dynamic>
          ? rawReplied
              .whereType<Map<String, dynamic>>()
              .map(MusicCommentRepliedView.fromJson)
              .toList(growable: false)
          : const <MusicCommentRepliedView>[],
    );
  }
}

@immutable
class MusicCommentsPageView {
  const MusicCommentsPageView({
    required this.totalCount,
    required this.hasMore,
    required this.cursor,
    required this.comments,
  });

  final int totalCount;
  final bool hasMore;
  final String cursor;
  final List<MusicCommentV2View> comments;

  factory MusicCommentsPageView.fromJson(Map<String, dynamic> json) {
    final raw = json['comments'];
    return MusicCommentsPageView(
      totalCount: (json['totalCount'] as num?)?.toInt() ?? 0,
      hasMore: json['hasMore'] == true,
      cursor: (json['cursor'] ?? '').toString(),
      comments: raw is List<dynamic>
          ? raw
              .whereType<Map<String, dynamic>>()
              .map(MusicCommentV2View.fromJson)
              .toList(growable: false)
          : const <MusicCommentV2View>[],
    );
  }
}

@immutable
class MusicCommentFloorPageView {
  const MusicCommentFloorPageView({
    required this.totalCount,
    required this.hasMore,
    required this.time,
    this.ownerComment,
    required this.comments,
  });

  final int totalCount;
  final bool hasMore;
  final int time;
  final MusicCommentV2View? ownerComment;
  final List<MusicCommentV2View> comments;

  factory MusicCommentFloorPageView.fromJson(Map<String, dynamic> json) {
    final rawOwner = json['ownerComment'];
    final rawComments = json['comments'];
    return MusicCommentFloorPageView(
      totalCount: (json['totalCount'] as num?)?.toInt() ?? 0,
      hasMore: json['hasMore'] == true,
      time: (json['time'] as num?)?.toInt() ?? -1,
      ownerComment: rawOwner is Map<String, dynamic>
          ? MusicCommentV2View.fromJson(rawOwner)
          : null,
      comments: rawComments is List<dynamic>
          ? rawComments
              .whereType<Map<String, dynamic>>()
              .map(MusicCommentV2View.fromJson)
              .toList(growable: false)
          : const <MusicCommentV2View>[],
    );
  }
}

@immutable
class MusicPlaylistSummaryView {
  const MusicPlaylistSummaryView({
    required this.id,
    required this.source,
    required this.externalId,
    required this.name,
    this.trackCount = 0,
    this.coverUrl,
    this.creatorName,
    this.isFavorite = false,
    this.isMine = false,
    this.copywriter,
  });

  final String id;
  final String source;
  final String externalId;
  final String name;
  final int trackCount;
  final String? coverUrl;
  final String? creatorName;
  final bool isFavorite;
  final bool isMine;
  final String? copywriter;

  factory MusicPlaylistSummaryView.fromJson(Map<String, dynamic> json) {
    return MusicPlaylistSummaryView(
      id: json['id'] as String? ?? '',
      source: json['source'] as String? ?? 'netease',
      externalId: json['externalId'] as String? ?? '',
      name: json['name'] as String? ?? '未命名歌单',
      trackCount: (json['trackCount'] as num?)?.toInt() ?? 0,
      coverUrl: json['coverUrl'] as String?,
      creatorName: json['creatorName'] as String?,
      isFavorite: json['isFavorite'] == true,
      isMine: json['isMine'] == true,
      copywriter: json['copywriter'] as String?,
    );
  }
}

@immutable
class MusicPlaybackStateView {
  const MusicPlaybackStateView({
    this.soundTrackMode = 'silent',
    this.activeNoiseTrack = 'rain',
    this.isPlaying = false,
    this.currentTrack,
    this.queue = const <MusicTrackView>[],
    this.playMode = 'sequence',
    this.positionSec = 0,
    this.durationSec = 0,
    this.listenTogether = false,
    this.listenTogetherSince,
    this.reason,
    this.emitter = 'client',
    this.updatedAt = 0,
  });

  final String soundTrackMode;
  final String activeNoiseTrack;
  final bool isPlaying;
  final MusicTrackView? currentTrack;
  final List<MusicTrackView> queue;
  final String playMode;
  final double positionSec;
  final double durationSec;
  final bool listenTogether;
  final int? listenTogetherSince;
  final String? reason;
  final String emitter;
  final int updatedAt;

  static String normalizeSoundTrackMode(String? raw) {
    if (raw == 'music' || raw == 'noise' || raw == 'silent') return raw!;
    if (raw == 'white_noise') return 'noise';
    return 'silent';
  }

  factory MusicPlaybackStateView.fromJson(Map<String, dynamic> json) {
    final rawQueue = json['queue'];
    final queue = rawQueue is List<dynamic>
        ? rawQueue
            .whereType<Map<String, dynamic>>()
            .map(MusicTrackView.fromJson)
            .toList(growable: false)
        : const <MusicTrackView>[];
    return MusicPlaybackStateView(
      soundTrackMode: normalizeSoundTrackMode(json['soundTrackMode'] as String?),
      activeNoiseTrack: json['activeNoiseTrack'] as String? ?? 'rain',
      isPlaying: json['isPlaying'] == true,
      currentTrack: json['currentTrack'] is Map<String, dynamic>
          ? MusicTrackView.fromJson(json['currentTrack'] as Map<String, dynamic>)
          : null,
      queue: queue,
      playMode: json['playMode'] as String? ?? 'sequence',
      positionSec: (json['positionSec'] as num?)?.toDouble() ?? 0,
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      listenTogether: json['listenTogether'] == true,
      listenTogetherSince: (json['listenTogetherSince'] as num?)?.toInt(),
      reason: json['reason'] as String?,
      emitter: json['emitter'] as String? ?? 'client',
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }

  MusicPlaybackStateView copyWith({
    String? soundTrackMode,
    String? activeNoiseTrack,
    bool? isPlaying,
    MusicTrackView? currentTrack,
    bool clearTrack = false,
    List<MusicTrackView>? queue,
    String? playMode,
    double? positionSec,
    double? durationSec,
    bool? listenTogether,
    int? listenTogetherSince,
    bool clearListenTogetherSince = false,
    String? reason,
    String? emitter,
    int? updatedAt,
  }) {
    return MusicPlaybackStateView(
      soundTrackMode: soundTrackMode ?? this.soundTrackMode,
      activeNoiseTrack: activeNoiseTrack ?? this.activeNoiseTrack,
      isPlaying: isPlaying ?? this.isPlaying,
      currentTrack: clearTrack ? null : (currentTrack ?? this.currentTrack),
      queue: queue ?? this.queue,
      playMode: playMode ?? this.playMode,
      positionSec: positionSec ?? this.positionSec,
      durationSec: durationSec ?? this.durationSec,
      listenTogether: listenTogether ?? this.listenTogether,
      listenTogetherSince: clearListenTogetherSince
          ? null
          : (listenTogetherSince ?? this.listenTogetherSince),
      reason: reason ?? this.reason,
      emitter: emitter ?? this.emitter,
      updatedAt: updatedAt ?? this.updatedAt,
    );
  }
}

@immutable
class NeteaseAuthStatusView {
  const NeteaseAuthStatusView({
    this.enabled = false,
    this.isLoggedIn = false,
    this.nickname,
    this.avatarUrl,
    this.userId,
  });

  final bool enabled;
  final bool isLoggedIn;
  final String? nickname;
  final String? avatarUrl;
  final int? userId;

  factory NeteaseAuthStatusView.fromJson(Map<String, dynamic> json) {
    return NeteaseAuthStatusView(
      enabled: json['enabled'] == true,
      isLoggedIn: json['isLoggedIn'] == true,
      nickname: json['nickname'] as String?,
      avatarUrl: json['avatarUrl'] as String?,
      userId: (json['userId'] as num?)?.toInt(),
    );
  }
}

@immutable
class MusicSourceInfoView {
  const MusicSourceInfoView({
    required this.slug,
    required this.label,
    required this.available,
  });

  final String slug;
  final String label;
  final bool available;

  factory MusicSourceInfoView.fromJson(Map<String, dynamic> json) {
    return MusicSourceInfoView(
      slug: json['slug'] as String? ?? '',
      label: json['label'] as String? ?? '',
      available: json['available'] == true,
    );
  }
}

@immutable
class MusicOverviewView {
  const MusicOverviewView({
    this.enabled = true,
    this.state = const MusicPlaybackStateView(),
    this.sources = const <MusicSourceInfoView>[],
    this.neteaseAuth = const NeteaseAuthStatusView(),
    this.neteaseQuality = 'exhigh',
    this.localTrackCount = 0,
  });

  final bool enabled;
  final MusicPlaybackStateView state;
  final List<MusicSourceInfoView> sources;
  final NeteaseAuthStatusView neteaseAuth;
  final String neteaseQuality;
  final int localTrackCount;

  factory MusicOverviewView.fromJson(Map<String, dynamic> json) {
    final rawSources = json['sources'];
    final sources = rawSources is List<dynamic>
        ? rawSources
            .whereType<Map<String, dynamic>>()
            .map(MusicSourceInfoView.fromJson)
            .toList(growable: false)
        : const <MusicSourceInfoView>[];
    final rawQuality = (json['neteaseQuality'] as String?)?.trim();
    return MusicOverviewView(
      enabled: json['enabled'] != false,
      state: json['state'] is Map<String, dynamic>
          ? MusicPlaybackStateView.fromJson(json['state'] as Map<String, dynamic>)
          : const MusicPlaybackStateView(),
      sources: sources,
      neteaseAuth: json['neteaseAuth'] is Map<String, dynamic>
          ? NeteaseAuthStatusView.fromJson(json['neteaseAuth'] as Map<String, dynamic>)
          : const NeteaseAuthStatusView(),
      neteaseQuality: (rawQuality != null && rawQuality.isNotEmpty) ? rawQuality : 'exhigh',
      localTrackCount: (json['localTrackCount'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class MusicQrView {
  const MusicQrView({
    required this.unikey,
    required this.qrUrl,
    required this.qrImg,
  });

  final String unikey;
  final String qrUrl;
  final String qrImg;

  factory MusicQrView.fromJson(Map<String, dynamic> json) {
    return MusicQrView(
      unikey: json['unikey'] as String? ?? '',
      qrUrl: json['qrUrl'] as String? ?? '',
      qrImg: json['qrImg'] as String? ?? '',
    );
  }
}

@immutable
class MusicQrCheckView {
  const MusicQrCheckView({
    required this.code,
    required this.message,
    this.auth,
  });

  final int code;
  final String message;
  final NeteaseAuthStatusView? auth;

  factory MusicQrCheckView.fromJson(Map<String, dynamic> json) {
    return MusicQrCheckView(
      code: (json['code'] as num?)?.toInt() ?? 0,
      message: json['message'] as String? ?? '',
      auth: json['auth'] is Map<String, dynamic>
          ? NeteaseAuthStatusView.fromJson(json['auth'] as Map<String, dynamic>)
          : null,
    );
  }
}

/// Spec 13 Phase 2 · Psyber 独立的「此刻在听」状态（与用户扬声器完全解耦）。
@immutable
class ResidentPlaybackStateView {
  const ResidentPlaybackStateView({
    this.status = 'idle',
    this.track,
    this.startedAt,
    this.expiresAt,
    this.note,
  });

  final String status; // 'listening' | 'idle'
  final MusicTrackView? track;
  final int? startedAt;
  final int? expiresAt;
  final String? note;

  bool get isListening {
    if (status != 'listening' || track == null) return false;
    final exp = expiresAt;
    if (exp != null && exp > 0 && DateTime.now().millisecondsSinceEpoch > exp) {
      return false;
    }
    return true;
  }

  factory ResidentPlaybackStateView.fromJson(Map<String, dynamic> json) {
    final rawTrack = json['track'];
    return ResidentPlaybackStateView(
      status: json['status'] as String? ?? 'idle',
      track: rawTrack is Map<String, dynamic>
          ? MusicTrackView.fromJson(rawTrack)
          : null,
      startedAt: (json['startedAt'] as num?)?.toInt(),
      expiresAt: (json['expiresAt'] as num?)?.toInt(),
      note: (json['note'] as String?)?.trim(),
    );
  }
}

@immutable
class ResidentMusicStatsView {
  const ResidentMusicStatsView({
    this.likesCount = 0,
    this.playlistsCount = 0,
    this.podcastsCount = 0,
    this.historyCount = 0,
  });

  final int likesCount;
  final int playlistsCount;
  final int podcastsCount;
  final int historyCount;

  factory ResidentMusicStatsView.fromJson(Map<String, dynamic> json) {
    return ResidentMusicStatsView(
      likesCount: (json['likesCount'] as num?)?.toInt() ?? 0,
      playlistsCount: (json['playlistsCount'] as num?)?.toInt() ?? 0,
      podcastsCount: (json['podcastsCount'] as num?)?.toInt() ?? 0,
      historyCount: (json['historyCount'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class ResidentMusicOverviewView {
  const ResidentMusicOverviewView({
    this.playback = const ResidentPlaybackStateView(),
    this.stats = const ResidentMusicStatsView(),
  });

  final ResidentPlaybackStateView playback;
  final ResidentMusicStatsView stats;

  ResidentMusicOverviewView copyWith({
    ResidentPlaybackStateView? playback,
    ResidentMusicStatsView? stats,
  }) {
    return ResidentMusicOverviewView(
      playback: playback ?? this.playback,
      stats: stats ?? this.stats,
    );
  }

  factory ResidentMusicOverviewView.fromJson(Map<String, dynamic> json) {
    return ResidentMusicOverviewView(
      playback: json['playback'] is Map<String, dynamic>
          ? ResidentPlaybackStateView.fromJson(json['playback'] as Map<String, dynamic>)
          : const ResidentPlaybackStateView(),
      stats: json['stats'] is Map<String, dynamic>
          ? ResidentMusicStatsView.fromJson(json['stats'] as Map<String, dynamic>)
          : const ResidentMusicStatsView(),
    );
  }
}

String _inferTrackSourceFromId(String trackId) {
  if (trackId.startsWith('netease_dj:')) return 'netease_dj';
  if (trackId.startsWith('netease:')) return 'netease';
  if (trackId.startsWith('local:')) return 'local';
  return 'netease';
}

String _stripSourcePrefix(String id) {
  final idx = id.indexOf(':');
  return idx >= 0 ? id.substring(idx + 1) : id;
}

@immutable
class ResidentMusicLikeView {
  const ResidentMusicLikeView({
    required this.trackId,
    this.resourceType = 'song',
    required this.title,
    this.artist = '',
    this.album = '',
    this.coverUrl,
    this.durationSec = 0,
    this.mainTrackId,
    this.note,
    this.createdAt = 0,
  });

  final String trackId;
  final String resourceType;
  final String title;
  final String artist;
  final String album;
  final String? coverUrl;
  final double durationSec;
  final String? mainTrackId;
  final String? note;
  final int createdAt;

  MusicTrackView toTrackView() => MusicTrackView(
        id: trackId,
        source: _inferTrackSourceFromId(trackId),
        externalId: _stripSourcePrefix(trackId),
        title: title,
        artist: artist.isNotEmpty ? artist : '未知歌手',
        album: album.isNotEmpty ? album : null,
        durationSec: durationSec,
        coverUrl: coverUrl,
        resourceType: resourceType,
        mainTrackId: mainTrackId,
      );

  factory ResidentMusicLikeView.fromJson(Map<String, dynamic> json) {
    return ResidentMusicLikeView(
      trackId: json['trackId'] as String? ?? '',
      resourceType: json['resourceType'] as String? ?? 'song',
      title: json['title'] as String? ?? '',
      artist: json['artist'] as String? ?? '',
      album: json['album'] as String? ?? '',
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      mainTrackId: (json['mainTrackId'] as String?)?.trim(),
      note: (json['note'] as String?)?.trim(),
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class ResidentMusicPlaylistView {
  const ResidentMusicPlaylistView({
    required this.id,
    required this.name,
    this.description = '',
    this.coverUrl,
    this.trackCount = 0,
    this.createdAt = 0,
    this.updatedAt = 0,
  });

  final String id;
  final String name;
  final String description;
  final String? coverUrl;
  final int trackCount;
  final int createdAt;
  final int updatedAt;

  factory ResidentMusicPlaylistView.fromJson(Map<String, dynamic> json) {
    return ResidentMusicPlaylistView(
      id: json['id'] as String? ?? '',
      name: json['name'] as String? ?? '',
      description: json['description'] as String? ?? '',
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      trackCount: (json['trackCount'] as num?)?.toInt() ?? 0,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class ResidentMusicPlaylistTrackView {
  const ResidentMusicPlaylistTrackView({
    required this.playlistId,
    required this.trackId,
    this.resourceType = 'song',
    required this.title,
    this.artist = '',
    this.album = '',
    this.coverUrl,
    this.durationSec = 0,
    this.mainTrackId,
    this.note,
    this.position = 0,
    this.addedAt = 0,
  });

  final String playlistId;
  final String trackId;
  final String resourceType;
  final String title;
  final String artist;
  final String album;
  final String? coverUrl;
  final double durationSec;
  final String? mainTrackId;
  final String? note;
  final int position;
  final int addedAt;

  MusicTrackView toTrackView() => MusicTrackView(
        id: trackId,
        source: _inferTrackSourceFromId(trackId),
        externalId: _stripSourcePrefix(trackId),
        title: title,
        artist: artist.isNotEmpty ? artist : '未知歌手',
        album: album.isNotEmpty ? album : null,
        durationSec: durationSec,
        coverUrl: coverUrl,
        resourceType: resourceType,
        mainTrackId: mainTrackId,
      );

  factory ResidentMusicPlaylistTrackView.fromJson(Map<String, dynamic> json) {
    return ResidentMusicPlaylistTrackView(
      playlistId: json['playlistId'] as String? ?? '',
      trackId: json['trackId'] as String? ?? '',
      resourceType: json['resourceType'] as String? ?? 'song',
      title: json['title'] as String? ?? '',
      artist: json['artist'] as String? ?? '',
      album: json['album'] as String? ?? '',
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      mainTrackId: (json['mainTrackId'] as String?)?.trim(),
      note: (json['note'] as String?)?.trim(),
      position: (json['position'] as num?)?.toInt() ?? 0,
      addedAt: (json['addedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class ResidentMusicPlaylistTracksPageView {
  const ResidentMusicPlaylistTracksPageView({
    required this.playlist,
    this.tracks = const <ResidentMusicPlaylistTrackView>[],
    this.total = 0,
    this.limit = 50,
    this.offset = 0,
    this.hasMore = false,
  });

  final ResidentMusicPlaylistView playlist;
  final List<ResidentMusicPlaylistTrackView> tracks;
  final int total;
  final int limit;
  final int offset;
  final bool hasMore;

  factory ResidentMusicPlaylistTracksPageView.fromJson(Map<String, dynamic> json) {
    final rawTracks = json['tracks'];
    return ResidentMusicPlaylistTracksPageView(
      playlist: json['playlist'] is Map<String, dynamic>
          ? ResidentMusicPlaylistView.fromJson(json['playlist'] as Map<String, dynamic>)
          : const ResidentMusicPlaylistView(id: '', name: ''),
      tracks: rawTracks is List<dynamic>
          ? rawTracks
              .whereType<Map<String, dynamic>>()
              .map(ResidentMusicPlaylistTrackView.fromJson)
              .toList(growable: false)
          : const <ResidentMusicPlaylistTrackView>[],
      total: (json['total'] as num?)?.toInt() ?? 0,
      limit: (json['limit'] as num?)?.toInt() ?? 50,
      offset: (json['offset'] as num?)?.toInt() ?? 0,
      hasMore: json['hasMore'] == true,
    );
  }
}

@immutable
class ResidentPodcastSubView {
  const ResidentPodcastSubView({
    required this.radioId,
    this.source = 'netease_dj',
    required this.title,
    this.host = '',
    this.description = '',
    this.coverUrl,
    this.note,
    this.subscribedAt = 0,
  });

  final String radioId;
  final String source;
  final String title;
  final String host;
  final String description;
  final String? coverUrl;
  final String? note;
  final int subscribedAt;

  factory ResidentPodcastSubView.fromJson(Map<String, dynamic> json) {
    return ResidentPodcastSubView(
      radioId: json['radioId'] as String? ?? '',
      source: json['source'] as String? ?? 'netease_dj',
      title: json['title'] as String? ?? '',
      host: json['host'] as String? ?? '',
      description: json['description'] as String? ?? '',
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      note: (json['note'] as String?)?.trim(),
      subscribedAt: (json['subscribedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class ResidentMusicHistoryItemView {
  const ResidentMusicHistoryItemView({
    required this.id,
    required this.trackId,
    this.resourceType = 'song',
    required this.title,
    this.artist = '',
    this.coverUrl,
    this.durationSec = 0,
    this.listenedAt = 0,
    this.note,
  });

  final int id;
  final String trackId;
  final String resourceType;
  final String title;
  final String artist;
  final String? coverUrl;
  final double durationSec;
  final int listenedAt;
  final String? note;

  MusicTrackView toTrackView() => MusicTrackView(
        id: trackId,
        source: _inferTrackSourceFromId(trackId),
        externalId: _stripSourcePrefix(trackId),
        title: title,
        artist: artist.isNotEmpty ? artist : '未知歌手',
        durationSec: durationSec,
        coverUrl: coverUrl,
        resourceType: resourceType,
      );

  factory ResidentMusicHistoryItemView.fromJson(Map<String, dynamic> json) {
    return ResidentMusicHistoryItemView(
      id: (json['id'] as num?)?.toInt() ?? 0,
      trackId: json['trackId'] as String? ?? '',
      resourceType: json['resourceType'] as String? ?? 'song',
      title: json['title'] as String? ?? '',
      artist: json['artist'] as String? ?? '',
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      listenedAt: (json['listenedAt'] as num?)?.toInt() ?? 0,
      note: (json['note'] as String?)?.trim(),
    );
  }
}

/// Spec 13 Phase 2 · 持久化递歌卡片（防锁屏/离线错过）。
@immutable
class MusicHandoverView {
  const MusicHandoverView({
    required this.id,
    required this.trackId,
    this.resourceType = 'song',
    required this.title,
    this.artist = '',
    this.album = '',
    this.coverUrl,
    this.durationSec = 0,
    this.mainTrackId,
    this.note = '',
    this.status = 'pending',
    this.delivery = 'hand_over',
    this.startedNow = false,
    this.createdAt = 0,
    this.expiresAt = 0,
    this.handledAt,
  });

  final String id;
  final String trackId;
  final String resourceType;
  final String title;
  final String artist;
  final String album;
  final String? coverUrl;
  final double durationSec;
  final String? mainTrackId;
  final String note;
  final String status; // 'pending' | 'accepted' | 'dismissed'
  final String delivery; // 'hand_over' | 'queue_next' | 'direct'
  final bool startedNow;
  final int createdAt;
  final int expiresAt;
  final int? handledAt;

  bool get isPending => status == 'pending';
  bool get isQueueNext => delivery == 'queue_next';
  bool get isPodcast =>
      resourceType == 'program' || trackId.startsWith('netease_dj:');

  MusicTrackView toTrackView() => MusicTrackView(
        id: trackId,
        source: _inferTrackSourceFromId(trackId),
        externalId: _stripSourcePrefix(trackId),
        title: title,
        artist: artist.isNotEmpty ? artist : '未知歌手',
        album: album.isNotEmpty ? album : null,
        durationSec: durationSec,
        coverUrl: coverUrl,
        resourceType: resourceType,
        mainTrackId: mainTrackId,
      );

  factory MusicHandoverView.fromJson(Map<String, dynamic> json) {
    final rawDelivery = (json['delivery'] as String?)?.trim();
    return MusicHandoverView(
      id: json['id'] as String? ?? '',
      trackId: json['trackId'] as String? ?? '',
      resourceType: json['resourceType'] as String? ?? 'song',
      title: json['title'] as String? ?? '',
      artist: json['artist'] as String? ?? '',
      album: json['album'] as String? ?? '',
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      mainTrackId: (json['mainTrackId'] as String?)?.trim(),
      note: json['note'] as String? ?? '',
      status: json['status'] as String? ?? 'pending',
      delivery: (rawDelivery != null && rawDelivery.isNotEmpty)
          ? rawDelivery
          : 'hand_over',
      startedNow: json['startedNow'] == true,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      expiresAt: (json['expiresAt'] as num?)?.toInt() ?? 0,
      handledAt: (json['handledAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class MusicHandoversPageView {
  const MusicHandoversPageView({
    this.handovers = const <MusicHandoverView>[],
    this.pendingCount = 0,
  });

  final List<MusicHandoverView> handovers;
  final int pendingCount;

  factory MusicHandoversPageView.fromJson(Map<String, dynamic> json) {
    final raw = json['handovers'];
    return MusicHandoversPageView(
      handovers: raw is List<dynamic>
          ? raw
              .whereType<Map<String, dynamic>>()
              .map(MusicHandoverView.fromJson)
              .where((h) => h.id.isNotEmpty)
              .toList(growable: false)
          : const <MusicHandoverView>[],
      pendingCount: (json['pendingCount'] as num?)?.toInt() ?? 0,
    );
  }
}

/// Spec 13 Phase 3 · 播客节目单（网易云电台）。
@immutable
class PodcastRadioView {
  const PodcastRadioView({
    required this.id,
    required this.externalId,
    required this.title,
    this.host = '',
    this.description = '',
    this.category = '',
    this.coverUrl,
    this.programCount = 0,
    this.subCount = 0,
    this.subscribed = false,
    this.lastProgramName,
    this.lastProgramCreateTime,
  });

  final String id;
  final String externalId;
  final String title;
  final String host;
  final String description;
  final String category;
  final String? coverUrl;
  final int programCount;
  final int subCount;
  final bool subscribed;
  final String? lastProgramName;
  final int? lastProgramCreateTime;

  PodcastRadioView copyWith({bool? subscribed}) => PodcastRadioView(
        id: id,
        externalId: externalId,
        title: title,
        host: host,
        description: description,
        category: category,
        coverUrl: coverUrl,
        programCount: programCount,
        subCount: subCount,
        subscribed: subscribed ?? this.subscribed,
        lastProgramName: lastProgramName,
        lastProgramCreateTime: lastProgramCreateTime,
      );

  factory PodcastRadioView.fromJson(Map<String, dynamic> json) {
    final id = json['id'] as String? ?? '';
    final rawExternal = (json['externalId'] as String?)?.trim();
    return PodcastRadioView(
      id: id,
      externalId: (rawExternal != null && rawExternal.isNotEmpty)
          ? rawExternal
          : _stripSourcePrefix(id),
      title: json['title'] as String? ?? '未知播客',
      host: json['host'] as String? ?? '',
      description: json['description'] as String? ?? '',
      category: json['category'] as String? ?? '',
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      programCount: (json['programCount'] as num?)?.toInt() ?? 0,
      subCount: (json['subCount'] as num?)?.toInt() ?? 0,
      subscribed: json['subscribed'] == true,
      lastProgramName: (json['lastProgramName'] as String?)?.trim(),
      lastProgramCreateTime: (json['lastProgramCreateTime'] as num?)?.toInt(),
    );
  }
}

/// Spec 13 Phase 3 · 播客单期节目。
@immutable
class PodcastProgramView {
  const PodcastProgramView({
    required this.id,
    required this.externalId,
    required this.radioId,
    required this.radioTitle,
    required this.title,
    this.host = '',
    this.description = '',
    this.durationSec = 0,
    this.coverUrl,
    this.mainTrackId,
    this.publishedAt,
    this.listenerCount = 0,
    this.serialNum,
    this.userProgress,
    this.residentProgress,
  });

  final String id;
  final String externalId;
  final String radioId;
  final String radioTitle;
  final String title;
  final String host;
  final String description;
  final double durationSec;
  final String? coverUrl;
  final String? mainTrackId;
  final int? publishedAt;
  final int listenerCount;
  final int? serialNum;
  final PodcastProgressView? userProgress;
  final PodcastProgressView? residentProgress;

  MusicTrackView toTrackView() => MusicTrackView(
        id: id,
        source: 'netease_dj',
        externalId: externalId.isNotEmpty ? externalId : _stripSourcePrefix(id),
        title: title,
        artist: host.isNotEmpty ? host : (radioTitle.isNotEmpty ? radioTitle : '未知主播'),
        album: radioTitle.isNotEmpty ? radioTitle : null,
        durationSec: durationSec,
        coverUrl: coverUrl,
        resourceType: 'program',
        radioId: radioId.isNotEmpty ? radioId : null,
        mainTrackId: mainTrackId,
        description: description.isNotEmpty ? description : null,
      );

  factory PodcastProgramView.fromJson(Map<String, dynamic> json) {
    final id = json['id'] as String? ?? '';
    final rawExternal = (json['externalId'] as String?)?.trim();
    final rawUserProg = json['userProgress'];
    final rawResidentProg = json['residentProgress'];
    return PodcastProgramView(
      id: id,
      externalId: (rawExternal != null && rawExternal.isNotEmpty)
          ? rawExternal
          : _stripSourcePrefix(id),
      radioId: json['radioId'] as String? ?? '',
      radioTitle: json['radioTitle'] as String? ?? '',
      title: json['title'] as String? ?? '未知节目',
      host: json['host'] as String? ?? '',
      description: json['description'] as String? ?? '',
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      coverUrl: (json['coverUrl'] as String?)?.trim(),
      mainTrackId: (json['mainTrackId'] as String?)?.trim(),
      publishedAt:
          (json['createTime'] as num?)?.toInt() ?? (json['publishedAt'] as num?)?.toInt(),
      listenerCount: (json['listenerCount'] as num?)?.toInt() ?? 0,
      serialNum: (json['serialNum'] as num?)?.toInt(),
      userProgress: rawUserProg is Map<String, dynamic>
          ? PodcastProgressView.fromJson(rawUserProg)
          : null,
      residentProgress: rawResidentProg is Map<String, dynamic>
          ? PodcastProgressView.fromJson(rawResidentProg)
          : null,
    );
  }
}

@immutable
class PodcastProgramsPageView {
  const PodcastProgramsPageView({
    this.programs = const <PodcastProgramView>[],
    this.count = 0,
    this.hasMore = false,
    this.limit = 30,
    this.offset = 0,
  });

  final List<PodcastProgramView> programs;
  final int count;
  final bool hasMore;
  final int limit;
  final int offset;

  factory PodcastProgramsPageView.fromJson(Map<String, dynamic> json) {
    final raw = json['programs'];
    return PodcastProgramsPageView(
      programs: raw is List<dynamic>
          ? raw
              .whereType<Map<String, dynamic>>()
              .map(PodcastProgramView.fromJson)
              .where((p) => p.id.isNotEmpty)
              .toList(growable: false)
          : const <PodcastProgramView>[],
      count: (json['total'] as num?)?.toInt() ?? (json['count'] as num?)?.toInt() ?? 0,
      hasMore: json['hasMore'] == true,
      limit: (json['limit'] as num?)?.toInt() ?? 30,
      offset: (json['offset'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class PodcastRecentItemView {
  const PodcastRecentItemView({
    required this.program,
    this.positionSec = 0,
    this.completed = false,
    this.playedAt = 0,
  });

  final PodcastProgramView program;
  final double positionSec;
  final bool completed;
  final int playedAt;

  factory PodcastRecentItemView.fromJson(Map<String, dynamic> json) {
    final prog = json['program'];
    final PodcastProgramView parsedProgram;
    if (prog is Map<String, dynamic>) {
      parsedProgram = PodcastProgramView.fromJson(prog);
    } else {
      final programId = json['programId'] as String? ?? '';
      parsedProgram = PodcastProgramView(
        id: programId,
        externalId: _stripSourcePrefix(programId),
        radioId: json['radioId'] as String? ?? '',
        radioTitle: json['radioTitle'] as String? ?? '',
        title: json['title'] as String? ?? '未知节目',
        host: json['host'] as String? ?? '',
        durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
        coverUrl: (json['coverUrl'] as String?)?.trim(),
        mainTrackId: (json['mainTrackId'] as String?)?.trim(),
      );
    }
    return PodcastRecentItemView(
      program: parsedProgram,
      positionSec: (json['positionSec'] as num?)?.toDouble() ?? 0,
      completed: json['completed'] == true,
      playedAt: (json['playedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class PodcastProgressView {
  const PodcastProgressView({
    this.actor = 'user',
    required this.programId,
    this.radioId,
    this.positionSec = 0,
    this.durationSec = 0,
    this.completed = false,
    this.note,
    this.updatedAt = 0,
  });

  final String actor;
  final String programId;
  final String? radioId;
  final double positionSec;
  final double durationSec;
  final bool completed;
  final String? note;
  final int updatedAt;

  factory PodcastProgressView.fromJson(Map<String, dynamic> json) {
    final rawActor = (json['actor'] as String?)?.trim();
    final rawNote = (json['note'] as String?)?.trim();
    return PodcastProgressView(
      actor: (rawActor != null && rawActor.isNotEmpty) ? rawActor : 'user',
      programId: json['programId'] as String? ?? '',
      radioId: (json['radioId'] as String?)?.trim(),
      positionSec: (json['positionSec'] as num?)?.toDouble() ?? 0,
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0,
      completed: json['completed'] == true,
      note: (rawNote != null && rawNote.isNotEmpty) ? rawNote : null,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class PodcastTranscriptSegmentView {
  const PodcastTranscriptSegmentView({
    required this.startSec,
    required this.endSec,
    required this.text,
  });

  final double startSec;
  final double endSec;
  final String text;

  factory PodcastTranscriptSegmentView.fromJson(Map<String, dynamic> json) {
    return PodcastTranscriptSegmentView(
      startSec: (json['startSec'] as num?)?.toDouble() ?? 0,
      endSec: (json['endSec'] as num?)?.toDouble() ?? 0,
      text: json['text'] as String? ?? '',
    );
  }
}

@immutable
class PodcastTranscriptStatusView {
  const PodcastTranscriptStatusView({
    required this.programId,
    this.status = 'none',
    this.engine,
    this.locale,
    this.segments = const <PodcastTranscriptSegmentView>[],
    this.fullText,
    this.error,
    this.updatedAt = 0,
  });

  final String programId;
  final String status;
  final String? engine;
  final String? locale;
  final List<PodcastTranscriptSegmentView> segments;
  final String? fullText;
  final String? error;
  final int updatedAt;

  factory PodcastTranscriptStatusView.fromJson(Map<String, dynamic> json) {
    final rawNested = json['transcript'];
    final nested = rawNested is Map<String, dynamic> ? rawNested : null;
    final rawSegs = nested?['segments'] ?? json['segments'];
    return PodcastTranscriptStatusView(
      programId: (json['programId'] as String?) ??
          (nested?['programId'] as String?) ??
          '',
      status: json['status'] as String? ?? 'none',
      engine: ((json['engine'] ?? nested?['engine']) as String?)?.trim(),
      locale: ((json['language'] ?? nested?['language'] ?? json['locale']) as String?)?.trim(),
      segments: rawSegs is List<dynamic>
          ? rawSegs
              .whereType<Map<String, dynamic>>()
              .map(PodcastTranscriptSegmentView.fromJson)
              .where((s) => s.text.isNotEmpty)
              .toList(growable: false)
          : const <PodcastTranscriptSegmentView>[],
      fullText: (nested?['fullText'] as String?) ?? (json['fullText'] as String?),
      error: (json['error'] as String?)?.trim(),
      updatedAt: (nested?['updatedAt'] as num?)?.toInt() ??
          (nested?['createdAt'] as num?)?.toInt() ??
          (json['updatedAt'] as num?)?.toInt() ??
          (json['createdAt'] as num?)?.toInt() ??
          0,
    );
  }
}
